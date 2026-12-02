-- Zendori v2 — 0052: setup wizard after the self sign-up (Phase 16c)
--
-- Owner 2026-11-27: right after the sign-up a wizard offers to create a first
-- text agent with a chat channel (both as drafts), to read the customer's
-- website — its pages become the agent's knowledge and the agent gets an
-- identity written from the home page — and to invite team members. Every step
-- can be skipped.
--
-- This migration adds what the database has to know:
--
--   org_onboarding                         one row per self-registered organization:
--                                          whose wizard it is, what the wizard
--                                          created, whether it is done
--   agent_prompt_requests.website_url      a suggested identity written from a
--                                          website instead of typed notes (0049)
--   agent_prompt_requests.apply_agent_id   the agent the finished text is written
--                                          into …
--   agent_prompt_requests.applied_at       … and when that happened
--   request_agent_prompt_from_website()    the wizard's entry point: an owner or
--                                          admin asks for one of the org's agents
--   apply_agent_prompt()                   the worker's write — only while the
--                                          agent's identity is still the one the
--                                          request saw (nobody's edit is lost)
--
-- Until now a suggestion never changed an agent by itself (0049: it reaches
-- agents.identity when the member takes it over and saves). The wizard is the
-- one exception, and an explicit one: the owner types the address of the
-- website and asks for the agent to be set up from it.
--
-- Rollout order: this migration FIRST, then the app. The running code knows
-- none of it and is not affected; organizations the operator created never get
-- a row in org_onboarding and never see the wizard.

-- --- the wizard's state -----------------------------------------------------------
create table public.org_onboarding (
  org_id uuid primary key references public.organizations (id) on delete cascade,
  -- who signed up: the wizard is shown to this person, and to nobody else
  user_id uuid references auth.users (id) on delete set null,
  -- what the wizard created and where it stands (packages/core onboarding.ts):
  -- { step, agentId, channelId, websiteUrl, sourceId, promptRequestId, invited }
  wizard jsonb not null default '{}'::jsonb check (jsonb_typeof(wizard) = 'object'),
  -- finished or skipped; null = the wizard is still to be shown
  wizard_done_at timestamptz,
  created_at timestamptz not null default now()
);

-- "does this person have a wizard waiting" — asked on the way into the app
create index org_onboarding_user_idx
  on public.org_onboarding (user_id) where wizard_done_at is null;

alter table public.org_onboarding enable row level security;

-- The person whose wizard it is reads the row, as long as they are a member.
-- No client writes: the web app writes with the service role, after it checked
-- the session.
create policy org_onboarding_select on public.org_onboarding
  for select to authenticated
  using (user_id = (select auth.uid()) and private.is_org_member(org_id));

-- Organizations that signed up before this migration have been working without
-- a wizard — it is not sprung on them now.
insert into public.org_onboarding (org_id, user_id, wizard_done_at)
select s.org_id, s.user_id, now()
  from public.signups s
 where s.completed_at is not null and s.org_id is not null
on conflict (org_id) do nothing;

-- --- an identity from a website -----------------------------------------------------
alter table public.agent_prompt_requests
  -- the page the worker reads; null = the suggestion comes from typed notes
  add column website_url text
    check (website_url is null or (char_length(website_url) between 10 and 2000
                                   and website_url ~* '^https?://[^[:space:]]+$')),
  -- the agent the worker writes the finished identity into; null = a suggestion
  -- the member takes over by hand (the editor's "Mit KI erstellen")
  add column apply_agent_id uuid references public.agents (id) on delete set null,
  add column applied_at timestamptz;

-- The wizard asks for one agent of the organization. Same rules as
-- request_agent_prompt (0049): owner or admin, at most 20 requests per org and
-- hour (both kinds counted together). The agent's identity at this moment is
-- stored with the request — the worker only replaces exactly that text.
create or replace function public.request_agent_prompt_from_website(
  p_org_id uuid,
  p_agent_id uuid,
  p_website text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
  v_recent integer;
  v_url text := btrim(coalesce(p_website, ''));
  v_kind text;
  v_name text;
  v_identity text;
begin
  if p_org_id is null or not private.is_org_owner(p_org_id) then
    raise exception 'not allowed';
  end if;
  if char_length(v_url) < 10 or char_length(v_url) > 2000
     or v_url !~* '^https?://[^[:space:]]+$' then
    raise exception 'invalid website';
  end if;

  select a.kind, a.name, a.identity into v_kind, v_name, v_identity
    from public.agents a
   where a.id = p_agent_id and a.org_id = p_org_id;
  if not found then
    raise exception 'unknown agent';
  end if;

  select count(*) into v_recent
    from public.agent_prompt_requests r
   where r.org_id = p_org_id and r.created_at > now() - interval '1 hour';
  if v_recent >= 20 then
    raise exception 'rate_limited';
  end if;

  insert into public.agent_prompt_requests
    (org_id, requested_by, agent_kind, agent_name, notes, current_identity,
     website_url, apply_agent_id)
  values (
    p_org_id, (select auth.uid()), v_kind, left(btrim(coalesce(v_name, '')), 80),
    -- `notes` is what a member typed (0049: 10 to 4,000 characters); here it
    -- says where the text comes from
    left('Website: ' || v_url, 4000),
    left(nullif(btrim(coalesce(v_identity, '')), ''), 8000),
    v_url, p_agent_id)
  returning id into v_id;
  return v_id;
end;
$$;

revoke all on function public.request_agent_prompt_from_website(uuid, uuid, text) from public;
revoke all on function public.request_agent_prompt_from_website(uuid, uuid, text) from anon;
grant execute on function public.request_agent_prompt_from_website(uuid, uuid, text) to authenticated;

-- The worker writes the finished identity into the agent of a request it is
-- working on. It replaces the identity only if it is still the text the request
-- saw: an owner who edited the agent in the meantime keeps their text, and the
-- suggestion stays readable in the request. Returns whether it was written.
create or replace function public.apply_agent_prompt(p_request_id uuid, p_identity text)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_org uuid;
  v_agent uuid;
  v_seen text;
  v_text text := btrim(coalesce(p_identity, ''));
  v_count integer;
begin
  if char_length(v_text) = 0 or char_length(v_text) > 8000 then
    return false;
  end if;
  select r.org_id, r.apply_agent_id, r.current_identity into v_org, v_agent, v_seen
    from public.agent_prompt_requests r
   where r.id = p_request_id and r.state = 'running' and r.applied_at is null
     for update;
  if not found or v_agent is null then
    return false;
  end if;

  update public.agents a
     set identity = v_text
   where a.id = v_agent and a.org_id = v_org
     and left(nullif(btrim(coalesce(a.identity, '')), ''), 8000) is not distinct from v_seen;
  get diagnostics v_count = row_count;
  if v_count = 0 then
    return false;
  end if;

  update public.agent_prompt_requests set applied_at = now() where id = p_request_id;
  return true;
end;
$$;

revoke all on function public.apply_agent_prompt(uuid, text) from public;
revoke all on function public.apply_agent_prompt(uuid, text) from anon;
revoke all on function public.apply_agent_prompt(uuid, text) from authenticated;
grant execute on function public.apply_agent_prompt(uuid, text) to service_role;
