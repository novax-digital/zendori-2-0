# CLAUDE.md — Zendori v2 (Clean Rebuild)

## 1. Mission

Zendori v2 ist eine eigenständige, mandantenfähige Multichannel-Kundensupport-Plattform.
Kein Chatwoot, kein Fremd-Helpdesk — alles eigene Lösung. Ziel aller Kanäle ist immer die eigene Shared Inbox.

Kern-Features:

- **Kanäle:** Website-Chat-Widget, E-Mail (Inbound-Adressen als universeller Intake + später angebundene Postfächer), WhatsApp, Telefon (Voice, letzte Phase)
- **Universeller Formular-Intake:** Kontaktformulare beliebiger Websites senden einfach an eine generierte Zendori-Inbound-Adresse (Empfänger oder CC) — kein Code auf der Kundenseite nötig. Zusätzlich **Formular-Builder (Phase 10):** in Zendori gestaltete Formulare mit Embed-Code, eigenem Submission-Endpoint (`/api/forms/*`) und E-Mail-Weiterleitung jeder Einsendung an bis zu 10 hinterlegte Adressen
- **Shared Inbox:** ein Posteingang für alle Kanäle, Team-Zuweisung, interne Notizen, Status
- **Wissensdatenbank:** pro Kunde (Org), Quellen: URL-Crawl, Dateien, manuelle Texte → RAG
- **KI-Agent:** klassifiziert, extrahiert (Ticketisierung), beantwortet mit RAG, Confidence-Gate
- **Human Handoff:** Bot → Mensch nahtlos, Mensch → Bot zurück
- **Mandantenfähig:** jeder Zendori-Kunde = eine Organization, strikt getrennt (RLS)
- **Integrationen:** optionaler HubSpot-Ticket-Sync mit Regeln pro Org/Kanal (Ablösung der bestehenden Zendori-Bridge); **API-Integration (Phase 13)** für eigene Endsysteme des Kunden: Data Actions der KI-Agenten, signierte Ereignisse an das Endsystem und eine Zendori-API für den Rückweg (2-Way-Sync); **MCP-Verbindungen (Phase 14a):** Werkzeuge eines MCP-Servers des Kunden als Data Actions importieren
- **Abrechnung:** Zendori rechnet (Preislisten, Pakete, Verbrauchsbuch) und **stellt die Rechnungen selbst (Phase 15b)** — eigenes PDF, eigener Nummernkreis, für jeden Kunden. **Stripe kassiert (Phase 15)** nur: Zahlungsart hinterlegen, später Einzug. Optional pro Kunde, vom Betreiber eingeschaltet
- **Selbst-Anmeldung (Phase 16):** Kunden registrieren sich selbst (`/register`: Name, Unternehmen, E-Mail, Pflicht-Häkchen), bestätigen per Link, setzen ihr Passwort und arbeiten sofort. Danach führt ein **Einrichtungs-Assistent (16c)** durch drei überspringbare Schritte: erster Text-Agent mit Chat-Kanal (beides als Entwurf), Website einlesen (Wissen + Identität des Agenten), Team einladen. Danach zeigt eine **Checkliste unten rechts (16d)**, was noch offen ist: erster Agent, erster Kanal, Team eingeladen, Kanal getestet. Bis der erste Kanal live geht, ist alles kostenlos (Testphase); live geht ein Kanal erst mit hinterlegten Zahlungsdaten

## 2. Nicht-Ziele

- Kein Chatwoot, keine Chatwoot-Kompatibilität.
- Kein n8n im Kernpfad. Die alten n8n-Workflows sind nur **Referenz/Spezifikation** (siehe §10).
- Formular-Intake hat genau ZWEI Wege: (a) Inbound-E-Mail-Adressen (No-Code, Bestand) und (b) der Zendori-Formular-Builder mit eigenem öffentlichen Submission-Endpoint (`/api/forms/*`, Embed-Mechanik analog Chat-Widget, Phase 10). Kein dritter Weg, keine generischen Webhook-Intakes.
- HubSpot ist nie Kern-Abhängigkeit — nur optionale, pro Org abschaltbare Integration. Dasselbe gilt für die API-Integration (Phase 13): ohne Verbindung verhält sich alles wie zuvor.
- Die Zendori-API (`/api/v1/*`, Phase 13d) ändert bestehende Datensätze und hängt interne Notizen an. Sie legt KEINE Konversationen oder Nachrichten an (das wäre ein dritter Intake-Weg) und gibt keine Nachrichtentexte heraus.
- Kein Kubernetes, keine Microservices, kein Event-Sourcing. Ein Monorepo, zwei Prozesse.
- Keine Features außerhalb der aktuellen Phase. Keine „wo wir schon dabei sind"-Erweiterungen.

## 3. Stack (fix — nicht austauschen, nicht diskutieren)

- pnpm Monorepo, TypeScript `strict`, Node 22 LTS
- **Next.js 15** (App Router): Inbox-UI, Settings, Widget, Webhook-/API-Endpoints
- **Supabase (EU):** Postgres + pgvector, Auth, Realtime, Storage. RLS auf jeder Tabelle.
- **pg-boss** für Jobs/Queues im Worker-Prozess.
  ⚠️ pg-boss braucht eine **Session-Mode-Verbindung** (direkter Port bzw. Session-Pooler), NICHT den Transaction-Pooler.
- **KI:** Anthropic API — `claude-haiku-4-5` für Klassifikation/Extraktion, `claude-sonnet-4-6` für Antwort-Drafts. Embeddings: OpenAI `text-embedding-3-small` (1536 dim).
- **E-Mail (Standard-Weg): Resend.**
  - Inbound: eigene Receiving-Subdomain (z. B. `in.zendori.de`, MX → Resend). ⚠️ NIEMALS die Root-Domain als Receiving-Domain — sonst landet der komplette normale Mailverkehr bei Resend.
  - Catch-all: jede Adresse `*@in.zendori.de` trifft denselben `email.received`-Webhook; Routing über das `to`-Feld → Channel-Lookup.
  - Pro Intake-Quelle eine **generierte, nicht erratbare Adresse** (z. B. `strongenergy-kf-x7k2m9@in.zendori.de`) = ein Channel mit sprechendem Namen in der Inbox.
  - Versand über die Resend-API (verifizierte Kundendomain, sonst Zendori-Absender mit Reply-To auf die Intake-Adresse).
  - Komplett serverless — läuft ohne Worker in apps/web.
- **E-Mail (bestehende Postfächer): Weiterleitung statt IMAP.** Kunden binden ihr Postfach per E-Mail-Weiterleitung auf eine Resend-Inbound-Adresse an (gleiche Mechanik wie Formular-Intake, serverless). Direktes IMAP/SMTP (ursprünglich Phase 8) ist **gestrichen** — siehe §11.
- **WhatsApp (provider-agnostisch, pro Org eigene Nummer):** ein Kanaltyp `whatsapp`, Backend pro Channel über `config.provider`:
  - **Twilio** — Operator (Novax) besitzt die WhatsApp-Sender, eine Nummer je Kunde; Routing über die `To`-Nummer, Verify `X-Twilio-Signature`.
  - **Meta WhatsApp Cloud API direkt** — Kunde besitzt seine eigene Nummer/WABA, verbunden per **Embedded Signup (Tech Provider)**; Routing über `phone_number_id`, Verify `X-Hub-Signature-256`.
  - Beide hinter _einem_ Adapter (`packages/channels/whatsapp`, dispatch auf `provider`), gleiche `UnifiedInboundMessage`/`OutboundMessage`; Credentials pro Org verschlüsselt in `channels.config`. Twilio ist hier bewusst erlaubt — die frühere „kein Twilio"-Regel ist damit aufgehoben.
- **Chat:** eigenes Embeddable Widget (ein Script-Tag) + Supabase Realtime. Ausprobiert wird ein Chat-Kanal im eigenen Reiter **„Test“** (0050): das echte Widget in einem Rahmen, auch für inaktive Kanäle (Entwürfe) und unabhängig vom Modus des Agenten; nur für angemeldete Mitglieder (`data-zendori-test` → `test: true` + Sitzungs-Cookie, `apps/web/src/lib/widget/test-mode.ts`). Details docs/webchat-test.md.
- **Formular-Builder (Phase 10):** Embeddable Script (`form.js`, Platzhalter-div + Script-Tag, Shadow DOM, analog Widget) + gehostete Formular-Seite `/f/{token}`; öffentlicher Submission-Endpoint mit Public Form Token, Upstash-Rate-Limits, Honeypot + HMAC-Render-Token (Min-Time, Key per HKDF aus `MASTER_ENCRYPTION_KEY`), Tages-Cap pro Formular; Weiterleitungs-Mails über Resend aus dem Worker (`form.notify`). Ein Builder-Formular = ein email/inbound-Channel (`config.builderForm`) + eine `forms`-Zeile; Kontakt/Betreff kommen DIREKT aus role-Feldern (kein KI-Umweg, `contact_authoritative`), Extract-Schritt wird übersprungen. Mail-Loop-Schutz: Versand an `*@INBOUND_EMAIL_DOMAIN` ist gesperrt.
- **HubSpot (optional, Phase 6 + 11b):** einseitiger Sync pro Org in **zwei unabhängigen Strömen** — Konversationen → HubSpot-Ticket (Phase 6) und Zendori-Tickets → HubSpot-Ticket (Phase 11b) — je eigene Pipeline/Stages und Sync-Regel (alle | nur ausgewählte Kanäle | nur manuell), Ticket-ID-Präfix im Betreff konfigurierbar. Kein Kern-Bestandteil.
- **API-Integration (optional, Phase 13):** eigene Endsysteme pro Org als `api_connections` (Basis-URL nur https, Zugangsdaten verschlüsselt). **Data Actions** = Agenten-Werkzeuge mit Parametern aus drei Quellen (`agent` vom Modell, `context` serverseitig aus der Konversation, `fixed`); schreibende Aktionen laufen je nach Agenten-Modus und Schalter erst nach Bestätigung in der Inbox. **Alle Aufrufe macht der Worker** (feste Egress-IP, SSRF-Schutz, keine Redirects, keine automatische Wiederholung, Idempotency-Key + Standard-Webhooks-Signatur). **Ereignisse** über eine Outbox (`integration_events`, DB-Trigger) mit Wiederholungen; **Zendori-API** `/api/v1/*` mit API-Schlüsseln pro Verbindung, Echo-Unterdrückung über den Header `x-zendori-origin-connection` (nur Service Role). Details docs/phase-13-api-integration.md.
- **MCP-Verbindungen (optional, Phase 14a):** dieselbe Verbindung kann statt einer REST-API ein **MCP-Server** des Kunden sein (`api_connections.kind = 'mcp'`, Transport Streamable HTTP, Anmeldung per Token/Header/Basic — kein OAuth). Der Worker liest die Werkzeugliste (`mcp_catalog`), der Inhaber **importiert** einzelne Werkzeuge als Data Actions. Der Agent sieht nur die importierte Kopie (Name, Beschreibung, Parameter), nie die Live-Liste; ein Abdruck (`mcp_tool_hash`) macht spätere Änderungen sichtbar (`mcp_drift`). Der Client ist selbst geschrieben (`packages/integrations/src/mcp`), das offizielle SDK ist nur Test-Abhängigkeit in `packages/mcp-interop` und landet nicht im Worker-Image. Details docs/phase-14-mcp.md.
- **Stripe (optional, Phase 15):** Zendori rechnet, Stripe kassiert — keine Stripe-Abos, keine Produkte/Preise in Stripe, kein Stripe Tax. Eigener Client (`packages/integrations/src/stripe`, feste API-Version, kein SDK). Modus aus dem Schlüssel (`…_test_…`/`…_live_…`); **eine Zeile je Modus** (`billing_stripe_customers`), jeder Prozess fasst nur Zeilen seines Modus an. Web: Rechnungsdaten speichern, Stripe-Bezahlseite öffnen (Checkout im Einrichtungsmodus, SEPA + Karte), Webhook `/api/hooks/stripe` prüft die Signatur und legt nur eine inhaltsfreie Zeile ab. **Alles Weitere macht der Worker**, der immer das aktuelle Objekt bei Stripe liest (Ereignisse sind nur ein Signal). **Stripe erstellt KEINE Rechnungen** — die stellt Zendori selbst (Phase 15b, docs/phase-15b-rechnungen.md); mit Stripe eingeschaltet ist die Zahlungsart Pflicht. Steuerregel in `packages/core/src/billing-tax.ts`: DE 19 %, EU mit bestätigter USt-ID Reverse Charge, sonst anhalten. Details docs/phase-15-stripe.md.
- **Voice (Phase 9): xAI Voice API + Twilio als reiner Nummern-/SIP-Trunk-Lieferant** (Entscheidung getroffen; ElevenLabs verworfen). Formaler Go/No-Go bleibt der deutsche Testanruf vor Phasenstart. API ist OpenAI-Realtime-kompatibel → Plan B OpenAI Realtime mit fast gleichem Code. NICHT vorab implementieren. Details §9.
- **Deployment:** apps/web → **Vercel** (Region `fra1`), apps/worker → Docker-Container auf dem bestehenden Hetzner VPS (Details §12).
- Validierung: `zod` überall an Systemgrenzen. Tests: `vitest`. Logging: `pino`.

## 4. Monorepo-Layout

```
apps/web        → Next.js: Inbox, Settings, Widget-Host, Webhooks (/api/hooks/*), Resend-Ingest, Zendori-API (/api/v1/*)
apps/worker     → Node-Prozess: pg-boss Worker (KI-Pipeline, Crawler, HubSpot-Sync, WhatsApp-Versand, ab Phase 9 Voice-WebSocket-Sessions, ab Phase 13 Data Actions + Ereignis-Zustellung)
packages/core   → Domain-Typen, zod-Schemas, DB-Client, Verschlüsselung
packages/channels → Adapter: chat | email | whatsapp (meta|twilio) | voice (ein Interface)
packages/ai     → Klassifikation, Extraktion/Ticketisierung, RAG, Draft, Confidence
supabase/       → Migrations (supabase CLI), Seed
docs/           → Architektur-Notizen, legacy-analysis.md, Testanleitungen
old-app/        → alte Zendori-App aus Lovable (READ-ONLY, nur Referenz)
old-n8n-flows/  → n8n-Workflow-JSONs (READ-ONLY, nur Referenz)
old-bridge/     → Zendori-Bridge: Formular/E-Mail → KI → HubSpot (READ-ONLY, nur Referenz)
```

### Channel-Adapter-Interface (verbindlich)

```ts
interface ChannelAdapter {
  type: 'chat' | 'email' | 'whatsapp' | 'voice';
  // Webhook/Ingest-Payload → normalisierte Nachricht
  normalize(raw: unknown): UnifiedInboundMessage;
  // Antwort aus der Inbox / vom Bot rausschicken
  send(msg: OutboundMessage, channelConfig: ChannelConfig): Promise<SendResult>;
}
```

### Nachrichtenfluss (gilt für ALLE Kanäle)

```
Kanal-Webhook (Resend / WhatsApp / Widget / Voice / Form-Submit)
→ normalize → Conversation-Resolver (Threading + Dedupe via external_id)
→ persist (messages) → Realtime-Event an Inbox
→ wenn conversation.mode = 'bot': KI-Pipeline (classify+extract → retrieve → draft → confidence)
   → confidence ≥ threshold UND Autopilot an: auto-send (sender_type='bot')
   → sonst: suggested_reply speichern + ggf. Handoff (§6)
→ wenn mode = 'human': nur persist + notify, Bot schweigt
→ danach: HubSpot-Sync-Job, falls Regeln der Org greifen (§ Phase 6)
```

**Rollenteilung (wichtig wegen Vercel):** apps/web schreibt nur Domain-Daten (persist + Realtime-Event) und macht nichts Langlaufendes. apps/worker holt sich Arbeit selbst: pg-boss-Poll im Sekundentakt über eingehende Nachrichten mit `processing_state = 'pending'`. Kein Job-Enqueue aus Vercel-Functions, keine pg-boss-Imports in apps/web.

## 5. Datenmodell (Kern)

Alle Tabellen mit `org_id`, `created_at`, RLS. `external_id` unique pro Channel (Idempotenz).

- `organizations` (Zendori-Kunden), `org_members` (user_id, role: owner|agent)
- `agents` (org_id, name, **identity — der System-Prompt/die Identität des Agenten**, kind: text|voice [0015], mode: draft_only|autopilot|intake_only [voice: nur intake_only|autopilot], confidence_threshold default 0.7, handoff_enabled default true [0018 — seit Phase 12: „auch bei Unsicherheit eskalieren"], escalation_target: human|ticket default human [0031, §6], is_active) — KI-Agenten als eigene Entität (Migration 0011): ein Agent bedient beliebig viele Kanäle; Kanal ohne Agent = keine Drafts/Auto-Sends (Klassifikation+Extraktion laufen immer). Writes owner-only.
- `agent_prompt_requests` (org_id, requested_by, agent_kind, agent_name, notes, current_identity, state: queued|running|succeeded|failed, result, error_code, model, cost_usd, latency_ms) — KI-Vorschlag für die Identität eines Agenten (0049): „Mit KI erstellen“ im Agenten-Editor. Die Web-App ruft keine KI auf; einziger Eingang ist `request_agent_prompt()` (Inhaber/Admin, höchstens 20 je Org und Stunde), der Worker schreibt den Vorschlag (`agent.prompt`, Sonnet, ein Versuch), der Editor liest die Zeile. Lesen nur, wer gefragt hat; nach sieben Tagen gelöscht. Nichts ändert einen Agenten, bevor er gespeichert wird — **eine Ausnahme (0052, Einrichtungs-Assistent):** mit `website_url` schreibt der Worker die Identität aus der Startseite des Kunden, und mit `apply_agent_id` trägt er sie über `apply_agent_prompt()` (nur Service Role) in diesen Agenten ein (`applied_at`), aber nur solange dessen Identität noch die aus dem Moment der Anfrage ist. Eingang dafür: `request_agent_prompt_from_website()` (Inhaber/Admin, dieselbe Stundengrenze). Details docs/agent-identity-assistant.md, docs/onboarding-wizard.md
- `channels` (org_id, type: chat|email|whatsapp|voice, name, config jsonb, is_active, agent_id → agents; same-org per Composite-FK, Zuweisung owner-only per DB-Trigger)
  - email-Channel: `config.mode: 'inbound' | 'imap'`; bei inbound: `config.address` (die generierte Adresse), bei imap: verschlüsselte Credentials (§7)
- `integrations` (org_id, type: hubspot, config jsonb — Token verschlüsselt wie §7, rules jsonb — Sync-Regeln: all | channel_ids[] | manual, is_active, last_sync_at)
- `contacts` (org_id, name, email, phone, wa_id, external_ids jsonb) — Identitäten mergen, wenn E-Mail/Telefon übereinstimmt; bei Formular-Mails wird der echte Kontakt per KI-Extraktion gesetzt (Phase 4), nicht der Envelope-Absender
- `conversations` (org_id, channel_id, contact_id, subject, status: open|pending|resolved, **mode: bot|human**, assignee_id, priority, last_message_at, external_refs jsonb — z. B. hubspot_ticket_id, **is_test** [0050 — Testgespräch aus dem Reiter „Test“ eines Chat-Kanals: in der Inbox sichtbar und beantwortbar, aber **kein Ticket** (`ensureTicket` → `skipped`, DB-Sperre `ZT001`), keine Team-Mails, keine Ereignisse ans Endsystem, kein HubSpot, keine Lern-Schleife; der zugewiesene Agent antwortet dort auch pausiert oder im Modus „Nur Entwürfe“, schreibende Data Actions warten immer auf Bestätigung; Verbrauch zählt])
- `messages` (conversation_id, direction: in|out, sender_type: contact|agent|bot|system, content, content_type: text|html|audio|image|file, external_id, metadata jsonb, processing_state: pending|done|skipped — nur für direction=in relevant, Basis für den Worker-Poll)
- `attachments` (message_id, storage_path, mime, size)
- `notes` (conversation_id, author_id, content) — intern, nie an Kunden
- `canned_responses` (org_id, shortcut, content)
- `knowledge_bases` (org_id, name, description) — mehrere Wissensdatenbanken pro Org (0012); Inhalte member-verwaltet
- `kb_sources` (org_id, knowledge_base_id → knowledge_bases, type: url|file|text, uri, status: pending|indexed|error, last_indexed_at) — jede Quelle gehört zu genau einer Wissensdatenbank
- `agent_knowledge_bases` (org_id, agent_id, knowledge_base_id) — n:m: welche Datenbanken ein Agent nutzt (owner-only; RAG-Suche filtert darauf, Agent ohne Verknüpfung findet nichts)
- `kb_chunks` (source_id, org_id, content, embedding vector(1536), fts tsvector [0013, generiert/german], token_count) — Retrieval zweistufig: hybrid_kb_search (Vektor+Keyword, RRF) → Haiku-Rerank (Text-Pipeline; Voice ohne Rerank wegen Latenz)
- `ai_runs` (conversation_id, step, model, input_summary, output_summary, confidence, latency_ms, cost_usd)
- `handoff_events` (conversation_id, reason: low_confidence|user_request|keyword|manual|intake, outcome: pending_human|transferred|transfer_failed|callback_ticket|suppressed [0018, nullable — Alt-Zeilen bleiben NULL], details jsonb content-frei, triggered_by)
- `forms` (org_id, channel_id 1:1 → email/inbound-Channel mit config.builderForm, name, public_token unique, definition jsonb [zod: formDefinitionSchema], version, notification_emails jsonb ≤10, daily_submission_limit, is_active) — Formular-Builder (0019); Inhalte member-verwaltet, Löschen + Empfänger/Limits owner-only (RLS + Guard-Trigger), public_token/channel_id immutable
- `form_notifications` (org_id, form_id, message_id unique, recipients-Snapshot jsonb, state: pending|sent|failed, attempts, last_error, sent_at) — Weiterleitungs-Queue, Writes nur Service Role, Worker-Job `form.notify`
- `tickets` (org_id, conversation_id [composite-FK], channel_id, contact_id, number, display_id [eingefroren, aus org_settings.ticket_id_format], subject, description, category, status: open|in_progress|waiting|resolved, priority, assignee_id, origin: handoff|intake|suppressed|no_agent|draft_only|pipeline_failure|voice|form|manual|takeover, opened_message_id, opened_at, resolved_at, hubspot_* [Spiegel von 0007 für 11b], created_by) — Phase 11 (0030): das **Arbeitsobjekt** aus einer Konversation; Attach-Regel v2 (Phase 12): Eskalation hängt nur bei „kein Themenwechsel (`is_new_topic`) UND neuestes offenes Ticket jünger als 24 h" an, sonst neues Ticket (der 0030-Unique-Index ist mit 0031 gefallen); Nummer/ID per Insert-Trigger (`allocate_ticket_number`, `ticket_counters`); einziger Erzeugungsweg `ensureTicket()` (packages/core). `ticket_events` = inhaltsfreie Zeitleiste. Details docs/phase-11-tickets.md
- `api_connections` (org_id, name, base_url, config jsonb [Auth + Signatur-Schlüssel verschlüsselt wie §7], is_active, event_url, event_types [0036], kind: http|mcp + mcp_catalog jsonb + mcp_sync_requested_at/started_at/synced_at/error [0039]) — ein eigenes Endsystem des Kunden (Phase 13, 0035), seit Phase 14a wahlweise ein MCP-Server; Lesen UND Schreiben nur Inhaber/Admin
- `data_actions` (org_id, connection_id, name [Werkzeugname, eindeutig pro Org, nie ein eingebauter], label, description, kind: read|write, method, path, parameters jsonb, response_fields jsonb, requires_confirmation, timeout_ms, is_active, mcp_tool_name + mcp_tool_hash + mcp_drift: changed|missing [0039 — gesetzt = importiertes MCP-Werkzeug, dann method POST / path „/“]) — ein Aufruf des Endsystems als Agenten-Werkzeug; Mitglieder lesen, Inhaber/Admin schreiben. `agent_data_actions` (org_id, agent_id, data_action_id) = n:m wie `agent_knowledge_bases`
- `action_runs` (org_id, data_action_id, conversation_id, message_id, agent_id, trigger: agent|member|test, state: pending_approval|queued|running|succeeded|failed|rejected, args, result, http_status, latency_ms, error_code, decided_by) — jeder Lauf; Schreiben nur Worker + Funktionen `request_action_test` / `decide_action_run`
- `integration_events` (org_id, connection_id, event_type, entity_type, entity_id, details [inhaltsfrei], state: pending|sent|failed, attempts, next_attempt_at) — Outbox der Ereignisse (0036), gefüllt per Trigger auf tickets/conversations/contacts, zugestellt vom Worker
- `api_keys` (org_id, connection_id, name, key_prefix, key_hash [SHA-256], last_used_at, revoked_at), `external_links` (org_id, connection_id, entity_type: ticket|conversation|contact, entity_id, external_id), `api_idempotency_keys` — Zendori-API (0037); Schlüssel unveränderlich, nur widerrufbar
- `notification_preferences` (org_id, user_id, events text[]) — E-Mail-Benachrichtigungen für Mitarbeiter (0038): jedes Mitglied wählt pro Org selbst (Einstellungen → Benachrichtigungen), RLS nur die eigene Zeile, Opt-in. `member_notifications` (org_id, user_id, event_type: conversation.new|ticket.new|handoff.pending|assigned, entity_type, entity_id, actor_id, state: pending|sent|skipped|failed, attempts, next_attempt_at) — inhaltsfreie Warteschlange, gefüllt per Trigger auf conversations/tickets/handoff_events, zugestellt vom Worker (Zugriffsprüfung Bereich + Kanal, kein Spam, keine eigenen Aktionen, keine Nachrichtentexte). Details docs/notifications.md
- `price_tiers` (name, is_default, pricing jsonb — ein €-Stückpreis je Position; **Verbrauchspreisliste**: nur was je Einheit berechnet wird), `packages` (name, price_tier_id, setup_fee_eur, base_fee_monthly_eur, yearly_discount_percent [0042], channels jsonb `{kanal: {quota, feeMonthlyEur}}`, numbers jsonb `{mobile|landline: {feeMonthlyEur}}` [0043], is_active), `org_subscriptions` (org_id unique, package_id, price_tier_id, billing_interval: monthly|yearly, setup_fee_eur, started_at + **eigene Werte** [0042]: base_fee_monthly_eur, yearly_discount_percent, channels jsonb `{kanal: {quota?, feeMonthlyEur?}}`, pricing jsonb, numbers jsonb [0043]) — Preise & Pakete (0022/0042/0043), alle drei nur Service Role. **Alles Monatliche steht im Paket** (Grundgebühr, Kanäle, Rufnummern je aktiver Nummer — ohne Jahresrabatt, leer = Einkaufspreis). **Die Kanal-Gebühr fällt nur für AKTIVE Kanäle an** [0045]: `quota` ist die Obergrenze, berechnet wird Gebühr × Kanäle, die im Monat aktiv waren (voller Monat; unter einer Stunde zählt nicht). Inaktiv = Entwurf; eine kostenpflichtige Kanalart wird als Entwurf angelegt und erst nach „Kostenpflichtig aktivieren“ aktiv. Historie in `channel_active_periods` (org_id, channel_id ohne FK, channel_kind, active_from, active_until — per Trigger auf `channels`, nur Service Role), gezählt von `billing_active_channels()`. **Alles je Einheit steht in der Verbrauchspreisliste.** **Das Paket ist der Standard, der Kunde hält nur Abweichungen** (leer = wie im Paket); eingetragen werden nur Monatsbeträge, Jahr = 12 × Monat − Rabatt. Ein Ort entscheidet, was gilt: `resolveTerms()` / `numberFeeLines()` / `effectivePricing()` (packages/core/src/billing.ts); Text aus Formularen liest `readOwnTerms()` (Browser und Server). Kontingente in `org_channel_limits` folgen den Konditionen. Details docs/billing.md
- `billing_accounts` (org_id PK, legal_name, address_line1/2, postal_code, city, country, vat_id, billing_email) — Rechnungsdaten einer Org (0041), modusunabhängig. `billing_stripe_customers` (PK org_id + livemode: enabled, invoice_from [YYYY-MM], stripe_account_id, stripe_customer_id, customer_generation, payment_method_id/type/label [nur Art + letzte vier Stellen], vat_id_value + vat_id_status, vat_id_confirmed_value/by/at, sync_requested_at/attempts/next_attempt_at/error, setup_mail_requested_at/sent_at/error [0044 — E-Mail an Inhaber/Admins „bitte Rechnungsdaten und Zahlungsart hinterlegen“, vom Worker nach dem Abgleich]) — die Stripe-Seite je Modus; `stripe_events` (event_id PK, type, livemode, object_type, object_id, customer_id, state: pending|done|skipped|failed, attempts, next_attempt_at) — Webhook-Eingang ohne Inhalt. Alle drei nur Service Role. Details docs/phase-15-stripe.md
- `billing_seller` (eine Zeile: Firma, Steuer, Register, Bank des Betreibers, invoice_number_format, invoice_number_start, payment_term_days), `billing_invoice_counters` (year, last_number), `billing_invoices` (org_id [ON DELETE SET NULL — die Rechnung überlebt die Organisation], kind: invoice|cancellation, number unique, period YYYY-MM, issue_date, due_date, **eingefroren:** seller/recipient/lines jsonb + tax_mode/tax_percent + net/tax/gross_cents, cancels_invoice_id/cancelled_by_invoice_id, payment_status: open|paid|void + paid_at/via/note, pdf_state/pdf_path, mail_state/mail_to/mail_sent_at) — eigene Rechnungen (0046), alle nur Service Role. `billing_invoice_runs` (org_id, period, outcome: issued|skipped, reason, invoice_id — was der Monatslauf je Kunde und Monat getan hat, 0047) und `billing_seller.auto_invoice_from` (Startmonat des Monatslaufs, leer = aus). Einziger Erzeugungsweg `issue_billing_invoice()` (Nummer + Rechnung in einer Transaktion, keine Lücken), aufgerufen von `issueInvoiceForMonth()` in packages/core — vom Knopf im Admin und vom Monatslauf des Workers; ein Trigger verbietet jede Änderung am eingefrorenen Teil und jedes Löschen — korrigiert wird per Stornorechnung. PDF + Mail macht der Worker (`billing.invoice-document`, pdfkit), PDFs im privaten Bucket `invoices`. **Einzug über Stripe (0048):** eingefroren steht an der Rechnung, wie sie bezahlt wird (`payment_method`: transfer|sepa_debit|card, `payment_label`, `collect_on`); der Stand des Einzugs in `collect_state` (none|scheduled|processing|succeeded|failed|disputed) + `stripe_payment_intent_id`. Der Worker (`billing.invoice-collect`) bucht frühestens am angekündigten Tag ab — eine Zahlung je Rechnung, Idempotency-Key aus Rechnung + Versuch, nie für bezahlte oder stornierte Rechnungen; Fehlschlag oder Rückbuchung lässt die Rechnung offen und mailt dem Betreiber, kein automatischer zweiter Versuch. Details docs/phase-15b-rechnungen.md
- `signups` (email [klein], name, company, token_hash [SHA-256 des Links, der Link selbst wird nie gespeichert], expires_at, accepted_at + accepted_documents jsonb [Zustimmung: Zeitpunkt und die verlinkten Dokumente], completed_at, user_id, org_id unique [ON DELETE CASCADE]) — Selbst-Anmeldung (0051), nur Service Role. Die **bestätigte** Zeile ist der Anmelde-Nachweis der Organisation und macht sie zur „selbst angemeldeten“; unbestätigte löscht der Worker sieben Tage nach Ablauf des Links. `packages.is_signup_default` = das Paket neuer Anmeldungen (höchstens eines, muss aktiv sein; keines = nur Verbrauch). **Testphase** = von der Anmeldung bis zum ersten aktiven Kanal (`billing_free_until()`, aus `channel_active_periods`; betreiber-angelegte Organisationen haben keine): `billing_org_rollup` lässt Verbrauch davor aus und meldet ihn als Zeile `free_usage`, feste Paketgebühren zählen ab dem Monat des ersten Live-Kanals (`fixedFeesInMonth`), Tests im Reiter „Test“ sind auf 50 Nachrichten in 24 Stunden begrenzt (`org_test_usage()`, `TEST_PHASE_DAILY_MESSAGES`). **Zahlungs-Sperre:** eine Organisation mit eingeschalteter Stripe-Abrechnung (jede selbst angemeldete) schaltet einen Kanal nur mit vollständigen Rechnungsdaten + Zahlungsart live — Auslöser `channels_require_payment` (SQLSTATE `ZP001`, gilt für Mitglieder, nicht für die Service Role), gefragt wird vorab über `org_payment_gate()`. Details docs/signup.md
- `org_onboarding` (org_id PK [ON DELETE CASCADE], user_id [wer sich angemeldet hat], wizard jsonb `{step: agent|website|team|done, agentId, channelId, websiteUrl, sourceId, promptRequestId, invited, testedAt, checklistClosedAt}`, wizard_done_at) — Einrichtungs-Assistent (0052) und Checkliste (16d): eine Zeile je selbst angemeldeter Organisation, angelegt beim Abschluss der Anmeldung; betreiber-angelegte Organisationen haben keine. Solange `wizard_done_at` leer ist, führt die Startseite der App diese eine Person nach `/willkommen`. Lesen nur sie selbst (RLS), Schreiben nur Service Role (die Aktionen des Assistenten prüfen vorher die Sitzung). Agent („Nur Entwürfe“), Chat-Kanal (Entwurf) und Website-Quelle legt der Assistent mit der Sitzung des Inhabers an — es gelten RLS, Kontingente und die Zahlungs-Sperre wie in den Einstellungen. Zustand und Regeln in `packages/core/src/onboarding.ts`. **Checkliste (16d, keine Migration):** dieselbe Person sieht danach unten rechts vier Punkte — erster Agent, erster Kanal, Team eingeladen, Kanal testen. Die ersten drei folgen dem Bestand (nichts gespeichert); „Kanal testen“ erledigt das erste Gespräch der Organisation oder der Knopf „Abhaken“ (`testedAt`). Alle erledigt oder „ausblenden“ ⇒ `checklistClosedAt`, die Liste kommt nicht wieder. Lesen über `GET /api/onboarding/checklist` mit der Sitzung, Schreiben über Aktionen mit der Service Role. Details docs/onboarding-wizard.md
- `number_bundles` (org_id, area_code [ohne 0], status: submitted|building|needs_changes|in_review|approved|rejected|failed, Firmendaten, vertretungsberechtigte Person, Anschrift im Ortsnetz, document_kind: register_excerpt|trade_license, document_paths [privater Bucket `number-documents`], consent_at, twilio_bundle_sid + weitere Twilio-Kennungen, problem [für den Kunden lesbar], decided_at/by) + `phone_numbers.bundle_id` (Composite-FK, gleiche Org) — Festnetznummer mit eigener Vorwahl (0053, Phase 17): Ortsnetznummern brauchen ein Twilio-Bundle mit Adresse im Ortsnetz, unseres deckt nur 0511 ab (`OPERATOR_LOCAL_AREA`). Lesen nur Inhaber/Admin, Schreiben nur Service Role; unsere Dokumentkopie wird mit der Entscheidung gelöscht. Gekauft wird eine fremde Vorwahl nur mit freigegebenem Nachweis für genau diese Vorwahl (Admin-Aktion + Worker `customerBundleFor`). Seit 17b baut der Worker das Bündel selbst (`numbers/bundle-runner.ts`: Twilio Regulatory Compliance v2, Vorprüfung, Einreichen, Statusabfrage alle 30 min, Aufräumen täglich); 0054 ergänzt `number_bundles.decision_mail_at` und `phone_numbers.activation_mail_at` (Mail vor dem Senden vermerkt — nie doppelt). Regeln in `packages/core/src/number-bundles.ts`. Details docs/concept-customer-bundle.md
- `org_settings` (org_id, escalation_keywords, business_hours, auto_ack_texts, handoff_sla_minutes [0018, null = aus], ticket_id_format + ticket_number_start [0030], ticket_ack_texts [0031 — Ticket-Bestätigung mit `{ticket_id}`, standardmäßig an]) — seit 0011 nur noch org-weite Übergabe-Regeln; Autopilot/Schwellwert/Ton sind auf die `agents` gewandert (die Alt-Spalten autopilot_enabled/confidence_threshold/tone_instructions stehen ungenutzt bis zu einer Cleanup-Migration)

## 6. Human-Handoff-Logik (verbindlich)

Default: `mode = 'bot'`. Handoff-Trigger:

1. `confidence < threshold` (org-konfigurierbar) — **nur wenn `agents.handoff_enabled` (0018) an ist.** Schalter aus ⇒ Trigger unterdrückt: KEIN Auto-Send der unsicheren Antwort (Entwurf bleibt Vorschlag — der Agent verhält sich für diese Nachricht wie draft_only; Voice: ehrliches „kann ich gerade nicht sagen" + Ticket-Angebot) und ein `handoff_events`-Eintrag mit `outcome='suppressed'` macht die Unterdrückung zählbar.
2. Kunde verlangt explizit einen Menschen (Klassifikations-Flag) — **übergeht den Schalter immer.**
3. Eskalations-Keywords (org-konfigurierbar in „Übergabe & Zeiten"; die Liste gilt für Text UND Voice — sie wird in den Voice-Prompt injiziert) — **übergeht den Schalter immer** (deaktivieren = Liste leeren).
4. Agent klickt „Übernehmen" in der Inbox — immer.

Bei Handoff: `mode = 'human'`, `status = 'pending'`, `handoff_events`-Eintrag (0018: mit `outcome` pending_human|transferred|transfer_failed|callback_ticket|suppressed und content-freiem `details` jsonb), Realtime-Notification, optional Auto-Ack an den Kunden („Ein Mitarbeiter übernimmt…", pro Org konfigurierbar, außerhalb Geschäftszeiten anderer Text). Text übergibt innerhalb UND außerhalb der Geschäftszeiten — nur der Ack-Text unterscheidet sich.

**Voice (Geschäftszeiten-Gate im Moment des Tool-Aufrufs, nicht bei Anrufbeginn):** innerhalb der Zeiten + Transfer-Nummer ⇒ Live-Transfer (SIP REFER) mit Erwartungs-Ansage („…sollten Sie niemanden erreichen, melden wir uns zurück" — nach erfolgreichem REFER ist Nicht-Abheben nicht beobachtbar); außerhalb / ohne Nummer ⇒ Rückruf-Ticket. Geschäftszeiten ohne einen einzigen gepflegten Tag = NICHT konfiguriert ⇒ Transfer erlaubt (die Nummer ist das Opt-in). Der agentenlose Safe-Intake-Fallback transferiert nie. Jedes Rückruf-Versprechen (auch `create_ticket` ohne Handoff) setzt `status='pending'` — EINE Warteschlange für alles.

**SLA-Erinnerung:** `org_settings.handoff_sla_minutes` (leer = aus) — wartende Übergabe ohne Mitarbeiter-Reaktion bekommt nach Ablauf eine interne Notiz; nur innerhalb der Geschäftszeiten, idempotent pro Event, `outcome='transferred'` ausgenommen.

Agent kann per Klick an den Bot zurückgeben (`mode = 'bot'`).
Solange `mode = 'human'`: Bot generiert **keine** Antworten, auch keine Drafts, außer Agent fordert explizit einen Draft an.

**Tickets (Phase 11):** `status='pending'` bleibt die EINE Inbox-Warteschlange (wartet auf einen Menschen). Das daraus entstehende **Ticket** ist das Arbeitsobjekt mit eigenem Lebenszyklus (open|in_progress|waiting|resolved) — es entsteht genau dann, wenn der Bot ein Anliegen nicht selbst abschließt (Übergabe, Reine Annahme, unterdrückte Übergabe, Pipeline-Fehler, Kanal ohne Agent, Nur-Entwürfe-Agent, Übernahme) sowie bei Voice-Rückruf/`create_ticket`, Formular-Einsendungen und manuell. Autopilot-Antworten erzeugen kein Ticket.

**Data Actions (Phase 13):** Wartet eine schreibende Aktion auf Bestätigung (Schalter an der Aktion, oder Agent im Modus „Nur Entwürfe“), wird die Antwort NICHT automatisch gesendet: Entwurf bleibt Vorschlag, der Lauf steht in der Inbox („Ausführen“/„Verwerfen“) und es entsteht ein Ticket (origin `action` bei Autopilot). Voice: Rückruf-Ticket + `status='pending'`. Solange `mode = 'human'`, ruft der Bot keine Aktionen auf — auch nicht bei „Entwurf anfordern“. Reine Annahme nutzt keine Aktionen.

**Eskalationsziel (Phase 12, `agents.escalation_target`):** Die Auslöser 1–3 sind für beide Ziele gleich; das Ziel entscheidet, was passiert. `human` = Live-Übergabe wie oben. `ticket` = **kein** Moduswechsel: Ticket (neu oder attach), `handoff_events(callback_ticket)`, Ticket-Bestätigung mit Nummer an den Kunden (`org_settings.ticket_ack_texts`), Entwurf bleibt Vorschlag, der Bot beantwortet weitere Fragen; Voice transferiert unter `ticket` nie, sondern nimmt einen Rückruf auf. `handoff_enabled` heißt seit Phase 12 „auch bei Unsicherheit eskalieren" (Auslöser 1). Matrix: docs/phase-12-escalation.md.

## 7. Sicherheit & DSGVO (nicht verhandelbar)

- Alle Daten in EU (Supabase EU, Hetzner). Keine US-Datenverarbeitung ohne explizite Freigabe von mir.
  - **Bewusste, freigegebene Ausnahme: Resend** als E-Mail-Provider (bereits im Einsatz). Vor Kunden-Rollout: AVV/SCCs und Speicherorte prüfen — Aufgabe von mir, im Code nichts weiter nötig.
  - **Weitere freigegebene US-Processor-Ausnahmen (mit mir entschieden):** WhatsApp über **Meta** und **Twilio** (Phase 7) sowie **xAI Voice** + Twilio-SIP (Phase 9). Gleiche Auflage wie Resend: vor Produktiv-Rollout AVV/SCCs/DPAs unterschreiben und Speicherorte dokumentieren — Aufgabe von mir. Hinweis: Meta hat **keine** EU-resident WhatsApp-Option; bei Twilio/xAI EU-Region prüfen, wo verfügbar. Kein Produktivkunde vor DPA-Freigabe (bis dahin nur Test-/Sandbox-Nummern).
  - **Stripe (Phase 15, freigegeben 2026-11-25):** Zahlungsabwicklung und Rechnungen. An Stripe gehen Firmenname, Adresse, USt-ID, Rechnungs-E-Mail, Organisations-ID und Rechnungspositionen — **keine Nachrichteninhalte**; IBAN/Kartennummer gibt der Kunde direkt bei Stripe ein, Zendori speichert nur Art und letzte vier Stellen. Auftragsverarbeitungsvertrag und AVV-Eintrag: Aufgabe von mir.
- Secrets nur via `.env` / Server-Env. Nie ins Repo. `.env.example` immer aktuell halten.
- Kanal- und Integrations-Credentials (IMAP/SMTP-Passwörter, WhatsApp-Tokens, HubSpot-Token) verschlüsselt in `channels.config` bzw. `integrations.config`: libsodium secretbox mit `MASTER_ENCRYPTION_KEY` aus Env. Nie im Klartext loggen oder an den Client geben.
- API-Integration (Phase 13): Identitätswerte einer Data Action (Kontakt-E-Mail, Telefon, IDs) setzt immer der Server, nie das Modell. Aufrufe an Kundensysteme nur an öffentliche https-Adressen, ohne Redirects. API-Schlüssel der Zendori-API werden nur als SHA-256 gespeichert und einmal angezeigt. Ereignisse und API liefern keine Nachrichtentexte.
- MCP-Verbindungen (Phase 14a): Ein MCP-Server ist ein fremdes System. Beschreibung und Argumente eines Werkzeugs erreichen einen Prompt nur als vom Inhaber importierte Kopie; die Hinweise des Servers (nur lesend / löschend) sind nicht vertrauenswürdig und nur Voreinstellung. Aufrufe wie bei Data Actions: nur der Worker, nur öffentliche https-Adressen, keine Redirects, keine Wiederholung.
- Webhooks verifizieren: Resend per Svix-Signatur (`resend.webhooks.verify`, Raw Body!), WhatsApp-Meta per `X-Hub-Signature-256` (App Secret, Raw Body), WhatsApp-Twilio per `X-Twilio-Signature` (Auth Token, exakte öffentliche URL aus `APP_URL` + sortierte Params — NICHT aus dem Proxy-Host rekonstruieren), Voice per signiertem xAI-Webhook (Secret pro Nummer), Stripe per `Stripe-Signature` (HMAC-SHA256 über `t.rawBody`, Raw Body, mehrere Secrets für Test + Live), Widget-Requests mit org-gebundenem Public Token + Rate Limit. Unbekannte Inbound-Adressen/Nummern: loggen (nur Metadaten) und verwerfen.
- Selbst-Anmeldung (Phase 16b): `/register` ist öffentlich und verschickt Mails an eine Adresse, die der Besucher wählt. Vor dem Klick auf den Bestätigungslink entsteht weder Konto noch Organisation; die Seite verrät nicht, ob eine Adresse schon Kunde ist (gleiche Antwort, andere Mail); die Mail übernimmt vom Formular nur einen Vornamen, nie den Firmennamen; Obergrenzen je Adresse und insgesamt werden zusätzlich zur Rate-Limitierung in der Datenbank gezählt. Das Pflicht-Häkchen deckt AGB und Datenschutzerklärung ab, und genau die verlinkten Dokumente werden mit der Anmeldung gespeichert (Owner 2026-12-02: die Auftragsverarbeitung gehört nicht in die Anmeldung; der AVV ist ein eigenes Dokument, docs/legal/AVV_Zendori.pdf). Die Registrierung ist offen; `SIGNUP_CLOSED=1` schließt sie (Bremse bei Missbrauch).
- Einrichtungs-Assistent (Phase 16c): Die Website des Kunden liest nur der Worker (abgesicherter Abruf des Crawlers: nur öffentliche Adressen, Weiterleitungen neu geprüft); der Seitentext ist für das Modell reine Daten, und in die Identität gehören keine Einzelangaben der Seite (Preise, Namen, Telefonnummern). **Team-Einladungen sind gedeckelt** (30 Mails je Organisation in 24 Stunden, auch für Einstellungen → Team und „Einladung erneut senden“): seit der Selbst-Anmeldung kann jeder eine Organisation anlegen, und eine Einladung ist eine Mail in deren Namen an eine frei gewählte Adresse.
- RLS: Zugriff nur über `org_members`. Worker nutzt Service Role. Jede neue Tabelle bekommt einen RLS-Test.
- Keine Nachrichteninhalte in Logs (pino redact). Request-IDs ja, Content nein.
- Löschkonzept: Konversationen, Kontakte, KB inkl. Embeddings pro Org vollständig löschbar (Job `org.purge`).

## 8. Arbeitsregeln für dich (Claude Code)

1. **Strikt phasenweise arbeiten (§11).** Am Ende jeder Phase: **STOP** — Zusammenfassung, was gebaut wurde, manuelle Testanleitung Schritt für Schritt, offene Punkte. Dann auf mein „weiter" warten.
2. Vor jeder Migration und jedem destruktiven Schritt: Plan + Diff zeigen, **Freigabe abwarten**. `supabase db push` nie ohne mein OK.
3. Keine ungefragten Refactorings. Keine neuen Dependencies ohne Ein-Satz-Begründung.
4. Jede externe API hinter dem Adapter-Interface + zod-Parsing der Payloads. Kein `any` an Systemgrenzen.
5. Webhooks idempotent (external_id-Check vor Insert). Retries über pg-boss, nicht selbstgebaut.
6. Nach jeder Phase müssen `pnpm typecheck && pnpm lint && pnpm test` grün sein.
7. UI-Texte Deutsch, Code/Kommentare Englisch.
8. Wenn etwas im Legacy-Code unklar ist: fragen, nicht raten.
9. Bei Fehlern in Produktion/Deploy: erst Diagnose + Ursache erklären, dann Fix vorschlagen, dann umsetzen.

## 9. Voice-Integration (Phase 9 — xAI Voice API + Twilio-SIP)

Provider-Entscheidung getroffen: **xAI Voice API** (OpenAI-Realtime-kompatibel → Plan B OpenAI Realtime mit fast gleichem Code); **Twilio** liefert nur Nummer + SIP-Trunk. Formaler Start erst nach deutschem Testanruf (§11 Phase 9). Kernarchitektur:

- **Kein persistentes Agent-Objekt beim Provider.** Ein „Agent" = die `session.update`-Config beim Call-Join (System-Prompt, Stimme, Keyterms, Tools, Transfer-Nummer). Pro Org in `channels.config` (type=voice) gespeichert und beim Session-Start gesetzt — das ideale Multi-Tenant-Modell (kein Setup pro Kunde beim Provider außer der Nummer).
- **Anruf-Flow:** eingehender Anruf → xAI schickt signierten Webhook (`call_id` + SIP `From`/`To`) an `POST /api/hooks/voice` (Vercel, schnell, nichts Langlaufendes) → Vercel schreibt eine `voice_calls`-Zeile. Der **Worker (Hetzner) hört per Supabase Realtime** auf diese Inserts (ausgehende Verbindung, **kein Ingress** nötig — §12) und **joint sofort den WebSocket `?call_id`**, der für die Dauer des Anrufs im Worker lebt. Audio bridged xAI, Zendori fasst es nie an. (Der 3-s-DB-Poll wäre fürs Klingeln zu langsam → Realtime-Push, gleiches Muster wie Migration 0003.)
- **Routing:** gewählte Nummer (`To`) → voice-Channel → Org → deren Voice-Config laden → damit joinen. Kontakt-Matching über die Anrufernummer.
- **Tools laufen im Zendori-Worker** (nicht beim Provider), `org_id` beim Session-Start gebunden → RLS-Scoping, strikte Mandantentrennung. Mindestens: `kb_search` (gleiche RAG-Funktion wie die Text-Pipeline, Supabase — KB bleibt bei uns, NICHT als xAI-Collection), `create_ticket`/Ticketisierung, `handoff`. Umsetzung als Function-Tools über die Session oder als MCP-Server.
- **Handoff (§6):** xAI `refer` = Transfer an ein PSTN/SIP-Ziel (Live-Transfer-Nummer der Org), `hangup` = Auflegen; Rückruf-Ticket bei Nicht-Erreichbarkeit. DTMF wird als Text ans Modell gegeben.
- **Nummern:** Twilio-Nummer per API kaufen (geteilte Nummern-Infra mit Phase 7), Direct-SIP-Trunk `sip:{nummer}@sip.voice.x.ai`, bei xAI registrieren (`POST /v2/phone-numbers`, origin `byo_trunk`); das einmalige Webhook-Signing-Secret verschlüsselt in `channels.config`. `bundle_sid` pro Org (Default = Novax-Bundle, Rufumleitungs-Modell), Kunden-Bundle-Flow für eigene öffentliche Nummern.
- **Deutsch:** offiziell (`de`, auto-detect, `language_hint`, bis 100 Keyterms, optional Custom Voice aus ≤120 s Referenzclip). `force_message` für Pflichtansagen (z. B. Aufzeichnungshinweis), Per-Response-Instructions für dynamischen Kontext (bekannter Kontakt / offene Tickets).
- **Grok Voice 3.0 (2026-12-02):** SIP-Anrufe laufen auf dem Standardmodell von xAI (`grok-voice-3.0`; auswählen lässt es sich bei `?call_id` nicht, der Worker loggt es je Anruf). Pro Kanal: 28 Stimmen, Aussprache-Liste (`replace` — nur die Stimme, das Transkript behält die Schreibweise), „Antworten“ (`reasoning.effort` high|none), „Nachfragen bei Stille“ (`idle_timeout_ms`; beim dritten Mal in Folge Abschied + Auflegen, `caller_silent`). In `session.update` geht nur, was gesetzt ist. Details docs/phase-9-voice.md.
- Auth: signierter xAI-Webhook (Secret pro Nummer), Requests zod-validiert. Anrufe erscheinen als ganz normale Konversationen (channel=voice), Transkript-Turns als `messages`, optional Audio-Recording in Storage.
- **DSGVO:** xAI ist US-Processor (freigegebene §7-Ausnahme; DPA/EU-Residency prüfen vor Rollout — meine Aufgabe). Zunächst nur Inbound; Outbound später klären.

## 10. Legacy-Import (Teil von Phase 0)

Drei Referenz-Ordner im Repo, alle READ-ONLY, nie direkt importieren:

- `old-app/` — alte Zendori-App (Lovable)
- `old-n8n-flows/` — n8n-Workflow-JSONs
- `old-bridge/` — Zendori-Bridge (Kontaktformular + E-Mail → KI-Ticketisierung → HubSpot), **läuft aktuell produktiv für einen Bestandskunden**. Der hardcodierte Formular-Pfad in der Strong-Energy-Website wird in v2 durch eine Inbound-Adresse ersetzt (Formular-Empfänger umstellen).

Erstelle `docs/legacy-analysis.md`:

- Welche Business-Logik existiert (Extraktion, Dedupe-Regeln, Prompts, Routing, Zuordnungen)?
- Aus der Bridge besonders sichern: KI-Prompts für Ticketisierung/Extraktion, Dedupe-Logik, Formular-Feld-Mapping und das komplette HubSpot-Property-Mapping (wird 1:1 für den Sync in Phase 6 gebraucht).
- Welche Prompts/Regeln übernehmen wir inhaltlich (neu implementiert, nicht kopiert)?
- Was wird bewusst NICHT übernommen (Chatwoot-Anbindung, n8n-Glue; HubSpot wandert vom Kernpfad zur optionalen Integration).
  Kein Copy-Paste von Legacy-Code ohne mein Review.

## 11. Phasenplan

**Phase 0 — Fundament:** Monorepo + Tooling (pnpm, tsconfig, eslint, vitest, CI), Supabase-Projekt verbinden, Basis-Schema + RLS + Tests, Auth (Org anlegen, Member einladen), Docker-Compose-Skeleton für den Worker (ohne Ingress), `docs/legacy-analysis.md` über alle drei old-*-Ordner. **STOP.**

**Phase 1 — Inbox-Core (kanalunabhängig):** Conversations/Messages/Contacts CRUD, Inbox-UI (Liste mit Filtern, Konversationsansicht, Antworten als Agent, Notizen, Zuweisung, Status, Canned Responses), Realtime-Updates, „Test-Channel" zum manuellen Einspeisen von Nachrichten. **STOP.**

**Phase 2 — Chat-Widget:** Embeddable Script (ein Tag, Shadow DOM), anonyme Sessions + optionale Kontaktdaten-Abfrage, Realtime beidseitig, Theming pro Org (Farbe, Begrüßung), Offline-Verhalten. **STOP.**

**Phase 3 — E-Mail über Resend (Inbound + Versand):**

- Receiving-Subdomain einrichten (MX → Resend, nur Subdomain!), Webhook-Route mit Svix-Verify.
- Adress-Provisionierung im UI: „Neue Intake-Adresse" pro Org → generiert `{{slug}}-{{zweck}}-{{token}}@in.zendori.de`, legt Channel mit sprechendem Namen an (z. B. „Kontaktformular strong-energy.eu").
- Ingest: Routing über `to` → Channel-Lookup (unbekannte Adresse: verwerfen), Body + Anhänge über Receiving-/Attachments-API nachladen → Storage, Idempotenz via Resend-`email_id`, Threading via In-Reply-To/References.
- Versand über Resend-API; Reply-To auf die Intake-Adresse, damit Kundenantworten wieder eingehen. Verifizierte Kundendomain optional pro Org.
- Kontakt in dieser Phase = Envelope-Absender (die KI-Extraktion des echten Formular-Absenders kommt in Phase 4 und korrigiert Contact + Conversation).
  **STOP.**

**Phase 4 — Wissensdatenbank + KI (nur Drafts):** kb_sources (URL-Crawl mit Sitemap-Support, Datei-Upload PDF/DOCX→Text, manuelle Einträge), Chunking (~500 Token, 50 Overlap) + Embeddings + Re-Index-Job, Klassifikation (Sprache, Intent, Priorität, „will Mensch"-Flag, Spam), **Ticketisierung mit den Bridge-Prompts: echten Absender (Name/E-Mail/Telefon) und Anliegen aus Formular-Mails extrahieren, Contact/Conversation korrigieren, Dedupe**, RAG-Draft mit Quellenangabe, Confidence-Score, `suggested_reply` in der Inbox mit Übernehmen/Bearbeiten/Verwerfen. **Noch KEIN Auto-Send.** ai_runs-Logging inkl. Kosten. **STOP.**

**Phase 5 — Autopilot + Handoff:** Auto-Send pro Org & Kanal aktivierbar, komplette Handoff-Logik aus §6, Übernehmen/Zurückgeben-UI, Auto-Ack-Texte, Geschäftszeiten. **STOP.**

**Phase 6 — HubSpot-Sync (globale Integration, Bridge-Ablösung):** integrations-Setup pro Org (Private-App-Token, verschlüsselt), **Sync-Regeln: alle Konversationen | nur ausgewählte Kanäle | nur manuell** (Button „An HubSpot senden" pro Konversation gibt es bei jeder Regel — aber nur, solange eine aktive HubSpot-Verbindung besteht; ohne sie zeigt die Inbox nichts von HubSpot), einseitiger Sync: Konversation → HubSpot-Ticket (Property-Mapping aus docs/legacy-analysis.md), Statusänderungen nachziehen, Contact ↔ HubSpot-Kontakt-Matching, Retries über pg-boss, `external_refs.hubspot_ticket_id`. Cutover Bestandskunde: Formular-Empfänger der Strong-Energy-Website auf die Inbound-Adresse umstellen, Parallelbetrieb prüfen, alte Bridge abschalten. **STOP.**

**Phase 7 — WhatsApp (provider-agnostisch, pro Org eigene Nummer):** ein Kanaltyp `whatsapp`, Backend pro Channel über `config.provider` (discriminated union). Keine DB-Migration nötig (jsonb-config + bestehender `(channel_id, external_id)`-Index). **Sub-Reihenfolge (STOP zwischen 7a und 7b):**

- **7a — Gemeinsames Skelett + Twilio (zuerst, sofort startklar):** Config-Union `meta|twilio`, Adapter-Dispatch `packages/channels/whatsapp`, provider-unabhängiger 24h-Service-Window-Helper, Webhook-Route `/api/hooks/whatsapp/twilio` (Verify `X-Twilio-Signature`, Routing über `To`, Ingest Text/Medien mit Basic-Auth-Download, Idempotenz `MessageSid`), Versand freiform im Fenster / **Content-Template** (`ContentSid`) außerhalb, Settings-UI „WhatsApp verbinden (Twilio)". Sub-Account je Kunde empfohlen. **STOP.**
- **7b — Meta Cloud API via Embedded Signup:** ein App/Webhook/App-Secret (Tech Provider), Route `/api/hooks/whatsapp/meta` (GET-`hub.challenge`-Handshake, POST `X-Hub-Signature-256` über Raw Body, Routing über `phone_number_id`, Idempotenz `wamid`), Versand Text im Fenster / **Template** (`name`+`language`) außerhalb, Medien über Graph-Media-API, Self-Service-Onboarding-Popup. Meta-Tech-Provider-Verifizierung ist Voraussetzung (Vorlaufzeit — früh anstoßen). **STOP.**

**Phase 8 — IMAP/SMTP: ENTFÄLLT.** Bestehende Kundenpostfächer werden per **E-Mail-Weiterleitung auf eine Resend-Inbound-Adresse** angebunden (Phase-3-Mechanik, serverless, kein IMAP). Zwei Use-Cases, je eigene Intake-Adresse = eigener Kanal: Formular-Weiterleitung und E-Mail-Weiterleitung. Einziger Zusatz: `channels.config.purpose: 'form' | 'forwarded_email'`, damit die Phase-4-Extraktion bei weitergeleiteten Mails den echten Absender aus dem Weiterleitungs-Header (statt aus einem Formular-Block) zieht. (Klein, kann an Phase 3/4 angehängt werden.)

**Phase 9 — Voice (xAI + Twilio-SIP):** erst deutscher Testanruf mit mir (Latenz, Aussprache, Custom Voice, Preis, DSGVO/DPA), dann Umsetzung gemäß §9 (Worker-WebSocket-Session, Supabase-Realtime-Trigger statt Poll, Tools im Worker mit org_id/RLS, `refer`-Handoff, Twilio-SIP-Trunk-Provisionierung, `voice_calls`-Tabelle). **STOP.**

**Phase 11 — Tickets (Konversation ≠ Ticket):** 11a (0030 `tickets`/`ticket_events`/`ticket_counters`, `org_settings.ticket_id_format`, Rechte-Bereich `tickets`, Service `ensureTicket` mit Attach-Regel, alle Erzeugungs-Hooks, Bereich `/tickets`, Inbox-Sektion, Einstellungs-Tab) **STOP** → 11b (HubSpot als zwei konfigurierbare Ströme Konversationen/Tickets, Ticket-Sync `zendori_ref = ticket.id`, Betreff-Präfix konfigurierbar, Status-Cutover für Voice-`create_ticket`/SLA) **STOP**. Details docs/phase-11-tickets.md.

**Phase 12 — Eskalationsziel + Attach-Regel v2:** 0031 (`agents.escalation_target`, `org_settings.ticket_ack_texts`, Drop des 0030-Unique-Index), `decideEscalation`/`applyTicketEscalation` (Text), `decideVoiceHandoff`-Zweig `ticket` (Voice), Agenten-Editor „Wenn der Agent nicht weiterkommt", Panel „Ticket-Bestätigung", Attach-Regel v2 (Themenwechsel oder > 24 h ⇒ neues Ticket). Details docs/phase-12-escalation.md. **STOP.**

**Phase 13 — API-Integration (eigene Endsysteme, 2-Way-Sync):** 13a (0035 `api_connections`/`data_actions`/`agent_data_actions`/`action_runs`, Einstellungen → Integrationen → „Eigene Endsysteme (API)“, Aktions-Editor mit Parametern + Antwortfeldern, Testlauf, Ausführung im Worker) → 13b (Reiter „Aktionen“ am Agenten, Voice-Werkzeuge, Werkzeug-Schleife im Text-Entwurf, Bestätigen/Verwerfen in der Inbox, Ticket-Herkunft `action`) → 13c (0036 Ereignis-Outbox per Trigger, signierte Zustellung mit Wiederholungen, Reiter „Ereignisse“) → 13d (0037 API-Schlüssel, `external_links`, `/api/v1/*`, Echo-Unterdrückung). Auf Owner-Anweisung in einem Zug gebaut (kein STOP zwischen den Teilphasen). Details docs/phase-13-api-integration.md. **STOP.**

**Phase 14 — MCP:** 14a (0039 `api_connections.kind`/`mcp_catalog`/Sync-Spalten, `data_actions.mcp_*`; MCP-Client für Streamable HTTP, Werkzeugliste lesen im Worker mit täglicher Prüfung, Import eines Werkzeugs als Data Action, Editor für importierte Werkzeuge, Hinweis bei geänderten oder entfernten Werkzeugen) **STOP**. 14b (Zendori selbst als MCP-Server über die Fähigkeiten von `/api/v1`) ist NICHT beauftragt. Details docs/phase-14-mcp.md.

**Phase 15 — Stripe (Zendori rechnet, Stripe kassiert):** 15a (0041 `billing_accounts`/`billing_stripe_customers`/`stripe_events`; Stripe-Client + Signaturprüfung; Steuerregel; Kunde: Rechnungsdaten + „Zahlungsart hinterlegen“; Admin: Schalter „Über Stripe abrechnen“ + „Ab Monat“ je Modus, „USt-ID bestätigen“; Webhook-Eingang; Worker: Kunden-Abgleich + Ereignisse) **STOP** → **15b eigene Rechnungen** (Owner-Entscheidung 2026-11-26: Zendori stellt die Rechnung selbst, keine Stripe-Rechnung): Schritt 1 (0046 `billing_seller`/`billing_invoices`/Nummernkreis, PDF im Worker, Rechnung von Hand je Kunde und abgeschlossenem Monat, Rechnungen-Tab Admin + Kunde, Zahlstatus von Hand, Storno) **STOP** → Schritt 2 (automatischer Monatslauf ab Startmonat) **STOP** → Schritt 3 (Stripe-Einzug, Zahlstatus/Rückbuchung) **STOP**. Details docs/phase-15-stripe.md, docs/phase-15b-rechnungen.md.

**Phase 16 — Selbst-Anmeldung (Owner 2026-11-27):** Kunden melden sich selbst an und starten ohne Demo im Standard-Plan (Verbrauch). Schritte mit je einem **STOP**: **16a Chat testen** (0050 `conversations.is_test`, Reiter „Test“ am Chat-Kanal, „Test“ nicht mehr in „Neuer Kanal“; docs/webchat-test.md) → **16b Anmeldung** (0051 `signups`, `packages.is_signup_default`, Testphase, Zahlungs-Sperre; `/register` mit Name/Unternehmen/E-Mail und Pflicht-Häkchen AGB + Datenschutz mit gespeichertem Zeitpunkt [Owner 2026-12-02: ohne Auftragsverarbeitung], Bestätigungs-Mail, Passwort hinter dem Link, danach sofort angemeldet — keine Freigabe durch den Betreiber; Paket-Schalter „Für neue Anmeldungen“, ohne markiertes Paket reiner Verbrauch; Stripe-Abrechnung für selbst angemeldete Kunden automatisch an und **Zahlungsdaten-Pflicht, sobald ein Kanal live gehen soll** — aus 16d vorgezogen, weil sonst ein Kanal ohne Zahlungsdaten live gehen könnte; **Testphase** bis zum ersten Live-Kanal: alles kostenlos, Tests im Reiter „Test“ höchstens 50 Nachrichten in 24 Stunden, danach kein Freilimit mehr; Registrierung offen, `SIGNUP_CLOSED=1` schließt sie; docs/signup.md) → **16c Einrichtungs-Assistent** (0052 `org_onboarding`, `agent_prompt_requests.website_url`/`apply_agent_id`/`applied_at`, `request_agent_prompt_from_website()`, `apply_agent_prompt()`; `/willkommen` nach dem Passwort und bei jeder Anmeldung, bis beendet oder übersprungen: Text-Agent „Nur Entwürfe“ + Chat-Kanal als Entwurf, Website einlesen — URL-Quelle fürs Wissen und eine Identität aus der Startseite, die der Worker in den Agenten schreibt —, bis zu fünf Team-Einladungen; jeder Schritt überspringbar, die Schritte wechseln im Browser ohne Neu-Rendern der Seite; Einladungen gedeckelt; docs/onboarding-wizard.md) → **16d Checkliste unten rechts** (keine Migration: Zustand in `org_onboarding.wizard`; `SetupChecklist` einmal in der App-Hülle, nur für die Person, die sich angemeldet hat; vier Punkte — erster Agent, erster Kanal, Team eingeladen, Kanal testen —, die sich aus dem Bestand selbst abhaken, „Kanal testen“ auch von Hand; offene Karte auf Übersichtsseiten, kleine Marke in Posteingang, Tickets, Editoren und auf dem Handy, nicht neben der Chat-Vorschau; schließt sich, wenn alles erledigt ist; docs/onboarding-wizard.md). **STOP.**

**Phase 17 — Festnetznummer mit eigener Vorwahl (Owner 2026-12-02):** 17a [LIVE, 0053] (0053 `number_bundles`, `phone_numbers.bundle_id`, Bucket `number-documents`; Kunde reicht Firmendaten + Handelsregisterauszug oder Gewerbeanmeldung + Finanzamt ein, Upload direkt in den privaten Speicher, Dateityp am Inhalt geprüft; Betreiber sieht alles im Bestell-Dialog, legt das Bundle in der Twilio-Konsole an und trägt Freigabe/Ablehnung ein; Kauf mit dem Kunden-Bundle) **STOP** → 17b [0054 `decision_mail_at`/`activation_mail_at`] (Worker legt das Bundle über die Regulatory-Compliance-API an, Vorprüfung, Statusabfrage alle 30 min, Aufräumen nach 30 Tagen, Mails an den Kunden, Test mit `IsTest=true`) **STOP**. Details docs/concept-customer-bundle.md.

**Phase 10 — Formular-Builder:** Migration 0019 (`forms` + `form_notifications`), Builder-UI unter Einstellungen→Formulare (Feldliste mit ↑/↓, Design-Tab mit Kontrast-Check, Live-Vorschau über den EINEN geteilten Renderer, Einbetten-Tab), Embed `form.js` + gehostete Seite `/f/{token}` + iframe-Doku, Submission-Endpoint mit Honeypot/HMAC-Render-Token/Rate-Limits/Tages-Cap, Kontakt aus role-Feldern (`contact_authoritative`, Extract-Skip), Weiterleitungs-Mail (HTML-Template, Reply-To = Einsender) aus dem Worker, Consent-Feldtyp als DSGVO-Nachweis. Kontingent: gemeinsames Kind `form` mit den Intake-Adressen. Details docs/concept-form-builder.md + docs/phase-10-forms.md. **STOP.**

## 12. Deployment

### apps/web → Vercel

- Monorepo-Setup: Root Directory `apps/web`, pnpm, Next.js-15-Preset. Function-Region `fra1` (Frankfurt, nah an Supabase EU).
- Env-Variablen in Vercel, Production/Preview strikt getrennt. Preview-Deploys bekommen NIE produktive Resend-/WhatsApp-/Voice-/Service-Role-Keys.
- Webhooks (Resend, WhatsApp, Voice, Widget) sind Route Handler; schnell antworten (persistieren + `processing_state='pending'` setzen), schwere Arbeit macht der Worker. Für KI-nahe Routen `maxDuration` explizit setzen.
- Verboten in apps/web: IMAP, pg-boss, langlaufende Loops, Filesystem-State. Web ist stateless.
- **Eine sichtbare Seite zu aktualisieren ist im Produktions-Build unzuverlässig** (das React, das Next 15.5 mitbringt, verliert das Wecksignal, wenn Seitendaten in mehreren Teilen ankommen): betrifft `router.refresh()`, `router.replace()` auf dieselbe Seite und `revalidatePath()` in einer Aktion; im Entwicklungs-Modus tritt es NICHT auf. Eine Rückmeldung, auf die sich jemand verlässt, zeigt die Komponente deshalb selbst an (Inbox-Antworten: `ReplyOutbox`) — oder die Seite wird neu aufgebaut (`redirect()` in eine andere Ansicht, kurz leer, aber zuverlässig). **Nicht verlässlich ist ein `redirect()` zurück in denselben offenen Drawer** (gemessen 2026-12-02: alter Stand oder Drawer verschwunden); dann antwortet die Aktion mit Daten und der Browser lädt neu (`window.location.assign`, Muster `components/ActionForm.tsx`). Änderungen an Aktionen und Formularen im Produktions-Build gegenprüfen. Details und offener Vorschlag: docs/chat-messenger.md.
- Öffentliche Hooks/Widget-Routen mit Rate Limit (z. B. Upstash Ratelimit oder eigener Supabase-Counter — Entscheidung mit mir in Phase 2).

### apps/worker → Hetzner (Docker)

- Einzelner Container **ohne Ingress**: kein Traefik, keine Domain, keine offenen Ports — nur ausgehende Verbindungen (Supabase inkl. Realtime, Anthropic/OpenAI, Resend, Meta Graph API, Twilio, HubSpot; ab Phase 9 ausgehender WebSocket zu xAI). Dadurch unabhängig von der restlichen Server-Infrastruktur. Wichtig für Phase 9: Der Voice-Anruf-WebSocket ist eine **ausgehende** Verbindung, die per Supabase-Realtime-Push (nicht Ingress) getriggert wird — die Ingress-freie Regel bleibt gültig.
- Immer `sudo docker compose` (v2, mit Leerzeichen), niemals `docker-compose`.
- **Image-Tags pinnen** (feste Node-Version). Keine Auto-Updates/`:latest` — ein Docker-Auto-Update hat auf diesem Server schon mal einen Ausfall verursacht.
- `restart: unless-stopped`, Healthcheck (pg-boss-Heartbeat), Env via `.env` neben der Compose-Datei, nie im Image.
- Deploy-Weg: GitHub Action baut das Worker-Image → GHCR → auf dem VPS `docker compose pull && docker compose up -d`.

## 13. Env-Variablen (Skeleton, `.env.example` pflegen)

Pflege-Orte: apps/web-Variablen in Vercel (Production/Preview getrennt), apps/worker-Variablen in `.env` auf dem VPS.

```
APP_URL=
SUPABASE_URL= / SUPABASE_ANON_KEY= / SUPABASE_SERVICE_ROLE_KEY=
DATABASE_URL_SESSION=          # direkte/Session-Verbindung — NUR apps/worker (pg-boss verträgt keinen Transaction-Pooler)
ANTHROPIC_API_KEY=
OPENAI_API_KEY=                # nur Embeddings
MASTER_ENCRYPTION_KEY=         # 32 Byte base64, für channels.config / integrations.config
RESEND_API_KEY=
RESEND_WEBHOOK_SECRET=         # Svix Signing Secret (wird nur einmal beim Anlegen des Webhooks angezeigt)
INBOUND_EMAIL_DOMAIN=          # z. B. in.zendori.de
# WhatsApp Meta — nur Plattform-Ebene für Embedded Signup (access_token + phone_number_id pro Org in channels.config):
WHATSAPP_APP_ID= / WHATSAPP_APP_SECRET= / WHATSAPP_VERIFY_TOKEN= / WHATSAPP_CONFIG_ID=
# WhatsApp Twilio (+ Voice-Twilio): AccountSid/AuthToken (+ ggf. API-Key SK/Secret) pro Org verschlüsselt in channels.config, NICHT hier
# HubSpot-Token: pro Org verschlüsselt in integrations.config, NICHT hier
# API-Integration (Phase 13): Zugangsdaten + Signatur-Schlüssel pro Verbindung verschlüsselt in api_connections.config, NICHT hier
# Stripe (Phase 15): STRIPE_SECRET_KEY= (Web + Worker, derselbe Schlüssel; Präfix = Test/Live) / STRIPE_WEBHOOK_SECRET= (nur Web, mehrere mit Komma)
# Kunden-Bündel (Phase 17b, nur Worker): TWILIO_BUNDLE_EMAIL= (optional, Empfänger der Twilio-Statusmails; Standard: Adresse unseres eigenen Bündels)
# Selbst-Anmeldung (Phase 16b, nur Web): LEGAL_TERMS_URL= / LEGAL_PRIVACY_URL= (optional, Standard zendori.ai) / SIGNUP_CLOSED= (optional, 1 schließt die Registrierung)
# Voice (Phase 9): XAI_API_KEY= (+ EU-Endpoint wo verfügbar); xAI-Webhook-Signing-Secret pro Nummer in channels.config, NICHT hier
```

## 14. Definition of Done (pro Feature)

- Typecheck, Lint, Tests grün; RLS-Test für neue Tabellen
- Webhook-/Ingest-Idempotenz getestet (doppelte Zustellung = keine Dublette)
- `.env.example` aktualisiert, kurze Doku in `docs/`
- Manuelle Testanleitung für mich (nummerierte Schritte, erwartetes Ergebnis)
- Keine offenen TODO-Platzhalter im gemergten Code
