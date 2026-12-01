import type { SupabaseClient } from '@supabase/supabase-js';

// The test phase of a self-registered organization and the payment gate
// (Phase 16b, migration 0051, docs/signup.md).
//
// Test phase: from sign-up until the first channel goes live. Nothing is
// charged in it (billing_free_until, applied by billing_org_rollup), and the
// tab "Test" of a chat channel answers at most TEST_PHASE_DAILY_MESSAGES
// messages in 24 hours — free usage needs a ceiling. An organization the
// operator created has no test phase.
//
// Payment gate: an organization that is billed through Stripe can put a channel
// live only with billing details and a payment method on file. The database
// enforces it for members (trigger channels_require_payment); the web app asks
// first, to say so before a click fails.

/** Messages from the tab "Test" a test-phase organization may send in 24 hours. */
export const TEST_PHASE_DAILY_MESSAGES = 50;

export interface OrgTestUsage {
  /** Self-registered and no channel was ever live. */
  inTestPhase: boolean;
  /** Messages sent from the tab "Test" in the last 24 hours. */
  messagesLastDay: number;
}

/**
 * The test phase of one organization in numbers (service role). null = unknown:
 * migration 0051 is not applied yet, or the lookup failed. Callers treat
 * unknown as "no cap" — a broken counter must not stop a paying customer's test.
 */
export async function loadOrgTestUsage(
  admin: SupabaseClient,
  orgId: string
): Promise<OrgTestUsage | null> {
  try {
    const { data, error } = await admin.rpc('org_test_usage', { p_org_id: orgId });
    if (error) return null;
    const row = (Array.isArray(data) ? data[0] : data) as
      | { in_test_phase?: unknown; messages_last_day?: unknown }
      | null
      | undefined;
    if (!row) return null;
    return {
      inTestPhase: row.in_test_phase === true,
      messagesLastDay: Number(row.messages_last_day) || 0,
    };
  } catch {
    // never a reason to fail the caller: unknown means "no cap"
    return null;
  }
}

/**
 * Is the daily cap of the test phase used up? `countsCurrent` = the message in
 * question is already stored and therefore part of the count (the worker asks
 * after the fact, the web app before it stores).
 */
export function testCapReached(usage: OrgTestUsage | null, countsCurrent: boolean): boolean {
  if (!usage || !usage.inTestPhase) return false;
  return countsCurrent
    ? usage.messagesLastDay > TEST_PHASE_DAILY_MESSAGES
    : usage.messagesLastDay >= TEST_PHASE_DAILY_MESSAGES;
}

/** What the tester reads in the chat when the cap is reached. */
export const TEST_CAP_REPLY =
  `Das Tageslimit für Tests ist erreicht (${TEST_PHASE_DAILY_MESSAGES} Nachrichten in 24 Stunden). ` +
  'Später geht es weiter. Sobald dein erster Kanal live ist, gibt es kein Limit mehr.';

// --- until when usage is free ------------------------------------------------------

/**
 * `none`  nothing is free (an organization the operator created)
 * `open`  the test phase is running: everything so far is free
 * `until` the test phase ended at `iso`: usage before that moment was free
 */
export type FreeUsage = { kind: 'none' } | { kind: 'open' } | { kind: 'until'; iso: string };

/** Reads billing_free_until (service role). Unknown (before 0051, on an error) = nothing is free. */
export async function loadFreeUsage(admin: SupabaseClient, orgId: string): Promise<FreeUsage> {
  const { data, error } = await admin.rpc('billing_free_until', { p_org_id: orgId });
  if (error || typeof data !== 'string') return { kind: 'none' };
  if (data === 'infinity') return { kind: 'open' };
  if (data === '-infinity') return { kind: 'none' };
  return Number.isFinite(Date.parse(data)) ? { kind: 'until', iso: data } : { kind: 'none' };
}

/** Was something that happened at `iso` free of charge? */
export function wasFree(free: FreeUsage, iso: string): boolean {
  if (free.kind === 'none') return false;
  if (free.kind === 'open') return true;
  const at = Date.parse(iso);
  return Number.isFinite(at) && at < Date.parse(free.iso);
}

/**
 * Which fixed fees of a package count in one month (`fromIso` ≤ t < `toIso`).
 *
 * A self-registered organization pays nothing before its first channel is
 * live — no usage (billing_org_rollup) and no fixed fees either: a month that
 * lies wholly in the test phase carries no base fee. The month in which the
 * first channel went live counts in full, like the fee of a channel (0045).
 *
 * The one-time setup fee is due in the month the package started — or, where
 * that month was free, in the month the test phase ended. For an organization
 * without a test phase this is the rule as it always was.
 */
export function fixedFeesInMonth(
  free: FreeUsage,
  startedAtIso: string,
  fromIso: string,
  toIso: string
): { charged: boolean; setupDue: boolean } {
  const from = Date.parse(fromIso);
  const to = Date.parse(toIso);
  const ended = free.kind === 'until' ? Date.parse(free.iso) : Number.NaN;
  const freeUntil =
    free.kind === 'open'
      ? Number.POSITIVE_INFINITY
      : Number.isFinite(ended)
        ? ended
        : Number.NEGATIVE_INFINITY;
  if (freeUntil >= to) return { charged: false, setupDue: false };
  const setupAt = Math.max(Date.parse(startedAtIso), freeUntil);
  return { charged: true, setupDue: Number.isFinite(setupAt) && setupAt >= from && setupAt < to };
}

// --- payment details before a channel goes live ---------------------------------------

/** `details` = billing details missing or incomplete, `payment` = no payment method. */
export type PaymentGate = 'ok' | 'details' | 'payment';

/** SQLSTATE of the 0051 trigger that holds a member's activation back. */
export const PAYMENT_REQUIRED_CODE = 'ZP001';

/**
 * May this organization put a channel live? Works with a member's own client
 * and with the service role. Before migration 0051 — and when the question
 * cannot be asked — the answer is 'ok': the database trigger is the one that
 * decides, this only saves the user a failing click.
 */
export async function loadPaymentGate(client: SupabaseClient, orgId: string): Promise<PaymentGate> {
  const { data, error } = await client.rpc('org_payment_gate', { p_org_id: orgId });
  if (error) return 'ok';
  return data === 'details' || data === 'payment' ? data : 'ok';
}

/** One sentence for the member, per missing part. */
export const PAYMENT_GATE_MESSAGES: Record<Exclude<PaymentGate, 'ok'>, string> = {
  details:
    'Bevor ein Kanal live geht, brauchen wir deine Rechnungsdaten und eine Zahlungsart (Einstellungen → Abrechnung → Rechnungsdaten).',
  payment:
    'Bevor ein Kanal live geht, brauchen wir noch eine Zahlungsart (Einstellungen → Abrechnung → Rechnungsdaten).',
};
