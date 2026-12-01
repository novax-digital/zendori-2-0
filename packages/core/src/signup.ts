import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';

// Self sign-up (Phase 16b, migration 0051, docs/signup.md): a visitor leaves
// name, company and e-mail, confirms the address through a link and sets a
// password there. Only then do account and organization exist. This module is
// the part both sides agree on — what a valid form is, what the link carries,
// and what state a stored sign-up is in. Sending the mail and creating the
// organization happen in the web app (apps/web/src/lib/signup.ts).

/** How long the confirmation link works. */
export const SIGNUP_LINK_HOURS = 48;

/** The form of /register. `email` comes out trimmed and in lower case. */
export const signupFormSchema = z.object({
  name: z.string().trim().min(2).max(120),
  company: z.string().trim().min(2).max(120),
  email: z
    .string()
    .trim()
    .toLowerCase()
    .pipe(z.email().max(254)),
});
export type SignupForm = z.infer<typeof signupFormSchema>;

/** German messages for the form, keyed by the first failing field. */
export const SIGNUP_FORM_ERRORS: Record<keyof SignupForm, string> = {
  name: 'Bitte gib deinen Namen an.',
  company: 'Bitte gib den Namen deines Unternehmens an.',
  email: 'Bitte gib eine gültige E-Mail-Adresse an.',
};

/** A document the visitor accepts with the checkbox, as it was linked. */
export const legalDocumentSchema = z.object({
  key: z.enum(['terms', 'dpa', 'privacy']),
  label: z.string().min(1).max(80),
  url: z.url().max(500),
});
export type LegalDocument = z.infer<typeof legalDocumentSchema>;

// --- the confirmation link ------------------------------------------------------

const TOKEN_PATTERN = /^[0-9a-f]{64}$/;

/** Shape check only — whether a token is known is the database's answer. */
export function isSignupToken(value: unknown): value is string {
  return typeof value === 'string' && TOKEN_PATTERN.test(value);
}

/** sha256 (hex) of a token: what is stored and looked up. */
export function hashSignupToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/**
 * A fresh token for the confirmation link (256 random bits) and its hash. The
 * token goes into the mail and nowhere else; the database keeps the hash, so a
 * read of the table does not yield a working link.
 */
export function generateSignupToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString('hex');
  return { token, hash: hashSignupToken(token) };
}

/** When a link issued at `now` stops working (ISO). */
export function signupExpiry(now: Date = new Date()): string {
  return new Date(now.getTime() + SIGNUP_LINK_HOURS * 60 * 60 * 1000).toISOString();
}

export type SignupState = 'open' | 'expired' | 'completed';

/** What a stored sign-up is good for right now. */
export function signupState(
  row: { expires_at: string; completed_at: string | null },
  now: Date = new Date()
): SignupState {
  if (row.completed_at !== null) return 'completed';
  const expires = Date.parse(row.expires_at);
  return Number.isFinite(expires) && expires > now.getTime() ? 'open' : 'expired';
}

// --- the organization that comes of it --------------------------------------------

/**
 * Slug of an organization from its name (organizations.slug: lower case,
 * letters, digits and single hyphens). German umlauts are written out; a name
 * without any usable character becomes "org".
 */
export function orgSlugFromName(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/ä/g, 'ae')
    .replace(/ö/g, 'oe')
    .replace(/ü/g, 'ue')
    .replace(/ß/g, 'ss')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  return slug === '' ? 'org' : slug;
}

/**
 * Slugs to try for a new organization, in order: the plain one, then two with
 * a random suffix (the slug is unique across all organizations).
 */
export function orgSlugCandidates(name: string): string[] {
  const base = orgSlugFromName(name);
  // room for "-xxxx"; a cut must not leave a hyphen at the end (no "--")
  const stem = base.slice(0, 35).replace(/-+$/g, '');
  const suffix = (): string => randomBytes(3).toString('hex').slice(0, 4);
  return [base, `${stem}-${suffix()}`, `${stem}-${suffix()}`];
}

/** First name for the greeting ("Max Mustermann" → "Max"); the whole name if it is one word. */
export function firstNameOf(name: string): string {
  const first = name.trim().split(/\s+/)[0] ?? '';
  return first === '' ? name.trim() : first;
}
