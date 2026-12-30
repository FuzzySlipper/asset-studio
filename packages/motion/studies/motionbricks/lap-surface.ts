import { Quaternion, Vector3 as V, type SkinnedMesh } from 'three';
import { GRIP_FINGER_NAMES, type GripFingerName } from '../../src/authoring/grip-reference.ts';

export const patches = ['palm', ...GRIP_FINGER_NAMES] as const;
export type Patch = 'palm' | GripFingerName;
export type Gaps = Record<Patch, number>;

// Use an upward probe over a seated lap, or orient it outwards as a
// releasing hand moves down the side of the leg.
export function lapSurface(mesh: SkinnedMesh) {
  const up = new V(0, 1, 0),
    rot = new Quaternion();
  const { skinIndex, position } = mesh.geometry.attributes;
  const names = Array.from({ length: position.count }, (_, i) => mesh.skeleton.bones[skinIndex.getX(i)].name);
  const hands: [{ vertex: number; patch: Patch }[], { vertex: number; patch: Patch }[]] = [[], []];
  const index = mesh.geometry.index!.array;
  const tris: number[][] = [];
  const fieldIndices = new Set<number>();
  const thigh = names.map((name) => name.includes('thigh'));
  const isLap = names.map((name) => /thigh|calf|pelvis|knee|butt/.test(name));
  for (let i = 0; i < index.length; i += 3) {
    const a = index[i],
      b = index[i + 1],
      c = index[i + 2];
    if (isLap[a] && isLap[b] && isLap[c]) {
      tris.push([a, b, c]);
      fieldIndices.add(a);
      fieldIndices.add(b);
      fieldIndices.add(c);
    }
  }
  for (const i of new Set(index)) {
    const match = /^(hand|palm|thumb|index|middle|ring|pinky)(?:_\d+)?_([lr])$/.exec(names[i]);
    if (match)
      hands[match[2] === 'l' ? 0 : 1].push({
        vertex: i,
        patch: match[1] === 'hand' ? 'palm' : (match[1] as Patch),
      });
  }
  // Vertical separation is affine along a projected edge within one lap
  // triangle. Test its clipped endpoints to catch folds between vertices.
  const edges = hands.map((hand) => {
    const points = new Map(hand.map((v) => [v.vertex, new V()]));
    const pairs: [V, V][] = [];
    const seen = new Set<number>();
    for (let i = 0; i < index.length; i += 3)
      for (let j = 0; j < 3; j++) {
        const a = index[i + j],
          b = index[i + ((j + 1) % 3)];
        if (!points.has(a) || !points.has(b)) continue;
        const id = Math.min(a, b) * position.count + Math.max(a, b);
        if (!seen.has(id)) pairs.push([points.get(a)!, points.get(b)!]);
        seen.add(id);
      }
    return { points, pairs };
  });
  function minimumGap(side: number) {
    const { points, pairs } = edges[side];
    let gap = Infinity;
    for (const [i, p] of points) mesh.getVertexPosition(i, p).applyQuaternion(rot);
    for (const [a, b] of pairs) {
      const endX = cell(Math.max(a.x, b.x)),
        endZ = cell(Math.max(a.z, b.z));
      const dx = b.x - a.x,
        dz = b.z - a.z;
      for (let x = cell(Math.min(a.x, b.x)); x <= endX; x++)
        for (let z = cell(Math.min(a.z, b.z)); z <= endZ; z++) {
          const faces = grid.get(x * 1024 + z);
          if (!faces) continue;
          for (const f of faces) {
            if (Math.min(a.y, b.y) - f.top >= gap) continue;
            const px = a.x - f.a.x,
              pz = a.z - f.a.z;
            const u = (px * f.cz - pz * f.cx) / f.det,
              du = (dx * f.cz - dz * f.cx) / f.det;
            const v = (pz * f.bx - px * f.bz) / f.det,
              dv = (dz * f.bx - dx * f.bz) / f.det;
            const w = 1 - u - v,
              dw = -du - dv;
            if (Math.max(u, u + du) < 0 || Math.max(v, v + dv) < 0 || Math.max(w, w + dw) < 0) continue;
            const lo = Math.max(0, du > 0 ? -u / du : 0, dv > 0 ? -v / dv : 0, dw > 0 ? -w / dw : 0);
            const hi = Math.min(1, du < 0 ? -u / du : 1, dv < 0 ? -v / dv : 1, dw < 0 ? -w / dw : 1);
            if (lo > hi) continue;
            const start = a.y - f.a.y - u * f.by - v * f.cy;
            const slope = b.y - a.y - du * f.by - dv * f.cy;
            gap = Math.min(gap, start + slope * (slope > 0 ? lo : hi));
          }
        }
    }
    return gap;
  }
  const pts = new Map(Array.from(fieldIndices, (i) => [i, new V()]));
  const cell = (x: number) => Math.floor(x / 0.022);
  type Face = {
    a: V;
    bx: number;
    bz: number;
    by: number;
    cx: number;
    cz: number;
    cy: number;
    det: number;
    top: number;
    thigh: boolean;
  };
  const grid = new Map<number, Face[]>();
  function refresh(normal?: V) {
    if (normal) rot.setFromUnitVectors(normal, up);
    else rot.identity();
    grid.clear();
    for (const [i, p] of pts) mesh.getVertexPosition(i, p).applyQuaternion(rot);
    for (const [i, j, k] of tris) {
      const a = pts.get(i)!,
        b = pts.get(j)!,
        c = pts.get(k)!;
      if (!normal && (Math.max(a.y, b.y, c.y) < 0.31 || Math.max(a.z, b.z, c.z) < 0.05)) continue;
      const bx = b.x - a.x,
        bz = b.z - a.z,
        cx = c.x - a.x,
        cz = c.z - a.z,
        det = bx * cz - cx * bz;
      if (Math.abs(det) < 1e-11) continue;
      const face = {
        a,
        bx,
        bz,
        by: b.y - a.y,
        cx,
        cz,
        cy: c.y - a.y,
        det,
        top: Math.max(a.y, b.y, c.y),
        thigh: thigh[i] && thigh[j] && thigh[k],
      };
      for (let x = cell(Math.min(a.x, b.x, c.x)); x <= cell(Math.max(a.x, b.x, c.x)); x++) {
        for (let z = cell(Math.min(a.z, b.z, c.z)); z <= cell(Math.max(a.z, b.z, c.z)); z++) {
          const key = x * 1024 + z;
          const list = grid.get(key);
          if (list) list.push(face);
          else grid.set(key, [face]);
        }
      }
    }
  }
  function height(p: V, support = false) {
    let y = -Infinity;
    const faces = grid.get(cell(p.x) * 1024 + cell(p.z));
    if (!faces) return y;
    for (const { a, bx, bz, by, cx, cz, cy, det, thigh } of faces) {
      if (support && !thigh) continue;
      const x = p.x - a.x,
        z = p.z - a.z;
      const u = (x * cz - z * cx) / det;
      if (u < 0 || u > 1) continue;
      const v = (z * bx - x * bz) / det;
      if (v >= 0 && u + v <= 1) y = Math.max(y, a.y + by * u + cy * v);
    }
    return y;
  }
  function samples(side: number) {
    return hands[side].map(({ vertex, patch }) => ({
      p: mesh.getVertexPosition(vertex, new V()).applyQuaternion(rot),
      patch,
    }));
  }
  function gaps(side: number, support = false) {
    const result = Object.fromEntries(patches.map((p) => [p, Infinity])) as Gaps;
    const p = new V();
    for (const { vertex, patch } of hands[side]) {
      if (support && patch !== 'palm' && !names[vertex].includes('_03_')) continue;
      mesh.getVertexPosition(vertex, p).applyQuaternion(rot);
      result[patch] = Math.min(result[patch], p.y - height(p, support));
    }
    return result;
  }
  return { refresh, height, gaps, samples, minimumGap };
}
export type LapSurface = ReturnType<typeof lapSurface>;
