import 'server-only';
import {
  areaCodeFromWish,
  createLogger,
  isAdminRole,
  type NumberBundleStatus,
  type OrgRole,
  type SupabaseClient,
} from '@zendori/core';

// Festnetznummer mit eigener Vorwahl (Phase 17a, migration 0053,
// docs/concept-customer-bundle.md), server side: who may hand in documents,
// where they are kept, and how they are cleaned up.
//
// number_bundles is read with the member's own session (RLS: owners and admins
// only) and written with the service role after the caller's role was checked.
// The documents live in the private bucket number-documents; only the service
// role touches them, and they are deleted as soon as a decision is made.

const log = createLogger('number-bundles');

export const NUMBER_DOCUMENTS_BUCKET = 'number-documents';

/** The bundle columns the customer page shows. */
export interface OrgBundleRow {
  id: string;
  status: NumberBundleStatus;
  area_code: string;
  problem: string | null;
  twilio_bundle_sid: string | null;
}

/** The area code a request asks for: the operator's correction first, else the customer's wish. */
export function requestAreaCode(row: {
  area_code?: string | null;
  desired_region: string | null;
}): string | null {
  return row.area_code ?? areaCodeFromWish(row.desired_region);
}

/** The caller's role in the organization (their own membership row), null = not a member. */
export async function memberRole(
  supabase: SupabaseClient,
  orgId: string,
  userId: string
): Promise<OrgRole | null> {
  const { data } = await supabase
    .from('org_members')
    .select('role')
    .eq('org_id', orgId)
    .eq('user_id', userId)
    .maybeSingle();
  return ((data as { role: OrgRole } | null)?.role ?? null) as OrgRole | null;
}

export function mayHandInDocuments(role: OrgRole | null): boolean {
  return role !== null && isAdminRole(role);
}

/**
 * The organization's bundles, with the member's session (owners and admins see
 * them, everybody else gets an empty list). Before migration 0053: none.
 */
export async function loadOrgBundles(
  supabase: SupabaseClient,
  orgId: string
): Promise<Map<string, OrgBundleRow>> {
  const { data, error } = await supabase
    .from('number_bundles')
    .select('id, status, area_code, problem, twilio_bundle_sid')
    .eq('org_id', orgId);
  if (error || !data) return new Map();
  return new Map((data as OrgBundleRow[]).map((row) => [row.id, row]));
}

/** Deletes a bundle's documents from storage and notes it on the row. */
export async function removeBundleDocuments(
  admin: SupabaseClient,
  bundle: { id: string; document_paths: string[] }
): Promise<void> {
  if (bundle.document_paths.length > 0) {
    const { error } = await admin.storage
      .from(NUMBER_DOCUMENTS_BUCKET)
      .remove(bundle.document_paths);
    if (error) {
      log.error({ bundleId: bundle.id }, 'bundle documents not removed');
      return;
    }
  }
  await admin
    .from('number_bundles')
    .update({ documents_deleted_at: new Date().toISOString() })
    .eq('id', bundle.id);
}

/**
 * A bundle nobody needs any more — its request was withdrawn, or new documents
 * replaced it — goes away with its documents. An approved bundle stays: it can
 * buy further numbers with the same area code.
 */
export async function discardUnusedBundle(
  admin: SupabaseClient,
  orgId: string,
  bundleId: string
): Promise<void> {
  const { data } = await admin
    .from('number_bundles')
    .select('id, status, document_paths')
    .eq('org_id', orgId)
    .eq('id', bundleId)
    .maybeSingle();
  const bundle = data as {
    id: string;
    status: NumberBundleStatus;
    document_paths: string[];
  } | null;
  if (!bundle || bundle.status === 'approved') return;
  const { count } = await admin
    .from('phone_numbers')
    .select('id', { count: 'exact', head: true })
    .eq('bundle_id', bundleId);
  if ((count ?? 0) > 0) return;
  await removeBundleDocuments(admin, bundle);
  await admin.from('number_bundles').delete().eq('id', bundleId).eq('org_id', orgId);
}
