# Map24 (v1.3.31)

Node server holds one upstream connection to 24data, caches state, and fans out to browsers over SSE. The frontend is a static Leaflet map.

## Run
    npm install
    cp .env.example .env     # optional
    npm start                # or: npm run dev (loads .env)
Open http://localhost:3000. Requires Node 20+.

## Before it looks right
1. Put your PTFS map image at `web/assets/map.png`.
2. Set where the image sits on the map with the `bounds` block in `web/airports.json`:

       "bounds": { "xMin": -30000, "xMax": 30000, "yMin": -30000, "yMax": 30000 }

   `xMin` and `xMax` set the position and the scale (studs across the image). The y range is worked out from the image's own proportions, centred on the y range you give, so the image can never be stretched. Reload the page after changing it.
3. Check it by hovering the map: the live stud coordinates show in the bottom-left corner (click to copy). Compare them with where known airports really are.

## Faster map loading (tiles)
A big `map.png` is slow to load and heavy to zoom. Cut it into tiles once and the browser only fetches what is on screen:

    npm install              # installs sharp (dev only, used just for tiling)
    npm run tiles            # web/assets/map.png -> web/assets/tiles/   (options: --format png|webp|jpg, --tile 512, --quality 85)

The map uses the tiles automatically when `web/assets/tiles/meta.json` exists, and falls back to the single image when it does not. Delete `web/assets/tiles` to go back. Re-run `npm run tiles` whenever `map.png` changes; changing `bounds` does **not** need new tiles.

## Shortcuts
`/` search · `F` follow · `S` hide/show side panel · `0` fit map · `Esc` clear (closes the open airport too) · `?` list all shortcuts

## Side panel
- **Drag its inner edge** to make it wider or narrower (taller or shorter on a phone, where it sits under the map). Double-click the edge to reset. With the edge focused, arrow keys resize (Shift = bigger steps). The size is remembered.
- The **Airports & ATC** tab is one list: every airport with who is on ATC, the ATIS letter and the bearing/distance from you. Filter by *All*, *ATC online* (also hides unstaffed airports on the map) or *My route*. Pick an airport (or click it on the map) to open its card at the top: ATC and queues, ATIS, wind and runway components, inbound and ground traffic. Search matches airport codes and controller names; Enter opens the first match.
- In the **Flight** tab, enter a fix or airport code under **Direct to fix or airport** to get the heading and distance from your aircraft. Set your username under **My aircraft** to auto-select your flight once it appears in the feed. Aircraft on the ground within 2 NM of their flight-plan destination are marked as arrived.
- Landing FPM markers are shown only for the currently selected aircraft.
- Open tabs check for deployed versions and show a reload toast when an update is available.
- Replay opens from the map button column. Choose local start and end date-times (defaulting to the last 24 hours), then load replay; opening the controls does not start playback. The **Tools** tab contains share and airport/waypoint placement tools, while **Settings** contains display, trails, alerts, fuel and planning.
- Display settings include preset and custom accent colours, a separate fix colour, a persistent fixes visibility toggle, and adjustable fix-label size; fix labels remain visible at every zoom level and shrink as you zoom in.

## API
- `GET /api/snapshot?server=main|event`
- `GET /api/stream?server=main|event` (SSE: snapshot, aircraft, landing, controllers, atis, status)
- `GET /api/history?server=main|event&minutes=...` or `&since=<epoch-ms>&until=<epoch-ms>` (recorded frames and landing FPMs)
- `GET /api/health` (includes the running app version for update checks)

## Deploy
Needs a Node host (not static hosting). Put a reverse proxy with HTTPS in front and disable response buffering for `/api/stream`. Discord link previews use the Map24 wordmark and description; set `PUBLIC_URL=https://your-app.example.com` if your proxy does not forward the public host and protocol.

Set `DATA_DIR` to durable storage to retain flight plans, aircraft tracks, and replay history across restarts and deployments. Tracks are capped at 6,000 points per aircraft and removed 10 minutes after the aircraft was last seen; replay frames and touchdown FPMs are retained indefinitely by default. Set `HISTORY_MINUTES` to a positive number to cap replay retention. The server writes snapshots every 30 seconds and on normal shutdown.
