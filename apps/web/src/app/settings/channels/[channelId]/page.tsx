// Channel DETAIL page (redesign, page type C — docs/design-redesign.md §5/§7):
// everything about ONE channel in sections — agent + status, name and the
// flavor-specific settings (voice tuning, widget theme + embed, WhatsApp
// webhook, intake address). Chat and voice channels have more than three
// sections and therefore page tabs (?tab=…). Actions return here via the
// validated returnTo field (plus the tab the form was on).
// A chat channel also has the tab "Test" (0050, docs/webchat-test.md): the real
// widget in a frame, usable while the channel is still a draft.
import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import type { ReactNode } from 'react';
import {
  TEST_PHASE_DAILY_MESSAGES,
  canAccessChannel,
  canViewArea,
  isAdminRole,
  loadOrgTestUsage,
  loadPaymentGate,
  testCapReached,
  type Channel,
} from '@zendori/core';
import { businessHoursSchema, hasConfiguredHours, type BusinessHours } from '@zendori/channels';
import { requireActiveOrg } from '@/lib/org';
import { channelFeeOf, formatChannelFee, loadChannelFees } from '@/lib/channel-fees';
import { channelKindOf } from '@/lib/channel-limits';
import { createSupabaseAdminClient } from '@/lib/supabase/admin';
import { createSupabaseServerClient } from '@/lib/supabase/server';
import { appUrl } from '@/lib/env';
import { href } from '@/lib/href';
import ActionForm from '@/components/ActionForm';
import ConfirmDeleteButton from '@/components/ConfirmDeleteButton';
import WidgetDesigner from '@/components/WidgetDesigner';
import WidgetTestFrame from '@/components/WidgetTestFrame';
import DismissibleBanners from '@/components/DismissibleBanners';
import NoAccessPanel from '@/components/NoAccessPanel';
import VoicePicker from '@/components/VoicePicker';
import GreetingSuggestion from '@/components/GreetingSuggestion';
import Badge from '@/components/ui/Badge';
import Button from '@/components/ui/Button';
import Callout from '@/components/ui/Callout';
import { Field, SettingRow } from '@/components/ui/Field';
import { CodeBlock, Section, Tabs } from '@/components/ui/Layout';
import Menu from '@/components/ui/Menu';
import PageHeader from '@/components/ui/PageHeader';
import {
  deleteChannel,
  updateConversationSplit,
  renameChannel,
  updateVoiceChannelSettings,
  updateWidgetTheme,
} from '../actions';
import {
  ActiveToggle,
  AgentSelect,
  FLAVOR_LABELS,
  FLAVOR_ROUTING_HINT,
  VOICE_LANGUAGES,
  channelFlavor,
  channelIdentifier,
  listAgentOptions,
  toIntakeChannelView,
  toVoiceChannelView,
  toWhatsappChannelView,
  toWidgetChannelView,
} from '../shared';

const SPLIT_PRESETS = [24, 72, 168];

/** "Nachfragen bei Stille" choices; a stored value outside them stays selectable. */
const IDLE_CHECK_PRESETS = [8, 12, 20];
function idleCheckChoices(current: number | null): number[] {
  return current === null || IDLE_CHECK_PRESETS.includes(current)
    ? IDLE_CHECK_PRESETS
    : [...IDLE_CHECK_PRESETS, current].sort((a, b) => a - b);
}

/** ids of the two long forms; their submit button sits in the save bar below. */
const VOICE_FORM_ID = 'voice-settings';
const THEME_FORM_ID = 'widget-theme';

type TabKey = 'general' | 'design' | 'test' | 'embed' | 'voice';
const CHAT_TABS: { key: TabKey; label: string }[] = [
  { key: 'general', label: 'Allgemein' },
  { key: 'design', label: 'Design' },
  { key: 'test', label: 'Test' },
  { key: 'embed', label: 'Einbetten' },
];
const VOICE_TABS: { key: TabKey; label: string }[] = [
  { key: 'general', label: 'Allgemein' },
  { key: 'voice', label: 'Sprachassistent' },
];

export default async function ChannelDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ channelId: string }>;
  searchParams: Promise<{ org?: string; error?: string; notice?: string; tab?: string }>;
}) {
  const { channelId } = await params;
  const { org, error, notice, tab } = await searchParams;
  const { orgId, orgs, role, access } = await requireActiveOrg(org);
  if (!canViewArea(access, 'channels')) return <NoAccessPanel title="Kanäle" />;
  const orgName = orgs.find((o) => o.id === orgId)?.name ?? 'Organisation';
  const isOwner = isAdminRole(role);
  const returnTo = `/settings/channels/${channelId}`;

  const supabase = await createSupabaseServerClient();
  const [{ data: channelData }, agentOptions, hoursRow] = await Promise.all([
    supabase.from('channels').select('*').eq('org_id', orgId).eq('id', channelId).maybeSingle(),
    listAgentOptions(orgId),
    supabase.from('org_settings').select('business_hours').eq('org_id', orgId).maybeSingle(),
  ]);
  if (!channelData) notFound();
  const channel = channelData as unknown as Channel;
  const flavor = channelFlavor(channel);
  // what this channel costs per month while it is active (0045); 0 = free
  const feeEur = channelFeeOf(await loadChannelFees(orgId), channelKindOf(channel));
  // what is missing before this channel may go live (0051); old test channels
  // reach no customer and are never held back
  const paymentGate = flavor === 'test' ? 'ok' : await loadPaymentGate(supabase, orgId);

  const { count: conversationCount } = await supabase
    .from('conversations')
    .select('id', { count: 'exact', head: true })
    .eq('org_id', orgId)
    .eq('channel_id', channelId);

  let businessHours: BusinessHours | null = null;
  const rawHours = (hoursRow.data as { business_hours: unknown } | null)?.business_hours;
  if (rawHours != null) {
    const parsedHours = businessHoursSchema.safeParse(rawHours);
    businessHours = parsedHours.success ? parsedHours.data : null;
  }
  const hoursConfigured = hasConfiguredHours(businessHours);

  const base = appUrl().replace(/\/+$/, '');
  const widget = flavor === 'chat' ? toWidgetChannelView(channel) : null;
  const vc = flavor === 'voice' ? toVoiceChannelView(channel) : null;

  // Page tabs only where there are more than three sections (chat, voice).
  const tabs = widget ? CHAT_TABS : vc ? VOICE_TABS : null;
  const activeTab: TabKey = tabs?.find((t) => t.key === tab)?.key ?? 'general';

  /** Hidden fields of every form on this page: where to return to, on which tab. */
  const formBase = (
    <>
      <input type="hidden" name="org" value={orgId} />
      <input type="hidden" name="channelId" value={channel.id} />
      <input type="hidden" name="returnTo" value={returnTo} />
      {activeTab === 'general' ? null : <input type="hidden" name="tab" value={activeTab} />}
    </>
  );

  const conversationSplitSection = (current: number | null): ReactNode => (
    <Section title="Unterhaltungen">
      <form action={updateConversationSplit}>
        {formBase}
        <SettingRow
          label="Neue Unterhaltung nach Inaktivität"
          help="Schreibt der Kontakt nach dieser Zeit erneut, beginnt ein neues Ticket. Unterhaltungen, die gerade auf euch warten, werden nie getrennt."
          htmlFor="split-hours"
        >
          <select
            id="split-hours"
            name="splitHours"
            defaultValue={current === null ? '' : String(current)}
            disabled={!isOwner}
          >
            <option value="">Aus — nie trennen</option>
            <option value="24">Nach 24 Stunden</option>
            <option value="72">Nach 3 Tagen</option>
            <option value="168">Nach 7 Tagen</option>
            {current !== null && !SPLIT_PRESETS.includes(current) ? (
              <option value={String(current)}>Nach {current} Stunden</option>
            ) : null}
          </select>
          <Button type="submit" disabled={!isOwner}>
            Speichern
          </Button>
        </SettingRow>
      </form>
    </Section>
  );

  // --- tab "Allgemein" (the whole page for channels without tabs) --------------

  let flavorSections: ReactNode = null;

  if (flavor === 'form' || flavor === 'email') {
    const intake = toIntakeChannelView(channel);
    flavorSections = (
      <Section
        title={flavor === 'form' ? 'Intake-Adresse' : 'Weiterleitungs-Adresse'}
        help={
          flavor === 'form'
            ? 'Diese Adresse als Empfänger (oder CC) im Kontaktformular der Website eintragen. Der echte Absender wird aus dem Formular-Inhalt gelesen.'
            : 'Im bestehenden Postfach eine Weiterleitung auf diese Adresse einrichten. Der echte Absender wird aus dem Weiterleitungs-Header übernommen.'
        }
      >
        <CodeBlock>{intake?.address}</CodeBlock>
      </Section>
    );
  } else if (flavor === 'whatsapp') {
    const wa = toWhatsappChannelView(channel);
    flavorSections = (
      <>
        <Section
          title="Webhook-URL"
          help="In der Twilio-Console bei der Nummer unter „A message comes in“ (POST) eintragen."
        >
          <CodeBlock>{`${base}/api/hooks/whatsapp/twilio`}</CodeBlock>
        </Section>
        {conversationSplitSection(wa?.splitHours ?? null)}
      </>
    );
  } else if (widget) {
    flavorSections = conversationSplitSection(widget.splitHours);
  } else if (flavor === 'webform') {
    // A built form's channel page is its builder (fields, design, embed,
    // forwarding, agent and status) — send every link to this channel there.
    // Only a channel that lost its forms row keeps this generic page.
    const { data: formRow } = await supabase
      .from('forms')
      .select('id')
      .eq('org_id', orgId)
      .eq('channel_id', channel.id)
      .maybeSingle();
    const formId = (formRow as { id?: string } | null)?.id;
    if (formId) {
      redirect(href(`/settings/forms/${formId}`, { org: orgId, error, notice }));
    }
  } else if (flavor === 'test') {
    flavorSections = (
      <Section
        title="Test-Channel"
        help="Nachrichten manuell einspeisen, um Inbox, KI und Zuweisung auszuprobieren."
      >
        <div>
          <Button href={href('/test-channel', { org: orgId })}>Zum Test-Channel</Button>
        </div>
      </Section>
    );
  }

  const generalTab = (
    <>
      <Section title="Agent und Status">
        <div>
          <SettingRow
            label="Agent"
            help="Ohne zugewiesenen Agenten werden Nachrichten nur in der Inbox gesammelt, es gibt keine KI-Antworten."
            htmlFor="channel-agent"
          >
            <AgentSelect
              orgId={orgId}
              channelId={channel.id}
              channelType={channel.type}
              agentId={channel.agent_id ?? null}
              agents={agentOptions}
              disabled={!isOwner}
              returnTo={returnTo}
              selectId="channel-agent"
            />
          </SettingRow>
          <SettingRow
            label="Kanal aktiv"
            help={
              !channel.is_active && paymentGate !== 'ok'
                ? `Entwurf: Der Kanal empfängt noch nichts. Live schalten kannst du ihn, sobald ${paymentGate === 'details' ? 'Rechnungsdaten und eine Zahlungsart hinterlegt sind' : 'eine Zahlungsart hinterlegt ist'}.${feeEur > 0 ? ` Aktiv kostet er ${formatChannelFee(feeEur)} pro Monat.` : ''}`
                : feeEur > 0
                  ? channel.is_active
                    ? `Kostet ${formatChannelFee(feeEur)} pro Monat, solange der Kanal aktiv ist. Inaktiv empfängt er nichts und kostet nichts.`
                    : `Entwurf: Der Kanal empfängt nichts und kostet nichts. Aktiv kostet er ${formatChannelFee(feeEur)} pro Monat.`
                  : undefined
            }
          >
            <ActiveToggle
              orgId={orgId}
              channelId={channel.id}
              isActive={channel.is_active}
              returnTo={returnTo}
              feeEur={feeEur}
              paymentGate={paymentGate}
            />
          </SettingRow>
        </div>
      </Section>

      <Section
        title="Name"
        help={`Nur eine Bezeichnung für dich. Die Zustellung läuft weiter über ${FLAVOR_ROUTING_HINT[flavor]}.`}
      >
        <form action={renameChannel}>
          {formBase}
          <Field label="Kanalname" htmlFor="channel-name">
            <div className="row">
              <input
                id="channel-name"
                className="grow"
                type="text"
                name="name"
                defaultValue={channel.name}
                required
                minLength={2}
                maxLength={120}
              />
              <Button type="submit">Namen speichern</Button>
            </div>
          </Field>
        </form>
      </Section>

      {flavorSections}
    </>
  );

  // --- tab "Design" / "Einbetten" (chat) ---------------------------------------

  // The designer renders every look option with a live preview of the real
  // widget; its controls carry the field names updateWidgetTheme reads.
  const designTab = widget ? (
    <form id={THEME_FORM_ID} action={updateWidgetTheme}>
      {formBase}
      <WidgetDesigner initial={widget.theme} />
    </form>
  ) : null;

  const embedTab = widget ? (
    <Section
      title="Embed-Code"
      help="Auf der Website vor dem schließenden </body>-Tag einfügen. Der Token ist öffentlich: Er identifiziert nur den Kanal und enthält keine Geheimnisse."
    >
      <CodeBlock>
        {`<script src="${base}/widget.js" data-zendori-token="${widget.publicToken}" async></script>`}
      </CodeBlock>
      <p className="muted small">
        Vorher ausprobieren:{' '}
        <Link href={href(returnTo, { org: orgId, tab: 'test' })}>Reiter „Test“</Link>
        {channel.is_active
          ? null
          : ' — der Kanal ist noch ein Entwurf, auf deiner Website erscheint der Chat erst, wenn du ihn aktivierst.'}
      </p>
    </Section>
  ) : null;

  // --- tab "Test" (chat) ---------------------------------------------------------

  let testTab: ReactNode = null;
  if (widget && activeTab === 'test') {
    // Before migration 0050 a test cannot be marked as one — say so instead of
    // showing a chat that fails on the first message.
    const { error: probeError } = await supabase.from('conversations').select('is_test').limit(1);
    const testReady = !probeError;
    const assignedAgent = agentOptions.find((a) => a.id === channel.agent_id) ?? null;
    const mayChat = canAccessChannel(access, channel.id);
    // Only worth a line when the agent can act in the customer's own system at
    // all (Phase 13). A failed lookup simply leaves the line out.
    let agentHasActions = false;
    if (assignedAgent) {
      const { count } = await supabase
        .from('agent_data_actions')
        .select('data_action_id', { count: 'exact', head: true })
        .eq('org_id', orgId)
        .eq('agent_id', assignedAgent.id);
      agentHasActions = (count ?? 0) > 0;
    }
    // The test phase of a self-registered organization (0051): tests cost
    // nothing, up to a number of messages in 24 hours. The function is not
    // callable by members — asked with the service role, behind the membership
    // check of this page. Unknown (before the migration) = no test phase.
    const adminClient = createSupabaseAdminClient();
    const testUsage = adminClient ? await loadOrgTestUsage(adminClient, orgId) : null;
    const inTestPhase = testUsage?.inTestPhase === true;
    const testCapUsedUp = testCapReached(testUsage, false);

    let agentHint: ReactNode;
    if (!assignedAgent) {
      agentHint = (
        <Callout tone="warn" title="Kein Agent zugewiesen">
          Ohne Agenten antwortet im Chat niemand automatisch, deine Nachrichten landen nur in der
          Inbox. Einen Agenten weist du unter{' '}
          <Link href={href(returnTo, { org: orgId })}>Allgemein</Link> zu.
        </Callout>
      );
    } else if (assignedAgent.mode === 'intake_only') {
      agentHint = (
        <Callout title={`„${assignedAgent.name}“ nimmt Anliegen nur auf`}>
          Dieser Agent beantwortet Fragen nicht selbst (Reine Annahme). Im Test siehst du, was ein
          Besucher darauf zu sehen bekommt.
        </Callout>
      );
    } else if (!assignedAgent.is_active || assignedAgent.mode !== 'autopilot') {
      agentHint = (
        <Callout
          title={
            assignedAgent.is_active
              ? `„${assignedAgent.name}“ schreibt im Betrieb nur Entwürfe`
              : `„${assignedAgent.name}“ ist pausiert`
          }
        >
          Im Test antwortet der Agent trotzdem direkt im Chat, damit du ihn ausprobieren kannst.
          {assignedAgent.is_active
            ? ' Auf deiner Website gehen seine Antworten erst raus, wenn er auf „Autopilot“ steht.'
            : ' Auf deiner Website antwortet er erst, wenn du ihn wieder einschaltest.'}
        </Callout>
      );
    } else {
      agentHint = (
        <p className="muted small">
          Es antwortet „{assignedAgent.name}“, so wie später auf deiner Website.
        </p>
      );
    }

    testTab = (
      <div className="wt">
        <div className="wt-info">
          <Section
            title="Chat ausprobieren"
            help="Rechts läuft das echte Chat-Fenster dieses Kanals, mit deinem Design. Schreib hinein wie ein Besucher deiner Website."
          >
            <div className="stack">
              {channel.is_active ? null : (
                <Callout title="Der Kanal ist noch ein Entwurf">
                  Auf deiner Website ist der Chat noch nicht erreichbar. Testen kannst du ihn hier
                  trotzdem schon.
                </Callout>
              )}
              {agentHint}
              {testCapUsedUp ? (
                <Callout tone="warn" title="Tageslimit für Tests erreicht">
                  In den letzten 24 Stunden sind {TEST_PHASE_DAILY_MESSAGES} Testnachrichten
                  eingegangen. Der Agent antwortet wieder, sobald die ältesten davon länger als 24
                  Stunden zurückliegen. Mit dem ersten Live-Kanal entfällt das Limit.
                </Callout>
              ) : null}
            </div>
          </Section>
          <Section title="Was ein Test auslöst">
            <ul className="steps">
              <li>
                Das Gespräch steht in der Inbox, mit dem Kennzeichen „Test“. Von dort kannst du auch
                als Mitarbeiter antworten.
              </li>
              <li>
                Es entstehen keine Tickets, keine E-Mails ans Team und keine Einträge in HubSpot
                oder einem angebundenen Endsystem.
              </li>
              {inTestPhase ? (
                <li>
                  Solange noch kein Kanal live ist, sind Tests kostenlos: bis zu{' '}
                  {TEST_PHASE_DAILY_MESSAGES} Nachrichten in 24 Stunden (bisher{' '}
                  {Math.min(testUsage?.messagesLastDay ?? 0, TEST_PHASE_DAILY_MESSAGES)}). Ab dem
                  ersten Live-Kanal zählen die Antworten der KI zum Verbrauch, und das Limit
                  entfällt.
                </li>
              ) : (
                <li>Die Antworten der KI zählen wie gewohnt zum Verbrauch.</li>
              )}
              {agentHasActions ? (
                <li>
                  Aktionen, die in eurem Endsystem etwas ändern, führt der Agent im Test nie von
                  selbst aus. Sie warten in der Inbox auf „Ausführen“.
                </li>
              ) : null}
            </ul>
            {canViewArea(access, 'inbox') ? (
              <div>
                <Button href={href('/inbox', { org: orgId, channel: channel.id })} size="sm">
                  Gespräche dieses Kanals in der Inbox
                </Button>
              </div>
            ) : null}
          </Section>
        </div>
        {!testReady ? (
          <Callout tone="warn" title="Der Test ist noch nicht freigeschaltet">
            Dafür fehlt noch ein Update der Datenbank (Migration 0050). Danach erscheint hier das
            Chat-Fenster.
          </Callout>
        ) : !mayChat ? (
          <Callout title="Kein Zugriff auf diesen Kanal">
            Dein Zugang ist auf andere Kanäle beschränkt. Einen Test kann ein Inhaber oder Admin
            starten.
          </Callout>
        ) : (
          <WidgetTestFrame
            src={href('/widget-test', { org: orgId, channel: channel.id })}
            publicToken={widget.publicToken}
          />
        )}
      </div>
    );
  }

  // --- tab "Sprachassistent" (voice) -------------------------------------------

  let voiceTab: ReactNode = null;
  if (vc) {
    const assignedAgent = agentOptions.find((a) => a.id === vc.agentId) ?? null;
    const greetingAgentMode: 'answer' | 'intake' | null = assignedAgent
      ? assignedAgent.mode === 'autopilot'
        ? 'answer'
        : 'intake'
      : null;
    voiceTab = (
      // ActionForm: errors show at the form, success loads the page anew —
      // a redirect back here left the page blank in the production build (§12)
      <ActionForm id={VOICE_FORM_ID} action={updateVoiceChannelSettings}>
        {formBase}
        {/* the action is owner-gated — read-only for members instead of a
            data-losing rejection on submit */}
        <fieldset disabled={!isOwner} className="fieldset-plain fieldset-plain--contents">
          <Section title="Ansagen">
            <div className="stack">
              <Field label="Begrüßung" htmlFor="voice-greeting">
                <input
                  id="voice-greeting"
                  name="greeting"
                  type="text"
                  maxLength={500}
                  defaultValue={vc.greeting}
                  placeholder="Leer = der Agent begrüßt frei"
                />
                <GreetingSuggestion
                  inputId="voice-greeting"
                  companyName={orgName}
                  agentMode={greetingAgentMode}
                />
              </Field>
              <SettingRow
                label="Anrufer darf die Begrüßung unterbrechen"
                help="Standard: aus. Dann wird die Begrüßung immer vollständig gesprochen, auch wenn der Anrufer hineinredet."
                htmlFor="voice-greeting-int"
              >
                <input
                  id="voice-greeting-int"
                  name="greetingInterruptible"
                  type="checkbox"
                  className="switch"
                  defaultChecked={vc.greetingInterruptible}
                />
              </SettingRow>
              <Field
                label="Verabschiedung"
                htmlFor="voice-farewell"
                help="Der Assistent spricht diesen Satz garantiert, bevor aufgelegt wird. Kein Anruf endet abrupt."
              >
                <input
                  id="voice-farewell"
                  name="farewell"
                  type="text"
                  maxLength={500}
                  defaultValue={vc.farewell}
                  placeholder="Leer = „Vielen Dank für Ihren Anruf. Auf Wiederhören!“"
                />
              </Field>
            </div>
          </Section>

          <Section title="Stimme und Sprache">
            <div className="stack">
              <Field label="Stimme" htmlFor="voice-voice">
                <VoicePicker id="voice-voice" name="voice" defaultVoice={vc.voice} />
              </Field>
              <Field
                label="Sprache des Voice-Agents"
                htmlFor="voice-language"
                help="Gesprächs- und Erkennungssprache. Spricht der Anrufer eine andere Sprache, wechselt der Assistent automatisch."
              >
                <select id="voice-language" name="languageHint" defaultValue={vc.languageHint}>
                  {VOICE_LANGUAGES.map((l) => (
                    <option key={l.code} value={l.code}>
                      {l.label}
                    </option>
                  ))}
                </select>
              </Field>
              <Field
                label="Fachbegriffe"
                htmlFor="voice-keyterms"
                help="Kommagetrennt. Sie verbessern die Erkennung."
              >
                <input
                  id="voice-keyterms"
                  name="keyterms"
                  type="text"
                  maxLength={4000}
                  defaultValue={vc.keyterms}
                  placeholder="z. B. Produktnamen, Markennamen"
                />
              </Field>
              <Field
                label="Aussprache"
                htmlFor="voice-pronunciations"
                help="Eine Zeile je Wort: so geschrieben = so gesprochen. Gilt nur für die Stimme, im Gesprächsverlauf bleibt die richtige Schreibweise stehen."
              >
                <textarea
                  id="voice-pronunciations"
                  name="pronunciations"
                  rows={4}
                  maxLength={12000}
                  defaultValue={vc.pronunciations}
                  placeholder={'z. B.\nZendori = Sendori\nGmbH = Geh Em Beh Ha'}
                />
              </Field>
              <Field label="Sprechtempo (0,7–1,5)" htmlFor="voice-speed">
                <input
                  id="voice-speed"
                  name="speechSpeed"
                  type="number"
                  step="0.05"
                  min="0.7"
                  max="1.5"
                  defaultValue={vc.speechSpeed}
                />
              </Field>
            </div>
          </Section>

          <Section title="Gesprächsverhalten">
            <div className="stack">
              <Field
                label="Antworten"
                htmlFor="voice-reasoning"
                help="Gründlich: der Assistent überlegt vor jeder Antwort kurz, das hilft bei Rückfragen, Regeln und Aktionen. Schnell: er antwortet sofort, spürbar flotter, aber weniger sorgfältig."
              >
                <select id="voice-reasoning" name="reasoning" defaultValue={vc.reasoning}>
                  <option value="high">Gründlich (Standard)</option>
                  <option value="none">Schnell</option>
                </select>
              </Field>
              <Field
                label="Nachfragen bei Stille"
                htmlFor="voice-idle"
                help="Sagt der Anrufer eine Weile nichts, fragt der Assistent nach, ob er noch da ist. Bleibt es dreimal still, verabschiedet er sich und legt auf."
              >
                <select
                  id="voice-idle"
                  name="idleCheckSeconds"
                  defaultValue={String(vc.idleCheckSeconds ?? 0)}
                >
                  <option value="0">Aus</option>
                  {idleCheckChoices(vc.idleCheckSeconds).map((seconds) => (
                    <option key={seconds} value={String(seconds)}>
                      Nach {seconds} Sekunden
                    </option>
                  ))}
                </select>
              </Field>
            </div>
          </Section>

          <Section title="Weiterleitung an einen Menschen">
            {/* 0018: honest transfer status at a glance */}
            <div className="row">
              <Badge tone={vc.transferNumber ? 'success' : 'warn'}>
                {vc.transferNumber ? 'Live-Weiterleitung aktiv' : 'Nur Rückruf-Ticket'}
              </Badge>
              <span className="muted small">
                {vc.transferNumber
                  ? hoursConfigured
                    ? `An ${vc.transferNumber} innerhalb der Geschäftszeiten — außerhalb: Rückruf-Ticket.`
                    : `An ${vc.transferNumber}, jederzeit — keine Geschäftszeiten gepflegt.`
                  : 'Ohne Transfer-Nummer werden Übergaben als Rückruf-Ticket aufgenommen.'}
              </span>
            </div>
            <Field
              label="Transfer-Nummer"
              htmlFor="voice-transfer"
              help="Optional. Leer lassen: Übergaben werden als Rückruf-Ticket aufgenommen."
            >
              <input
                id="voice-transfer"
                name="transferNumber"
                type="text"
                defaultValue={vc.transferNumber}
                placeholder="+49301234567"
              />
            </Field>
          </Section>

          <Section title="Aufzeichnung">
            <SettingRow
              label="Anrufe aufzeichnen"
              help="Der Assistent spricht zu Gesprächsbeginn einen Aufzeichnungshinweis (gesetzlich erforderlich, § 201 StGB). Die Aufnahme erscheint nach dem Anruf als Anhang in der Konversation und wird in der EU gespeichert."
              htmlFor="voice-recording"
            >
              <input
                id="voice-recording"
                name="recordingEnabled"
                type="checkbox"
                className="switch"
                defaultChecked={vc.recordingEnabled}
              />
            </SettingRow>
          </Section>
        </fieldset>
      </ActionForm>
    );
  }

  // --- save bar of the two long forms (their button lives outside the form) ----

  let saveBar: ReactNode = null;
  if (activeTab === 'voice') {
    saveBar = isOwner ? (
      <Button type="submit" form={VOICE_FORM_ID} variant="primary">
        Voice-Einstellungen speichern
      </Button>
    ) : (
      <span className="muted small">Nur Inhaber können die Voice-Einstellungen ändern.</span>
    );
  } else if (activeTab === 'design') {
    saveBar = isOwner ? (
      <Button type="submit" form={THEME_FORM_ID} variant="primary">
        Design speichern
      </Button>
    ) : (
      <span className="muted small">Nur Inhaber können das Design ändern.</span>
    );
  }

  const identifier = channelIdentifier(channel);
  // only real routing identifiers are worth showing next to the type
  const showIdentifier = ['form', 'email', 'whatsapp', 'voice'].includes(flavor);
  const conversationsText =
    conversationCount === 1
      ? 'der 1 zugehörigen Konversation'
      : `aller ${conversationCount ?? 0} zugehörigen Konversationen`;

  return (
    <div className="page">
      <PageHeader
        breadcrumb={[
          { label: 'Kanäle', href: href('/settings/channels', { org: orgId }) },
          { label: channel.name },
        ]}
        title={channel.name}
        badges={
          channel.is_active ? (
            <Badge tone="success" dot>
              Aktiv
            </Badge>
          ) : (
            <Badge tone="muted" dot>
              Inaktiv
            </Badge>
          )
        }
        subtitle={
          showIdentifier ? (
            <>
              {FLAVOR_LABELS[flavor]} · <span className="mono">{identifier}</span>
            </>
          ) : (
            FLAVOR_LABELS[flavor]
          )
        }
        actions={
          // built forms are deleted on their own page (name confirmation there)
          isOwner && flavor !== 'webform' ? (
            <Menu>
              <p className="menu-note">
                Löschen ist unwiderruflich und entfernt den Kanal samt {conversationsText},
                Nachrichten und Notizen.
              </p>
              <form action={deleteChannel}>
                <input type="hidden" name="org" value={orgId} />
                <input type="hidden" name="channelId" value={channel.id} />
                <ConfirmDeleteButton
                  inMenu
                  label="Kanal löschen"
                  confirmLabel="Endgültig löschen"
                />
              </form>
            </Menu>
          ) : null
        }
        tabs={
          tabs ? (
            <Tabs
              label="Bereiche des Kanals"
              items={tabs.map((t) => ({
                label: t.label,
                href: href(returnTo, { org: orgId, tab: t.key === 'general' ? undefined : t.key }),
                active: t.key === activeTab,
              }))}
            />
          ) : undefined
        }
      />

      <div className="page-body">
        <DismissibleBanners error={error} notice={notice} />
        {/* design and test need room for the widget next to the text */}
        <div className={activeTab === 'design' || activeTab === 'test' ? 'wd-page' : 'form-narrow'}>
          {activeTab === 'design'
            ? designTab
            : activeTab === 'test'
              ? testTab
              : activeTab === 'embed'
                ? embedTab
                : activeTab === 'voice'
                  ? voiceTab
                  : generalTab}
        </div>
      </div>

      {saveBar ? <div className="save-bar">{saveBar}</div> : null}
    </div>
  );
}
