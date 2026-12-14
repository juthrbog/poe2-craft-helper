// Draws the app icon source (1024x1024 PNG) with no dependencies.
// A dark rounded square with an amber diamond and a small rune line.
// Usage: node src-tauri/scripts/make-icon.mjs <out.png>
// Then:  npx -y @tauri-apps/cli@2 icon <out.png> -o src-tauri/icons
import { writeFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';

const N = 1024;
const px = Buffer.alloc(N * N * 4);

function blend(i, r, g, b, a) {
  const ia = 1 - a;
  px[i] = Math.round(r * a + px[i] * ia);
  px[i + 1] = Math.round(g * a + px[i + 1] * ia);
  px[i + 2] = Math.round(b * a + px[i + 2] * ia);
  px[i + 3] = Math.min(255, Math.round(255 * a + px[i + 3] * ia));
}

// Signed distance helpers (negative inside).
function roundedSquare(x, y, half, radius) {
  const qx = Math.abs(x) - half + radius;
  const qy = Math.abs(y) - half + radius;
  const ox = Math.max(qx, 0);
  const oy = Math.max(qy, 0);
  return Math.hypot(ox, oy) + Math.min(Math.max(qx, qy), 0) - radius;
}
function diamond(x, y, r) {
  return (Math.abs(x) + Math.abs(y) - r) / Math.SQRT2;
}
const cover = (d) => Math.max(0, Math.min(1, 0.5 - d));

for (let y = 0; y < N; y++) {
  for (let x = 0; x < N; x++) {
    const i = (y * N + x) * 4;
    const cx = x - N / 2 + 0.5;
    const cy = y - N / 2 + 0.5;
    // Background tile with a vertical gradient.
    const bg = cover(roundedSquare(cx, cy, 480, 160));
    if (bg > 0) {
      const t = y / N;
      blend(i, 24 + 14 * t, 22 + 10 * t, 30 + 18 * t, bg);
    }
    // Amber ring diamond.
    const outer = cover(diamond(cx, cy, 330));
    const inner = cover(-diamond(cx, cy, 270));
    const ring = Math.min(outer, inner);
    if (ring > 0) blend(i, 226, 168, 74, ring);
    // Solid inner diamond.
    const core = cover(diamond(cx, cy, 170));
    if (core > 0) blend(i, 245, 205, 120, core);
    // Dark slot in the middle (an "open affix slot").
    const slot = cover(roundedSquare(cx, cy, 46, 12));
    if (slot > 0) blend(i, 30, 26, 36, slot);
  }
}

function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(N, 0);
ihdr.writeUInt32BE(N, 4);
ihdr[8] = 8; // bit depth
ihdr[9] = 6; // RGBA
const raw = Buffer.alloc(N * (N * 4 + 1));
for (let y = 0; y < N; y++) {
  raw[y * (N * 4 + 1)] = 0;
  px.copy(raw, y * (N * 4 + 1) + 1, y * N * 4, (y + 1) * N * 4);
}
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', ihdr),
  chunk('IDAT', deflateSync(raw, { level: 9 })),
  chunk('IEND', Buffer.alloc(0)),
]);
writeFileSync(process.argv[2] ?? 'app-icon.png', png);
