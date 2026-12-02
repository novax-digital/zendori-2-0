'use server';

import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { loadPaymentGate, orderablePhoneNumberTypeSchema } from '@zendori/core';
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

  const { error } = await supabase.from('phone_numbers').insert({
    org_id: org,
    number_type: numberType,
    status: 'requested',
    // an area code means something for a landline number only
    desired_region: desiredRegion === '' || numberType !== 'local' ? null : desiredRegion,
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
        'Nummern-Anfrage eingereicht. Zendori richtet die Nummer ein und meldet sich — sie erscheint dann hier als aktiv.',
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
  const { data, error } = await supabase
    .from('phone_numbers')
    .delete()
    .eq('org_id', org)
    .eq('id', id)
    .eq('status', 'requested')
    .select('id');
  if (error || !data || data.length === 0) {
    redirect(numbersUrl(org, { error: 'Anfrage konnte nicht zurückgezogen werden.' }));
  }

  revalidatePath('/settings/phone-numbers');
  redirect(numbersUrl(org, { notice: 'Anfrage zurückgezogen.' }));
}
