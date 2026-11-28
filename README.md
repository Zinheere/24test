# ATC24 Live Map (v1)

Node server holds one upstream connection to 24data, caches state, and fans out to browsers over SSE. The frontend is a static Leaflet map.

## Run
    npm install
    cp .env.example .env     # optional
    npm start                # or: npm run dev (loads .env)
Open http://localhost:3000. Requires Node 20+.

## Before it looks right
1. Put your PTFS map image at `web/assets/map.png`.
2. Edit `BOUNDS` at the top of the script in `web/index.html` (stud extents of the image). Plot known airports and tune until they line up.

## API
- `GET /api/snapshot?server=main|event`
- `GET /api/stream?server=main|event` (SSE: snapshot, aircraft, controllers, atis, status)
- `GET /api/health`

## Deploy
Needs a Node host (not static hosting). Put a reverse proxy with HTTPS in front and disable response buffering for `/api/stream`.

## Not in v1
Trails, ETA (needs `airports.json`), changed-only aircraft diffs, flight plan persistence, replay.
