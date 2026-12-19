// Compacts India Post's "All India Pincode Boundary" GeoJSON (data.gov.in,
// Government Open Data License - India) into src/data/pincodeBoundaries.bin.gz.
//
//   node --max-old-space-size=4000 scripts/buildPincodeBoundaries.js <input.geojson>
//
// Format (gunzipped): uint32 LE header length, JSON header
// [[pincode, officeName, [pointsPerRing...]], ...], then zig-zag varint
// deltas of [lng, lat] * 1e4 for every ring, each ring starting from 0,0.
import fs from 'fs';
import zlib from 'zlib';

const SCALE = 1e4; // ~11 m
const TOLERANCE = 1.5; // simplification tolerance, in scaled units (~16 m)

const simplify = (pts) => {
  if (pts.length < 5) return pts;
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  while (stack.length) {
    const [s, e] = stack.pop();
    const [ax, ay] = pts[s];
    const dx = pts[e][0] - ax;
    const dy = pts[e][1] - ay;
    const len2 = dx * dx + dy * dy;
    let max = 0;
    let at = -1;
    for (let i = s + 1; i < e; i++) {
      const px = pts[i][0] - ax;
      const py = pts[i][1] - ay;
      const t = len2 ? Math.max(0, Math.min(1, (px * dx + py * dy) / len2)) : 0;
      const d = Math.hypot(px - t * dx, py - t * dy);
      if (d > max) { max = d; at = i; }
    }
    if (max > TOLERANCE) {
      keep[at] = 1;
      stack.push([s, at], [at, e]);
    }
  }
  return pts.filter((_, i) => keep[i]);
};

const bytes = [];
const writeVarint = (n) => {
  let v = n < 0 ? -n * 2 - 1 : n * 2;
  while (v >= 128) { bytes.push((v % 128) | 128); v = Math.floor(v / 128); }
  bytes.push(v);
};

const { features } = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const header = [];
for (const { properties, geometry } of features) {
  const pincode = String(properties.Pincode || '');
  if (!geometry || !/^[1-9]\d{5}$/.test(pincode)) continue;
  const polygons = geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates;
  const counts = [];
  for (const ring of polygons.flat()) {
    const pts = simplify(ring.map(([x, y]) => [Math.round(x * SCALE), Math.round(y * SCALE)]));
    if (pts.length < 4) continue;
    counts.push(pts.length);
    let px = 0;
    let py = 0;
    for (const [x, y] of pts) { writeVarint(x - px); writeVarint(y - py); px = x; py = y; }
  }
  if (counts.length) header.push([pincode, String(properties.Office_Name || '').trim(), counts]);
}

const head = Buffer.from(JSON.stringify(header));
const size = Buffer.alloc(4);
size.writeUInt32LE(head.length);
const out = zlib.gzipSync(Buffer.concat([size, head, Buffer.from(bytes)]), { level: 9 });
fs.writeFileSync(new URL('../src/data/pincodeBoundaries.bin.gz', import.meta.url), out);
console.log(`${header.length} areas, ${(out.length / 1e6).toFixed(1)} MB`);
