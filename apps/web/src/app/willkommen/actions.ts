'use server';

import { redirect } from 'next/navigation';
import {
  WIZARD_CHANNEL_NAME,
  WIZARD_MAX_INVITES,
  WIZARD_MEMBER_PERMISSIONS,
  WIZARD_STEPS,
  createLogger,
  isAdminRole,
  isMissingFunctionError,
  nextWizardStep,
  normalizeWebsiteUrl,
  starterIdentity,
  wizardAgentNameSchema,
  wizardInviteSchema,
  type MemberPermissions,
  type OrgRole,
  type SupabaseClient,
  type WizardState,
  type WizardStatus,
  type WizardStep,
} from '@zendori/core';
import { WIDGET_LIMITS } from '@zendori/channels';
import { checkChannelQuota } from '@/lib/channel-limits';
import { loadPendingWizard, loadWizardStatus, saveWizard } from '@/lib/onboarding';
import { createSupabaseAdminClient } from '@/lib/supabase/admin';
import { createSupabaseServerClient } from '@/lib/supabase/server';
import { inviteTeamMember, type TeamInviteResult } from '@/lib/team/invite';
import { DEFAULT_THEME, generatePublicToken } from '@/lib/widget/session';

// The steps of the setup wizard (Phase 16c, docs/onboarding-wizard.md). The
// wizard is one page whose steps change in the browser; each action does the
// work of one step and ANSWERS with what happened — nothing here depends on the
// page being rendered again (CLAUDE.md §12). Only finishWizard leaves the page.
//
// Every action first asks whose wizard this is: the signed-in person must have
// one waiting (org_onboarding, read with their own session). Agents, channels
// and knowledge sources are then created with that session, so the same rules
// apply as in the settings (RLS, owner-only triggers, quotas, the payment
// gate). Only the wizard's own state and the invitations use the service role.

const log = createLogger('onboarding');

export interface WizardFailure {
  ok: false;
  error: string;
  /** The wizard is not there any more (finished elsewhere, or signed out) — leave the page. */
  gone?: boolean;
}

const GONE: WizardFailure = {
  ok: false,
  error: 'Die Einrichtung ist bereits abgeschlossen.',
  gone: true,
};

function fail(error: string): WizardFailure {
  return { ok: false, error };
}

interface WizardContext {
  supabase: SupabaseClient;
  admin: SupabaseClient;
  userId: string;
  email: string;
  orgId: string;
  /** For sentences ("der KI-Assistent von …"); never empty. */
  orgName: string;
  /** The organization's name as stored; null when it has none. */
  orgTitle: string | null;
  role: OrgRole | null;
  state: WizardState;
}

async function wizardContext(): Promise<WizardContext | null> {
  const supabase = await createSupabaseServerClient();
  // a write path: ask the auth server, a revoked session ends here
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return null;
  const pending = await loadPendingWizard(supabase, user.id);
  if (!pending) return null;
  const admin = createSupabaseAdminClient();
  if (!admin) return null;

  const [{ data: org }, { data: member }] = await Promise.all([
    supabase.from('organizations').select('name').eq('id', pending.orgId).maybeSingle(),
    supabase
      .from('org_members')
      .select('role')
      .eq('org_id', pending.orgId)
      .eq('user_id', user.id)
      .maybeSingle(),
  ]);
  const orgTitle = (org as { name?: string } | null)?.name?.trim() || null;
  return {
    supabase,
    admin,
    userId: user.id,
    email: (user.email ?? '').toLowerCase(),
    orgId: pending.orgId,
    orgName: orgTitle ?? 'deinem Unternehmen',
    orgTitle,
    role: ((member as { role?: string } | null)?.role as OrgRole | undefined) ?? null,
    state: pending.state,
  };
}

// --- step 1: agent and chat channel ---------------------------------------------------

export type AgentStepResult =
  | {
      ok: true;
      step: WizardStep;
      agent: { id: string; name: string };
      /** null = the chat channel could not be created (see `warning`). */
      channelId: string | null;
      warning: string | null;
    }
  | WizardFailure;

const CHANNEL_LATER =
  'Der Chat-Kanal konnte nicht angelegt werden. Du kannst ihn später unter Einstellungen → Kanäle anlegen.';

/**
 * A first text agent — mode "Nur Entwürfe", with a short starter identity and
 * the organization's knowledge bases — and a chat channel for it, as a draft.
 * A second call (double click, reload) returns what the first one created.
 */
export async function createWizardAgent(nameInput: string): Promise<AgentStepResult> {
  const ctx = await wizardContext();
  if (!ctx) return GONE;
  if (!isAdminRole(ctx.role ?? 'agent')) {
    return fail('Nur Inhaber und Admins können Agenten anlegen.');
  }
  const parsedName = wizardAgentNameSchema.safeParse(nameInput);
  if (!parsedName.success) return fail('Bitte gib einen Namen mit 2 bis 80 Zeichen an.');
  const name = parsedName.data;
  const { supabase, orgId } = ctx;

  if (ctx.state.agentId) {
    const { data: existing } = await supabase
      .from('agents')
      .select('id, name')
      .eq('org_id', orgId)
      .eq('id', ctx.state.agentId)
      .maybeSingle();
    if (existing) {
      const agent = existing as { id: string; name: string };
      const state = { ...ctx.state, step: nextWizardStep('agent', ctx.state) };
      await saveWizard(ctx.admin, orgId, state);
      return { ok: true, step: state.step, agent, channelId: ctx.state.channelId, warning: null };
    }
  }

  const { data: created, error: agentError } = await supabase
    .from('agents')
    .insert({
      org_id: orgId,
      name,
      identity: starterIdentity(name, ctx.orgName),
      kind: 'text',
      // "alles auf Entwurf": it suggests answers, nothing is sent by itself
      mode: 'draft_only',
    })
    .select('id')
    .single();
  if (agentError || !created) {
    log.error({ orgId, code: agentError?.code }, 'wizard: agent not created');
    return fail('Der Agent konnte nicht angelegt werden. Bitte versuche es noch einmal.');
  }
  const agentId = (created as { id: string }).id;

  // every knowledge base of the organization (a new one has "Allgemein") — an
  // agent without a linked base finds nothing
  let warning: string | null = null;
  const { data: kbRows, error: kbError } = await supabase
    .from('knowledge_bases')
    .select('id')
    .eq('org_id', orgId);
  const kbIds = ((kbRows ?? []) as { id: string }[]).map((row) => row.id);
  let linkError: unknown = kbError;
  if (!linkError && kbIds.length > 0) {
    ({ error: linkError } = await supabase
      .from('agent_knowledge_bases')
      .insert(kbIds.map((id) => ({ org_id: orgId, agent_id: agentId, knowledge_base_id: id }))));
  }
  if (linkError) {
    warning =
      'Der Agent ist angelegt, aber die Wissensdatenbank konnte nicht verknüpft werden. Bitte hake sie im Agenten unter „Wissen“ an.';
  }

  // the chat channel: always a draft here — live it goes when the owner
  // activates it (and, for a self-registered organization, has payment details)
  let channelId: string | null = null;
  const quotaError = await checkChannelQuota(orgId, 'chat');
  if (!quotaError) {
    const { data: channel, error: channelError } = await supabase
      .from('channels')
      .insert({
        org_id: orgId,
        type: 'chat',
        name: WIZARD_CHANNEL_NAME,
        is_active: false,
        agent_id: agentId,
        config: {
          widget: true,
          public_token: generatePublicToken(),
          // the standard design, with the company's name in the chat's header
          theme: ctx.orgTitle
            ? { ...DEFAULT_THEME, title: ctx.orgTitle.slice(0, WIDGET_LIMITS.title) }
            : DEFAULT_THEME,
          conversation_split_hours: 24,
        },
      })
      .select('id')
      .single();
    if (channelError || !channel) {
      log.error({ orgId, code: channelError?.code }, 'wizard: chat channel not created');
    } else {
      channelId = (channel as { id: string }).id;
    }
  }
  if (!channelId) warning = warning ?? quotaError ?? CHANNEL_LATER;

  const state: WizardState = { ...ctx.state, agentId, channelId, step: 'website' };
  await saveWizard(ctx.admin, orgId, state);
  return { ok: true, step: state.step, agent: { id: agentId, name }, channelId, warning };
}

// --- step 2: the website ----------------------------------------------------------------

export type WebsiteStepResult =
  | {
      ok: true;
      /** The address as it is being read. */
      website: string;
      status: WizardStatus;
      warning: string | null;
    }
  | WizardFailure;

const WEBSITE_HINT = 'Bitte gib die Adresse deiner Website an, zum Beispiel www.beispiel.de.';

/**
 * Reads the website for the wizard's agent: its pages become a knowledge
 * source, and the worker writes an identity from the home page into the agent
 * (request_agent_prompt_from_website). The web app itself fetches nothing.
 *
 * `replace` = the address was wrong: the source of the first try is removed
 * and both are asked for again.
 */
export async function startWizardWebsite(
  input: string,
  options?: { replace?: boolean }
): Promise<WebsiteStepResult> {
  const ctx = await wizardContext();
  if (!ctx) return GONE;
  const { supabase, orgId } = ctx;
  const agentId = ctx.state.agentId;
  if (!agentId) return fail('Lege zuerst einen Agenten an.');

  if (ctx.state.websiteUrl && !options?.replace) {
    return {
      ok: true,
      website: ctx.state.websiteUrl,
      status: await loadWizardStatus(supabase, orgId, ctx.state),
      warning: null,
    };
  }
  const url = normalizeWebsiteUrl(typeof input === 'string' ? input : '');
  if (!url) return fail(WEBSITE_HINT);

  if (options?.replace && ctx.state.sourceId) {
    // the pages of the wrong address must not stay in the agent's knowledge
    await supabase.from('kb_sources').delete().eq('org_id', orgId).eq('id', ctx.state.sourceId);
  }

  // knowledge: a URL source in the base the agent uses
  let sourceId: string | null = null;
  const { data: linked } = await supabase
    .from('agent_knowledge_bases')
    .select('knowledge_base_id')
    .eq('org_id', orgId)
    .eq('agent_id', agentId)
    .limit(1);
  const kbId = ((linked ?? []) as { knowledge_base_id: string }[])[0]?.knowledge_base_id;
  if (kbId) {
    const { data: source, error: sourceError } = await supabase
      .from('kb_sources')
      .insert({ org_id: orgId, knowledge_base_id: kbId, type: 'url', uri: url, status: 'pending' })
      .select('id')
      .single();
    if (sourceError || !source) {
      log.error({ orgId, code: sourceError?.code }, 'wizard: website source not created');
    } else {
      sourceId = (source as { id: string }).id;
    }
  }

  // identity: who may ask and how often is decided in the database
  let promptRequestId: string | null = null;
  let limited = false;
  const { data: requestId, error: requestError } = await supabase.rpc(
    'request_agent_prompt_from_website',
    { p_org_id: orgId, p_agent_id: agentId, p_website: url }
  );
  if (!requestError && typeof requestId === 'string') {
    promptRequestId = requestId;
  } else {
    const message = (requestError as { message?: string } | null)?.message ?? '';
    limited = message.includes('rate_limited');
    if (!isMissingFunctionError(requestError) && !limited) {
      log.error({ orgId, code: requestError?.code }, 'wizard: identity request not created');
    }
  }

  if (!sourceId && !promptRequestId) {
    return fail(
      limited
        ? 'Das waren viele Versuche in kurzer Zeit. Bitte versuche es in einer Stunde noch einmal – oder überspringe den Schritt.'
        : 'Die Website konnte gerade nicht eingelesen werden. Du kannst den Schritt überspringen und sie später unter Einstellungen → Wissen hinzufügen.'
    );
  }

  const state: WizardState = { ...ctx.state, websiteUrl: url, sourceId, promptRequestId };
  await saveWizard(ctx.admin, orgId, state);
  return {
    ok: true,
    website: url,
    status: await loadWizardStatus(supabase, orgId, state),
    warning: !promptRequestId
      ? 'Die Identität konnte gerade nicht angefordert werden. Du kannst sie später im Agenten mit „Mit KI erstellen“ schreiben lassen.'
      : !sourceId
        ? 'Die Seiten konnten nicht ins Wissen übernommen werden. Du kannst die Website später unter Einstellungen → Wissen hinzufügen.'
        : null,
  };
}

export type StatusResult = { ok: true; status: WizardStatus } | WizardFailure;

/** What the worker has done with the website so far (the wizard asks while it works). */
export async function getWizardStatus(): Promise<StatusResult> {
  const ctx = await wizardContext();
  if (!ctx) return GONE;
  return { ok: true, status: await loadWizardStatus(ctx.supabase, ctx.orgId, ctx.state) };
}

// --- step 3: the team -----------------------------------------------------------------------

export type WizardInviteOutcome = TeamInviteResult['outcome'] | 'invalid' | 'self' | 'duplicate';

export type InviteStepResult =
  | {
      ok: true;
      /** One entry per row that was sent, in its order. */
      results: { email: string; outcome: WizardInviteOutcome }[];
      /** People who are in the team now (invited or added). */
      invited: number;
    }
  | WizardFailure;

const ADMIN_PERMISSIONS: MemberPermissions = { areas: {}, channelIds: null };

/**
 * Invites up to five colleagues. Same path as the team settings
 * (lib/team/invite.ts): account, membership, mail — and the same daily cap.
 */
export async function sendWizardInvites(
  rows: { email: string; role: string }[]
): Promise<InviteStepResult> {
  const ctx = await wizardContext();
  if (!ctx) return GONE;
  if (!isAdminRole(ctx.role ?? 'agent')) {
    return fail('Nur Inhaber und Admins verwalten das Team.');
  }
  if (!Array.isArray(rows) || rows.length === 0) {
    return fail('Bitte gib mindestens eine E-Mail-Adresse an.');
  }
  if (rows.length > WIZARD_MAX_INVITES) {
    return fail(`Hier kannst du bis zu ${WIZARD_MAX_INVITES} Personen einladen – weitere unter Einstellungen → Team.`);
  }

  const results: { email: string; outcome: WizardInviteOutcome }[] = [];
  const seen = new Set<string>();
  let invited = 0;
  for (const row of rows) {
    const parsed = wizardInviteSchema.safeParse(row);
    if (!parsed.success) {
      results.push({ email: String(row?.email ?? '').trim().slice(0, 254), outcome: 'invalid' });
      continue;
    }
    const { email, role } = parsed.data;
    if (email === ctx.email) {
      results.push({ email, outcome: 'self' });
      continue;
    }
    if (seen.has(email)) {
      results.push({ email, outcome: 'duplicate' });
      continue;
    }
    seen.add(email);
    const result = await inviteTeamMember(ctx.admin, {
      orgId: ctx.orgId,
      orgName: ctx.orgName,
      email,
      role,
      permissions: role === 'admin' ? ADMIN_PERMISSIONS : WIZARD_MEMBER_PERMISSIONS,
    });
    // with a failed mail the membership stands ("Einladung erneut senden" in the team settings)
    if (result.outcome === 'invited' || result.outcome === 'added' || result.outcome === 'mail_failed') {
      invited += 1;
    }
    results.push({ email, outcome: result.outcome });
  }

  if (invited > 0) {
    await saveWizard(ctx.admin, ctx.orgId, {
      ...ctx.state,
      invited: ctx.state.invited + invited,
    });
  }
  return { ok: true, results, invited };
}

// --- moving on --------------------------------------------------------------------------------

export type AdvanceResult = { ok: true; step: WizardStep } | WizardFailure;

/**
 * "Weiter" or "Überspringen" on `from`: the wizard stands at the step after it.
 * It never goes back: asked for a step that is already behind (a second click,
 * another tab), it answers with where the wizard stands now.
 */
export async function advanceWizard(from: string): Promise<AdvanceResult> {
  const ctx = await wizardContext();
  if (!ctx) return GONE;
  const step = WIZARD_STEPS.find((candidate) => candidate === from);
  if (!step) return fail('Unbekannter Schritt.');
  if (WIZARD_STEPS.indexOf(step) < WIZARD_STEPS.indexOf(ctx.state.step)) {
    return { ok: true, step: ctx.state.step };
  }
  const state: WizardState = { ...ctx.state, step: nextWizardStep(step, ctx.state) };
  await saveWizard(ctx.admin, ctx.orgId, state);
  return { ok: true, step: state.step };
}

/**
 * The wizard is done — finished or skipped — and is not shown again. Leads to
 * the chat channel's "Test" tab (when the wizard created one and `target` asks
 * for it) or into the inbox.
 */
export async function finishWizard(target: 'test' | 'inbox'): Promise<void> {
  const ctx = await wizardContext();
  if (!ctx) redirect('/');
  await saveWizard(ctx.admin, ctx.orgId, { ...ctx.state, step: 'done' }, { done: true });
  if (target === 'test' && ctx.state.channelId) {
    redirect(`/settings/channels/${ctx.state.channelId}?org=${ctx.orgId}&tab=test`);
  }
  redirect(`/inbox?org=${ctx.orgId}`);
}
