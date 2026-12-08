#!/usr/bin/env node
/**
 * Converts MPFB2 JSON data packs into compact external binary `.aspack` containers
 * (magic "ASPK\x01" + uint32 headerLen + JSON metadata + raw zlib-compressed binary chunks,
 * eliminating ~33% base64 bloat and keeping 16 MB of morph data OUT of JS bundles).
 *
 * The JSON inputs come from `extract-mpfb-kernel.ts` and `extract-mpfb-proxy-low.ts`.
 *
 * Usage:
 *   node scripts/pack-mpfb-data.mjs [--from /path/to/mpfb-json-dir] [--out ../../packages/parahuman-data/packs]
 *
 * `--from` falls back to MPFB_JSON_SRC, then to `.mpfb-json/` in this package.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { unzlibSync, zlibSync } from 'fflate';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');

const args = process.argv.slice(2);
function getFlag(name, fallback) {
  const idx = args.indexOf(name);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : fallback;
}

const defaultFromDir = path.resolve(__dirname, '..', '.mpfb-json');
const fromDir = getFlag('--from', process.env.MPFB_JSON_SRC || (fs.existsSync(defaultFromDir) ? defaultFromDir : ''));
const outDir = path.resolve(getFlag('--out', path.join(repoRoot, 'packages', 'parahuman-data', 'packs')));

if (!fromDir || !fs.existsSync(fromDir)) {
  console.error('Usage: node scripts/pack-mpfb-data.mjs --from <dir-containing-mpfb-*.json> [--out <packs-dir>]');
  process.exit(1);
}

fs.mkdirSync(outDir, { recursive: true });

function decodeB64Zlib(b64) {
  return unzlibSync(Buffer.from(b64, 'base64'));
}

/**
 * Binary `.aspack` v1 format:
 *   bytes 0..4   = "ASPK\x01"
 *   bytes 5..7   = reserved (0, 0, 0)
 *   bytes 8..11  = uint32 LE headerLen
 *   bytes 12..15 = uint32 LE payloadLen (zlib-compressed concatenated aligned binary buffers)
 *   bytes 16..   = UTF-8 JSON header (referencing { offset, length } in decompressed payload) + compressed payload
 */
function writeAspack(outFile, meta, binaryBuffers) {
  const chunks = {};
  let totalRaw = 0;
  for (const [key, buf] of Object.entries(binaryBuffers)) {
    // 4-byte align each chunk
    const aligned = (totalRaw + 3) & ~3;
    chunks[key] = { offset: aligned, length: buf.byteLength };
    totalRaw = aligned + buf.byteLength;
  }

  const rawPayload = new Uint8Array(totalRaw);
  for (const [key, buf] of Object.entries(binaryBuffers)) {
    rawPayload.set(buf, chunks[key].offset);
  }
  const compressed = zlibSync(rawPayload, { level: 6 });

  const headerObj = { schema: 'aspack/1', rawBytes: totalRaw, chunks, meta };
  const headerBytes = Buffer.from(JSON.stringify(headerObj), 'utf8');

  const out = Buffer.alloc(16 + headerBytes.length + compressed.byteLength);
  out.write('ASPK', 0, 'ascii');
  out[4] = 1;
  out.writeUInt32LE(headerBytes.length, 8);
  out.writeUInt32LE(compressed.byteLength, 12);
  headerBytes.copy(out, 16);
  Buffer.from(compressed.buffer, compressed.byteOffset, compressed.byteLength).copy(out, 16 + headerBytes.length);

  fs.writeFileSync(outFile, out);
  console.log(
    `[aspack] ${path.basename(outFile).padEnd(24)} ${(out.byteLength / 1024).toFixed(1).padStart(8)} KB  (raw ${(totalRaw / 1024).toFixed(1)} KB)`,
  );
}

// 1. mesh.aspack
{
  const j = JSON.parse(fs.readFileSync(path.join(fromDir, 'mpfb-mesh.json'), 'utf8'));
  writeAspack(
    path.join(outDir, 'mesh.aspack'),
    {
      skinVerts: j.skinVerts,
      renderVerts: j.renderVerts,
      triangles: j.triangles,
      eyeL: j.eyeL,
      eyeR: j.eyeR,
      landmarks: j.landmarks,
    },
    {
      base: decodeB64Zlib(j.base),
      uvMap: decodeB64Zlib(j.uvMap),
      uv: decodeB64Zlib(j.uv),
      tri: decodeB64Zlib(j.tri),
      skinTri: decodeB64Zlib(j.skinTri),
      regions: decodeB64Zlib(j.regions),
    },
  );
}

// 2. proxy-low.aspack
{
  const j = JSON.parse(fs.readFileSync(path.join(fromDir, 'mpfb-proxy-low.json'), 'utf8'));
  const bufs = {};
  const meta = { variants: {} };
  for (const variant of ['male', 'female']) {
    const v = j.variants[variant];
    meta.variants[variant] = {
      id: v.id,
      skinVerts: v.skinVerts,
      renderVerts: v.renderVerts,
      triangles: v.triangles,
      xScale: v.xScale,
      yScale: v.yScale,
      zScale: v.zScale,
    };
    for (const field of ['uvMap', 'uv', 'tri', 'skinTri', 'srcV', 'srcW', 'offset', 'regions']) {
      bufs[`${variant}.${field}`] = decodeB64Zlib(v[field]);
    }
  }
  writeAspack(path.join(outDir, 'proxy-low.aspack'), meta, bufs);
}

// 3. skeleton.aspack
{
  const j = JSON.parse(fs.readFileSync(path.join(fromDir, 'mpfb-skeleton.json'), 'utf8'));
  writeAspack(
    path.join(outDir, 'skeleton.aspack'),
    {
      bones: j.bones,
      k: j.k,
      breastL: j.breastL,
      breastR: j.breastR,
      rules: j.rules,
    },
    {
      idx: decodeB64Zlib(j.idx),
      w: decodeB64Zlib(j.w),
      points: decodeB64Zlib(j.points),
    },
  );
}

// 4. targets-macro.aspack & targets-detail.aspack
for (const [srcName, dstName] of [
  ['mpfb-targets-macro.json', 'targets-macro.aspack'],
  ['mpfb-targets-detail.json', 'targets-detail.aspack'],
]) {
  const j = JSON.parse(fs.readFileSync(path.join(fromDir, srcName), 'utf8'));
  writeAspack(
    path.join(outDir, dstName),
    { unit: j.unit, targets: j.targets },
    { idx: decodeB64Zlib(j.idx), d: decodeB64Zlib(j.d) },
  );
}

console.log(`[aspack] done -> ${outDir}`);
