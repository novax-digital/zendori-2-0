# Chat wie ein Messenger — Inbox und Chat-Fenster (2026-11-30)

Anlass war die Meldung des Inhabers: „Wenn ich chatte und absende, kommt eine leere Seite“ —
verbunden mit dem Wunsch, dass sich der Chat so natürlich anfühlt wie WhatsApp.

## Befund

**1. Die leere Seite entstand in der Inbox, nicht im Chat-Fenster.** Nach „Senden“ verschwand der
gesamte Inhalt rechts der Seitenleiste für etwa eine Sekunde und kam dann wieder — mit leerem
Antwortfeld und ohne Cursor. Ursache: Die Aktion endete mit einer Weiterleitung (`redirect()`)
zurück auf die Inbox. Kommt eine Weiterleitung aus einem Formular, das danach noch auf der Seite
steht, nimmt Next (15.5) die ganze Seite vom Bildschirm, bis sie neu geladen ist, und lädt sie
dabei dreimal statt einmal.

Dasselbe gilt für jede Inbox-Aktion, deren Formular stehen bleibt: Status, Zuständig, Notiz,
Kontakt speichern, Entwurf anfordern (nachgemessen: je etwa 1 s leer). Verschwindet das Formular
durch die Aktion (Übernehmen ↔ An Bot zurückgeben, Vorschlag übernehmen/verwerfen), bleibt die
Seite stehen.

**2. Es gab keine Fehlerseite.** Scheiterte eine Aktion (Verbindung weg, oder der Browser-Tab war
älter als die gerade eingespielte Version), blieb die Fläche dauerhaft leer.

**3. Ein Fehler im Renderer, den Next 15.5 mitbringt** (React `19.2.0-canary-0bdb9206-20250818`):
Wird eine Seite aktualisiert, die schon auf dem Bildschirm steht (`router.refresh()`,
`router.replace()` auf dieselbe Seite, `revalidatePath()` in einer Aktion), und kommen ihre Daten
in mehreren Teilen an, kann das „Daten sind da“-Signal verloren gehen. Die Aktualisierung wird dann
nie angezeigt; gespeichert ist alles. Belegt mit Sonden im Renderer: Das Signal trifft ein, während
dieselbe Aufgabe gerade gezeichnet wird und schon als „wartet“ markiert ist — dann wird es weder
ausgeführt noch vorgemerkt.

- Nachgestellt mit dem **unveränderten Live-Stand** (48bf1cb) im Produktions-Build, lokal: ein
  schlichtes Nachladen der offenen Inbox wurde in 49 von 56 Versuchen nicht angezeigt — gleich,
  ob die Datenbank in 0, 20, 60 oder 150 ms antwortet. Ohne die Zwischenstation des Testaufbaus
  (Browser direkt am Server): 21 von 24.
- Im Entwicklungs-Modus tritt es nicht auf. Ein Neuaufbau der Seite (Seitenwechsel, die
  Weiterleitung von oben) ist nicht betroffen.
- **Ob und wie oft es im echten Betrieb passiert, ist von hier aus nicht zu sehen** — es hängt
  davon ab, in wie vielen Teilen Vercel die Seitendaten ausliefert. Betroffen wäre vor allem das
  Live-Nachladen der Inbox (`RealtimeRefresher`): Eine neue Kundennachricht erschiene dann erst
  beim nächsten Ereignis oder nach einem Klick. Test dafür: Schritt 8 unten.

## Was jetzt anders ist

### Inbox: antworten

- Die Antwort steht **sofort im Verlauf** („Agent · wird gesendet …“, etwas heller) und zeigt,
  sobald sie gespeichert ist, die Uhrzeit — ohne Flackern, ohne doppelte Blase.
- Das Feld ist sofort leer und **behält den Cursor**; die nächste Antwort lässt sich tippen und
  senden, während die vorige noch unterwegs ist. Die Reihenfolge bleibt erhalten.
- **Enter sendet** in Chat- und WhatsApp-Konversationen, Umschalt + Enter macht eine neue Zeile
  (Hinweis unter dem Feld). In E-Mail-Konversationen bleibt Enter eine neue Zeile.
  ⌘/Strg + Enter sendet überall. Auf Touch-Tastaturen sendet nur der Knopf.
- Scheitert das Senden, steht der **Text wieder im Feld** und darüber eine Meldung; nichts geht
  verloren. Ist die Antwort gespeichert, aber die Zustellung (E-Mail/WhatsApp) scheitert, steht
  das als Meldung über dem Feld und an der Nachricht („Zustellung fehlgeschlagen“).
- Ein **angefangener Text bleibt erhalten** — beim Neuladen, beim Wechsel in eine andere
  Konversation und wenn ein anderer Knopf die Seite neu aufbaut (pro Konversation, im
  Browser-Tab; nach dem Senden gelöscht).

Das Senden ist bewusst so gebaut, dass es vom Renderer-Fehler nicht abhängt: Die eigene Blase
**ist** die Nachricht auf dem Bildschirm, bis Seitendaten ankommen, die sie enthalten. Erst dann
wird sie — im selben Bild — durch die gespeicherte ersetzt.

### Fehlerseite

`app/error.tsx` (innerhalb der Seitenleiste) und `app/global-error.tsx` (letzte Rettung): „Das hat
gerade nicht geklappt“ mit **Erneut versuchen** und **Seite neu laden** statt einer leeren Fläche —
für die ganze App.

### Chat-Fenster (Widget)

- **Handy:** Das Fenster passt sich dem sichtbaren Bereich an, wenn die Tastatur aufgeht (Kopfzeile
  und Eingabefeld bleiben sichtbar); die Seite dahinter scrollt nicht mit. Beim Öffnen springt die
  Tastatur nicht sofort auf. Beim Senden bleibt die Tastatur offen. Enter macht dort eine neue
  Zeile, gesendet wird mit dem Knopf.
- **Status an der eigenen Nachricht:** Uhr (wird gesendet), ein Haken (angekommen), zwei farbige
  Haken, sobald jemand geantwortet hat.
- **Tagestrenner** („Heute“, „Gestern“, Datum), Links sind anklickbar, `**fett**` und Aufzählungen
  werden dargestellt (nur http/https, als DOM-Knoten — kein HTML aus Nachrichten).
- **Name und E-Mail** werden nicht mehr über dem Eingabefeld abgefragt, sondern als Karte im
  Verlauf — erst nach der ersten Antwort (oder wenn 30 s keine kommt). Die Antwort darüber bleibt
  dabei im Blick.
- **„Neue Nachricht“**-Knopf, wenn man hochgescrollt hat und etwas ankommt.
- **Verpasste Antworten** werden nachgeholt: wenn die Seite wieder in den Vordergrund kommt, und
  — nur solange die Live-Verbindung fehlt — alle 12 s, während auf eine Antwort gewartet wird.
  Nie öfter als alle 10 s (das Limit der Sitzungs-Route gilt je IP-Adresse).
- **Tasten bleiben im Chat:** Was im Chat getippt wird, erreicht die Website drumherum nicht
  (deren Tastenkürzel reagieren sonst auf jeden Buchstaben).

Das Chat-Fenster ist vom Renderer-Fehler nicht betroffen (eigener Code ohne React).

## Nicht geändert

- **Die übrigen Inbox-Knöpfe** (Status, Zuständig, Notiz, Kontakt, Entwurf anfordern, Ticket,
  HubSpot) bauen die Seite weiter kurz neu auf. Der Umbau „ohne Neuaufbau“ war fertig und im
  Entwicklungs-Modus geprüft (33 Prüfungen), ist aber wieder herausgenommen: Er braucht genau die
  Art Aktualisierung, die der Renderer-Fehler verschluckt — im Produktions-Build hätte ein Klick
  dann oft scheinbar nichts bewirkt. Der Neuaufbau ist hässlich, aber zuverlässig.
- **Aktionen außerhalb der Inbox** (Tickets, Einstellungen): gleiche Bauart, nicht nachgemessen.

## Vorschlag (nicht umgesetzt, Entscheidung des Inhabers)

Seitendaten erst dann an Next übergeben, wenn sie **vollständig** angekommen sind (ein kleiner
Baustein im Browser um `fetch`, nur für Antworten vom Typ `text/x-component`). Im Test mit dem
Live-Stand: 0 von 40 Nachladen blieben hängen (ohne: 49 von 56). Wirkung:

- Das Live-Nachladen der Inbox und der Tickets wird zuverlässig.
- Danach können alle Inbox-Knöpfe ohne Neuaufbau arbeiten.
- Preis: Eine Seite erscheint erst, wenn sie ganz da ist, statt Stück für Stück (die App nutzt das
  stückweise Laden praktisch nicht). Es ist ein Eingriff, der jede Navigation betrifft — deshalb
  eigener Schritt mit eigenem Test, nicht nebenbei.

Die Alternative wäre der Wechsel auf Next 16 (anderer Renderer-Stand); ob der Fehler dort behoben
ist, ist nicht geprüft.

## Technik (für spätere Änderungen)

- `app/inbox/actions.ts` — `sendReply()` antwortet mit `{ ok, messageId, createdAt, warning? }`
  oder `{ error }`. Kein `redirect()`, kein `revalidatePath()`.
- `components/inbox/ReplyOutbox.tsx` — die von dieser Seite gesendeten Antworten als einfacher
  Zustand (bewusst ohne `useOptimistic`/Transition). `PendingReplies` bekommt vom Verlauf die ids
  der gezeigten Nachrichten und blendet einen Eintrag in genau dem Bild aus, das seine gespeicherte
  Nachricht zeigt.
- `components/inbox/Composer.tsx` — einfacher Aufruf der Aktion (kein `<form action>`), danach
  `router.refresh()` als Zugabe; Entwurf je Konversation in `sessionStorage`.
- **Regel:** Eine Rückmeldung, auf die sich jemand verlässt, darf nicht davon abhängen, dass eine
  bereits sichtbare Seite sich aktualisiert. Entweder selbst anzeigen (wie hier) oder die Seite neu
  aufbauen lassen (Weiterleitung).
- `packages/channels/src/chat/message-text.ts` — Tagestrenner und Textdarstellung des Widgets
  (getestet), `apps/web/src/widget/{ui,main,styles,realtime}.ts`.
- Zeilenumbrüche einer Antwort kommen wie bisher als CRLF an (Regel für Formularfelder).

## Manueller Test

Inbox (Desktop):

1. Inbox öffnen, eine **Chat**-Konversation wählen, „Hallo“ tippen, **Enter**.
   **Erwartet:** Die Blase steht sofort im Verlauf („wird gesendet …“), kurz darauf mit Uhrzeit.
   Die Seite wird zu keinem Zeitpunkt leer, der Cursor bleibt im Feld.
2. Drei kurze Antworten direkt hintereinander senden (jeweils Enter).
   **Erwartet:** Alle drei erscheinen sofort und in der richtigen Reihenfolge, keine doppelt.
3. Umschalt + Enter drücken. **Erwartet:** neue Zeile, nichts wird gesendet.
4. Einen halben Satz tippen, dann rechts den **Status** ändern.
   **Erwartet:** Die Seite baut sich wie bisher kurz neu auf — der halbe Satz steht danach wieder
   im Feld.
5. Seite neu laden. **Erwartet:** Der halbe Satz steht noch im Feld; die gesendeten Antworten
   stehen im Verlauf, jede genau einmal.
6. Eine **E-Mail**-Konversation öffnen, Text tippen, Enter. **Erwartet:** neue Zeile, kein Hinweis
   „Enter sendet“; ⌘/Strg + Enter sendet.
7. Im Browser „Offline“ einschalten (oder WLAN aus), eine Antwort senden.
   **Erwartet:** Meldung über dem Feld, der Text steht wieder im Feld, die Seite bleibt stehen.
8. **Live-Nachladen (zum Renderer-Fehler):** Inbox mit einer Chat-Konversation offen lassen und
   nichts anklicken. In einem zweiten Fenster als Besucher dreimal im Abstand von einigen Sekunden
   schreiben. **Erwartet:** Jede Nachricht erscheint innerhalb von ein, zwei Sekunden in der Inbox.
   Bleibt eine aus, bis man klickt oder neu lädt, ist das der Renderer-Fehler im echten Betrieb.

Chat-Fenster (bitte auf einem echten Handy, iPhone und Android verhalten sich unterschiedlich):

9. Website mit dem Chat öffnen, Chat antippen. **Erwartet:** Vollbild, die Tastatur springt noch
   nicht auf.
10. Ins Feld tippen, Nachricht schreiben, Senden-Knopf. **Erwartet:** Kopfzeile und Feld bleiben
    sichtbar, die Tastatur bleibt offen, an der Nachricht erscheint ein Haken, darunter die Punkte.
11. Antwort abwarten (Bot oder aus der Inbox). **Erwartet:** Antwort mit Uhrzeit, zwei farbige Haken
    an der eigenen Nachricht, darunter die Karte „Name und E-Mail (optional)“.
12. Handy sperren, in der Inbox antworten, Handy entsperren. **Erwartet:** Die Antwort steht nach
    spätestens ein paar Sekunden da, ohne Neuladen.
13. Chat schließen. **Erwartet:** Die Website lässt sich wieder normal scrollen.

## Geprüft

Lokal, echte Seiten und Routen gegen eine Attrappe der Datenbank (keine Produktionsdaten), Chrome
ohne Fenster:

- **Vorher, Bild für Bild** (Entwicklungs-Build): nach „Senden“ etwa 1 s leere Fläche, drei
  Ladevorgänge, Cursor weg.
- **Senden, Produktions-Build:** 48 von 48 Antworten sofort da, genau einmal, bestätigt, in der
  richtigen Reihenfolge — obwohl das Nachladen dahinter nur in 1 von 48 Fällen ankam. Nach dem
  Neuladen derselbe Verlauf. Dazu 27 Prüfungen (Enter, Umschalt + Enter, zwei Antworten kurz
  nacheinander, Speichern scheitert, Anfrage scheitert auf drei Arten, Neuladen, Fehlerseite),
  dreimal hintereinander grün, und 3 zur E-Mail-Konversation.
- **Senden, Entwicklungs-Build:** dieselben Prüfungen; dort kommt das Nachladen jedes Mal an und
  ersetzt die eigene Blase ohne Dopplung (10 von 10).
- **Renderer-Fehler:** mit dem Live-Stand nachgestellt (siehe Befund 3), Abhilfe im Browser
  eingeschleust getestet (0 von 40).
- **Chat-Fenster:** Durchlauf in Handygröße mit simulierter Tastatur (390×844 / 390×460), Desktop-
  Durchlauf im Reiter „Test“, Vorschau im Design-Reiter, 60 Prüfungen der Widget-Routen.

**Nicht geprüft:** echte Handys (das Verhalten der iOS-/Android-Tastatur lässt sich nicht
simulieren — Schritte 9 bis 13), die Live-Verbindung des Widgets (die Attrappe hat keine; geprüft
ist der Weg ohne sie), der Renderer-Fehler im echten Betrieb (Schritt 8) und alles gegen die echte
Datenbank.
