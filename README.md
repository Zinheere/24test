# ATC24 Live Map (v1)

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

## Shortcuts
`/` search · `F` follow · `M` measure · `A` align map · `S` hide/show side panel · `0` fit map · `Esc` clear

## API
- `GET /api/snapshot?server=main|event`
- `GET /api/stream?server=main|event` (SSE: snapshot, aircraft, controllers, atis, status)
- `GET /api/health`

## Deploy
Needs a Node host (not static hosting). Put a reverse proxy with HTTPS in front and disable response buffering for `/api/stream`.

## Not in v1
Changed-only aircraft diffs, flight plan persistence.
