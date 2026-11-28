# RP-Management-Board

Selbst gehostete Verwaltung persönlicher und geteilter Konten: Buchungen (auch per Screenshot mit Texterkennung auf dem eigenen Server), Wochenprognose, optionale Zinsen je Konto, Ausgaben-Budgets, Daueraufträge, Sparziele, Zeiterfassung mit Gehaltsgutschrift, Sport-Bestenlisten, Berichte, Organisationen mit Rängen, Gruppen und Rechten pro Funktion, Kalender, Notizblock mit Tags und Archiv, ToDos mit Deadline-Benachrichtigung, Google-/Outlook-Sync, Objektverwaltung (Fahrzeuge, Häuser, Personen, Schlüssel), ein Aktensystem wie bei Polizei und Rettungsdienst (Personenakten mit eigenen Einträgen, Fallakten mit Berichten und Freigabe, Strafkatalog und Anklagen, Beweismittel, Fahndungen; Teile davon systemweit abschaltbar), Schulungen mit optionalem Test im Tool, Lizenzen, Dokumentationen, Rollen & Rechte, 2FA und verschlüsselte Backups. Zwei Designs je Benutzer: V1 (klassisch) und V2 „Glass“ mit eigenem Hintergrundbild und anpassbarem Dashboard, V3 „Modern“ und V4 „Modern Glass“ mit Navigation oben; alle auf dem Handy bedienbar. Konzept: [CONCEPT.md](CONCEPT.md), Technik: [TECHNICAL.md](TECHNICAL.md), Anleitung für KI-Assistenten mit allen Anforderungen: [AGENTS.md](AGENTS.md), Tests: [tests/e2e/README.md](tests/e2e/README.md). Dazu Umbuchungen zwischen Konten und an andere Benutzer (mit Annahme), ein Fuhrpark je Organisation mit Kontrollrunden und Markdown-Liste sowie Akten und Berichte als PDF.

## Architektur

| Service  | Image / Build        | Aufgabe                                              |
|----------|----------------------|------------------------------------------------------|
| `api`    | Node 22 / Fastify    | **einziger Einstiegspunkt** (Port 8080): SPA und REST-API, Auth (JWT + Refresh-Cookie), RBAC, 2FA |
| `worker` | wie `api`            | Hintergrundjobs: Daueraufträge, Gehalt, Zinsen, Erinnerungen (auch ablaufende Lizenzen und Schulungen), ToDo-Deadlines, Berichte, Backups |
| `db`     | PostgreSQL           | Datenhaltung (nur im internen Netz `backend`)        |

Nur `api` veröffentlicht **einen** Port (`HTTP_PORT`, Standard 8080, plain HTTP) und liefert sowohl die Weboberfläche als auch `/api` direkt aus. Das Repository enthält keinen Reverse-Proxy und benötigt keinen. `db` bleibt im internen Netz, der Worker hat keinen veröffentlichten Port. Ein bereits vorhandener NGINX kann optional vor den App-Port geschaltet werden; seine Konfiguration und sein Container sind nicht Teil dieses Repositories. Container laufen mit gedroppten Capabilities, `no-new-privileges` und Healthchecks; Restart-Policy `unless-stopped`.

## Installation

Voraussetzungen: Docker ≥ 24 mit Compose ≥ 2.24. Ein Reverse-Proxy ist optional.

```bash
git clone <repository-url>
cd RP-Management-Board
cp .env.example .env
./scripts/gen-secrets.sh        # trägt DB_PASSWORD, JWT_SECRET, ENCRYPTION_KEY, ADMIN_PASSWORD in .env ein (oder manuell setzen)
$EDITOR .env                    # APP_URL (öffentliche URL), ADMIN_EMAIL, SMTP_* anpassen
cp .env-impressum.example .env-impressum   # Impressum eintragen (optional, wird nicht committet)
docker compose up -d
```

Für direkten Zugriff ohne Reverse-Proxy `APP_URL` auf `http://<server-ip>:8080` setzen. Für HTTPS hinter einem bereits vorhandenen Proxy `APP_URL` auf die öffentliche `https://`-Adresse setzen; dadurch werden Refresh-Cookies als `Secure` markiert. Der erste Start baut die Images, legt das Schema an und erzeugt den Admin-Benutzer aus `ADMIN_EMAIL`/`ADMIN_PASSWORD`. Danach unter `APP_URL` anmelden und das Passwort ändern. Status: `docker compose ps` (alle Services `healthy`).

### Wenn die App nicht startet

Meldet `docker compose up -d` `container budget-manager-api-1 is unhealthy`, steht der Grund in `docker compose logs api`.

**„Die Datenbank lehnt die Anmeldung als … ab“** (oder „Die Datenbank … gibt es nicht“): PostgreSQL übernimmt `DB_USER`, `DB_PASSWORD` und `DB_NAME` nur beim allerersten Start, solange das Volume `budget-manager_db_data` leer ist. Das Log der Datenbank zeigt dann `Database directory appears to contain a database; Skipping initialization`. Ursache ist meist eine von zwei:

- Die Werte in `.env` wurden nach dem ersten Start geändert.
- Auf dem Host lief schon einmal eine Installation dieser App. Der Projektname ist fest, deshalb teilen sich alle Installationen auf einem Host die Volumes `budget-manager_*`, egal in welchem Verzeichnis sie liegen.

So geht es weiter:

- **Daten behalten:** die alten Werte wieder in `.env` eintragen (Standard war `DB_USER=budget`). Das Passwort lässt sich danach per `ALTER USER` ändern, siehe „Secrets rotieren“.
- **Daten dürfen weg:** Bei einer neuen Installation ohne Daten setzt `docker compose down -v` alles zurück, danach `docker compose up -d`. Achtung: Das löscht Datenbank, Uploads und Backups jeder Installation dieser App auf dem Host. Wann das Volume angelegt wurde, zeigt `docker volume inspect budget-manager_db_data --format '{{.CreatedAt}}'`.

`./scripts/gen-secrets.sh` warnt, wenn es das Volume schon gibt.

**„driver failed programming external connectivity … No chain/target/match by that name“:** Dockers eigene Firewall-Regeln fehlen, meist weil firewalld nach Docker neu geladen oder gestartet wurde (`firewall-cmd --reload`). Der API-Container startet dann gar nicht, es läuft also auch keine Migration. Abhilfe: `systemctl restart docker`, danach `docker compose up -d`. Der Neustart stoppt kurz alle Container auf dem Host; die mit Neustart-Regel kommen von selbst wieder. Nach jedem Neuladen von firewalld gehört Docker neu gestartet.

**Der Bau hängt bei `npm ci`** (Zeit läuft hoch, keine Meldung): Der Bau braucht Zugriff auf `registry.npmjs.org` und die Paketquellen von Debian und PostgreSQL. Er läuft deshalb im Netz des Hosts (`build.network: host`), damit Firewall-Regeln oder die MTU von Dockers Bridge ihn nicht aufhalten können. Abbrechen mit Strg+C ist gefahrlos: Compose ersetzt die laufenden Container erst, wenn das Image fertig ist. Meist ist es dieselbe Ursache wie oben (fehlende Docker-Regeln, Abhilfe `systemctl restart docker`). Hängt es weiter, erreicht der Server selbst die Registry nicht (Firewall, Proxy, DNS). Prüfen lässt sich das mit `timeout 60 docker run --rm --network host node:22-bookworm-slim npm view fastify version`; ohne `--network host` zeigt derselbe Befehl, ob auch die laufenden Container ins Internet kommen (nötig für E-Mail, GitHub-Abgleich und Anmeldung über Google oder Microsoft).

### Optionaler eigener Reverse-Proxy

Ein vorhandener NGINX kann den veröffentlichten App-Port (`HTTP_PORT`, Standard 8080) für HTTPS verwenden. Der App-Container liefert UI und API auf demselben Ursprung aus; der Proxy muss daher keine `/api`-Weiterleitung zu einem separaten API-Dienst einrichten. Für einen Proxy auf demselben Host `BIND_ADDR=127.0.0.1` setzen. Wenn der Proxy `X-Forwarded-*`-Header setzt, `TRUST_PROXY` auf dessen vertrauenswürdige IP-Adresse(n) oder CIDR(s) setzen (mehrere kommasepariert). Standardmäßig werden solche Header nicht vertraut. `TRUST_PROXY=true` nur verwenden, wenn ausschließlich der Proxy den App-Port erreichen kann.

Ohne Proxy direkt `http://<server-ip>:8080` öffnen. Bei HTTP sind Cookies nicht `Secure`; für öffentlich erreichbare Installationen HTTPS verwenden.

## Konfiguration (`.env`)

| Variable | Bedeutung |
|----------|-----------|
| `APP_URL` | öffentliche URL (Cookies, Links in Mails) |
| `BIND_ADDR`, `HTTP_PORT` | Bindeadresse und der eine veröffentlichte Port (Standard `0.0.0.0:8080`) |
| `TRUST_PROXY` | vertrauenswürdige Proxy-IP(s)/CIDR(s), standardmäßig `false`. Hinter einem Proxy unbedingt setzen, sonst teilen sich alle Benutzer dessen IP, auch beim Login-Limit und im Audit-Log; die App warnt dann unter *Server-Management → Sicherheit & Einstellungen* |
| `TZ` | Zeitzone |
| `DB_NAME`, `DB_USER`, `DB_PASSWORD` | Datenbank |
| `JWT_SECRET` | Signatur der Access-Tokens (mind. 32 Zeichen) |
| `ENCRYPTION_KEY` | verschlüsselt 2FA-Secrets, SMTP-Passwort, Provider-Tokens und Backups. **Nie verlieren oder ändern**, sonst sind diese Daten unlesbar |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `ADMIN_NAME` | initialer Administrator (nur beim ersten Start) |
| `ACCESS_TOKEN_TTL_SEC`, `REFRESH_TOKEN_TTL_DAYS` | Token-Laufzeiten |
| `ALLOW_REGISTRATION` | Selbstregistrierung an/aus (Standard aus) |
| `HIBP_CHECK` | Passwörter gegen Have-I-Been-Pwned (k-Anonymität) prüfen |
| `SMTP_*` | Mailversand (Einladungen, Passwort-Reset, Benachrichtigungen); ohne SMTP werden Links in der UI angezeigt |
| `BACKUP_ENCRYPT`, `BACKUP_RETENTION_DAYS`, `BACKUP_HOUR` | nächtliches Backup |
| `MAX_UPLOAD_MB` | Belegupload-Limit |
| `HOLIDAY_COUNTRY`, `HOLIDAY_REGION` | Feiertage im Kalender |
| `LOG_LEVEL` | Log-Level |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Google OAuth für Kontakte und Kalender; Redirect-URI `APP_URL/api/integrations/google/callback`, Scopes `contacts.readonly` und `calendar.readonly` |
| `MICROSOFT_CLIENT_ID`, `MICROSOFT_CLIENT_SECRET` | Microsoft OAuth für Kontakte und Kalender; Redirect-URI `APP_URL/api/integrations/microsoft/callback`, API-Berechtigungen `Contacts.Read`, `Calendars.Read`, `User.Read` sowie `offline_access` |
| `MUSIC_DIR` | Ordner mit Musikdateien auf dem Host (Standard `./music` neben `docker-compose.yml`), nur lesend eingebunden; Dateien müssen für alle lesbar sein (`chmod -R a+rX`). Formate mp3, m4a, aac, ogg, opus, flac, wav, webm; Unterordner erscheinen als Alben. Nach Änderung `docker compose up -d` |
| `MUSIC_UPLOAD_MB` | größte hochladbare Musikdatei (Standard 50); Uploads liegen im Upload-Volume |
| `SPOTIFY_CLIENT_ID` | optional; der eingebettete Spotify-Player und die Empfehlungen laufen ganz ohne. Mit Spotify-App (Client-ID und optional Client-Secret unter *Server-Management → Integrationen → Spotify*) kommen Suche im Player (braucht das Secret) und das Steuern eigener Geräte dazu. Die Variable ist nur die Vorgabe für die Client-ID; einfacher unter *Server-Management → Integrationen → Spotify* eintragen. Jeder Benutzer meldet sich selbst an (PKCE, kein Secret). App im Spotify-Developer-Dashboard anlegen (Web API), Redirect-URI `APP_URL/api/music/spotify/callback` (bei `localhost` mit `127.0.0.1`). Spotify verlangt HTTPS (außer Loopback); im Entwicklungsmodus nur für bis zu 25 dort freigeschaltete Konten, deshalb kann jeder Benutzer auch seine eigene App hinterlegen; Steuern nur mit Premium |
| `GITHUB_ISSUES_TOKEN`, `GITHUB_ISSUES_REPOSITORY` | Optionaler GitHub-Abgleich interner Fehler-Tickets; Token benötigt Issues-Schreibzugriff im Zielrepository |
| `IMPRINT_*` | Impressum: eigene Datei `.env-impressum` (Vorlage `.env-impressum.example`), danach `docker compose up -d api` |

Alle weiteren Einstellungen (Passwortregeln, App-Name, Wartungsmodus, Aufbewahrungsfristen) pflegt der Admin unter *Server-Management → Sicherheit & Einstellungen*.

Google- und Microsoft-Verbindungen importieren Kontakte und Kalendertermine ausschließlich lesend. Verbindungen und importierte Daten können in *Einstellungen → API & Kalender* wieder getrennt bzw. gelöscht werden. Die Zeiterfassung bietet Timer mit Pausen, private Projekte oder Projekte einer Organisation, manuelle Einträge sowie Wochen-/Tagesübersicht und CSV-Export. Mitarbeiter können in ihrem Profil ein eigenes Konto für die automatische Gehaltsgutschrift auswählen. Das Festgehalt wird täglich einschließlich Wochenende ab 03:45 Uhr für den Vortag gutgeschrieben; Stunden über dem Wochen-Soll bringen zusätzlich einen Bonus in Prozent des Festgehalts. Schichten über Mitternacht werden in einen Eintrag je Kalendertag geteilt, und ist um 03:45 Uhr noch jemand eingestempelt, wartet dessen Gutschrift bis zum Ausstempeln. Konten können optional verzinst werden (Satz pro Tag, Woche, Monat oder Jahr auf den durchschnittlichen Tagessaldo, Gutschrift am Ende jedes Zeitraums). Häuser, Fahrzeuge und Schlüssel werden beim Anlegen privat gespeichert; die Freigabe für eine Organisation kann pro Datensatz gewählt werden. Fahrzeuge haben einen Besitzer aus der Personenliste (erscheint in dessen Personenakte) und Bilder; ausgemusterte Fahrzeuge geben ihr Kennzeichen frei. Akten haben neben Anhängen einen Tab mit Bildern. Personen stehen dagegen in einer gemeinsamen Liste für das ganze System: Jeder mit Zugriff auf Personen sieht und verwendet alle, Anlegen, Ändern und Löschen regeln die Rollen. Die Liste lässt sich als CSV exportieren und per CSV importieren (mit Prüfung vorab). Akten, Schulungen, Lizenzen und Dokumentationen gehören wie Notizen einer Person oder einer Organisation; Akten, Lizenzen und Schulungen beziehen sich auf Personen aus dieser gemeinsamen Liste. Organisationen (früher Teams) haben Ränge mit Reihenfolge und Gruppen; Rechte pro Funktion (Kein Zugriff, Teilnehmen, Lesen, Lesen & Schreiben, Verwalten) gelten für Ränge, Gruppen und einzelne Mitglieder, bei Akten zusätzlich pro Aktenart und pro Akte, bei Dokumentationen pro Kategorie. Notizen, Dokumentationen, Beschreibungen, Akteneinträge und Tickets unterstützen Markdown wie auf GitHub (Tabellen, Aufgabenlisten, Codeblöcke, Fußnoten, Hinweis-Kästen) mit Werkzeugleiste, Vorschau, Nebeneinander-Ansicht und Vollbild. Unter „Dienst“ gibt es Pinnwand mit Umfragen, Dienstplan mit Tausch und Krankmeldung, Einsätze & Funk mit Einheiten und Funkbuch, Fahndungsboard, Bußgeldrechner, Personal (Bewerbungen, Personalakte, Abwesenheiten) und Lager; unter „Finanzen“ Rechnungen und Angebote mit PDF sowie Kassen mit Tagesabschluss, auf dem Stundenzettel einen Lohnzettel als PDF; Organisationen können Ereignisse an Discord melden, und eine globale Suche oben durchsucht alles, was man sehen darf. Unter „Musik“ meldet sich jeder Benutzer selbst bei Spotify an und steuert es (Premium), hört Musik aus dem Musikordner des Servers und lädt eigene Titel hoch; „Blitzer“ verwaltet systemweit Blitzer-Standorte mit Bild. Budgets sind Ausgabenlimits pro Tag, Woche, Monat oder Jahr; Sportstrecken gehören einer Organisation und führen eine gemeinsame Bestenliste. Gravatar ist standardmäßig aus und wird nur nach Einwilligung im Profil genutzt; Impressum und Datenschutzerklärung sind ohne Anmeldung erreichbar.

## Betrieb

```bash
docker compose logs -f api worker        # Logs
./scripts/update.sh                     # Branch aktualisieren, Images bauen, Services prüfen
docker compose down                     # Stoppen (Daten bleiben in Volumes)
```

Persistente Daten liegen in den Docker-Volumes `budget-manager_db_data`, `budget-manager_uploads` (Belege, Anhänge, Fotos und die Hintergrundbilder der Benutzer für die Designs V2 und V4) und `budget-manager_backups`. Der Name hängt am festen Projektnamen, nicht am Verzeichnis.

### Bestehende Git-Installation aktualisieren

Im Projektverzeichnis genügt:

```bash
git pull
docker compose up -d
```

`docker compose up -d` baut das Image bei jedem Aufruf aus dem ausgecheckten Stand (`pull_policy: build`, dank Cache in Sekunden, wenn sich nichts geändert hat) und startet geänderte Container neu; `--build` und `--force-recreate` dürfen dabei stehen, nötig sind sie nicht. Gebaut wird im Netz des Hosts, siehe „Wenn die App nicht startet“. Die API spielt beim Start die Migrationen ein, der Worker startet erst danach. In der `.env` ist nichts anzupassen: Das Image heißt nach der Code-Version (z. B. `budget-manager-api:1.1.1`), ältere Versionen bleiben als Image erhalten. Ein `APP_VERSION` aus einer älteren `.env` wird nicht mehr beachtet und kann gelöscht werden. Wer zusätzlich auf lokale Änderungen und Healthchecks prüfen lassen will, nimmt `./scripts/update.sh` (bricht bei lokalen Änderungen ab, wartet auf die Healthchecks, weist auf ein leeres Impressum hin).

Datenbankmigrationen laufen beim API-Start automatisch; ein manueller Migrationsschritt ist nicht erforderlich und die Docker-Volumes bleiben erhalten. Das Update setzt alle Gravatar-Einstellungen einmalig auf „aus“ (Migration 013). Migration 018 macht aus Teams Organisationen: Owner werden Inhaber mit Rang Leitung, Editoren Mitglied, Viewer Leser; die Standardrechte entsprechen dem bisherigen Verhalten. Migration 019 macht alle Personen global: Bisher private Personen und Personen einer Organisation sind danach für alle Benutzer mit Zugriff auf Personen sichtbar, gleichnamige werden nicht zusammengeführt; die Funktion „Personen“ verschwindet aus den Rechten der Organisationen. Migration 020 ergänzt das Aktensystem (Berichte, Strafkatalog, Anklagepunkte, Beweismittel, Fahndungen, Personenakten, Stammdaten und Foto der Personen); bestehende Akten bleiben unverändert und bekommen Priorität „normal“. Migration 023 legt die Notiz-Tags BLOCKED, INVALID, DONE und WIP an (verwaltbar unter *Server-Management → Notiz-Tags*) und ergänzt das Archiv für Notizen. Migration 024 ergänzt Einträge direkt in der Personenakte; vorhandene Daten bleiben unverändert. Migration 032 legt nur Indizes an und ändert keine Daten. Die Migrationen 029–031 stellen Sport auf Zeiten um: Punkte und erreichte Checkpoints der Ergebnisse werden gelöscht, vorhandene Zeiten bleiben; Strecken bekommen 1 Runde, eine eingetragene Distanz wandert in die Notizen der Strecke. Ab dieser Version enthält das Image Tesseract für das Screenshot-Scanning (rund 125 MB mehr); der erste Bau danach lädt die Pakete und dauert deshalb etwas länger, die Schalter für Teile der Akten stehen nach dem Update alle auf „an“. Migration 022 ergänzt Zinsen für Konten, Bilder zu Fahrzeugen und Akten und den Fahrzeugbesitzer als Person: Steht beim Fahrzeug als Besitzer ein Name, den genau eine Person trägt (ohne Groß-/Kleinschreibung), wird das Fahrzeug ihr zugeordnet; alle anderen Angaben bleiben als Text stehen. Eigene Rollen der Administration bekommen neue Katalogrechte nicht automatisch. Browser und Proxys bekommen die neue Version automatisch, Cache-Löschen ist nicht nötig; bereits offene Tabs einmal neu laden. `.env-impressum` ist nicht in Git und wird vom Update nicht angelegt; `update.sh` weist darauf hin, wenn das Impressum leer ist. Bei Problemen helfen `docker compose logs -f api worker`. Vor größeren Updates empfiehlt sich ein Backup.

Zurück auf eine ältere Version geht nur mit einem Backup von vor dem Update, weil Migrationen die Datenbank verändern. Die angezeigte Version unter *Server-Management → Übersicht* kommt aus dem Code.

Alle Änderungen seit dem ersten Stand zeigt die App unter *Administration → Changelog*.

**Versionen:** 1.4.4 (2026-11-28, keine neue Migration): E-Mail-Adressen im User-Management und bei Tickets zensiert, per Auge einblendbar. 1.4.3 (2026-11-28, Migration 043): Jedes Benutzerkonto hat automatisch eine Personenakte (bestehende Personen über den Namen übernommen, technische Konten wie System-Root ausgenommen), E-Mail-Adressen von Benutzern nur noch im User-Management. 1.4.2 (2026-11-19, Migration 042): Designs V3 „Modern“ und V4 „Modern Glass“ mit Navigation oben (Design-Dialog erscheint einmal neu), anpassbares Dashboard auch in V3 und V4, Seiten zeigen immer den aktuellen Stand (Klick auf die offene Seite lädt neu, Transaktionen, Konten und Dashboard aktualisieren sich von selbst), Dashboard startet mit „Solo“. 1.4.1 (2026-11-13, keine neue Migration): Fehler bei der Rückkehr von der Spotify-Anmeldung führen mit verständlicher Erklärung zurück auf die Musikseite statt zu einer rohen Meldung („Zustand fehlt“). 1.4.0 (2026-11-13, Migrationen 033–041): Dienst-Bereich mit Pinnwand und Umfragen, Dienstplan (Vorlagen, Tausch, Krankmeldung, „Im Dienst“), Einsätze & Funk (Einheiten mit Status 1–6, Funkbuch, Übernahme in Fallakten), Fahndungsboard, Bußgeldrechner, Personal (Bewerbungen, Personalakte, Abwesenheiten) und Lager; Rechnungen und Angebote mit PDF, Kassen mit Tagesabschluss, Lohnzettel als PDF; Discord je Organisation; globale Suche (Strg+K); Musik (Spotify mit eigenem Konto, eingebetteter Spotify-Player mit Empfehlungen, Musik vom Server mit Upload); Blitzer-Standorte mit Bild; alle neuen Funktionen in Server-Management abschaltbar. 1.3.4 (2026-11-12, Migration 032): schneller (Organisationsliste, Budgets und Kalender ohne Abfragen je Datensatz, Indizes für häufige Abfragen), Bilder in Galerien laden erst beim Hinscrollen, ToDo abhaken, Notiz anheften/archivieren und „Alle gelesen“ wirken sofort. 1.3.3 (2026-11-12, Migrationen 029–031): Sport ohne Punkte, Ergebnisse sind Zeiten im Format MM:SS:hh (Minuten, Sekunden, Hundertstel) und die Bestenliste sortiert nach Zeit, kein Feld mehr für erreichte Checkpoints, Strecken mit Rundenanzahl statt Distanz; Design V2: Hinweisfeld der Diagramme in Kontrastfarbe. 1.3.2 (2026-11-11, Migrationen 027–028): Fuhrpark je Organisation mit Kontrollrunden und Liste als Markdown, Umbuchungen zwischen Konten und an andere Benutzer (an Fremde erst nach Annahme), Akten und Berichte als PDF (Teile wählbar, Schriften DejaVu im Image), Dialoge auf dem Handy nicht mehr breiter als der Bildschirm. 1.3.0 (2026-11-11, Migrationen 024–026): Design V2 „Glass“ je Benutzer (beim nächsten Login einmal zur Wahl gestellt) mit eigenem Hintergrundbild und anpassbarem Dashboard (zusätzliche Module Stundenzettel, Konten, Sparziele, ToDos), V1 und V2 auf dem Handy bedienbar (Tabellen als Karten, Kalender in der Agenda), Akten starten mit den Personenakten samt eigenen Einträgen, Teile des Aktensystems systemweit abschaltbar, Wochenprognose im Dashboard, Buchungen per Screenshot mit Texterkennung auf dem eigenen Server (Image enthält Tesseract). 1.2.4 (2026-11-10, Migration 023): Tags für Notizen (BLOCKED, INVALID, DONE, WIP, verwaltet unter *Server-Management → Notiz-Tags*), Notizen archivieren mit Ansicht „Offen | Archiv | Alle“, Bau im Netz des Hosts (Update hing sonst bei fehlenden Docker-Firewall-Regeln). 1.2.3 (2026-11-10, keine neue Migration): Personen nur noch über *Akten → Personenakten* (Seite „Personen“ ausgeblendet, alte Links leiten um), dort CSV-Export und -Import, „Person löschen“ und Schlüssel der Person. 1.2.2 (2026-11-10, keine neue Migration): Changelog unter Administration mit allen Versionen seit 0.0.0. 1.2.1 (2026-11-10, Migrationen bis 022): optionale Zinsen für Konten, Bilder zu Fahrzeugen und Akten, Fahrzeugbesitzer als Person mit Anzeige in der Personenakte, Kennzeichen ausgemusterter Fahrzeuge wieder verwendbar (ausgemusterte fehlen im Dashboard), persönliche Konten zuerst, ToDo-Deadlines im Kalender, Stundenzettel der Organisation ohne die eigene Person und mit Mitarbeitersuche, Stunden aus Beginn und Ende. 1.2.0 (2026-11-09, Migrationen bis 021): Aktensystem wie bei Polizei und Rettungsdienst (Fallakten mit Berichten und Freigabe, Strafkatalog und Anklagen, Beweismittel, Fahndungen, Personenakten), optionaler Test im Tool für Schulungen. 1.1.1 (2026-11-09): Update mit `git pull` und `docker compose up -d`, ohne `.env` anzufassen. 1.1.0 (2026-11-09, Migrationen bis 019): Organisationen mit Rängen, Gruppen und Rechten pro Funktion, Akten, Schulungen, Lizenzen, Dokumentationen, Nachtschichten im Stundenzettel, globale Personen mit CSV-Import und -Export, volles Markdown mit Editor-Leiste. 1.0.0 (2026-11-08, Migration 016).

### Backup & Restore

Backups (pg_dump, AES-256-GCM-verschlüsselt) laufen nächtlich und manuell über *Server-Management → System & Backups*. Aufbewahrung: `BACKUP_RETENTION_DAYS`.

```bash
# Backup-Datei aus dem Volume kopieren
docker compose exec -T api sh -c 'cat /data/backups/<datei>.dump.enc' > backup.dump.enc
# Wiederherstellen (Datei zuvor in /data/backups ablegen)
docker compose exec -T api node src/cli/backup.js restore <datei>.dump.enc
docker compose restart api worker
```

Die Wiederherstellung ersetzt alle Anwendungsdaten und läuft in einer einzigen Transaktion. Die Job-Warteschlange (Schema `pgboss`) wird dabei bewusst nicht angefasst.

Sichere zusätzlich `.env` (insbesondere `ENCRYPTION_KEY`) und `.env-impressum` getrennt vom Backup.

### Secrets rotieren
`JWT_SECRET` ändern + `docker compose up -d` → alle Nutzer müssen sich neu anmelden. `DB_PASSWORD` zusätzlich in der Datenbank ändern (`ALTER USER`). `ENCRYPTION_KEY` nicht ändern, ohne Daten neu zu verschlüsseln.

## Sicherheit
- Passwörter mit Argon2, Login-Sperre (5 Versuche/15 min), Rate-Limits bei Passwort- und Code-Prüfungen, optionale TOTP-2FA mit Recovery-Codes (global oder pro Benutzer erzwingbar).
- Access-Token im Speicher, Refresh-Token als httpOnly-/SameSite-Strict-Cookie mit Rotation.
- Strikte CSP (keine Inline-Skripte), X-Frame-Options DENY; HSTS im vorgelagerten Proxy.
- Rollen & Rechte (`resource:action`), dazu Rechte pro Funktion in Organisationen, Audit-Log, Webhooks mit HMAC-Signatur (`X-BM-Signature`).
- DB/API nur im internen Docker-Netz.

## Bekannte Abgrenzungen
Nicht enthalten: SSO/OIDC, LDAP, Bankanbindung (FinTS/PSD2), MT940-Import, S3/SFTP-Backupziele, E-Mail-Bestätigungsfluss bei Registrierung.

## Repository
Remote ist `git@github.com:ZockerDream/RP-Management-Board.git` (Branch `develop`):

```bash
git clone -b develop git@github.com:ZockerDream/RP-Management-Board.git
```
