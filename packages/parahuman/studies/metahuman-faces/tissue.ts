import { createWorld } from 'nedo-web-sim';
import { Vector3 } from 'three';
import { addCell, smooth, smoothDelta, vector } from '../gnm-anatomy/geometry';
import { keys, lowerPads, upperPads, jawPads, targets, tissueMl, type Skin, type Pad, type Fields } from './model';

// Two curved sheets per side use the same grid. The second is registered
// 78 mm higher, across the orbital rims and temple. The solver uses metres.
const W = 23,
  H = 25,
  N = W * H,
  layers = 4;
const angle = (x: number) => 0.17 + (1.46 * x) / (W - 1);
const level = (y: number) => -96 + (108 * y) / (H - 1);
const u = (a: number) => (a - angle(0)) / (angle(1) - angle(0));
const v = (y: number) => (y - level(0)) / (level(1) - level(0));
const rim: number[] = [],
  tet: number[] = [],
  surface: number[] = [];
for (let y = 0; y < H; y++)
  for (let x = 0; x < W; x++) {
    const i = y * W + x;
    if (!x || x === W - 1 || !y || y === H - 1) rim.push(i);
    if (x === W - 1 || y === H - 1) continue;
    surface.push(i, i + 1, i + W + 1, i, i + W + 1, i + W);
    for (let k = 0; k < layers; k++)
      addCell(
        tet,
        Array.from({ length: 8 }, (_, b) => i + N * (k + (b >> 2)) + (b & 1) + (b & 2 ? W : 0)),
      );
  }
const triangles = Uint32Array.from(surface),
  tetrahedra = Uint32Array.from(tet);
const anchors = Array.from({ length: N }, (_, i) => i);
for (let k = 1; k <= layers; k++) for (const i of rim) anchors.push(i + k * N);

function mask(pad: Pad, a: number, y: number) {
  // Locations in the neutral registration. Upper fat lies forward
  // of the cheekbone, the jowl wraps under the jaw beside the chin.
  const [center, h, span, rise] = {
    malar: [0.65, -13, 0.49, 27],
    buccal: [0.82, -41, 0.6, 36],
    jowl: [0.71, -67, 0.55, 26],
    temple: [1.25, 34, 0.49, 37],
    underEye: [0.47, 5, 0.39, 16],
    browPad: [0.49, 45, 0.49, 19],
    masseter: [1.08, -37, 0.46, 41],
    submental: [0, -92, 0.76, 35],
    neckPad: [0, -130, 1.94, 58],
  }[pad];
  if (pad in jawPads) {
    const level = h + (pad === 'submental' ? 17 * a * a : pad === 'neckPad' ? 11 * a : 0);
    return Math.max(0, 1 - ((a - center) / span) ** 2 - ((y - level) / rise) ** 2) ** 1.6;
  }
  return Math.max(0, 1 - ((a - center) / span) ** 2 - ((y - h - 10 * (a - center)) / rise) ** 2) ** 1.6;
}

interface Vertex {
  id: number;
  x: number;
  y: number;
  side: number;
  r: number;
}
export function registration(mean: Float32Array, skin: Skin, lock: number[], shift = 0) {
  const vertices: Vertex[] = [];
  const fixed = new Set(lock);
  for (let i = skin.offset; i < skin.end; i += 3) {
    const a = Math.atan2(Math.abs(mean[i]), mean[i + 2] - 26);
    const x = u(a),
      y = v(mean[i + 1] - shift),
      id = (i - skin.offset) / 3;
    if (x < 0 || x >= W - 1 || y < 0 || y >= H - 1 || fixed.has(id)) continue;
    vertices.push({ id, x, y, side: mean[i] > 0 ? 1 : -1, r: Math.hypot(mean[i], mean[i + 2] - 26) });
  }
  // Exclude the inside of the mouth using the outer envelope on each
  // ray. Use the shared material coordinates on all identities.
  const envelope = new Float32Array(N);
  for (const { x, y, r } of vertices) {
    const i = Math.round(y) * W + Math.round(x);
    envelope[i] = Math.max(envelope[i], r);
  }
  return vertices.filter((p) => p.r >= envelope[Math.round(p.y) * W + Math.round(p.x)] - 5);
}

function fit(verts: Vertex[], base: Float32Array, side: number, shift: number) {
  const ids = verts.filter((p) => p.side === side);
  const rest = new Float32Array(3 * N);
  const directions = new Float32Array(3 * N);
  const area = new Float32Array(N);
  // Fit a smooth envelope to this identity in the common material grid.
  // Use displacement from the radial chart, keeping cells ordered below
  // the jaw even when the actual skin turns sharply under the chin.
  const radius = new Float64Array(N),
    mass = new Float64Array(N);
  for (const { id, x, y } of ids) {
    const r = Math.hypot(base[3 * id], base[3 * id + 2] - 26);
    for (let i = Math.max(0, Math.floor(y) - 3); i <= Math.min(H - 1, Math.ceil(y) + 3); i++)
      for (let j = Math.max(0, Math.floor(x) - 3); j <= Math.min(W - 1, Math.ceil(x) + 3); j++) {
        const weight = Math.exp(-0.54 * ((y - i) ** 2 + (x - j) ** 2));
        radius[i * W + j] += weight * r;
        mass[i * W + j] += weight;
      }
  }
  for (let i = 0; i < N; i++) {
    const a = angle(i % W),
      y = level(Math.floor(i / W)) + shift;
    const r = mass[i] ? radius[i] / mass[i] : 70;
    const dir = new Vector3(
      Math.sin(a),
      shift ? 0.28 * smooth(28, 80, y) : -0.53 * smooth(-48, -93, y),
      Math.cos(a),
    ).normalize();
    dir.toArray(directions, 3 * i);
    rest.set([r * Math.sin(a) * 0.001, y * 0.001, (26 + r * Math.cos(a)) * 0.001], 3 * i);
  }
  for (let i = 0; i < triangles.length; i += 3) {
    const a = triangles[i],
      b = triangles[i + 1],
      c = triangles[i + 2];
    const pt = vector(rest, a);
    const share = vector(rest, b).sub(pt).cross(vector(rest, c).sub(pt)).length() / 6;
    area[a] += share;
    area[b] += share;
    area[c] += share;
  }
  function transfer(motion: Float32Array, out: Float32Array) {
    for (const { id, x, y } of ids) {
      const col = Math.floor(x),
        row = Math.floor(y),
        s = x - col,
        t = y - row;
      const a = angle(x),
        h = level(y);
      const weight =
        smooth(0.2, shift ? 0.36 : 0.49, a) *
        smooth(1.56, shift ? 1.32 : 1.22, a) *
        smooth(10, -5, h) *
        smooth(-95, -82, h);
      for (let d = 0; d < 3; d++) {
        const i = (row * W + col) * 3 + d,
          j = i + 3 * W;
        const val =
          (1 - t) * ((1 - s) * motion[i] + s * motion[i + 3]) + t * ((1 - s) * motion[j] + s * motion[j + 3]);
        out[id * 3 + d] = (d === 0 ? side : 1) * 1000 * val * weight;
      }
    }
  }
  return {
    rest,
    directions,
    area,
    transfer,
    shift,
    pressure: (key: Pad, i: number) => mask(key, angle(i % W), level(Math.floor(i / W)) + shift),
  };
}
type Patch = ReturnType<typeof fit>;
async function run(world: Awaited<ReturnType<typeof createWorld>>, device: GPUDevice, steps: number) {
  for (let i = 0; i < steps; i++) {
    world.step(12);
    await device.queue.onSubmittedWorkDone();
  }
}

// Solve each pressure footprint against a tethered elastic skin. Recover
// the target millilitres on the actual face, after transfer and smoothing.
async function inflate(device: GPUDevice, patches: Patch[], zones: Pad[]) {
  const world = await createWorld({
    device,
    fixedDt: 1 / 240,
    gravity: [0, 0, 0],
    solverIterations: 8,
    preloadPipelines: ['cloth'],
  });
  try {
    const sheets = patches.flatMap(({ rest, directions, area }, side) =>
      zones.map((key) => {
        const sheet = world.addCloth({
          positions: rest,
          triangles,
          pinnedVertices: rim,
          preserveRestCurvature: true,
          selfContact: false,
          collisionMask: 0,
          renderExport: false,
          material: { density: 0.6, triKe: 7, triKa: 12, edgeKe: 0.00008, dampingRate: 24, strainDamping: 0.003 },
        });
        const forces = new Float32Array(rest.length);
        area.forEach((a, i) => {
          const h = level(Math.floor(i / W));
          const support = 1 + 0.8 * smooth(-22, 14, h);
          world.addSpring({
            body: sheet,
            vertexIndex: i,
            target: vector(rest, i).toArray(),
            stiffness: 32000 * a * support,
          });
          vector(directions, i)
            .multiplyScalar(380 * a * patches[side].pressure(key, i))
            .toArray(forces, 3 * i);
        });
        sheet.setExternalForces(forces);
        return { sheet, key, side, rest };
      }),
    );
    await run(world, device, 7);
    return await Promise.all(
      sheets.map(async ({ sheet, key, side, rest }) => ({
        key,
        side,
        delta: (await sheet.readPositions()).map((x, i) => x - rest[i]),
      })),
    );
  } finally {
    world.dispose();
  }
}

function cage({ rest, directions, shift }: Patch, delta?: Float32Array) {
  const positions = new Float32Array(3 * N * (layers + 1));
  for (let i = 0; i < N; i++) {
    const y = level(Math.floor(i / W));
    const p = vector(rest, i);
    const inner = p
      .clone()
      .addScaledVector(
        vector(directions, i),
        shift ? -0.006 - 0.003 * smooth(0, 1, angle(i % W)) : -0.009 - 0.006 * smooth(8, -42, y),
      );
    if (delta) p.add(vector(delta, i));
    for (let k = 0; k <= layers; k++)
      inner
        .clone()
        .lerp(p, k / layers)
        .toArray(positions, (i + k * N) * 3);
  }
  const stiffness = Float32Array.from({ length: tet.length / 4 }, (_, i) => {
    const vertex = tet[4 * i],
      layer = Math.floor(vertex / N),
      y = level(Math.floor((vertex % N) / W));
    return [2, 0.65, 0.52, 1.1][layer] * (1 + smooth(-20, 5, y));
  });
  return { positions, stiffness };
}

type Growth = { side: number; key: Pad; delta: Float32Array };
async function settle(device: GPUDevice, patches: Patch[], growth: Growth[]) {
  const world = await createWorld({
    device,
    fixedDt: 1 / 300,
    solverIterations: 9,
    preloadPipelines: ['tet'],
    contact: { tetInversionGuard: true },
  });
  try {
    const add = (side: number, delta?: Float32Array) => {
      const { positions, stiffness } = cage(patches[side], delta);
      const solid = world.addSoftBody({
        positions,
        tetrahedra,
        pinnedVertices: anchors,
        tetStiffnessScale: stiffness,
        renderExport: false,
        fixInvertedRestTets: true,
        selfContact: false,
        collisionMask: 0,
        material: { density: 930, youngModulus: 1550, poissonRatio: 0.43, dampingRate: 19, strainDamping: 0.003 },
      });
      return async () =>
        (await solid.readPositions()).subarray(3 * layers * N).map((x, i) => x - positions[3 * layers * N + i]);
    };
    const neutral = patches.map((_, side) => add(side));
    const loaded = growth.map(({ side, delta }) => add(side, delta));
    await run(world, device, 10);
    // Subtract native settling so the preset's own fat never sags twice.
    const baseline = await Promise.all(neutral.map((f) => f()));
    return await Promise.all(
      loaded.map(async (read, i) => {
        const { side, key } = growth[i];
        const delta = (await read()).map((x, j) => x - baseline[side][j]);
        return { side, key, delta };
      }),
    );
  } finally {
    world.dispose();
  }
}

export async function tissue(
  device: GPUDevice,
  skin: Skin,
  ids: Vertex[],
  base: Float32Array,
  locked: number[],
  shift = 0,
) {
  const zones: Pad[] = shift ? keys(upperPads) : keys(lowerPads);
  const source = base.subarray(skin.offset, skin.end);
  const patches = [fit(ids, source, 1, shift), fit(ids, source, -1, shift)];
  return solve(device, skin, source, locked, patches, zones);
}

async function solve(
  device: GPUDevice,
  skin: Skin,
  source: Float32Array,
  locked: number[],
  patches: Patch[],
  zones: Pad[],
) {
  function transfer(data: Growth[], key: Pad) {
    const d = new Float32Array(skin.end);
    const local = d.subarray(skin.offset);
    for (const pad of data) if (pad.key === key) patches[pad.side].transfer(pad.delta, local);
    smoothDelta(local, skin.tri, 4);
    for (const i of locked) local.fill(0, 3 * i, 3 * i + 3);
    return d;
  }
  const fields = {} as Pick<Fields, Pad | `${Pad}Fall`>;
  const growth = await inflate(device, patches, zones);
  for (const key of zones) {
    const field = transfer(growth, key);
    let scale = 1;
    for (let trial = 0; trial < 4; trial++) {
      const moved = source.map((x, i) => x + field[i + skin.offset] * scale);
      const ml = tissueMl(skin, source, moved) / 2;
      // No usable outward motion would silently bake a missing fat control.
      if (!(ml > 0.01)) throw Error('Invalid NeDO ' + key + ' response (' + ml + ' ml)');
      scale *= targets[key] / ml;
    }
    for (const pad of growth) if (pad.key === key) pad.delta = pad.delta.map((v) => scale * v);
    fields[key] = field.map((v) => (v * scale) / targets[key]);
  }
  // Muscle pressure stays attached to the jaw. Only the fat settles.
  const fall = await settle(
    device,
    patches,
    growth.filter((p) => p.key !== 'masseter'),
  );
  for (const key of zones) {
    fields[(key + 'Fall') as `${Pad}Fall`] = transfer(fall, key).map((v) => v / targets[key]);
  }
  return fields;
}

// The skin turns almost horizontal between chin and throat. Unroll this
// turn by adding a radial term to height. A single continuous patch spans
// both sides so gravity cannot split the middle of the under-chin pad.
export async function jawTissue(
  device: GPUDevice,
  skin: Skin,
  mean: Float32Array,
  base: Float32Array,
  locked: number[],
) {
  const source = base.subarray(skin.offset, skin.end);
  const half = 1.85,
    low = -186,
    span = 198;
  const locations: Vertex[] = [];
  const radius = new Float64Array(N),
    weight = new Float64Array(N);
  const reference = (i: number) => low + (span * Math.floor(i / W)) / (H - 1);
  const azimuth = (i: number) => half * ((2 * (i % W)) / (W - 1) - 1);
  for (let j = skin.offset; j < skin.end; j += 3) {
    const r = Math.hypot(mean[j], mean[j + 2]);
    const u = (Math.atan2(mean[j], mean[j + 2]) / half + 1) * 0.5 * (W - 1);
    const v = ((mean[j + 1] + 0.65 * (r - 65) - low) * (H - 1)) / span;
    if (u < 0 || u >= W - 1 || v < 0 || v >= H - 1 || r < 31) continue;
    const id = (j - skin.offset) / 3;
    locations.push({ id, x: u, y: v, r, side: 1 });
    const rad = Math.hypot(base[j], base[j + 2]);
    for (let row = Math.max(0, Math.floor(v) - 2); row <= Math.min(H - 1, Math.ceil(v) + 2); row++)
      for (let col = Math.max(0, Math.floor(u) - 2); col <= Math.min(W - 1, Math.ceil(u) + 2); col++) {
        const mass = Math.exp(-0.63 * ((u - col) ** 2 + (v - row) ** 2));
        const i = row * W + col;
        radius[i] += rad * mass;
        weight[i] += mass;
      }
  }
  const rest = new Float32Array(3 * N),
    directions = new Float32Array(3 * N),
    area = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    const a = azimuth(i),
      t = reference(i);
    const r = weight[i] ? radius[i] / weight[i] : 55;
    rest.set([r * Math.sin(a) * 0.001, (t - 0.65 * (r - 65)) * 0.001, r * Math.cos(a) * 0.001], i * 3);
    const turn = smooth(-138, -96, t) * smooth(-42, -87, t) * smooth(1.36, 0.35, Math.abs(a));
    new Vector3(Math.sin(a), -0.14 - 1.13 * turn, Math.cos(a)).normalize().toArray(directions, i * 3);
  }
  for (let i = 0; i < triangles.length; i += 3) {
    const a = triangles[i],
      b = triangles[i + 1],
      c = triangles[i + 2],
      o = vector(rest, a);
    const share = vector(rest, b).sub(o).cross(vector(rest, c).sub(o)).length() / 6;
    area[a] += share;
    area[b] += share;
    area[c] += share;
  }
  function transfer(motion: Float32Array, out: Float32Array) {
    for (const { id, x, y, r } of locations) {
      const col = Math.floor(x),
        row = Math.floor(y),
        s = x - col,
        t = y - row;
      const h = low + (span * y) / (H - 1);
      const a = Math.abs(half * ((2 * x) / (W - 1) - 1));
      const surface = smooth(-176, -147, h) * smooth(7, -13, h) * smooth(1.84, 1.44, a);
      // Keep the oral cavity and the inside of the nose anchored.
      const cover = smooth(-51, -83, h) + (1 - smooth(-51, -83, h)) * smooth(0.43, 0.85, a) * smooth(41, 62, r);
      for (let k = 0; k < 3; k++) {
        const i = 3 * (row * W + col) + k,
          j = i + W * 3;
        const delta =
          (1 - t) * ((1 - s) * motion[i] + s * motion[i + 3]) + t * ((1 - s) * motion[j] + s * motion[j + 3]);
        out[3 * id + k] = 1000 * delta * surface * cover;
      }
    }
  }
  const pressure = (key: Pad, i: number) => mask(key, Math.abs(azimuth(i)), reference(i));
  return solve(
    device,
    skin,
    source,
    locked,
    [{ rest, directions, area, shift: 0, transfer, pressure }],
    keys(jawPads),
  );
}
