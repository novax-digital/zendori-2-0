// "Mit KI erstellen" in the agent editor (migration 0049): a member typed a few
// notes about an agent and asked for a suggested identity. The web app only
// stores the request (request_agent_prompt); this job writes the suggestion
// into the row, and the editor reads it from there.
//
//   queued → running → succeeded | failed
//
// One try per request — a failed one is simply asked for again by the member.
// The job never throws for a request it has claimed, so pg-boss never runs a
// paid call twice. A suggestion from the editor never touches an agent: it only
// reaches `agents.identity` when the member takes it over and saves.
//
// The setup wizard (migration 0052) uses the same request in a second way: the
// owner typed the address of the company's website and asked for the first
// agent to be set up from it. Then `website_url` is set — this job reads the
// home page and writes the identity from it — and `apply_agent_id` names the
// agent the finished text is written into (apply_agent_prompt: only while the
// agent's identity is still the one the request saw, so nobody's edit is lost).
//
// Never logs the notes, the page or the suggestion (§7).
import { AI_MODELS, WebsiteUnusableError, suggestAgentIdentity } from '@zendori/ai';
import {
  isMissingColumnError,
  isMissingRelationError,
  type Logger,
  type SupabaseClient,
} from '@zendori/core';
import { toErrorInfo } from '../db.js';
import { crawledHtmlToText, extractPageTitle, safeFetch } from './index-source.js';

export const AGENT_PROMPT_QUEUE = 'agent.prompt';
/** Retries would repeat a paid call nobody may be waiting for any more. */
export const AGENT_PROMPT_RETRY_LIMIT = 0;
/** The editor waits about a minute; a request older than this is not worth a call. */
export const AGENT_PROMPT_MAX_AGE_MS = 10 * 60_000;
/** A request "running" for longer than this lost its worker. */
export const AGENT_PROMPT_STALE_MS = 5 * 60_000;
/** Requests hold what a member typed — kept for a week, then deleted. */
export const AGENT_PROMPT_KEEP_MS = 7 * 24 * 60 * 60_000;

export interface AgentPromptJob {
  requestId: string;
}

export interface WebsitePage {
  title: string | null;
  text: string;
}

/** Why a website could not be used: it did not answer, or it says nothing. */
export class WebsiteReadError extends Error {
  constructor(readonly code: 'website_unreachable' | 'website_empty') {
    super(code);
    this.name = 'WebsiteReadError';
  }
}

export interface AgentPromptDeps {
  supabase: SupabaseClient;
  logger: Logger;
  /** Injectable for tests. */
  suggest?: typeof suggestAgentIdentity;
  /** Reads the home page of a website request. Injectable for tests. */
  readWebsite?: (url: string) => Promise<WebsitePage>;
  /** Writes the finished identity into the request's agent. Injectable for tests. */
  apply?: (requestId: string, identity: string) => Promise<boolean>;
  now?: () => number;
}

interface RequestRow {
  id: string;
  org_id: string;
  agent_kind: string;
  agent_name: string;
  notes: string;
  current_identity: string | null;
  created_at: string;
  /** 0052; absent before the migration. */
  website_url?: string | null;
  apply_agent_id?: string | null;
}

const REQUEST_COLUMNS = 'id, org_id, agent_kind, agent_name, notes, current_identity, created_at';
/** With the columns of migration 0052. */
const REQUEST_COLUMNS_0052 = `${REQUEST_COLUMNS}, website_url, apply_agent_id`;

// --- reading the home page ---------------------------------------------------------

const WEBSITE_MAX_HTML_CHARS = 1_000_000;
/** Less text than this is a cookie wall or an empty shell, not a home page. */
const WEBSITE_MIN_TEXT_CHARS = 200;
/** The body has to arrive in this time (safeFetch bounds only the wait for the headers). */
const WEBSITE_BODY_TIMEOUT_MS = 15_000;

/**
 * The home page of a website request as plain text, through the crawler's
 * SSRF-hardened fetch (public addresses only, redirects re-checked). Throws a
 * WebsiteReadError — never anything that carries the page.
 */
export async function readWebsitePage(url: string): Promise<WebsitePage> {
  let html: string;
  try {
    const response = await safeFetch(url);
    if (!response.ok) throw new WebsiteReadError('website_unreachable');
    const type = response.headers.get('content-type') ?? '';
    if (!type.includes('html')) throw new WebsiteReadError('website_empty');
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      html = await Promise.race([
        response.text(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new WebsiteReadError('website_unreachable')),
            WEBSITE_BODY_TIMEOUT_MS
          );
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  } catch (err) {
    if (err instanceof WebsiteReadError) throw err;
    // DNS, TLS, timeout, a private address, too many redirects
    throw new WebsiteReadError('website_unreachable');
  }
  html = html.slice(0, WEBSITE_MAX_HTML_CHARS);
  const text = crawledHtmlToText(html).trim();
  if (text.length < WEBSITE_MIN_TEXT_CHARS) throw new WebsiteReadError('website_empty');
  return { title: extractPageTitle(html), text };
}

async function finish(
  supabase: SupabaseClient,
  id: string,
  patch: Record<string, unknown>,
  nowMs: number
): Promise<void> {
  // only a request this job still holds — the stale sweep may have closed it
  const { error } = await supabase
    .from('agent_prompt_requests')
    .update({ ...patch, finished_at: new Date(nowMs).toISOString() })
    .eq('id', id)
    .eq('state', 'running');
  if (error) throw error;
}

/** Writes the suggestion for one request. A no-op unless the request is still queued. */
export async function processAgentPrompt(deps: AgentPromptDeps, requestId: string): Promise<void> {
  const { supabase, logger } = deps;
  const now = deps.now ?? Date.now;

  // claim: queued → running, exactly once. A statement that names a column the
  // database does not have yet changes nothing, so the claim can be asked for
  // again without the columns of 0052 (worker ahead of the migration).
  const claim = (columns: string) =>
    supabase
      .from('agent_prompt_requests')
      .update({ state: 'running', started_at: new Date(now()).toISOString() })
      .eq('id', requestId)
      .eq('state', 'queued')
      .select(columns);
  let { data, error } = await claim(REQUEST_COLUMNS_0052);
  if (error && isMissingColumnError(error)) ({ data, error } = await claim(REQUEST_COLUMNS));
  if (error) {
    if (isMissingRelationError(error)) return;
    throw error;
  }
  const row = ((data ?? []) as unknown as RequestRow[])[0];
  if (!row) return;
  const websiteUrl = row.website_url ?? null;

  try {
    if (now() - Date.parse(row.created_at) > AGENT_PROMPT_MAX_AGE_MS) {
      await finish(supabase, row.id, { state: 'failed', error_code: 'expired' }, now());
      return;
    }

    const { data: org, error: orgError } = await supabase
      .from('organizations')
      .select('name')
      .eq('id', row.org_id)
      .maybeSingle();
    if (orgError) throw orgError;
    const companyName = (org as { name: string } | null)?.name?.trim() || 'dem Unternehmen';

    const startedAt = now();
    // a website request: the identity comes from the home page, not from notes
    // (its stored identity is only what apply_agent_prompt compares against)
    const page = websiteUrl ? await (deps.readWebsite ?? readWebsitePage)(websiteUrl) : null;
    const suggestion = await (deps.suggest ?? suggestAgentIdentity)({
      companyName,
      agentKind: row.agent_kind === 'voice' ? 'voice' : 'text',
      agentName: row.agent_name,
      notes: row.notes,
      currentIdentity: page ? null : row.current_identity,
      ...(page && websiteUrl
        ? { website: { url: websiteUrl, title: page.title, text: page.text } }
        : {}),
    });

    // The wizard asked for the text to be written into its agent. This happens
    // BEFORE the request is closed, so whoever reads "succeeded" also reads
    // whether the agent has the text. A failure here loses nothing: the
    // suggestion stays in the request.
    let applied = false;
    if (row.apply_agent_id) {
      try {
        applied = await (deps.apply ?? ((id, identity) => applyToAgent(supabase, id, identity)))(
          row.id,
          suggestion.result
        );
      } catch (applyError) {
        logger.warn({ requestId: row.id, err: toErrorInfo(applyError) }, 'agent identity not applied');
      }
    }

    await finish(
      supabase,
      row.id,
      {
        state: 'succeeded',
        result: suggestion.result,
        error_code: null,
        model: AI_MODELS.draft,
        cost_usd: suggestion.costUsd,
        latency_ms: now() - startedAt,
      },
      now()
    );
    logger.info(
      { requestId: row.id, fromWebsite: page !== null, applied },
      'agent identity suggested'
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : '';
    const code =
      err instanceof WebsiteReadError
        ? err.code
        : err instanceof WebsiteUnusableError
          ? 'website_empty'
          : message.includes('ANTHROPIC_API_KEY')
            ? 'not_configured'
            : message.includes('war leer')
              ? 'empty_result'
              : 'ai_failed';
    logger.warn({ requestId: row.id, code, err: toErrorInfo(err) }, 'agent identity failed');
    try {
      await finish(supabase, row.id, { state: 'failed', error_code: code }, now());
    } catch (writeError) {
      // the stale sweep closes the request
      logger.error({ requestId: row.id, err: toErrorInfo(writeError) }, 'agent identity not closed');
    }
  }
}

/** apply_agent_prompt (0052): true = the agent now has the text. */
async function applyToAgent(
  supabase: SupabaseClient,
  requestId: string,
  identity: string
): Promise<boolean> {
  const { data, error } = await supabase.rpc('apply_agent_prompt', {
    p_request_id: requestId,
    p_identity: identity,
  });
  if (error) throw error;
  return data === true;
}

/** Closes requests whose worker died mid-call, so the editor stops waiting. */
export async function failStaleAgentPrompts(
  supabase: SupabaseClient,
  nowMs: number = Date.now()
): Promise<void> {
  const { error } = await supabase
    .from('agent_prompt_requests')
    .update({ state: 'failed', error_code: 'stale', finished_at: new Date(nowMs).toISOString() })
    .eq('state', 'running')
    .lt('started_at', new Date(nowMs - AGENT_PROMPT_STALE_MS).toISOString());
  if (error && !isMissingRelationError(error)) throw error;
}

/** Deletes requests older than a week. */
export async function pruneAgentPrompts(
  supabase: SupabaseClient,
  nowMs: number = Date.now()
): Promise<void> {
  const { error } = await supabase
    .from('agent_prompt_requests')
    .delete()
    .lt('created_at', new Date(nowMs - AGENT_PROMPT_KEEP_MS).toISOString());
  if (error && !isMissingRelationError(error)) throw error;
}
