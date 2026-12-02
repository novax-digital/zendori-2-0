import 'server-only';
import {
  renderSignupConfirmEmail,
  renderSignupExistingAccountEmail,
  sendEmail,
} from '@zendori/channels';
import {
  NO_OWN_TERMS,
  SIGNUP_LINK_HOURS,
  channelLimitPlan,
  createLogger,
  generateSignupToken,
  hashSignupToken,
  isMissingRelationError,
  isSignupToken,
  loadBillingCatalog,
  orgSlugCandidates,
  packageTermsOf,
  periodKeyOf,
  resolveTerms,
  signupExpiry,
  signupState,
  type LegalDocument,
  type SignupForm,
  type SignupState,
  type SupabaseClient,
} from '@zendori/core';
import { syncChannelLimits } from '@/lib/billing-terms';
import { stripeRuntime } from '@/lib/stripe';
import { createSupabaseAdminClient } from '@/lib/supabase/admin';

// Self sign-up, server side (Phase 16b, migration 0051, docs/signup.md).
//
//   requestSignup    stores the request and mails the confirmation link. An
//                    address that already has an account gets a different mail;
//                    the page says the same thing either way (no enumeration),
//                    and both kinds of request count against the same limits.
//   loadSignup       what the link on the confirmation page is good for.
//   completeSignup   the link was used and a password chosen: account,
//                    organization, owner, Stripe billing (so that payment
//                    details are due before a channel goes live), the setup
//                    wizard (Phase 16c) and — if one is marked — the package of
//                    new sign-ups.
//
// Nothing exists before the click on the link: an unconfirmed address never
// gets an account. Everything here runs with the service role; the caller is a
// public page, so each function checks what it is handed.

const log = createLogger('signup');

function appUrl(): string {
  return (process.env.APP_URL ?? 'https://app.zendori.ai').replace(/\/+$/, '');
}

/** Per address and day; the limiter in front of this (Upstash) fails open, this does not. */
const MAX_REQUESTS_PER_EMAIL_AND_DAY = 5;
/** Across all addresses and per hour: the brake when the form is being abused at scale. */
const MAX_REQUESTS_PER_HOUR = 300;

/**
 * `sent`        a mail is on its way (or deliberately not: too many for this address)
 * `unavailable` not configured, not migrated, or the hourly brake is on
 * `failed`      the request could not be stored or the mail not be sent
 */
export type SignupRequestOutcome = 'sent' | 'unavailable' | 'failed';

interface SignupRow {
  id: string;
  email: string;
  name: string;
  company: string;
  expires_at: string;
  completed_at: string | null;
}

/**
 * Does the address have an account? Asked by making a recovery link — one call,
 * whatever the number of accounts — which doubles as the "set a new password"
 * link of the mail that goes out in that case.
 */
async function existingAccount(
  admin: SupabaseClient,
  email: string
): Promise<{ exists: boolean; resetUrl: string | null }> {
  const { data, error } = await admin.auth.admin.generateLink({ type: 'recovery', email });
  if (error) {
    // 404 = no such account, the expected answer for a new sign-up
    if (error.status !== 404) {
      log.warn({ status: error.status, code: error.code }, 'account lookup failed');
    }
    return { exists: false, resetUrl: null };
  }
  const tokenHash = data?.properties?.hashed_token;
  return {
    exists: true,
    resetUrl: tokenHash
      ? `${appUrl()}/passwort-neu?token_hash=${encodeURIComponent(tokenHash)}`
      : null,
  };
}

/** Rows created since `sinceIso`, optionally for one address. null = could not be counted. */
async function countRequests(
  admin: SupabaseClient,
  sinceIso: string,
  email?: string
): Promise<number | null> {
  let query = admin
    .from('signups')
    .select('id', { count: 'exact', head: true })
    .gte('created_at', sinceIso);
  if (email) query = query.eq('email', email);
  const { count, error } = await query;
  return error ? null : (count ?? 0);
}

export async function requestSignup(
  form: SignupForm,
  documents: LegalDocument[],
  now: Date = new Date()
): Promise<SignupRequestOutcome> {
  const admin = createSupabaseAdminClient();
  const from = process.env.RESEND_FROM;
  if (!admin || !from) {
    log.error({ admin: Boolean(admin), from: Boolean(from) }, 'sign-up is not configured');
    return 'unavailable';
  }

  const hourAgo = new Date(now.getTime() - 60 * 60 * 1000).toISOString();
  const dayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
  const [lastHour, forAddress] = await Promise.all([
    countRequests(admin, hourAgo),
    countRequests(admin, dayAgo, form.email),
  ]);
  // the table is missing (before 0051) or unreadable: no sign-up without its record
  if (lastHour === null || forAddress === null) return 'unavailable';
  if (lastHour >= MAX_REQUESTS_PER_HOUR) {
    log.warn({ lastHour }, 'sign-up brake: too many requests in the last hour');
    return 'unavailable';
  }
  // enough mails for this address today — the page says "sent", nothing goes out
  if (forAddress >= MAX_REQUESTS_PER_EMAIL_AND_DAY) return 'sent';

  const account = await existingAccount(admin, form.email);

  // Every request leaves a row — also one for an address that already has an
  // account. That row is born expired and its token is thrown away: nobody can
  // use it, but it counts against the two limits above, so this form cannot be
  // used to mail a customer over and over. (The worker removes it after a week.)
  const { token, hash } = generateSignupToken();
  const { error: insertError } = await admin.from('signups').insert({
    email: form.email,
    name: form.name,
    company: form.company,
    token_hash: hash,
    expires_at: account.exists ? now.toISOString() : signupExpiry(now),
    accepted_at: now.toISOString(),
    accepted_documents: documents,
  });
  if (insertError) {
    log.error({ code: insertError.code }, 'sign-up could not be stored');
    return isMissingRelationError(insertError) ? 'unavailable' : 'failed';
  }

  const mail = account.exists
    ? renderSignupExistingAccountEmail({
        loginUrl: `${appUrl()}/login`,
        resetUrl: account.resetUrl,
        appUrl: appUrl(),
      })
    : renderSignupConfirmEmail({
        name: form.name,
        confirmUrl: `${appUrl()}/register/bestaetigen?token=${token}`,
        validHours: SIGNUP_LINK_HOURS,
        appUrl: appUrl(),
      });
  try {
    await sendEmail({ from, to: form.email, subject: mail.subject, text: mail.text, html: mail.html });
  } catch (err) {
    // A new sign-up without its mail is a link nobody has — remove it. (The row
    // of a known address stays: the attempt counts.) The answer is the same
    // for both, so a failing mail does not tell whether the address is known.
    if (!account.exists) await admin.from('signups').delete().eq('token_hash', hash);
    log.error(
      { known: account.exists, err: err instanceof Error ? err.message : 'unknown' },
      'sign-up mail failed'
    );
    return 'failed';
  }
  return 'sent';
}

export interface SignupLink {
  state: SignupState;
  email: string;
  name: string;
}

/** The sign-up behind a confirmation link; null = unknown token (or sign-up unavailable). */
export async function loadSignup(token: string, now: Date = new Date()): Promise<SignupLink | null> {
  if (!isSignupToken(token)) return null;
  const admin = createSupabaseAdminClient();
  if (!admin) return null;
  const row = await readSignup(admin, token);
  return row ? { state: signupState(row, now), email: row.email, name: row.name } : null;
}

async function readSignup(admin: SupabaseClient, token: string): Promise<SignupRow | null> {
  const { data, error } = await admin
    .from('signups')
    .select('id, email, name, company, expires_at, completed_at')
    .eq('token_hash', hashSignupToken(token))
    .maybeSingle();
  if (error) {
    if (!isMissingRelationError(error)) log.error({ code: error.code }, 'sign-up could not be read');
    return null;
  }
  return (data as SignupRow | null) ?? null;
}

/**
 * `invalid`        unknown link
 * `expired`        the link is too old — sign up again
 * `completed`      the link was already used — sign in
 * `account_exists` the address has an account by now (a second click, or an
 *                  invitation in the meantime) — sign in
 * `weak_password`  the auth server refused the password — choose another
 * `failed`         something could not be created; nothing is left behind and
 *                  the link still works
 */
export type SignupCompletion =
  | { ok: true; email: string; orgId: string }
  | {
      ok: false;
      reason: 'invalid' | 'expired' | 'completed' | 'account_exists' | 'weak_password' | 'failed';
    };

type AuthError = { status?: number; code?: string; message?: string } | null;

/** Supabase's answer for "this e-mail already has an account". */
function isAccountExists(error: AuthError): boolean {
  if (error?.code === 'email_exists' || error?.code === 'user_already_exists') return true;
  // older auth servers answer without a code
  return /already (been )?registered/i.test(error?.message ?? '');
}

/** The auth server's own password rules (length, leaked passwords) said no. */
function isWeakPassword(error: AuthError): boolean {
  return error?.code === 'weak_password';
}

export async function completeSignup(
  token: string,
  password: string,
  now: Date = new Date()
): Promise<SignupCompletion> {
  if (!isSignupToken(token)) return { ok: false, reason: 'invalid' };
  const admin = createSupabaseAdminClient();
  if (!admin) return { ok: false, reason: 'failed' };

  const row = await readSignup(admin, token);
  if (!row) return { ok: false, reason: 'invalid' };
  const state = signupState(row, now);
  if (state !== 'open') return { ok: false, reason: state };

  // 1) The account. The address is unique there, which also settles a double
  //    click: the second request stops here and creates nothing.
  const { data: created, error: userError } = await admin.auth.admin.createUser({
    email: row.email,
    password,
    // the click on the mailed link is the confirmation
    email_confirm: true,
    user_metadata: { full_name: row.name },
  });
  if (userError || !created?.user) {
    if (isAccountExists(userError)) return { ok: false, reason: 'account_exists' };
    if (isWeakPassword(userError)) return { ok: false, reason: 'weak_password' };
    log.error({ status: userError?.status, code: userError?.code }, 'account could not be created');
    return { ok: false, reason: 'failed' };
  }
  const userId = created.user.id;

  // From here on a failure takes back what this call created, so the link can
  // simply be used again.
  let orgId: string | null = null;
  const undo = async (step: string, code?: string): Promise<SignupCompletion> => {
    log.error({ step, code }, 'sign-up could not be completed');
    if (orgId) await admin.from('organizations').delete().eq('id', orgId);
    await admin.auth.admin.deleteUser(userId);
    return { ok: false, reason: 'failed' };
  };

  // 2) The organization (settings and the knowledge base "Allgemein" come from
  //    the insert trigger; it adds no owner, because the service role is nobody).
  let orgErrorCode: string | undefined;
  for (const slug of orgSlugCandidates(row.company)) {
    const { data, error } = await admin
      .from('organizations')
      .insert({ name: row.company, slug })
      .select('id')
      .single();
    if (!error && data) {
      orgId = (data as { id: string }).id;
      break;
    }
    orgErrorCode = error?.code;
    if (error?.code !== '23505') break; // not a slug collision — another slug will not help
  }
  if (!orgId) return undo('organization', orgErrorCode);

  // 3) The owner.
  const { error: memberError } = await admin
    .from('org_members')
    .insert({ org_id: orgId, user_id: userId, role: 'owner' });
  if (memberError) return undo('owner', memberError.code);

  // 4) Billed through Stripe from the start. This row is what makes payment
  //    details a condition for going live (0051 trigger) — without it the
  //    organization could put a channel live for free, so a failure is fatal.
  //    Without a Stripe key there is no such billing and no condition.
  const runtime = stripeRuntime();
  if (runtime) {
    const { error: stripeError } = await admin.from('billing_stripe_customers').upsert(
      {
        org_id: orgId,
        livemode: runtime.livemode,
        enabled: true,
        invoice_from: periodKeyOf(now),
      },
      { onConflict: 'org_id,livemode' }
    );
    if (stripeError) return undo('stripe', stripeError.code);
  }

  // 5) The registration record. It also marks the organization as
  //    self-registered, which is what gives it a test phase.
  const { data: marked, error: markError } = await admin
    .from('signups')
    .update({ completed_at: now.toISOString(), user_id: userId, org_id: orgId })
    .eq('id', row.id)
    .is('completed_at', null)
    .select('id');
  if (markError || !marked || marked.length === 0) return undo('record', markError?.code);

  // 6) Conveniences — the account stands without them.
  await startOnboarding(admin, orgId, userId).catch(() => undefined);
  await prefillBillingAccount(admin, orgId, row).catch(() => undefined);
  await assignSignupPackage(admin, orgId).catch((err: unknown) => {
    log.error(
      { orgId, err: err instanceof Error ? err.message : 'unknown' },
      'package of new sign-ups could not be assigned'
    );
  });

  log.info({ orgId }, 'sign-up completed');
  return { ok: true, email: row.email, orgId };
}

/**
 * The setup wizard is waiting for the person who signed up (Phase 16c,
 * migration 0052). Before the migration the table is missing: no wizard, the
 * new customer lands in the inbox as before.
 */
async function startOnboarding(admin: SupabaseClient, orgId: string, userId: string): Promise<void> {
  const { error } = await admin
    .from('org_onboarding')
    .upsert({ org_id: orgId, user_id: userId }, { onConflict: 'org_id', ignoreDuplicates: true });
  if (error && !isMissingRelationError(error)) {
    log.error({ orgId, code: error.code }, 'setup wizard could not be started');
  }
}

/** What is known from the form goes into the billing details, so it is not typed twice. */
async function prefillBillingAccount(
  admin: SupabaseClient,
  orgId: string,
  row: SignupRow
): Promise<void> {
  await admin.from('billing_accounts').upsert(
    { org_id: orgId, legal_name: row.company.slice(0, 150), billing_email: row.email },
    { onConflict: 'org_id', ignoreDuplicates: true }
  );
}

/**
 * The package marked "für neue Anmeldungen" (0051), with its channel limits —
 * exactly what the operator's "Konditionen" form does for a package without own
 * values. No marked (or an inactive) package: usage price list only.
 */
async function assignSignupPackage(admin: SupabaseClient, orgId: string): Promise<void> {
  const catalog = await loadBillingCatalog(admin);
  const pkg = [...catalog.packages.values()].find((p) => p.isSignupDefault && p.isActive);
  if (!pkg) return;
  const { error } = await admin
    .from('org_subscriptions')
    .insert({ org_id: orgId, package_id: pkg.id, billing_interval: 'monthly' });
  if (error) throw new Error(`org_subscriptions insert failed (${error.code})`);
  const limits = await syncChannelLimits(
    admin,
    orgId,
    channelLimitPlan(resolveTerms(packageTermsOf(pkg), NO_OWN_TERMS))
  );
  if (limits.error) throw new Error('channel limits could not be written');
}
