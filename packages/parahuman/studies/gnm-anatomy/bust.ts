import { createWorld } from 'nedo-web-sim';
import { Vector3 } from 'three';
import { addCell, joint, smooth, smoothDelta, vector, volume, type Body } from './geometry';

// One curved pad per side. Parameterize the front surface around the rib
// cage, with the sternum at column zero and the axilla at the far edge.
// Both halves sample the same material solve at their own skin positions.
const columns = 23,
  rows = 25,
  layers = 4,
  count = columns * rows;
const angle = 1.52;
const patterns = {
  // Center angle, height on the torso, outer extent, lateral pressure.
  natural: [0.52, 0.761, 0.85, 0.45],
  lower: [0.54, 0.708, 0.84, 0.4],
  wide: [0.67, 0.757, 0.8, 0.73],
  close: [0.4, 0.78, 0.84, 0.12],
};
type Distribution = keyof typeof patterns;
const grid = (i: number, j: number) => i * columns + j;
const blend = (a: number, b: number, t: number) => a + t * (b - a);
const height = (i: number) => 0.535 + (0.51 * i) / (rows - 1);
const theta = (j: number) => (angle * j) / (columns - 1);

function topology() {
  const pins: number[] = [],
    tet: number[] = [],
    tri: number[] = [];
  for (let k = 0; k <= layers; k++)
    for (let i = 0; i < rows; i++)
      for (let j = 0; j < columns; j++) {
        const id = k * count + grid(i, j);
        if (i === 0 || i === rows - 1 || j === 0 || j === columns - 1 || k === 0) pins.push(id);
        if (i === rows - 1 || j === columns - 1 || k === layers) continue;
        if (k === 0) tri.push(id, id + 1, id + columns + 1, id, id + columns + 1, id + columns);
        addCell(
          tet,
          Array.from({ length: 8 }, (_, b) => id + (b & 1) + (b & 2 ? columns : 0) + (b & 4 ? count : 0)),
        );
      }
  return { pins, tetrahedra: Uint32Array.from(tet), triangles: Uint32Array.from(tri) };
}
const mesh = topology();

function fit(body: Body) {
  const x = body.basePositions,
    hip = joint(body, 'thigh_r').y,
    rise = joint(body, 'upperarm_r').y - hip;
  let width = 0,
    depth = 0;
  body.regions.forEach((r, i) => {
    if (r !== 0 || Math.abs((x[3 * i + 1] - hip) / rise - 0.77) > 0.08) return;
    width = Math.max(width, Math.abs(x[3 * i]));
    depth = Math.max(depth, x[3 * i + 2]);
  });
  const ids: { vertex: number; start: number; s: number; t: number; sign: number }[] = [];
  const mass = new Float64Array(count),
    reach = new Float64Array(count);
  body.regions.forEach((region, id) => {
    if (region !== 0 || x[3 * id + 2] <= 0) return;
    const p = vector(x, id);
    const a = Math.atan2(Math.abs(p.x) / width, p.z / depth);
    const u = (a / angle) * (columns - 1),
      v = ((p.y - hip) / rise - height(0)) / (height(1) - height(0));
    if (u >= columns - 1 || v < 0 || v >= rows - 1) return;
    const j = Math.floor(u),
      i = Math.floor(v),
      s = u - j,
      t = v - i;
    ids.push({ vertex: id, start: grid(i, j), s, t, sign: Math.sign(p.x) });
    const radius = Math.hypot(p.x / width, p.z / depth);
    for (let m = Math.max(0, i - 2); m <= Math.min(rows - 1, i + 3); m++)
      for (let n = Math.max(0, j - 2); n <= Math.min(columns - 1, j + 3); n++) {
        const w = Math.exp(-0.55 * ((v - m) ** 2 + (u - n) ** 2));
        mass[grid(m, n)] += w;
        reach[grid(m, n)] += w * radius;
      }
  });
  // Missing samples occur at the armhole. Continue the closest rib
  // section there before smoothing out the sampling grid.
  const radii = reach.map((r, i) => (mass[i] ? r / mass[i] : 1));
  for (let pass = 0; pass < 5; pass++) {
    const prev = radii.slice();
    for (let i = 0; i < count; i++) {
      const j = i % columns;
      radii[i] =
        0.4 * prev[i] +
        0.15 *
          (prev[j ? i - 1 : i] +
            prev[j < columns - 1 ? i + 1 : i] +
            prev[i >= columns ? i - columns : i] +
            prev[i < count - columns ? i + columns : i]);
    }
  }
  const rest = new Float32Array(3 * count),
    area = new Float32Array(count);
  for (let i = 0; i < rows; i++)
    for (let j = 0; j < columns; j++) {
      const id = grid(i, j);
      rest.set(
        [width * radii[id] * Math.sin(theta(j)), hip + height(i) * rise, depth * radii[id] * Math.cos(theta(j))],
        3 * id,
      );
    }
  for (let k = 0; k < mesh.triangles.length; k += 3) {
    const [a, b, c] = mesh.triangles.subarray(k, k + 3);
    const p = vector(rest, a);
    const share = vector(rest, b).sub(p).cross(vector(rest, c).sub(p)).length() / 6;
    area[a] += share;
    area[b] += share;
    area[c] += share;
  }
  function transfer(motion: Float32Array) {
    const d = new Float32Array(x.length);
    for (const { vertex, start, s, t, sign } of ids)
      for (let k = 0; k < 3; k++) {
        const a = start * 3 + k,
          b = a + columns * 3;
        const offset = blend(blend(motion[a], motion[a + 3], s), blend(motion[b], motion[b + 3], s), t);
        // Ease lateral travel at the medial attachments. A lifted, close
        // distribution must not pull the two sides through one another.
        d[3 * vertex + k] = k === 0 ? offset * sign * smooth(0, 0.037, Math.abs(x[3 * vertex])) : offset;
      }
    smoothDelta(d, body.skinTri, 3);
    return d;
  }
  // Integrate the swept volume on the actual welded skin. Only triangles
  // in or near this patch can contribute to the difference.
  const faces: number[] = [];
  for (let t = 0; t < body.skinTri.length; t += 3) {
    const i = body.skinTri[t];
    if (Math.abs(x[3 * i + 1] - hip - rise * 0.78) < 0.22 && x[3 * i + 2] > -0.08)
      faces.push(i, body.skinTri[t + 1], body.skinTri[t + 2]);
  }
  const base = volume(x, faces);
  const measure = (delta: Float32Array) =>
    1000 *
    (volume(
      x.map((v, i) => v + delta[i]),
      faces,
    ) -
      base);
  return { rest, area, transfer, measure };
}
type Patch = ReturnType<typeof fit>;

function loadAt(id: number, pattern: Distribution) {
  const [center, level, extent] = patterns[pattern];
  const a = theta(id % columns),
    y = height(Math.floor(id / columns));
  const u = (a - center) / (a < center ? center : extent);
  const v = (y - level) / (y < level ? 0.155 : 0.255);
  const weight = Math.max(0, 1 - u * u - v * v) ** 1.3;
  return { a, u, v, weight };
}

// Grow a paired, volume-controlled elastic skin. Leave the midline and
// perimeter attached instead of expanding the entire pectoral surface.
async function grow(device: GPUDevice, patch: Patch) {
  const { rest, area, transfer, measure } = patch;
  const world = await createWorld({
    device,
    gravity: [0, 0, 0],
    fixedDt: 1 / 190,
    solverIterations: 8,
    preloadPipelines: ['cloth'],
  });
  const shapes = new Map<string, Float32Array>();
  try {
    const border = mesh.pins.filter((i) => i >= count && i < count * 2).map((i) => i - count);
    const skin = world.addCloth({
      positions: rest,
      triangles: mesh.triangles,
      pinnedVertices: border,
      preserveRestCurvature: true,
      selfContact: false,
      renderExport: false,
      material: { density: 0.5, triKe: 14, triKa: 24, edgeKe: 0.0016, dampingRate: 15, strainDamping: 0.004 },
    });
    area.forEach((a, i) =>
      world.addSpring({ body: skin, vertexIndex: i, target: vector(rest, i).toArray(), stiffness: 5400 * a }),
    );
    for (const pattern of Object.keys(patterns) as Distribution[]) {
      const load = new Float32Array(rest.length);
      area.forEach((a, i) => {
        const { u, v, weight } = loadAt(i, pattern);
        const dir = new Vector3(patterns[pattern][3] + 0.65 * u, 0.42 * v, 1).normalize();
        dir.multiplyScalar(weight * a).toArray(load, i * 3);
      });
      skin.reset();
      let pressure = 370;
      for (const litres of [1, 2]) {
        skin.setExternalForces(load.map((v) => v * pressure * litres));
        for (let i = 0; i < 7; i++) {
          world.step(12);
          await device.queue.onSubmittedWorkDone();
        }
        const motion = (await skin.readPositions()).map((v, i) => v - rest[i]);
        let actual = measure(transfer(motion));
        pressure *= litres / actual;
        // Correct the small difference between pressure on the pad and
        // displacement on the two non-identical skin patches.
        for (let j = 0; j < 6 && Math.abs(actual - litres) > 0.002; j++) {
          const ratio = (litres / actual) ** 0.82;
          for (let i = 0; i < motion.length; i++) motion[i] *= ratio;
          actual = measure(transfer(motion));
        }
        shapes.set(pattern + litres, motion);
      }
    }
  } finally {
    world.dispose();
  }
  return shapes;
}

// Grow the volume outward from the rib wall. Gravity acts on the actual
// tetrahedral mass. A supporting garment catches the lower pole and can
// move that cradle upward and inward without changing the added volume.
async function settle(device: GPUDevice, patch: Patch, growth: Float32Array) {
  const positions = new Float32Array(3 * count * (layers + 1));
  const anchors: { id: number; point: Vector3; weight: number }[] = [];
  for (let i = 0; i < count; i++) {
    const { a, v, weight } = loadAt(i, 'natural');
    const rest = vector(patch.rest, i);
    const wall = rest.clone().addScaledVector(new Vector3(Math.sin(a), 0, Math.cos(a)), -0.012 - 0.026 * weight);
    const outside = rest.add(vector(growth, i));
    for (let k = 0; k <= layers; k++)
      wall
        .clone()
        .lerp(outside, k / layers)
        .toArray(positions, 3 * (k * count + i));
    const hold = weight * smooth(0.85, -0.45, v);
    if (hold > 0) anchors.push({ id: layers * count + i, point: outside, weight: hold });
  }
  const world = await createWorld({
    device,
    fixedDt: 1 / 250,
    solverIterations: 8,
    contact: { tetInversionGuard: true, refreshMode: 'substep' },
    preloadPipelines: ['tet'],
  });
  try {
    const solid = world.addSoftBody({
      positions,
      tetrahedra: mesh.tetrahedra,
      pinnedVertices: mesh.pins,
      renderExport: false,
      fixInvertedRestTets: true,
      selfContact: false,
      material: { density: 930, youngModulus: 3200, poissonRatio: 0.44, dampingRate: 17, strainDamping: 0.003 },
    });
    const springs = anchors.map(({ id, point }) =>
      world.addSpring({ body: solid, vertexIndex: id, target: point.toArray(), stiffness: 0 }),
    );
    const results: Float32Array[] = [];
    for (const state of ['free', 'supported', 'lifted']) {
      if (state !== 'free')
        springs.forEach((spring, i) => {
          const { point, weight } = anchors[i];
          spring.setStiffness(13 * weight);
          if (state === 'lifted')
            spring.setTarget(
              point
                .clone()
                .add(new Vector3(-0.016, 0.038, 0.003))
                .toArray(),
            );
        });
      solid.reset();
      for (let k = 0; k < 11; k++) {
        world.step(12);
        await device.queue.onSubmittedWorkDone();
      }
      const d = (await solid.readPositions())
        .slice(3 * layers * count)
        .map((v, i) => v - positions[3 * layers * count + i]);
      results.push(d);
    }
    return results;
  } finally {
    world.dispose();
  }
}

export async function bustFields(device: GPUDevice, body: Body) {
  const patch = fit(body);
  const fields: Record<string, Float32Array> = {};
  const shapes = await grow(device, patch);
  const [native, held, lifted] = await settle(device, patch, new Float32Array(patch.rest.length));
  fields.bustBaseLift = patch.transfer(lifted.map((v, i) => v - held[i]));
  for (const [key, growth] of shapes) {
    const [free, supported, raised] = await settle(device, patch, growth);
    const relaxed = patch.transfer(growth);
    const sag = patch.transfer(free.map((v, i) => v - native[i]));
    const cradle = patch.transfer(supported.map((v, i) => v - held[i]));
    const lift = patch.transfer(raised.map((v, i) => v - supported[i]));
    const prefix = 'bust_' + key;
    fields[prefix] = relaxed;
    fields[prefix + 'Free'] = sag;
    fields[prefix + 'Held'] = cradle;
    fields[prefix + 'Lift'] = lift;
    const drop = (d: Float32Array) => Math.round(-1000 * Math.min(...d.filter((_, i) => i % 3 === 1)));
    console.log(
      key,
      patch.measure(relaxed).toFixed(3),
      'L, free/held drop mm',
      drop(sag),
      drop(cradle),
      'lift mm',
      drop(lift.map((v) => -v)),
    );
  }
  return fields;
}
