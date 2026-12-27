/* RV Fit – Trainingsorte der Deutschen Rentenversicherung (www.rv-fit.de)
   Eigene Datenquelle (data/rvfit.json), per Schalter zuschaltbar, eigene
   Filter (Art, Phase, freie Plätze) und eigene Farbe in Karte und Liste.
   Die allgemeinen Filter (Suche, Region, Land, Dauer, Kartenausschnitt,
   Ort, Merkliste) gelten auch für RV Fit. */
"use strict";

let RV = null;              // { generated, offers: [...] }
let rvLoading = null;       // Promise während des Ladens
let rvBase = [];            // Basis der Entdecken-Ansicht (ohne Auswahl + Merkliste)
let rvFiltered = [];        // aktuell gefilterte RV-Fit-Angebote
let rvCluster = null;       // eigener Cluster-Layer (eigene Farbe)
let rvLegend = null;
let rvFrom = "";            // ab diesem Datum zählen Termine (heute bzw. „Von"-Filter)

const RV_ART = {
  ambulant: "Ambulant",
  ganztaegig: "Ganztägig ambulant",
  stationaer: "Stationär",
  online: "Online",
};
const RV_ART_ICON = { ambulant: "🏃", ganztaegig: "☀️", stationaer: "🛏️", online: "💻" };
const RV_ART_COLOR = { ambulant: "#0a8a6a", ganztaegig: "#0e7490", stationaer: "#4d7c0f", online: "#6b5bd6" };
const RV_PHASE = { start: "Startphase", training: "Trainingsphase", auffrischung: "Auffrischung" };

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const rvId = (o) => `rv|${o.id}`;
// mit Koordinaten, weil es viele Ortsnamen mehrfach gibt (Erbach, Landau, …)
const rvPlaceKey = (o) => `${o.ort}|Deutschland@${o.lat},${o.lon}`;
const rvGeoKey = (o) => `rv:${o.lat},${o.lon}`;
const rvLink = (o) => `https://www.rv-fit.de/SiteGlobals/Functions/Angebot/Angebot?angebotId=${encodeURIComponent(o.id)}`;
// Datenquelle: "bu" = nur Bildungsurlaub, "all" = beides, "rv" = nur RV Fit
const rvSource = () => $("#f-src .active")?.dataset.value || "bu";
const rvIsOn = () => rvSource() !== "bu";
function rvSetSource(v) {
  for (const b of document.querySelectorAll("#f-src button")) {
    const on = b.dataset.value === v;
    b.classList.toggle("active", on);
    b.setAttribute("aria-checked", on);
  }
}
// ohne Angabe gilt ein Angebot nicht als frei
const rvHasPlaces = (o) => !!o.plaetze && !/keine/i.test(o.plaetze);

// Kontaktdaten aus der Quelle: Webadresse nur mit http(s) (fehlendes Schema
// ergänzen), E-Mail die erste gültige Adresse (manche tragen nur „." ein)
function rvCleanWeb(url) {
  const u = (url || "").trim();
  if (/^https?:\/\//i.test(u)) return u;
  return /^[\w-]+(\.[\w-]+)+(\/|:\d|$)/.test(u) ? `https://${u}` : "";
}
const rvCleanMail = (m) => (m || "").match(/[^\s@,;/]+@[^\s@,;/]+\.[^\s@,;/.]{2,}/)?.[0] || "";

async function rvEnsureLoaded() {
  if (RV) return RV;
  // Zeitlimit, damit ein hängender Abruf als Fehler gemeldet wird
  rvLoading ??= fetch("data/rvfit.json", { signal: AbortSignal.timeout?.(45000) })
    .then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); })
    .then((data) => {
      RV = data;
      for (const o of RV.offers) {
        o.isRv = true;
        o.web = rvCleanWeb(o.web);
        o.mail = rvCleanMail(o.mail);
        // Detailseiten beschreiben immer alle Phasen – nur zählen, was angeboten wird
        o.startTage = o.phasen.includes("start") && o.details?.start?.einheit === "Tage" ? o.details.start.dauer : null;
      }
      $("#rv-date").textContent = `(Stand: ${fmtDate(RV.generated.slice(0, 10))})`;
      return RV;
    })
    .catch((err) => { rvLoading = null; throw err; }); // nächster Klick versucht es neu
  return rvLoading;
}

function rvInitMap() {
  rvCluster = L.markerClusterGroup({
    showCoverageOnHover: false,
    maxClusterRadius: 40,
    iconCreateFunction: (c) => L.divIcon({
      html: `<div><span>${c.getChildCount()}</span></div>`,
      className: "marker-cluster rv-cluster",
      iconSize: L.point(40, 40),
    }),
  });
  map.addLayer(rvCluster);

  rvLegend = L.control({ position: "bottomleft" });
  rvLegend.onAdd = () => {
    const div = L.DomUtil.create("div", "map-legend");
    div.innerHTML = `<span><i class="lg lg--bu"></i>Bildungsurlaub</span><span><i class="lg lg--rv"></i>RV Fit</span>`;
    return div;
  };
}

/* ---------- Filter ---------- */

function rvGetState() {
  return {
    on: rvIsOn(),
    arten: [...document.querySelectorAll("#f-rv-art .chip.active")].map((c) => c.dataset.value),
    phase: $("#f-rv-phase").value,
    frei: $("#f-rv-frei").checked,
    only: rvSource() === "rv",
  };
}

function rvMatches(o, s, r, bounds) {
  if (placeFilter && !placeMatches(o.ort, "Deutschland", [o.lat, o.lon])) return false;
  if (s.region && o.region !== s.region) return false;
  if (s.land && s.land !== "Deutschland") return false;
  if (s.org && !r.only) return false; // Veranstalter-Filter bezieht sich auf Bildungsurlaub
  // Zeitraum: nur für Angebote mit festen Terminen; bei „nur RV Fit" sind die
  // Datumsfelder ausgeblendet und gelten deshalb nicht
  if (!r.only && (o.termine || []).some((d) => d >= todayISO())
      && !o.termine.some((d) => d >= rvFrom && (!s.bis || d <= s.bis))) return false;
  if (s.tmin != null) {
    if (o.startTage == null || o.startTage < s.tmin || o.startTage > s.tmax) return false;
  }
  if (r.arten.length && !r.arten.some((a) => o.arten.includes(a))) return false;
  if (r.phase && !o.phasen.includes(r.phase)) return false;
  if (r.frei && !rvHasPlaces(o)) return false;
  if (s.bbox && (o.lat == null || !bounds.contains([o.lat, o.lon]))) return false;
  if (s.text) {
    const hay = `rv fit ${o.name} ${o.ort} ${o.plz} ${o.strasse} ${o.bundesland} ${o.arten.map((a) => RV_ART[a]).join(" ")}`.toLowerCase();
    for (const word of s.text.split(/\s+/)) if (!hay.includes(word)) return false;
  }
  return true;
}

// Auswahl aus der Entdecken-Ansicht: {type:"rv", art?, land?, label}
function rvSelMatch(o) {
  if (!sel) return true;
  if (sel.type !== "rv") return false; // Bildungsurlaub-Thema gewählt
  return (!sel.art || o.arten.includes(sel.art)) && (!sel.land || (o.bundesland || "Sonstige") === sel.land);
}

function rvMakeSel(art, land) {
  return { type: "rv", art, land, label: ["RV Fit", RV_ART[art], land].filter(Boolean).join(" · ") };
}

// Auswahl verwerfen, die zur gewählten Quelle nicht passt
function rvDropForeignSel() {
  const src = rvSource();
  if (!sel || src === "all" || (src === "rv") === (sel.type === "rv")) return;
  sel = null;
  $("#f-cat").value = "";
}

/* Themenbaum für Entdecken: Durchführungsart -> Bundesland.
   kind = Ebene der Durchführungsarten ("group" bei nur RV Fit, sonst "cat"
   unterhalb der Gruppe „RV Fit"). */
function rvTreeNodes(kind) {
  const kidKind = kind === "group" ? "cat" : "bucket";
  const bySize = (a, b) => b.events.length - a.events.length;
  return Object.keys(RV_ART).map((art) => {
    const evs = rvBase.filter((o) => o.arten.includes(art));
    const lands = {};
    // Online-Angebote sind ortsunabhängig -> nicht nach Bundesland aufteilen
    if (art !== "online") for (const o of evs) (lands[o.bundesland || "Sonstige"] ??= []).push(o);
    const base = { gid: "rv", color: RV_ART_COLOR[art] };
    return {
      ...base, id: `rv:${art}`, kind, icon: RV_ART_ICON[art], name: RV_ART[art], events: evs,
      sel: rvMakeSel(art),
      children: Object.entries(lands).map(([land, levs]) => ({
        ...base, id: `rv:${art}:${land}`, kind: kidKind, icon: RV_ART_ICON[art], name: land,
        events: levs, sel: rvMakeSel(art, land),
      })).sort(bySize),
    };
  }).filter((n) => n.events.length).sort(bySize);
}

function rvTreeGroup() {
  return {
    id: "rv", kind: "group", gid: "rv", icon: "💚", color: "#0a8a6a", name: "RV Fit",
    events: rvBase, sel: rvMakeSel(), children: rvTreeNodes("cat"),
  };
}

function rvApply(s, bounds) {
  const r = rvGetState();
  const today = todayISO();
  rvFrom = !r.only && s.von > today ? s.von : today;
  document.body.classList.toggle("rv-on", r.on);
  document.body.classList.toggle("rv-only", r.only);
  $("#rv-src").hidden = !r.on;
  rvBase = r.on && RV ? RV.offers.filter((o) => rvMatches(o, s, r, bounds)) : [];
  rvFiltered = rvBase.filter((o) => rvSelMatch(o) && (!onlyFavs || FAVS.has(rvId(o))));
  if (rvLegend) {
    if (r.on) rvLegend.addTo(map); else rvLegend.remove();
  }
  return r;
}

const rvNextDates = (o) => (o.termine || []).filter((d) => d >= rvFrom);
const rvHasDate = (o) => rvNextDates(o).length > 0;

// Angebote ohne Termin gleichmäßig zwischen die Veranstaltungen verteilen –
// sonst stünden sie bei „Datum" alle vor oder alle hinter dem Bildungsurlaub
function rvInterleave(dated, undated) {
  if (!dated.length || !undated.length) return dated.concat(undated);
  const out = [];
  let j = 0;
  dated.forEach((e, i) => {
    out.push(e);
    const until = Math.floor(((i + 1) * undated.length) / dated.length);
    while (j < until) out.push(undated[j++]);
  });
  return out;
}

// Sortierschlüssel passend zu den Sortierungen der Liste.
// Angebote ohne festen Termin (die meisten) kommen hinter denen mit Termin;
// bei „Beides" verteilt rvInterleave sie über die Liste.
function rvDateKey(o) {
  const next = rvNextDates(o)[0];
  return next ? `0${next}` : "2";
}

function rvSyncURL(p) {
  const r = rvGetState();
  if (!r.on) return;
  p.set("src", rvSource());
  if (r.arten.length) p.set("rvart", r.arten.join(","));
  if (r.phase) p.set("rvphase", r.phase);
  if (r.frei) p.set("rvfrei", "1");
  if (sel?.type === "rv") p.set("rvsel", [sel.art, sel.land].filter(Boolean).join(":"));
}

function rvRestoreFromURL(p) {
  const src = p.get("src") || "bu";
  rvSetSource(["bu", "all", "rv"].includes(src) ? src : "bu");
  const arten = (p.get("rvart") || "").split(",");
  for (const c of document.querySelectorAll("#f-rv-art .chip")) {
    c.classList.toggle("active", arten.includes(c.dataset.value));
  }
  $("#f-rv-phase").value = p.get("rvphase") || "";
  $("#f-rv-frei").checked = p.get("rvfrei") === "1";
}

function rvReset() {
  document.querySelectorAll("#f-rv-art .chip").forEach((c) => c.classList.remove("active"));
  $("#f-rv-phase").value = "";
  $("#f-rv-frei").checked = false;
}

function rvLoadFailed(err) {
  if (!rvIsOn()) return; // inzwischen abgewählt oder schon gemeldet
  rvSetSource("bu");
  rvDropForeignSel();
  alert(`RV-Fit-Daten konnten nicht geladen werden: ${err}`);
}

async function rvLoad() {
  document.body.classList.add("rv-loading");
  try { await rvEnsureLoaded(); } catch (err) { rvLoadFailed(err); }
  document.body.classList.remove("rv-loading");
}

async function rvChangeSource(src) {
  rvSetSource(src);
  if (rvIsOn()) await rvLoad();
  // Auswahl, Panel und Drill-Pfad gehören zum Themenbaum der alten Quelle
  rvDropForeignSel();
  hidePanel();
  vizPath = [];
  applyFilters();
}

// Merkliste: enthält sie Einträge der ausgeblendeten Quelle, beide zeigen
function rvSourceForFavs() {
  const src = rvSource();
  const hidden = [...FAVS].some((id) => id.startsWith("rv|") ? src === "bu" : src === "rv");
  return hidden ? "all" : src;
}

// Erste Nummer aus Angaben wie "07231 / 13983 59", "0671 93-2226 / -2227"
// oder "0711 / 49098-117 o. 0711 / 49098-217"; null, wenn keine enthalten ist
function rvDialNumber(tel) {
  let s = tel.split(/[,;]|\/\/|\boder\b|\bo\.|\bund\b|\bfax\b/i)[0].replace(/\(0\)/g, "");
  // Schrägstrich trennt Vorwahl und Nummer – oder eine zweite Nummer/Durchwahl,
  // wenn davor schon eine vollständige Nummer steht
  const slash = s.indexOf("/");
  if (slash > 0) {
    const before = s.slice(0, slash).replace(/[^\d+]/g, "").replace(/^(\+|00)49/, "0");
    if (before.length >= 7) s = s.slice(0, slash);
  }
  const num = s.replace(/[^\d+]/g, "");
  return num.length >= 6 ? num : null;
}

function rvTelHTML(tel) {
  const num = rvDialNumber(tel);
  return num ? `<a href="tel:${esc(num)}">${esc(tel)}</a>` : /\d/.test(tel) ? esc(tel) : "";
}

function rvBindEvents() {
  for (const btn of document.querySelectorAll("#f-src button")) btn.addEventListener("click", () => {
    favPrevSource = null; // bewusst gewählt – nach der Merkliste nicht zurückstellen
    if (!btn.classList.contains("active")) rvChangeSource(btn.dataset.value);
  });
  for (const chip of document.querySelectorAll("#f-rv-art .chip")) {
    chip.addEventListener("click", () => { chip.classList.toggle("active"); applyFilters(); });
  }
  for (const id of ["#f-rv-phase", "#f-rv-frei"]) {
    $(id).addEventListener("change", applyFilters);
  }
}

/* ---------- Liste ---------- */

function rvPhaseBadge(o, key) {
  const d = o.details?.[key] || {};
  const parts = [];
  const ONE = { Tage: "Tag", Wochen: "Woche", Monate: "Monat" };
  if (d.dauer) parts.push(`${d.dauer} ${d.dauer === 1 ? ONE[d.einheit] || d.einheit : d.einheit}`);
  if (d.einheiten) parts.push(d.einheiten);
  return `<span class="badge badge--rvphase">${RV_PHASE[key]}${parts.length ? " · " + esc(parts.join(" · ")) : ""}</span>`;
}

// Termin-Badge; „laufend buchbar" nur, wenn der Anbieter gar keine Termine nennt
function rvDateBadge(o) {
  const next = rvNextDates(o).slice(0, 4);
  if (next.length) return `<span class="badge badge--datum">📅 ${next.map(fmtDate).join(", ")}</span>`;
  const full = o.ausgebucht || [];
  if (full.some((d) => d >= todayISO())) {
    return `<span class="badge badge--plaetze badge--plaetze-none" title="Alle veröffentlichten Termine sind belegt – Warteliste oder neue Termine beim Anbieter erfragen">📅 Termine ausgebucht</span>`;
  }
  if (full.length || o.termine?.length) {
    return `<span class="badge badge--rvlaufend" title="Die veröffentlichten Termine sind vorbei – neue Termine beim Anbieter erfragen">📅 neue Termine erfragen</span>`;
  }
  return `<span class="badge badge--rvlaufend" title="Keine festen Termine veröffentlicht – Termine direkt beim Anbieter erfragen">🔄 laufend buchbar</span>`;
}

function rvCardHTML(o) {
  const id = rvId(o);
  const faved = FAVS.has(id);
  const hints = Object.entries(o.details || {})
    .filter(([, d]) => d.hinweis)
    .map(([k, d]) => `<p><strong>${RV_PHASE[k] || esc(k)}:</strong><br>${esc(d.hinweis).replace(/\n/g, "<br>")}</p>`)
    .join("");
  const links = [
    o.web ? `<a href="${esc(o.web)}" target="_blank" rel="noopener">Website</a>` : "",
    o.mail ? `<a href="mailto:${esc(o.mail)}">E-Mail</a>` : "",
    o.tel ? rvTelHTML(o.tel) : "",
    `<a href="${rvLink(o)}" target="_blank" rel="noopener" class="awv-link" title="Angebot auf rv-fit.de öffnen">rv-fit.de ↗</a>`,
  ].filter(Boolean).join(" ");
  const freeCls = rvHasPlaces(o) ? (/1\s*-\s*3/.test(o.plaetze) ? "few" : "ok") : "none";
  return `<article class="card card--rv" data-idx="rv-${esc(o.id)}" data-place="${esc(rvGeoKey(o))}">
    <div class="card-head">
      <span class="rv-tag" title="RV Fit – Präventionsprogramm der Deutschen Rentenversicherung">RV Fit</span>
      <h3>${esc(o.name)}</h3>
      <button class="fav-btn ${faved ? "on" : ""}" data-fav="${esc(id)}" title="Zur Merkliste hinzufügen" aria-label="Merken">${faved ? "★" : "☆"}</button>
    </div>
    <div class="meta">
      <button class="badge badge--ort badge--rvort place-filter" data-place="${esc(rvPlaceKey(o))}" title="Nur Angebote an diesem Ort zeigen">📍 ${esc(o.ort)}${o.bundesland ? ", " + esc(o.bundesland) : ""}</button>
      ${o.arten.map((a) => `<span class="badge badge--rvart">${RV_ART_ICON[a] || ""} ${RV_ART[a] || esc(a)}</span>`).join("")}
      ${o.phasen.map((p) => rvPhaseBadge(o, p)).join("")}
      ${o.plaetze ? `<span class="badge badge--plaetze badge--plaetze-${freeCls}">${esc(o.plaetze)}</span>` : ""}
      ${rvDateBadge(o)}
    </div>
    ${hints ? `<details class="rv-hints"><summary>Hinweise des Anbieters</summary>${hints}</details>` : ""}
    <div class="org">
      <div>${esc(o.strasse)}, ${esc(o.plz)} ${esc(o.ort)}<br>${links}</div>
      <span class="kz" title="Angebots-ID auf rv-fit.de">#${esc(o.id)}</span>
    </div>
  </article>`;
}

/* ---------- Zufall ---------- */

function rvSwipeHTML(o) {
  return `
    <div class="sw-badges">
      <span class="rv-tag">RV Fit</span>
      <span class="badge badge--rvort">📍 ${esc(o.ort)}${o.bundesland ? ", " + esc(o.bundesland) : ""}</span>
      ${o.arten.map((a) => `<span class="badge badge--rvart">${RV_ART_ICON[a] || ""} ${RV_ART[a] || esc(a)}</span>`).join("")}
      ${o.phasen.map((p) => rvPhaseBadge(o, p)).join("")}
      ${o.plaetze ? `<span class="badge">${esc(o.plaetze)}</span>` : ""}
    </div>
    <h2>${esc(o.name)}</h2>
    <div class="sw-org">${esc(o.strasse)}, ${esc(o.plz)} ${esc(o.ort)}</div>
    <div class="sw-links">
      ${o.web ? `<a href="${esc(o.web)}" target="_blank" rel="noopener">Website</a>` : ""}
      ${o.mail ? `<a href="mailto:${esc(o.mail)}">E-Mail</a>` : ""}
      <a href="${rvLink(o)}" target="_blank" rel="noopener">rv-fit.de ↗</a>
    </div>`;
}

/* ---------- Karte ---------- */

function rvRenderMarkers() {
  rvCluster.clearLayers();
  const byGeo = new Map();
  for (const o of rvFiltered) {
    if (o.lat == null) continue;
    const key = rvGeoKey(o);
    if (!byGeo.has(key)) byGeo.set(key, []);
    byGeo.get(key).push(o);
  }
  for (const [key, offers] of byGeo) {
    const online = offers.every((o) => o.arten.length === 1 && o.arten[0] === "online");
    const marker = L.marker([offers[0].lat, offers[0].lon], {
      title: `RV Fit: ${offers[0].name}`,
      icon: L.divIcon({
        className: `rv-marker${online ? " rv-marker--online" : ""}`,
        html: `<span>${offers.length > 1 ? offers.length : ""}</span>`,
        iconSize: [24, 24],
        iconAnchor: [12, 12],
        popupAnchor: [0, -10],
      }),
    });
    marker.bindPopup(() => rvPopupHTML(offers), { maxWidth: 320 });
    marker.__cluster = rvCluster;
    markersByPlace[key] = marker;
    rvCluster.addLayer(marker);
  }
}

function rvPopupHTML(offers) {
  const o0 = offers[0];
  const head = `<div class="popup-place popup-place--rv">💚 RV Fit · ${esc(o0.name)}</div>
    <div class="pmeta">${esc(o0.strasse)}, ${esc(o0.plz)} ${esc(o0.ort)}</div>`;
  const items = offers.map((o) => `
    <div class="popup-event">
      <a href="#" data-goto="rv-${esc(o.id)}">${o.arten.map((a) => RV_ART[a]).join(" / ")} – ${o.phasen.map((p) => RV_PHASE[p]).join(" + ")}</a>
      <div class="pmeta">${esc(o.plaetze)}${o.startTage ? ` · Start ${o.startTage} Tage` : ""}</div>
    </div>`).join("");
  return head + items;
}
