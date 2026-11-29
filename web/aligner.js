"use strict";
/* Visual map aligner.
   Move and scale assets/map.png by dragging it, instead of editing numbers and reloading.
   Loaded after app.js and shares its globals (map, IMG, st, save, toast, getBounds, AP, ...).

   Model: the image is described by its centre (cx, cy) and its width w, all in studs. The height always
   follows the image's own aspect ratio, so the map can never be stretched. Saving stores the same
   {xMin, xMax, yMin, yMax} bounds the rest of the app already uses. */
(function () {
  const MIN_W = 2000, MAX_W = 400000;
  const CORNERS = [[-1, -1], [1, -1], [-1, 1], [1, 1]]; // [west/east, north/south]
  const CURSORS = ["nwse-resize", "nesw-resize", "nesw-resize", "nwse-resize"];
  const AL = { on: false, cur: null, start: null, undo: [], pt: 0, img: null, layer: null, rect: null, marks: null, handles: [], anchor: null, drag: null, followWas: false, fit: { pts: [null, null], active: null }, ready: false };

  // ---------- geometry ----------
  const ar = () => (IMG.w ? IMG.h / IMG.w : 1);
  const clampW = (w) => Math.min(MAX_W, Math.max(MIN_W, w));
  const toB = (c) => { const h = c.w * ar(); return { xMin: c.cx - c.w / 2, xMax: c.cx + c.w / 2, yMin: c.cy - h / 2, yMax: c.cy + h / 2 }; };
  const fromB = (b) => ({ cx: (b.xMin + b.xMax) / 2, cy: (b.yMin + b.yMax) / 2, w: b.xMax - b.xMin });
  const toLL = (b) => [[-b.yMax, b.xMin], [-b.yMin, b.xMax]]; // Leaflet: lat = -y, lng = x
  const rounded = (c) => { const b = toB(c); return { xMin: Math.round(b.xMin), xMax: Math.round(b.xMax), yMin: Math.round(b.yMin), yMax: Math.round(b.yMax) }; };
  const dflt = () => fromB(cfgBounds || { xMin: -30000, xMax: 30000, yMin: -30000, yMax: 30000 });
  const dirty = () => { const a = rounded(AL.cur), s = rounded(AL.start); return Object.keys(a).some((k) => a[k] !== s[k]); };
  const fmt = (n) => Math.round(n).toLocaleString("en");

  // ---------- undo ----------
  function pushState(s) { AL.undo.push({ ...s }); if (AL.undo.length > 80) AL.undo.shift(); }
  // coalesce: rapid repeats (key repeat, wheel) share one undo step
  function push(coalesce) {
    const now = Date.now();
    if (coalesce && now - AL.pt < 700) { AL.pt = now; return; }
    AL.pt = now; pushState(AL.cur);
  }
  function undo() { const s = AL.undo.pop(); if (s) set(s); }

  // ---------- state -> screen ----------
  function set(c) { c.w = clampW(c.w); AL.cur = c; render(); }
  function render() {
    const b = toB(AL.cur), ll_ = toLL(b);
    AL.img.setBounds(ll_); AL.rect.setBounds(ll_); mapImage?.airspace?.setBounds(fitAirspace(ll_)); // the airspace overlay moves and scales with the map image, keeping its own shape, centred
    const pts = [[b.yMin, b.xMin], [b.yMin, b.xMax], [b.yMax, b.xMin], [b.yMax, b.xMax]];
    AL.handles.forEach((m, i) => m.setLatLng([-pts[i][0], pts[i][1]]));
    const field = (id, v) => { const el = $(id); if (document.activeElement !== el) el.value = String(Math.round(v)); };
    field("alCx", AL.cur.cx); field("alCy", AL.cur.cy); field("alW", AL.cur.w);
    $("alH").textContent = `(${fmt(AL.cur.w * ar())} high)`;
    const d = dirty();
    $("alState").textContent = d ? "unsaved changes" : "no changes";
    $("alState").className = "small " + (d ? "warn" : "mute");
    $("alUndo").disabled = !AL.undo.length;
    drawMarks();
  }
  function drawMarks() {
    AL.marks.clearLayers();
    const b = toB(AL.cur), w = b.xMax - b.xMin, h = b.yMax - b.yMin;
    AL.fit.pts.forEach((p, i) => {
      if (!p) return;
      L.circleMarker([-(b.yMin + p.fy * h), b.xMin + p.fx * w], { radius: 7, color: "#fff", weight: 2, fillColor: "#ff4d4d", fillOpacity: 0.95, interactive: false })
        .bindTooltip(i ? "B" : "A", { permanent: true, direction: "top", offset: [0, -6], className: "mtip" }).addTo(AL.marks);
    });
  }

  // ---------- edits ----------
  function nudge(dx, dy) { push(true); set({ ...AL.cur, cx: AL.cur.cx + dx, cy: AL.cur.cy + dy }); }
  // scale about the middle of the current view, so what you are looking at stays put
  function scaleAbout(f, px, py) {
    const w1 = clampW(AL.cur.w * f), k = w1 / AL.cur.w;
    set({ cx: px + (AL.cur.cx - px) * k, cy: py + (AL.cur.cy - py) * k, w: w1 });
  }
  function scaleBy(f) { push(true); const c = map.getCenter(); scaleAbout(f, c.lng, -c.lat); }

  // ---------- direct manipulation ----------
  function makeHandles() {
    AL.handles = CORNERS.map(([sx, sy], i) => {
      const m = L.marker([0, 0], { draggable: true, keyboard: false, zIndexOffset: 3000, icon: L.divIcon({ className: "al-h", iconSize: [20, 20], iconAnchor: [10, 10], html: `<i style="cursor:${CURSORS[i]}"></i>` }) }).addTo(AL.layer);
      m.on("dragstart", () => { push(); const b = toB(AL.cur); AL.anchor = { x: sx < 0 ? b.xMax : b.xMin, y: sy < 0 ? b.yMax : b.yMin }; });
      m.on("drag", () => {
        // the opposite corner stays pinned; the dragged corner sets the new width (aspect ratio is fixed)
        const p = m.getLatLng(), A = AL.anchor, k = ar();
        const w = clampW(Math.max(Math.abs(p.lng - A.x), Math.abs(-p.lat - A.y) / k));
        set({ cx: A.x + (sx * w) / 2, cy: A.y + (sy * w * k) / 2, w });
      });
      return m;
    });
  }
  function bindPointer() {
    const c = map.getContainer();
    c.addEventListener("pointerdown", (e) => {
      if (!AL.on || AL.drag || AL.fit.active !== null || e.button > 0) return;
      if (e.target.closest(".al-h, .leaflet-control")) return;
      AL.drag = { id: e.pointerId, p0: map.mouseEventToLatLng(e), s0: { ...AL.cur }, x: e.clientX, y: e.clientY, moved: false };
      try { c.setPointerCapture(e.pointerId); } catch { /* not capturable */ }
      c.classList.add("grabbing");
    });
    c.addEventListener("pointermove", (e) => {
      const d = AL.drag;
      if (!d || e.pointerId !== d.id) return;
      if (!d.moved) { if (Math.hypot(e.clientX - d.x, e.clientY - d.y) < 3) return; d.moved = true; pushState(d.s0); }
      const p = map.mouseEventToLatLng(e);
      set({ ...d.s0, cx: d.s0.cx + (p.lng - d.p0.lng), cy: d.s0.cy - (p.lat - d.p0.lat) });
    });
    const end = (e) => { if (AL.drag && e.pointerId === AL.drag.id) { AL.drag = null; c.classList.remove("grabbing"); } };
    c.addEventListener("pointerup", end); c.addEventListener("pointercancel", end);
    c.addEventListener("dragstart", (e) => { if (AL.on) e.preventDefault(); }); // no native image-drag ghost
    // Shift + wheel scales the image around the cursor; plain wheel still zooms the view
    c.addEventListener("wheel", (e) => {
      if (!AL.on || !e.shiftKey) return;
      e.preventDefault(); e.stopPropagation();
      let dy = e.deltaY || e.deltaX; if (!dy) return;
      if (e.deltaMode === 1) dy *= 33;
      const p = map.mouseEventToLatLng(e);
      push(true);
      scaleAbout(Math.exp(-dy * 0.0015), p.lng, -p.lat);
    }, { capture: true, passive: false });
  }

  // ---------- two-point fit ----------
  // Pick two placed airports, click where each really is on the image. Scale and position are solved
  // together (least squares on both axes), so there is nothing left to tune by trial and error.
  function fitInit() {
    const names = Object.keys(AP).sort(), ok = names.length >= 2;
    $("fitEmpty").hidden = ok; $("fitBody").hidden = !ok;
    AL.fit = { pts: [null, null], active: null };
    if (ok) {
      const opts = names.map((n) => `<option>${esc(n)}</option>`).join("");
      $("fitA").innerHTML = opts; $("fitB").innerHTML = opts;
      let best = [names[0], names[1]], bd = -1; // default to the two airports furthest apart: best accuracy
      for (let i = 0; i < names.length; i++) for (let j = i + 1; j < names.length; j++) { const d = dNM(AP[names[i]], AP[names[j]]); if (d > bd) { bd = d; best = [names[i], names[j]]; } }
      $("fitA").value = best[0]; $("fitB").value = best[1];
    }
    $("fitInfo").textContent = "";
    fitUI();
  }
  function fitUI() {
    const f = AL.fit;
    [0, 1].forEach((i) => {
      const b = $(i ? "fitPickB" : "fitPickA");
      b.classList.toggle("on", f.active === i);
      b.textContent = f.active === i ? "Click the image…" : f.pts[i] ? "Re-pick" : "Pick spot";
      $(i ? "fitStB" : "fitStA").textContent = f.pts[i] ? "✓" : "";
    });
    $("map").classList.toggle("fitting", f.active !== null);
  }
  function fitClick(latlng) {
    const i = AL.fit.active, b = toB(AL.cur);
    AL.fit.pts[i] = { fx: (latlng.lng - b.xMin) / (b.xMax - b.xMin), fy: (-latlng.lat - b.yMin) / (b.yMax - b.yMin) };
    AL.fit.active = null; fitUI(); solve();
  }
  function solve() {
    const [p1, p2] = AL.fit.pts;
    drawMarks();
    if (!p1 || !p2) return;
    const a = AP[$("fitA").value], c = AP[$("fitB").value], k = ar();
    if (!a || !c || $("fitA").value === $("fitB").value) { toast("Pick two different airports.", "warn"); return; }
    const dfx = p2.fx - p1.fx, dfy = p2.fy - p1.fy;
    if (Math.hypot(dfx, k * dfy) < 0.03) { toast("Those two spots are too close together. Pick airports further apart.", "warn"); return; }
    const w = ((c.x - a.x) * dfx + (c.y - a.y) * k * dfy) / (dfx * dfx + (k * dfy) ** 2);
    if (!(w > 0)) { toast("The clicks don't match the airport positions. Check the airports are the right way round.", "warn"); return; }
    const xMin = (a.x - p1.fx * w + (c.x - p2.fx * w)) / 2, yMin = (a.y - p1.fy * w * k + (c.y - p2.fy * w * k)) / 2;
    push();
    set({ cx: xMin + w / 2, cy: yMin + (w * k) / 2, w });
    // how far each picked spot still is from its airport after the fit
    const b = toB(AL.cur), W = b.xMax - b.xMin, H = b.yMax - b.yMin;
    const err = Math.max(...[[a, p1], [c, p2]].map(([ap, p]) => Math.hypot(b.xMin + p.fx * W - ap.x, b.yMin + p.fy * H - ap.y)));
    $("fitInfo").textContent = `Fit applied. Worst mismatch ${fmt(err)} studs (${(err / STUDS_PER_NM).toFixed(2)} NM). Re-pick a spot to refine.`;
  }

  // ---------- open / close ----------
  function enter() {
    if (AL.on) return;
    if (!AL.img || !IMG.w) { toast("Map image not found at assets/map.png, so there is nothing to align.", "warn"); return; }
    if (replay) exitReplay(false);
    if (mode) setMode(mode); // stop the active map tool first
    AL.on = true; mode = "align"; // any non-null mode makes the app's own map clicks do nothing
    AL.followWas = st.follow; st.follow = false; syncFollowUI(); // camera must not move while the image is being dragged
    AL.start = fromB(getBounds()); AL.cur = { ...AL.start }; AL.undo = [];
    map.dragging.disable(); map.setMaxBounds(null);
    if (mapImage?.tiles) { map.removeLayer(mapImage.tiles); mapImage.overlay.setBounds(toLL(toB(AL.cur))); mapImage.overlay.addTo(map); } // dragging moves the whole image, so show it as one piece (downloaded only now)
    AL.layer = L.layerGroup().addTo(map);
    AL.rect = L.rectangle(toLL(toB(AL.cur)), { color: "#4cc2ff", weight: 2, dashArray: "6 4", fill: false, interactive: false }).addTo(AL.layer);
    AL.marks = L.layerGroup().addTo(AL.layer);
    makeHandles(); fitInit();
    $("map").classList.add("aligning"); $("alignpanel").hidden = false; $("alignpanel").classList.remove("min"); $("alMin").textContent = "▾";
    $("alOpacity").value = 100; $("btnAlign").classList.add("on"); $("btnAlign").setAttribute("aria-pressed", "true");
    render();
    toast("Drag the map image to move it. Drag a corner or hold <b>Shift</b> and scroll to scale.", "", 7000);
  }
  function exit(saved) {
    if (!AL.on) return;
    const b = getBounds(); // the saved bounds if we just saved, the old ones if we cancelled
    AL.img.setBounds(toLL(b)); AL.img.setOpacity(1); mapImage?.airspace?.setBounds(fitAirspace(toLL(b)));
    if (mapImage?.tiles) { map.removeLayer(mapImage.overlay); mapImage.tiles.setBounds(toLL(b)); map.addLayer(mapImage.tiles); } // back to tiles at the final position
    map.removeLayer(AL.layer); AL.layer = null; AL.handles = []; AL.drag = null;
    AL.on = false; mode = null;
    map.dragging.enable();
    map.setMaxBounds(L.latLngBounds(toLL(b)).pad(MAX_PAD));
    map.getContainer().dataset.bounds = JSON.stringify(toLL(b));
    st.follow = AL.followWas; syncFollowUI();
    const mc = $("map"); mc.classList.remove("aligning", "fitting", "grabbing");
    $("alignpanel").hidden = true; $("btnAlign").classList.remove("on"); $("btnAlign").setAttribute("aria-pressed", "false");
    syncLegacyFields(); readout();
  }
  const requestClose = () => { if (dirty() && !confirm("Discard your alignment changes?")) return; exit(false); };
  function commit() {
    const b = rounded(AL.cur);
    if (!dirty()) { exit(false); return; }
    save("bounds", b);
    exit(true);
    toast("Map alignment saved in this browser. Use <b>Copy JSON</b> in the aligner if you want to make it permanent for everyone.", "", 8000);
  }
  async function copyJson() {
    const text = JSON.stringify({ bounds: rounded(AL.cur) }, null, 2);
    try { await navigator.clipboard.writeText(text); toast("Bounds copied. Put the <code>bounds</code> block in <code>web/airports.json</code> to make it permanent.", "", 8000); }
    catch { toast("Copy this: <pre>" + esc(text) + "</pre>", "", 15000); }
  }

  // ---------- readouts ----------
  function readout() {
    const b = getBounds();
    $("calReadout").textContent = `Width ${fmt(b.xMax - b.xMin)} studs · centre x ${fmt((b.xMin + b.xMax) / 2)}, y ${fmt((b.yMin + b.yMax) / 2)} · ` + (st.bounds ? "custom (this browser)" : cfgBounds ? "from airports.json" : "default");
  }
  function syncLegacyFields() {
    const b = getBounds();
    [["bXMin", "xMin"], ["bXMax", "xMax"], ["bYMin", "yMin"], ["bYMax", "yMax"]].forEach(([id, k]) => { const el = $(id); if (el) el.value = b[k]; });
  }

  // ---------- keyboard ----------
  function onKey(e) {
    const t = e.target, tag = (t.tagName || "").toLowerCase(), typing = tag === "input" || tag === "textarea" || tag === "select" || t.isContentEditable;
    if (!AL.on) {
      if (!typing && !e.ctrlKey && !e.metaKey && !e.altKey && (e.key === "a" || e.key === "A")) { e.preventDefault(); e.stopImmediatePropagation(); enter(); }
      return;
    }
    const k = e.key;
    if (k === "Escape") {
      e.stopImmediatePropagation();
      if (typing) { t.blur(); return; }
      if (AL.fit.active !== null) { AL.fit.active = null; fitUI(); return; }
      requestClose(); return;
    }
    if (typing) return;
    if ((e.ctrlKey || e.metaKey) && (k === "z" || k === "Z")) { e.preventDefault(); e.stopImmediatePropagation(); undo(); return; }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const step = (+$("alStep").value || 100) * (e.shiftKey ? 10 : 1);
    const mv = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[k]; // up = north = -y
    if (mv) { e.preventDefault(); nudge(mv[0] * step, mv[1] * step); }
    else if (k === "+" || k === "=") scaleBy(1.01);
    else if (k === "-" || k === "_") scaleBy(0.99);
    else if (k === "Enter" && tag !== "button") { e.preventDefault(); commit(); }
    else { if (k.length === 1 && k !== "0") e.stopImmediatePropagation(); return; } // keep the app's other shortcuts quiet while aligning
    e.stopImmediatePropagation();
  }

  // ---------- wiring ----------
  window.initAligner = function initAligner() {
    if (AL.ready) return;
    AL.ready = true;
    AL.img = mapImage?.overlay || null; // the full-size image: on the map all the time, or (with tiles) only while aligning
    if (!AL.img) map.eachLayer((l) => { if (l instanceof L.ImageOverlay) AL.img = l; });
    bindPointer();
    map.on("click", (e) => { if (AL.on && AL.fit.active !== null) fitClick(e.latlng); });
    const toggle = () => (AL.on ? requestClose() : enter());
    $("btnAlign").onclick = toggle; $("btnAlign2").onclick = () => { if (!AL.on) enter(); };
    $("alCancel").onclick = requestClose; $("alSave").onclick = commit; $("alUndo").onclick = undo;
    $("alDefault").onclick = () => { push(); set(dflt()); };
    $("alCopy").onclick = copyJson;
    $("alMin").onclick = () => { const m = $("alignpanel").classList.toggle("min"); $("alMin").textContent = m ? "▴" : "▾"; $("alMin").setAttribute("aria-expanded", String(!m)); };
    document.querySelectorAll("[data-nudge]").forEach((b) => b.addEventListener("click", () => { const [x, y] = b.dataset.nudge.split(",").map(Number), s = +$("alStep").value || 100; nudge(x * s, y * s); }));
    document.querySelectorAll("[data-scale]").forEach((b) => b.addEventListener("click", () => scaleBy(+b.dataset.scale)));
    [["alCx", "cx"], ["alCy", "cy"], ["alW", "w"]].forEach(([id, key]) => $(id).addEventListener("change", () => {
      const v = +$(id).value;
      if (!isFinite(v) || $(id).value === "") { render(); return; }
      push(); set({ ...AL.cur, [key]: v });
    }));
    $("alOpacity").addEventListener("input", (e) => AL.img.setOpacity(+e.target.value / 100));
    document.querySelectorAll("[data-pick]").forEach((b) => b.addEventListener("click", () => {
      const i = +b.dataset.pick;
      AL.fit.active = AL.fit.active === i ? null : i; fitUI();
    }));
    ["fitA", "fitB"].forEach((id) => $(id).addEventListener("change", solve));
    document.addEventListener("keydown", onKey, true); // capture: runs before the app's own shortcuts
    syncLegacyFields(); readout();
    if (!AL.img) { $("btnAlign").disabled = true; $("btnAlign2").disabled = true; $("btnAlign").title = "No map image found"; }
  };
})();
