import { createWorld } from 'nedo-web-sim';
import { Vector3 } from 'three';
import { addCell, smooth, smoothDelta, vector, type Body } from './geometry';
import { fitAtlas, muscles, type Atlas } from './atlas';

const pitch = 0.01;
const corners = Array.from({ length: 8 }, (_, i) => new Vector3(i & 1, (i >> 1) & 1, i >> 2));
const cellIndex = (i: number, j: number, k: number) => i + 128 * j + 16384 * k;

// Rasterize the closed surface into columns and pair successive intersections.
// Each muscle gets its own pass. Touching heads need not share vertices.
function fill(origin: Vector3, draw: (emit: (a: Vector3, b: Vector3, c: Vector3) => void) => void) {
  const columns = new Map<number, number[]>();
  const grid = (p: Vector3) => p.clone().sub(origin).divideScalar(pitch).addScalar(-0.5);
  draw((p, q, r) => {
    const a = grid(p),
      b = grid(q),
      c = grid(r);
    const x0 = Math.max(0, Math.ceil(Math.min(a.x, b.x, c.x)));
    const x1 = Math.min(126, Math.floor(Math.max(a.x, b.x, c.x)));
    const y0 = Math.max(0, Math.ceil(Math.min(a.y, b.y, c.y)));
    const y1 = Math.min(126, Math.floor(Math.max(a.y, b.y, c.y)));
    b.sub(a);
    c.sub(a);
    const d = b.x * c.y - b.y * c.x;
    if (!d) return;
    for (let y = y0; y <= y1; y++)
      for (let x = x0; x <= x1; x++) {
        const u = ((x - a.x) * c.y - (y - a.y) * c.x) / d;
        const v = ((y - a.y) * b.x - (x - a.x) * b.y) / d;
        if (u < 0 || v < 0 || u + v > 1) continue;
        const id = cellIndex(x, y, 0);
        if (!columns.has(id)) columns.set(id, []);
        columns.get(id)!.push(a.z + b.z * u + c.z * v);
      }
  });
  const inside = new Set<number>();
  for (const [id, depths] of columns) {
    depths.sort((a, b) => a - b);
    for (let k = 1; k < depths.length; k += 2) {
      for (let z = Math.max(0, Math.ceil(depths[k - 1])); z < depths[k] && z < 127; z++) inside.add(id + z * 16384);
    }
  }
  return inside;
}

function lattice(body: Body, atlas: Atlas) {
  const { upper, lower, surfaces } = fitAtlas(body, atlas);
  const origin = upper.start.clone().add(new Vector3(-0.59, -0.605, -0.225));
  const { skinTri, basePositions } = body;
  const layer = new Map<number, string>();
  for (const s of surfaces) for (const id of fill(origin, s.draw)) layer.set(id, s.id);
  const skin = fill(origin, (emit) => {
    for (let i = 0; i < skinTri.length; i += 3) {
      emit(
        vector(basePositions, skinTri[i]),
        vector(basePositions, skinTri[i + 1]),
        vector(basePositions, skinTri[i + 2]),
      );
    }
  });
  const nodes = new Map<number, number>();
  const tet: number[] = [],
    xyz: number[] = [],
    pins: number[] = [];
  const cells: { ids: number[]; group: string; axis: Vector3; strength: number; cover: number }[] = [];
  function location(id: number) {
    return new Vector3(id & 127, (id >> 7) & 127, id >> 14).multiplyScalar(pitch).add(origin);
  }
  function coords(p: Vector3) {
    const u = upper.along(p),
      v = lower.along(p);
    const isFore = u > 0.91 && v > 0;
    const frame = isFore ? lower : upper;
    const radius = frame.radial(p).length();
    const t = isFore ? v : u;
    return { frame, radius, isFore, t };
  }
  const node = (key: number) => {
    const known = nodes.get(key);
    if (known !== undefined) return known;
    const i = nodes.size,
      p = location(key);
    nodes.set(key, i);
    xyz.push(p.x, p.y, p.z);
    const { t, radius, isFore } = coords(p);
    // Hold the central shaft, joint heads, chest and wrist during tissue edits.
    if (
      p.x > upper.start.x + 0.074 ||
      p.y > upper.start.y + 0.105 ||
      (radius < 0.013 && t >= 0) ||
      p.distanceTo(upper.start) < 0.026 ||
      p.distanceTo(lower.start) < 0.022 ||
      (isFore && t > 0.91)
    )
      pins.push(i);
    return i;
  };
  for (const id of skin) {
    const p = location(id).addScalar(pitch * 0.5);
    if (p.x > upper.start.x + 0.084 || p.y > upper.start.y + 0.11) continue;
    const { frame, radius, isFore, t } = coords(p);
    if (radius > (isFore ? 0.075 : 0.105) || t < -0.44 || t > 1.13 || (isFore && t > 0.96)) continue;
    const ids = corners.map((c) => node(id + cellIndex(c.x, c.y, c.z)));
    addCell(tet, ids);
    const group = layer.get(id) ?? '';
    const strength =
      group === 'deltoid'
        ? 1
        : isFore
          ? smooth(-0.1, 0.2, t) * smooth(0.87, 0.49, t)
          : smooth(0.06, 0.32, t) * smooth(1, 0.75, t);
    const outside = [1, 128, 16384].some((d) => !skin.has(id + d) || !skin.has(id - d));
    const cover = outside
      ? (isFore ? 0.6 : 1) *
        smooth(0.02, 0.27, t) *
        smooth(0.97, 0.72, t) *
        smooth(upper.start.x, upper.start.x - 0.055, p.x)
      : 0;
    cells.push({ ids, group, axis: frame.axis, strength, cover });
  }
  // Average the surrounding lattice displacements. Mirror the field in space,
  // sampling each side at its own skin positions.
  const samples: { i: number; side: number; weights: [number, number][] }[] = [];
  body.regions.forEach((region, i) => {
    if (region !== 3 && region !== 4 && region !== 0) return;
    const p = vector(basePositions, i);
    const side = p.x < 0 ? 1 : -1;
    p.x *= side;
    // A broad ribcage can enter the arm's bounding cylinder. Let the
    // deltoid reach the clavicle, but taper off at the flank below the armpit.
    const shoulder = smooth(upper.start.y - 0.16, upper.start.y - 0.06, p.y);
    const arm = smooth(upper.start.x, upper.start.x - 0.055, p.x);
    const amount = smooth(upper.start.x + 0.08, upper.start.x + 0.015, p.x) * Math.max(shoulder, arm);
    if (amount <= 0) return;
    const q = p.sub(origin).divideScalar(pitch);
    const weights: [number, number][] = [];
    let total = 0;
    for (let a = Math.floor(q.x) - 1; a <= q.x + 2; a++)
      for (let b = Math.floor(q.y) - 1; b <= q.y + 2; b++)
        for (let c = Math.floor(q.z) - 1; c <= q.z + 2; c++) {
          if (a < 0 || b < 0 || c < 0 || a > 127 || b > 127 || c > 127) continue;
          const j = nodes.get(cellIndex(a, b, c));
          if (j === undefined) continue;
          const w = Math.exp(-0.72 * ((q.x - a) ** 2 + (q.y - b) ** 2 + (q.z - c) ** 2));
          weights.push([j, w]);
          total += w;
        }
    if (total > 0)
      samples.push({ i, side, weights: weights.map(([j, w]) => [j, (w * amount) / Math.max(total, 0.8)]) });
  });
  return {
    positions: Float32Array.from(xyz),
    tetrahedra: Uint32Array.from(tet),
    pinnedVertices: pins,
    cells,
    samples,
  };
}

export async function armFields(device: GPUDevice, body: Body, atlas: Atlas) {
  const { cells, samples, ...grid } = lattice(body, atlas);
  const world = await createWorld({
    device,
    gravity: [0, 0, 0],
    fixedDt: 1 / 220,
    solverIterations: 8,
    contact: { tetInversionGuard: true, refreshMode: 'substep' },
    preloadPipelines: ['tet'],
  });
  const output: Record<string, Float32Array> = {};
  try {
    const solid = world.addSoftBody({
      ...grid,
      fixInvertedRestTets: true,
      renderExport: false,
      selfContact: false,
      material: { density: 1000, youngModulus: 9600, poissonRatio: 0.32, dampingRate: 21, strainDamping: 0.004 },
    });
    for (const group of [...muscles, 'cover']) {
      const forces = new Float32Array(grid.positions.length);
      let active = 0;
      for (const cell of cells) {
        if (group === 'cover' ? !cell.cover : cell.group !== group) continue;
        // Equal and opposite loads on the cell faces perpendicular to the
        // shaft. Internal faces cancel; the whole connected region yields.
        active++;
        const load = (pitch ** 2 * (group === 'cover' ? 5200 * cell.cover : 5600 * cell.strength)) / 4;
        cell.ids.forEach((j, k) => {
          const g = corners[k].clone().multiplyScalar(2).addScalar(-1);
          g.addScaledVector(cell.axis, -g.dot(cell.axis)).multiplyScalar(load);
          for (let a = 0; a < 3; a++) forces[3 * j + a] += g.getComponent(a);
        });
      }
      solid.reset();
      solid.setExternalForces(forces);
      for (let i = 0; i < 10; i++) {
        world.step(12);
        await device.queue.onSubmittedWorkDone();
      }
      const moved = (await solid.readPositions()).map((v, i) => v - grid.positions[i]);
      const delta = new Float32Array(body.basePositions.length);
      for (const { i, side, weights } of samples) {
        for (const [j, w] of weights)
          for (let c = 0; c < 3; c++) delta[3 * i + c] += w * moved[3 * j + c] * (c === 0 ? side : 1);
      }
      smoothDelta(delta, body.skinTri, 3);
      const max = delta.reduce((m, _, i) => (i % 3 ? m : Math.max(m, vector(delta, i / 3).length())), 0);
      console.log(group, active, 'cells, peak mm', (1000 * max).toFixed(2));
      output[group] = delta;
    }
    return output;
  } finally {
    world.dispose();
  }
}
