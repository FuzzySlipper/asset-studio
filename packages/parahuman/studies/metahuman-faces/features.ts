import { smooth, smoothDelta, vector } from '../gnm-anatomy/geometry';
import { fitOrbit, type Eye } from './eyes';
import type { Mesh, Recipe } from './model';

export interface Anatomy {
  eyes: Eye[];
  nose: number;
  nostrils: number[];
  bridge: number;
  upperLip: number;
  brows: number[][];
  lowerLip: number;
  seal: number[];
  incisors: number[];
  lowerTeeth: number[];
  tongue: number[];
  corners: number[];
  earRoots: number[];
  earTips: number[];
  earWeights: number[];
  seam: number[];
}
export type Shape = (p: Float32Array, r: Recipe) => void;

// All references come from the particular preset. Smooth support in
// material space moves adjacent landmarks, skin and hidden surfaces as
// a unit. Identical coordinates on opposite sides of a fold stay together.
export function attachments(base: Float32Array, meshes: Mesh[]): Shape {
  const head = meshes[0],
    a = head.anatomy!;
  const pivots = a.eyes.map((eye) => vector(base, eye.joint));
  // Inner corners can extend several millimetres beyond the globe.
  // Reserve the entire measured margin before blending in the bridge
  // and brow, otherwise a wide canthus gets moved a second time.
  const edgeRadii = a.eyes.map(
    (eye, i) => Math.max(...[...eye.upper, ...eye.lower].map((v) => pivots[i].distanceTo(vector(base, v)))) + 0.25,
  );
  const origins = a.earRoots.map((id) => vector(base, id));
  const ears = a.earTips.map((id) => vector(base, id));
  const tip = vector(base, a.nose);
  const bridge = vector(base, a.bridge);
  const lipTop = vector(base, a.upperLip),
    lipBottom = vector(base, a.lowerLip);
  const left = vector(base, a.corners[0]),
    right = vector(base, a.corners[1]);
  const mouthX = (left.x + right.x) * 0.5;
  const halfWidth = (left.x - right.x) * 0.5;
  const seal = a.seal.map((id) => vector(base, id)).filter((p) => Math.abs(p.x - mouthX) < halfWidth * 0.35);
  const mouthY = seal.reduce((s, p) => s + p.y, 0) / seal.length;
  const lipZ = Math.max(lipTop.z, lipBottom.z);
  const mouthZ = (left.z + right.z) * 0.5;
  const axisY = (pivots[0].y + pivots[1].y) / 2;
  const seam = new Set(a.seam.map((id) => id + head.offset));
  const end = head.offset + head.count;
  const teeth = meshes[1];
  let earMask: Float32Array | undefined;
  let orbit: ReturnType<typeof fitOrbit>[] | undefined;
  return function shape(points, r) {
    const orbital =
      r.socketDepth || r.socketWidth || r.socketHeight || r.socketSpacing || r.eyeSize || r.lidOpening || r.eyeTilt;
    const skull = r.skullWidth || r.skullHeight || r.skullBack || r.forehead;
    const nose = r.noseLength || r.noseTip || r.noseWidth || r.tipAngle || r.bridge;
    const mouth = r.mouthWidth || r.mouthHeight || r.muzzle || r.upperLip || r.lowerLip;
    const ear = r.earSize || r.earFlare || r.earHeight;
    if (ear && !earMask) {
      earMask = new Float32Array(head.count * 3);
      for (let i = 0; i < head.count; i++) earMask[3 * i] = a.earWeights[i] / 255;
      smoothDelta(
        earMask,
        Uint32Array.from(head.triangles, (j) => head.map[j]),
        18,
      );
    }
    const tilt = (r.tipAngle * Math.PI) / 180,
      ct = Math.cos(tilt),
      st = Math.sin(tilt);
    const flare = (r.earFlare * Math.PI) / 180,
      cf = Math.cos(flare),
      sf = Math.sin(flare);
    if (orbital) {
      orbit ??= a.eyes.map((eye) => fitOrbit(base, meshes, eye));
      for (const adjust of orbit) adjust(points, r);
    }
    if (skull || nose || mouth || ear || r.browDepth || r.browHeight || r.socketDepth)
      for (let i = 0; i < end; i++) {
        if (seam.has(i)) continue;
        const j = 3 * i;
        const x = base[j],
          y = base[j + 1],
          z = base[j + 2],
          ax = Math.abs(x),
          side = x > 0 ? 1 : -1;
        const eye = pivots[x > 0 ? 0 : 1];
        const dx = x - eye.x,
          dy = y - eye.y,
          dz = z - eye.z;
        const eyeDistance = Math.sqrt(dx * dx + dy * dy + dz * dz);
        const limit = edgeRadii[x > 0 ? 0 : 1];
        const free = smooth(limit, limit + 16, eyeDistance);
        // The orbital solve owns the contact zone, including both canthi.
        if (!free) continue;
        let X = 0,
          Y = 0,
          Z = 0;
        if (skull) {
          const headWeight = smooth(axisY - 75, axisY + 7, y);
          const vault = headWeight * smooth(axisY - 27, axisY + 51, y) * smooth(116, 45, z);
          X += ((r.skullWidth * x) / 72) * vault;
          Y += r.skullHeight * smooth(axisY + 26, axisY + 104, y);
          Z -= r.skullBack * headWeight * smooth(25, -72, z);
          Z += r.forehead * smooth(axisY + 5, axisY + 43, y) * smooth(axisY + 105, axisY + 62, y) * smooth(48, 90, z);
        }
        if ((r.browDepth || r.browHeight || r.socketDepth) && ax < 68 && z > 50) {
          const ridge =
            smooth(0, 16, ax) * smooth(68, 41, ax) * smooth(50, eye.z + 4, z) * smooth(42, 7, Math.abs(dy - 19));
          Y += r.browHeight * ridge;
          Z += (r.browDepth + 0.18 * r.socketDepth) * ridge;
        }
        if (ear && ax > 40) {
          // Rotate the pinna about its root, leaving the canal attached.
          const k = x > 0 ? 0 : 1,
            root = origins[k],
            top = ears[k];
          const middle = (root.y + top.y) * 0.5;
          const lateral = side * (x - root.x);
          const depth = z - root.z;
          const near =
            smooth(43, 66, ax) *
            smooth(37, 7, depth) *
            smooth(-58, -29, depth) *
            smooth(60, 30, Math.abs(y - middle));
          const region = i < head.offset ? near : 0.4 * earMask![j - 3 * head.offset] + 0.6 * near;
          const scale = 1 + r.earSize * 0.01;
          const swing = region * smooth(-6, 16, lateral - 0.35 * depth);
          X += side * swing * ((cf * lateral - sf * depth) * scale - lateral);
          Z += swing * ((sf * lateral + cf * depth) * scale - depth);
          // The scalp slides vertically with the attachment. Limiting this
          // translation to the pinna pinches the crease at the helix root.
          Y += near * r.earHeight + region * (scale - 1) * (y - middle);
        }
        if (nose && ax < 41 && z > tip.z - 50) {
          const h = y - tip.y,
            depth = z - tip.z;
          const baseWeight =
            smooth(38, 16, ax) * smooth(-49, -14, depth) * smooth(-24, -7, h) * smooth(axisY + 24, axisY - 7, y);
          const point = baseWeight * smooth(27, 7, ax) * smooth(33, 9, Math.abs(h)) * smooth(-20, 2, depth);
          // The tip swings around the base of the cartilage. Alar width
          // also carries the nostril walls and the nasal sidewall.
          const lever = depth + 11;
          X += ((r.noseWidth * (x - tip.x)) / 16) * baseWeight * smooth(40, 12, h);
          Y -= r.noseLength * baseWeight * smooth(36, 3, h);
          Y += point * ((ct - 1) * h + st * lever);
          Z += point * (r.noseTip + (ct - 1) * lever - st * h);
          Z += r.bridge * baseWeight * smooth(18, 6, ax) * smooth(25, 6, Math.abs(y - bridge.y));
        }
        if (mouth && ax < 62) {
          const u = x - mouthX,
            h = y - mouthY;
          const t = smooth(halfWidth + 30, halfWidth, Math.abs(u));
          const pad = t * smooth(38, 13, Math.abs(h)) * smooth(mouthZ - 52, mouthZ - 16, z);
          X += ((r.mouthWidth * u) / halfWidth) * pad;
          Y += r.mouthHeight * pad;
          Z += r.muzzle * pad;
          // Both lips share one continuous deformation through the seam.
          // Keep the inner mouth clear of the hard dental arch.
          const upper = smooth(-3, 3, h);
          const fullness = 0.01 * (r.lowerLip * (1 - upper) + r.upperLip * upper);
          const red =
            smooth(halfWidth + 2, halfWidth * 0.42, Math.abs(u)) *
            smooth(lipZ - 18, lipZ - 3, z) *
            smooth(22, 7, Math.abs(h));
          Y += red * fullness * h;
          Z += red * fullness * 6;
        }
        points[j] += free * X;
        points[j + 1] += free * Y;
        points[j + 2] += free * Z;
      }
    if (r.mouthHeight || r.muzzle)
      for (let i = teeth.offset; i < teeth.offset + teeth.count; i++) {
        points[3 * i + 1] += r.mouthHeight;
        points[3 * i + 2] += r.muzzle;
      }
  };
}
