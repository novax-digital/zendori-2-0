// Shared pieces of the two-level channels UI (list + detail, owner 2026-07-24):
// config extractors per channel flavor, the ActiveToggle/AgentSelect mini-forms
// (own <form>s — must never nest inside another form) and small option lists.
import {
  PAYMENT_GATE_MESSAGES,
  type AgentKind,
  type AgentMode,
  type Channel,
  type PaymentGate,
} from '@zendori/core';
import { href } from '@/lib/href';
import { createSupabaseServerClient } from '@/lib/supabase/server';
import { normalizeWidgetTheme, type WidgetTheme } from '@zendori/channels/chat-theme';
import { formatPronunciations, voiceChannelConfigSchema } from '@zendori/channels';
import ActivateWithFee from '@/components/ActivateWithFee';
import Button from '@/components/ui/Button';
import { setChannelActive, setChannelAgent } from './actions';

export type AgentOption = {
  id: string;
  name: string;
  is_active: boolean;
  kind: AgentKind;
  mode: AgentMode;
};

export async function listAgentOptions(orgId: string): Promise<AgentOption[]> {
  const supabase = await createSupabaseServerClient();
  const { data } = await supabase
    .from('agents')
    .select('id, name, is_active, kind, mode')
    .eq('org_id', orgId)
    .order('created_at', { ascending: true });
  return (data ?? []) as AgentOption[];
}

// --- flavor views -------------------------------------------------------------

export type ChannelFlavor =
  | 'webform'
  | 'form'
  | 'email'
  | 'whatsapp'
  | 'voice'
  | 'chat'
  | 'test';

export const FLAVOR_LABELS: Record<ChannelFlavor, string> = {
  webform: 'Formular',
  form: 'Formular-Weiterleitung',
  email: 'E-Mail-Weiterleitung',
  whatsapp: 'WhatsApp',
  voice: 'Telefon',
  chat: 'Chat-Widget',
  test: 'Test',
};

/**
 * What actually routes messages to this channel — used to reassure the user that
 * renaming is only a label change and cannot break delivery.
 */
export const FLAVOR_ROUTING_HINT: Record<ChannelFlavor, string> = {
  webform: 'den Einbettungs-Code des Formulars',
  form: 'die hinterlegte Intake-Adresse',
  email: 'die hinterlegte Intake-Adresse',
  whatsapp: 'die verbundene WhatsApp-Nummer',
  voice: 'die verbundene Rufnummer',
  chat: 'den Einbettungs-Code der Website',
  test: 'den Test-Kanal',
};

export type WidgetChannelView = {
  id: string;
  name: string;
  publicToken: string;
  theme: WidgetTheme;
  splitHours: number | null;
  isActive: boolean;
  agentId: string | null;
};

/** Extracts the widget config from a channel row; returns null for non-widget channels. */
export function toWidgetChannelView(channel: Channel): WidgetChannelView | null {
  const config = channel.config as {
    widget?: unknown;
    public_token?: unknown;
    theme?: unknown;
    conversation_split_hours?: unknown;
  };
  if (config.widget !== true || typeof config.public_token !== 'string') return null;
  return {
    id: channel.id,
    name: channel.name,
    publicToken: config.public_token,
    // complete and safe whatever is stored (old three-field themes included)
    theme: normalizeWidgetTheme(config.theme),
    splitHours:
      typeof config.conversation_split_hours === 'number' ? config.conversation_split_hours : null,
    isActive: channel.is_active,
    agentId: channel.agent_id ?? null,
  };
}

export type WebformChannelView = {
  id: string;
  name: string;
  isActive: boolean;
  agentId: string | null;
};

/** Extracts a form-builder channel (email + config.builderForm); null otherwise. */
export function toWebformChannelView(channel: Channel): WebformChannelView | null {
  if (channel.type !== 'email') return null;
  const config = channel.config as { builderForm?: unknown };
  if (config.builderForm !== true) return null;
  return {
    id: channel.id,
    name: channel.name,
    isActive: channel.is_active,
    agentId: channel.agent_id ?? null,
  };
}

export type TestChannelView = {
  id: string;
  name: string;
  isActive: boolean;
  agentId: string | null;
};

/** Extracts a manual test channel (type=chat, config.test); null otherwise. */
export function toTestChannelView(channel: Channel): TestChannelView | null {
  if (channel.type !== 'chat') return null;
  const config = channel.config as { test?: unknown };
  if (config.test !== true) return null;
  return {
    id: channel.id,
    name: channel.name,
    isActive: channel.is_active,
    agentId: channel.agent_id ?? null,
  };
}

export type IntakeChannelView = {
  id: string;
  name: string;
  address: string;
  purpose: 'form' | 'forwarded_email';
  isActive: boolean;
  agentId: string | null;
};

/** Extracts an inbound-email intake channel; returns null for other channels.
 *  Builder-form channels (config.builderForm, Phase 10) have their own flavor. */
export function toIntakeChannelView(channel: Channel): IntakeChannelView | null {
  if (channel.type !== 'email') return null;
  const config = channel.config as {
    mode?: unknown;
    address?: unknown;
    purpose?: unknown;
    builderForm?: unknown;
  };
  if (config.builderForm === true) return null;
  if (config.mode !== 'inbound' || typeof config.address !== 'string') return null;
  return {
    id: channel.id,
    name: channel.name,
    address: config.address,
    // legacy rows without a purpose are contact-form intakes
    purpose: config.purpose === 'forwarded_email' ? 'forwarded_email' : 'form',
    isActive: channel.is_active,
    agentId: channel.agent_id ?? null,
  };
}

export type WhatsappChannelView = {
  id: string;
  name: string;
  sender: string;
  splitHours: number | null;
  isActive: boolean;
  agentId: string | null;
};

/** Extracts a Twilio WhatsApp channel; returns null for other channels/providers. */
export function toWhatsappChannelView(channel: Channel): WhatsappChannelView | null {
  if (channel.type !== 'whatsapp') return null;
  const config = channel.config as {
    provider?: unknown;
    sender?: unknown;
    conversationSplitHours?: unknown;
  };
  if (config.provider !== 'twilio' || typeof config.sender !== 'string') return null;
  return {
    id: channel.id,
    name: channel.name,
    sender: config.sender,
    splitHours:
      typeof config.conversationSplitHours === 'number' ? config.conversationSplitHours : null,
    isActive: channel.is_active,
    agentId: channel.agent_id ?? null,
  };
}

export type VoiceChannelView = {
  id: string;
  name: string;
  phoneNumber: string;
  greeting: string;
  greetingInterruptible: boolean;
  farewell: string;
  voice: string;
  languageHint: string;
  keyterms: string;
  speechSpeed: number;
  /** "Schreibweise = Aussprache", one per line (textarea value). */
  pronunciations: string;
  /** Silence check-in in seconds; null = off. */
  idleCheckSeconds: number | null;
  reasoning: 'high' | 'none';
  transferNumber: string;
  recordingEnabled: boolean;
  isActive: boolean;
  agentId: string | null;
};

// The Grok Voice 3.0 options read through the worker's own schema (shape
// fields only), so the form shows exactly what a call would use.
const voiceOptionsSchema = voiceChannelConfigSchema.pick({
  pronunciations: true,
  idleCheckSeconds: true,
  reasoning: true,
});

/** Extracts a voice channel; null for other channels. */
export function toVoiceChannelView(channel: Channel): VoiceChannelView | null {
  if (channel.type !== 'voice') return null;
  const config = channel.config as {
    provider?: unknown;
    phoneNumber?: unknown;
    greeting?: unknown;
    greetingInterruptible?: unknown;
    farewell?: unknown;
    voice?: unknown;
    languageHint?: unknown;
    keyterms?: unknown;
    speechSpeed?: unknown;
    transferNumber?: unknown;
    recordingEnabled?: unknown;
  };
  if (config.provider !== 'xai' || typeof config.phoneNumber !== 'string') return null;
  return {
    id: channel.id,
    name: channel.name,
    phoneNumber: config.phoneNumber,
    greeting: typeof config.greeting === 'string' ? config.greeting : '',
    greetingInterruptible: config.greetingInterruptible === true,
    farewell: typeof config.farewell === 'string' ? config.farewell : '',
    voice: typeof config.voice === 'string' ? config.voice : 'eve',
    languageHint: typeof config.languageHint === 'string' ? config.languageHint : 'de',
    keyterms: Array.isArray(config.keyterms)
      ? config.keyterms.filter((k): k is string => typeof k === 'string').join(', ')
      : '',
    speechSpeed: typeof config.speechSpeed === 'number' ? config.speechSpeed : 1.0,
    ...voiceOptionsView(channel.config),
    transferNumber: typeof config.transferNumber === 'string' ? config.transferNumber : '',
    recordingEnabled: config.recordingEnabled === true,
    isActive: channel.is_active,
    agentId: channel.agent_id ?? null,
  };
}

function voiceOptionsView(
  raw: unknown
): Pick<VoiceChannelView, 'pronunciations' | 'idleCheckSeconds' | 'reasoning'> {
  const parsed = voiceOptionsSchema.safeParse(raw);
  // an unreadable value shows the default (saving rewrites it)
  const options = parsed.success
    ? parsed.data
    : { pronunciations: [], idleCheckSeconds: undefined, reasoning: 'high' as const };
  return {
    pronunciations: formatPronunciations(options.pronunciations),
    idleCheckSeconds: options.idleCheckSeconds ?? null,
    reasoning: options.reasoning,
  };
}

/** The flavor of a raw channel row (drives labels, list identity, detail layout). */
export function channelFlavor(channel: Channel): ChannelFlavor {
  if (channel.type === 'voice') return 'voice';
  if (channel.type === 'whatsapp') return 'whatsapp';
  if (channel.type === 'email') {
    if ((channel.config as { builderForm?: unknown }).builderForm === true) return 'webform';
    return toIntakeChannelView(channel)?.purpose === 'forwarded_email' ? 'email' : 'form';
  }
  // chat: widget or test
  return (channel.config as { test?: unknown }).test === true ? 'test' : 'chat';
}

/** The identifying detail shown in the overview (address, number, token …). */
export function channelIdentifier(channel: Channel): string {
  const flavor = channelFlavor(channel);
  if (flavor === 'form' || flavor === 'email') {
    return toIntakeChannelView(channel)?.address ?? '—';
  }
  if (flavor === 'whatsapp') return toWhatsappChannelView(channel)?.sender ?? '—';
  if (flavor === 'voice') return toVoiceChannelView(channel)?.phoneNumber ?? '—';
  if (flavor === 'chat') return 'Widget-Embed';
  if (flavor === 'webform') return 'Formular-Embed';
  return 'manuell';
}

/** Conversation languages offered for voice channels (ASR hint + spoken language). */
export const VOICE_LANGUAGES: { code: string; label: string }[] = [
  { code: 'de', label: 'Deutsch' },
  { code: 'en', label: 'Englisch' },
  { code: 'fr', label: 'Französisch' },
  { code: 'es', label: 'Spanisch' },
  { code: 'it', label: 'Italienisch' },
  { code: 'nl', label: 'Niederländisch' },
  { code: 'pl', label: 'Polnisch' },
  { code: 'tr', label: 'Türkisch' },
];

const feeFormat = new Intl.NumberFormat('de-DE', { style: 'currency', currency: 'EUR' });

/**
 * Per-channel Aktiv/Inaktiv toggle — one click flips is_active. An inactive
 * channel whose kind costs a monthly fee (`feeEur`, migration 0045) is the
 * exception: the click first says what activating costs (ActivateWithFee).
 *
 * A draft that cannot go live yet because billing details or payment method
 * are missing (`paymentGate`, migration 0051) shows the way there instead of a
 * switch that would only fail.
 */
export function ActiveToggle({
  orgId,
  channelId,
  isActive,
  returnTo,
  feeEur = 0,
  paymentGate,
}: {
  orgId: string;
  channelId: string;
  isActive: boolean;
  /** Detail-page path to return to (validated in the action). */
  returnTo?: string;
  /** What this channel costs per month while it is active; 0 = free. */
  feeEur?: number;
  /** What is missing before a channel of this organization may go live. */
  paymentGate?: PaymentGate;
}) {
  if (!isActive && paymentGate && paymentGate !== 'ok') {
    return (
      <Button
        href={href('/settings/billing', { org: orgId, tab: 'details' })}
        size="sm"
        title={PAYMENT_GATE_MESSAGES[paymentGate]}
      >
        {paymentGate === 'details' ? 'Zahlungsdaten hinterlegen' : 'Zahlungsart hinterlegen'}
      </Button>
    );
  }
  return (
    <form action={setChannelActive}>
      <input type="hidden" name="org" value={orgId} />
      <input type="hidden" name="channelId" value={channelId} />
      <input type="hidden" name="active" value={isActive ? 'false' : 'true'} />
      {returnTo ? <input type="hidden" name="returnTo" value={returnTo} /> : null}
      {!isActive && feeEur > 0 ? (
        <ActivateWithFee feeText={feeFormat.format(feeEur)} />
      ) : (
        // a switch that is a submit button: one click posts the opposite state
        <button
          type="submit"
          role="switch"
          aria-checked={isActive}
          aria-label="Kanal aktiv"
          className="switch-btn"
          title={
            isActive
              ? feeEur > 0
                ? `Aktiv (${feeFormat.format(feeEur)} pro Monat) — klicken zum Deaktivieren`
                : 'Aktiv — klicken zum Deaktivieren'
              : 'Inaktiv — klicken zum Aktivieren'
          }
        />
      )}
    </form>
  );
}

/**
 * Per-channel agent assignment (0011). Its own <form> — must never be nested
 * inside another form (invalid HTML). 0015: only agents of the matching kind
 * are offered — voice channels take voice agents, everything else text agents.
 */
export function AgentSelect({
  orgId,
  channelId,
  channelType,
  agentId,
  agents,
  disabled,
  returnTo,
  selectId,
}: {
  orgId: string;
  channelId: string;
  channelType: Channel['type'];
  agentId: string | null;
  agents: AgentOption[];
  /** Non-owners see the assignment read-only (setChannelAgent is owner-gated). */
  disabled: boolean;
  /** Detail-page path to return to (validated in the action). */
  returnTo?: string;
  /** id of the <select>, so a surrounding SettingRow label can point at it. */
  selectId?: string;
}) {
  const requiredKind: AgentKind = channelType === 'voice' ? 'voice' : 'text';
  const eligible = agents.filter((a) => a.kind === requiredKind);
  return (
    <form action={setChannelAgent} className="row">
      <input type="hidden" name="org" value={orgId} />
      <input type="hidden" name="channelId" value={channelId} />
      {returnTo ? <input type="hidden" name="returnTo" value={returnTo} /> : null}
      <select
        id={selectId}
        name="agentId"
        defaultValue={agentId ?? ''}
        aria-label={selectId ? undefined : 'Agent'}
        disabled={disabled}
        className="chan-agent-select"
      >
        <option value="">Kein Agent (keine KI-Antworten)</option>
        {eligible.map((agent) => (
          <option key={agent.id} value={agent.id}>
            {agent.name}
            {agent.is_active ? '' : ' (pausiert)'}
          </option>
        ))}
      </select>
      {disabled ? null : <Button type="submit">Agent zuweisen</Button>}
    </form>
  );
}
