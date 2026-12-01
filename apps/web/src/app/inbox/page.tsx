import { z } from 'zod';
import type { HandoffReason } from '@zendori/core';
import { requireActiveOrg } from '@/lib/org';
import { createSupabaseServerClient } from '@/lib/supabase/server';
import { getSessionUser } from '@/lib/supabase/session';
import {
  getConversationDetail,
  getHubspotSidebarInfo,
  listCannedResponses,
  listChannels,
  listConversations,
  listMembers,
} from '@/lib/inbox/queries';
import { listTicketsForConversation } from '@/lib/tickets/queries';
import { listConversationActionRuns } from '@/lib/api-integration/queries';
import type { InboxFilters } from '@/lib/inbox/types';
import DismissibleBanners from '@/components/DismissibleBanners';
import ActionRuns from '@/components/inbox/ActionRuns';
import AiWorkingHint from '@/components/inbox/AiWorkingHint';
import Composer from '@/components/inbox/Composer';
import ContextSidebar from '@/components/inbox/ContextSidebar';
import ConversationList from '@/components/inbox/ConversationList';
import ConversationView from '@/components/inbox/ConversationView';
import FilterBar from '@/components/inbox/FilterBar';
import RealtimeRefresher from '@/components/inbox/RealtimeRefresher';
import { ReplyOutbox } from '@/components/inbox/ReplyOutbox';
import SuggestedReply from '@/components/inbox/SuggestedReply';
import { allowedChannelIds, canEditArea, canViewArea } from '@zendori/core';
import NoAccessPanel from '@/components/NoAccessPanel';
import { EmptyState } from '@/components/ui/Layout';

type InboxSearchParams = {
  org?: string;
  c?: string;
  status?: string;
  channel?: string;
  q?: string;
  error?: string;
  notice?: string;
};

function parseFilters(status?: string, channel?: string, q?: string): InboxFilters {
  const parsedStatus =
    status === 'open' || status === 'pending' || status === 'resolved' || status === 'hubspot_sent'
      ? status
      : 'all';
  const parsedChannel = channel && z.uuid().safeParse(channel).success ? channel : 'all';
  const parsedQ = typeof q === 'string' ? q.trim().slice(0, 200) : '';
  return { status: parsedStatus, channelId: parsedChannel, q: parsedQ };
}

/** Neutral fallback when no (non-suppressed) handoff event exists for the conversation. */
const HANDOFF_HINT_FALLBACK = 'Bot pausiert — Konversation liegt beim Team.';

// German hint per §6 handoff reason. 'intake' fires for "Reine Annahme" agents;
// 'manual' is refined to "von Ihnen" when triggered_by matches the viewer.
const HANDOFF_HINTS: Record<HandoffReason, string> = {
  low_confidence: 'Vom Bot übergeben — geringe Sicherheit der KI-Antwort.',
  user_request: 'Vom Bot übergeben — Kunde wünscht einen Menschen.',
  keyword: 'Vom Bot übergeben — Eskalations-Begriff erkannt.',
  manual: 'Bot pausiert — von einem Mitarbeiter übernommen.',
  intake: 'Anliegen aufgenommen — an das Team übergeben (reine Annahme).',
};

/**
 * Resolves why a mode='human' conversation was handed off, from the newest
 * handoff_events row. Suppressed events (0018) never flipped the mode, so they
 * must not masquerade as the cause; pre-0018 rows have outcome NULL and count.
 */
async function resolveHandoffHint(orgId: string, conversationId: string): Promise<string> {
  const supabase = await createSupabaseServerClient();
  const { data } = await supabase
    .from('handoff_events')
    .select('reason, triggered_by')
    .eq('org_id', orgId)
    .eq('conversation_id', conversationId)
    .or('outcome.is.null,outcome.neq.suppressed')
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (!data) return HANDOFF_HINT_FALLBACK;

  const row = data as { reason: string; triggered_by: string | null };
  if (row.reason === 'manual' && row.triggered_by) {
    const user = await getSessionUser();
    if (user?.id === row.triggered_by) return 'Bot pausiert — von Ihnen übernommen.';
  }
  // defensive lookup: the reason column could grow values this UI predates
  const hint = (HANDOFF_HINTS as Record<string, string | undefined>)[row.reason];
  return hint ?? HANDOFF_HINT_FALLBACK;
}

/**
 * Render guard for the "AI is working" hint: only for fresh rows, so a message
 * stuck in processing_state='pending' (worker down, deploy skew) cannot pin the
 * hint forever. Must stay in sync with MAX_AGE_MS in AiWorkingHint.
 */
const AI_WORKING_MAX_AGE_MS = 3 * 60_000;

export default async function InboxPage({
  searchParams,
}: {
  searchParams: Promise<InboxSearchParams>;
}) {
  const params = await searchParams;
  const { orgId, access } = await requireActiveOrg(params.org);
  if (!canViewArea(access, 'inbox')) return <NoAccessPanel title="Inbox" />;
  const scopedChannelIds = allowedChannelIds(access);
  const filters = parseFilters(params.status, params.channel, params.q);
  const selectedId = params.c;

  const [conversations, channels, members, cannedResponses, detail, hubspot, tickets] =
    await Promise.all([
      listConversations(orgId, filters, scopedChannelIds),
      listChannels(orgId, scopedChannelIds),
      listMembers(orgId),
      listCannedResponses(orgId),
      selectedId ? getConversationDetail(orgId, selectedId, scopedChannelIds) : Promise.resolve(null),
      getHubspotSidebarInfo(orgId),
      // Phase 11: the conversation's tickets (chips + "Ticket anlegen")
      selectedId ? listTicketsForConversation(orgId, selectedId) : Promise.resolve([]),
    ]);
  // Phase 13: data-action runs of the open conversation (loaded only after the
  // detail passed its channel-scope check).
  const actionRuns = detail ? await listConversationActionRuns(orgId, detail.conversation.id) : [];
  const openTicket = tickets.find((t) => t.status !== 'resolved') ?? null;
  const canOpenTickets = canViewArea(access, 'tickets');

  // Why the bot stopped answering (C29) — only loaded for handed-off conversations.
  const handoffHint =
    detail && detail.conversation.mode === 'human'
      ? await resolveHandoffHint(orgId, detail.conversation.id)
      : null;

  // "AI is working" (C30): newest message is an unprocessed customer message on
  // a bot-mode conversation whose channel has an active agent, and no draft yet.
  const newestMessage =
    detail && detail.messages.length > 0 ? detail.messages[detail.messages.length - 1] : null;
  const aiWorking = Boolean(
    detail &&
      !detail.draft &&
      detail.conversation.mode === 'bot' &&
      detail.agent?.is_active === true &&
      newestMessage &&
      newestMessage.direction === 'in' &&
      newestMessage.sender_type === 'contact' &&
      newestMessage.processing_state === 'pending' &&
      Date.now() - Date.parse(newestMessage.created_at) < AI_WORKING_MAX_AGE_MS
  );

  return (
    <div className="inbox-shell">
      <RealtimeRefresher orgId={orgId} />
      {/* Own channel, and only once a run exists: before migration 0035 the
          table is not in the realtime publication, and a failing subscription
          must never take the inbox's main channel down with it. */}
      {actionRuns.length > 0 ? (
        <RealtimeRefresher orgId={orgId} tables={['action_runs']} channelKey="inbox-actions" />
      ) : null}

      <DismissibleBanners error={params.error} notice={params.notice} className="inbox-banners" />

      <div className="inbox-layout">
        <section className="inbox-col inbox-col--list" aria-label="Konversationsliste">
          <FilterBar
            orgId={orgId}
            channels={channels}
            filters={filters}
            selectedConversationId={selectedId}
            showHubspotStatus={hubspot.active}
          />
          <ConversationList
            items={conversations}
            orgId={orgId}
            filters={filters}
            selectedId={selectedId}
          />
        </section>

        <section className="inbox-col inbox-col--thread" aria-label="Konversation">
          {detail ? (
            // one outbox per conversation: a reply shows in the thread while it is sent
            <ReplyOutbox key={detail.conversation.id}>
              <ConversationView
                detail={detail}
                orgId={orgId}
                openTicket={openTicket}
                canOpenTickets={canOpenTickets}
                filterStatus={filters.status}
                filterChannel={filters.channelId}
                filterQ={filters.q}
              />
              <div className="inbox-reply">
                <ActionRuns
                  runs={actionRuns}
                  orgId={orgId}
                  conversationId={detail.conversation.id}
                  canDecide={canEditArea(access, 'inbox')}
                  filterStatus={filters.status}
                  filterChannel={filters.channelId}
                  filterQ={filters.q}
                />
                {detail.draft ? (
                  <SuggestedReply
                    key={detail.draft.id}
                    draft={detail.draft}
                    agent={detail.agent}
                    orgId={orgId}
                    conversationId={detail.conversation.id}
                    mode={detail.conversation.mode}
                    pausedHint={handoffHint}
                    filterStatus={filters.status}
                    filterChannel={filters.channelId}
                    filterQ={filters.q}
                  />
                ) : handoffHint ? (
                  // handed off without a draft (e.g. reason='intake'): show the
                  // reason at conversation level instead of nothing
                  <div className="inbox-inline-hint">{handoffHint}</div>
                ) : aiWorking && newestMessage ? (
                  <AiWorkingHint key={newestMessage.id} createdAt={newestMessage.created_at} />
                ) : null}
                <Composer
                  key={detail.conversation.id}
                  orgId={orgId}
                  conversationId={detail.conversation.id}
                  channelType={detail.channel?.type}
                  cannedResponses={cannedResponses}
                />
              </div>
            </ReplyOutbox>
          ) : (
            <div className="inbox-blank">
              {selectedId ? (
                <EmptyState
                  title="Konversation nicht gefunden"
                  text="Sie wurde gelöscht oder gehört zu einem Kanal, den du nicht sehen darfst."
                />
              ) : (
                <EmptyState
                  title="Keine Konversation ausgewählt"
                  text="Wähle links eine Konversation aus."
                />
              )}
            </div>
          )}
        </section>

        <aside className="inbox-col inbox-col--context" aria-label="Kontext">
          <div className="inbox-head">
            <h2>Details</h2>
          </div>
          {detail ? (
            <ContextSidebar
              tickets={tickets}
              canOpenTickets={canOpenTickets}
              key={detail.conversation.id}
              orgId={orgId}
              detail={detail}
              members={members}
              hubspot={hubspot}
              filterStatus={filters.status}
              filterChannel={filters.channelId}
              filterQ={filters.q}
            />
          ) : (
            <p className="inbox-context-empty muted small">Keine Konversation ausgewählt.</p>
          )}
        </aside>
      </div>
    </div>
  );
}
