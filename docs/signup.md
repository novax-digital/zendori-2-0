# Selbst-Anmeldung (Phase 16b, Migration 0051)

Owner-Entscheidungen 2026-11-27: Kunden melden sich selbst an (Name, Unternehmen, E-Mail),
bestätigen die Adresse über einen Link, legen dort ihr Passwort fest und arbeiten sofort — ohne
Demo und ohne Freigabe durch den Betreiber. Pflicht-Häkchen für AGB und Datenschutz, mit
gespeichertem Zeitpunkt. Solange nichts live ist, ist alles kostenlos (Tests mit Tageslimit);
Zahlungsdaten sind fällig, sobald ein Kanal live gehen soll.

**Owner-Entscheidung 2026-12-02:** Die Auftragsverarbeitung gehört nicht in die Anmeldung — dort
reichen AGB und Datenschutzerklärung. Der AVV ist ein eigenes Dokument
(`docs/legal/AVV_Zendori.pdf`). Damit ist die Registrierung **offen**, sobald dieser Stand
ausgeliefert ist; die frühere Regel „geschlossen, bis `LEGAL_DPA_URL` gesetzt ist“ gibt es nicht
mehr.

Stand: **Migration 0051 ist seit dem 01.12.2026 eingespielt.**

## Der Ablauf

1. **`/register`** — Name, Unternehmen, E-Mail und das Pflicht-Häkchen („Ich akzeptiere die AGB
   und habe die Datenschutzerklärung zur Kenntnis genommen.“, beide Dokumente als Link in neuem
   Tab). Die Anmeldeseite verlinkt dorthin.
2. **E-Mail** „Willkommen bei Zendori – bitte bestätige deine E-Mail-Adresse“ mit einem Link, der
   48 Stunden gilt. Die Seite sagt nur „Schau in dein Postfach“.
3. **`/register/bestaetigen`** — Passwort wählen (mindestens 8 Zeichen, zweimal). Erst das
   Absenden legt etwas an; das bloße Öffnen des Links nicht (Mail-Scanner öffnen Links).
4. Danach ist der Kunde **angemeldet**. Der Betreiber muss nichts tun. Seit Phase 16c (Migration
   0052) landet er zuerst im **Einrichtungs-Assistenten** (`/willkommen`,
   docs/onboarding-wizard.md) und von dort in der Inbox; ohne die Migration direkt in der Inbox.

Was beim Absenden des Passworts entsteht, in dieser Reihenfolge:

| Schritt | Was |
| --- | --- |
| Konto | mit bestätigter E-Mail-Adresse und dem Namen |
| Organisation | Name = Unternehmen, Kürzel aus dem Namen (bei Gleichheit mit Zufalls-Endung) |
| Inhaber | wer sich angemeldet hat |
| Abrechnung über Stripe | eingeschaltet, „ab diesem Monat“. An Stripe geht dabei **nichts** — erst wenn der Kunde Rechnungsdaten speichert |
| Anmelde-Nachweis | die bestätigte Zeile in `signups`: wer, wann zugestimmt, welche Dokumente (mit Link) |
| Rechnungsdaten | vorbelegt mit Unternehmen und E-Mail |
| Paket | das Paket „für neue Anmeldungen“, falls eines markiert ist; sonst nur Verbrauch |

Scheitert ein Schritt, wird alles zurückgenommen, und der Link funktioniert weiter.

**Wer schon ein Konto hat** und sich noch einmal anmeldet, sieht dieselbe Seite „Schau in dein
Postfach“, bekommt aber eine andere Mail: „Du hast schon ein Zendori-Konto“ mit dem Weg zur
Anmeldung und einem Link zum Passwort-Zurücksetzen. So verrät das Formular nicht, ob eine Adresse
Kunde ist.

## Offen oder geschlossen

Die Registrierung ist **offen**. Schließen lässt sie sich mit `SIGNUP_CLOSED=1` — gedacht als
Bremse für den Tag, an dem das öffentliche Formular missbraucht wird. Dann zeigt `/register` „Die
Registrierung ist gerade geschlossen“ mit dem Weg zur Demo, nichts lässt sich absenden, und die
Anmeldeseite zeigt „Demo-Anruf anfordern“ statt „Kostenlos registrieren“.

| Variable (Web, Vercel) | Bedeutung | Ohne Angabe |
| --- | --- | --- |
| `LEGAL_TERMS_URL` | Link zu den AGB | `https://zendori.ai/agb` |
| `LEGAL_PRIVACY_URL` | Link zur Datenschutzerklärung | `https://zendori.ai/datenschutzerklaerung` |
| `SIGNUP_CLOSED` | `1` schließt die Registrierung | offen |

Eine geänderte Variable gilt in Vercel erst nach einem neuen Deployment. Genau diese Links und
ihre Beschriftung werden mit jeder Anmeldung gespeichert — als das, was akzeptiert wurde.

Außerdem nötig (alles schon vorhanden): `RESEND_API_KEY`, `RESEND_FROM`, `APP_URL`,
`MASTER_ENCRYPTION_KEY`, `STRIPE_SECRET_KEY`. Ohne Stripe-Schlüssel gibt es keine
Zahlungsdaten-Pflicht (siehe unten).

## Testphase

Die Testphase läuft **von der Anmeldung bis zu dem Moment, in dem der erste Kanal live geht**. Nur
selbst angemeldete Organisationen haben eine; eine Organisation, die der Betreiber angelegt hat,
hat keine und wird berechnet wie bisher.

- **Nichts wird berechnet:** kein Verbrauch (KI, Wissens-Indexierung, E-Mails, …) und keine festen
  Gebühren eines Pakets. Ausnahme: bestellte Rufnummern — eine Nummer wird nur mit hinterlegten
  Zahlungsdaten bestellt und kostet ab dem Tag, an dem sie aktiv ist.
- **Tests im Reiter „Test“** eines Chat-Kanals: höchstens **50 Nachrichten in 24 Stunden**
  (`TEST_PHASE_DAILY_MESSAGES`). Darüber bleibt die Nachricht im Gespräch, die KI antwortet aber
  nicht; der Chat zeigt stattdessen „Das Tageslimit für Tests ist erreicht …“. Der Reiter „Test“
  zeigt den Stand („bisher 12“) und am Limit eine Warnung.
- **Ende:** mit dem ersten aktiven Kanal (Formular, E-Mail, WhatsApp, Voice, Chat — alte
  Test-Kanäle zählen nicht). Ab diesem Moment zählt der Verbrauch nach Preisliste, das Tageslimit
  entfällt. Den Kanal wieder auszuschalten bringt die Testphase nicht zurück.
- **Feste Paketgebühren** (Grundgebühr) fallen ab dem Monat an, in dem der erste Kanal live ging —
  der Monat zählt voll, wie bei der Kanal-Gebühr. Eine Einrichtungsgebühr wird in diesem Monat
  berechnet (statt im Monat der Anmeldung).
- Der Betreiber sieht auf der Kundenseite (Admin → Abrechnung → Kunde), was die Testphase im Monat
  gekostet hat („37 Vorgänge aus der Testphase … Einkauf: …“).

Wo das entschieden wird: `billing_free_until()` in der Datenbank (ein Zeitpunkt je Organisation),
angewendet von `billing_org_rollup` (Verbrauch) und `fixedFeesInMonth()` in
`packages/core/src/test-phase.ts` (feste Gebühren).

## Zahlungsdaten, bevor ein Kanal live geht

Eine Organisation, die über Stripe abgerechnet wird — **jede selbst angemeldete**, und jede, bei
der der Betreiber „Über Stripe abrechnen“ einschaltet — kann einen Kanal nur live schalten, wenn
**vollständige Rechnungsdaten und eine Zahlungsart** hinterlegt sind.

- Neue Kanäle entstehen bis dahin als **Entwurf**. Einrichten und (Chat) im Reiter „Test“
  ausprobieren geht ohne Einschränkung.
- Statt des Schalters „Aktiv“ steht am Entwurf der Knopf „Zahlungsdaten hinterlegen“ bzw.
  „Zahlungsart hinterlegen“; die Kanal-Übersicht zeigt den Hinweis dazu.
- Eine Rufnummer lässt sich ohne Zahlungsdaten nicht beantragen.
- Die Datenbank setzt die Regel selbst durch (Auslöser `channels_require_payment`, Fehlercode
  `ZP001`): Mitglieder schreiben Kanäle mit ihrer eigenen Sitzung, eine Prüfung nur in der Web-App
  ließe sich umgehen. Worker und Betreiber (Service Role) sind nicht gesperrt.
- Organisationen **ohne** Stripe-Abrechnung sind nicht betroffen. Beim Einspielen hatte keine
  Organisation Stripe-Abrechnung eingeschaltet, die Regel trifft also keinen Bestandskunden.

Das Banner „Rechnungsdaten/Zahlungsart hinterlegen“ erscheint in der Testphase nicht — es ist noch
nichts fällig. Die Abrechnungsseite zeigt stattdessen „Testphase: Bisher ist alles kostenlos“.

Diese Pflicht stand im Plan bei Schritt 16d. Sie ist hier schon enthalten, weil ein selbst
angemeldeter Kunde sonst ohne Zahlungsdaten live gehen könnte. Für 16d bleibt die Checkliste.

## Paket „für neue Anmeldungen“

Admin → Preise & Pakete → Paket → Schalter **„Für neue Anmeldungen“**. Wer sich selbst
registriert, startet mit diesem Paket (monatliche Laufzeit, mit seinen Kanal-Kontingenten).

- Es kann immer nur **ein** Paket markiert sein; beim Speichern wechselt die Markierung.
- Das Paket muss **aktiv** sein.
- Ist keines markiert, starten neue Kunden **ohne Paket**: nur Verbrauch nach der
  Standard-Preisliste, keine Kontingente.
- Die Übersicht zeigt am Paket das Kennzeichen „Neue Anmeldungen“ und sagt im Text zur Tabelle, womit
  neue Kunden starten.

## Was gespeichert wird

Tabelle `signups` (nur Service Role, keine Policies): E-Mail, Name, Unternehmen, Zeitpunkt der
Zustimmung, die verlinkten Dokumente, Ablauf des Links, und — nach der Bestätigung — Konto und
Organisation.

- Vom Link wird nur ein **Abdruck** (SHA-256) gespeichert. Wer die Tabelle liest, hat keinen
  funktionierenden Link.
- Eine **bestätigte** Anmeldung ist der Anmelde-Nachweis der Organisation und wird mit ihr gelöscht
  (`org.purge`). Der Betreiber sieht ihn auf der Kundenseite im Admin (Block „Anmeldung“).
- Eine **nicht bestätigte** Anmeldung löscht der Worker sieben Tage nach Ablauf des Links.
- In Logs stehen keine Namen und Adressen.

## Schutz vor Missbrauch

Das Formular ist öffentlich und verschickt Mails an eine Adresse, die der Besucher wählt.

- Unsichtbares Feld (Honeypot) und ein Zeitstempel im Formular: Was in weniger als 3 Sekunden
  abgeschickt wird, wird abgelehnt.
- Rate-Limits (Upstash): 8 Anmeldungen je Anschluss und Stunde, 3 je Adresse und Stunde, 30
  Passwort-Versuche je Anschluss und Stunde.
- Zusätzlich in der Datenbank gezählt (greift auch, wenn Upstash ausfällt): höchstens 5 Anfragen
  je Adresse am Tag — danach sagt die Seite dasselbe, es geht aber keine Mail mehr raus — und 300
  Anfragen insgesamt je Stunde. Auch Anfragen für Adressen, die schon ein Konto haben, zählen mit.
- Die Mail übernimmt vom Formular nur einen Vornamen, der wie einer aussieht. Der Firmenname steht
  nie in der Mail — sonst ließe sich über das Formular fremder Text an fremde Adressen schicken.
- Vor dem Klick auf den Link gibt es weder Konto noch Organisation.

## Technik

| Teil | Ort |
| --- | --- |
| Migration | `supabase/migrations/0051_signup.sql` |
| Formular, Link, Zustand einer Anmeldung, Kürzel | `packages/core/src/signup.ts` |
| Testphase, Tageslimit, feste Gebühren, Zahlungs-Sperre | `packages/core/src/test-phase.ts` |
| Anlegen und Abschließen (Service Role) | `apps/web/src/lib/signup.ts` |
| Seiten und Aktionen | `apps/web/src/app/register/` |
| Dokument-Links, „ist die Registrierung offen?“ | `apps/web/src/lib/legal.ts` |
| Mails | `packages/channels/src/notifications/signup-email.ts` |
| Aufräumen alter Anmeldungen | `apps/worker/src/pipeline/signups.ts` (im Scan) |
| Tageslimit | `apps/web/src/app/api/widget/message/route.ts`, `apps/worker/src/pipeline/process-message.ts` |
| Admin: Schalter am Paket, Anmelde-Nachweis | `apps/web/src/app/admin/pricing/…`, `apps/web/src/app/admin/_components/SignupRecord.tsx` |

Migration 0051 im Überblick: Tabelle `signups`; Spalte `packages.is_signup_default` (höchstens ein
markiertes Paket); Funktionen `billing_free_until`, `org_test_usage` (beide nur Service Role),
`org_payment_gate` (Mitglieder für die eigene Organisation); `billing_org_rollup` wie in 0040, nur
dass Verbrauch vor dem Ende der Testphase ausgelassen und als Zeile `free_usage` gemeldet wird;
Auslöser `channels_require_payment`.

Rückmeldungen der Formulare kommen aus der Aktion selbst (`useActionState`) und hängen nicht davon
ab, dass die Seite neu gerendert wird (CLAUDE.md §12).

## Ausrollen

1. **Migration 0051 einspielen** — erledigt am 01.12.2026 (Probelauf mit Rollback, dann echt,
   Ledger-Zeile, `notify pgrst`). Der bis dahin laufende Code kannte nichts davon; die einzige
   sichtbare Wirkung vor dem Deploy wäre die Sperre für Kunden mit Stripe-Abrechnung ohne
   Zahlungsart gewesen — davon gab es keinen.
2. **Worker deployen** (Tag des Pushs): Tageslimit, Aufräumen alter Anmeldungen, der Monatslauf
   rechnet feste Gebühren erst ab dem ersten Live-Kanal — und die Identität aus der Website für den
   Einrichtungs-Assistenten (docs/onboarding-wizard.md). **Am besten vor dem Web-Deploy**, denn:
3. **Web deployen** (Push). Seit der Entscheidung vom 02.12.2026 ist die Registrierung damit für
   jeden offen.

## Testanleitung

Voraussetzung: Schritte 1–3 aus „Ausrollen“. Nimm eine E-Mail-Adresse, die noch kein
Zendori-Konto hat.

1. `…/login` öffnen. **Erwartet:** unten „Noch kein Konto? Kostenlos registrieren“.
2. Auf „Kostenlos registrieren“ klicken. **Erwartet:** Formular mit Name, Unternehmen, E-Mail und
   dem Häkchen; AGB und Datenschutzerklärung öffnen sich als Links in neuem Tab.
3. Ohne Häkchen absenden. **Erwartet:** Der Browser verlangt das Häkchen.
4. Ausfüllen, Häkchen setzen, absenden. **Erwartet:** „Schau in dein Postfach.“
5. Postfach öffnen. **Erwartet:** Mail „Willkommen bei Zendori – bitte bestätige deine
   E-Mail-Adresse“ mit Knopf „E-Mail bestätigen und loslegen“; dein Vorname in der Anrede, der
   Firmenname kommt nicht vor.
6. Auf den Knopf klicken. **Erwartet:** „Hallo ‹Vorname›, lege dein Passwort fest.“ mit deiner
   Adresse.
7. Zwei verschiedene Passwörter eingeben. **Erwartet:** „Die Passwörter stimmen nicht überein.“
8. Ein Passwort (mindestens 8 Zeichen) zweimal eingeben, absenden. **Erwartet:** Du bist
   angemeldet und stehst im Einrichtungs-Assistenten („Willkommen, ‹Vorname›!“; seit Phase 16c,
   docs/onboarding-wizard.md). Mit „Einrichtung überspringen“ oben rechts kommst du in die leere
   Inbox deiner neuen Organisation (Name = Unternehmen).
9. Den Link aus der Mail noch einmal öffnen. **Erwartet:** „Du bist schon dabei.“
10. Abmelden, dich mit **derselben** Adresse noch einmal registrieren. **Erwartet:** wieder „Schau
    in dein Postfach“, im Postfach aber die Mail „Du hast schon ein Zendori-Konto“.
11. Als neuer Kunde: Einstellungen → Abrechnung. **Erwartet:** „Testphase: Bisher ist alles
    kostenlos“, Beträge 0,00 €.
12. Kanäle → Neuer Kanal → Chat anlegen. **Erwartet:** „… als Entwurf angelegt … live geht der
    Kanal, sobald Rechnungsdaten und eine Zahlungsart hinterlegt sind“; in der Liste steht am Kanal
    „Zahlungsdaten hinterlegen“ statt des Schalters, darüber der Hinweis „Für Live-Kanäle fehlen
    noch Zahlungsdaten“.
13. Unter Agenten einen Text-Agenten anlegen und ihn dem Kanal zuweisen. Dann den Kanal öffnen →
    Reiter „Test“ und ein paar Nachrichten schreiben. **Erwartet:** Der Agent antwortet; links
    steht „sind Tests kostenlos: bis zu 50 Nachrichten in 24 Stunden (bisher …)“.
14. Einstellungen → Abrechnung → Zahlung und Rechnungsdaten: Rechnungsdaten ausfüllen,
    Zahlungsart hinterlegen. **Erwartet:** Danach steht am Kanal wieder der Schalter.
15. Den Kanal aktivieren. **Erwartet:** Er ist aktiv; auf der Abrechnungsseite ist der
    Testphasen-Hinweis weg, im Monat steht „Bis zum … lief deine Testphase“.
16. Als Betreiber: Admin → Abrechnung → der neue Kunde. **Erwartet:** rechts der Block „Anmeldung“
    (wer, wann, welche Dokumente), „Testphase: Beendet am …“.
17. Admin → Preise & Pakete → ein aktives Paket → „Für neue Anmeldungen“ einschalten, speichern.
    **Erwartet:** „Paket gespeichert“, in der Übersicht das Kennzeichen „Neue Anmeldungen“. Eine
    weitere Anmeldung (andere Adresse) startet mit diesem Paket.
18. Bei einem **inaktiven** Paket den Schalter einschalten, speichern. **Erwartet:** „Das Paket
    für neue Anmeldungen muss aktiv sein.“

## Geprüft

- **Migration 0051** auf einer lokalen Datenbank mit allen 50 echten Migrationen (nur die
  pgvector-Teile ersetzt): 60 Prüfungen. Darunter: Bestandskunde wird Zeile für Zeile gleich
  berechnet wie vorher; `signups` ist für Mitglieder und Besucher unlesbar und unbeschreibbar;
  Entwurf anlegen geht, live schalten ohne Zahlungsdaten nicht (`ZP001`), auch nicht per direktem
  Schreiben; Verbrauch der Testphase kostet nichts und erscheint als `free_usage`; nach dem
  Live-Schalten zählt neuer Verbrauch, alter bleibt frei; Ausschalten bringt die Testphase nicht
  zurück; höchstens ein markiertes Paket; der Nachweis geht mit der Organisation.
- **Produktion, vor dem Einspielen nur lesend:** Stand 0050; nichts von 0051 vorhanden; die
  ersetzte Funktion `billing_org_rollup` war dort gleich der aus Migration 0040; keine Organisation
  hatte Stripe-Abrechnung eingeschaltet.
- **Produktion, Probelauf** in einer zurückgerollten Transaktion mit erfundenen Organisationen: 67
  Prüfungen, dieselben wie lokal, aber mit den echten Rollen und dem echten `auth.uid()`. Nach dem
  Rollback war nichts zurückgeblieben.
- **Produktion, Einspielen (01.12.2026):** 16 Prüfungen in der Transaktion der Migration. Die
  Zeilen von `billing_org_rollup` aller Organisationen für jeden Monat 2026 und über die gesamte
  Zeit sind vor und nach der Migration gleich; neu ist je Abfrage nur die leere Zeile `free_usage`.
  Die 36 Monatsabrechnungen (alle Organisationen, alle Monate 2026), über die API gerechnet, sind
  vorher und nachher gleich. Über die API geprüft: Besucher lesen und schreiben `signups` nicht und
  dürfen keine der neuen Funktionen aufrufen.
- **Ablauf im Browser** gegen eine Datenbank- und Mail-Attrappe, im Entwicklungs-Modus und im
  Produktions-Build: Formular mit allen Ablehnungen, Mail-Inhalt, Link (unbekannt, kaputt, richtig,
  benutzt, abgelaufen, läuft bei offener Seite ab), Passwort-Fehler, Fehler beim Anlegen (alles
  wird zurückgenommen), Erfolg mit allen angelegten Zeilen, zweite Anmeldung mit bestehendem Konto,
  Obergrenze je Adresse, Mail-Ausfall, Paket-Schalter, zweite Organisation mit gleichem Namen und
  Paket, Kanal als Entwurf, Reiter „Test“, Abrechnungsseite, Admin-Kundenseite, geschlossene
  Registrierung (`SIGNUP_CLOSED=1`).
- **Nach der Entscheidung vom 02.12.2026** derselbe Lauf noch einmal in beiden Modi (je 75
  Prüfungen): Das Häkchen nennt nur AGB und Datenschutzerklärung, gespeichert werden genau diese
  beiden Dokumente, die Admin-Kundenseite zeigt sie. Mit `SIGNUP_CLOSED=1` ist die Registrierung
  zu; eine noch gesetzte `LEGAL_DPA_URL` ändert nichts.
- **Tageslimit** in der Chat-Schnittstelle (Nachricht 50 geht an die KI, Nachricht 51 nicht, der
  Hinweis erscheint einmal, echte Besucher werden nie gezählt) und im Worker.
- Tests: `packages/core/test/signup.test.ts`, `test-phase.test.ts`, Block „Self sign-up (0051)“ in
  `rls.test.ts`, `apps/worker/test/signups.test.ts`, `pipeline-test-conversation.test.ts`,
  `packages/channels/test/signup-email.test.ts`.

## Nicht geprüft

- Gegen das **echte** Supabase-Auth, das echte Resend und das echte Stripe ist nichts gelaufen —
  das zeigt erst die Testanleitung oben. Insbesondere: wie der Anmeldedienst ein schon vergebenes
  Konto oder ein zu schwaches Passwort meldet (der Code kennt die Meldungen aus der Dokumentation).
- Die Mails in echten Postfächern (Darstellung in Outlook/Gmail, Spam-Einstufung).
- Zahlungsart hinterlegen als frisch angemeldeter Kunde (Schritt 14) — der Weg ist der von Phase
  15, neu ist nur, dass die Stripe-Zeile von der Anmeldung stammt.

## Offen

- **Auftragsverarbeitung:** Der AVV liegt als `docs/legal/AVV_Zendori.pdf` vor und ist nicht Teil
  der Anmeldung. Wie er mit Kunden geschlossen wird (unterzeichnet auf Anfrage, oder als Verweis in
  den AGB — § 10 der AGB sagt heute nur, dass die Parteien einen schließen), entscheidet der Owner.
- **Stripe-Modus:** Eine Zahlungsart in einem der beiden Modi (Test oder Live) öffnet die Sperre.
  Im Betrieb gibt es nur Live-Zeilen; Test-Zeilen entstehen nur, wenn die Web-App mit einem
  Test-Schlüssel gegen diese Datenbank läuft.
- **Wer ein Konto, aber keine Organisation hat** (ein entferntes Teammitglied), kann wie bisher
  über `/onboarding` eine Organisation anlegen. Sie gilt nicht als selbst angemeldet: keine
  Testphase, keine Stripe-Abrechnung, keine Zahlungs-Sperre. Bestand, nicht Teil von 16b.
- 16c (Einrichtungs-Assistent) und 16d (Checkliste) folgen.
