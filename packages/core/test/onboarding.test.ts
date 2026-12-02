import { describe, expect, it } from 'vitest';
import {
  EMPTY_WIZARD,
  NO_WIZARD_STATUS,
  WIZARD_DEFAULT_AGENT_NAME,
  WIZARD_MEMBER_PERMISSIONS,
  identityStatusOf,
  knowledgeStatusOf,
  nextWizardStep,
  normalizeWebsiteUrl,
  parseWizardState,
  starterIdentity,
  websiteLabel,
  websiteSuggestionFromEmail,
  wizardAgentNameSchema,
  wizardInviteSchema,
  wizardStatusPending,
  wizardStepNumber,
} from '../src/onboarding.js';
import { memberPermissionsSchema } from '../src/permissions.js';

// The setup wizard after the self sign-up (Phase 16c, migration 0052).

const AGENT = '11111111-1111-4111-8111-111111111111';
const CHANNEL = '22222222-2222-4222-8222-222222222222';

describe('parseWizardState', () => {
  it('a fresh row (empty object) is the first step with nothing created', () => {
    expect(parseWizardState({})).toEqual(EMPTY_WIZARD);
    expect(EMPTY_WIZARD.step).toBe('agent');
  });

  it('reads what the wizard stored', () => {
    const stored = {
      step: 'team',
      agentId: AGENT,
      channelId: CHANNEL,
      websiteUrl: 'https://firma.de/',
      sourceId: null,
      promptRequestId: null,
      invited: 2,
    };
    expect(parseWizardState(stored)).toEqual(stored);
  });

  it('never throws: anything that is not an object is a fresh state', () => {
    for (const value of [null, undefined, 'done', 7, [], [{ step: 'done' }]]) {
      expect(parseWizardState(value)).toEqual(EMPTY_WIZARD);
    }
  });

  it('a broken value falls back for that key only', () => {
    expect(
      parseWizardState({ step: 'irgendwo', agentId: 'keine-id', channelId: CHANNEL, invited: -3 })
    ).toEqual({ ...EMPTY_WIZARD, channelId: CHANNEL });
    expect(parseWizardState({ step: 'done', websiteUrl: '' }).websiteUrl).toBeNull();
    expect(parseWizardState({ step: 'done', invited: 2.5 }).invited).toBe(0);
  });

  it('unknown keys are dropped', () => {
    expect(parseWizardState({ step: 'website', extra: true })).toEqual({
      ...EMPTY_WIZARD,
      step: 'website',
    });
  });

  it('does not hand out the shared default object', () => {
    const first = parseWizardState(null);
    first.invited = 9;
    expect(parseWizardState(null).invited).toBe(0);
    expect(EMPTY_WIZARD.invited).toBe(0);
  });
});

describe('nextWizardStep', () => {
  it('with an agent: agent → website → team → done', () => {
    const state = { agentId: AGENT };
    expect(nextWizardStep('agent', state)).toBe('website');
    expect(nextWizardStep('website', state)).toBe('team');
    expect(nextWizardStep('team', state)).toBe('done');
    expect(nextWizardStep('done', state)).toBe('done');
  });

  it('without an agent the website step is left out', () => {
    expect(nextWizardStep('agent', { agentId: null })).toBe('team');
  });

  it('numbers the three steps; the closing screen has none', () => {
    expect(wizardStepNumber('agent')).toBe(1);
    expect(wizardStepNumber('website')).toBe(2);
    expect(wizardStepNumber('team')).toBe(3);
    expect(wizardStepNumber('done')).toBeNull();
  });
});

describe('agent name and starter identity', () => {
  it('the name has the bounds of the agent editor', () => {
    expect(wizardAgentNameSchema.safeParse('  Lisa  ').data).toBe('Lisa');
    expect(wizardAgentNameSchema.safeParse('L').success).toBe(false);
    expect(wizardAgentNameSchema.safeParse('x'.repeat(81)).success).toBe(false);
    expect(wizardAgentNameSchema.safeParse(WIZARD_DEFAULT_AGENT_NAME).success).toBe(true);
  });

  it('a persona name is used, a role name is not', () => {
    expect(starterIdentity('Lisa', 'Strong Energy')).toMatch(
      /^Du bist Lisa, der KI-Assistent von Strong Energy\./
    );
    expect(starterIdentity(WIZARD_DEFAULT_AGENT_NAME, 'Strong Energy')).toMatch(
      /^Du bist der KI-Assistent von Strong Energy\./
    );
    expect(starterIdentity('Chat-Agent', 'Strong Energy')).toMatch(/^Du bist der KI-Assistent von/);
    expect(starterIdentity('', '')).toMatch(/^Du bist der KI-Assistent von dem Unternehmen\./);
  });

  it('states no facts about the company and promises nothing', () => {
    const text = starterIdentity('Lisa', 'Strong Energy');
    expect(text).toContain('verweist an das Team');
    expect(text).not.toMatch(/\d/);
    expect(text.length).toBeLessThan(400);
  });
});

describe('normalizeWebsiteUrl', () => {
  it.each([
    ['firma.de', 'https://firma.de/'],
    ['  www.firma.de  ', 'https://www.firma.de/'],
    ['WWW.Firma.DE/Kontakt', 'https://www.firma.de/Kontakt'],
    ['https://firma.de', 'https://firma.de/'],
    ['http://firma.de/', 'http://firma.de/'],
    ['firma.de/de/start?x=1#oben', 'https://firma.de/de/start?x=1'],
    ['firma.de:8443/shop', 'https://firma.de:8443/shop'],
    ['müller-bau.de', 'https://xn--mller-bau-q9a.de/'],
    ['strong-energy.eu', 'https://strong-energy.eu/'],
  ])('%s → %s', (input, expected) => {
    expect(normalizeWebsiteUrl(input)).toBe(expected);
  });

  it.each([
    '',
    '   ',
    'firma',
    'meine firma.de',
    'localhost',
    'localhost:3000',
    'http://localhost/x',
    'intranet.local',
    'server.internal',
    '192.168.1.10',
    'http://10.0.0.1/',
    'http://[::1]/',
    'ftp://firma.de/',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'mailto:max@firma.de',
    'max@firma.de',
    'https://user:geheim@firma.de/',
    '.firma.de',
    'firma.de.',
    `firma.de/${'x'.repeat(2000)}`,
  ])('refuses %s', (input) => {
    expect(normalizeWebsiteUrl(input)).toBeNull();
  });

  it('the label is the host without www', () => {
    expect(websiteLabel('https://www.firma.de/kontakt')).toBe('firma.de');
    expect(websiteLabel('https://shop.firma.de/')).toBe('shop.firma.de');
    expect(websiteLabel('kein link')).toBe('kein link');
  });
});

describe('websiteSuggestionFromEmail', () => {
  it('the domain of a company address', () => {
    expect(websiteSuggestionFromEmail('max@strong-energy.eu')).toBe('strong-energy.eu');
    expect(websiteSuggestionFromEmail('Max.Muster@Firma.DE')).toBe('firma.de');
  });

  it('nothing for a mailbox provider', () => {
    for (const email of ['a@gmail.com', 'a@gmx.de', 'a@web.de', 'a@t-online.de', 'a@icloud.com']) {
      expect(websiteSuggestionFromEmail(email)).toBeNull();
    }
  });

  it('nothing for what is not an address', () => {
    for (const email of [null, undefined, '', 'max', '@firma.de', 'max@', 'max@localhost']) {
      expect(websiteSuggestionFromEmail(email)).toBeNull();
    }
  });
});

describe('invitations', () => {
  it('an address comes out trimmed and in lower case', () => {
    expect(wizardInviteSchema.parse({ email: '  Anna@Firma.DE ', role: 'agent' })).toEqual({
      email: 'anna@firma.de',
      role: 'agent',
    });
  });

  it('refuses what is not an address or not a role of the form', () => {
    expect(wizardInviteSchema.safeParse({ email: 'anna', role: 'agent' }).success).toBe(false);
    expect(wizardInviteSchema.safeParse({ email: 'a@b.de', role: 'owner' }).success).toBe(false);
    expect(wizardInviteSchema.safeParse({ email: 'a@b.de' }).success).toBe(false);
  });

  it('a member invited by the wizard works in the inbox and on tickets, on all channels', () => {
    expect(WIZARD_MEMBER_PERMISSIONS).toEqual({
      areas: { inbox: 'edit', tickets: 'edit' },
      channelIds: null,
    });
    // the shape the team settings store and read
    expect(memberPermissionsSchema.parse(WIZARD_MEMBER_PERMISSIONS)).toEqual(
      WIZARD_MEMBER_PERMISSIONS
    );
  });
});

describe('what the wizard says while the website is being read', () => {
  const row = (overrides: Record<string, unknown>) => ({
    state: 'queued',
    error_code: null,
    applied_at: null,
    result: null,
    ...overrides,
  });

  it('no request: nothing was asked for', () => {
    expect(identityStatusOf(null)).toEqual({ identity: 'none', identityProblem: null, identityText: null });
  });

  it('queued and running are "working" — and anything unknown as well', () => {
    for (const state of ['queued', 'running', 'neu']) {
      expect(identityStatusOf(row({ state })).identity).toBe('working');
    }
  });

  it('written into the agent, or kept back because the agent was edited', () => {
    expect(identityStatusOf(row({ state: 'succeeded', result: 'Du bist Lisa.', applied_at: '2026-12-01T10:00:00Z' }))).toEqual({
      identity: 'applied',
      identityProblem: null,
      identityText: 'Du bist Lisa.',
    });
    expect(identityStatusOf(row({ state: 'succeeded', result: 'Du bist Lisa.' })).identity).toBe('kept');
  });

  it('names why it failed', () => {
    const problem = (code: string | null) =>
      identityStatusOf(row({ state: 'failed', error_code: code })).identityProblem;
    expect(problem('website_unreachable')).toBe('unreachable');
    expect(problem('website_empty')).toBe('empty');
    expect(problem('ai_failed')).toBe('other');
    expect(problem('stale')).toBe('other');
    expect(problem(null)).toBe('other');
    // a failed request never hands out a text
    expect(identityStatusOf(row({ state: 'failed', result: 'halb' })).identityText).toBeNull();
  });

  it('the knowledge source: pending, indexed, error', () => {
    expect(knowledgeStatusOf('pending')).toBe('working');
    expect(knowledgeStatusOf('indexed')).toBe('done');
    expect(knowledgeStatusOf('error')).toBe('failed');
    expect(knowledgeStatusOf(null)).toBe('none');
    expect(knowledgeStatusOf(undefined)).toBe('none');
  });

  it('keeps asking only while something is being worked on', () => {
    expect(wizardStatusPending(NO_WIZARD_STATUS)).toBe(false);
    expect(wizardStatusPending({ ...NO_WIZARD_STATUS, identity: 'working' })).toBe(true);
    expect(wizardStatusPending({ ...NO_WIZARD_STATUS, knowledge: 'working' })).toBe(true);
    expect(wizardStatusPending({ ...NO_WIZARD_STATUS, identity: 'applied', knowledge: 'done' })).toBe(false);
    expect(wizardStatusPending({ ...NO_WIZARD_STATUS, identity: 'failed', knowledge: 'failed' })).toBe(false);
  });
});

