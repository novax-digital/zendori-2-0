// Tidying up the customers' documents (Phase 17b, docs/concept-customer-bundle.md),
// once a day:
//   * our copy of a proof lives until the decision — at most 30 days, whatever
//     happens (a proof that is stuck, or the worker could not reach Twilio)
//   * an upload that was never handed in (tab closed between upload and
//     submit) is gone after a day
// Only the private bucket number-documents is touched, with the service role.
import type { Logger, SupabaseClient } from '@zendori/core';
import { toErrorInfo } from '../db.js';

export const DOCUMENTS_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export const UPLOAD_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const BUCKET = 'number-documents';

/** Is a stored object old enough to go? (created_at as storage reports it) */
export function isExpired(
  createdAt: string | null | undefined,
  maxAgeMs: number,
  now: Date
): boolean {
  if (!createdAt) return false;
  const created = Date.parse(createdAt);
  return Number.isFinite(created) && now.getTime() - created > maxAgeMs;
}

export async function cleanupNumberDocuments(
  supabase: SupabaseClient,
  logger: Logger,
  now: Date = new Date()
): Promise<{ proofs: number; uploads: number }> {
  let proofs = 0;
  let uploads = 0;
  const storage = supabase.storage.from(BUCKET);

  // 1. proofs older than 30 days that still have documents
  const cutoff = new Date(now.getTime() - DOCUMENTS_MAX_AGE_MS).toISOString();
  const { data: old, error } = await supabase
    .from('number_bundles')
    .select('id, document_paths')
    .is('documents_deleted_at', null)
    .lt('created_at', cutoff)
    .limit(200);
  if (error) throw error;
  for (const row of (old ?? []) as { id: string; document_paths: string[] }[]) {
    try {
      if (row.document_paths.length > 0) {
        const { error: removeError } = await storage.remove(row.document_paths);
        if (removeError) throw removeError;
      }
      await supabase
        .from('number_bundles')
        .update({ documents_deleted_at: now.toISOString() })
        .eq('id', row.id);
      proofs += 1;
    } catch (err) {
      logger.error({ bundleId: row.id, err: toErrorInfo(err) }, 'number documents: cleanup failed');
    }
  }

  // 2. uploads that were never handed in: <org>/uploads/<batch>/<n>
  const { data: orgs } = await storage.list('', { limit: 1000 });
  for (const org of (orgs ?? []) as { name: string; id: string | null }[]) {
    if (org.id !== null) continue; // a folder has no id
    const { data: batches } = await storage.list(`${org.name}/uploads`, { limit: 1000 });
    for (const batch of (batches ?? []) as { name: string; id: string | null }[]) {
      if (batch.id !== null) continue;
      const prefix = `${org.name}/uploads/${batch.name}`;
      const { data: files } = await storage.list(prefix, { limit: 10 });
      const expired = ((files ?? []) as { name: string; created_at?: string | null }[])
        .filter((file) => isExpired(file.created_at, UPLOAD_MAX_AGE_MS, now))
        .map((file) => `${prefix}/${file.name}`);
      if (expired.length === 0) continue;
      const { error: removeError } = await storage.remove(expired);
      if (removeError) {
        logger.error({ err: toErrorInfo(removeError) }, 'number documents: upload cleanup failed');
        continue;
      }
      uploads += expired.length;
    }
  }
  return { proofs, uploads };
}
