import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";

const env = process.env;
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const WEB = path.join(ROOT, "web");
const C = {
  port: +env.PORT || 3000,
  wss: env.UPSTREAM_WSS || "wss://24data.ptfs.app/wss",
  rest: env.UPSTREAM_REST || "https://24data.ptfs.app",
  every: +env.BROADCAST_INTERVAL_MS || 1000,
  stale: +env.STALE_AFTER_MS || 10000,
  fpTtl: (+env.FLIGHTPLAN_TTL_MIN || 30) * 60000,
  dataDir: env.DATA_DIR || path.join(ROOT, "data"),
  historyMin: +env.HISTORY_MINUTES || 60,
  historyEvery: +env.HISTORY_INTERVAL_MS || 5000,
  keepAlive: (env.KEEPALIVE_URL || env.RENDER_EXTERNAL_URL || "").replace(/\/$/, ""),
  discord: {
    id: env.DISCORD_CLIENT_ID || "",
    secret: env.DISCORD_CLIENT_SECRET || "",
    redirect: env.DISCORD_REDIRECT_URI || "",
  },
  sessionSecret: env.SESSION_SECRET || crypto.randomBytes(32).toString("hex"),
};
const discordOn = !!(C.discord.id && C.discord.secret && C.discord.redirect);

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
function loadPlans() {
  try {
    const arr = JSON.parse(fs.readFileSync(PLANS_FILE, "utf8"));
    const now = Date.now();
    let n = 0;
    for (const p of arr) {
      if (p?.robloxName && now - (p.receivedAt || 0) < 6 * 3600000) {
        S.plans.set(p.robloxName, { ...p, lastSeen: now }); // grace period before the TTL sweep applies
        n++;
      }
    }
    console.log(`[plans] restored ${n} flight plans`);
  } catch { /* first run or unreadable: start empty */ }
}
function savePlans() {
  if (!plansDirty) return;
  plansDirty = false;
  try {
    fs.mkdirSync(C.dataDir, { recursive: true });
    const tmp = PLANS_FILE + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify([...S.plans.values()]));
    fs.renameSync(tmp, PLANS_FILE);
  } catch (e) { console.log("[plans] save failed:", e.message); }
}
setInterval(savePlans, 30000);
for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => { savePlans(); process.exit(0); });

// drop flight plans whose pilot has been gone for FLIGHTPLAN_TTL_MIN
setInterval(() => {
  const now = Date.now();
  const online = new Set([...Object.values(S.main.aircraft), ...Object.values(S.event.aircraft)].map((a) => a.playerName));
  for (const [k, p] of S.plans) {
    if (online.has(k)) p.lastSeen = now;
    else if (now - p.lastSeen > C.fpTtl) { S.plans.delete(k); plansDirty = true; }
  }
}, 60000);

// ---------- flight tracks (in memory) ----------
// The history buffer below only reaches back HISTORY_MINUTES, so a long flight would lose its start. Each aircraft's own track is
// therefore kept for as long as it stays online (capped), and the client asks for it when a flight is selected so the whole trail shows.
// point = [t, x, y, groundSpeed, flags], flags: 1 = on ground, 2 = emergency
const TRACK_CAP = 6000; // same as TRAIL_CAP in web/app.js: about 8 h at one point per 5 s
const TRACK_KEEP_MS = 10 * 60000; // an aircraft that has been gone this long loses its track
const tracks = { main: new Map(), event: new Map() }; // callsign -> { player, pts, seen }
setInterval(() => {
  const now = Date.now();
  for (const sv of ["main", "event"]) {
    const m = tracks[sv];
    if (!isStale(sv)) {
      for (const [cs, p] of Object.entries(S[sv].aircraft)) {
        if (!p?.position) continue;
        const x = Math.round(p.position.x), y = Math.round(p.position.y), player = p.playerName || "";
        const gs = Math.round(p.groundSpeed ?? p.speed ?? 0), fl = (p.isOnGround === true ? 1 : 0) | (p.isEmergencyOccuring ? 2 : 0);
        let tr = m.get(cs);
        const lp = tr?.pts[tr.pts.length - 1];
        // a different player, or a huge jump, means the callsign was reused: start a new track
        if (!tr || tr.player !== player || (lp && Math.abs(lp[1] - x) + Math.abs(lp[2] - y) > 5000)) { tr = { player, pts: [], seen: now }; m.set(cs, tr); }
        tr.seen = now;
        const n = tr.pts.length, last = tr.pts[n - 1], prev = tr.pts[n - 2];
        const near = (q) => q && Math.abs(q[1] - x) + Math.abs(q[2] - y) < 8;
        // standing still: keep only the first and the latest sample, so a long wait at the gate takes two points but the client can still see how long it lasted
        if (gs < 1 && last && prev && last[3] < 1 && prev[3] < 1 && near(last) && near(prev)) { last[0] = now; last[4] = fl; continue; }
        tr.pts.push([now, x, y, gs, fl]);
        if (tr.pts.length > TRACK_CAP) tr.pts.splice(0, tr.pts.length - TRACK_CAP);
      }
    }
    for (const [cs, tr] of m) if (now - tr.seen > TRACK_KEEP_MS) m.delete(cs);
  }
}, C.historyEvery);

// ---------- history buffer (in memory) ----------
// frame = { t, a: { callsign: [x, y, alt, hdg, groundSpeed, flags] } }, flags: 1 = on ground, 2 = emergency
const hist = { main: [], event: [] };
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
    const cutoff = now - C.historyMin * 60000;
    while (hist[sv].length && hist[sv][0].t < cutoff) hist[sv].shift();
  }
}, C.historyEvery);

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

// ---------- Discord login (optional) ----------
const sign = (v) => crypto.createHmac("sha256", C.sessionSecret).update(v).digest("base64url");
const makeSession = (o) => { const b = Buffer.from(JSON.stringify(o)).toString("base64url"); return `${b}.${sign(b)}`; };
function readCookie(req, name) {
  const m = new RegExp(`(?:^|;\\s*)${name}=([^;]+)`).exec(req.headers.cookie || "");
  return m ? m[1] : null;
}
function readSession(req) {
  const raw = readCookie(req, "sid");
  if (!raw) return null;
  const [b, sig] = raw.split(".");
  if (!b || !sig) return null;
  const exp = sign(b);
  if (sig.length !== exp.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(exp))) return null;
  try {
    const o = JSON.parse(Buffer.from(b, "base64url").toString());
    return o.exp > Date.now() ? o : null;
  } catch { return null; }
}
const secureFlag = C.discord.redirect.startsWith("https") ? "; Secure" : "";
const cookie = (name, val, maxAge) => `${name}=${val}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secureFlag}`;

async function discordCallback(req, res, url) {
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  if (!code || !state || state !== readCookie(req, "ostate")) { res.writeHead(400); return res.end("Invalid login state"); }
  try {
    const tr = await fetch("https://discord.com/api/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: C.discord.id, client_secret: C.discord.secret, grant_type: "authorization_code",
        code, redirect_uri: C.discord.redirect,
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (!tr.ok) throw new Error("token " + tr.status);
    const { access_token } = await tr.json();
    const ur = await fetch("https://discord.com/api/users/@me", { headers: { Authorization: `Bearer ${access_token}` }, signal: AbortSignal.timeout(8000) });
    if (!ur.ok) throw new Error("user " + ur.status);
    const u = await ur.json();
    let controller = false;
    try { controller = (await getJSON(`/is-controller/${u.id}`)) === true; } catch (e) { console.log("[auth] is-controller:", e.message); }
    const sid = makeSession({ id: u.id, name: u.global_name || u.username, controller, exp: Date.now() + 7 * 86400000 });
    res.writeHead(302, { "Set-Cookie": [cookie("sid", sid, 7 * 86400), cookie("ostate", "", 0)], Location: "/" });
    res.end();
  } catch (e) {
    console.log("[auth] failed:", e.message);
    res.writeHead(502); res.end("Discord login failed");
  }
}

// ---------- HTTP ----------
const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".svg": "image/svg+xml", ".json": "application/json" };
const json = (res, code, body) => { res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end(JSON.stringify(body)); };

http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  const server = url.searchParams.get("server") === "event" ? "event" : "main";

  if (url.pathname === "/api/health")
    return json(res, 200, {
      ...status(),
      lastUpdate: { main: S.main.updatedAt, event: S.event.updatedAt },
      clients: clients.size, flightPlans: S.plans.size,
      history: { main: hist.main.length, event: hist.event.length },
    });
  if (url.pathname === "/api/snapshot") { if (!base[server].size) rebuildBase(server); return json(res, 200, snapshot(server)); }
  if (url.pathname === "/api/history") {
    const minutes = Math.min(+url.searchParams.get("minutes") || 30, C.historyMin);
    const step = Math.max(1, +url.searchParams.get("step") || 1);
    const since = Date.now() - minutes * 60000;
    const frames = hist[server].filter((f) => f.t >= since).filter((_, i) => i % step === 0);
    return json(res, 200, { interval: C.historyEvery * step, frames });
  }
  if (url.pathname === "/api/track") { // the whole recorded track of one aircraft, for drawing its full trail
    const tr = tracks[server].get(url.searchParams.get("callsign") || "");
    return json(res, 200, tr ? { player: tr.player, interval: C.historyEvery, pts: tr.pts } : { player: "", interval: C.historyEvery, pts: [] });
  }
  if (url.pathname === "/api/me") {
    const s = readSession(req);
    return json(res, 200, { discord: discordOn, loggedIn: !!s, name: s?.name || null, controller: !!s?.controller });
  }
  if (url.pathname === "/auth/discord") {
    if (!discordOn) { res.writeHead(501); return res.end("Discord login is not configured"); }
    const state = crypto.randomBytes(16).toString("hex");
    const q = new URLSearchParams({ client_id: C.discord.id, response_type: "code", redirect_uri: C.discord.redirect, scope: "identify", state });
    res.writeHead(302, { "Set-Cookie": cookie("ostate", state, 600), Location: `https://discord.com/oauth2/authorize?${q}` });
    return res.end();
  }
  if (url.pathname === "/auth/discord/callback") {
    if (!discordOn) { res.writeHead(501); return res.end(); }
    return discordCallback(req, res, url);
  }
  if (url.pathname === "/auth/logout") {
    res.writeHead(302, { "Set-Cookie": cookie("sid", "", 0), Location: "/" });
    return res.end();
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
    const headers = { "Content-Type": MIME[path.extname(file)] || "application/octet-stream" };
    // map tiles never change once written (the page asks for them with ?v=<build time>), so browsers can keep them; meta.json stays fresh
    if (rel.startsWith("/assets/tiles/") && rel !== "/assets/tiles/meta.json") headers["Cache-Control"] = "public, max-age=604800, immutable";
    res.writeHead(200, headers);
    res.end(buf);
  });
}).listen(C.port, () => console.log(`[http] http://localhost:${C.port}`));

loadPlans();
connect();
bootstrap();
