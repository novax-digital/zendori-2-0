import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import type { SupabaseClient } from '@supabase/supabase-js';
import { formatTicketId } from '../src/tickets.js';

// Integration test against a (local) Supabase instance with the migrations applied.
// Run `supabase start`, then set the ZENDORI_TEST_SUPABASE_* vars (see .env.example).
// Without them the suite is skipped so `pnpm test` stays green in CI without a DB.

const url = process.env.ZENDORI_TEST_SUPABASE_URL;
const anonKey = process.env.ZENDORI_TEST_SUPABASE_ANON_KEY;
const serviceKey = process.env.ZENDORI_TEST_SUPABASE_SERVICE_ROLE_KEY;
const enabled = Boolean(url && anonKey && serviceKey);

describe.skipIf(!enabled)('RLS: org isolation', () => {
  let admin: SupabaseClient;
  let alice: SupabaseClient;
  let bob: SupabaseClient;
  let aliceId: string;
  let bobId: string;
  let orgAId: string;
  const bobEmail = `bob-${randomUUID()}@test.zendori.dev`;
  const aliceEmail = `alice-${randomUUID()}@test.zendori.dev`;
  const password = `pw-${randomUUID()}`;

  beforeAll(async () => {
    admin = createClient(url!, serviceKey!, { auth: { persistSession: false } });

    const created = await Promise.all(
      [aliceEmail, bobEmail].map((email) =>
        admin.auth.admin.createUser({ email, password, email_confirm: true })
      )
    );
    for (const res of created) {
      expect(res.error).toBeNull();
    }
    aliceId = created[0]!.data.user!.id;
    bobId = created[1]!.data.user!.id;

    alice = createClient(url!, anonKey!, { auth: { persistSession: false } });
    bob = createClient(url!, anonKey!, { auth: { persistSession: false } });
    expect((await alice.auth.signInWithPassword({ email: aliceEmail, password })).error).toBeNull();
    expect((await bob.auth.signInWithPassword({ email: bobEmail, password })).error).toBeNull();
  });

  afterAll(async () => {
    if (orgAId) await admin.from('organizations').delete().eq('id', orgAId);
    if (aliceId) await admin.auth.admin.deleteUser(aliceId);
    if (bobId) await admin.auth.admin.deleteUser(bobId);
  });

  it('creator becomes owner of a new org via trigger', async () => {
    // Insert WITHOUT .select(): INSERT ... RETURNING evaluates the SELECT
    // policy before the AFTER trigger grants membership, so returning the
    // row in the same statement fails RLS. The app inserts the same way.
    const slug = `org-a-${randomUUID().slice(0, 8)}`;
    const { error } = await alice.from('organizations').insert({ name: 'Org A', slug });
    expect(error).toBeNull();

    const { data, error: selectError } = await alice
      .from('organizations')
      .select()
      .eq('slug', slug)
      .single();
    expect(selectError).toBeNull();
    orgAId = data!.id;

    const { data: members } = await alice.from('org_members').select('*').eq('org_id', orgAId);
    expect(members).toHaveLength(1);
    expect(members![0]!.user_id).toBe(aliceId);
    expect(members![0]!.role).toBe('owner');
  });

  it('org_settings row is auto-created with defaults', async () => {
    const { data, error } = await alice
      .from('org_settings')
      .select('confidence_threshold')
      .eq('org_id', orgAId)
      .single();
    expect(error).toBeNull();
    expect(Number(data!.confidence_threshold)).toBe(0.7);
  });

  it('non-members cannot see the org, its channels, or its conversations', async () => {
    await alice
      .from('channels')
      .insert({ org_id: orgAId, type: 'chat', name: 'Website-Chat' })
      .throwOnError();

    const { data: orgs } = await bob.from('organizations').select('*').eq('id', orgAId);
    expect(orgs).toHaveLength(0);
    const { data: channels } = await bob.from('channels').select('*').eq('org_id', orgAId);
    expect(channels).toHaveLength(0);
  });

  it('non-members cannot insert rows into a foreign org', async () => {
    const { error } = await bob
      .from('channels')
      .insert({ org_id: orgAId, type: 'chat', name: 'Eingeschleust' });
    expect(error).not.toBeNull();
  });

  it('invite flow: owner invites, invitee accepts, then gains access', async () => {
    const { data: invite, error: inviteError } = await alice
      .from('invites')
      .insert({ org_id: orgAId, email: bobEmail, role: 'agent' })
      .select()
      .single();
    expect(inviteError).toBeNull();

    const { data: acceptedOrg, error: acceptError } = await bob.rpc('accept_invite', {
      p_token: invite!.token,
    });
    expect(acceptError).toBeNull();
    expect(acceptedOrg).toBe(orgAId);

    const { data: channels } = await bob.from('channels').select('*').eq('org_id', orgAId);
    expect(channels!.length).toBeGreaterThan(0);
  });

  it('agents cannot invite (owner-only)', async () => {
    const { error } = await bob
      .from('invites')
      .insert({ org_id: orgAId, email: 'x@test.zendori.dev' });
    expect(error).not.toBeNull();
  });

  it('widget_sessions are service-role only — members can neither read nor write', async () => {
    const { data: channel } = await admin
      .from('channels')
      .select('id')
      .eq('org_id', orgAId)
      .limit(1)
      .single();

    const insertConversation = () =>
      admin
        .from('conversations')
        .insert({ org_id: orgAId, channel_id: channel!.id, status: 'open', mode: 'bot' })
        .select('id')
        .single();
    const [{ data: convA }, { data: convB }] = await Promise.all([
      insertConversation(),
      insertConversation(),
    ]);

    // service role may create sessions (widget API routes)
    const { error: adminInsertError } = await admin.from('widget_sessions').insert({
      org_id: orgAId,
      channel_id: channel!.id,
      conversation_id: convA!.id,
      secret_hash: 'test-hash',
    });
    expect(adminInsertError).toBeNull();

    // org members must not see sessions (secret hashes) even in their own org
    const { data: visible } = await alice.from('widget_sessions').select('*').eq('org_id', orgAId);
    expect(visible).toHaveLength(0);

    // ... and must not create sessions either
    const { error: memberInsertError } = await alice.from('widget_sessions').insert({
      org_id: orgAId,
      channel_id: channel!.id,
      conversation_id: convB!.id,
      secret_hash: 'member-hash',
    });
    expect(memberInsertError).not.toBeNull();
  });

  it('ai_drafts: members read + update status, service-role inserts, foreign orgs blind', async () => {
    const { data: channel } = await admin
      .from('channels')
      .select('id')
      .eq('org_id', orgAId)
      .limit(1)
      .single();
    const { data: conv } = await admin
      .from('conversations')
      .insert({ org_id: orgAId, channel_id: channel!.id, status: 'open', mode: 'bot' })
      .select('id')
      .single();

    // service role (worker) inserts the draft
    const { data: draft, error: insertError } = await admin
      .from('ai_drafts')
      .insert({
        org_id: orgAId,
        conversation_id: conv!.id,
        content: 'Vorgeschlagene Antwort',
        confidence: 0.82,
        model: 'claude-sonnet-4-6',
      })
      .select('id')
      .single();
    expect(insertError).toBeNull();

    // a member may read it and update its status (accept / discard)
    const { data: visible } = await alice.from('ai_drafts').select('*').eq('id', draft!.id);
    expect(visible).toHaveLength(1);
    const { error: updateError } = await alice
      .from('ai_drafts')
      .update({ status: 'discarded' })
      .eq('id', draft!.id);
    expect(updateError).toBeNull();

    // a member may NOT insert drafts (worker-only)
    const { error: memberInsertError } = await alice.from('ai_drafts').insert({
      org_id: orgAId,
      conversation_id: conv!.id,
      content: 'x',
      model: 'x',
    });
    expect(memberInsertError).not.toBeNull();

    // a foreign org's draft is invisible
    const { data: orgC } = await admin
      .from('organizations')
      .insert({ name: 'Org D', slug: `org-d-${randomUUID().slice(0, 8)}` })
      .select('id')
      .single();
    const { data: chC } = await admin
      .from('channels')
      .insert({ org_id: orgC!.id, type: 'chat', name: 'c' })
      .select('id')
      .single();
    const { data: convC } = await admin
      .from('conversations')
      .insert({ org_id: orgC!.id, channel_id: chC!.id, status: 'open', mode: 'bot' })
      .select('id')
      .single();
    const { data: draftC } = await admin
      .from('ai_drafts')
      .insert({ org_id: orgC!.id, conversation_id: convC!.id, content: 'geheim', model: 'x' })
      .select('id')
      .single();
    const { data: deniedAlice } = await alice.from('ai_drafts').select('*').eq('id', draftC!.id);
    expect(deniedAlice).toHaveLength(0);

    await admin.from('organizations').delete().eq('id', orgC!.id);
  });

  it('search_conversations (0028): members search own org, foreign orgs stay blind', async () => {
    const { data: channel } = await admin
      .from('channels')
      .select('id')
      .eq('org_id', orgAId)
      .limit(1)
      .single();
    const { data: contact } = await admin
      .from('contacts')
      .insert({
        org_id: orgAId,
        name: 'Suchtest Kontakt',
        email: `suche-${randomUUID().slice(0, 8)}@test.zendori.dev`,
        company: 'Suchwerk GmbH',
      })
      .select('id')
      .single();
    const { data: conv } = await admin
      .from('conversations')
      .insert({
        org_id: orgAId,
        channel_id: channel!.id,
        contact_id: contact!.id,
        subject: 'Wallbox defekt',
        status: 'open',
        mode: 'bot',
      })
      .select('id')
      .single();
    await admin.from('messages').insert({
      org_id: orgAId,
      conversation_id: conv!.id,
      channel_id: channel!.id,
      direction: 'in',
      sender_type: 'contact',
      content: 'Das Sondersuchwort steht nur in dieser Nachricht.',
      content_type: 'text',
      processing_state: 'skipped',
    });

    // matches via message content, contact company, and subject substring
    for (const q of ['Sondersuchwort', 'Suchwerk', 'Wallbox def']) {
      const { data, error } = await alice.rpc('search_conversations', {
        p_org_id: orgAId,
        p_query: q,
      });
      expect(error).toBeNull();
      expect(((data ?? []) as { id: string }[]).map((r) => r.id)).toContain(conv!.id);
    }

    // status filter narrows the result
    const { data: wrongStatus } = await alice.rpc('search_conversations', {
      p_org_id: orgAId,
      p_query: 'Sondersuchwort',
      p_status: 'resolved',
    });
    expect(((wrongStatus ?? []) as { id: string }[]).map((r) => r.id)).not.toContain(conv!.id);

    // ILIKE escaping: a literal % must not act as a match-everything wildcard
    const { data: pct, error: pctError } = await alice.rpc('search_conversations', {
      p_org_id: orgAId,
      p_query: '%',
    });
    expect(pctError).toBeNull();
    expect(pct ?? []).toHaveLength(0);

    // a foreign org's data is invisible: same seed in org E, searched by alice
    const { data: orgE } = await admin
      .from('organizations')
      .insert({ name: 'Org E', slug: `org-e-${randomUUID().slice(0, 8)}` })
      .select('id')
      .single();
    const { data: chE } = await admin
      .from('channels')
      .insert({ org_id: orgE!.id, type: 'chat', name: 'c' })
      .select('id')
      .single();
    const { data: convE } = await admin
      .from('conversations')
      .insert({
        org_id: orgE!.id,
        channel_id: chE!.id,
        subject: 'Sondersuchwort fremd',
        status: 'open',
        mode: 'bot',
      })
      .select('id')
      .single();
    expect(convE).not.toBeNull();
    const { data: foreign, error: foreignError } = await alice.rpc('search_conversations', {
      p_org_id: orgE!.id,
      p_query: 'Sondersuchwort',
    });
    // RLS filters, no error: a non-member simply sees zero rows
    expect(foreignError).toBeNull();
    expect(foreign ?? []).toHaveLength(0);

    await admin.from('organizations').delete().eq('id', orgE!.id);
  });

  it('accept_invite rejects a token issued for another email', async () => {
    const { data: invite } = await alice
      .from('invites')
      .insert({ org_id: orgAId, email: 'someone-else@test.zendori.dev' })
      .select()
      .single();
    const { error } = await bob.rpc('accept_invite', { p_token: invite!.token });
    expect(error).not.toBeNull();
  });

  it('attachments bucket: org members read their org files, non-members cannot', async () => {
    // NB: by now bob is a member of org A (accepted the invite above), so the
    // negative case uses a separate org that neither alice nor bob belongs to.
    const body = new Blob(['hallo'], { type: 'text/plain' });
    const pathA = `${orgAId}/${randomUUID()}/hello.txt`;
    const { error: uploadA } = await admin.storage.from('attachments').upload(pathA, body);
    expect(uploadA).toBeNull();

    // member of org A may download org A's file
    const { data: allowed, error: allowedError } = await alice.storage
      .from('attachments')
      .download(pathA);
    expect(allowedError).toBeNull();
    expect(allowed).not.toBeNull();

    // a foreign org's file is invisible to non-members (alice and bob alike)
    const { data: foreignOrg } = await admin
      .from('organizations')
      .insert({ name: 'Org C', slug: `org-c-${randomUUID().slice(0, 8)}` })
      .select()
      .single();
    const pathC = `${foreignOrg!.id}/${randomUUID()}/secret.txt`;
    await admin.storage.from('attachments').upload(pathC, body);

    const { data: deniedAlice } = await alice.storage.from('attachments').download(pathC);
    expect(deniedAlice).toBeNull();
    const { data: deniedBob } = await bob.storage.from('attachments').download(pathC);
    expect(deniedBob).toBeNull();

    await admin.storage.from('attachments').remove([pathA, pathC]);
    await admin.from('organizations').delete().eq('id', foreignOrg!.id);
  });
});

describe.skipIf(!enabled)('RLS: agents (0011)', () => {
  let admin: SupabaseClient;
  let owner: SupabaseClient;
  let member: SupabaseClient;
  let ownerId: string;
  let memberId: string;
  let orgId: string;
  let foreignOrgId: string;
  const ownerEmail = `agent-owner-${randomUUID()}@test.zendori.dev`;
  const memberEmail = `agent-member-${randomUUID()}@test.zendori.dev`;
  const password = `pw-${randomUUID()}`;

  beforeAll(async () => {
    admin = createClient(url!, serviceKey!, { auth: { persistSession: false } });
    const created = await Promise.all(
      [ownerEmail, memberEmail].map((email) =>
        admin.auth.admin.createUser({ email, password, email_confirm: true })
      )
    );
    ownerId = created[0]!.data.user!.id;
    memberId = created[1]!.data.user!.id;

    const { data: org } = await admin
      .from('organizations')
      .insert({ name: 'Agents Org', slug: `agents-org-${randomUUID().slice(0, 8)}` })
      .select('id')
      .single();
    orgId = org!.id as string;
    await admin.from('org_members').insert([
      { org_id: orgId, user_id: ownerId, role: 'owner' },
      { org_id: orgId, user_id: memberId, role: 'agent' },
    ]);

    const { data: foreignOrg } = await admin
      .from('organizations')
      .insert({ name: 'Foreign Org', slug: `agents-foreign-${randomUUID().slice(0, 8)}` })
      .select('id')
      .single();
    foreignOrgId = foreignOrg!.id as string;

    owner = createClient(url!, anonKey!, { auth: { persistSession: false } });
    member = createClient(url!, anonKey!, { auth: { persistSession: false } });
    expect((await owner.auth.signInWithPassword({ email: ownerEmail, password })).error).toBeNull();
    expect(
      (await member.auth.signInWithPassword({ email: memberEmail, password })).error
    ).toBeNull();
  });

  afterAll(async () => {
    if (orgId) await admin.from('organizations').delete().eq('id', orgId);
    if (foreignOrgId) await admin.from('organizations').delete().eq('id', foreignOrgId);
    if (ownerId) await admin.auth.admin.deleteUser(ownerId);
    if (memberId) await admin.auth.admin.deleteUser(memberId);
  });

  it('owners create agents, members read them, non-owners cannot write', async () => {
    const { data: agent, error: insertError } = await owner
      .from('agents')
      .insert({ org_id: orgId, name: 'Chat-Agent', mode: 'draft_only' })
      .select('id')
      .single();
    expect(insertError).toBeNull();

    // fellow member (agent role) sees the agent…
    const { data: visible } = await member.from('agents').select('id').eq('org_id', orgId);
    expect(visible).toHaveLength(1);

    // …but cannot create or modify agents (owner-only writes)
    const { error: memberInsert } = await member
      .from('agents')
      .insert({ org_id: orgId, name: 'Eingeschleust' });
    expect(memberInsert).not.toBeNull();
    const { data: memberUpdate } = await member
      .from('agents')
      .update({ name: 'Umbenannt' })
      .eq('id', agent!.id)
      .select('id');
    expect(memberUpdate ?? []).toHaveLength(0);
  });

  it('agents of a foreign org are invisible', async () => {
    await admin.from('agents').insert({ org_id: foreignOrgId, name: 'Geheimer Agent' });
    const { data } = await owner.from('agents').select('id').eq('org_id', foreignOrgId);
    expect(data).toHaveLength(0);
  });

  it('a member cannot assign a channel agent directly (guard trigger)', async () => {
    // channels RLS is member-level, so without the 0011 guard trigger a member
    // could flip a channel onto an autopilot agent via direct PostgREST.
    const { data: channel } = await admin
      .from('channels')
      .insert({ org_id: orgId, type: 'chat', name: 'Guard-Test', config: { test: true } })
      .select('id')
      .single();
    const { data: agentRow } = await admin
      .from('agents')
      .insert({ org_id: orgId, name: 'Guard-Agent' })
      .select('id')
      .single();

    const { error: memberAssign } = await member
      .from('channels')
      .update({ agent_id: agentRow!.id })
      .eq('id', channel!.id);
    expect(memberAssign).not.toBeNull();

    // an owner may assign it (same session-level path the app uses)
    const { error: ownerAssign } = await owner
      .from('channels')
      .update({ agent_id: agentRow!.id })
      .eq('id', channel!.id);
    expect(ownerAssign).toBeNull();
  });

  it('knowledge bases: members manage content, foreign orgs are blind (0012)', async () => {
    // content management is member-level (like kb_sources)
    const { data: kb, error: memberCreate } = await member
      .from('knowledge_bases')
      .insert({ org_id: orgId, name: 'Website-FAQ' })
      .select('id')
      .single();
    expect(memberCreate).toBeNull();

    await admin.from('knowledge_bases').insert({ org_id: foreignOrgId, name: 'Fremdes Wissen' });
    const { data: foreign } = await owner
      .from('knowledge_bases')
      .select('id')
      .eq('org_id', foreignOrgId);
    expect(foreign).toHaveLength(0);

    // linking to an agent is owner-only (it changes bot behavior)
    const { data: agentRow } = await admin
      .from('agents')
      .insert({ org_id: orgId, name: 'KB-Link-Agent' })
      .select('id')
      .single();
    const { error: memberLink } = await member
      .from('agent_knowledge_bases')
      .insert({ org_id: orgId, agent_id: agentRow!.id, knowledge_base_id: kb!.id });
    expect(memberLink).not.toBeNull();
    const { error: ownerLink } = await owner
      .from('agent_knowledge_bases')
      .insert({ org_id: orgId, agent_id: agentRow!.id, knowledge_base_id: kb!.id });
    expect(ownerLink).toBeNull();

    // ...and unlinking is owner-only too (a member silently unlinking every
    // base would make an autopilot agent "know nothing")
    const { data: memberUnlink } = await member
      .from('agent_knowledge_bases')
      .delete()
      .eq('agent_id', agentRow!.id)
      .eq('knowledge_base_id', kb!.id)
      .select('agent_id');
    expect(memberUnlink ?? []).toHaveLength(0);
    const { data: stillLinked } = await owner
      .from('agent_knowledge_bases')
      .select('agent_id')
      .eq('agent_id', agentRow!.id);
    expect(stillLinked).toHaveLength(1);

    // deleting the base cascades the link and its sources
    const { data: src } = await admin
      .from('kb_sources')
      .insert({
        org_id: orgId,
        knowledge_base_id: kb!.id,
        type: 'text',
        uri: 'text',
        status: 'pending',
      })
      .select('id')
      .single();
    await admin.from('knowledge_bases').delete().eq('id', kb!.id);
    const { data: linkGone } = await admin
      .from('agent_knowledge_bases')
      .select('agent_id')
      .eq('knowledge_base_id', kb!.id);
    expect(linkGone).toHaveLength(0);
    const { data: srcGone } = await admin.from('kb_sources').select('id').eq('id', src!.id);
    expect(srcGone).toHaveLength(0);
  });

  it('channels.agent_id rejects a cross-org agent (composite FK)', async () => {
    const { data: channel } = await admin
      .from('channels')
      .insert({ org_id: orgId, type: 'chat', name: 'FK-Test', config: { test: true } })
      .select('id')
      .single();
    const { data: foreignAgent } = await admin
      .from('agents')
      .insert({ org_id: foreignOrgId, name: 'Fremder Agent' })
      .select('id')
      .single();

    const { error: crossOrg } = await admin
      .from('channels')
      .update({ agent_id: foreignAgent!.id })
      .eq('id', channel!.id);
    expect(crossOrg).not.toBeNull(); // FK (agent_id, org_id) must reject

    // same-org assignment works, and deleting the agent detaches the channel
    const { data: ownAgent } = await admin
      .from('agents')
      .insert({ org_id: orgId, name: 'Eigener Agent' })
      .select('id')
      .single();
    const { error: sameOrg } = await admin
      .from('channels')
      .update({ agent_id: ownAgent!.id })
      .eq('id', channel!.id);
    expect(sameOrg).toBeNull();

    await admin.from('agents').delete().eq('id', ownAgent!.id);
    const { data: detached } = await admin
      .from('channels')
      .select('agent_id, org_id')
      .eq('id', channel!.id)
      .single();
    expect(detached!.agent_id).toBeNull();
    expect(detached!.org_id).toBe(orgId); // set null must not touch org_id
  });
});

describe.skipIf(!enabled)('RLS: platform_admins', () => {
  let admin: SupabaseClient;
  let adminUser: SupabaseClient;
  let plainUser: SupabaseClient;
  let adminUserId: string;
  let plainUserId: string;
  const adminEmail = `padmin-${randomUUID()}@test.zendori.dev`;
  const plainEmail = `pplain-${randomUUID()}@test.zendori.dev`;
  const password = `pw-${randomUUID()}`;

  beforeAll(async () => {
    admin = createClient(url!, serviceKey!, { auth: { persistSession: false } });
    const created = await Promise.all(
      [adminEmail, plainEmail].map((email) =>
        admin.auth.admin.createUser({ email, password, email_confirm: true })
      )
    );
    adminUserId = created[0]!.data.user!.id;
    plainUserId = created[1]!.data.user!.id;

    // service role promotes one user to platform admin
    const { error } = await admin.from('platform_admins').insert({ user_id: adminUserId });
    expect(error).toBeNull();

    adminUser = createClient(url!, anonKey!, { auth: { persistSession: false } });
    plainUser = createClient(url!, anonKey!, { auth: { persistSession: false } });
    expect(
      (await adminUser.auth.signInWithPassword({ email: adminEmail, password })).error
    ).toBeNull();
    expect(
      (await plainUser.auth.signInWithPassword({ email: plainEmail, password })).error
    ).toBeNull();
  });

  afterAll(async () => {
    if (adminUserId) await admin.auth.admin.deleteUser(adminUserId);
    if (plainUserId) await admin.auth.admin.deleteUser(plainUserId);
  });

  it('a platform admin can read their own row', async () => {
    const { data } = await adminUser.from('platform_admins').select('user_id');
    expect(data).toHaveLength(1);
    expect(data![0]!.user_id).toBe(adminUserId);
  });

  it('a non-admin sees no rows (not even the admin row)', async () => {
    const { data } = await plainUser.from('platform_admins').select('user_id');
    expect(data).toHaveLength(0);
  });

  it('an authenticated user cannot promote themselves (no insert policy)', async () => {
    const { error } = await plainUser
      .from('platform_admins')
      .insert({ user_id: plainUserId });
    expect(error).not.toBeNull();
  });
});

describe.skipIf(!enabled)('RLS: agent kinds, phone numbers, channel limits (0015–0017)', () => {
  let admin: SupabaseClient;
  let owner: SupabaseClient;
  let member: SupabaseClient;
  let ownerId: string;
  let memberId: string;
  let orgId: string;
  let foreignOrgId: string;
  const ownerEmail = `kinds-owner-${randomUUID()}@test.zendori.dev`;
  const memberEmail = `kinds-member-${randomUUID()}@test.zendori.dev`;
  const password = `pw-${randomUUID()}`;

  beforeAll(async () => {
    admin = createClient(url!, serviceKey!, { auth: { persistSession: false } });
    const created = await Promise.all(
      [ownerEmail, memberEmail].map((email) =>
        admin.auth.admin.createUser({ email, password, email_confirm: true })
      )
    );
    ownerId = created[0]!.data.user!.id;
    memberId = created[1]!.data.user!.id;

    const { data: org } = await admin
      .from('organizations')
      .insert({ name: 'Kinds Org', slug: `kinds-org-${randomUUID().slice(0, 8)}` })
      .select('id')
      .single();
    orgId = org!.id as string;
    await admin.from('org_members').insert([
      { org_id: orgId, user_id: ownerId, role: 'owner' },
      { org_id: orgId, user_id: memberId, role: 'agent' },
    ]);

    const { data: foreignOrg } = await admin
      .from('organizations')
      .insert({ name: 'Kinds Foreign', slug: `kinds-foreign-${randomUUID().slice(0, 8)}` })
      .select('id')
      .single();
    foreignOrgId = foreignOrg!.id as string;

    owner = createClient(url!, anonKey!, { auth: { persistSession: false } });
    member = createClient(url!, anonKey!, { auth: { persistSession: false } });
    expect((await owner.auth.signInWithPassword({ email: ownerEmail, password })).error).toBeNull();
    expect(
      (await member.auth.signInWithPassword({ email: memberEmail, password })).error
    ).toBeNull();
  });

  afterAll(async () => {
    if (orgId) await admin.from('organizations').delete().eq('id', orgId);
    if (foreignOrgId) await admin.from('organizations').delete().eq('id', foreignOrgId);
    if (ownerId) await admin.auth.admin.deleteUser(ownerId);
    if (memberId) await admin.auth.admin.deleteUser(memberId);
  });

  it('voice agents reject draft_only (check constraint), accept intake_only', async () => {
    const { error: draftError } = await admin
      .from('agents')
      .insert({ org_id: orgId, name: 'Voice Draft', kind: 'voice', mode: 'draft_only' });
    expect(draftError).not.toBeNull();

    const { error: intakeError } = await admin
      .from('agents')
      .insert({ org_id: orgId, name: 'Voice Intake', kind: 'voice', mode: 'intake_only' });
    expect(intakeError).toBeNull();
  });

  it('kind/type guard: text agent cannot serve a voice channel and vice versa', async () => {
    const { data: voiceChannel } = await admin
      .from('channels')
      .insert({ org_id: orgId, type: 'voice', name: 'Voice Guard', config: {} })
      .select('id')
      .single();
    // widget config (kind 'chat'), NOT a test channel — the limits test below
    // relies on the 'test' kind count starting at zero in this org.
    const { data: chatChannel } = await admin
      .from('channels')
      .insert({
        org_id: orgId,
        type: 'chat',
        name: 'Chat Guard',
        config: { widget: true, public_token: 'guard' },
      })
      .select('id')
      .single();
    const { data: textAgent } = await admin
      .from('agents')
      .insert({ org_id: orgId, name: 'Text Agent', kind: 'text', mode: 'draft_only' })
      .select('id')
      .single();
    const { data: voiceAgent } = await admin
      .from('agents')
      .insert({ org_id: orgId, name: 'Voice Agent', kind: 'voice', mode: 'autopilot' })
      .select('id')
      .single();

    // text agent on voice channel → rejected (also for the service role)
    const { error: mismatch1 } = await admin
      .from('channels')
      .update({ agent_id: textAgent!.id })
      .eq('id', voiceChannel!.id);
    expect(mismatch1).not.toBeNull();

    // voice agent on chat channel → rejected
    const { error: mismatch2 } = await admin
      .from('channels')
      .update({ agent_id: voiceAgent!.id })
      .eq('id', chatChannel!.id);
    expect(mismatch2).not.toBeNull();

    // matching kinds → accepted (owner path, as the app does it)
    const { error: okAssign } = await owner
      .from('channels')
      .update({ agent_id: voiceAgent!.id })
      .eq('id', voiceChannel!.id);
    expect(okAssign).toBeNull();

    // kind is immutable while channels reference the agent
    const { error: kindFlip } = await admin
      .from('agents')
      .update({ kind: 'text' })
      .eq('id', voiceAgent!.id);
    expect(kindFlip).not.toBeNull();
  });

  it('phone_numbers: owners file requests, members cannot, provider fields are locked', async () => {
    // owner files a plain request → allowed
    const { data: request, error: ownerInsert } = await owner
      .from('phone_numbers')
      .insert({ org_id: orgId, number_type: 'local', status: 'requested', requested_by: ownerId })
      .select('id')
      .single();
    expect(ownerInsert).toBeNull();

    // member cannot file requests (owner-only policy)
    const { error: memberInsert } = await member
      .from('phone_numbers')
      .insert({ org_id: orgId, number_type: 'local', status: 'requested' });
    expect(memberInsert).not.toBeNull();

    // owner cannot smuggle provider fields / status past the policy
    const { error: forgedInsert } = await owner
      .from('phone_numbers')
      .insert({ org_id: orgId, number_type: 'local', status: 'active', e164: '+4930111222' });
    expect(forgedInsert).not.toBeNull();

    // no client update policy: transitions are service-role only (0 rows)
    const { data: updated } = await owner
      .from('phone_numbers')
      .update({ status: 'active' })
      .eq('id', request!.id)
      .select('id');
    expect(updated ?? []).toHaveLength(0);

    // member sees the org's requests; foreign orgs are blind
    const { data: visible } = await member.from('phone_numbers').select('id').eq('org_id', orgId);
    expect((visible ?? []).length).toBeGreaterThan(0);
    await admin
      .from('phone_numbers')
      .insert({ org_id: foreignOrgId, number_type: 'local', status: 'requested' });
    const { data: foreign } = await owner
      .from('phone_numbers')
      .select('id')
      .eq('org_id', foreignOrgId);
    expect(foreign).toHaveLength(0);

    // owner may withdraw an open request
    const { data: deleted } = await owner
      .from('phone_numbers')
      .delete()
      .eq('id', request!.id)
      .select('id');
    expect(deleted).toHaveLength(1);
  });

  it('org_channel_limits: members read, clients cannot write, trigger enforces the cap', async () => {
    // service role sets a limit of 1 test channel for the org
    const { error: limitError } = await admin
      .from('org_channel_limits')
      .insert({ org_id: orgId, channel_kind: 'test', max_count: 1 });
    expect(limitError).toBeNull();

    // member sees the quota, but cannot write it (no client policies)
    const { data: visible } = await member
      .from('org_channel_limits')
      .select('channel_kind, max_count')
      .eq('org_id', orgId);
    expect(visible).toHaveLength(1);
    const { error: memberWrite } = await member
      .from('org_channel_limits')
      .insert({ org_id: orgId, channel_kind: 'chat', max_count: 99 });
    expect(memberWrite).not.toBeNull();

    // the BEFORE INSERT trigger blocks the second test channel…
    const { error: first } = await owner
      .from('channels')
      .insert({ org_id: orgId, type: 'chat', name: 'Limit 1', config: { test: true } });
    expect(first).toBeNull();
    const { error: second } = await owner
      .from('channels')
      .insert({ org_id: orgId, type: 'chat', name: 'Limit 2', config: { test: true } });
    expect(second).not.toBeNull();

    // …while kinds without a limit row stay unlimited (widget chat ≠ test)
    const { data: widgetRow, error: widget } = await owner
      .from('channels')
      .insert({ org_id: orgId, type: 'chat', name: 'Widget', config: { widget: true, public_token: 'tok' } })
      .select('id')
      .single();
    expect(widget).toBeNull();

    // …and a kind-flipping UPDATE cannot bypass the quota either (trigger
    // fires on UPDATE OF type/config when the derived kind changes).
    const { error: flip } = await owner
      .from('channels')
      .update({ config: { test: true } })
      .eq('id', widgetRow!.id);
    expect(flip).not.toBeNull();
  });
});

describe.skipIf(!enabled)('RLS: form builder (0019)', () => {
  let admin: SupabaseClient;
  let owner: SupabaseClient;
  let member: SupabaseClient;
  let stranger: SupabaseClient;
  let ownerId: string;
  let memberId: string;
  let strangerId: string;
  let orgId: string;
  let builderChannelId: string;
  let plainChannelId: string;
  const ownerEmail = `forms-owner-${randomUUID()}@test.zendori.dev`;
  const memberEmail = `forms-member-${randomUUID()}@test.zendori.dev`;
  const strangerEmail = `forms-stranger-${randomUUID()}@test.zendori.dev`;
  const password = `pw-${randomUUID()}`;
  const definition = {
    fields: [{ key: 'f_email', type: 'email', label: 'E-Mail', required: true, role: 'email' }],
    design: {
      color: '#0bb8ba',
      radius: 'rounded',
      submitLabel: 'Absenden',
      successMessage: 'Danke!',
    },
    locale: 'de',
  };

  beforeAll(async () => {
    admin = createClient(url!, serviceKey!, { auth: { persistSession: false } });
    const created = await Promise.all(
      [ownerEmail, memberEmail, strangerEmail].map((email) =>
        admin.auth.admin.createUser({ email, password, email_confirm: true })
      )
    );
    ownerId = created[0]!.data.user!.id;
    memberId = created[1]!.data.user!.id;
    strangerId = created[2]!.data.user!.id;

    const { data: org } = await admin
      .from('organizations')
      .insert({ name: 'Forms Org', slug: `forms-org-${randomUUID().slice(0, 8)}` })
      .select('id')
      .single();
    orgId = org!.id as string;
    await admin.from('org_members').insert([
      { org_id: orgId, user_id: ownerId, role: 'owner' },
      { org_id: orgId, user_id: memberId, role: 'agent' },
    ]);

    const { data: builderChannel } = await admin
      .from('channels')
      .insert({
        org_id: orgId,
        type: 'email',
        name: 'Builder-Formular',
        config: {
          type: 'email',
          mode: 'inbound',
          address: `forms-${randomUUID().slice(0, 8)}@in.test.dev`,
          purpose: 'form',
          builderForm: true,
        },
      })
      .select('id')
      .single();
    builderChannelId = builderChannel!.id as string;

    const { data: plainChannel } = await admin
      .from('channels')
      .insert({
        org_id: orgId,
        type: 'email',
        name: 'Normale Intake-Adresse',
        config: {
          type: 'email',
          mode: 'inbound',
          address: `plain-${randomUUID().slice(0, 8)}@in.test.dev`,
          purpose: 'form',
        },
      })
      .select('id')
      .single();
    plainChannelId = plainChannel!.id as string;

    owner = createClient(url!, anonKey!, { auth: { persistSession: false } });
    member = createClient(url!, anonKey!, { auth: { persistSession: false } });
    stranger = createClient(url!, anonKey!, { auth: { persistSession: false } });
    expect((await owner.auth.signInWithPassword({ email: ownerEmail, password })).error).toBeNull();
    expect(
      (await member.auth.signInWithPassword({ email: memberEmail, password })).error
    ).toBeNull();
    expect(
      (await stranger.auth.signInWithPassword({ email: strangerEmail, password })).error
    ).toBeNull();
  });

  afterAll(async () => {
    if (orgId) await admin.from('organizations').delete().eq('id', orgId);
    for (const id of [ownerId, memberId, strangerId]) {
      if (id) await admin.auth.admin.deleteUser(id);
    }
  });

  it('member may create a form on a builder channel; non-builder channels are rejected', async () => {
    const { error: badChannel } = await member.from('forms').insert({
      org_id: orgId,
      channel_id: plainChannelId,
      name: 'Falsch verkabelt',
      public_token: randomUUID().replaceAll('-', ''),
      definition,
    });
    expect(badChannel).not.toBeNull(); // guard: builderForm channel required

    const { error: withRecipients } = await member.from('forms').insert({
      org_id: orgId,
      channel_id: builderChannelId,
      name: 'Mit Empfängern',
      public_token: randomUUID().replaceAll('-', ''),
      definition,
      notification_emails: ['exfil@example.com'],
    });
    expect(withRecipients).not.toBeNull(); // INSERT guard: recipients owner-only

    const { error: ok } = await member.from('forms').insert({
      org_id: orgId,
      channel_id: builderChannelId,
      name: 'Kontaktformular',
      public_token: randomUUID().replaceAll('-', ''),
      definition,
    });
    expect(ok).toBeNull();
  });

  it('member edits content but not recipients/limits/token; owner may', async () => {
    const { data: formRow } = await admin
      .from('forms')
      .select('id, public_token')
      .eq('org_id', orgId)
      .limit(1)
      .single();
    const formId = formRow!.id as string;

    const { error: contentEdit } = await member
      .from('forms')
      .update({ name: 'Umbenannt' })
      .eq('id', formId);
    expect(contentEdit).toBeNull();

    const { error: recipientEdit } = await member
      .from('forms')
      .update({ notification_emails: ['angreifer@example.com'] })
      .eq('id', formId);
    expect(recipientEdit).not.toBeNull(); // owner-only guard

    const { error: capEdit } = await member
      .from('forms')
      .update({ daily_submission_limit: 9999 })
      .eq('id', formId);
    expect(capEdit).not.toBeNull(); // owner-only guard

    const { error: ownerRecipientEdit } = await owner
      .from('forms')
      .update({ notification_emails: ['info@example.com'] })
      .eq('id', formId);
    expect(ownerRecipientEdit).toBeNull();

    const { error: tokenEdit } = await owner
      .from('forms')
      .update({ public_token: randomUUID().replaceAll('-', '') })
      .eq('id', formId);
    expect(tokenEdit).not.toBeNull(); // immutable for clients
  });

  it('delete is owner-only — also via the channel cascade; strangers see nothing', async () => {
    const { data: strangerRows } = await stranger.from('forms').select('id');
    expect(strangerRows ?? []).toHaveLength(0);

    const { data: formRow } = await admin
      .from('forms')
      .select('id')
      .eq('org_id', orgId)
      .limit(1)
      .single();
    const formId = formRow!.id as string;

    const { data: memberDelete } = await member.from('forms').delete().eq('id', formId).select('id');
    expect(memberDelete ?? []).toHaveLength(0); // RLS: no owner role → no rows

    // bypass attempt: deleting the CHANNEL would cascade the forms row past
    // RLS — the channels delete guard must block members for builder channels
    const { error: channelBypass } = await member
      .from('channels')
      .delete()
      .eq('id', builderChannelId);
    expect(channelBypass).not.toBeNull();

    const { data: ownerDelete } = await owner.from('forms').delete().eq('id', formId).select('id');
    expect(ownerDelete ?? []).toHaveLength(1);
  });

  it('form_notifications: members read, nobody writes via client', async () => {
    const { error: memberRead } = await member.from('form_notifications').select('id').limit(1);
    expect(memberRead).toBeNull();

    const { error: memberWrite } = await member.from('form_notifications').insert({
      org_id: orgId,
      form_id: randomUUID(),
      message_id: randomUUID(),
      recipients: ['x@example.com'],
    });
    expect(memberWrite).not.toBeNull(); // no insert policy → rejected
  });
});

describe.skipIf(!enabled)('RLS: learned answers (0020)', () => {
  let admin: SupabaseClient;
  let member: SupabaseClient;
  let stranger: SupabaseClient;
  let memberId: string;
  let strangerId: string;
  let orgId: string;
  let messageId: string;
  const memberEmail = `learn-member-${randomUUID()}@test.zendori.dev`;
  const strangerEmail = `learn-stranger-${randomUUID()}@test.zendori.dev`;
  const password = `pw-${randomUUID()}`;

  beforeAll(async () => {
    admin = createClient(url!, serviceKey!, { auth: { persistSession: false } });
    const created = await Promise.all(
      [memberEmail, strangerEmail].map((email) =>
        admin.auth.admin.createUser({ email, password, email_confirm: true })
      )
    );
    memberId = created[0]!.data.user!.id;
    strangerId = created[1]!.data.user!.id;

    const { data: org } = await admin
      .from('organizations')
      .insert({ name: 'Learn Org', slug: `learn-org-${randomUUID().slice(0, 8)}` })
      .select('id')
      .single();
    orgId = org!.id as string;
    await admin.from('org_members').insert({ org_id: orgId, user_id: memberId, role: 'agent' });

    const { data: channel } = await admin
      .from('channels')
      .insert({ org_id: orgId, type: 'chat', name: 'Learn Chat', config: {} })
      .select('id')
      .single();
    const channelId = channel!.id as string;
    const { data: conversation } = await admin
      .from('conversations')
      .insert({ org_id: orgId, channel_id: channelId, mode: 'human', status: 'pending' })
      .select('id')
      .single();
    const conversationId = conversation!.id as string;
    const { data: message } = await admin
      .from('messages')
      .insert({
        org_id: orgId,
        conversation_id: conversationId,
        channel_id: channelId,
        direction: 'out',
        sender_type: 'agent',
        content: 'Die Lieferzeit betraegt 3 Tage.',
        content_type: 'text',
      })
      .select('id')
      .single();
    messageId = message!.id as string;

    member = createClient(url!, anonKey!, { auth: { persistSession: false } });
    stranger = createClient(url!, anonKey!, { auth: { persistSession: false } });
    expect(
      (await member.auth.signInWithPassword({ email: memberEmail, password })).error
    ).toBeNull();
    expect(
      (await stranger.auth.signInWithPassword({ email: strangerEmail, password })).error
    ).toBeNull();
  });

  afterAll(async () => {
    if (orgId) await admin.from('organizations').delete().eq('id', orgId);
    if (memberId) await admin.auth.admin.deleteUser(memberId);
    if (strangerId) await admin.auth.admin.deleteUser(strangerId);
  });

  it('member can create a candidate and read it back', async () => {
    const { error } = await member.from('learned_answers').insert({
      org_id: orgId,
      message_id: messageId,
      origin: 'handoff_resolution',
      status: 'candidate',
    });
    expect(error).toBeNull();

    const { data } = await member
      .from('learned_answers')
      .select('id, status')
      .eq('org_id', orgId);
    expect(data).toHaveLength(1);
  });

  it('stranger sees nothing and cannot update', async () => {
    const { data: visible } = await stranger
      .from('learned_answers')
      .select('id')
      .eq('org_id', orgId);
    expect(visible ?? []).toHaveLength(0);

    const { data: updated } = await stranger
      .from('learned_answers')
      .update({ status: 'rejected' })
      .eq('org_id', orgId)
      .select('id');
    expect(updated ?? []).toHaveLength(0);
  });

  it('stranger cannot insert into a foreign org', async () => {
    const { error } = await stranger.from('learned_answers').insert({
      org_id: orgId,
      message_id: messageId,
      origin: 'handoff_resolution',
      status: 'candidate',
    });
    expect(error).not.toBeNull(); // with-check policy rejects non-members
  });

  it('member can decide a distilled proposal (status transition + pair check)', async () => {
    // simulate the worker distillation via service role
    const { error: distillError } = await admin
      .from('learned_answers')
      .update({ status: 'proposed', question: 'Wie lange dauert die Lieferung?', answer: '3 Tage.' })
      .eq('org_id', orgId)
      .eq('status', 'candidate');
    expect(distillError).toBeNull();

    const { data: approved, error: approveError } = await member
      .from('learned_answers')
      .update({ status: 'approved', decided_by: memberId, decided_at: new Date().toISOString() })
      .eq('org_id', orgId)
      .eq('status', 'proposed')
      .select('id');
    expect(approveError).toBeNull();
    expect(approved).toHaveLength(1);
  });

  it('a proposed row without a pair is rejected by the check constraint', async () => {
    const { error } = await admin.from('learned_answers').insert({
      org_id: orgId,
      message_id: randomUUID(), // will fail FK anyway if reached; constraint fires first on status
      origin: 'draft_correction',
      status: 'proposed',
    });
    expect(error).not.toBeNull(); // learned_answers_pair_present (or FK) rejects
  });
});

describe.skipIf(!enabled)('RLS: billing (0021)', () => {
  let admin: SupabaseClient;
  let owner: SupabaseClient;
  let ownerId: string;
  let orgId: string;
  const ownerEmail = `billing-owner-${randomUUID()}@test.zendori.dev`;
  const password = `pw-${randomUUID()}`;

  beforeAll(async () => {
    admin = createClient(url!, serviceKey!, { auth: { persistSession: false } });
    const created = await admin.auth.admin.createUser({
      email: ownerEmail,
      password,
      email_confirm: true,
    });
    ownerId = created.data.user!.id;

    const { data: org } = await admin
      .from('organizations')
      .insert({ name: 'Billing Org', slug: `billing-org-${randomUUID().slice(0, 8)}` })
      .select('id')
      .single();
    orgId = org!.id as string;
    await admin.from('org_members').insert({ org_id: orgId, user_id: ownerId, role: 'owner' });

    owner = createClient(url!, anonKey!, { auth: { persistSession: false } });
    expect((await owner.auth.signInWithPassword({ email: ownerEmail, password })).error).toBeNull();
  });

  afterAll(async () => {
    if (orgId) await admin.from('organizations').delete().eq('id', orgId);
    if (ownerId) await admin.auth.admin.deleteUser(ownerId);
  });

  it('service role can record a usage_event; a member cannot read it', async () => {
    const { error: insertError } = await admin.from('usage_events').insert({
      org_id: orgId,
      category: 'voice_minutes',
      provider: 'xai',
      quantity: 2.5,
      unit: 'minutes',
      cost_usd: 0.875,
      dedup_key: `voice:${randomUUID()}`,
    });
    expect(insertError).toBeNull();

    // No member/authenticated SELECT policy → the owner sees nothing (cost hidden).
    const { data } = await owner.from('usage_events').select('id').eq('org_id', orgId);
    expect(data ?? []).toHaveLength(0);
  });

  it('dedup_key blocks a double-count on retry', async () => {
    const key = `voice:${randomUUID()}`;
    const row = {
      org_id: orgId,
      category: 'voice_minutes',
      provider: 'xai',
      quantity: 1,
      unit: 'minutes',
      cost_usd: 0.35,
      dedup_key: key,
    };
    expect((await admin.from('usage_events').insert(row)).error).toBeNull();
    const { error } = await admin.from('usage_events').insert(row);
    expect(error).not.toBeNull(); // unique(dedup_key) rejects the retry
  });

  it('members cannot read billing_settings (markup stays hidden)', async () => {
    const { data } = await owner.from('billing_settings').select('markup_factor');
    expect(data ?? []).toHaveLength(0);
  });

  it('members cannot execute billing_org_rollup', async () => {
    const { error } = await owner.rpc('billing_org_rollup', {
      p_org_id: orgId,
      p_from: '2026-01-01T00:00:00Z',
      p_to: '2026-02-01T00:00:00Z',
    });
    expect(error).not.toBeNull(); // execute revoked from authenticated
  });

  it('service role rollup returns a row per category', async () => {
    const { data, error } = await admin.rpc('billing_org_rollup', {
      p_org_id: orgId,
      p_from: '2000-01-01T00:00:00Z',
      p_to: '2100-01-01T00:00:00Z',
    });
    expect(error).toBeNull();
    const categories = ((data ?? []) as { category: string }[]).map((r) => r.category);
    expect(categories).toContain('ai');
    expect(categories).toContain('voice');
    expect(categories).toContain('whatsapp_count');
  });
});

describe.skipIf(!enabled)('RLS: pricing & packages (0022)', () => {
  let admin: SupabaseClient;
  let owner: SupabaseClient;
  let ownerId: string;
  let orgId: string;
  const ownerEmail = `pricing-owner-${randomUUID()}@test.zendori.dev`;
  const password = `pw-${randomUUID()}`;

  beforeAll(async () => {
    admin = createClient(url!, serviceKey!, { auth: { persistSession: false } });
    const created = await admin.auth.admin.createUser({
      email: ownerEmail,
      password,
      email_confirm: true,
    });
    ownerId = created.data.user!.id;

    const { data: org } = await admin
      .from('organizations')
      .insert({ name: 'Pricing Org', slug: `pricing-org-${randomUUID().slice(0, 8)}` })
      .select('id')
      .single();
    orgId = org!.id as string;
    await admin.from('org_members').insert({ org_id: orgId, user_id: ownerId, role: 'owner' });

    owner = createClient(url!, anonKey!, { auth: { persistSession: false } });
    expect((await owner.auth.signInWithPassword({ email: ownerEmail, password })).error).toBeNull();
  });

  afterAll(async () => {
    if (orgId) await admin.from('organizations').delete().eq('id', orgId);
    if (ownerId) await admin.auth.admin.deleteUser(ownerId);
  });

  it('a default price tier is seeded and readable only by the service role', async () => {
    const { data: adminData } = await admin
      .from('price_tiers')
      .select('id, name')
      .eq('is_default', true);
    expect((adminData ?? []).length).toBeGreaterThanOrEqual(1);

    const { data: memberData } = await owner.from('price_tiers').select('id');
    expect(memberData ?? []).toHaveLength(0); // no member policy → nothing visible
  });

  it('packages and subscriptions are service-role only', async () => {
    const { data: pkgData } = await owner.from('packages').select('id');
    expect(pkgData ?? []).toHaveLength(0);

    // service role can create a subscription for the org
    const { error } = await admin
      .from('org_subscriptions')
      .insert({ org_id: orgId, billing_interval: 'monthly' });
    expect(error).toBeNull();

    // the owner cannot read it
    const { data: subData } = await owner.from('org_subscriptions').select('id').eq('org_id', orgId);
    expect(subData ?? []).toHaveLength(0);
  });

  it('one subscription per org (unique org_id)', async () => {
    const { error } = await admin
      .from('org_subscriptions')
      .insert({ org_id: orgId, billing_interval: 'yearly' });
    expect(error).not.toBeNull(); // unique(org_id) rejects the second
  });
});

describe.skipIf(!enabled)('RLS: team roles & permissions (0024)', () => {
  let admin: SupabaseClient;
  let ownerClient: SupabaseClient;
  let adminClient: SupabaseClient;
  let ownerId: string;
  let adminUserId: string;
  let orgId: string;
  const ownerEmail = `team-owner-${randomUUID()}@test.zendori.dev`;
  const adminEmail = `team-admin-${randomUUID()}@test.zendori.dev`;
  const password = `pw-${randomUUID()}`;

  beforeAll(async () => {
    admin = createClient(url!, serviceKey!, { auth: { persistSession: false } });
    const created = await Promise.all(
      [ownerEmail, adminEmail].map((email) =>
        admin.auth.admin.createUser({ email, password, email_confirm: true })
      )
    );
    ownerId = created[0]!.data.user!.id;
    adminUserId = created[1]!.data.user!.id;

    const { data: org } = await admin
      .from('organizations')
      .insert({ name: 'Team Org', slug: `team-org-${randomUUID().slice(0, 8)}` })
      .select('id')
      .single();
    orgId = org!.id as string;
    await admin.from('org_members').insert([
      { org_id: orgId, user_id: ownerId, role: 'owner' },
      {
        org_id: orgId,
        user_id: adminUserId,
        role: 'admin',
        permissions: { areas: {}, channelIds: null },
      },
    ]);

    ownerClient = createClient(url!, anonKey!, { auth: { persistSession: false } });
    adminClient = createClient(url!, anonKey!, { auth: { persistSession: false } });
    expect(
      (await ownerClient.auth.signInWithPassword({ email: ownerEmail, password })).error
    ).toBeNull();
    expect(
      (await adminClient.auth.signInWithPassword({ email: adminEmail, password })).error
    ).toBeNull();
  });

  afterAll(async () => {
    if (orgId) await admin.from('organizations').delete().eq('id', orgId);
    if (ownerId) await admin.auth.admin.deleteUser(ownerId);
    if (adminUserId) await admin.auth.admin.deleteUser(adminUserId);
  });

  it('admin role is owner-equivalent for owner-gated writes (agents)', async () => {
    const { error } = await adminClient
      .from('agents')
      .insert({ org_id: orgId, name: 'Admin Agent', kind: 'text', mode: 'draft_only' });
    expect(error).toBeNull();
  });

  it('admin cannot promote themselves to owner (escalation guard)', async () => {
    const { data } = await adminClient
      .from('org_members')
      .update({ role: 'owner' })
      .eq('org_id', orgId)
      .eq('user_id', adminUserId)
      .select('role');
    // the BEFORE trigger raises → the update errors or affects no rows
    const { data: check } = await admin
      .from('org_members')
      .select('role')
      .eq('org_id', orgId)
      .eq('user_id', adminUserId)
      .single();
    expect((check as { role: string }).role).toBe('admin');
    expect((data ?? []).every((r) => (r as { role: string }).role !== 'owner')).toBe(true);
  });

  it('admin cannot delete the owner membership', async () => {
    await adminClient
      .from('org_members')
      .delete()
      .eq('org_id', orgId)
      .eq('user_id', ownerId);
    const { data: check } = await admin
      .from('org_members')
      .select('role')
      .eq('org_id', orgId)
      .eq('user_id', ownerId)
      .maybeSingle();
    expect(check).not.toBeNull(); // owner row survived
  });

  it('admin cannot delete the organization (true-owner only)', async () => {
    await adminClient.from('organizations').delete().eq('id', orgId);
    const { data: still } = await admin
      .from('organizations')
      .select('id')
      .eq('id', orgId)
      .maybeSingle();
    expect(still).not.toBeNull();
  });

  it('org creation still bootstraps the creator as owner (guard exemption)', async () => {
    const slug = `team-boot-${randomUUID().slice(0, 8)}`;
    const { error } = await adminClient.from('organizations').insert({ name: 'Boot Org', slug });
    expect(error).toBeNull();
    const { data: bootOrg } = await admin
      .from('organizations')
      .select('id')
      .eq('slug', slug)
      .single();
    const { data: membership } = await admin
      .from('org_members')
      .select('role')
      .eq('org_id', bootOrg!.id as string)
      .eq('user_id', adminUserId)
      .single();
    expect((membership as { role: string }).role).toBe('owner');
    await admin.from('organizations').delete().eq('id', bootOrg!.id as string);
  });

  it('members can read their own permissions column', async () => {
    const { data, error } = await adminClient
      .from('org_members')
      .select('permissions')
      .eq('org_id', orgId)
      .eq('user_id', adminUserId)
      .single();
    expect(error).toBeNull();
    expect(data).not.toBeNull();
  });
});

describe.skipIf(!enabled)('RLS: knowledge-source release flag (0025)', () => {
  let admin: SupabaseClient;
  let ownerClient: SupabaseClient;
  let agentClient: SupabaseClient;
  let ownerId: string;
  let agentId: string;
  let orgId: string;
  let kbId: string;
  let fileSourceId: string;
  let textSourceId: string;
  const ownerEmail = `kbshare-owner-${randomUUID()}@test.zendori.dev`;
  const agentEmail = `kbshare-agent-${randomUUID()}@test.zendori.dev`;
  const password = `pw-${randomUUID()}`;

  beforeAll(async () => {
    admin = createClient(url!, serviceKey!, { auth: { persistSession: false } });
    const created = await Promise.all(
      [ownerEmail, agentEmail].map((email) =>
        admin.auth.admin.createUser({ email, password, email_confirm: true })
      )
    );
    ownerId = created[0]!.data.user!.id;
    agentId = created[1]!.data.user!.id;

    const { data: org } = await admin
      .from('organizations')
      .insert({ name: 'KB Share Org', slug: `kbshare-${randomUUID().slice(0, 8)}` })
      .select('id')
      .single();
    orgId = org!.id as string;
    await admin.from('org_members').insert([
      { org_id: orgId, user_id: ownerId, role: 'owner' },
      { org_id: orgId, user_id: agentId, role: 'agent' },
    ]);

    const { data: kb } = await admin
      .from('knowledge_bases')
      .insert({ org_id: orgId, name: 'Handbuch' })
      .select('id')
      .single();
    kbId = kb!.id as string;

    const { data: sources } = await admin
      .from('kb_sources')
      .insert([
        { org_id: orgId, knowledge_base_id: kbId, type: 'file', uri: 'geraet.png', status: 'indexed' },
        { org_id: orgId, knowledge_base_id: kbId, type: 'text', uri: 'text', status: 'indexed' },
      ])
      .select('id, type');
    const rows = (sources ?? []) as { id: string; type: string }[];
    fileSourceId = rows.find((r) => r.type === 'file')!.id;
    textSourceId = rows.find((r) => r.type === 'text')!.id;

    ownerClient = createClient(url!, anonKey!, { auth: { persistSession: false } });
    agentClient = createClient(url!, anonKey!, { auth: { persistSession: false } });
    expect(
      (await ownerClient.auth.signInWithPassword({ email: ownerEmail, password })).error
    ).toBeNull();
    expect(
      (await agentClient.auth.signInWithPassword({ email: agentEmail, password })).error
    ).toBeNull();
  });

  afterAll(async () => {
    if (orgId) await admin.from('organizations').delete().eq('id', orgId);
    if (ownerId) await admin.auth.admin.deleteUser(ownerId);
    if (agentId) await admin.auth.admin.deleteUser(agentId);
  });

  it('defaults to not released, so nothing leaves the org by accident', async () => {
    const { data } = await admin
      .from('kb_sources')
      .select('is_shareable')
      .eq('id', fileSourceId)
      .single();
    expect((data as { is_shareable: boolean }).is_shareable).toBe(false);
  });

  // The core security property: kb_sources rows are member-writable, so without
  // the 0025 guard any Mitarbeiter could mark an internal document sendable.
  it('a Mitarbeiter cannot release a file for sending', async () => {
    const { error } = await agentClient
      .from('kb_sources')
      .update({ is_shareable: true })
      .eq('id', fileSourceId);
    expect(error).not.toBeNull();

    const { data } = await admin
      .from('kb_sources')
      .select('is_shareable')
      .eq('id', fileSourceId)
      .single();
    expect((data as { is_shareable: boolean }).is_shareable).toBe(false);
  });

  it('a Mitarbeiter can still edit the source otherwise (only the flag is gated)', async () => {
    const { error } = await agentClient
      .from('kb_sources')
      .update({ status: 'pending' })
      .eq('id', fileSourceId);
    expect(error).toBeNull();
    await admin.from('kb_sources').update({ status: 'indexed' }).eq('id', fileSourceId);
  });

  it('the owner can release and withdraw', async () => {
    const { error: onError } = await ownerClient
      .from('kb_sources')
      .update({ is_shareable: true })
      .eq('id', fileSourceId);
    expect(onError).toBeNull();
    const { data: on } = await admin
      .from('kb_sources')
      .select('is_shareable')
      .eq('id', fileSourceId)
      .single();
    expect((on as { is_shareable: boolean }).is_shareable).toBe(true);

    const { error: offError } = await ownerClient
      .from('kb_sources')
      .update({ is_shareable: false })
      .eq('id', fileSourceId);
    expect(offError).toBeNull();
  });

  // url/text sources have no bytes to send — the CHECK keeps the flag meaningful.
  it('a non-file source can never be released, not even by the owner', async () => {
    const { error } = await ownerClient
      .from('kb_sources')
      .update({ is_shareable: true })
      .eq('id', textSourceId);
    expect(error).not.toBeNull();
  });

  it('the service role (worker) may update a source without tripping the guard', async () => {
    const { error } = await admin
      .from('kb_sources')
      .update({ status: 'pending' })
      .eq('id', fileSourceId);
    expect(error).toBeNull();
    await admin.from('kb_sources').update({ status: 'indexed' }).eq('id', fileSourceId);
  });

  // Control for the write test above: the Mitarbeiter is a full member and CAN
  // read the row — proving the failed release was the guard, not RLS filtering
  // the row away (which would make the test pass for the wrong reason).
  it('the Mitarbeiter can read the source it may not release', async () => {
    const { data } = await agentClient
      .from('kb_sources')
      .select('id, is_shareable')
      .eq('id', fileSourceId);
    expect((data ?? []).length).toBe(1);
  });
});

describe.skipIf(!enabled)('RLS: tickets (0030)', () => {
  let admin: SupabaseClient;
  let owner: SupabaseClient;
  let stranger: SupabaseClient;
  let ownerId: string;
  let strangerId: string;
  let orgId: string;
  let channelId: string;
  let conversationId: string;
  const ownerEmail = `ticket-owner-${randomUUID()}@test.zendori.dev`;
  const strangerEmail = `ticket-stranger-${randomUUID()}@test.zendori.dev`;
  const password = `pw-${randomUUID()}`;

  beforeAll(async () => {
    admin = createClient(url!, serviceKey!, { auth: { persistSession: false } });
    const created = await Promise.all(
      [ownerEmail, strangerEmail].map((email) =>
        admin.auth.admin.createUser({ email, password, email_confirm: true })
      )
    );
    ownerId = created[0]!.data.user!.id;
    strangerId = created[1]!.data.user!.id;
    owner = createClient(url!, anonKey!, { auth: { persistSession: false } });
    stranger = createClient(url!, anonKey!, { auth: { persistSession: false } });
    await owner.auth.signInWithPassword({ email: ownerEmail, password });
    await stranger.auth.signInWithPassword({ email: strangerEmail, password });

    const slug = `tickets-${randomUUID().slice(0, 8)}`;
    await owner.from('organizations').insert({ name: 'Tickets Org', slug });
    const { data: org } = await owner.from('organizations').select('id').eq('slug', slug).single();
    orgId = org!.id;
    const { data: channel } = await admin
      .from('channels')
      .insert({ org_id: orgId, type: 'chat', name: 'Chat', config: {} })
      .select('id')
      .single();
    channelId = channel!.id;
    const { data: conv } = await admin
      .from('conversations')
      .insert({ org_id: orgId, channel_id: channelId, subject: 'Anruf von +49', status: 'open', mode: 'bot' })
      .select('id')
      .single();
    conversationId = conv!.id;
  });

  afterAll(async () => {
    if (orgId) await admin.from('organizations').delete().eq('id', orgId);
    if (ownerId) await admin.auth.admin.deleteUser(ownerId);
    if (strangerId) await admin.auth.admin.deleteUser(strangerId);
  });

  it('a member insert gets number 1 and the default display id from the trigger', async () => {
    const { data, error } = await owner
      .from('tickets')
      .insert({ org_id: orgId, conversation_id: conversationId, origin: 'manual', subject: 'Erstes' })
      .select('id, number, display_id, channel_id, status, created_by')
      .single();
    expect(error).toBeNull();
    expect(Number(data!.number)).toBe(1);
    expect(data!.display_id).toBe('#1');
    // channel snapshot came from the conversation
    expect(data!.channel_id).toBe(channelId);
    expect(data!.status).toBe('open');
    // the created event is trigger-written
    const { data: events } = await owner.from('ticket_events').select('kind').eq('ticket_id', data!.id);
    expect(events!.map((e) => e.kind)).toEqual(['created']);
  });

  it('a second OPEN ticket for the same conversation is allowed (attach rule v2, 0031) and numbered 2', async () => {
    const { data, error } = await owner
      .from('tickets')
      .insert({ org_id: orgId, conversation_id: conversationId, origin: 'handoff' })
      .select('number')
      .single();
    expect(error).toBeNull();
    expect(Number(data!.number)).toBe(2);
    // resolve it again so the remaining cases see a single open ticket
    await admin.from('tickets').update({ status: 'resolved' }).eq('org_id', orgId).eq('number', 2);
  });

  it('agents.escalation_target only accepts human|ticket (0031)', async () => {
    const { data: agent } = await admin
      .from('agents')
      .insert({ org_id: orgId, name: 'A', mode: 'autopilot', kind: 'text', escalation_target: 'ticket' })
      .select('id, escalation_target')
      .single();
    expect(agent!.escalation_target).toBe('ticket');
    const { error } = await admin
      .from('agents')
      .update({ escalation_target: 'nowhere' })
      .eq('id', agent!.id);
    expect(error?.code).toBe('23514');
  });

  it('members cannot supply a number, change identity columns, or touch hubspot state', async () => {
    const { error: numberError } = await owner
      .from('tickets')
      .insert({ org_id: orgId, conversation_id: conversationId, origin: 'manual', number: 999 });
    expect(numberError).not.toBeNull();
    const { data: first } = await owner.from('tickets').select('id').eq('org_id', orgId).single();
    const { error: idError } = await owner
      .from('tickets')
      .update({ display_id: 'X-1' })
      .eq('id', first!.id);
    expect(idError).not.toBeNull();
    const { error: hubspotError } = await owner
      .from('tickets')
      .update({ hubspot_ticket_id: '42' })
      .eq('id', first!.id);
    expect(hubspotError).not.toBeNull();
  });

  it('status/assignee are member-writable; resolved_at and events follow', async () => {
    const { data: first } = await owner.from('tickets').select('id').eq('org_id', orgId).single();
    const { error } = await owner
      .from('tickets')
      .update({ status: 'resolved', assignee_id: ownerId })
      .eq('id', first!.id);
    expect(error).toBeNull();
    const { data: row } = await owner
      .from('tickets')
      .select('resolved_at')
      .eq('id', first!.id)
      .single();
    expect(row!.resolved_at).not.toBeNull();
    const { data: events } = await owner
      .from('ticket_events')
      .select('kind')
      .eq('ticket_id', first!.id)
      .order('created_at');
    expect(events!.map((e) => e.kind)).toEqual(['created', 'status_changed', 'assigned']);
  });

  it('after resolve a new ticket opens with number 2 and the configured format (SQL = TS render)', async () => {
    const { error: settingsError } = await owner
      .from('org_settings')
      .update({ ticket_id_format: 'ZD-{YYYY}-{NNNN}' })
      .eq('org_id', orgId);
    expect(settingsError).toBeNull();
    const { data, error } = await owner
      .from('tickets')
      .insert({ org_id: orgId, conversation_id: conversationId, origin: 'form' })
      .select('number, display_id, opened_at')
      .single();
    expect(error).toBeNull();
    expect(Number(data!.number)).toBe(3);
    expect(data!.display_id).toBe(formatTicketId('ZD-{YYYY}-{NNNN}', 3, new Date(data!.opened_at)));
  });

  it('strangers see nothing, cannot insert, and cannot allocate numbers for the org', async () => {
    const { data } = await stranger.from('tickets').select('id').eq('org_id', orgId);
    expect(data).toEqual([]);
    const { error } = await stranger
      .from('tickets')
      .insert({ org_id: orgId, conversation_id: conversationId, origin: 'manual' });
    expect(error).not.toBeNull();
    const { error: rpcError } = await stranger.rpc('allocate_ticket_number', { p_org_id: orgId });
    expect(rpcError).not.toBeNull();
  });

  it('the counter is readable but not writable by members', async () => {
    const { data } = await owner.from('ticket_counters').select('last_number').eq('org_id', orgId).single();
    expect(Number(data!.last_number)).toBe(3);
    const { data: updated } = await owner
      .from('ticket_counters')
      .update({ last_number: 100 })
      .eq('org_id', orgId)
      .select('org_id');
    expect(updated ?? []).toHaveLength(0);
  });

  it('deleting the conversation cascades to its tickets and events', async () => {
    await admin.from('conversations').delete().eq('id', conversationId);
    const { data } = await admin.from('tickets').select('id').eq('org_id', orgId);
    expect(data).toEqual([]);
  });
});

describe.skipIf(enabled)('RLS (skipped)', () => {
  it('is skipped without ZENDORI_TEST_SUPABASE_* env vars', () => {
    expect(enabled).toBe(false);
  });
});

describe.skipIf(!enabled)('RLS: demo_calls (0032) — service role only', () => {
  let admin: SupabaseClient;
  let user: SupabaseClient;
  let anon: SupabaseClient;
  let userId: string;
  let demoId: string;
  const email = `demo-${randomUUID()}@test.zendori.dev`;
  const password = `pw-${randomUUID()}`;

  beforeAll(async () => {
    admin = createClient(url!, serviceKey!, { auth: { persistSession: false } });
    const created = await admin.auth.admin.createUser({ email, password, email_confirm: true });
    userId = created.data.user!.id;
    user = createClient(url!, anonKey!, { auth: { persistSession: false } });
    anon = createClient(url!, anonKey!, { auth: { persistSession: false } });
    expect((await user.auth.signInWithPassword({ email, password })).error).toBeNull();

    // service role (web routes / worker) writes leads
    const { data, error } = await admin
      .from('demo_calls')
      .insert({
        source: 'admin',
        company_name: 'RLS GmbH',
        contact_name: 'Test',
        phone_e164: '+491701234567',
        status: 'queued',
      })
      .select('id')
      .single();
    expect(error).toBeNull();
    demoId = (data as { id: string }).id;
  });

  afterAll(async () => {
    if (demoId) await admin.from('demo_calls').delete().eq('id', demoId);
    if (userId) await admin.auth.admin.deleteUser(userId);
  });

  it('authenticated users and anon read nothing', async () => {
    const { data: asUser } = await user.from('demo_calls').select('id');
    expect(asUser ?? []).toHaveLength(0);
    const { data: asAnon } = await anon.from('demo_calls').select('id');
    expect(asAnon ?? []).toHaveLength(0);
  });

  it('clients cannot insert, update or delete', async () => {
    const lead = {
      source: 'admin',
      company_name: 'Hack',
      contact_name: 'x',
      phone_e164: '+491701234567',
      status: 'queued',
    };
    expect((await user.from('demo_calls').insert(lead)).error).not.toBeNull();
    expect((await anon.from('demo_calls').insert(lead)).error).not.toBeNull();
    await user.from('demo_calls').update({ status: 'failed' }).eq('id', demoId);
    await user.from('demo_calls').delete().eq('id', demoId);
    const { data } = await admin.from('demo_calls').select('status').eq('id', demoId).single();
    expect((data as { status: string }).status).toBe('queued');
  });

  it('a public lead without consent or e-mail is rejected by the check constraint', async () => {
    const { error } = await admin.from('demo_calls').insert({
      source: 'public',
      company_name: 'No Consent',
      contact_name: 'x',
      phone_e164: '+491701234567',
      status: 'awaiting_confirmation',
    });
    expect(error).not.toBeNull();
  });
});

describe.skipIf(!enabled)('RLS: contact_requests (0034) — service role only', () => {
  let admin: SupabaseClient;
  let user: SupabaseClient;
  let anon: SupabaseClient;
  let userId: string;
  let requestId: string;
  const clientRequestId = randomUUID();
  const email = `contact-${randomUUID()}@test.zendori.dev`;
  const password = `pw-${randomUUID()}`;
  const request = {
    name: 'RLS Test',
    email: 'rls@test.zendori.dev',
    message: 'Nachricht aus dem RLS-Test.',
    consent_at: new Date().toISOString(),
    consent_version: 'test',
  };

  beforeAll(async () => {
    admin = createClient(url!, serviceKey!, { auth: { persistSession: false } });
    const created = await admin.auth.admin.createUser({ email, password, email_confirm: true });
    userId = created.data.user!.id;
    user = createClient(url!, anonKey!, { auth: { persistSession: false } });
    anon = createClient(url!, anonKey!, { auth: { persistSession: false } });
    expect((await user.auth.signInWithPassword({ email, password })).error).toBeNull();

    // the public route (service role) stores requests
    const { data, error } = await admin
      .from('contact_requests')
      .insert({ ...request, client_request_id: clientRequestId })
      .select('id, status, topic')
      .single();
    expect(error).toBeNull();
    const row = data as { id: string; status: string; topic: string };
    requestId = row.id;
    expect(row.status).toBe('new');
    expect(row.topic).toBe('general');
  });

  afterAll(async () => {
    if (requestId) await admin.from('contact_requests').delete().eq('id', requestId);
    if (userId) await admin.auth.admin.deleteUser(userId);
  });

  it('authenticated users and anon read nothing', async () => {
    const { data: asUser } = await user.from('contact_requests').select('id');
    expect(asUser ?? []).toHaveLength(0);
    const { data: asAnon } = await anon.from('contact_requests').select('id');
    expect(asAnon ?? []).toHaveLength(0);
  });

  it('clients cannot insert, update or delete', async () => {
    const forged = { ...request, client_request_id: randomUUID() };
    expect((await user.from('contact_requests').insert(forged)).error).not.toBeNull();
    expect((await anon.from('contact_requests').insert(forged)).error).not.toBeNull();
    await user.from('contact_requests').update({ status: 'done' }).eq('id', requestId);
    await anon.from('contact_requests').delete().eq('id', requestId);
    const { data } = await admin.from('contact_requests').select('status').eq('id', requestId).single();
    expect((data as { status: string }).status).toBe('new');
  });

  it('a retried submit (same client_request_id) cannot create a second row', async () => {
    const { error } = await admin
      .from('contact_requests')
      .insert({ ...request, client_request_id: clientRequestId });
    expect(error?.code).toBe('23505');
  });

  it('rejects an unknown status and an empty message', async () => {
    const bad = await admin.from('contact_requests').update({ status: 'archived' }).eq('id', requestId);
    expect(bad.error).not.toBeNull();
    const empty = await admin
      .from('contact_requests')
      .insert({ ...request, message: '', client_request_id: randomUUID() });
    expect(empty.error).not.toBeNull();
  });
});

describe.skipIf(!enabled)('RLS: API-Integration (0035–0037)', () => {
  let admin: SupabaseClient;
  let owner: SupabaseClient;
  let member: SupabaseClient;
  let stranger: SupabaseClient;
  let ownerId: string;
  let memberId: string;
  let strangerId: string;
  let orgId: string;
  let channelId: string;
  let conversationId: string;
  let contactId: string;
  let connectionId: string;
  let secondConnectionId: string;
  let actionId: string;
  let ticketId: string;
  const emails = ['owner', 'member', 'stranger'].map(
    (role) => `api-${role}-${randomUUID()}@test.zendori.dev`
  );
  const password = `pw-${randomUUID()}`;

  const countEvents = async (filter: Record<string, string>): Promise<number> => {
    let query = admin.from('integration_events').select('id').eq('org_id', orgId);
    for (const [column, value] of Object.entries(filter)) query = query.eq(column, value);
    const { data } = await query;
    return (data ?? []).length;
  };

  beforeAll(async () => {
    admin = createClient(url!, serviceKey!, { auth: { persistSession: false } });
    const created = await Promise.all(
      emails.map((email) => admin.auth.admin.createUser({ email, password, email_confirm: true }))
    );
    [ownerId, memberId, strangerId] = created.map((res) => res.data.user!.id) as [
      string,
      string,
      string,
    ];
    [owner, member, stranger] = await Promise.all(
      emails.map(async (email) => {
        const client = createClient(url!, anonKey!, { auth: { persistSession: false } });
        await client.auth.signInWithPassword({ email, password });
        return client;
      })
    ) as [SupabaseClient, SupabaseClient, SupabaseClient];

    const slug = `api-${randomUUID().slice(0, 8)}`;
    await owner.from('organizations').insert({ name: 'API Org', slug });
    const { data: org } = await owner.from('organizations').select('id').eq('slug', slug).single();
    orgId = org!.id as string;
    await admin.from('org_members').insert({ org_id: orgId, user_id: memberId, role: 'agent' });

    const { data: channel } = await admin
      .from('channels')
      .insert({ org_id: orgId, type: 'chat', name: 'Chat', config: {} })
      .select('id')
      .single();
    channelId = channel!.id as string;
    const { data: contact } = await admin
      .from('contacts')
      .insert({ org_id: orgId, name: 'Kai', email: `kai-${randomUUID()}@example.com` })
      .select('id')
      .single();
    contactId = contact!.id as string;
    const { data: conv } = await admin
      .from('conversations')
      .insert({ org_id: orgId, channel_id: channelId, contact_id: contactId, subject: 'API', status: 'open', mode: 'bot' })
      .select('id')
      .single();
    conversationId = conv!.id as string;
  });

  afterAll(async () => {
    if (orgId) await admin.from('organizations').delete().eq('id', orgId);
    for (const id of [ownerId, memberId, strangerId]) {
      if (id) await admin.auth.admin.deleteUser(id);
    }
  });

  it('only owners/admins create and read connections', async () => {
    const { data, error } = await owner
      .from('api_connections')
      .insert({
        org_id: orgId,
        name: 'ERP',
        base_url: 'https://erp.example.com',
        event_url: 'https://erp.example.com/hook',
        event_types: ['ticket.created', 'ticket.updated', 'conversation.updated', 'contact.updated'],
      })
      .select('id')
      .single();
    expect(error).toBeNull();
    connectionId = data!.id as string;

    expect((await member.from('api_connections').select('id')).data).toEqual([]);
    expect((await stranger.from('api_connections').select('id')).data).toEqual([]);
    const denied = await member
      .from('api_connections')
      .insert({ org_id: orgId, name: 'Heimlich', base_url: 'https://evil.example.com' });
    expect(denied.error).not.toBeNull();
  });

  it('members read actions but only owners define and link them', async () => {
    const { data, error } = await owner
      .from('data_actions')
      .insert({
        org_id: orgId,
        connection_id: connectionId,
        name: 'bestellstatus',
        label: 'Bestellstatus',
        description: 'Liefert den Status einer Bestellung.',
        kind: 'read',
        method: 'GET',
        path: '/orders',
      })
      .select('id')
      .single();
    expect(error).toBeNull();
    actionId = data!.id as string;

    expect((await member.from('data_actions').select('id')).data).toHaveLength(1);
    expect((await stranger.from('data_actions').select('id')).data).toEqual([]);
    const memberUpdate = await member
      .from('data_actions')
      .update({ path: '/admin' })
      .eq('id', actionId)
      .select('id');
    expect(memberUpdate.data ?? []).toEqual([]);

    // a built-in tool name can never be shadowed
    const reserved = await owner.from('data_actions').insert({
      org_id: orgId,
      connection_id: connectionId,
      name: 'kb_search',
      label: 'Fake',
      description: 'Überschreibt ein eingebautes Werkzeug.',
      kind: 'read',
      method: 'GET',
      path: '/x',
    });
    expect(reserved.error).not.toBeNull();

    const { data: agent } = await owner
      .from('agents')
      .insert({ org_id: orgId, name: 'Chat-Agent' })
      .select('id')
      .single();
    const link = { org_id: orgId, agent_id: agent!.id, data_action_id: actionId };
    expect((await member.from('agent_data_actions').insert(link)).error).not.toBeNull();
    expect((await owner.from('agent_data_actions').insert(link)).error).toBeNull();
    expect((await member.from('agent_data_actions').select('agent_id')).data).toHaveLength(1);
  });

  it('runs are written only by the worker and the two functions', async () => {
    const direct = await member.from('action_runs').insert({
      org_id: orgId,
      data_action_id: actionId,
      trigger: 'agent',
      state: 'queued',
    });
    expect(direct.error).not.toBeNull();

    // test run: owner/admin only
    expect((await member.rpc('request_action_test', { p_action_id: actionId, p_args: {} })).error).not.toBeNull();
    expect((await stranger.rpc('request_action_test', { p_action_id: actionId, p_args: {} })).error).not.toBeNull();
    const test = await owner.rpc('request_action_test', { p_action_id: actionId, p_args: { order_id: '1' } });
    expect(test.error).toBeNull();
    const { data: testRun } = await admin.from('action_runs').select('trigger, state, requested_by').eq('id', test.data).single();
    expect(testRun).toEqual({ trigger: 'test', state: 'queued', requested_by: ownerId });
  });

  it('a run waiting for confirmation is decided exactly once, by a member of the org', async () => {
    const { data: run } = await admin
      .from('action_runs')
      .insert({
        org_id: orgId,
        data_action_id: actionId,
        conversation_id: conversationId,
        trigger: 'agent',
        state: 'pending_approval',
        args: { day: '2026-12-01' },
      })
      .select('id')
      .single();
    const runId = run!.id as string;

    expect((await stranger.rpc('decide_action_run', { p_run_id: runId, p_approve: true })).error).not.toBeNull();
    // a member cannot flip the state directly
    await member.from('action_runs').update({ state: 'succeeded' }).eq('id', runId);
    expect((await admin.from('action_runs').select('state').eq('id', runId).single()).data!.state).toBe('pending_approval');

    expect((await member.rpc('decide_action_run', { p_run_id: runId, p_approve: true })).data).toBe('queued');
    expect((await member.rpc('decide_action_run', { p_run_id: runId, p_approve: false })).data).toBeNull();
    const { data: decided } = await admin.from('action_runs').select('state, decided_by').eq('id', runId).single();
    expect(decided).toEqual({ state: 'queued', decided_by: memberId });
    expect((await member.from('action_runs').select('id').eq('id', runId)).data).toHaveLength(1);
    expect((await stranger.from('action_runs').select('id').eq('id', runId)).data).toEqual([]);
  });

  it("tickets accept the new origin 'action'", async () => {
    const { data, error } = await admin
      .from('tickets')
      .insert({ org_id: orgId, conversation_id: conversationId, origin: 'action', subject: 'Termin' })
      .select('id')
      .single();
    expect(error).toBeNull();
    ticketId = data!.id as string;
  });

  it('ticket, conversation and contact changes fill the outbox — hot-path updates do not', async () => {
    expect(await countEvents({ event_type: 'ticket.created', entity_id: ticketId })).toBe(1);

    await admin.from('tickets').update({ status: 'waiting' }).eq('id', ticketId);
    const { data: updated } = await admin
      .from('integration_events')
      .select('details')
      .eq('entity_id', ticketId)
      .eq('event_type', 'ticket.updated');
    expect(updated).toHaveLength(1);
    expect(updated![0]!.details).toEqual({ changed: ['status'], status_from: 'open', status_to: 'waiting' });

    await admin.from('conversations').update({ last_message_at: new Date().toISOString() }).eq('id', conversationId);
    expect(await countEvents({ entity_type: 'conversation' })).toBe(0);
    await admin.from('conversations').update({ status: 'pending' }).eq('id', conversationId);
    expect(await countEvents({ event_type: 'conversation.updated' })).toBe(1);

    await admin.from('contacts').update({ phone: '+4915112345678' }).eq('id', contactId);
    await admin.from('contacts').update({ phone: '+4915112345678' }).eq('id', contactId);
    expect(await countEvents({ event_type: 'contact.updated' })).toBe(1);
  });

  it('a change made through the API of a connection is not echoed back to it', async () => {
    const { data: second } = await owner
      .from('api_connections')
      .insert({
        org_id: orgId,
        name: 'Shop',
        base_url: 'https://shop.example.com',
        event_url: 'https://shop.example.com/hook',
        event_types: ['ticket.updated'],
      })
      .select('id')
      .single();
    secondConnectionId = second!.id as string;
    await admin.from('integration_events').delete().eq('org_id', orgId);

    // what the public API route does: a service-role client tagged with its origin
    const tagged = createClient(url!, serviceKey!, {
      auth: { persistSession: false },
      global: { headers: { 'x-zendori-origin-connection': connectionId } },
    });
    await tagged.from('tickets').update({ status: 'in_progress' }).eq('id', ticketId);
    expect(await countEvents({ connection_id: connectionId })).toBe(0);
    expect(await countEvents({ connection_id: secondConnectionId })).toBe(1);

    // a signed-in member cannot hide a change by sending the header
    await admin.from('integration_events').delete().eq('org_id', orgId);
    const sneaky = createClient(url!, anonKey!, {
      auth: { persistSession: false },
      global: { headers: { 'x-zendori-origin-connection': connectionId } },
    });
    await sneaky.auth.signInWithPassword({ email: emails[0]!, password });
    await sneaky.from('tickets').update({ status: 'open' }).eq('id', ticketId);
    expect(await countEvents({ connection_id: connectionId })).toBe(1);
    expect(await countEvents({ connection_id: secondConnectionId })).toBe(1);
  });

  it('the delivery log and the ping are owner-only', async () => {
    expect((await member.from('integration_events').select('id')).data).toEqual([]);
    expect(((await owner.from('integration_events').select('id')).data ?? []).length).toBeGreaterThan(0);
    expect((await member.rpc('request_integration_ping', { p_connection_id: connectionId })).error).not.toBeNull();
    expect((await owner.rpc('request_integration_ping', { p_connection_id: connectionId })).error).toBeNull();
    expect(await countEvents({ event_type: 'ping' })).toBe(1);
    const noDirectWrite = await owner.from('integration_events').insert({
      org_id: orgId,
      connection_id: connectionId,
      event_type: 'ping',
      entity_type: 'ping',
    });
    expect(noDirectWrite.error).not.toBeNull();
  });

  it('api keys: owner-only, immutable, revocable once', async () => {
    const hash = randomUUID().replaceAll('-', '').padEnd(64, 'a');
    const { data: key, error } = await owner
      .from('api_keys')
      .insert({ org_id: orgId, connection_id: connectionId, name: 'ERP Produktion', key_prefix: 'zk_live_Ab12', key_hash: hash })
      .select('id')
      .single();
    expect(error).toBeNull();
    expect((await member.from('api_keys').select('id')).data).toEqual([]);
    const memberKey = await member.from('api_keys').insert({
      org_id: orgId,
      connection_id: connectionId,
      name: 'Heimlich',
      key_prefix: 'zk_live_Xy99',
      key_hash: 'b'.repeat(64),
    });
    expect(memberKey.error).not.toBeNull();

    const swap = await owner.from('api_keys').update({ key_hash: 'c'.repeat(64) }).eq('id', key!.id);
    expect(swap.error).not.toBeNull();
    const move = await owner.from('api_keys').update({ connection_id: secondConnectionId }).eq('id', key!.id);
    expect(move.error).not.toBeNull();
    expect((await owner.from('api_keys').update({ revoked_at: new Date().toISOString() }).eq('id', key!.id)).error).toBeNull();
    expect((await owner.from('api_keys').update({ revoked_at: null }).eq('id', key!.id)).error).not.toBeNull();
    // the public route (service role) may record usage on any key
    expect((await admin.from('api_keys').update({ last_used_at: new Date().toISOString() }).eq('id', key!.id)).error).toBeNull();
  });

  it('external links are read-only for members and vanish with the record', async () => {
    await admin.from('external_links').insert([
      { org_id: orgId, connection_id: connectionId, entity_type: 'ticket', entity_id: ticketId, external_id: 'ERP-1' },
      { org_id: orgId, connection_id: connectionId, entity_type: 'contact', entity_id: contactId, external_id: 'CUST-7' },
    ]);
    const duplicate = await admin.from('external_links').insert({
      org_id: orgId,
      connection_id: connectionId,
      entity_type: 'ticket',
      entity_id: randomUUID(),
      external_id: 'ERP-1',
    });
    expect(duplicate.error).not.toBeNull();

    expect((await member.from('external_links').select('id')).data).toHaveLength(2);
    expect((await stranger.from('external_links').select('id')).data).toEqual([]);
    const memberWrite = await member.from('external_links').insert({
      org_id: orgId,
      connection_id: connectionId,
      entity_type: 'conversation',
      entity_id: conversationId,
      external_id: 'X',
    });
    expect(memberWrite.error).not.toBeNull();
    expect((await owner.from('api_idempotency_keys').select('idempotency_key')).data).toEqual([]);

    await admin.from('tickets').delete().eq('id', ticketId);
    const { data: left } = await admin.from('external_links').select('entity_type').eq('org_id', orgId);
    expect(left).toEqual([{ entity_type: 'contact' }]);
  });

  it('deleting a connection removes its actions, runs, events, keys and links', async () => {
    await owner.from('api_connections').delete().eq('id', connectionId);
    for (const table of ['data_actions', 'action_runs', 'api_keys', 'external_links']) {
      const { data } = await admin.from(table).select('org_id').eq('org_id', orgId);
      expect(data).toEqual([]);
    }
    expect(await countEvents({ connection_id: connectionId })).toBe(0);
  });
});

describe.skipIf(!enabled)('RLS: member notifications (0038)', () => {
  let admin: SupabaseClient;
  let owner: SupabaseClient;
  let member: SupabaseClient;
  let stranger: SupabaseClient;
  let ownerId: string;
  let memberId: string;
  let strangerId: string;
  let orgId: string;
  let channelId: string;
  let conversationId: string;
  const emails = ['owner', 'member', 'stranger'].map(
    (role) => `notify-${role}-${randomUUID()}@test.zendori.dev`
  );
  const password = `pw-${randomUUID()}`;

  const queued = async (filter: Record<string, string>): Promise<{ user_id: string }[]> => {
    let query = admin.from('member_notifications').select('user_id').eq('org_id', orgId);
    for (const [column, value] of Object.entries(filter)) query = query.eq(column, value);
    const { data } = await query;
    return (data ?? []) as { user_id: string }[];
  };

  beforeAll(async () => {
    admin = createClient(url!, serviceKey!, { auth: { persistSession: false } });
    const created = await Promise.all(
      emails.map((email) => admin.auth.admin.createUser({ email, password, email_confirm: true }))
    );
    [ownerId, memberId, strangerId] = created.map((res) => res.data.user!.id) as [
      string,
      string,
      string,
    ];
    [owner, member, stranger] = (await Promise.all(
      emails.map(async (email) => {
        const client = createClient(url!, anonKey!, { auth: { persistSession: false } });
        await client.auth.signInWithPassword({ email, password });
        return client;
      })
    )) as [SupabaseClient, SupabaseClient, SupabaseClient];

    const slug = `notify-${randomUUID().slice(0, 8)}`;
    await owner.from('organizations').insert({ name: 'Notify Org', slug });
    const { data: org } = await owner.from('organizations').select('id').eq('slug', slug).single();
    orgId = org!.id as string;
    await admin.from('org_members').insert({ org_id: orgId, user_id: memberId, role: 'agent' });
    const { data: channel } = await admin
      .from('channels')
      .insert({ org_id: orgId, type: 'chat', name: 'Chat', config: {} })
      .select('id')
      .single();
    channelId = channel!.id as string;
  });

  afterAll(async () => {
    if (orgId) await admin.from('organizations').delete().eq('id', orgId);
    for (const id of [ownerId, memberId, strangerId]) {
      if (id) await admin.auth.admin.deleteUser(id);
    }
  });

  it('a member writes and reads only their own preferences', async () => {
    const own = await member
      .from('notification_preferences')
      .insert({ org_id: orgId, user_id: memberId, events: ['ticket.new', 'assigned'] });
    expect(own.error).toBeNull();

    const forOther = await member
      .from('notification_preferences')
      .insert({ org_id: orgId, user_id: ownerId, events: ['ticket.new'] });
    expect(forOther.error).not.toBeNull();

    await owner
      .from('notification_preferences')
      .insert({ org_id: orgId, user_id: ownerId, events: ['conversation.new', 'handoff.pending'] });

    const { data: seenByMember } = await member.from('notification_preferences').select('user_id');
    expect(seenByMember).toEqual([{ user_id: memberId }]);
    // even the owner cannot read or change a colleague's choice
    const { data: seenByOwner } = await owner.from('notification_preferences').select('user_id');
    expect(seenByOwner).toEqual([{ user_id: ownerId }]);
    const { data: changed } = await owner
      .from('notification_preferences')
      .update({ events: [] })
      .eq('user_id', memberId)
      .select('user_id');
    expect(changed).toEqual([]);
  });

  it('a stranger neither sees preferences nor can subscribe in a foreign org', async () => {
    const { data } = await stranger.from('notification_preferences').select('user_id');
    expect(data).toEqual([]);
    const res = await stranger
      .from('notification_preferences')
      .insert({ org_id: orgId, user_id: strangerId, events: ['ticket.new'] });
    expect(res.error).not.toBeNull();
  });

  it('the queue is invisible and unwritable for clients', async () => {
    const { data } = await owner.from('member_notifications').select('id');
    expect(data).toEqual([]);
    const res = await owner.from('member_notifications').insert({
      org_id: orgId,
      user_id: ownerId,
      event_type: 'ticket.new',
      entity_type: 'ticket',
      entity_id: randomUUID(),
    });
    expect(res.error).not.toBeNull();
  });

  it('a new conversation queues one row per subscribed member', async () => {
    const { data: conv } = await admin
      .from('conversations')
      .insert({ org_id: orgId, channel_id: channelId, subject: 'Notify', status: 'open', mode: 'bot' })
      .select('id')
      .single();
    conversationId = conv!.id as string;
    expect(await queued({ entity_id: conversationId, event_type: 'conversation.new' })).toEqual([
      { user_id: ownerId },
    ]);
  });

  it('an assignment notifies the assignee only — and not when they assign themselves', async () => {
    // the owner assigns the member → the member is told
    await owner.from('conversations').update({ assignee_id: memberId }).eq('id', conversationId);
    expect(await queued({ entity_id: conversationId, event_type: 'assigned' })).toEqual([
      { user_id: memberId },
    ]);
    // the member takes it back themselves → nothing new
    await owner.from('conversations').update({ assignee_id: null }).eq('id', conversationId);
    await member.from('conversations').update({ assignee_id: memberId }).eq('id', conversationId);
    expect(await queued({ entity_id: conversationId, event_type: 'assigned' })).toHaveLength(1);
  });

  it('only a waiting handoff notifies, never a manual takeover', async () => {
    await admin.from('handoff_events').insert([
      { org_id: orgId, conversation_id: conversationId, reason: 'low_confidence', outcome: 'pending_human' },
      { org_id: orgId, conversation_id: conversationId, reason: 'manual', outcome: 'pending_human' },
      { org_id: orgId, conversation_id: conversationId, reason: 'low_confidence', outcome: 'suppressed' },
    ]);
    expect(await queued({ entity_id: conversationId, event_type: 'handoff.pending' })).toEqual([
      { user_id: ownerId },
    ]);
  });

  it('leaving the organization removes the preferences', async () => {
    await admin.from('org_members').delete().eq('org_id', orgId).eq('user_id', memberId);
    const { data } = await admin
      .from('notification_preferences')
      .select('user_id')
      .eq('org_id', orgId);
    expect(data).toEqual([{ user_id: ownerId }]);
  });
});

describe.skipIf(!enabled)('RLS: Stripe billing (0041) — service role only', () => {
  let admin: SupabaseClient;
  let owner: SupabaseClient;
  let anon: SupabaseClient;
  let ownerId: string;
  let orgId: string;
  const ownerEmail = `stripe-owner-${randomUUID()}@test.zendori.dev`;
  const password = `pw-${randomUUID()}`;
  const eventId = `evt_rls_${randomUUID()}`;
  const customerId = `cus_rls_${randomUUID()}`;

  beforeAll(async () => {
    admin = createClient(url!, serviceKey!, { auth: { persistSession: false } });
    const created = await admin.auth.admin.createUser({
      email: ownerEmail,
      password,
      email_confirm: true,
    });
    ownerId = created.data.user!.id;

    const { data: org } = await admin
      .from('organizations')
      .insert({ name: 'Stripe Org', slug: `stripe-org-${randomUUID().slice(0, 8)}` })
      .select('id')
      .single();
    orgId = org!.id as string;
    await admin.from('org_members').insert({ org_id: orgId, user_id: ownerId, role: 'owner' });

    owner = createClient(url!, anonKey!, { auth: { persistSession: false } });
    anon = createClient(url!, anonKey!, { auth: { persistSession: false } });
    expect((await owner.auth.signInWithPassword({ email: ownerEmail, password })).error).toBeNull();

    // the service role (web behind its own access check, worker) writes all three
    expect(
      (
        await admin.from('billing_accounts').insert({
          org_id: orgId,
          legal_name: 'RLS GmbH',
          address_line1: 'Hauptstraße 1',
          postal_code: '10115',
          city: 'Berlin',
          country: 'DE',
          billing_email: 'rechnung@test.zendori.dev',
        })
      ).error
    ).toBeNull();
    expect(
      (
        await admin.from('billing_stripe_customers').insert({
          org_id: orgId,
          livemode: false,
          enabled: true,
          invoice_from: '2026-12',
          stripe_customer_id: customerId,
        })
      ).error
    ).toBeNull();
    expect(
      (
        await admin
          .from('stripe_events')
          .insert({ event_id: eventId, type: 'customer.updated', livemode: false })
      ).error
    ).toBeNull();
  });

  afterAll(async () => {
    await admin.from('stripe_events').delete().eq('event_id', eventId);
    if (orgId) await admin.from('organizations').delete().eq('id', orgId);
    if (ownerId) await admin.auth.admin.deleteUser(ownerId);
  });

  it('the owner of the org and anon read nothing', async () => {
    for (const table of ['billing_accounts', 'billing_stripe_customers', 'stripe_events']) {
      const { data: asOwner } = await owner.from(table).select('*');
      expect(asOwner ?? []).toHaveLength(0);
      const { data: asAnon } = await anon.from(table).select('*');
      expect(asAnon ?? []).toHaveLength(0);
    }
  });

  it('clients cannot enable billing, change details or plant an event', async () => {
    await owner
      .from('billing_stripe_customers')
      .update({ enabled: false, payment_method_label: 'x' })
      .eq('org_id', orgId);
    await owner.from('billing_accounts').update({ legal_name: 'Hack' }).eq('org_id', orgId);
    await owner.from('billing_accounts').delete().eq('org_id', orgId);
    expect(
      (
        await owner
          .from('billing_stripe_customers')
          .insert({ org_id: orgId, livemode: true, enabled: true, invoice_from: '2026-12' })
      ).error
    ).not.toBeNull();
    expect(
      (
        await owner
          .from('stripe_events')
          .insert({ event_id: `evt_hack_${randomUUID()}`, type: 'customer.updated', livemode: true })
      ).error
    ).not.toBeNull();

    const { data: row } = await admin
      .from('billing_stripe_customers')
      .select('enabled, payment_method_label')
      .eq('org_id', orgId)
      .eq('livemode', false)
      .single();
    expect(row).toEqual({ enabled: true, payment_method_label: null });
    const { data: account } = await admin
      .from('billing_accounts')
      .select('legal_name')
      .eq('org_id', orgId)
      .single();
    expect((account as { legal_name: string }).legal_name).toBe('RLS GmbH');
    const { data: live } = await admin
      .from('billing_stripe_customers')
      .select('org_id')
      .eq('org_id', orgId)
      .eq('livemode', true);
    expect(live ?? []).toHaveLength(0);
  });

  it('keeps one row per mode and one org per Stripe customer', async () => {
    // a second row for the same mode
    expect(
      (await admin.from('billing_stripe_customers').insert({ org_id: orgId, livemode: false }))
        .error
    ).not.toBeNull();
    // the live row is independent of the test row
    expect(
      (await admin.from('billing_stripe_customers').insert({ org_id: orgId, livemode: true })).error
    ).toBeNull();
    // enabling needs a first month
    expect(
      (
        await admin
          .from('billing_stripe_customers')
          .update({ enabled: true })
          .eq('org_id', orgId)
          .eq('livemode', true)
      ).error
    ).not.toBeNull();
    // the same Stripe customer cannot belong to a second row
    expect(
      (
        await admin
          .from('billing_stripe_customers')
          .update({ stripe_customer_id: customerId })
          .eq('org_id', orgId)
          .eq('livemode', true)
      ).error
    ).not.toBeNull();
  });

  it('stores a Stripe event once (webhook idempotency)', async () => {
    const again = await admin
      .from('stripe_events')
      .insert({ event_id: eventId, type: 'customer.updated', livemode: false });
    expect(again.error?.code).toBe('23505');
    const { data } = await admin.from('stripe_events').select('state').eq('event_id', eventId);
    expect(data).toEqual([{ state: 'pending' }]);
  });

  it('deleting the organization removes its billing rows', async () => {
    const { data: org } = await admin
      .from('organizations')
      .insert({ name: 'Stripe Gone', slug: `stripe-gone-${randomUUID().slice(0, 8)}` })
      .select('id')
      .single();
    const goneId = org!.id as string;
    await admin.from('billing_accounts').insert({ org_id: goneId });
    await admin.from('billing_stripe_customers').insert({ org_id: goneId, livemode: false });
    await admin.from('organizations').delete().eq('id', goneId);
    const { data: accounts } = await admin
      .from('billing_accounts')
      .select('org_id')
      .eq('org_id', goneId);
    expect(accounts ?? []).toHaveLength(0);
    const { data: rows } = await admin
      .from('billing_stripe_customers')
      .select('org_id')
      .eq('org_id', goneId);
    expect(rows ?? []).toHaveLength(0);
  });
});

describe.skipIf(!enabled)('RLS: channel_active_periods (0045) — service role only', () => {
  let admin: SupabaseClient;
  let owner: SupabaseClient;
  let anon: SupabaseClient;
  let ownerId: string;
  let orgId: string;
  let channelId: string;
  const ownerEmail = `periods-owner-${randomUUID()}@test.zendori.dev`;
  const password = `pw-${randomUUID()}`;

  beforeAll(async () => {
    admin = createClient(url!, serviceKey!, { auth: { persistSession: false } });
    const created = await admin.auth.admin.createUser({
      email: ownerEmail,
      password,
      email_confirm: true,
    });
    ownerId = created.data.user!.id;

    const { data: org } = await admin
      .from('organizations')
      .insert({ name: 'Periods Org', slug: `periods-org-${randomUUID().slice(0, 8)}` })
      .select('id')
      .single();
    orgId = org!.id as string;
    await admin.from('org_members').insert({ org_id: orgId, user_id: ownerId, role: 'owner' });

    owner = createClient(url!, anonKey!, { auth: { persistSession: false } });
    anon = createClient(url!, anonKey!, { auth: { persistSession: false } });
    expect((await owner.auth.signInWithPassword({ email: ownerEmail, password })).error).toBeNull();

    // the owner creates an ACTIVE channel with their own session: the trigger
    // (security definer) writes the period although the member may not
    const { data: channel, error } = await owner
      .from('channels')
      .insert({ org_id: orgId, type: 'chat', name: 'Widget', config: { widget: true } })
      .select('id')
      .single();
    expect(error).toBeNull();
    channelId = channel!.id as string;
  });

  afterAll(async () => {
    if (orgId) await admin.from('organizations').delete().eq('id', orgId);
    if (ownerId) await admin.auth.admin.deleteUser(ownerId);
  });

  it('activating a channel opens a period — visible to the service role only', async () => {
    const { data: asAdmin } = await admin
      .from('channel_active_periods')
      .select('channel_id, channel_kind, active_until')
      .eq('org_id', orgId);
    expect(asAdmin).toEqual([{ channel_id: channelId, channel_kind: 'chat', active_until: null }]);

    const { data: asOwner } = await owner.from('channel_active_periods').select('*');
    expect(asOwner ?? []).toHaveLength(0);
    const { data: asAnon } = await anon.from('channel_active_periods').select('*');
    expect(asAnon ?? []).toHaveLength(0);
  });

  it('a member can neither write a period nor ask for the count', async () => {
    const inserted = await owner
      .from('channel_active_periods')
      .insert({ org_id: orgId, channel_id: randomUUID(), channel_kind: 'whatsapp' });
    expect(inserted.error).not.toBeNull();
    // nothing was removed either (no policy = no rows to delete)
    await owner.from('channel_active_periods').delete().eq('org_id', orgId);
    const { data: still } = await admin
      .from('channel_active_periods')
      .select('id')
      .eq('org_id', orgId);
    expect(still).toHaveLength(1);

    const span = { p_org_id: orgId, p_from: '2000-01-01T00:00:00Z', p_to: '2100-01-01T00:00:00Z' };
    expect((await owner.rpc('billing_active_channels', span)).error).not.toBeNull();
    expect((await anon.rpc('billing_active_channels', span)).error).not.toBeNull();
    const counted = await admin.rpc('billing_active_channels', span);
    expect(counted.error).toBeNull();
    expect(counted.data).toEqual([{ channel_kind: 'chat', quantity: 1 }]);
  });

  it('deactivating by the member closes the period; a draft never has one', async () => {
    expect(
      (await owner.from('channels').update({ is_active: false }).eq('id', channelId)).error
    ).toBeNull();
    const { data: closed } = await admin
      .from('channel_active_periods')
      .select('active_until')
      .eq('channel_id', channelId);
    expect(closed).toHaveLength(1);
    expect(closed![0]!.active_until).not.toBeNull();

    const { data: draft } = await owner
      .from('channels')
      .insert({
        org_id: orgId,
        type: 'chat',
        name: 'Entwurf',
        is_active: false,
        config: { widget: true },
      })
      .select('id')
      .single();
    const { data: none } = await admin
      .from('channel_active_periods')
      .select('id')
      .eq('channel_id', draft!.id as string);
    expect(none).toHaveLength(0);
  });
});

describe.skipIf(!enabled)('RLS: own invoices (0046) — service role only', () => {
  let admin: SupabaseClient;
  let owner: SupabaseClient;
  let anon: SupabaseClient;
  let ownerId: string;
  let orgId: string;
  let invoiceId: string;
  const ownerEmail = `invoice-owner-${randomUUID()}@test.zendori.dev`;
  const password = `pw-${randomUUID()}`;

  const issue = (client: SupabaseClient, period: string) =>
    client.rpc('issue_billing_invoice', {
      p_org_id: orgId,
      p_kind: 'invoice',
      p_period: period,
      p_issue_date: '2026-12-01',
      p_due_date: '2026-12-15',
      p_seller: { legalName: 'RLS Seller GmbH' },
      p_recipient: { legalName: 'RLS Kunde GmbH' },
      p_lines: [{ label: 'Grundgebühr', amountCents: 1000 }],
      p_tax_mode: 'de_vat',
      p_tax_percent: 19,
      p_net_cents: 1000,
      p_tax_cents: 190,
      p_gross_cents: 1190,
      p_mail_to: '',
      p_cancels_invoice_id: null,
      p_created_by: null,
    });

  beforeAll(async () => {
    admin = createClient(url!, serviceKey!, { auth: { persistSession: false } });
    const created = await admin.auth.admin.createUser({
      email: ownerEmail,
      password,
      email_confirm: true,
    });
    ownerId = created.data.user!.id;
    const { data: org } = await admin
      .from('organizations')
      .insert({ name: 'Invoice Org', slug: `invoice-org-${randomUUID().slice(0, 8)}` })
      .select('id')
      .single();
    orgId = org!.id as string;
    await admin.from('org_members').insert({ org_id: orgId, user_id: ownerId, role: 'owner' });

    owner = createClient(url!, anonKey!, { auth: { persistSession: false } });
    anon = createClient(url!, anonKey!, { auth: { persistSession: false } });
    expect((await owner.auth.signInWithPassword({ email: ownerEmail, password })).error).toBeNull();

    const issued = await issue(admin, '2026-11');
    expect(issued.error).toBeNull();
    invoiceId = (issued.data as { id: string }).id;
  });

  afterAll(async () => {
    // an issued invoice cannot be deleted (0046) — it stays behind without its
    // organization, exactly as in production
    if (orgId) await admin.from('organizations').delete().eq('id', orgId);
    if (ownerId) await admin.auth.admin.deleteUser(ownerId);
  });

  it('the owner of the org and anon read none of the three tables', async () => {
    for (const table of ['billing_invoices', 'billing_seller', 'billing_invoice_counters']) {
      const { data: asOwner } = await owner.from(table).select('*');
      expect(asOwner ?? [], table).toHaveLength(0);
      const { data: asAnon } = await anon.from(table).select('*');
      expect(asAnon ?? [], table).toHaveLength(0);
    }
    const { data: asAdmin } = await admin.from('billing_invoices').select('id').eq('id', invoiceId);
    expect(asAdmin).toHaveLength(1);
  });

  it('a member can neither issue an invoice nor change the seller or an invoice', async () => {
    expect((await issue(owner, '2026-10')).error).not.toBeNull();
    expect((await issue(anon, '2026-10')).error).not.toBeNull();

    await owner.from('billing_seller').update({ iban: 'DE00 HACK' }).eq('id', true);
    const { data: seller } = await admin.from('billing_seller').select('iban').maybeSingle();
    expect((seller as { iban: string | null } | null)?.iban ?? null).not.toBe('DE00 HACK');

    await owner.from('billing_invoices').update({ payment_status: 'paid' }).eq('id', invoiceId);
    const { data: row } = await admin
      .from('billing_invoices')
      .select('payment_status')
      .eq('id', invoiceId)
      .single();
    expect(row!.payment_status).toBe('open');
  });

  it('even the service role cannot change or delete an issued invoice', async () => {
    const changed = await admin
      .from('billing_invoices')
      .update({ gross_cents: 1, net_cents: 1, tax_cents: 0 })
      .eq('id', invoiceId);
    expect(changed.error).not.toBeNull();
    const deleted = await admin.from('billing_invoices').delete().eq('id', invoiceId);
    expect(deleted.error).not.toBeNull();
    // payment state and the paper are not part of the frozen document
    const paid = await admin
      .from('billing_invoices')
      .update({ payment_status: 'paid', paid_via: 'manual', paid_at: new Date().toISOString() })
      .eq('id', invoiceId);
    expect(paid.error).toBeNull();
  });

  it('a second invoice for the same customer and month is refused', async () => {
    const again = await issue(admin, '2026-11');
    expect(again.error).not.toBeNull();
  });

  it('the PDFs are not readable through the storage API without the service role', async () => {
    const path = `${invoiceId}/rls-test.pdf`;
    const up = await admin.storage
      .from('invoices')
      .upload(path, new Blob(['%PDF-rls']), { contentType: 'application/pdf', upsert: true });
    expect(up.error).toBeNull();
    expect((await owner.storage.from('invoices').download(path)).data).toBeNull();
    expect((await anon.storage.from('invoices').download(path)).data).toBeNull();
    expect((await admin.storage.from('invoices').download(path)).error).toBeNull();
    await admin.storage.from('invoices').remove([path]);
  });
});

describe.skipIf(!enabled)('RLS: invoice run log (0047) — service role only', () => {
  let admin: SupabaseClient;
  let owner: SupabaseClient;
  let anon: SupabaseClient;
  let ownerId: string;
  let orgId: string;
  const ownerEmail = `run-owner-${randomUUID()}@test.zendori.dev`;
  const password = `pw-${randomUUID()}`;

  beforeAll(async () => {
    admin = createClient(url!, serviceKey!, { auth: { persistSession: false } });
    const created = await admin.auth.admin.createUser({
      email: ownerEmail,
      password,
      email_confirm: true,
    });
    ownerId = created.data.user!.id;
    const { data: org } = await admin
      .from('organizations')
      .insert({ name: 'Run Org', slug: `run-org-${randomUUID().slice(0, 8)}` })
      .select('id')
      .single();
    orgId = org!.id as string;
    await admin.from('org_members').insert({ org_id: orgId, user_id: ownerId, role: 'owner' });
    owner = createClient(url!, anonKey!, { auth: { persistSession: false } });
    anon = createClient(url!, anonKey!, { auth: { persistSession: false } });
    expect((await owner.auth.signInWithPassword({ email: ownerEmail, password })).error).toBeNull();
    expect(
      (
        await admin.from('billing_invoice_runs').insert({
          org_id: orgId,
          period: '2026-12',
          outcome: 'skipped',
          reason: 'missing_details',
        })
      ).error
    ).toBeNull();
  });

  afterAll(async () => {
    if (orgId) await admin.from('organizations').delete().eq('id', orgId);
    if (ownerId) await admin.auth.admin.deleteUser(ownerId);
  });

  it('the owner of the org and anon read and write nothing', async () => {
    const { data: asOwner } = await owner.from('billing_invoice_runs').select('*');
    expect(asOwner ?? []).toHaveLength(0);
    const { data: asAnon } = await anon.from('billing_invoice_runs').select('*');
    expect(asAnon ?? []).toHaveLength(0);

    const inserted = await owner
      .from('billing_invoice_runs')
      .insert({ org_id: orgId, period: '2027-01', outcome: 'issued' });
    expect(inserted.error).not.toBeNull();
    await owner.from('billing_invoice_runs').update({ outcome: 'issued', reason: null }).eq('org_id', orgId);
    const { data: row } = await admin
      .from('billing_invoice_runs')
      .select('outcome, reason')
      .eq('org_id', orgId)
      .single();
    expect(row).toEqual({ outcome: 'skipped', reason: 'missing_details' });
  });

  it('a member cannot switch the monthly run on', async () => {
    const { data: before } = await admin.from('billing_seller').select('auto_invoice_from').maybeSingle();
    await owner.from('billing_seller').update({ auto_invoice_from: '2026-01' }).eq('id', true);
    const { data: after } = await admin.from('billing_seller').select('auto_invoice_from').maybeSingle();
    expect(after).toEqual(before);
  });
});

describe.skipIf(!enabled)('RLS: agent identity suggestions (0049)', () => {
  let admin: SupabaseClient;
  let owner: SupabaseClient;
  let coAdmin: SupabaseClient;
  let member: SupabaseClient;
  let stranger: SupabaseClient;
  let anon: SupabaseClient;
  const userIds: string[] = [];
  let orgId: string;
  let foreignOrgId: string;
  const emails = ['owner', 'admin', 'member', 'stranger'].map(
    (who) => `prompt-${who}-${randomUUID()}@test.zendori.dev`
  );
  const password = `pw-${randomUUID()}`;
  const NOTES = 'Kundenservice für Solaranlagen, duzen, keine Preise nennen';

  const ask = (client: SupabaseClient, org: string, notes = NOTES) =>
    client.rpc('request_agent_prompt', {
      p_org_id: org,
      p_agent_kind: 'text',
      p_agent_name: 'Lisa',
      p_notes: notes,
      p_current_identity: null,
    });

  beforeAll(async () => {
    admin = createClient(url!, serviceKey!, { auth: { persistSession: false } });
    for (const email of emails) {
      const created = await admin.auth.admin.createUser({ email, password, email_confirm: true });
      userIds.push(created.data.user!.id);
    }
    const { data: org } = await admin
      .from('organizations')
      .insert({ name: 'Prompt Org', slug: `prompt-org-${randomUUID().slice(0, 8)}` })
      .select('id')
      .single();
    orgId = org!.id as string;
    const { data: foreignOrg } = await admin
      .from('organizations')
      .insert({ name: 'Prompt Foreign', slug: `prompt-foreign-${randomUUID().slice(0, 8)}` })
      .select('id')
      .single();
    foreignOrgId = foreignOrg!.id as string;
    await admin.from('org_members').insert([
      { org_id: orgId, user_id: userIds[0], role: 'owner' },
      { org_id: orgId, user_id: userIds[1], role: 'admin' },
      { org_id: orgId, user_id: userIds[2], role: 'agent' },
      { org_id: foreignOrgId, user_id: userIds[3], role: 'owner' },
    ]);

    const signIn = async (email: string): Promise<SupabaseClient> => {
      const client = createClient(url!, anonKey!, { auth: { persistSession: false } });
      expect((await client.auth.signInWithPassword({ email, password })).error).toBeNull();
      return client;
    };
    const clients = await Promise.all(emails.map(signIn));
    owner = clients[0]!;
    coAdmin = clients[1]!;
    member = clients[2]!;
    stranger = clients[3]!;
    anon = createClient(url!, anonKey!, { auth: { persistSession: false } });
  });

  afterAll(async () => {
    if (orgId) await admin.from('organizations').delete().eq('id', orgId);
    if (foreignOrgId) await admin.from('organizations').delete().eq('id', foreignOrgId);
    for (const id of userIds) await admin.auth.admin.deleteUser(id);
  });

  it('owner and admin ask; a plain member, a stranger and anon cannot', async () => {
    const asked = await ask(owner, orgId);
    expect(asked.error).toBeNull();
    expect(typeof asked.data).toBe('string');
    expect((await ask(coAdmin, orgId)).error).toBeNull();

    expect((await ask(member, orgId)).error).not.toBeNull();
    expect((await ask(stranger, orgId)).error).not.toBeNull();
    expect((await ask(anon, orgId)).error).not.toBeNull();
    // too short to be notes
    expect((await ask(owner, orgId, 'kurz')).error).not.toBeNull();

    const { data: rows } = await admin
      .from('agent_prompt_requests')
      .select('requested_by, state, agent_name, notes')
      .eq('org_id', orgId);
    expect(rows).toHaveLength(2);
    expect(rows!.every((row) => row.state === 'queued' && row.notes === NOTES)).toBe(true);
    expect(rows!.map((row) => row.requested_by).sort()).toEqual([userIds[0], userIds[1]].sort());
  });

  it('a request is read only by the member who made it', async () => {
    const { data: asked } = await ask(owner, orgId);
    const requestId = asked as string;
    await admin
      .from('agent_prompt_requests')
      .update({ state: 'succeeded', result: 'Du bist Lisa.' })
      .eq('id', requestId);

    const own = await owner.from('agent_prompt_requests').select('state, result').eq('id', requestId);
    expect(own.data).toEqual([{ state: 'succeeded', result: 'Du bist Lisa.' }]);
    for (const other of [coAdmin, member, stranger, anon]) {
      const { data } = await other.from('agent_prompt_requests').select('id').eq('id', requestId);
      expect(data ?? []).toEqual([]);
    }
  });

  it('nobody writes a request directly', async () => {
    const { data: asked } = await ask(owner, orgId);
    const requestId = asked as string;
    const inserted = await owner
      .from('agent_prompt_requests')
      .insert({ org_id: orgId, agent_kind: 'text', notes: NOTES });
    expect(inserted.error).not.toBeNull();
    await owner
      .from('agent_prompt_requests')
      .update({ state: 'succeeded', result: 'gefälscht' })
      .eq('id', requestId);
    await owner.from('agent_prompt_requests').delete().eq('id', requestId);
    const { data: row } = await admin
      .from('agent_prompt_requests')
      .select('state, result')
      .eq('id', requestId)
      .single();
    expect(row).toEqual({ state: 'queued', result: null });
  });
});

describe.skipIf(!enabled)('Test conversations (0050)', () => {
  let admin: SupabaseClient;
  let owner: SupabaseClient;
  let ownerId: string;
  let orgId: string;
  let channelId: string;
  const email = `test-conv-${randomUUID()}@test.zendori.dev`;
  const password = `pw-${randomUUID()}`;

  const queuedFor = async (entityId: string): Promise<number> => {
    const { data } = await admin
      .from('member_notifications')
      .select('id')
      .eq('org_id', orgId)
      .eq('entity_id', entityId);
    return (data ?? []).length;
  };
  const conversation = async (isTest: boolean): Promise<string> => {
    const { data, error } = await admin
      .from('conversations')
      .insert({ org_id: orgId, channel_id: channelId, ...(isTest ? { is_test: true } : {}) })
      .select('id, is_test')
      .single();
    expect(error).toBeNull();
    expect(data!.is_test).toBe(isTest);
    return data!.id as string;
  };

  beforeAll(async () => {
    admin = createClient(url!, serviceKey!, { auth: { persistSession: false } });
    const created = await admin.auth.admin.createUser({ email, password, email_confirm: true });
    ownerId = created.data.user!.id;
    owner = createClient(url!, anonKey!, { auth: { persistSession: false } });
    await owner.auth.signInWithPassword({ email, password });

    const slug = `test-conv-${randomUUID().slice(0, 8)}`;
    await owner.from('organizations').insert({ name: 'Test Conv Org', slug });
    const { data: org } = await owner.from('organizations').select('id').eq('slug', slug).single();
    orgId = org!.id as string;
    const { data: channel } = await admin
      .from('channels')
      .insert({ org_id: orgId, type: 'chat', name: 'Chat', config: {} })
      .select('id')
      .single();
    channelId = channel!.id as string;
    // a colleague-less org: the owner subscribes, the service role acts (actor null)
    await owner.from('notification_preferences').insert({
      org_id: orgId,
      user_id: ownerId,
      events: ['conversation.new', 'handoff.pending', 'assigned'],
    });
  });

  afterAll(async () => {
    if (orgId) await admin.from('organizations').delete().eq('id', orgId);
    if (ownerId) await admin.auth.admin.deleteUser(ownerId);
  });

  it('a real conversation notifies the team, a test conversation nobody', async () => {
    const real = await conversation(false);
    const test = await conversation(true);
    expect(await queuedFor(real)).toBe(1);
    expect(await queuedFor(test)).toBe(0);

    // a waiting handoff: the same split
    await admin.from('handoff_events').insert([
      { org_id: orgId, conversation_id: real, reason: 'keyword', outcome: 'pending_human' },
      { org_id: orgId, conversation_id: test, reason: 'keyword', outcome: 'pending_human' },
    ]);
    expect(await queuedFor(real)).toBe(2);
    expect(await queuedFor(test)).toBe(0);
  });

  it('a test conversation never becomes a ticket — not through the service, not past it', async () => {
    const { ensureTicket } = await import('../src/ticket-service.js');
    const test = await conversation(true);

    const viaService = await ensureTicket(admin, {
      orgId,
      conversationId: test,
      origin: 'handoff',
      subject: 'Test',
    });
    expect(viaService).toEqual({ outcome: 'skipped', reason: 'test_conversation' });
    // a member's own client (inbox button "Ticket anlegen") gets the same answer
    const viaMember = await ensureTicket(owner, {
      orgId,
      conversationId: test,
      origin: 'manual',
      attach: 'never',
      createdBy: ownerId,
    });
    expect(viaMember.outcome).toBe('skipped');

    // a writer that skips the service is stopped by the database
    const direct = await admin
      .from('tickets')
      .insert({ org_id: orgId, conversation_id: test, origin: 'manual' });
    expect(direct.error?.code).toBe('ZT001');

    const { data: tickets } = await admin.from('tickets').select('id').eq('conversation_id', test);
    expect(tickets).toEqual([]);
  });

  it('the number range is untouched by a refused ticket', async () => {
    const real = await conversation(false);
    const first = await admin
      .from('tickets')
      .insert({ org_id: orgId, conversation_id: real, origin: 'manual' })
      .select('number')
      .single();
    const test = await conversation(true);
    await admin.from('tickets').insert({ org_id: orgId, conversation_id: test, origin: 'manual' });
    const second = await admin
      .from('tickets')
      .insert({ org_id: orgId, conversation_id: real, origin: 'manual' })
      .select('number')
      .single();
    expect(Number(second.data!.number)).toBe(Number(first.data!.number) + 1);
  });
});

describe.skipIf(!enabled)('Self sign-up (0051): record, test phase, payment gate', () => {
  let admin: SupabaseClient;
  let owner: SupabaseClient;
  let stranger: SupabaseClient;
  let anon: SupabaseClient;
  let ownerId: string;
  let strangerId: string;
  let orgId: string;
  let channelId: string;
  const ownerEmail = `signup-owner-${randomUUID()}@test.zendori.dev`;
  const strangerEmail = `signup-stranger-${randomUUID()}@test.zendori.dev`;
  const password = `pw-${randomUUID()}`;
  const tokenHash = (): string => randomUUID().replace(/-/g, '').repeat(2);

  beforeAll(async () => {
    admin = createClient(url!, serviceKey!, { auth: { persistSession: false } });
    const created = await Promise.all(
      [ownerEmail, strangerEmail].map((email) =>
        admin.auth.admin.createUser({ email, password, email_confirm: true })
      )
    );
    ownerId = created[0]!.data.user!.id;
    strangerId = created[1]!.data.user!.id;

    // as apps/web/src/lib/signup.ts does it: organization, owner, Stripe
    // billing, and the confirmed sign-up that marks it as self-registered
    const { data: org } = await admin
      .from('organizations')
      .insert({ name: 'Signup Org', slug: `signup-org-${randomUUID().slice(0, 8)}` })
      .select('id')
      .single();
    orgId = org!.id as string;
    await admin.from('org_members').insert({ org_id: orgId, user_id: ownerId, role: 'owner' });
    await admin
      .from('billing_stripe_customers')
      .insert({ org_id: orgId, livemode: false, enabled: true, invoice_from: '2026-12' });
    const now = new Date().toISOString();
    const { error: signupError } = await admin.from('signups').insert({
      email: ownerEmail,
      name: 'Olga Owner',
      company: 'Signup Org',
      token_hash: tokenHash(),
      expires_at: now,
      accepted_at: now,
      accepted_documents: [{ key: 'terms', label: 'AGB', url: 'https://zendori.ai/agb' }],
      completed_at: now,
      user_id: ownerId,
      org_id: orgId,
    });
    expect(signupError).toBeNull();

    owner = createClient(url!, anonKey!, { auth: { persistSession: false } });
    stranger = createClient(url!, anonKey!, { auth: { persistSession: false } });
    anon = createClient(url!, anonKey!, { auth: { persistSession: false } });
    expect((await owner.auth.signInWithPassword({ email: ownerEmail, password })).error).toBeNull();
    expect(
      (await stranger.auth.signInWithPassword({ email: strangerEmail, password })).error
    ).toBeNull();
  });

  afterAll(async () => {
    if (orgId) await admin.from('organizations').delete().eq('id', orgId);
    if (ownerId) await admin.auth.admin.deleteUser(ownerId);
    if (strangerId) await admin.auth.admin.deleteUser(strangerId);
  });

  it('the sign-ups are invisible and unwritable for clients — the own record included', async () => {
    for (const client of [owner, stranger, anon]) {
      const { data } = await client.from('signups').select('*');
      expect(data ?? []).toHaveLength(0);
      const now = new Date().toISOString();
      const inserted = await client.from('signups').insert({
        email: `x-${randomUUID()}@test.zendori.dev`,
        name: 'Xaver',
        company: 'Xy GmbH',
        token_hash: tokenHash(),
        expires_at: now,
        accepted_at: now,
        accepted_documents: [],
      });
      expect(inserted.error).not.toBeNull();
    }
    const { data: record } = await admin.from('signups').select('org_id').eq('org_id', orgId);
    expect(record).toHaveLength(1);
  });

  it('a second registration record for the same organization is refused', async () => {
    const now = new Date().toISOString();
    const second = await admin.from('signups').insert({
      email: `second-${randomUUID()}@test.zendori.dev`,
      name: 'Zwei',
      company: 'Signup Org',
      token_hash: tokenHash(),
      expires_at: now,
      accepted_at: now,
      accepted_documents: [],
      completed_at: now,
      org_id: orgId,
    });
    expect(second.error?.code).toBe('23505');
  });

  it('the test phase and its numbers are for the service role only', async () => {
    const usage = await admin.rpc('org_test_usage', { p_org_id: orgId });
    expect(usage.error).toBeNull();
    expect(usage.data).toEqual([{ in_test_phase: true, messages_last_day: 0 }]);
    const free = await admin.rpc('billing_free_until', { p_org_id: orgId });
    expect(free.data).toBe('infinity');

    for (const client of [owner, stranger, anon]) {
      expect((await client.rpc('org_test_usage', { p_org_id: orgId })).error).not.toBeNull();
      expect((await client.rpc('billing_free_until', { p_org_id: orgId })).error).not.toBeNull();
    }
  });

  it('only a member may ask what is missing before a channel goes live', async () => {
    expect((await owner.rpc('org_payment_gate', { p_org_id: orgId })).data).toBe('details');
    expect((await admin.rpc('org_payment_gate', { p_org_id: orgId })).data).toBe('details');
    expect((await stranger.rpc('org_payment_gate', { p_org_id: orgId })).error).not.toBeNull();
    expect((await anon.rpc('org_payment_gate', { p_org_id: orgId })).error).not.toBeNull();
  });

  it('a member sets up a draft but cannot put it live without payment details', async () => {
    const { data: draft, error } = await owner
      .from('channels')
      .insert({ org_id: orgId, type: 'chat', name: 'Entwurf', is_active: false, config: { widget: true } })
      .select('id')
      .single();
    expect(error).toBeNull();
    channelId = draft!.id as string;

    const live = await owner.from('channels').update({ is_active: true }).eq('id', channelId);
    expect(live.error?.code).toBe('ZP001');
    const born = await owner
      .from('channels')
      .insert({ org_id: orgId, type: 'chat', name: 'Sofort live', config: { widget: true } });
    expect(born.error?.code).toBe('ZP001');

    const { data: still } = await admin.from('channels').select('is_active').eq('org_id', orgId);
    expect(still).toEqual([{ is_active: false }]);
  });

  it('with details and a payment method the member goes live — and the test phase ends', async () => {
    await admin.from('billing_accounts').upsert({
      org_id: orgId,
      legal_name: 'Signup Org GmbH',
      address_line1: 'Weg 1',
      postal_code: '12345',
      city: 'Berlin',
      country: 'DE',
      billing_email: ownerEmail,
    });
    expect((await owner.rpc('org_payment_gate', { p_org_id: orgId })).data).toBe('payment');
    await admin
      .from('billing_stripe_customers')
      .update({ payment_method_id: 'pm_test', payment_method_type: 'card', payment_method_label: 'Visa •••• 4242' })
      .eq('org_id', orgId);
    expect((await owner.rpc('org_payment_gate', { p_org_id: orgId })).data).toBe('ok');

    const live = await owner.from('channels').update({ is_active: true }).eq('id', channelId);
    expect(live.error).toBeNull();

    const usage = await admin.rpc('org_test_usage', { p_org_id: orgId });
    expect(usage.data).toEqual([{ in_test_phase: false, messages_last_day: 0 }]);
    const free = await admin.rpc('billing_free_until', { p_org_id: orgId });
    expect(Number.isFinite(Date.parse(free.data as string))).toBe(true);
  });

  it('at most one package is the one of new sign-ups; members do not see packages', async () => {
    const names = [`signup-a-${randomUUID().slice(0, 8)}`, `signup-b-${randomUUID().slice(0, 8)}`];
    const { data: before } = await admin.from('packages').select('id').eq('is_signup_default', true);
    // only when no package of the test database carries the mark already
    if ((before ?? []).length === 0) {
      const first = await admin.from('packages').insert({ name: names[0], is_signup_default: true });
      expect(first.error).toBeNull();
      const second = await admin.from('packages').insert({ name: names[1], is_signup_default: true });
      expect(second.error?.code).toBe('23505');
      await admin.from('packages').delete().in('name', names);
    }
    const { data: asOwner } = await owner.from('packages').select('id');
    expect(asOwner ?? []).toHaveLength(0);
  });
});

describe.skipIf(!enabled)('Setup wizard (0052): onboarding state, identity from a website', () => {
  let admin: SupabaseClient;
  let owner: SupabaseClient;
  let colleague: SupabaseClient;
  let stranger: SupabaseClient;
  let anon: SupabaseClient;
  let ownerId: string;
  let colleagueId: string;
  let strangerId: string;
  let orgId: string;
  let otherOrgId: string;
  let agentId: string;
  let foreignAgentId: string;
  const emails = ['owner', 'colleague', 'stranger'].map(
    (who) => `wizard-${who}-${randomUUID()}@test.zendori.dev`
  );
  const password = `pw-${randomUUID()}`;
  const STARTER = 'Du bist der KI-Assistent von Wizard Org.';
  const WEBSITE = 'https://www.wizard-org.example/';

  beforeAll(async () => {
    admin = createClient(url!, serviceKey!, { auth: { persistSession: false } });
    const created = await Promise.all(
      emails.map((email) => admin.auth.admin.createUser({ email, password, email_confirm: true }))
    );
    [ownerId, colleagueId, strangerId] = created.map((c) => c.data.user!.id) as [string, string, string];

    const slug = (): string => `wizard-org-${randomUUID().slice(0, 8)}`;
    const { data: org } = await admin
      .from('organizations')
      .insert({ name: 'Wizard Org', slug: slug() })
      .select('id')
      .single();
    orgId = org!.id as string;
    const { data: other } = await admin
      .from('organizations')
      .insert({ name: 'Other Org', slug: slug() })
      .select('id')
      .single();
    otherOrgId = other!.id as string;
    await admin.from('org_members').insert([
      { org_id: orgId, user_id: ownerId, role: 'owner' },
      { org_id: orgId, user_id: colleagueId, role: 'agent' },
      { org_id: otherOrgId, user_id: strangerId, role: 'owner' },
    ]);
    // as apps/web/src/lib/signup.ts leaves it
    const { error: onboardingError } = await admin
      .from('org_onboarding')
      .insert({ org_id: orgId, user_id: ownerId });
    expect(onboardingError).toBeNull();
    const { data: agent } = await admin
      .from('agents')
      .insert({ org_id: orgId, name: 'Support-Assistent', identity: STARTER, kind: 'text', mode: 'draft_only' })
      .select('id')
      .single();
    agentId = agent!.id as string;
    const { data: foreign } = await admin
      .from('agents')
      .insert({ org_id: otherOrgId, name: 'Fremd', identity: 'Fremder Text.', kind: 'text', mode: 'draft_only' })
      .select('id')
      .single();
    foreignAgentId = foreign!.id as string;

    [owner, colleague, stranger, anon] = [0, 1, 2, 3].map(() =>
      createClient(url!, anonKey!, { auth: { persistSession: false } })
    ) as [SupabaseClient, SupabaseClient, SupabaseClient, SupabaseClient];
    for (const [client, email] of [
      [owner, emails[0]],
      [colleague, emails[1]],
      [stranger, emails[2]],
    ] as const) {
      expect((await client.auth.signInWithPassword({ email: email!, password })).error).toBeNull();
    }
  });

  afterAll(async () => {
    for (const id of [orgId, otherOrgId]) {
      if (id) await admin.from('organizations').delete().eq('id', id);
    }
    for (const id of [ownerId, colleagueId, strangerId]) {
      if (id) await admin.auth.admin.deleteUser(id);
    }
  });

  it('only the person who signed up reads the wizard state', async () => {
    const mine = await owner.from('org_onboarding').select('org_id, wizard, wizard_done_at');
    expect(mine.error).toBeNull();
    expect(mine.data).toEqual([{ org_id: orgId, wizard: {}, wizard_done_at: null }]);
    for (const client of [colleague, stranger, anon]) {
      const { data } = await client.from('org_onboarding').select('org_id');
      expect(data ?? []).toHaveLength(0);
    }
  });

  it('no client writes the wizard state — not even the person it belongs to', async () => {
    for (const client of [owner, colleague, stranger, anon]) {
      const updated = await client
        .from('org_onboarding')
        .update({ wizard_done_at: new Date().toISOString() })
        .eq('org_id', orgId)
        .select('org_id');
      expect(updated.data ?? []).toHaveLength(0);
      const removed = await client.from('org_onboarding').delete().eq('org_id', orgId).select('org_id');
      expect(removed.data ?? []).toHaveLength(0);
      const inserted = await client
        .from('org_onboarding')
        .insert({ org_id: otherOrgId, user_id: strangerId });
      expect(inserted.error).not.toBeNull();
    }
    const { data } = await admin.from('org_onboarding').select('wizard_done_at').eq('org_id', orgId);
    expect(data).toEqual([{ wizard_done_at: null }]);
  });

  it('an owner asks for an identity from the website; nobody else can', async () => {
    const asked = await owner.rpc('request_agent_prompt_from_website', {
      p_org_id: orgId,
      p_agent_id: agentId,
      p_website: WEBSITE,
    });
    expect(asked.error).toBeNull();
    const requestId = asked.data as string;
    const read = await owner
      .from('agent_prompt_requests')
      .select('state, notes, website_url, apply_agent_id, applied_at, current_identity')
      .eq('id', requestId)
      .single();
    expect(read.data).toEqual({
      state: 'queued',
      notes: `Website: ${WEBSITE}`,
      website_url: WEBSITE,
      apply_agent_id: agentId,
      applied_at: null,
      current_identity: STARTER,
    });

    const args = { p_org_id: orgId, p_agent_id: agentId, p_website: WEBSITE };
    for (const client of [colleague, stranger]) {
      const { error } = await client.rpc('request_agent_prompt_from_website', args);
      expect(error?.message).toContain('not allowed');
    }
    expect((await anon.rpc('request_agent_prompt_from_website', args)).error).not.toBeNull();
    // a colleague does not read the owner's request either
    const peek = await colleague.from('agent_prompt_requests').select('id').eq('id', requestId);
    expect(peek.data ?? []).toHaveLength(0);
  });

  it('refuses an address that is not a web address and an agent of another organization', async () => {
    for (const website of ['ftp://wizard-org.example/', 'wizard-org.example', 'https://a b.example/', '']) {
      const { error } = await owner.rpc('request_agent_prompt_from_website', {
        p_org_id: orgId,
        p_agent_id: agentId,
        p_website: website,
      });
      expect(error?.message).toContain('invalid website');
    }
    const foreign = await owner.rpc('request_agent_prompt_from_website', {
      p_org_id: orgId,
      p_agent_id: foreignAgentId,
      p_website: WEBSITE,
    });
    expect(foreign.error?.message).toContain('unknown agent');
  });

  it('only the worker writes an identity into an agent — and only one nobody edited', async () => {
    const asked = await owner.rpc('request_agent_prompt_from_website', {
      p_org_id: orgId,
      p_agent_id: agentId,
      p_website: WEBSITE,
    });
    const requestId = asked.data as string;
    const apply = (client: SupabaseClient, identity: string) =>
      client.rpc('apply_agent_prompt', { p_request_id: requestId, p_identity: identity });

    for (const client of [owner, colleague, stranger, anon]) {
      expect((await apply(client, 'Von einem Client.')).error).not.toBeNull();
    }
    // not while the request is only queued
    expect((await apply(admin, 'Zu früh.')).data).toBe(false);
    await admin.from('agent_prompt_requests').update({ state: 'running' }).eq('id', requestId);
    expect((await apply(admin, 'Du bist der Assistent von Wizard Org und duzt.')).data).toBe(true);
    const agent = await admin.from('agents').select('identity').eq('id', agentId).single();
    expect(agent.data?.identity).toBe('Du bist der Assistent von Wizard Org und duzt.');
    // once per request
    expect((await apply(admin, 'Noch einmal.')).data).toBe(false);

    // the owner edits the agent while a second request is running: their text stays
    const second = await owner.rpc('request_agent_prompt_from_website', {
      p_org_id: orgId,
      p_agent_id: agentId,
      p_website: WEBSITE,
    });
    await owner.from('agents').update({ identity: 'Eigener Text.' }).eq('id', agentId);
    await admin.from('agent_prompt_requests').update({ state: 'running' }).eq('id', second.data as string);
    const kept = await admin.rpc('apply_agent_prompt', {
      p_request_id: second.data as string,
      p_identity: 'Text aus der Website.',
    });
    expect(kept.data).toBe(false);
    const after = await admin.from('agents').select('identity').eq('id', agentId).single();
    expect(after.data?.identity).toBe('Eigener Text.');
    // the other organization's agent was never touched
    const foreign = await admin.from('agents').select('identity').eq('id', foreignAgentId).single();
    expect(foreign.data?.identity).toBe('Fremder Text.');
  });
});

describe.skipIf(!enabled)(
  "Own area code (0053): the customer's proof for a landline number",
  () => {
    let admin: SupabaseClient;
    let owner: SupabaseClient;
    let colleague: SupabaseClient;
    let stranger: SupabaseClient;
    let anon: SupabaseClient;
    let ownerId: string;
    let colleagueId: string;
    let strangerId: string;
    let orgId: string;
    let otherOrgId: string;
    let bundleId: string;
    let foreignBundleId: string;
    const emails = ['owner', 'colleague', 'stranger'].map(
      (who) => `bundle-${who}-${randomUUID()}@test.zendori.dev`
    );
    const password = `pw-${randomUUID()}`;
    const proof = (org: string, areaCode: string) => ({
      org_id: org,
      area_code: areaCode,
      business_name: 'Bundle Org GmbH',
      registration_number: 'HRB 12345',
      rep_first_name: 'Anna',
      rep_last_name: 'Bundle',
      rep_email: 'anna@bundle.example',
      street: 'Hauptstraße 1',
      postal_code: '10115',
      city: 'Berlin',
      region: 'Berlin',
      document_kind: 'register_excerpt',
      document_paths: [`${org}/x/1.pdf`],
      consent_at: new Date().toISOString(),
    });

    beforeAll(async () => {
      admin = createClient(url!, serviceKey!, { auth: { persistSession: false } });
      const created = await Promise.all(
        emails.map((email) => admin.auth.admin.createUser({ email, password, email_confirm: true }))
      );
      [ownerId, colleagueId, strangerId] = created.map((c) => c.data.user!.id) as [
        string,
        string,
        string,
      ];
      const slug = (): string => `bundle-org-${randomUUID().slice(0, 8)}`;
      const { data: org } = await admin
        .from('organizations')
        .insert({ name: 'Bundle Org', slug: slug() })
        .select('id')
        .single();
      orgId = org!.id as string;
      const { data: other } = await admin
        .from('organizations')
        .insert({ name: 'Other Org', slug: slug() })
        .select('id')
        .single();
      otherOrgId = other!.id as string;
      await admin.from('org_members').insert([
        { org_id: orgId, user_id: ownerId, role: 'owner' },
        { org_id: orgId, user_id: colleagueId, role: 'agent' },
        { org_id: otherOrgId, user_id: strangerId, role: 'owner' },
      ]);
      const { data: bundle, error } = await admin
        .from('number_bundles')
        .insert(proof(orgId, '30'))
        .select('id')
        .single();
      expect(error).toBeNull();
      bundleId = bundle!.id as string;
      const { data: foreign } = await admin
        .from('number_bundles')
        .insert(proof(otherOrgId, '89'))
        .select('id')
        .single();
      foreignBundleId = foreign!.id as string;

      [owner, colleague, stranger, anon] = [0, 1, 2, 3].map(() =>
        createClient(url!, anonKey!, { auth: { persistSession: false } })
      ) as [SupabaseClient, SupabaseClient, SupabaseClient, SupabaseClient];
      for (const [client, email] of [
        [owner, emails[0]],
        [colleague, emails[1]],
        [stranger, emails[2]],
      ] as const) {
        expect(
          (await client.auth.signInWithPassword({ email: email!, password })).error
        ).toBeNull();
      }
    });

    afterAll(async () => {
      for (const id of [orgId, otherOrgId]) {
        if (id) await admin.from('organizations').delete().eq('id', id);
      }
      for (const id of [ownerId, colleagueId, strangerId]) {
        if (id) await admin.auth.admin.deleteUser(id);
      }
    });

    it('owners read their own proof, ordinary members, strangers and visitors nothing', async () => {
      const own = await owner.from('number_bundles').select('id');
      expect(own.data?.map((row) => row.id)).toEqual([bundleId]);
      expect((await colleague.from('number_bundles').select('id')).data).toEqual([]);
      expect(
        (await stranger.from('number_bundles').select('id')).data?.map((row) => row.id)
      ).toEqual([foreignBundleId]);
      expect((await anon.from('number_bundles').select('id')).data ?? []).toEqual([]);
    });

    it('no member writes a proof — not even the owner', async () => {
      const inserted = await owner.from('number_bundles').insert(proof(orgId, '40'));
      expect(inserted.error).not.toBeNull();
      const approved = await owner
        .from('number_bundles')
        .update({
          status: 'approved',
          decided_at: new Date().toISOString(),
          twilio_bundle_sid: `BU${'a'.repeat(32)}`,
        })
        .eq('id', bundleId)
        .select('id');
      expect(approved.data ?? []).toEqual([]);
      const { data } = await admin
        .from('number_bundles')
        .select('status')
        .eq('id', bundleId)
        .single();
      expect(data?.status).toBe('submitted');
    });

    it('a request links to a proof of its own organization only', async () => {
      const own = await owner
        .from('phone_numbers')
        .insert({
          org_id: orgId,
          number_type: 'local',
          status: 'requested',
          area_code: '30',
          bundle_id: bundleId,
        })
        .select('id');
      expect(own.error).toBeNull();
      const foreign = await owner.from('phone_numbers').insert({
        org_id: orgId,
        number_type: 'local',
        status: 'requested',
        area_code: '89',
        bundle_id: foreignBundleId,
      });
      expect(foreign.error).not.toBeNull();
    });
  }
);
