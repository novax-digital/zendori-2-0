import { z } from 'zod';
import type { PhoneNumberType } from './schemas.js';

// Festnetznummer mit eigener Vorwahl (Phase 17, migration 0053,
// docs/concept-customer-bundle.md): what a customer hands in so a Twilio
// regulatory bundle can be built in their name, and how far it got.
//
// A German local number needs an address inside the local area of its area
// code. Our own bundle covers Hannover (0511) only (OPERATOR_LOCAL_AREA in
// schemas.ts); any other area code needs the customer's bundle.
//
// Client-safe (zod only): the upload form imports it through the subpath
// `@zendori/core/number-bundles`. The operator-local constants live in
// schemas.ts and are repeated here as plain values so this file stays free of
// the barrel.

const OPERATOR_AREA_CODE = '511';

// --- what it is for ---------------------------------------------------------------

/**
 * Does a number request need the customer's own bundle? A local number with an
 * area code our bundle does not cover. Mobile numbers (bundle valid in all of
 * Germany) and a local number without an area code wish (→ 0511) do not.
 */
export function needsCustomerBundle(numberType: PhoneNumberType, areaCode: string | null): boolean {
  return numberType === 'local' && areaCode !== null && areaCode !== OPERATOR_AREA_CODE;
}

// --- the bundle's life -------------------------------------------------------------------

export const NUMBER_BUNDLE_STATUSES = [
  'submitted',
  'building',
  'needs_changes',
  'in_review',
  'approved',
  'rejected',
  'failed',
] as const;
export type NumberBundleStatus = (typeof NUMBER_BUNDLE_STATUSES)[number];

/** The part of a bundle row the rules below look at. */
export interface BundleFacts {
  status: NumberBundleStatus;
  area_code: string;
  twilio_bundle_sid: string | null;
}

/** Can a number with this area code be bought with this bundle? */
export function bundleUsableFor(bundle: BundleFacts | null, areaCode: string | null): boolean {
  return (
    bundle !== null &&
    bundle.status === 'approved' &&
    bundle.twilio_bundle_sid !== null &&
    areaCode !== null &&
    bundle.area_code === areaCode
  );
}

export type ProofState =
  /** nothing handed in yet */
  | 'missing'
  /** handed in, Zendori / Twilio are on it */
  | 'checking'
  /** the customer has to change something (pre-check or rejection) */
  | 'changes'
  | 'approved';

/** What a request with this bundle (or none) means for the customer. */
export function proofStateOf(bundle: Pick<BundleFacts, 'status'> | null): ProofState {
  if (!bundle) return 'missing';
  switch (bundle.status) {
    case 'approved':
      return 'approved';
    case 'needs_changes':
    case 'rejected':
      return 'changes';
    // 'failed' is a technical failure on our side — the operator retries it
    default:
      return 'checking';
  }
}

export const PROOF_STATE_LABELS: Record<ProofState, string> = {
  missing: 'Unterlagen fehlen',
  checking: 'Nachweis wird geprüft',
  changes: 'Nachweis abgelehnt',
  approved: 'Nachweis freigegeben',
};

// --- the documents ---------------------------------------------------------------------

export const BUNDLE_DOCUMENT_KINDS = ['register_excerpt', 'trade_license'] as const;
export type BundleDocumentKind = (typeof BUNDLE_DOCUMENT_KINDS)[number];

/** The files each kind of proof consists of, in upload order. */
export const BUNDLE_DOCUMENT_FILES: Record<BundleDocumentKind, string[]> = {
  register_excerpt: ['Handelsregisterauszug'],
  trade_license: ['Gewerbeanmeldung', 'Bestätigung des Finanzamts mit deiner Steuernummer'],
};

/** The same files by their plain names (the operator's view). */
export const BUNDLE_DOCUMENT_FILE_NAMES: Record<BundleDocumentKind, string[]> = {
  register_excerpt: ['Handelsregisterauszug'],
  trade_license: ['Gewerbeanmeldung', 'Bestätigung des Finanzamts'],
};

export const BUNDLE_DOCUMENT_KIND_LABELS: Record<BundleDocumentKind, string> = {
  register_excerpt: 'Handelsregisterauszug',
  trade_license: 'Gewerbeanmeldung und Bestätigung des Finanzamts',
};

/** What Twilio accepts per file. */
export const MAX_BUNDLE_DOCUMENT_BYTES = 5 * 1024 * 1024;
export const BUNDLE_DOCUMENT_TYPES = ['application/pdf', 'image/jpeg', 'image/png'] as const;
export type BundleDocumentType = (typeof BUNDLE_DOCUMENT_TYPES)[number];
export const BUNDLE_DOCUMENT_EXTENSIONS: Record<BundleDocumentType, string> = {
  'application/pdf': 'pdf',
  'image/jpeg': 'jpg',
  'image/png': 'png',
};

/**
 * The type of a file by its first bytes — never by its name or by what the
 * browser claims. null = none of the accepted types.
 */
export function sniffBundleDocument(head: Uint8Array): BundleDocumentType | null {
  const starts = (bytes: number[]): boolean =>
    head.length >= bytes.length && bytes.every((byte, index) => head[index] === byte);
  if (starts([0x25, 0x50, 0x44, 0x46, 0x2d])) return 'application/pdf'; // %PDF-
  if (starts([0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  return null;
}

// --- the form ----------------------------------------------------------------------

/** The German states, as the address asks for them. */
export const GERMAN_REGIONS = [
  'Baden-Württemberg',
  'Bayern',
  'Berlin',
  'Brandenburg',
  'Bremen',
  'Hamburg',
  'Hessen',
  'Mecklenburg-Vorpommern',
  'Niedersachsen',
  'Nordrhein-Westfalen',
  'Rheinland-Pfalz',
  'Saarland',
  'Sachsen',
  'Sachsen-Anhalt',
  'Schleswig-Holstein',
  'Thüringen',
] as const;

const text = (min: number, max: number, message: string) =>
  z.string().trim().min(min, message).max(max, message);

/** "beispiel.de" → "https://beispiel.de"; empty → null; anything else → undefined (invalid). */
export function normalizeWebsite(raw: string): string | null | undefined {
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const url = new URL(withScheme);
    if (!url.hostname.includes('.') || url.hostname.length > 253) return undefined;
    return withScheme.length <= 300 ? withScheme : undefined;
  } catch {
    return undefined;
  }
}

/** What "Unterlagen einreichen" sends besides the files. */
export const numberBundleInputSchema = z.object({
  businessName: text(2, 200, 'Bitte den Firmennamen angeben, wie er im Register steht.'),
  registrationNumber: text(
    2,
    60,
    'Bitte die Registernummer angeben (z. B. HRB 12345), sonst USt-ID oder Steuernummer.'
  ),
  website: z
    .string()
    .max(300)
    .transform((value, ctx) => {
      const normalized = normalizeWebsite(value);
      if (normalized === undefined) {
        ctx.addIssue({ code: 'custom', message: 'Die Website-Adresse ist ungültig.' });
        return z.NEVER;
      }
      return normalized;
    }),
  repFirstName: text(1, 100, 'Bitte den Vornamen der vertretungsberechtigten Person angeben.'),
  repLastName: text(1, 100, 'Bitte den Nachnamen der vertretungsberechtigten Person angeben.'),
  repEmail: z
    .string()
    .trim()
    .toLowerCase()
    .pipe(z.email('Bitte eine gültige geschäftliche E-Mail-Adresse angeben.').max(254)),
  street: text(2, 200, 'Bitte Straße und Hausnummer angeben.'),
  postalCode: z
    .string()
    .trim()
    .regex(/^[0-9]{5}$/, 'Bitte eine fünfstellige Postleitzahl angeben.'),
  city: text(2, 100, 'Bitte den Ort angeben.'),
  region: z.enum(GERMAN_REGIONS, { message: 'Bitte das Bundesland wählen.' }),
  documentKind: z.enum(BUNDLE_DOCUMENT_KINDS, { message: 'Bitte die Art des Nachweises wählen.' }),
  consent: z.literal(true, {
    message: 'Bitte bestätige, dass du die Unterlagen für die Firma einreichen darfst.',
  }),
});
export type NumberBundleInput = z.infer<typeof numberBundleInputSchema>;

/**
 * Twilio wants the representative's work address on the company's domain. Not
 * a rule we enforce — only a hint: false when a website is given and the
 * e-mail's domain is not that website's domain (or a part of it).
 */
export function emailMatchesWebsite(email: string, website: string | null): boolean {
  if (!website) return true;
  const domain = email.split('@')[1]?.toLowerCase() ?? '';
  let host = '';
  try {
    host = new URL(website).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return true;
  }
  return domain === host || domain.endsWith(`.${host}`) || host.endsWith(`.${domain}`);
}
