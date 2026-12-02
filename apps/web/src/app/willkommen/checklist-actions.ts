'use server';

import { z } from 'zod';
import type { SupabaseClient, WizardState } from '@zendori/core';
import { loadOnboarding, saveWizard } from '@/lib/onboarding';
import { createSupabaseAdminClient } from '@/lib/supabase/admin';
import { createSupabaseServerClient } from '@/lib/supabase/server';

// The two things a person can do to the checklist at the bottom right (Phase
// 16d): tick "Kanal testen" by hand, and put the list away for good. Everything
// else on it ticks itself (app/api/onboarding/checklist reads what exists).
//
// As with the wizard, the state is written with the service role — after the
// row was read with the caller's own session, which only shows it to the person
// it belongs to.

async function change(
  orgId: string,
  patch: (state: WizardState, now: string) => WizardState
): Promise<{ ok: boolean }> {
  if (!z.uuid().safeParse(orgId).success) return { ok: false };
  const supabase: SupabaseClient = await createSupabaseServerClient();
  // a write path: ask the auth server
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false };
  const row = await loadOnboarding(supabase, user.id, orgId);
  if (!row) return { ok: false };
  const admin = createSupabaseAdminClient();
  if (!admin) return { ok: false };
  return { ok: await saveWizard(admin, row.orgId, patch(row.state, new Date().toISOString())) };
}

/** "Kanal testen" is done — said by the person, for a test Zendori cannot see. */
export async function markSetupTested(orgId: string): Promise<{ ok: boolean }> {
  return change(orgId, (state, now) => ({ ...state, testedAt: state.testedAt ?? now }));
}

/** The checklist is finished or not wanted: it is not shown again. */
export async function closeSetupChecklist(orgId: string): Promise<{ ok: boolean }> {
  return change(orgId, (state, now) => ({
    ...state,
    checklistClosedAt: state.checklistClosedAt ?? now,
  }));
}
