# Kalender

Öffentlicher Event-Kalender mit Tagesbestätigung und Würfelaufgaben.
Daten und Login laufen über Supabase.

## Aufbau

| Datei | Inhalt |
| --- | --- |
| `index.html` | Seitengerüst und Dialoge |
| `einstellungen.html` | Einstellungsseite: Anzeigename, Rechte, Discord-Export, Passwort |
| `css/style.css` | Gestaltung (hell und dunkel) |
| `js/config.js` | Supabase-Adresse, öffentlicher Key, Login-Domain |
| `js/main.js` | Startpunkt, verbindet alle Teile |
| `js/state.js` | Supabase-Verbindung, Zustand, Serverzeit, Rollen, Fristen und Status |
| `js/data.js` | Lädt Serverzeit, Kalenderdaten und offene Strafen |
| `js/calendar.js` | Monatsansicht und Tagesansicht |
| `js/focus.js` | Seitenleiste: aktuelles Event, Countdown, offene Aufgaben, Strafen |
| `js/actions.js` | Bestätigen, Würfeln, Abhaken, Strafen nachholen, Löschen |
| `js/status.js` | Symbole und Texte für die Status-Anzeige |
| `js/description.js` | Linke Spalte: Beschreibung des aktuellen Events |
| `js/markdown.js` | Markdown sicher in HTML umwandeln |
| `js/event-form.js` | Dialog „Neues Event“ / „Event bearbeiten“ mit Würfelformel und Aufgabenliste |
| `js/skip-picker.js` | Datumsauswahl für Ausnahmetage (Mehrfachauswahl) |
| `js/account.js` | Anmelden, Abmelden, Anzeige im Kopfbereich |
| `js/settings.js` | Logik der Einstellungsseite |
| `js/export.js` | Einstellungen: Discord-Webhook, abgeschlossene Events posten oder als Markdown exportieren |
| `js/summary.js` | Bilanz eines Events berechnen, Discord-Embed und Markdown bauen |
| `sql/discord_export.sql` | Datenbank-Erweiterung für den Discord-Export |
| `sql/v5_ausnahmetage.sql` | Datenbank-Erweiterung: Ausnahmetage, bis zu 5 Aufgaben pro Tag |
| `sql/v7_ausnahmetage_pro_tag.sql` | Datenbank-Erweiterung: eigener Name und Tagesbezeichnung pro Ausnahmetag |
| `sql/v8_nur_angemeldet.sql` | Datenbank: Events und zugehörige Daten nur für angemeldete Mitglieder lesbar |
| `js/dice.js` | Würfelformeln prüfen und Verteilung berechnen |
| `js/util.js` | Helfer für Datum, Formatierung und Meldungen |

Alle Rechte und Zeitfenster prüft die Datenbank selbst.
Die Website zeigt nur an, was erlaubt ist.

## Zugriff

Ohne Anmeldung zeigt die Seite nur den leeren Kalender. Event-Daten werden dann weder abgefragt noch angezeigt.
Abgesichert ist das in der Datenbank (`sql/v8_nur_angemeldet.sql`): Nur Accounts aus der Tabelle `members`
dürfen Events, Aufgaben, Würfe, Haken, Bestätigungen und offene Strafen lesen.

## Ausnahmetage

Ausnahmetage gehören zum Event, aber an ihnen gibt es keine Aufgabe, keine Bestätigung und damit keine Strafe.
Fristen anderer Tage ändern sich nicht. Ein Tag kann nur Ausnahmetag werden, solange für ihn weder gewürfelt
noch bestätigt wurde. Vergangene Ausnahmetage bleiben bestehen.
Jeder Ausnahmetag kann einen eigenen Namen für die Kalenderzelle und eine eigene Tagesbezeichnung bekommen.
Einrichtung: einmal `sql/v5_ausnahmetage.sql` und danach `sql/v7_ausnahmetage_pro_tag.sql` im Supabase SQL-Editor ausführen.

## Discord-Export einrichten

1. In Supabase einmal den Inhalt von `sql/discord_export.sql` im SQL-Editor ausführen.
   Das schaltet die Erweiterung `pg_net` ein und legt zwei Tabellen und ein paar Funktionen an.
2. Als Sophia (Account mit Abhak-Recht) unter *Einstellungen → Abgeschlossene Events & Discord*
   die Webhook-Adresse aus Discord eintragen und eine Testnachricht senden.
3. Danach lassen sich beendete Events der letzten 30 Tage beliebig oft posten, einzeln oder alle ungeposteten auf einmal.

Gesendet wird von der Datenbank aus, nicht aus dem Browser. So bleibt die Webhook-Adresse geheim
(sie wird nie wieder vollständig ausgeliefert), und Discord blockiert nichts wegen CORS.
Läuft für die letzten Tage eines Events noch die Frist, wird die Zusammenfassung als Zwischenstand gekennzeichnet.

## Lokal testen

Wegen der JavaScript-Module funktioniert Doppelklick auf `index.html` nicht.
Stattdessen im Projektordner einen kleinen Webserver starten:

```
python -m http.server 8000
```

Dann im Browser `http://localhost:8000` öffnen.
