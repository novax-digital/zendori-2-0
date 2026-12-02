// The setup wizard after the self sign-up (Phase 16c, docs/onboarding-wizard.md).
// Shown to the person who signed up, until they finish or skip it: a first
// agent with a chat channel (drafts), the website, the team. The page only
// loads where the wizard stands — the steps themselves run in the browser
// (components/onboarding/SetupWizard.tsx) through the actions next to this file.
import { redirect } from 'next/navigation';
import { firstNameOf, websiteSuggestionFromEmail, type WizardStep } from '@zendori/core';
import SetupWizard from '@/components/onboarding/SetupWizard';
import { sora } from '@/lib/fonts';
import { loadPendingWizard, loadWizardStatus } from '@/lib/onboarding';
import { createSupabaseServerClient } from '@/lib/supabase/server';

export const metadata = { title: 'Einrichtung', robots: { index: false } };

export default async function WelcomePage() {
  const supabase = await createSupabaseServerClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect('/login?next=/willkommen');

  // nothing to set up — the wizard is done, this is an invited colleague, or the
  // migration is not there yet: into the app
  const pending = await loadPendingWizard(supabase, user.id);
  if (!pending) redirect('/');
  const { orgId, state } = pending;

  const [{ data: org }, { data: agentRow }, { data: channelRow }, status] = await Promise.all([
    supabase.from('organizations').select('name').eq('id', orgId).maybeSingle(),
    state.agentId
      ? supabase.from('agents').select('id, name').eq('org_id', orgId).eq('id', state.agentId).maybeSingle()
      : Promise.resolve({ data: null }),
    state.channelId
      ? supabase.from('channels').select('id').eq('org_id', orgId).eq('id', state.channelId).maybeSingle()
      : Promise.resolve({ data: null }),
    loadWizardStatus(supabase, orgId, state),
  ]);
  // what the wizard created may have been deleted in the settings since
  const agent = (agentRow as { id: string; name: string } | null) ?? null;
  const channelId = (channelRow as { id: string } | null)?.id ?? null;
  // the website step belongs to the agent
  const step: WizardStep = state.step === 'website' && !agent ? 'team' : state.step;

  const metadataName = (user.user_metadata as { full_name?: unknown } | null)?.full_name;
  return (
    <SetupWizard
      fontClass={sora.variable}
      firstName={typeof metadataName === 'string' ? firstNameOf(metadataName) : ''}
      orgName={(org as { name?: string } | null)?.name?.trim() || 'dein Unternehmen'}
      websiteSuggestion={websiteSuggestionFromEmail(user.email) ?? ''}
      initial={{
        step,
        agent,
        channelId,
        website: agent ? state.websiteUrl : null,
        invited: state.invited,
        status,
      }}
    />
  );
}
