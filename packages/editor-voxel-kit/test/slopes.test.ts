import { describe, expect, it } from 'vitest';
import { VoxelGrid, type Size3 } from '../src/grid.js';
import {
  CUBE,
  allShapes,
  bakeModel,
  canonicalSlopeInput,
  carveReliefWithShapes,
  cutNormal,
  entryOf,
  isCube,
  isInner,
  meshFaces,
  modelGlb,
  modelOfBody,
  modelScene,
  parseSlopeSpec,
  putMark,
  readKitDocument,
  readModel,
  resolveSlopes,
  shapeCutAt,
  shapeFaces,
  shapeHalf,
  shapeName,
  shapeOutward,
  shapeToward,
  shapesNamed,
  type SurfaceSetSpec,
  type VoxelModelSpec,
  type VoxelShape,
} from '../src/index.js';
import { Reliefs, cubeRelief } from '../src/relief.js';

const SET: SurfaceSetSpec = {
  type: 'surface_set',
  id: 'set',
  surfaces: {
    oak: { color: '#9c6e44', roughness: 0.8 },
    terracotta: { color: '#b45a3c', roughness: 0.9 },
    stone: { color: '#777b82', roughness: 0.95 },
  },
} as SurfaceSetSpec;

function readGlbJson(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  expect(view.getUint32(0, true)).toBe(0x46546c67);
  const jsonLen = view.getUint32(12, true);
  return JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + jsonLen)));
}

/**
 * Checks that a triangle mesh is closed/watertight and consistently oriented:
 * every directed quantized edge (a -> b) must be cancelled by its opposite (b -> a).
 */
function assertClosedManifold(positions: Float32Array, indices: Uint32Array, label: string, quantize = 10000, splitAxisAligned = false): void {
  const coords = (vi: number): [number, number, number] => [
    Math.round(positions[vi * 3] * quantize),
    Math.round(positions[vi * 3 + 1] * quantize),
    Math.round(positions[vi * 3 + 2] * quantize),
  ];
  const edgeCounts = new Map<string, number>();
  const addEdge = (a: [number, number, number], b: [number, number, number]) => {
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const dz = b[2] - a[2];
    const nz = (dx !== 0 ? 1 : 0) + (dy !== 0 ? 1 : 0) + (dz !== 0 ? 1 : 0);
    if (splitAxisAligned && nz === 1) {
      const steps = Math.abs(dx + dy + dz);
      const sx = Math.sign(dx);
      const sy = Math.sign(dy);
      const sz = Math.sign(dz);
      for (let s = 0; s < steps; s += 1) {
        const p0 = `${a[0] + s * sx},${a[1] + s * sy},${a[2] + s * sz}`;
        const p1 = `${a[0] + (s + 1) * sx},${a[1] + (s + 1) * sy},${a[2] + (s + 1) * sz}`;
        const ek = `${p0}->${p1}`;
        edgeCounts.set(ek, (edgeCounts.get(ek) ?? 0) + 1);
      }
      return;
    }
    const ek = `${a[0]},${a[1]},${a[2]}->${b[0]},${b[1]},${b[2]}`;
    edgeCounts.set(ek, (edgeCounts.get(ek) ?? 0) + 1);
  };
  for (let i = 0; i < indices.length; i += 3) {
    const pts = [coords(indices[i]), coords(indices[i + 1]), coords(indices[i + 2])];
    const ks = pts.map((p) => p.join(','));
    if (ks[0] === ks[1] || ks[1] === ks[2] || ks[2] === ks[0]) continue;
    for (let k = 0; k < 3; k += 1) {
      addEdge(pts[k], pts[(k + 1) % 3]);
    }
  }
  const unmatched: string[] = [];
  for (const [ek, count] of edgeCounts.entries()) {
    const [a, b] = ek.split('->');
    const rev = `${b}->${a}`;
    if (edgeCounts.get(rev) !== count) {
      unmatched.push(`${ek} (${count} vs ${edgeCounts.get(rev) ?? 0})`);
    }
  }
  expect(unmatched, `${label}: open or inconsistently wound edges`).toEqual([]);
}

/** Checks that every triangle's geometric normal matches its stored vertex normals (positive dot product). */
function assertNormalsMatchWinding(positions: Float32Array, normals: Float32Array, indices: Uint32Array, label: string): void {
  for (let i = 0; i < indices.length; i += 3) {
    const [i0, i1, i2] = [indices[i], indices[i + 1], indices[i + 2]];
    const ax = positions[i1 * 3] - positions[i0 * 3];
    const ay = positions[i1 * 3 + 1] - positions[i0 * 3 + 1];
    const az = positions[i1 * 3 + 2] - positions[i0 * 3 + 2];
    const bx = positions[i2 * 3] - positions[i0 * 3];
    const by = positions[i2 * 3 + 1] - positions[i0 * 3 + 1];
    const bz = positions[i2 * 3 + 2] - positions[i0 * 3 + 2];
    const gx = ay * bz - az * by;
    const gy = az * bx - ax * bz;
    const gz = ax * by - ay * bx;
    const len = Math.hypot(gx, gy, gz);
    if (len < 1e-8) continue;
    for (const vi of [i0, i1, i2]) {
      const dot = gx * normals[vi * 3] + gy * normals[vi * 3 + 1] + gz * normals[vi * 3 + 2];
      expect(dot, `${label}: vertex ${vi} normal disagrees with triangle winding`).toBeGreaterThan(0);
    }
  }
}

describe('voxel slopes geometry', () => {
  it('round-trips all 28 shapes through faces and names', () => {
    const shapes = allShapes();
    expect(shapes).toHaveLength(28);
    const seen = new Set<string>();
    for (const shape of shapes) {
      expect(isCube(shape)).toBe(false);
      const faces = shapeFaces(shape);
      const back = shapeToward(faces, isInner(shape));
      expect(back).toBe(shape);
      const name = shapeName(shape);
      expect(seen.has(name)).toBe(false);
      seen.add(name);
      const parsed = shapesNamed(name);
      expect(parsed).toEqual({ shapes: [shape], exact: true });
    }
  });

  it('subdivides every shape cleanly into 8 half-cells matching the solid predicate', () => {
    const holds = (shape: VoxelShape, at: [number, number, number]): boolean => {
      if (isCube(shape)) return true;
      const faces = shapeFaces(shape);
      let out = 0;
      for (let axis = 0; axis < 3; axis += 1) {
        if (faces[axis] === 0) continue;
        out += faces[axis] === 1 ? at[axis] : 1 - at[axis];
      }
      return out <= shapeCutAt(shape);
    };
    const samples: [number, number, number][] = [
      [0.1, 0.2, 0.3],
      [0.9, 0.7, 0.8],
      [0.5, 0.15, 0.25],
      [0.6, 0.9, 0.2],
    ];
    for (const shape of allShapes()) {
      for (let part = 0; part < 8; part += 1) {
        const corner = [part & 1, (part >> 1) & 1, (part >> 2) & 1];
        const half = shapeHalf(shape, part);
        for (const at of samples) {
          const whole: [number, number, number] = [
            (at[0] + corner[0]) / 2,
            (at[1] + corner[1]) / 2,
            (at[2] + corner[2]) / 2,
          ];
          const left = half !== null && holds(half, at);
          expect(left).toBe(holds(shape, whole));
        }
      }
    }
  });

  it('parses valid slope specs and rejects invalid ones', () => {
    expect(parseSlopeSpec('top south')).toMatchObject({ exact: true, shapes: [expect.any(Number)] });
    expect(parseSlopeSpec('inner top south east')).toMatchObject({ exact: true, shapes: [expect.any(Number)] });
    expect(parseSlopeSpec('top')?.exact).toBe(false);
    expect(parseSlopeSpec('top')?.shapes.length).toBe(12);
    expect(parseSlopeSpec('sides')?.exact).toBe(false);
    expect(parseSlopeSpec('sides')?.shapes.length).toBe(4);
    expect(parseSlopeSpec(['top north', 'top south'])).toMatchObject({ exact: false });
    expect(parseSlopeSpec(['top north', 'top south'])?.shapes.length).toBe(2);

    for (const bad of ['', '   ', 'bogus', 'top top', 'top under', 'east west', 'inner top', 'inner top south', 'inner']) {
      expect(shapesNamed(bad), `should reject "${bad}"`).toBeNull();
    }
    expect(parseSlopeSpec([])).toBeNull();
    expect(canonicalSlopeInput('  ')).toBeUndefined();
    expect(canonicalSlopeInput('top  north, top  south')).toEqual(['top north', 'top south']);
    expect(canonicalSlopeInput('top south')).toBe('top south');
    expect(canonicalSlopeInput('top top')).toBeNull();
  });
});

describe('voxel slope resolution & model round-trip', () => {
  it('resolves "top south", 3x3 "top", list, "sides", and inner corner L-shape matching upstream', () => {
    const mk = (rows: string[], slope: string | string[]): VoxelModelSpec => ({
      type: 'voxel_model',
      id: 'roof',
      surfaces: 'set',
      size: [rows[0].length, rows.length, 1],
      legend: { w: { surface: 'oak', slope, turn: 1, variant: 3 } },
      layers: [{ rows }],
    });

    const explicit = resolveSlopes(readModel(mk(['www', 'www', 'www'], 'top south')))!;
    for (let i = 0; i < 9; i += 1) {
      expect(shapeFaces(explicit[i])).toEqual([0, 1, 1]);
    }

    const autoTop = resolveSlopes(readModel(mk(['www', 'www', 'www'], 'top')))!;
    expect(Array.from(autoTop, (s) => shapeFaces(s))).toEqual([
      [-1, 1, -1],
      [0, 1, -1],
      [1, 1, -1],
      [-1, 1, 0],
      [0, 0, 0],
      [1, 1, 0],
      [-1, 1, 1],
      [0, 1, 1],
      [1, 1, 1],
    ]);

    // First-match list: north edge takes top north, south edge takes top south, middle stays whole.
    const lid = resolveSlopes(readModel(mk(['www', 'www', 'www'], ['top north', 'top south'])))!;
    expect(shapeFaces(lid[0])).toEqual([0, 1, -1]);
    expect(shapeFaces(lid[4])).toEqual([0, 0, 0]);
    expect(shapeFaces(lid[8])).toEqual([0, 1, 1]);

    // Inner corner in a 3x3 notch: center (1,1) has all 4 cardinal neighbours solid and only (2,2) empty!
    const notch = resolveSlopes(readModel(mk(['www', 'www', 'ww.'], 'top')))!;
    expect(isInner(notch[4])).toBe(true);
    expect(shapeFaces(notch[4])).toEqual([1, 1, 1]);
    // Outer corners at the outer edges of the notch
    expect(isInner(notch[0])).toBe(false);
    expect(isInner(notch[2])).toBe(false);

    // "sides" on a 3x3 block: upright corners on the 4 outer corners, middle/edges whole.
    const pillar = resolveSlopes(readModel(mk(['www', 'www', 'www'], 'sides')))!;
    expect(shapeFaces(pillar[0])).toEqual([-1, 0, -1]);
    expect(shapeFaces(pillar[1])).toEqual([0, 0, 0]);
    expect(shapeFaces(pillar[2])).toEqual([1, 0, -1]);
    expect(shapeFaces(pillar[6])).toEqual([-1, 0, 1]);
    expect(shapeFaces(pillar[8])).toEqual([1, 0, 1]);
  });

  it('round-trips legend slope through readModel, entryOf, modelOfBody, and putMark', () => {
    const spec: VoxelModelSpec = {
      type: 'voxel_model',
      id: 'chest',
      surfaces: 'set',
      cube: 0.0625,
      size: [3, 2, 1],
      legend: {
        a: { surface: 'oak', slope: ['top north', 'top south'] },
        b: { surface: 'terracotta', slope: 'top east', variant: 5 },
      },
      layers: [{ rows: ['aaa', 'bbb'] }],
    };
    const body = readModel(spec);
    expect(body.marks[0].slope).toEqual(['top north', 'top south']);
    expect(body.marks[1].slope).toBe('top east');
    expect(entryOf(body.marks[0])).toEqual({ surface: 'oak', slope: ['top north', 'top south'] });
    expect(entryOf({ surface: 'oak', slope: undefined })).toBe('oak');
    const back = modelOfBody(body, 'set');
    expect(back.legend).toEqual(spec.legend);

    // putMark preserves surrounding JSON and strips slope back to a string when cleared.
    const doc = readKitDocument([{ path: 'chest.json', text: JSON.stringify([SET, spec], null, 2) }]);
    const updated = putMark(doc, doc.models[0], 'a', { surface: 'oak' });
    expect(JSON.parse(updated[0].text)[1].legend.a).toBe('oak');
    expect(JSON.parse(updated[0].text)[1].legend.b).toEqual(spec.legend.b);
  });
});

describe('sloped meshing, relief subdivision, and GLB baking', () => {
  it('produces closed, consistently wound meshes for every single shape and multi-shape model', () => {
    for (const shape of allShapes()) {
      const grid = new VoxelGrid([1, 1, 1]);
      grid.set(0, 0, 0, 1);
      const shapes = new Uint8Array([shape]);
      const mesh = meshFaces(grid, 1, 1, [0, 0, 0], [0, 0, 0], shapes);
      assertClosedManifold(mesh.positions, mesh.indices, `single ${shapeName(shape)}`);
      assertNormalsMatchWinding(mesh.positions, mesh.normals, mesh.indices, `single ${shapeName(shape)}`);
    }

    // Combined multi-cell roof + base + inner corner + outer corner model.
    const spec: VoxelModelSpec = {
      type: 'voxel_model',
      id: 'kennel',
      surfaces: 'set',
      cube: 0.0625,
      size: [4, 4, 2],
      legend: {
        b: 'oak',
        r: { surface: 'terracotta', slope: 'top' },
      },
      layers: [
        { rows: ['bbbb', 'bbbb', 'bbbb', 'bbbb'] },
        { rows: ['rrrr', 'rrr.', 'rr..', 'r...'] },
      ],
    };
    const body = readModel(spec);
    const scene = modelScene(body, SET);
    const mesh = meshFaces(scene.grid, scene.cubeMetres, 1, scene.focus, scene.focus, scene.shapes);
    assertClosedManifold(mesh.positions, mesh.indices, 'kennel');
    assertNormalsMatchWinding(mesh.positions, mesh.normals, mesh.indices, 'kennel');

    // GLB bake static (quantize by 1/cube to absorb LAP=0.002 on uncut quads, and split greedy-merged axis-aligned edges)
    const baked = bakeModel(body, SET, {});
    const allIdx = baked.groups.flatMap((g) => Array.from(g.indices));
    assertClosedManifold(baked.positions, Uint32Array.from(allIdx), 'kennel baked', 1 / body.cube, true);
    assertNormalsMatchWinding(baked.positions, baked.normals, Uint32Array.from(allIdx), 'kennel baked');
  });

  it('subdivides sloped cells without cutting relief on them and preserves closed half-cell meshes', () => {
    const grid = new VoxelGrid([3, 1, 1]);
    grid.set(0, 0, 0, 1);
    grid.set(1, 0, 0, 2);
    grid.set(2, 0, 0, 1);
    const shapes = new Uint8Array([0, shapeToward([0, 1, 1])!, 0]);
    const reliefs = new Reliefs();
    reliefs.add(1, cubeRelief({ picture: ['....', '.##.', '.##.', '....'], border: 0 })!);
    reliefs.add(2, cubeRelief({ picture: ['....', '....', '....', '....'], border: 0 })!);
    const res = carveReliefWithShapes(grid, reliefs, shapes);
    expect(res.shapes).toBeDefined();
    expect(res.shapes!.some((s) => s !== 0)).toBe(true);
    // The sloped cell's top-south octants must be empty (null from shapeHalf).
    expect(res.grid.get(2, 1, 1)).toBe(0);
    expect(res.grid.get(3, 1, 1)).toBe(0);
    // Its uncut bottom-north octants remain whole.
    expect(res.grid.get(2, 0, 0)).toBe(2);
    expect(res.shapes![2 + 6 * (0 + 2 * 0)]).toBe(CUBE);
  });

  it('exports static and rigged GLBs with slopedCubes count and slanted normals', async () => {
    const spec: VoxelModelSpec = {
      type: 'voxel_model',
      id: 'sloped_chest',
      surfaces: 'set',
      cube: 0.0625,
      size: [3, 3, 2],
      legend: {
        b: 'oak',
        l: { surface: 'terracotta', part: 'lid', slope: 'top' },
      },
      layers: [
        { rows: ['bbb', 'bbb', 'bbb'] },
        { rows: ['lll', 'lll', 'lll'] },
      ],
      clips: { idle: { motions: [{ motion: 'bob', part: 'lid' }] } },
    };
    const body = readModel(spec);
    const still = await modelGlb(body, SET, {});
    expect(still.slopedCubes).toBe(8);
    expect(readGlbJson(still.bytes).animations).toBeUndefined();

    const rigged = await modelGlb(body, SET, {}, { rigged: true });
    expect(rigged.slopedCubes).toBe(8);
    expect(readGlbJson(rigged.bytes).animations).toHaveLength(1);

    // Ensure slanted normals (~0.707) exist in baked output.
    const baked = bakeModel(body, SET, {});
    let foundSlanted = false;
    for (let i = 0; i < baked.normals.length; i += 3) {
      if (Math.abs(baked.normals[i + 1] - Math.SQRT1_2) < 0.01) {
        foundSlanted = true;
        break;
      }
    }
    expect(foundSlanted).toBe(true);
    // Ensure cutNormal matches positive upward slope facing south+top.
    expect(cutNormal([4, 5, 3])[1]).toBeCloseTo(Math.SQRT1_2);
  });
});
