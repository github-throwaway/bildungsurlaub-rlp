# /// script
# requires-python = ">=3.11"
# dependencies = [
#     "requests",
#     "beautifulsoup4",
# ]
# ///
"""Scraper für die RV-Fit-Trainingsorte der Deutschen Rentenversicherung.

RV Fit ist das kostenlose Präventionsprogramm der DRV (www.rv-fit.de). Eine
offizielle API gibt es nicht. Die Trainingsorte-Suche arbeitet mit PLZ +
Umkreis; im Formular sind max. 150 km wählbar, der Server akzeptiert aber
auch 1000 km. Von einer zentralen PLZ (Fulda) aus liefert damit eine
Abfrage je Kombination aus Phase (Start / Training) und Durchführungsart
alle Angebote Deutschlands.

Je Kombination nutzen wir zwei Antworten derselben Suche:
- showResultsForMap=true → JSON für die Karte: je Angebot Name, Adresse,
  Telefon und Koordinaten (zuverlässig auch für Angebote, die die HTML-Liste
  unter einer anderen Einrichtung gruppiert – dort stimmen Adresse und
  Koordinaten dann nicht)
- die HTML-Ergebnisliste → nur für „Freie Plätze" je Angebot

Dauer, Termin-Hinweise und Kontakt stehen nur auf der Detailseite jedes
Angebots (keine Sammel-Schnittstelle). Der Server braucht je nicht gecachter
Seite 1–6 s – auch für „304 Not Modified", ETags bringen also nichts –,
deshalb werden die Detailseiten parallel geladen (RVFIT_WORKERS, Standard 16).
Schlägt eine fehl, bleiben die Details aus dem vorigen rvfit.json erhalten.

Das Bundesland jedes Ortes wird lokal über die PLZ bestimmt
(plz_bundesland.json); bei unbekannter oder mehrdeutiger PLZ per
Punkt-in-Polygon aus den groben Ländergrenzen in bundeslaender.json, damit der Regionsfilter (RLP / anderes Bundesland) auch für RV Fit
funktioniert.

Laufzeit: Suche ~10 s, Detailseiten ~4 Minuten.

Ausführen mit:  uv run scraper/scrape_rvfit.py
"""

import json
import os
import re
import sys
import threading
import time
from collections import Counter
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
    "plz": "36037",      # Fulda – ungefähr die Mitte Deutschlands
    "umkreis": "1000",   # deckt von dort aus ganz Deutschland ab
    "umkreis.GROUP": "1",
}
USER_AGENT = "bildungsurlaub-rlp-frontend/1.0 (privates Open-Data-Projekt)"

ROOT = Path(__file__).resolve().parent.parent
PLZ_PATH = Path(__file__).resolve().parent / "plz_bundesland.json"
STATES_PATH = Path(__file__).resolve().parent / "bundeslaender.json"
DETAIL_WORKERS = int(os.environ.get("RVFIT_WORKERS", "16"))
OUTPUT_PATH = ROOT / "docs" / "data" / "rvfit.json"

# Phase-IDs + erlaubte Durchführungsarten laut Suchformular
PHASES = {"2": "start", "3": "training"}
RV_LABEL = {"2": "Startphase", "3": "Trainingsphase"}
ARTS = {"4": "ambulant", "5": "ganztaegig", "6": "online", "7": "stationaer"}
COMBOS = [("2", "5"), ("2", "6"), ("2", "7"), ("3", "4"), ("3", "6")]

STATE_TO_REGION = {"Rheinland-Pfalz": "rlp"}

# Starttermin am Zeilenanfang: "05.01.2026", "Mo, 05.01.26", "ab 05.01.2026",
# "Gruppe 2027.01: 14.01.2027 - …", "12.01. - 16.01.2027" und "12. - 16.01.2027"
# (Monat/Jahr dann aus dem Enddatum)
_JAHR = r"(?:\s*(20\d{2})|(\d{2})(?!\.?\d|:))"
_TAG = r"(?:(?:Mo|Di|Mi|Do|Fr|Sa|So)[a-z]*\.?,?\s*)?"
TERMIN_RE = re.compile(
    r"^(?:Gruppe[^:]*:\s*|[*•-]\s*)?" + _TAG + r"(?:(?:ab|vom)\s+)?" + _TAG
    + r"(\d{1,2})\.(?:(\d{1,2})\." + _JAHR + r"?)?"
    + r"(?:\s*(?:-|–|bis)\s*" + _TAG + r"\d{1,2}\.(\d{1,2})\." + _JAHR + r")?")
BELEGT_RE = re.compile(r"voll belegt|ausgebucht|keine freien", re.I)
ID_RE = re.compile(r"angebotId=(\d+)")


def clean(text: str) -> str:
    return re.sub(r"\s+", " ", text or "").strip()


_local = threading.local()


def session() -> requests.Session:
    """Eine Session je Thread (Connection-Reuse, threadsicher)."""
    if not hasattr(_local, "s"):
        _local.s = requests.Session()
        _local.s.headers["User-Agent"] = USER_AGENT
    return _local.s


def get(url: str, params: dict | None = None) -> requests.Response:
    for attempt in range(4):
        try:
            r = session().get(url, params=params, timeout=60)
            r.raise_for_status()
            if "maintenance" in r.url:  # Umleitung auf die Wartungsseite (Status 200)
                sys.exit("rv-fit.de ist wegen Wartung nicht erreichbar – Abbruch, alte Daten bleiben.")
            return r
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


def parse_map_json(text: str) -> list[dict]:
    """Karten-JSON der Suche: [{latitude, longitude, link, title}, …];
    title = "Name<br/>Straße<br/>[Zusatz<br/>]PLZ Ort<br/>Tel: …<br/>"."""
    out = []
    for e in json.loads(text):
        m = ID_RE.search(e.get("link", ""))
        if not m:
            continue
        lines = [clean(BeautifulSoup(l, "html.parser").get_text()) for l in re.split(r"<br\s*/?>", e.get("title", ""))]
        lines = [l for l in lines if l]
        name, rest = (lines[0], lines[1:]) if lines else ("", [])
        tel = next((l[4:].strip() for l in rest if l.startswith("Tel:")), "")
        rest = [l for l in rest if not l.startswith("Tel:")]
        idx = next((i for i, l in enumerate(rest) if re.match(r"^\d{5}\s", l)), None)
        if idx is not None:
            plz, _, ort = rest[idx].partition(" ")
            street = ", ".join(rest[:idx] + rest[idx + 1:])
        else:
            plz, ort, street = "", "", ", ".join(rest)
        out.append({"id": m.group(1), "name": name, "strasse": street, "plz": plz,
                    "ort": ort.strip(), "tel": tel,
                    "lat": e.get("latitude"), "lon": e.get("longitude")})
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
        # aus dem vollen Text, bevor die Hinweise gekürzt werden
        d["termine"], d["ausgebucht"] = extract_dates({k: ph["text"] for k, ph in d["phasen"].items()})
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
            if mail := clean_mail(href[7:]):
                d["mail"] = mail
        elif "external" in (a.get("class") or []) and "web" not in d:
            if web := clean_web(href):
                d["web"] = web
    tel = content.select_one(".c-contact__number a")
    if tel:
        d["tel"] = clean(tel.get_text().replace("Telefon:", ""))
    return d


def extract_dates(sections: dict[str, list[str]]) -> tuple[list[str], list[str]]:
    """Starttermine der Startphase aus den Freitext-Zeilen: (buchbar, ausgebucht).

    Eine Zeile zählt nur, wenn sie mit dem Datum beginnt (Sätze wie „ruht seit
    15.12.2025" fallen damit weg); von Zeiträumen zählt der Beginn. Im Abschnitt
    „start" gelten alle Termine, außer unter einer Überschrift zur Auffrischung.
    Manche Anbieter listen die Starttermine in einem anderen Abschnitt – dort
    zählen sie nur unter einer Überschrift wie „Start-Termine:".
    """
    free, full = set(), set()
    for section, lines in sections.items():
        active = section == "start"
        for line in lines:
            m = TERMIN_RE.match(line)
            if not m:
                if re.search(r"termine", line, re.I) and (line.endswith(":") or len(line) <= 40):
                    active = (not re.search(r"auffrisch|refresh", line, re.I) if section == "start"
                              else bool(re.search(r"\bstart", line, re.I)))
                continue
            day, month, y4, y2, end_month, end_y4, end_y2 = m.groups()
            year = y4 or (y2 and f"20{y2}")
            end_year = end_y4 or (end_y2 and f"20{end_y2}")
            if not active or not (year or end_year):
                continue
            month = month or end_month
            # Zeitraum über den Jahreswechsel: Beginn liegt im Vorjahr
            year = int(year) if year else int(end_year) - (int(month) > int(end_month))
            try:
                day_iso = date(year, int(month), int(day)).isoformat()
            except ValueError:
                continue
            (full if BELEGT_RE.search(line) else free).add(day_iso)
    return sorted(free), sorted(full - free)


def clean_mail(mail: str) -> str:
    """Erste Adresse im Feld; leer, wenn keine enthalten ist (z. B. nur „.")."""
    m = re.search(r"[^\s@,;/]+@[^\s@,;/]+\.[^\s@,;/.]{2,}", mail)
    return m.group() if m else ""


def clean_web(url: str) -> str:
    """Nur http(s); fehlt das Schema („www.…"), wird https:// ergänzt."""
    url = url.strip()
    if re.match(r"https?://", url, re.I):
        return url
    return f"https://{url}" if re.match(r"[\w-]+(\.[\w-]+)+(/|:\d|$)", url) else ""


def _in_ring(x: float, y: float, ring: list) -> bool:
    inside, j = False, len(ring) - 1
    for i in range(len(ring)):
        xi, yi = ring[i]
        xj, yj = ring[j]
        if (yi > y) != (yj > y) and x < (xj - xi) * (y - yi) / (yj - yi) + xi:
            inside = not inside
        j = i
    return inside


def load_states() -> list[tuple[str, list]]:
    data = json.loads(STATES_PATH.read_text())
    return [(st["name"], st["polygons"]) for st in data["states"]]


def state_of_plz(ranges: list, plz: str) -> str:
    return next((name for lo, hi, name in ranges if plz and lo <= plz <= hi), "")


def state_of(states: list, lat: float, lon: float) -> str:
    for name, polygons in states:
        for poly in polygons:  # [Außenring, Loch, Loch, …]
            if _in_ring(lon, lat, poly[0]) and not any(_in_ring(lon, lat, h) for h in poly[1:]):
                return name
    # knapp außerhalb (z. B. Uferlage am Bodensee): nächstgelegener Grenzpunkt
    best, best_d = "", float("inf")
    for name, polygons in states:
        for poly in polygons:
            for x, y in poly[0]:
                d = (x - lon) ** 2 + (y - lat) ** 2
                if d < best_d:
                    best, best_d = name, d
    return best if best_d < 0.05 else ""  # ~20 km


def main() -> None:
    t0 = time.time()

    # vorheriger Stand – Rückfall, falls eine Detailseite nicht lädt
    prev: dict[str, dict] = {}
    prev_combos: Counter = Counter()  # (Phase, Art) -> Anzahl Angebote
    if OUTPUT_PATH.exists():
        for o in json.loads(OUTPUT_PATH.read_text()).get("offers", []):
            prev_combos.update((p, a) for p in o["phasen"] for a in o["arten"])
            prev[o["id"]] = {"phasen": o.get("details", {}), "termine": o.get("termine", []),
                             "ausgebucht": o.get("ausgebucht", []),
                             **{k: o[k] for k in ("tel", "mail", "web") if o.get(k)}}

    def search(job: tuple) -> tuple[tuple, list[dict]]:
        phase, art, as_map = job
        params = {**SEARCH_FIXED, "phasen": phase, "durchfuehrungsartId": art}
        if as_map:
            params |= {"submit": "Suchen", "showResultsForMap": "true"}
            return job, parse_map_json(get(SEARCH_URL, params).text)
        return job, parse_search(get(SEARCH_URL, params).text)

    offers: dict[str, dict] = {}
    plaetze: dict[str, str] = {}
    map_ids: dict[tuple, list[str]] = {}
    jobs = [(ph, art, as_map) for ph, art in COMBOS for as_map in (True, False)]
    with ThreadPoolExecutor(max_workers=len(jobs)) as pool:
        for (phase, art, as_map), results in pool.map(search, jobs):
            if not as_map:
                plaetze.update((o["id"], o["plaetze"]) for o in results)
                continue
            print(f"  Suche {RV_LABEL[phase]} / {ARTS[art]}: {len(results)}")
            before = prev_combos[PHASES[phase], ARTS[art]]
            if before >= 10 and len(results) < 0.5 * before:
                sys.exit(f"{RV_LABEL[phase]} / {ARTS[art]}: nur {len(results)} statt bisher "
                         f"{before} Angebote – Abbruch, alte Daten bleiben.")
            map_ids[phase, art] = [o["id"] for o in results]
            for o in results:
                cur = offers.setdefault(o["id"], {**o, "phasen": set(), "arten": set()})
                cur["phasen"].add(PHASES[phase])
                cur["arten"].add(ARTS[art])
    for oid, o in offers.items():
        o["plaetze"] = plaetze.get(oid, "")
    print(f"{len(offers)} Angebote ({time.time() - t0:.0f} s)")

    # Schutz, falls der Server den Umkreis künftig begrenzt oder sich die
    # Seitenstruktur ändert: dann lieber die alten Daten behalten
    if len(offers) < 100 or (prev and len(offers) < 0.8 * len(prev)):
        sys.exit(f"Nur {len(offers)} Angebote gefunden (vorher {len(prev)}) – "
                 "Umkreis begrenzt oder Seitenstruktur geändert? Abbruch, alte Daten bleiben.")

    # je Kombination, sonst fiele der Ausfall einer kleinen Kategorie nicht auf
    for (phase, art), ids in map_ids.items():
        missing = sum(not plaetze.get(oid) for oid in ids)
        if len(ids) >= 10 and missing > 0.2 * len(ids):
            sys.exit(f"{RV_LABEL[phase]} / {ARTS[art]}: bei {missing} von {len(ids)} Angeboten fehlen "
                     "die freien Plätze – Ergebnisliste geändert? Abbruch, alte Daten bleiben.")

    print(f"Detailseiten für {len(offers)} Angebote …")
    errors = []

    max_errors = len(offers) // 10

    def load_detail(oid: str) -> tuple[str, dict]:
        if len(errors) > max_errors:  # Lauf ist ohnehin verloren – schnell enden
            return oid, {"phasen": {}}
        try:
            det = parse_detail(get(DETAIL_URL, {"angebotId": oid}).text)
            if det["phasen"]:
                return oid, det
            reason = "keine Angaben auf der Detailseite"
        except requests.RequestException as exc:
            reason = str(exc)
        print(f"  {oid}: {reason}", file=sys.stderr)
        errors.append(oid)
        return oid, prev.get(oid, {"phasen": {}})

    with ThreadPoolExecutor(max_workers=DETAIL_WORKERS) as pool:
        for i, (oid, det) in enumerate(pool.map(load_detail, sorted(offers)), 1):
            offers[oid]["detail"] = det
            if i % 400 == 0:
                print(f"  {i}/{len(offers)} ({time.time() - t0:.0f} s)")
    if len(errors) > max_errors:
        sys.exit(f"Über {max_errors} Detailseiten fehlerhaft – rv-fit.de gestört oder "
                 "Seitenstruktur geändert? Abbruch, alte Daten bleiben.")
    if errors:
        print(f"  {len(errors)} Detailseiten fehlgeschlagen – vorige Details übernommen")

    states = load_states()
    plz_ranges = json.loads(PLZ_PATH.read_text())["ranges"]

    out = []
    for oid, o in sorted(offers.items(), key=lambda kv: (kv[1]["name"], kv[0])):
        det = o["detail"]
        state = state_of_plz(plz_ranges, o["plz"])
        if not state and o["lat"] and o["lon"]:
            state = state_of(states, float(o["lat"]), float(o["lon"]))
        item = {
            "id": oid,
            "name": o["name"],
            "strasse": o["strasse"],
            "plz": o["plz"],
            "ort": o["ort"],
            "bundesland": state,
            "region": STATE_TO_REGION.get(state, "bundesland"),
            "lat": round(float(o["lat"]), 6) if o["lat"] else None,
            "lon": round(float(o["lon"]), 6) if o["lon"] else None,
            "phasen": sorted(o["phasen"]),
            "arten": sorted(o["arten"]),
            "plaetze": o["plaetze"],
            "details": det.get("phasen", {}),
            # die Termine gelten für die Startphase
            "termine": det.get("termine", []) if "start" in o["phasen"] else [],
            "ausgebucht": det.get("ausgebucht", []) if "start" in o["phasen"] else [],
        }
        for k in ("tel", "mail", "web"):
            if det.get(k) or (k == "tel" and o.get("tel")):
                item[k] = det.get(k) or o["tel"]
        out.append(item)

    # erst vollständig schreiben, dann ersetzen (Workflow hat ein Zeitlimit)
    tmp = OUTPUT_PATH.with_suffix(".tmp")
    tmp.write_text(json.dumps({
        "generated": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "source": f"{BASE}/DE/trainingsorte/trainingsorte_facetten_node",
        "offers": out,
    }, ensure_ascii=False, separators=(",", ":")))
    tmp.replace(OUTPUT_PATH)
    print(f"{len(out)} RV-Fit-Angebote → {OUTPUT_PATH.relative_to(ROOT)} ({time.time() - t0:.0f} s)")


if __name__ == "__main__":
    main()
