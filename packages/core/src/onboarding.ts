import { z } from 'zod';
import type { MemberPermissions } from './permissions.js';

// The setup wizard of a self-registered organization (Phase 16c, migration
// 0052, docs/onboarding-wizard.md). Right after the sign-up it offers three
// things, each of which can be skipped:
//
//   agent     a first text agent and a chat channel for it — both as drafts
//   website   the customer's website: its pages become the agent's knowledge,
//             and the agent gets an identity written from the home page
//   team      invitations for colleagues
//
// After the wizard a checklist stays at the bottom right of the app (Phase 16d)
// until everything on it is done or it is put away: first agent, first channel,
// team invited, channel tried out.
//
// This module is the part the web app and the tests agree on: the stored state,
// the order of the steps, the rules for what a visitor may type, and what
// counts as done on the checklist. It is client-safe (no node imports) — the
// browser code imports it through the subpath `@zendori/core/onboarding`.

export const WIZARD_STEPS = ['agent', 'website', 'team', 'done'] as const;
export type WizardStep = (typeof WIZARD_STEPS)[number];

/** `org_onboarding.wizard`: what the wizard created and where it stands. */
export interface WizardState {
  /** The step that is shown next. `done` = the closing screen. */
  step: WizardStep;
  /** The agent the wizard created; null = not (yet) created, or skipped. */
  agentId: string | null;
  /** The chat channel (a draft) that belongs to it. */
  channelId: string | null;
  /** The website that is being read, as it was normalized. */
  websiteUrl: string | null;
  /** The knowledge source the website became (kb_sources). */
  sourceId: string | null;
  /** The identity the worker writes from the home page (agent_prompt_requests). */
  promptRequestId: string | null;
  /** Invitations the wizard sent. */
  invited: number;
  /** Checklist: "Kanal testen" was ticked by hand (ISO time); null = not. */
  testedAt: string | null;
  /** Checklist: put away or finished (ISO time) — it is not shown again. */
  checklistClosedAt: string | null;
}

export const EMPTY_WIZARD: WizardState = {
  step: 'agent',
  agentId: null,
  channelId: null,
  websiteUrl: null,
  sourceId: null,
  promptRequestId: null,
  invited: 0,
  testedAt: null,
  checklistClosedAt: null,
};

const wizardStateSchema = z.object({
  step: z.enum(WIZARD_STEPS).catch('agent'),
  agentId: z.uuid().nullable().catch(null),
  channelId: z.uuid().nullable().catch(null),
  websiteUrl: z.string().min(1).max(2000).nullable().catch(null),
  sourceId: z.uuid().nullable().catch(null),
  promptRequestId: z.uuid().nullable().catch(null),
  invited: z.number().int().min(0).max(10_000).catch(0),
  testedAt: z.string().min(1).max(40).nullable().catch(null),
  checklistClosedAt: z.string().min(1).max(40).nullable().catch(null),
});

/**
 * Reads the stored state. Never throws: an empty object (a fresh row), a
 * missing key or a hand-edited value yields the default for that key.
 */
export function parseWizardState(value: unknown): WizardState {
  const stored =
    typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const parsed = wizardStateSchema.safeParse({ ...EMPTY_WIZARD, ...stored });
  return parsed.success ? parsed.data : { ...EMPTY_WIZARD };
}

/**
 * The step that follows `from`. The website belongs to the agent (it feeds the
 * agent's knowledge and writes its identity), so without an agent it is left out.
 */
export function nextWizardStep(from: WizardStep, state: Pick<WizardState, 'agentId'>): WizardStep {
  if (from === 'agent') return state.agentId ? 'website' : 'team';
  if (from === 'website') return 'team';
  return 'done';
}

/** "Schritt 2 von 3" — the closing screen has no number. */
export const WIZARD_STEP_COUNT = 3;
export function wizardStepNumber(step: WizardStep): number | null {
  const index = WIZARD_STEPS.indexOf(step);
  return index >= 0 && index < WIZARD_STEP_COUNT ? index + 1 : null;
}

// --- step 1: agent and chat channel ---------------------------------------------

/** Same bounds as the agent editor. */
export const wizardAgentNameSchema = z.string().trim().min(2).max(80);

/** What the name field starts with — one click creates the agent. */
export const WIZARD_DEFAULT_AGENT_NAME = 'Support-Assistent';

/** The chat channel the wizard creates; it can be renamed in the settings. */
export const WIZARD_CHANNEL_NAME = 'Website-Chat';

/** A name that describes a role ("Support-Assistent") and not a persona ("Lisa"). */
function isRoleName(name: string): boolean {
  return /assisten|agent|bot|support|service|team|chat|hilfe|kundendienst|helpdesk/i.test(name);
}

/**
 * The identity a wizard-made agent starts with, so it is not empty: who it is
 * and how it behaves when it is unsure — nothing about the company that nobody
 * told us. Reading the website replaces it (as long as nobody edited it).
 */
export function starterIdentity(agentName: string, companyName: string): string {
  const name = agentName.trim();
  const company = companyName.trim() || 'dem Unternehmen';
  const who =
    name === '' || isRoleName(name)
      ? `Du bist der KI-Assistent von ${company}.`
      : `Du bist ${name}, der KI-Assistent von ${company}.`;
  return [
    who,
    'Du beantwortest Fragen von Kundinnen und Kunden freundlich, klar und knapp.',
    'Was du nicht sicher weißt, sagst du offen und verweist an das Team – du sagst nichts zu, was nicht gesichert ist.',
  ].join(' ');
}

// --- step 2: the website ----------------------------------------------------------

const LOCAL_HOST = /(^|\.)(localhost|local|internal|lan|home|corp|test|example|invalid)$/;

/**
 * What a person types into "Adresse deiner Website" as an address the worker
 * can read: `firma.de` becomes `https://firma.de/`. null = not a public web
 * address. (Whether the host really is public is checked again by the worker,
 * against the addresses it resolves to — this is the friendly first look.)
 */
export function normalizeWebsiteUrl(input: string): string | null {
  let value = input.trim();
  if (value === '' || value.length > 2000 || /\s/.test(value)) return null;
  // only `scheme://…` counts as a scheme — `firma.de:8080` is a host with a port
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) value = `https://${value}`;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username !== '' || url.password !== '') return null;
  const host = url.hostname.toLowerCase();
  // a name with a dot, no address literal (IPv6 comes in brackets), nothing local
  if (!host.includes('.') || host.startsWith('.') || host.endsWith('.')) return null;
  if (host.includes('[') || /^[0-9.]+$/.test(host)) return null;
  if (LOCAL_HOST.test(host)) return null;
  url.hash = '';
  const out = url.toString();
  return out.length <= 2000 ? out : null;
}

/** The host of a normalized address without "www." — for sentences like "Zendori liest firma.de". */
export function websiteLabel(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./i, '');
  } catch {
    return url;
  }
}

/** Mail providers: an address there says nothing about the sender's website. */
const MAILBOX_PROVIDERS = new Set([
  'gmail.com',
  'googlemail.com',
  'gmx.de',
  'gmx.net',
  'gmx.at',
  'gmx.ch',
  'gmx.com',
  'web.de',
  'outlook.com',
  'outlook.de',
  'hotmail.com',
  'hotmail.de',
  'live.com',
  'live.de',
  'msn.com',
  'yahoo.com',
  'yahoo.de',
  'icloud.com',
  'me.com',
  'mac.com',
  't-online.de',
  'magenta.de',
  'freenet.de',
  'aol.com',
  'aol.de',
  'posteo.de',
  'posteo.net',
  'mailbox.org',
  'proton.me',
  'protonmail.com',
  'pm.me',
  'tutanota.com',
  'tutanota.de',
  'tuta.io',
  'arcor.de',
  'online.de',
  '1und1.de',
  'vodafone.de',
  'o2online.de',
  'mail.de',
  'email.de',
  'yandex.com',
  'zoho.com',
  'bluewin.ch',
  'a1.net',
  'chello.at',
]);

/**
 * A guess for the website field from the sign-up address: `max@firma.de` →
 * `firma.de`. null for mailbox providers and anything that is not an address.
 */
export function websiteSuggestionFromEmail(email: string | null | undefined): string | null {
  const at = (email ?? '').lastIndexOf('@');
  if (at < 1) return null;
  const domain = (email ?? '').slice(at + 1).trim().toLowerCase();
  if (domain === '' || MAILBOX_PROVIDERS.has(domain)) return null;
  return normalizeWebsiteUrl(domain) === null ? null : domain;
}

// --- step 3: the team ---------------------------------------------------------------

/** Addresses per submit of the wizard's team step. */
export const WIZARD_MAX_INVITES = 5;

export const wizardInviteSchema = z.object({
  email: z
    .string()
    .trim()
    .toLowerCase()
    .pipe(z.email().max(254)),
  role: z.enum(['agent', 'admin']),
});
export type WizardInvite = z.infer<typeof wizardInviteSchema>;

/**
 * What a "Mitarbeiter" invited through the wizard may do: work in the inbox and
 * on tickets, on all channels. Everything else is switched on in the team
 * settings. (Admins need no list — they may do everything.)
 */
export const WIZARD_MEMBER_PERMISSIONS: MemberPermissions = {
  areas: { inbox: 'edit', tickets: 'edit' },
  channelIds: null,
};

// --- what the wizard shows while the worker reads the website --------------------------

export interface WizardStatus {
  /**
   * The identity written from the home page:
   * `working` the worker is at it · `applied` the agent has it · `kept` it was
   * written, but the agent's identity had been edited in the meantime and stays
   * · `failed` see `identityProblem` · `none` nothing was asked for.
   */
  identity: 'none' | 'working' | 'applied' | 'kept' | 'failed';
  /** Why it failed: the site did not answer, it says nothing, or something else. */
  identityProblem: 'unreachable' | 'empty' | 'other' | null;
  /** The text that was written, once it is there. */
  identityText: string | null;
  /** The website as a knowledge source of the agent. */
  knowledge: 'none' | 'working' | 'done' | 'failed';
  /** Text sections the pages were split into (once done). */
  knowledgeParts: number;
}

export const NO_WIZARD_STATUS: WizardStatus = {
  identity: 'none',
  identityProblem: null,
  identityText: null,
  knowledge: 'none',
  knowledgeParts: 0,
};

/** Is the worker still busy with the website? (The wizard keeps asking while it is.) */
export function wizardStatusPending(status: WizardStatus): boolean {
  return status.identity === 'working' || status.knowledge === 'working';
}

/** `agent_prompt_requests` → what the wizard says about the identity. */
export function identityStatusOf(
  row: { state: string; error_code: string | null; applied_at: string | null; result: string | null } | null
): Pick<WizardStatus, 'identity' | 'identityProblem' | 'identityText'> {
  if (!row) return { identity: 'none', identityProblem: null, identityText: null };
  if (row.state === 'succeeded') {
    return {
      identity: row.applied_at ? 'applied' : 'kept',
      identityProblem: null,
      identityText: row.result,
    };
  }
  if (row.state === 'failed') {
    const problem =
      row.error_code === 'website_unreachable'
        ? 'unreachable'
        : row.error_code === 'website_empty'
          ? 'empty'
          : 'other';
    return { identity: 'failed', identityProblem: problem, identityText: null };
  }
  return { identity: 'working', identityProblem: null, identityText: null };
}

/** `kb_sources.status` → what the wizard says about the knowledge. */
export function knowledgeStatusOf(status: string | null | undefined): WizardStatus['knowledge'] {
  if (status === 'indexed') return 'done';
  if (status === 'error') return 'failed';
  return status === 'pending' ? 'working' : 'none';
}

// --- the checklist that follows the wizard (Phase 16d) -----------------------------------

export const CHECKLIST_KEYS = ['agent', 'channel', 'team', 'test'] as const;
export type ChecklistKey = (typeof CHECKLIST_KEYS)[number];

/** What the organization has, counted with the member's own session. */
export interface ChecklistFacts {
  agents: number;
  /** Channels of any kind (old-style test channels left out). */
  channels: number;
  /** Members of the organization, the owner included. */
  members: number;
  /**
   * Conversations of the organization, test conversations included. The first
   * one shows that a channel works: a chat tried out in its "Test" tab, a mail
   * to an intake address, a call.
   */
  conversations: number;
  /** The first website chat — where "Kanal testen" leads; null = there is none. */
  chatChannelId: string | null;
}

export interface ChecklistItem {
  key: ChecklistKey;
  done: boolean;
  /** Where the item is done (open) or where its result lives (done). */
  href: string;
}

export interface SetupChecklist {
  orgId: string;
  items: ChecklistItem[];
  /** The wizard itself is not finished yet — the checklist offers the way back. */
  wizardOpen: boolean;
}

/**
 * The four items in their order. An agent and a channel are done when one
 * exists, the team when somebody besides the owner is in it, and "Kanal testen"
 * when a first conversation has come in, through whichever channel — or when
 * the owner ticked it by hand, because a channel can also be tried out where
 * Zendori sees nothing of it.
 *
 * The ticks follow what exists: nothing is stored for the first three, so they
 * need no bookkeeping and cannot disagree with the app.
 */
export function checklistItems(
  orgId: string,
  facts: ChecklistFacts,
  state: Pick<WizardState, 'testedAt'>
): ChecklistItem[] {
  const org = `org=${encodeURIComponent(orgId)}`;
  const hasAgent = facts.agents > 0;
  const hasChannel = facts.channels > 0;
  const hasTeam = facts.members > 1;
  const tested = state.testedAt !== null || facts.conversations > 0;
  return [
    {
      key: 'agent',
      done: hasAgent,
      href: hasAgent ? `/settings/agents?${org}` : `/settings/agents?${org}&panel=new`,
    },
    {
      key: 'channel',
      done: hasChannel,
      href: hasChannel ? `/settings/channels?${org}` : `/settings/channels?${org}&panel=new`,
    },
    {
      key: 'team',
      done: hasTeam,
      href: hasTeam ? `/settings/members?${org}` : `/settings/members?${org}&panel=invite`,
    },
    {
      key: 'test',
      done: tested,
      // the "Test" tab of the website chat; without one, the channels (a chat
      // has to be created first, or the channel is tested elsewhere and ticked)
      href: facts.chatChannelId
        ? `/settings/channels/${facts.chatChannelId}?${org}&tab=test`
        : `/settings/channels?${org}`,
    },
  ];
}

export function checklistComplete(items: Pick<ChecklistItem, 'done'>[]): boolean {
  return items.length > 0 && items.every((item) => item.done);
}

