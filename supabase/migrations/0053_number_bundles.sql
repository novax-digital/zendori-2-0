-- ============================================================================
-- 0053 — Festnetznummer mit eigener Vorwahl: Nachweise der Kunden (Phase 17a)
--
-- A German local (geographic) number needs a Twilio regulatory bundle with an
-- address INSIDE the local area of its area code. Our own bundle (Novax,
-- Hannover) covers 0511 only. For any other area code the bundle has to be in
-- the customer's name: their company data, an address in that local area and a
-- document proving both (Handelsregisterauszug, or Gewerbeanmeldung plus the
-- tax office's letter). docs/concept-customer-bundle.md.
--
-- number_bundles holds what the customer handed in and where it stands. In 17a
-- the operator builds the bundle in the Twilio console and records the result
-- here; 17b lets the worker do it through the Regulatory Compliance API (the
-- twilio_* / attempts / next_check_at columns are for that).
--
-- Who may do what:
--   * read: owners and admins of the organization — a row carries the name and
--     e-mail of a person; ordinary members never see it
--   * write: the service role only. "Unterlagen einreichen" is a server action
--     that checks the session and the role first (pattern of 0052).
--   * the documents: private bucket number-documents without any storage
--     policy — only the service role reads, writes and deletes. Our copy lives
--     until the decision (approved or rejected) and is deleted then.
--
-- phone_numbers.bundle_id links a request to the bundle its number is bought
-- with. Same organization guaranteed by a composite foreign key.
-- ============================================================================

create table public.number_bundles (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations (id) on delete cascade,
  -- German area code without the trunk zero, e.g. '30' for Berlin
  area_code text not null check (area_code ~ '^[1-9][0-9]{1,4}$'),
  status text not null default 'submitted'
    check (status in ('submitted', 'building', 'needs_changes', 'in_review',
                      'approved', 'rejected', 'failed')),

  -- the end user (the customer's company) as Twilio asks for it
  business_name text not null check (char_length(business_name) between 2 and 200),
  registration_number text not null check (char_length(registration_number) between 2 and 60),
  website text check (website is null or char_length(website) <= 300),
  rep_first_name text not null check (char_length(rep_first_name) between 1 and 100),
  rep_last_name text not null check (char_length(rep_last_name) between 1 and 100),
  rep_email text not null check (char_length(rep_email) between 3 and 254),

  -- the address inside the local area (no PO box)
  street text not null check (char_length(street) between 2 and 200),
  postal_code text not null check (postal_code ~ '^[0-9]{5}$'),
  city text not null check (char_length(city) between 2 and 100),
  region text not null check (char_length(region) between 2 and 60),

  -- the proof: one register excerpt, or a trade licence plus the tax letter
  document_kind text not null check (document_kind in ('register_excerpt', 'trade_license')),
  document_paths text[] not null
    check (cardinality(document_paths) between 1 and 2),
  documents_deleted_at timestamptz,

  -- "Ich darf diese Unterlagen für die Firma einreichen …"
  consent_at timestamptz not null,
  submitted_by uuid references auth.users (id) on delete set null,

  -- Twilio (17a: recorded by the operator; 17b: written by the worker)
  twilio_bundle_sid text unique check (twilio_bundle_sid is null or twilio_bundle_sid ~ '^BU[0-9a-f]{32}$'),
  twilio_address_sid text,
  twilio_end_user_sid text,
  twilio_document_sids text[],
  -- what the customer has to change, in words they can act on (a pre-check or
  -- a rejection); never a document's content
  problem text check (problem is null or char_length(problem) <= 1000),
  last_error text check (last_error is null or char_length(last_error) <= 500),
  attempts integer not null default 0,
  started_at timestamptz,
  next_check_at timestamptz,
  submitted_at timestamptz,
  decided_at timestamptz,
  decided_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),

  -- target of the composite foreign key from phone_numbers (same organization)
  unique (id, org_id),
  -- a decision is recorded with its time; an approval with its bundle
  check (status not in ('approved', 'rejected') or decided_at is not null),
  check (status <> 'approved' or twilio_bundle_sid is not null)
);

create index number_bundles_org_area_idx on public.number_bundles (org_id, area_code);
create index number_bundles_open_idx on public.number_bundles (created_at)
  where status in ('submitted', 'building', 'in_review');

alter table public.number_bundles enable row level security;

-- owners and admins (private.is_org_owner includes admins since 0024)
create policy number_bundles_select on public.number_bundles
  for select to authenticated using (private.is_org_owner(org_id));

-- deliberately NO insert/update/delete policy: the service role writes

-- --- the link from a number request ------------------------------------------------

alter table public.phone_numbers add column bundle_id uuid;
alter table public.phone_numbers
  add constraint phone_numbers_bundle_fk foreign key (bundle_id, org_id)
  references public.number_bundles (id, org_id) on delete set null (bundle_id);
create index phone_numbers_bundle_idx on public.phone_numbers (bundle_id) where bundle_id is not null;

-- --- the documents ----------------------------------------------------------------------
-- Private bucket; no storage policies: only the service role reads and writes.
-- Uploads come through signed upload URLs the server action hands out after its
-- own checks; the limits here are what Twilio accepts.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('number-documents', 'number-documents', false, 5242880,
        array['application/pdf', 'image/jpeg', 'image/png'])
on conflict (id) do nothing;
