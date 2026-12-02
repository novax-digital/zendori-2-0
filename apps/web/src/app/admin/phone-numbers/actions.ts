'use server';

import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import {
  OPERATOR_LOCAL_AREA,
  bundleUsableFor,
  needsCustomerBundle,
  normalizeAreaCode,
  orderablePhoneNumberTypeSchema,
  type BundleFacts,
} from '@zendori/core';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import { removeBundleDocuments } from '@/lib/number-bundles';
import type { ActionFormResult } from '@/components/ActionForm';
import { createSupabaseAdminClient } from '@/lib/supabase/admin';

// Admin → Telefonnummern (0033): platform admins approve a customer's number
// request with one click. The action only flips the row to 'provisioning' —
// the worker (apps/worker/src/numbers/) buys the Twilio number, creates the
// voice channel and registers it at xAI (nothing long-running on Vercel, §4).
// Every transition is a conditional update, so a double click never queues
// twice and a row the worker already claimed is never touched.

const PAGE = '/admin/phone-numbers';

// The order form lives in a drawer (?panel=order&id=<request>): `orderId`
// keeps that drawer open after an input error; everything else returns to the list.
function pageUrl(message?: { error?: string; notice?: string }, orderId?: string): string {
  const params = new URLSearchParams();
  if (orderId) {
    params.set('panel', 'order');
    params.set('id', orderId);
  }
  if (message?.error) params.set('error', message.error);
  if (message?.notice) params.set('notice', message.notice);
  const qs = params.toString();
  return qs ? `${PAGE}?${qs}` : PAGE;
}

function isMissingColumn(error: { code?: string } | null): boolean {
  return error?.code === 'PGRST204' || error?.code === '42703';
}

const MIGRATION_MISSING = 'Migration 0033 ist noch nicht eingespielt.';
const NO_SERVICE_ROLE = 'Service-Role ist serverseitig nicht konfiguriert.';

const orderSchema = z.object({
  id: z.uuid(),
  channelName: z.string().trim().min(1, 'Bitte einen Kanalnamen angeben.').max(120),
  numberType: orderablePhoneNumberTypeSchema,
  areaCode: z.string().max(20),
});

/**
 * "Kostenpflichtig bestellen" — from an open request, or again from a failed
 * attempt that bought nothing yet (then type/area code may be corrected).
 *
 * Answers with data for ActionForm (an error stays in the open drawer, success
 * loads the list anew): a redirect back into the same drawer does not reliably
 * repaint it in the production build (CLAUDE.md §12).
 */
export async function orderPhoneNumber(formData: FormData): Promise<ActionFormResult> {
  const admin = await requirePlatformAdmin();
  const parsed = orderSchema.safeParse({
    id: formData.get('id'),
    channelName: formData.get('channelName') ?? '',
    numberType: formData.get('numberType'),
    areaCode: formData.get('areaCode') ?? '',
  });
  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? 'Ungültige Eingabe.' };
  }
  const areaCode = normalizeAreaCode(parsed.data.areaCode);
  if (areaCode === 'invalid') {
    return { error: 'Ungültige Vorwahl – z. B. 0511 eingeben oder leer lassen.' };
  }

  const supabase = createSupabaseAdminClient();
  if (!supabase) return { error: NO_SERVICE_ROLE };

  // A landline number outside our bundle's area is bought with the customer's
  // own bundle (Phase 17a) — only once that is approved for this area code.
  if (needsCustomerBundle(parsed.data.numberType, areaCode)) {
    const { data: link } = await supabase
      .from('phone_numbers')
      .select('bundle_id')
      .eq('id', parsed.data.id)
      .maybeSingle();
    const bundleId = (link as { bundle_id?: string | null } | null)?.bundle_id ?? null;
    let bundle: BundleFacts | null = null;
    if (bundleId) {
      const { data } = await supabase
        .from('number_bundles')
        .select('status, area_code, twilio_bundle_sid')
        .eq('id', bundleId)
        .maybeSingle();
      bundle = (data as BundleFacts | null) ?? null;
    }
    if (!bundleUsableFor(bundle, areaCode)) {
      return {
        error: `Für die Vorwahl 0${areaCode} fehlt ein freigegebener Nachweis des Kunden. Erst den Nachweis freigeben oder die Vorwahl leeren (dann 0${OPERATOR_LOCAL_AREA.areaCode}).`,
      };
    }
  }

  const { data, error } = await supabase
    .from('phone_numbers')
    .update({
      status: 'provisioning',
      channel_name: parsed.data.channelName,
      number_type: parsed.data.numberType,
      area_code: areaCode,
      approved_by: admin.userId,
      approved_at: new Date().toISOString(),
      provision_error: null,
      provision_started_at: null,
    })
    .eq('id', parsed.data.id)
    .in('status', ['requested', 'failed'])
    .is('twilio_phone_number_sid', null)
    .select('id');
  if (error) {
    return { error: isMissingColumn(error) ? MIGRATION_MISSING : 'Bestellung fehlgeschlagen.' };
  }
  if (!data || data.length === 0) {
    return { error: 'Die Anfrage ist nicht mehr offen (bereits bestellt oder entfernt).' };
  }
  return {
    go: pageUrl({
      notice:
        'Bestellt – die Nummer wird jetzt automatisch eingerichtet (dauert meist unter einer Minute).',
    }),
  };
}

const idSchema = z.uuid();

/** "Erneut versuchen" after a failure with an already bought number: the worker resumes. */
export async function resumePhoneNumber(formData: FormData): Promise<void> {
  await requirePlatformAdmin();
  const id = idSchema.safeParse(formData.get('id'));
  if (!id.success) redirect(pageUrl({ error: 'Ungültige Anfrage.' }));
  const supabase = createSupabaseAdminClient();
  if (!supabase) redirect(pageUrl({ error: NO_SERVICE_ROLE }));
  const { data, error } = await supabase
    .from('phone_numbers')
    .update({ status: 'provisioning', provision_error: null, provision_started_at: null })
    .eq('id', id.data)
    .eq('status', 'failed')
    .select('id');
  if (error) {
    redirect(pageUrl({ error: isMissingColumn(error) ? MIGRATION_MISSING : 'Neustart fehlgeschlagen.' }));
  }
  if (!data || data.length === 0) {
    redirect(pageUrl({ error: 'Der Eintrag ist nicht (mehr) fehlgeschlagen.' }));
  }
  revalidatePath(PAGE);
  redirect(pageUrl({ notice: 'Wird fortgesetzt – bereits Erledigtes wird übernommen.' }));
}

/** "Anfrage ablehnen": removes a request that has not bought anything. */
export async function rejectPhoneNumberRequest(formData: FormData): Promise<void> {
  await requirePlatformAdmin();
  const id = idSchema.safeParse(formData.get('id'));
  if (!id.success) redirect(pageUrl({ error: 'Ungültige Anfrage.' }));
  const supabase = createSupabaseAdminClient();
  if (!supabase) redirect(pageUrl({ error: NO_SERVICE_ROLE }));
  const { data, error } = await supabase
    .from('phone_numbers')
    .delete()
    .eq('id', id.data)
    .in('status', ['requested', 'failed'])
    .is('twilio_phone_number_sid', null)
    .select('id');
  if (error) redirect(pageUrl({ error: 'Ablehnen fehlgeschlagen.' }));
  if (!data || data.length === 0) {
    redirect(pageUrl({ error: 'Die Anfrage kann nicht mehr abgelehnt werden (bereits in Bearbeitung).' }));
  }
  revalidatePath(PAGE);
  redirect(pageUrl({ notice: 'Anfrage abgelehnt und entfernt.' }));
}

// --- the customer's proof for an own area code (Phase 17a) ---------------------------

const decisionSchema = z.discriminatedUnion('decision', [
  z.object({
    decision: z.literal('approve'),
    bundleId: z.uuid(),
    phoneNumberId: z.uuid(),
    bundleSid: z
      .string()
      .trim()
      .regex(
        /^BU[0-9a-f]{32}$/,
        'Bitte die Bundle-SID aus der Twilio-Konsole eintragen (BU…, 34 Zeichen).'
      ),
  }),
  z.object({
    decision: z.literal('reject'),
    bundleId: z.uuid(),
    phoneNumberId: z.uuid(),
    reason: z
      .string()
      .trim()
      .min(5, 'Bitte den Grund so angeben, dass der Kunde ihn beheben kann.')
      .max(1000),
  }),
]);

/**
 * Records what Twilio decided about a customer's bundle (17a: the operator
 * built it in the Twilio console). Approved ⇒ the request can be ordered and
 * further numbers with this area code reuse it; rejected ⇒ the customer sees
 * the reason and hands in new documents. Either way our copy of the documents
 * is deleted now.
 */
export async function decideNumberBundle(formData: FormData): Promise<ActionFormResult> {
  const admin = await requirePlatformAdmin();
  const parsed = decisionSchema.safeParse({
    decision: formData.get('decision'),
    bundleId: formData.get('bundleId'),
    phoneNumberId: formData.get('phoneNumberId'),
    bundleSid: formData.get('bundleSid') ?? undefined,
    reason: formData.get('reason') ?? undefined,
  });
  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? 'Ungültige Eingabe.' };
  }
  const supabase = createSupabaseAdminClient();
  if (!supabase) return { error: NO_SERVICE_ROLE };

  const decided = {
    decided_at: new Date().toISOString(),
    decided_by: admin.userId,
  };
  const patch =
    parsed.data.decision === 'approve'
      ? { ...decided, status: 'approved', twilio_bundle_sid: parsed.data.bundleSid, problem: null }
      : { ...decided, status: 'rejected', problem: parsed.data.reason };
  const { data, error } = await supabase
    .from('number_bundles')
    .update(patch)
    .eq('id', parsed.data.bundleId)
    .not('status', 'in', '(approved,rejected)')
    .select('id, document_paths');
  if (error) {
    return {
      error:
        error.code === '23505'
          ? 'Diese Bundle-SID ist schon bei einem anderen Nachweis eingetragen.'
          : 'Die Entscheidung ließ sich nicht speichern.',
    };
  }
  const row = (data as { id: string; document_paths: string[] }[] | null)?.[0];
  if (!row) return { error: 'Über diesen Nachweis ist schon entschieden.' };
  await removeBundleDocuments(supabase, row);

  // back into the drawer of this request, loaded anew
  return {
    go: pageUrl(
      {
        notice:
          parsed.data.decision === 'approve'
            ? 'Nachweis freigegeben. Die Nummer kann jetzt bestellt werden; die Unterlagen sind gelöscht.'
            : 'Nachweis abgelehnt. Der Kunde sieht den Grund; die Unterlagen sind gelöscht.',
      },
      parsed.data.phoneNumberId
    ),
  };
}

/**
 * "Erneut versuchen" after a technical failure while building a customer's
 * bundle (Phase 17b): back to the worker, which continues with what Twilio
 * already has.
 */
export async function retryNumberBundle(formData: FormData): Promise<ActionFormResult> {
  await requirePlatformAdmin();
  const bundleId = z.uuid().safeParse(formData.get('bundleId'));
  const phoneNumberId = z.uuid().safeParse(formData.get('phoneNumberId'));
  if (!bundleId.success || !phoneNumberId.success) return { error: 'Ungültige Anfrage.' };
  const supabase = createSupabaseAdminClient();
  if (!supabase) return { error: NO_SERVICE_ROLE };
  const { data, error } = await supabase
    .from('number_bundles')
    .update({ status: 'submitted', last_error: null, started_at: null })
    .eq('id', bundleId.data)
    .eq('status', 'failed')
    .select('id');
  if (error) return { error: 'Der Neustart ließ sich nicht speichern.' };
  if (!data || data.length === 0) return { error: 'Der Nachweis ist nicht (mehr) fehlgeschlagen.' };
  return {
    go: pageUrl(
      { notice: 'Wird erneut versucht – bereits Angelegtes wird übernommen.' },
      phoneNumberId.data
    ),
  };
}
