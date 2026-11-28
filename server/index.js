import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";

const env = process.env;
const C = {
  port: +env.PORT || 3000,
  wss: env.UPSTREAM_WSS || "wss://24data.ptfs.app/wss",
  rest: env.UPSTREAM_REST || "https://24data.ptfs.app",
  every: +env.BROADCAST_INTERVAL_MS || 1000,
  stale: +env.STALE_AFTER_MS || 10000,
  fpTtl: (+env.FLIGHTPLAN_TTL_MIN || 30) * 60000,
};
const WEB = path.join(path.dirname(fileURLToPath(import.meta.url)), "../web");

// ---------- state store ----------
const S = {
  main: { aircraft: {}, updatedAt: null },
  event: { aircraft: {}, updatedAt: null },
  plans: new Map(), // robloxName -> plan
  controllers: [],
  atis: new Map(), // airport -> ATIS
  wsUp: false,
};
const dirty = { main: false, event: false };
const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);

function setAircraft(server, d, s) {
  if (!isObj(d)) return;
  S[server] = { aircraft: d, updatedAt: s || new Date().toISOString() };
  dirty[server] = true;
}
function setControllers(d) {
  if (!Array.isArray(d)) return;
  S.controllers = d;
  emit("controllers", d);
}
function setAtis(d) {
  const list = Array.isArray(d) ? d : [d];
  for (const a of list) if (isObj(a) && a.airport) S.atis.set(a.airport, a);
  emit("atis", [...S.atis.values()]);
}
function setPlan(server, d) {
  if (!isObj(d) || !d.robloxName) return;
  const now = Date.now();
  S.plans.set(d.robloxName, { ...d, server, receivedAt: now, lastSeen: now });
  dirty[server] = true;
}
function view(server) {
  const byCs = new Map();
  for (const p of S.plans.values()) if (p.realcallsign) byCs.set(p.realcallsign, p);
  return Object.entries(S[server].aircraft).map(([callsign, a]) => ({
    callsign,
    ...a,
    fp: S.plans.get(a.playerName) || byCs.get(callsign) || null,
  }));
}
const isStale = (server) => !S[server].updatedAt || Date.now() - Date.parse(S[server].updatedAt) > C.stale;
const status = () => ({ upstream: S.wsUp, polling: !S.wsUp, stale: { main: isStale("main"), event: isStale("event") } });
const air = (server) => ({ aircraft: view(server), updatedAt: S[server].updatedAt });

// drop flight plans whose pilot has been gone for FLIGHTPLAN_TTL_MIN
setInterval(() => {
  const now = Date.now();
  const online = new Set([...Object.values(S.main.aircraft), ...Object.values(S.event.aircraft)].map((a) => a.playerName));
  for (const [k, p] of S.plans) {
    if (online.has(k)) p.lastSeen = now;
    else if (now - p.lastSeen > C.fpTtl) S.plans.delete(k);
  }
}, 60000);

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

// ---------- fan-out: SSE ----------
const clients = new Set();
const send = (c, ev, data) => c.res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`);
const emit = (ev, data) => { for (const c of clients) send(c, ev, data); };
const snapshot = (server) => ({
  ...air(server),
  controllers: S.controllers,
  atis: [...S.atis.values()],
  status: status(),
});

setInterval(() => {
  const cache = {};
  for (const sv of ["main", "event"]) if (dirty[sv] && [...clients].some((c) => c.server === sv)) cache[sv] = air(sv);
  const st = status();
  for (const c of clients) {
    if (cache[c.server]) send(c, "aircraft", cache[c.server]);
    send(c, "status", st);
  }
  dirty.main = dirty.event = false;
}, C.every);

// ---------- HTTP ----------
const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".jpg": "image/jpeg", ".webp": "image/webp", ".svg": "image/svg+xml", ".json": "application/json" };
const json = (res, code, body) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };

http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  const server = url.searchParams.get("server") === "event" ? "event" : "main";

  if (url.pathname === "/api/health")
    return json(res, 200, { ...status(), lastUpdate: { main: S.main.updatedAt, event: S.event.updatedAt }, clients: clients.size, flightPlans: S.plans.size });
  if (url.pathname === "/api/snapshot") return json(res, 200, snapshot(server));
  if (url.pathname === "/api/stream") {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive", "X-Accel-Buffering": "no" });
    const c = { res, server };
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
    res.writeHead(200, { "Content-Type": MIME[path.extname(file)] || "application/octet-stream" });
    res.end(buf);
  });
}).listen(C.port, () => console.log(`[http] http://localhost:${C.port}`));

connect();
bootstrap();
