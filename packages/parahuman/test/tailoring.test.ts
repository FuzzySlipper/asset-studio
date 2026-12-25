import './node-file-reader';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Vector3, type Mesh } from 'three';
import { applyNedoDrape, createHuman, exportVdtmProfile, nedoSource, resetNedoDrape, type HumanModel, type HumanParams } from '../src/index';
import { encodeWords } from '../src/nedo';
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
});
