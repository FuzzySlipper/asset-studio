import { createWorld } from 'nedo-web-sim';
import { Vector3 } from 'three';
import { addCell, joint, smoothDelta, vector, volume, type Body } from './geometry';

export const patterns = ['front', 'lower', 'flanks', 'even'] as const;
type Pattern = (typeof patterns)[number];

function patch(body: Body) {
  const hip = joint(body, 'pelvis').y;
  const { skinTri: faces, basePositions: x, regions } = body;
  // Spine placement differs across rigs. Estimate the elliptical waist from
  // the rest skin so the same angular band covers both narrow and broad bodies.
  let left = Infinity, right = -Infinity, frontZ = -Infinity, backZ = Infinity;
  regions.forEach((region, i) => {
    if (region || Math.abs(x[3 * i + 1] - hip - 0.14) > 0.04) return;
    left = Math.min(left, x[3 * i]);
    right = Math.max(right, x[3 * i]);
    frontZ = Math.max(frontZ, x[3 * i + 2]);
    backZ = Math.min(backZ, x[3 * i + 2]);
  });
  const centerZ = (frontZ + backZ) / 2;
  const hull = new Map<number, number>(),
    edges = new Set<number>();
  const indices: number[] = [];
  const keep = (i: number) => regions[i] === 0 && x[3 * i + 1] > hip - 0.068 && x[3 * i + 1] < hip + 0.36;
  for (let t = 0; t < faces.length; t += 3) {
    const ids = [faces[t], faces[t + 1], faces[t + 2]];
    if (!ids.every(keep)) continue;
    for (const [j, i] of ids.entries()) {
      if (!hull.has(i)) hull.set(i, hull.size);
      indices.push(hull.get(i)!);
      const b = ids[(j + 1) % 3],
        edge = Math.min(i, b) * regions.length + Math.max(i, b);
      if (!edges.delete(edge)) edges.add(edge);
    }
  }
  const border = new Set<number>();
  for (const e of edges) {
    border.add(hull.get(Math.floor(e / regions.length))!);
    border.add(hull.get(e % regions.length)!);
  }
  const ids = Array.from(hull.keys());
  const positions = Float32Array.from(ids.flatMap((i) => vector(x, i).toArray()));
  const triangles = Uint32Array.from(indices);
  const normals = ids.map(() => new Vector3());
  for (let t = 0; t < triangles.length; t += 3) {
    const a = vector(positions, indices[t]);
    const n = vector(positions, indices[t + 1])
      .sub(a)
      .cross(vector(positions, indices[t + 2]).sub(a))
      .divideScalar(6);
    for (let k = 0; k < 3; k++) normals[indices[t + k]].add(n);
  }
  const map = (pattern: Pattern) => {
    const result = new Float32Array(positions.length);
    ids.forEach((_, i) => {
      const [x, y, z] = vector(positions, i).toArray();
      const angle = Math.atan2(x / (right - left), (z - centerZ) / (frontZ - backZ));
      const front = Math.max(0, Math.cos(angle));
      const lower = pattern === 'lower';
      const band = Math.exp(-0.5 * ((y - hip - (lower ? 0.107 : 0.165)) / (lower ? 0.069 : 0.085)) ** 2);
      const weight =
        pattern === 'even'
          ? 1
          : pattern === 'flanks'
            ? 0.1 + 0.9 * Math.sin(angle) ** 4
            : 0.10 + 0.90 * front ** 1.25;
      normals[i]
        .clone()
        .multiplyScalar(weight * band)
        .toArray(result, 3 * i);
    });
    return result;
  };
  return { hip, centerZ, ids, positions, triangles, normals, border, map };
}

// The pressure pass changes the envelope. A second solve settles a radial
// tetrahedral layer against either the old wall or an expanded inner support.
const columns = 48,
  rows = 25,
  depth = 3,
  count = columns * rows;
const theta = (j: number) => (2 * Math.PI * j) / columns;
const levels = Array.from({ length: rows }, (_, i) => -0.027 + (i * 0.358) / (rows - 1));
type Trunk = ReturnType<typeof patch>;

function radii(body: Body, p: Float32Array, trunk: Trunk) {
  const r = new Float32Array(count).fill(0.4);
  const { skinTri: f } = body;
  for (let t = 0; t < f.length; t += 3) {
    const tri = [vector(p, f[t]), vector(p, f[t + 1]), vector(p, f[t + 2])];
    const bottom = Math.min(...tri.map((v) => v.y)) - trunk.hip,
      top = Math.max(...tri.map((v) => v.y)) - trunk.hip;
    if (bottom > levels[rows - 1] || top < levels[0]) continue;
    for (let i = 0; i < rows; i++) {
      if (levels[i] < bottom || levels[i] >= top) continue;
      const cut: Vector3[] = [];
      for (let k = 0; k < 3; k++) {
        const a = tri[k],
          b = tri[(k + 1) % 3],
          y = trunk.hip + levels[i];
        if (a.y > y !== b.y > y) cut.push(a.clone().lerp(b, (y - a.y) / (b.y - a.y)));
      }
      if (cut.length !== 2) continue;
      const [a, b] = cut;
      const dx = b.x - a.x,
        dz = b.z - a.z,
        z = a.z - trunk.centerZ;
      for (let j = 0; j < columns; j++) {
        const xdir = Math.sin(theta(j)),
          zdir = Math.cos(theta(j)),
          det = xdir * dz - zdir * dx;
        const u = (a.x * zdir - z * xdir) / det,
          d = (a.x * dz - z * dx) / det;
        if (u >= -1e-6 && u <= 1.000001 && d > 0) r[i * columns + j] = Math.min(d, r[i * columns + j]);
      }
    }
  }
  return r;
}

function cage() {
  const pins: number[] = [],
    tets: number[] = [];
  for (let k = 0; k <= depth; k++)
    for (let i = 0; i < rows; i++)
      for (let j = 0; j < columns; j++) {
        const idx = k * count + i * columns + j;
        if (k === 0 || i === 0 || i === rows - 1) pins.push(idx);
        if (k === depth || i === rows - 1) continue;
        addCell(
          tets,
          Array.from(
            { length: 8 },
            (_, b) => idx + (b & 1 ? ((j + 1) % columns) - j : 0) + (b & 2 ? columns : 0) + (b & 4 ? count : 0),
          ),
        );
      }
  return { pinnedVertices: pins, tetrahedra: Uint32Array.from(tets) };
}
const mesh = cage();

async function settle(device: GPUDevice, inner: Float32Array, outer: Float32Array, support: number) {
  const positions = new Float32Array(count * 3 * (depth + 1));
  for (let k = 0; k <= depth; k++)
    for (let i = 0; i < count; i++) {
      const wall = inner[i] - 0.014 + support * (outer[i] - inner[i]);
      const r = wall + ((outer[i] - wall) * k) / depth;
      positions.set(
        [r * Math.sin(theta(i)), levels[Math.floor(i / columns)], r * Math.cos(theta(i))],
        3 * (k * count + i),
      );
    }
  const world = await createWorld({
    device,
    fixedDt: 1 / 250,
    solverIterations: 8,
    contact: { tetInversionGuard: true, refreshMode: 'substep' },
    preloadPipelines: ['tet'],
  });
  try {
    const body = world.addSoftBody({
      ...mesh,
      positions,
      renderExport: false,
      fixInvertedRestTets: true,
      selfContact: false,
      material: { density: 930, youngModulus: 4000, poissonRatio: 0.445, dampingRate: 16, strainDamping: 0.003 },
    });
    for (let step = 0; step < 15; step++) {
      world.step(12);
      await device.queue.onSubmittedWorkDone();
    }
    const solved = await body.readPositions();
    return solved.slice(depth * count * 3).map((v, i) => v - positions[depth * count * 3 + i]);
  } finally {
    world.dispose();
  }
}

function surfaceDelta(body: Body, trunk: Trunk, grown: Float32Array, drop?: Float32Array) {
  const delta = grown.map((v, i) => v - body.basePositions[i]);
  if (drop)
    for (const idx of trunk.ids) {
      const v = vector(grown, idx),
        h = (v.y - trunk.hip - levels[0]) / (levels[1] - levels[0]);
      if (h <= 0 || h >= rows - 1) continue;
      const a = ((Math.atan2(v.x, v.z - trunk.centerZ) / (2 * Math.PI) + 1) % 1) * columns;
      const j = Math.floor(a),
        i = Math.floor(h);
      const at = (r: number) =>
        vector(drop, r * columns + j).lerp(vector(drop, r * columns + ((j + 1) % columns)), a - j);
      const move = at(i).lerp(at(i + 1), h - i);
      vector(delta, idx)
        .add(move)
        .toArray(delta, 3 * idx);
    }
  smoothDelta(delta, body.skinTri, 2);
  return delta;
}

export async function abdomenFields(device: GPUDevice, body: Body) {
  const trunk = patch(body);
  const { positions, triangles, ids, border, normals } = trunk;
  const base = volume(positions, triangles);
  const inner = radii(body, body.basePositions, trunk);
  const fields: Record<string, Float32Array> = {};
  const world = await createWorld({
    device,
    gravity: [0, 0, 0],
    fixedDt: 1 / 180,
    solverIterations: 8,
    preloadPipelines: ['cloth'],
  });
  try {
    const skin = world.addCloth({
      positions,
      triangles,
      pinnedVertices: [...border],
      preserveRestCurvature: true,
      renderExport: false,
      selfContact: false,
      material: { density: 0.4, triKe: 19, triKa: 36, edgeKe: 0.0018, dampingRate: 9, strainDamping: 0.003 },
    });
    normals.forEach((n, i) => {
      if (!border.has(i))
        world.addSpring({
          body: skin,
          vertexIndex: i,
          target: vector(positions, i).toArray(),
          stiffness: 6200 * n.length(),
        });
    });
    for (const pattern of patterns) {
      const load = trunk.map(pattern);
      skin.reset();
      let perLitre = { front: 210, lower: 310, flanks: 240, even: 68 }[pattern];
      for (const litres of [2, 4]) {
        let actual = 0;
        for (let iter = 0; iter < 5; iter++) {
          skin.setExternalForces(load.map((v) => v * perLitre * litres));
          for (let k = 0; k < (iter === 0 ? 7 : 5); k++) {
            world.step(12);
            await device.queue.onSubmittedWorkDone();
          }
          actual = 1000 * (volume(await skin.readPositions(), triangles) - base);
          if (Math.abs(actual - litres) < 0.005) break;
          perLitre *= litres / actual;
        }
        const p = await skin.readPositions(),
          grown = body.basePositions.slice();
        ids.forEach((id, i) => grown.set(p.subarray(i * 3, i * 3 + 3), id * 3));
        const radius = radii(body, grown, trunk);
        const key = pattern + litres;
        fields[key] = surfaceDelta(body, trunk, grown);
        const drops = [];
        for (const support of [0, 0.8]) {
          const drop = await settle(device, inner, radius, support);
          drops.push((-1000 * Math.min(...drop.filter((_, i) => i % 3 === 1))).toFixed(1));
          fields[key + (support ? 'Wall' : 'Soft')] = surfaceDelta(body, trunk, grown, drop);
        }
        console.log(key, actual.toFixed(3), 'L, peak drop mm', drops.join('/'));
      }
    }
  } finally {
    world.dispose();
  }
  return fields;
}
