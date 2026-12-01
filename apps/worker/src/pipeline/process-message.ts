// Full inbound message pipeline (CLAUDE.md §4/§6/§11). Runs in the worker off
// the pg-boss queue: classify → (extract + contact correction for email/form) →
// agent gate → retrieve (RAG) → draft → decide. Classification/extraction are
// inbox hygiene and always run; everything after is driven by the channel's
// assigned agent (0011): no agent = no drafts/auto-sends, intake_only =
// ticketise + hand off, draft_only = suggestions, autopilot = auto-send above
// the agent's confidence threshold (handoff on low confidence / wants-human /
// escalation keyword still wins). While a human owns the conversation the bot
// stays silent unless an agent explicitly requested a draft (metadata.force_draft).
// A TEST conversation (0050, tab "Test" of a chat channel) runs the same chain,
// with these differences: the assigned agent answers even while it is paused or
// only writes drafts, a write to the customer's own system always waits for a
// person, no ticket is opened, and HubSpot never hears about it.
// Message content is never logged (§7); the classification/extraction summaries
// stored in the DB are PII-free by prompt design and live in RLS-protected
// tables, not in logs.
import {
  AI_MODELS,
  EMBEDDING_MODEL,
  TRANSCRIBE_MODEL,
  classify,
  draft,
  extract,
  retrieveRelevantChunks,
  transcribeAudio,
  type AiRunStep,
  type ClassificationResult,
  type ExtractionResult,
  type KbChunkMatch,
} from '@zendori/ai';
import {
  DEFAULT_TICKET_FOLLOWUP_ACK_TEXT,
  type AutoAckTexts,
  type BusinessHours,
  type TicketAckTexts,
  autoAckTextsSchema,
  businessHoursSchema,
  renderTicketAckText,
  selectAutoAckText,
  selectTicketAckText,
  sendWhatsappTypingIndicator,
  ticketAckTextsSchema,
} from '@zendori/channels';
import type {
  AgentMode,
  ChannelType,
  ContentType,
  ConversationMode,
  ConversationPriority,
  HandoffReason,
  MessageDirection,
  ProcessingState,
  SenderType,
  SupabaseClient,
} from '@zendori/core';
import {
  hubspotRuleApplies,
  loadOrgTestUsage,
  parseHubspotSyncRules,
  requestConversationTicketsResync,
  testCapReached,
  type EscalationTarget,
} from '@zendori/core';
import { getServiceClient, isMissingColumnError } from '../db.js';
import {
  decideDraftAction,
  deliverBotReply,
  decideEscalation,
  matchesEscalationKeyword,
} from './handoff.js';
import { buildTicketSeed, ensureTicketForConversation, type TicketSeed } from './tickets.js';
import { prepareDraftActions } from './draft-actions.js';
import { resolveReleasedFiles } from './outbound-files.js';

/**
 * Default ticket categories (docs/legacy-analysis.md §2.4). v2 has no per-org
 * category list yet; the last entry is the catch-all category.
 */
const DEFAULT_CATEGORIES = ['Frage', 'Störung', 'Reklamation', 'Bestellung', 'Sonstiges'] as const;

/** Max characters of a chunk kept as a provenance snippet in ai_drafts.sources. */
const SNIPPET_MAX_CHARS = 200;

/** Prior turns mixed into the retrieval query (anaphoric follow-up context). */
const RETRIEVAL_CONTEXT_TURNS = 3;
const RETRIEVAL_CONTEXT_TURN_CHARS = 300;

/**
 * Grace window in which an audio message without its attachment row stays
 * 'pending' (webhook inserts the message before the media store finishes;
 * worst-case media window ≈ 16s download+upload — 2 min is comfortably above).
 */
const TRANSCRIBE_ATTACHMENT_GRACE_MS = 120_000;

// --- loaded row shapes (DB boundary, cast via `as unknown as`) ----------------

interface LoadedConversation {
  id: string;
  org_id: string;
  mode: ConversationMode;
  priority: ConversationPriority;
  contact_id: string | null;
  subject: string | null;
  /** 0050: started from the channel's "Test" tab (absent before the migration). */
  is_test?: boolean;
}

interface LoadedChannel {
  id: string;
  type: ChannelType;
  name: string;
  /** Assigned AI agent (0011); null = no drafts, no auto-sends. */
  agent_id: string | null;
}

/** The channel's assigned agent, resolved per message (0011). */
interface LoadedAgent {
  id: string;
  name: string;
  identity: string | null;
  mode: AgentMode;
  confidenceThreshold: number;
  isActive: boolean;
  /** 0018: OFF suppresses only the low_confidence handoff trigger. */
  handoffEnabled: boolean;
  /** agents.escalation_target (0031): 'human' (live handoff) | 'ticket' (no human). */
  escalationTarget: EscalationTarget;
}

interface LoadedMessage {
  id: string;
  org_id: string;
  conversation_id: string;
  channel_id: string;
  direction: MessageDirection;
  sender_type: SenderType;
  content: string;
  content_type: ContentType;
  /** Provider message id (e.g. Twilio SM…/MM…) — typing indicator reference. */
  external_id: string | null;
  metadata: Record<string, unknown>;
  processing_state: ProcessingState | null;
  created_at: string;
  conversation: LoadedConversation;
  channel: LoadedChannel;
}

interface LoadedContact {
  id: string;
  name: string | null;
  email: string | null;
  phone: string | null;
  company: string | null;
}

interface ExtractedContact {
  name: string | null;
  email: string | null;
  phone: string | null;
  company: string | null;
}

interface DraftSourceEntry {
  source_id: string;
  uri: string | null;
  snippet: string;
}

/**
 * Error carrying the failing pipeline step + ids so the queue handler can log a
 * precise ai_runs entry when retries are exhausted.
 */
export class PipelineError extends Error {
  constructor(
    public readonly step: AiRunStep,
    public readonly orgId: string,
    public readonly conversationId: string,
    cause: unknown
  ) {
    super(`pipeline step '${step}' failed`, { cause });
    this.name = 'PipelineError';
  }
}

const MESSAGE_COLUMNS =
  'id, org_id, conversation_id, channel_id, direction, sender_type, content, content_type, external_id, metadata, processing_state, created_at, ';
const CHANNEL_EMBED = 'channel:channels!inner(id, type, name, agent_id)';
const MESSAGE_SELECT =
  MESSAGE_COLUMNS +
  'conversation:conversations!inner(id, org_id, mode, priority, contact_id, subject, is_test), ' +
  CHANNEL_EMBED;
/** The same without conversations.is_test — the worker may run ahead of 0050. */
const MESSAGE_SELECT_PRE_0050 =
  MESSAGE_COLUMNS +
  'conversation:conversations!inner(id, org_id, mode, priority, contact_id, subject), ' +
  CHANNEL_EMBED;

/** What the ticket confirmation shows instead of a ticket number in a test. */
const TEST_TICKET_DISPLAY_ID = 'TEST';

/**
 * Process one inbound message. Idempotent: guards short-circuit anything that is
 * not a pending inbound customer message on a bot-mode conversation. Throws on
 * any step error so pg-boss retries; the queue handler marks the message
 * `skipped` + logs the failure once retries are exhausted.
 */
export async function processMessage(messageId: string): Promise<void> {
  const supabase = getServiceClient();

  let { data: messageData, error: loadError } = await supabase
    .from('messages')
    .select(MESSAGE_SELECT)
    .eq('id', messageId)
    .maybeSingle();
  if (loadError && (loadError as { code?: string }).code === '42703') {
    // conversations.is_test is 0050 — without it no conversation is a test
    ({ data: messageData, error: loadError } = await supabase
      .from('messages')
      .select(MESSAGE_SELECT_PRE_0050)
      .eq('id', messageId)
      .maybeSingle());
  }
  if (loadError) {
    // 42703 = channels.agent_id / agents not migrated yet (worker deployed
    // ahead of 0011). Return WITHOUT throwing so the message stays 'pending'
    // and the scan re-enqueues it once the migration lands — throwing would
    // exhaust retries and permanently mark it 'skipped'. Costs nothing: this
    // fails before any LLM call. Same skew pattern as 42P01 in scan.ts.
    if ((loadError as { code?: string }).code === '42703') return;
    throw loadError;
  }
  if (!messageData) return; // message vanished — nothing to do

  const message = messageData as unknown as LoadedMessage;
  const conv = message.conversation;
  const channel = message.channel;

  // Guards. Outbound messages must never carry a processing_state (DB
  // constraint messages_processing_state_only_inbound), so only ever write it
  // on inbound rows.
  if (message.direction !== 'in') return;
  if (message.processing_state !== 'pending') return; // already handled (idempotent)
  if (message.sender_type !== 'contact') {
    await markDone(supabase, message.id);
    return;
  }
  // §6: while a human owns the conversation the bot stays silent — UNLESS an
  // agent explicitly requested a draft (metadata.force_draft). In force-draft
  // mode we regenerate a suggestion only: never auto-send, never hand off.
  const forceDraft = conv.mode === 'human' && message.metadata.force_draft === true;
  if (conv.mode !== 'bot' && !forceDraft) {
    await markDone(supabase, message.id);
    // Phase 11b: a customer follow-up on a human-owned conversation reaches the
    // open ticket's HubSpot record as a note (ticket-stream rules apply).
    await requestConversationTicketsResync(supabase, {
      orgId: message.org_id,
      channelId: channel.id,
      conversationId: conv.id,
    });
    return;
  }

  const orgId = message.org_id;
  // Tried out from the channel's "Test" tab (0050): see the file header.
  const isTest = conv.is_test === true;
  const updatedMetadata: Record<string, unknown> = { ...message.metadata };
  // Consume the explicit-draft request: clear the flag so a stale value can
  // never re-trigger a bot draft after the agent keeps owning the conversation.
  if (forceDraft) delete updatedMetadata.force_draft;
  let currentStep: AiRunStep = 'classify';

  try {
    // The test phase of a self-registered organization is free, with a ceiling
    // (0051: 50 messages from the tab "Test" in 24 hours). The web app answers
    // a message above it with the limit notice and stores it as skipped; this
    // is the same rule for a message that reached the table some other way —
    // before any model is called. Unknown usage (before 0051) = no ceiling.
    if (isTest && testCapReached(await loadOrgTestUsage(supabase, orgId), true)) {
      await supabase
        .from('messages')
        .update({ processing_state: 'skipped', metadata: updatedMetadata })
        .eq('id', message.id);
      return;
    }

    // --- context loads -------------------------------------------------------
    const [orgName, agent, currentContact] = await Promise.all([
      loadOrgName(supabase, orgId),
      channel.agent_id ? loadAgent(supabase, channel.agent_id) : Promise.resolve(null),
      conv.contact_id ? loadContact(supabase, conv.contact_id) : Promise.resolve(null),
    ]);
    // A paused agent behaves like no agent: ticketising still runs, replies don't.
    // In a test it answers anyway — trying an agent out before it goes live is
    // what the test is for.
    const activeAgent = agent && (agent.isActive || isTest) ? agent : null;
    const agentIdentity = activeAgent?.identity ?? null;

    // Conversational channels: typing indicator + read receipt while the
    // pipeline runs (~10s felt like dead air — live WhatsApp feedback
    // 2026-07-21). Fire-and-forget; shows until the reply lands or 25s.
    if (channel.type === 'whatsapp' && message.external_id && conv.mode === 'bot') {
      void sendWhatsappTypingIndicator(supabase, {
        orgId,
        channelId: channel.id,
        inboundMessageSid: message.external_id,
      }).catch(() => undefined);
    }

    // --- 0. transcribe voice notes (2026-07-21) ------------------------------
    // Inbound audio (WhatsApp Sprachnachrichten) becomes text BEFORE the rest
    // of the funnel — classify/retrieve/draft all work off the transcript, and
    // the inbox shows it as the message content. Idempotent via
    // metadata.transcription (a retry after a later-step failure skips it).
    if (message.content_type === 'audio' && !message.metadata.transcription) {
      currentStep = 'transcribe';
      const transcribeStart = Date.now();
      const transcript = await transcribeInboundAudio(supabase, message);
      if (transcript === null) {
        // No audio attachment row (yet). The WhatsApp webhook inserts the
        // message BEFORE the media download/upload finishes, so a young message
        // may simply be racing the media store: leave it 'pending' — the scan
        // re-enqueues it (cheap; runs before any LLM call). Only a stale
        // message gets the terminal skip (its media download genuinely failed).
        const ageMs = Date.now() - Date.parse(message.created_at);
        if (Number.isFinite(ageMs) && ageMs < TRANSCRIBE_ATTACHMENT_GRACE_MS) return;
        await supabase
          .from('messages')
          .update({ processing_state: 'skipped', metadata: updatedMetadata })
          .eq('id', message.id);
        return;
      }
      if (transcript.text.length === 0) {
        // unusable audio — nothing to process, like spam
        await supabase
          .from('messages')
          .update({ processing_state: 'skipped', metadata: updatedMetadata })
          .eq('id', message.id);
        return;
      }
      message.content = transcript.text;
      updatedMetadata.transcription = {
        model: TRANSCRIBE_MODEL,
        duration_seconds: transcript.durationSeconds,
      };
      await supabase
        .from('messages')
        .update({ content: transcript.text, metadata: updatedMetadata })
        .eq('id', message.id);
      await logAiRun(supabase, {
        orgId,
        conversationId: conv.id,
        step: 'transcribe',
        model: TRANSCRIBE_MODEL,
        latencyMs: Date.now() - transcribeStart,
        costUsd: transcript.costUsd,
        inputSummary: `channel=${channel.type} audio`,
        outputSummary: `duration=${Math.round(transcript.durationSeconds)}s chars=${transcript.text.length}`,
      });
    }

    const cleanBody = deriveCleanBody(channel.type, message);
    const inputSummary = `channel=${channel.type} chars=${cleanBody.length}`;
    // The transcribe step above replaced audio content with its transcript;
    // classify/draft are told so recognition errors are read charitably.
    const isVoiceTranscript = message.content_type === 'audio';

    // Prior turns, loaded ONCE and BEFORE the retrieval kickoff (one cheap
    // indexed query): they contextualise the retrieval query below, give
    // classify the is_new_topic signal, and the draft (step 5) reuses the full
    // window.
    const history = await loadDraftHistory(supabase, conv.id, message.id);

    // Contextualised retrieval query: subject + last turns + current message
    // (last, so it dominates the embedding). A bare follow-up ("Und was kostet
    // das?") embeds to a context-free vector and gives the reranker nothing to
    // connect — the top "agent didn't understand the request" failure mode.
    const contextTurns = history
      .slice(-RETRIEVAL_CONTEXT_TURNS)
      .map((turn) => turn.content.slice(0, RETRIEVAL_CONTEXT_TURN_CHARS));
    const retrievalQuery = [conv.subject ?? '', ...contextTurns, cleanBody]
      .filter((part) => part.trim().length > 0)
      .join('\n');

    // Kick retrieval off EARLY, in parallel with classify/extract (latency win
    // ~2s). Early-return paths (spam, intake, no agent) waste one embedding
    // call; the .catch keeps their floating promise from becoming an unhandled
    // rejection.
    const retrieveStart = Date.now();
    const retrievalEarly = (async () => {
      const knowledgeBaseIds =
        activeAgent && !forceDraft ? await loadAgentKbIds(supabase, activeAgent.id) : null;
      return retrieveRelevantChunks(supabase, orgId, retrievalQuery, {
        knowledgeBaseIds,
        companyName: orgName,
        // The bare current message: subject/history context must not consume
        // the keyword leg's 1,000-char tsquery slice (see retrieve.ts).
        keywordQuery: cleanBody,
      });
    })();
    retrievalEarly.catch(() => undefined);

    // --- 1. classify ---------------------------------------------------------
    currentStep = 'classify';
    const classifyHistory = history
      .slice(-CLASSIFY_HISTORY_TURNS)
      .map((turn) => ({ ...turn, content: turn.content.slice(0, CLASSIFY_HISTORY_TURN_CHARS) }));
    const classifyStart = Date.now();
    const { result: classification, costUsd: classifyCost } = await classify({
      companyName: orgName,
      agentIdentity,
      channelType: channel.type,
      subject: conv.subject,
      body: cleanBody,
      history: classifyHistory,
      isVoiceTranscript,
    });
    const classifyLatency = Date.now() - classifyStart;
    updatedMetadata.classification = classification;

    // Spam / auto-reply: skip the draft path entirely.
    if (classification.is_spam || classification.is_auto_reply) {
      await supabase
        .from('messages')
        .update({ processing_state: 'skipped', metadata: updatedMetadata })
        .eq('id', message.id);
      await logAiRun(supabase, {
        orgId,
        conversationId: conv.id,
        step: 'classify',
        model: AI_MODELS.classify,
        latencyMs: classifyLatency,
        costUsd: classifyCost,
        inputSummary,
        outputSummary: summarizeClassification(classification),
      });
      return;
    }

    // Sync conversation priority only when the classification disagrees.
    if (classification.priority !== conv.priority) {
      const { error } = await supabase
        .from('conversations')
        .update({ priority: classification.priority })
        .eq('id', conv.id);
      if (error) throw error;
    }
    await logAiRun(supabase, {
      orgId,
      conversationId: conv.id,
      step: 'classify',
      model: AI_MODELS.classify,
      latencyMs: classifyLatency,
      costUsd: classifyCost,
      inputSummary,
      outputSummary: summarizeClassification(classification),
    });

    // --- 2. extract (email or form-like bodies only) -------------------------
    // Builder-form submissions (metadata.form, Phase 10) are already fully
    // structured: contact/subject came straight from the role fields
    // (contact_authoritative), so the extraction Haiku call would be pure cost
    // and its guesses must never overwrite exact user input — skip entirely.
    const isBuilderFormSubmission =
      message.metadata.form !== undefined && message.metadata.form !== null;
    // Kept beyond the block: the ticket seed (Phase 11) uses subject/description.
    let extraction: ExtractionResult | null = null;
    if (!isBuilderFormSubmission && (channel.type === 'email' || looksLikeForm(cleanBody))) {
      currentStep = 'extract';
      const extractStart = Date.now();
      const { result: extracted, costUsd: extractCost } = await extract({
        companyName: orgName,
        categories: DEFAULT_CATEGORIES,
        agentIdentity,
        channelType: channel.type,
        subject: conv.subject,
        body: cleanBody,
      });
      const extractLatency = Date.now() - extractStart;
      extraction = extracted;
      updatedMetadata.extract = {
        subject: extracted.subject,
        category: extracted.category,
        missing_fields: extracted.missing_fields,
        questions: extracted.questions,
        confidence: extracted.confidence,
      };
      await correctContact(supabase, orgId, conv, currentContact, extracted.contact);
      await logAiRun(supabase, {
        orgId,
        conversationId: conv.id,
        step: 'extract',
        model: AI_MODELS.classify,
        confidence: extracted.confidence,
        latencyMs: extractLatency,
        costUsd: extractCost,
        inputSummary,
        outputSummary: `category=${extracted.category} missing=${extracted.missing_fields.length} questions=${extracted.questions.length}`,
      });
    }

    // Phase 11: what a ticket would say about this request, if one is needed
    // (only the branches where the bot does NOT close the request create one).
    const ticketSeed: TicketSeed = buildTicketSeed({
      conv,
      classification,
      extraction,
      messageId: message.id,
    });

    // --- 3. agent gate (0011) --------------------------------------------------
    // Classification + extraction above are inbox hygiene and always run. What
    // happens NEXT is the assigned agent's job — except for an explicit
    // force-draft request, which drafts regardless (the human asked for it).
    if (!forceDraft) {
      if (!activeAgent) {
        // No agent on this channel: no drafts, no auto-sends, no handoff logic.
        // Phase 11: a human handles everything here → ticket (attach rule).
        await ensureTicketForConversation(supabase, {
          orgId,
          conversationId: conv.id,
          origin: 'no_agent',
          ...ticketSeed,
        });
        await finishMessage(supabase, message.id, updatedMetadata);
        await afterInbound(supabase, orgId, channel.id, conv);
        return;
      }
      if (activeAgent.mode === 'intake_only') {
        // "Reine Annahme": the request is ticketised (classify/extract above);
        // hand straight to a human (target human) or open the ticket + confirm
        // (target ticket) — no RAG, no draft.
        const settings = await loadHandoffSettings(supabase, orgId);
        await escalate(supabase, {
          target: activeAgent.escalationTarget,
          orgId,
          ticket: ticketSeed,
          conv,
          channel,
          reason: 'intake',
          settings,
          isTest,
        });
        await finishMessage(supabase, message.id, updatedMetadata);
        await afterInbound(supabase, orgId, channel.id, conv);
        return;
      }
    }

    // --- 4. retrieve (two-stage funnel, shared with the voice kb_search tool) --
    // Scoped to the agent's linked knowledge bases (0012; force-draft = all org
    // knowledge). Stage 1 hybrid (vector+keyword RRF, 0013) → stage 2 Haiku
    // rerank; both degrade gracefully. The call was KICKED OFF before classify
    // (parallel funnel) — here we only await it.
    currentStep = 'retrieve';
    const retrieval = await retrievalEarly;
    const { matches, embedCostUsd: embedCost } = retrieval;
    // wall-clock since kickoff — overlaps classify/extract, logged as-is
    const retrieveLatency = Date.now() - retrieveStart;
    await logAiRun(supabase, {
      orgId,
      conversationId: conv.id,
      step: 'retrieve',
      model: EMBEDDING_MODEL,
      latencyMs: retrieveLatency - (retrieval.rerank?.latencyMs ?? 0),
      costUsd: embedCost,
      inputSummary,
      outputSummary: `matches=${matches.length} mode=${retrieval.searchMode}${
        retrieval.rerankFailed ? ' rerank=failed' : ''
      }`,
    });
    if (retrieval.rerank) {
      await logAiRun(supabase, {
        orgId,
        conversationId: conv.id,
        step: 'rerank',
        model: retrieval.rerank.model,
        latencyMs: retrieval.rerank.latencyMs,
        costUsd: retrieval.rerank.costUsd,
        inputSummary: `pool=${retrieval.rerank.poolSize}`,
        outputSummary: `kept=${matches.length}`,
      });
    }

    // --- 4b. burst coalescing ------------------------------------------------
    // Customers split one request across quick messages ("Hallo" / "ich hab ein
    // Problem" / "mit der Wallbox"); drafting/answering every fragment talks
    // over them. If a newer pending inbound already exists, let ITS run answer
    // the whole burst (this fragment is part of its history) — but honor the
    // per-message §6 overrides first so an escalation keyword / explicit human
    // wish in this fragment still hands off.
    if (
      !forceDraft &&
      (await hasNewerPendingInbound(supabase, conv.id, message.created_at, message.id))
    ) {
      const settings = await loadHandoffSettings(supabase, orgId);
      const overrideReason: HandoffReason | null = matchesEscalationKeyword(
        cleanBody,
        settings.escalationKeywords
      )
        ? 'keyword'
        : classification.wants_human
          ? 'user_request'
          : null;
      if (overrideReason) {
        await escalate(supabase, {
          // force-draft runs without an agent gate — fall back to live handoff
          target: activeAgent?.escalationTarget ?? 'human',
          orgId,
          ticket: ticketSeed,
          conv,
          channel,
          reason: overrideReason,
          settings,
          isTest,
        });
      }
      await finishMessage(supabase, message.id, updatedMetadata);
      await afterInbound(supabase, orgId, channel.id, conv);
      return;
    }

    // --- 5. draft (Sonnet) ---------------------------------------------------
    currentStep = 'draft';
    // Prior turns (loaded before classify) → the draft continues the dialog
    // instead of restarting it (re-introduction bug, 2026-07-21).
    // Phase 13: the agent's data actions (own end systems). Never on an explicit
    // force-draft — a human owns that conversation, the bot must not act in it.
    const draftActions =
      !forceDraft && activeAgent
        ? await prepareDraftActions(supabase, {
            orgId,
            // In a test (0050) the agent never WRITES to the customer's own
            // system by itself, whatever the action allows in production: as
            // for an agent that only writes drafts, a write waits in the inbox
            // for "Ausführen". Reading actions run as usual.
            agent: { id: activeAgent.id, mode: isTest ? 'draft_only' : activeAgent.mode },
            conversationId: conv.id,
            messageId: message.id,
            channelType: channel.type,
          })
        : null;
    const draftStart = Date.now();
    const {
      result: draftResult,
      costUsd: draftCost,
      toolCalls: draftToolCalls,
    } = await draft({
      ...(draftActions ? { tools: draftActions.tools, runTool: draftActions.runTool } : {}),
      companyName: orgName,
      agentIdentity,
      channelType: channel.type,
      subject: conv.subject,
      body: cleanBody,
      history,
      // Only pin the reply language for de/en; 'other' passes null so the draft
      // prompt falls back to "answer in the customer's language" instead of the
      // literal, unhelpful hint "answer in this language: other".
      language: draftLanguage(classification.language),
      sources: matches.map((match) => ({ sourceId: match.source_id, content: match.content })),
      isVoiceTranscript,
    });
    const draftLatency = Date.now() - draftStart;
    await logAiRun(supabase, {
      orgId,
      conversationId: conv.id,
      step: 'draft',
      model: AI_MODELS.draft,
      confidence: draftResult.confidence,
      latencyMs: draftLatency,
      costUsd: draftCost,
      inputSummary: `sources=${matches.length}`,
      outputSummary: `confidence=${draftResult.confidence.toFixed(2)} used=${draftResult.used_source_ids.length}${
        draftToolCalls > 0 ? ` actions=${draftToolCalls}` : ''
      }`,
    });

    // --- 6. decide + persist (§4 message-flow, §6) ---------------------------
    const draftSources = await buildDraftSources(supabase, matches, draftResult.used_source_ids);
    const draftPersist = {
      orgId,
      conversationId: conv.id,
      messageId: message.id,
      reply: draftResult.reply,
      confidence: draftResult.confidence,
      sources: draftSources,
    } as const;

    if (forceDraft) {
      // Agent explicitly requested a draft while owning the conversation:
      // regenerate the suggestion only — no autopilot, no handoff (§6).
      await persistDraft(supabase, { ...draftPersist, status: 'pending' });
      await finishMessage(supabase, message.id, updatedMetadata);
      return;
    }

    // Bot mode with an active agent (the gate above returned otherwise): the
    // agent's threshold + mode drive the handoff/auto-send decision.
    if (!activeAgent) {
      // Defensive: unreachable (gate above), but never auto-act without an agent.
      await persistDraft(supabase, { ...draftPersist, status: 'pending' });
      await finishMessage(supabase, message.id, updatedMetadata);
      await afterInbound(supabase, orgId, channel.id, conv);
      return;
    }
    const settings = await loadHandoffSettings(supabase, orgId);
    const detection = decideEscalation({
      confidence: draftResult.confidence,
      threshold: activeAgent.confidenceThreshold,
      wantsHuman: classification.wants_human,
      body: cleanBody,
      keywords: settings.escalationKeywords,
      handoffEnabled: activeAgent.handoffEnabled,
      escalationTarget: activeAgent.escalationTarget,
    });
    // In a test the answer goes straight back into the test chat, also from an
    // agent that only writes drafts — the confidence gate and every escalation
    // rule above still apply, so the test shows what the agent would say.
    const decided = decideDraftAction(
      detection.action,
      activeAgent.mode === 'autopilot' || isTest,
      detection.suppressed
    );
    // Phase 13: a data action of this draft waits for a team member's
    // confirmation — the reply talks about something that has not happened yet,
    // so it must not go out on its own. It stays a suggestion and the request
    // becomes a ticket (escalations keep their own path below).
    const awaitsActionConfirmation = (draftActions?.stats.pendingApproval ?? 0) > 0;
    const action = decided === 'auto_send' && awaitsActionConfirmation ? 'pending' : decided;

    if (action === 'auto_send') {
      // No handoff ⇒ confidence ≥ threshold. Auto-send delivers a real reply to
      // the customer, so it must be at-most-once and must not fire after a
      // takeover.
      // (a) TOCTOU (§6): an agent may have clicked "Übernehmen" during the
      //     multi-second pipeline. Re-read the mode; if a human now owns the
      //     conversation, keep the answer as a suggestion and do not send.
      // (b) TOCTOU (0011): the AGENT snapshot is from before the LLM chain —
      //     the owner may have paused it, switched it off autopilot or detached
      //     it from the channel (the natural per-channel kill switch). Re-read
      //     and only send if it is still the same, active, autopilot agent.
      const stillBot = await isStillBotMode(supabase, orgId, conv.id);
      // a test answers whatever state the agent is in — only its assignment counts
      const stillAutopilot =
        stillBot &&
        (isTest
          ? await isStillAssignedAgent(supabase, channel.id, activeAgent.id)
          : await isStillAutopilotAgent(supabase, channel.id, activeAgent.id));
      // (c) Burst re-check: a newer customer message may have arrived during
      //     the multi-second draft — sending now would talk over it. Keep the
      //     answer as a suggestion; the newer run supersedes it via
      //     persistDraft's discard-then-insert.
      const newerArrived =
        stillBot &&
        stillAutopilot &&
        (await hasNewerPendingInbound(supabase, conv.id, message.created_at, message.id));
      if (!stillBot || !stillAutopilot || newerArrived) {
        await persistDraft(supabase, { ...draftPersist, status: 'pending' });
        await finishMessage(supabase, message.id, updatedMetadata);
        return;
      }
      // (b) Idempotency (§14): claim the inbound message (pending→done) BEFORE
      //     the irreversible send. A retry after a successful send finds the row
      //     already done and claims 0 rows, so the customer is never messaged
      //     twice. (Residual millisecond race with a takeover between (a) and the
      //     claim is accepted; the common seconds-long window is covered.)
      const claimed = await claimMessageDone(supabase, message.id, updatedMetadata);
      if (!claimed) return; // a prior run/retry already processed this message
      await persistDraft(supabase, { ...draftPersist, status: 'accepted' });
      // Released files to attach (0025). One indexed lookup on ids the draft
      // already named — no extra model call, and it only runs on the auto-send
      // path, so a handoff or a low-confidence draft never ships a file.
      const files = await resolveReleasedFiles(supabase, {
        orgId,
        usedSourceIds: draftResult.used_source_ids,
      });
      await deliverBotReply(supabase, {
        conv,
        channel,
        content: draftResult.reply,
        senderType: 'bot',
        files,
      });
      await afterInbound(supabase, orgId, channel.id, conv);
      return; // message already marked done by the claim
    } else if ((action === 'handoff' || action === 'ticket') && detection.reason) {
      // Keep the draft as a suggestion for the agent, then escalate (§6): live
      // handoff, or — target 'ticket' — ticket + confirmation with the bot
      // staying in control.
      await persistDraft(supabase, { ...draftPersist, status: 'pending' });
      await escalate(supabase, {
        target: action === 'ticket' ? 'ticket' : 'human',
        orgId,
        ticket: ticketSeed,
        conv,
        channel,
        reason: detection.reason,
        settings,
        isTest,
      });
    } else {
      // No handoff: keep the draft as a suggestion (Phase-4 behavior). When the
      // 0018 toggle SWALLOWED a low_confidence trigger, record a countable
      // 'suppressed' outcome event — these conversations must never be
      // invisible (no mode flip, no ack; the draft waits in the inbox).
      await persistDraft(supabase, { ...draftPersist, status: 'pending' });
      if (detection.suppressed) {
        await recordSuppressedHandoff(supabase, orgId, conv.id);
      }
      // Phase 11: a human must act on this draft (draft_only agent, or the
      // suppressed low-confidence case) → ticket. Not for an explicit
      // force-draft request — that conversation is already human-owned.
      if (!forceDraft) {
        await ensureTicketForConversation(supabase, {
          orgId,
          conversationId: conv.id,
          origin: detection.suppressed
            ? 'suppressed'
            : awaitsActionConfirmation && decided === 'auto_send'
              ? 'action'
              : 'draft_only',
          ...ticketSeed,
          ...(detection.suppressed ? { details: { reason: 'low_confidence' } } : {}),
        });
      }
    }

    // --- 6. done -------------------------------------------------------------
    await finishMessage(supabase, message.id, updatedMetadata);
    await afterInbound(supabase, orgId, channel.id, conv);
  } catch (err) {
    if (err instanceof PipelineError) throw err;
    throw new PipelineError(currentStep, orgId, conv.id, err);
  }
}

interface EscalateArgs {
  target: EscalationTarget;
  orgId: string;
  conv: LoadedConversation;
  channel: LoadedChannel;
  reason: HandoffReason;
  ticket: TicketSeed;
  settings: HandoffSettings;
  /** 0050: a test conversation — the customer-facing part happens, no ticket does. */
  isTest: boolean;
}

/** The one switch between the two escalation targets (Phase 12). */
async function escalate(supabase: SupabaseClient, args: EscalateArgs): Promise<void> {
  if (args.target === 'ticket' && args.isTest) {
    await applyTestTicketEscalation(supabase, args);
    return;
  }
  if (args.target === 'ticket') {
    await applyTicketEscalation(supabase, {
      orgId: args.orgId,
      conv: args.conv,
      channel: args.channel,
      reason: args.reason,
      ticket: args.ticket,
      ticketAckTexts: args.settings.ticketAckTexts,
      businessHours: args.settings.businessHours,
    });
    return;
  }
  await applyHandoff(supabase, {
    orgId: args.orgId,
    ticket: args.ticket,
    conv: args.conv,
    channel: args.channel,
    reason: args.reason,
    autoAckTexts: args.settings.autoAckTexts,
    businessHours: args.settings.businessHours,
  });
}

/**
 * After every processed inbound message: conversation-stream HubSpot request
 * (rules) + re-arm the conversation's newest open ticket (ticket stream) —
 * under target 'ticket' the conversation never leaves bot mode, so follow-ups
 * would otherwise never reach the HubSpot ticket. Both best-effort.
 */
async function afterInbound(
  supabase: SupabaseClient,
  orgId: string,
  channelId: string,
  conv: Pick<LoadedConversation, 'id' | 'is_test'>
): Promise<void> {
  // a test conversation (0050) never reaches HubSpot, and it has no tickets
  if (conv.is_test === true) return;
  await maybeRequestHubspotSync(supabase, orgId, channelId, conv.id);
  await requestConversationTicketsResync(supabase, { orgId, channelId, conversationId: conv.id });
}

/**
 * After a message is processed normally, request a HubSpot sync when an active
 * hubspot integration's rules apply to this channel (§ Phase 6). This is a single
 * conversations.hubspot_sync_requested_at column bump; the worker's scan picks it
 * up and runs the actual sync. Rule mode 'manual' never auto-requests (the
 * per-conversation button covers that). Best-effort: a failure here must never
 * fail the pipeline (the customer may already have been replied to), so errors
 * are swallowed — a missed request is recovered by a later status change /
 * manual button. Never logs content.
 */
export async function maybeRequestHubspotSync(
  supabase: SupabaseClient,
  orgId: string,
  channelId: string,
  conversationId: string
): Promise<void> {
  try {
    const { data, error } = await supabase
      .from('integrations')
      .select('rules')
      .eq('org_id', orgId)
      .eq('type', 'hubspot')
      .eq('is_active', true)
      .maybeSingle();
    if (error) throw error;
    if (!data) return; // no active hubspot integration
    // Phase 11b: this is the CONVERSATION stream — the ticket stream has its
    // own rules and is armed from ensureTicket / requestConversationTicketsResync.
    const rules = parseHubspotSyncRules((data as { rules: unknown }).rules).conversations;
    if (!hubspotRuleApplies(rules, channelId)) return; // manual / channel not covered
    await supabase
      .from('conversations')
      .update({ hubspot_sync_requested_at: new Date().toISOString() })
      .eq('id', conversationId)
      .eq('org_id', orgId);
  } catch {
    // best-effort: a sync request must never break the message pipeline
  }
}


/**
 * Terminal-failure handler (called by the queue handler once retries are
 * exhausted): mark the inbound message `skipped` so the poller stops
 * re-enqueuing it, and record a best-effort ai_runs failure entry. Never throws.
 */
export async function handlePipelineFailure(messageId: string, err: unknown): Promise<void> {
  const supabase = getServiceClient();
  try {
    await supabase
      .from('messages')
      .update({ processing_state: 'skipped' })
      .eq('id', messageId)
      .eq('direction', 'in');
    if (err instanceof PipelineError) {
      await supabase.from('ai_runs').insert({
        org_id: err.orgId,
        conversation_id: err.conversationId,
        step: err.step,
        model: modelForStep(err.step),
        output_summary: 'pipeline_failed',
      });
      // §6: a terminal bot failure must never be a silent drop — the customer
      // waits forever and agents see nothing. Route the conversation into the
      // human queue (arms the pending filter + 0018 SLA reminder). Guarded on
      // mode='bot' so a force-draft failure on an already-human conversation
      // does not re-flip status or duplicate events. No auto-ack here: the
      // outbound send would likely fail during the same outage.
      // Phase 12: under escalation target 'ticket' the conversation must not be
      // silenced — ticket + event, no mode flip. Any lookup failure ⇒ 'human'
      // (today's behavior; during an outage that is the safe default).
      const target = await loadEscalationTargetForMessage(supabase, messageId);
      if (target === 'ticket') {
        const ticket = await ensureTicketForConversation(supabase, {
          orgId: err.orgId,
          conversationId: err.conversationId,
          origin: 'pipeline_failure',
          details: { step: err.step, target: 'ticket' },
        });
        if (ticket?.outcome === 'created') {
          await insertHandoffEvent(supabase, {
            org_id: err.orgId,
            conversation_id: err.conversationId,
            reason: 'manual',
            outcome: 'callback_ticket',
            details: { cause: 'pipeline_failure', step: err.step, target: 'ticket', ticket_id: ticket.id },
          });
        }
      } else {
        const { data: flipped } = await supabase
          .from('conversations')
          .update({ mode: 'human', status: 'pending' })
          .eq('id', err.conversationId)
          .eq('org_id', err.orgId)
          .eq('mode', 'bot')
          .select('id');
        if ((flipped?.length ?? 0) > 0) {
          await insertHandoffEvent(supabase, {
            org_id: err.orgId,
            conversation_id: err.conversationId,
            reason: 'manual',
            outcome: 'pending_human',
            details: { cause: 'pipeline_failure', step: err.step },
          });
          // Phase 11: the stranded request is a ticket too (subject falls back
          // to whatever the ticket already has / the conversation shows).
          await ensureTicketForConversation(supabase, {
            orgId: err.orgId,
            conversationId: err.conversationId,
            origin: 'pipeline_failure',
            details: { step: err.step },
          });
        }
      }
      await supabase.from('notes').insert({
        org_id: err.orgId,
        conversation_id: err.conversationId,
        author_id: null,
        content: `⚠️ KI-Pipeline fehlgeschlagen (Schritt: ${err.step}) — bitte manuell antworten.`,
      });
    }
  } catch {
    // Best-effort: never throw from the failure handler.
  }
}

// --- helpers -----------------------------------------------------------------

function modelForStep(step: AiRunStep): string {
  if (step === 'draft') return AI_MODELS.draft;
  if (step === 'retrieve') return EMBEDDING_MODEL;
  // classify / extract / rerank all run on the Haiku tier
  return AI_MODELS.classify;
}

async function markDone(supabase: SupabaseClient, messageId: string): Promise<void> {
  const { error } = await supabase
    .from('messages')
    .update({ processing_state: 'done' })
    .eq('id', messageId);
  if (error) throw error;
}

/**
 * True when a newer pending inbound contact message already exists in the
 * conversation (burst detection). Strict > on created_at: a timestamp tie fails
 * safe to today's per-message behavior.
 */
async function hasNewerPendingInbound(
  supabase: SupabaseClient,
  conversationId: string,
  createdAt: string,
  messageId: string
): Promise<boolean> {
  const { data, error } = await supabase
    .from('messages')
    .select('id')
    .eq('conversation_id', conversationId)
    .eq('direction', 'in')
    .eq('sender_type', 'contact')
    .eq('processing_state', 'pending')
    .neq('id', messageId)
    .gt('created_at', createdAt)
    .limit(1);
  if (error) throw error;
  return (data?.length ?? 0) > 0;
}

/** True if the conversation is still in bot mode (re-read before an auto-send). */
async function isStillBotMode(
  supabase: SupabaseClient,
  orgId: string,
  conversationId: string
): Promise<boolean> {
  const { data, error } = await supabase
    .from('conversations')
    .select('mode')
    .eq('org_id', orgId)
    .eq('id', conversationId)
    .maybeSingle();
  if (error) throw error;
  return (data as { mode?: string } | null)?.mode === 'bot';
}

/**
 * True if the channel still points to the SAME agent and that agent is still
 * active in autopilot mode (re-read before an auto-send, 0011): pausing,
 * downgrading or detaching the agent mid-pipeline must stop the send.
 */
async function isStillAutopilotAgent(
  supabase: SupabaseClient,
  channelId: string,
  agentId: string
): Promise<boolean> {
  const { data, error } = await supabase
    .from('channels')
    .select('agent_id, agent:agents(mode, is_active)')
    .eq('id', channelId)
    .maybeSingle();
  if (error) throw error;
  const row = data as {
    agent_id: string | null;
    agent: { mode: string; is_active: boolean } | null;
  } | null;
  return (
    row?.agent_id === agentId && row.agent?.is_active === true && row.agent.mode === 'autopilot'
  );
}

/**
 * Test conversations (0050): the channel still points to the SAME agent. Its
 * mode and pause switch do not matter there, detaching it mid-pipeline does.
 */
async function isStillAssignedAgent(
  supabase: SupabaseClient,
  channelId: string,
  agentId: string
): Promise<boolean> {
  const { data, error } = await supabase
    .from('channels')
    .select('agent_id')
    .eq('id', channelId)
    .maybeSingle();
  if (error) throw error;
  return (data as { agent_id: string | null } | null)?.agent_id === agentId;
}

/**
 * Atomically claim the inbound message for the auto-send path: flip
 * pending→done in a single conditional UPDATE and persist the metadata. Returns
 * whether this run won the claim (exactly one row updated). A pg-boss retry that
 * re-runs after a successful send finds the row already done and claims nothing,
 * so the customer is never messaged twice.
 */
async function claimMessageDone(
  supabase: SupabaseClient,
  messageId: string,
  metadata: Record<string, unknown>
): Promise<boolean> {
  const { data, error } = await supabase
    .from('messages')
    .update({ processing_state: 'done', metadata })
    .eq('id', messageId)
    .eq('direction', 'in')
    .eq('processing_state', 'pending')
    .select('id');
  if (error) throw error;
  return (data?.length ?? 0) === 1;
}

/** Mark the inbound message processed and persist its accumulated metadata. */
async function finishMessage(
  supabase: SupabaseClient,
  messageId: string,
  metadata: Record<string, unknown>
): Promise<void> {
  const { error } = await supabase
    .from('messages')
    .update({ processing_state: 'done', metadata })
    .eq('id', messageId);
  if (error) throw error;
}

interface DraftPersistArgs {
  orgId: string;
  conversationId: string;
  messageId: string;
  reply: string;
  confidence: number;
  sources: DraftSourceEntry[];
  status: 'pending' | 'accepted';
}

/**
 * Persist the drafted reply. Always discards the current pending draft first
 * (ai_drafts_one_pending_idx allows at most one pending per conversation), then
 * inserts the fresh row with the requested status ('pending' = suggestion,
 * 'accepted' = auto-sent by the bot).
 */
async function persistDraft(supabase: SupabaseClient, args: DraftPersistArgs): Promise<void> {
  const supersede = await supabase
    .from('ai_drafts')
    .update({ status: 'discarded' })
    .eq('conversation_id', args.conversationId)
    .eq('status', 'pending');
  if (supersede.error) throw supersede.error;
  const insert = await supabase.from('ai_drafts').insert({
    org_id: args.orgId,
    conversation_id: args.conversationId,
    message_id: args.messageId,
    content: args.reply,
    confidence: args.confidence,
    sources: args.sources,
    model: AI_MODELS.draft,
    status: args.status,
  });
  if (insert.error) throw insert.error;
}

interface HandoffSettings {
  escalationKeywords: string[];
  /** org_settings.auto_ack_texts jsonb; parsed via autoAckTextsSchema when used. */
  autoAckTexts: unknown;
  /** org_settings.ticket_ack_texts jsonb (0031); parsed via ticketAckTextsSchema when used. */
  ticketAckTexts: unknown;
  /** org_settings.business_hours jsonb (nullable); parsed via businessHoursSchema. */
  businessHours: unknown;
}

/**
 * Load the org-level handoff knobs (0011: autopilot/threshold/tone moved to the
 * assigned agent — escalation keywords, auto-ack and hours stay org-wide).
 */
async function loadHandoffSettings(
  supabase: SupabaseClient,
  orgId: string
): Promise<HandoffSettings> {
  let { data, error } = await supabase
    .from('org_settings')
    .select('escalation_keywords, auto_ack_texts, business_hours, ticket_ack_texts')
    .eq('org_id', orgId)
    .maybeSingle();
  if (error && (error as { code?: string }).code === '42703') {
    // ticket_ack_texts is 0031 — retry without it while the migration is pending
    ({ data, error } = await supabase
      .from('org_settings')
      .select('escalation_keywords, auto_ack_texts, business_hours')
      .eq('org_id', orgId)
      .maybeSingle());
  }
  if (error) throw error;
  const row = data as {
    escalation_keywords: unknown;
    auto_ack_texts: unknown;
    business_hours: unknown;
    ticket_ack_texts?: unknown;
  } | null;
  return {
    escalationKeywords: Array.isArray(row?.escalation_keywords)
      ? row.escalation_keywords.filter((k): k is string => typeof k === 'string')
      : [],
    autoAckTexts: row?.auto_ack_texts ?? {},
    ticketAckTexts: row?.ticket_ack_texts ?? {},
    businessHours: row?.business_hours ?? null,
  };
}

/**
 * The escalation target of the agent on the message's channel (one indexed
 * lookup messages → channels → agents). Anything missing or failing ⇒ 'human'.
 */
async function loadEscalationTargetForMessage(
  supabase: SupabaseClient,
  messageId: string
): Promise<EscalationTarget> {
  try {
    const { data, error } = await supabase
      .from('messages')
      .select('channel:channels!inner(agent:agents(escalation_target, is_active))')
      .eq('id', messageId)
      .maybeSingle();
    if (error || !data) return 'human';
    const agent = (data as { channel?: { agent?: { escalation_target?: string; is_active?: boolean } | null } })
      .channel?.agent;
    return agent?.is_active && agent.escalation_target === 'ticket' ? 'ticket' : 'human';
  } catch {
    return 'human';
  }
}

/** Clamp a numeric confidence threshold (number|string from PG) to [0,1]; default 0.7. */
function parseThreshold(value: number | string | null | undefined): number {
  const n = typeof value === 'string' ? Number.parseFloat(value) : value;
  if (typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1) return n;
  return 0.7; // agents.confidence_threshold default
}

/**
 * Knowledge bases linked to the agent (0012). Missing table (pre-0012 schema
 * skew) degrades to null = all org knowledge — the pre-0012 behavior.
 */
async function loadAgentKbIds(
  supabase: SupabaseClient,
  agentId: string
): Promise<string[] | null> {
  const { data, error } = await supabase
    .from('agent_knowledge_bases')
    .select('knowledge_base_id')
    .eq('agent_id', agentId);
  if (error) {
    if ((error as { code?: string }).code === '42P01') return null;
    throw error;
  }
  return ((data ?? []) as { knowledge_base_id: string }[]).map((r) => r.knowledge_base_id);
}

/** Load the channel's assigned agent (0011). Unknown mode values → draft_only. */
async function loadAgent(supabase: SupabaseClient, agentId: string): Promise<LoadedAgent | null> {
  // handoff_enabled is 0018: retry without it while the migration is pending
  // (same schema-skew pattern as the 42703 guards elsewhere).
  // column-skew chain: escalation_target is 0031, handoff_enabled is 0018
  let { data, error } = await supabase
    .from('agents')
    .select('id, name, identity, mode, confidence_threshold, is_active, handoff_enabled, escalation_target')
    .eq('id', agentId)
    .maybeSingle();
  if (error && (error as { code?: string }).code === '42703') {
    ({ data, error } = await supabase
      .from('agents')
      .select('id, name, identity, mode, confidence_threshold, is_active, handoff_enabled')
      .eq('id', agentId)
      .maybeSingle());
  }
  if (error && (error as { code?: string }).code === '42703') {
    ({ data, error } = await supabase
      .from('agents')
      .select('id, name, identity, mode, confidence_threshold, is_active')
      .eq('id', agentId)
      .maybeSingle());
  }
  if (error) throw error;
  if (!data) return null;
  const row = data as {
    id: string;
    name: string;
    identity: string | null;
    mode: string;
    confidence_threshold: number | string | null;
    is_active: boolean;
    handoff_enabled?: boolean;
    escalation_target?: string;
  };
  const mode: AgentMode =
    row.mode === 'autopilot' || row.mode === 'intake_only' ? row.mode : 'draft_only';
  return {
    id: row.id,
    name: row.name,
    identity: row.identity ?? null,
    mode,
    confidenceThreshold: parseThreshold(row.confidence_threshold),
    isActive: row.is_active === true,
    // pre-0018 rows: default ON = today's behavior
    handoffEnabled: row.handoff_enabled !== false,
    // pre-0031 rows: live handoff = today's behavior
    escalationTarget: row.escalation_target === 'ticket' ? 'ticket' : 'human',
  };
}

interface ApplyHandoffArgs {
  orgId: string;
  conv: LoadedConversation;
  channel: LoadedChannel;
  reason: HandoffReason;
  autoAckTexts: unknown;
  businessHours: unknown;
  /** Phase 11: the request handed to a human becomes (or attaches to) a ticket. */
  ticket: TicketSeed;
}

/**
 * Hand the conversation to a human (§6): flip mode='human'/status='pending'
 * (org-scoped), record the automatic handoff_event (triggered_by null — no
 * agent), and optionally send the customer an auto-ack (in-/out-of-hours text)
 * as a system message. The mode flip is done first so a retry after a partial
 * failure short-circuits at the human-mode guard instead of adding a second
 * handoff_event (one event per message).
 */
async function applyHandoff(supabase: SupabaseClient, args: ApplyHandoffArgs): Promise<void> {
  const convUpdate = await supabase
    .from('conversations')
    .update({ mode: 'human', status: 'pending' })
    .eq('org_id', args.orgId)
    .eq('id', args.conv.id);
  if (convUpdate.error) throw convUpdate.error;

  const eventInsert = await insertHandoffEvent(supabase, {
    org_id: args.orgId,
    conversation_id: args.conv.id,
    reason: args.reason,
    outcome: 'pending_human',
  });
  if (eventInsert.error) throw eventInsert.error;

  // Phase 11: the human now owns the request — that IS a ticket (attach rule
  // keeps one open ticket per conversation). Best-effort, never throws.
  await ensureTicketForConversation(supabase, {
    orgId: args.orgId,
    conversationId: args.conv.id,
    origin: args.reason === 'intake' ? 'intake' : 'handoff',
    ...args.ticket,
    details: { reason: args.reason },
  });

  const ack = parseAutoAckTexts(args.autoAckTexts);
  if (!ack) return; // no auto-ack configured
  const text = selectAutoAckText(new Date(), ack, parseBusinessHours(args.businessHours));
  if (!text) return; // disabled or empty
  await deliverBotReply(supabase, {
    conv: args.conv,
    channel: args.channel,
    content: text,
    senderType: 'system',
  });
}

interface ApplyTicketEscalationArgs {
  orgId: string;
  conv: LoadedConversation;
  channel: LoadedChannel;
  /** keyword | user_request | low_confidence | intake */
  reason: HandoffReason;
  ticket: TicketSeed;
  ticketAckTexts: unknown;
  businessHours: unknown;
}

/**
 * Escalation target 'ticket' (Phase 12, 0031): the request becomes — or attaches
 * to — a ticket, the customer gets a confirmation, and the bot STAYS in control:
 * no mode/status flip, later messages are answered normally. A new ticket gets
 * the org's ticket confirmation (with its number) plus ONE callback_ticket
 * event (= one SLA promise per ticket); an addition to an open ticket gets the
 * short follow-up confirmation (except intake — every message there is an
 * addition, a reply per message would read like an auto-responder loop).
 * Best-effort after the ticket exists.
 */
async function applyTicketEscalation(
  supabase: SupabaseClient,
  args: ApplyTicketEscalationArgs
): Promise<void> {
  const ticket = await ensureTicketForConversation(supabase, {
    orgId: args.orgId,
    conversationId: args.conv.id,
    origin: args.reason === 'intake' ? 'intake' : 'handoff',
    ...args.ticket,
    details: { reason: args.reason, target: 'ticket' },
  });
  if (!ticket) return;
  let text: string | null;
  if (ticket.outcome === 'created') {
    await insertHandoffEvent(supabase, {
      org_id: args.orgId,
      conversation_id: args.conv.id,
      reason: args.reason,
      outcome: 'callback_ticket',
      details: { target: 'ticket', ticket_id: ticket.id },
    });
    const ack = parseTicketAckTexts(args.ticketAckTexts);
    text = selectTicketAckText(new Date(), ack, parseBusinessHours(args.businessHours), ticket.displayId);
  } else {
    if (args.reason === 'intake') return;
    const ack = parseTicketAckTexts(args.ticketAckTexts);
    if (!ack.enabled) return;
    text = renderTicketAckText(DEFAULT_TICKET_FOLLOWUP_ACK_TEXT, ticket.displayId);
  }
  if (!text) return;
  await deliverBotReply(supabase, {
    conv: args.conv,
    channel: args.channel,
    content: text,
    senderType: 'system',
  });
}

/**
 * Escalation target 'ticket' in a TEST conversation (0050): no ticket and no
 * event are written, but the person trying the widget out sees what a customer
 * would — the org's ticket confirmation, with "TEST" where the number goes. As
 * in real conversations it is sent once: later messages get the short follow-up
 * confirmation, and "Reine Annahme" stays quiet after the first.
 */
async function applyTestTicketEscalation(
  supabase: SupabaseClient,
  args: EscalateArgs
): Promise<void> {
  const ack = parseTicketAckTexts(args.settings.ticketAckTexts);
  const confirmedBefore = await hasSystemReply(supabase, args.conv.id);
  let text: string | null;
  if (!confirmedBefore) {
    text = selectTicketAckText(
      new Date(),
      ack,
      parseBusinessHours(args.settings.businessHours),
      TEST_TICKET_DISPLAY_ID
    );
  } else {
    if (args.reason === 'intake' || !ack.enabled) return;
    text = renderTicketAckText(DEFAULT_TICKET_FOLLOWUP_ACK_TEXT, TEST_TICKET_DISPLAY_ID);
  }
  if (!text) return;
  await deliverBotReply(supabase, {
    conv: args.conv,
    channel: args.channel,
    content: text,
    senderType: 'system',
  });
}

/** True when the conversation already carries a system notice to the customer. */
async function hasSystemReply(supabase: SupabaseClient, conversationId: string): Promise<boolean> {
  const { data, error } = await supabase
    .from('messages')
    .select('id')
    .eq('conversation_id', conversationId)
    .eq('direction', 'out')
    .eq('sender_type', 'system')
    .limit(1);
  if (error) return false; // a second confirmation is the cheaper mistake
  return (data?.length ?? 0) > 0;
}

/** Tolerant jsonb → TicketAckTexts ('{}' = enabled with the default text). */
function parseTicketAckTexts(value: unknown): TicketAckTexts {
  const parsed = ticketAckTextsSchema.safeParse(value ?? {});
  return parsed.success ? parsed.data : ticketAckTextsSchema.parse({});
}

/**
 * Insert a handoff_events row with the 0018 outcome; while the migration is
 * pending (42703 undefined column) retry the legacy shape so the pipeline
 * keeps working during the deploy window.
 */
async function insertHandoffEvent(
  supabase: SupabaseClient,
  row: {
    org_id: string;
    conversation_id: string;
    reason: string;
    outcome: string;
    /** Content-free context (0018), e.g. { cause: 'pipeline_failure', step }. */
    details?: Record<string, unknown>;
  }
): Promise<{ error: unknown | null }> {
  const { error } = await supabase
    .from('handoff_events')
    .insert({ ...row, triggered_by: null });
  if (error && (error as { code?: string }).code === '42703') {
    const { error: legacyError } = await supabase.from('handoff_events').insert({
      org_id: row.org_id,
      conversation_id: row.conversation_id,
      reason: row.reason,
      triggered_by: null,
    });
    return { error: legacyError };
  }
  return { error };
}

/**
 * Countable trace of a toggle-swallowed low_confidence trigger (0018): one
 * event per suppressed message, no mode flip, no ack. Best-effort — a failure
 * here must never fail the pipeline (the draft suggestion is already saved).
 */
async function recordSuppressedHandoff(
  supabase: SupabaseClient,
  orgId: string,
  conversationId: string
): Promise<void> {
  await insertHandoffEvent(supabase, {
    org_id: orgId,
    conversation_id: conversationId,
    reason: 'low_confidence',
    outcome: 'suppressed',
  });
}

/**
 * Downloads the newest audio attachment of the message from storage and runs it
 * through Whisper. Returns null when there is no usable attachment (the caller
 * marks the message skipped); throws on download/API failures so pg-boss
 * retries. Transcript content is never logged (§7).
 */
async function transcribeInboundAudio(
  supabase: SupabaseClient,
  message: LoadedMessage
): Promise<{ text: string; durationSeconds: number; costUsd: number } | null> {
  const { data: attachmentRows, error } = await supabase
    .from('attachments')
    .select('storage_path, mime')
    .eq('org_id', message.org_id)
    .eq('message_id', message.id)
    .order('created_at', { ascending: false })
    .limit(5);
  if (error) throw error;
  const audioAttachment = ((attachmentRows ?? []) as { storage_path: string; mime: string }[]).find(
    (row) => (row.mime ?? '').startsWith('audio/')
  );
  if (!audioAttachment) return null;

  const { data: blob, error: downloadError } = await supabase.storage
    .from('attachments')
    .download(audioAttachment.storage_path);
  if (downloadError || !blob) {
    throw downloadError ?? new Error('audio attachment download returned no data');
  }
  const audio = new Uint8Array(await blob.arrayBuffer());
  const filename = audioAttachment.storage_path.split('/').pop() ?? 'sprachnachricht.ogg';
  const result = await transcribeAudio({ audio, filename, mime: audioAttachment.mime });
  return { text: result.text, durationSeconds: result.durationSeconds, costUsd: result.costUsd };
}

const DRAFT_HISTORY_TURNS = 12;
const DRAFT_HISTORY_TURN_CHARS = 600;
/** Compact slice for classify (is_new_topic signal) — keep the Haiku call cheap. */
const CLASSIFY_HISTORY_TURNS = 6;
const CLASSIFY_HISTORY_TURN_CHARS = 200;

/**
 * Last conversation turns (oldest first) for the draft context — customer and
 * bot/agent messages only, system notices excluded, each turn capped so a long
 * thread cannot blow up the prompt.
 */
async function loadDraftHistory(
  supabase: SupabaseClient,
  conversationId: string,
  currentMessageId: string
): Promise<{ role: 'customer' | 'assistant'; content: string }[]> {
  const { data, error } = await supabase
    .from('messages')
    .select('id, sender_type, content, created_at')
    .eq('conversation_id', conversationId)
    .neq('id', currentMessageId)
    .in('sender_type', ['contact', 'bot', 'agent'])
    .order('created_at', { ascending: false })
    .limit(DRAFT_HISTORY_TURNS);
  if (error) return []; // history is an enhancement — never fail the draft over it
  const rows = (data ?? []) as { sender_type: string; content: string | null }[];
  return rows
    .reverse()
    .filter((row) => (row.content ?? '').trim().length > 0)
    .map((row) => ({
      role: row.sender_type === 'contact' ? ('customer' as const) : ('assistant' as const),
      content: (row.content ?? '').replace(/\s+/g, ' ').trim().slice(0, DRAFT_HISTORY_TURN_CHARS),
    }));
}

/** Defensively parse org_settings.auto_ack_texts; null when unset/invalid. */
function parseAutoAckTexts(value: unknown): AutoAckTexts | null {
  const parsed = autoAckTextsSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** Defensively parse org_settings.business_hours; null when unset/invalid. */
function parseBusinessHours(value: unknown): BusinessHours | null {
  if (value === null || value === undefined) return null;
  const parsed = businessHoursSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/**
 * Query text used for classification/extraction/retrieval. For email prefer the
 * reply-stripped variant kept in metadata.email.stripped (Phase 3), else the
 * full body.
 */
function deriveCleanBody(channelType: ChannelType, message: LoadedMessage): string {
  if (channelType === 'email') {
    const stripped = readEmailStripped(message.metadata);
    if (stripped && stripped.trim().length > 0) return stripped;
  }
  return message.content;
}

function readEmailStripped(metadata: Record<string, unknown>): string | null {
  const email = metadata.email;
  if (email && typeof email === 'object' && !Array.isArray(email)) {
    const stripped = (email as Record<string, unknown>).stripped;
    if (typeof stripped === 'string') return stripped;
  }
  return null;
}

/** Matches a `key: value` line (key ≤ 40 chars, value non-empty). Used to detect
 *  form-serialized bodies (payloadToBodyText output, legacy-analysis §2.6). */
const FORM_LINE = /^[^\n:]{1,40}:\s+\S/;

/** Heuristic: a body with ≥2 `key: value` lines looks like a serialized form. */
export function looksLikeForm(text: string): boolean {
  let keyValueLines = 0;
  for (const line of text.split('\n')) {
    if (FORM_LINE.test(line.trim())) {
      keyValueLines += 1;
      if (keyValueLines >= 2) return true;
    }
  }
  return false;
}

/** Draft language hint: pin de/en, leave 'other' unset for the prompt fallback. */
function draftLanguage(language: ClassificationResult['language']): 'de' | 'en' | null {
  return language === 'de' || language === 'en' ? language : null;
}

function summarizeClassification(c: ClassificationResult): string {
  return (
    `lang=${c.language} intent=${c.intent} priority=${c.priority} ` +
    `spam=${c.is_spam} auto_reply=${c.is_auto_reply} wants_human=${c.wants_human} ` +
    `new_topic=${c.is_new_topic}`
  );
}

/**
 * Correct the conversation's contact from the extracted sender. When the
 * extracted email differs from the current contact, find-or-create a contact
 * by (org_id, lowercased email) and re-point the conversation; otherwise fill
 * only the empty name/phone gaps.
 */
async function correctContact(
  supabase: SupabaseClient,
  orgId: string,
  conv: LoadedConversation,
  currentContact: LoadedContact | null,
  extracted: ExtractedContact
): Promise<void> {
  const email = extracted.email?.trim().toLowerCase();
  if (!email || email.length === 0) return; // no reliable contact channel to correct to

  if (currentContact?.email && currentContact.email.toLowerCase() === email) {
    await fillContactGaps(supabase, currentContact, extracted);
    return;
  }

  const contactId = await findOrCreateContactByEmail(supabase, orgId, email, extracted);

  if (contactId !== conv.contact_id) {
    const { error } = await supabase
      .from('conversations')
      .update({ contact_id: contactId })
      .eq('id', conv.id);
    if (error) throw error;
  }
}

/**
 * Find-or-create a contact by (org_id, lower(email)). `email` must already be
 * lowercased. Insert-first, then re-select on a 23505 unique-violation: two
 * concurrent runs that both see "no contact" no longer create a duplicate — the
 * loser reuses the winner's row (backed by contacts_org_email_unique_idx).
 */
async function findOrCreateContactByEmail(
  supabase: SupabaseClient,
  orgId: string,
  email: string,
  extracted: ExtractedContact
): Promise<string> {
  const existing = await selectContactByEmail(supabase, orgId, email);
  if (existing) {
    await fillContactGaps(supabase, existing, extracted);
    return existing.id;
  }

  let { data: created, error: insertError } = await supabase
    .from('contacts')
    .insert({
      org_id: orgId,
      email,
      name: extracted.name ?? null,
      phone: extracted.phone ?? null,
      company: extracted.company ?? null,
    })
    .select('id')
    .single();
  if (insertError && isMissingColumnError(insertError)) {
    // contacts.company not migrated yet (worker ahead of 0027) — retry without.
    ({ data: created, error: insertError } = await supabase
      .from('contacts')
      .insert({
        org_id: orgId,
        email,
        name: extracted.name ?? null,
        phone: extracted.phone ?? null,
      })
      .select('id')
      .single());
  }
  if (!insertError && created) {
    return (created as unknown as { id: string }).id;
  }
  if (insertError && insertError.code === '23505') {
    // Lost the create race — the concurrent insert won; reuse its row.
    const raced = await selectContactByEmail(supabase, orgId, email);
    if (raced) {
      await fillContactGaps(supabase, raced, extracted);
      return raced.id;
    }
  }
  throw insertError ?? new Error('contact upsert returned no row');
}

async function selectContactByEmail(
  supabase: SupabaseClient,
  orgId: string,
  email: string
): Promise<LoadedContact | null> {
  let { data, error } = await supabase
    .from('contacts')
    .select('id, name, email, phone, company')
    .eq('org_id', orgId)
    .eq('email', email)
    .order('created_at', { ascending: true })
    .limit(1)
    .maybeSingle();
  if (error && isMissingColumnError(error)) {
    // contacts.company not migrated yet (worker ahead of 0027) — retry without.
    ({ data, error } = await supabase
      .from('contacts')
      .select('id, name, email, phone')
      .eq('org_id', orgId)
      .eq('email', email)
      .order('created_at', { ascending: true })
      .limit(1)
      .maybeSingle());
  }
  if (error) throw error;
  return data ? ({ company: null, ...(data as object) } as LoadedContact) : null;
}

async function fillContactGaps(
  supabase: SupabaseClient,
  contact: LoadedContact,
  extracted: ExtractedContact
): Promise<void> {
  const patch: Record<string, string> = {};
  const name = extracted.name?.trim();
  const phone = extracted.phone?.trim();
  const company = extracted.company?.trim();
  if (!contact.name && name && name.length > 0) patch.name = name;
  if (!contact.phone && phone && phone.length > 0) patch.phone = phone;
  if (!contact.company && company && company.length > 0) patch.company = company;
  if (Object.keys(patch).length === 0) return;
  let { error } = await supabase.from('contacts').update(patch).eq('id', contact.id);
  if (error && isMissingColumnError(error) && patch.company) {
    delete patch.company;
    if (Object.keys(patch).length === 0) return;
    ({ error } = await supabase.from('contacts').update(patch).eq('id', contact.id));
  }
  if (error) throw error;
}

/**
 * Build the ai_drafts.sources provenance list: the sources actually used by the
 * draft (falling back to the top 3 retrieved when the model named none),
 * de-duplicated, each with its kb_source uri and a short content snippet.
 */
async function buildDraftSources(
  supabase: SupabaseClient,
  matches: KbChunkMatch[],
  usedSourceIds: string[]
): Promise<DraftSourceEntry[]> {
  if (matches.length === 0) return [];
  const used = new Set(usedSourceIds);
  const chosen = matches.filter((match) => used.has(match.source_id));
  const pool = chosen.length > 0 ? chosen : matches.slice(0, 3);

  const uriBySource = await loadSourceUris(supabase, [...new Set(pool.map((m) => m.source_id))]);

  const seen = new Set<string>();
  const entries: DraftSourceEntry[] = [];
  for (const match of pool) {
    if (seen.has(match.source_id)) continue;
    seen.add(match.source_id);
    entries.push({
      source_id: match.source_id,
      uri: uriBySource.get(match.source_id) ?? null,
      snippet: match.content.replace(/\s+/g, ' ').trim().slice(0, SNIPPET_MAX_CHARS),
    });
  }
  return entries;
}

async function loadSourceUris(
  supabase: SupabaseClient,
  sourceIds: string[]
): Promise<Map<string, string | null>> {
  const map = new Map<string, string | null>();
  if (sourceIds.length === 0) return map;
  const { data, error } = await supabase.from('kb_sources').select('id, uri').in('id', sourceIds);
  if (error) throw error;
  for (const row of (data ?? []) as unknown as { id: string; uri: string | null }[]) {
    map.set(row.id, row.uri);
  }
  return map;
}

async function loadOrgName(supabase: SupabaseClient, orgId: string): Promise<string> {
  const { data, error } = await supabase
    .from('organizations')
    .select('name')
    .eq('id', orgId)
    .maybeSingle();
  if (error) throw error;
  const name = (data as { name?: string } | null)?.name;
  return name && name.trim().length > 0 ? name : 'unser Unternehmen';
}

async function loadContact(
  supabase: SupabaseClient,
  contactId: string
): Promise<LoadedContact | null> {
  let { data, error } = await supabase
    .from('contacts')
    .select('id, name, email, phone, company')
    .eq('id', contactId)
    .maybeSingle();
  if (error && isMissingColumnError(error)) {
    // contacts.company not migrated yet (worker ahead of 0027) — retry without.
    ({ data, error } = await supabase
      .from('contacts')
      .select('id, name, email, phone')
      .eq('id', contactId)
      .maybeSingle());
  }
  if (error) throw error;
  return data ? ({ company: null, ...(data as object) } as LoadedContact) : null;
}

// --- ai_runs logging ----------------------------------------------------------

interface AiRunLog {
  orgId: string;
  conversationId: string;
  step: AiRunStep;
  model: string;
  confidence?: number | null;
  latencyMs: number;
  costUsd?: number | null;
  inputSummary?: string | null;
  outputSummary?: string | null;
}

/** Append an ai_runs observability row. Summaries are PII-free by design. */
async function logAiRun(supabase: SupabaseClient, run: AiRunLog): Promise<void> {
  const { error } = await supabase.from('ai_runs').insert({
    org_id: run.orgId,
    conversation_id: run.conversationId,
    step: run.step,
    model: run.model,
    input_summary: run.inputSummary ?? null,
    output_summary: run.outputSummary ?? null,
    confidence: run.confidence ?? null,
    latency_ms: run.latencyMs,
    cost_usd: run.costUsd ?? null,
  });
  if (error) throw error;
}
