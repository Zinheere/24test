import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";

const env = process.env;
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const WEB = path.join(ROOT, "web");
const APP_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version;
const historyMin = env.HISTORY_MINUTES == null || env.HISTORY_MINUTES.trim() === "" ? Infinity : Number(env.HISTORY_MINUTES);
if (!(historyMin > 0)) throw new Error("HISTORY_MINUTES must be a positive number when set");
function configuredPublicUrl(value) {
  if (!value) return "";
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.pathname !== "/" || url.search || url.hash)
    throw new Error("PUBLIC_URL must be an origin such as https://map.example.com");
  return url.origin;
}
const C = {
  port: +env.PORT || 3000,
  publicUrl: configuredPublicUrl(env.PUBLIC_URL || env.RENDER_EXTERNAL_URL || ""),
  wss: env.UPSTREAM_WSS || "wss://24data.ptfs.app/wss",
  rest: env.UPSTREAM_REST || "https://24data.ptfs.app",
  every: +env.BROADCAST_INTERVAL_MS || 1000,
  stale: +env.STALE_AFTER_MS || 10000,
  fpTtl: (+env.FLIGHTPLAN_TTL_MIN || 30) * 60000,
  dataDir: env.DATA_DIR || path.join(ROOT, "data"),
  historyMin,
  historyEvery: +env.HISTORY_INTERVAL_MS || 5000,
  keepAlive: (env.KEEPALIVE_URL || env.RENDER_EXTERNAL_URL || "").replace(/\/$/, ""),
};

// ---------- state store ----------
const S = {
  main: { aircraft: {}, updatedAt: null },
  event: { aircraft: {}, updatedAt: null },
  plans: new Map(), // robloxName -> plan
  controllers: [],
  controllersInit: false,
  atclog: [], // recent staffing changes, newest last
  atis: new Map(), // airport -> ATIS
  wsUp: false,
};
const dirty = { main: false, event: false };
let plansDirty = false;
const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);

function setAircraft(server, d, s) {
  if (!isObj(d)) return;
  updateLandingHistory(server, S[server].aircraft, d);
  S[server] = { aircraft: d, updatedAt: s || new Date().toISOString() };
  dirty[server] = true;
}

function setControllers(d) {
  if (!Array.isArray(d)) return;
  // log staffing changes (skip the very first load, which is just the initial state)
  if (S.controllersInit) {
    const key = (p) => `${p.airport}|${p.position}`;
    const prev = new Map(S.controllers.map((p) => [key(p), p]));
    const now = Date.now();
    for (const p of d) {
      const o = prev.get(key(p));
      const before = o?.holder ?? null;
      const after = p.holder ?? null;
      if (before !== after) S.atclog.push({ t: now, airport: p.airport, position: p.position, holder: after, prev: before });
    }
    if (S.atclog.length > 150) S.atclog.splice(0, S.atclog.length - 150);
  }
  S.controllersInit = true;
  S.controllers = d;
  emit("controllers", d);
  emit("atclog", S.atclog);
}
function setAtis(d) {
  const list = Array.isArray(d) ? d : [d];
  for (const a of list) if (isObj(a) && a.airport) S.atis.set(a.airport, a);
  emit("atis", [...S.atis.values()]);
}
let saveTimer = null; // pending save of the flight plans, see setPlan()
function setPlan(server, d) {
  if (!isObj(d) || !d.robloxName) return;
  const now = Date.now();
  S.plans.set(d.robloxName, { ...d, server, receivedAt: now, lastSeen: now });
  dirty[server] = true;
  plansDirty = true;
  // save soon after a plan arrives, not only on the 30 s timer: a restart (or a hard kill, which skips the exit handlers) must not lose plans that were just filed
  if (!saveTimer) saveTimer = setTimeout(() => { saveTimer = null; savePlans(); }, 1500);
}
const pubPlan = (p) =>
  p && {
    robloxName: p.robloxName,
    callsign: p.callsign,
    realcallsign: p.realcallsign,
    aircraft: p.aircraft,
    flightrules: p.flightrules,
    departing: p.departing,
    arriving: p.arriving,
    route: p.route,
    flightlevel: p.flightlevel,
  };
function view(server) {
  const byCs = new Map();
  for (const p of S.plans.values()) if (p.realcallsign) byCs.set(p.realcallsign, p);
  return Object.entries(S[server].aircraft).map(([callsign, a]) => ({
    callsign,
    ...a,
    fp: pubPlan(S.plans.get(a.playerName) || byCs.get(callsign) || null),
  }));
}
const isStale = (server) => !S[server].updatedAt || Date.now() - Date.parse(S[server].updatedAt) > C.stale;
const status = () => ({ upstream: S.wsUp, polling: !S.wsUp, stale: { main: isStale("main"), event: isStale("event") } });

// ---------- flight plan persistence ----------
const PLANS_FILE = path.join(C.dataDir, "flightplans.json");
function writeData(file, value, label) {
  try {
    fs.mkdirSync(C.dataDir, { recursive: true });
    const tmp = file + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(value));
    fs.renameSync(tmp, file);
    return true;
  } catch (e) {
    console.log(`[${label}] save failed:`, e.message);
    return false;
  }
}
function readData(file, label) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); }
  catch (e) {
    if (e.code !== "ENOENT") console.log(`[${label}] restore failed:`, e.message);
    return null;
  }
}
function loadPlans() {
  const arr = readData(PLANS_FILE, "plans");
  if (arr === null) return;
  if (!Array.isArray(arr)) { console.log("[plans] restore skipped: expected an array"); return; }
  const now = Date.now();
  let n = 0;
  for (const p of arr) {
    if (p?.robloxName && now - (p.receivedAt || 0) < 6 * 3600000) {
      S.plans.set(p.robloxName, { ...p, lastSeen: now }); // grace period before the TTL sweep applies
      n++;
    }
  }
  console.log(`[plans] restored ${n} flight plans`);
}
function savePlans() {
  if (!plansDirty) return;
  if (writeData(PLANS_FILE, [...S.plans.values()], "plans")) plansDirty = false;
}
setInterval(savePlans, 30000);
for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => { savePlans(); savePlaneHistory(); process.exit(0); });

// drop flight plans whose pilot has been gone for FLIGHTPLAN_TTL_MIN
setInterval(() => {
  const now = Date.now();
  const online = new Set([...Object.values(S.main.aircraft), ...Object.values(S.event.aircraft)].map((a) => a.playerName));
  for (const [k, p] of S.plans) {
    if (online.has(k)) p.lastSeen = now;
    else if (now - p.lastSeen > C.fpTtl) { S.plans.delete(k); plansDirty = true; }
  }
}, 60000);

// ---------- flight tracks ----------
// When HISTORY_MINUTES is set, the history buffer is capped; each aircraft's own track is
// therefore kept for as long as it stays online (capped), and the client asks for it when a flight is selected so the whole trail shows.
// point = [t, x, y, groundSpeed, flags, altitude], flags: 1 = on ground, 2 = emergency
const TRACK_CAP = 6000; // same as TRAIL_CAP in web/app.js: about 8 h at one point per 5 s
const TRACK_KEEP_MS = 10 * 60000; // an aircraft that has been gone this long loses its track
const tracks = { main: new Map(), event: new Map() }; // callsign -> { player, pts, seen }
const TRACKS_FILE = path.join(C.dataDir, "tracks.json");
let tracksDirty = false;
setInterval(() => {
  const now = Date.now();
  for (const sv of ["main", "event"]) {
    const m = tracks[sv];
    if (!isStale(sv)) {
      for (const [cs, p] of Object.entries(S[sv].aircraft)) {
        if (!p?.position) continue;
        const x = Math.round(p.position.x), y = Math.round(p.position.y), player = p.playerName || "";
        const gs = Math.round(p.groundSpeed ?? p.speed ?? 0), alt = Math.round(Number(p.altitude) || 0);
        const fl = (p.isOnGround === true ? 1 : 0) | (p.isEmergencyOccuring ? 2 : 0);
        let tr = m.get(cs);
        const lp = tr?.pts[tr.pts.length - 1];
        // a different player, or a huge jump, means the callsign was reused: start a new track
        if (!tr || tr.player !== player || (lp && Math.abs(lp[1] - x) + Math.abs(lp[2] - y) > 5000)) { tr = { player, pts: [], seen: now }; m.set(cs, tr); }
        tr.seen = now;
        tracksDirty = true;
        const n = tr.pts.length, last = tr.pts[n - 1], prev = tr.pts[n - 2];
        const near = (q) => q && Math.abs(q[1] - x) + Math.abs(q[2] - y) < 8;
        // standing still: keep only the first and the latest sample, so a long wait at the gate takes two points but the client can still see how long it lasted
        if (gs < 1 && last && prev && last[3] < 1 && prev[3] < 1 && near(last) && near(prev)) { last[0] = now; last[4] = fl; last[5] = alt; continue; }
        tr.pts.push([now, x, y, gs, fl, alt]);
        if (tr.pts.length > TRACK_CAP) tr.pts.splice(0, tr.pts.length - TRACK_CAP);
      }
    }
    for (const [cs, tr] of m) if (now - tr.seen > TRACK_KEEP_MS) { m.delete(cs); tracksDirty = true; }
  }
}, C.historyEvery);

// ---------- replay history buffer ----------
// frame = { t, a: { callsign: [x, y, alt, hdg, groundSpeed, flags] } }, flags: 1 = on ground, 2 = emergency
const hist = { main: [], event: [] };
const landingHistory = { main: [], event: [] };
const landingSamples = { main: new Map(), event: new Map() };
const HISTORY_FILE = path.join(C.dataDir, "history.json");
let historyDirty = false;
let historySaveTimer = null;
const LANDING_WINDOW_MS = 12000;
function landingFpm(samples, now) {
  const pts = samples.filter((p) => now - p.t <= LANDING_WINDOW_MS);
  if (pts.length < 2 || pts[pts.length - 1].t - pts[0].t < 2000) return null;
  const t0 = pts[0].t, meanT = pts.reduce((sum, p) => sum + (p.t - t0), 0) / pts.length;
  const meanAlt = pts.reduce((sum, p) => sum + p.alt, 0) / pts.length;
  let covariance = 0, variance = 0;
  for (const p of pts) {
    const dt = (p.t - t0) - meanT;
    covariance += dt * (p.alt - meanAlt);
    variance += dt * dt;
  }
  return variance ? (covariance / variance) * 60000 : null;
}
function scheduleHistorySave() {
  if (historySaveTimer) return;
  historySaveTimer = setTimeout(() => { historySaveTimer = null; savePlaneHistory(); }, 1500);
}
function saveLanding(server, a, fpm, now) {
  const x = Number(a.position?.x), y = Number(a.position?.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return;
  const callsign = String(a.callsign || "");
  const player = String(a.playerName || "");
  if (!callsign) return;
  const item = { id: `${now}:${callsign}:${player}`, t: now, callsign, player, position: { x, y }, fpm: Math.round(fpm) };
  const entries = landingHistory[server];
  entries.push(item);
  const cutoff = now - C.historyMin * 60000;
  while (entries.length && entries[0].t < cutoff) entries.shift();
  historyDirty = true;
  scheduleHistorySave();
  emitToServer(server, "landing", item);
}
function updateLandingHistory(server, previous, current, now = Date.now()) {
  const samplesByCallsign = landingSamples[server], present = new Set();
  for (const [callsign, a] of Object.entries(current)) {
    present.add(callsign);
    let samples = samplesByCallsign.get(callsign) || [];
    if (previous[callsign]?.isOnGround === false && a.isOnGround === true) {
      const fpm = landingFpm(samples, now);
      if (fpm !== null && Number.isFinite(fpm)) saveLanding(server, { ...a, callsign }, fpm, now);
    }
    samples = samples.filter((p) => now - p.t <= LANDING_WINDOW_MS);
    const altitude = a.altitude == null ? NaN : Number(a.altitude);
    if (a.isOnGround === true) samples = [];
    else if (Number.isFinite(altitude)) samples.push({ t: now, alt: altitude });
    samplesByCallsign.set(callsign, samples);
  }
  for (const callsign of samplesByCallsign.keys()) if (!present.has(callsign)) samplesByCallsign.delete(callsign);
}
setInterval(() => {
  const now = Date.now();
  for (const sv of ["main", "event"]) {
    const ac = S[sv].aircraft;
    const keys = Object.keys(ac);
    if (!keys.length || isStale(sv)) continue;
    const a = {};
    for (const k of keys) {
      const p = ac[k];
      if (!p?.position) continue;
      a[k] = [
        Math.round(p.position.x), Math.round(p.position.y), Math.round(p.altitude || 0),
        Math.round(p.heading || 0), Math.round(p.groundSpeed ?? p.speed ?? 0),
        (p.isOnGround === true ? 1 : 0) | (p.isEmergencyOccuring ? 2 : 0),
      ];
    }
    hist[sv].push({ t: now, a });
    historyDirty = true;
    const cutoff = now - C.historyMin * 60000;
    while (hist[sv].length && hist[sv][0].t < cutoff) hist[sv].shift();
  }
}, C.historyEvery);

function loadPlaneHistory() {
  const now = Date.now(), trackData = readData(TRACKS_FILE, "tracks"), historyData = readData(HISTORY_FILE, "history");
  let trackCount = 0, frameCount = 0;
  for (const sv of ["main", "event"]) {
    if (Array.isArray(trackData?.[sv])) for (const entry of trackData[sv]) {
      if (!Array.isArray(entry) || entry.length !== 2) continue;
      const [cs, tr] = entry;
      if (typeof cs !== "string" || !tr || typeof tr.player !== "string" || !Number.isFinite(tr.seen) || !Array.isArray(tr.pts) || now - tr.seen > TRACK_KEEP_MS) continue;
      const pts = tr.pts.filter((p) => Array.isArray(p) && p.length >= 5 && p.slice(0, 5).every(Number.isFinite)).slice(-TRACK_CAP);
      if (!pts.length) continue;
      tracks[sv].set(cs, { player: tr.player, pts, seen: tr.seen });
      trackCount++;
    }
    if (Array.isArray(historyData?.[sv])) {
      const cutoff = now - C.historyMin * 60000;
      const frames = historyData[sv].filter((f) => f && Number.isFinite(f.t) && f.t >= cutoff && f.a && typeof f.a === "object" && !Array.isArray(f.a));
      hist[sv] = Number.isFinite(C.historyMin) ? frames.slice(-Math.ceil(C.historyMin * 60000 / C.historyEvery)) : frames;
      frameCount += hist[sv].length;
    }
    if (Array.isArray(historyData?.landings?.[sv])) {
      const cutoff = now - C.historyMin * 60000;
      landingHistory[sv] = historyData.landings[sv].filter((item) =>
        item && typeof item.id === "string" && Number.isFinite(item.t) && item.t >= cutoff &&
        typeof item.callsign === "string" && typeof item.player === "string" &&
        isObj(item.position) && Number.isFinite(item.position.x) && Number.isFinite(item.position.y) &&
        Number.isFinite(item.fpm));
    }
  }
  console.log(`[history] restored ${trackCount} tracks and ${frameCount} replay frames`);
}
function savePlaneHistory() {
  if (tracksDirty && writeData(TRACKS_FILE, Object.fromEntries(Object.entries(tracks).map(([sv, map]) => [sv, [...map.entries()]])), "tracks"))
    tracksDirty = false;
  if (historyDirty && writeData(HISTORY_FILE, { ...hist, landings: landingHistory }, "history")) historyDirty = false;
}
setInterval(savePlaneHistory, 30000);

// ---------- upstream: WebSocket ----------
const backoff = [5000, 10000, 30000];
let attempt = 0;
function connect() {
  const ws = new WebSocket(C.wss); // ws sends no Origin header by default
  ws.on("open", () => {
    S.wsUp = true;
    attempt = 0;
    console.log("[ws] connected");
  });
  ws.on("message", (raw) => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    const { t, d, s } = m || {};
    switch (t) {
      case "ACFT_DATA": setAircraft("main", d, s); break;
      case "EVENT_ACFT_DATA": setAircraft("event", d, s); break;
      case "FLIGHT_PLAN": setPlan("main", d); break;
      case "EVENT_FLIGHT_PLAN": setPlan("event", d); break;
      case "CONTROLLERS": setControllers(d); break;
      case "ATIS": setAtis(d); break;
      default: break; // ignore unknown types
    }
  });
  const down = () => {
    if (!S.wsUp && ws._handled) return;
    ws._handled = true;
    S.wsUp = false;
    const wait = backoff[Math.min(attempt++, backoff.length - 1)];
    console.log(`[ws] down, retrying in ${wait / 1000}s`);
    setTimeout(connect, wait);
  };
  ws.on("close", down);
  ws.on("error", (e) => { console.log("[ws] error:", e.message); try { ws.terminate(); } catch {} });
}

// ---------- upstream: REST bootstrap + fallback ----------
async function getJSON(p) {
  const r = await fetch(C.rest + p, { signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error(`${p} -> ${r.status}`);
  return r.json();
}
async function withRetry(fn, label) {
  for (let i = 0; i < 5; i++) {
    try { return await fn(); } catch (e) {
      console.log(`[rest] ${label} failed: ${e.message}`);
      await new Promise((r) => setTimeout(r, backoff[Math.min(i, 2)]));
    }
  }
}
const pollControllers = async () => setControllers(await getJSON("/controllers"));
const pollAtis = async () => setAtis(await getJSON("/atis"));
async function bootstrap() {
  await Promise.all([withRetry(pollControllers, "controllers"), withRetry(pollAtis, "atis")]);
}
let tick = 0;
setInterval(async () => {
  if (S.wsUp) return;
  tick++;
  try {
    setAircraft("main", await getJSON("/acft-data"));
    setAircraft("event", await getJSON("/acft-data/event"));
    if (tick % 2 === 0) { await pollControllers(); await pollAtis(); }
  } catch (e) { console.log("[poll]", e.message); }
}, 3000);

// ---------- keep-alive (Render free instances sleep after ~15 min without inbound traffic) ----------
if (C.keepAlive) {
  setInterval(() => fetch(C.keepAlive + "/api/health", { signal: AbortSignal.timeout(8000) }).catch(() => {}), 10 * 60000);
  console.log(`[keepalive] pinging ${C.keepAlive}/api/health every 10 min`);
}

// ---------- fan-out: SSE with changed-only aircraft updates ----------
const clients = new Set();
const send = (c, ev, data) => c.res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`);
const emit = (ev, data) => { for (const c of clients) send(c, ev, data); };
const emitToServer = (server, ev, data) => { for (const c of clients) if (c.server === server) send(c, ev, data); };

// what every client of a server has last been told: callsign -> { j: json, o: object }
const base = { main: new Map(), event: new Map() };
function rebuildBase(server) {
  const m = new Map();
  for (const a of view(server)) m.set(a.callsign, { j: JSON.stringify(a), o: a });
  base[server] = m;
}
function diff(server) {
  const cur = new Map();
  const upsert = [];
  for (const a of view(server)) {
    const j = JSON.stringify(a);
    cur.set(a.callsign, { j, o: a });
    const p = base[server].get(a.callsign);
    if (!p || p.j !== j) upsert.push(a);
  }
  const remove = [];
  for (const k of base[server].keys()) if (!cur.has(k)) remove.push(k);
  base[server] = cur;
  return { upsert, remove };
}
const snapshot = (server) => ({
  aircraft: [...base[server].values()].map((v) => v.o),
  updatedAt: S[server].updatedAt,
  controllers: S.controllers,
  atis: [...S.atis.values()],
  atclog: S.atclog,
  status: status(),
});

setInterval(() => {
  for (const sv of ["main", "event"]) {
    const subs = [...clients].filter((c) => c.server === sv);
    if (!subs.length || !dirty[sv]) continue;
    const { upsert, remove } = diff(sv);
    if (upsert.length || remove.length) {
      const payload = { delta: true, upsert, remove, updatedAt: S[sv].updatedAt };
      for (const c of subs) send(c, "aircraft", payload);
    }
  }
  dirty.main = dirty.event = false;
  const st = status();
  for (const c of clients) send(c, "status", st); // also acts as the SSE keep-alive
}, C.every);

// ---------- HTTP ----------
const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".svg": "image/svg+xml", ".json": "application/json" };
const json = (res, code, body) => { res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end(JSON.stringify(body)); };
const htmlAttr = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
function requestOrigin(req) {
  const host = String(req.headers["x-forwarded-host"] || req.headers.host || "").split(",")[0].trim();
  if (!host) return "";
  const forwardedProto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
  const scheme = forwardedProto === "https" || (!forwardedProto && req.socket.encrypted) ? "https" : "http";
  try {
    const url = new URL(`${scheme}://${host}`);
    return url.username || url.password || url.host.toLowerCase() !== host.toLowerCase() ? "" : url.origin;
  } catch { return ""; }
}

http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  const server = url.searchParams.get("server") === "event" ? "event" : "main";

  if (url.pathname === "/api/health")
    return json(res, 200, {
      version: APP_VERSION,
      ...status(),
      lastUpdate: { main: S.main.updatedAt, event: S.event.updatedAt },
      clients: clients.size, flightPlans: S.plans.size,
      history: { main: hist.main.length, event: hist.event.length },
    });
  if (url.pathname === "/api/snapshot") { if (!base[server].size) rebuildBase(server); return json(res, 200, snapshot(server)); }
  if (url.pathname === "/api/history") {
    const now = Date.now(), sinceParam = url.searchParams.get("since"), untilParam = url.searchParams.get("until");
    const minutes = Math.min(+url.searchParams.get("minutes") || 30, C.historyMin);
    const requestedSince = sinceParam == null ? now - minutes * 60000 : Number(sinceParam);
    const requestedUntil = untilParam == null ? now : Number(untilParam);
    if (!Number.isFinite(requestedSince) || !Number.isFinite(requestedUntil) || requestedSince > requestedUntil)
      return json(res, 400, { error: "Invalid replay time range" });
    const since = Math.max(requestedSince, now - C.historyMin * 60000);
    const step = Math.max(1, +url.searchParams.get("step") || 1);
    const frames = hist[server].filter((f) => f.t >= since && f.t <= requestedUntil).filter((_, i) => i % step === 0);
    const landings = landingHistory[server].filter((item) => item.t >= since && item.t <= requestedUntil);
    return json(res, 200, { interval: C.historyEvery * step, frames, landings });
  }
  if (url.pathname === "/api/track") { // the whole recorded track of one aircraft, for drawing its full trail
    const tr = tracks[server].get(url.searchParams.get("callsign") || "");
    return json(res, 200, tr ? { player: tr.player, interval: C.historyEvery, pts: tr.pts } : { player: "", interval: C.historyEvery, pts: [] });
  }
  if (url.pathname === "/api/stream") {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive", "X-Accel-Buffering": "no" });
    const c = { res, server };
    if (![...clients].some((x) => x.server === server)) rebuildBase(server); // first listener: fresh baseline
    clients.add(c);
    send(c, "snapshot", snapshot(server));
    req.on("close", () => clients.delete(c));
    return;
  }

  // static files
  let rel = decodeURIComponent(url.pathname);
  if (rel === "/") rel = "/index.html";
  const file = path.normalize(path.join(WEB, rel));
  if (!file.startsWith(WEB)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); return res.end("Not found"); }
    if (rel === "/index.html") {
      const origin = C.publicUrl || requestOrigin(req);
      let html = buf.toString("utf8");
      html = html.replace(/__APP_VERSION__/g, htmlAttr(`v${APP_VERSION}`));
      if (origin) html = html.replace(/__PUBLIC_ORIGIN__/g, htmlAttr(origin));
      else html = html.replace(/^<meta property="og:url" content="__PUBLIC_ORIGIN__[^"]*">\r?\n/gm, "");
      buf = Buffer.from(html);
    }
    const headers = { "Content-Type": MIME[path.extname(file)] || "application/octet-stream" };
    if (rel === "/index.html") headers["Cache-Control"] = "no-cache";
    // map tiles never change once written (the page asks for them with ?v=<build time>), so browsers can keep them; meta.json stays fresh
    if (rel.startsWith("/assets/tiles/") && rel !== "/assets/tiles/meta.json") headers["Cache-Control"] = "public, max-age=604800, immutable";
    res.writeHead(200, headers);
    res.end(buf);
  });
}).listen(C.port, () => console.log(`[http] http://localhost:${C.port}`));

loadPlans();
loadPlaneHistory();
connect();
bootstrap();
