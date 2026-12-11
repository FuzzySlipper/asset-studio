import type { ReliefPickResult } from './types.js';

/**
 * Decodes row-wise west-to-east wrapping `int16` delta-encoded relief tile samples
 * into a `Float32Array` of heights in metres (converting `offMapValue` e.g. -32768 to `NaN`).
 */
export function decodeDeltaInt16Relief(
  encoded: Int16Array,
  side: number,
  offMapValue = -32768,
): Float32Array {
  const total = side * side;
  const out = new Float32Array(total);
  const acc = new Int16Array(1);
  for (let row = 0; row < side; row++) {
    const base = row * side;
    acc[0] = 0;
    for (let col = 0; col < side; col++) {
      acc[0] = acc[0] + encoded[base + col];
      const v = acc[0];
      out[base + col] = v === offMapValue ? Number.NaN : v;
    }
  }
  return out;
}

/**
 * Computes an RGBA height-difference drape (blue lowered <-> neutral grey <-> orange raised)
 * using sqrt scaling saturating at `saturateMetres` (default 1500 m).
 */
export function computeChangeDrape(
  proposed: Float32Array,
  current: Float32Array,
  saturateMetres = 1500,
): Uint8ClampedArray {
  const n = Math.min(proposed.length, current.length);
  const out = new Uint8ClampedArray(n * 4);
  for (let i = 0; i < n; i++) {
    const p = proposed[i];
    const c = current[i];
    const o = i * 4;
    if (!Number.isFinite(p) || !Number.isFinite(c)) {
      out[o] = 40;
      out[o + 1] = 44;
      out[o + 2] = 52;
      out[o + 3] = 255;
      continue;
    }
    const delta = p - c;
    const t = Math.min(1, Math.sqrt(Math.abs(delta) / Math.max(1, saturateMetres)));
    if (delta >= 0) {
      // grey 70 -> raised orange (235, 110, 60)
      out[o] = Math.round(70 + (235 - 70) * t);
      out[o + 1] = Math.round(70 + (110 - 70) * t);
      out[o + 2] = Math.round(70 + (60 - 70) * t);
    } else {
      // grey 70 -> lowered blue (70, 150, 240)
      out[o] = Math.round(70 + (70 - 70) * t);
      out[o + 1] = Math.round(70 + (150 - 70) * t);
      out[o + 2] = Math.round(70 + (240 - 70) * t);
    }
    out[o + 3] = 255;
  }
  return out;
}

/**
 * Selects LOD mesh segment resolution for a walked relief tile based on camera distance
 * in scene units (km by default): `<12 -> 512`, `<25 -> 256`, `<50 -> 128`, `>=50 -> 64`.
 */
export function selectReliefLodSegments(distanceUnits: number): number {
  if (distanceUnits < 12) return 512;
  if (distanceUnits < 25) return 256;
  if (distanceUnits < 50) return 128;
  return 64;
}

/** Samples a heightfield grid using diagonal-split triangle interpolation matching Three.js PlaneGeometry. */
export function sampleHeightTriangle(
  data: Float32Array,
  width: number,
  height: number,
  u: number,
  v: number,
): number {
  const gx = Math.max(0, Math.min(width - 1.0001, u * (width - 1)));
  const gz = Math.max(0, Math.min(height - 1.0001, v * (height - 1)));
  const ix = Math.floor(gx);
  const iz = Math.floor(gz);
  const fx = gx - ix;
  const fz = gz - iz;
  const h00 = data[iz * width + ix];
  const h10 = data[iz * width + ix + 1];
  const h01 = data[(iz + 1) * width + ix];
  const h11 = data[(iz + 1) * width + ix + 1];
  // Three.js PlaneGeometry splits each quad along (1,0)-(0,1) diagonal
  if (fx + fz <= 1) {
    return h00 + fx * (h10 - h00) + fz * (h01 - h00);
  }
  return h11 + (1 - fx) * (h01 - h11) + (1 - fz) * (h10 - h11);
}

/**
 * CPU ray-march + bisection surface picker against a centered heightfield matching
 * the GPU vertex displacement (`y = max(h, waterLevelM) * unitScale * exag`).
 */
export function raymarchHeightfield(
  rayOrigin: [number, number, number],
  rayDir: [number, number, number],
  data: Float32Array,
  width: number,
  height: number,
  worldSizeM: number,
  unitScale: number,
  exag: number,
  waterLevelM = 0,
  steps = 320,
): ReliefPickResult | null {
  const halfUnits = worldSizeM * 0.5 * unitScale;
  const originDist = Math.hypot(rayOrigin[0], rayOrigin[1], rayOrigin[2]);
  const maxDist = Math.max(halfUnits * 6, originDist + halfUnits * 4);
  let prevT = 0;
  let prevDiff = Number.POSITIVE_INFINITY;

  const evalY = (xU: number, zU: number): number | null => {
    if (xU < -halfUnits || xU > halfUnits || zU < -halfUnits || zU > halfUnits) return null;
    const u = (xU + halfUnits) / (2 * halfUnits);
    const v = (zU + halfUnits) / (2 * halfUnits);
    const hM = sampleHeightTriangle(data, width, height, u, v);
    if (!Number.isFinite(hM)) return null;
    return Math.max(hM, waterLevelM) * unitScale * exag;
  };

  for (let i = 1; i <= steps; i++) {
    const t = (i / steps) * maxDist;
    const x = rayOrigin[0] + rayDir[0] * t;
    const y = rayOrigin[1] + rayDir[1] * t;
    const z = rayOrigin[2] + rayDir[2] * t;
    const surfY = evalY(x, z);
    if (surfY === null) {
      prevT = t;
      prevDiff = Number.POSITIVE_INFINITY;
      continue;
    }
    const diff = y - surfY;
    if (diff <= 0 && Number.isFinite(prevDiff) && prevDiff > 0) {
      let lo = prevT;
      let hi = t;
      for (let b = 0; b < 12; b++) {
        const mid = (lo + hi) * 0.5;
        const mx = rayOrigin[0] + rayDir[0] * mid;
        const my = rayOrigin[1] + rayDir[1] * mid;
        const mz = rayOrigin[2] + rayDir[2] * mid;
        const ms = evalY(mx, mz);
        if (ms !== null && my - ms <= 0) hi = mid;
        else lo = mid;
      }
      const hitT = (lo + hi) * 0.5;
      const hx = rayOrigin[0] + rayDir[0] * hitT;
      const hz = rayOrigin[2] + rayDir[2] * hitT;
      const u = (hx + halfUnits) / (2 * halfUnits);
      const v = (hz + halfUnits) / (2 * halfUnits);
      const heightM = sampleHeightTriangle(data, width, height, u, v);
      return { xM: hx / unitScale, zM: hz / unitScale, heightM };
    }
    prevT = t;
    prevDiff = diff;
  }
  return null;
}
