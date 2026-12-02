import { NextResponse } from 'next/server';
import { z } from 'zod';
import type { SetupChecklist } from '@zendori/core';
import { loadSetupChecklist } from '@/lib/onboarding';
import { createSupabaseServerClient } from '@/lib/supabase/server';
import { getSessionUser } from '@/lib/supabase/session';

// What the app shell asks to show the checklist at the bottom right (Phase 16d,
// components/onboarding/SetupChecklist.tsx): first agent, first channel, team
// invited, channel tried out. Signed-in members only (the middleware redirects
// everybody else); the answer is "nothing" unless the caller signed up the
// organization themselves and has neither finished the list nor put it away.
//
// Everything is read with the member's own session: the onboarding row (RLS: it
// is theirs alone) and the counts of what the organization has. Nothing is
// written here — ticking and closing are server actions
// (app/willkommen/checklist-actions.ts).

export const dynamic = 'force-dynamic';

function answer(checklist: SetupChecklist | null): NextResponse {
  return NextResponse.json({ checklist }, { headers: { 'cache-control': 'no-store' } });
}

export async function GET(request: Request): Promise<NextResponse> {
  const requested = new URL(request.url).searchParams.get('org') ?? '';
  if (requested !== '' && !z.uuid().safeParse(requested).success) return answer(null);

  const user = await getSessionUser();
  if (!user) return answer(null);

  const supabase = await createSupabaseServerClient();
  // with ?org= only that organization's list (never another one's while the
  // member looks at a different organization); without it, the member's own
  return answer(await loadSetupChecklist(supabase, user.id, requested || undefined));
}
