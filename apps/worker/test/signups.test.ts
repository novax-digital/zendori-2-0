import { describe, expect, it } from 'vitest';
import type { SupabaseClient } from '@zendori/core';
import { SIGNUP_KEEP_AFTER_EXPIRY_MS, pruneSignups } from '../src/pipeline/signups.js';
import { createMemoryDb } from './memory-supabase.js';

// Migration 0051: a sign-up whose link was never used holds a name, a company
// and an e-mail address of somebody who did not become a customer. Pins that
// such rows go — and that the registration record of a customer never does.

const NOW = Date.parse('2026-12-10T10:00:00Z');
const DAY = 24 * 60 * 60 * 1000;
const iso = (ms: number): string => new Date(ms).toISOString();

function signup(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    email: `${id}@beispiel.de`,
    name: 'Max Mustermann',
    company: 'Beispiel GmbH',
    token_hash: id.padEnd(64, '0'),
    expires_at: iso(NOW + DAY),
    completed_at: null,
    org_id: null,
    user_id: null,
    ...overrides,
  };
}

describe('pruneSignups', () => {
  it('removes unconfirmed sign-ups a week after their link expired, and only those', async () => {
    const db = createMemoryDb({
      signups: [
        // link still valid
        signup('open'),
        // expired yesterday: kept for now (somebody may still ask what happened)
        signup('expired-recently', { expires_at: iso(NOW - DAY) }),
        // expired exactly a week ago: the boundary stays
        signup('expired-at-the-limit', { expires_at: iso(NOW - SIGNUP_KEEP_AFTER_EXPIRY_MS) }),
        // expired more than a week ago
        signup('expired-long-ago', { expires_at: iso(NOW - SIGNUP_KEEP_AFTER_EXPIRY_MS - 1) }),
        // the row of an address that already had an account is born expired
        signup('known-address', { expires_at: iso(NOW - 30 * DAY) }),
        // a customer's registration record: old link, but confirmed
        signup('customer', {
          expires_at: iso(NOW - 300 * DAY),
          completed_at: iso(NOW - 301 * DAY),
          org_id: 'org-1',
          user_id: 'user-1',
        }),
      ],
    });

    await pruneSignups(db.client, NOW);

    expect(db.rows('signups').map((row) => row.id)).toEqual([
      'open',
      'expired-recently',
      'expired-at-the-limit',
      'customer',
    ]);
  });

  it('does nothing and does not fail before the migration', async () => {
    const missing = { code: '42P01', message: 'relation "public.signups" does not exist' };
    const query = {
      delete: () => query,
      is: () => query,
      lt: async () => ({ data: null, error: missing }),
    };
    const client = { from: () => query } as unknown as SupabaseClient;
    await expect(pruneSignups(client, NOW)).resolves.toBeUndefined();
  });

  it('any other database error is raised, so the scan logs it', async () => {
    const query = {
      delete: () => query,
      is: () => query,
      lt: async () => ({ data: null, error: { code: '57014', message: 'canceling statement' } }),
    };
    const client = { from: () => query } as unknown as SupabaseClient;
    await expect(pruneSignups(client, NOW)).rejects.toMatchObject({ code: '57014' });
  });
});
