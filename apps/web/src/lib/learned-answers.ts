import 'server-only';
import type { SupabaseClient } from '@zendori/core';

// The knowledge base of the learning loop ("Gelernte Antworten", migration
// 0020) and the agents that use it. Learned answers only reach an agent whose
// knowledge bases include it (agent_knowledge_bases, 0012).

export const LEARNED_KB_NAME = 'Gelernte Antworten';

/**
 * The organization's learned-answers base: the base of its learned source
 * (kb_sources.is_learned — survives a rename), else the base by its name.
 * null = none yet (it is created with the first approved answer).
 */
export async function learnedKnowledgeBaseId(
  supabase: SupabaseClient,
  orgId: string
): Promise<string | null> {
  const { data: source } = await supabase
    .from('kb_sources')
    .select('knowledge_base_id')
    .eq('org_id', orgId)
    .eq('is_learned', true)
    .limit(1);
  const fromSource = (source as { knowledge_base_id: string }[] | null)?.[0]?.knowledge_base_id;
  if (fromSource) return fromSource;
  const { data: named } = await supabase
    .from('knowledge_bases')
    .select('id')
    .eq('org_id', orgId)
    .eq('name', LEARNED_KB_NAME)
    .order('created_at', { ascending: true })
    .limit(1);
  return (named as { id: string }[] | null)?.[0]?.id ?? null;
}

/** The agents of the organization and whether each one uses this base. */
export async function agentsUsingKnowledgeBase(
  supabase: SupabaseClient,
  orgId: string,
  kbId: string
): Promise<{ id: string; name: string; linked: boolean }[]> {
  const [{ data: agents }, { data: links }] = await Promise.all([
    supabase
      .from('agents')
      .select('id, name')
      .eq('org_id', orgId)
      .order('name', { ascending: true }),
    supabase
      .from('agent_knowledge_bases')
      .select('agent_id')
      .eq('org_id', orgId)
      .eq('knowledge_base_id', kbId),
  ]);
  const linked = new Set(((links ?? []) as { agent_id: string }[]).map((row) => row.agent_id));
  return ((agents ?? []) as { id: string; name: string }[]).map((agent) => ({
    ...agent,
    linked: linked.has(agent.id),
  }));
}

/**
 * Links the base to every agent that does not use it yet, with the caller's
 * session (RLS: owners and admins). Returns how many were linked; null = the
 * write was refused or failed.
 */
export async function linkKnowledgeBaseToAllAgents(
  supabase: SupabaseClient,
  orgId: string,
  kbId: string
): Promise<number | null> {
  const agents = await agentsUsingKnowledgeBase(supabase, orgId, kbId);
  const missing = agents.filter((agent) => !agent.linked);
  if (missing.length === 0) return 0;
  const { error } = await supabase
    .from('agent_knowledge_bases')
    .insert(
      missing.map((agent) => ({ org_id: orgId, agent_id: agent.id, knowledge_base_id: kbId }))
    );
  return error ? null : missing.length;
}
