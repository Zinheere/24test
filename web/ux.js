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
    const sync = () => tabs.forEach((b) => b.setAttribute("aria-selected", String(b.classList.contains("on"))));
    tabs.forEach((b) => { b.setAttribute("role", "tab"); b.addEventListener("click", sync); });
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

  window.initEnhancements = function initEnhancements() {
    if (done) return;
    done = true;
    sidebar(); remember(); a11y(); coords(); trailControls();
    if (typeof initAligner === "function") initAligner();
  };
  if (window.__uiReady) window.initEnhancements(); // app.js finished before this file loaded
})();
