<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ATC24 Live Map</title>
<link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.css">
<style>
  :root { --bg:#10151c; --panel:#171e28; --line:#273142; --fg:#e6ebf2; --mute:#8b97a8; --acc:#4cc2ff; --bad:#ff4d4d; }
  * { box-sizing:border-box; }
  html,body { height:100%; margin:0; background:var(--bg); color:var(--fg); font:14px/1.4 system-ui,sans-serif; }
  body { display:grid; grid-template-columns:1fr 340px; }
  #map { background:#0b1016; height:100%; }
  aside { background:var(--panel); border-left:1px solid var(--line); overflow-y:auto; padding:12px; }
  h3 { margin:16px 0 6px; font-size:12px; text-transform:uppercase; letter-spacing:.08em; color:var(--mute); }
  select,input[type=text] { width:100%; background:var(--bg); color:var(--fg); border:1px solid var(--line); border-radius:6px; padding:7px; margin-bottom:6px; }
  .row { display:flex; gap:8px; align-items:center; justify-content:space-between; }
  .badge { padding:2px 8px; border-radius:99px; font-size:12px; background:#2a3547; }
  .badge.live { background:#14532d; } .badge.stale { background:#7a4b00; } .badge.off { background:#7f1d1d; }
  label { color:var(--mute); margin-right:10px; }
  .card { border:1px solid var(--line); border-radius:8px; padding:8px; margin-bottom:6px; }
  .card b { color:var(--acc); } .mute { color:var(--mute); }
  pre { white-space:pre-wrap; margin:4px 0 0; font-size:12px; color:var(--mute); }
  .ac { font-size:18px; line-height:18px; color:var(--acc); text-shadow:0 0 3px #000; text-align:center; }
  .ac.gnd { color:#a3b1c6; } .ac.emg { color:var(--bad); animation:p 1s infinite; }
  .lb { position:absolute; left:16px; top:-2px; font-size:11px; color:#fff; white-space:nowrap; text-shadow:0 0 3px #000,0 0 3px #000; }
  @keyframes p { 50% { opacity:.35; } }
  @media (max-width:800px) { body { grid-template-columns:1fr; grid-template-rows:55vh 1fr; } aside { border-left:0; border-top:1px solid var(--line); } }
</style>
</head>
<body>
<div id="map"></div>
<aside>
  <div class="row">
    <select id="srv" style="width:auto"><option value="main">Main server</option><option value="event">Event server</option></select>
    <span id="badge" class="badge">connecting</span>
  </div>
  <input type="text" id="q" placeholder="Search callsign or player">
  <label><input type="checkbox" id="fe"> Emergencies</label>
  <label><input type="checkbox" id="fa"> Airborne</label>
  <div id="count" class="mute"></div>
  <h3>Selected aircraft</h3><div id="detail" class="mute">Click an aircraft.</div>
  <h3>ATC</h3><div id="atc"></div>
  <h3>ATIS</h3><div id="atis"></div>
</aside>

<script src="https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.js"></script>
<script>
// Calibrate: stud extents covered by assets/map.png. Plot known airports and tune these.
const BOUNDS = { xMin: -30000, xMax: 30000, yMin: -30000, yMax: 30000 };

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[c]));
const realKt = (k) => k * 0.592172785;
const toLatLng = (p) => [-p.y, p.x];

const bounds = [[-BOUNDS.yMax, BOUNDS.xMin], [-BOUNDS.yMin, BOUNDS.xMax]];
const map = L.map("map", { crs: L.CRS.Simple, minZoom: -6, maxZoom: 2, zoomSnap: 0.25, attributionControl: false });
L.imageOverlay("assets/map.png", bounds).addTo(map);
L.rectangle(bounds, { weight: 1, color: "#273142", fill: false }).addTo(map);
map.fitBounds(bounds);

let server = "main", aircraft = [], selected = null, es = null, atcData = [], atisData = [];
const markers = new Map();

function visible(a) {
  const q = $("q").value.trim().toLowerCase();
  if (q && !(a.callsign.toLowerCase().includes(q) || String(a.playerName || "").toLowerCase().includes(q))) return false;
  if ($("fe").checked && !a.isEmergencyOccuring) return false;
  if ($("fa").checked && a.isOnGround === true) return false;
  return true;
}

function renderAircraft() {
  const seen = new Set();
  let shown = 0;
  for (const a of aircraft) {
    if (!a.position || !visible(a)) continue;
    shown++;
    seen.add(a.callsign);
    const cls = "ac" + (a.isEmergencyOccuring ? " emg" : a.isOnGround === true ? " gnd" : "");
    const icon = L.divIcon({
      className: "",
      iconSize: [18, 18],
      iconAnchor: [9, 9],
      html: `<div class="${cls}" style="transform:rotate(${Number(a.heading) || 0}deg)">▲</div><span class="lb">${esc(a.callsign)}</span>`,
    });
    let m = markers.get(a.callsign);
    if (!m) {
      m = L.marker(toLatLng(a.position), { icon }).addTo(map);
      m.on("click", () => { selected = a.callsign; renderDetail(); });
      markers.set(a.callsign, m);
    } else {
      m.setLatLng(toLatLng(a.position));
      m.setIcon(icon);
    }
  }
  for (const [k, m] of markers) if (!seen.has(k)) { map.removeLayer(m); markers.delete(k); }
  $("count").textContent = `${shown} of ${aircraft.length} aircraft`;
  renderDetail();
}

function renderDetail() {
  const a = aircraft.find((x) => x.callsign === selected);
  if (!a) { $("detail").textContent = "Click an aircraft."; return; }
  const fp = a.fp;
  $("detail").className = "card";
  $("detail").innerHTML = `
    <b>${esc(a.callsign)}</b> ${a.isEmergencyOccuring ? '<span style="color:var(--bad)">EMERGENCY</span>' : ""}<br>
    ${esc(a.playerName)} · ${esc(a.aircraftType)}<br>
    Alt ${Math.round(a.altitude)} ft · ${Math.round(realKt(a.groundSpeed ?? a.speed ?? 0))} kt GS<br>
    Hdg ${Math.round(a.heading)}° · Wind ${esc(a.wind)}${a.isOnGround === true ? " · on ground" : ""}
    <hr style="border:0;border-top:1px solid var(--line)">
    ${fp ? `${esc(fp.departing)} → ${esc(fp.arriving)} · ${esc(fp.flightrules)} · FL${esc(fp.flightlevel)}<br>
      <span class="mute">Route: ${esc(fp.route)}</span>` : '<span class="mute">No flight plan received</span>'}`;
}

function renderAtc() {
  if (!atcData.length) { $("atc").innerHTML = '<span class="mute">No data</span>'; return; }
  const order = { GND: 0, TWR: 1, CTR: 2 };
  const by = {};
  for (const p of atcData) (by[p.airport] ||= []).push(p);
  $("atc").innerHTML = Object.keys(by).sort().map((ap) => `
    <div class="card"><b>${esc(ap)}</b>` + by[ap].sort((x, y) => order[x.position] - order[y.position]).map((p) => {
      const mins = p.heldSince ? Math.max(0, Math.round((Date.now() - p.heldSince) / 60000)) : 0;
      return `<div class="row"><span>${esc(p.position)}</span><span>${p.holder ? esc(p.holder) + ` <span class="mute">${mins}m</span>` : '<span class="mute">open</span>'}</span></div>` +
        (p.queue?.length ? `<div class="mute" style="font-size:12px">queue: ${p.queue.map(esc).join(", ")}</div>` : "");
    }).join("") + "</div>").join("");
}

function renderAtis() {
  if (!atisData.length) { $("atis").innerHTML = '<span class="mute">No data</span>'; return; }
  $("atis").innerHTML = [...atisData].sort((a, b) => a.airport.localeCompare(b.airport)).map((a) => `
    <details class="card"><summary><b>${esc(a.airport)}</b> · ${esc(a.letter)}</summary>
    <pre>${esc((a.lines || []).join("\n"))}</pre>${a.editor ? `<div class="mute" style="font-size:12px">edited by ${esc(a.editor)}</div>` : ""}</details>`).join("");
}

function setBadge(st) {
  const b = $("badge");
  if (!st) return;
  if (!st.upstream) { b.textContent = st.stale[server] ? "offline" : "polling"; b.className = "badge " + (st.stale[server] ? "off" : "stale"); }
  else if (st.stale[server]) { b.textContent = "stale data"; b.className = "badge stale"; }
  else { b.textContent = "live"; b.className = "badge live"; }
}

function applyAircraft(d) { aircraft = d.aircraft || []; renderAircraft(); }

function connect() {
  if (es) es.close();
  aircraft = []; selected = null; renderAircraft();
  es = new EventSource(`/api/stream?server=${server}`);
  es.addEventListener("snapshot", (e) => {
    const d = JSON.parse(e.data);
    applyAircraft(d); atcData = d.controllers || []; atisData = d.atis || [];
    renderAtc(); renderAtis(); setBadge(d.status);
  });
  es.addEventListener("aircraft", (e) => applyAircraft(JSON.parse(e.data)));
  es.addEventListener("controllers", (e) => { atcData = JSON.parse(e.data); renderAtc(); });
  es.addEventListener("atis", (e) => { atisData = JSON.parse(e.data); renderAtis(); });
  es.addEventListener("status", (e) => setBadge(JSON.parse(e.data)));
  es.onerror = () => { $("badge").textContent = "reconnecting"; $("badge").className = "badge off"; };
}

$("srv").onchange = (e) => { server = e.target.value; connect(); };
["q", "fe", "fa"].forEach((id) => $(id).addEventListener("input", renderAircraft));
setInterval(renderAtc, 30000); // refresh "time on position"
connect();
</script>
</body>
</html>
