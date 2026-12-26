import './node-file-reader';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Mesh } from 'three';
import { applyNedoDrape, createHuman, exportVdtmProfile, nedoSource, resetNedoDrape, type HumanModel, type HumanParams } from '../src/index';
import { SurfaceGrid } from '../src/cloth/geometry';
import { getBodyKernel } from '../src/kernel/body-kernel';
import { buildLastedShoes, isLasted } from '../src/kernel/lasted-shoes';
import { encodeWords } from '../src/nedo';
import { figureScene, paintableMeshes } from '../src/paint/figure';
import { DEFAULT_PARAMS } from '../src/params';
import { initGnmPackFromDir, initMetaHumanPackFromDir, initMpfbPacksFromDir } from '../src/node';

const STYLES = ['laced-boots', 'elastic-boots', 'button-boots', 'tall-boots', 'low-shoes'] as const;
const worn: Partial<HumanParams> = {
  'frame.basis': 'gnm', 'frame.height': 1.8, 'outfit.top': 'shirt', 'outfit.bottom': 'trousers', 'outfit.armor': 'none', 'outfit.belt': 'none', 'outfit.cloak': 'none',
};
const make = (params: Partial<HumanParams>): HumanModel => createHuman({ params: { ...worn, ...params }, quality: 'low', textures: false });
const points = (m: Mesh): Float32Array => Float32Array.from(m.geometry.attributes.position.array);
const faces = (m: Mesh): Uint32Array => Uint32Array.from(m.geometry.index!.array);
const lowest = (p: ArrayLike<number>): number => { let y = Infinity; for (let i = 1; i < p.length; i += 3) y = Math.min(y, p[i]); return y; };

/** The outside of a figure's own pair, as one plain surface for each foot. */
function outside(h: HumanModel): { grid: SurfaceGrid; top: number; side: number }[] {
  const p = h.params, style = p['outfit.shoes'];
  if (!isLasted(style)) throw new Error('not a lasted shoe');
  const made = buildLastedShoes(h.kernel.evaluateMorph(p), { style, quality: 'low', covered: true });
  return made[0].shoe!.forms.map((f) => ({ grid: new SurfaceGrid(f.points, f.tris, 0.03), top: f.top, side: f.side }));
}

/** Points of a mesh close to the shoes, and how many are more than 1 mm on the wrong side: 1 for outside, -1 for inside. */
function beyond(h: HumanModel, id: string, side: 1 | -1, below = 0): { near: number; wrong: number } {
  const p = points(h.meshes[id]), shoes = outside(h);
  let near = 0, wrong = 0;
  for (const v of new Set(faces(h.meshes[id]))) for (const shoe of shoes) {
    if (p[v * 3] > 0 !== shoe.side > 0 || p[v * 3 + 1] > shoe.top - below) continue;
    const hit = shoe.grid.query(p[v * 3], p[v * 3 + 1], p[v * 3 + 2]);
    // Past the edge of a sheet there is no side to be on.
    if (!hit || hit.distance > 0.025 || hit.distance ** 2 - hit.height ** 2 > 1e-6) continue;
    near++;
    if (hit.height * side < -0.001) wrong++;
  }
  return { near, wrong };
}

describe('shoes made on a last', () => {
  beforeAll(async () => {
    await initMpfbPacksFromDir();
    initGnmPackFromDir();
    initMetaHumanPackFromDir();
  });
  // Building figures keeps the process busy; let the test runner get a word in.
  afterEach(() => new Promise<void>((done) => void setTimeout(done, 20)));

  it.each(['gnm', 'metahuman', 'mpfb'] as const)('makes every style for the %s body, facing outwards and light enough for a game', (basis) => {
    const morph = getBodyKernel(basis).evaluateMorph({ ...DEFAULT_PARAMS, 'frame.basis': basis });
    const most = { low: 7_500, medium: 17_500, high: 40_000 };
    for (const quality of ['low', 'medium', 'high'] as const) for (const style of STYLES) {
      const made = buildLastedShoes(morph, { style, quality, covered: true }), name = `${style} ${quality}`;
      expect(made.reduce((s, g) => s + g.stats.tris, 0), name).toBeLessThan(most[quality]);
      for (const g of made) {
        const n = g.positions.length / 3;
        expect([...g.positions, ...g.normals].every(Number.isFinite), `${name} ${g.name}`).toBe(true);
        expect(g.indices.every((v) => v < n), `${name} ${g.name}`).toBe(true);
        expect(g.uvs.every((x) => x >= 0 && x <= 1), `${name} ${g.name}`).toBe(true);
        // The way round the corners go agrees with the way the surface faces.
        let agree = 0, all = 0;
        for (let t = 0; t < g.indices.length; t += 3) {
          const [a, b, c] = [g.indices[t] * 3, g.indices[t + 1] * 3, g.indices[t + 2] * 3], P = g.positions, N = g.normals;
          const u = [P[b] - P[a], P[b + 1] - P[a + 1], P[b + 2] - P[a + 2]], v = [P[c] - P[a], P[c + 1] - P[a + 1], P[c + 2] - P[a + 2]];
          const f = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]], area = Math.hypot(f[0], f[1], f[2]);
          all += area;
          if (f[0] * (N[a] + N[b] + N[c]) + f[1] * (N[a + 1] + N[b + 1] + N[c + 1]) + f[2] * (N[a + 2] + N[b + 2] + N[c + 2]) > 0) agree += area;
        }
        expect(agree / all, `${name} ${g.name}`).toBeGreaterThan(0.985);
      }
    }
  }, 180_000);

  it.each([['gnm', 'laced-boots'], ['gnm', 'tall-boots'], ['gnm', 'low-shoes'], ['metahuman', 'elastic-boots'], ['metahuman', 'tall-boots'], ['metahuman', 'low-shoes'], ['mpfb', 'button-boots']] as const)(
    'fits the %s body with %s under or over the trousers', (basis, style) => {
      const h = make({ 'frame.basis': basis, 'outfit.shoes': style }), sole = points(h.meshes['garment.boots.sole']);
      // It stands on its sole, and no skin comes through the leather.
      expect(Math.abs(lowest(sole) - Math.min(...Object.values(h.meshes).filter((m) => m.name.startsWith('garment.boots')).map((m) => lowest(points(m)))))).toBeLessThan(0.002);
      expect(beyond(h, 'body.skin', -1).wrong).toBe(0);
      const legs = beyond(h, 'garment.trousers', style === 'tall-boots' ? -1 : 1, 0.02);
      if (style !== 'low-shoes') expect(legs.near).toBeGreaterThan(10);
      expect(legs.wrong).toBe(0);
      for (const m of Object.values(h.meshes)) {
        if (!m.name.startsWith('garment.boots')) continue;
        const g = m.geometry.attributes, share = (v: number): number => ['skinWeight', 'WEIGHTS_1'].reduce((s, k) => s + [0, 1, 2, 3].reduce((t, j) => t + (g[k]?.getComponent(v, j) ?? 0), 0), 0);
        for (let v = 0; v < g.position.count; v += 41) expect(share(v), m.name).toBeCloseTo(1, 3);
      }
      h.dispose();
    }, 120_000);

  it('raises the heel, cuts the toe and tucks the trousers as asked', () => {
    const shape = (params: Partial<HumanParams>): { heel: number; tris: number; legs: Float32Array } => {
      const h = make({ 'outfit.shoes': 'laced-boots', ...params }), boots = h.meshes['garment.boots'];
      const out = { heel: Math.max(...points(h.meshes['garment.boots.sole']).filter((_, i) => i % 3 === 1)), tris: faces(boots).length / 3, legs: points(h.meshes['garment.trousers']) };
      h.dispose();
      return out;
    };
    const plain = shape({}), high = shape({ 'outfit.heelHeight': 2 }), bare = shape({ 'outfit.toeCap': 'none' }), tucked = shape({ 'outfit.trouserLegs': 'tucked' });
    expect(high.heel).toBeGreaterThan(plain.heel + 0.01);
    expect(bare.tris).not.toBe(plain.tris);
    expect(tucked.legs).not.toEqual(plain.legs);
    expect(tucked.legs.length).toBe(plain.legs.length);
  }, 120_000);

  it('leaves the older footwear alone', () => {
    expect(['sneakers', 'boots', 'riding-boots', 'barefoot'].some(isLasted)).toBe(false);
    const h = make({ 'outfit.shoes': 'boots' }), same = make({ 'outfit.shoes': 'boots', 'outfit.toeShape': 'square', 'outfit.heelHeight': 2, 'outfit.trouserLegs': 'tucked' });
    expect(Object.keys(h.meshes).filter((n) => n.startsWith('garment.boots.') && /sole|laces|stitching|buttons/.test(n))).toEqual([]);
    expect(points(same.meshes['garment.boots'])).toEqual(points(h.meshes['garment.boots']));
    h.dispose();
    same.dispose();
  }, 120_000);

  it('keeps settled trousers outside the shoe, and gives them back', () => {
    const h = make({ 'outfit.shoes': 'laced-boots' }), before = points(h.meshes['garment.trousers']);
    // Cloth that sagged inwards at the ankle, as a settle without the shoe would leave it.
    const loose = before.slice();
    for (let i = 0; i < loose.length; i += 3) if (loose[i + 1] < 0.2) loose[i + 2] -= 0.01;
    expect(applyNedoDrape(h, { source: nedoSource(h), report: {} as never, positions: { 'garment.trousers': encodeWords(loose) } })).toBe(true);
    const legs = beyond(h, 'garment.trousers', 1, 0.02);
    expect(legs.near).toBeGreaterThan(10);
    expect(legs.wrong).toBe(0);
    resetNedoDrape(h);
    const after = points(h.meshes['garment.trousers']);
    expect(Math.max(...after.map((x, i) => Math.abs(x - before[i])))).toBeLessThan(1e-5);
    h.dispose();
  }, 120_000);

  it('is painted as leather and exported as boots', async () => {
    const h = make({ 'outfit.shoes': 'laced-boots' }), kinds = Object.fromEntries(paintableMeshes(h).map(({ mesh, kind }) => [mesh.name, kind]));
    expect(kinds['garment.boots']).toBe('leather');
    expect(kinds['garment.boots.sole']).toBe('leather');
    expect(kinds['garment.boots.laces']).toBeUndefined();
    expect(figureScene(h).surfaces.filter((s) => s.formed).map((s) => s.id).sort()).toEqual(['garment.boots', 'garment.boots.sole']);
    expect((await exportVdtmProfile(h)).glb.byteLength).toBeGreaterThan(10_000);
    h.dispose();
  }, 120_000);
});
