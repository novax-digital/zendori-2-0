# Festnetznummer mit eigener Vorwahl (Kunden-Bundle, Phase 17)

Owner-Auftrag 2026-12-02: „ja plane das automatische Kunden Bundle“, danach „weiter“ (mit allen
Empfehlungen unten). Vorgeschichte: docs/phase-9-voice.md, „Nummernarten, Kosten im Dialog,
eigene Vorwahl“.

Stand: **17a live** (Unterlagen sammeln, Entscheidung von Hand, Kauf mit dem Kunden-Bundle).
Migration **0053 eingespielt am 02.12.2026** (Probelauf in Produktion mit Rollback: 18 Prüfungen;
echt: 8 Prüfungen; über die API geprüft). 17b (Automatik bei Twilio) folgt nach „weiter“.

## Worum es geht

Eine deutsche Festnetznummer braucht bei Twilio ein geprüftes **Bundle**: Angaben zum Endnutzer
plus ein Dokument mit einer **Adresse im Ortsnetz der Vorwahl**. Unser eigenes Bundle (Novax,
Hannover) deckt nur 0511 ab. Will ein Kunde eine Nummer mit der Vorwahl seines Standorts, muss
ein Bundle **auf ihn** angelegt werden. Heute geht das nur von Hand über die Twilio-Konsole.

Ziel: Der Kunde reicht seine Unterlagen in Zendori ein, Zendori legt das Bundle bei Twilio an,
verfolgt die Prüfung und kauft danach die Nummer mit diesem Bundle. Der Kunde sieht jederzeit,
wo seine Anfrage steht.

## Was Twilio verlangt (abgefragt am 02.12.2026)

Regel „Germany: Local - Business“ und unser eigenes, freigegebenes Bundle als Muster (es besteht
aus genau einem Endnutzer und einem PDF):

| Teil | Inhalt |
|---|---|
| Endnutzer (Typ `business`) | `business_name`, `business_registration_number` (HRB, USt-ID oder Steuernummer), `business_website`, `first_name` + `last_name` der vertretungsberechtigten Person, deren geschäftliche `email` (Domain passend zur Firma) |
| Adresse (Twilio-Adressobjekt) | Firmenname, Straße, PLZ, Ort, Bundesland, Land DE — **im Ortsnetz der Vorwahl**, kein Postfach, gleich der Adresse im Dokument |
| Dokument | **Handelsregisterauszug** (Typ `commercial_registrar_excerpt`) deckt alles ab: Registernummer, Firmenname, Adresse. Ersatz ohne Handelsregister: **Gewerbeanmeldung** (`trade_license`: Name + Adresse) **plus** Bestätigung des Finanzamts (`tax_document`: Steuernummer) |
| Dateien | PDF, JPEG oder PNG, höchstens **5 MB** je Datei |

Die API (Regulatory Compliance v2, „Public Beta“):

1. Adresse: `POST /2010-04-01/Accounts/{Account}/Addresses.json`
2. Endnutzer: `POST https://numbers.twilio.com/v2/RegulatoryCompliance/EndUsers`
3. Dokument mit Datei: `POST https://numbers-upload.twilio.com/v2/RegulatoryCompliance/SupportingDocuments`
   (multipart: `FriendlyName`, `Type`, `Attributes` mit `address_sids`, `File`)
4. Bundle: `POST …/Bundles` mit `IsoCountry=DE`, `NumberType=local`, `EndUserType=business`,
   `FriendlyName`, `Email`
5. Endnutzer und Dokument zuordnen: `POST …/Bundles/{Sid}/ItemAssignments`
6. Vorprüfung: `POST …/Bundles/{Sid}/Evaluations` → `compliant` oder `noncompliant` mit Grund je
   Anforderung
7. Einreichen: `POST …/Bundles/{Sid}` mit `Status=pending-review`
8. Status: `draft` → `pending-review` → `in-review` → `twilio-approved` oder `twilio-rejected`

Nicht dokumentiert (beim ersten echten Lauf prüfen): Dauer der Prüfung, ob Bundles etwas kosten,
ob ein abgelehntes Bundle erneut eingereicht werden kann (der Plan legt dann ein neues an), wo
der Ablehnungsgrund außer im Status-Callback steht (der Plan liest das Dokument und die letzte
Vorprüfung). Für Tests gibt es `IsTest=true`: Twilio lehnt ein solches Bundle automatisch ab.

## Ablauf

### Für den Kunden

1. **Nummer beantragen** → Festnetz → „Andere Vorwahl“ z. B. 030 → „Kostenpflichtig beantragen“
   (wie heute, mit Kostenhinweis und Zahlungs-Sperre).
2. In der Liste steht die Anfrage mit **„Unterlagen fehlen“** und dem Knopf **„Unterlagen
   einreichen“**. Der öffnet einen eigenen Dialog:
   - Firma (wie im Register), Registernummer, Website — vorbelegt aus den Rechnungsdaten, wo
     vorhanden
   - Anschrift im Ortsnetz 030: Straße und Hausnummer, PLZ, Ort, Bundesland (Auswahl)
   - Vertretungsberechtigte Person: Vorname, Nachname, geschäftliche E-Mail
   - Nachweis: **Handelsregisterauszug** oder **Gewerbeanmeldung + Bestätigung des Finanzamts**
     (Datei-Upload, PDF/JPG/PNG, max. 5 MB)
   - Pflicht-Häkchen: „Ich darf diese Unterlagen für die Firma einreichen. Sie gehen zur Prüfung
     an unseren Telefonie-Anbieter Twilio (USA).“
3. Danach: **„Wird geprüft“** (Twilio braucht erfahrungsgemäß einige Werktage) → **„Freigegeben,
   Nummer wird eingerichtet“** → **„Aktiv“**.
4. Bei Ablehnung: **„Abgelehnt“** mit dem Grund von Twilio, so gut er sich lesen lässt, und
   „Unterlagen erneut einreichen“. Findet schon die Vorprüfung einen Fehler (z. B. ein Feld
   fehlt), steht er sofort da, noch bevor etwas zu Twilio zur Prüfung geht.
5. Eine zweite Nummer mit derselben Vorwahl braucht keine neuen Unterlagen: Das freigegebene
   Bundle gilt für das Ortsnetz weiter.

### Für den Betreiber

- Admin → Telefonnummern zeigt je Anfrage den Stand des Nachweises.
- **„Kostenpflichtig bestellen“** ist bei solchen Anfragen erst nach der Freigabe möglich; der
  Worker kauft dann mit dem Bundle des Kunden und dessen Adresse (statt unseres Bundles).
- „Erneut versuchen“, wenn ein technischer Schritt scheitert (wie heute beim Nummernkauf).

### Im Worker (neue Aufgabe `numbers.bundle`, Poll wie bei der Nummernbestellung)

1. Eingereichte Unterlagen: Adresse → Endnutzer → Dokument(e) hochladen → Bundle →
   zuordnen → Vorprüfung. `compliant` ⇒ einreichen; `noncompliant` ⇒ Grund speichern, der Kunde
   korrigiert. Jeder Schritt speichert sein Ergebnis sofort und setzt nach einem Absturz dort
   fort, wo er war (gleiches Muster wie `apps/worker/src/numbers/provision.ts`).
2. Eingereichte Bundles: alle 30 Minuten den Status abfragen (kein Webhook — der Worker hat
   keinen Eingang, und das bleibt so).
3. Freigabe ⇒ Anfrage „bereit zum Bestellen“, unsere Kopie der Dokumente wird gelöscht.
4. Ablehnung ⇒ Grund speichern, Dokumente löschen.

## Datenmodell (Migration 0053, Entwurf)

```sql
create table public.number_bundles (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations (id) on delete cascade,
  area_code text not null,                 -- ohne führende 0, z. B. '30'
  status text not null default 'submitted'
    check (status in ('submitted', 'building', 'needs_changes', 'in_review',
                      'approved', 'rejected', 'failed')),
  -- Endnutzer
  business_name text not null, registration_number text not null, website text,
  rep_first_name text not null, rep_last_name text not null, rep_email text not null,
  -- Adresse im Ortsnetz
  street text not null, postal_code text not null, city text not null, region text not null,
  -- Nachweis
  document_kind text not null check (document_kind in ('register_excerpt', 'trade_license')),
  document_paths text[] not null,          -- privater Bucket number-documents
  documents_deleted_at timestamptz,
  consent_at timestamptz not null, consent_by uuid references auth.users (id) on delete set null,
  -- Twilio
  twilio_address_sid text, twilio_end_user_sid text, twilio_document_sids text[],
  twilio_bundle_sid text unique,
  problem text,                            -- Vorprüfung oder Ablehnung, für den Kunden lesbar
  last_error text, attempts integer not null default 0,
  started_at timestamptz, next_check_at timestamptz,
  submitted_at timestamptz, decided_at timestamptz,
  created_at timestamptz not null default now()
);
alter table public.phone_numbers add column bundle_id uuid references public.number_bundles (id);
```

- **RLS:** Lesen nur Inhaber/Admin der Organisation (die Zeile enthält Name und E-Mail einer
  Person). Schreiben nur Service Role; die Aktion „Unterlagen einreichen“ prüft vorher die
  Sitzung und die Rolle (Muster des Einrichtungs-Assistenten).
- **Speicher:** neuer privater Bucket `number-documents`, ohne Richtlinien für Clients — nur die
  Aktion (Hochladen) und der Worker (Lesen, Löschen) greifen mit der Service Role darauf zu.
- Ein freigegebenes Bundle je Organisation und Vorwahl wird für weitere Nummern wiederverwendet.

## Datenschutz und Sicherheit

- Ein Handelsregisterauszug enthält personenbezogene Daten (Geschäftsführer, oft mit
  Geburtsdatum und Wohnort). Er geht an Twilio (USA, bereits freigegebener Dienstleister) und von
  dort an die zuständige Stelle des Landes. **AVV Anlage 3, Zeile Twilio** muss um „Nachweise für
  Rufnummern (Registerauszug, Anschrift, vertretungsberechtigte Person)“ ergänzt werden —
  Aufgabe Owner.
- Unsere Kopie lebt nur bis zur Entscheidung (Freigabe oder Ablehnung), höchstens 30 Tage.
  Danach bleiben nur die Twilio-Kennungen und die Formularangaben.
- Upload: nur PDF/JPEG/PNG (Dateikopf geprüft, nicht nur die Endung), höchstens 5 MB, nie
  öffentlich erreichbar, nie in Logs.
- Keine neuen Geheimnisse in der Web-App: Twilio spricht weiter nur der Worker.

## Was neu ist (Umfang)

| Bereich | Neu |
|---|---|
| Datenbank | Migration 0053 (Tabelle, Spalte, Bucket, RLS) + RLS-Test |
| Web | Dialog „Unterlagen einreichen“ mit Upload, Statusanzeige in der Liste, Admin-Spalte und Bestell-Sperre bis zur Freigabe |
| Worker | `numbers.bundle` (Aufbau, Vorprüfung, Einreichen, Statusabfrage, Aufräumen); Nummernkauf mit Kunden-Bundle |
| Core | Formular-Schema (zod), Zustände, Text der Ablehnungsgründe |
| Mails | optional: an den Inhaber bei Ablehnung und wenn die Nummer aktiv ist |
| Abhängigkeiten | keine neuen |
| Umgebung | optional `TWILIO_BUNDLE_EMAIL` (Empfänger der Twilio-Statusmails; ohne Angabe die Adresse unseres Bundles) |

## Schritte

- **17a — Unterlagen sammeln:** Migration 0053, Dialog mit Upload, Statusanzeige, Admin-Ansicht
  mit Download des Dokuments, Entscheidung von Hand, Kauf mit dem Kunden-Bundle. Damit ist der
  ganze Weg schon nutzbar: der Betreiber legt das Bundle in der Twilio-Konsole an. **STOP.**
- **17b — Automatisch bei Twilio:** Worker-Aufgabe, Vorprüfung, Statusabfrage, Kauf mit
  Kunden-Bundle, Löschen der Dokumente, Mails. Echter Test mit `IsTest=true` (Twilio lehnt
  automatisch ab — so läuft der ganze Weg einmal gegen das echte Twilio, ohne Prüfung durch
  einen Menschen). **STOP.**

## Entscheidungen (Owner 2026-12-02: „weiter“ = die Empfehlungen)

1. **Bestellen nach der Freigabe:** per Klick „Kostenpflichtig bestellen“ im Admin (wie jeder
   Nummernkauf).
2. **Gewerbeanmeldung** wird zusätzlich zum Handelsregisterauszug angenommen.
3. **Aufbewahrung** unserer Dokumentkopie: bis zur Entscheidung, höchstens 30 Tage.
4. **Mails an den Kunden** bei Ablehnung und bei Aktivierung (17b).
5. **Echter Test** gegen Twilio mit einem Test-Bundle (`IsTest=true`) in 17b.
6. **AVV**: Ergänzung der Twilio-Zeile vor dem ersten Kunden (Aufgabe Owner).

## Gebaut in 17a

**Kunde** (Einstellungen → Telefonnummern):

- „Nummer beantragen“ → Festnetz → „Andere Vorwahl“. Die Vorwahl muss als Zahl lesbar sein
  („030“, „030 (Berlin)“, „+49 30“); sonst „Bitte die Vorwahl mit Ziffern angeben“. Sie steht
  ab jetzt auch in `phone_numbers.area_code`.
- Liegt die Vorwahl außerhalb von 0511, zeigt die Liste unter „Angefragt“ den Stand des
  Nachweises: **Unterlagen fehlen** → **Nachweis wird geprüft** → **Nachweis freigegeben**, oder
  **Nachweis abgelehnt** mit dem Grund. Dazu „Unterlagen einreichen“ bzw. „Unterlagen erneut
  einreichen“. Nur Inhaber und Admins sehen das; Mitarbeiter sehen nur „Angefragt“.
- Dialog „Nachweis für die Vorwahl 030“: Firma, Registernummer, Website, Anschrift (vorbelegt aus
  den Rechnungsdaten), Bundesland, vertretungsberechtigte Person, Art des Nachweises
  (Handelsregisterauszug **oder** Gewerbeanmeldung + Bestätigung des Finanzamts), Datei(en),
  Pflicht-Häkchen. Die Dateien gehen direkt aus dem Browser in den privaten Speicher (signierte
  Upload-Adressen); die Aktion prüft danach Größe und **echten Dateityp am Inhalt** und legt den
  Nachweis an. Was nicht durchgeht, wird sofort wieder gelöscht.
- Eine weitere Nummer mit derselben Vorwahl hängt sich an den freigegebenen Nachweis, ohne neue
  Unterlagen. Eine zurückgezogene Anfrage nimmt ihren (nicht freigegebenen) Nachweis mit.

**Betreiber** (Admin → Telefonnummern → Bestellen):

- Der Dialog zeigt alle Angaben und einen 10-Minuten-Link je Dokument. Damit in der
  Twilio-Konsole ein Bundle „Germany: Local - Business“ anlegen und einreichen.
- Ergebnis eintragen: **„Als freigegeben eintragen“** mit der Bundle-SID (`BU…`) oder **„Als
  abgelehnt eintragen“** mit einem Grund für den Kunden. Beides löscht unsere Kopie der Dokumente.
- Bestellen und Eintragen zeigen ihre Fehler im Dialog selbst an und laden die Seite nach Erfolg
  neu (`AdminForm`): Eine Weiterleitung zurück in denselben offenen Dialog zeigte im
  Produktions-Build oft den alten Stand (CLAUDE.md §12).
- **„Kostenpflichtig bestellen“** geht für eine fremde Vorwahl erst mit freigegebenem Nachweis
  für genau diese Vorwahl (Aktion und Worker prüfen es). Der Worker kauft dann mit dem Bundle des
  Kunden und der Adresse darin — nie mit `TWILIO_ADDRESS_SID_LOCAL`.

**Technik:** `supabase/migrations/0053_number_bundles.sql`; Regeln in
`packages/core/src/number-bundles.ts` (auch im Browser: `@zendori/core/number-bundles`);
`apps/web/src/lib/number-bundles.ts`, `app/settings/phone-numbers/documents-actions.ts`,
`components/phone-numbers/NumberDocumentsForm.tsx`, `app/admin/phone-numbers/BundleProof.tsx`;
Worker `customerBundleFor()` in `apps/worker/src/numbers/provision.ts`. Vor der Migration
verhält sich alles wie vorher (keine Nachweis-Anzeige, der Worker liest ohne `bundle_id`).

**Für 17b offen:** Bundle automatisch bei Twilio anlegen und verfolgen; Aufräumen nach 30 Tagen
(auch Uploads, die nie eingereicht wurden, unter `<org>/uploads/`); Mails an den Kunden.

## Testanleitung 17a

Voraussetzung: 0053 eingespielt, Web und Worker auf dem neuen Stand.

1. Als Inhaber: Einstellungen → Telefonnummern → „Nummer beantragen“ → Festnetz, Vorwahl
   `030`, „Kostenpflichtig beantragen“. **Erwartet:** Meldung „Für die Vorwahl 030 brauchen wir
   noch deinen Nachweis“, in der Liste „Unterlagen fehlen“ und „Unterlagen einreichen“.
2. „Unterlagen einreichen“. **Erwartet:** Dialog mit vorbelegter Firma und Anschrift.
3. Ohne Datei absenden. **Erwartet:** „Bitte noch hochladen: Handelsregisterauszug.“
4. Eine Textdatei, umbenannt in `.pdf`, hochladen und absenden. **Erwartet:** „Bitte nur PDF,
   JPG oder PNG hochladen.“
5. Ein echtes PDF, alle Felder, Häkchen, absenden. **Erwartet:** „Unterlagen eingereicht“, in
   der Liste „Nachweis wird geprüft“.
6. Als Plattform-Admin: Admin → Telefonnummern → „Bestellen“. **Erwartet:** alle Angaben, Link
   „Handelsregisterauszug öffnen“ (öffnet das PDF).
7. „Kostenpflichtig bestellen“. **Erwartet:** „Für die Vorwahl 030 fehlt ein freigegebener
   Nachweis des Kunden.“
8. Grund eintragen, „Als abgelehnt eintragen“. **Erwartet:** Der Kunde sieht „Nachweis
   abgelehnt“ mit dem Grund und „Unterlagen erneut einreichen“.
9. Neu einreichen (diesmal z. B. Gewerbeanmeldung + Finanzamt: zwei Dateien).
10. Als Admin eine echte Bundle-SID eintragen („Als freigegeben eintragen“), dann
    „Kostenpflichtig bestellen“. **Erwartet:** Der Worker kauft eine 030-Nummer mit dem Bundle
    des Kunden. ⚠️ Das kostet Geld und braucht ein von Twilio freigegebenes Bundle — nur mit
    einem echten Kunden.
11. Eine zweite Nummer mit `030` beantragen. **Erwartet:** keine Unterlagen nötig, „Nachweis
    freigegeben“.

## Geprüft (17a)

- **Migration 0053** auf einer lokalen Datenbank mit allen echten Migrationen bis 0052: 22
  Prüfungen — Prüfregeln der Spalten (Vorwahl ohne 0, PLZ, höchstens zwei Dokumente, Freigabe
  nur mit Bundle-SID und Zeitpunkt), lesen nur Inhaber/Admin der eigenen Organisation (nicht
  Mitarbeiter, nicht fremde, nicht Besucher), schreiben nur die Service Role, Verknüpfung nur zu
  einem Nachweis derselben Organisation, Löschen eines Nachweises löst nur die Verknüpfung,
  privater Speicher mit 5 MB / PDF, JPEG, PNG und ohne Richtlinie. Zweimal einspielen schlägt
  sauber fehl.
- **Browser** gegen Attrappen für Datenbank, Anmeldung und Dateispeicher (Entwicklungs-Modus und
  Produktions-Build): der ganze Weg von Antrag über Ablehnung und erneutes Einreichen bis
  Freigabe, Bestellung und zweite Nummer; zu große Datei, falsche Datei, fehlendes Häkchen, nur
  eine von zwei Dateien; Mitarbeiter ohne Einblick; Zurückziehen räumt auf; Handy und dunkles
  Design.
- **Worker:** Kauf mit dem Kunden-Bundle und dessen Adresse, Ablehnung ohne passenden Nachweis
  (Tests in `apps/worker/test/number-provisioning.test.ts`).
- **Nicht geprüft:** gegen das echte Supabase (Speicher, RLS — der RLS-Block in
  `packages/core/test/rls.test.ts` läuft nur gegen eine lokale Supabase-Instanz) und gegen das
  echte Twilio.
