/** Transfer painted HM08 face stamps onto the selected body's UV layout.
 * Register in the frontal plane at the eyes and chin. A depth test on the
 * donor keeps the mouth cavity and inside of the eyelids off the face.
 */
import { getBodyKernel, mpfbBodyKernel } from '../kernel/body-kernel';
import type { MorphEvaluation } from '../kernel/types';
import { createDefaultParams, type HumanParams } from '../params';
import { measureFaceAnchors } from '../kernel/expressions';
import { skinAtlas } from './atlas';

const SIDE = 384;

function facePlane(body: MorphEvaluation) {
  const left = body.eyeL.center, right = body.eyeR.center;
  const x = (left[0] + right[0]) / 2;
  const y = (left[1] + right[1]) / 2;
  const z = (left[2] + right[2]) / 2;
  const half = Math.max(0.001, Math.abs(left[0] - right[0]) / 2);
  const jaw = Math.max(half, y - body.landmarks.jaw[1]);
  // Register the artwork to the lips themselves. A longer chin should
  // stretch only the skin below the mouth. The donor seam is the midpoint
  // of the upper/lower HM08 lip loops, measured in logical vertex order.
  const features = measureFaceAnchors(body.renderPositions, body);
  const slit = body.topology.basisId === 'mpfb'
    ? (body.skinPositions[474 * 3 + 1] + body.skinPositions[523 * 3 + 1]) * 0.5
    : features.mouthSlitY;
  const mouth = Math.max(half, Math.min(0.85 * jaw, y - slit));
  const nose = Math.max(0.3 * mouth, Math.min(0.72 * mouth, y - features.noseTipY));
  const below = (d: number) => d < nose ? 0.15 * d / nose
    : d < mouth ? 0.15 + 0.16 * (d - nose) / (mouth - nose)
    : 0.31 + 0.19 * (d - mouth) / Math.max(0.001, jaw - mouth);
  return {
    x: (v: number) => SIDE * (0.5 + (v - x) / (6 * half)),
    y: (v: number) => SIDE * (0.4 + (v > y ? (y - v) / (7 * half) : below(y - v))),
    near: z - half,
    feather: half * 0.95,
  };
}

let donor: { uv: Float32Array; lookup: Float32Array; depth: Float32Array } | undefined;

function donorUv() {
  const mesh = mpfbBodyKernel.skinLayout();
  if (donor?.uv === mesh.uv) return donor;
  const body = mpfbBodyKernel.evaluateMorph(createDefaultParams());
  const plane = facePlane(body);
  const pos = body.renderPositions;
  const depth = new Float32Array(SIDE * SIDE).fill(-Infinity);
  const lookup = new Float32Array(SIDE * SIDE * 2).fill(-1);
  for (let t = 0; t < mesh.tri.length; t += 3) {
    const a = mesh.tri[t], b = mesh.tri[t + 1], c = mesh.tri[t + 2];
    if (mesh.regions[mesh.uvMap[a]] !== 1) continue;
    const ax = plane.x(pos[3 * a]), bx = plane.x(pos[3 * b]), cx = plane.x(pos[3 * c]);
    const ay = plane.y(pos[3 * a + 1]), by = plane.y(pos[3 * b + 1]), cy = plane.y(pos[3 * c + 1]);
    const det = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    if (Math.abs(det) < 1e-8) continue;
    const x0 = Math.max(0, Math.ceil(Math.min(ax, bx, cx))), x1 = Math.min(SIDE - 1, Math.max(ax, bx, cx));
    const y0 = Math.max(0, Math.ceil(Math.min(ay, by, cy))), y1 = Math.min(SIDE - 1, Math.max(ay, by, cy));
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const wb = ((x - ax) * (cy - ay) - (y - ay) * (cx - ax)) / det;
      const wc = ((bx - ax) * (y - ay) - (by - ay) * (x - ax)) / det;
      const wa = 1 - wb - wc;
      if (Math.min(wa, wb, wc) < 0) continue;
      const at = y * SIDE + x;
      const z = wa * pos[3 * a + 2] + wb * pos[3 * b + 2] + wc * pos[3 * c + 2];
      if (z <= depth[at] || z < plane.near) continue;
      depth[at] = z;
      for (let k = 0; k < 2; k++) {
        lookup[2 * at + k] = wa * mesh.uv[2 * a + k] + wb * mesh.uv[2 * b + k] + wc * mesh.uv[2 * c + k];
      }
    }
  }
  for (let i = 0; i < depth.length; i++) {
    depth[i] = Math.min(1, Math.max(0, (depth[i] - plane.near) / plane.feather));
  }
  donor = { uv: mesh.uv, lookup, depth };
  return donor;
}

/** Source pixel per destination texel, -1 off the face. Native HM08 uses the original layer directly. */
export function faceLayerLookup(params: HumanParams, size: number): { pixel: Int32Array; opacity: Float32Array; uv: Float32Array } | null {
  const kernel = getBodyKernel(params['frame.basis']);
  if (kernel === mpfbBodyKernel) return null;
  const mesh = kernel.skinLayout();
  const body = kernel.evaluateMorph(params);
  const plane = facePlane(body);
  const atlas = skinAtlas(size, mesh);
  const { lookup: source, depth } = donorUv();
  const opacity = new Float32Array(size * size);
  const uv = new Float32Array(size * size * 2);
  const out = new Int32Array(size * size).fill(-1);
  const p = body.renderPositions;
  for (let i = 0; i < out.length; i++) {
    const raw = atlas.tri[i];
    if (raw === -1) continue;
    const t = 3 * (raw >= 0 ? raw : -2 - raw);
    const a = mesh.tri[t], b = mesh.tri[t + 1], c = mesh.tri[t + 2];
    if (mesh.regions[mesh.uvMap[a]] !== 1) continue;
    const wa = atlas.w0[i], wb = atlas.w1[i], wc = 1 - wa - wb;
    const z = wa * p[3 * a + 2] + wb * p[3 * b + 2] + wc * p[3 * c + 2];
    if (z < plane.near) continue;
    const x = Math.round(plane.x(wa * p[3 * a] + wb * p[3 * b] + wc * p[3 * c]));
    const y = Math.round(plane.y(wa * p[3 * a + 1] + wb * p[3 * b + 1] + wc * p[3 * c + 1]));
    if (x < 0 || y < 0 || x >= SIDE || y >= SIDE) continue;
    const j = 2 * (y * SIDE + x);
    if (source[j] < 0) continue;
    opacity[i] = Math.min(depth[y * SIDE + x], (z - plane.near) / plane.feather);
    // Canvas pixels are centered at half-integers. Preserve fractional
    // donor coordinates until each RGBA layer has been filtered.
    const sx = Math.max(0, Math.min(size - 1, source[j] * size - 0.5));
    const sy = Math.max(0, Math.min(size - 1, source[j + 1] * size - 0.5));
    uv[i * 2] = sx;
    uv[i * 2 + 1] = sy;
    out[i] = Math.round(sy) * size + Math.round(sx);
  }
  return { pixel: out, opacity, uv };
}
