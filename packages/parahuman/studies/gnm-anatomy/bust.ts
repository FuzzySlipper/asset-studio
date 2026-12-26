import { createWorld } from 'nedo-web-sim';
import { Vector3 } from 'three';
import { addCell, smooth, vector, volume, type Body } from './geometry';
import { attachment, columns, rows, layers, count, grid, height, theta } from './bust-grid';

// One curved pad per side. Parameterize the front surface around the rib
// cage, with the sternum at column zero and the axilla at the far edge.
// Both halves sample the same material solve at their own skin positions.
const patterns = {
  // Center angle, height on the torso, outer extent, lateral pressure.
  natural: [0.52, 0.761, 0.85, 0.45],
  lower: [0.54, 0.708, 0.84, 0.4],
  wide: [0.67, 0.757, 0.8, 0.73],
  close: [0.4, 0.78, 0.84, 0.12],
};
type Distribution = keyof typeof patterns;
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
  const x = body.basePositions;
  const { width, depth, hip, rise, mass, reach, transfer } = attachment(body, 1, true);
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
  // Integrate the swept volume on the actual welded skin. Only triangles
  // in or near this patch can contribute to the difference.
  const faces: number[] = [];
  for (let t = 0; t < body.skinTri.length; t += 3) {
    const i = body.skinTri[t];
    if (Math.abs(x[3 * i + 1] - hip - rise * 0.76) < 0.24 && x[3 * i + 2] > -0.08)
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

function loadAt(id: number, pattern: Distribution, projected = false, litres = 0) {
  const [center, level, extent] = patterns[pattern];
  const a = theta(id % columns),
    y = height(Math.floor(id / columns));
  // At the same volume, spend more of a broad load on the lower and
  // lateral surface. Keep the sternum and the upper attachment pinned.
  const breadth = (projected ? 0.96 : 1.14) * (1 + 0.038 * litres);
  const u = (a - center) / (a < center ? center : extent * breadth);
  const v = (y - level) / (y < level ? 0.161 * breadth : 0.243 * breadth);
  return { a, u, v, weight: Math.max(0, 1 - u * u - v * v) ** (projected ? 1.42 : 1.08) };
}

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
    for (const pattern of Object.keys(patterns) as Distribution[])
      for (const projected of [false, true]) {
        skin.reset();
        let pressure = projected ? 430 : 300;
        for (const litres of [1, 2, 4]) {
          const load = new Float32Array(rest.length);
          area.forEach((a, i) => {
            const { u, v, weight } = loadAt(i, pattern, projected, litres);
            const lateral = patterns[pattern][3] * (projected ? 0.86 : 1.12);
            const dir = new Vector3(
              lateral + (projected ? 0.59 : 0.94) * u,
              (projected ? 0.45 : 0.8) * v,
              1,
            ).normalize();
            dir.multiplyScalar(weight * a * Math.min(700, pressure * litres)).toArray(load, i * 3);
          });
          skin.setExternalForces(load);
          for (let i = 0; i < 7; i++) {
            world.step(12);
            await device.queue.onSubmittedWorkDone();
          }
          const motion = (await skin.readPositions()).map((v, i) => v - rest[i]);
          const delta = transfer(motion);
          let actual = measure(delta);
          pressure = Math.min(700, pressure * litres) / actual;
          // Calibrate both profiles against swept skin volume, not depth.
          for (let j = 0; j < 8 && Math.abs(actual - litres) > 0.002; j++) {
            const ratio = (litres / actual) ** 0.8;
            for (let i = 0; i < motion.length; i++) motion[i] *= ratio;
            for (let i = 0; i < delta.length; i++) delta[i] *= ratio;
            actual = measure(delta);
          }
          shapes.set(pattern + litres + (projected ? 'Forward' : 'Broad'), motion);
        }
      }
  } finally {
    world.dispose();
  }
  return shapes;
}

// Six layers, from rib attachment through mobile tissue to the outer
// skin. The two material stacks occupy the same volume. One has a much
// smaller stiff core, freeing the middle layers to shear under gravity.
const stiffness = {
  Firm: [2.6, 2.1, 1.8, 1.5, 1.24, 1.65],
  Soft: [1.6, 0.72, 0.47, 0.42, 0.48, 1.1],
};
type Material = keyof typeof stiffness;
function cage(rest: Float32Array, growth: Float32Array, material: Material) {
  const positions = new Float32Array(3 * count * (layers + 1));
  const anchors: { id: number; point: Vector3; weight: number }[] = [];
  for (let i = 0; i < count; i++) {
    const { a, v, weight } = loadAt(i, 'natural');
    const surface = vector(rest, i);
    const wall = surface.clone().addScaledVector(new Vector3(Math.sin(a), 0, Math.cos(a)), -0.012 - 0.027 * weight);
    const outside = surface.add(vector(growth, i));
    for (let k = 0; k <= layers; k++)
      wall
        .clone()
        .lerp(outside, k / layers)
        .toArray(positions, 3 * (k * count + i));
    const hold = weight * smooth(0.85, -0.45, v);
    if (hold > 0) anchors.push({ id: layers * count + i, point: outside, weight: hold });
  }
  const scale = new Float32Array(mesh.tetrahedra.length / 4);
  const reach = growth.reduce((max, v, i) => (i % 3 === 2 ? Math.max(max, v) : max), 0);
  const tension = 1 + 1.05 * smooth(0.065, 0.131, reach);
  const cells = (columns - 1) * (rows - 1);
  for (let i = 0; i < scale.length; i++) {
    const cell = Math.floor(i / 6);
    const layer = Math.floor(cell / cells);
    const y = height(Math.floor((cell % cells) / (columns - 1)) + 0.5);
    // Gradually reinforce the tissue near the collar. The lower pole
    // remains mobile even though the deep surface is fixed to the ribs.
    scale[i] = tension * stiffness[material][layer] * (1 + 0.65 * smooth(0.78, 0.99, y));
  }
  return { positions, anchors, scale };
}

async function settle(device: GPUDevice, patch: Patch, shapes: Map<string, Float32Array>) {
  const world = await createWorld({
    device,
    fixedDt: 1 / 250,
    solverIterations: 8,
    contact: { tetInversionGuard: true, refreshMode: 'substep' },
    preloadPipelines: ['tet'],
  });
  try {
    const pads = [];
    for (const [key, growth] of shapes)
      for (const material of ['Firm', 'Soft'] as const) {
        const { positions, anchors, scale } = cage(patch.rest, growth, material);
        const solid = world.addSoftBody({
          positions,
          tetrahedra: mesh.tetrahedra,
          pinnedVertices: mesh.pins,
          tetStiffnessScale: scale,
          renderExport: false,
          fixInvertedRestTets: true,
          selfContact: false,
          collisionMask: 0,
          material: { density: 930, youngModulus: 3200, poissonRatio: 0.44, dampingRate: 17, strainDamping: 0.003 },
        });
        const springs = anchors.map(({ id, point }) =>
          world.addSpring({ body: solid, vertexIndex: id, target: point.toArray(), stiffness: 0 }),
        );
        pads.push({ key: key + material, solid, springs, anchors, positions });
      }
    const results = new Map<string, Float32Array>();
    for (const state of ['Free', 'Held', 'Lift']) {
      for (const { solid, springs, anchors } of pads) {
        if (state !== 'Free')
          springs.forEach((spring, i) => {
            const { point, weight } = anchors[i];
            spring.setStiffness(12 * weight);
            if (state === 'Lift')
              spring.setTarget(
                point
                  .clone()
                  .add(new Vector3(-0.016, 0.038, 0.003))
                  .toArray(),
              );
          });
        solid.reset();
      }
      for (let k = 0; k < 12; k++) {
        world.step(12);
        await device.queue.onSubmittedWorkDone();
      }
      for (const { key, solid, positions } of pads) {
        const d = (await solid.readPositions())
          .slice(3 * layers * count)
          .map((v, i) => v - positions[3 * layers * count + i]);
        results.set(key + state, d);
      }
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
  const native = await settle(device, patch, new Map([['', new Float32Array(patch.rest.length)]]));
  const diff = (a: Float32Array, b: Float32Array) => a.map((v, i) => v - b[i]);
  for (const m of ['Firm', 'Soft'])
    fields['bustBaseLift' + m] = diff(native.get(m + 'Lift')!, native.get(m + 'Held')!);
  for (const pattern of Object.keys(patterns)) {
    const group = new Map([...shapes].filter(([key]) => key.startsWith(pattern)));
    const settled = await settle(device, patch, group);
    for (const [key, growth] of group) {
      const prefix = 'bust_' + key;
      fields[prefix] = growth;
      const drops = [];
      for (const m of ['Firm', 'Soft']) {
        const free = diff(settled.get(key + m + 'Free')!, native.get(m + 'Free')!);
        fields[prefix + m + 'Free'] = free;
        fields[prefix + m + 'Held'] = diff(settled.get(key + m + 'Held')!, native.get(m + 'Held')!);
        fields[prefix + m + 'Lift'] = diff(settled.get(key + m + 'Lift')!, settled.get(key + m + 'Held')!);
        drops.push(Math.round(-1000 * Math.min(...free.filter((_, i) => i % 3 === 1))));
      }
      console.log(key, patch.measure(patch.transfer(growth)).toFixed(3), 'L, firm/soft drop mm', drops.join('/'));
    }
  }
  return fields;
}
