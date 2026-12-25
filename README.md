# Bildungsurlaub-Finder RLP

Alternatives Frontend für die [Bildungsurlaub-Suche des Landes Rheinland-Pfalz](https://awv.rlp.de/suche/) — mit Karte, Volltextsuche und flexiblen Filtern statt Endlos-Liste.

**Features**

- 🧠 **Entdecken** (Standard-Ansicht): die Themen-Hierarchie — 8 Gruppen (Sprachen gebündelt, Gesundheit, Beruf, …) → offizielle Kategorien der AWV-Suche → per Titel-Keywords verfeinerte Unterthemen (Yoga, KI, Resilienz, …) — in **fünf umschaltbaren Darstellungen**: ☀️ Sunburst (Standard), 🫧 zoombare Bubbles, 🟦 Treemap mit Drill-down, 🌳 aufklappbarer Baum mit Querverbindungen, 🗂️ Kachel-Browser. Jeder Ring/jede Ebene öffnet die Veranstaltungen und übernimmt die Auswahl als Filter in Karte/Liste; die gewählte Darstellung wird gemerkt
- 🗺️ Interaktive Karte (Leaflet + OpenStreetMap) mit Marker-Clustering aller ~6500 anerkannten Veranstaltungen
- ⭐ **Merkliste**: Veranstaltungen per Stern merken (lokal gespeichert), per „★"-Filter nur Gemerkte zeigen
- 🔗 **Backlink** je Veranstaltung zum Originaleintrag auf awv.rlp.de (über die Anerkennungskennziffer)
- 🔍 Volltextsuche über Titel, Ort und Veranstalter
- 🎛️ Filter: Region (RLP / anderes Bundesland / Ausland), Land, alle 43 offiziellen Kategorien (thematisch gruppiert), Veranstalter, Zeitraum, Dauer
- 🔁 Berücksichtigt Typenanerkennungen (wiederholbare Veranstaltungen)
- 🔗 Filter + Auswahl landen in der URL → Ansichten sind teilbar
- 💚 **RV Fit** per Quellen-Schalter (🎓 Bildungsurlaub · Beides · 💚 RV Fit): alle Trainingsorte des kostenlosen Präventionsprogramms der Deutschen Rentenversicherung ([rv-fit.de](https://www.rv-fit.de/)) — eigene Farbe in Karte und Liste, eigene Filter (Durchführungsart ambulant / ganztägig ambulant / stationär / online, Start- oder Trainingsphase, nur freie Plätze); Suche, Region, Dauer, Kartenausschnitt und Merkliste gelten auch hier. Zufall und Entdecken folgen dem Schalter ebenfalls (RV Fit gegliedert nach Durchführungsart → Bundesland)
- 📱 Für Mobilgeräte optimiert (aufklappbare Filter, Bottom-Sheet, Karte/Liste als Tabs)

## Aufbau

```
scraper/scrape.py     # holt + parst die Daten von awv.rlp.de, taggt die offiziellen
                      # Unterkategorien (1 Anfrage pro id_stichwort), geocodiert via Nominatim
scraper/geocache.json # Geocoding-Cache (nur neue Orte werden angefragt)
scraper/scrape_rvfit.py      # holt die RV-Fit-Trainingsorte von rv-fit.de (5 Suchen mit
                             # 1000 km Umkreis ab Fulda + Detailseiten parallel), Bundesland
                             # lokal über die PLZ
scraper/plz_bundesland.json  # PLZ-Bereiche → Bundesland (GeoNames, CC BY 4.0)
scraper/bundeslaender.json   # Ländergrenzen als Rückfall (isellsoap/deutschlandGeoJSON, diva-gis.org)
docs/                 # statisches Frontend (GitHub-Pages-Root)
docs/taxonomy.js      # Themen-Gruppen + Keyword-Unterthemen
docs/explore.js       # die 5 Visualisierungen der Entdecken-Ansicht
docs/rvfit.js         # RV-Fit-Schalter, -Filter, -Cards und -Marker
docs/data/events.json # generierte Daten
docs/data/rvfit.json  # generierte RV-Fit-Daten (wird erst beim Einschalten geladen)
```

Kein Build-Step, kein Backend — `docs/` ist direkt deploybar.

## Daten aktualisieren

```sh
uv run scraper/scrape.py
uv run scraper/scrape_rvfit.py   # RV Fit (~4 Min.)
```

Dauert dank Geocoding-Cache normalerweise nur Sekunden; beim allerersten Lauf ~25 Minuten (Nominatim-Rate-Limit: 1 Anfrage/Sekunde). Der GitHub-Actions-Workflow [update-data.yml](.github/workflows/update-data.yml) macht das automatisch jeden Tag.

## Lokal testen

```sh
python3 -m http.server 8742 --directory docs
# → http://localhost:8742
```

## Hosting (GitHub Pages)

Repo-Einstellungen → **Pages** → Source: *Deploy from a branch* → Branch `main`, Ordner `/docs`.

## Datenquelle

Alle Daten stammen von der öffentlichen Suche der Aufsichts- und Dienstleistungsdirektion (awv.rlp.de). Ohne Gewähr — verbindliche Auskünfte gibt nur der jeweilige Veranstalter bzw. die ADD.
