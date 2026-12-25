import { Vector3 } from 'three';
import { createWorld } from 'nedo-web-sim';
import { type Atlas, type BodyGroup } from './atlas';
import { joint, smooth, smoothDelta, vector, type Body } from './geometry';
import { fill } from './voxel';

// Separate muscle occupancy from the artist's control of how strongly each
// tissue presses on the skin. Values are pressure amplitudes in N/m².
const pressure = {
  neck: 100,
  traps: 195,
  pecs: 215,
  lats: 210,
  erectors: 135,
  abs: 130,
  obliques: 158,
  glutes: 264,
  quads: 244,
  hamstrings: 205,
  adductors: 148,
  calves: 202,
  shins: 104,
  neckFat: 90,
  chestFat: 201,
  backFat: 192,
  waistFat: 194,
  hipFat: 237,
  seatFat: 245,
  thighFat: 187,
  calfFat: 114,
};
type Field = keyof typeof pressure;
const bins = 64,
  rows = 158,
  step = 0.01;
const mapIndex = (r: number, a: number) => r * bins + ((a + bins) % bins);
const gauss = (t: number, center: number, width: number) => Math.exp(-0.5 * ((t - center) / width) ** 2);
const lerp = (x: number, y: number, t: number) => x + t * (y - x);
const fraction = (a: number, b: number, x: number) => (x - a) / (b - a);
const lower = new Set<Field>(['quads', 'hamstrings', 'adductors', 'calves', 'shins']);
type Anchors = Pick<Atlas, 'head' | 'hip' | 'knee' | 'ankle' | 'shoulder'>;
function legAngle(a: Anchors, v: Vector3) {
  const [bottom, top] = v.y >= a.knee.y ? [a.knee, a.hip] : [a.ankle, a.knee];
  const t = fraction(bottom.y, top.y, v.y);
  return Math.atan2(Math.abs(v.x) + lerp(bottom.x, top.x, t), v.z - lerp(bottom.z, top.z, t));
}

// Integrate the atlas volumes along rays around the spine and leg bones.
// The same maps can then be registered on different limbs and torso lengths.
export function muscleMaps(atlas: Atlas) {
  const maps = new Map<BodyGroup, Float32Array>();
  for (const structure of atlas.trunk) {
    const key = structure.id as BodyGroup;
    const origin = new Vector3(-0.34, lower.has(key) ? -0.06 : 0.29, -0.23);
    const cells = fill(origin, step, (emit) => {
      const f = structure.faces;
      for (let j = 0; j < f.length; j += 3)
        emit(vector(atlas.points, f[j]), vector(atlas.points, f[j + 1]), vector(atlas.points, f[j + 2]));
    });
    const grid = maps.get(key) ?? new Float32Array(rows * bins);
    for (const cell of cells) {
      const p = new Vector3(cell & 127, (cell >> 7) & 127, cell >> 14)
        .addScalar(0.5)
        .multiplyScalar(step)
        .add(origin);
      const angle = lower.has(key) ? legAngle(atlas, p) : Math.atan2(Math.abs(p.x), p.z - 0.075);
      const i = Math.round(p.y / step);
      const j = Math.round((angle * bins) / (2 * Math.PI));
      grid[mapIndex(i, j)]++;
      if (!lower.has(key)) grid[mapIndex(i, -j)]++;
    }
    maps.set(key, grid);
  }
  for (const [key, grid] of maps) {
    // Diffuse the cell counts along and around the limb. Adjacent surface
    // samples share support even where the donor has separate muscle heads.
    const tmp = new Float32Array(grid.length);
    for (let pass = 0; pass < 24; pass++) {
      for (let r = 1; r < rows - 1; r++)
        for (let j = 0; j < bins; j++) {
          const i = mapIndex(r, j);
          tmp[i] =
            0.4 * grid[i] +
            0.15 * (grid[i - bins] + grid[i + bins] + grid[mapIndex(r, j - 1)] + grid[mapIndex(r, j + 1)]);
        }
      grid.set(tmp);
    }
    const peak = Math.max(...grid);
    if (peak) for (let i = 0; i < grid.length; i++) grid[i] = (grid[i] / peak) ** 0.73;
    else console.warn('No muscle samples for', key);
  }
  return maps;
}

function sample(grid: Float32Array, y: number, angle: number) {
  const a = (angle * bins) / (2 * Math.PI),
    j = Math.floor(a);
  const r = y / step,
    i = Math.floor(r);
  if (i < 0 || i >= rows - 1) return 0;
  const at = (k: number) => lerp(grid[mapIndex(k, j)], grid[mapIndex(k, j + 1)], a - j);
  return lerp(at(i), at(i + 1), r - i);
}

function masks(atlas: Atlas, maps: ReturnType<typeof muscleMaps>, p: Vector3, a: Anchors) {
  const y = p.y,
    side = Math.abs(p.x);
  const u = fraction(a.hip.y, a.shoulder.y, y),
    v = fraction(a.hip.y, a.knee.y, y),
    w = fraction(a.knee.y, a.ankle.y, y);
  const torsoY =
    u < 1
      ? lerp(atlas.hip.y, atlas.shoulder.y, u)
      : lerp(atlas.shoulder.y, atlas.head.y, fraction(a.shoulder.y, a.head.y, y));
  const legY = v < 1 ? lerp(atlas.hip.y, atlas.knee.y, v) : lerp(atlas.knee.y, atlas.ankle.y, w);
  const trunkAngle = Math.atan2(side, p.z - lerp(a.hip.z, a.shoulder.z, smooth(0.2, 1, u)));
  const limbAngle = legAngle(a, p);
  const neck = smooth(a.head.y - 0.012, a.head.y - 0.07, y);
  const leg = smooth(0.02, 0.24, v) * smooth(0.98, 0.74, w);
  const jointMask = 1 - 0.94 * gauss(y, a.knee.y, 0.048);
  // Taper at the midline where the inner thighs oppose one another.
  const clearance = smooth(0.005, 0.055, side);
  const torso = smooth(-0.16, 0.08, u) * neck;
  const cover: Record<string, number> = {};
  for (const [key, map] of maps) {
    if (lower.has(key)) {
      cover[key] = sample(map, legY, limbAngle) * leg * jointMask * clearance;
    } else if (key === 'glutes') {
      cover[key] = sample(map, torsoY, trunkAngle) * smooth(-0.34, -0.14, u) * smooth(0.27, 0.08, u) * clearance;
    } else {
      const armhole =
        key === 'traps' ? 1 : 1 - smooth(-a.shoulder.x * 0.68, -a.shoulder.x * 1.03, side) * smooth(0.45, 0.85, u);
      cover[key] = sample(map, torsoY, trunkAngle) * torso * armhole;
    }
  }
  const front = Math.max(0, Math.cos(trunkAngle)),
    back = Math.max(0, -Math.cos(trunkAngle));
  const flank = Math.sin(trunkAngle) ** 3;
  const lateral = (Math.sin(limbAngle) + 1) * 0.5;
  cover.neckFat = gauss(u, 1.08, 0.105) * neck;
  cover.chestFat = gauss(u, 0.735, 0.142) * front ** 1.35;
  cover.backFat = gauss(u, 0.62, 0.234) * back ** 0.75;
  cover.waistFat = gauss(u, 0.335, 0.137) * (0.22 + 0.78 * flank);
  cover.hipFat = gauss(u, -0.01, 0.161) * flank * clearance;
  cover.seatFat = gauss(u, -0.02, 0.158) * back * clearance;
  cover.thighFat = gauss(v, 0.36, 0.295) * leg * jointMask * clearance * (0.7 + 0.3 * lateral);
  cover.calfFat = gauss(w, 0.39, 0.262) * leg * jointMask;
  return cover;
}

// Solve an elastic layer attached to the frame, with measured surface areas
// so a denser patch does not receive more pressure merely for having more vertices.
export async function physiqueFields(
  device: GPUDevice,
  body: Body,
  atlas: Atlas,
  maps: ReturnType<typeof muscleMaps>,
) {
  const { skinTri: f, regions, basePositions: X } = body;
  const a = {
    head: joint(body, 'head'),
    shoulder: joint(body, 'upperarm_r'),
    hip: joint(body, 'thigh_r'),
    knee: joint(body, 'calf_r'),
    ankle: joint(body, 'foot_r'),
  };
  const valid = (i: number) => [0, 2, 7, 8].includes(regions[i]);
  const index = new Map<number, number>(),
    edges = new Set<number>(),
    faces: number[] = [];
  for (let j = 0; j < f.length; j += 3) {
    const tri = [f[j], f[j + 1], f[j + 2]];
    if (!tri.every(valid)) continue;
    for (let k = 0; k < 3; k++) {
      const i = tri[k],
        n = tri[(k + 1) % 3];
      const e = Math.min(i, n) * regions.length + Math.max(i, n);
      if (!edges.delete(e)) edges.add(e);
      if (!index.has(i)) index.set(i, index.size);
      faces.push(index.get(i)!);
    }
  }
  const ids = [...index.keys()];
  const pins = new Set<number>();
  for (const e of edges) {
    pins.add(index.get(e % regions.length)!);
    pins.add(index.get(Math.floor(e / regions.length))!);
  }
  const normals = ids.map(() => new Vector3());
  const positions = Float32Array.from(ids.flatMap((i) => vector(X, i).toArray()));
  const triangles = Uint32Array.from(faces);
  for (let t = 0; t < faces.length; t += 3) {
    const p = vector(positions, faces[t]);
    const n = vector(positions, faces[t + 1])
      .sub(p)
      .cross(vector(positions, faces[t + 2]).sub(p))
      .divideScalar(6);
    for (let k = 0; k < 3; k++) normals[faces[t + k]].add(n);
  }
  const mask = ids.map((i) => masks(atlas, maps, vector(X, i), a));
  const world = await createWorld({
    device,
    gravity: [0, 0, 0],
    fixedDt: 1 / 170,
    solverIterations: 7,
    preloadPipelines: ['cloth'],
  });
  const results: Record<string, Float32Array> = {};
  try {
    const skin = world.addCloth({
      positions,
      triangles,
      pinnedVertices: [...pins],
      preserveRestCurvature: true,
      selfContact: false,
      renderExport: false,
      material: { density: 0.45, triKe: 18, triKa: 32, edgeKe: 0.0014, dampingRate: 12, strainDamping: 0.004 },
    });
    normals.forEach((n, i) => {
      if (!pins.has(i))
        world.addSpring({
          body: skin,
          vertexIndex: i,
          target: vector(positions, i).toArray(),
          stiffness: 7300 * n.length(),
        });
    });
    for (const key of Object.keys(pressure) as Field[]) {
      const force = new Float32Array(positions.length);
      normals.forEach((n, i) =>
        n
          .clone()
          .multiplyScalar(mask[i][key] * pressure[key])
          .toArray(force, 3 * i),
      );
      skin.reset();
      skin.setExternalForces(force);
      for (let i = 0; i < 5; i++) {
        world.step(12);
        await device.queue.onSubmittedWorkDone();
      }
      const solved = await skin.readPositions();
      const delta = new Float32Array(X.length);
      ids.forEach((id, i) => {
        for (let k = 0; k < 3; k++) delta[3 * id + k] = solved[3 * i + k] - positions[3 * i + k];
      });
      smoothDelta(delta, f, 5);
      results[key] = delta;
    }
    return results;
  } finally {
    world.dispose();
  }
}
