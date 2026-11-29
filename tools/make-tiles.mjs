#!/usr/bin/env node
// Cuts the map image into a tile pyramid so the browser only loads what is on screen.
//
//   npm install
//   npm run tiles                       # web/assets/map.png -> web/assets/tiles/
//   npm run tiles -- --format png       # lossless tiles (bigger). Default is webp.
//   npm run tiles -- --tile 512 --quality 85
//
// Output: web/assets/tiles/meta.json and web/assets/tiles/map_files/<level>/<x>_<y>.<ext> (DeepZoom layout, no overlap).
// The app uses the tiles automatically when meta.json exists; delete the tiles folder to go back to the single image.
// Run it again whenever web/assets/map.png changes. Alignment (the aligner) does not need new tiles.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const opt = (name, d) => { const i = args.indexOf("--" + name); return i >= 0 && args[i + 1] ? args[i + 1] : d; };

const SRC = path.resolve(ROOT, opt("src", "web/assets/map.png"));
const OUT = path.resolve(ROOT, opt("out", "web/assets/tiles"));
const TILE = Math.max(64, Math.min(1024, +opt("tile", 256)));
const FORMAT = opt("format", "webp").toLowerCase().replace("jpeg", "jpg");
const QUALITY = Math.max(1, Math.min(100, +opt("quality", 90)));
if (!["webp", "png", "jpg"].includes(FORMAT)) { console.error(`Unknown --format "${FORMAT}". Use webp, png or jpg.`); process.exit(1); }
if (!fs.existsSync(SRC)) { console.error(`Cannot find ${SRC}`); process.exit(1); }

const { width: W, height: H } = await sharp(SRC, { limitInputPixels: false }).metadata();
if (!W || !H) { console.error("Could not read the image size."); process.exit(1); }

// DeepZoom level L is the image halved (maxLevel - L) times, down to 1 px. The app only needs the levels from full size down
// to the first one that fits inside a single tile, so `levels` is how many of those to use.
const maxLevel = Math.ceil(Math.log2(Math.max(W, H)));
const levels = Math.max(1, Math.ceil(Math.log2(Math.max(W, H) / TILE)) + 1);

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

console.log(`Tiling ${path.relative(ROOT, SRC)} (${W} x ${H}) into ${TILE}px ${FORMAT} tiles...`);
let img = sharp(SRC, { limitInputPixels: false });
img = FORMAT === "png" ? img.png({ compressionLevel: 9 }) : FORMAT === "jpg" ? img.jpeg({ quality: QUALITY }) : img.webp({ quality: QUALITY });
await img.tile({ size: TILE, overlap: 0, layout: "dz", container: "fs" }).toFile(path.join(OUT, "map.dzi"));

// Depending on the sharp version the pyramid lands in map_files or map.dzi_files (and the descriptor in map.dzi or map.dzi.dzi). Normalise to map_files.
const files = path.join(OUT, "map_files");
if (!fs.existsSync(files)) {
  const found = fs.readdirSync(OUT).find((n) => n.endsWith("_files") && fs.statSync(path.join(OUT, n)).isDirectory());
  if (!found) { console.error("sharp wrote no tile folder."); process.exit(1); }
  fs.renameSync(path.join(OUT, found), files);
}
for (const n of fs.readdirSync(OUT)) if (n.endsWith(".dzi")) fs.rmSync(path.join(OUT, n), { force: true });
fs.rmSync(path.join(files, "vips-properties.xml"), { force: true });

// levels below `levels` (the tiny 1-tile ones) are never used, so drop them to keep the folder small
for (const d of fs.readdirSync(files)) if (+d < maxLevel - (levels - 1)) fs.rmSync(path.join(files, d), { recursive: true, force: true });
fs.rmSync(path.join(OUT, "map.dzi"), { force: true });

// the tile files' real extension (sharp may write ".jpeg" for jpg), read from the first full-resolution tile
const sample = fs.readdirSync(path.join(files, String(maxLevel))).find((f) => f.includes("_"));
if (!sample) { console.error("No tiles were written."); process.exit(1); }
const meta = { w: W, h: H, tile: TILE, levels, maxLevel, ext: path.extname(sample).slice(1), v: Date.now() };
fs.writeFileSync(path.join(OUT, "meta.json"), JSON.stringify(meta));

let count = 0, bytes = 0;
const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (e.name !== "meta.json") { count++; bytes += fs.statSync(p).size; } } };
walk(OUT);
console.log(`Done: ${count} tiles over ${levels} levels, ${(bytes / 1e6).toFixed(1)} MB (source image: ${(fs.statSync(SRC).size / 1e6).toFixed(1)} MB).`);
console.log("Reload the map. Delete web/assets/tiles to go back to the single image.");
