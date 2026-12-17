# Filecheck

Een kleine webapp die adviseert wanneer je moet vertrekken om de file te vermijden, op basis van de reistijden van [NDW open data](https://opendata.ndw.nu). Je voegt zelf routes toe; de app zoekt de snelste weg en de meetpunten die erop liggen, leert per weekdag hoe druk het normaal is, en voorspelt de vertraging voor het moment dat je onderweg bent.

**Alle persoonlijke gegevens zijn versleuteld.** Routes, adressen, metingen en voorspellingen staan in deze publieke repo en op de site alleen als AES-GCM versleutelde blokken. De sleutel komt uit een wachtwoord (PBKDF2, SHA-256, 310.000 rondes) dat alleen in de secret `FILECHECK_KEY` en op je eigen toestel staat. De code is openbaar, je gegevens niet. Ook de logs van de workflow bevatten geen routenamen of plaatsen.

## Hoe het werkt

1. **De klok** (`.github/workflows/ticker.yml`) start op werkdagen tussen 5:00 en 20:00 elke 5 minuten een meting en start zichzelf daarna opnieuw. GitHub voert gewone geplande workflows niet betrouwbaar uit, daarom deze aanpak.
2. **De meting** (`.github/workflows/update.yml`, `scripts/fetch-status.mjs`) haalt de NDW reistijden op, ontsleutelt `routes.json` van de branch `data`, zoekt per route de trajecten (`scripts/match.mjs`), bewaart de meting versleuteld in `history/` op de branch `data` en schrijft versleutelde bestanden voor de site. GitHub Pages publiceert de map `site`.
3. **De app** (`site/index.html`, één bestand zonder build stap) vraagt één keer je wachtwoord, ontsleutelt alles op je toestel en berekent het advies. Routes toevoegen, aanpassen en verwijderen gaat via de GitHub API met een token op je toestel; de app versleutelt `routes.json` voordat hij hem opslaat.

## Snelste weg en werkzaamheden

* **Meerdere wegen per route.** De routeplanner (OSRM) geeft tot drie verschillende wegen van A naar B. De workflow meet ze allemaal; de app kiest live de snelste en laat ze naast elkaar zien. Je kunt er ook zelf een kiezen.
* **Jouw eigen route.** Rij je net anders dan de routeplanner? Geef bij een route tot drie via-straten op. Die route heet dan "jouw route" en blijft het advies, tenzij een andere weg minstens 3 minuten sneller is of jouw route dicht is.
* **Reistijd.** De tijd van de routeplanner plus 15 procent voor stoplichten en kruisingen (komt goed overeen met Google), met daarbovenop de vertraging die NDW op dit moment meet.
* **Weer.** De app toont het weer nu en bij je vertrek (KNMI model via Open-Meteo, gratis en zonder sleutel). Elke meting slaat ook op of het regende. Het patroon gebruikt alleen droge metingen; uit de natte metingen leert de app per weg hoeveel meer vertraging regen geeft. Tot er genoeg natte metingen zijn, rekent hij met een voorzichtige schatting van 30 procent meer vertraging.
* **Werkzaamheden en afsluitingen** uit de NDW bestanden *actueel beeld*, *afsluitingen* en de *planningsfeed* (Melvin, met werk van gemeenten, provincies en Rijkswaterstaat). Werk dat nu of in de komende week op de weg ligt, staat in de app en op de kaart. Een weg die dicht is, wordt nooit geadviseerd.

## De app

Een menu onderin met drie pagina's:

* **Vandaag:** het advies voor de gekozen route, de vertrekopties voor het komende uur, een kaart van de route (OpenStreetMap via Leaflet) met de drukte per wegvak en een knop **Open in Google Maps**, de vertraging van vandaag naast een gewone dag, en de snelheid per wegvak. De app ververst elke minuut vanzelf.
* **Routes:** al je routes met het advies van dit moment. Met **Bewerken** pas je een route aan of verwijder je hem; met **+ Route toevoegen** maak je een nieuwe.
* **Instellingen:** weergave (Auto, Licht, Donker), het GitHub token, het wachtwoord op dit toestel, hoe vaak er gemeten wordt en de bronnen.

## Installeren

1. Zet de bestanden in een repo en push naar `main`.
2. **Settings > Secrets and variables > Actions > New repository secret:** naam `FILECHECK_KEY`, waarde een sterk wachtwoord (lang, uniek). Kwijt is kwijt: zonder dit wachtwoord zijn de gegevens niet terug te halen.
3. **Settings > Pages:** kies bij **Source** voor **GitHub Actions**.
4. **Actions > Klok > Run workflow** om de metingen te starten.
5. Open de site in Safari op je iPhone, kies **Zet op beginscherm**, vul je wachtwoord in en stel bij Instellingen een GitHub token in: een fine-grained token met alleen toegang tot deze repo, met **Contents** en **Actions** op *Read and write*.

## Lokaal testen

```bash
python3 test/make-route-fixture.py                       # verzonnen NDW bestand: test/route.xml.gz
node test/make-routes.mjs test-wachtwoord /tmp/data/routes.json
python3 test/make-history.py /tmp/h.csv                  # nep historie (platte tekst, alleen om te bekijken)
FILECHECK_KEY=test-wachtwoord DATA_DIR=/tmp/data NDW_FILE=test/route.xml.gz node scripts/fetch-status.mjs
cd site && python3 -m http.server 8000
```

Open `http://localhost:8000/?now=2026-12-17T07:21:00%2B01:00` en vul `test-wachtwoord` in. Met `?now=` zet je de klok op een vast moment.

## Goed om te weten

* De voorspelling wordt bruikbaar na ongeveer twee weken metingen per weekdag. Daarvoor gebruikt de app alleen de live meting.
* Een route zonder NDW meetpunten (alleen kleine straten) krijgt geen live advies; de app toont dan de normale reistijd.
* Bij een publieke repo zet GitHub geplande workflows uit na 60 dagen zonder activiteit. De klok en de metingen houden de repo actief.
