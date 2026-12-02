import 'server-only';
import {
  NO_WIZARD_STATUS,
  checklistItems,
  createLogger,
  identityStatusOf,
  knowledgeStatusOf,
  parseWizardState,
  type ChecklistFacts,
  type SetupChecklist,
  type SupabaseClient,
  type WizardState,
  type WizardStatus,
} from '@zendori/core';

// The setup wizard and the checklist that follows it, server side (Phase 16c/d,
// migration 0052, docs/onboarding-wizard.md): where the state lives and how it
// is read.
//
// One row per self-registered organization in `org_onboarding`. The person who
// signed up reads it with their own session (RLS: nobody else can); it is
// written with the service role only, by the wizard's actions after they
// checked the session. Before the migration the table does not exist — every
// reader here then answers "no wizard", and the app behaves as before.

const log = createLogger('onboarding');

export interface PendingWizard {
  orgId: string;
  state: WizardState;
}

/** The wizard that is waiting for this person; null = none. */
export async function loadPendingWizard(
  supabase: SupabaseClient,
  userId: string
): Promise<PendingWizard | null> {
  const { data, error } = await supabase
    .from('org_onboarding')
    .select('org_id, wizard')
    .eq('user_id', userId)
    .is('wizard_done_at', null)
    .order('created_at', { ascending: true })
    .limit(1);
  if (error || !data || data.length === 0) return null;
  const row = data[0] as { org_id: string; wizard: unknown };
  return { orgId: row.org_id, state: parseWizardState(row.wizard) };
}

/**
 * Stores where the wizard stands; with `done` it will not be shown again.
 * Returns false when the row could not be written (the caller carries on — what
 * the step created exists either way).
 */
export async function saveWizard(
  admin: SupabaseClient,
  orgId: string,
  state: WizardState,
  options?: { done?: boolean }
): Promise<boolean> {
  const { error } = await admin
    .from('org_onboarding')
    .update({
      wizard: state,
      ...(options?.done ? { wizard_done_at: new Date().toISOString() } : {}),
    })
    .eq('org_id', orgId);
  if (error) {
    log.error({ orgId, code: (error as { code?: string }).code }, 'wizard state not saved');
    return false;
  }
  return true;
}

/**
 * What the worker has done with the website so far, read with the session of
 * the person who asked (their request, their organization's source).
 */
export async function loadWizardStatus(
  supabase: SupabaseClient,
  orgId: string,
  state: Pick<WizardState, 'promptRequestId' | 'sourceId'>
): Promise<WizardStatus> {
  const status: WizardStatus = { ...NO_WIZARD_STATUS };

  if (state.promptRequestId) {
    const { data } = await supabase
      .from('agent_prompt_requests')
      .select('state, error_code, applied_at, result')
      .eq('org_id', orgId)
      .eq('id', state.promptRequestId)
      .maybeSingle();
    Object.assign(
      status,
      identityStatusOf(
        (data as {
          state: string;
          error_code: string | null;
          applied_at: string | null;
          result: string | null;
        } | null) ?? null
      )
    );
  }

  if (state.sourceId) {
    const { data } = await supabase
      .from('kb_sources')
      .select('status')
      .eq('org_id', orgId)
      .eq('id', state.sourceId)
      .maybeSingle();
    status.knowledge = knowledgeStatusOf((data as { status: string } | null)?.status);
    if (status.knowledge === 'done') {
      const { count } = await supabase
        .from('kb_chunks')
        .select('id', { count: 'exact', head: true })
        .eq('source_id', state.sourceId);
      status.knowledgeParts = count ?? 0;
    }
  }
  return status;
}

// --- the checklist that follows the wizard (Phase 16d) -----------------------------------

export interface OnboardingRow {
  orgId: string;
  state: WizardState;
  /** The wizard was finished or skipped. */
  wizardDone: boolean;
}

/**
 * The onboarding row of this person — for one organization, or (without
 * `orgId`) the first one they have. Unlike loadPendingWizard it also answers
 * after the wizard is done: the checklist lives on.
 */
export async function loadOnboarding(
  supabase: SupabaseClient,
  userId: string,
  orgId?: string
): Promise<OnboardingRow | null> {
  let query = supabase
    .from('org_onboarding')
    .select('org_id, wizard, wizard_done_at')
    .eq('user_id', userId);
  if (orgId) query = query.eq('org_id', orgId);
  const { data, error } = await query.order('created_at', { ascending: true }).limit(1);
  if (error || !data || data.length === 0) return null;
  const row = data[0] as { org_id: string; wizard: unknown; wizard_done_at: string | null };
  return {
    orgId: row.org_id,
    state: parseWizardState(row.wizard),
    wizardDone: row.wizard_done_at !== null,
  };
}

/** What the organization has so far, counted with the member's own session (RLS). */
async function loadChecklistFacts(
  supabase: SupabaseClient,
  orgId: string
): Promise<ChecklistFacts> {
  const [agents, channels, members, conversations] = await Promise.all([
    supabase.from('agents').select('id', { count: 'exact', head: true }).eq('org_id', orgId),
    supabase
      .from('channels')
      .select('id, type, config')
      .eq('org_id', orgId)
      .order('created_at', { ascending: true }),
    supabase
      .from('org_members')
      .select('user_id', { count: 'exact', head: true })
      .eq('org_id', orgId),
    // any conversation, test or not: the first one shows that a channel works
    supabase.from('conversations').select('id', { count: 'exact', head: true }).eq('org_id', orgId),
  ]);
  // an old-style test channel (config.test) reaches no customer — it is not "a channel"
  const real = ((channels.data ?? []) as { id: string; type: string; config: unknown }[]).filter(
    (channel) => (channel.config as { test?: unknown } | null)?.test !== true
  );
  const chat = real.find(
    (channel) =>
      channel.type === 'chat' && (channel.config as { widget?: unknown } | null)?.widget === true
  );
  return {
    agents: agents.count ?? 0,
    channels: real.length,
    members: members.count ?? 0,
    conversations: conversations.count ?? 0,
    chatChannelId: chat?.id ?? null,
  };
}

/**
 * The checklist for the app shell: null when this person has none (they did
 * not sign up this organization), or when it was finished or put away.
 */
export async function loadSetupChecklist(
  supabase: SupabaseClient,
  userId: string,
  orgId?: string
): Promise<SetupChecklist | null> {
  const row = await loadOnboarding(supabase, userId, orgId);
  if (!row || row.state.checklistClosedAt !== null) return null;
  const facts = await loadChecklistFacts(supabase, row.orgId);
  return {
    orgId: row.orgId,
    items: checklistItems(row.orgId, facts, row.state),
    wizardOpen: !row.wizardDone,
  };
}
