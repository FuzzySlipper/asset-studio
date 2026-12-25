/// <reference types="@webgpu/types" />
/** Runs one prepared garment stack through NeDO on WebGPU. */
import { createWorld, type World } from 'nedo-web-sim';
import type { Points, Triangles } from './geometry';
import type { Spare } from './loose';

export const SOLVER = 'nedo-web-sim 0.7.0';

export interface ClothMaterialSpec {
  density: number;
  stretch: number;
  area: number;
  bend: number;
  bodyFriction: number;
  clothFriction: number;
}

export interface ClothSpring {
  vertex: number;
  stiffness: number;
}

export interface ClothFold {
  /** Shared edge, then the vertex opposite it on each side. */
  edge: [number, number];
  opposite: [number, number];
  angle: number;
  stiffness: number;
}

export interface ClothTack {
  vertex: number;
  /** The other end sits this far along an edge. */
  edge: [number, number];
  ratio: number;
  stiffness: number;
}

export interface ClothProblem {
  /** Shape the garments were cut to, before spare cloth. */
  rest: Points;
  start: Points;
  tris: Triangles;
  pinned: Uint8Array;
  springs: ClothSpring[];
  folds: ClothFold[];
  tacks: ClothTack[];
  spare: Spare | null;
  /** Cut from flat cloth, so wrinkles in the rest shape are not held. */
  flat: boolean;
  body: { points: Points; tris: Triangles };
  /** Outer faces of the plates that some garment is worn over. */
  plates: { points: Points; tris: Triangles } | null;
  material: ClothMaterialSpec;
  steps: number;
  /** Steps over which the spare cloth is let out. */
  ramp: number;
  /** Steps per simulated second. */
  rate: number;
  iterations: number;
  damping: number;
  strainDamping: number;
  contactRadius: number;
  queryRadius: number;
  filterRings: number;
}

export interface SolveContext {
  /** Leave out to run the slow reference solver on the CPU, which cannot collide with a body. */
  device?: GPUDevice;
  onProgress?: (fraction: number) => void;
}

/** nedo-web-sim has no public call that changes a cloth's rest shape, so this reaches into the
 * version pinned in package.json. `openRestShape` fails loudly if an upgrade moves these fields. */
interface RestInternals {
  bodies: {
    clothTopo: {
      numFaces: number;
      numHinges: number;
      dmInv: Float32Array;
      faceArea: Float32Array;
      hinges: Uint32Array;
      hingeRestLength: Float32Array;
      hingeRestAngle: Float32Array;
    };
  }[];
  gpu: { res: { clothDmInv: GPUBuffer; clothMat: GPUBuffer } | null } | null;
  cpuState: { dmInv: Float32Array; faceArea: Float32Array } | null;
}

function openRestShape(world: World) {
  const inner = world as unknown as RestInternals;
  const topo = inner.bodies?.[0]?.clothTopo;
  if (!topo?.dmInv || !topo.faceArea || !topo.hingeRestLength || !topo.hingeRestAngle || !('gpu' in inner)) {
    throw new Error('This nedo-web-sim version stores cloth differently. Update cloth/solver.ts before upgrading it.');
  }
  return { inner, topo };
}

const hingeKey = (a: number, b: number, n: number) => (a < b ? a * n + b : b * n + a);

/** Give sewn folds and pleats their own rest angle and stiffness. */
function setFolds(world: World, problem: ClothProblem): void {
  const { topo } = openRestShape(world);
  if (problem.flat) topo.hingeRestAngle.fill(0);
  const n = problem.rest.length / 3;
  const at = new Map<number, number>();
  for (let h = 0; h < topo.numHinges; h++) at.set(hingeKey(topo.hinges[h * 4 + 2], topo.hinges[h * 4 + 3], n), h);
  for (const fold of problem.folds) {
    const h = at.get(hingeKey(fold.edge[0], fold.edge[1], n));
    if (h === undefined) continue;
    const [o0, o1, s0] = topo.hinges.subarray(h * 4, h * 4 + 3);
    if (!fold.opposite.includes(o0) || !fold.opposite.includes(o1)) continue;
    // The signed angle flips with the direction of the edge and with the order of the sides.
    const flip = (s0 === fold.edge[0]) !== (o0 === fold.opposite[0]);
    topo.hingeRestAngle[h] = flip ? -fold.angle : fold.angle;
    topo.hingeRestLength[h] *= 1 + fold.stiffness / problem.material.bend;
  }
}

/** Let out the spare cloth: 0 is the pattern's own size, 1 is the full cut. */
function setSpare(world: World, spare: Spare, amount: number, material: Float32Array, device?: GPUDevice): void {
  const { inner, topo } = openRestShape(world);
  const { edges, along, around } = spare;
  for (let f = 0; f < topo.numFaces; f++) {
    const u = 1 + (along[f] - 1) * amount, v = 1 + (around[f] - 1) * amount;
    const a = edges[f * 4] * u, c = edges[f * 4 + 1] * v, b = edges[f * 4 + 2] * u, d = edges[f * 4 + 3] * v;
    const det = a * d - b * c;
    topo.dmInv[f * 4] = d / det;
    topo.dmInv[f * 4 + 1] = -b / det;
    topo.dmInv[f * 4 + 2] = -c / det;
    topo.dmInv[f * 4 + 3] = a / det;
    topo.faceArea[f] = 0.5 * Math.abs(det);
    material[f * 4] = topo.faceArea[f];
  }
  if (device && inner.gpu?.res) {
    device.queue.writeBuffer(inner.gpu.res.clothDmInv, 0, topo.dmInv as BufferSource);
    device.queue.writeBuffer(inner.gpu.res.clothMat, 0, material as BufferSource);
  } else if (inner.cpuState) {
    inner.cpuState.dmInv.set(topo.dmInv);
    inner.cpuState.faceArea.set(topo.faceArea);
  }
}

export async function solveCloth(problem: ClothProblem, { device, onProgress }: SolveContext = {}) {
  const { material: m, steps, ramp, spare } = problem;
  const verts = problem.rest.length / 3;
  const world = await createWorld({
    ...(device ? { device, precision: device.features.has('shader-f16') ? 'f16' : 'fp32' } : { backend: 'cpu-ref' }),
    fixedDt: 1 / problem.rate,
    solverIterations: problem.iterations,
    contact: {
      refreshMode: 'dat-exact',
      filterRings: problem.filterRings,
      queryRadius: problem.queryRadius,
      clothContactRadius: problem.contactRadius,
      clothContactStiffness: 2200,
      bodyContactRadius: 0.004,
      bodyContactStiffness: 2500,
      // Pairs are dropped while a full buffer grows, so start with room to spare.
      vtPairCapacity: 65536 + 12 * verts,
      eePairCapacity: 131072 + 26 * verts,
    },
  });
  try {
    if (problem.body.tris.length) {
      world.addCollider({ type: 'trimesh', positions: problem.body.points, indices: problem.body.tris, friction: m.bodyFriction });
    }
    if (problem.plates?.tris.length) {
      world.addCollider({ type: 'trimesh', positions: problem.plates.points, indices: problem.plates.tris, friction: m.bodyFriction, maxQueryDist: 0.02 });
    }
    const pins = Uint32Array.from(problem.pinned.keys()).filter((i) => problem.pinned[i]);
    const cloth = world.addCloth({
      positions: problem.rest,
      triangles: problem.tris,
      initialPositions: problem.start,
      pinnedVertices: pins,
      material: {
        density: m.density,
        triKe: m.stretch,
        triKa: m.area,
        edgeKe: m.bend,
        friction: m.bodyFriction,
        clothFriction: m.clothFriction,
        dampingRate: problem.damping,
        strainDamping: problem.strainDamping,
      },
    });
    for (const { vertex, stiffness } of problem.springs) {
      const target = Array.from(problem.rest.subarray(vertex * 3, vertex * 3 + 3)) as [number, number, number];
      world.addSpring({ body: cloth, vertexIndex: vertex, target, stiffness, maxForce: 4 });
    }
    for (const t of problem.tacks) {
      world.addStitch({ bodyA: cloth, vertexA: t.vertex, bodyB: cloth, edgeVertexB0: t.edge[0], edgeVertexB1: t.edge[1], ratio: t.ratio, stiffness: t.stiffness });
    }
    setFolds(world, problem);

    const faces = problem.tris.length / 3;
    const bulk = m.area + m.stretch;
    const faceMaterial = new Float32Array(faces * 4);
    for (let f = 0; f < faces; f++) {
      faceMaterial[f * 4 + 1] = m.stretch;
      faceMaterial[f * 4 + 2] = bulk;
      faceMaterial[f * 4 + 3] = (bulk * (1e-10 - 1) - m.stretch) / 2e-10;
    }
    if (spare) setSpare(world, spare, 0, faceMaterial);

    const started = performance.now();
    for (let done = 0; done < steps; ) {
      const letting = spare && done < ramp;
      const n = Math.min(letting ? 6 : 16, steps - done);
      if (letting && done > 0) {
        const k = Math.min(1, (done + n) / ramp);
        setSpare(world, spare, k * k * (3 - 2 * k), faceMaterial, device);
      }
      world.step(n);
      done += n;
      await device?.queue.onSubmittedWorkDone();
      onProgress?.(done / steps);
    }
    const points = Float32Array.from(await cloth.readPositions());
    if (!points.every(Number.isFinite)) throw new Error('The cloth solve became unstable. The previous garment shapes were kept.');
    const seconds = (performance.now() - started) / 1000;
    const { contactOverflowCount } = await world.readDiagnostics();
    return { points, seconds, droppedContacts: contactOverflowCount };
  } finally {
    world.dispose();
  }
}

/** Open the best WebGPU adapter with room for a full outfit. Returns null when there is none. */
export async function openClothDevice(gpu: GPU | undefined = globalThis.navigator?.gpu): Promise<{ device: GPUDevice; name: string } | null> {
  const adapter = await gpu?.requestAdapter({ powerPreference: 'high-performance' });
  // A software adapter would take many minutes. Let the caller choose another host.
  if (!adapter || adapter.info?.isFallbackAdapter || /llvmpipe|swiftshader/i.test(`${adapter.info?.device} ${adapter.info?.description}`)) return null;
  const { maxStorageBufferBindingSize, maxBufferSize } = adapter.limits;
  const device = await adapter.requestDevice({
    requiredFeatures: adapter.features.has('shader-f16') ? ['shader-f16'] : [],
    requiredLimits: { maxStorageBufferBindingSize, maxBufferSize },
  });
  const { vendor, architecture, device: model, description } = adapter.info;
  return { device, name: [vendor, model || description || architecture].filter(Boolean).join(' ') };
}
