import type { MorphEvaluation } from './types';
import type { FaceAnchors } from './expressions';

// Logical GNM Body v4 vertices, before UV splits and LOD selection. The two
// lip rims and the two lids touch, and can even cross in a neutral fit.
const lids = {
  L: { upper: 20494, lower: 20532 },
  R: { upper: 27145, lower: 27183 },
};
// Position-based simplification alone can select the upper rim twice.
// Retain both sides of each fold, including the centre and lip corners.
export const gnmRimVertices = new Set([
  26025, 26027, 24007, 24014, 24008, 24012, 30577, 30580,
  24082, 24059, 30628, 30630, 24094, 24072, 30641, 30639,
  lids.L.upper, lids.L.lower, lids.R.upper, lids.R.lower,
]);
type Zones = { jaw: Int8Array; lid: Int8Array };
let zones: Zones | undefined;

export function isGnmFace(body: MorphEvaluation): boolean {
  return body.topology.layoutId === 'gnm' && body.topology.skinVerts === 31750;
}

/** Signed distance in edge rings, positive on the lower side of each slit.
 * Walk the inside and outside of the same surface together. Measuring from
 * a plane through the lips instead catches the centre of the opposite lip. */
function faceZones(body: MorphEvaluation): Zones {
  if (zones) return zones;
  const { skinTri, skinVerts } = body.topology;
  const adjacent: number[][] = Array.from({ length: skinVerts }, () => []);
  for (let i = 0; i < skinTri.length; i += 3) {
    const a = skinTri[i], b = skinTri[i + 1], c = skinTri[i + 2];
    adjacent[a].push(b);
    adjacent[b].push(c);
    adjacent[c].push(a);
  }
  function distance(seeds: number[]) {
    const depth = new Uint8Array(skinVerts).fill(32);
    const queue = [...seeds];
    for (const i of seeds) depth[i] = 0;
    for (let k = 0; k < queue.length; k++) {
      const i = queue[k];
      for (const j of adjacent[i]) {
        if (depth[j] <= depth[i] + 1) continue;
        depth[j] = depth[i] + 1;
        queue.push(j);
      }
    }
    return depth;
  }
  function split(upper: number[], lower: number[]) {
    const u = distance(upper), l = distance(lower);
    return Int8Array.from(u, (d, i) => d - l[i]);
  }
  zones = {
    jaw: split([26027, 24014, 24011], [26025, 24007, 26026]),
    lid: split([lids.L.upper, lids.R.upper], [lids.L.lower, lids.R.lower]),
  };
  return zones;
}

const saturate = (x: number) => Math.max(0, Math.min(1, x));
function fade(x: number, start: number, end: number) {
  const t = saturate((x - start) / (end - start));
  return 1 - t * t * (3 - 2 * t);
}

export function gnmExpressions(
  body: MorphEvaluation, base: Float32Array, logical: Uint16Array | Uint32Array, a: FaceAnchors,
) {
  const { jaw, lid } = faceZones(body);
  const p = body.skinPositions;
  const center = (p[26025 * 3] + p[26027 * 3]) * 0.5;
  const width = Math.max(.015, Math.abs(p[24115 * 3] - p[30680 * 3]) * .53);
  const jawOpen = (round: boolean) => {
    const out = base.slice();
    for (let i = 0; i < logical.length; i++) {
      const j = 3 * i;
      const x = base[j] - center, y = base[j + 1], z = base[j + 2];
      const dy = y - a.mouthSlitY, u = Math.abs(x) / width;
      if (dy > .02 || y < a.jawY - .04 || u > 3.6 || z < a.tmjZ) continue;
      const front = fade(a.mouthZ - z, .036, a.mouthZ - a.tmjZ);
      const band = fade(Math.abs(dy), .006, .018);
      const lower = saturate(.5 + jaw[logical[i]] / 8);
      const side = round ? fade(u, .04, 1.04) : fade(u, .20, 1.24);
      const hinge = fade(u, 1.15, 3.6) * fade(a.jawY - y, .002, .04);
      // Bias both corners towards the middle of the opening, blending
      // back to the jaw as we leave the vermilion border.
      const below = fade(dy, -.017, .012);
      const weight = below + (lower - below) * band * side;
      const angle = (round ? .108 : .154) * front * hinge * weight;
      const c = Math.cos(angle), s = Math.sin(angle);
      const lip = front * side * band;
      out[j + 1] = y + (y - a.tmjY) * (c - 1) - (z - a.tmjZ) * s + .0014 * (1 - lower) * lip;
      out[j + 2] = z + (y - a.tmjY) * s + (z - a.tmjZ) * (c - 1);
      if (round) {
        out[j] -= .12 * x * band * fade(u, .7, 1.7) * front;
        out[j + 2] += .0028 * lip;
      }
    }
    return out;
  };

  const blink = (side: 'L' | 'R') => {
    const out = base.slice();
    const [cx, cy, cz] = side === 'L' ? a.eyeL : a.eyeR;
    const radius = side === 'L' ? a.rEyeL : a.rEyeR;
    const upper = p[lids[side].upper * 3 + 1], lower = p[lids[side].lower * 3 + 1];
    const gap = Math.max(.004, upper - lower);
    for (let i = 0; i < logical.length; i++) {
      const j = i * 3, dx = base[j] - cx, y = base[j + 1], z = base[j + 2];
      const u = Math.abs(dx) / radius;
      if (u > 1.27 || Math.abs(y - cy) > radius || z < cz) continue;
      const top = lid[logical[i]] < 0;
      const arch = gap * u * u;
      const rim = top ? upper - .68 * arch : lower + .16 * arch;
      const seam = lower + gap * (.24 + .18 * u * u);
      const roll = fade(Math.abs(y - rim), .002, top ? .010 : .007);
      const w = roll * fade(u, .72, 1.13) * fade(cz - z, -radius * .61, 0);
      const ny = y + (seam - rim + (top ? -.0005 : .0005)) * w;
      // Travel over the cornea. The iris and pupil sit forward of the
      // white sphere, so the meeting line needs a little extra clearance.
      const shell = Math.sqrt(Math.max(0, (radius * 1.105) ** 2 - dx * dx - (ny - cy) ** 2));
      out[j + 1] = ny;
      out[j + 2] = z + Math.max(0, cz + shell - z) * Math.min(1, w * 3);
    }
    return out;
  };
  return { mouth_open: jawOpen(false), mouth_oh: jawOpen(true), blink_L: blink('L'), blink_R: blink('R') };
}
