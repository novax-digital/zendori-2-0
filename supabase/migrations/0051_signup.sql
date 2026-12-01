-- Zendori v2 — 0051: self sign-up (Phase 16b)
--
-- Owner decision 2026-11-27: customers sign up by themselves (name, company,
-- e-mail), confirm the address through a link, set a password there and start
-- at once in the standard plan — no demo, no approval by the operator. Payment
-- details are due only when a channel is to go live.
--
-- This migration adds what the database has to know and to enforce:
--
--   signups                    one row per sign-up; the confirmed row is the
--                              organization's registration record (who, when,
--                              which documents were accepted)
--   packages.is_signup_default the package a new sign-up gets (at most one;
--                              none = usage price list only)
--   billing_free_until()       until when an organization's usage is free: a
--                              self-registered organization pays nothing before
--                              its first channel went live (the test phase)
--   org_test_usage()           is the org in its test phase, and how many test
--                              messages (tab "Test", 0050) it sent in 24 hours —
--                              the daily cap of the test phase
--   billing_org_rollup         leaves out usage before billing_free_until() and
--                              reports it as 'free_usage' (what it cost us)
--   org_payment_gate()         'ok' | 'details' | 'payment': may this org put a
--                              channel live?
--   channels_require_payment   the gate itself: a MEMBER cannot activate a
--                              channel while the org is billed through Stripe
--                              and billing details or payment method are
--                              missing (SQLSTATE ZP001). Members write channels
--                              with their own session, so a check in the web
--                              app alone could be bypassed.
--
-- Unchanged for organizations the operator created: they have no test phase
-- (billing_free_until = -infinity), and the gate only applies where the
-- operator switched Stripe billing on.
--
-- Rollout order: this migration FIRST, then the app. The running code does not
-- know any of it; the only visible effect before the deploy is the gate, for a
-- customer with Stripe billing on and no payment method (the web app then shows
-- its generic "status could not be changed").

-- --- sign-ups ---------------------------------------------------------------------
create table public.signups (
  id uuid primary key default gen_random_uuid(),
  -- lower case; who the confirmation link went to
  email text not null check (email = lower(email) and char_length(email) between 3 and 254),
  name text not null check (char_length(name) between 1 and 120),
  company text not null check (char_length(company) between 2 and 120),
  -- sha256 (hex) of the token in the confirmation link; the token is never stored
  token_hash text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz not null,
  -- consent: when the box was ticked and what was linked next to it
  -- ([{ "key": "terms", "label": "AGB", "url": "https://…" }, …])
  accepted_at timestamptz not null,
  accepted_documents jsonb not null check (jsonb_typeof(accepted_documents) = 'array'),
  -- set when the link was used: the account and the organization that came of it
  completed_at timestamptz,
  user_id uuid references auth.users (id) on delete set null,
  -- the record goes with the organization (org.purge, §7)
  org_id uuid references public.organizations (id) on delete cascade,
  created_at timestamptz not null default now(),
  check ((completed_at is null) = (org_id is null))
);

-- one registration record per organization
create unique index signups_org_idx on public.signups (org_id) where org_id is not null;
-- "is there an open sign-up for this address", and the cleanup of expired ones
create index signups_email_idx on public.signups (email, created_at desc);
create index signups_open_idx on public.signups (expires_at) where completed_at is null;
-- "how many requests in the last hour" — the brake against abuse of the public form
create index signups_created_idx on public.signups (created_at);

alter table public.signups enable row level security;
-- no policies: readable and writable by the service role only

-- --- the package of a new sign-up -------------------------------------------------
alter table public.packages
  add column is_signup_default boolean not null default false;

-- at most one
create unique index packages_signup_default_idx
  on public.packages ((true)) where is_signup_default;

-- --- test phase -------------------------------------------------------------------
-- Until when is this organization's usage free?
--   self-registered, no channel was ever live   →  infinity   (test phase)
--   self-registered, first channel live at T    →  T
--   created by the operator                     →  -infinity  (nothing is free)
create or replace function public.billing_free_until(p_org_id uuid)
returns timestamptz
language sql
stable
security definer
set search_path = ''
as $$
  select case
    when exists (
      select 1 from public.signups s
      where s.org_id = p_org_id and s.completed_at is not null
    ) then coalesce(
      (select min(p.active_from) from public.channel_active_periods p where p.org_id = p_org_id),
      'infinity'::timestamptz)
    else '-infinity'::timestamptz
  end;
$$;

revoke all on function public.billing_free_until(uuid) from public;
revoke all on function public.billing_free_until(uuid) from anon;
revoke all on function public.billing_free_until(uuid) from authenticated;
grant execute on function public.billing_free_until(uuid) to service_role;

-- The test phase in numbers: is the org in it, and how many messages did it
-- send from the tab "Test" (0050) in the last 24 hours. The web app and the
-- worker hold a test back above the daily cap — free usage needs a ceiling.
create or replace function public.org_test_usage(p_org_id uuid)
returns table (in_test_phase boolean, messages_last_day integer)
language sql
stable
security definer
set search_path = ''
as $$
  select
    public.billing_free_until(p_org_id) = 'infinity'::timestamptz,
    (select count(*)::integer
       from public.messages m
       join public.conversations c on c.id = m.conversation_id
      where c.org_id = p_org_id
        and c.is_test
        and m.direction = 'in'
        and m.sender_type = 'contact'
        and m.created_at > now() - interval '24 hours');
$$;

revoke all on function public.org_test_usage(uuid) from public;
revoke all on function public.org_test_usage(uuid) from anon;
revoke all on function public.org_test_usage(uuid) from authenticated;
grant execute on function public.org_test_usage(uuid) to service_role;

-- --- usage rollup: nothing before the first live channel -----------------------------
-- As 0040, with one change: everything is counted from greatest(p_from,
-- billing_free_until) on. The new row 'free_usage' says what was left out in the
-- span and what it cost us (AI runs and ledger entries; quantity = entries).
create or replace function public.billing_org_rollup(
  p_org_id uuid,
  p_from timestamptz,
  p_to timestamptz
) returns table (category text, quantity numeric, cost_usd numeric)
language sql
stable
security invoker
set search_path = public
as $$
  with cut as (
    select f.free_until, greatest(p_from, f.free_until) as lo, least(p_to, f.free_until) as free_hi
      from (select public.billing_free_until(p_org_id) as free_until) f
  )
  select 'ai'::text, count(*)::numeric, coalesce(sum(ar.cost_usd), 0)::numeric
    from ai_runs ar
    where ar.org_id = p_org_id and ar.created_at >= (select lo from cut) and ar.created_at < p_to
      and ar.step in ('classify', 'extract', 'draft', 'rerank', 'learn')
  union all
  select 'embeddings',
    (select count(*) from ai_runs where org_id = p_org_id and created_at >= (select lo from cut)
       and created_at < p_to and step = 'retrieve')
      + (select count(*) from usage_events where org_id = p_org_id and occurred_at >= (select lo from cut)
           and occurred_at < p_to and category = 'index_embeddings'),
    (select coalesce(sum(cost_usd), 0) from ai_runs where org_id = p_org_id and created_at >= (select lo from cut)
       and created_at < p_to and step = 'retrieve')
      + (select coalesce(sum(cost_usd), 0) from usage_events where org_id = p_org_id
           and occurred_at >= (select lo from cut) and occurred_at < p_to and category = 'index_embeddings')
  union all
  select 'transcription', count(*)::numeric, coalesce(sum(ar.cost_usd), 0)::numeric
    from ai_runs ar
    where ar.org_id = p_org_id and ar.created_at >= (select lo from cut) and ar.created_at < p_to
      and ar.step = 'transcribe'
  union all
  select 'voice', coalesce(sum(ue.quantity), 0)::numeric, coalesce(sum(ue.cost_usd), 0)::numeric
    from usage_events ue
    where ue.org_id = p_org_id and ue.occurred_at >= (select lo from cut) and ue.occurred_at < p_to
      and ue.category = 'voice_minutes'
  union all
  select 'whatsapp_count',
    (select count(*) from messages m join channels c on c.id = m.channel_id
       where m.org_id = p_org_id and m.created_at >= (select lo from cut) and m.created_at < p_to
         and c.type = 'whatsapp' and m.direction = 'out')::numeric,
    0::numeric
  union all
  select 'email_count',
    (select count(*) from messages m join channels c on c.id = m.channel_id
       where m.org_id = p_org_id and m.created_at >= (select lo from cut) and m.created_at < p_to
         and c.type = 'email' and m.direction = 'out')::numeric,
    0::numeric
  union all
  -- Active mobile numbers from the inventory (snapshot; prorated in TS)
  select 'numbers_mobile_count',
    (select count(*) from phone_numbers
       where org_id = p_org_id and status = 'active' and number_type = 'mobile')::numeric,
    0::numeric
  union all
  -- Active landline numbers = local + national
  select 'numbers_landline_count',
    (select count(*) from phone_numbers
       where org_id = p_org_id and status = 'active' and number_type in ('local', 'national'))::numeric,
    0::numeric
  union all
  -- Data actions: successful agent-triggered calls of the org's own system,
  -- metered by the 0040 trigger. No purchase cost.
  select 'data_actions', coalesce(sum(ue.quantity), 0)::numeric, 0::numeric
    from usage_events ue
    where ue.org_id = p_org_id and ue.occurred_at >= (select lo from cut) and ue.occurred_at < p_to
      and ue.category = 'data_action'
  union all
  -- Left out above: the usage of the test phase inside the span. Never charged;
  -- the cost is ours.
  select 'free_usage',
    ((select count(*) from ai_runs where org_id = p_org_id and created_at >= p_from
        and created_at < (select free_hi from cut))
      + (select count(*) from usage_events where org_id = p_org_id and occurred_at >= p_from
           and occurred_at < (select free_hi from cut)))::numeric,
    ((select coalesce(sum(cost_usd), 0) from ai_runs where org_id = p_org_id and created_at >= p_from
        and created_at < (select free_hi from cut))
      + (select coalesce(sum(cost_usd), 0) from usage_events where org_id = p_org_id
           and occurred_at >= p_from and occurred_at < (select free_hi from cut)))::numeric
$$;

revoke all on function public.billing_org_rollup(uuid, timestamptz, timestamptz) from public;
revoke all on function public.billing_org_rollup(uuid, timestamptz, timestamptz) from anon;
revoke all on function public.billing_org_rollup(uuid, timestamptz, timestamptz) from authenticated;
grant execute on function public.billing_org_rollup(uuid, timestamptz, timestamptz) to service_role;

-- --- payment details before a channel goes live -------------------------------------
-- 'ok'       not billed through Stripe (invoiced by hand), or everything is there
-- 'details'  billing details are missing or incomplete
-- 'payment'  no payment method on file
-- "Billed through Stripe" = a row the operator (or the sign-up) enabled, in
-- either Stripe mode; a payment method in one enabled mode is enough.
create or replace function private.payment_gate(p_org_id uuid)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select case
    when not exists (
      select 1 from public.billing_stripe_customers s
      where s.org_id = p_org_id and s.enabled
    ) then 'ok'
    when not exists (
      select 1 from public.billing_accounts a
      where a.org_id = p_org_id
        and nullif(btrim(a.legal_name), '') is not null
        and nullif(btrim(a.address_line1), '') is not null
        and nullif(btrim(a.postal_code), '') is not null
        and nullif(btrim(a.city), '') is not null
        and a.country is not null
        and nullif(btrim(a.billing_email), '') is not null
        -- outside Germany an invoice needs the VAT id (packages/core billing-tax.ts)
        and (a.country = 'DE' or a.vat_id is not null)
    ) then 'details'
    when not exists (
      select 1 from public.billing_stripe_customers s
      where s.org_id = p_org_id and s.enabled and s.payment_method_id is not null
    ) then 'payment'
    else 'ok'
  end;
$$;

-- For the web app: a member asks for the own organization (the billing tables
-- themselves stay service-role only — this says no more than one word).
create or replace function public.org_payment_gate(p_org_id uuid)
returns text
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if (select auth.uid()) is not null and not private.is_org_member(p_org_id) then
    raise exception 'not allowed';
  end if;
  return private.payment_gate(p_org_id);
end;
$$;

revoke all on function public.org_payment_gate(uuid) from public;
revoke all on function public.org_payment_gate(uuid) from anon;
grant execute on function public.org_payment_gate(uuid) to authenticated;
grant execute on function public.org_payment_gate(uuid) to service_role;

-- A member puts a channel live (creates it active, or switches it on). The
-- worker and the operator (service role, no auth.uid()) are not held back: the
-- worker activates what a member requested and the operator approved. Test
-- channels (kind 'test') reach no customer and are not part of this.
create or replace function private.require_payment_setup()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_gate text;
begin
  if (select auth.uid()) is null then return new; end if;
  if not new.is_active then return new; end if;
  if tg_op = 'UPDATE' and old.is_active then return new; end if;
  if private.channel_kind(new.type, new.config) = 'test' then return new; end if;
  v_gate := private.payment_gate(new.org_id);
  if v_gate <> 'ok' then
    raise exception 'payment setup required before a channel goes live (%)', v_gate
      using errcode = 'ZP001';
  end if;
  return new;
end;
$$;

create trigger channels_require_payment
  before insert or update of is_active on public.channels
  for each row execute function private.require_payment_setup();
