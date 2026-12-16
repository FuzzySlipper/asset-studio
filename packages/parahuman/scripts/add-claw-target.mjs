#!/usr/bin/env node
/**
 * Synthesizes and packs the bilateral `hand.claws` sparse morph target into
 * `packages/parahuman-data/packs/targets-detail.aspack` (preserving all existing
 * MPFB2 detail targets bit-for-bit; idempotent on re-run).
 *
 * Uses the exact MPFB2 distal phalanx skinning weights (`*_03_l/r`, ~110-137 verts
 * per fingertip) and middle phalanx (`*_02_l/r`) in `mesh.base` space to taper each
 * fingertip into a razor-sharp, slightly hooked predatory talon while keeping exact
 * 13,380-vert topology, UVs, and all 30 finger bones intact.
 *
 * Usage:
 *   node scripts/add-claw-target.mjs [--packs packages/parahuman-data/packs]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { unzlibSync, zlibSync } from 'fflate';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');

const args = process.argv.slice(2);
const packsIdx = args.indexOf('--packs');
const packsDir = path.resolve(
  packsIdx >= 0 && args[packsIdx + 1]
    ? args[packsIdx + 1]
    : path.join(repoRoot, 'packages', 'parahuman-data', 'packs'),
);

function readAspack(file) {
  const buf = fs.readFileSync(file);
  if (buf.subarray(0, 4).toString('ascii') !== 'ASPK' || buf[4] !== 1) {
    throw new Error(`Invalid aspack header in ${file}`);
  }
  const headerLen = buf.readUInt32LE(8);
  const payloadLen = buf.readUInt32LE(12);
  const header = JSON.parse(buf.subarray(16, 16 + headerLen).toString('utf8'));
  const payload = unzlibSync(buf.subarray(16 + headerLen, 16 + headerLen + payloadLen));
  const readTyped = (key, Ctor, bpe) => {
    const c = header.chunks[key];
    if (!c) throw new Error(`Missing chunk "${key}" in ${file}`);
    const slice = payload.subarray(c.offset, c.offset + c.length);
    const aligned = new Uint8Array(slice.byteLength);
    aligned.set(slice);
    return new Ctor(aligned.buffer, 0, aligned.byteLength / bpe);
  };
  return { header, readTyped };
}

function writeAspack(outFile, meta, binaryBuffers) {
  const chunks = {};
  let totalRaw = 0;
  for (const [key, buf] of Object.entries(binaryBuffers)) {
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
    `[aspack] ${path.basename(outFile)} ${(out.byteLength / 1024).toFixed(1)} KB (raw ${(totalRaw / 1024).toFixed(1)} KB)`,
  );
}

const clamp01 = (v) => Math.min(1, Math.max(0, v));
const smoothstep = (e0, e1, x) => {
  const t = clamp01((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
};
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const norm = (a) => {
  const l = Math.hypot(a[0], a[1], a[2]) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};

// 1. Load mesh, skeleton, and detail target packs using exact pack-reader.ts layouts
const meshPack = readAspack(path.join(packsDir, 'mesh.aspack'));
const skelPack = readAspack(path.join(packsDir, 'skeleton.aspack'));
const detailFile = path.join(packsDir, 'targets-detail.aspack');
const detailPack = readAspack(detailFile);

const skinVerts = meshPack.header.meta.skinVerts;
const base = meshPack.readTyped('base', Float32Array, 4);

const bones = skelPack.header.meta.bones;
const k = skelPack.header.meta.k;
const skIdx = skelPack.readTyped('idx', Uint8Array, 1);
const skW16 = skelPack.readTyped('w', Uint16Array, 2);
const skW = new Float32Array(skW16.length);
for (let i = 0; i < skW16.length; i++) skW[i] = skW16[i] / 65535;

const boneByName = new Map(bones.map((b, i) => [b.name, i]));

function weightOf(v, boneIdx) {
  let w = 0;
  const off = v * k;
  for (let j = 0; j < k; j++) {
    if (skIdx[off + j] === boneIdx) w += skW[off + j];
  }
  return w;
}

function boneCentroid(name, thresh = 0.45) {
  const bi = boneByName.get(name);
  if (bi === undefined) throw new Error(`Missing bone ${name}`);
  let sx = 0, sy = 0, sz = 0, sw = 0;
  for (let v = 0; v < skinVerts; v++) {
    const w = weightOf(v, bi);
    if (w > thresh) {
      sx += base[v * 3] * w;
      sy += base[v * 3 + 1] * w;
      sz += base[v * 3 + 2] * w;
      sw += w;
    }
  }
  if (sw <= 1e-8) throw new Error(`Zero weight centroid for bone ${name}`);
  return [sx / sw, sy / sw, sz / sw];
}

// 2. Synthesize bilateral `hand.claws` displacement field in `mesh.base` coordinates
const deltas = new Float64Array(skinVerts * 3);

const CLAW_LENGTHS = {
  thumb: 0.0195,
  index: 0.0225,
  middle: 0.0235,
  ring: 0.0215,
  pinky: 0.0175,
};

for (const s of ['l', 'r']) {
  const hand = boneCentroid(`hand_${s}`, 0.45);
  const idx1 = boneCentroid(`index_01_${s}`, 0.45);
  const pnk1 = boneCentroid(`pinky_01_${s}`, 0.45);
  const alongHand = norm(sub(idx1, hand));
  const radialToUlnar = norm(sub(pnk1, idx1));
  let palmN = norm(cross(alongHand, radialToUlnar));
  const towardBody = s === 'l' ? -1 : 1;
  if (palmN[0] * towardBody < 0) palmN = [-palmN[0], -palmN[1], -palmN[2]];

  for (const f of ['thumb', 'index', 'middle', 'ring', 'pinky']) {
    const b2 = boneByName.get(`${f}_02_${s}`);
    const b3 = boneByName.get(`${f}_03_${s}`);
    const c2 = boneCentroid(`${f}_02_${s}`, 0.45);
    const c3 = boneCentroid(`${f}_03_${s}`, 0.45);
    const axis = norm(sub(c3, c2));

    // Palmar hook direction perpendicular to distal phalanx axis
    let pHint = palmN;
    if (f === 'thumb') {
      const toIdx = norm(sub(idx1, c2));
      pHint = norm([
        palmN[0] * 0.45 + toIdx[0] * 0.55,
        palmN[1] * 0.45 + toIdx[1] * 0.55,
        palmN[2] * 0.45 + toIdx[2] * 0.55,
      ]);
    }
    const proj = dot(pHint, axis);
    const palmar = norm([
      pHint[0] - proj * axis[0],
      pHint[1] - proj * axis[1],
      pHint[2] - proj * axis[2],
    ]);
    const side = norm(cross(axis, palmar));

    // Measure distal phalanx longitudinal span & cross-section radius
    let tMin = Infinity;
    let tMax = -Infinity;
    let rMax = 0;
    for (let v = 0; v < skinVerts; v++) {
      const w3 = weightOf(v, b3);
      if (w3 > 0.25) {
        const d = sub([base[v * 3], base[v * 3 + 1], base[v * 3 + 2]], c2);
        const t = dot(d, axis);
        const r = Math.hypot(dot(d, side), dot(d, palmar));
        if (t < tMin) tMin = t;
        if (t > tMax) tMax = t;
        if (r > rMax) rMax = r;
      }
    }
    const span = Math.max(1e-4, tMax - tMin);
    const clawLen = CLAW_LENGTHS[f];
    const hookDrop = clawLen * 0.38;

    for (let v = 0; v < skinVerts; v++) {
      const w3 = weightOf(v, b3);
      const w2 = weightOf(v, b2);
      if (w3 < 0.05 && w2 < 0.15) continue;

      const p = [base[v * 3], base[v * 3 + 1], base[v * 3 + 2]];
      const d = sub(p, c2);
      const t = dot(d, axis);
      const sOff = dot(d, side);
      const pOff = dot(d, palmar);

      let dAxis = 0;
      let dSide = 0;
      let dPalmar = 0;

      // Subtle middle-phalanx slendering so fingers taper organically into talons
      if (w2 > 0.15) {
        const w2Eff = smoothstep(0.15, 0.70, w2) * (1 - smoothstep(0.40, 0.85, w3));
        const slim = 0.11 * w2Eff;
        dSide -= sOff * slim;
        dPalmar -= pOff * (slim * 0.85);
      }

      // Distal phalanx claw taper + extension + hooked talon curve
      if (w3 > 0.05) {
        const w3Eff = smoothstep(0.08, 0.75, w3);
        const u = clamp01((t - tMin) / span);
        const uOnset = smoothstep(0.14, 1.0, u);
        if (uOnset > 0) {
          const taperSide = 0.89 * Math.pow(uOnset, 1.32);
          const taperPalmar = 0.86 * Math.pow(smoothstep(0.18, 1.0, u), 1.32);
          // Shift the claw ridge slightly dorsal (-palmar) so it emerges cleanly from the nailbed
          const dorsalBias = -0.22 * rMax * smoothstep(0.18, 0.88, u);
          // Subtle dorsal keratin keel along the top ridge of the claw
          const isDorsal = pOff < 0 ? clamp01(-pOff / Math.max(1e-4, rMax)) : 0;
          const nailArch = -0.0012 * isDorsal * Math.sin(u * Math.PI);

          const ext = clawLen * Math.pow(uOnset, 1.62);
          const hook = hookDrop * Math.pow(smoothstep(0.28, 1.0, u), 2.05);

          dAxis += ext * w3Eff;
          dSide += (-sOff * taperSide) * w3Eff;
          dPalmar += ((dorsalBias - pOff) * taperPalmar + hook + nailArch) * w3Eff;
        }
      }

      deltas[v * 3] += dAxis * axis[0] + dSide * side[0] + dPalmar * palmar[0];
      deltas[v * 3 + 1] += dAxis * axis[1] + dSide * side[1] + dPalmar * palmar[1];
      deltas[v * 3 + 2] += dAxis * axis[2] + dSide * side[2] + dPalmar * palmar[2];
    }
  }
}

// 3. Quantize using existing targets-detail.aspack `unit`
const unit = Number(detailPack.header.meta.unit);
const newIdx = [];
const newD = [];
let maxMagMm = 0;
for (let v = 0; v < skinVerts; v++) {
  const dx = Math.round(deltas[v * 3] / unit);
  const dy = Math.round(deltas[v * 3 + 1] / unit);
  const dz = Math.round(deltas[v * 3 + 2] / unit);
  if (dx === 0 && dy === 0 && dz === 0) continue;
  if (Math.abs(dx) > 32767 || Math.abs(dy) > 32767 || Math.abs(dz) > 32767) {
    throw new Error(`Int16 overflow on vertex ${v}: [${dx}, ${dy}, ${dz}]`);
  }
  const magMm = Math.hypot(dx, dy, dz) * unit * 1000;
  if (magMm > maxMagMm) maxMagMm = magMm;
  newIdx.push(v);
  newD.push(dx, dy, dz);
}
if (newIdx.length < 1000) {
  throw new Error(`Expected >= 1000 affected hand claw verts, got ${newIdx.length}`);
}
console.log(`[hand.claws] ${newIdx.length} affected verts, max displacement ${maxMagMm.toFixed(1)} mm (unit=${unit})`);

// 4. Rebuild targets-detail.aspack preserving every existing [name, count] target bit-for-bit
const oldIdx = detailPack.readTyped('idx', Uint16Array, 2);
const oldD = detailPack.readTyped('d', Int16Array, 2);
const oldTargets = detailPack.header.meta.targets; // Array<[string, number]>
if (!Array.isArray(oldTargets) || oldTargets.length < 100) {
  throw new Error(`Unexpected targets-detail.aspack targets metadata`);
}

const keptEntries = [];
let totalCount = 0;
let readCursor = 0;
for (const [name, count] of oldTargets) {
  const c = Number(count);
  if (name !== 'hand.claws') {
    keptEntries.push([name, readCursor, c]);
    totalCount += c;
  }
  readCursor += c;
}

const outIdx = new Uint16Array(totalCount + newIdx.length);
const outD = new Int16Array((totalCount + newIdx.length) * 3);
const outTargets = [];
let writeCursor = 0;
for (const [name, off, count] of keptEntries) {
  outIdx.set(oldIdx.subarray(off, off + count), writeCursor);
  outD.set(oldD.subarray(off * 3, (off + count) * 3), writeCursor * 3);
  outTargets.push([name, count]);
  writeCursor += count;
}
outIdx.set(newIdx, writeCursor);
outD.set(newD, writeCursor * 3);
outTargets.push(['hand.claws', newIdx.length]);

writeAspack(
  detailFile,
  {
    ...detailPack.header.meta,
    targets: outTargets,
  },
  {
    idx: new Uint8Array(outIdx.buffer, outIdx.byteOffset, outIdx.byteLength),
    d: new Uint8Array(outD.buffer, outD.byteOffset, outD.byteLength),
  },
);
console.log(`[targets-detail] total targets: ${outTargets.length} (expected ${keptEntries.length + 1})`);
