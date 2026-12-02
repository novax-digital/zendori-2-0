// Mails about a customer's phone number (Phase 17b, migration 0054):
//   * proof refused (needs_changes / rejected) → the person who handed it in
//   * number set up (status active) → the person who requested it
//
// Each mail is TAKEN before it is sent: a conditional update sets the
// *_mail_at column while it is still empty. A worker that dies half-way can
// lose a mail but never send it twice (pattern of the billing setup mail).
// Never logs addresses or the reason's text (§7).
import { type Logger, type SupabaseClient } from '@zendori/core';
import {
  isSuppressedEmailRecipient,
  renderNumberActiveEmail,
  renderNumberProofEmail,
  sendEmail,
  type SendEmailParams,
} from '@zendori/channels';
import { toErrorInfo } from '../db.js';

const BATCH = 10;

export interface NumberMailDeps {
  supabase: SupabaseClient;
  logger: Logger;
  /** Sender (RESEND_FROM); absent = no mails, nothing is taken. */
  from: string | undefined;
  /** Public app URL for the links (APP_URL). */
  appUrl: string;
  getUserEmail?: (userId: string) => Promise<string | null>;
  send?: (params: SendEmailParams) => Promise<unknown>;
  now?: () => Date;
}

async function defaultGetUserEmail(
  supabase: SupabaseClient,
  userId: string
): Promise<string | null> {
  const { data, error } = await supabase.auth.admin.getUserById(userId);
  if (error) {
    if (error.status === 404) return null;
    throw error;
  }
  return data.user?.email ?? null;
}

async function orgName(supabase: SupabaseClient, orgId: string): Promise<string> {
  const { data } = await supabase
    .from('organizations')
    .select('name')
    .eq('id', orgId)
    .maybeSingle();
  return (data as { name: string } | null)?.name ?? 'Ihre Organisation';
}

/** Takes the mail of a row: true only for the one caller that set the column. */
async function take(
  supabase: SupabaseClient,
  table: 'number_bundles' | 'phone_numbers',
  column: 'decision_mail_at' | 'activation_mail_at',
  id: string,
  at: string
): Promise<boolean> {
  const { data, error } = await supabase
    .from(table)
    .update({ [column]: at })
    .eq('id', id)
    .is(column, null)
    .select('id');
  if (error) throw error;
  return (data ?? []).length === 1;
}

async function deliver(
  deps: NumberMailDeps,
  userId: string | null,
  mail: { subject: string; html: string; text: string }
): Promise<'sent' | 'no_recipient'> {
  if (!userId) return 'no_recipient';
  const getEmail = deps.getUserEmail ?? ((id: string) => defaultGetUserEmail(deps.supabase, id));
  const to = (await getEmail(userId))?.trim();
  if (!to || isSuppressedEmailRecipient(to)) return 'no_recipient';
  await (deps.send ?? sendEmail)({ from: deps.from!, to, ...mail });
  return 'sent';
}

/** Refused proofs: one mail each, to whoever handed the proof in. */
export async function sendProofMails(deps: NumberMailDeps): Promise<number> {
  if (!deps.from) return 0;
  const { supabase, logger } = deps;
  const { data, error } = await supabase
    .from('number_bundles')
    .select('id, org_id, area_code, problem, submitted_by')
    .is('decision_mail_at', null)
    .in('status', ['needs_changes', 'rejected'])
    .order('decided_at', { ascending: true })
    .limit(BATCH);
  if (error) throw error;
  let sent = 0;
  for (const row of (data ?? []) as {
    id: string;
    org_id: string;
    area_code: string;
    problem: string | null;
    submitted_by: string | null;
  }[]) {
    if (
      !(await take(
        supabase,
        'number_bundles',
        'decision_mail_at',
        row.id,
        (deps.now?.() ?? new Date()).toISOString()
      ))
    )
      continue;
    try {
      // the open request this proof belongs to (withdrawn = nothing to correct)
      const { data: request } = await supabase
        .from('phone_numbers')
        .select('id')
        .eq('bundle_id', row.id)
        .eq('status', 'requested')
        .limit(1);
      const requestId = (request as { id: string }[] | null)?.[0]?.id;
      if (!requestId) continue;
      const openUrl = `${deps.appUrl}/settings/phone-numbers?${new URLSearchParams({ org: row.org_id, panel: 'documents', id: requestId }).toString()}`;
      const outcome = await deliver(
        deps,
        row.submitted_by,
        renderNumberProofEmail({
          orgName: await orgName(supabase, row.org_id),
          areaCode: row.area_code,
          problem: row.problem ?? 'Ohne Begründung.',
          openUrl,
          appUrl: deps.appUrl,
        })
      );
      if (outcome === 'sent') sent += 1;
      logger.info({ bundleId: row.id, outcome }, 'number proof mail');
    } catch (err) {
      logger.error({ bundleId: row.id, err: toErrorInfo(err) }, 'number proof mail failed');
    }
  }
  return sent;
}

/** Numbers that are set up: one mail each, to whoever requested them. */
export async function sendActivationMails(deps: NumberMailDeps): Promise<number> {
  if (!deps.from) return 0;
  const { supabase, logger } = deps;
  const { data, error } = await supabase
    .from('phone_numbers')
    .select('id, org_id, e164, channel_id, requested_by')
    .is('activation_mail_at', null)
    .eq('status', 'active')
    .order('activated_at', { ascending: true })
    .limit(BATCH);
  if (error) throw error;
  let sent = 0;
  for (const row of (data ?? []) as {
    id: string;
    org_id: string;
    e164: string | null;
    channel_id: string | null;
    requested_by: string | null;
  }[]) {
    if (
      !(await take(
        supabase,
        'phone_numbers',
        'activation_mail_at',
        row.id,
        (deps.now?.() ?? new Date()).toISOString()
      ))
    )
      continue;
    if (!row.e164) continue;
    try {
      const openUrl = row.channel_id
        ? `${deps.appUrl}/settings/channels/${row.channel_id}?${new URLSearchParams({ org: row.org_id }).toString()}`
        : `${deps.appUrl}/settings/phone-numbers?${new URLSearchParams({ org: row.org_id }).toString()}`;
      const outcome = await deliver(
        deps,
        row.requested_by,
        renderNumberActiveEmail({
          orgName: await orgName(supabase, row.org_id),
          e164: row.e164,
          openUrl,
          appUrl: deps.appUrl,
        })
      );
      if (outcome === 'sent') sent += 1;
      logger.info({ phoneNumberId: row.id, outcome }, 'number active mail');
    } catch (err) {
      logger.error({ phoneNumberId: row.id, err: toErrorInfo(err) }, 'number active mail failed');
    }
  }
  return sent;
}
