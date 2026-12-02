import 'server-only';
import type { LegalDocument } from '@zendori/core';

// The documents a visitor accepts when signing up (Phase 16b, docs/signup.md):
// terms and privacy policy. They live on the public website; here are only the
// links — and exactly these links, with their labels, are stored with the
// sign-up as what was accepted.
//
// Owner decision 2026-12-02: the data processing agreement is NOT part of the
// sign-up — terms and privacy policy are enough there. (The agreement is a
// document of its own, docs/legal/AVV_Zendori.pdf.)
//
// LEGAL_TERMS_URL / LEGAL_PRIVACY_URL default to the pages on zendori.ai.

const DEFAULT_TERMS_URL = 'https://zendori.ai/agb';
const DEFAULT_PRIVACY_URL = 'https://zendori.ai/datenschutzerklaerung';

/** A configured https link, or the fallback (null = leave the document out). */
function link(value: string | undefined, fallback: string | null): string | null {
  const trimmed = value?.trim() ?? '';
  if (trimmed === '') return fallback;
  try {
    const url = new URL(trimmed);
    return url.protocol === 'https:' ? url.toString() : fallback;
  } catch {
    return fallback;
  }
}

/** In the order the checkbox names them. */
export function legalDocuments(): LegalDocument[] {
  const documents: LegalDocument[] = [];
  const terms = link(process.env.LEGAL_TERMS_URL, DEFAULT_TERMS_URL);
  if (terms) documents.push({ key: 'terms', label: 'AGB', url: terms });
  const privacy = link(process.env.LEGAL_PRIVACY_URL, DEFAULT_PRIVACY_URL);
  if (privacy) documents.push({ key: 'privacy', label: 'Datenschutzerklärung', url: privacy });
  return documents;
}

/**
 * Is the self sign-up open? Yes — unless the operator closed it with
 * SIGNUP_CLOSED=1 (a brake for the day the public form is abused). While it is
 * closed, /register says that the sign-up is not available, nothing can be
 * submitted, and the sign-in page points to the demo instead.
 */
export function signupOpen(): boolean {
  const closed = (process.env.SIGNUP_CLOSED ?? '').trim().toLowerCase();
  if (closed === '1' || closed === 'true') return false;
  const keys = new Set(legalDocuments().map((document) => document.key));
  return keys.has('terms') && keys.has('privacy');
}
