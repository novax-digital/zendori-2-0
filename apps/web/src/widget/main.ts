import { normalizeWidgetTheme } from '@zendori/channels/chat-theme';
import {
  createOrResumeSession,
  fetchBootstrap,
  fetchReplyImages,
  sendWidgetMessage,
  WidgetApiError,
} from './api';
import { loadWidgetFont } from './fonts';
import { RealtimeConnection } from './realtime';
import {
  clearStoredSession,
  isContactPromptDone,
  isTeaserDismissed,
  loadStoredSession,
  markContactPromptDone,
  markTeaserDismissed,
  saveStoredSession,
  testStorageId,
} from './storage';
import { createWidgetUi } from './ui';
import type { BubbleHandle } from './ui';
import type {
  BootstrapResponse,
  ContactDetails,
  HistoryMessage,
  SessionResponse,
  WidgetConfig,
} from './types';

/**
 * Embeddable chat widget entry point. Included on customer websites via a
 * single script tag:
 *
 *   <script src="https://…/widget.js" data-zendori-token="TOKEN" async></script>
 *
 * Optional: data-zendori-url overrides the API base (default: script origin).
 *
 * data-zendori-test is for Zendori's own "Test" tab only (see WidgetConfig.test):
 * the chat opens right away and keeps its own session, apart from the one a
 * visitor of the same browser may have on the live widget.
 */

declare global {
  interface Window {
    __zendoriWidgetLoaded?: boolean;
  }
}

type OutgoingMessage = {
  clientMessageId: string;
  content: string;
  bubble: BubbleHandle;
};

const SEND_ATTEMPTS = 3;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const RETRY_DELAY_START_MS = 15_000;
const RETRY_DELAY_MAX_MS = 60_000;
// Hard cap for the typing indicator: the widget cannot know the conversation
// mode (bot vs. human), so the dots are shown after every successful send and
// this failsafe guarantees they never get stuck when no reply arrives (e.g.
// human mode, paused agent, or a dropped broadcast).
const TYPING_TIMEOUT_MS = 30_000;
/** The invitation next to the launcher appears after the page had a moment to settle. */
const TEASER_DELAY_MS = 4_000;
// A reply must also arrive where the live connection does not (a network that
// blocks websockets, a phone that was locked): while an answer is awaited and
// the connection is down, the history is asked for now and then.
const REPLY_POLL_MS = 12_000;
// The session route allows 10 requests a minute PER IP ADDRESS, and visitors
// often share one (an office, a mobile carrier). So the widget never asks more
// often than this, whatever the reason — and not at all while replies arrive live.
const SYNC_MIN_GAP_MS = 10_000;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

function generateClientMessageId(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  // fallback for non-secure contexts (crypto.randomUUID needs HTTPS/localhost)
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex: string[] = [];
  bytes.forEach((byte) => hex.push(byte.toString(16).padStart(2, '0')));
  return (
    `${hex.slice(0, 4).join('')}-${hex.slice(4, 6).join('')}-${hex.slice(6, 8).join('')}-` +
    `${hex.slice(8, 10).join('')}-${hex.slice(10, 16).join('')}`
  );
}

function findOwnScript(): HTMLScriptElement | null {
  const current = document.currentScript;
  if (current instanceof HTMLScriptElement && current.dataset.zendoriToken) return current;
  const scripts = document.querySelectorAll<HTMLScriptElement>('script[data-zendori-token]');
  return scripts.length > 0 ? (scripts[scripts.length - 1] ?? null) : null;
}

function resolveConfig(): WidgetConfig | null {
  const script = findOwnScript();
  if (!script) return null;
  const token = script.dataset.zendoriToken?.trim() ?? '';
  if (!token) return null;
  const explicitBase = script.dataset.zendoriUrl?.trim();
  let apiBase = '';
  if (explicitBase) {
    apiBase = explicitBase.replace(/\/+$/, '');
  } else if (script.src) {
    try {
      apiBase = new URL(script.src, window.location.href).origin;
    } catch {
      apiBase = '';
    }
  }
  if (!apiBase) apiBase = window.location.origin;
  return { token, apiBase, test: script.dataset.zendoriTest !== undefined };
}

async function bootstrapWithRetry(
  config: WidgetConfig
): Promise<BootstrapResponse | 'not-found' | 'unavailable'> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (attempt > 0) await delay(1000 * attempt);
    try {
      return await fetchBootstrap(config);
    } catch (error) {
      // unknown/inactive token → widget stays invisible, no retries
      if (
        error instanceof WidgetApiError &&
        error.status >= 400 &&
        error.status < 500 &&
        error.status !== 429
      ) {
        return 'not-found';
      }
    }
  }
  return 'unavailable';
}

async function initialize(config: WidgetConfig): Promise<void> {
  const bootData = await bootstrapWithRetry(config);
  if (bootData === 'not-found') return;
  if (bootData === 'unavailable') {
    // try again once connectivity returns
    window.addEventListener(
      'online',
      () => {
        void initialize(config);
      },
      { once: true }
    );
    return;
  }
  mount(config, bootData);
}

function mount(config: WidgetConfig, bootData: BootstrapResponse): void {
  const host = document.createElement('div');
  host.setAttribute('data-zendori-widget', '');
  const shadow = host.attachShadow({ mode: 'closed' });
  document.body.appendChild(host);

  const queue: OutgoingMessage[] = [];
  const renderedIds = new Set<string>();
  let flushing = false;
  let refreshAfterFlush = false;
  let retryTimer: number | null = null;
  let retryDelayMs = RETRY_DELAY_START_MS;
  let activeSession: { conversationId: string; secret: string } | null = null;
  let sessionFlight: Promise<SessionResponse | null> | null = null;
  // Everything this browser remembers is kept per widget; a test keeps its own
  // set, so trying the widget out never touches a real visitor session.
  const storageId = config.test ? testStorageId(config.token) : config.token;

  // never trust the stored shape: old three-field themes, missing keys, edits
  const theme = normalizeWidgetTheme(bootData.theme);
  loadWidgetFont(theme, config.apiBase);

  const ui = createWidgetUi(shadow, theme, {
    onSend: (content) => {
      enqueueMessage(content);
    },
    onContactSave: (name, email) => saveContact(name, email),
    onContactSkip: () => {
      markContactPromptDone(storageId);
    },
    onTeaserDismiss: () => {
      markTeaserDismissed(storageId);
    },
  });

  // Invite ONCE per browser: not for returning chatters, and never a second
  // time — showing it counts, whether the visitor then closes it, opens the
  // chat or just moves on to the next page.
  if (theme.teaser && !isTeaserDismissed(storageId) && !loadStoredSession(storageId)) {
    window.setTimeout(() => {
      if (ui.isOpen() || isTeaserDismissed(storageId)) return;
      ui.showTeaser();
      markTeaserDismissed(storageId);
    }, TEASER_DELAY_MS);
  }

  const realtime = new RealtimeConnection(bootData.realtime, handleReply);

  let typingTimer: number | null = null;
  let replyPoll: number | null = null;
  let syncing = false;
  let lastSyncAt = 0;
  /** The visitor wrote something — now or in an earlier visit of this conversation. */
  let hasWritten = false;

  /**
   * Name and e-mail are asked for as a card in the conversation, once the
   * visitor got an answer (or waited for one in vain) — not while they are
   * still typing their first message.
   */
  function maybeAskContact(): void {
    if (!hasWritten || isContactPromptDone(storageId)) return;
    ui.showContactPrompt();
  }

  function stopReplyPoll(): void {
    if (replyPoll !== null) {
      window.clearInterval(replyPoll);
      replyPoll = null;
    }
  }

  /** Shows the "…" bubble and (re-)arms the failsafe that removes it. */
  function showTypingIndicator(): void {
    ui.showTyping();
    if (typingTimer !== null) window.clearTimeout(typingTimer);
    typingTimer = window.setTimeout(() => {
      typingTimer = null;
      stopReplyPoll();
      ui.hideTyping();
      // nobody answered yet: this is when leaving an address makes sense
      maybeAskContact();
    }, TYPING_TIMEOUT_MS);
    if (replyPoll === null) {
      replyPoll = window.setInterval(() => {
        // live connection up: the reply comes by itself, nothing to ask for
        if (!realtime.isLive()) void syncReplies();
      }, REPLY_POLL_MS);
    }
  }

  function hideTypingIndicator(): void {
    if (typingTimer !== null) {
      window.clearTimeout(typingTimer);
      typingTimer = null;
    }
    stopReplyPoll();
    ui.hideTyping();
  }

  function handleReply(message: HistoryMessage): void {
    // any inbound broadcast means the other side responded — even a duplicate
    // or non-text payload ends the "…" state
    hideTypingIndicator();
    if (message.content_type !== 'text') return;
    if (renderedIds.has(message.id)) return;
    renderedIds.add(message.id);
    ui.addAgentMessage(message.content, { at: message.created_at });
    void appendReplyImages(message.id);
    maybeAskContact();
  }

  /**
   * Appends the replies the live connection did not deliver: asked while an
   * answer is awaited without a live connection, and whenever the page comes
   * back to the foreground (what was broadcast meanwhile is not repeated).
   * Only replies are added — the visitor's own messages are on screen already.
   */
  async function syncReplies(): Promise<void> {
    if (syncing || flushing || !activeSession) return;
    if (Date.now() - lastSyncAt < SYNC_MIN_GAP_MS) return;
    lastSyncAt = Date.now();
    syncing = true;
    try {
      const before = activeSession.conversationId;
      const result = await requestSession();
      if (!result) return;
      if (result.conversationId !== before) {
        // the session moved on to a new conversation (ticket separation)
        renderHistory(result.messages);
        return;
      }
      for (const message of result.messages) {
        if (message.sender_type === 'contact' || renderedIds.has(message.id)) continue;
        handleReply(message);
      }
    } catch {
      // offline or rate-limited: the next occasion asks again
    } finally {
      syncing = false;
    }
  }

  /**
   * Fetch and append any images the bot attached to a reply (0025). Fire and
   * forget: the text is already on screen, and a failure leaves the chat intact.
   * One small request per agent/bot reply — the broadcast payload cannot carry
   * this, see fetchReplyImages.
   */
  async function appendReplyImages(messageId: string): Promise<void> {
    const session = activeSession;
    if (!session) return;
    const images = await fetchReplyImages(config, session, messageId);
    for (const image of images) ui.addAgentImage(image.url, 'Bild zur Antwort');
  }

  /**
   * POSTs /api/widget/session (with resume credentials when present), stores
   * the session and (re-)joins the broadcast topic. Concurrent callers share
   * one in-flight request. An expired resume clears the stored session and
   * resolves to null — the widget then behaves like a first-time visitor and
   * a later call (without resume) creates the fresh session.
   */
  function requestSession(): Promise<SessionResponse | null> {
    if (sessionFlight) return sessionFlight;
    const flight = (async (): Promise<SessionResponse | null> => {
      try {
        const stored = loadStoredSession(storageId);
        const result = await createOrResumeSession(config, stored);
        if (result === 'expired') {
          activeSession = null;
          clearStoredSession(storageId);
          return null;
        }
        const secret = result.secret || stored?.secret || '';
        activeSession = { conversationId: result.conversationId, secret };
        saveStoredSession(storageId, activeSession);
        realtime.subscribe(result.topic);
        return result;
      } finally {
        sessionFlight = null;
      }
    })();
    sessionFlight = flight;
    return flight;
  }

  /** Rebuilds the message list from server history, then re-appends unsent local messages. */
  function renderHistory(history: HistoryMessage[]): void {
    hideTypingIndicator(); // a reload replaces the whole list — drop the stale timer too
    renderedIds.clear();
    ui.resetMessages();
    let answered = false;
    for (const message of history) {
      if (message.content_type !== 'text') continue;
      renderedIds.add(message.id);
      if (message.sender_type === 'contact') {
        hasWritten = true;
        ui.addContactMessage(message.content, message.created_at).setState('sent');
      } else {
        answered = true;
        ui.addAgentMessage(message.content, { notify: false, at: message.created_at });
        void appendReplyImages(message.id);
      }
    }
    for (const item of queue) {
      item.bubble = ui.addContactMessage(item.content);
    }
    // the list was rebuilt — the contact card goes back to its end
    if (answered) maybeAskContact();
  }

  /** Resume: reload history + resubscribe (initial load and 'online' event). */
  async function refreshFromServer(attempts: number): Promise<void> {
    if (flushing) {
      // never rebuild the message list while a flush is running — the reload
      // is picked up again right after the flush finishes
      refreshAfterFlush = true;
      return;
    }
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (attempt > 0) await delay(1500 * attempt);
      try {
        const result = await requestSession();
        if (!result) {
          // expired session was discarded — continue as a first-time visitor
          ui.setOffline(false);
          return;
        }
        renderHistory(result.messages);
        ui.setOffline(false);
        void flushQueue();
        return;
      } catch {
        // 503/network error: KEEP the stored session, retry with backoff,
        // then leave the offline banner visible until the next occasion
      }
    }
    ui.setOffline(true);
  }

  function enqueueMessage(content: string): void {
    hasWritten = true;
    queue.push({
      clientMessageId: generateClientMessageId(),
      content,
      bubble: ui.addContactMessage(content),
    });
    void flushQueue();
  }

  function clearRetryTimer(): void {
    if (retryTimer !== null) {
      window.clearTimeout(retryTimer);
      retryTimer = null;
    }
  }

  /** Backoff timer that re-attempts the queue flush (15 s → 30 s → 60 s → 60 s …). */
  function scheduleRetry(): void {
    if (retryTimer !== null) return;
    retryTimer = window.setTimeout(() => {
      retryTimer = null;
      void flushQueue();
    }, retryDelayMs);
    retryDelayMs = Math.min(retryDelayMs * 2, RETRY_DELAY_MAX_MS);
  }

  async function flushQueue(): Promise<void> {
    if (flushing) return;
    flushing = true;
    clearRetryTimer();
    let retryLater = false;
    try {
      while (queue.length > 0) {
        const item = queue[0];
        if (!item) break;
        item.bubble.setState('sending');
        const outcome = await trySend(item);
        if (outcome === 'retry-later') {
          // stays queued — retried by the backoff timer, the next 'online'
          // event or the next send
          item.bubble.setState('failed');
          ui.setOffline(true);
          retryLater = true;
          return;
        }
        queue.shift();
        if (outcome === 'sent') {
          item.bubble.setState('sent');
          ui.setOffline(false);
          // the reply pipeline takes several seconds — show "…" until the
          // broadcast reply arrives (or the failsafe timeout clears it)
          showTypingIndicator();
        } else {
          item.bubble.setState('failed');
        }
      }
      // queue drained — reset the backoff for the next outage
      retryDelayMs = RETRY_DELAY_START_MS;
    } finally {
      flushing = false;
      if (retryLater) scheduleRetry();
      if (refreshAfterFlush) {
        // history reload deferred by a concurrent flush (see refreshFromServer)
        refreshAfterFlush = false;
        void refreshFromServer(3);
      }
    }
  }

  /**
   * Sends one message with up to SEND_ATTEMPTS attempts (backoff, SAME
   * clientMessageId — the server dedupes redeliveries via external_id).
   */
  async function trySend(item: OutgoingMessage): Promise<'sent' | 'rejected' | 'retry-later'> {
    for (let attempt = 0; attempt < SEND_ATTEMPTS; attempt += 1) {
      if (attempt > 0) await delay(1500 * attempt);
      try {
        if (!activeSession) await requestSession();
        const session = activeSession;
        if (!session) continue;
        await sendWidgetMessage(config, session, {
          clientMessageId: item.clientMessageId,
          content: item.content,
        });
        return 'sent';
      } catch (error) {
        if (error instanceof WidgetApiError) {
          if (error.status === 401 || error.status === 404) {
            // stale/invalid session — the next attempt creates a fresh one
            activeSession = null;
            clearStoredSession(storageId);
            continue;
          }
          if (error.status === 400) return 'rejected';
          continue; // 429 / 5xx → backoff and retry
        }
        ui.setOffline(true); // network-level failure
      }
    }
    return 'retry-later';
  }

  async function saveContact(name: string, email: string): Promise<string | null> {
    const trimmedName = name.trim();
    const trimmedEmail = email.trim();
    if (!trimmedName && !trimmedEmail) return 'Bitte Name oder E-Mail-Adresse angeben.';
    if (trimmedEmail && !EMAIL_PATTERN.test(trimmedEmail)) {
      return 'Bitte eine gültige E-Mail-Adresse angeben.';
    }
    try {
      if (!activeSession) await requestSession();
      const session = activeSession;
      if (!session) throw new Error('No widget session available');
      const contact: ContactDetails = {};
      if (trimmedName) contact.name = trimmedName;
      if (trimmedEmail) contact.email = trimmedEmail;
      // contact-only message: updates the contact, no chat message is created
      await sendWidgetMessage(config, session, {
        clientMessageId: generateClientMessageId(),
        contact,
      });
      markContactPromptDone(storageId);
      return null;
    } catch (error) {
      if (error instanceof WidgetApiError && error.status === 400) {
        return 'Bitte eine gültige E-Mail-Adresse angeben.';
      }
      return 'Speichern hat leider nicht geklappt — bitte versuchen Sie es später erneut.';
    }
  }

  window.addEventListener('offline', () => {
    ui.setOffline(true);
  });
  window.addEventListener('online', () => {
    if (activeSession || loadStoredSession(storageId)) {
      // re-join the broadcast channel and reload history to catch missed replies
      void refreshFromServer(3);
    } else {
      ui.setOffline(false);
      void flushQueue();
    }
  });

  // Back in the foreground (a phone that was locked, another tab, the page
  // restored from the back/forward cache): fetch what was missed meanwhile.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void syncReplies();
  });
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) void syncReplies();
  });

  // resume an existing session on load: render history + subscribe
  if (loadStoredSession(storageId)) {
    void refreshFromServer(3);
  }
  // the "Test" tab is there to chat — no extra click on the launcher
  if (config.test) ui.open();
}

function boot(): void {
  if (window.__zendoriWidgetLoaded) return;
  const config = resolveConfig();
  if (!config) return;
  window.__zendoriWidgetLoaded = true;
  const start = (): void => {
    void initialize(config);
  };
  if (document.body) start();
  else document.addEventListener('DOMContentLoaded', start, { once: true });
}

boot();
