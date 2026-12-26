import './node-file-reader';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Matrix4, Vector3, type Mesh, type MeshStandardMaterial, type SkinnedMesh } from 'three';
import { applyNedoDrape, createHuman, exportVdtmProfile, nedoSource, resetNedoDrape, type HumanModel, type HumanParams } from '../src/index';
import { coincident, SurfaceGrid } from '../src/cloth/geometry';
import { clearGuard, heldBy } from '../src/cloth/guards';
import { encodeWords } from '../src/nedo';
import { paintableMeshes } from '../src/paint/figure';
import { initGnmPackFromDir, initMpfbPacksFromDir } from '../src/node';

const worn: Partial<HumanParams> = {
  'frame.height': 1.8, 'outfit.top': 'shirt', 'outfit.bottom': 'trousers', 'outfit.shoes': 'boots', 'outfit.armor': 'none', 'outfit.belt': 'none', 'outfit.cloak': 'none',
  'outfit.sleeveLength': 1,
};
const guards: Partial<HumanParams> = { 'outfit.bracers': 'plated', 'outfit.shoulderGuards': 'plated', 'outfit.kneeGuards': 'plated', 'outfit.shinGuards': 'plated' };
const NAMES = ['bracers', 'knees', 'shins', 'shoulders'].map((n) => `armor.guards.${n}`);
const make = (params: Partial<HumanParams>): HumanModel => createHuman({ params, quality: 'low', textures: false });
const isGuard = (id: string): boolean => id.startsWith('armor.guards.');
const points = (m: Mesh): Float32Array => Float32Array.from(m.geometry.attributes.position.array);

/** Where the points of a mesh are in the current pose, moved by all eight bones a point can have. */
function posed(mesh: Mesh): Float32Array {
  const out = points(mesh), g = mesh.geometry.attributes, { skeleton, bindMatrix } = mesh as SkinnedMesh, p = new Vector3(), q = new Vector3();
  const moves = skeleton.bones.map((bone, b) => new Matrix4().multiplyMatrices(bone.matrixWorld, skeleton.boneInverses[b]).multiply(bindMatrix));
  for (let v = 0; v < out.length / 3; v++) {
    p.fromArray(out, v * 3);
    const sum = new Vector3();
    for (const [ids, shares] of [['skinIndex', 'skinWeight'], ['JOINTS_1', 'WEIGHTS_1']]) if (g[ids]) for (let j = 0; j < 4; j++) {
      const share = g[shares].getComponent(v, j);
      if (share) sum.addScaledVector(q.copy(p).applyMatrix4(moves[g[ids].getComponent(v, j)]), share);
    }
    sum.toArray(out, v * 3);
  }
  return out;
}

/** Rim of a guard that its lining leaves open. The lining runs out on the inside, where nothing shows. */
function openRim(outside: Mesh, lining: Mesh): number {
  const n = outside.geometry.attributes.position.count, id = coincident(Float32Array.from([...points(outside), ...points(lining)]), 1e5);
  const sides = (tris: number[]): Map<string, number> => {
    const out = new Map<string, number>();
    for (let t = 0; t < tris.length; t += 3) for (let k = 0; k < 3; k++) {
      const a = id[tris[t + k]], b = id[tris[t + ((k + 1) % 3)]], key = `${Math.min(a, b)}:${Math.max(a, b)}`;
      out.set(key, (out.get(key) ?? 0) + (a < b ? 1 : -1));
    }
    return out;
  };
  const rim = [...sides([...outside.geometry.index!.array])].filter(([, k]) => k), wall = sides([...lining.geometry.index!.array].map((v) => v + n));
  expect(rim.length).toBeGreaterThan(20);
  return rim.filter(([key, k]) => k + (wall.get(key) ?? 0) !== 0).length;
}

/** The part of a guard more than 12 mm from its rim. Cloth may puff up right beside a guard. */
function middle(guard: Mesh): Uint32Array {
  const p = points(guard), id = coincident(p, 1e5), tris = [...guard.geometry.index!.array], sides = new Map<string, number[]>();
  for (let t = 0; t < tris.length; t += 3) for (let k = 0; k < 3; k++) {
    const a = tris[t + k], b = tris[t + ((k + 1) % 3)], key = `${Math.min(id[a], id[b])}:${Math.max(id[a], id[b])}`;
    sides.set(key, sides.has(key) ? [] : [a, b]);
  }
  const rim = [...new Set([...sides.values()].flat())];
  const far = Array.from({ length: p.length / 3 }, (_, v) => rim.every((r) => Math.hypot(p[v * 3] - p[r * 3], p[v * 3 + 1] - p[r * 3 + 1], p[v * 3 + 2] - p[r * 3 + 2]) > 0.012));
  return Uint32Array.from(Array.from({ length: tris.length / 3 }, (_, t) => tris.slice(t * 3, t * 3 + 3)).filter((t) => t.every((v) => far[v])).flat());
}

/** Share of the cloth and skin under a guard that comes through its outside by more than 2 mm. */
function through(h: HumanModel, guard: Mesh, inner: string[]): number {
  const p = posed(guard), grid = new SurfaceGrid(p, middle(guard), 0.03);
  let near = 0, out = 0;
  for (const id of inner) {
    const q = posed(h.meshes[id]);
    for (let v = 0; v < q.length; v += 3) {
      const hit = grid.query(q[v], q[v + 1], q[v + 2]);
      // A loose sleeve may billow over the end of a guard from outside it.
      if (!hit || hit.distance > 0.02 || hit.distance ** 2 - hit.height ** 2 > 1e-6) continue;
      near++;
      if (hit.distance > 0.002) out++;
    }
  }
  expect(near).toBeGreaterThan(5);
  return out / near;
}

describe('guards', () => {
  beforeAll(async () => {
    await initMpfbPacksFromDir();
    initGnmPackFromDir();
  });
  // Building figures keeps the process busy; let the test runner get a word in.
  afterEach(() => new Promise<void>((done) => void setTimeout(done, 20)));

  it.each(['gnm', 'mpfb'] as const)('fits the %s body and stays outside the clothes as it moves', async (basis) => {
    const h = make({ ...worn, ...guards, 'frame.basis': basis });
    expect(Object.keys(h.meshes).filter(isGuard).sort()).toEqual(NAMES.flatMap((n) => [n, `${n}.lining`]).sort());
    for (const name of NAMES) {
      const g = h.meshes[name].geometry, uv = [...g.attributes.uv.array, ...h.meshes[`${name}.lining`].geometry.attributes.uv.array];
      expect(openRim(h.meshes[name], h.meshes[`${name}.lining`]), name).toBe(0);
      expect([...g.attributes.position.array, ...g.attributes.normal.array].every(Number.isFinite), name).toBe(true);
      expect(Math.min(...uv), name).toBeGreaterThanOrEqual(0);
      expect(Math.max(...uv), name).toBeLessThanOrEqual(1);
      // One on each side of the body.
      const x = [...points(h.meshes[name])].filter((_, i) => i % 3 === 0);
      expect(Math.min(...x) + Math.max(...x), name).toBeCloseTo(0, 1);
      // Weights add up to one.
      const share = (v: number): number => ['skinWeight', 'WEIGHTS_1'].reduce((s, k) => s + [0, 1, 2, 3].reduce((t, j) => t + (g.attributes[k]?.getComponent(v, j) ?? 0), 0), 0);
      for (let v = 0; v < g.attributes.position.count; v += 97) expect(share(v)).toBeCloseTo(1, 3);
    }
    for (const pose of ['rest', 'guard', 'sit'] as const) {
      if (pose === 'rest') h.resetPose();
      else h.setPose(pose);
      h.root.updateMatrixWorld(true);
      await new Promise((done) => void setTimeout(done, 5));
      for (const name of NAMES) {
        const inner = /knees|shins/.test(name) ? ['body.skin', 'garment.trousers', ...(name.endsWith('shins') ? ['garment.boots'] : [])] : ['body.skin', 'garment.shirt'];
        expect(through(h, h.meshes[name], inner), `${name} in ${pose}`).toBeLessThan(0.03);
      }
    }
    h.dispose();
  }, 180_000);

  it('changes nothing when none are worn, and only the clothes under them when they are', () => {
    const bare = make(worn), plain = make({ ...worn, 'outfit.guardThickness': 30 }), dressed = make({ ...worn, 'outfit.bracers': 'smooth' });
    expect(Object.keys(plain.meshes).sort()).toEqual(Object.keys(bare.meshes).sort());
    expect(points(plain.meshes['garment.shirt'])).toEqual(points(bare.meshes['garment.shirt']));
    expect(points(dressed.meshes['garment.trousers'])).toEqual(points(bare.meshes['garment.trousers']));
    const before = points(bare.meshes['garment.shirt']), after = points(dressed.meshes['garment.shirt']);
    const moved = before.reduce((s, x, i) => s + (i % 3 === 0 && Math.hypot(x - after[i], before[i + 1] - after[i + 1], before[i + 2] - after[i + 2]) > 1e-5 ? 1 : 0), 0);
    expect(moved).toBeGreaterThan(20);
    expect(moved).toBeLessThan(before.length / 6);
    for (const h of [bare, plain, dressed]) h.dispose();
  }, 120_000);

  it('gets thicker without moving inwards', () => {
    const size = (mm: number): [number, number] => {
      const h = make({ ...worn, 'outfit.bracers': 'smooth', 'outfit.guardThickness': mm }), skin = new SurfaceGrid(points(h.meshes['body.skin']), Uint32Array.from(h.meshes['body.skin'].geometry.index!.array), 0.08);
      const p = points(h.meshes['armor.guards.bracers']), d: number[] = [];
      for (let v = 0; v < p.length; v += 3) d.push(skin.query(p[v], p[v + 1], p[v + 2])?.distance ?? 1);
      h.dispose();
      d.sort((a, b) => a - b);
      return [d[0], d[d.length >> 1]];
    };
    const thin = size(6), thick = size(24);
    expect(Math.min(thin[0], thick[0])).toBeGreaterThan(0.002);
    expect(thick[1] - thin[1]).toBeGreaterThan(0.013);
    expect(thick[1] - thin[1]).toBeLessThan(0.023);
  }, 120_000);

  it('keeps settled cloth, holds it down too, and gives it back', () => {
    const plain = make(worn), h = make({ ...worn, ...guards });
    expect(nedoSource(h)).toBe(nedoSource(plain));
    const before = points(h.meshes['garment.shirt']), pattern = plain.meshes['garment.shirt'].geometry;
    // Settled cloth that hangs a centimetre further out.
    const n = pattern.attributes.normal.array, loose = points(plain.meshes['garment.shirt']).map((x, i) => x + 0.01 * n[i]);
    expect(applyNedoDrape(h, { source: nedoSource(h), report: {} as never, positions: { 'garment.shirt': encodeWords(loose) } })).toBe(true);
    expect(points(h.meshes['garment.shirt'])).not.toEqual(before);
    h.root.updateMatrixWorld(true);
    expect(through(h, h.meshes['armor.guards.bracers'], ['garment.shirt'])).toBeLessThan(0.02);
    resetNedoDrape(h);
    expect(points(h.meshes['garment.shirt'])).toEqual(before);
    for (const m of [h, plain]) m.dispose();
  }, 120_000);

  it('takes the place of the older plates, follows its colour, and is painted and exported as armour', async () => {
    const h = make({ ...worn, 'outfit.armor': 'plate', ...guards, 'outfit.guardFinish': 'metal', 'outfit.guardColor': '#112233' });
    expect(Object.keys(h.meshes).filter((id) => /pauldron|bracer\.|greave/.test(id))).toEqual([]);
    expect(h.meshes['armor.cuirass']).toBeDefined();
    const colour = (): string => (h.meshes[NAMES[0]].material as MeshStandardMaterial).color.getHexString();
    expect(colour()).toBe('112233');
    h.update({ 'outfit.guardColor': '#445566' });
    expect(colour()).toBe('445566');
    const kinds = new Map(paintableMeshes(h).map(({ mesh, kind }) => [mesh.name, kind]));
    expect(NAMES.map((name) => kinds.get(name))).toEqual(NAMES.map(() => 'metal'));
    const parts = (await exportVdtmProfile(h)).metadata.part_ranges;
    for (const name of NAMES) expect(parts.find((g) => g.name === name)?.garmentName, name).toBe('armor');
    expect(parts.filter((g) => isGuard(g.name))).toHaveLength(8);
    h.dispose();
  }, 180_000);

  it('tells the cloth settle what to hold and what to push clear', () => {
    // A flat square facing up, `half` metres to each side.
    const sheet = (half: number, y: number, n = 24): { points: Float32Array; tris: Uint32Array } => {
      const points: number[] = [], tris: number[] = [];
      for (let i = 0; i <= n; i++) for (let j = 0; j <= n; j++) points.push((i / n - 0.5) * 2 * half, y, (j / n - 0.5) * 2 * half);
      for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
        const a = i * (n + 1) + j, b = a + n + 1;
        tris.push(a, a + 1, b, b, a + 1, b + 1);
      }
      return { points: Float32Array.from(points), tris: Uint32Array.from(tris) };
    };
    const guard = sheet(0.05, 0.02), outside = new SurfaceGrid(guard.points, guard.tris, 0.05);
    const under = sheet(0.12, 0), hold = heldBy(under.points, under.tris, outside)!;
    const holdAt = (x: number): number => hold[Array.from({ length: hold.length }, (_, v) => v).reduce((a, b) => (Math.hypot(under.points[b * 3] - x, under.points[b * 3 + 2]) < Math.hypot(under.points[a * 3] - x, under.points[a * 3 + 2]) ? b : a))];
    expect(holdAt(0)).toBe(1);
    expect(holdAt(0.06)).toBeGreaterThan(0.05);
    expect(holdAt(0.06)).toBeLessThan(1);
    expect(holdAt(0.12)).toBeLessThan(0.02);
    const over = sheet(0.12, 0.021);
    expect(heldBy(over.points, over.tris, outside)).toBeNull();
    clearGuard(over.points, over.tris, outside, 0.006);
    for (let v = 0; v < over.points.length; v += 3) if (Math.hypot(over.points[v], over.points[v + 2]) < 0.045) expect(over.points[v + 1]).toBeGreaterThan(0.0255);
  });
});
