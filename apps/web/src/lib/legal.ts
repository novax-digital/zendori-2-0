import 'server-only';
import type { LegalDocument } from '@zendori/core';

// The documents a visitor accepts when signing up (Phase 16b, docs/signup.md):
// terms, data processing agreement and privacy policy. They live on the public
// website; here are only the links — and exactly these links, with their
// labels, are stored with the sign-up as what was accepted.
//
// LEGAL_TERMS_URL / LEGAL_PRIVACY_URL default to the pages on zendori.ai.
// LEGAL_DPA_URL has no default: the agreement is not published yet — and until
// it is, the sign-up stays closed (signupOpen). The owner decided that nobody
// registers without accepting the terms AND the data processing agreement.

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
  const dpa = link(process.env.LEGAL_DPA_URL, null);
  if (dpa) documents.push({ key: 'dpa', label: 'Vereinbarung zur Auftragsverarbeitung', url: dpa });
  const privacy = link(process.env.LEGAL_PRIVACY_URL, DEFAULT_PRIVACY_URL);
  if (privacy) documents.push({ key: 'privacy', label: 'Datenschutzerklärung', url: privacy });
  return documents;
}

/**
 * Is the self sign-up open? Only when all three documents can be linked — in
 * practice: once LEGAL_DPA_URL is set. Until then /register says that the
 * sign-up is not available yet, nothing can be submitted, and the sign-in page
 * keeps pointing to the demo. Setting the variable is also how the operator
 * decides WHEN the sign-up goes public.
 */
export function signupOpen(): boolean {
  const keys = new Set(legalDocuments().map((document) => document.key));
  return keys.has('terms') && keys.has('dpa') && keys.has('privacy');
}
