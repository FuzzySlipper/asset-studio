import './node-file-reader';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Vector3, type Mesh, type MeshStandardMaterial } from 'three';
import { applyNedoDrape, createHuman, exportVdtmProfile, nedoSource, resetNedoDrape, type HumanModel, type HumanParams } from '../src/index';
import { encodeWords } from '../src/nedo';
import { traceEdges } from '../src/paint/edges';
import { figureScene } from '../src/paint/figure';
import { readRelief } from '../src/paint/relief';
import { initGnmPackFromDir, initMpfbPacksFromDir } from '../src/node';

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
let gnm: 'gnm' | 'mpfb' = 'mpfb';

beforeAll(async () => {
  await initMpfbPacksFromDir();
  if (initGnmPackFromDir()) gnm = 'gnm';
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
      const bones = new Set(garment.geometry.attributes.skinIndex.array);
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
