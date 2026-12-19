#!/usr/bin/env node
/**
 * Synthesizes and packs fantasy non-humanoid sparse morph targets into
 * `packages/parahuman-data/packs/targets-detail.aspack` (preserving all existing
 * MPFB2 detail targets and `hand.claws` bit-for-bit; idempotent on re-run):
 *
 *   - `body.hunch`:     Thoracic forward hunch + rolled shoulders + forward head thrust
 *   - `body.bruteBulk`: Massive brute traps, barrel ribcage, heavy arms/forearms & pillar legs
 *   - `body.emaciated`: Gaunt skeletal undead torso, limbs & hollowed cheeks/temples
 *   - `head.underbite`: Prognathic lower-jaw underbite thrust + heavy supraorbital brow ridge
 *
 * All targets preserve exact 13,380-vert topology, UVs, and 123-bone skeleton fit
 * (downstream `fitMpfbSkeleton` automatically tracks the morphed joints).
 *
 * Usage:
 *   node packages/parahuman/scripts/add-fantasy-targets.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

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
  const payload = zlib.inflateSync(buf.subarray(16 + headerLen, 16 + headerLen + payloadLen));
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
  const compressed = zlib.deflateSync(rawPayload, { level: 6 });
  const headerObj = { schema: 'aspack/1', rawBytes: totalRaw, chunks, meta };
  const headerBytes = Buffer.from(JSON.stringify(headerObj), 'utf8');
  const out = Buffer.alloc(16 + headerBytes.length + compressed.byteLength);
  out.write('ASPK', 0, 'ascii');
  out[4] = 1;
  out.writeUInt32LE(headerBytes.length, 8);
  out.writeUInt32LE(compressed.byteLength, 12);
  headerBytes.copy(out, 16);
  compressed.copy(out, 16 + headerBytes.length);
  fs.writeFileSync(outFile, out);
  console.log(
    `[aspack] ${path.basename(outFile)} ${(out.byteLength / 1024).toFixed(1)} KB (raw ${(totalRaw / 1024).toFixed(1)} KB)`,
  );
}

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const smoothstep = (e0, e1, x) => {
  const t = clamp01((x - e0) / (e1 - e0 || 1e-6));
  return t * t * (3 - 2 * t);
};
const gauss = (x, mu, sigma) => {
  const d = (x - mu) / sigma;
  return Math.exp(-0.5 * d * d);
};

// 1. Load canonical mesh.aspack + targets-detail.aspack
const meshPack = readAspack(path.join(packsDir, 'mesh.aspack'));
const detailFile = path.join(packsDir, 'targets-detail.aspack');
const detailPack = readAspack(detailFile);

const skinVerts = meshPack.header.meta.skinVerts;
const base = meshPack.readTyped('base', Float32Array, 4);
const regions = meshPack.readTyped('regions', Uint8Array, 1);
const lmMeta = meshPack.header.meta.landmarks;
const eyeL = meshPack.header.meta.eyeL.center;

function lmPos(name) {
  const arr = lmMeta[name];
  let x = 0, y = 0, z = 0;
  for (const vi of arr) {
    x += base[vi * 3];
    y += base[vi * 3 + 1];
    z += base[vi * 3 + 2];
  }
  return [x / arr.length, y / arr.length, z / arr.length];
}

const P_PELVIS = lmPos('pelvis');
const P_CHEST = lmPos('chest');
const P_NECK = lmPos('neck');
const P_HEAD = lmPos('head');
const P_JAW = lmPos('jaw');
const P_SH_L = lmPos('shoulderL');
const P_EL_L = lmPos('elbowL');
const P_WR_L = lmPos('wristL');
const P_SH_R = lmPos('shoulderR');
const P_EL_R = lmPos('elbowR');
const P_WR_R = lmPos('wristR');
const P_HIP_L = lmPos('hipL');
const P_KN_L = lmPos('kneeL');
const P_AN_L = lmPos('ankleL');
const P_HIP_R = lmPos('hipR');
const P_KN_R = lmPos('kneeR');
const P_AN_R = lmPos('ankleR');

// Closest point on polyline segment a->b
function closestOnSeg(px, py, pz, a, b) {
  const abx = b[0] - a[0], aby = b[1] - a[1], abz = b[2] - a[2];
  const len2 = abx * abx + aby * aby + abz * abz || 1e-8;
  const t = clamp01(((px - a[0]) * abx + (py - a[1]) * aby + (pz - a[2]) * abz) / len2);
  return {
    t,
    cx: a[0] + abx * t,
    cy: a[1] + aby * t,
    cz: a[2] + abz * t,
  };
}

// Compute closest point on a 2-segment limb chain (e.g. shoulder->elbow->wrist)
function limbAxis(px, py, pz, a, b, c) {
  const s1 = closestOnSeg(px, py, pz, a, b);
  const d1 = (px - s1.cx) ** 2 + (py - s1.cy) ** 2 + (pz - s1.cz) ** 2;
  const s2 = closestOnSeg(px, py, pz, b, c);
  const d2 = (px - s2.cx) ** 2 + (py - s2.cy) ** 2 + (pz - s2.cz) ** 2;
  if (d1 <= d2) {
    return { seg: 0, t: s1.t, cx: s1.cx, cy: s1.cy, cz: s1.cz, dist: Math.sqrt(d1) };
  }
  return { seg: 1, t: s2.t, cx: s2.cx, cy: s2.cy, cz: s2.cz, dist: Math.sqrt(d2) };
}

// ── Target 1: `body.hunch` (forward-rolled shoulders, hunched upper back, forward-thrust head) ──
function buildHunch() {
  const d = new Float64Array(skinVerts * 3);
  const waistY = 0.16;
  const chestY = P_CHEST[1]; // ~0.41
  const neckY = P_NECK[1];   // ~0.59

  for (let v = 0; v < skinVerts; v++) {
    const x = base[v * 3], y = base[v * 3 + 1], z = base[v * 3 + 2];
    const reg = regions[v];
    if (reg >= 7) continue; // legs/feet stay planted on ground

    // Smooth C2 kyphotic bend rising continuously from waist -> neck -> head (zero region-boundary step!)
    let bendW = smoothstep(waistY, neckY - 0.015, y);

    // Arms & hands follow shoulder forward roll cleanly (no stretched armpits)
    if (reg === 3 || reg === 4 || reg === 5 || reg === 6) {
      bendW = 0.84;
    }

    if (bendW <= 1e-4) continue;

    // Forward thrust (+Z) and slight crouch drop (-Y) of upper torso, neck & head
    let dx = 0;
    let dy = -0.036 * bendW * bendW;
    let dz = 0.088 * bendW;

    // Smooth extra forward head/neck jut & slight downward tilt across neck->head transition
    const headBlend = reg === 3 || reg === 4 || reg === 5 || reg === 6 ? 0 : smoothstep(0.52, 0.63, y);
    if (headBlend > 1e-4) {
      dz += 0.024 * headBlend;
      dy -= 0.015 * headBlend;
    }

    // Roll shoulders & upper arms forward and slightly inward/downward
    if (reg === 0 && y > 0.34 && Math.abs(x) > 0.07) {
      const shW = smoothstep(0.34, 0.56, y) * smoothstep(0.06, 0.17, Math.abs(x));
      dz += 0.026 * shW;
      dx -= Math.sign(x) * 0.012 * shW;
      dy -= 0.008 * shW;
    }
    if (reg === 3 || reg === 4 || reg === 5 || reg === 6) {
      // Arms hang slightly more forward/downward in classic ape/orc stance
      const armLow = smoothstep(0.48, 0.18, y);
      dz += 0.028 + 0.022 * armLow;
      dy -= 0.014;
    }

    // Prominent dorsal hump across upper back / trapezius (`z < 0.03`, `y ∈ [0.34, 0.62]`)
    if (reg === 0) {
      const backMask = smoothstep(0.05, -0.05, z);
      const humpY = gauss(y, 0.50, 0.095) * smoothstep(0.24, 0.38, y) * smoothstep(0.64, 0.56, y);
      const humpX = gauss(x, 0, 0.14);
      const hump = backMask * humpY * humpX;
      dz -= 0.052 * hump; // push upper back outward posteriorly into a curved hump!
      dy += 0.044 * hump; // lift upper trapezius/back crest!
    }

    d[v * 3] = dx;
    d[v * 3 + 1] = dy;
    d[v * 3 + 2] = dz;
  }
  return d;
}

// ── Target 2: `body.bruteBulk` (massive troll/ogre/orc-brute silhouette beyond human muscle) ──
function buildBruteBulk() {
  const d = new Float64Array(skinVerts * 3);
  const waistY = 0.15;
  const shoulderY = P_SH_L[1]; // ~0.50

  for (let v = 0; v < skinVerts; v++) {
    const x = base[v * 3], y = base[v * 3 + 1], z = base[v * 3 + 2];
    const reg = regions[v];
    let dx = 0, dy = 0, dz = 0;

    if (reg === 0) {
      // 1. Massive barrel chest & broadened ribcage/shoulders
      const torsoBand = smoothstep(-0.04, 0.22, y) * smoothstep(0.63, 0.54, y);
      const chestPeak = 0.45 + 0.55 * smoothstep(0.14, 0.46, y);
      dx += x * 0.26 * torsoBand * chestPeak;
      const cz = 0.022; // torso mid-depth
      dz += (z - cz) * 0.28 * torsoBand * chestPeak;

      // 2. Hulking monster trapezius & bull-neck bridge (`y ∈ [0.46, 0.63]`)
      const trapY = gauss(y, 0.555, 0.052) * smoothstep(0.42, 0.50, y);
      const trapX = smoothstep(0.22, 0.08, Math.abs(x));
      const trap = trapY * trapX;
      dy += 0.042 * trap;
      dx += Math.sign(x || 1) * 0.028 * trap * smoothstep(0.01, 0.06, Math.abs(x));
      if (z < 0.02) dz -= 0.028 * trap;

      // 3. Broaden thick neck column
      const neckBand = smoothstep(0.54, 0.60, y);
      dx += x * 0.26 * neckBand;
      dz += (z - 0.02) * 0.22 * neckBand;
    } else if (reg === 3 || reg === 4) {
      // Heavy deltoids, thick biceps, gorilla forearms
      const isL = reg === 3;
      const ax = isL
        ? limbAxis(x, y, z, P_SH_L, P_EL_L, P_WR_L)
        : limbAxis(x, y, z, P_SH_R, P_EL_R, P_WR_R);
      const rx = x - ax.cx, ry = y - ax.cy, rz = z - ax.cz;
      // Shoulder outward translation so arms clear the expanded barrel chest cleanly
      const side = isL ? 1 : -1;
      dx += side * 0.046;
      dy += 0.008 * (1 - ax.seg);
      // Radial inflation: extra heavy deltoid + massive brute forearm
      const radialScale = ax.seg === 0
        ? 0.26 + 0.10 * gauss(ax.t, 0.15, 0.25)
        : 0.30 * (1 - 0.30 * ax.t);
      dx += rx * radialScale;
      dy += ry * radialScale;
      dz += rz * radialScale;
    } else if (reg === 5 || reg === 6) {
      // Big heavy brute hands
      const isL = reg === 5;
      const side = isL ? 1 : -1;
      const wr = isL ? P_WR_L : P_WR_R;
      dx += side * 0.046 + (x - wr[0]) * 0.16;
      dy += (y - wr[1]) * 0.14;
      dz += (z - wr[2]) * 0.16;
    } else if (reg === 7 || reg === 8) {
      // Thick pillar thighs & heavy calves
      const isL = reg === 7;
      const ax = isL
        ? limbAxis(x, y, z, P_HIP_L, P_KN_L, P_AN_L)
        : limbAxis(x, y, z, P_HIP_R, P_KN_R, P_AN_R);
      const rx = x - ax.cx, ry = y - ax.cy, rz = z - ax.cz;
      const hipBlend = smoothstep(0.06, -0.06, y);
      const side = isL ? 1 : -1;
      // Match broadened pelvis width smoothly
      dx += side * 0.016 * smoothstep(-0.68, 0.02, y);
      const radialScale = ax.seg === 0
        ? 0.20 + 0.04 * (1 - ax.t)
        : 0.22 * (1 - 0.35 * ax.t);
      dx += rx * radialScale * (0.4 + 0.6 * hipBlend);
      dy += ry * radialScale * 0.35;
      dz += rz * radialScale * (0.4 + 0.6 * hipBlend);
    } else if (reg === 1) {
      // Slightly wider heavier skull base & jaw to balance brute torso
      const lowerHead = smoothstep(0.76, 0.63, y);
      dx += x * (0.06 + 0.08 * lowerHead);
      dz += (z - 0.06) * 0.07;
      dy += 0.008;
    }

    d[v * 3] = dx;
    d[v * 3 + 1] = dy;
    d[v * 3 + 2] = dz;
  }
  return d;
}

// ── Target 3: `body.emaciated` (gaunt skeletal undead/lich/ghoul frame) ───────────────────────
function buildEmaciated() {
  const d = new Float64Array(skinVerts * 3);

  for (let v = 0; v < skinVerts; v++) {
    const x = base[v * 3], y = base[v * 3 + 1], z = base[v * 3 + 2];
    const reg = regions[v];
    let dx = 0, dy = 0, dz = 0;

    if (reg === 0) {
      // Narrow torso & hollow out belly/waist while keeping ribcage/pelvis bones slightly prominent
      const waistHollow = gauss(y, 0.22, 0.11);
      const chestBand = smoothstep(0.02, 0.56, y) * smoothstep(0.63, 0.56, y);
      const cz = 0.022;
      dx -= x * (0.14 + 0.09 * waistHollow) * chestBand;
      dz -= (z - cz) * (0.17 + 0.11 * waistHollow) * chestBand;
      // Sunken front abdomen
      if (z > 0.04) {
        dz -= 0.020 * waistHollow * smoothstep(0.04, 0.11, z) * gauss(x, 0, 0.10);
      }
      // Subtle bony sternum / clavicle ridge highlight (pull soft tissue just below clavicles inward)
      const subClav = gauss(y, 0.49, 0.032) * smoothstep(0.05, 0.11, z);
      dz -= 0.010 * subClav;
      // Thin gaunt neck
      const neckW = smoothstep(0.54, 0.61, y);
      dx -= x * 0.20 * neckW;
      dz -= (z - 0.02) * 0.18 * neckW;
    } else if (reg === 3 || reg === 4) {
      // Skeletal thin arms (keep elbows slightly bonier than mid-shafts)
      const isL = reg === 3;
      const ax = isL
        ? limbAxis(x, y, z, P_SH_L, P_EL_L, P_WR_L)
        : limbAxis(x, y, z, P_SH_R, P_EL_R, P_WR_R);
      const rx = x - ax.cx, ry = y - ax.cy, rz = z - ax.cz;
      const side = isL ? 1 : -1;
      dx -= side * 0.020; // pull shoulder inward to match narrow chest
      const midShaft = ax.seg === 0
        ? Math.sin(clamp01(ax.t) * Math.PI)
        : Math.sin(clamp01(ax.t) * Math.PI);
      const shrink = 0.18 + 0.13 * midShaft;
      dx -= rx * shrink;
      dy -= ry * shrink;
      dz -= rz * shrink;
    } else if (reg === 5 || reg === 6) {
      const isL = reg === 5;
      const side = isL ? 1 : -1;
      dx -= side * 0.020;
    } else if (reg === 7 || reg === 8) {
      // Skeletal thin legs (knees slightly bonier than mid-thigh/calf)
      const isL = reg === 7;
      const ax = isL
        ? limbAxis(x, y, z, P_HIP_L, P_KN_L, P_AN_L)
        : limbAxis(x, y, z, P_HIP_R, P_KN_R, P_AN_R);
      const rx = x - ax.cx, ry = y - ax.cy, rz = z - ax.cz;
      const midShaft = Math.sin(clamp01(ax.t) * Math.PI);
      const shrink = (0.16 + 0.13 * midShaft) * smoothstep(0.05, -0.04, y);
      dx -= rx * shrink;
      dy -= ry * shrink * 0.35;
      dz -= rz * shrink;
    } else if (reg === 1) {
      // Hollowed undead cheeks & sunken temples (leave eye orbits and zygomatic arches prominent!)
      const cheekY = gauss(y, 0.668, 0.024);
      const cheekX = gauss(Math.abs(x), 0.048, 0.017) * smoothstep(0.022, 0.036, Math.abs(x));
      const cheekZ = smoothstep(0.05, 0.095, z) * smoothstep(0.155, 0.115, z);
      const cheek = cheekY * cheekX * cheekZ;
      dx -= Math.sign(x || 1) * 0.011 * cheek;
      dz -= 0.005 * cheek;

      // Sunken temples above cheekbones
      const tempY = gauss(y, 0.742, 0.020);
      const tempX = smoothstep(0.052, 0.072, Math.abs(x));
      const tempZ = smoothstep(0.04, 0.09, z) * smoothstep(0.14, 0.10, z);
      dx -= Math.sign(x || 1) * 0.007 * tempY * tempX * tempZ;

      // Slightly narrower jawline for gaunt skull read
      const jawW = smoothstep(0.69, 0.62, y) * smoothstep(0.02, 0.06, Math.abs(x));
      dx -= x * 0.09 * jawW;
    }

    d[v * 3] = dx;
    d[v * 3 + 1] = dy;
    d[v * 3 + 2] = dz;
  }
  return d;
}

// ── Target 4: `head.underbite` (prognathic orc/troll lower jaw + heavy supraorbital brow ridge) ──
function buildUnderbite() {
  const d = new Float64Array(skinVerts * 3);
  const eyeY = eyeL[1]; // ~0.7284
  const jawY = P_JAW[1];

  for (let v = 0; v < skinVerts; v++) {
    const x = base[v * 3], y = base[v * 3 + 1], z = base[v * 3 + 2];
    const reg = regions[v];
    if (reg !== 1 && !(reg === 0 && y > 0.58)) continue;
    let dx = 0, dy = 0, dz = 0;

    // 1. Prognathic lower jaw & chin thrust (below mouth center ~ eyeY - 0.054 = 0.674)
    const mouthMidY = eyeY - 0.056; // ~0.672
    const jawMaskY = smoothstep(mouthMidY + 0.008, mouthMidY - 0.022, y) * smoothstep(0.585, 0.618, y);
    const jawMaskZ = smoothstep(0.025, 0.095, z);
    const jawMaskX = smoothstep(0.078, 0.032, Math.abs(x));
    const jawW = jawMaskY * jawMaskZ * jawMaskX;
    if (jawW > 1e-4) {
      dz += 0.027 * jawW; // strong forward underbite thrust!
      dy -= 0.008 * jawW; // heavier chin drop
      dx += x * 0.22 * jawW; // broader, squarer orc/troll mandible
    }

    // 2. Heavy mandibular jaw angles (wider square lower face sides)
    const gonialY = gauss(y, 0.648, 0.024);
    const gonialX = smoothstep(0.030, 0.064, Math.abs(x));
    const gonialZ = smoothstep(0.015, 0.065, z);
    const gonial = gonialY * gonialX * gonialZ;
    dx += Math.sign(x || 1) * 0.012 * gonial;
    dz += 0.007 * gonial;

    // 3. Heavy overhanging supraorbital brow ridge (above eyes, y ∈ [eyeY+0.012, eyeY+0.055])
    const browY = gauss(y, eyeY + 0.026, 0.015) * smoothstep(eyeY + 0.004, eyeY + 0.016, y);
    const browX = smoothstep(0.072, 0.032, Math.abs(x));
    const browZ = smoothstep(0.085, 0.130, z);
    const brow = browY * browX * browZ;
    if (brow > 1e-4) {
      dz += 0.020 * brow;
      dy -= 0.006 * brow; // fierce heavy brow overhang!
    }

    // 4. Broadened flatter nose bridge / flared nostrils
    const noseY = gauss(y, eyeY - 0.026, 0.015);
    const noseX = smoothstep(0.032, 0.008, Math.abs(x));
    const noseZ = smoothstep(0.118, 0.150, z);
    const nose = noseY * noseX * noseZ;
    dx += x * 0.35 * nose;
    dz -= 0.005 * nose;

    d[v * 3] = dx;
    d[v * 3 + 1] = dy;
    d[v * 3 + 2] = dz;
  }
  return d;
}

const NEW_TARGETS = [
  ['body.hunch', buildHunch()],
  ['body.bruteBulk', buildBruteBulk()],
  ['body.emaciated', buildEmaciated()],
  ['head.underbite', buildUnderbite()],
];

const NEW_NAMES = new Set(NEW_TARGETS.map(([n]) => n));

// 2. Quantize new targets using existing targets-detail.aspack `unit`
const unit = detailPack.header.meta.unit;
const oldTargets = detailPack.header.meta.targets;
const oldIndices = detailPack.readTyped('idx', Uint16Array, 2);
const oldDeltas = detailPack.readTyped('d', Int16Array, 2);

const quantizedNew = new Map();
for (const [name, deltas] of NEW_TARGETS) {
  const idx = [];
  const d16 = [];
  let maxMm = 0;
  for (let v = 0; v < skinVerts; v++) {
    const qx = clamp(Math.round(deltas[v * 3] / unit), -32767, 32767);
    const qy = clamp(Math.round(deltas[v * 3 + 1] / unit), -32767, 32767);
    const qz = clamp(Math.round(deltas[v * 3 + 2] / unit), -32767, 32767);
    if (qx === 0 && qy === 0 && qz === 0) continue;
    idx.push(v);
    d16.push(qx, qy, qz);
    const mm = Math.hypot(qx, qy, qz) * unit * 1000;
    if (mm > maxMm) maxMm = mm;
  }
  quantizedNew.set(name, { idx, d16 });
  console.log(`[${name}] ${idx.length} affected verts, max displacement ${maxMm.toFixed(1)} mm (unit=${unit})`);
}

// 3. Rebuild targets-detail.aspack preserving every existing target bit-for-bit
const outTargets = [];
const outIndicesParts = [];
const outDeltasParts = [];
let cursor = 0;
for (const [name, count] of oldTargets) {
  if (!NEW_NAMES.has(name)) {
    outTargets.push([name, count]);
    outIndicesParts.push(oldIndices.subarray(cursor, cursor + count));
    outDeltasParts.push(oldDeltas.subarray(cursor * 3, (cursor + count) * 3));
  }
  cursor += count;
}
for (const [name] of NEW_TARGETS) {
  const q = quantizedNew.get(name);
  outTargets.push([name, q.idx.length]);
  outIndicesParts.push(new Uint16Array(q.idx));
  outDeltasParts.push(new Int16Array(q.d16));
}

const totalCount = outTargets.reduce((s, [, c]) => s + c, 0);
const finalIndices = new Uint16Array(totalCount);
const finalDeltas = new Int16Array(totalCount * 3);
let off = 0;
for (let i = 0; i < outIndicesParts.length; i++) {
  const ip = outIndicesParts[i];
  const dp = outDeltasParts[i];
  finalIndices.set(ip, off);
  finalDeltas.set(dp, off * 3);
  off += ip.length;
}

writeAspack(
  detailFile,
  { ...detailPack.header.meta, targets: outTargets },
  {
    idx: new Uint8Array(finalIndices.buffer, finalIndices.byteOffset, finalIndices.byteLength),
    d: new Uint8Array(finalDeltas.buffer, finalDeltas.byteOffset, finalDeltas.byteLength),
  },
);
