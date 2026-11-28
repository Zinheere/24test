"use strict";
/* UX enhancements layered on top of app.js: collapsible sidebar, remembered tab and panel state,
   live cursor coordinates, tab accessibility. Called once from app.js after the UI is wired. */
(function () {
  let done = false;

  function sidebar() {
    const btn = $("btnSide");
    const apply = (hide, persist) => {
      document.body.classList.toggle("noside", hide);
      btn.classList.toggle("on", hide);
      btn.setAttribute("aria-pressed", String(hide));
      btn.title = hide ? "Show side panel (S)" : "Hide side panel (S)";
      if (persist) LS.set("noside", hide);
      map.invalidateSize({ animate: false }); // the map container just changed size
    };
    btn.onclick = () => apply(!document.body.classList.contains("noside"), true);
    apply(!!LS.get("noside", false), false);
    document.addEventListener("keydown", (e) => {
      const tag = (e.target.tagName || "").toLowerCase();
      if (tag === "input" || tag === "textarea" || tag === "select" || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === "s" || e.key === "S") btn.click();
    });
  }

  // Drag the panel's inner edge to resize it: wider or narrower on a computer, taller or shorter on a phone (where the panel sits under the map).
  // With the handle focused the arrow keys resize too (Shift = bigger steps), Enter or a double-click resets, and the size is remembered.
  function sideResize() {
    const h = $("sideResize"), root = document.documentElement, aside = document.querySelector("aside"), mq = window.matchMedia("(max-width:800px)");
    const LIM = {
      w: () => ({ min: 300, max: Math.round(Math.min(760, innerWidth * 0.7)), prop: "--side", key: "sidew" }),
      h: () => ({ min: 140, max: Math.round(innerHeight * 0.85), prop: "--sideh", key: "sideh" }),
    };
    const lim = () => (mq.matches ? LIM.h() : LIM.w());
    const clamp = (v, l) => Math.max(l.min, Math.min(l.max, Math.round(v)));
    const size = () => { const r = aside.getBoundingClientRect(); return mq.matches ? r.height : r.width; };
    let raf = 0, last = null;
    const refresh = () => { // the map container changed size: let Leaflet catch up (once per frame while dragging) and keep the ARIA values current
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        map.invalidateSize({ animate: false });
        const l = lim();
        h.setAttribute("aria-orientation", mq.matches ? "horizontal" : "vertical");
        h.setAttribute("aria-valuemin", String(l.min)); h.setAttribute("aria-valuemax", String(l.max)); h.setAttribute("aria-valuenow", String(Math.round(size())));
      });
    };
    const set = (v, persist) => {
      const l = lim(); last = clamp(v, l);
      root.style.setProperty(l.prop, last + "px");
      if (persist) LS.set(l.key, last);
      refresh();
    };
    const restore = () => { // saved sizes, clamped to the current window (also runs when the window is resized or rotated)
      for (const l of [LIM.w(), LIM.h()]) {
        const v = LS.get(l.key, null);
        if (typeof v === "number") root.style.setProperty(l.prop, clamp(v, l) + "px"); else root.style.removeProperty(l.prop);
      }
      refresh();
    };
    const reset = () => { const l = lim(); root.style.removeProperty(l.prop); LS.set(l.key, null); refresh(); };

    let drag = null;
    h.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || drag !== null) return;
      drag = e.pointerId; last = null;
      try { h.setPointerCapture(e.pointerId); } catch { /* not capturable */ }
      document.body.classList.add("resizing");
      e.preventDefault();
    });
    h.addEventListener("pointermove", (e) => { if (drag === e.pointerId) set(mq.matches ? innerHeight - e.clientY : innerWidth - e.clientX, false); });
    const end = (e) => {
      if (drag !== e.pointerId) return;
      drag = null; document.body.classList.remove("resizing");
      if (last !== null) LS.set(lim().key, last);
    };
    h.addEventListener("pointerup", end); h.addEventListener("pointercancel", end);
    h.addEventListener("dblclick", reset);
    h.addEventListener("keydown", (e) => {
      const step = e.shiftKey ? 80 : 20;
      const d = mq.matches ? { ArrowUp: step, ArrowDown: -step }[e.key] : { ArrowLeft: step, ArrowRight: -step }[e.key]; // towards the map = bigger panel
      if (d !== undefined) { e.preventDefault(); set(size() + d, true); }
      else if (e.key === "Enter") { e.preventDefault(); reset(); }
    });
    window.addEventListener("resize", restore);
    mq.addEventListener("change", restore);
    restore();
  }

  function remember() {
    // last open tab
    const tabs = document.querySelectorAll("#tabs button");
    tabs.forEach((b) => b.addEventListener("click", () => LS.set("tab", b.dataset.tab)));
    const saved = LS.get("tab", null);
    if (saved && document.querySelector(`#tabs button[data-tab="${saved}"]`)) showTab(saved);
    // which Tools groups are open
    document.querySelectorAll("details.grp").forEach((d) => {
      const key = "grp." + d.querySelector("summary").textContent.trim();
      const v = LS.get(key, null);
      if (v !== null) d.open = !!v;
      d.addEventListener("toggle", () => LS.set(key, d.open));
    });
  }

  function a11y() {
    const nav = $("tabs"), tabs = [...nav.querySelectorAll("button")];
    const sync = () => tabs.forEach((b) => { const on = b.classList.contains("on"); b.setAttribute("aria-selected", String(on)); b.tabIndex = on ? 0 : -1; }); // only the open tab is in the Tab order; arrows move between tabs
    tabs.forEach((b) => {
      b.setAttribute("role", "tab"); b.addEventListener("click", sync);
      b.id = "tab-" + b.dataset.tab; b.setAttribute("aria-controls", "pane-" + b.dataset.tab);
    });
    document.querySelectorAll("section[data-pane]").forEach((s) => { s.id = "pane-" + s.dataset.pane; s.setAttribute("role", "tabpanel"); s.setAttribute("aria-labelledby", "tab-" + s.dataset.pane); });
    new MutationObserver(sync).observe(nav, { subtree: true, attributes: true, attributeFilter: ["class"] }); // showTab() is also called from code
    sync();
    nav.addEventListener("keydown", (e) => { // arrow keys move between tabs
      const i = tabs.indexOf(document.activeElement);
      if (i < 0 || (e.key !== "ArrowRight" && e.key !== "ArrowLeft")) return;
      const n = tabs[(i + (e.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length];
      n.focus(); n.click(); e.preventDefault();
    });
  }

  // live stud coordinates under the cursor: also the quickest way to read off positions while calibrating
  function coords() {
    const el = $("coords");
    map.on("mousemove", (e) => { el.hidden = false; el.textContent = `x ${Math.round(e.latlng.lng).toLocaleString("en")} · y ${Math.round(-e.latlng.lat).toLocaleString("en")}`; });
    map.on("mouseout", () => { el.hidden = true; });
    el.onclick = async () => {
      const t = el.textContent.replace(/[·,]/g, "").replace(/\s+/g, " ").trim();
      try { await navigator.clipboard.writeText(t); toast("Copied " + esc(t), "", 2500); } catch { /* clipboard blocked */ }
    };
  }

  // trail options: clearing everything recorded so far. (Which trail is drawn, short or full, follows the selection in app.js.)
  function trailControls() {
    $("btnClearTrails").onclick = () => {
      for (const t of trails.values()) { t.pts = []; t.gate = 0; t.sm = null; t.v++; if (t.line) { trailLayer.removeLayer(t.line); t.line = null; } }
      LS.set("trails", null); savedTrails = null;
      toast("Trails cleared. Airborne aircraft start a new trail now.", "", 4000);
    };
  }

  // Shortcuts dialog: opens from the ? button or the ? key. It is a native modal <dialog>, so focus stays inside and Esc closes it.
  function help() {
    const dlg = $("help"), btn = $("btnHelp");
    if (!dlg || !btn) return;
    if (typeof dlg.showModal !== "function") { btn.hidden = true; return; } // very old browser
    const open = () => { if (!dlg.open) dlg.showModal(); };
    btn.onclick = open;
    $("helpClose").onclick = () => dlg.close();
    dlg.addEventListener("click", (e) => { if (e.target === dlg) dlg.close(); }); // click on the dimmed backdrop
    dlg.addEventListener("keydown", (e) => { // nothing typed in here may trigger the map shortcuts underneath
      if (e.key === "?") { e.preventDefault(); dlg.close(); }
      e.stopPropagation();
    });
    dlg.addEventListener("close", () => { if (document.body.contains(btn) && btn.offsetParent) btn.focus({ preventScroll: true }); });
    document.addEventListener("keydown", (e) => {
      const tag = (e.target.tagName || "").toLowerCase();
      if (tag === "input" || tag === "textarea" || tag === "select" || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === "?") { e.preventDefault(); open(); }
    });
  }

  // Theme: "Match system" follows the operating system's light or dark setting and keeps the browser bar colour in step.
  function theme() {
    const sel = $("setTheme"), mq = window.matchMedia("(prefers-color-scheme: light)"), meta = document.querySelector('meta[name="theme-color"]');
    const apply = () => {
      const pref = sel.value || "dark";
      const t = pref === "system" ? (mq.matches ? "light" : "dark") : pref;
      document.documentElement.dataset.theme = t;
      if (meta) meta.content = t === "light" ? "#ffffff" : "#131a24";
    };
    sel.addEventListener("change", apply); // runs after app.js's own handler, so it has the final say
    mq.addEventListener("change", apply);
    apply();
  }

  // Connection badge: a plain-language tooltip, and a toast when the live feed drops or comes back (not on the first connect).
  function connection() {
    const b = $("badge"), TIP = { live: "Receiving live data", stale: "Data is delayed, or the server is polling", off: "No data from the game right now" };
    let prev = "";
    const read = () => ["live", "stale", "off"].find((c) => b.classList.contains(c)) || "";
    new MutationObserver(() => {
      const k = read();
      if (!k) return;
      b.title = TIP[k];
      if (prev && k !== prev) {
        if (k === "live") toast("Live data is back.", "", 3500);
        else if (k === "off") toast("Lost the live feed. Positions shown are the last known ones.", "bad", 8000);
        else if (prev === "live") toast("Data is delayed. Positions may be out of date.", "warn", 6000);
      }
      prev = k;
    }).observe(b, { attributes: true, attributeFilter: ["class"] });
    prev = read();
  }

  // a soft shadow under the sticky panel header once the content has scrolled beneath it
  function headShadow() {
    const aside = document.querySelector("aside"), head = aside.querySelector(".aside-head");
    const f = () => head.classList.toggle("scrolled", aside.scrollTop > 2);
    aside.addEventListener("scroll", f, { passive: true });
    f();
  }

  window.initEnhancements = function initEnhancements() {
    if (done) return;
    done = true;
    sidebar(); sideResize(); remember(); a11y(); coords(); trailControls();
    help(); theme(); connection(); headShadow();

    if (typeof initAligner === "function") initAligner();
  };
  if (window.__uiReady) window.initEnhancements(); // app.js finished before this file loaded
})();
