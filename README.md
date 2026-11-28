# Map24 (v1)

Node server holds one upstream connection to 24data, caches state, and fans out to browsers over SSE. The frontend is a static Leaflet map.

## Run
    npm install
    cp .env.example .env     # optional
    npm start                # or: npm run dev (loads .env)
Open http://localhost:3000. Requires Node 20+.

## Before it looks right
1. Put your PTFS map image at `web/assets/map.png`.
2. Line the image up with the airports. No typing or reloading needed:
   - Press **A** (or the ✥ button on the map) to open the map aligner.
   - **Drag the image** to move it. **Drag a corner handle**, or hold **Shift** and scroll, to scale it.
   - Or use **Two-point fit**: pick two placed airports far apart, click where each really is on the image, and scale and position are solved for you.
   - Arrow keys nudge (Shift = x10), `+` / `-` scale, `Ctrl+Z` undoes, `Enter` saves, `Esc` cancels. The opacity slider lets you see the airport markers through the image.
   - **Save** stores it in your browser. **Copy JSON** copies a `bounds` block; paste it into `web/airports.json` to make the alignment permanent for everyone.
3. The old numeric fields are still available under Tools → Map calibration → Numeric bounds (advanced).

Hover the map to see live stud coordinates in the bottom-left corner (click to copy).

## Faster map loading (tiles)
A big `map.png` is slow to load and heavy to zoom. Cut it into tiles once and the browser only fetches what is on screen:

    npm install              # installs sharp (dev only, used just for tiling)
    npm run tiles            # web/assets/map.png -> web/assets/tiles/   (options: --format png|webp|jpg, --tile 512, --quality 85)

The map uses the tiles automatically when `web/assets/tiles/meta.json` exists, and falls back to the single image when it does not. Delete `web/assets/tiles` to go back. Re-run `npm run tiles` whenever `map.png` changes; moving or scaling the map with the aligner does **not** need new tiles. (While the aligner is open it shows the full image so dragging stays smooth, so that is the only time `map.png` itself is downloaded.)

## Shortcuts
`/` search · `F` follow · `M` measure · `A` align map · `S` hide/show side panel · `0` fit map · `Esc` clear (closes the open airport too)

## Side panel
- **Drag its inner edge** to make it wider or narrower (taller or shorter on a phone, where it sits under the map). Double-click the edge to reset. With the edge focused, arrow keys resize (Shift = bigger steps). The size is remembered.
- The **Airports & ATC** tab is one list: every airport with who is on ATC, the ATIS letter and the bearing/distance from you. Filter by *All*, *ATC online* (also hides unstaffed airports on the map) or *My route*. Pick an airport (or click it on the map) to open its card at the top: ATC and queues, ATIS, wind and runway components, inbound and ground traffic. Search matches airport codes and controller names; Enter opens the first match.

## API
- `GET /api/snapshot?server=main|event`
- `GET /api/stream?server=main|event` (SSE: snapshot, aircraft, controllers, atis, status)
- `GET /api/health`

## Deploy
Needs a Node host (not static hosting). Put a reverse proxy with HTTPS in front and disable response buffering for `/api/stream`.

## Not in v1
Changed-only aircraft diffs, flight plan persistence.
