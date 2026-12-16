/* RV Fit – Trainingsorte der Deutschen Rentenversicherung (www.rv-fit.de)
   Eigene Datenquelle (data/rvfit.json), per Schalter zuschaltbar, eigene
   Filter (Art, Phase, freie Plätze) und eigene Farbe in Karte und Liste.
   Die allgemeinen Filter (Suche, Region, Land, Dauer, Kartenausschnitt,
   Ort, Merkliste) gelten auch für RV Fit. */
"use strict";

let RV = null;              // { generated, offers: [...] }
let rvLoading = null;       // Promise während des Ladens
let rvFiltered = [];        // aktuell gefilterte RV-Fit-Angebote
let rvCluster = null;       // eigener Cluster-Layer (eigene Farbe)
let rvLegend = null;

const RV_ART = {
  ambulant: "Ambulant",
  ganztaegig: "Ganztägig ambulant",
  stationaer: "Stationär",
  online: "Online",
};
const RV_ART_ICON = { ambulant: "🏃", ganztaegig: "☀️", stationaer: "🛏️", online: "💻" };
const RV_PHASE = { start: "Startphase", training: "Trainingsphase", auffrischung: "Auffrischung" };

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const rvId = (o) => `rv|${o.id}`;
const rvPlaceKey = (o) => `${o.ort}|Deutschland`;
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
const rvHasPlaces = (o) => !/keine/i.test(o.plaetze || "");

async function rvEnsureLoaded() {
  if (RV) return RV;
  rvLoading ??= fetch("data/rvfit.json")
    .then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); })
    .then((data) => {
      RV = data;
      for (const o of RV.offers) {
        o.isRv = true;
        o.startTage = o.details?.start?.einheit === "Tage" ? o.details.start.dauer : null;
      }
      $("#rv-date").textContent = `(Stand: ${fmtDate(RV.generated.slice(0, 10))})`;
      return RV;
    });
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
  if (placeFilter && rvPlaceKey(o) !== placeFilter) return false;
  if (s.region && o.region !== s.region) return false;
  if (s.land && s.land !== "Deutschland") return false;
  if (s.org) return false; // Veranstalter-Filter bezieht sich auf Bildungsurlaub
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
  if (onlyFavs && !FAVS.has(rvId(o))) return false;
  return true;
}

function rvApply(s, bounds) {
  const r = rvGetState();
  document.body.classList.toggle("rv-on", r.on);
  document.body.classList.toggle("rv-only", r.only);
  $("#rv-src").hidden = !r.on;
  rvFiltered = r.on && RV ? RV.offers.filter((o) => rvMatches(o, s, r, bounds)) : [];
  if (rvLegend) {
    if (r.on) rvLegend.addTo(map); else rvLegend.remove();
  }
  return r;
}

// Sortierschlüssel passend zu den Sortierungen der Liste.
// RV Fit hat (meist) keine festen Termine: laufend buchbar → wie „heute".
function rvDateKey(o, today) {
  const next = (o.termine || []).find((d) => d >= today);
  return `0${next || today}`;
}

function rvSyncURL(p) {
  const r = rvGetState();
  if (!r.on) return;
  p.set("src", rvSource());
  if (r.arten.length) p.set("rvart", r.arten.join(","));
  if (r.phase) p.set("rvphase", r.phase);
  if (r.frei) p.set("rvfrei", "1");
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

function rvBindEvents() {
  for (const btn of document.querySelectorAll("#f-src button")) btn.addEventListener("click", async () => {
    if (btn.classList.contains("active")) return;
    rvSetSource(btn.dataset.value);
    if (rvIsOn()) {
      document.body.classList.add("rv-loading");
      try { await rvEnsureLoaded(); }
      catch (err) {
        alert(`RV-Fit-Daten konnten nicht geladen werden: ${err}`);
        rvSetSource("bu");
      }
      document.body.classList.remove("rv-loading");
      // Entdecken/Zufall zeigen nur Bildungsurlaub → zur Karte wechseln
      if (rvIsOn() && ["mm", "swipe"].includes(document.body.dataset.view)) switchView("map");
    }
    applyFilters();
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

function rvCardHTML(o) {
  const id = rvId(o);
  const faved = FAVS.has(id);
  const today = todayISO();
  const next = (o.termine || []).filter((d) => d >= today).slice(0, 4);
  const hints = Object.entries(o.details || {})
    .filter(([, d]) => d.hinweis)
    .map(([k, d]) => `<p><strong>${RV_PHASE[k] || esc(k)}:</strong><br>${esc(d.hinweis).replace(/\n/g, "<br>")}</p>`)
    .join("");
  const links = [
    o.web ? `<a href="${esc(o.web)}" target="_blank" rel="noopener">Website</a>` : "",
    o.mail ? `<a href="mailto:${esc(o.mail)}">E-Mail</a>` : "",
    o.tel ? `<a href="tel:${esc(o.tel.split("/")[0].replace(/[^\d+]/g, ""))}">${esc(o.tel)}</a>` : "",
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
      ${next.length ? `<span class="badge badge--datum">📅 ${next.map(fmtDate).join(", ")}</span>` : `<span class="badge badge--rvlaufend" title="Keine festen Termine veröffentlicht – Termine direkt beim Anbieter erfragen">🔄 laufend buchbar</span>`}
    </div>
    ${hints ? `<details class="rv-hints"><summary>Hinweise des Anbieters</summary>${hints}</details>` : ""}
    <div class="org">
      <div>${esc(o.strasse)}, ${esc(o.plz)} ${esc(o.ort)}<br>${links}</div>
      <span class="kz" title="Angebots-ID auf rv-fit.de">#${esc(o.id)}</span>
    </div>
  </article>`;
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
