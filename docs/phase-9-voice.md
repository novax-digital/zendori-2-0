# Phase 9 — Voice (xAI Grok Voice + Twilio SIP)

Anrufe erscheinen als ganz normale Konversationen (channel=voice) in der Inbox;
Transkript-Turns sind `messages`. Kein persistentes Agent-Objekt beim Provider:
Der „Agent" ist die `session.update`-Konfiguration aus `channels.config`
(`voiceChannelConfigSchema`), die der Worker beim Call-Join setzt.

## Architektur (Ende-zu-Ende)

```
Anrufer → Kundennummer (Rufumleitung) → Twilio-DE-Nummer
  → Elastic SIP Trunk (Origination sip:…@sip.voice.x.ai;transport=tls; Media Twilio↔xAI)
  → xAI: POST /api/hooks/voice?channel={channelId}   (signierter Webhook, Standard Webhooks)
  → Vercel: verify → Contact/Conversation/voice_calls persistieren → 200
  → 0009-Trigger: realtime.send('voice-dispatch', 'incoming_call', …, private)
  → Worker (ingress-frei, Realtime-Subscriber): Claim (ringing→connecting, atomar)
  → Worker joint wss://api.x.ai/v1/realtime?call_id=… (Bearer XAI_API_KEY)
  → session.update (Persona, Stimme, de-ASR, G.711 pcmu@8000, Function-Tools) → Begrüßung
  → Tools laufen IM WORKER mit gebundener org_id: kb_search (gleiche RAG-Funktion wie
    die Text-Pipeline), create_ticket, handoff_human (refer/Rückruf), end_call
  → Ende: voice_calls finalisiert, „Anruf beendet (mm:ss)"-Systemnachricht
  → Post-Call (pg-boss voice.post-call): classify + extract übers Gesamttranskript
    → Betreff/Priorität/Kontakt-Gaps; HubSpot-Sync greift danach regulär
```

Vereinfachung gegenüber dem alten §9: keine öffentlichen `/api/voice/tools/*`-Endpoints —
der Worker hält die WebSocket selbst, Tools sind worker-interne Funktionen.
Einzige neue Route: `POST /api/hooks/voice`. Fallback für verpasste Broadcasts:
3s-Sweep über `status='ringing'`; nach 30 s → `missed` + Inbox-Hinweis.

## Voice-Agenten (0015) und Agent-Modi

Agenten haben seit 0015 einen **Typ**: `voice` (bedient NUR Voice-Kanäle) oder `text`
(alle anderen). Voice-Agenten kennen genau zwei Verhalten (DB-Constraint):

- **autopilot** (= Session-Modus `answer`) — beantwortet Fragen RAG-gestützt (kb_search),
  kann Tickets aufnehmen und übergeben.
- **intake_only** — reine Annahme: begrüßen → Name/Rückrufnummer/Anliegen erfragen →
  zusammenfassen/bestätigen → `create_ticket` → verabschieden. Kein kb_search.

DB-Trigger erzwingen Typ-Match bei der Kanal-Zuweisung und Typ-Unveränderlichkeit,
solange Kanäle zugewiesen sind. Der Dispatch fällt bei Alt-Daten (Text-Agent auf
Voice-Kanal) auf den neutralen Intake-Modus zurück.

### Sicherheits-Schwellwert (0–1) — auch für Voice

`agents.confidence_threshold` (dieselbe Spalte wie beim Text-Agenten, Default 0.7) steuert
jetzt auch den Voice-Agenten. Im UI erscheint das Feld für Voice nur im Modus **Autopilot** —
in „Reine Annahme" wird nichts beantwortet, also gibt es nichts zu regeln (der gespeicherte
Wert bleibt beim Moduswechsel erhalten, Render-Marker `thresholdRendered`).

Wirkungsweise (Unterschied zum Text-Pfad, bewusst):

- **Text:** das Modell liefert eine `confidence` im Draft-JSON, der Worker vergleicht sie in
  Code gegen den Schwellwert (`process-message.ts`).
- **Voice:** ein Live-Gespräch hat keinen Entwurf, den man abfangen könnte — der Wert wird in
  den Session-Prompt injiziert (`lowConfidenceRule` in `session-config.ts`), inklusive
  derselben Anker-Skala wie im Draft-Prompt (0.9–1.0 / 0.7–0.89 / 0.4–0.69 / 0.0–0.39). Das
  Modell bewertet sich selbst und übergibt unterhalb des Werts per `handoff_human`
  (`reason="low_confidence"`). Das ist eine Modell-Regel, keine Code-Garantie — die harten
  Garantien bleiben unverändert: `handoffTool` unterdrückt `low_confidence` bei
  `handoff_enabled=false` serverseitig, und kb_search liefert nur, was die Wissensdatenbank
  wirklich hergibt.

Randfälle: **0** = „übergib nie allein wegen Unsicherheit" (eigene Prompt-Formulierung statt
eines nie erfüllbaren „unter 0"); **Übergabe-Schalter aus** = derselbe Schwellwert, aber statt
`handoff_human` sagt der Agent ehrlich, dass er es nicht sicher weiß, und bietet
`create_ticket` an.

### Eskalationsziel (Phase 12)

Steht der Agent auf „Als Ticket aufnehmen" (`agents.escalation_target='ticket'`), transferiert
`handoff_human` **nie** und flippt die Konversation nicht in den Human-Modus: jede Übergabe wird zur
Rückruf-Aufnahme (Ticket + `callback_ticket`-Event), Tool und Prompt versprechen keine Verbindung
(`buildHandoffTool`, `humanRequestRules`, `userRequestRule`). Details docs/phase-12-escalation.md.

### Anliegen-Aufnahme: vier Regeln aus dem Live-Test (2026-09-03)

Owner-Testanruf: Ticket-UUID vorgelesen, E-Mail verhört, kein eigenes Ticket-Angebot, E-Mail
abgefragt obwohl nicht angehakt. Die Fixes greifen an zwei Stellen — Prompt UND Tool —, weil
der Prompt allein beim Realtime-Modell nachweislich nicht reicht:

| Befund | Prompt (`session-config.ts`) | Tool (`tools.ts`) |
| --- | --- | --- |
| Ticketnummer vorgelesen | Stilregel „Nenne niemals Ticketnummern, IDs, Kennungen" | `create_ticket` gibt **keine** `ticket_ref` mehr zurück, sondern nur eine id-freie Sprech-Anweisung (`TICKET_CREATED_INSTRUCTION`) |
| E-Mail verhört | `EMAIL_CAPTURE_RULE`: die **gesamte** Adresse buchstabieren (auch nach dem @), „at"/„Punkt"/„Minus"/„Unterstrich"; einzige Ausnahme: geläufige Domains (gmail.com, gmx.de, web.de, t-online.de) als Wort; Bestätigung abwarten | Parameter `email_confirmed`; `email` ohne Bestätigung ⇒ Ablehnung **vor jedem Write** (`EMAIL_UNCONFIRMED_ERROR`); ungültige bestätigte Adresse ⇒ `EMAIL_INVALID_ERROR` statt stilles Verwerfen; ein Retry mit `email_confirmed=true` zählt nur, wenn der Anrufer seit der Ablehnung gesprochen hat (`callerTurns`, Session-Zähler über Transkriptions-Items); nach 3 Ablehnungen geht das Ticket **ohne** Adresse durch (`EMAIL_DROPPED_NOTE`, Loop-Schutz). **Post-Call-Extraktion füllt `contacts.email` bei Voice nicht mehr** — Transkript = rohe ASR, einzige vertrauenswürdige Quelle ist der bestätigte `create_ticket`-Pfad |
| Kein Ticket-Angebot | in `lowConfidenceRule` (jede Variante): „Sage NIEMALS nur, dass du es nicht weißt". Übergabe an + Schwellwert > 0 ⇒ `handoff_human` (§6; das Werkzeug entscheidet Transfer/Rückruf, sein Callback-Text enthält das Ticket-Angebot); sonst ⇒ selbst anbieten, „Warte nicht, bis der Anrufer danach fragt" | leeres `kb_search`-Ergebnis trägt dieselbe Weiche (`escalatesLowConfidence`): `KB_MISS_INSTRUCTION_HANDOFF` bzw. `KB_MISS_INSTRUCTION` — Prompt und Tool-Ausgabe schreiben nie verschiedene Werkzeuge für dieselbe Situation vor |
| Nicht angehakte Felder abgefragt | `intakeFieldRules`: Positivliste **und** explizite „Frage NICHT nach …"-Liste (auch nicht „zur Sicherheit"); Leerauswahl ⇒ „KEINE Kontaktdaten" | `buildCreateTicketTool(fields)`: Parameter bleiben alle (Freiwilliges wird gespeichert), aber die Beschreibungen sagen pro Session „wie erfragt" bzw. „NUR wenn unaufgefordert genannt; nicht erfragen" |

`email_confirmed` bleibt eine Modell-Behauptung (Sprache ist nicht prüfbar) — der Turn-Zähler
schließt nur den stillen Sofort-Retry, nicht eine Behauptung ohne vorherige Ablehnung.

Außerdem aus der Review: `end_call` im selben Batch wie ein **fehlgeschlagener** Tool-Aufruf (typisch:
abgelehntes `create_ticket`) legt nicht auf — die Session ersetzt die `end_call`-Ausgabe durch eine
Ablehnung und gibt dem Modell seinen Retry-Turn (`call-session.ts`, vor dem Hangup-Zweig); die
Intake-Regeln werden nach der Agent-Identität in beiden Modi noch einmal bekräftigt
(`INTAKE_RULES_TRAILER`), damit Persona-Text wie „frag immer nach der E-Mail" die Einstellung nicht
aushebelt.

### Rückrufnummer: Anrufer-ID im Prompt + `contacts.callback_phone` (0029)

Vorher wusste das System die Anrufernummer (SIP `From` → `contacts.phone`, `voice_calls.from_number`),
der Agent aber nicht — er konnte nur generisch nach „der Rückrufnummer" fragen. Jetzt:

- **Prompt:** der Dispatch lädt `contacts(name, phone)`; die Nummer steht sprechbar formatiert
  (`formatPhoneForSpeech`: +49 → 0, Vorwahl + Dreiergruppen, z. B. `+491701234567` → „0170 123 4567",
  `+493022334455` → „030 223 344 55") im Session-Kontext (`callbackNumberRule`). Ist `phone`
  Abfragefeld und die Nummer bekannt: „Dürfen wir Sie unter der Nummer zurückrufen, von der Sie
  gerade anrufen — 0170 123 4567?" — Ja ⇒ `use_caller_number=true`, keine `callback_number`; andere
  Nummer ⇒ in Zifferngruppen wiederholen, Ja abwarten, `callback_number` + `callback_confirmed=true`.
  Nummer unterdrückt ⇒ Rückrufnummer aktiv erfragen. `phone` kein Abfragefeld ⇒ Nummer nur als
  Kontext („frage nicht danach"), freiwillig genannte Nummern werden trotzdem übernommen.
- **Speichern (`create_ticket`):** dasselbe Bestätigungs-Gate wie bei der E-Mail (`callback_confirmed`,
  Turn-Zähler, Loop-Schutz nach 3 Ablehnungen ⇒ Ticket ohne Nummer). Genannte Nummern werden als
  **E.164** gespeichert (`toE164` mit der Ländervorwahl der Kanal-Nummer, Fallback +49) — die
  Anrufer-Zuordnung des Webhooks vergleicht exakt gegen die SIP-From-Nummer (`+…`), ein national
  gespeichertes „0170…" würde nie wieder gefunden. `contacts.phone` bleibt die Anrufer-ID
  (Matching-Schlüssel); eine abweichende Nummer landet in `contacts.callback_phone` (letzte Angabe
  gewinnt), und wenn der Anrufer die Anrufnummer bestätigt (`use_caller_number`), wird eine alte
  `callback_phone` geleert — Ticket-Zeile, Seitenleiste und HubSpot sagen dann dasselbe. Kontakt ohne
  Telefon (anonym) bekommt die genannte Nummer als `phone`; eine Nummer, die DIESER Anruf so
  geschrieben hat, darf derselbe Anruf noch korrigieren (`phoneGate.identityPhoneWritten`).
- **Inbox:** Seitenleiste zeigt „Rückrufnummer" (editierbar) unter „Telefon".
- **HubSpot:** `callback_phone` → Standard-Property `mobilephone` (Create + Gap-Fill auf gematchten
  Kontakten, bestehender CRM-Wert gewinnt); `phone` bleibt der Match-Schlüssel.
- **Ticket-Nachricht:** „Rückruf unter Anrufnummer …" bzw. „Rückruf: … (abweichend von Anrufnummer …)";
  genannte Nummern werden kompakt gespeichert (`normalizePhone`: Leerzeichen/Schrägstriche raus,
  `00…` → `+…`), „0170…" und „+49170…" gelten als dieselbe Nummer.

## Kanal-Einstellungen (Settings → Kanäle → Voice)

- **Begrüßung (Welcome Message)** — wird wörtlich per `force_message` gesprochen
  (Live-Evidenz 2026-07-21: force_message-Turns streamen Transkript-Deltas +
  `response.done`, landen also normal in der Inbox). Checkbox „Anrufer darf die
  Begrüßung unterbrechen" = das `interruptible`-Flag (Default aus). Leer ⇒ das Modell
  begrüßt frei (`response.create`). Bei aktivierter Aufzeichnung: §201-Hinweis
  (force_message) → dessen `response.done` (Fallback-Timer 6 s) → Begrüßung.
  UI-Empfehlungstext je nach Agent-Modus („Ich nehme Ihr Anliegen auf …" bei Annahme).
- **Stimme** — alle 28 Stimmen von xAI (9 weiblich, 19 männlich, alle mehrsprachig; Liste
  aus `GET /v1/tts/voices`, Stand 2026-12-02), gruppiert in `VoicePicker.tsx`, mit ▶-Hörprobe.
  Eine Custom-Voice-Id bleibt möglich (erscheint als „eigene Stimme“; eigene Stimmen legt
  xAI nur in den USA und per API nur für Enterprise an). Hörproben:
  `apps/worker/scripts/generate-voice-samples.ts` (echte xAI-Realtime-Session pro Stimme auf
  `grok-voice-3.0`, braucht `lame`) → `apps/web/public/voice-samples/<voice>.mp3`.
- **Sprache** — `languageHint` (de/en/fr/es/it/nl/pl/tr): ASR-Hint UND Gesprächssprache
  (Prompt-Block „Führe das Gespräch auf …, wechsle wenn der Anrufer wechselt").
- **Aussprache** (`pronunciations`, xAI `replace`) — eine Zeile je Wort, „Schreibweise =
  Aussprache“ (höchstens 50). Wirkt nur auf die Stimme: das Transkript in der Inbox behält
  die geschriebene Form (live geprüft 2026-12-02). xAI ersetzt ganze Wörter, ohne
  Groß/Klein, das längste zuerst. Fachbegriffe helfen beim Verstehen, die Aussprache beim
  Sprechen.
- **Antworten** (`reasoning`, xAI `reasoning.effort`) — „Gründlich“ = `high` (Standard von
  xAI, das Modell überlegt vor der Antwort), „Schnell“ = `none` (antwortet sofort,
  weniger sorgfältig).
- **Nachfragen bei Stille** (`idleCheckSeconds`, xAI `turn_detection.idle_timeout_ms`) —
  Aus | 8 | 12 | 20 s. Nach so viel Stille meldet xAI `input_audio_buffer.timeout_triggered`,
  legt einen stillen Anrufer-Eintrag an und antwortet selbst. Ohne Grenze geschähe das
  bis `maxCallSeconds` (live 2026-12-02), deshalb zählt `call-session.ts` mit: beim dritten
  Mal in Folge (`IDLE_CHECKS_BEFORE_HANGUP`) folgt auf die Nachfrage ein fester
  Abschiedssatz und das Auflegen (`ended_reason='caller_silent'`). Spricht der Anrufer
  dazwischen, beginnt die Zählung neu. Die stillen Einträge zählen nie als Anrufer-Turn. Der
  Prompt bekommt nur mit dieser Einstellung den Block „Stille in der Leitung“ (sonst
  begrüßte das Modell neu, statt nachzufragen).
- Fachbegriffe (Keyterms), Sprechtempo, Transfer-Nummer (gesetzt ⇒ Live-Transfer per
  REST `refer`; leer ⇒ Rückruf-Ticket), Aufzeichnung (opt-in, §201-Hinweis).

Die drei Grok-Voice-3.0-Optionen gehen nur in `session.update`, wenn sie gesetzt sind — ein
Kanal ohne sie bekommt genau die Sitzung wie vorher. Das Formular ist ein `ActionForm`
(CLAUDE.md §12: das Zurückleiten auf dieselbe Seite ließ sie im Produktions-Build leer).

**Modell:** Ein SIP-Anruf (`?call_id=`) kann sich kein Modell aussuchen, xAI bindet sein
Standardmodell, Stand 2026-12-02 `grok-voice-3.0` (2.0 ist abgekündigt). Der Worker schreibt das
Modell aus `session.created` je Anruf ins Log (`voice session created`, Feld `model`).

Aussprache-Regel (Style-Rules, 2026-07-21 verschärft): englische Begriffe werden mit
englischer Aussprache gesprochen — mit expliziter Beispielliste im Prompt.

## Telefonnummern-Verwaltung (0016) + Kanal-Kontingente (0017)

- **Kunde** (Settings → Telefonnummern): sieht seine Nummern, beantragt neue
  (Typ/Wunschregion/Notiz, Owner-only per RLS), zieht offene Anfragen zurück.
- **Operator** (Admin → Telefonnummern, seit 0033 automatisch): pro offener Anfrage
  Kanalname / Nummerntyp / Vorwahl (vorbelegt aus dem Kundenwunsch) und
  **„Kostenpflichtig bestellen"** — der Worker kauft, verbindet, registriert und setzt die
  Anfrage auf `active` (inkl. e164/SIDs/channel_id). **„Anfrage ablehnen"** entfernt eine
  Anfrage, solange nichts gekauft ist. Details unten unter „Nummern-Provisionierung".
- **Kontingente** (Admin → Kunde): max. Kanäle je Kanalart (form/email/whatsapp/voice/
  chat/test); leer = unbegrenzt, 0 = gesperrt. App-seitige Vorprüfung + BEFORE-INSERT-
  Trigger als Backstop.

## Nummernarten, Kosten im Dialog, eigene Vorwahl (Stand 2026-12-02)

**Was Twilio für Deutschland hat (live geprüft 2026-12-02):** nur **Festnetz (Ortsnetz)** und
**Mobilfunk**. Nationale Nummern (032) gibt es nicht — die Suche antwortet 404. Der Typ
`national` bleibt im gespeicherten Feld für alte Zeilen, angeboten wird er nicht mehr
(`ORDERABLE_PHONE_NUMBER_TYPES` in `packages/core/src/schemas.ts`, Kundendialog und Admin).

| Art | Was es ist | Nachweis |
|---|---|---|
| Festnetz (Ortsnetz) | Nummer mit Ortsvorwahl (z. B. 0511, 030). Anrufer sehen die Stadt. | **Adresse im Ortsnetz der Vorwahl** (kein Postfach), gleich der Adresse im Registerdokument |
| Mobilfunk | Handynummer (015x/016x/017x), bundesweit, ohne Ortsbezug | Adresse irgendwo in Deutschland |

Unser Festnetz-Bundle (Novax Digital, Hannover 30655) deckt deshalb **nur 0511** ab
(`OPERATOR_LOCAL_AREA`). Für jede andere Vorwahl lehnt Twilio den Kauf ab. Der Admin-Dialog
„Nummer bestellen“ warnt, wenn eine Festnetz-Anfrage eine andere Vorwahl wünscht.

**Kundendialog „Nummer beantragen“** (`/settings/phone-numbers?panel=new`): beide Arten mit
Monatspreis und einem Satz Erklärung; das Feld „Andere Vorwahl“ nur bei Festnetz; darunter
„Das kostet die Nummer (netto)“ mit dem Betrag der gewählten Art, dem Telefonie-Kanal (wenn er
etwas kostet), dem Preis je Gesprächsminute und dem Hinweis, ab wann berechnet wird — in der
Testphase einer selbst angemeldeten Organisation zusätzlich „Mit der Schaltung endet deine
kostenlose Testphase“. Der Knopf heißt „Kostenpflichtig beantragen“. Die Umschaltung zwischen
den Arten läuft ohne Script (CSS `:has()`), die Preise kommen aus `loadPhoneNumberCosts()`
(`apps/web/src/lib/channel-fees.ts`: Paket bzw. eigene Werte, sonst Einkauf; Minute aus der
Verbrauchspreisliste, sonst Einkauf).

**Empfehlung an Kunden:** die bekannte Nummer behalten und auf die Zendori-Nummer umleiten
(Rufumleitung beim eigenen Telefonanbieter). Dann wählen Anrufer die gewohnte Nummer mit der
eigenen Vorwahl, und die Zendori-Nummer kann eine 0511 sein — ohne Unterlagen.

### Eigene Vorwahl (Sonderweg, heute von Hand)

Will ein Kunde eine **neue** Festnetznummer mit der Vorwahl seines Standorts, braucht es ein
Bundle mit **dem Kunden als Endnutzer**. Twilios Anforderungen für „Germany: Local - Business“
(abgefragt 2026-12-02):

- Firmenname, Registernummer (HRB, USt-ID oder Steuernummer), Website, Vor- und Nachname der
  vertretungsberechtigten Person, deren geschäftliche E-Mail (Domain passend zur Firma)
- **Ein Dokument reicht meist:** der **Handelsregisterauszug** deckt Registernummer, Firmenname
  und Adresse ab. Ersatzweise Gewerbeanmeldung (Name + Adresse) plus Bestätigung des Finanzamts
  (Steuernummer)
- Die Adresse muss im Ortsnetz der Vorwahl liegen, darf kein Postfach sein und muss der Adresse
  im Dokument entsprechen

Ablauf für den Betreiber:

1. Unterlagen und Angaben vom Kunden holen (per Mail; nicht in Zendori speichern).
2. Twilio-Konsole → Regulatory Compliance → Bundles → neues Bundle „Germany: Local - Business“
   mit dem Kunden als End-User, seiner Adresse und dem Dokument; einreichen und auf
   `twilio-approved` warten.
3. In der Twilio-Konsole eine freie Nummer mit der Vorwahl heraussuchen.
4. Die Anfrage mit dem Skript erfüllen — **nicht** mit „Kostenpflichtig bestellen“ im Admin
   (der Worker nimmt immer unser Bundle):

   ```bash
   cd apps/worker
   TWILIO_BUNDLE_SID_LOCAL=<BU… des Kunden> APP_URL=https://app.zendori.ai \
     npx tsx --env-file=../../.env scripts/provision-voice-number.ts \
     --request <anfrage-uuid> --name "Telefon <Kunde>" --type local --number +4930…
   ```

   Die Adresse für den Kauf liest das Skript aus dem Bundle.

**Seit Phase 17a** (docs/concept-customer-bundle.md) reicht der Kunde die Unterlagen selbst in
Zendori ein, der Betreiber sieht sie im Bestell-Dialog, trägt Twilios Entscheidung ein und
bestellt danach ganz normal mit „Kostenpflichtig bestellen“ — der Worker nimmt dann das Bundle
des Kunden. Der Skript-Weg oben bleibt nur noch für Sonderfälle. Die Automatik bei Twilio ist
17b.

## Anruf-Ende (Live-Evidenz 2026-07-21)

xAI schließt den WebSocket beim Auflegen des Anrufers **abnormal** (non-1000). Ablauf:
ein Rejoin-Versuch; wird der verweigert und der Anruf hatte eine aktive Phase ⇒
`completed`/`remote_close` (vorher fälschlich `failed`/`reconnect_failed`). Close-Codes
werden jetzt geloggt (`voice ws closed`).

## Nummern-Provisionierung (Operator)

**Einmalig (manuell/Konsole):**

1. Twilio DE-Regulatory-Bundle (Novax als Business-End-User) über
   `numbering.twilio.com/v1/RegulatoryCompliance` anlegen und auf `twilio-approved`
   warten. **Pro genutztem Nummerntyp ein eigenes Bundle** — local (geografisch) und
   mobil (und ggf. national = 032) haben unterschiedliche regulatorische Anforderungen →
   `TWILIO_BUNDLE_SID_LOCAL` / `_MOBILE` / (optional `_NATIONAL`); nur die, die ihr nutzt.
2. Elastic SIP Trunk mit Origination-URI `sip:sip.voice.x.ai;transport=tls`
   (`trunking.twilio.com/v1/Trunks`) → `TWILIO_VOICE_TRUNK_SID`.
   ⚠️ `sips:`-Schema lehnt Twilio ab; TLS über den `;transport=tls`-Parameter.
   ⚠️ Außerdem `secure=true` (SRTP — ohne: Totenstille) und **`TransferMode=enable-all`**
   + `TransferCallerId=from-transferee`: Twilio lehnt SIP REFER standardmäßig ab
   (`disable-all`) — der xAI-Live-Transfer (§6 Handoff) schlug damit fehl inkl.
   Piepton beim Anrufer (live 2026-07-21). Der Mitarbeiter sieht mit
   from-transferee die Nummer des ANRUFERS. Kostenhinweis: das transferierte
   Bein ist eine normale Twilio-Outbound-Minute.

**Pro Kunde (automatisch, 0033):** Admin → Telefonnummern → „Kostenpflichtig bestellen".
Die Server-Action setzt die Anfrage nur auf `provisioning` (nichts Langlaufendes auf
Vercel); der Worker (`apps/worker/src/numbers/`, Poll alle 5 s, eine Anfrage nach der
anderen, atomarer Claim über `provision_started_at`) führt die Schritte aus:

1. Kontingent-Vorprüfung (`org_channel_limits`, voice) — nur solange nichts gekauft ist
2. Twilio: erst Nummer mit FriendlyName `zendori-pn-<id>` suchen (Idempotenz nach
   Absturz zwischen Kauf und Speichern), sonst DE-Suche des Typs (mit Vorwahl:
   `Contains=+49<vorwahl>` + Präfix-Filter, live geprüft 2026-11-13) und Kauf mit
   typ-passendem Bundle, `TrunkSid`, bei Ortsnetz `AddressSid` aus dem Bundle.
   e164/SIDs werden **sofort** auf der Anfrage gespeichert.
3. Voice-Kanal anlegen (Entwurf, inaktiv; Name = Kanalname, Default „Telefon <Org>") —
   ein vorhandener Voice-Kanal der Org mit derselben Nummer wird wiederverwendet.
4. xAI: evtl. alte Registrierung der Nummer löschen (das Secret gibt es nur einmal),
   neu registrieren (`byo_trunk`, Webhook `/api/hooks/voice?channel=…`), Secret
   verschlüsselt in die Channel-Config, Kanal aktivieren.
5. Anfrage → `active`.

Fehler ⇒ `failed` mit deutscher Fehlermeldung im Admin (nie Secrets; Kunde sieht weiter
„Wird eingerichtet"). **„Erneut versuchen"** setzt an der Stelle fort — eine gekaufte
Nummer / ein angelegter Kanal wird nie doppelt erzeugt. Ohne Kauf lassen sich Typ und
Vorwahl dabei korrigieren. Worker-Neustart mitten im Lauf ⇒ beim Boot `failed`
(„Unterbrochen …"), dann ebenfalls „Erneut versuchen".

**Worker-Env auf dem VPS** (`/opt/zendori-worker/.env`): `TWILIO_ACCOUNT_SID`,
`TWILIO_AUTH_TOKEN`, `TWILIO_VOICE_TRUNK_SID`, `TWILIO_BUNDLE_SID_LOCAL` / `_MOBILE`
(/ `_NATIONAL`), optional `TWILIO_ADDRESS_SID_LOCAL`, `XAI_API_KEY`,
`MASTER_ENCRYPTION_KEY` und `APP_URL=https://app.zendori.ai` (https Pflicht — xAI
registriert die Webhook-URL fest pro Nummer). Fehlt etwas, schlägt die bestellte Anfrage
mit den Variablennamen fehl; der Worker selbst läuft weiter.

**Fallback (CLI, Operator):** das Script bleibt für Sonderfälle (z. B. Nummer ohne
Kundenanfrage). Eine Anfrage, die der Worker gerade bearbeitet (`provisioning`), lehnt es
ab; mit `--request` beansprucht es die Anfrage wie der Worker.

```bash
cd apps/worker
APP_URL=https://app.zendori.ai npx tsx --env-file=../../.env scripts/provision-voice-number.ts \
  --org <org-uuid> --name "Telefon Strong Energy" --type local
# --type local | mobile | national (Pflicht) — wählt Twilio-Suche + passendes Bundle.
# national = 032-Nummern; braucht dann TWILIO_BUNDLE_SID_NATIONAL.
# APP_URL inline überschreiben: xAI verlangt eine https-Webhook-URL und registriert
# sie FIX pro Nummer — sie muss auf die Vercel-Produktion zeigen, nicht auf das
# lokale APP_URL=http://localhost:3000 aus der Dev-.env.
# Schlug Schritt 4 (xAI) fehl (z. B. ohne Credits), NICHT neu kaufen, sondern:
#   APP_URL=https://app.zendori.ai npx tsx --env-file=../../.env \
#     scripts/provision-voice-number.ts --complete-channel <channel-uuid>
```

Der Kunde richtet nur eine Rufumleitung auf die Twilio-Nummer ein (keine Portierung).

## Live-Gate (was NUR mit echtem xAI-Key + Testanruf verifizierbar ist)

Gebaut + gegen Mock-WS/Stubs getestet: Webhook-Verify/Idempotenz, Dispatch/Claim,
Session-Handshake, kumulatives Transkript (xAI-Delta!), Tool-Loop, Handoff-Pfade,
end_call, Post-Call-KI. **Offen bis zum echten Testanruf:**

**Erster echter deutscher Testanruf BESTANDEN (2026-07-15):** Qualität „überraschend gut",
Transkript sauber in der Inbox. Zwei Live-Fixes waren nötig:
1. **Twilio-Trunk braucht Secure Trunking (SRTP)** — `secure=false` ⇒ Anruf wird
   angenommen, aber Totenstille (Media-Timeout nach ~18 s, WS-Drop). `secure=true` setzen.
2. **KEINE Audio-Formate im `session.update`** — die SIP-Bridge verhandelt G.711 selbst;
   erzwungenes `audio/pcmu@8000` ⇒ Anrufer hört Lärm statt Sprache (Fix `e752aa4`).
Prompt-Feinschliff aus dem Call (englische Begriffe deutsch ausgesprochen, „Herr
<Vorname>") als STYLE_RULES in beiden Templates (`3e84fb0`); pro Org zusätzlich über
die Agent-Identität justierbar (wirkt ohne Deploy beim nächsten Anruf).

Weiterhin offen:

- Beta- vs. GA-Eventnamen (Receive-Switch akzeptiert beide).
- ~~Phone-Number-API-Feldnamen~~ **live verifiziert (2026-07-15):** die API antwortet
  in camelCase — `phoneNumberId`, Secret-Feld `dispatchSigningSecret` (Registrierung
  gibt ihn genau einmal zurück; Recovery = deregister + re-register, im CLI als
  `--complete-channel` umgesetzt). Webhook-URL muss https sein (Vercel-Prod-URL).
- SIP-Topologie: Shared-Trunk vs. Trunk pro Nummer; Twilio-CIDR-Allowlist bei xAI;
  TLS/SRTP-Anforderungen.
- Deutsche ASR-/Sprachqualität, Latenz, Minutenpreis — das eigentliche Phase-9-Gate.
- Verhalten von `refer` (Live-Transfer) am echten PSTN.

## Anruf-Aufzeichnung (Owner-Opt-in pro Kanal, seit 2026-07-15)

Settings → Kanäle → Telefon → „Anrufe aufzeichnen". Ablauf:

1. Webhook speichert den `X-Twilio-CallSid` aus den SIP-Headern in `voice_calls.metadata`.
2. Session spricht bei Aktivierung **zuerst** die Pflichtansage („Dieses Gespräch wird zur
   Qualitätssicherung aufgezeichnet.", `force_message` = garantierter Wortlaut — § 201 StGB
   verlangt beidseitige Einwilligung), dann die Begrüßung; parallel startet sie per Twilio-API
   eine **Dual-Channel-Aufnahme des einzelnen Calls** (kein Trunk-weites Recording).
3. Post-Call-Job lädt die WAV (kurzes Polling bis Twilio fertig ist), legt sie **org-scoped im
   Supabase-Storage (EU)** ab (`attachments`-Bucket), hängt sie als Systemnachricht + Anhang an
   die Konversation und **löscht die Kopie bei Twilio** (US-Speicherung nur transient).
4. Voraussetzung im Worker-Env: `TWILIO_ACCOUNT_SID`/`TWILIO_AUTH_TOKEN` — fehlen sie, ist
   Recording sauber deaktiviert (Warn-Log). Alles best-effort: ein Recording-Fehler killt nie
   den Anruf; eine nicht abgeholte Aufnahme bleibt bei Twilio (SID im Log) zur Hand-Recovery.

Verify-Punkt: ob xAI den `X-Twilio-CallSid`-SIP-Header durchreicht — falls nicht, loggt der
Dispatch „recording enabled but no X-Twilio-CallSid captured" und der Call läuft unaufgezeichnet.

## DSGVO (Blocker vor Kunden-Rollout — Owner-Aufgabe)

xAI Self-Serve = US-Verarbeitung, 30-Tage-Retention; **EU-Residenz + Zero Data
Retention sind Enterprise-only** (sales@x.ai). Twilio Voice ist ein weiterer
US-Prozessor. §7-Ausnahme ist erteilt, aber: vor echten Kundenanrufen AVV/SCCs/DPA
unterschreiben (wie Resend). Bis dahin nur Testanrufe mit Testdaten.
Audio-Recording ist seit 2026-07-15 als **Owner-Opt-in** umgesetzt (Abschnitt oben:
Pflichtansage, EU-Ablage, Twilio-Kopie wird gelöscht) — Produktiveinsatz erst nach
der DPA-Hausaufgabe; Default bleibt aus.

## Betriebshinweise

- Worker-Deploy/Restart trennt aktive Gespräche: `shutdown()` drained (Ansage +
  Hangup); Deploys außerhalb der Geschäftszeiten legen.
- Beim Boot werden verwaiste `connecting`/`active`-Calls als `failed` finalisiert
  (Single-Worker, §2).
- Kostenbegrenzung: Signaturprüfung, `provider_call_id`-Idempotenz,
  `VOICE_MAX_CONCURRENT_CALLS` (Default 10), `maxCallSeconds` (Default 900) —
  zusätzlich Twilio-Spend-Alerts einrichten (Operator).
