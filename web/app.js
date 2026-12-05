"use strict";
/* Map24 client.
   Coordinates: stud x/y as in the 24data API (-y is north). Leaflet lat = -y, lng = x. */

// Leaflet rounds every projected point to a whole pixel, which turns trails into jagged staircases.
// Project lines with sub-pixel precision instead so curves stay smooth at any zoom.
L.Polyline.include({
  _projectLatlngs(latlngs, result, projectedBounds) {
    const flat = latlngs[0] instanceof L.LatLng;
    if (flat) {
      const ring = [], origin = this._map.getPixelOrigin();
      for (let i = 0; i < latlngs.length; i++) {
        ring[i] = this._map.project(latlngs[i])._subtract(origin);
        projectedBounds.extend(ring[i]);
      }
      result.push(ring);
    } else for (let i = 0; i < latlngs.length; i++) this._projectLatlngs(latlngs[i], result, projectedBounds);
  },
});

// Keep fractional marker positions; Leaflet's default update rounds them to whole screen pixels.
L.Marker.include({
  update() {
    if (this._icon && this._map) this._setPos(this._map.project(this._latlng)._subtract(this._map.getPixelOrigin()));
    return this;
  },
});

// ---------- helpers ----------
const $ = (id) => document.getElementById(id);
const uiIcon = (name) => `<svg class="icon" aria-hidden="true"><use href="#icon-${name}"></use></svg>`;
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const LS = {
  // Saved under "map24."; settings saved before the rename (as "atc24.") are still read, so nothing is lost, and move over the next time they are saved.
  get(k, d) { try { const v = localStorage.getItem("map24." + k) ?? localStorage.getItem("atc24." + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem("map24." + k, JSON.stringify(v)); } catch { /* storage unavailable */ } },
};
const STUDS_PER_NM = 3307.14286;
const GAME_KT_TO_STUDS_S = 0.5442765;
const MIN_ZOOM = -14, MAX_PAD = 8; // how far the view may zoom out, and how far past the map edge it may roam (map-widths / 2)
const TRAIL_CAP = 6000;           // safety cap for "full trail from takeoff" (about 8 h at one point per 5 s)
const realKt = (k) => k * 0.592172785;
const ll = (p) => [-p.y, p.x];
const isNum = (v) => typeof v === "number" && isFinite(v);
const up = (s) => String(s || "").trim().toUpperCase();
const dNM = (a, b) => Math.hypot(a.x - b.x, a.y - b.y) / STUDS_PER_NM;
const brg = (a, b) => (Math.atan2(b.x - a.x, -(b.y - a.y)) * 180 / Math.PI + 360) % 360; // north = -y
const pad3 = (n) => String(Math.round(n) % 360 || 360).padStart(3, "0");
const gsOf = (a) => a.groundSpeed ?? a.speed ?? 0; // game knots
const fmtDur = (s) => {
  s = Math.max(0, Math.round(s));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h ? `${h}h ${String(m).padStart(2, "0")}m` : m ? `${m}m ${String(s % 60).padStart(2, "0")}s` : `${s}s`;
};
const fmtZ = (ms) => new Date(ms).toISOString().slice(11, 16) + "Z";
const fmtZs = (ms) => new Date(ms).toISOString().slice(11, 19) + "Z";

// ---------- loading screen ----------
// #boot (index.html) covers the page until the map is drawn and the first live snapshot has arrived, so the empty panels are never seen.
// init() reports each step with bootStage(message, percent); bootDone() fades the screen out. The bar only moves forward, and a timer
// closes the screen after 12 s whatever happens (a slow or unreachable feed must not leave it stuck; the connection badge says what is wrong).
const BOOT_MIN_MS = 2200; // shortest time the loading screen stays up (the radar turns once every 2.8 s)
const BOOT = { el: document.getElementById("boot"), pct: 0, done: false, t0: performance.now() };
function bootStage(msg, pct) {
  if (BOOT.done || !BOOT.el) return;
  BOOT.pct = Math.max(BOOT.pct, pct);
  const bar = document.getElementById("bootBar"), txt = document.getElementById("bootMsg");
  if (bar) bar.style.width = BOOT.pct + "%";
  if (txt && msg) txt.textContent = msg;
}
function bootDone() {
  if (BOOT.done || !BOOT.el) return;
  bootStage("Ready", 100);
  BOOT.done = true;
  const el = BOOT.el;
  const wait = Math.max(350, BOOT_MIN_MS - (performance.now() - BOOT.t0)); // at least 350 ms for the bar to reach 100%, and long enough overall that a fast feed doesn't make the screen flash by unseen
  setTimeout(() => { el.classList.add("done"); setTimeout(() => el.remove(), 900); }, wait);
}
setTimeout(bootDone, 12000);

// ---------- settings ----------
const DEFAULTS = { me: "", follow: true, theme: "dark", accent: "blue", airspace: true, airspaceOpacity: 60, units: "av", labels: "full", callsign: "short", vec: "all", turnVec: true, trails: true, trailLen: 36, radius: 1, proxNm: 1, proxFt: 1000, watch: "", burn: 0, reserve: 45, cruise: 250 }; // trailLen: points kept for unselected flights, 36 x 5 s = 3 min; turnVec: speed vectors curve when the aircraft turns; airspace*: show assets/airspace.svg over the map and its opacity
Object.assign(DEFAULTS, { iconSize: 1, labelSize: 1, ground: true, tagKeep: true, fixes: true, fixTextSize: 10, fixColor: "#4cc2ff" }); // iconSize / labelSize: multipliers for plane icons and tags; fixes: show navigation fixes; fixTextSize: small base fix-label size in px
const st = {};
for (const k of Object.keys(DEFAULTS)) st[k] = LS.get(k, DEFAULTS[k]);
const save = (k, v) => { st[k] = v; LS.set(k, v); };

const U = {
  alt: (ft) => (st.units === "met" ? `${Math.round(ft * 0.3048).toLocaleString("en")} m` : `${Math.round(ft).toLocaleString("en")} ft`),
  spd: (kt) => (st.units === "met" ? `${Math.round(kt * 1.852)} km/h` : `${Math.round(kt)} kt`),
  dist: (nm) => (st.units === "met" ? `${(nm * 1.852).toFixed(1)} km` : `${nm.toFixed(1)} NM`),
};

const STOPS = [[0, [76, 217, 100]], [1250, [190, 230, 60]], [2500, [255, 214, 10]], [5000, [255, 149, 0]], [7500, [255, 59, 150]], [10000, [130, 110, 255]]];
const rgb = (c) => `rgb(${c[0]},${c[1]},${c[2]})`;
function altColor(ft) {
  if (ft <= STOPS[0][0]) return rgb(STOPS[0][1]);
  for (let i = 1; i < STOPS.length; i++) {
    if (ft <= STOPS[i][0]) {
      const [a0, c0] = STOPS[i - 1], [a1, c1] = STOPS[i], t = (ft - a0) / (a1 - a0);
      return rgb(c0.map((v, j) => Math.round(v + (c1[j] - v) * t)));
    }
  }
  return rgb(STOPS[STOPS.length - 1][1]);
}

// ---------- airport / waypoint data ----------
let baseAP = {}, baseWP = {}, cfgBounds = null, AP = {}, APINFO = {}, WP = {};
const cal = LS.get("cal", { airports: {}, waypoints: {} });
const okPt = (v) => v && isNum(v.x) && isNum(v.y);
function mergeConfig() {
  AP = {}; APINFO = {}; WP = {};
  for (const src of [baseAP, cal.airports]) for (const [k, v] of Object.entries(src)) {
    const key = k.toUpperCase(), previous = APINFO[key] || {}, merged = { ...previous, ...v };
    if (!v.runways?.length && previous.runways?.length) merged.runways = previous.runways;
    APINFO[key] = merged;
    if (okPt(merged)) AP[key] = merged;
  }
  for (const src of [baseWP, cal.waypoints]) for (const [k, v] of Object.entries(src)) if (okPt(v)) WP[k.toUpperCase()] = v;
}
function stationFrequency(icao, position) {
  const code = up(icao), frequency = APINFO[code]?.stations?.[position];
  if (frequency || position !== "CTR") return frequency;
  return Object.values(APINFO).find((info) => info.stations?.CTR && (info.topDowns || []).some((child) => up(child) === code))?.stations?.CTR;
}
function stationLabel(icao, position) {
  const frequency = stationFrequency(icao, position);
  return `<b>${esc(position)}</b>${frequency ? ` <span class="mute small">${esc(frequency)}</span>` : ""}`;
}
async function loadConfig() {
  try { const j = await (await fetch("airports.json", { cache: "no-store" })).json(); baseAP = j.airports || {}; cfgBounds = j.bounds || null; } catch { /* optional file */ }
  try { const j = await (await fetch("waypoints.json", { cache: "no-store" })).json(); baseWP = j.waypoints || {}; } catch { /* optional file */ }
  mergeConfig();
}
// The x range sets the scale (studs across the image). The y range is always derived from the
// image's own aspect ratio, centred on the configured y range, so the map can never be stretched.
const IMG = { w: 0, h: 0 };
try { localStorage.removeItem("map24.bounds"); localStorage.removeItem("atc24.bounds"); } catch { /* storage unavailable */ } // an image position saved by the old aligner is dropped: the position now comes from airports.json
const rawBounds = () => cfgBounds || { xMin: -30000, xMax: 30000, yMin: -30000, yMax: 30000 };
const getBounds = () => {
  const b = rawBounds();
  if (!IMG.w || !IMG.h) return b;
  const height = (b.xMax - b.xMin) * (IMG.h / IMG.w), cy = (b.yMin + b.yMax) / 2;
  return { xMin: b.xMin, xMax: b.xMax, yMin: Math.round(cy - height / 2), yMax: Math.round(cy + height / 2) };
};
const loadImage = (src) => new Promise((res) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => res(null); i.src = src; });
// The airspace picture keeps its own proportions. Given the map's bounds ([[south, west], [north, east]] in Leaflet lat/lng), it returns the bounds that make the
// airspace exactly as tall as the map, with the width its own shape needs, centred on the map sideways. Until the picture has loaded (AIR.w is 0) it uses the map's bounds.
const AIR = { w: 0, h: 0 };
const fitAirspace = (b) => {
  let [[s, w], [n, e]] = b;
  if (AIR.w && AIR.h) { const cx = (w + e) / 2, half = ((n - s) * (AIR.w / AIR.h)) / 2; w = cx - half; e = cx + half; }
  return [[s, w], [n, e]];
};
// The SVG is parsed once for its geometry and labels, then drawn with a canvas layer so zooms don't repaint SVG text.
async function loadAirspaceSvg() {
  try {
    const doc = new DOMParser().parseFromString(await (await fetch("assets/airspace.svg", { cache: "no-cache" })).text(), "image/svg+xml");
    const el = doc.documentElement;
    if (!el || el.nodeName.toLowerCase() !== "svg" || doc.querySelector("parsererror")) return null;
    const vb = (el.getAttribute("viewBox") || "").split(/[\s,]+/).map(Number);
    const w = vb[2] > 0 ? vb[2] : parseFloat(el.getAttribute("width")), h = vb[3] > 0 ? vb[3] : parseFloat(el.getAttribute("height"));
    if (!(w > 0 && h > 0)) return null;
    AIR.w = w; AIR.h = h;
    return document.importNode(el, true);
  } catch { return null; }
}

// ---------- airspace canvas ----------
// Labels are capped as the map zooms in. Related text is scaled as one group about the nearest boundary point.
// A name and its frequency are drawn at slightly different angles in the file (up to about 2 degrees apart), so texts count as "together" when they are within AIR_GROUP_DEG of each other.
// (A tighter limit left them in separate groups, each shrinking about its own point, so they drifted apart as you zoomed in.)
const AIR_TEXT_MAX_PX = 20, AIR_FONT = 192, AIR_GROUP_DEG = 3;
let airLabels = [], airPaths = [];
function pathSegments(d, out) { // straight segments of a path (the airspace file only uses M m L l H h V v Z z)
  const tok = d.match(/[a-zA-Z]|-?\d*\.?\d+(?:e[-+]?\d+)?/g) || [];
  let i = 0, cmd = "", x = 0, y = 0, sx = 0, sy = 0;
  const num = () => parseFloat(tok[i++]);
  while (i < tok.length) {
    if (/[a-zA-Z]/.test(tok[i])) cmd = tok[i++]; else if (cmd === "M") cmd = "L"; else if (cmd === "m") cmd = "l";
    let nx = x, ny = y;
    switch (cmd) {
      case "M": nx = num(); ny = num(); x = sx = nx; y = sy = ny; continue;
      case "m": nx = x + num(); ny = y + num(); x = sx = nx; y = sy = ny; continue;
      case "L": nx = num(); ny = num(); break;
      case "l": nx = x + num(); ny = y + num(); break;
      case "H": nx = num(); break;
      case "h": nx = x + num(); break;
      case "V": ny = num(); break;
      case "v": ny = y + num(); break;
      case "Z": case "z": nx = sx; ny = sy; break;
      default: return; // curves are not used in this file
    }
    out.push([x, y, nx, ny]); x = nx; y = ny;
  }
}
function nearestOnSegs(segs, px, py) {
  let best = [px, py], bd = Infinity;
  for (const [x1, y1, x2, y2] of segs) {
    const dx = x2 - x1, dy = y2 - y1, l2 = dx * dx + dy * dy;
    const t = l2 ? Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / l2)) : 0;
    const qx = x1 + t * dx, qy = y1 + t * dy, d = (qx - px) ** 2 + (qy - py) ** 2;
    if (d < bd) { bd = d; best = [qx, qy]; }
  }
  return best;
}
function prepareAirspace(svg) {
  airLabels = []; airPaths = [];
  const segs = [];
  svg.querySelectorAll("path").forEach((p) => {
    const style = p.getAttribute("style") || "";
    const sw = /stroke-width\s*:\s*([\d.]+)/.exec(style)?.[1] ?? p.getAttribute("stroke-width"), w = parseFloat(sw);
    if (!(w > 0)) return;
    const path = [];
    pathSegments(p.getAttribute("d") || "", path);
    if (path.length) { airPaths.push({ segments: path, width: w }); segs.push(...path); }
  });
  const items = [];
  svg.querySelectorAll("text").forEach((el) => {
    const transform = el.getAttribute("transform") || "";
    const m = /rotate\(\s*([-+\d.eE]+)/.exec(transform), rot = m ? parseFloat(m[1]) : 0;
    const x = parseFloat(el.getAttribute("x")), y = parseFloat(el.getAttribute("y"));
    if (!isFinite(x) || !isFinite(y)) return;
    const c = Math.cos(rot * Math.PI / 180), s = Math.sin(rot * Math.PI / 180);
    items.push({
      text: el.textContent, rot, ax: x * c - y * s, ay: x * s + y * c,
      size: parseFloat(el.style.fontSize) || AIR_FONT, weight: el.style.fontWeight || "bold",
      family: el.style.fontFamily || "Arial", fill: el.style.fill || "#f3f3f3",
      anchor: el.style.textAnchor || "start",
    });
  });
  // group texts that share an angle and sit next to each other (union-find)
  const parent = items.map((_, i) => i), find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  for (let i = 0; i < items.length; i++) for (let j = i + 1; j < items.length; j++) {
    if (Math.abs(items[i].rot - items[j].rot) < AIR_GROUP_DEG && Math.hypot(items[i].ax - items[j].ax, items[i].ay - items[j].ay) < 1700) parent[find(i)] = find(j);
  }
  const groups = new Map();
  items.forEach((it, i) => { const r = find(i); if (!groups.has(r)) groups.set(r, []); groups.get(r).push(it); });
  for (const its of groups.values()) {
    const cx = its.reduce((a, it) => a + it.ax, 0) / its.length, cy = its.reduce((a, it) => a + it.ay, 0) / its.length;
    const [px, py] = segs.length ? nearestOnSegs(segs, cx, cy) : [cx, cy];
    airLabels.push({ items: its, px, py });
  }
}
const AirspaceCanvas = L.Layer.extend({
  options: { pane: "airspace" },
  initialize(bounds, opacity) {
    this._bounds = L.latLngBounds(bounds);
    this._opacity = opacity;
    this._frame = null;
  },
  onAdd(map_) {
    this._map = map_;
    this._canvas = L.DomUtil.create("canvas", "leaflet-airspace-canvas");
    this._canvas.style.position = "absolute";
    this._canvas.style.pointerEvents = "none";
    this._canvas.style.opacity = this._opacity;
    this.getPane().appendChild(this._canvas);
    map_.on("move zoom resize", this._scheduleRedraw, this);
    this._scheduleRedraw();
  },
  onRemove(map_) {
    map_.off("move zoom resize", this._scheduleRedraw, this);
    if (this._frame !== null) L.Util.cancelAnimFrame(this._frame);
    L.DomUtil.remove(this._canvas);
    this._canvas = this._map = null;
    this._frame = null;
  },
  setBounds(bounds) {
    this._bounds = L.latLngBounds(bounds);
    this.redraw();
    return this;
  },
  setOpacity(opacity) {
    this._opacity = opacity;
    if (this._canvas) this._canvas.style.opacity = opacity;
    return this;
  },
  redraw() {
    this._scheduleRedraw();
    return this;
  },
  _scheduleRedraw() {
    if (this._frame === null) this._frame = L.Util.requestAnimFrame(this._redraw, this);
  },
  _redraw() {
    this._frame = null;
    if (!this._map || !this._canvas) return;
    const map_ = this._map, canvas = this._canvas, size = map_.getSize();
    const ratio = Math.min(2, window.devicePixelRatio || 1);
    const width = Math.round(size.x * ratio), height = Math.round(size.y * ratio);
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width; canvas.height = height;
      canvas.style.width = `${size.x}px`; canvas.style.height = `${size.y}px`;
    }
    const topLeft = map_.containerPointToLayerPoint([0, 0]);
    L.DomUtil.setPosition(canvas, topLeft);
    const ctx = canvas.getContext("2d");
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, width, height);
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);

    const nw = map_.latLngToLayerPoint(this._bounds.getNorthWest()).subtract(topLeft);
    const se = map_.latLngToLayerPoint(this._bounds.getSouthEast()).subtract(topLeft);
    ctx.save();
    ctx.beginPath(); ctx.rect(nw.x, nw.y, se.x - nw.x, se.y - nw.y); ctx.clip();

    const pxPerUnit = ((this._bounds.getEast() - this._bounds.getWest()) * Math.pow(2, map_.getZoom())) / AIR.w;
    const s = Math.min(1, AIR_TEXT_MAX_PX / (AIR_FONT * pxPerUnit));
    const factor = pxPerUnit * s;
    const west = this._bounds.getWest(), north = this._bounds.getNorth();
    const xScale = (this._bounds.getEast() - west) / AIR.w, yScale = (north - this._bounds.getSouth()) / AIR.h;
    const point = (x, y) => map_.latLngToLayerPoint([north - y * yScale, west + x * xScale]).subtract(topLeft);
    for (const path of airPaths) {
      ctx.beginPath();
      for (const [x1, y1, x2, y2] of path.segments) {
        const a = point(x1, y1), b = point(x2, y2);
        ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y);
      }
      ctx.strokeStyle = "#fff"; ctx.lineWidth = path.width * factor; ctx.lineJoin = "bevel"; ctx.stroke();
    }
    for (const group of airLabels) for (const item of group.items) {
      const x = group.px + (item.ax - group.px) * s, y = group.py + (item.ay - group.py) * s;
      const p = point(x, y);
      ctx.save();
      ctx.translate(p.x, p.y); ctx.rotate(item.rot * Math.PI / 180);
      ctx.font = `${item.weight} ${item.size * factor}px ${item.family}`;
      ctx.fillStyle = item.fill; ctx.textAlign = item.anchor; ctx.textBaseline = "alphabetic";
      ctx.fillText(item.text, 0, 0);
      ctx.restore();
    }
    ctx.restore();
  },
});
// tools/make-tiles.mjs (npm run tiles) cuts the map into small tiles and writes assets/tiles/meta.json. When that file exists the map is
// drawn from the tiles (only what is on screen, at the right detail); without it the single image is used, exactly as before.
async function loadTileMeta() {
  try {
    const m = await (await fetch("assets/tiles/meta.json", { cache: "no-cache" })).json();
    const ok = [m.w, m.h, m.tile, m.levels, m.maxLevel].every((v) => Number.isInteger(v) && v > 0) && typeof m.ext === "string";
    return ok && typeof L.TiledMap === "function" ? m : null;
  } catch { return null; } // no tiles (or not JSON): fall back to the single image
}
const rwHeading = (id) => { const n = parseInt(id, 10); return isNaN(n) ? 0 : ((n * 10 - 1 + 360) % 360) + 1; };
const normRw = (r) => (typeof r === "string" ? { id: r.toUpperCase(), heading: rwHeading(r) } : { id: String(r.id).toUpperCase(), heading: isNum(+r.heading) && r.heading !== "" ? +r.heading : rwHeading(r.id) });
// ---------- state ----------
let map, server = "main", es = null, mode = null, pending = null, focus = null, replay = null; // mode: non-null while a map tool (the image aligner) is active, so map clicks do nothing
let mapImage = null, TILES = null; // mapImage: { overlay, tiles }; TILES: tiles/meta.json when the map has been tiled
let selected = null, selectedAp = null, ME = null, atcData = [], atisData = [], atclog = [];
let autoSelectMeOnMatch = false;
const A = new Map(), markers = new Map(), trails = new Map();
const landingTags = new Map(), landingTagIds = new Set();
let liveLayer, trailLayer, landingLayer, vecLayer, routeLayer, apLayer, wpLayer, replayLayer, landingServer = null;
let lastHeavy = 0, meSeen = false;

// ---------- map ----------
function buildMap() {
  const b = getBounds();
  const bounds = [[-b.yMax, b.xMin], [-b.yMin, b.xMax]];
  // SVG renderer (not canvas) keeps trails/lines crisp at every zoom level; maxZoom 6 allows deep zoom-in
  map = L.map("map", { crs: L.CRS.Simple, minZoom: MIN_ZOOM, maxZoom: 6, zoomSnap: 0.25, zoomDelta: 0.5, wheelPxPerZoomLevel: 90, attributionControl: false, preferCanvas: false, zoomAnimation: false, markerZoomAnimation: false, fadeAnimation: false });
  // The map is drawn from tiles when assets/tiles exists (npm run tiles), otherwise from the single image. The full-size image overlay is
  // kept as mapImage.overlay (the fallback when there are no tiles). It sits in the tile pane, below the trail/vector layers, so it never covers them.
  const overlay = L.imageOverlay("assets/map.png", bounds, { pane: "tilePane" });
  const tiles = TILES ? new L.TiledMap(TILES, bounds) : null;
  (tiles || overlay).addTo(map);
  mapImage = { overlay, tiles, airspace: null };
  // Airspace overlay: assets/airspace.svg shown as a plain image, exactly as the file is drawn. It keeps its own proportions (never stretched), is as tall as the map, as wide
  // as its own shape makes it, and is centred on the map sideways (fitAirspace). It follows the map when the map is moved. It has its own pane above the map and below the
  // trails, and never takes clicks. It uses the map's bounds until the svg has loaded and its shape is known.
  const spPane = map.createPane("airspace");
  spPane.style.zIndex = 250; spPane.style.pointerEvents = "none";
  mapImage.airspace = L.imageOverlay("assets/airspace.svg", bounds, { pane: "airspace", interactive: false, opacity: (st.airspaceOpacity ?? 60) / 100 });
  if (st.airspace) mapImage.airspace.addTo(map);
  // Draw airspace geometry and labels on canvas so zooming never repaints a vector SVG.
  loadAirspaceSvg().then((svg) => {
    if (!svg) return; // no svg (or not valid): the plain image overlay stays
    const wasOn = map.hasLayer(mapImage.airspace);
    map.removeLayer(mapImage.airspace);
    prepareAirspace(svg);
    mapImage.airspace = new AirspaceCanvas(fitAirspace(bounds), (st.airspaceOpacity ?? 60) / 100);
    if (wasOn || st.airspace) mapImage.airspace.addTo(map);
  });
  // (no outline rectangle: the image edge is left clean)
  map.fitBounds(bounds);
  map.getContainer().dataset.bounds = JSON.stringify(bounds);
  map.zoomControl.setPosition("bottomright"); // keep the +/- buttons clear of the info bar and the follow/fit buttons
  map.setMaxBounds(L.latLngBounds(bounds).pad(MAX_PAD)); // stop the view drifting miles off the map
  map.options.maxBoundsViscosity = 0.7;
  wpLayer = L.layerGroup(); apLayer = L.layerGroup(); trailLayer = L.layerGroup(); landingLayer = L.layerGroup(); routeLayer = L.layerGroup();
  vecLayer = L.layerGroup(); liveLayer = L.layerGroup(); replayLayer = L.layerGroup();

  [wpLayer, apLayer, trailLayer, landingLayer, routeLayer, vecLayer, liveLayer].forEach((g) => g.addTo(map));
  map.on("click", () => { if (!mode && selected) deselect(); });
  map.on("dragstart", () => { if (st.follow) { save("follow", false); syncFollowUI(); } });
  // --zs = screen pixels per stud at the current zoom (CRS.Simple: 1 px per stud at zoom 0). style.css uses it to size planes to their real size.
  const zoomVar = (z) => {
    const zoom = z ?? map.getZoom();
    $("map").style.setProperty("--zs", String(Math.pow(2, zoom)));
    applyFixTextSize(st.fixTextSize, zoom);
  };
  map.on("zoom", () => zoomVar(map.getZoom()));
  // zl-low hides airport/waypoint names; zl-far (much further out) is the only level that hides the altitude/speed/type line on aircraft tags
  const zoomClasses = () => { const z = map.getZoom(); $("map").classList.toggle("zl-low", z < -3); $("map").classList.toggle("zl-far", z < -5); };
  // Update labels and sizes after the non-animated zoom settles.
  map.on("zoomend", () => { zoomClasses(); zoomVar(map.getZoom()); for (const cs of tagOff.keys()) layoutTagLine(cs); }); // zoom can hide a tag's second line, so re-measure dragged tags
  zoomClasses();
  zoomVar(map.getZoom()); bindTagDrag();
}

// ---------- aircraft rendering ----------
// Prefer the flight-plan callsign, expanding known airline codes in full mode; use the in-game callsign only when no plan name exists.
// (a.callsign stays the in-game one internally because it is the key used for markers, trails and links.)
const SPOKEN_CALLSIGNS = {
  // North America
  AAL: "American", ACA: "Air Canada", ASA: "Alaska", DAL: "Delta", FFT: "Frontier Flight",
  HAL: "Hawaiian", JBU: "JetBlue", NKS: "Spirit Wings", SWA: "Southwest", UAL: "United",
  AAY: "Allegiant", SCX: "Sun Country", VXP: "Avelo", WJA: "WestJet", POE: "Porter",
  JZA: "Jazz", SKW: "Skywest", ENY: "Envoy", RPA: "Brickyard", JIA: "Blue Streak",
  EDV: "Endeavor", ASH: "Air Shuttle", GJS: "Lindbergh", SJX: "Starwalker",

  // Cargo
  FDX: "FedEx", UPS: "UPS", GTI: "Giant", ABX: "ABEX", CKS: "Connie", PAC: "Polar",
  DHK: "World Express", CJT: "Cargojet", CLX: "Cargolux", NCA: "Nippon Cargo",

  // Latin America
  AMX: "Aeromexico", VOI: "Volaris", VIV: "Viva", AVA: "Avianca", CMP: "Copa",
  LAN: "Lan", LPE: "Lan Peru", GLO: "Gol Transportes", AZU: "Azul", ARG: "Argentina",

  // Europe
  AEA: "Europa", AEE: "Aegean", AFR: "Air France", AUA: "Austrian", BAW: "Speedbird",
  BAV: "Bamboo", BEL: "Beeline", BTI: "Airbaltic", CFG: "Condor", CSA: "CSA Lines",
  CTN: "Croatia", DLH: "Lufthansa", EDW: "Edelweiss", EIN: "Shamrock", ELY: "El Al",
  EWG: "Eurowings", EXS: "Channex", EZY: "Easy", FIN: "Finnair", IBE: "Iberia",
  IBS: "Iberexpress", ICE: "Iceair", ITY: "Itarrow", KLM: "KLM", LOT: "LOT",
  NAX: "Nor Shuttle", PGT: "Sunturk", RYR: "Ryanair", SAS: "Scandinavian", SWR: "Swiss",
  TAP: "Air Portugal", THY: "Turkish", TOM: "Tomjet", TRA: "Transavia", VIR: "Virgin",
  VLG: "Vueling", WIF: "Wideroe", WZZ: "Wizzair", ASL: "Air Serbia", ROT: "Tarom",
  AFL: "Aeroflot", SBI: "Siberian Airlines",

  // Middle East & Africa
  ETD: "Etihad", UAE: "Emirates", QTR: "Qatari", GFA: "Gulf Air", SVA: "Saudia",
  OMA: "Oman", KAC: "Kuwait", RJA: "Royal Jordanian", MEA: "Cedar Jet", MSR: "Egyptair",
  ETH: "Ethiopian", SAA: "Springbok", KQA: "Kenya", RAM: "Royalair Maroc",
  DAH: "Air Algerie", TAR: "Tunair",

  // South Asia
  AIC: "Air India", AXB: "Express India", IGO: "Ifly", SEJ: "Spicejet", AKJ: "Akasa Air",
  PIA: "Pakistan",

  // East & Southeast Asia
  ANA: "All Nippon", JAL: "Japan Air", APJ: "Air Peach", KAL: "Korean Air",
  AAR: "Asiana", JNA: "Air Jin", TWB: "Tway Air", CCA: "Air China", CES: "China Eastern",
  CSN: "China Southern", CHH: "Hainan", CSZ: "Shenzhen Air", CXA: "Xiamen Air",
  CSC: "Sichuan", CAL: "Dynasty", EVA: "EVA", CPA: "Cathay", HKE: "Express",
  CRK: "Bauhinia", SIA: "Singapore", MAS: "Malaysian", AXM: "Wild Orchid", THA: "Thai",
  AIQ: "Thai Asia", VJC: "Vietjet", HVN: "Vietnam Airlines", GIA: "Indonesia",
  LNI: "Lion Inter", CEB: "Cebu", PAL: "Philippine", RBA: "Brunei", MGL: "Mongol Air",

  // Oceania
  QFA: "Qantas", JST: "Jetstar", VOZ: "Velocity", ANZ: "New Zealand", FJI: "Fiji",
};

function spokenCallsign(value) {
  if (typeof value !== "string" || !value.trim() || value.trim() === "N/A") return null;
  const raw = value.trim(), coded = /^([A-Z]{3})[\s-]?(\d[\dA-Z]*)$/i.exec(raw);
  if (coded) {
    const name = SPOKEN_CALLSIGNS[coded[1].toUpperCase()];
    return name ? `${name} ${coded[2]}` : null;
  }
  return raw.replace(/[-_]\s*(?=\d)/g, " ").replace(/\s+/g, " ");
}
function dc(a) {
  const fp = a?.fp, names = st.callsign === "full"
    ? [spokenCallsign(fp?.callsign), fp?.callsign, fp?.realcallsign]
    : [fp?.callsign, fp?.realcallsign];
  const c = names.find((name) => typeof name === "string" && name.trim() && name.trim() !== "N/A");
  return c ? c.trim() : String(a?.callsign ?? "");
}
function visible(a) {
  const q = $("q").value.trim().toLowerCase();
  if (q && !(a.callsign.toLowerCase().includes(q) || dc(a).toLowerCase().includes(q) || String(a.playerName || "").toLowerCase().includes(q))) return false;
  if ($("fe").checked && !a.isEmergencyOccuring) return false;
  if ($("fa").checked && a.isOnGround === true) return false;  if (!st.ground && a.isOnGround === true && !(ME && a.callsign === ME.callsign)) return false; // Settings: hide aircraft on the ground (mine always stays)
  return true;
}
// Helicopters get their own icon (heliSvg) with a spinning rotor, and are sized by rotor diameter (SPAN_M below). HELI_RE is matched against the aircraft type the feed reports
// (for example "H135" or "Bell 407"); if a helicopter type is drawn as a plane, add its name here.
const HELI_RE = /\b(?:h-?\d{2,3}[a-z]?|ec-?\d{3}|as-?\d{3}|ah-?\d{1,2}|uh-?\d{1,2}|ch-?\d{2,3}|mh-?\d{1,2}|r-?(?:22|44|66)|s-?(?:70|76|92)|md-?(?:500|520|600|902)|bell|robinson|sikorsky|eurocopter|heli(?:copter)?|chopper)\b/i;
const isHeli = (type) => HELI_RE.test(String(type || ""));
// Top-down helicopter, nose pointing north, same 24 x 24 box as the plane. The two-blade rotor spans 22 units like a plane's wings, so ICON_SPAN_PX still holds.
// The rotor (class "rotor", animated in style.css) turns about the mast at 12,12: fast in the air, slowly on the ground. The marker's HTML is rebuilt on every data update, which would
// restart a CSS animation from zero, so each rotor starts part-way round, at the angle the wall clock says, and the spin carries on unbroken.
const ROTOR_AIR_S = 0.32, ROTOR_GND_S = 1.6; // seconds per turn
function heliSvg(gnd) {
  const T = gnd ? ROTOR_GND_S : ROTOR_AIR_S, delay = (-((Date.now() / 1000) % T)).toFixed(3);
  return '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" stroke="#000" stroke-width="0.6" stroke-linejoin="round" aria-hidden="true">'
    + '<path d="M7.5 7V15M16.5 7V15M7.5 9H16.5M7.5 13H16.5" fill="none" stroke-width="1.5" stroke-linecap="round"/>' // skids and cross tubes
    + '<path d="M11.2 15H12.8L13.5 22H10.5Z"/>' // tail boom
    + '<path d="M12 3.5C14.2 3.5 15.2 5.3 15.2 8V12C15.2 14 14.2 15.2 12 16.2C9.8 15.2 8.8 14 8.8 12V8C8.8 5.3 9.8 3.5 12 3.5Z"/>' // cabin
    + '<path d="M12 4.7C13.2 4.7 14 5.7 14 7H10C10 5.7 10.8 4.7 12 4.7Z" fill="#000" fill-opacity="0.35" stroke="none"/>' // windscreen
    + `<g class="rotor" style="animation-duration:${T}s;animation-delay:${delay}s">`
    + '<path d="M12 1.1C12.8 1.1 13.5 1.5 13.8 2.2L12.7 11H11.3L10.2 2.2C10.5 1.5 11.2 1.1 12 1.1ZM12 22.9C11.2 22.9 10.5 22.5 10.2 21.8L11.3 13H12.7L13.8 21.8C13.5 22.5 12.8 22.9 12 22.9Z" fill-opacity="0.9"/>' // opposing main rotor blades
    + '<circle cx="12" cy="12" r="1.5"/>' // hub
    + '</g></svg>';
}
// top-down plane silhouette, nose pointing north; colour comes from the parent's CSS colour
// Same 24 x 24 box, 18 px size and 22-unit wingspan as before (so ICON_SPAN_PX below still holds). Slimmer fuselage with a rounded nose, swept wings with engine pods on the leading edge, and swept tailplanes.
const PLANE_SVG = '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" stroke="#000" stroke-width="0.8" stroke-linejoin="round" aria-hidden="true"><path d="M12 1.2C12.85 1.2 13.2 2.3 13.2 3.9V8.5L16.5 10.9C16.5 9.8 17 9.3 17.6 9.3C18.2 9.3 18.7 9.8 18.7 10.9V12.5L23 15.6V17.3L13.2 13.9V18.8L16.4 20.9V22.3L13 21.4C13 22.1 12.6 22.8 12 22.8C11.4 22.8 11 22.1 11 21.4L7.6 22.3V20.9L10.8 18.8V13.9L1 17.3V15.6L5.3 12.5V10.9C5.3 9.8 5.8 9.3 6.4 9.3C7 9.3 7.5 9.8 7.5 10.9L10.8 8.5V3.9C10.8 2.3 11.15 1.2 12 1.2Z"/></svg>';
// Real size on the map. A plane is drawn at least as large as the normal 18 px icon, and once the map is zoomed in far enough that its real
// wingspan would be bigger than that, it grows with the map so it covers the same ground as the real aircraft. The size comes from the
// aircraft type (wingspan in metres, estimated; unknown types count as a 36 m airliner) and the game's scale (1 NM = STUDS_PER_NM studs).
const M_PER_STUD = 1852 / STUDS_PER_NM;
const ICON_SPAN_PX = 16.5; // how wide the wings are in the 18 px icon (22 of its 24 units)
const SPAN_M = [
  [HELI_RE, 12], // helicopters: rotor diameter (the icon's rotor disc spans the same 22 of its 24 units as a plane's wings)
  [/a?380/, 80], [/747/, 68], [/777|a35\d|a34[56]/, 65], [/787|a33\d|a340|a30\d|a310/, 60], [/767/, 52],
  [/e1[79]\d|e-?jet|embraer|erj|crj|\batr|dash|q400|dhc/, 28],
  [/c-?1\d\d|cessna|piper|\bpa-?\d|cirrus|sr2\d|\bda\d\d|king ?air|pc-?12|tbm|baron|bonanza/, 11],
];
const spanCache = new Map();
function spanMetres(type) {
  const key = String(type || "").toLowerCase();
  let v = spanCache.get(key);
  if (v === undefined) { v = (SPAN_M.find(([re]) => re.test(key)) || [0, 36])[1]; spanCache.set(key, v); }
  return v;
}
function acIcon(a) {
  const emg = a.isEmergencyOccuring, gnd = a.isOnGround === true;
  const col = gnd ? "#a3b1c6" : altColor(a.altitude || 0);
  const heli = isHeli(a.aircraftType);
  const cls = "ac" + (heli ? " heli" : "") + (emg ? " emg" : "") + (ME && a.callsign === ME.callsign ? " me" : "") + (a.callsign === selected ? " sel" : "");
  const k = (spanMetres(a.aircraftType) / M_PER_STUD / ICON_SPAN_PX).toFixed(3); // icon scale per pixel-per-stud; style.css turns it into the size for the current zoom
  let lbl = "";
  if (st.labels !== "off") {
    const to = tagOff.get(a.callsign); lbl = (to ? tagLineHtml(to) : "") + `<span class="lb${to ? " moved" : ""}" data-cs="${esc(a.callsign)}" style="--k:${k}${to ? `;--dx:${to.dx}px;--dy:${to.dy}px` : ""}">${esc(dc(a))}`; // a dragged tag keeps its pixel offset and leader line through every icon rebuild
    if (st.labels === "full") lbl += `<br><i>${U.alt(a.altitude || 0)} · ${U.spd(realKt(gsOf(a)))}${a.aircraftType ? " · " + esc(a.aircraftType) : ""}</i>`;
    lbl += "</span>";
  }
  return L.divIcon({ className: "", iconSize: [18, 18], iconAnchor: [9, 9], html: `<div class="${cls}" style="--k:${k};color:${col};transform:rotate(${Number(a.heading) || 0}deg)">${heli ? heliSvg(gnd) : PLANE_SVG}</div>${lbl}` });
}
function rmMarker(cs) { const m = markers.get(cs); if (m) { liveLayer.removeLayer(m); markers.delete(cs); } }
// Dead reckoning: between server updates each plane keeps moving at its last reported speed and heading.
// When a new fix arrives, the small difference between where the plane was drawn and where the fix says
// it should be is stored as an offset that fades out, so planes never jump.
const predict = (b, now) => {
  const el = Math.min(Math.max((now - b.t) / 1000, 0), 20), d = b.gs * GAME_KT_TO_STUDS_S * el;
  return { x: b.x + Math.sin(b.h) * d, y: b.y - Math.cos(b.h) * d };
};
function setBase(m, a) {
  const now = Date.now();
  if (!a._t) a._t = now;
  const nb = { x: a.position.x, y: a.position.y, gs: gsOf(a), h: (Number(a.heading) || 0) * Math.PI / 180, t: a._t };
  if (m._base) {
    const cur = predict(m._base, now), nxt = predict(nb, now), e = m._err || { x: 0, y: 0 };
    m._err = { x: cur.x + e.x - nxt.x, y: cur.y + e.y - nxt.y };
  } else m._err = { x: 0, y: 0 };
  m._base = nb;
}
function drawOne(a) {
  if (!a.position || !visible(a)) { rmMarker(a.callsign); return; }
  const cs = a.callsign;
  let m = markers.get(cs);
  if (!m) {
    m = L.marker(ll(a.position), { icon: acIcon(a), zIndexOffset: ME && cs === ME.callsign ? 1000 : 0 }).addTo(liveLayer);
    m.on("click", () => { if (!mode) selectAircraft(cs); });
    markers.set(cs, m);
    setBase(m, a);
    layoutTagLine(cs);
  } else { setBase(m, a); m.setIcon(acIcon(a)); layoutTagLine(cs); }
}

// ---------- draggable callsign tags ----------
// Drag a tag and it stays where you put it relative to its aircraft: tagOff holds, per callsign, the tag's top left corner in screen pixels from the icon's centre (dx, dy) and its last
// measured size (w, h). acIcon() writes it into the marker (class "moved", style.css), a leader line is drawn from the icon to the tag, and because the tag lives inside the marker it
// follows the aircraft on every frame. The marker's HTML is rebuilt on every data update, so the drag itself is tracked here on window, not on the tag element.
// Right-click a tag to put it back. Dragged positions are kept in this browser while Settings → Display → "Remember moved labels" is on (persistTags), otherwise until the page is reloaded.
const tagOff = new Map();
function persistTags() {
  if (!st.tagKeep) return;
  LS.set("tags", Object.fromEntries([...tagOff].slice(-300).map(([k, v]) => [k, { dx: v.dx, dy: v.dy }]))); // only the offset is saved; the size is measured again
}
if (st.tagKeep) { const saved = LS.get("tags", null); if (saved && typeof saved === "object") for (const [k, v] of Object.entries(saved)) if (isNum(v?.dx) && isNum(v?.dy)) tagOff.set(k, { dx: v.dx, dy: v.dy }); }
function resetTags() { // Settings → Display → Reset all label positions
  tagOff.clear(); LS.set("tags", null);
  for (const cs of [...markers.keys()]) applyTag(cs);
}
// Plane icon size and label size (Settings → Display): CSS variables on the map that style.css reads. Dragged tags are measured again, because a bigger tag moves the edge their leader line points at.
function applyScales() {
  const m = $("map"); if (!m) return;
  m.style.setProperty("--is", String(+st.iconSize || 1)); m.style.setProperty("--lbs", String(+st.labelSize || 1));
  for (const cs of tagOff.keys()) layoutTagLine(cs);
}
function applyFixTextSize(size = st.fixTextSize, zoom = map?.getZoom() ?? 0) {
  const value = Number(size), base = Math.min(10, Math.max(8, Number.isFinite(value) ? value : 10));
  const z = Number.isFinite(Number(zoom)) ? Number(zoom) : 0;
  const zoomScale = 1 + Math.max(0, z + 4) * 0.035;
  const rendered = Math.round(Math.min(16, base * zoomScale));
  $("map")?.style.setProperty("--wpl-size", `${rendered}px`);
  const readout = $("fixTextSizeValue");
  if (readout) readout.textContent = `${Math.round(base)} px`;
}
function applyFixColor(color = st.fixColor) {
  const value = typeof color === "string" && /^#[\da-f]{6}$/i.test(color) ? color : DEFAULTS.fixColor;
  document.documentElement.style.setProperty("--fix-color", value);
  const input = $("setFixColor");
  if (input && input.value !== value) input.value = value;
}
// where the leader line ends: the point of the tag's box nearest the icon's centre, or null when the centre is inside the box (no line needed)
function tagLineEnd(to) {
  const w = to.w || 60, h = to.h || 14, x = Math.min(Math.max(0, to.dx), to.dx + w), y = Math.min(Math.max(0, to.dy), to.dy + h);
  return to.dx <= 0 && to.dx + w >= 0 && to.dy <= 0 && to.dy + h >= 0 ? null : [x, y];
}
// the whole leader line in px from the icon's centre [x1, y1, x2, y2]: it starts on the edge of the aircraft (to.r = how far that is from the centre) and ends on the tag's box;
// null when the plane and the tag touch or overlap, so there is nothing to draw
function tagLineGeom(to) {
  const e = tagLineEnd(to); if (!e) return null;
  const r = to.r || ICON_SPAN_PX / 2, d = Math.hypot(e[0], e[1]);
  return d <= r ? null : [e[0] / d * r, e[1] / d * r, e[0], e[1]];
}
function tagLineHtml(to) {
  const g = tagLineGeom(to) || [0, 0, 0, 0];
  return `<svg class="lbline" width="1" height="1"><line x1="${9 + g[0]}" y1="${9 + g[1]}" x2="${9 + g[2]}" y2="${9 + g[3]}"/></svg>`;
}
// how far the plane's wingtips are from the icon's centre on screen: the wings are ICON_SPAN_PX wide at normal size and the icon is scaled up as the map zooms in (the same rule as --ps in style.css)
function iconRadius(lb) {
  const k = parseFloat(lb.style.getPropertyValue("--k")) || 0, zs = parseFloat($("map").style.getPropertyValue("--zs")) || 0;
  return ICON_SPAN_PX / 2 * Math.min(80, Math.max(+st.iconSize || 1, zs * k));
}
// measure the tag and the plane as drawn, and run the line from the edge of one to the edge of the other
function layoutTagLine(cs) {
  const to = tagOff.get(cs); if (!to) return;
  const el = markers.get(cs)?.getElement(), lb = el?.querySelector(".lb"), ln = el?.querySelector(".lbline line");
  if (!lb || !ln) return;
  to.w = lb.offsetWidth; to.h = lb.offsetHeight; to.r = iconRadius(lb);
  const g = tagLineGeom(to) || [0, 0, 0, 0];
  ln.setAttribute("x1", 9 + g[0]); ln.setAttribute("y1", 9 + g[1]); ln.setAttribute("x2", 9 + g[2]); ln.setAttribute("y2", 9 + g[3]);
}
// show the current offset for one aircraft (rebuilding its icon only when the tag changes between default and dragged)
function applyTag(cs) {
  const m = markers.get(cs), a = A.get(cs), to = tagOff.get(cs); if (!m || !a) return;
  let lb = m.getElement()?.querySelector(".lb");
  if (!!to !== !!lb?.classList.contains("moved")) { m.setIcon(acIcon(a)); lb = m.getElement()?.querySelector(".lb"); }
  if (lb && to) { lb.style.setProperty("--dx", to.dx + "px"); lb.style.setProperty("--dy", to.dy + "px"); }
  layoutTagLine(cs);
}
function bindTagDrag() {
  const box = map.getContainer(); if (box._tagDrag) return; box._tagDrag = true; // bind once
  const onTag = (e) => e.target.closest?.(".lb");
  let drag = null, moved = false;
  // Leaflet starts a map drag from mousedown / touchstart (and some code from pointerdown), so all three are stopped here, in the capture phase, before they reach the map
  const down = (e) => {
    const lb = onTag(e);
    if (!lb || mode || (e.button != null && e.button !== 0) || !markers.has(lb.dataset.cs)) return;
    e.stopPropagation();
    if (e.type !== "pointerdown") return;
    const r = markers.get(lb.dataset.cs).getElement().getBoundingClientRect(), b = lb.getBoundingClientRect(); // icon box and tag box on screen
    drag = { cs: lb.dataset.cs, id: e.pointerId, sx: e.clientX, sy: e.clientY, dx0: b.left - (r.left + r.width / 2), dy0: b.top - (r.top + r.height / 2), on: false };
  };
  ["pointerdown", "mousedown", "touchstart"].forEach((t) => box.addEventListener(t, down, true));
  window.addEventListener("pointermove", (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const mx = e.clientX - drag.sx, my = e.clientY - drag.sy;
    if (!drag.on) { if (Math.hypot(mx, my) < 4) return; drag.on = true; box.classList.add("tagdrag"); } // a small wobble is still a click
    const prev = tagOff.get(drag.cs);
    tagOff.set(drag.cs, { dx: Math.round(drag.dx0 + mx), dy: Math.round(drag.dy0 + my), w: prev?.w, h: prev?.h });
    applyTag(drag.cs);
  });
  const end = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    if (drag.on) { moved = true; setTimeout(() => { moved = false; }, 60); } // the click that follows a drag must not select the aircraft
    box.classList.remove("tagdrag"); if (drag.on) persistTags(); drag = null;
  };
  window.addEventListener("pointerup", end); window.addEventListener("pointercancel", end);
  box.addEventListener("click", (e) => { if (moved && onTag(e)) e.stopPropagation(); }, true);
  box.addEventListener("contextmenu", (e) => { // right-click a tag to put it back (and don't open the browser's menu)
    const lb = onTag(e); if (!lb) return;
    e.preventDefault(); e.stopPropagation(); tagOff.delete(lb.dataset.cs); applyTag(lb.dataset.cs); persistTags();
  }, true);
}
let lastFrame = 0;
function animateFrame(ts) {
  requestAnimationFrame(animateFrame);
  const fdt = Math.min((ts - lastFrame) / 1000, 0.1); lastFrame = ts;
  if (!map || replay || document.hidden) return;
  const now = Date.now(), fade = Math.exp(-fdt * 2);
  for (const m of markers.values()) {
    const b = m._base; if (!b) continue;
    const e = m._err || (m._err = { x: 0, y: 0 });
    e.x *= fade; e.y *= fade;
    const p = predict(b, now);
    m.setLatLng([-(p.y + e.y), p.x + e.x]);
  }
  // keep the followed aircraft centred every frame so the camera glides with it
  if (st.follow && ME && !map._animatingZoom) {
    const m = markers.get(ME.callsign);
    if (m) { const off = map.latLngToContainerPoint(m.getLatLng()).subtract(map.getSize().divideBy(2)); if (Math.abs(off.x) + Math.abs(off.y) > 0.3) map.panBy(off, { animate: false }); }
  }
}
function drawAll() {
  const seen = new Set();
  for (const a of A.values()) if (a.position && visible(a)) { drawOne(a); seen.add(a.callsign); }
  for (const k of [...markers.keys()]) if (!seen.has(k)) rmMarker(k);
  updateEmptyState();
}

// trails
// Catmull-Rom spline through the recorded points (centripetal-free, uniform) so turns are curved, not angular.
function smoothPts(pts, steps = 6) {
  if (pts.length < 3) return pts;
  const out = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)], p1 = pts[i], p2 = pts[i + 1], p3 = pts[Math.min(pts.length - 1, i + 2)];
    for (let s = 0; s < steps; s++) {
      const t = s / steps, t2 = t * t, t3 = t2 * t;
      const xy = [0, 1].map((k) => 0.5 * ((2 * p1[k]) + (-p0[k] + p2[k]) * t + (2 * p0[k] - 5 * p1[k] + 4 * p2[k] - p3[k]) * t2 + (-p0[k] + 3 * p1[k] - 3 * p2[k] + p3[k]) * t3));
      const alt = Number.isFinite(p1[2]) && Number.isFinite(p2[2]) ? p1[2] + (p2[2] - p1[2]) * t : Number.isFinite(p1[2]) ? p1[2] : p2[2];
      out.push([...xy, Number.isFinite(alt) ? alt : null]);
    }
  }
  out.push(pts[pts.length - 1]);
  return out;
}
const trailStyle = (col) => ({ weight: 2, opacity: 0.75, color: col, smoothFactor: 0, noClip: true, lineJoin: "round", lineCap: "round", interactive: false });
// One stored point every TRAIL_MS, the same spacing the server uses for its history buffer, so trails
// loaded from history and trails recorded live line up and last the same amount of time.
const TRAIL_MS = 5000;
const trailAltitude = (alt) => alt != null && Number.isFinite(Number(alt)) ? Number(alt) : null;
const trailTail = (a) => a.position ? [...ll(a.position), trailAltitude(a.altitude)] : null;
function trailColorRuns(pts) {
  const runs = [];
  let color = null, line = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const a = trailAltitude(pts[i][2]), b = trailAltitude(pts[i + 1][2]);
    const alt = a == null ? b : b == null ? a : (a + b) / 2;
    const nextColor = alt == null ? "#8d9ab0" : altColor(Math.round(alt / 100) * 100);
    if (nextColor !== color) {
      if (line.length > 1) runs.push({ color, points: line });
      color = nextColor;
      line = [pts[i].slice(0, 2)];
    }
    line.push(pts[i + 1].slice(0, 2));
  }
  if (line.length > 1) runs.push({ color, points: line });
  return runs;
}
// Every observation of a flight is kept (gate, taxi, takeoff, flight, landing), up to TRAIL_CAP points. What is DRAWN depends on selection:
// the selected aircraft shows its whole trail from the gate; every other airborne aircraft shows only its last st.trailLen points (36 = about 3 min).
const trailCap = () => TRAIL_CAP;
const newTrail = () => ({ pts: [], last: 0, line: null, v: 0, sm: null, smV: -1, smFull: false, gate: 0, still: 0, gnd: false, flew: false });
const capTrail = (t) => {
  const over = t.pts.length - TRAIL_CAP;
  if (over > 0) { t.pts.splice(0, over); t.gate = Math.max(0, t.gate - over); t.sm = null; }
};
const trailBody = (cs, t) => (cs === selected ? t.pts : t.pts.slice(-Math.max(2, st.trailLen)));
// fewer spline steps on long trails keeps a whole flight cheap to redraw
const stepsFor = (n) => (n > 700 ? 1 : n > 250 ? 3 : 6);
function drawTrail(t, a, tail) {
  const full = a.callsign === selected;
  if (!st.trails && !full) { if (t.line) { trailLayer.removeLayer(t.line); t.line = null; } return; } // trails switched off: only the selected flight still shows its trail
  if (!full && a.isOnGround === true) { if (t.line) { trailLayer.removeLayer(t.line); t.line = null; } return; } // parked or taxiing aircraft show no trail unless selected
  const body = trailBody(a.callsign, t), last = body[body.length - 1];
  // the smoothed body is cached and rebuilt only when a point is added or the selection changes; the live tail is appended as-is
  if (!t.sm || t.smV !== t.v || t.smFull !== full) { t.sm = smoothPts(body, stepsFor(body.length)); t.smV = t.v; t.smFull = full; }
  // add the aircraft's current position as an unsaved last vertex so the trail reaches the plane
  const g = tail && last && (last[0] !== tail[0] || last[1] !== tail[1]) ? t.sm.concat([tail]) : t.sm;
  if (g.length < 2) return;
  const weight = full ? 3 : 2, opacity = full ? 0.95 : 0.75;
  if (t.line) trailLayer.removeLayer(t.line);
  t.line = L.layerGroup();
  for (const run of trailColorRuns(g)) L.polyline(run.points, { ...trailStyle(run.color), weight, opacity }).addTo(t.line);
  t.line.addTo(trailLayer);
}
const redrawTrail = (cs) => { const t = trails.get(cs), a = A.get(cs); if (t && a) drawTrail(t, a, trailTail(a)); };
// Advance a trail by one observation. Used for live updates and for replaying the server's history, so both follow the same rules.
// A flight runs from the gate: when an aircraft that has already flown takes off again, the trail restarts at the last place it
// stood still for 2 minutes or more (its gate), so the old flight is dropped but the pushback and taxi are kept.
function trailStep(t, p, gnd, gs, now, force, altitude) {
  if (!gnd) {
    if (t.gnd && t.flew) { t.pts = t.pts.slice(t.gate); t.gate = 0; t.sm = null; t.v++; } // second flight: start from the gate
    t.flew = true;
  } else if (gs < 1) {
    if (!t.still) t.still = now; else if (now - t.still > 120000) t.gate = Math.max(0, t.pts.length - 1); // parked
  } else t.still = 0;
  t.gnd = gnd;
  const lp = t.pts[t.pts.length - 1];
  if (!lp || ((force || now - t.last >= TRAIL_MS) && Math.abs(lp[0] - p[0]) + Math.abs(lp[1] - p[1]) >= 8)) {
    t.pts.push([p[0], p[1], trailAltitude(altitude)]); t.last = now; t.v++;
    capTrail(t);
  }
}
function recordTrail(a) {
  let t = trails.get(a.callsign);
  if (!t) { t = newTrail(); trails.set(a.callsign, t); }
  if (!a.position) return;
  const p = ll(a.position);
  trailStep(t, p, a.isOnGround === true, gsOf(a), Date.now(), false, a.altitude);
  drawTrail(t, a, trailTail(a));
}
// Keep the trails across page reloads and reconnects (browser storage), so refreshing does not lose the flight so far.
const TRAIL_KEY = "trails";
let savedTrails = LS.get(TRAIL_KEY, null), trailsFor = null; // trailsFor: which server the trails in memory belong to
function persistTrails() {
  if (!trailsFor || !A.size) return;
  const out = {};
  for (const [cs, t] of trails) {
    const ac = A.get(cs);
    if (!ac || t.pts.length < 2) continue;
    out[cs] = { p: ac.playerName || "", g: t.gate, f: t.flew ? 1 : 0, pts: t.pts.map((q) => [Math.round(q[0]), Math.round(q[1]), trailAltitude(q[2])]) };
  }
  LS.set(TRAIL_KEY, { server: trailsFor, t: Date.now(), a: out });
}
function savedTrail(ac) {
  const s = savedTrails;
  if (!s || s.server !== server || Date.now() - s.t > 45 * 60000) return null; // too old: the server's own history is better
  const e = s.a?.[ac.callsign];
  if (!e || e.p !== (ac.playerName || "") || !Array.isArray(e.pts)) return null;
  const pts = e.pts.filter((q) => Array.isArray(q) && Number.isFinite(q[0]) && Number.isFinite(q[1]))
    .map((q) => [q[0], q[1], trailAltitude(q[2])]);
  return { ...e, pts }; // same callsign AND same player, so a reused callsign never inherits a trail
}
setInterval(persistTrails, 20000);
window.addEventListener("pagehide", persistTrails);
// Load the trails that already exist: the server keeps recent positions, so a freshly opened page
// can draw where every aircraft has been instead of starting from empty.
async function seedTrails() {
  const sv = server;
  try {
    const mins = Math.max(1, Math.min(60, Math.ceil((trailCap() * TRAIL_MS) / 60000)));
    const j = await (await fetch(`/api/history?server=${sv}&minutes=${mins}`)).json();
    if (sv !== server) return;
    for (const landing of j.landings || []) addLandingTag(landing);
    if (!j.frames?.length) return;
    const seeded = new Map();
    for (const f of j.frames) {
      for (const [cs, v] of Object.entries(f.a)) {
        let s = seeded.get(cs);
        if (!s) seeded.set(cs, (s = newTrail()));
        const p = [-v[1], v[0]], lp = s.pts[s.pts.length - 1];
        if (lp && Math.abs(lp[0] - p[0]) + Math.abs(lp[1] - p[1]) > 5000) Object.assign(s, newTrail()); // a huge jump means the callsign was reused: start a fresh trail
        trailStep(s, p, !!(v[5] & 1), v[4] || 0, f.t, true, v[2]); // the same rules as live updates, so gate, taxi and flight are all kept
      }
    }
    for (const [cs, s] of seeded) {
      const a = A.get(cs);
      if (!a) continue; // only aircraft that are still online
      let t = trails.get(cs);
      if (!t) { t = newTrail(); trails.set(cs, t); }
      const e = savedTrail(a); // a longer trail kept in this browser from an earlier visit beats the server's 60 min buffer
      const base = e && e.pts.length > s.pts.length ? { pts: e.pts, gate: e.g || 0, flew: !!e.f } : s;
      t.gate = t.gate > 0 ? t.gate + base.pts.length : base.gate; // anything recorded live since the page opened comes after the history
      t.pts = base.pts.concat(t.pts); t.flew = t.flew || base.flew; t.sm = null; t.v++;
      capTrail(t);
      drawTrail(t, a, trailTail(a));
    }
  } catch { /* history is optional: live trails still work */ }
}
// The server's 60 minute history only reaches back so far, so a long flight would lose its start. When a flight is selected, ask the server
// for its whole recorded track (kept since the aircraft appeared) and use it when it is longer than what is held here.
const trackAsked = new Map(); // "server:callsign" -> when it was last asked for, so repeated clicks do not hammer the server
async function loadFullTrail(cs) {
  const sv = server, key = sv + ":" + cs, now = Date.now();
  if (!A.get(cs) || now - (trackAsked.get(key) || 0) < 30000) return;
  trackAsked.set(key, now);
  try {
    const j = await (await fetch(`/api/track?server=${sv}&callsign=${encodeURIComponent(cs)}`)).json();
    const cur = A.get(cs);
    if (sv !== server || !cur || !j.pts?.length || (j.player || "") !== (cur.playerName || "")) return; // not the same pilot: a reused callsign must not inherit a trail
    const s = newTrail(); // replayed with the same rules as live updates, so gate, taxi and flight are all kept
    for (const [ts, x, y, gs, fl, alt] of j.pts) {
      const p = [-y, x], lp = s.pts[s.pts.length - 1];
      if (lp && Math.abs(lp[0] - p[0]) + Math.abs(lp[1] - p[1]) > 5000) Object.assign(s, newTrail());
      trailStep(s, p, !!(fl & 1), gs || 0, ts, true, alt);
    }
    let t = trails.get(cs);
    if (!t) { t = newTrail(); trails.set(cs, t); }
    if (s.pts.length <= t.pts.length) return; // what is already here is as long or longer
    Object.assign(t, { pts: s.pts, gate: s.gate, flew: s.flew, gnd: s.gnd, still: s.still, last: s.last, sm: null });
    t.v++; capTrail(t);
    drawTrail(t, cur, trailTail(cur));
  } catch { /* the server may not offer tracks: the trail already held here is still drawn */ }
}
function applyTrails() {
  trailLayer.clearLayers();
  for (const [cs, t] of trails) {
    t.line = null; t.sm = null;
    capTrail(t);
    const a = A.get(cs);
    if (a) drawTrail(t, a, trailTail(a));
  }
}
function dropTrail(cs) { const t = trails.get(cs); if (t?.line) trailLayer.removeLayer(t.line); trails.delete(cs); }

function syncLandingTags() {
  const relevant = new Set([selected].filter(Boolean));
  for (const [cs, tags] of landingTags) {
    const aircraft = cs === selected ? A.get(cs) : null;
    for (const { marker, player } of tags) {
      const show = relevant.has(cs) && (!aircraft || player === (aircraft.playerName || ""));
      if (show && !landingLayer.hasLayer(marker)) marker.addTo(landingLayer);
      else if (!show && landingLayer.hasLayer(marker)) landingLayer.removeLayer(marker);
    }
  }
}
function addLandingTag(landing) {
  const callsign = String(landing?.callsign || ""), player = String(landing?.player || "");
  const fpm = Number(landing?.fpm), x = Number(landing?.position?.x), y = Number(landing?.position?.y);
  if (!landingLayer || !callsign || !Number.isFinite(fpm) || !Number.isFinite(x) || !Number.isFinite(y)) return;
  const id = String(landing.id || `${landing.t}:${callsign}:${player}`);
  if (landingTagIds.has(id)) return;
  landingTagIds.add(id);
  const value = Math.round(fpm), label = `${value > 0 ? "+" : ""}${value} FPM`;
  const marker = L.marker(ll({ x, y }), {
    icon: L.divIcon({
      className: "landing-icon",
      iconSize: [1, 1],
      iconAnchor: [0, 0],
      html: `<span class="landing-tag" title="Touchdown vertical speed">${label}</span>`,
    }),
    interactive: false,
    keyboard: false,
  });
  const tags = landingTags.get(callsign) || [];
  tags.push({ marker, player });
  landingTags.set(callsign, tags);
  syncLandingTags();
}

// Turn rate of each aircraft, worked out from how its heading changes between updates, so the vectors can curve when it turns.
const TURN_MAX = 8;   // deg/s: clamp implausible heading jumps
const TURN_MIN = 0.4; // deg/s: slower than this is heading rounding, so the vector stays straight
const TURN_SAMPLE_MIN_S = 0.5, TURN_STALE_MS = 10000, TURN_RESPONSE_S = 0.9;
const turns = new Map(); // callsign -> { h: heading, t: when it was taken, rate: smoothed deg/s, positive = turning right }
function noteTurn(a) {
  const now = Date.now(), h = Number(a.heading), p = turns.get(a.callsign);
  if (!Number.isFinite(h)) return;
  if (!p || now - p.t > TURN_STALE_MS) { turns.set(a.callsign, { h, t: now, rate: 0 }); return; }
  const dt = (now - p.t) / 1000;
  if (dt < TURN_SAMPLE_MIN_S) return; // too soon to distinguish a turn from heading rounding
  const dh = ((h - p.h + 540) % 360) - 180; // shortest way round, -180..180
  const measured = Math.max(-TURN_MAX, Math.min(TURN_MAX, dh / dt));
  const alpha = 1 - Math.exp(-dt / TURN_RESPONSE_S);
  p.rate += (measured - p.rate) * alpha;
  p.h = h; p.t = now;
}
// Speed vectors project the aircraft's current ground speed and heading for one minute.
const VECTOR_SECONDS = 60, TURN_PROJECTION_SECONDS = 20, TURN_STEP_RAD = 4 * Math.PI / 180;

function drawVectors() {
  vecLayer.clearLayers();
  if (st.vec === "off") return;
  let targets = [];
  if (st.vec === "all") targets = [...A.values()];
  else { if (ME) targets.push(ME); const s = A.get(selected); if (s && s !== ME) targets.push(s); }
  for (const a of targets) {
    if (!a.position || a.isOnGround === true) continue;
    const v = gsOf(a) * GAME_KT_TO_STUDS_S, r = Math.max(-TURN_MAX, Math.min(TURN_MAX, turns.get(a.callsign)?.rate || 0));
    const turning = st.turnVec && Math.abs(r) >= TURN_MIN, w = (turning ? r : 0) * Math.PI / 180;
    const n = turning ? Math.max(30, Math.ceil(Math.abs(w) * VECTOR_SECONDS / TURN_STEP_RAD)) : 1, dt = VECTOR_SECONDS / n;
    const markerPos = markers.get(a.callsign)?.getLatLng();
    let h = (Number(a.heading) || 0) * Math.PI / 180, x = markerPos?.lng ?? a.position.x, y = markerPos ? -markerPos.lat : a.position.y;
    const line = [ll({ x, y })];
    for (let i = 0; i < n; i++) { // smoothly roll out of the observed turn instead of holding the rate for the full minute
      const u = Math.min(((i + 0.5) * dt) / TURN_PROJECTION_SECONDS, 1);
      const stepW = w * (1 - u * u * (3 - 2 * u));
      const hm = h + stepW * dt / 2;
      x += Math.sin(hm) * v * dt; y -= Math.cos(hm) * v * dt; h += stepW * dt;
      line.push(ll({ x, y }));
    }
    L.polyline(line, { weight: 2, color: "#fff", opacity: 0.45, interactive: false, lineCap: "round" }).addTo(vecLayer); // solid white, see-through
  }
}

// ---------- airports on the map ----------
function staffState(icao) {
  const active = atcData.filter((p) => p.holder);
  if (active.some((p) => up(p.airport) === icao)) return "controlled";
  const ctrs = new Set(active.filter((p) => p.position === "CTR").map((p) => up(p.airport)));
  if ((APINFO[icao]?.ctrControllers || []).some((code) => ctrs.has(up(code)))) return "controlled";
  const ctrControls = (airport) => ctrs.has(airport) || (APINFO[airport]?.ctrControllers || []).some((code) => ctrs.has(up(code)));
  if (Object.entries(APINFO).some(([airport, info]) =>
    ctrControls(airport) && (info.topDowns || []).some((child) => up(child) === icao))) return "topdown";
  return "off";
}
function drawAirports() {
  apLayer.clearLayers();
  for (const [icao, v] of Object.entries(AP)) {
    const s = staffState(icao);
    if (apFilter === "atc" && s === "off" && icao !== selectedAp) continue; // the "ATC online" filter also hides unstaffed airports on the map
    const m = L.marker(ll(v), { zIndexOffset: -500, icon: L.divIcon({ className: "", iconSize: [14, 14], iconAnchor: [7, 7], html: `<div class="apm ${s}"><i></i><span>${esc(icao)}</span></div>` }) }).addTo(apLayer);
    m.on("click", () => { if (!mode) selectAirport(icao, false); });
  }
}
function drawWaypoints() {
  wpLayer.clearLayers();
  if (!st.fixes) return;
  for (const [n, v] of Object.entries(WP))
    L.marker(ll(v), { interactive: false, icon: L.divIcon({ className: "", iconSize: [8, 8], iconAnchor: [4, 4], html: `<div class="wp"></div><span class="wpl">${esc(n)}</span>` }) }).addTo(wpLayer);
}

// ---------- routes and overlays ----------
function routePoints(fp) {
  const pts = [], dep = AP[up(fp.departing)], arr = AP[up(fp.arriving)];
  if (dep) pts.push(dep);
  const r = String(fp.route || "");
  if (r && r !== "N/A") for (const tok of r.toUpperCase().split(/[\s,>\-]+/)) { const w = WP[tok] || AP[tok]; if (tok && tok !== "DCT" && w) pts.push(w); }
  if (arr) pts.push(arr);
  return pts;
}
function drawOverlays() {
  routeLayer.clearLayers();
  const subj = [ME, A.get(selected)].filter((x, i, arr) => x && arr.indexOf(x) === i);
  for (const a of subj) {
    const col = a === ME ? "#4cc2ff" : "#b388ff";
    if (a.fp) {
      const pts = routePoints(a.fp);
      if (pts.length > 1) L.polyline(pts.map(ll), { color: col, weight: 2, opacity: 0.55, interactive: false }).addTo(routeLayer);
      const dest = AP[up(a.fp.arriving)];
      if (dest && a.position) L.polyline([ll(a.position), ll(dest)], { color: col, weight: 1.5, dashArray: "6 6", opacity: 0.95, interactive: false }).addTo(routeLayer);
    }
  }
  if (selectedAp && ME?.position && AP[selectedAp]) L.polyline([ll(ME.position), ll(AP[selectedAp])], { color: "#ffb020", weight: 1.5, dashArray: "2 6", interactive: false }).addTo(routeLayer);
}

// ---------- ETA ----------
function etaTo(a, pt) {
  if (!a?.position || !pt) return null;
  const d = dNM(a.position, pt), gs = realKt(gsOf(a));
  return { d, brg: brg(a.position, pt), ete: a.isOnGround !== true && gs >= 15 ? (d / gs) * 3600 : null };
}
const destOf = (a) => (a?.fp ? AP[up(a.fp.arriving)] : null);
function arrivedAt(a) {
  const icao = up(a?.fp?.arriving), airport = AP[icao];
  return a?.isOnGround === true && a.position && airport && dNM(a.position, airport) <= 2 ? icao : "";
}

// ---------- my aircraft ----------
function findMe() {
  const n = st.me.trim().toLowerCase();
  if (!n) return null;
  for (const a of A.values()) if (String(a.playerName || "").toLowerCase() === n) return a;
  return null;
}
function myQueue() {
  const n = st.me.trim().toLowerCase();
  if (!n) return [];
  const out = [];
  for (const p of atcData) { const i = (p.queue || []).findIndex((q) => String(q).toLowerCase() === n); if (i >= 0) out.push({ airport: p.airport, position: p.position, pos: i + 1, len: p.queue.length }); }
  return out;
}
let proxNow = [], lastQueue = null;
const proxSeen = new Map();
function proximityCheck() {
  proxNow = [];
  if (!ME?.position || ME.isOnGround === true) return;
  const now = Date.now();
  for (const b of A.values()) {
    if (b.callsign === ME.callsign || !b.position || b.isOnGround === true) continue;
    const d = dNM(ME.position, b.position), dv = Math.abs((b.altitude || 0) - (ME.altitude || 0));
    if (d > st.proxNm || dv > st.proxFt) continue;
    proxNow.push({ cs: dc(b), d, dv });
    const last = proxSeen.get(b.callsign) || 0;
    proxSeen.set(b.callsign, now);
    if (now - last > 10000) { toast(`⚠ <b>${esc(dc(b))}</b> is ${U.dist(d)} away, ${U.alt(dv)} ${b.altitude > ME.altitude ? "above" : "below"} you`, "bad"); notify("Traffic alert", `${dc(b)} ${U.dist(d)} away`); }
  }
}
function queueCheck() {
  const q = myQueue(), key = q.map((x) => `${x.airport}${x.position}${x.pos}`).join();
  if (key !== lastQueue) {
    if (q.length && lastQueue !== null) toast(q.map((x) => `You are <b>#${x.pos}</b> in the ${stationLabel(x.airport, x.position)} queue at ${esc(x.airport)}`).join("<br>"));
    lastQueue = key;
  }
}
function meHtml() {
  const a = ME, fp = a.fp, arrived = arrivedAt(a), items = [];
  items.push(`Alt <b>${U.alt(a.altitude || 0)}</b>`, `GS <b>${U.spd(realKt(gsOf(a)))}</b>`, `HDG <b>${pad3(a.heading)}°</b>`);
  if (arrived) items.push(`<b>Arrived at ${esc(arrived)}</b>`);
  else if (a.isOnGround === true) items.push("<b>on ground</b>");
  if (!arrived && fp) {
    const dest = destOf(a), e = etaTo(a, dest);
    if (e) items.push(`<b>${esc(up(fp.arriving))}</b> ${U.dist(e.d)} @ ${pad3(e.brg)}°` + (e.ete != null ? ` · ETE <b>${fmtDur(e.ete)}</b> · ETA <b>${fmtZ(Date.now() + e.ete * 1000)}</b>` : ""));
    else items.push(`${esc(up(fp.departing))} → ${esc(up(fp.arriving))} <span class="mute">(arrival coordinates unavailable)</span>`);
  } else if (!fp) items.push('<span class="mute">no flight plan</span>');
  for (const q of myQueue()) items.push(`Queue <b>#${q.pos}</b> ${stationLabel(q.airport, q.position)} ${esc(q.airport)}`);
  for (const ap of fp ? [up(fp.departing), up(fp.arriving)] : []) { const t = atisData.find((x) => x.airport === ap); if (t) items.push(`ATIS ${esc(ap)} <b>${esc(t.letter)}</b>`); }
  for (const p of proxNow) items.push(`<span class="bad">⚠ ${esc(p.cs)} ${U.dist(p.d)} · ${U.alt(p.dv)}</span>`);
  return `<div class="big">${esc(dc(a))} <span class="mute" style="font-weight:400">${esc(a.aircraftType || "")}</span></div><div class="items">${items.map((i) => `<span>${i}</span>`).join("")}</div>`;
}
function updateMeUI() {
  const bar = $("ibar");
  if (!st.me) { bar.hidden = true; $("meCard").className = "mute"; $("meCard").textContent = "Enter your username to pin your flight."; renderFp(); return; }
  if (!ME) {
    const h = `<span class="mute">Waiting for <b>${esc(st.me)}</b> on the ${server} server…</span>`;
    bar.hidden = false; bar.innerHTML = h; $("meCard").className = "card"; $("meCard").innerHTML = h; renderFp(); return;
  }
  const h = meHtml();
  bar.hidden = false; bar.innerHTML = h; $("meCard").className = "card"; $("meCard").innerHTML = h;
  renderFp();
}
// Flight tab: who is on ATC and what the ATIS says at your departure, arrival and any airports named in your route, plus any Centre (en route) controllers online.
// ATC holders come from the feed; station frequencies come from airport metadata.
function renderFlightAtc() {
  const el = $("fpAtc"), fp = ME?.fp;
  if (!fp) { el.className = "mute"; el.textContent = ME ? "No flight plan received yet." : "Needs your aircraft and a flight plan."; return; }
  const dep = up(fp.departing), arr = up(fp.arriving);
  const via = [...new Set(String(fp.route || "").toUpperCase().split(/[\s,>\-]+/).filter((t) => t && t !== "DCT" && AP[t] && t !== dep && t !== arr))];
  const stops = [["DEP", dep], ...via.map((t) => ["VIA", t]), ["ARR", arr]].filter(([, i]) => i && i !== "N/A");
  const shown = new Set(stops.map(([, i]) => i));
  const posRow = (p) => {
    const dur = p.heldSince ? fmtDur((Date.now() - p.heldSince) / 1000) : "";
    return `<div class="row"><span>${stationLabel(p.airport, p.position)}</span><span>${p.holder ? esc(p.holder) + ` <span class="mute">${dur}</span>` : '<span class="mute">open</span>'}</span></div>`;
  };
  let h = stops.map(([tag, icao]) => {
    const ctl = atcData.filter((p) => p.airport === icao).sort(byAtcName), atis = atisData.find((a) => a.airport === icao);
    return `<div class="card fpa"><div class="row"><span><a class="lnk" data-ap="${esc(icao)}"><b>${esc(icao)}</b></a> <span class="tag">${tag}</span></span><span class="small mute">${atis ? `ATIS <b>${esc(atis.letter)}</b>` : "no ATIS"}</span></div>`
      + (ctl.length ? ctl.map(posRow).join("") : '<div class="mute small">No ATC positions listed</div>')
      + (atis ? `<details><summary>ATIS ${esc(atis.letter)}</summary><pre>${esc((atis.lines || []).join("\n"))}</pre></details>` : "") + "</div>";
  }).join("");
  const ctr = atcData.filter((p) => p.position === "CTR" && p.holder && !shown.has(p.airport)).sort(byAtcName);
  if (ctr.length) h += `<div class="card fpa"><b>Centre (en route) online</b><div class="ctr">${ctr.map((p) => `<div class="row"><span><a class="lnk" data-ap="${esc(p.airport)}">${esc(p.airport)}</a> ${stationLabel(p.airport, p.position)}</span><span>${esc(p.holder)}</span></div>`).join("")}</div></div>`;
  el.className = ""; el.innerHTML = h;
}
function renderFp() {
  renderFlightAtc();
  renderFixHeading();
  const el = $("fpCard"), fp = ME?.fp;
  if (!fp) { el.className = "mute"; el.textContent = ME ? "No flight plan received yet." : "—"; renderFuel(); return; }
  const dep = AP[up(fp.departing)], dest = destOf(ME), e = etaTo(ME, dest);
  el.className = "card";
  el.innerHTML = `<b>${esc(up(fp.departing))}</b> → <b>${esc(up(fp.arriving))}</b> · ${esc(fp.flightrules)} · FL${esc(fp.flightlevel)}<br>
    <span class="mute">${esc(fp.aircraft)} · ${esc(dc(ME))}</span><br>
    <span class="mute">Route:</span> ${esc(fp.route)}
    ${e ? `<hr>Direct ${U.dist(e.d)} · bearing ${pad3(e.brg)}°${e.ete != null ? ` · ETE ${fmtDur(e.ete)}` : ""}` : ""}
    ${!dep || !dest ? `<div class="mute small">Airport coordinates are unavailable for ${!dep ? esc(up(fp.departing)) : ""}${!dep && !dest ? " and " : ""}${!dest ? esc(up(fp.arriving)) : ""}.</div>` : ""}`;
  renderFuel();
}
function renderFixHeading() {
  const input = $("fixHeadingInput"), el = $("fixHeadingResult");
  if (!input || !el) return;
  const code = up(input.value);
  if (!code) { el.className = "mute"; el.textContent = "Enter a fix or airport to see its heading from your aircraft."; return; }
  const isAirport = !!AP[code], target = AP[code] || WP[code];
  if (!target) { el.className = "mute"; el.textContent = `Fix or airport ${code} not found.`; return; }
  if (!ME?.position) { el.className = "mute"; el.textContent = "Set your username and wait for your aircraft position."; return; }
  const distance = dNM(ME.position, target);
  const name = isAirport && APINFO[code]?.name ? ` (${esc(APINFO[code].name)})` : "";
  el.className = "card";
  el.innerHTML = distance === 0
    ? `You are at <b>${esc(code)}</b>${name}.`
    : `Fly heading <b>${pad3(brg(ME.position, target))}°</b> to <b>${esc(code)}</b>${name} · ${U.dist(distance)}`;
}
function renderFuel() {
  const el = $("fuelCard"), fp = ME?.fp;
  if (!fp) { el.className = "mute"; el.textContent = "Needs your aircraft and a flight plan."; return; }
  const dest = destOf(ME), dep = AP[up(fp.departing)];
  let nm = null, sec = null, basis = "";
  const e = etaTo(ME, dest);
  if (e?.ete != null) { nm = e.d; sec = e.ete; basis = "live, from your position and ground speed"; }
  else if (dep && dest && st.cruise > 0) { nm = dNM(dep, dest); sec = (nm / st.cruise) * 3600; basis = `planned, direct at ${U.spd(st.cruise)}`; }
  if (sec == null) { el.className = "mute"; el.textContent = "Airport coordinates are unavailable for the departure or arrival."; return; }
  el.className = "card";
  let h = `${U.dist(nm)} · time ${fmtDur(sec)} <span class="mute">(${basis})</span>`;
  if (st.burn > 0) {
    const trip = (st.burn * sec) / 3600, res = (st.burn * st.reserve) / 60;
    h += `<br>Trip fuel <b>${Math.round(trip).toLocaleString("en")}</b> + ${st.reserve} min reserve ${Math.round(res).toLocaleString("en")} = <b>${Math.round(trip + res).toLocaleString("en")}</b> <span class="mute">(your burn-rate unit)</span>`;
  } else h += '<br><span class="mute">Set a burn rate in Tools to get fuel.</span>';
  el.innerHTML = h;
}
function renderNearest() {
  const ref = ME || A.get(selected), el = $("nearest");
  if (!ref?.position) { el.className = "mute"; el.textContent = "Needs your aircraft (or a selected one)."; return; }
  const list = Object.entries(AP).map(([icao, p]) => ({ icao, ...etaTo(ref, p) })).sort((x, y) => x.d - y.d).slice(0, 5);
  if (!list.length) { el.className = "mute"; el.textContent = "No airport coordinates are available."; return; }
  el.className = "";
  el.innerHTML = `<table><tr><th>Airport</th><th>Brg</th><th>Dist</th><th>ETE</th></tr>${list.map((x) => `<tr><td><a class="lnk" data-ap="${esc(x.icao)}">${esc(x.icao)}</a></td><td>${pad3(x.brg)}°</td><td>${U.dist(x.d)}</td><td>${x.ete != null ? fmtDur(x.ete) : "—"}</td></tr>`).join("")}</table>`;
}

// ---------- selection and detail ----------
function selectAircraft(cs, pan, automatic = false) {
  if (!automatic) autoSelectMeOnMatch = false;
  const prev = selected;
  selected = cs; focus = "cs";
  syncLandingTags();
  const pa = A.get(prev); if (pa) { drawOne(pa); redrawTrail(prev); } // previous flight drops back to its short trail
  const a = A.get(cs);
  if (a) { drawOne(a); redrawTrail(cs); if (pan && a.position) map.panTo(ll(a.position)); } // selected flight shows everything from the gate
  showTab("traffic"); renderDetail(); drawOverlays(); drawVectors(); updateHash();
  if (a) loadFullTrail(cs); // the server may hold more of this flight than the page does: fetch it so the whole trail shows
}
function deselect() {
  autoSelectMeOnMatch = false;
  const prev = selected, p = A.get(prev);
  selected = null;
  syncLandingTags();
  if (p) { drawOne(p); redrawTrail(prev); }
  renderDetail(); drawOverlays(); drawVectors(); updateHash();
}
function renderDetail() {
  const a = A.get(selected), el = $("detail");
  if (!a) { el.className = "mute"; el.textContent = selected ? `${selected} is no longer online.` : "Click an aircraft."; return; }
  const fp = a.fp, e = etaTo(a, destOf(a)), arrived = arrivedAt(a);
  el.className = "card";
  el.innerHTML = `<b>${esc(dc(a))}</b> ${a.isEmergencyOccuring ? '<span class="bad">EMERGENCY</span>' : ""} <a class="lnk small" data-act="clear">clear</a><br>
    ${esc(a.playerName)} · ${esc(a.aircraftType)}<br>
    Alt ${U.alt(a.altitude || 0)} · ${U.spd(realKt(gsOf(a)))} GS<br>
    Hdg ${pad3(a.heading)}° · Wind ${esc(a.wind)}${arrived ? ` · <b>Arrived at ${esc(arrived)}</b>` : a.isOnGround === true ? " · on ground" : ""}
    <hr>
    ${fp ? `${esc(up(fp.departing))} → ${esc(up(fp.arriving))} · ${esc(fp.flightrules)} · FL${esc(fp.flightlevel)}<br><span class="mute">Route: ${esc(fp.route)}</span>${e ? `<br>${U.dist(e.d)} to go${e.ete != null ? ` · ETE ${fmtDur(e.ete)}` : ""}` : ""}` : '<span class="mute">No flight plan received</span>'}`;
}
let emgSeen = new Set(), emgInit = false;
function renderEmg() {
  const list = [...A.values()].filter((a) => a.isEmergencyOccuring);
  for (const a of list) { if (emgInit && !emgSeen.has(a.callsign)) { toast(`🚨 Emergency: <a class="lnk" data-cs="${esc(a.callsign)}">${esc(dc(a))}</a> (${esc(a.aircraftType)})`, "bad", 15000); notify("Emergency", dc(a)); } emgSeen.add(a.callsign); }
  for (const k of [...emgSeen]) if (!list.some((a) => a.callsign === k)) emgSeen.delete(k);
  const el = $("emgFeed");
  if (!list.length) { el.className = "mute"; el.textContent = "None"; return; }
  el.className = "";
  el.innerHTML = list.map((a) => `<div class="card"><a class="lnk" data-cs="${esc(a.callsign)}"><b>${esc(dc(a))}</b></a> ${esc(a.aircraftType)}<br><span class="mute">${esc(a.playerName)} · ${U.alt(a.altitude || 0)}${a.fp ? ` · ${esc(up(a.fp.departing))}→${esc(up(a.fp.arriving))}` : ""}</span></div>`).join("");
}
function renderBusiest() {
  const el = $("busiest");
  const rows = Object.entries(AP).map(([icao, p]) => {
    let t = 0, g = 0;
    for (const a of A.values()) if (a.position && dNM(a.position, p) <= st.radius) { t++; if (a.isOnGround === true) g++; }
    return { icao, t, g };
  }).filter((r) => r.t > 0).sort((x, y) => y.t - x.t).slice(0, 8);
  if (!Object.keys(AP).length) { el.className = "mute"; el.textContent = "Airport coordinates are unavailable."; return; }
  if (!rows.length) { el.className = "mute"; el.textContent = `No traffic within ${U.dist(st.radius)} of any airport.`; return; }
  el.className = "";
  el.innerHTML = `<table><tr><th>Airport</th><th>Total</th><th>Ground</th><th>Air</th></tr>${rows.map((r) => `<tr><td><a class="lnk" data-ap="${r.icao}">${r.icao}</a></td><td>${r.t}</td><td>${r.g}</td><td>${r.t - r.g}</td></tr>`).join("")}</table><div class="mute small">Within ${U.dist(st.radius)} of the airport.</div>`;
}

// ---------- airport card ----------
function selectAirport(icao, pan, automatic = false) {
  if (!automatic) autoSelectMeOnMatch = false;
  selectedAp = up(icao); focus = "ap";
  showTab("airports"); renderApCard(); renderApList(); drawOverlays();
  document.querySelector("aside").scrollTop = 0; // the airport card sits at the top of the pane
  if (pan && AP[selectedAp]) map.panTo(ll(AP[selectedAp]));
  updateHash();
}
function closeAirport() {
  selectedAp = null; if (focus === "ap") focus = selected ? "cs" : null;
  renderApCard(); renderApList(); drawOverlays(); updateHash();
}
function parseAtisWind(atis) {
  if (!atis) return null;
  const t = (atis.lines || [atis.content || ""]).join(" ");
  const m = /WIND[:\s]*(\d{3})\s*(?:\/|@|AT|DEG|°)?\s*(\d{1,3})/i.exec(t) || /\b(\d{3})\/(\d{1,3})\s*KT/i.exec(t);
  return m ? { dir: +m[1], spd: +m[2] } : null;
}
function windInfo(icao, atis) {
  const w = parseAtisWind(atis);
  if (w) return { ...w, src: "ATIS" };
  const ap = AP[icao];
  if (!ap) return null;
  let best = null;
  for (const a of A.values()) {
    if (!a.wind || !a.position) continue;
    const d = dNM(a.position, ap);
    if (d > 25) continue;
    const score = d + (a.altitude || 0) / 2000;
    if (!best || score < best.score) best = { a, d, score };
  }
  if (!best) return null;
  const m = /(\d+)\s*\/\s*(\d+)/.exec(best.a.wind);
  return m ? { dir: +m[1], spd: +m[2], src: `estimate from ${best.a.callsign}, ${U.dist(best.d)} away (not official)` } : null;
}
function renderApCard() {
  const el = $("apCard"), icao = selectedAp;
  el.hidden = !icao;
  if (!icao) { el.innerHTML = ""; return; }
  const ap = AP[icao], info = APINFO[icao], stations = Object.keys(info?.stations || {});
  if (stationFrequency(icao, "CTR") && !stations.includes("CTR")) stations.push("CTR");
  stations.sort();
  const atis = atisData.find((a) => a.airport === icao), ctl = atcData.filter((p) => p.airport === icao);
  const ctrIndex = ctl.findIndex((p) => p.position === "CTR");
  const remoteCtr = (info?.ctrControllers || []).map((code) => atcData.find((p) => up(p.airport) === up(code) && p.position === "CTR" && p.holder)).find(Boolean);
  if (remoteCtr && (ctrIndex < 0 || !ctl[ctrIndex].holder)) {
    const mappedCtr = { ...remoteCtr, airport: icao };
    if (ctrIndex < 0) ctl.push(mappedCtr); else ctl[ctrIndex] = mappedCtr;
  } else if (ctrIndex < 0) ctl.push({ airport: icao, position: "CTR", holder: null });
  ctl.sort(byAtcName);
  let h = `<div class="aphead"><b class="big">${esc(icao)}</b>${info?.name ? `<span class="mute">${esc(info.name)}${info.iata ? ` · ${esc(info.iata)}` : ""}</span>` : ""}${ap ? "" : ' <span class="mute small">coordinates unavailable</span>'}<span class="grow"></span><button type="button" class="ghost icon-button" data-act="apclose" title="Close airport" aria-label="Close airport">${uiIcon("close")}</button></div>`;
  if (stations.length) h += `<div class="mute small">Radio: ${stations.map((position) => stationLabel(icao, position)).join(" · ")}</div>`;
  if (ap && ME?.position) { const e = etaTo(ME, ap); h += `<div>From you: <b>${pad3(e.brg)}°</b> · <b>${U.dist(e.d)}</b>${e.ete != null ? ` · ETE ${fmtDur(e.ete)}` : ""}</div>`; }
  h += "<hr>" + (ctl.length ? ctl.map((p) => {
    const dur = p.heldSince ? fmtDur((Date.now() - p.heldSince) / 1000) : "";
    return `<div class="row"><span>${stationLabel(p.airport, p.position)}</span><span>${p.holder ? esc(p.holder) + ` <span class="mute">${dur}</span>` : '<span class="mute">open</span>'}</span></div>` + (p.queue?.length ? `<div class="mute small">queue: ${p.queue.map((q, i) => `${i + 1}. ${esc(q)}`).join(", ")}</div>` : "");
  }).join("") : '<span class="mute">No ATC positions listed</span>');
  h += "<hr>" + (atis ? `<details open><summary><b>ATIS ${esc(atis.letter)}</b></summary><pre>${esc((atis.lines || []).join("\n"))}</pre></details>` : '<span class="mute">No ATIS</span>');
  const w = windInfo(icao, atis);
  if (w && ap) {
    const rws = (ap.runways || []).map(normRw);
    h += `<hr>Wind <b>${pad3(w.dir)}/${w.spd}</b> <span class="mute small">(${esc(w.src)})</span>`;
    if (rws.length) {
      const rows = rws.map((r) => { const diff = (((w.dir - r.heading + 540) % 360) - 180) * Math.PI / 180; return { ...r, head: Math.round(w.spd * Math.cos(diff)), cross: Math.round(w.spd * Math.sin(diff)) }; });
      const best = Math.max(...rows.map((r) => r.head));
      h += `<table><tr><th>RWY</th><th>Head/tail</th><th>Cross</th></tr>${rows.map((r) => `<tr><td>${esc(r.id)}${r.head === best ? " ★" : ""}</td><td>${r.head >= 0 ? r.head + " head" : -r.head + " tail"}</td><td>${Math.abs(r.cross)} ${r.cross >= 0 ? "from right" : "from left"}</td></tr>`).join("")}</table>`;
    } else h += '<div class="mute small">Add runways in the placement tool for headwind/crosswind.</div>';
  } else if (!w) h += '<hr><span class="mute">No wind information available.</span>';

  const all = [...A.values()];
  const inbound = all.filter((a) => a.isOnGround !== true && up(a.fp?.arriving) === icao).map((a) => ({ a, e: etaTo(a, ap) })).sort((x, y) => (x.e?.d ?? 1e9) - (y.e?.d ?? 1e9));
  const ground = all.filter((a) => a.isOnGround === true && (ap ? a.position && dNM(a.position, ap) <= 2 : up(a.fp?.departing) === icao));
  const link = (a) => `<a class="lnk" data-cs="${esc(a.callsign)}">${esc(dc(a))}</a>${arrivedAt(a) === icao ? ' <b class="ok">Arrived</b>' : ""}`;
  h += `<hr><b>Inbound (${inbound.length})</b>` + (inbound.length ? `<table>${inbound.map(({ a, e }) => `<tr><td>${link(a)}</td><td>${e ? U.dist(e.d) : ""}</td><td>${e?.ete != null ? fmtDur(e.ete) : ""}</td></tr>`).join("")}</table>` : ' <span class="mute">none</span>');
  h += `<br><b>On the ground (${ground.length})</b> ` + (ground.length ? ground.map(link).join(", ") : '<span class="mute">none</span>');
  el.className = "card apcard"; el.innerHTML = h;
}

// ---------- airport list (airports + ATC + ATIS in one place) ----------
// One row per airport: who is on ATC, the ATIS letter, and bearing/distance from you. Pick a row (or a map marker) to open its card above the list.
let apFilter = LS.get("apf", "all"), apListHtml = "";
const byAtcName = (a, b) => Number(!a.holder) - Number(!b.holder)
  || String(a.holder || "").localeCompare(String(b.holder || ""), undefined, { sensitivity: "base" })
  || a.position.localeCompare(b.position);
function syncApFilter() {
  if (!["all", "atc", "route"].includes(apFilter)) apFilter = "all";
  document.querySelectorAll("#apFilter button").forEach((b) => { const on = b.dataset.f === apFilter; b.classList.toggle("on", on); b.setAttribute("aria-pressed", String(on)); });
}
function renderApList() {
  const el = $("apList");
  if (!el) return;
  const fp = ME?.fp, dep = fp ? up(fp.departing) : "", arr = fp ? up(fp.arriving) : "";
  const q = $("apQ").value.trim().toLowerCase();
  const metadataKeys = Object.keys(APINFO).filter((icao) => APINFO[icao].name || APINFO[icao].iata || Object.keys(APINFO[icao].stations || {}).length);
  const keys = new Set([...Object.keys(AP), ...metadataKeys, ...atcData.map((p) => p.airport), ...atisData.map((a) => a.airport), dep, arr]);
  keys.delete(""); keys.delete("N/A");
  let rows = [...keys].map((icao) => {
    const ap = AP[icao];
    return { icao, ap, info: APINFO[icao], ctl: atcData.filter((p) => p.airport === icao).sort(byAtcName), s: staffState(icao), atis: atisData.find((a) => a.airport === icao), e: ME?.position && ap ? etaTo(ME, ap) : null, tag: icao === dep ? "DEP" : icao === arr ? "ARR" : "" };
  });
  const total = rows.length;
  rows = rows.filter((r) => (apFilter !== "atc" || r.s !== "off") && (apFilter !== "route" || r.tag)
    && (!q || r.icao.toLowerCase().includes(q) || String(r.info?.name || "").toLowerCase().includes(q) || String(r.info?.iata || "").toLowerCase().includes(q) || r.ctl.some((p) => String(p.holder || "").toLowerCase().includes(q))));
  rows.sort((x, y) => x.icao.localeCompare(y.icao));
  const chip = (p) => `<span class="chip${p.holder ? (p.position === "TWR" ? " tw" : " gn") : ""}">${stationLabel(p.airport, p.position)}${p.holder ? " " + esc(p.holder) : ""}</span>`;
  let out = rows.map((r) => `<button type="button" class="aprow${r.icao === selectedAp ? " sel" : ""}" data-ap="${esc(r.icao)}">`
    + `<span class="apmain"><i class="d ${r.s}"></i><b class="icao">${esc(r.icao)}</b>${r.info?.name ? `<span class="small mute">${esc(r.info.name)}</span>` : ""}${r.tag ? `<span class="tag">${r.tag}</span>` : ""}<span class="grow"></span>`
    + `<span class="small mute">${r.atis ? `ATIS <b>${esc(r.atis.letter)}</b>` : ""}${r.atis && r.e ? " · " : ""}${r.e ? `${pad3(r.e.brg)}° ${U.dist(r.e.d)}` : ""}</span></span>`
    + `<span class="chips">${r.ctl.length ? r.ctl.map(chip).join("") : '<span class="mute small">No ATC</span>'}</span></button>`).join("");
  if (!rows.length) {
    out = `<div class="empty">${apFilter === "route" ? "Enter your username and file a flight plan to see your departure and arrival here." : apFilter === "atc" ? "No ATC online right now." : "No airports match."}</div>`;
  }
  $("apCount").textContent = `${rows.length} of ${total} airports`;
  if (out !== apListHtml) { apListHtml = out; el.innerHTML = out; } // only touch the page when something changed, so rows do not flicker under the cursor
}
function renderAtcLog() {
  const el = $("atclog");
  if (!atclog.length) { el.className = "mute"; el.textContent = "None yet"; return; }
  el.className = "";
  el.innerHTML = [...atclog].reverse().slice(0, 15).map((l) => {
    const what = l.holder && !l.prev ? `${esc(l.holder)} took over` : !l.holder && l.prev ? `${esc(l.prev)} left` : `${esc(l.prev)} → ${esc(l.holder)}`;
    return `<div class="small"><span class="mute">${fmtZ(l.t)}</span> ${esc(l.airport)} ${stationLabel(l.airport, l.position)}: ${what}</div>`;
  }).join("");
}
// ATIS now lives inside each airport's card (renderApCard), so there is no separate ATIS pane.
const letters = new Map();
let atisInit = false;
function watched() {
  const s = new Set(st.watch.split(/[\s,]+/).filter(Boolean).map(up));
  if (ME?.fp) { s.add(up(ME.fp.departing)); s.add(up(ME.fp.arriving)); }
  return s;
}
function atisCheck(list) {
  const w = watched();
  for (const a of list) {
    const prev = letters.get(a.airport);
    letters.set(a.airport, a.letter);
    if (atisInit && prev !== undefined && prev !== a.letter && w.has(a.airport)) {
      toast(`ATIS <b>${esc(a.airport)}</b> is now <b>${esc(a.letter)}</b> (was ${esc(prev)})`, "warn", 15000);
      notify(`ATIS ${a.airport}`, `Information ${a.letter} is current`);
    }
  }
  atisInit = true;
}
function setBadge(s) {
  const b = $("badge");
  if (!s) return;
  if (!s.upstream) { b.textContent = s.stale[server] ? "offline" : "polling"; b.className = "badge " + (s.stale[server] ? "off" : "stale"); }
  else if (s.stale[server]) { b.textContent = "stale data"; b.className = "badge stale"; }
  else { b.textContent = "live"; b.className = "badge live"; }
}

// ---------- toasts / notifications ----------
function toastPositions(box) {
  return new Map([...box.children].map((el) => [el, el.getBoundingClientRect()]));
}
function animateToastMoves(box, before) {
  if (!Element.prototype.animate || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  for (const el of box.children) {
    const from = before.get(el);
    if (!from || el.classList.contains("leaving")) continue;
    const to = el.getBoundingClientRect(), x = from.left - to.left, y = from.top - to.top;
    if (Math.abs(x) < 0.5 && Math.abs(y) < 0.5) continue;
    el.animate([{ transform: `translate(${x}px, ${y}px)` }, { transform: "translate(0, 0)" }], { duration: 260, easing: "cubic-bezier(.2,.8,.2,1)" });
  }
}
function dismissToast(d) {
  if (!d.isConnected || d.classList.contains("leaving")) return;
  const box = $("toasts");
  d.classList.add("leaving");
  setTimeout(() => {
    if (!d.isConnected) return;
    const before = toastPositions(box);
    d.remove();
    animateToastMoves(box, before);
  }, 180);
}
function toast(html, cls = "", ms = 9000, onClick) {
  const box = $("toasts"), d = document.createElement("div");
  const before = toastPositions(box);
  d.className = "toast " + cls; d.innerHTML = html; d.onclick = (event) => onClick ? onClick(event, d) : dismissToast(d);
  box.appendChild(d);
  while (box.children.length > 5) {
    const oldest = [...box.children].find((item) => !item.classList.contains("update")) || box.firstChild;
    oldest.remove();
  }
  animateToastMoves(box, before);
  if (ms > 0) setTimeout(() => dismissToast(d), ms);
}
function notify(title, body) {
  try { if ("Notification" in window && Notification.permission === "granted" && document.hidden) new Notification(title, { body }); } catch { /* unsupported */ }
}
let updateCheckRunning = false, updateToastShown = false;
async function checkForUpdate() {
  if (updateCheckRunning || updateToastShown) return;
  updateCheckRunning = true;
  try {
    const pageVersion = $("appVersion")?.textContent.trim().replace(/^v/, "");
    if (!pageVersion || pageVersion.includes("__")) return;
    const response = await fetch("/api/health", { cache: "no-store", signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw new Error(`Version check failed (${response.status})`);
    const { version } = await response.json();
    if (typeof version !== "string" || version === pageVersion) return;
    updateToastShown = true;
    toast(`A new version (${esc(version)}) is available. <button type="button" class="toast-action">Reload page</button>`, "update", 0, (event) => {
      if (event.target.closest(".toast-action")) location.reload();
    });
  } catch (error) {
    console.warn("Could not check for app updates", error);
  } finally {
    updateCheckRunning = false;
  }
}

// ---------- update cycle ----------
function afterUpdate(forceHeavy) {
  ME = findMe();
  syncLandingTags();
  $("count").textContent = `${markers.size} of ${A.size} aircraft`;
  if (ME && !meSeen) { meSeen = true; if (st.follow && ME.position) map.setView(ll(ME.position), Math.max(map.getZoom(), -1)); }
  if (!ME) meSeen = false;
  proximityCheck(); queueCheck();
  renderDetail(); renderEmg(); drawVectors(); drawOverlays(); updateMeUI();
  const now = Date.now();
  if (forceHeavy || now - lastHeavy > 3000) { lastHeavy = now; renderBusiest(); renderNearest(); renderApList(); if (selectedAp) renderApCard(); }
  // camera follow is handled every frame in animateFrame()
  resolvePending();
  if (autoSelectMeOnMatch && ME) {
    autoSelectMeOnMatch = false;
    selectAircraft(ME.callsign, true, true);
  }
}
function applyDelta(d) {
  for (const a of d.upsert || []) {
    const previous = A.get(a.callsign);
    const wasMe = ME && a.callsign === ME.callsign;
    A.set(a.callsign, a); recordTrail(a); noteTurn(a);
    if (visible(a)) drawOne(a); else rmMarker(a.callsign);
    if (wasMe) ME = a;
  }
  for (const cs of d.remove || []) { A.delete(cs); rmMarker(cs); dropTrail(cs); turns.delete(cs); }
  afterUpdate(false);
}
function connect() {
  if (landingServer !== server) {
    landingLayer.clearLayers(); landingTags.clear(); landingTagIds.clear();
    landingServer = server;
  }
  if (es) es.close();
  es = new EventSource(`/api/stream?server=${server}`);
  es.addEventListener("snapshot", (e) => {
    const d = JSON.parse(e.data);
    persistTrails(); savedTrails = LS.get(TRAIL_KEY, null); // keep the flights so far: seedTrails() can restore them after the reset below
    A.clear(); turns.clear(); markers.forEach((m) => liveLayer.removeLayer(m)); markers.clear(); trailLayer.clearLayers(); trails.clear(); trailsFor = server;
    if (selected && !d.aircraft.some((a) => a.callsign === selected)) selected = null;
    for (const a of d.aircraft) { A.set(a.callsign, a); recordTrail(a); noteTurn(a); }
    atcData = d.controllers || []; atisData = d.atis || []; atclog = d.atclog || [];
    atisCheck(atisData); ME = findMe();
    drawAll(); drawAirports(); renderApList(); renderAtcLog(); setBadge(d.status);
    afterUpdate(true);
    emgInit = true;
    seedTrails(); // draw the trails that already exist, from the server's history buffer
    bootDone(); // first live data is on the map: lift the loading screen
  });
  es.addEventListener("aircraft", (e) => applyDelta(JSON.parse(e.data)));
  es.addEventListener("landing", (e) => addLandingTag(JSON.parse(e.data)));
  es.addEventListener("controllers", (e) => { atcData = JSON.parse(e.data); renderApList(); drawAirports(); queueCheck(); updateMeUI(); if (selectedAp) renderApCard(); });
  es.addEventListener("atclog", (e) => { atclog = JSON.parse(e.data); renderAtcLog(); });
  es.addEventListener("atis", (e) => { atisData = JSON.parse(e.data); atisCheck(atisData); renderApList(); updateMeUI(); if (selectedAp) renderApCard(); });
  es.addEventListener("status", (e) => setBadge(JSON.parse(e.data)));
  es.onerror = () => { $("badge").textContent = "reconnecting"; $("badge").className = "badge off"; if (!BOOT.done) { bootStage("Live feed unavailable, opening the map", 95); setTimeout(bootDone, 1500); } };
}

// ---------- replay ----------
let replayRangeEdited = false;
function localDateTimeValue(timestamp) {
  const date = new Date(timestamp);
  date.setMinutes(date.getMinutes() - date.getTimezoneOffset());
  return date.toISOString().slice(0, 16);
}
function setReplayDefaultRange() {
  const now = Date.now();
  $("rpFrom").value = localDateTimeValue(now - 24 * 60 * 60 * 1000);
  $("rpTo").value = localDateTimeValue(now);
}
async function loadReplay() {
  $("rpInfo").textContent = "Loading…";
  try {
    const since = new Date($("rpFrom").value).getTime(), until = new Date($("rpTo").value).getTime();
    if (!Number.isFinite(since) || !Number.isFinite(until) || since >= until) {
      $("rpInfo").textContent = "Choose a valid time range.";
      return;
    }
    const query = new URLSearchParams({ server, since: String(since), until: String(until) });
    const response = await fetch(`/api/history?${query}`);
    if (!response.ok) throw new Error(`History request failed (${response.status})`);
    const j = await response.json();
    if (!j.frames.length) { $("rpInfo").textContent = "No frames are available in that time range."; return; }
    exitReplay(true);
    replay = { frames: j.frames, i: j.frames.length - 1, timer: null, interval: j.interval };
    [liveLayer, trailLayer, vecLayer].forEach((g) => map.removeLayer(g)); replayLayer.addTo(map);
    $("rpSlider").max = j.frames.length - 1; $("rpSlider").value = replay.i;
    $("replaybar").hidden = false; $("rpPlay").innerHTML = uiIcon("play"); $("rpPlay").setAttribute("aria-label", "Play replay");
    $("rpInfo").textContent = `${j.frames.length} frames loaded.`;
    $("btnReplay").classList.add("on");
    $("replayControls").hidden = true; $("btnReplay").setAttribute("aria-expanded", "false");
    drawFrame();
  } catch (e) { $("rpInfo").textContent = e instanceof Error ? e.message : "Could not load history."; }
}
function drawFrame() {
  if (!replay) return;
  const f = replay.frames[replay.i];
  replayLayer.clearLayers();
  for (const [cs, v] of Object.entries(f.a)) {
    const live = A.get(cs);
    const fake = { callsign: cs, fp: live?.fp, position: { x: v[0], y: v[1] }, altitude: v[2], heading: v[3], groundSpeed: v[4], isOnGround: !!(v[5] & 1), isEmergencyOccuring: !!(v[5] & 2), aircraftType: live?.aircraftType || "" };
    L.marker(ll(fake.position), { icon: acIcon(fake), interactive: false }).addTo(replayLayer);
  }
  $("rpSlider").value = replay.i;
  $("rpTime").textContent = `${fmtZs(f.t)} · ${fmtDur((Date.now() - f.t) / 1000)} ago`;
}
function toggleReplayPlay() {
  if (!replay) return;
  if (replay.timer) {
    clearInterval(replay.timer); replay.timer = null;
    $("rpPlay").innerHTML = uiIcon("play"); $("rpPlay").setAttribute("aria-label", "Play replay");
    return;
  }
  if (replay.i >= replay.frames.length - 1) replay.i = 0;
  $("rpPlay").innerHTML = uiIcon("pause"); $("rpPlay").setAttribute("aria-label", "Pause replay");
  replay.timer = setInterval(() => {
    if (replay.i >= replay.frames.length - 1) { toggleReplayPlay(); return; }
    replay.i++; drawFrame();
  }, Math.max(60, replay.interval / +$("rpSpeed").value));
}
function exitReplay(silent) {
  if (!replay) return;
  clearInterval(replay.timer); replay = null;
  map.removeLayer(replayLayer); replayLayer.clearLayers();
  [trailLayer, vecLayer, liveLayer].forEach((g) => g.addTo(map));
  $("replaybar").hidden = true;
  $("btnReplay").classList.remove("on");
  if (!silent) { drawAll(); $("rpInfo").textContent = ""; }
}

// ---------- share links ----------
function updateHash() {
  const p = [];
  if (focus === "ap" && selectedAp) p.push("ap=" + selectedAp);
  else if (selected) p.push("cs=" + encodeURIComponent(selected));
  if (server === "event") p.push("srv=event");
  history.replaceState(null, "", p.length ? "#" + p.join("&") : location.pathname + location.search);
}
function parseHash() {
  const o = {};
  for (const kv of location.hash.slice(1).split("&")) { const [k, v] = kv.split("="); if (k) o[k] = decodeURIComponent(v || ""); }
  return o;
}
function resolvePending() {
  if (!pending) return;
  if (pending.cs && A.has(pending.cs)) { selectAircraft(pending.cs, true, true); pending = null; }
  else if (pending.ap) { selectAirport(pending.ap, true, true); pending = null; }
  else if (Date.now() - pending.t > 20000) pending = null;
}
function applyHash(initial) {
  const h = parseHash();
  const sv = h.srv === "event" ? "event" : "main";
  if (sv !== server) { server = sv; $("srv").value = sv; if (!initial) connect(); }
  pending = h.cs ? { cs: h.cs, t: Date.now() } : h.ap ? { ap: up(h.ap), t: Date.now() } : null;
}

// ---------- UI wiring ----------
function showTab(name) { if (name === "tools") name = "settings"; // the Tools tab is now part of Settings
  document.querySelectorAll("#tabs button").forEach((b) => b.classList.toggle("on", b.dataset.tab === name));
  document.querySelectorAll("section[data-pane]").forEach((s) => { s.hidden = s.dataset.pane !== name; });
}
function syncFollowUI() { $("followChk").checked = st.follow; $("btnFollow").classList.toggle("on", st.follow); $("btnFollow").setAttribute("aria-pressed", String(!!st.follow)); }
// keyboard shortcuts: / search, F follow, 0 fit map, Esc close a panel or clear selection
function bindKeys() {
  document.addEventListener("keydown", (e) => {
    const tag = (e.target.tagName || "").toLowerCase(), typing = tag === "input" || tag === "textarea" || tag === "select";
    if (e.key === "Escape") {
      if (typing) { e.target.blur(); return; }
      if (selected) deselect(); else if (selectedAp) closeAirport();
      return;
    }
    if (typing || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === "/") { e.preventDefault(); showTab("traffic"); $("q").focus(); $("q").select(); }
    else if (e.key === "f" || e.key === "F") $("btnFollow").click();
    else if (e.key === "0") $("btnFit").click();
  });
}
// friendly empty/zero states for the traffic list
function updateEmptyState() {
  const n = markers.size, total = A.size;
  $("count").textContent = total ? `${n} of ${total} aircraft shown` : "No aircraft online on this server";
}
function bind(id, key, kind, after) {
  const el = $(id);
  if (kind === "chk") el.checked = !!st[key]; else el.value = st[key];
  el.addEventListener("change", () => {
    save(key, kind === "chk" ? el.checked : kind === "num" ? (+el.value || 0) : el.value);
    if (after) after();
  });
}
function bindUI() {
  document.querySelectorAll("#tabs button").forEach((b) => b.addEventListener("click", () => showTab(b.dataset.tab)));
  $("srv").onchange = (e) => { server = e.target.value; selected = null; updateHash(); connect(); };
  ["q", "fe", "fa"].forEach((id) => $(id).addEventListener("input", drawAll));
  const directOptions = [...new Set([...Object.keys(WP), ...Object.keys(AP)])].sort();
  $("fixHeadingOptions").innerHTML = directOptions.map((code) => {
    return `<option value="${esc(code)}"></option>`;
  }).join("");
  $("fixHeadingInput").addEventListener("input", renderFixHeading);
  // airports: search, filter, and Enter to open the first match
  $("apQ").addEventListener("input", renderApList);
  $("apQ").addEventListener("keydown", (e) => { if (e.key === "Enter") { const first = $("apList").querySelector("[data-ap]"); if (first) selectAirport(first.dataset.ap, true); } });
  $("apFilter").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-f]");
    if (!b) return;
    apFilter = b.dataset.f; LS.set("apf", apFilter);
    syncApFilter(); renderApList(); drawAirports();
  });
  syncApFilter();
  document.addEventListener("click", (e) => {
    const t = e.target.closest("[data-cs],[data-ap],[data-act]");
    if (!t) return;
    if (t.dataset.cs) selectAircraft(t.dataset.cs, true);
    else if (t.dataset.ap) selectAirport(t.dataset.ap, true);
    else if (t.dataset.act === "clear") deselect();
    else if (t.dataset.act === "apclose") closeAirport();
  });

  // my aircraft
  $("meName").value = st.me;
  const setMe = () => { save("me", $("meName").value.trim()); autoSelectMeOnMatch = !!st.me; meSeen = false; lastQueue = null; afterUpdate(true); drawAll(); };
  $("meSave").onclick = setMe;
  $("meName").addEventListener("keydown", (e) => { if (e.key === "Enter") setMe(); });
  bind("followChk", "follow", "chk", () => { syncFollowUI(); if (st.follow && ME?.position) map.panTo(ll(ME.position)); });
  $("btnFollow").onclick = () => { save("follow", !st.follow); syncFollowUI(); if (st.follow && ME?.position) map.setView(ll(ME.position), Math.max(map.getZoom(), -1)); };
  $("btnFit").onclick = () => { const b = JSON.parse(map.getContainer().dataset.bounds); map.fitBounds(b); };
  syncFollowUI();

  // settings
  bind("setTheme", "theme", "sel", () => { document.documentElement.dataset.theme = st.theme; });
  bind("setUnits", "units", "sel", () => { drawAll(); afterUpdate(true); });
  bind("setCallsign", "callsign", "sel", () => { drawAll(); if (replay) drawFrame(); afterUpdate(true); });
  // airspace overlay: a quick button on the map toggles it; the settings panel only has the opacity slider (moves live while dragging)
  const syncAirspace = () => {
    const o = mapImage?.airspace; if (!o) return;
    o.setOpacity((+st.airspaceOpacity || 0) / 100);
    if (st.airspace) o.addTo(map); else map.removeLayer(o);
    $("btnAirspace").classList.toggle("on", !!st.airspace); $("btnAirspace").setAttribute("aria-pressed", String(!!st.airspace));
    $("setAirspaceOp").disabled = !st.airspace;
  };
  bind("setAirspaceOp", "airspaceOpacity", "num", syncAirspace);
  $("setAirspaceOp").addEventListener("input", (e) => mapImage?.airspace?.setOpacity((+e.target.value || 0) / 100));
  $("btnAirspace").onclick = () => { save("airspace", !st.airspace); syncAirspace(); };
  syncAirspace();
  bind("setLabels", "labels", "sel", drawAll);
  bind("setLabelSize", "labelSize", "sel", applyScales);
  bind("setIconSize", "iconSize", "sel", applyScales);
  applyScales();
  const syncFixes = () => {
    $("btnFixes").classList.toggle("on", !!st.fixes);
    $("btnFixes").setAttribute("aria-pressed", String(!!st.fixes));
    drawWaypoints();
  };
  $("btnFixes").onclick = () => { save("fixes", !st.fixes); syncFixes(); };
  syncFixes();
  bind("setFixTextSize", "fixTextSize", "num", applyFixTextSize);
  $("setFixTextSize").addEventListener("input", (e) => applyFixTextSize(+e.target.value));
  applyFixTextSize();
  bind("setFixColor", "fixColor", "sel", applyFixColor);
  $("setFixColor").addEventListener("input", (e) => applyFixColor(e.target.value));
  applyFixColor();
  bind("setGround", "ground", "chk", drawAll);
  bind("setTagKeep", "tagKeep", "chk", () => { if (st.tagKeep) persistTags(); else LS.set("tags", null); });
  bind("setVec", "vec", "sel", drawVectors);
  bind("setTurn", "turnVec", "chk", drawVectors);
  bind("setTrails", "trails", "chk", applyTrails);
  bind("setTrailLen", "trailLen", "num", applyTrails);
  bind("setRadius", "radius", "num", renderBusiest);
  bind("setProxNm", "proxNm", "num", () => afterUpdate(false));
  bind("setProxFt", "proxFt", "num", () => afterUpdate(false));
  bind("setWatch", "watch", "sel");
  bind("setBurn", "burn", "num", renderFuel);
  bind("setReserve", "reserve", "num", renderFuel);
  bind("setCruise", "cruise", "num", renderFuel);
  document.documentElement.dataset.theme = st.theme;
  $("btnNotify").onclick = async () => {
    if (!("Notification" in window)) { toast("This browser does not support notifications."); return; }
    const r = await Notification.requestPermission();
    toast(r === "granted" ? "Notifications enabled (shown when this tab is in the background)." : "Notifications were not allowed.");
  };

  // replay / share
  const replayControls = $("replayControls");
  setReplayDefaultRange();
  $("rpFrom").addEventListener("input", () => { replayRangeEdited = true; $("rpInfo").textContent = ""; });
  $("rpTo").addEventListener("input", () => { replayRangeEdited = true; $("rpInfo").textContent = ""; });
  $("btnReplay").onclick = () => {
    const opening = replayControls.hidden;
    if (opening) {
      if (!replayRangeEdited) setReplayDefaultRange();
      $("rpInfo").textContent = "";
    }
    replayControls.hidden = !replayControls.hidden;
    $("btnReplay").setAttribute("aria-expanded", String(!replayControls.hidden));
    if (opening) $("rpFrom").focus();
  };
  $("rpClose").onclick = () => { replayControls.hidden = true; $("btnReplay").setAttribute("aria-expanded", "false"); $("btnReplay").focus(); };
  $("rpLoad").onclick = loadReplay;
  $("rpPlay").onclick = toggleReplayPlay;
  $("rpLive").onclick = () => exitReplay(false);
  $("rpSlider").addEventListener("input", (e) => { if (replay) { replay.i = +e.target.value; drawFrame(); } });
  $("btnShare").onclick = async () => {
    try { await navigator.clipboard.writeText(location.href); toast("Link copied. It centres on the selected aircraft or airport."); }
    catch { toast("Copy this link: " + esc(location.href)); }
  };
  window.addEventListener("hashchange", () => { applyHash(false); resolvePending(); });

  setInterval(() => { renderApList(); if (selectedAp) renderApCard(); }, 30000); // refresh "time on position"
}

(async function init() {
  bootStage("Starting up", 8);
  const h = parseHash();
  if (h.srv === "event") { server = "event"; $("srv").value = "event"; }
  bootStage("Loading airports and waypoints", 20);
  await loadConfig();
  // need the real pixel size so the map keeps its proportions: tiled maps carry it in meta.json, so the big image is never downloaded just to measure it
  bootStage("Loading the map", 38);
  TILES = await loadTileMeta();
  if (TILES) { IMG.w = TILES.w; IMG.h = TILES.h; }
  else { const img = await loadImage("assets/map.png"); if (img) { IMG.w = img.naturalWidth; IMG.h = img.naturalHeight; } }
  bootStage("Drawing the airspace", 60);
  buildMap();
  requestAnimationFrame(animateFrame);
  drawAirports(); drawWaypoints();
  bootStage("Setting up controls", 76);
  bindUI();
  window.__uiReady = true; if (typeof initEnhancements === "function") initEnhancements(); // sidebar, settings and tools UI, coords (ux.js)
  applyHash(true);
  bootStage("Connecting to live traffic", 88);
  connect();
  checkForUpdate();
  setInterval(checkForUpdate, 60000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) checkForUpdate(); });
})();
