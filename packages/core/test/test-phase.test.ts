import { describe, expect, it } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  PAYMENT_GATE_MESSAGES,
  TEST_CAP_REPLY,
  TEST_PHASE_DAILY_MESSAGES,
  fixedFeesInMonth,
  loadFreeUsage,
  loadOrgTestUsage,
  loadPaymentGate,
  testCapReached,
  wasFree,
  type FreeUsage,
} from '../src/test-phase.js';

// The test phase of a self-registered organization and the payment gate
// (Phase 16b, migration 0051). Every reader here has to behave on a database
// that does not have the migration yet: unknown = no cap, nothing free, no gate.

type RpcResult = { data: unknown; error: { code: string } | null };

function clientAnswering(answer: RpcResult | (() => never)): {
  client: SupabaseClient;
  calls: [string, unknown][];
} {
  const calls: [string, unknown][] = [];
  const client = {
    async rpc(name: string, args: unknown) {
      calls.push([name, args]);
      return typeof answer === 'function' ? answer() : answer;
    },
  } as unknown as SupabaseClient;
  return { client, calls };
}

const MISSING: RpcResult = { data: null, error: { code: 'PGRST202' } };

describe('loadOrgTestUsage', () => {
  it('reads the row the function returns (PostgREST wraps it in a list)', async () => {
    const fake = clientAnswering({
      data: [{ in_test_phase: true, messages_last_day: 17 }],
      error: null,
    });
    expect(await loadOrgTestUsage(fake.client, 'org-1')).toEqual({
      inTestPhase: true,
      messagesLastDay: 17,
    });
    expect(fake.calls).toEqual([['org_test_usage', { p_org_id: 'org-1' }]]);
  });

  it('also takes a single object, and a count that arrives as text', async () => {
    const fake = clientAnswering({
      data: { in_test_phase: false, messages_last_day: '3' },
      error: null,
    });
    expect(await loadOrgTestUsage(fake.client, 'org-1')).toEqual({
      inTestPhase: false,
      messagesLastDay: 3,
    });
  });

  it('is unknown before the migration, on an error and when the call itself fails', async () => {
    expect(await loadOrgTestUsage(clientAnswering(MISSING).client, 'org-1')).toBeNull();
    expect(await loadOrgTestUsage(clientAnswering({ data: [], error: null }).client, 'org-1')).toBeNull();
    expect(
      await loadOrgTestUsage(
        clientAnswering(() => {
          throw new Error('network');
        }).client,
        'org-1'
      )
    ).toBeNull();
  });
});

describe('testCapReached', () => {
  const at = (messagesLastDay: number, inTestPhase = true) => ({ inTestPhase, messagesLastDay });

  it('unknown usage never holds a test back', () => {
    expect(testCapReached(null, false)).toBe(false);
    expect(testCapReached(null, true)).toBe(false);
  });

  it('outside the test phase there is no cap', () => {
    expect(testCapReached(at(100_000, false), false)).toBe(false);
    expect(testCapReached(at(100_000, false), true)).toBe(false);
  });

  it('the web app asks BEFORE it stores: the 50th message passes, the 51st does not', () => {
    expect(testCapReached(at(TEST_PHASE_DAILY_MESSAGES - 1), false)).toBe(false);
    expect(testCapReached(at(TEST_PHASE_DAILY_MESSAGES), false)).toBe(true);
  });

  it('the worker asks AFTER the message is stored and comes to the same answer', () => {
    // the 50th message is in the count when the worker looks
    expect(testCapReached(at(TEST_PHASE_DAILY_MESSAGES), true)).toBe(false);
    expect(testCapReached(at(TEST_PHASE_DAILY_MESSAGES + 1), true)).toBe(true);
  });

  it('the notice names the limit', () => {
    expect(TEST_CAP_REPLY).toContain(`${TEST_PHASE_DAILY_MESSAGES} Nachrichten in 24 Stunden`);
  });
});

describe('loadFreeUsage', () => {
  it.each([
    ['infinity', { kind: 'open' }],
    ['-infinity', { kind: 'none' }],
    ['2026-12-03T08:15:00+00:00', { kind: 'until', iso: '2026-12-03T08:15:00+00:00' }],
  ] as const)('%s', async (value, expected) => {
    const fake = clientAnswering({ data: value, error: null });
    expect(await loadFreeUsage(fake.client, 'org-1')).toEqual(expected);
    expect(fake.calls).toEqual([['billing_free_until', { p_org_id: 'org-1' }]]);
  });

  it('nothing is free when the answer is missing or unreadable', async () => {
    expect(await loadFreeUsage(clientAnswering(MISSING).client, 'org-1')).toEqual({ kind: 'none' });
    expect(await loadFreeUsage(clientAnswering({ data: null, error: null }).client, 'o')).toEqual({
      kind: 'none',
    });
    expect(await loadFreeUsage(clientAnswering({ data: 'bald', error: null }).client, 'o')).toEqual({
      kind: 'none',
    });
    // another function's rows (a test double that answers every call alike)
    expect(await loadFreeUsage(clientAnswering({ data: [{ a: 1 }], error: null }).client, 'o')).toEqual({
      kind: 'none',
    });
  });
});

describe('wasFree', () => {
  it('nothing, everything, or everything before the moment the test phase ended', () => {
    expect(wasFree({ kind: 'none' }, '2026-12-01T00:00:00Z')).toBe(false);
    expect(wasFree({ kind: 'open' }, '2026-12-01T00:00:00Z')).toBe(true);
    const until: FreeUsage = { kind: 'until', iso: '2026-12-03T08:15:00Z' };
    expect(wasFree(until, '2026-12-03T08:14:59Z')).toBe(true);
    expect(wasFree(until, '2026-12-03T08:15:00Z')).toBe(false);
    expect(wasFree(until, '2026-12-04T00:00:00Z')).toBe(false);
    expect(wasFree(until, 'irgendwann')).toBe(false);
  });
});

describe('fixedFeesInMonth', () => {
  const NOV = ['2026-11-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z'] as const;
  const DEC = ['2026-12-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z'] as const;
  const JAN = ['2027-01-01T00:00:00.000Z', '2027-02-01T00:00:00.000Z'] as const;
  const signedUp = '2026-11-20T09:00:00.000Z';

  it('an organization without a test phase pays as it always did', () => {
    const none: FreeUsage = { kind: 'none' };
    // setup fee in the month the package started, base fee in every month
    expect(fixedFeesInMonth(none, signedUp, ...NOV)).toEqual({ charged: true, setupDue: true });
    expect(fixedFeesInMonth(none, signedUp, ...DEC)).toEqual({ charged: true, setupDue: false });
    // the month's first instant belongs to it, its last one to the next
    expect(fixedFeesInMonth(none, NOV[0], ...NOV).setupDue).toBe(true);
    expect(fixedFeesInMonth(none, NOV[1], ...NOV).setupDue).toBe(false);
  });

  it('nothing fixed while the test phase runs', () => {
    const open: FreeUsage = { kind: 'open' };
    for (const [from, to] of [NOV, DEC, JAN]) {
      expect(fixedFeesInMonth(open, signedUp, from, to)).toEqual({
        charged: false,
        setupDue: false,
      });
    }
  });

  it('fees start with the month the first channel went live — setup fee included', () => {
    const until: FreeUsage = { kind: 'until', iso: '2026-12-10T14:00:00.000Z' };
    // November lay wholly in the test phase
    expect(fixedFeesInMonth(until, signedUp, ...NOV)).toEqual({ charged: false, setupDue: false });
    // December: live on the 10th, the month counts in full, the setup fee is due now
    expect(fixedFeesInMonth(until, signedUp, ...DEC)).toEqual({ charged: true, setupDue: true });
    expect(fixedFeesInMonth(until, signedUp, ...JAN)).toEqual({ charged: true, setupDue: false });
  });

  it('live in the month of the sign-up: one setup fee, in that month', () => {
    const until: FreeUsage = { kind: 'until', iso: '2026-11-25T14:00:00.000Z' };
    expect(fixedFeesInMonth(until, signedUp, ...NOV)).toEqual({ charged: true, setupDue: true });
    expect(fixedFeesInMonth(until, signedUp, ...DEC)).toEqual({ charged: true, setupDue: false });
  });

  it('a package given after the test phase: its setup fee follows the package', () => {
    const until: FreeUsage = { kind: 'until', iso: '2026-11-25T14:00:00.000Z' };
    const later = '2026-12-15T09:00:00.000Z';
    expect(fixedFeesInMonth(until, later, ...NOV).setupDue).toBe(false);
    expect(fixedFeesInMonth(until, later, ...DEC).setupDue).toBe(true);
  });

  it('live exactly at the turn of the month: the month before stays free', () => {
    const until: FreeUsage = { kind: 'until', iso: DEC[0] };
    expect(fixedFeesInMonth(until, signedUp, ...NOV).charged).toBe(false);
    expect(fixedFeesInMonth(until, signedUp, ...DEC)).toEqual({ charged: true, setupDue: true });
  });

  it('dates that cannot be read never invent a setup fee', () => {
    expect(fixedFeesInMonth({ kind: 'none' }, 'irgendwann', ...NOV)).toEqual({
      charged: true,
      setupDue: false,
    });
    // an unreadable end of the test phase counts as "no test phase"
    expect(fixedFeesInMonth({ kind: 'until', iso: 'irgendwann' }, signedUp, ...NOV)).toEqual({
      charged: true,
      setupDue: true,
    });
  });
});

describe('loadPaymentGate', () => {
  it.each(['details', 'payment'] as const)('%s is missing', async (word) => {
    const fake = clientAnswering({ data: word, error: null });
    expect(await loadPaymentGate(fake.client, 'org-1')).toBe(word);
    expect(fake.calls).toEqual([['org_payment_gate', { p_org_id: 'org-1' }]]);
    expect(PAYMENT_GATE_MESSAGES[word]).toContain('Einstellungen → Abrechnung');
  });

  it('everything else is "go ahead" — the database trigger is what decides', async () => {
    expect(await loadPaymentGate(clientAnswering({ data: 'ok', error: null }).client, 'o')).toBe('ok');
    expect(await loadPaymentGate(clientAnswering(MISSING).client, 'o')).toBe('ok');
    expect(await loadPaymentGate(clientAnswering({ data: 'später', error: null }).client, 'o')).toBe(
      'ok'
    );
    expect(await loadPaymentGate(clientAnswering({ data: null, error: null }).client, 'o')).toBe('ok');
  });
});
