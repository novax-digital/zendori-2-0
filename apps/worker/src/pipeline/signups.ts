import { isMissingRelationError, type SupabaseClient } from '@zendori/core';

// Self sign-up (Phase 16b, migration 0051): a request whose link was never
// used holds a name, a company and an e-mail address of somebody who did not
// become a customer. It is removed once the link has been dead for a while.
// Confirmed sign-ups stay — they are the organization's registration record and
// go with the organization.

/** How long an unconfirmed sign-up is kept after its link expired. */
export const SIGNUP_KEEP_AFTER_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000;

export async function pruneSignups(
  supabase: SupabaseClient,
  nowMs: number = Date.now()
): Promise<void> {
  const { error } = await supabase
    .from('signups')
    .delete()
    .is('completed_at', null)
    .lt('expires_at', new Date(nowMs - SIGNUP_KEEP_AFTER_EXPIRY_MS).toISOString());
  if (error && !isMissingRelationError(error)) throw error;
}
