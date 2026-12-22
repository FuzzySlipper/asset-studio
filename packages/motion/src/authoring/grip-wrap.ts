/**
 * Closed power grips.
 *
 * The contact stepper in `grip-solver.ts` curls a finger until any part of it touches anything, which
 * leaves the fingertip in the air as soon as a knuckle brushes the handle. A power grip is the pose where
 * *every* phalanx lies along the handle, so this module searches for that pose and measures how well it holds:
 *
 * - `buildHandleField` measures the real handle surface (per-station polar radii) and gives signed distance,
 *   so penetration and a gap are different things.
 * - `wrapFinger` / `wrapThumb` search the joint angles for the pose with the smallest gaps.
 * - `measureGripClosure` reports the gap of each phalanx. It is the gate used on solves and on shipped clips.
 *
 * All positions are in `hand_{s}`-local space unless noted.
 */
import { Matrix4, Quaternion, Vector3 } from 'three';
import { GRIP_FINGER_NAMES, type GripFingerName } from './grip-reference.js';

/** Distal pad farther than this from the handle (or, for the thumb, from the fingers it locks) reads as an open hand. */
export const GRIP_OPEN_DISTAL_MM = 8;
/** Middle phalanx farther than this from the handle reads as a hooked, not wrapped, finger. */
export const GRIP_OPEN_MIDDLE_MM = 12;

/** A fingertip that has not come this far round the handle is resting on it, not holding it. */
export const GRIP_MIN_WRAP_DEG = 130;

const BINS = 24;
const STATION_STEP_M = 0.006;
const FIELD_HALF_SPAN_M = 0.084;
const FAR_GAP_M = 0.06;
/** Finger pads flatten this much under grip pressure; the overlap is hidden inside the handle. */
const SOFT_TISSUE_M = 0.004;

export interface HandleField {
  /** Hand space -> handle space (Y along the handle axis). */
  toHandle: Matrix4;
  /** Per station: surface centre offset and polar radii; `null` where the handle has ended. */
  stations: Array<{ cx: number; cz: number; radii: Float32Array } | null>;
  y0: number;
  meanRadiusM: number;
}

/**
 * Measure the handle around `axisPoint` from its triangles. Only surfaces within ~1.9 handle radii count,
 * so knuckle bows, guards and trigger guards are not mistaken for the handle.
 */
export function buildHandleField(
  trianglesHand: Float32Array,
  axisPoint: Vector3,
  axisDir: Vector3,
  nominalRadiusM: number,
): HandleField {
  const y = axisDir.clone().normalize();
  const x = Math.abs(y.x) < 0.8 ? new Vector3(1, 0, 0) : new Vector3(0, 0, 1);
  x.addScaledVector(y, -x.dot(y)).normalize();
  const z = new Vector3().crossVectors(x, y).normalize();
  const toHandle = new Matrix4().makeBasis(x, y, z).setPosition(axisPoint).invert();

  const e = toHandle.elements;
  const nearR = nominalRadiusM * 3.2;
  const near: number[] = [];
  for (let i = 0; i < trianglesHand.length; i += 9) {
    const t: number[] = [];
    let minR = Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (let k = 0; k < 9; k += 3) {
      const px = trianglesHand[i + k]!;
      const py = trianglesHand[i + k + 1]!;
      const pz = trianglesHand[i + k + 2]!;
      const lx = e[0]! * px + e[4]! * py + e[8]! * pz + e[12]!;
      const ly = e[1]! * px + e[5]! * py + e[9]! * pz + e[13]!;
      const lz = e[2]! * px + e[6]! * py + e[10]! * pz + e[14]!;
      t.push(lx, ly, lz);
      minR = Math.min(minR, Math.hypot(lx, lz));
      minY = Math.min(minY, ly);
      maxY = Math.max(maxY, ly);
    }
    if (minR > nearR || maxY < -FIELD_HALF_SPAN_M || minY > FIELD_HALF_SPAN_M) continue;
    near.push(...t);
  }

  const count = Math.round((FIELD_HALF_SPAN_M * 2) / STATION_STEP_M) + 1;
  const stations: HandleField['stations'] = [];
  let radiusSum = 0;
  let radiusN = 0;
  for (let s = 0; s < count; s++) {
    // The offset keeps the slice off vertices that sit exactly on round coordinates.
    const yy = -FIELD_HALF_SPAN_M + s * STATION_STEP_M + 0.000137;
    const segs: number[] = [];
    for (let i = 0; i < near.length; i += 9) {
      const hits: number[] = [];
      for (let a = 0; a < 3; a++) {
        const b = (a + 1) % 3;
        const ya = near[i + a * 3 + 1]! - yy;
        const yb = near[i + b * 3 + 1]! - yy;
        if (ya * yb >= 0) continue;
        const u = ya / (ya - yb);
        hits.push(
          near[i + a * 3]! + u * (near[i + b * 3]! - near[i + a * 3]!),
          near[i + a * 3 + 2]! + u * (near[i + b * 3 + 2]! - near[i + a * 3 + 2]!),
        );
      }
      if (hits.length === 4) segs.push(hits[0]!, hits[1]!, hits[2]!, hits[3]!);
    }
    const cast = (cx: number, cz: number, limit: number, outermost: boolean): Float32Array => {
      const radii = new Float32Array(BINS).fill(NaN);
      for (let b = 0; b < BINS; b++) {
        const th = (b / BINS) * Math.PI * 2;
        const dx = Math.cos(th);
        const dz = Math.sin(th);
        for (let i = 0; i < segs.length; i += 4) {
          const ax = segs[i]! - cx;
          const az = segs[i + 1]! - cz;
          const ex = segs[i + 2]! - segs[i]!;
          const ez = segs[i + 3]! - segs[i + 1]!;
          const den = dx * ez - dz * ex;
          if (Math.abs(den) < 1e-12) continue;
          const r = (ax * ez - az * ex) / den;
          const u = (ax * dz - az * dx) / den;
          if (r <= 0 || r > limit || u < -1e-6 || u > 1 + 1e-6) continue;
          const cur = radii[b]!;
          if (Number.isNaN(cur) || (outermost ? r > cur : r < cur)) radii[b] = r;
        }
      }
      return radii;
    };
    // The authored axis can sit off the real handle centre, so find the centre before measuring radii.
    let cx = 0;
    let cz = 0;
    for (let pass = 0; pass < 2; pass++) {
      const r = cast(cx, cz, nominalRadiusM * 2.6, pass > 0);
      let mx = 0;
      let mz = 0;
      let n = 0;
      for (let b = 0; b < BINS; b++) {
        if (Number.isNaN(r[b]!)) continue;
        const th = (b / BINS) * Math.PI * 2;
        mx += Math.cos(th) * r[b]!;
        mz += Math.sin(th) * r[b]!;
        n++;
      }
      if (n >= BINS * 0.6) {
        cx += mx / n;
        cz += mz / n;
      }
    }
    const radii = cast(cx, cz, nominalRadiusM * 1.9, true);
    const known = [...radii].filter((r) => !Number.isNaN(r)).sort((a, b) => a - b);
    if (known.length < BINS * 0.5) {
      stations.push(null);
      continue;
    }
    const median = known[Math.floor(known.length / 2)]!;
    for (let b = 0; b < BINS; b++) if (Number.isNaN(radii[b]!)) radii[b] = median;
    radiusSum += median;
    radiusN++;
    stations.push({ cx, cz, radii });
  }
  return {
    toHandle,
    stations,
    y0: -FIELD_HALF_SPAN_M,
    meanRadiusM: radiusN ? radiusSum / radiusN : nominalRadiusM,
  };
}

/** Signed distance (m) from a hand-space point to the handle surface; negative is inside. */
export function handleGap(field: HandleField, px: number, py: number, pz: number): number {
  const e = field.toHandle.elements;
  const x = e[0]! * px + e[4]! * py + e[8]! * pz + e[12]!;
  const y = e[1]! * px + e[5]! * py + e[9]! * pz + e[13]!;
  const z = e[2]! * px + e[6]! * py + e[10]! * pz + e[14]!;
  const want = (y - field.y0) / STATION_STEP_M;
  const n = field.stations.length;
  const idx = Math.max(0, Math.min(n - 1, Math.round(want)));
  let st = field.stations[idx];
  let dy = Math.max(0, Math.abs(want - idx) - 0.5) * STATION_STEP_M;
  if (!st) {
    for (let d = 1; d < n; d++) {
      const lo = field.stations[idx - d];
      const hi = field.stations[idx + d];
      if (lo || hi) {
        st = lo ?? hi;
        dy = d * STATION_STEP_M;
        break;
      }
    }
  }
  if (!st) return FAR_GAP_M;
  const rx = x - st.cx;
  const rz = z - st.cz;
  const rho = Math.hypot(rx, rz);
  let th = Math.atan2(rz, rx) / (Math.PI * 2);
  if (th < 0) th += 1;
  const f = th * BINS;
  const b0 = Math.floor(f) % BINS;
  const b1 = (b0 + 1) % BINS;
  const r = st.radii[b0]! + (st.radii[b1]! - st.radii[b0]!) * (f - Math.floor(f));
  const radial = rho - r;
  return Math.min(FAR_GAP_M, dy > 0 ? Math.hypot(dy, Math.max(0, radial)) : radial);
}

export interface WrapVertex {
  bindHandPos: Vector3;
  bones: [number, number, number, number];
  weights: [number, number, number, number];
}

/** The part of the hand rig a wrap needs. `grip-solver.ts` supplies it from the character. */
export interface WrapHand {
  palmLocalPos: Vector3;
  palmIn: Vector3;
  palmZ: Vector3;
  palmLengthM: number;
  palmSkinSurfaceOffsetM: number;
  palmSkinPts: Float32Array;
  fingerVerts: Record<GripFingerName, [WrapVertex[], WrapVertex[], WrapVertex[]]>;
}

export type FingerFlex = [number, number, number];
/** Skinning matrices (16 hand-local bones) for one finger posed at `flex` with the rest of the hand unchanged. */
export type PoseFinger = (finger: GripFingerName, flex: FingerFlex, spreadDeg: number) => Matrix4[];

function skinPoint(v: WrapVertex, mats: Matrix4[], out: Vector3): Vector3 {
  const { x, y, z } = v.bindHandPos;
  let ox = 0;
  let oy = 0;
  let oz = 0;
  for (let k = 0; k < 4; k++) {
    const w = v.weights[k]!;
    if (w <= 0) continue;
    const e = mats[v.bones[k]!]!.elements;
    ox += w * (e[0]! * x + e[4]! * y + e[8]! * z + e[12]!);
    oy += w * (e[1]! * x + e[5]! * y + e[9]! * z + e[13]!);
    oz += w * (e[2]! * x + e[6]! * y + e[10]! * z + e[14]!);
  }
  return out.set(ox, oy, oz);
}

const scratch = new Vector3();

/** Closest signed gap (m) of each phalanx to the surface described by `gapAt`. */
function phalanxGaps(
  verts: [WrapVertex[], WrapVertex[], WrapVertex[]],
  mats: Matrix4[],
  gapAt: (p: Vector3) => number,
  stride: number,
): [number, number, number] {
  const out: [number, number, number] = [FAR_GAP_M, FAR_GAP_M, FAR_GAP_M];
  for (let s = 0; s < 3; s++) {
    const list = verts[s]!;
    const step = list.length > 40 ? stride : 1;
    for (let i = 0; i < list.length; i += step) {
      const g = gapAt(skinPoint(list[i]!, mats, scratch));
      if (g < out[s]!) out[s] = g;
    }
  }
  return out;
}

function gapCost(gaps: [number, number, number], weights: [number, number, number]): number {
  let cost = 0;
  for (let s = 0; s < 3; s++) {
    const g = gaps[s]!;
    cost += weights[s]! * Math.max(0, g) * 1000;
    const pen = -g - SOFT_TISSUE_M;
    if (pen > 0) cost += pen * 1000 * 6;
  }
  return cost;
}

/** Fingertip folded through the palm skin (mm). */
function palmPenetrationMm(hand: WrapHand, verts: WrapVertex[], mats: Matrix4[]): number {
  let worst = 0;
  const step = verts.length > 40 ? 3 : 1;
  for (let i = 0; i < verts.length; i += step) {
    const p = skinPoint(verts[i]!, mats, scratch).sub(hand.palmLocalPos);
    if (p.dot(hand.palmZ) > hand.palmLengthM * 0.45) continue;
    worst = Math.max(worst, hand.palmSkinSurfaceOffsetM - 0.002 - p.dot(hand.palmIn));
  }
  return worst * 1000;
}

const FINGER_WEIGHTS: [number, number, number] = [0.45, 1, 1.35];

/**
 * How far round the handle (degrees) a fingertip gets, counted from the palm contact, past the knuckle side,
 * to the far side (180) and back toward the thumb. A straight finger can touch a handle with every phalanx
 * by lying along its side, so contact alone does not make a grip.
 */
function wrapAngleDeg(hand: WrapHand, field: HandleField, verts: WrapVertex[], mats: Matrix4[]): number {
  const c = new Vector3();
  const step = verts.length > 40 ? 4 : 1;
  let n = 0;
  for (let i = 0; i < verts.length; i += step) {
    c.add(skinPoint(verts[i]!, mats, scratch));
    n++;
  }
  c.divideScalar(Math.max(1, n)).applyMatrix4(field.toHandle);
  const idx = Math.max(0, Math.min(field.stations.length - 1, Math.round((c.y - field.y0) / STATION_STEP_M)));
  const st = field.stations[idx];
  const e = field.toHandle.elements;
  const flat = (v: Vector3): [number, number] => [
    e[0]! * v.x + e[4]! * v.y + e[8]! * v.z,
    e[2]! * v.x + e[6]! * v.y + e[10]! * v.z,
  ];
  const far = flat(hand.palmIn);
  const distal = flat(hand.palmZ);
  const x = c.x - (st?.cx ?? 0);
  const z = c.z - (st?.cz ?? 0);
  const deg = (Math.atan2(x * distal[0] + z * distal[1], -(x * far[0] + z * far[1])) * 180) / Math.PI;
  return deg < -40 ? deg + 360 : deg;
}
/** Past this the fingertip is back at the palm; more is not better. */
const FULL_WRAP_DEG = 240;
const WRAP_SHORTFALL_COST = 0.11;

export interface FingerWrap {
  flex: FingerFlex;
  gaps: [number, number, number];
  cost: number;
}

/** Search MCP/PIP (DIP coupled, then free) for the pose that lays the whole finger along the handle. */
export function wrapFinger(
  hand: WrapHand,
  field: HandleField,
  finger: Exclude<GripFingerName, 'thumb'>,
  caps: FingerFlex,
  spreadDeg: number,
  pose: PoseFinger,
  options: { fine?: boolean; obstacle?: (mats: Matrix4[]) => number } = {},
): FingerWrap {
  const fine = options.fine !== false;
  const verts = hand.fingerVerts[finger];
  const gapAt = (p: Vector3) => handleGap(field, p.x, p.y, p.z);
  const evaluate = (flex: FingerFlex, withObstacle: boolean): FingerWrap => {
    const mats = pose(finger, flex, spreadDeg);
    const gaps = phalanxGaps(verts, mats, gapAt, fine ? 2 : 4);
    let cost = gapCost(gaps, FINGER_WEIGHTS) + palmPenetrationMm(hand, verts[2], mats) * 8;
    cost += Math.max(0, FULL_WRAP_DEG - wrapAngleDeg(hand, field, verts[2], mats)) * WRAP_SHORTFALL_COST;
    if (withObstacle && options.obstacle) cost += options.obstacle(mats);
    return { flex, gaps, cost };
  };
  const step = fine ? 8 : 12;
  const ranked: FingerWrap[] = [];
  for (let a = 0; a <= caps[0] + 1e-6; a += step) {
    for (let b = 0; b <= caps[1] + 1e-6; b += step) {
      ranked.push(evaluate([a, b, Math.min(caps[2], b * 0.66)], false));
    }
  }
  ranked.sort((p, q) => p.cost - q.cost);
  if (!fine) return ranked[0]!;
  let best = ranked
    .slice(0, options.obstacle ? 14 : 1)
    .map((c) => evaluate(c.flex, true))
    .sort((p, q) => p.cost - q.cost)[0]!;
  for (const d of [5, 2.5, 1.2]) {
    for (let round = 0; round < 3; round++) {
      let improved = false;
      for (let j = 0; j < 3; j++) {
        for (const sign of [-1, 1]) {
          const flex: FingerFlex = [...best.flex];
          flex[j] = Math.max(0, Math.min(caps[j]!, flex[j]! + sign * d));
          const cand = evaluate(flex, true);
          if (cand.cost < best.cost - 1e-4) {
            best = cand;
            improved = true;
          }
        }
      }
      if (!improved) break;
    }
  }
  return best;
}

/** Joint positions of the posed fingers the thumb closes over. */
export interface FingerCapsule {
  a: Vector3;
  b: Vector3;
  radiusM: number;
}

function capsuleGap(p: Vector3, c: FingerCapsule): number {
  const ex = c.b.x - c.a.x;
  const ey = c.b.y - c.a.y;
  const ez = c.b.z - c.a.z;
  const len2 = ex * ex + ey * ey + ez * ez || 1e-9;
  const u = Math.max(0, Math.min(1, ((p.x - c.a.x) * ex + (p.y - c.a.y) * ey + (p.z - c.a.z) * ez) / len2));
  return Math.hypot(p.x - c.a.x - u * ex, p.y - c.a.y - u * ey, p.z - c.a.z - u * ez) - c.radiusM;
}

/** Close the thumb onto whichever is outermost: the handle, or the fingers already wrapped round it. */
export function wrapThumb(
  hand: WrapHand,
  field: HandleField,
  fingers: FingerCapsule[],
  pose: PoseFinger,
): FingerWrap & { spreadDeg: number } {
  const verts = hand.fingerVerts.thumb;
  const gapAt = (p: Vector3) => {
    let g = handleGap(field, p.x, p.y, p.z);
    for (const c of fingers) g = Math.min(g, capsuleGap(p, c));
    return g;
  };
  // The thumb root is buried in the hand, so only the two free phalanges are asked to close.
  const weights: [number, number, number] = [0, 0.7, 1.4];
  const evaluate = (flex: FingerFlex, spreadDeg: number) => {
    const mats = pose('thumb', flex, spreadDeg);
    const gaps = phalanxGaps(verts, mats, gapAt, 2);
    const visible: [number, number, number] = [Math.max(0, gaps[0]), gaps[1], gaps[2]];
    return { flex, gaps, spreadDeg, cost: gapCost(visible, weights) + Math.abs(spreadDeg) * 0.03 };
  };
  let best = evaluate([54, 28, 30], 0);
  for (let a = 20; a <= 70; a += 10) {
    for (let b = 0; b <= 48; b += 12) {
      for (let c = 0; c <= 60; c += 15) {
        for (const sp of [-24, -12, 0, 12, 24]) {
          const cand = evaluate([a, b, c], sp);
          if (cand.cost < best.cost) best = cand;
        }
      }
    }
  }
  const caps = [70, 56, 62];
  for (const d of [5, 2]) {
    for (let round = 0; round < 3; round++) {
      let improved = false;
      for (let j = 0; j < 4; j++) {
        for (const sign of [-1, 1]) {
          const flex: FingerFlex = [...best.flex];
          let sp = best.spreadDeg;
          if (j < 3) flex[j] = Math.max(0, Math.min(caps[j]!, flex[j]! + sign * d));
          else sp = Math.max(-30, Math.min(30, sp + sign * d));
          const cand = evaluate(flex, sp);
          if (cand.cost < best.cost - 1e-4) {
            best = cand;
            improved = true;
          }
        }
      }
      if (!improved) break;
    }
  }
  return best;
}

/** A gripped handle presses this far into the palm. */
const PALM_COMPRESSION_M = 0.007;

/** How far (m) the handle must move along `palmIn` to rest on the palm skin. */
export function palmSeatCorrection(hand: WrapHand, field: HandleField): number {
  const gaps: number[] = [];
  const pts = hand.palmSkinPts;
  for (let i = 0; i < pts.length; i += 3) {
    const dIn =
      (pts[i]! - hand.palmLocalPos.x) * hand.palmIn.x +
      (pts[i + 1]! - hand.palmLocalPos.y) * hand.palmIn.y +
      (pts[i + 2]! - hand.palmLocalPos.z) * hand.palmIn.z;
    if (dIn < hand.palmSkinSurfaceOffsetM - 0.012) continue;
    // A handle lies in the crease between the knuckles and the thumb mound, and the mound gives way to it.
    const dZ =
      (pts[i]! - hand.palmLocalPos.x) * hand.palmZ.x +
      (pts[i + 1]! - hand.palmLocalPos.y) * hand.palmZ.y +
      (pts[i + 2]! - hand.palmLocalPos.z) * hand.palmZ.z;
    if (dZ < -hand.palmLengthM * 0.1 || dIn > hand.palmSkinSurfaceOffsetM + 0.009) continue;
    gaps.push(handleGap(field, pts[i]!, pts[i + 1]!, pts[i + 2]!));
  }
  if (gaps.length < 8) return 0;
  gaps.sort((a, b) => a - b);
  const n = Math.max(3, Math.floor(gaps.length * 0.12));
  let sum = 0;
  for (let i = 0; i < n; i++) sum += gaps[i]!;
  return -(sum / n) - PALM_COMPRESSION_M;
}

export interface GripClosure {
  /** Signed gap (mm) of proximal, middle and distal phalanx to the handle. The thumb may rest on fingers instead. */
  gapsMm: Record<GripFingerName, [number, number, number]>;
  /** How far round the handle each fingertip reaches (degrees; 180 is the side facing away from the palm). */
  wrapDeg: Partial<Record<GripFingerName, number>>;
  /** Fingers that do not close round the handle. */
  open: GripFingerName[];
  /** Deepest finger penetration into the handle (mm). */
  penetrationMm: number;
}

/** Judge a posed hand: does each finger that should hold the handle actually lie on it? */
export function measureGripClosure(
  hand: WrapHand,
  field: HandleField,
  mats: Matrix4[],
  fingers: FingerCapsule[],
  expected: readonly GripFingerName[] = GRIP_FINGER_NAMES,
): GripClosure {
  const gapsMm = {} as GripClosure['gapsMm'];
  const wrapDeg: GripClosure['wrapDeg'] = {};
  const open: GripFingerName[] = [];
  let penetrationMm = 0;
  for (const f of GRIP_FINGER_NAMES) {
    const gapAt = (p: Vector3) => {
      let g = handleGap(field, p.x, p.y, p.z);
      if (f === 'thumb') for (const c of fingers) g = Math.min(g, Math.max(0, capsuleGap(p, c)));
      return g;
    };
    const g = phalanxGaps(hand.fingerVerts[f], mats, gapAt, 1);
    gapsMm[f] = g.map((v) => Math.round(v * 10000) / 10) as [number, number, number];
    if (f !== 'thumb') penetrationMm = Math.max(penetrationMm, -Math.min(g[1], g[2]) * 1000);
    if (!expected.includes(f)) continue;
    const middleOpen = f !== 'thumb' && gapsMm[f][1] > GRIP_OPEN_MIDDLE_MM;
    if (f !== 'thumb') wrapDeg[f] = Math.round(wrapAngleDeg(hand, field, hand.fingerVerts[f][2], mats));
    const unwrapped = f !== 'thumb' && wrapDeg[f]! < GRIP_MIN_WRAP_DEG;
    if (gapsMm[f][2] > GRIP_OPEN_DISTAL_MM || middleOpen || unwrapped) open.push(f);
  }
  return { gapsMm, wrapDeg, open, penetrationMm: Math.round(Math.max(0, penetrationMm) * 10) / 10 };
}

/** Handle axis carried from weapon-local to hand-local space by a socket (scale included). */
export function handleAxisInHand(
  socket: { position: Vector3; quaternion: Quaternion; scale: number },
  center: Vector3,
  axis: Vector3,
): { point: Vector3; dir: Vector3 } {
  return {
    point: center.clone().multiplyScalar(socket.scale).applyQuaternion(socket.quaternion).add(socket.position),
    dir: axis.clone().applyQuaternion(socket.quaternion).normalize(),
  };
}
