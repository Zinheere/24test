"use strict";
/* Tiled map image: a Leaflet layer that draws assets/map.png from the tile pyramid written by tools/make-tiles.mjs.

   Only the tiles on screen are fetched, and each zoom level uses the pyramid level closest to its scale, so the first paint
   needs a few small files instead of one huge image, and zooming far out never decodes the full-resolution picture.

   The image is described by lat/lng bounds (the same bounds as the `bounds` block in airports.json), so changing the image's position or scale only means
   calling setBounds(). Tiles are composed onto 256 px canvases because the image's scale is arbitrary (studs per pixel),
   not a power of two. */
L.TiledMap = L.GridLayer.extend({
  // loadBuffer: how many extra tiles to load all round the visible ones, so the map is already there when you pan or zoom. keepBuffer (kept past loadBuffer) is how far beyond that tiles stay on screen.
  options: { tileSize: 256, minZoom: -20, maxZoom: 20, noWrap: true, loadBuffer: 2, keepBuffer: 4 },

  // meta: { w, h, tile, levels, maxLevel, ext, v } from assets/tiles/meta.json; bounds: [[south, west], [north, east]] in Leaflet lat/lng
  initialize(meta, bounds, opts) {
    L.setOptions(this, opts);
    this.meta = meta;
    this._cache = new Map(); // url -> Promise<Image | null>, least recently used last
    this._cacheMax = Math.max(80, Math.floor(160e6 / (meta.tile * meta.tile * 4))); // about 160 MB of decoded tiles (room for the preloaded ring)
    this.setBounds(bounds);
  },

  setBounds(bounds) {
    this._b = L.latLngBounds(bounds);
    this.options.bounds = this._b; // GridLayer then skips tiles that fall outside the image
    if (this._map) this.redraw();
    return this;
  },

  // Leaflet loads only the tiles inside the view; widening that area by loadBuffer tiles on every side preloads the surroundings (and the kept ring in keepBuffer sits outside it).
  _getTiledPixelBounds(center) {
    const b = L.GridLayer.prototype._getTiledPixelBounds.call(this, center), pad = (this.options.loadBuffer || 0) * this.getTileSize().x;
    return L.bounds(b.min.subtract([pad, pad]), b.max.add([pad, pad]));
  },

  // pyramid level n (0 = full resolution) is the image halved n times; level n has ceil(w / 2^n) x ceil(h / 2^n) pixels
  _url(n, tx, ty) {
    const m = this.meta;
    return `assets/tiles/map_files/${m.maxLevel - n}/${tx}_${ty}.${m.ext}?v=${m.v || 0}`;
  },

  _img(url) {
    let p = this._cache.get(url);
    if (p) { this._cache.delete(url); this._cache.set(url, p); return p; }
    p = new Promise((res) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => res(null); i.src = url; });
    this._cache.set(url, p);
    if (this._cache.size > this._cacheMax) this._cache.delete(this._cache.keys().next().value);
    return p;
  },

  createTile(coords, done) {
    const sz = this.getTileSize(), cv = L.DomUtil.create("canvas", "leaflet-tile");
    cv.width = sz.x; cv.height = sz.y;
    const M = this.meta, T = M.tile, z = coords.z;
    // the image's corners in this zoom level's pixel space (the same space the tile grid lives in), and this tile's top-left corner
    const nw = this._map.project(this._b.getNorthWest(), z), se = this._map.project(this._b.getSouthEast(), z);
    const o = coords.scaleBy(sz);
    const s = (se.x - nw.x) / M.w; // screen pixels per full-resolution image pixel
    // the coarsest level that is still at least as sharp as the screen
    const n = Math.max(0, Math.min(M.levels - 1, Math.floor(-Math.log2(s) + 1e-6)));
    const lw = Math.ceil(M.w / 2 ** n), lh = Math.ceil(M.h / 2 ** n);
    const kx = (se.x - nw.x) / lw, ky = (se.y - nw.y) / lh; // screen pixels per pixel of this level
    const tx0 = Math.max(0, Math.floor((o.x - nw.x) / kx / T)), tx1 = Math.min(Math.ceil(lw / T) - 1, Math.floor((o.x + sz.x - nw.x) / kx / T));
    const ty0 = Math.max(0, Math.floor((o.y - nw.y) / ky / T)), ty1 = Math.min(Math.ceil(lh / T) - 1, Math.floor((o.y + sz.y - nw.y) / ky / T));
    const jobs = [];
    for (let ty = ty0; ty <= ty1; ty++) for (let tx = tx0; tx <= tx1; tx++) jobs.push(this._img(this._url(n, tx, ty)).then((img) => img && { img, tx, ty }));
    Promise.all(jobs).then((list) => {
      const ctx = cv.getContext("2d");
      ctx.imageSmoothingQuality = "high";
      for (const j of list) {
        if (!j) continue; // a missing tile leaves a gap rather than breaking the map
        // snap outward to whole pixels so neighbouring tiles overlap by a hair instead of leaving seams
        const x0 = Math.floor(nw.x + j.tx * T * kx - o.x), x1 = Math.ceil(nw.x + Math.min(lw, (j.tx + 1) * T) * kx - o.x);
        const y0 = Math.floor(nw.y + j.ty * T * ky - o.y), y1 = Math.ceil(nw.y + Math.min(lh, (j.ty + 1) * T) * ky - o.y);
        ctx.drawImage(j.img, x0, y0, x1 - x0, y1 - y0);
      }
      done(null, cv);
    });
    return cv;
  },
});
