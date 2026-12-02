import type { BundleDocumentKind, NumberBundleStatus } from '@zendori/core';
import { TwilioApiError } from './api.js';
import { evaluationProblems, type TwilioBundleApi } from './bundle-api.js';

// A customer's own Twilio bundle for a landline number with their area code
// (Phase 17b, docs/concept-customer-bundle.md): build it from what they handed
// in, let Twilio pre-check it, submit it, and follow the review.
//
// Every step stores its result on the row right away, so a run that stops
// half-way continues where it was and never creates the same thing twice at
// Twilio (the bundle is also found again by its friendly name).
//
// Outcomes:
//   in_review      submitted; checked again every 30 minutes
//   needs_changes  Twilio refused the data before the review (pre-check, an
//                  address it cannot place) — the customer corrects it
//   approved / rejected   the review's result
//   failed         a technical problem on the way — the operator retries
// Our copy of the documents is deleted with every outcome that ends the
// customer's part (needs_changes, approved, rejected).

export const RECHECK_MS = 30 * 60 * 1000;
const PROBLEM_MAX = 1000;
const ERROR_MAX = 500;

export interface BundleRow {
  id: string;
  org_id: string;
  area_code: string;
  status: NumberBundleStatus;
  business_name: string;
  registration_number: string;
  website: string | null;
  rep_first_name: string;
  rep_last_name: string;
  rep_email: string;
  street: string;
  postal_code: string;
  city: string;
  region: string;
  document_kind: BundleDocumentKind;
  document_paths: string[];
  documents_deleted_at: string | null;
  twilio_address_sid: string | null;
  twilio_end_user_sid: string | null;
  twilio_document_sids: string[] | null;
  twilio_bundle_sid: string | null;
  attempts: number;
}

export type BundlePatch = Partial<{
  status: NumberBundleStatus;
  twilio_address_sid: string;
  twilio_end_user_sid: string;
  twilio_document_sids: string[];
  twilio_bundle_sid: string;
  problem: string | null;
  last_error: string | null;
  started_at: string | null;
  next_check_at: string | null;
  submitted_at: string;
  decided_at: string;
  documents_deleted_at: string;
}>;

export interface BundleStore {
  update(id: string, patch: BundlePatch): Promise<void>;
  /** Writes only while the row is in one of `from`; false = it moved on meanwhile. */
  transition(id: string, from: NumberBundleStatus[], patch: BundlePatch): Promise<boolean>;
  /** A document handed in, from the private bucket. */
  document(path: string): Promise<{ bytes: Uint8Array; mime: string }>;
  removeDocuments(paths: string[]): Promise<void>;
}

export interface BundleDeps {
  store: BundleStore;
  twilio: TwilioBundleApi;
  /** Receives Twilio's status mails about the bundle (the operator's mailbox). */
  email: string;
  now?: () => Date;
  /** Twilio rejects a test bundle automatically — for a run against the real API. */
  isTest?: boolean;
}

/** Twilio's friendly name of our bundle for this row (search key after a crash). */
export function bundleFriendlyName(bundleId: string): string {
  return `zendori-nb-${bundleId}`;
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** "Die Vorprüfung … bemängelt: – Business Name – …" — readable, bounded. */
export function problemText(lead: string, lines: string[]): string {
  if (lines.length === 0) return clip(lead, PROBLEM_MAX);
  return clip(`${lead}\n${lines.map((line) => `– ${line}`).join('\n')}`, PROBLEM_MAX);
}

/** The documents Twilio gets for each kind of proof, with what each one proves. */
export function documentPlan(
  row: Pick<
    BundleRow,
    'document_kind' | 'business_name' | 'registration_number' | 'document_paths'
  >,
  addressSid: string
): { type: string; attributes: Record<string, unknown>; path: string }[] {
  if (row.document_kind === 'register_excerpt') {
    return [
      {
        type: 'commercial_registrar_excerpt',
        attributes: {
          address_sids: [addressSid],
          business_name: row.business_name,
          business_registration_number: row.registration_number,
        },
        path: row.document_paths[0] ?? '',
      },
    ];
  }
  return [
    {
      type: 'trade_license',
      attributes: { address_sids: [addressSid], business_name: row.business_name },
      path: row.document_paths[0] ?? '',
    },
    {
      type: 'tax_document',
      attributes: { business_registration_number: row.registration_number },
      path: row.document_paths[1] ?? '',
    },
  ];
}

const EXTENSIONS: Record<string, string> = {
  'application/pdf': 'pdf',
  'image/jpeg': 'jpg',
  'image/png': 'png',
};

/** A refused request to Twilio that is about the customer's data, not a fault. */
function isRefusal(error: unknown): error is TwilioApiError {
  return (
    error instanceof TwilioApiError &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 401 &&
    error.status !== 403 &&
    error.status !== 404 &&
    error.status !== 429
  );
}

/** Operator-facing text of a technical failure. Never carries credentials. */
export function describeBundleError(error: unknown): string {
  if (error instanceof TwilioApiError) {
    return clip(`Twilio${error.code ? ` (Code ${error.code})` : ''} – ${error.message}`, ERROR_MAX);
  }
  return clip(`Fehler – ${error instanceof Error ? error.message : String(error)}`, ERROR_MAX);
}

async function endCustomerPart(
  row: BundleRow,
  deps: BundleDeps,
  patch: BundlePatch
): Promise<void> {
  if (!row.documents_deleted_at && row.document_paths.length > 0) {
    await deps.store.removeDocuments(row.document_paths);
    patch.documents_deleted_at = (deps.now?.() ?? new Date()).toISOString();
  }
}

/**
 * Builds, pre-checks and submits the bundle of a claimed row (status
 * 'building'). Throws on a technical failure — what was created so far stays
 * on the row for the next attempt.
 */
export async function buildBundle(
  initial: BundleRow,
  deps: BundleDeps
): Promise<'in_review' | 'needs_changes' | 'moved'> {
  const { store, twilio } = deps;
  const now = deps.now ?? (() => new Date());
  const row: BundleRow = {
    ...initial,
    twilio_document_sids: [...(initial.twilio_document_sids ?? [])],
  };

  const refuse = async (problem: string): Promise<'needs_changes' | 'moved'> => {
    const patch: BundlePatch = {
      status: 'needs_changes',
      problem: clip(problem, PROBLEM_MAX),
      decided_at: now().toISOString(),
      started_at: null,
      last_error: null,
    };
    await endCustomerPart(row, deps, patch);
    // a draft Twilio will never review again only clutters the account
    if (row.twilio_bundle_sid)
      await twilio.deleteBundle(row.twilio_bundle_sid).catch(() => undefined);
    return (await store.transition(row.id, ['building'], patch)) ? 'needs_changes' : 'moved';
  };

  // 1. the address inside the local area
  if (!row.twilio_address_sid) {
    try {
      row.twilio_address_sid = await twilio.createAddress({
        customerName: row.business_name,
        street: row.street,
        city: row.city,
        region: row.region,
        postalCode: row.postal_code,
        friendlyName: `zendori-nb-${row.id}`,
      });
    } catch (error) {
      if (isRefusal(error)) {
        return await refuse(
          problemText(
            'Die Anschrift ließ sich beim Telefonie-Anbieter nicht anlegen. Bitte Straße, Hausnummer, PLZ und Ort genau wie im Nachweis angeben.',
            [error.message]
          )
        );
      }
      throw error;
    }
    await store.update(row.id, { twilio_address_sid: row.twilio_address_sid });
  }

  // 2. the end user: the customer's company and who represents it
  if (!row.twilio_end_user_sid) {
    try {
      row.twilio_end_user_sid = await twilio.createEndUser({
        friendlyName: `zendori-nb-${row.id}`,
        businessName: row.business_name,
        registrationNumber: row.registration_number,
        website: row.website,
        firstName: row.rep_first_name,
        lastName: row.rep_last_name,
        email: row.rep_email,
      });
    } catch (error) {
      if (isRefusal(error)) {
        return await refuse(
          problemText('Die Angaben zur Firma wurden nicht angenommen.', [error.message])
        );
      }
      throw error;
    }
    await store.update(row.id, { twilio_end_user_sid: row.twilio_end_user_sid });
  }

  // 3. the documents, with their files
  const plan = documentPlan(row, row.twilio_address_sid);
  for (let index = 0; index < plan.length; index += 1) {
    if (row.twilio_document_sids?.[index]) continue;
    const step = plan[index]!;
    if (row.documents_deleted_at || !step.path) {
      return await refuse(
        'Die Unterlagen liegen nicht mehr vor. Bitte reiche sie noch einmal ein.'
      );
    }
    const file = await store.document(step.path);
    try {
      const sid = await twilio.createDocument({
        friendlyName: `zendori-nb-${row.id}-${index + 1}`,
        type: step.type,
        attributes: step.attributes,
        file: {
          bytes: file.bytes,
          mime: file.mime,
          filename: `nachweis-${index + 1}.${EXTENSIONS[file.mime] ?? 'pdf'}`,
        },
      });
      row.twilio_document_sids = [...(row.twilio_document_sids ?? []), sid];
    } catch (error) {
      if (isRefusal(error)) {
        return await refuse(problemText('Ein Dokument wurde nicht angenommen.', [error.message]));
      }
      throw error;
    }
    await store.update(row.id, { twilio_document_sids: row.twilio_document_sids });
  }

  // 4. the bundle — found again by its name after a crash between create and save
  if (!row.twilio_bundle_sid) {
    const name = bundleFriendlyName(row.id);
    row.twilio_bundle_sid =
      (await twilio.findBundle(name)) ??
      (await twilio.createBundle({ friendlyName: name, email: deps.email, isTest: deps.isTest }));
    await store.update(row.id, { twilio_bundle_sid: row.twilio_bundle_sid });
  }
  const bundleSid = row.twilio_bundle_sid;

  // 5. end user and documents into the bundle (only what is not there yet)
  const assigned = new Set(await twilio.assignedItems(bundleSid));
  for (const objectSid of [row.twilio_end_user_sid, ...(row.twilio_document_sids ?? [])]) {
    if (!assigned.has(objectSid)) await twilio.assignItem(bundleSid, objectSid);
  }

  // 6. Twilio's pre-check: only a complete bundle goes to review
  const evaluation = await twilio.evaluate(bundleSid);
  if (evaluation.status !== 'compliant') {
    return await refuse(
      problemText(
        'Die Vorprüfung beim Telefonie-Anbieter hat Folgendes bemängelt (Angaben in Englisch):',
        evaluationProblems(evaluation)
      )
    );
  }

  // 7. submit for review
  await twilio.submit(bundleSid);
  const at = now();
  const moved = await store.transition(row.id, ['building'], {
    status: 'in_review',
    submitted_at: at.toISOString(),
    next_check_at: new Date(at.getTime() + RECHECK_MS).toISOString(),
    started_at: null,
    last_error: null,
    problem: null,
  });
  return moved ? 'in_review' : 'moved';
}

/** Follows a submitted bundle's review. */
export async function checkBundle(
  row: BundleRow,
  deps: BundleDeps
): Promise<'approved' | 'rejected' | 'waiting' | 'moved'> {
  const { store, twilio } = deps;
  const now = deps.now ?? (() => new Date());
  const sid = row.twilio_bundle_sid;
  if (!sid) return 'moved';
  const { status } = await twilio.bundleStatus(sid);

  if (status === 'twilio-approved') {
    const patch: BundlePatch = {
      status: 'approved',
      decided_at: now().toISOString(),
      problem: null,
      next_check_at: null,
    };
    await endCustomerPart(row, deps, patch);
    return (await store.transition(row.id, ['in_review'], patch)) ? 'approved' : 'moved';
  }

  if (status === 'twilio-rejected') {
    // the reasons: the latest evaluation and what the documents say about themselves
    const lines = evaluationProblems(await twilio.latestEvaluation(sid).catch(() => null));
    for (const documentSid of row.twilio_document_sids ?? []) {
      const reason = await twilio.documentFailure(documentSid).catch(() => null);
      if (reason) lines.push(`Dokument – ${reason}`);
    }
    const patch: BundlePatch = {
      status: 'rejected',
      decided_at: now().toISOString(),
      next_check_at: null,
      problem: problemText(
        lines.length > 0
          ? 'Der Telefonie-Anbieter hat den Nachweis abgelehnt (Angaben in Englisch):'
          : 'Der Telefonie-Anbieter hat den Nachweis abgelehnt, ohne einen Grund zu nennen. Bitte prüfe, ob Firmenname, Registernummer und Anschrift genau wie im Dokument stehen, und reiche ihn noch einmal ein.',
        lines
      ),
    };
    await endCustomerPart(row, deps, patch);
    return (await store.transition(row.id, ['in_review'], patch)) ? 'rejected' : 'moved';
  }

  // back to draft (e.g. by hand in the console): hand it in again
  if (status === 'draft') await twilio.submit(sid);
  await store.transition(row.id, ['in_review'], {
    next_check_at: new Date(now().getTime() + RECHECK_MS).toISOString(),
  });
  return 'waiting';
}
