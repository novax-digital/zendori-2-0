'use server';

import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import {
  areaCodeFromWish,
  isMissingColumnError,
  loadPaymentGate,
  needsCustomerBundle,
  normalizeAreaCode,
  orderablePhoneNumberTypeSchema,
} from '@zendori/core';
import { discardUnusedBundle } from '@/lib/number-bundles';
import { createSupabaseAdminClient } from '@/lib/supabase/admin';
import { createSupabaseServerClient } from '@/lib/supabase/server';

function textField(value: FormDataEntryValue | null): string {
  return typeof value === 'string' ? value.trim() : '';
}

// `panel` keeps the request drawer open when a request fails (redesign: the
// form lives in a drawer opened via ?panel=new).
function numbersUrl(
  org: string,
  message?: { error?: string; notice?: string; panel?: string }
): string {
  const params = new URLSearchParams({ org });
  if (message?.panel) params.set('panel', message.panel);
  if (message?.error) params.set('error', message.error);
  if (message?.notice) params.set('notice', message.notice);
  return `/settings/phone-numbers?${params.toString()}`;
}

// --- request a new number ---------------------------------------------------------

const requestSchema = z.object({
  org: z.uuid(),
  // local or mobile — the kinds Twilio has for Germany (no national 032 numbers)
  numberType: orderablePhoneNumberTypeSchema,
  desiredRegion: z.string().max(120),
  note: z.string().max(500),
});

/**
 * Files a phone-number REQUEST (0016). RLS restricts the insert to owners and
 * to status='requested' rows without provider ids — the operator fulfills the
 * request via the provisioning script, which flips the row to 'active'.
 */
export async function requestPhoneNumber(formData: FormData): Promise<void> {
  const parsed = requestSchema.safeParse({
    org: formData.get('org'),
    numberType: textField(formData.get('numberType')),
    desiredRegion: textField(formData.get('desiredRegion')),
    note: textField(formData.get('note')),
  });
  if (!parsed.success) {
    redirect(
      numbersUrl(textField(formData.get('org')), {
        panel: 'new',
        error:
          'Bitte die Art der Nummer wählen (Vorwahl und Notiz optional, max. 120/500 Zeichen).',
      })
    );
  }
  const { org, numberType, desiredRegion, note } = parsed.data;

  // An area code means something for a landline number only. It has to be
  // readable as one ("030", "030 (Berlin)", "+49 30"): it decides whether the
  // customer's own proof is needed (Phase 17a, docs/concept-customer-bundle.md).
  let areaCode: string | null = null;
  if (numberType === 'local' && desiredRegion !== '') {
    const fromWish = areaCodeFromWish(desiredRegion) ?? normalizeAreaCode(desiredRegion);
    if (fromWish === null || fromWish === 'invalid') {
      redirect(
        numbersUrl(org, {
          panel: 'new',
          error: 'Bitte die Vorwahl mit Ziffern angeben, z. B. 030.',
        })
      );
    }
    areaCode = fromWish;
  }

  const supabase = await createSupabaseServerClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect('/login');

  // A number costs money from the day it is switched on. Where the organization
  // is billed through Stripe (0051: every self-registered one), billing details
  // and a payment method come first — as for putting a channel live.
  const gate = await loadPaymentGate(supabase, org);
  if (gate !== 'ok') {
    redirect(
      numbersUrl(org, {
        panel: 'new',
        error: `Bevor wir eine Rufnummer für dich bestellen, brauchen wir ${
          gate === 'details' ? 'deine Rechnungsdaten und eine Zahlungsart' : 'noch eine Zahlungsart'
        } (Einstellungen → Abrechnung → Rechnungsdaten).`,
      })
    );
  }

  // Proof already approved for this area code (an earlier number): it counts
  // again, nothing to hand in. Read with the member's session (RLS: owners and
  // admins); before migration 0053 there is none.
  const needsProof = needsCustomerBundle(numberType, areaCode);
  let bundleId: string | null = null;
  if (needsProof && areaCode) {
    const { data: approved } = await supabase
      .from('number_bundles')
      .select('id')
      .eq('org_id', org)
      .eq('area_code', areaCode)
      .eq('status', 'approved')
      .order('decided_at', { ascending: false })
      .limit(1);
    bundleId = (approved as { id: string }[] | null)?.[0]?.id ?? null;
  }

  const { error } = await supabase.from('phone_numbers').insert({
    org_id: org,
    number_type: numberType,
    status: 'requested',
    desired_region: desiredRegion === '' || numberType !== 'local' ? null : desiredRegion,
    area_code: areaCode,
    ...(bundleId ? { bundle_id: bundleId } : {}),
    note: note === '' ? null : note,
    requested_by: user.id,
  });
  if (error) {
    // RLS rejects non-owners — the likeliest failure here.
    redirect(
      numbersUrl(org, {
        panel: 'new',
        error: 'Anfrage konnte nicht angelegt werden (nur Inhaber).',
      })
    );
  }

  revalidatePath('/settings/phone-numbers');
  redirect(
    numbersUrl(org, {
      notice:
        needsProof && !bundleId
          ? `Nummern-Anfrage eingereicht. Für die Vorwahl 0${areaCode} brauchen wir noch deinen Nachweis: Klick in der Liste auf „Unterlagen einreichen“.`
          : 'Nummern-Anfrage eingereicht. Zendori richtet die Nummer ein und meldet sich — sie erscheint dann hier als aktiv.',
    })
  );
}

// --- withdraw an open request -----------------------------------------------------

const withdrawSchema = z.object({ org: z.uuid(), id: z.uuid() });

export async function withdrawPhoneNumberRequest(formData: FormData): Promise<void> {
  const parsed = withdrawSchema.safeParse({
    org: formData.get('org'),
    id: formData.get('id'),
  });
  if (!parsed.success) {
    redirect(
      numbersUrl(textField(formData.get('org')), {
        error: 'Anfrage konnte nicht zurückgezogen werden.',
      })
    );
  }
  const { org, id } = parsed.data;

  const supabase = await createSupabaseServerClient();
  // RLS allows deleting only status='requested' rows of the own org (owners).
  const withdraw = (columns: string) =>
    supabase
      .from('phone_numbers')
      .delete()
      .eq('org_id', org)
      .eq('id', id)
      .eq('status', 'requested')
      .select(columns);
  let { data, error } = await withdraw('id, bundle_id');
  // before migration 0053 there is no bundle_id: withdraw as before
  if (error && isMissingColumnError(error)) ({ data, error } = await withdraw('id'));
  if (error || !data || data.length === 0) {
    redirect(numbersUrl(org, { error: 'Anfrage konnte nicht zurückgezogen werden.' }));
  }
  // documents handed in for this request only go with it (an approved proof stays)
  const bundleId = (data[0] as { bundle_id?: string | null }).bundle_id ?? null;
  if (bundleId) {
    const admin = createSupabaseAdminClient();
    if (admin) await discardUnusedBundle(admin, org, bundleId);
  }

  revalidatePath('/settings/phone-numbers');
  redirect(numbersUrl(org, { notice: 'Anfrage zurückgezogen.' }));
}
