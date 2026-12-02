import {
  loadWorkerEnv,
  sniffBundleDocument,
  type Logger,
  type SupabaseClient,
} from '@zendori/core';
import { getServiceClient, isMissingColumnError, toErrorInfo } from '../db.js';
import { createTwilioBundleApi, type TwilioBundleApi } from './bundle-api.js';
import {
  buildBundle,
  checkBundle,
  describeBundleError,
  type BundlePatch,
  type BundleRow,
  type BundleStore,
} from './bundle-build.js';
import { cleanupNumberDocuments } from './bundle-cleanup.js';
import { sendActivationMails, sendProofMails } from './bundle-mail.js';

// Customer bundles (Phase 17b, docs/concept-customer-bundle.md): a plain poll
// like the number provisioner — not latency-critical, no Realtime.
//   every 15 s   build a proof that was handed in (one at a time, claimed
//                atomically: submitted → building), then the review checks
//                that are due (every 30 minutes per bundle), then the mails
//   once a day   the cleanup of old documents and abandoned uploads
// Without Twilio credentials nothing is built — handed-in proofs wait, and the
// operator can still record a decision by hand. The mails need RESEND_FROM.

const POLL_INTERVAL_MS = 15_000;
const CLEANUP_INTERVAL_MS = 24 * 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 60_000;
const DUE_BATCH = 5;
const DEFAULT_APP_URL = 'https://app.zendori.ai';

const ROW_FIELDS =
  'id, org_id, area_code, status, business_name, registration_number, website, rep_first_name, rep_last_name, rep_email, street, postal_code, city, region, document_kind, document_paths, documents_deleted_at, twilio_address_sid, twilio_end_user_sid, twilio_document_sids, twilio_bundle_sid, attempts';

export interface BundleRunnerHandle {
  stop: () => Promise<void>;
}

const timedFetch: typeof fetch = (input, init) =>
  fetch(input, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });

function isMissingTable(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code;
  return code === '42P01' || code === 'PGRST205';
}

export function createSupabaseBundleStore(supabase: SupabaseClient): BundleStore {
  const bucket = supabase.storage.from('number-documents');
  return {
    async update(id, patch: BundlePatch) {
      const { error } = await supabase.from('number_bundles').update(patch).eq('id', id);
      if (error) throw new Error(`Nachweis speichern: ${error.message}`);
    },
    async transition(id, from, patch) {
      const { data, error } = await supabase
        .from('number_bundles')
        .update(patch)
        .eq('id', id)
        .in('status', from)
        .select('id');
      if (error) throw new Error(`Nachweis speichern: ${error.message}`);
      return (data ?? []).length === 1;
    },
    async document(path) {
      const { data, error } = await bucket.download(path);
      if (error || !data) throw new Error('Dokument nicht lesbar');
      const bytes = new Uint8Array(await data.arrayBuffer());
      // the type by the file's first bytes (checked on upload already)
      const mime = sniffBundleDocument(bytes.subarray(0, 16));
      if (!mime) throw new Error('Dokument hat kein erlaubtes Format');
      return { bytes, mime };
    },
    async removeDocuments(paths) {
      const { error } = await bucket.remove(paths);
      if (error) throw new Error(`Dokumente löschen: ${error.message}`);
    },
  };
}

export function startBundleRunner(logger: Logger): BundleRunnerHandle {
  const supabase = getServiceClient();
  const store = createSupabaseBundleStore(supabase);
  let stopped = false;
  let current: Promise<void> | null = null;
  let recovered = false;
  let lastCleanup = 0;
  let lastErrorMessage: string | null = null;
  let operatorEmail: string | null = null;

  function twilioApi(): TwilioBundleApi | null {
    const env = loadWorkerEnv();
    if (!env.TWILIO_ACCOUNT_SID || !env.TWILIO_AUTH_TOKEN) return null;
    return createTwilioBundleApi({
      accountSid: env.TWILIO_ACCOUNT_SID,
      authToken: env.TWILIO_AUTH_TOKEN,
      fetchImpl: timedFetch,
      ...(process.env.TWILIO_API_BASE ? { apiBase: process.env.TWILIO_API_BASE } : {}),
      ...(process.env.TWILIO_NUMBERS_API_BASE
        ? { numbersBase: process.env.TWILIO_NUMBERS_API_BASE }
        : {}),
      ...(process.env.TWILIO_UPLOAD_API_BASE
        ? { uploadBase: process.env.TWILIO_UPLOAD_API_BASE }
        : {}),
    });
  }

  /** Where Twilio sends its status mails: TWILIO_BUNDLE_EMAIL, else the address of our own bundle. */
  async function bundleEmail(twilio: TwilioBundleApi): Promise<string | null> {
    if (operatorEmail) return operatorEmail;
    const env = loadWorkerEnv();
    if (env.TWILIO_BUNDLE_EMAIL) return (operatorEmail = env.TWILIO_BUNDLE_EMAIL);
    const own = env.TWILIO_BUNDLE_SID_LOCAL ?? env.TWILIO_BUNDLE_SID;
    if (!own) return null;
    operatorEmail = (await twilio.bundleStatus(own)).email;
    return operatorEmail;
  }

  /** A proof left 'building' by a previous worker process continues where it stopped. */
  async function recoverInterrupted(): Promise<void> {
    const { data, error } = await supabase
      .from('number_bundles')
      .update({ status: 'submitted', started_at: null })
      .eq('status', 'building')
      .select('id');
    if (error) throw error;
    if (data && data.length > 0)
      logger.warn({ count: data.length }, 'customer bundles: interrupted builds resumed');
  }

  async function buildOne(twilio: TwilioBundleApi): Promise<void> {
    const { data, error } = await supabase
      .from('number_bundles')
      .select(ROW_FIELDS)
      .eq('status', 'submitted')
      .order('created_at', { ascending: true })
      .limit(1);
    if (error) throw error;
    const row = (data as unknown as BundleRow[] | null)?.[0];
    if (!row) return;
    // atomic claim: only one run per proof
    const claimed = await store.transition(row.id, ['submitted'], {
      status: 'building',
      started_at: new Date().toISOString(),
    });
    if (!claimed) return;
    await supabase
      .from('number_bundles')
      .update({ attempts: row.attempts + 1 })
      .eq('id', row.id);

    const email = await bundleEmail(twilio).catch(() => null);
    if (!email) {
      await store.transition(row.id, ['building'], {
        status: 'failed',
        started_at: null,
        last_error:
          'Worker-Konfiguration unvollständig: TWILIO_BUNDLE_EMAIL fehlt (Empfänger der Twilio-Statusmails; in /opt/zendori-worker/.env setzen, Worker neu starten, dann „Erneut versuchen").',
      });
      return;
    }
    try {
      const outcome = await buildBundle({ ...row, status: 'building' }, { store, twilio, email });
      logger.info({ bundleId: row.id, orgId: row.org_id, outcome }, 'customer bundle built');
    } catch (err) {
      const message = describeBundleError(err);
      await store.transition(row.id, ['building'], {
        status: 'failed',
        started_at: null,
        last_error: message,
      });
      logger.error({ bundleId: row.id, error: message }, 'customer bundle failed');
    }
  }

  async function checkDue(twilio: TwilioBundleApi): Promise<void> {
    const { data, error } = await supabase
      .from('number_bundles')
      .select(ROW_FIELDS)
      .eq('status', 'in_review')
      .lte('next_check_at', new Date().toISOString())
      .order('next_check_at', { ascending: true })
      .limit(DUE_BATCH);
    if (error) throw error;
    for (const row of (data ?? []) as unknown as BundleRow[]) {
      if (stopped) return;
      try {
        const outcome = await checkBundle(row, { store, twilio, email: '' });
        if (outcome !== 'waiting')
          logger.info({ bundleId: row.id, outcome }, 'customer bundle reviewed');
      } catch (err) {
        // a failed look is tried again at the next due time — the review goes on regardless
        await store.update(row.id, {
          next_check_at: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
          last_error: describeBundleError(err),
        });
      }
    }
  }

  async function sweep(): Promise<void> {
    if (!recovered) {
      await recoverInterrupted();
      recovered = true;
    }
    const twilio = twilioApi();
    if (twilio) {
      await buildOne(twilio);
      await checkDue(twilio);
    }
    const mailDeps = {
      supabase,
      logger,
      from: process.env.RESEND_FROM,
      appUrl: (loadWorkerEnv().APP_URL ?? DEFAULT_APP_URL).replace(/\/+$/, ''),
    };
    // before migration 0054 there are no *_mail_at columns: no mails yet
    const withoutColumn = (err: unknown): void => {
      if (!isMissingColumnError(err)) throw err;
    };
    await sendProofMails(mailDeps).catch(withoutColumn);
    await sendActivationMails(mailDeps).catch(withoutColumn);
    if (Date.now() - lastCleanup > CLEANUP_INTERVAL_MS) {
      lastCleanup = Date.now();
      const result = await cleanupNumberDocuments(supabase, logger);
      if (result.proofs + result.uploads > 0) logger.info(result, 'number documents cleaned up');
    }
  }

  function tick(): void {
    if (stopped || current) return;
    current = sweep()
      .then(() => {
        lastErrorMessage = null;
      })
      .catch((error: unknown) => {
        // worker deployed ahead of 0053/0054: stay quiet until the migrations land
        const message =
          isMissingColumnError(error) || isMissingTable(error)
            ? 'migration 0053/0054 not applied yet'
            : toErrorInfo(error).message;
        if (message !== lastErrorMessage) {
          lastErrorMessage = message;
          logger.warn({ err: toErrorInfo(error) }, `customer bundles sweep failed: ${message}`);
        }
      })
      .finally(() => {
        current = null;
      });
  }

  const timer = setInterval(tick, POLL_INTERVAL_MS);
  tick();
  return {
    async stop() {
      stopped = true;
      clearInterval(timer);
      if (current) await current;
    },
  };
}
