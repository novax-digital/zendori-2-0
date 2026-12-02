import 'server-only';
import {
  NO_WIZARD_STATUS,
  createLogger,
  identityStatusOf,
  knowledgeStatusOf,
  parseWizardState,
  type SupabaseClient,
  type WizardState,
  type WizardStatus,
} from '@zendori/core';

// The setup wizard, server side (Phase 16c, migration 0052,
// docs/onboarding-wizard.md): where the state lives and how it is read.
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
