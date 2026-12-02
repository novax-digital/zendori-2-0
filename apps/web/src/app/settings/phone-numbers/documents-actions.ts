'use server';

import { randomUUID } from 'node:crypto';
import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import {
  BUNDLE_DOCUMENT_EXTENSIONS,
  BUNDLE_DOCUMENT_FILES,
  MAX_BUNDLE_DOCUMENT_BYTES,
  createLogger,
  needsCustomerBundle,
  numberBundleInputSchema,
  proofStateOf,
  sniffBundleDocument,
  type NumberBundleStatus,
  type PhoneNumberType,
  type SupabaseClient,
} from '@zendori/core';
import { createSupabaseAdminClient } from '@/lib/supabase/admin';
import { createSupabaseServerClient } from '@/lib/supabase/server';
import {
  NUMBER_DOCUMENTS_BUCKET,
  discardUnusedBundle,
  mayHandInDocuments,
  memberRole,
  requestAreaCode,
} from '@/lib/number-bundles';

// "Unterlagen einreichen" for a landline number with the customer's own area
// code (Phase 17a, docs/concept-customer-bundle.md). Two steps, because a file
// of up to 5 MB does not fit through a server action: prepare hands out signed
// upload URLs, the browser uploads straight into the private bucket, submit
// checks what arrived (size, real file type) and records the bundle.
//
// Both steps check the session and the role (owner or admin) and that the
// request really needs the customer's proof. The bundle row and the link on the
// request are written with the service role — members have no write policy.

const log = createLogger('number-documents');

type Failure = { error: string };

interface RequestRow {
  id: string;
  org_id: string;
  number_type: PhoneNumberType;
  status: string;
  area_code: string | null;
  desired_region: string | null;
  bundle_id: string | null;
}

/** Session, role and the request: everything both steps have to check first. */
async function checkRequest(
  orgId: string,
  phoneNumberId: string
): Promise<
  | { ok: true; supabase: SupabaseClient; userId: string; row: RequestRow; areaCode: string }
  | { ok: false; error: string }
> {
  const supabase = await createSupabaseServerClient();
  // a write path: ask the auth server
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, error: 'Bitte melde dich erneut an.' };
  if (!mayHandInDocuments(await memberRole(supabase, orgId, user.id))) {
    return { ok: false, error: 'Nur Inhaber und Admins können Unterlagen einreichen.' };
  }
  const { data } = await supabase
    .from('phone_numbers')
    .select('id, org_id, number_type, status, area_code, desired_region, bundle_id')
    .eq('org_id', orgId)
    .eq('id', phoneNumberId)
    .maybeSingle();
  const row = data as RequestRow | null;
  if (!row || row.status !== 'requested') {
    return { ok: false, error: 'Diese Anfrage ist nicht mehr offen.' };
  }
  const areaCode = requestAreaCode(row);
  if (!needsCustomerBundle(row.number_type, areaCode) || !areaCode) {
    return { ok: false, error: 'Für diese Nummer brauchen wir keine Unterlagen.' };
  }
  // documents being checked or already approved are not replaced from here
  if (row.bundle_id) {
    const { data: bundle } = await supabase
      .from('number_bundles')
      .select('status')
      .eq('id', row.bundle_id)
      .maybeSingle();
    const state = proofStateOf((bundle as { status: NumberBundleStatus } | null) ?? null);
    if (state === 'checking' || state === 'approved') {
      return { ok: false, error: 'Deine Unterlagen liegen schon vor.' };
    }
  }
  return { ok: true, supabase, userId: user.id, row, areaCode };
}

// --- 1. prepare: signed upload URLs --------------------------------------------------

const prepareSchema = z.object({
  org: z.uuid(),
  phoneNumberId: z.uuid(),
  files: z
    .array(z.object({ size: z.number().int().min(1) }))
    .min(1)
    .max(2),
});

export interface PreparedDocumentUpload {
  path: string;
  token: string;
}

export async function prepareNumberDocuments(input: {
  org: string;
  phoneNumberId: string;
  files: { size: number }[];
}): Promise<Failure | { uploads: PreparedDocumentUpload[] }> {
  const parsed = prepareSchema.safeParse(input);
  if (!parsed.success) return { error: 'Bitte die Unterlagen auswählen.' };
  if (parsed.data.files.some((file) => file.size > MAX_BUNDLE_DOCUMENT_BYTES)) {
    return { error: 'Eine Datei ist größer als 5 MB.' };
  }
  const checked = await checkRequest(parsed.data.org, parsed.data.phoneNumberId);
  if (!checked.ok) return { error: checked.error };

  const admin = createSupabaseAdminClient();
  if (!admin) return { error: 'Der Speicher ist gerade nicht erreichbar.' };
  const batch = randomUUID();
  const uploads: PreparedDocumentUpload[] = [];
  for (let index = 0; index < parsed.data.files.length; index += 1) {
    const path = `${parsed.data.org}/uploads/${batch}/${index + 1}`;
    const { data, error } = await admin.storage
      .from(NUMBER_DOCUMENTS_BUCKET)
      .createSignedUploadUrl(path);
    if (error || !data) return { error: 'Der Upload ließ sich nicht vorbereiten.' };
    uploads.push({ path, token: data.token });
  }
  return { uploads };
}

// --- 2. submit: check the files, record the bundle ------------------------------------------

function text(formData: FormData, key: string): string {
  const value = formData.get(key);
  return typeof value === 'string' ? value : '';
}

export async function submitNumberDocuments(formData: FormData): Promise<Failure> {
  const org = text(formData, 'org');
  const phoneNumberId = text(formData, 'phoneNumberId');
  if (!z.uuid().safeParse(org).success || !z.uuid().safeParse(phoneNumberId).success) {
    return { error: 'Die Anfrage ist ungültig.' };
  }

  // the uploaded files: only from this organization's upload area, named the
  // way prepare named them — anything else is neither read nor deleted
  let paths: string[] = [];
  try {
    const raw: unknown = JSON.parse(text(formData, 'uploads') || '[]');
    paths = z.array(z.string().max(300)).max(2).parse(raw);
  } catch {
    return { error: 'Die Unterlagen sind nicht angekommen. Bitte noch einmal.' };
  }
  const pattern = new RegExp(
    `^${org}/uploads/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[12]$`
  );
  if (!paths.every((path) => pattern.test(path))) {
    return { error: 'Die Unterlagen sind nicht angekommen. Bitte noch einmal.' };
  }
  const admin = createSupabaseAdminClient();
  if (!admin) return { error: 'Der Speicher ist gerade nicht erreichbar.' };
  const storage = admin.storage.from(NUMBER_DOCUMENTS_BUCKET);
  /** Whatever stops the submit: the uploaded files do not stay behind. */
  const refuse = async (error: string): Promise<Failure> => {
    if (paths.length > 0) await storage.remove(paths);
    return { error };
  };

  const parsed = numberBundleInputSchema.safeParse({
    businessName: text(formData, 'businessName'),
    registrationNumber: text(formData, 'registrationNumber'),
    website: text(formData, 'website'),
    repFirstName: text(formData, 'repFirstName'),
    repLastName: text(formData, 'repLastName'),
    repEmail: text(formData, 'repEmail'),
    street: text(formData, 'street'),
    postalCode: text(formData, 'postalCode'),
    city: text(formData, 'city'),
    region: text(formData, 'region'),
    documentKind: text(formData, 'documentKind'),
    consent: formData.get('consent') === 'on',
  });
  if (!parsed.success) {
    return refuse(parsed.error.issues[0]?.message ?? 'Bitte prüfe deine Angaben.');
  }
  const input = parsed.data;
  const expected = BUNDLE_DOCUMENT_FILES[input.documentKind].length;
  if (paths.length !== expected) {
    return refuse(
      expected === 1
        ? 'Bitte den Handelsregisterauszug hochladen.'
        : 'Bitte beide Dateien hochladen: Gewerbeanmeldung und Bestätigung des Finanzamts.'
    );
  }

  const checked = await checkRequest(org, phoneNumberId);
  if (!checked.ok) return refuse(checked.error);

  // what arrived: size and the real type, by the first bytes
  const bundleId = randomUUID();
  const finalPaths: string[] = [];
  for (let index = 0; index < paths.length; index += 1) {
    const path = paths[index] as string;
    const { data: blob, error } = await storage.download(path);
    if (error || !blob) {
      await storage.remove(finalPaths);
      return refuse('Eine Datei ist nicht angekommen. Bitte noch einmal hochladen.');
    }
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const kind = sniffBundleDocument(bytes.subarray(0, 16));
    if (bytes.byteLength > MAX_BUNDLE_DOCUMENT_BYTES || !kind) {
      await storage.remove(finalPaths);
      return refuse(
        bytes.byteLength > MAX_BUNDLE_DOCUMENT_BYTES
          ? 'Eine Datei ist größer als 5 MB.'
          : 'Bitte nur PDF, JPG oder PNG hochladen.'
      );
    }
    const finalPath = `${org}/${bundleId}/${index + 1}.${BUNDLE_DOCUMENT_EXTENSIONS[kind]}`;
    const { error: moveError } = await storage.move(path, finalPath);
    if (moveError) {
      await storage.remove([...finalPaths, ...paths.slice(index)]);
      return { error: 'Die Unterlagen ließen sich nicht speichern. Bitte noch einmal.' };
    }
    finalPaths.push(finalPath);
  }

  const { error: insertError } = await admin.from('number_bundles').insert({
    id: bundleId,
    org_id: org,
    area_code: checked.areaCode,
    status: 'submitted',
    business_name: input.businessName,
    registration_number: input.registrationNumber,
    website: input.website,
    rep_first_name: input.repFirstName,
    rep_last_name: input.repLastName,
    rep_email: input.repEmail,
    street: input.street,
    postal_code: input.postalCode,
    city: input.city,
    region: input.region,
    document_kind: input.documentKind,
    document_paths: finalPaths,
    consent_at: new Date().toISOString(),
    submitted_by: checked.userId,
  });
  if (insertError) {
    log.error({ orgId: org, code: (insertError as { code?: string }).code }, 'bundle not recorded');
    await storage.remove(finalPaths);
    return { error: 'Die Unterlagen ließen sich nicht speichern. Bitte noch einmal.' };
  }
  const { error: linkError } = await admin
    .from('phone_numbers')
    .update({ bundle_id: bundleId })
    .eq('org_id', org)
    .eq('id', phoneNumberId)
    .eq('status', 'requested');
  if (linkError) {
    await discardUnusedBundle(admin, org, bundleId);
    return { error: 'Die Unterlagen ließen sich nicht speichern. Bitte noch einmal.' };
  }
  // documents handed in before (rejected) are no longer needed
  if (checked.row.bundle_id) await discardUnusedBundle(admin, org, checked.row.bundle_id);

  log.info({ orgId: org, bundleId }, 'bundle documents handed in');
  revalidatePath('/settings/phone-numbers');
  redirect(
    `/settings/phone-numbers?${new URLSearchParams({
      org,
      notice:
        'Unterlagen eingereicht. Wir reichen sie beim Telefonie-Anbieter ein; die Prüfung dauert meist einige Werktage.',
    }).toString()}`
  );
}
