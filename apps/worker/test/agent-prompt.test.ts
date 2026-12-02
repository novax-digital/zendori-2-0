import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLogger, type SupabaseClient } from '@zendori/core';
import { WebsiteUnusableError, type suggestAgentIdentity } from '@zendori/ai';
import {
  AGENT_PROMPT_KEEP_MS,
  AGENT_PROMPT_MAX_AGE_MS,
  AGENT_PROMPT_STALE_MS,
  WebsiteReadError,
  failStaleAgentPrompts,
  processAgentPrompt,
  pruneAgentPrompts,
  readWebsitePage,
} from '../src/pipeline/agent-prompt.js';
import { createMemoryDb, type MemoryDb } from './memory-supabase.js';

// Migration 0049: the suggested identity of the agent editor. Pins that a
// request is answered exactly once, that the paid call is never repeated, and
// that a request always ends — the editor is waiting on the row.

const ORG = '11111111-1111-4111-8111-111111111111';
const REQUEST = '22222222-2222-4222-8222-222222222222';
const NOW = Date.parse('2026-11-27T10:00:00Z');
const logger = createLogger('test', 'silent');

type Suggest = typeof suggestAgentIdentity;

function request(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: REQUEST,
    org_id: ORG,
    requested_by: 'u-owner',
    agent_kind: 'text',
    agent_name: 'Lisa',
    notes: 'Kundenservice für Solaranlagen, duzen, keine Preise nennen',
    current_identity: null,
    state: 'queued',
    result: null,
    error_code: null,
    created_at: new Date(NOW - 2_000).toISOString(),
    started_at: null,
    finished_at: null,
    ...overrides,
  };
}

function setup(row: Record<string, unknown> = request()): MemoryDb {
  return createMemoryDb({
    agent_prompt_requests: [row],
    organizations: [{ id: ORG, name: 'Strong Energy GmbH' }],
  });
}

const answer = (text: string): Suggest =>
  vi.fn<Suggest>(async () => ({
    result: text,
    usage: { inputTokens: 600, outputTokens: 300 },
    costUsd: 0.0063,
  }));

describe('suggested agent identity', () => {
  it('writes the suggestion into the request, with the company from the database', async () => {
    const db = setup();
    const suggest = answer('Du bist Lisa, die Support-Assistentin von Strong Energy.');
    await processAgentPrompt({ supabase: db.client, logger, suggest, now: () => NOW }, REQUEST);

    expect(suggest).toHaveBeenCalledTimes(1);
    expect(suggest).toHaveBeenCalledWith({
      companyName: 'Strong Energy GmbH',
      agentKind: 'text',
      agentName: 'Lisa',
      notes: 'Kundenservice für Solaranlagen, duzen, keine Preise nennen',
      currentIdentity: null,
    });
    const row = db.rows('agent_prompt_requests')[0]!;
    expect(row.state).toBe('succeeded');
    expect(row.result).toBe('Du bist Lisa, die Support-Assistentin von Strong Energy.');
    expect(row.error_code).toBeNull();
    expect(row.model).toBe('claude-sonnet-4-6');
    expect(row.cost_usd).toBe(0.0063);
    expect(row.started_at).toBe(new Date(NOW).toISOString());
    expect(row.finished_at).toBe(new Date(NOW).toISOString());
  });

  it('passes the kind of a voice agent and the identity to rework', async () => {
    const db = setup(request({ agent_kind: 'voice', current_identity: 'Du bist Max.' }));
    const suggest = answer('Du bist Max und sprichst in kurzen Sätzen.');
    await processAgentPrompt({ supabase: db.client, logger, suggest, now: () => NOW }, REQUEST);
    expect(suggest).toHaveBeenCalledWith(
      expect.objectContaining({ agentKind: 'voice', currentIdentity: 'Du bist Max.' })
    );
  });

  it('answers a request once: a second job finds nothing to do', async () => {
    const db = setup();
    const suggest = answer('Du bist Lisa.');
    const deps = { supabase: db.client, logger, suggest, now: () => NOW };
    await processAgentPrompt(deps, REQUEST);
    await processAgentPrompt(deps, REQUEST);
    expect(suggest).toHaveBeenCalledTimes(1);
  });

  it('leaves alone what is not queued', async () => {
    for (const state of ['running', 'succeeded', 'failed']) {
      const db = setup(request({ state, result: state === 'succeeded' ? 'alt' : null }));
      const suggest = answer('neu');
      await processAgentPrompt({ supabase: db.client, logger, suggest, now: () => NOW }, REQUEST);
      expect(suggest).not.toHaveBeenCalled();
      expect(db.rows('agent_prompt_requests')[0]!.state).toBe(state);
    }
  });

  it('a failed call ends the request and is not repeated', async () => {
    const db = setup();
    const suggest = vi.fn<Suggest>(async () => {
      throw new Error('529 overloaded');
    });
    const deps = { supabase: db.client, logger, suggest, now: () => NOW };
    await expect(processAgentPrompt(deps, REQUEST)).resolves.toBeUndefined();
    const row = db.rows('agent_prompt_requests')[0]!;
    expect(row.state).toBe('failed');
    expect(row.error_code).toBe('ai_failed');
    expect(row.result).toBeNull();
    expect(row.finished_at).toBe(new Date(NOW).toISOString());

    await processAgentPrompt(deps, REQUEST);
    expect(suggest).toHaveBeenCalledTimes(1);
  });

  it('names a missing key and an empty answer', async () => {
    const cases: [string, string][] = [
      ['ANTHROPIC_API_KEY ist nicht gesetzt.', 'not_configured'],
      ['Der Vorschlag für die Identität war leer.', 'empty_result'],
    ];
    for (const [message, code] of cases) {
      const db = setup();
      const suggest = vi.fn<Suggest>(async () => {
        throw new Error(message);
      });
      await processAgentPrompt({ supabase: db.client, logger, suggest, now: () => NOW }, REQUEST);
      expect(db.rows('agent_prompt_requests')[0]!.error_code).toBe(code);
    }
  });

  it('does not pay for a request nobody waits for any more', async () => {
    const db = setup(
      request({ created_at: new Date(NOW - AGENT_PROMPT_MAX_AGE_MS - 1_000).toISOString() })
    );
    const suggest = answer('zu spät');
    await processAgentPrompt({ supabase: db.client, logger, suggest, now: () => NOW }, REQUEST);
    expect(suggest).not.toHaveBeenCalled();
    const row = db.rows('agent_prompt_requests')[0]!;
    expect(row.state).toBe('failed');
    expect(row.error_code).toBe('expired');
  });

  it('does not overwrite a request the sweep closed while the call was running', async () => {
    const db = setup();
    const suggest = vi.fn<Suggest>(async () => {
      // the stale sweep closes the request while the model is still writing
      Object.assign(db.rows('agent_prompt_requests')[0]!, { state: 'failed', error_code: 'stale' });
      return { result: 'zu spät', usage: { inputTokens: 1, outputTokens: 1 }, costUsd: 0 };
    });
    await processAgentPrompt({ supabase: db.client, logger, suggest, now: () => NOW }, REQUEST);
    const row = db.rows('agent_prompt_requests')[0]!;
    expect(row.state).toBe('failed');
    expect(row.error_code).toBe('stale');
    expect(row.result).toBeNull();
  });

  it('still answers when the organization has no name', async () => {
    const db = createMemoryDb({ agent_prompt_requests: [request()], organizations: [] });
    const suggest = answer('Du bist Lisa.');
    await processAgentPrompt({ supabase: db.client, logger, suggest, now: () => NOW }, REQUEST);
    expect(suggest).toHaveBeenCalledWith(expect.objectContaining({ companyName: 'dem Unternehmen' }));
    expect(db.rows('agent_prompt_requests')[0]!.state).toBe('succeeded');
  });
});

describe('housekeeping of identity requests', () => {
  it('closes requests whose worker died, and only those', async () => {
    const db = createMemoryDb({
      agent_prompt_requests: [
        request({
          id: 'old',
          state: 'running',
          started_at: new Date(NOW - AGENT_PROMPT_STALE_MS - 1_000).toISOString(),
        }),
        request({ id: 'fresh', state: 'running', started_at: new Date(NOW - 10_000).toISOString() }),
        request({ id: 'queued', state: 'queued' }),
      ],
    });
    await failStaleAgentPrompts(db.client, NOW);
    const state = (id: string) => db.rows('agent_prompt_requests').find((row) => row.id === id)!;
    expect(state('old').state).toBe('failed');
    expect(state('old').error_code).toBe('stale');
    expect(state('fresh').state).toBe('running');
    expect(state('queued').state).toBe('queued');
  });

  it('deletes requests after a week', async () => {
    const db = createMemoryDb({
      agent_prompt_requests: [
        request({ id: 'old', created_at: new Date(NOW - AGENT_PROMPT_KEEP_MS - 1_000).toISOString() }),
        request({ id: 'recent', created_at: new Date(NOW - 60_000).toISOString() }),
      ],
    });
    await pruneAgentPrompts(db.client, NOW);
    expect(db.rows('agent_prompt_requests').map((row) => row.id)).toEqual(['recent']);
  });
});

// Migration 0052: the setup wizard asks for an identity written from the
// company's home page, and for it to be written into the agent it just created.
describe('identity from a website (setup wizard)', () => {
  const AGENT = '33333333-3333-4333-8333-333333333333';
  const STARTER = 'Du bist der KI-Assistent von Strong Energy GmbH.';
  const PAGE = { title: 'Strong Energy – Solaranlagen', text: 'Wir planen und bauen Solaranlagen.' };

  const websiteRequest = (overrides: Record<string, unknown> = {}) =>
    request({
      agent_name: 'Support-Assistent',
      notes: 'Website: https://www.strong-energy.example/',
      current_identity: STARTER,
      website_url: 'https://www.strong-energy.example/',
      apply_agent_id: AGENT,
      applied_at: null,
      ...overrides,
    });

  /** What apply_agent_prompt does in the database, on the rows of the test. */
  function applyLike(db: MemoryDb) {
    return vi.fn(async (requestId: string, identity: string): Promise<boolean> => {
      const row = db.rows('agent_prompt_requests').find((r) => r.id === requestId);
      if (!row || row.state !== 'running' || !row.apply_agent_id) return false;
      const agent = db.rows('agents').find((a) => a.id === row.apply_agent_id);
      if (!agent || agent.identity !== row.current_identity) return false;
      agent.identity = identity;
      row.applied_at = new Date(NOW).toISOString();
      return true;
    });
  }

  function setupWebsite(row = websiteRequest(), identity: string | null = STARTER): MemoryDb {
    return createMemoryDb({
      agent_prompt_requests: [row],
      organizations: [{ id: ORG, name: 'Strong Energy GmbH' }],
      agents: [{ id: AGENT, org_id: ORG, name: 'Support-Assistent', identity }],
    });
  }

  it('reads the home page, writes from it and puts the text into the agent', async () => {
    const db = setupWebsite();
    const suggest = answer('Du bist der Assistent von Strong Energy und duzt.');
    const readWebsite = vi.fn(async () => PAGE);
    const apply = applyLike(db);
    await processAgentPrompt(
      { supabase: db.client, logger, suggest, readWebsite, apply, now: () => NOW },
      REQUEST
    );

    expect(readWebsite).toHaveBeenCalledWith('https://www.strong-energy.example/');
    expect(suggest).toHaveBeenCalledWith({
      companyName: 'Strong Energy GmbH',
      agentKind: 'text',
      agentName: 'Support-Assistent',
      notes: 'Website: https://www.strong-energy.example/',
      // the starter identity is not something to rework — it is only compared
      currentIdentity: null,
      website: { url: 'https://www.strong-energy.example/', ...PAGE },
    });
    expect(apply).toHaveBeenCalledWith(REQUEST, 'Du bist der Assistent von Strong Energy und duzt.');
    expect(db.rows('agents')[0]!.identity).toBe('Du bist der Assistent von Strong Energy und duzt.');
    const row = db.rows('agent_prompt_requests')[0]!;
    expect(row.state).toBe('succeeded');
    expect(row.result).toBe('Du bist der Assistent von Strong Energy und duzt.');
    expect(row.applied_at).toBe(new Date(NOW).toISOString());
  });

  it('writes into the agent before it closes the request', async () => {
    const db = setupWebsite();
    const seen: unknown[] = [];
    const apply = vi.fn(async () => {
      seen.push(db.rows('agent_prompt_requests')[0]!.state);
      return true;
    });
    await processAgentPrompt(
      { supabase: db.client, logger, suggest: answer('neu'), readWebsite: async () => PAGE, apply, now: () => NOW },
      REQUEST
    );
    // whoever reads "succeeded" also reads whether the agent has the text
    expect(seen).toEqual(['running']);
    expect(db.rows('agent_prompt_requests')[0]!.state).toBe('succeeded');
  });

  it('keeps an identity the owner edited in the meantime; the suggestion stays readable', async () => {
    const db = setupWebsite(websiteRequest(), 'Eigener Text der Inhaberin.');
    const apply = applyLike(db);
    await processAgentPrompt(
      { supabase: db.client, logger, suggest: answer('Text aus der Website.'), readWebsite: async () => PAGE, apply, now: () => NOW },
      REQUEST
    );
    expect(db.rows('agents')[0]!.identity).toBe('Eigener Text der Inhaberin.');
    const row = db.rows('agent_prompt_requests')[0]!;
    expect(row.state).toBe('succeeded');
    expect(row.result).toBe('Text aus der Website.');
    expect(row.applied_at).toBeNull();
  });

  it('a write that fails loses nothing: the request still succeeds with its text', async () => {
    const db = setupWebsite();
    const apply = vi.fn(async () => {
      throw new Error('connection reset');
    });
    await processAgentPrompt(
      { supabase: db.client, logger, suggest: answer('Text aus der Website.'), readWebsite: async () => PAGE, apply, now: () => NOW },
      REQUEST
    );
    const row = db.rows('agent_prompt_requests')[0]!;
    expect(row.state).toBe('succeeded');
    expect(row.result).toBe('Text aus der Website.');
    expect(db.rows('agents')[0]!.identity).toBe(STARTER);
  });

  it('a website that does not answer costs no call and ends the request', async () => {
    for (const code of ['website_unreachable', 'website_empty'] as const) {
      const db = setupWebsite();
      const suggest = answer('nie');
      const apply = applyLike(db);
      const readWebsite = vi.fn(async () => {
        throw new WebsiteReadError(code);
      });
      await processAgentPrompt(
        { supabase: db.client, logger, suggest, readWebsite, apply, now: () => NOW },
        REQUEST
      );
      expect(suggest).not.toHaveBeenCalled();
      expect(apply).not.toHaveBeenCalled();
      const row = db.rows('agent_prompt_requests')[0]!;
      expect(row.state).toBe('failed');
      expect(row.error_code).toBe(code);
      expect(db.rows('agents')[0]!.identity).toBe(STARTER);
    }
  });

  it('a page the model cannot write from is "empty", and the agent keeps its text', async () => {
    const db = setupWebsite();
    const apply = applyLike(db);
    const suggest = vi.fn<Suggest>(async () => {
      throw new WebsiteUnusableError();
    });
    await processAgentPrompt(
      { supabase: db.client, logger, suggest, readWebsite: async () => PAGE, apply, now: () => NOW },
      REQUEST
    );
    expect(apply).not.toHaveBeenCalled();
    const row = db.rows('agent_prompt_requests')[0]!;
    expect(row.state).toBe('failed');
    expect(row.error_code).toBe('website_empty');
    expect(db.rows('agents')[0]!.identity).toBe(STARTER);
  });

  it('a website request without an agent to write into is only a suggestion', async () => {
    const db = setupWebsite(websiteRequest({ apply_agent_id: null }));
    const apply = applyLike(db);
    await processAgentPrompt(
      { supabase: db.client, logger, suggest: answer('Text.'), readWebsite: async () => PAGE, apply, now: () => NOW },
      REQUEST
    );
    expect(apply).not.toHaveBeenCalled();
    expect(db.rows('agent_prompt_requests')[0]!.state).toBe('succeeded');
    expect(db.rows('agents')[0]!.identity).toBe(STARTER);
  });

  it('a request of the editor never reads a website and never writes into an agent', async () => {
    const db = setup();
    const readWebsite = vi.fn(async () => PAGE);
    const apply = vi.fn(async () => true);
    const suggest = answer('Du bist Lisa.');
    await processAgentPrompt(
      { supabase: db.client, logger, suggest, readWebsite, apply, now: () => NOW },
      REQUEST
    );
    expect(readWebsite).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
    expect(suggest.mock.calls[0]![0]).not.toHaveProperty('website');
  });

  it('works on a database without the columns of 0052 (worker ahead of the migration)', async () => {
    const db = setup();
    const asked: string[] = [];
    // a statement that names an unknown column fails as a whole and changes nothing
    const client = {
      from(table: string) {
        const real = db.client.from(table) as unknown as {
          update(payload: unknown): Record<string, (...args: unknown[]) => unknown>;
        };
        return new Proxy(real, {
          get(target, key) {
            if (key !== 'update' || table !== 'agent_prompt_requests') {
              return (target as Record<string | symbol, unknown>)[key];
            }
            return (payload: unknown) => {
              const filters: [string, unknown][] = [];
              const run = () => {
                let query = target.update(payload);
                for (const [column, value] of filters) {
                  query = query.eq!(column, value) as typeof query;
                }
                return query;
              };
              const chain = {
                eq(column: string, value: unknown) {
                  filters.push([column, value]);
                  return chain;
                },
                select(columns: string) {
                  asked.push(columns);
                  if (columns.includes('website_url')) {
                    return Promise.resolve({ data: null, error: { code: '42703' } });
                  }
                  return run().select!(columns);
                },
                // an update that returns nothing (closing the request)
                then(onfulfilled: (value: unknown) => unknown, onrejected?: (reason: unknown) => unknown) {
                  return (run() as unknown as PromiseLike<unknown>).then(onfulfilled, onrejected);
                },
              };
              return chain;
            };
          },
        });
      },
    } as unknown as SupabaseClient;

    const suggest = answer('Du bist Lisa.');
    await processAgentPrompt({ supabase: client, logger, suggest, now: () => NOW }, REQUEST);
    expect(asked).toHaveLength(2);
    expect(asked[1]).not.toContain('website_url');
    expect(suggest).toHaveBeenCalledTimes(1);
    expect(db.rows('agent_prompt_requests')[0]!.state).toBe('succeeded');
  });
});

describe('readWebsitePage', () => {
  // an address literal needs no name lookup; the request itself is stubbed
  const URL_OK = 'http://93.184.216.34/';
  const html = (body: string, title = 'Strong Energy – Solaranlagen') =>
    `<html><head><title>${title}</title></head><body><main>${body}</main></body></html>`;
  const LONG = 'Wir planen und bauen Solaranlagen für Eigenheime und Betriebe. '.repeat(6);
  const respond = (body: string, init: ResponseInit = {}) =>
    vi.fn(async () =>
      new Response(body, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, ...init })
    );

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns the title and the text of the page', async () => {
    vi.stubGlobal('fetch', respond(html(`<h1>Solaranlagen</h1><p>${LONG}</p>`)));
    const page = await readWebsitePage(URL_OK);
    expect(page.title).toBe('Strong Energy – Solaranlagen');
    expect(page.text).toContain('Wir planen und bauen Solaranlagen');
    expect(page.text).not.toContain('<');
  });

  it('a page that does not answer properly is unreachable', async () => {
    vi.stubGlobal('fetch', respond('Not Found', { status: 404 }));
    await expect(readWebsitePage(URL_OK)).rejects.toMatchObject({ code: 'website_unreachable' });

    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new TypeError('fetch failed');
    }));
    await expect(readWebsitePage(URL_OK)).rejects.toMatchObject({ code: 'website_unreachable' });
  });

  it('what is not a page with text is empty', async () => {
    vi.stubGlobal('fetch', respond('%PDF-1.7', { headers: { 'content-type': 'application/pdf' } }));
    await expect(readWebsitePage(URL_OK)).rejects.toMatchObject({ code: 'website_empty' });

    vi.stubGlobal('fetch', respond(html('<p>Bitte Cookies akzeptieren.</p>')));
    await expect(readWebsitePage(URL_OK)).rejects.toMatchObject({ code: 'website_empty' });
  });

  it('never asks a private address — not directly and not through a redirect', async () => {
    const fetchMock = respond(html(`<p>${LONG}</p>`));
    vi.stubGlobal('fetch', fetchMock);
    for (const target of ['http://127.0.0.1/', 'http://10.0.0.5/', 'http://169.254.169.254/latest/meta-data']) {
      await expect(readWebsitePage(target)).rejects.toMatchObject({ code: 'website_unreachable' });
    }
    expect(fetchMock).not.toHaveBeenCalled();

    const redirecting = vi.fn(async () =>
      new Response(null, { status: 302, headers: { location: 'http://192.168.0.1/admin' } })
    );
    vi.stubGlobal('fetch', redirecting);
    await expect(readWebsitePage(URL_OK)).rejects.toMatchObject({ code: 'website_unreachable' });
    expect(redirecting).toHaveBeenCalledTimes(1);
  });

  it('the error carries a fixed word, never the page', async () => {
    vi.stubGlobal('fetch', respond(html('<p>geheim</p>')));
    const error = await readWebsitePage(URL_OK).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(WebsiteReadError);
    expect(String((error as Error).message)).toBe('website_empty');
  });
});

