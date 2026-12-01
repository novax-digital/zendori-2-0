import { describe, expect, it } from 'vitest';
import {
  SIGNUP_FORM_ERRORS,
  SIGNUP_LINK_HOURS,
  firstNameOf,
  generateSignupToken,
  hashSignupToken,
  isSignupToken,
  legalDocumentSchema,
  orgSlugCandidates,
  orgSlugFromName,
  signupExpiry,
  signupFormSchema,
  signupState,
} from '../src/signup.js';

// Self sign-up (Phase 16b): what a valid form is, what the confirmation link
// carries and what a stored sign-up is good for. The page is public, so every
// rule here is one a stranger can lean on.

/** organizations.slug, as the database checks it (0001). */
const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;

describe('signupFormSchema', () => {
  it('trims everything and writes the e-mail in lower case', () => {
    const parsed = signupFormSchema.parse({
      name: '  Max Mustermann ',
      company: ' Beispiel GmbH  ',
      email: '  Max.Mustermann@Beispiel.DE ',
    });
    expect(parsed).toEqual({
      name: 'Max Mustermann',
      company: 'Beispiel GmbH',
      email: 'max.mustermann@beispiel.de',
    });
  });

  it.each([
    ['name', { name: 'M', company: 'Beispiel GmbH', email: 'max@beispiel.de' }],
    ['company', { name: 'Max', company: ' ', email: 'max@beispiel.de' }],
    ['email', { name: 'Max', company: 'Beispiel GmbH', email: 'max@beispiel' }],
    ['email', { name: 'Max', company: 'Beispiel GmbH', email: 'kein e-mail' }],
    ['name', { name: 'x'.repeat(121), company: 'Beispiel GmbH', email: 'max@beispiel.de' }],
  ] as const)('refuses a bad %s and there is a sentence for it', (field, input) => {
    const parsed = signupFormSchema.safeParse(input);
    expect(parsed.success).toBe(false);
    if (parsed.success) return;
    expect(parsed.error.issues[0]?.path[0]).toBe(field);
    expect(SIGNUP_FORM_ERRORS[field]).toMatch(/^Bitte /);
  });

  it('an address longer than a mail address can be is refused', () => {
    const email = `${'a'.repeat(250)}@b.de`;
    expect(signupFormSchema.safeParse({ name: 'Max', company: 'Firma', email }).success).toBe(false);
  });
});

describe('legalDocumentSchema', () => {
  it('takes the three documents of the checkbox and nothing else', () => {
    for (const key of ['terms', 'dpa', 'privacy']) {
      expect(
        legalDocumentSchema.safeParse({ key, label: 'AGB', url: 'https://zendori.ai/agb' }).success
      ).toBe(true);
    }
    expect(
      legalDocumentSchema.safeParse({ key: 'other', label: 'x', url: 'https://zendori.ai/x' }).success
    ).toBe(false);
    expect(legalDocumentSchema.safeParse({ key: 'terms', label: 'AGB', url: 'agb' }).success).toBe(
      false
    );
  });
});

describe('the confirmation link', () => {
  it('a fresh token is 64 hex characters and stored only as its hash', () => {
    const { token, hash } = generateSignupToken();
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toBe(token);
    expect(hashSignupToken(token)).toBe(hash);
    expect(isSignupToken(token)).toBe(true);
  });

  it('no two tokens are alike', () => {
    const tokens = new Set(Array.from({ length: 50 }, () => generateSignupToken().token));
    expect(tokens.size).toBe(50);
  });

  it('the hash is plain sha256, so the database value can be checked by hand', () => {
    expect(hashSignupToken('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
    );
  });

  it.each([
    ['too short', 'ab12'],
    ['upper case', 'A'.repeat(64)],
    ['not hex', 'g'.repeat(64)],
    ['too long', 'a'.repeat(65)],
    ['with a path', `${'a'.repeat(60)}/../`],
    ['not a string', 42],
    ['nothing', undefined],
  ])('a value that is %s is not a token', (_label, value) => {
    expect(isSignupToken(value)).toBe(false);
  });

  it(`works for ${SIGNUP_LINK_HOURS} hours`, () => {
    const now = new Date('2026-12-01T10:00:00.000Z');
    expect(signupExpiry(now)).toBe('2026-12-03T10:00:00.000Z');
  });
});

describe('signupState', () => {
  const now = new Date('2026-12-01T10:00:00.000Z');

  it('is open until the link expires', () => {
    expect(signupState({ expires_at: '2026-12-01T10:00:01.000Z', completed_at: null }, now)).toBe(
      'open'
    );
    expect(signupState({ expires_at: '2026-12-01T10:00:00.000Z', completed_at: null }, now)).toBe(
      'expired'
    );
    expect(signupState({ expires_at: '2026-11-30T10:00:00.000Z', completed_at: null }, now)).toBe(
      'expired'
    );
  });

  it('a used link stays used, whatever its date', () => {
    expect(
      signupState(
        { expires_at: '2026-12-05T10:00:00.000Z', completed_at: '2026-12-01T09:00:00.000Z' },
        now
      )
    ).toBe('completed');
  });

  it('a date that cannot be read counts as expired', () => {
    expect(signupState({ expires_at: 'irgendwann', completed_at: null }, now)).toBe('expired');
  });
});

describe('the slug of the new organization', () => {
  it.each([
    ['Beispiel GmbH', 'beispiel-gmbh'],
    ['Müller & Söhne Fußböden', 'mueller-soehne-fussboeden'],
    ['  Café  Crème  ', 'cafe-creme'],
    ['ACME, Inc.', 'acme-inc'],
    ['---', 'org'],
    ['日本語', 'org'],
    ['Strong-Energy.eu', 'strong-energy-eu'],
  ])('%s → %s', (name, slug) => {
    expect(orgSlugFromName(name)).toBe(slug);
    expect(orgSlugFromName(name)).toMatch(SLUG);
  });

  it('is at most 40 characters and never ends in a hyphen', () => {
    const slug = orgSlugFromName(`${'a'.repeat(39)} bcd efg`);
    expect(slug).toBe('a'.repeat(39));
    expect(orgSlugFromName('x'.repeat(200))).toHaveLength(40);
  });

  it('offers the plain slug first, then two with a random ending', () => {
    for (const name of ['Beispiel GmbH', 'x'.repeat(200), '---', 'Ä']) {
      const candidates = orgSlugCandidates(name);
      expect(candidates).toHaveLength(3);
      expect(candidates[0]).toBe(orgSlugFromName(name));
      for (const candidate of candidates) {
        expect(candidate).toMatch(SLUG);
        expect(candidate.length).toBeLessThanOrEqual(40);
      }
      expect(candidates[1]).not.toBe(candidates[0]);
      expect(candidates[2]).not.toBe(candidates[0]);
    }
  });

  it('a name cut at a word boundary does not end up with a double hyphen', () => {
    // the 35th character of the plain slug is the hyphen between the two words
    const candidates = orgSlugCandidates(`${'a'.repeat(34)} bcdef`);
    expect(candidates[0]).toBe(`${'a'.repeat(34)}-bcdef`);
    for (const candidate of candidates) expect(candidate).toMatch(SLUG);
  });
});

describe('firstNameOf', () => {
  it.each([
    ['Max Mustermann', 'Max'],
    ['  Anna-Lena   von Beispiel ', 'Anna-Lena'],
    ['Cher', 'Cher'],
    ['', ''],
  ])('%j → %j', (name, first) => {
    expect(firstNameOf(name)).toBe(first);
  });
});
