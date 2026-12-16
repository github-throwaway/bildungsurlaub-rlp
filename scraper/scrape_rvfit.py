# /// script
# requires-python = ">=3.11"
# dependencies = [
#     "requests",
#     "beautifulsoup4",
# ]
# ///
"""Scraper für die RV-Fit-Trainingsorte der Deutschen Rentenversicherung.

RV Fit ist das kostenlose Präventionsprogramm der DRV (www.rv-fit.de). Die
Trainingsorte-Suche dort arbeitet nur mit PLZ + Umkreis (max. 150 km); wir
fragen deshalb ein Raster von PLZ über ganz Deutschland ab – einmal je
Kombination aus Phase (Start / Training) und Durchführungsart; Online-
Angebote sind ortsunabhängig und werden nur einmal abgefragt –, sammeln
so alle Angebote samt Art + Phase ein und holen anschließend die
Detailseite jedes Angebots (Dauer, Termin-Hinweise, Kontakt).

Das Bundesland jedes Ortes wird per Nominatim-Reverse-Geocoding bestimmt
(gecacht in rvfit_geocache.json), damit der Regionsfilter (RLP / anderes
Bundesland) auch für RV Fit funktioniert.

Ausführen mit:  uv run scraper/scrape_rvfit.py
"""

import json
import re
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timezone
from pathlib import Path

import requests
from bs4 import BeautifulSoup

BASE = "https://www.rv-fit.de"
SEARCH_URL = f"{BASE}/SiteGlobals/Forms/Angebotssuche/Facetten/suche_form"
DETAIL_URL = f"{BASE}/SiteGlobals/Functions/Angebot/Angebot"
SEARCH_FIXED = {
    "resourceId": "6a00d5d44325035ccc4290ae",
    "input_": "6a00d5d14325035ccc428f2d",
    "pageLocale": "de",
    "phasen.GROUP": "1",
    "durchfuehrungsartId.GROUP": "1",
    "umkreis": "150",
    "umkreis.GROUP": "1",
}
USER_AGENT = "bildungsurlaub-rlp-frontend/1.0 (privates Open-Data-Projekt)"

ROOT = Path(__file__).resolve().parent.parent
GEOCACHE_PATH = Path(__file__).resolve().parent / "rvfit_geocache.json"
OUTPUT_PATH = ROOT / "docs" / "data" / "rvfit.json"

# Raster aus PLZ, deren 150-km-Kreise ganz Deutschland abdecken
GRID_PLZ = [
    "24103", "25813", "20095", "28195", "26122", "18055", "17489", "10115",
    "16816", "30159", "39104", "49074", "48143", "44135", "47051", "50667",
    "34117", "37073", "04109", "01067", "03046", "99084", "08056", "55116",
    "54290", "66111", "56068", "60311", "36037", "97070", "96047", "90402",
    "93047", "94032", "70173", "79098", "78462", "88045", "86150", "80331",
    "83022", "87435", "06108",
]

# Phase-IDs + erlaubte Durchführungsarten laut Suchformular
PHASES = {"2": "start", "3": "training"}
ARTS = {"4": "ambulant", "5": "ganztaegig", "6": "online", "7": "stationaer"}
COMBOS = [("2", "5"), ("2", "7"), ("3", "4")]
# Online-Angebote sind ortsunabhängig (jede PLZ liefert dieselbe Liste) → einmal
ONLINE_COMBOS = [("2", "6"), ("3", "6")]

STATE_TO_REGION = {"Rheinland-Pfalz": "rlp"}

DATE_RE = re.compile(r"\b(\d{1,2})\.(\d{1,2})\.(20\d{2})\b")
ID_RE = re.compile(r"angebotId=(\d+)")
ADDR_RE = re.compile(r"^(?P<street>.*?),?\s*(?P<plz>\d{5})\s+(?P<ort>.+)$")


def clean(text: str) -> str:
    return re.sub(r"\s+", " ", text or "").strip()


def get(session: requests.Session, url: str, params: dict | None = None) -> str:
    for attempt in range(4):
        try:
            r = session.get(url, params=params, timeout=60)
            r.raise_for_status()
            return r.text
        except requests.RequestException as exc:
            if attempt == 3:
                raise
            print(f"  Fehler ({exc}), neuer Versuch …", file=sys.stderr)
            time.sleep(3 * (attempt + 1))
    raise RuntimeError("unreachable")


def parse_places(text: str) -> str:
    t = clean(text).replace("Freie Plätze:", "").strip()
    return t


def parse_search(html: str) -> list[dict]:
    """Liefert je Angebot: id, Name, Adresse, Koordinaten, freie Plätze."""
    soup = BeautifulSoup(html, "html.parser")
    out = []
    root = soup.select_one("ul.c-locations__items")
    if not root:
        return out
    for li in root.find_all("li", class_="c-locations__item", recursive=False):
        name = clean(li.select_one(".c-locations__locationtitle").get_text())
        addr_el = li.select_one(".c-locations__locationadress")
        # Adresse = erster Textknoten (vor <br>)
        addr = clean(addr_el.find(string=True)) if addr_el else ""
        lat, lon = li.get("data-geo-lat"), li.get("data-geo-long")
        subs = li.select("ul.c-locations__items_additional > li")
        if subs:
            for sub in subs:
                a = sub.find("a", href=ID_RE)
                label = clean(sub.get_text(" "))
                m = re.search(r"Freie Plätze:\s*(.*)$", label)
                out.append({
                    "id": ID_RE.search(a["href"]).group(1),
                    "name": name, "addr": addr, "lat": lat, "lon": lon,
                    "plaetze": clean(m.group(1)) if m else "",
                })
        else:
            a = li.find("a", href=ID_RE)
            if not a:
                continue
            label = clean(addr_el.get_text(" ")) if addr_el else ""
            m = re.search(r"Freie Plätze:\s*(.*)$", label)
            out.append({
                "id": ID_RE.search(a["href"]).group(1),
                "name": name, "addr": addr, "lat": lat, "lon": lon,
                "plaetze": clean(m.group(1)) if m else "",
            })
    return out


def parse_detail(html: str) -> dict:
    soup = BeautifulSoup(html, "html.parser")
    d: dict = {"phasen": {}}
    content = soup.select_one("#content") or soup

    events = content.select_one(".s-branch-events")
    if events:
        current = None
        for el in events.find_all(["h3", "p"]):
            if el.name == "h3":
                current = {"titel": clean(el.get_text()), "text": []}
                key = {"Startphase": "start", "Trainingsphase": "training",
                       "Auffrischungsphase": "auffrischung"}.get(current["titel"], current["titel"].lower())
                d["phasen"][key] = current
            elif current is not None:
                for br in el.find_all("br"):
                    br.replace_with("\n")
                txt = el.get_text()
                lines = [clean(l) for l in txt.split("\n") if clean(l)]
                current["text"].extend(lines)
        for key, ph in d["phasen"].items():
            info = {}
            rest = []
            for line in ph["text"]:
                m = re.match(r"Dauer der Maßnahme\s+(\d+)\s*(Tag|Woche|Monat)", line)
                m2 = re.match(r"Anzahl & Dauer\s+(.*)", line)
                if m:
                    info["dauer"] = int(m.group(1))
                    info["einheit"] = {"Tag": "Tage", "Woche": "Wochen", "Monat": "Monate"}[m.group(2)]
                elif m2:
                    info["einheiten"] = clean(m2.group(1)).replace("Minute(n)", "Min.").replace(" Trainingseinheit(en)", "")
                else:
                    rest.append(line)
            if rest:
                info["hinweis"] = "\n".join(rest)[:1500]
            d["phasen"][key] = info

    # Kontakt
    for a in content.select("a.ContactData"):
        href = a.get("href", "")
        if href.startswith("mailto:") and "mail" not in d:
            d["mail"] = href[7:]
        elif "external" in (a.get("class") or []) and "web" not in d:
            d["web"] = href
    tel = content.select_one(".c-contact__number a")
    if tel:
        d["tel"] = clean(tel.get_text().replace("Telefon:", ""))
    return d


def extract_dates(phasen: dict) -> list[str]:
    """Konkrete Termine (TT.MM.JJJJ) aus den Freitext-Hinweisen der Startphase."""
    txt = " ".join(p.get("hinweis", "") for p in phasen.values())
    dates = set()
    for m in DATE_RE.finditer(txt):
        try:
            dates.add(date(int(m.group(3)), int(m.group(2)), int(m.group(1))).isoformat())
        except ValueError:
            pass
    return sorted(dates)


def reverse_states(places: dict[str, tuple[float, float]]) -> dict[str, str]:
    cache = json.loads(GEOCACHE_PATH.read_text()) if GEOCACHE_PATH.exists() else {}
    session = requests.Session()
    session.headers["User-Agent"] = USER_AGENT
    todo = [k for k in places if k not in cache]
    print(f"Reverse-Geocoding: {len(todo)} neue Orte ({len(cache)} im Cache)")
    for i, key in enumerate(todo, 1):
        lat, lon = places[key]
        try:
            r = session.get(
                "https://nominatim.openstreetmap.org/reverse",
                params={"lat": lat, "lon": lon, "zoom": 5, "format": "jsonv2",
                        "accept-language": "de"},
                timeout=30,
            )
            r.raise_for_status()
            addr = r.json().get("address", {})
            cache[key] = addr.get("state") or addr.get("city") or ""
        except requests.RequestException as exc:
            print(f"  {key}: {exc}", file=sys.stderr)
        if i % 25 == 0:
            print(f"  {i}/{len(todo)}")
            GEOCACHE_PATH.write_text(json.dumps(cache, ensure_ascii=False, indent=0, sort_keys=True))
        time.sleep(1.1)  # Nominatim-Limit: max. 1 Request/Sekunde
    GEOCACHE_PATH.write_text(json.dumps(cache, ensure_ascii=False, indent=0, sort_keys=True))
    return cache


def main() -> None:
    session = requests.Session()
    session.headers["User-Agent"] = USER_AGENT

    offers: dict[str, dict] = {}
    for n, plz in enumerate(GRID_PLZ, 1):
        found = 0
        for phase, art in COMBOS + (ONLINE_COMBOS if n == 1 else []):
            params = {**SEARCH_FIXED, "plz": plz, "phasen": phase, "durchfuehrungsartId": art}
            for o in parse_search(get(session, SEARCH_URL, params)):
                cur = offers.setdefault(o["id"], {**o, "phasen": set(), "arten": set()})
                cur["phasen"].add(PHASES[phase])
                cur["arten"].add(ARTS[art])
                found += 1
            time.sleep(0.2)
        print(f"[{n}/{len(GRID_PLZ)}] PLZ {plz}: {found} Treffer, gesamt {len(offers)} Angebote")

    if len(offers) < 100:
        sys.exit(f"Nur {len(offers)} Angebote gefunden – Seitenstruktur geändert? Abbruch.")

    print(f"Detailseiten für {len(offers)} Angebote …")

    def load_detail(oid: str) -> tuple[str, dict]:
        s = requests.Session()
        s.headers["User-Agent"] = USER_AGENT
        try:
            return oid, parse_detail(get(s, DETAIL_URL, {"angebotId": oid}))
        except requests.RequestException as exc:
            print(f"  {oid}: {exc}", file=sys.stderr)
            return oid, {"phasen": {}}

    with ThreadPoolExecutor(max_workers=4) as pool:
        for i, (oid, det) in enumerate(pool.map(load_detail, sorted(offers)), 1):
            offers[oid]["detail"] = det
            if i % 50 == 0:
                print(f"  {i}/{len(offers)}")

    places = {}
    for o in offers.values():
        if o["lat"] and o["lon"]:
            key = f"{float(o['lat']):.4f},{float(o['lon']):.4f}"
            o["geokey"] = key
            places[key] = (float(o["lat"]), float(o["lon"]))
    states = reverse_states(places)

    out = []
    for oid, o in sorted(offers.items(), key=lambda kv: (kv[1]["name"], kv[0])):
        m = ADDR_RE.match(o["addr"])
        street, plz, ort = (m.group("street").strip(" ,"), m.group("plz"), m.group("ort").strip()) if m else (o["addr"], "", "")
        det = o["detail"]
        state = states.get(o.get("geokey", ""), "")
        item = {
            "id": oid,
            "name": o["name"],
            "strasse": street,
            "plz": plz,
            "ort": ort,
            "bundesland": state,
            "region": STATE_TO_REGION.get(state, "bundesland"),
            "lat": round(float(o["lat"]), 6) if o["lat"] else None,
            "lon": round(float(o["lon"]), 6) if o["lon"] else None,
            "phasen": sorted(o["phasen"]),
            "arten": sorted(o["arten"]),
            "plaetze": o["plaetze"],
            "details": det.get("phasen", {}),
            "termine": extract_dates(det.get("phasen", {})),
        }
        for k in ("tel", "mail", "web"):
            if det.get(k):
                item[k] = det[k]
        out.append(item)

    OUTPUT_PATH.write_text(json.dumps({
        "generated": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "source": f"{BASE}/DE/trainingsorte/trainingsorte_facetten_node",
        "offers": out,
    }, ensure_ascii=False, separators=(",", ":")))
    print(f"{len(out)} RV-Fit-Angebote → {OUTPUT_PATH.relative_to(ROOT)}")


if __name__ == "__main__":
    main()
