import './node-file-reader';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Vector3, type Mesh, type MeshStandardMaterial } from 'three';
import { applyNedoDrape, createHuman, exportVdtmProfile, nedoSource, resetNedoDrape, type HumanModel, type HumanParams } from '../src/index';
import { boundaryLoops, SurfaceGrid, weldSurface } from '../src/cloth/geometry';
import type { ClothScene } from '../src/cloth/types';
import { weldPatternMesh } from '../src/kernel/cloth-constraints';
import { encodeWords, settleNedoDrape } from '../src/nedo';
import { traceEdges } from '../src/paint/edges';
import { figureScene } from '../src/paint/figure';
import { readRelief } from '../src/paint/relief';
import { tailorsForm } from '../src/kernel/tailors-form';
import { initGnmPackFromDir, initMetaHumanPackFromDir, initMpfbPacksFromDir } from '../src/node';

const coat: Partial<HumanParams> = {
  'outfit.top': 'shirt', 'outfit.bottom': 'trousers', 'outfit.shoes': 'barefoot', 'outfit.armor': 'none', 'outfit.belt': 'none', 'outfit.cloak': 'coat',
};
const tailored: Partial<HumanParams> = {
  ...coat, 'outfit.neckline': 'turndown', 'outfit.lapels': 'notched', 'outfit.facing': 'velvet', 'outfit.cuffs': 'turned', 'outfit.pockets': 'flaps', 'outfit.buttons': 'horn',
};
const PARTS = ['garment.shirt.pieces', 'garment.shirt.buttons', 'garment.coat.pieces', 'garment.coat.facing', 'garment.coat.buttons'];
const pieces = (h: HumanModel): string[] => Object.keys(h.meshes).filter((id) => /^garment\.\w+\.\w+$/.test(id)).sort();

/** Farthest any point of a piece lies from the garment it hangs on. */
function reach(piece: Mesh, garment: Mesh): number {
  const p = piece.geometry.attributes.position.array, q = garment.geometry.attributes.position.array;
  let far = 0;
  for (let i = 0; i < p.length; i += 30) {
    let near = Infinity;
    for (let j = 0; j < q.length; j += 3) near = Math.min(near, (p[i] - q[j]) ** 2 + (p[i + 1] - q[j + 1]) ** 2 + (p[i + 2] - q[j + 2]) ** 2);
    far = Math.max(far, near);
  }
  return Math.sqrt(far);
}

function triangles(mesh: Mesh): Vector3[][] {
  const { position: p } = mesh.geometry.attributes, t = mesh.geometry.index!.array, out: Vector3[][] = [];
  for (let f = 0; f < t.length; f += 3) out.push([0, 1, 2].map((k) => new Vector3().fromBufferAttribute(p, t[f + k])));
  return out;
}

/** Share of a piece's area that faces the way the cloth under it does: 1 all of it, -1 none. */
function outward(piece: Mesh, garment: Mesh): number {
  const { position: p, normal: n } = garment.geometry.attributes, e = new Vector3(), g = new Vector3(), under = new Vector3();
  let sum = 0, all = 0;
  for (const [a, b, c] of triangles(piece).filter((_, i) => i % 5 === 0)) {
    let near = Infinity, at = 0;
    for (let v = 0; v < p.count; v++) {
      const d = (a.x - p.getX(v)) ** 2 + (a.y - p.getY(v)) ** 2 + (a.z - p.getZ(v)) ** 2;
      if (d < near) [near, at] = [d, v];
    }
    e.subVectors(b, a).cross(g.subVectors(c, a));
    sum += e.dot(under.fromBufferAttribute(n, at));
    all += e.length();
  }
  return sum / all;
}

function volume(piece: Mesh): number {
  const tris = triangles(piece), middle = new Vector3();
  for (const t of tris) for (const p of t) middle.addScaledVector(p, 1 / (3 * tris.length));
  return tris.reduce((sum, [a, b, c]) => sum + a.clone().sub(middle).dot(b.clone().sub(middle).cross(c.clone().sub(middle))) / 6, 0);
}

// The GNM body is not in the repository. Without it the same checks run on MPFB2.
let gnm: 'gnm' | 'mpfb' = 'mpfb', metahuman = false;

beforeAll(async () => {
  await initMpfbPacksFromDir();
  if (initGnmPackFromDir()) gnm = 'gnm';
  metahuman = !!initMetaHumanPackFromDir();
}, 60_000);

// Building figures blocks the worker; let it report before the next one.
afterEach(() => new Promise((done) => setTimeout(done, 5)));

describe('tailored pieces', () => {
  it.each(['mpfb', 'gnm'] as const)('hang on a coat and shirt and move with them on %s', (basis) => {
    if (basis === 'gnm' && gnm !== 'gnm') return;
    const h = createHuman({ params: { ...tailored, 'frame.basis': basis }, quality: 'low', textures: false });
    expect(pieces(h)).toEqual([...PARTS].sort());
    for (const id of PARTS) {
      const piece = h.meshes[id], garment = h.meshes[id.split('.').slice(0, 2).join('.')], g = piece.geometry.attributes;
      // A collar stands up from the neck, everything else lies on the cloth.
      expect(reach(piece, garment)).toBeLessThan(0.06);
      const bones = new Set([...garment.geometry.attributes.skinIndex.array, ...garment.geometry.attributes.JOINTS_1.array]);
      let lost = 0, uneven = 0;
      for (let v = 0; v < g.position.count; v++) {
        if (!Number.isFinite(g.position.getX(v) + g.position.getY(v) + g.position.getZ(v))) lost++;
        let sum = 0;
        for (const [ids, weights] of [['skinIndex', 'skinWeight'], ['JOINTS_1', 'WEIGHTS_1']]) for (let j = 0; j < 4; j++) {
          const w = g[weights].getComponent(v, j);
          sum += w;
          if (w && ids === 'skinIndex' && !bones.has(g[ids].getComponent(v, j))) lost++;
        }
        if (Math.abs(sum - 1) > 1e-3) uneven++;
      }
      expect({ id, lost, uneven }).toEqual({ id, lost: 0, uneven: 0 });
    }
    h.dispose();
  }, 120_000);

  it.each(['standing', 'turndown'] as const)('turn their outsides out, with a %s collar', (neckline) => {
    const h = createHuman({ params: { ...tailored, 'frame.basis': gnm, 'outfit.neckline': neckline, 'outfit.cuffs': 'turned' }, quality: 'low', textures: false });
    for (const id of PARTS) if (neckline === 'turndown' || id !== 'garment.shirt.pieces') {
      expect({ id, outward: outward(h.meshes[id], h.meshes[id.split('.').slice(0, 2).join('.')]) > 0.3 }).toEqual({ id, outward: true });
    }
    // A standing band has two sides, so it is judged by the room it takes up.
    if (neckline === 'standing') expect(volume(h.meshes['garment.shirt.pieces'])).toBeGreaterThan(0);
    h.dispose();
  }, 60_000);

  it.each((['mpfb', 'gnm', 'metahuman'] as const).flatMap((b) => [0, 1].map((g) => [b, g] as const)))('seat a shirt collar on the neck of %s %i, under the chin and over the edge of the shirt', async (basis, gender) => {
    if ((basis === 'gnm' && gnm !== 'gnm') || (basis === 'metahuman' && !metahuman)) return;
    for (const neckline of ['standing', 'turndown'] as const) {
      const h = createHuman({ params: { ...coat, 'outfit.cloak': 'none', 'outfit.neckline': neckline, 'frame.basis': basis, 'body.gender': gender }, quality: 'low', textures: false });
      const c = h.meshes['garment.shirt.pieces'].geometry.attributes.position, shirt = weldSurface(h.meshes['garment.shirt'].geometry.attributes.position.array as Float32Array, Uint32Array.from(h.meshes['garment.shirt'].geometry.index!.array));
      const points = Array.from({ length: c.count }, (_, v) => new Vector3().fromBufferAttribute(c, v)), middle = points.reduce((m, p) => m + p.z / points.length, 0), foot = Math.min(...points.map((p) => p.y));
      // It rises to the nape. Taken for a part of the neck, a chin would carry the front up with it.
      const top = (front: boolean): number => Math.max(...points.filter((p) => Math.abs(p.x) < 0.03 && p.z > middle === front).map((p) => p.y));
      expect(top(false) - top(true)).toBeGreaterThan(basis === 'metahuman' ? 0.025 : 0.008);
      // No skin between the edge of the shirt and the collar.
      const q = new Vector3();
      let gap = 0;
      for (const loop of boundaryLoops(shirt.points.length / 3, shirt.tris)) for (const v of loop) {
        q.fromArray(shirt.points, v * 3);
        if (Math.abs(q.x) < 0.13 && q.y > foot - 0.03) gap = Math.max(gap, Math.min(...points.map((p) => p.distanceTo(q))));
      }
      expect(gap).toBeGreaterThan(0);
      expect(gap).toBeLessThan(0.0075);
      // The fold comes down outside its stand from the top, not through it: three points of stand to every twelve of fold.
      if (neckline === 'turndown') for (let v = 0; v < 45 * 15; v += 15) expect(points[v + 2].y - points[v + 3].y).toBeLessThan(0.011);
      h.dispose();
      await new Promise((done) => setTimeout(done, 5));
    }
  }, 120_000);

  it('are only cut when asked for', () => {
    const plain = createHuman({ params: { ...coat, 'frame.basis': 'mpfb' }, quality: 'low', textures: false });
    expect(pieces(plain)).toEqual([]);
    plain.update({ 'outfit.lapels': 'shawl' });
    expect(pieces(plain)).toEqual(['garment.coat.pieces']);
    plain.update({ 'outfit.lapels': 'soft' });
    expect(pieces(plain)).toEqual([]);
    plain.dispose();
  }, 60_000);

  it('are cut again for settled cloth, and go back with it', () => {
    const h = createHuman({ params: { ...tailored, 'frame.basis': 'mpfb' }, quality: 'low', textures: false });
    const before = Object.fromEntries(PARTS.map((id) => [id, h.meshes[id].geometry]));
    const moved = Float32Array.from(h.meshes['garment.coat'].geometry.attributes.position.array, (x, i) => (i % 3 === 2 ? x + 0.05 : x));
    expect(applyNedoDrape(h, { source: nedoSource(h), report: {} as never, positions: { 'garment.coat': encodeWords(moved) } })).toBe(true);
    const z = (m: Mesh): number => m.geometry.attributes.position.array.reduce((a, x, i) => (i % 3 === 2 ? a + x : a), 0) / m.geometry.attributes.position.count;
    const was = before['garment.coat.buttons'].attributes.position.array.reduce((a, x, i) => (i % 3 === 2 ? a + x : a), 0) / before['garment.coat.buttons'].attributes.position.count;
    expect(z(h.meshes['garment.coat.buttons']) - was).toBeGreaterThan(0.03);
    resetNedoDrape(h);
    for (const id of PARTS) expect(h.meshes[id].geometry).toBe(before[id]);
    h.dispose();
  }, 60_000);

  it('export with their garments, and tell the cloth stage to hold the neck', async () => {
    const h = createHuman({ params: { ...tailored, 'frame.basis': gnm }, quality: 'low', textures: false });
    const parts = (await exportVdtmProfile(h)).metadata.part_ranges;
    for (const id of PARTS) {
      const part = parts.find((p) => p.name === id)!;
      expect(part.garmentName).toBe(id.startsWith('garment.shirt') ? 'top' : 'coat');
      expect(part.clothConstraints).toBeUndefined();
      expect(parts.some((p) => p.name === `${id}.cap`)).toBe(false);
    }
    for (const [id, held] of [['garment.shirt', true], ['garment.coat', true], ['garment.trousers', undefined]] as const) {
      expect(parts.find((p) => p.name === id)!.clothConstraints!.holdNeck).toBe(held);
    }
    h.dispose();
  }, 60_000);

  it('do not make a saved drape stale', () => {
    const h = createHuman({ params: { ...tailored, 'frame.basis': 'mpfb' }, quality: 'low', textures: false });
    const source = nedoSource(h);
    // A material that asks for vertex colours its mesh lacks is drawn black.
    for (const [name, mesh] of Object.entries(h.meshes)) for (const m of [(mesh as Mesh).material ?? []].flat()) {
      if ((m as MeshStandardMaterial).vertexColors) expect((mesh as Mesh).geometry.attributes.color, name).toBeDefined();
    }
    h.update({ 'outfit.buttons': 'brass', 'outfit.facing': 'accent', 'outfit.lapels': 'peak', 'outfit.pockets': 'none' });
    expect(nedoSource(h)).toBe(source);
    h.update({ 'outfit.lapels': 'soft' });
    // Drapes saved before there was any tailoring know nothing of these settings.
    expect(nedoSource(h)).not.toMatch(/outfit\.(lapels|facing|buttons|cuffs|pockets|breast)/);
    h.dispose();
  }, 60_000);

  it('follow a change of colour without being cut again', () => {
    const h = createHuman({ params: { ...tailored, 'frame.basis': 'mpfb' }, quality: 'low', textures: false });
    const { 'garment.coat.facing': facing, 'garment.coat.pieces': own } = h.meshes, geometry = facing.geometry;
    h.update({ 'outfit.cloakColor': '#aa2222' });
    expect(facing.geometry).toBe(geometry);
    expect((own.material as unknown as { color: { getHexString(): string } }).color.getHexString()).toBe('aa2222');
    const velvet = (facing.material as unknown as { color: { r: number; g: number } }).color;
    expect(velvet.r).toBeGreaterThan(velvet.g * 1.5);
    h.dispose();
  }, 60_000);

  const three: Partial<HumanParams> = { ...tailored, 'outfit.waistcoat': 'single', 'outfit.waistcoatColor': '#c9bfa4', 'outfit.waistcoatLapels': 'notched' };
  const points = (m: Mesh): ArrayLike<number> => m.geometry.attributes.position.array;

  it.each(['mpfb', 'gnm'] as const)('dress a waistcoat under a coat, each in its own style, on %s', (basis) => {
    if (basis === 'gnm' && gnm !== 'gnm') return;
    const h = createHuman({ params: { ...three, 'frame.basis': basis }, quality: 'low', textures: false });
    expect(pieces(h)).toEqual([...PARTS, 'garment.waistcoat.buttons', 'garment.waistcoat.pieces'].sort());
    const color = (id: string): string => (h.meshes[id].material as MeshStandardMaterial).color.getHexString();
    expect(color('garment.waistcoat')).toBe('c9bfa4');
    expect(color('garment.waistcoat.pieces')).toBe('c9bfa4');
    expect(color('garment.coat')).not.toBe('c9bfa4');

    // Buttoned: below the point of the V, every pair of points across the front is close together.
    const vest = h.meshes['garment.waistcoat'], p = points(vest), closure = vest.geometry.userData.closure as [number, number][];
    expect(closure.length).toBeGreaterThan(6);
    for (const [a, b] of closure.slice(1)) expect(Math.hypot(p[a * 3] - p[b * 3], p[a * 3 + 1] - p[b * 3 + 1], p[a * 3 + 2] - p[b * 3 + 2])).toBeLessThan(0.02);

    // The front edge to trim is the lap you see, not the two edges under it.
    const scene = figureScene(h), front = (id: string): number[] => {
      const s = scene.surfaces.find((x) => x.id === id)!;
      return traceEdges(s, readRelief(s), scene.frame).filter((r) => r.kind === 'front').flatMap((r) => r.a.map((v) => s.positions[v * 3 + 1]));
    };
    const middle = closure.reduce((y, [a]) => y + p[a * 3 + 1], 0) / closure.length;
    expect(front('garment.waistcoat.pieces').some((y) => Math.abs(y - middle) < 0.03)).toBe(true);
    expect(front('garment.waistcoat').some((y) => Math.abs(y - middle) < 0.03)).toBe(false);

    // The coat hangs outside it: measured from the middle of the chest, hardly any of the waistcoat is farther out.
    const q = points(h.meshes['garment.coat']), far = new Map<string, number>();
    const at = (x: number, y: number, z: number): string => `${Math.round((Math.atan2(x, z) / Math.PI) * 18)}:${Math.round(y / 0.04)}`;
    for (let i = 0; i < q.length; i += 3) if (Math.abs(q[i]) < 0.25) far.set(at(q[i], q[i + 1], q[i + 2]), Math.max(far.get(at(q[i], q[i + 1], q[i + 2])) ?? 0, Math.hypot(q[i], q[i + 2])));
    let outside = 0, seen = 0;
    for (let i = 0; i < p.length; i += 3) {
      const coatAt = far.get(at(p[i], p[i + 1], p[i + 2]));
      if (coatAt === undefined) continue;
      seen++;
      if (Math.hypot(p[i], p[i + 2]) > coatAt + 0.002) outside++;
    }
    expect(seen).toBeGreaterThan(100);
    expect(outside / seen).toBeLessThan(0.05);
    h.dispose();
  }, 120_000);

  it('keep the old open waistcoat as it was', () => {
    const open = { ...coat, 'frame.basis': 'mpfb', 'outfit.cloak': 'waistcoat' } as Partial<HumanParams>;
    const a = createHuman({ params: open, quality: 'low', textures: false }), b = createHuman({ params: { ...open, 'outfit.waistcoat': 'double' }, quality: 'low', textures: false });
    expect(pieces(b)).toEqual([]);
    expect(nedoSource(b)).toBe(nedoSource(a));
    expect(points(b.meshes['garment.waistcoat'])).toEqual(points(a.meshes['garment.waistcoat']));
    a.dispose();
    b.dispose();
  }, 60_000);

  it('tell the cloth stage which points of the waistcoat are buttoned', async () => {
    const h = createHuman({ params: { ...three, 'frame.basis': 'mpfb' }, quality: 'low', textures: false });
    const plain = nedoSource(h), closure = h.meshes['garment.waistcoat'].geometry.userData.closure as [number, number][];
    const { metadata } = await exportVdtmProfile(h), part = metadata.part_ranges.find((r) => r.name === 'garment.waistcoat')!;
    expect(part.garmentName).toBe('waistcoat');
    expect(part.clothConstraints!.layerOrder).toBe(1.5);
    expect(part.clothConstraints!.holdNeck).toBe(true);
    // It settles as a seam, not with tacks.
    const { seamPairs, tacks } = part.clothConstraints!;
    expect(tacks).toEqual([]);
    for (const [a, b] of seamPairs.slice(0, closure.length)) expect(Math.max(a, b)).toBeLessThan(part.vertCount);
    expect(seamPairs.length).toBeGreaterThan(closure.length);
    // Its buttons and lapels are pieces, but wearing it or not changes the cloth.
    h.update({ 'outfit.waistcoatButtons': 'brass', 'outfit.waistcoatLapels': 'shawl', 'outfit.waistcoat': 'double' });
    expect(nedoSource(h)).toBe(plain);
    h.update({ 'outfit.waistcoat': 'none' });
    expect(nedoSource(h)).not.toBe(plain);
    expect(nedoSource(h)).not.toMatch(/waistcoat/i);
    h.dispose();
  }, 60_000);
});

describe('a top over a skirt', () => {
  beforeAll(async () => {
    await initMpfbPacksFromDir();
    initGnmPackFromDir();
  });

  it.each([['gnm', 0.3], ['mpfb', 1]] as const)('covers the waistband without a belt to hold it down (%s, fat %d)', (basis, fat) => {
    const h = createHuman({
      params: { ...coat, 'outfit.cloak': 'none', 'outfit.bottom': 'long-skirt', 'body.gender': 0, 'body.fat': fat, 'frame.basis': basis } as never,
      quality: 'medium', clothQuality: 'medium',
    });
    const skirt = h.meshes['garment.skirt'].geometry.attributes.position.array, shirt = h.meshes['garment.shirt'].geometry.attributes.position.array;
    // Compare the two edges in twelve directions, leaving out the sleeves.
    const way = (x: number, z: number) => Math.floor((Math.atan2(x, z) / (2 * Math.PI) + 1) * 12) % 12;
    const band = new Array(12).fill(-Infinity), hem = new Array(12).fill(Infinity);
    for (let i = 0; i < skirt.length; i += 3) band[way(skirt[i], skirt[i + 2])] = Math.max(band[way(skirt[i], skirt[i + 2])], skirt[i + 1]);
    for (let i = 0; i < shirt.length; i += 3) if (Math.abs(shirt[i]) < 0.25) hem[way(shirt[i], shirt[i + 2])] = Math.min(hem[way(shirt[i], shirt[i + 2])], shirt[i + 1]);
    for (let k = 0; k < 12; k++) expect(band[k] - hem[k], `${basis}, fat ${fat}, direction ${k}`).toBeGreaterThan(0.01);
    h.dispose();
  }, 60000);
});

describe('thick cloth', () => {
  const thick: Partial<HumanParams> = { ...tailored, 'outfit.outerThickness': 9, 'outfit.clothThickness': 2 };
  const LININGS = ['garment.coat.lining', 'garment.shirt.lining', 'garment.trousers.lining'];
  const make = (params: Partial<HumanParams>): HumanModel => createHuman({ params, quality: 'low', textures: false });

  /** A garment and its lining as one mesh with its seams sewn. */
  function solid(h: HumanModel, id: string): { points: Float32Array; tris: Uint32Array } {
    const [a, b] = [h.meshes[id], h.meshes[`${id}.lining`]].map((m) => m.geometry), n = a.attributes.position.count;
    return weldSurface(Float32Array.from([...a.attributes.position.array, ...b.attributes.position.array]), Uint32Array.from([...a.index!.array, ...Array.from(b.index!.array, (v) => v + n)]));
  }
  function edges(tris: ArrayLike<number>): Map<string, number> {
    const seen = new Map<string, number>();
    for (let t = 0; t < tris.length; t += 3) for (let k = 0; k < 3; k++) {
      const [a, b] = [tris[t + k], tris[t + (k + 1) % 3]].sort((x, y) => x - y);
      seen.set(`${a}:${b}`, (seen.get(`${a}:${b}`) ?? 0) + 1);
    }
    return seen;
  }
  /** Middle gap between the hem of a garment and what is under it (m). */
  function edgeGap(h: HumanModel, id: string, under: string[]): number {
    const g = h.meshes[id].geometry, { points: p, tris } = weldSurface(Float32Array.from(g.attributes.position.array), Uint32Array.from(g.index!.array));
    const grids = under.map((u) => new SurfaceGrid(Float32Array.from(h.meshes[u].geometry.attributes.position.array), Uint32Array.from(h.meshes[u].geometry.index!.array)));
    const rim = new Set([...edges(tris)].filter(([, n]) => n === 1).flatMap(([e]) => e.split(':').map(Number)));
    // The hem only: a collar holds the neck, and at this quality sleeves are crumpled before they settle.
    const gaps = [...rim].filter((v) => p[v * 3 + 1] < 1.2 && Math.abs(p[v * 3]) < 0.3).map((v) => Math.min(...grids.map((s) => s.query(p[v * 3], p[v * 3 + 1], p[v * 3 + 2])?.distance ?? Infinity))).filter((d) => d < 0.03).sort((a, b) => a - b);
    expect(gaps.length).toBeGreaterThan(8);
    return gaps[gaps.length >> 1];
  }

  it.each(['mpfb', 'gnm'] as const)('is a closed mesh that lies on what is beneath it, on %s', (basis) => {
    if (basis === 'gnm' && gnm !== 'gnm') return;
    const h = make({ ...thick, 'frame.basis': basis }), thin = make({ ...tailored, 'frame.basis': basis });
    expect(pieces(h)).toEqual([...PARTS, ...LININGS].sort());
    for (const lining of LININGS) {
      const id = lining.replace('.lining', ''), g = h.meshes[lining].geometry.attributes, { tris } = solid(h, id);
      expect({ id, open: [...edges(tris).values()].filter((n) => n === 1).length }).toEqual({ id, open: 0 });
      expect(g.position.array.every(Number.isFinite)).toBe(true);
      expect(h.meshes[lining].material).toBe(h.meshes[id].material);
      for (let v = 0; v < g.skinWeight.count; v += 7) expect(g.skinWeight.getX(v) + g.skinWeight.getY(v) + g.skinWeight.getZ(v) + g.skinWeight.getW(v)).toBeGreaterThan(0.5);
    }
    // The hem of the shirt comes down to about one thickness above the clothes and skin under it.
    const under = ['body.skin', 'garment.trousers'], gap = edgeGap(h, 'garment.shirt', under);
    expect(gap).toBeLessThan(edgeGap(thin, 'garment.shirt', under) * 0.6);
    expect(gap).toBeGreaterThan(0.0015);
    h.dispose();
    thin.dispose();
  }, 120_000);

  it('is off unless asked for, and does not make a saved drape stale', () => {
    const a = make({ ...tailored, 'frame.basis': 'mpfb' }), b = make({ ...tailored, 'frame.basis': 'mpfb', 'outfit.outerThickness': 0, 'outfit.clothThickness': 0 });
    expect(pieces(a)).toEqual(PARTS.slice().sort());
    for (const id of ['garment.coat', 'garment.shirt', 'garment.coat.pieces']) expect(b.meshes[id].geometry.attributes.position.array).toEqual(a.meshes[id].geometry.attributes.position.array);
    const source = nedoSource(a);
    b.update({ 'outfit.outerThickness': 9, 'outfit.clothThickness': 2 });
    expect(nedoSource(b)).toBe(source);
    expect(source).not.toMatch(/outfit\.\w+Thickness/);
    expect(pieces(b)).toContain('garment.coat.lining');
    a.dispose();
    b.dispose();
  }, 60_000);

  it('follows a settled drape, and a reset puts everything back', () => {
    const h = make({ ...thick, 'frame.basis': 'mpfb' }), ids = Object.keys(h.meshes).filter((id) => id.startsWith('garment.'));
    const geometry = ids.map((id) => h.meshes[id].geometry), was = geometry.map((g) => Float32Array.from(g.attributes.position.array));
    const moved = Float32Array.from(was[ids.indexOf('garment.coat')], (x, i) => (i % 3 === 2 ? x + 0.05 : x));
    expect(applyNedoDrape(h, { source: nedoSource(h), report: {} as never, positions: { 'garment.coat': encodeWords(moved) } })).toBe(true);
    const z = (p: ArrayLike<number>): number => Array.from(p).reduce((sum, x, i) => (i % 3 === 2 ? sum + x : sum), 0) / (p.length / 3);
    expect(z(h.meshes['garment.coat.lining'].geometry.attributes.position.array) - z(was[ids.indexOf('garment.coat.lining')])).toBeGreaterThan(0.03);
    resetNedoDrape(h);
    ids.forEach((id, i) => {
      expect(h.meshes[id].geometry).toBe(geometry[i]);
      expect({ id, same: was[i].every((x, k) => x === geometry[i].attributes.position.array[k]) }).toEqual({ id, same: true });
    });
    h.dispose();
  }, 60_000);

  it('is painted with its garment and exported without a second lining', async () => {
    const h = make({ ...thick, 'frame.basis': 'mpfb' });
    expect(figureScene(h).surfaces.some((s) => s.id.endsWith('.lining'))).toBe(false);
    const parts = (await exportVdtmProfile(h)).metadata.part_ranges;
    for (const [id, garment] of [['garment.coat.lining', 'coat'], ['garment.shirt.lining', 'top'], ['garment.trousers.lining', 'bottom']]) expect(parts.find((p) => p.name === id)!.garmentName).toBe(garment);
    expect(parts.some((p) => p.name === 'garment.shirt.cap' || p.name === 'garment.trousers.cap')).toBe(false);
    h.dispose();
  }, 60_000);

  it.each(['cloak', 'poncho', 'tabard', 'apron'] as const)('works for a %s', (worn) => {
    const cut = worn === 'cloak' ? 'long' : worn;
    const h = make({ ...coat, 'frame.basis': 'mpfb', 'outfit.cloak': cut, 'outfit.outerThickness': 9 }), id = `garment.${worn}`;
    expect(pieces(h)).toEqual([`${id}.lining`]);
    expect([...edges(solid(h, id).tris).values()].filter((n) => n === 1).length).toBe(0);
    h.dispose();
  }, 60_000);
});

describe('trousers and belts', () => {
  const worn = (basis: 'mpfb' | 'gnm', params: Partial<HumanParams>) => createHuman({ params: { 'frame.basis': basis === 'gnm' ? gnm : 'mpfb', 'outfit.top': 'shirt', 'outfit.bottom': 'trousers', 'outfit.armor': 'none', 'outfit.shoes': 'barefoot', 'outfit.belt': 'none', ...params } });
  /** Length of the cut through a mesh at one height, on the side of the left leg. */
  const girth = (mesh: Mesh, y: number) => triangles(mesh).reduce((sum, t) => {
    const at = [0, 1, 2].flatMap((k) => { const a = t[k], b = t[(k + 1) % 3]; return (a.y - y) * (b.y - y) < 0 ? [a.clone().lerp(b, (y - a.y) / (b.y - a.y))] : []; });
    return at.length === 2 && at[0].x > 0 ? sum + at[0].distanceTo(at[1]) : sum;
  }, 0);

  it.each(['mpfb', 'gnm'] as const)('stay sewn between the legs when the figure is posed on %s', async (basis) => {
    const h = worn(basis, {}), bone = (name: string) => h.skeleton.skeleton.getBoneByName(name)!;
    bone('thigh_l').rotateX(0.3).rotateZ(0.1);
    bone('thigh_r').rotateX(-0.3).rotateZ(-0.1);
    // The settle starts from this scene. A seam that has come open here stays open.
    let scene: ClothScene | undefined;
    await expect(settleNedoDrape(h, (async (s: ClothScene) => { scene = s; throw new Error('far enough'); }) as never)).rejects.toThrow('far enough');
    const part = scene!.parts.find((p) => p.name === 'garment.trousers')!;
    const points = Float32Array.from(scene!.positions.slice(part.vertStart * 3, (part.vertStart + part.vertCount) * 3));
    const tris = Uint32Array.from(scene!.indices.slice(part.triStart * 3, (part.triStart + part.triCount) * 3), (v) => v - part.vertStart);
    const sewn = weldPatternMesh(points, tris, { seamPairs: part.clothConstraints!.seamPairs });
    // The waist and two hems.
    expect(boundaryLoops(sewn.simPositions.length / 3, sewn.simTriangles)).toHaveLength(3);
    h.dispose();
  }, 60_000);

  it.each(['mpfb', 'gnm'] as const)('pass between the legs with room for the thighs on %s', (basis) => {
    const usual = worn(basis, {}), full = worn(basis, { 'outfit.fullness': 1.5 });
    const fork = (h: HumanModel) => triangles(h.meshes['garment.trousers']).flat().reduce((y, p) => (Math.abs(p.x) < 0.01 ? Math.min(y, p.y) : y), Infinity);
    const y = fork(usual) - 0.08, skin = girth(usual.meshes['body.skin'], y);
    expect(girth(usual.meshes['garment.trousers'], y) / skin).toBeGreaterThan(1.05);
    expect(girth(full.meshes['garment.trousers'], y) / skin).toBeGreaterThan(1.25);
    // The thighs all but touch there, so the skin is left out rather than let through.
    for (const h of [usual, full]) {
      const low = fork(h);
      expect(triangles(h.meshes['body.skin']).filter((t) => t.every((p) => Math.abs(p.x) < 0.04 && p.y > low - 0.03 && p.y < low + 0.08))).toEqual([]);
    }
  }, 60_000);

  it.each(['mpfb', 'gnm'] as const)('hang over a smooth form of the hips on %s', (basis) => {
    // A skirt leaves the skin between the legs in place.
    const h = worn(basis, { 'outfit.bottom': 'skirt' }), skin = h.meshes['body.skin'].geometry, tris = skin.index!.array;
    const body = Float32Array.from(skin.attributes.position.array), t = worn(basis, {});
    const fork = triangles(t.meshes['garment.trousers']).flat().reduce((y, p) => (Math.abs(p.x) < 0.01 ? Math.min(y, p.y) : y), Infinity);
    const form = tailorsForm(body, tris, fork, h.params['frame.height']);
    /** How far the front dips behind a straight line from side to side, at most, over the seat. */
    const dip = (points: Float32Array) => {
      let most = 0;
      for (let y = fork + 0.03; y < fork + 0.12; y += 0.01) {
        const front = new Float64Array(11).fill(-Infinity);
        for (let i = 0; i < tris.length; i += 3) {
          const [a, b, c] = [tris[i] * 3, tris[i + 1] * 3, tris[i + 2] * 3], [ax, ay, bx, by, cx, cy] = [a, b, c].flatMap((v) => [points[v], points[v + 1]]);
          if (Math.min(ay, by, cy) > y || Math.max(ay, by, cy) < y) continue;
          const area = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
          for (let q = 0; q <= 10; q++) {
            const x = (q - 5) * 0.02 + 1e-5, u = ((by - cy) * (x - cx) + (cx - bx) * (y - cy)) / area, w = ((cy - ay) * (x - cx) + (ax - cx) * (y - cy)) / area;
            if (u >= 0 && w >= 0 && u + w <= 1) front[q] = Math.max(front[q], u * points[a + 2] + w * points[b + 2] + (1 - u - w) * points[c + 2]);
          }
        }
        const at = [...front.keys()].filter((q) => front[q] > -1);
        for (const l of at) for (const r of at) for (const m of at) if (l < m && m < r) most = Math.max(most, front[l] + ((front[r] - front[l]) * (m - l)) / (r - l) - front[m]);
      }
      return most;
    };
    expect(dip(form)).toBeLessThan(0.6 * dip(body));
    // It fills out the hips and nothing else.
    const moved = Array.from({ length: body.length / 3 }, (_, v) => v).filter((v) => Math.hypot(form[v * 3] - body[v * 3], form[v * 3 + 1] - body[v * 3 + 1], form[v * 3 + 2] - body[v * 3 + 2]) > 1e-6);
    expect(moved.length).toBeGreaterThan(50);
    expect(moved.every((v) => Math.abs(body[v * 3 + 1] - fork) < 0.35 && Math.abs(body[v * 3]) < 0.13 * h.params['frame.height'] + 0.01)).toBe(true);
  }, 120_000);

  it.each(['mpfb', 'gnm'] as const)('a belt lies flat on the shirt on %s', (basis) => {
    const h = worn(basis, { 'outfit.belt': 'cinched' }), belt = h.meshes['garment.belt'], shirt = triangles(h.meshes['garment.shirt']).flat();
    const box = belt.geometry.boundingBox ?? (belt.geometry.computeBoundingBox(), belt.geometry.boundingBox!), y = (box.min.y + box.max.y) / 2;
    const near = shirt.filter((p) => Math.abs(p.y - y) < 0.02 && Math.abs(p.x) < box.max.x + 0.02), side = Math.max(...near.map((p) => p.x));
    expect(box.max.x - side).toBeLessThan(0.012);
  }, 60_000);
});

it.each(['mpfb', 'gnm'] as const)('a sleeveless top on %s goes over the shoulder, not through it', (basis) => {
  if (basis === 'gnm' && gnm !== 'gnm') return;
  for (const top of ['jerkin', 'tank'] as const) {
    const h = createHuman({ params: { ...coat, 'frame.basis': basis, 'outfit.cloak': 'none', 'outfit.top': top }, quality: 'medium', textures: false });
    const skin = h.meshes['body.skin'].geometry, body = new SurfaceGrid(Float32Array.from(skin.attributes.position.array), Uint32Array.from(skin.index!.array));
    const inside = triangles(h.meshes[`garment.${top}`]).filter(([a, b, c]) => (body.query((a.x + b.x + c.x) / 3, (a.y + b.y + c.y) / 3, (a.z + b.z + c.z) / 3)?.distance ?? 0) < -0.001).length;
    expect({ top, inside: inside < 3 }).toEqual({ top, inside: true });
    h.dispose();
  }
}, 120_000);
