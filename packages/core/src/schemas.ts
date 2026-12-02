import { z } from 'zod';

// --- domain enums ------------------------------------------------------------

export const orgRoleSchema = z.enum(['owner', 'admin', 'agent']);
export type OrgRole = z.infer<typeof orgRoleSchema>;

export const channelTypeSchema = z.enum(['chat', 'email', 'whatsapp', 'voice']);
export type ChannelType = z.infer<typeof channelTypeSchema>;

export const conversationStatusSchema = z.enum(['open', 'pending', 'resolved', 'hubspot_sent']);
export type ConversationStatus = z.infer<typeof conversationStatusSchema>;

export const conversationModeSchema = z.enum(['bot', 'human']);
export type ConversationMode = z.infer<typeof conversationModeSchema>;

export const conversationPrioritySchema = z.enum(['low', 'normal', 'high', 'urgent']);
export type ConversationPriority = z.infer<typeof conversationPrioritySchema>;

export const messageDirectionSchema = z.enum(['in', 'out']);
export type MessageDirection = z.infer<typeof messageDirectionSchema>;

export const senderTypeSchema = z.enum(['contact', 'agent', 'bot', 'system']);
export type SenderType = z.infer<typeof senderTypeSchema>;

export const contentTypeSchema = z.enum(['text', 'html', 'audio', 'image', 'file']);
export type ContentType = z.infer<typeof contentTypeSchema>;

export const processingStateSchema = z.enum(['pending', 'done', 'skipped']);
export type ProcessingState = z.infer<typeof processingStateSchema>;

export const handoffReasonSchema = z.enum([
  'low_confidence',
  'user_request',
  'keyword',
  'manual',
  'intake',
]);
export type HandoffReason = z.infer<typeof handoffReasonSchema>;

/**
 * Agent behavior mode (0011): draft_only = suggestions only, autopilot =
 * auto-send above the confidence threshold, intake_only = no RAG answer — just
 * ticketise the request and hand off ("reine Annahme").
 */
export const agentModeSchema = z.enum(['draft_only', 'autopilot', 'intake_only']);
export type AgentMode = z.infer<typeof agentModeSchema>;

/**
 * What an escalation (escalation keyword, customer wants a human, intake,
 * low confidence with handoff_enabled) DOES (Phase 12, 0031):
 * 'human' = live handoff (mode='human', status='pending'; voice transfer/
 * callback) — 'ticket' = open a ticket, confirm it to the customer, the bot
 * stays in control (no mode/status flip, voice never transfers).
 */
export const escalationTargetSchema = z.enum(['human', 'ticket']);
export type EscalationTarget = z.infer<typeof escalationTargetSchema>;

/**
 * Agent kind (0015): a voice agent serves ONLY voice channels, a text agent
 * everything else. Voice agents allow only intake_only|autopilot modes.
 */
export const agentKindSchema = z.enum(['text', 'voice']);
export type AgentKind = z.infer<typeof agentKindSchema>;

/**
 * Contact fields a voice agent actively asks the caller for during ticket
 * intake (agents.intake_fields, 0027). Array order = the order they are asked
 * in. Text agents ignore the setting (their contact data comes from extraction).
 */
export const INTAKE_FIELDS = ['name', 'phone', 'email', 'company'] as const;
export const intakeFieldSchema = z.enum(INTAKE_FIELDS);
export type IntakeField = z.infer<typeof intakeFieldSchema>;

/**
 * Normalize an intake_fields value from an untrusted boundary (DB row of
 * unknown migration state, FormData checkboxes): drop unknown values, dedupe,
 * and impose the canonical order. A non-array (missing column, null) falls back
 * to the pre-0027 hardcoded behavior (name + phone); an empty array is a valid
 * "ask nothing" choice and stays empty.
 */
export function sanitizeIntakeFields(value: unknown): IntakeField[] {
  if (!Array.isArray(value)) return ['name', 'phone'];
  const chosen = new Set(
    value.filter((v): v is IntakeField => intakeFieldSchema.safeParse(v).success)
  );
  return INTAKE_FIELDS.filter((f) => chosen.has(f));
}

/**
 * Channel KIND for quotas (0017) — the UI notion, finer than `type`: email
 * splits into 'form' (contact-form intake) and 'email' (forwarded mailbox),
 * chat splits into 'chat' (widget) and 'test'.
 */
export const channelKindSchema = z.enum(['form', 'email', 'whatsapp', 'voice', 'chat', 'test']);
export type ChannelKind = z.infer<typeof channelKindSchema>;

/** Phone number inventory/request lifecycle (0016; 'failed' since 0033 auto-provisioning). */
export const phoneNumberStatusSchema = z.enum([
  'requested',
  'provisioning',
  'failed',
  'active',
  'released',
]);
export type PhoneNumberStatus = z.infer<typeof phoneNumberStatusSchema>;

export const phoneNumberTypeSchema = z.enum(['local', 'mobile', 'national']);
export type PhoneNumberType = z.infer<typeof phoneNumberTypeSchema>;

/**
 * The number types a customer can actually be given. Twilio offers German
 * numbers only as `local` and `mobile` — there are no national (032) numbers
 * (the search answers 404, checked 2026-12-02). `national` stays in the stored
 * type for rows from before; it is not offered any more.
 */
export const ORDERABLE_PHONE_NUMBER_TYPES = ['local', 'mobile'] as const;
export const orderablePhoneNumberTypeSchema = z.enum(ORDERABLE_PHONE_NUMBER_TYPES);
export type OrderablePhoneNumberType = z.infer<typeof orderablePhoneNumberTypeSchema>;

/**
 * The local area our own regulatory bundle proves an address in (Novax Digital,
 * Hannover). A local (geographic) German number needs an address inside its
 * local area — so without the customer's own documents we can only give them
 * a number from here. Another area code needs a bundle in the customer's name
 * (docs/phase-9-voice.md, "Eigene Vorwahl").
 */
export const OPERATOR_LOCAL_AREA = { areaCode: '511', city: 'Hannover' } as const;

/** Does our own bundle cover this area code (without trunk zero)? Empty = any number. */
export function operatorCoversAreaCode(areaCode: string | null): boolean {
  return areaCode === null || areaCode === OPERATOR_LOCAL_AREA.areaCode;
}

/**
 * Area code for automatic provisioning (0033 phone_numbers.area_code): German
 * area code WITHOUT the trunk zero. Accepts "0511", "511", "+49 511", "0049511".
 * Empty → null (no restriction); anything else unparsable → 'invalid'.
 */
export function normalizeAreaCode(raw: string | null | undefined): string | null | 'invalid' {
  let digits = (raw ?? '').replace(/[\s\-/()]/g, '');
  if (digits.length === 0) return null;
  if (digits.startsWith('+49')) digits = digits.slice(3);
  else if (digits.startsWith('0049')) digits = digits.slice(4);
  if (digits.startsWith('0')) digits = digits.slice(1);
  return /^[1-9]\d{1,4}$/.test(digits) ? digits : 'invalid';
}

/** Best-effort area code from a customer's free-text wish ("Hannover (0511)" → "511"). */
export function areaCodeFromWish(wish: string | null | undefined): string | null {
  const match = /(?:^|[^\d+])0([1-9]\d{1,4})(?!\d)/.exec(wish ?? '');
  return match?.[1] ?? null;
}

export const kbSourceTypeSchema = z.enum(['url', 'file', 'text']);
export type KbSourceType = z.infer<typeof kbSourceTypeSchema>;

export const kbSourceStatusSchema = z.enum(['pending', 'indexed', 'error']);
export type KbSourceStatus = z.infer<typeof kbSourceStatusSchema>;

export const integrationTypeSchema = z.enum(['hubspot']);
export type IntegrationType = z.infer<typeof integrationTypeSchema>;

// --- integration sync rules ----------------------------------------------------

export const syncRulesSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('all') }),
  z.object({ mode: z.literal('channels'), channel_ids: z.array(z.uuid()) }),
  z.object({ mode: z.literal('manual') }),
]);
export type SyncRules = z.infer<typeof syncRulesSchema>;

// --- entities (DB row shapes at system boundaries) ------------------------------

export const organizationSchema = z.object({
  id: z.uuid(),
  name: z.string().min(1),
  slug: z.string().min(1),
  created_at: z.string(),
});
export type Organization = z.infer<typeof organizationSchema>;

export const orgMemberSchema = z.object({
  org_id: z.uuid(),
  user_id: z.uuid(),
  role: orgRoleSchema,
  created_at: z.string(),
});
export type OrgMember = z.infer<typeof orgMemberSchema>;

export const channelSchema = z.object({
  id: z.uuid(),
  org_id: z.uuid(),
  type: channelTypeSchema,
  name: z.string().min(1),
  config: z.record(z.string(), z.unknown()),
  /** Assigned AI agent (0011); null = no agent = no drafts, no auto-sends. */
  agent_id: z.uuid().nullable(),
  is_active: z.boolean(),
  created_at: z.string(),
});
export type Channel = z.infer<typeof channelSchema>;

/** AI agent entity (0011): identity/prompt + behavior, assigned to channels. */
export const agentSchema = z.object({
  id: z.uuid(),
  org_id: z.uuid(),
  name: z.string().min(1),
  /** Persona / system prompt ("Identität"); null = neutral default persona. */
  identity: z.string().nullable(),
  /** 0015: voice agents serve only voice channels, text agents everything else. */
  kind: agentKindSchema,
  mode: agentModeSchema,
  confidence_threshold: z.number().min(0).max(1),
  is_active: z.boolean(),
  created_at: z.string(),
});
export type Agent = z.infer<typeof agentSchema>;

export const contactSchema = z.object({
  id: z.uuid(),
  org_id: z.uuid(),
  name: z.string().nullable(),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  wa_id: z.string().nullable(),
  /** Company/organisation of the contact (0027). */
  company: z.string().nullable(),
  /**
   * Callback number stated by the caller when it differs from `phone` (0029).
   * `phone` stays the caller identity used for matching; this is where a
   * "please call me back on …" number lives.
   */
  callback_phone: z.string().nullable(),
  external_ids: z.record(z.string(), z.unknown()),
  created_at: z.string(),
});
export type Contact = z.infer<typeof contactSchema>;

export const conversationSchema = z.object({
  id: z.uuid(),
  org_id: z.uuid(),
  channel_id: z.uuid(),
  contact_id: z.uuid().nullable(),
  subject: z.string().nullable(),
  status: conversationStatusSchema,
  mode: conversationModeSchema,
  assignee_id: z.uuid().nullable(),
  priority: conversationPrioritySchema,
  last_message_at: z.string().nullable(),
  external_refs: z.record(z.string(), z.unknown()),
  /** 0050: started from a chat channel's "Test" tab (absent before the migration). */
  is_test: z.boolean().optional(),
  created_at: z.string(),
});
export type Conversation = z.infer<typeof conversationSchema>;

export const messageSchema = z.object({
  id: z.uuid(),
  org_id: z.uuid(),
  conversation_id: z.uuid(),
  channel_id: z.uuid(),
  direction: messageDirectionSchema,
  sender_type: senderTypeSchema,
  content: z.string(),
  content_type: contentTypeSchema,
  external_id: z.string().nullable(),
  metadata: z.record(z.string(), z.unknown()),
  processing_state: processingStateSchema.nullable(),
  created_at: z.string(),
});
export type Message = z.infer<typeof messageSchema>;
