import './node-file-reader';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Vector3, type Mesh, type MeshStandardMaterial, type SkinnedMesh } from 'three';
import { createHuman, exportVdtmProfile, sanitizeParamPatch, type HumanModel, type HumanParams } from '../src/index';
import { SurfaceGrid, weldSurface } from '../src/cloth/geometry';
import { getBodyKernel } from '../src/kernel/body-kernel';
import type { HairMeshData } from '../src/kernel/hair';
import { buildHat, hatRoom, HATS } from '../src/kernel/hatter';
import { buildScalpHair, hairEnd, isLongHair, SCALP_HAIR, type ScalpHairOptions } from '../src/kernel/scalp-hair';
import { readShoulders } from '../src/kernel/shoulders';
import { applyNedoDrape, encodeWords, nedoSource, resetNedoDrape } from '../src/nedo';
import { bandHeight, readSkull, type Skull } from '../src/kernel/skull';
import { figureScene, paintableMeshes, paintedGarments } from '../src/paint/figure';
import { DEFAULT_PARAMS } from '../src/params';
import { initGnmPackFromDir, initMetaHumanPackFromDir, initMpfbPacksFromDir } from '../src/node';

const SHORT = SCALP_HAIR.filter((s) => !isLongHair(s)), LONG = SCALP_HAIR.filter(isLongHair);
const BODIES = ['gnm', 'metahuman', 'mpfb'] as const;
const make = (params: Partial<HumanParams>): HumanModel => createHuman({
  params: { 'frame.basis': 'gnm', 'outfit.top': 'none', 'outfit.bottom': 'none', 'outfit.shoes': 'barefoot', 'outfit.belt': 'none', ...params }, quality: 'low', textures: false,
});
const headOf = (basis: string, params: Partial<HumanParams> = {}): Skull => readSkull(getBodyKernel(basis).evaluateMorph({ ...DEFAULT_PARAMS, ...params, 'frame.basis': basis as HumanParams['frame.basis'] }));
/** Average width in millimetres of the strip along the parting that no lock covers. */
const bareParting = (skull: Skull, [locks, scalp]: HairMeshData[], part: number): number => {
  const { centre, half: [a, b, c] } = skull;
  const top = ({ positions: q, indices }: HairMeshData, u: number[]): number => {
    let far = 0;
    for (let i = 0; i < indices.length; i += 3) {
      const [o, e, f] = [0, 1, 2].map((k) => [0, 1, 2].map((d) => q[indices[i + k] * 3 + d] - (k ? q[indices[i] * 3 + d] : centre[d])));
      const h = [u[1] * f[2] - u[2] * f[1], u[2] * f[0] - u[0] * f[2], u[0] * f[1] - u[1] * f[0]], det = e[0] * h[0] + e[1] * h[1] + e[2] * h[2];
      if (Math.abs(det) < 1e-14) continue;
      const v = -(o[0] * h[0] + o[1] * h[1] + o[2] * h[2]) / det, g = [-(o[1] * e[2] - o[2] * e[1]), -(o[2] * e[0] - o[0] * e[2]), -(o[0] * e[1] - o[1] * e[0])], w = (u[0] * g[0] + u[1] * g[1] + u[2] * g[2]) / det;
      if (v >= 0 && w >= 0 && v + w <= 1) far = Math.max(far, (f[0] * g[0] + f[1] * g[1] + f[2] * g[2]) / det);
    }
    return far;
  };
  const places = [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7];
  return places.reduce((sum, z) => {
    let wide = 1;
    for (const s of [-1, 1]) for (let mm = 1; mm < 30; mm++) {
      const x = part * a * 0.95 * (0.85 + 0.15 * z) + (s * mm) / 1000, d = [x, b * Math.sqrt(1 - (x / a) ** 2 - z * z), z * c], l = Math.hypot(...d), u = d.map((v) => v / l);
      if (top(locks, u) > top(scalp, u)) break;
      wide++;
    }
    return sum + wide / places.length;
  }, 0) / skull.size;
};
const tris = (parts: HairMeshData[]): number => parts.reduce((n, p) => n + p.indices.length / 3, 0);

describe('hair grown from the scalp and hats formed on the head', () => {
  beforeAll(async () => {
    await initMpfbPacksFromDir();
    initGnmPackFromDir();
    initMetaHumanPackFromDir();
  });
  // Building figures keeps the process busy; let the test runner get a word in.
  afterEach(() => new Promise<void>((done) => void setTimeout(done, 20)));

  it.each(BODIES)('grows every style on the %s head, facing outwards and light enough for a game', (basis) => {
    const skull = headOf(basis), most = { low: 7_000, medium: 16_000, high: 48_000 };
    for (const style of SHORT) for (const quality of ['low', 'medium', 'high'] as const) {
      const start = performance.now(), parts = buildScalpHair(skull, { style, quality }), name = `${style} ${quality}`;
      if (process.env.HAIR_REPORT) console.log(basis, name, tris(parts), `${Math.round(performance.now() - start)} ms`, skull.ear);
      expect(tris(parts), name).toBeLessThan(most[quality]);
      for (const p of parts) {
        expect([...p.positions, ...p.normals].every(Number.isFinite), `${name} ${p.name}`).toBe(true);
        expect(Math.max(...p.colors), name).toBeLessThanOrEqual(1);
        let along = 0;
        for (let i = 0; i < p.indices.length; i += 3) {
          const [a, b, c] = [0, 1, 2].map((k) => p.indices[i + k] * 3), q = p.positions, e = [0, 1, 2].map((k) => q[b + k] - q[a + k]), f = [0, 1, 2].map((k) => q[c + k] - q[a + k]);
          const n = [0, 1, 2].map((k) => p.normals[a + k] + p.normals[b + k] + p.normals[c + k]);
          if ((e[1] * f[2] - e[2] * f[1]) * n[0] + (e[2] * f[0] - e[0] * f[2]) * n[1] + (e[0] * f[1] - e[1] * f[0]) * n[2] >= -1e-12) along++;
        }
        expect(along / (p.indices.length / 3), `${name} ${p.name} faces the way it is lit`).toBeGreaterThan(0.93);
      }
    }
  });

  it.each(BODIES)('covers the whole scalp of the %s head and leaves the face free', (basis) => {
    const skull = headOf(basis), { centre, high, eyeY } = skull;
    for (const style of SHORT) for (const quality of ['low', 'high'] as const) {
      const [locks, scalp] = buildScalpHair(skull, { style, quality }), grid = new SurfaceGrid(scalp.positions, scalp.indices, 0.03, 0.03), name = `${style} ${quality}`;
      let bare = 0, seen = 0;
      for (let a = 0; a < 72; a++) for (let e = 0.45; e < 1.5; e += 0.1) {
        const turn = (a / 72) * 2 * Math.PI, p = skull.on([Math.sin(turn) * Math.cos(e), Math.sin(e), Math.cos(turn) * Math.cos(e)]);
        // From the front, scalp starts above the forehead.
        if (p[1] < eyeY + 0.85 * high) continue;
        seen++;
        const hit = grid.query(...p);
        if (!hit || hit.height > 0.0005) { bare++; if (process.env.HAIR_REPORT) console.log('BARE', basis, name, a * 5, e.toFixed(2), hit?.height, hit?.distance, skull.radius(p.map((v, k) => v - centre[k]) as [number, number, number])); }
      }
      expect(seen).toBeGreaterThan(100);
      expect(bare, name).toBe(0);
      let face = 0;
      for (let i = 0; i < locks.positions.length; i += 3) {
        const [x, y, z] = [0, 1, 2].map((k) => locks.positions[i + k]);
        if (z > centre[2] + 0.75 * skull.half[2] && y < eyeY + 0.1 * high && Math.abs(x) < 0.45 * skull.half[0]) face++;
      }
      expect(face, name).toBe(0);
    }
  });

  it.each(BODIES)('starts the locks close to the parting on the %s head', (basis) => {
    const skull = headOf(basis);
    for (const [style, part] of [['short', 0.42], ['side-parted', 0.42], ['low-bun', 0]] as const) {
      const bare = bareParting(skull, buildScalpHair(skull, { style, quality: 'medium' }), part);
      if (process.env.HAIR_REPORT) console.log('PART', basis, style, bare.toFixed(1), 'mm');
      expect(bare, style).toBeLessThan(9);
    }
  });

  it('takes parting, length, wave and hairline, and sizes itself to the head', () => {
    const skull = headOf('gnm'), grow = (o: object) => buildScalpHair(skull, { style: 'side-parted', quality: 'low', ...o });
    const lowest = (p: HairMeshData): number => p.positions.reduce((m, y, i) => (i % 3 === 1 ? Math.min(m, y) : m), Infinity);
    const plain = grow({});
    expect(grow({ part: 'left' })[0].positions).toEqual(plain[0].positions);
    for (const change of [{ part: 'right' }, { part: 'swept' }, { wave: 1 }, { recede: 1 }, { volume: 1 }]) expect(grow(change)[0].positions, JSON.stringify(change)).not.toEqual(plain[0].positions);
    expect(lowest(grow({ length: 1.4 })[0])).toBeLessThan(lowest(grow({ length: 0.55 })[0]) - 0.01);
    const child = headOf('gnm', { 'frame.height': 1.2 });
    expect(child.size).toBeLessThan(skull.size);
    const width = (p: HairMeshData): number => p.positions.reduce((m, x, i) => (i % 3 === 0 ? Math.max(m, x) : m), 0);
    expect(width(buildScalpHair(child, { style: 'short' })[0]) / child.half[0]).toBeCloseTo(width(buildScalpHair(skull, { style: 'short' })[0]) / skull.half[0], 0.7);
  });

  it.each(BODIES)('lays the bun on the %s head', (basis) => {
    const skull = headOf(basis);
    for (const [quality, rings, sides] of [['low', 26, 3], ['medium', 40, 4], ['high', 64, 6]] as const) {
      // The three strands of the coil come last. On every side of it something reaches down to the hair.
      const p = buildScalpHair(skull, { style: 'low-bun', quality })[0].positions, coil = Array.from(p.slice(-3 * 3 * (rings + 1) * (sides + 1)));
      const at = coil.reduce((m, x, i) => { m[i % 3] += (3 * x) / coil.length; return m; }, [0, 0, 0]), low = new Array<number>(8).fill(Infinity);
      for (let i = 0; i < coil.length; i += 3) {
        const side = Math.floor(((Math.atan2(coil[i + 1] - at[1], coil[i] - at[0]) / (2 * Math.PI) + 1) % 1) * 8);
        low[side] = Math.min(low[side], skull.over([coil[i], coil[i + 1], coil[i + 2]]) / skull.size);
      }
      expect(Math.max(...low)).toBeLessThan(0.02);
      expect(Math.min(...low)).toBeGreaterThan(0);
    }
  });

  it.each(BODIES)('keeps the hair of the %s head inside every hat', (basis) => {
    const skull = headOf(basis);
    for (const shape of HATS) {
      const opts = { style: shape, quality: 'medium' as const }, room = hatRoom(skull, opts), [felt, band, lining] = buildHat(skull, opts);
      expect(tris([felt, band, lining]), shape).toBeLessThan(3_000);
      const w = weldSurface(felt.positions, felt.indices), grid = new SurfaceGrid(w.points, w.tris, 0.03, 0.02);
      // The felt is one sheet from the crease of the crown to the inner edge of the brim.
      for (const style of SHORT) for (const part of buildScalpHair(skull, { style, quality: 'medium', hat: room, volume: 1, wave: 1 })) {
        let through = 0;
        for (let i = 0; i < part.positions.length; i += 3) {
          const p = [0, 1, 2].map((k) => part.positions[i + k]) as [number, number, number];
          if (p[1] < bandHeight(skull, room, p[2]) + 0.008) continue;
          const hit = grid.query(...p);
          if (hit && hit.height > 0.0005) through++;
        }
        expect(through, `${style} under ${shape}: ${part.name}`).toBe(0);
      }
      for (const uv of felt.uvs) { expect(uv).toBeGreaterThanOrEqual(0); expect(uv).toBeLessThanOrEqual(1); }
    }
  });

  it.each(BODIES)('keeps the crown over the %s head however low it is asked for, the ribbons outside the felt and the lining inside', (basis) => {
    const skull = headOf(basis), high = (p: HairMeshData): number => p.positions.reduce((m, y, i) => (i % 3 === 1 ? Math.max(m, y) : m), -Infinity);
    for (const style of HATS) {
      const [plain, tall] = [1, 1.5].map((crown) => buildHat(skull, { style, crown })[0]);
      expect(high(tall), style).toBeGreaterThan(high(plain) + 0.03);
      for (const crown of [0.5, 1]) for (const brim of [0.4, 1, 1.6]) for (const quality of ['low', 'medium'] as const) {
        const [felt, band, lining] = buildHat(skull, { style, crown, brim, quality }), w = weldSurface(felt.positions, felt.indices), grid = new SurfaceGrid(w.points, w.tris, 0.03, 0.02), name = `${style} ${crown} ${brim} ${quality}`;
        let through = 0;
        for (let i = 0; i < 24; i++) for (let k = 0; k < 12; k++) {
          const t = (i / 24) * 2 * Math.PI, e = 0.5 + (1.07 * k) / 11, hit = grid.query(...skull.on([Math.sin(t) * Math.cos(e), Math.sin(e), Math.cos(t) * Math.cos(e)]));
          if (hit && hit.height > 0) through++;
        }
        expect(through, name).toBe(0);
        for (let i = 0; i < lining.positions.length; i += 3) if (lining.positions[i + 1] > bandHeight(skull, hatRoom(skull, { style }), lining.positions[i + 2]) + 0.002) {
          expect(grid.query(...([0, 1, 2].map((k) => lining.positions[i + k]) as [number, number, number]))!.height, name).toBeLessThan(0);
        }
        // Only the edges of a bow or a ribbon are tucked in.
        let sunk = 0;
        for (let t = 0; t < band.indices.length; t += 3) {
          const mid = [0, 1, 2].map((k) => [0, 1, 2].reduce((s, v) => s + band.positions[band.indices[t + v] * 3 + k] / 3, 0)) as [number, number, number], hit = grid.query(...mid);
          if (hit && hit.height < -0.0004) sunk++;
        }
        expect(sunk / (band.indices.length / 3), name).toBeLessThan(0.2);
        for (const uv of band.uvs) { expect(uv).toBeGreaterThanOrEqual(0); expect(uv).toBeLessThanOrEqual(1); }
      }
    }
  }, 60_000);

  it('keeps loose hair from coming up through the brim', async () => {
    for (const basis of ['gnm', 'metahuman'] as const) for (const shape of HATS) {
      const h = make({ 'frame.basis': basis, 'body.gender': 0, 'style.hairStyle': 'loose', 'outfit.hat': shape }), skull = readSkull(h.kernel.evaluateMorph(h.params)), room = hatRoom(skull, { style: shape });
      const felt = h.meshes['garment.hat'].geometry, w = weldSurface(Float32Array.from(felt.attributes.position.array), Uint32Array.from(felt.index!.array)), grid = new SurfaceGrid(w.points, w.tris, 0.03, 0.02), p = h.meshes['hair.main'].geometry.attributes.position;
      let through = 0;
      for (let v = 0; v < p.count; v++) {
        if (p.getY(v) < bandHeight(skull, room, p.getZ(v))) continue;
        const hit = grid.query(p.getX(v), p.getY(v), p.getZ(v));
        if (hit && hit.height > 0.0005) through++;
      }
      expect(through, `${shape} on ${basis}`).toBe(0);
      h.dispose();
      await new Promise((r) => setTimeout(r, 5));
    }
  }, 60_000);

  it('wears hair and hat on the head bone, hides them for first person, and exports them by name', async () => {
    const h = make({ 'style.hairStyle': 'side-parted', 'outfit.hat': 'top-hat' }), names = ['hair.main', 'hair.scalp', 'garment.hat', 'garment.hat.band', 'garment.hat.lining'];
    const head = h.skeleton.skeleton.bones.findIndex((b) => b.name === 'head');
    for (const n of names) {
      const { skinIndex, skinWeight } = (h.meshes[n] as SkinnedMesh).geometry.attributes;
      for (let v = 0; v < skinIndex.count; v += 7) { expect(skinIndex.getX(v)).toBe(head); expect(skinWeight.getX(v)).toBe(1); }
    }
    const parts = new Set((await exportVdtmProfile(h)).metadata.part_ranges.map((p) => p.garmentName));
    expect(parts.has('hat')).toBe(true);
    expect(parts.has('hair')).toBe(true);
    h.setHeadless(true);
    for (const n of names) expect(h.meshes[n].visible, n).toBe(false);
    h.setHeadless(false);
    for (const n of names) expect(h.meshes[n].visible, n).toBe(true);
    h.dispose();
  });

  it('changes colours without making the figure again, and leaves simple hair and saved figures as they were', () => {
    const h = make({ 'style.hairStyle': 'crop', 'outfit.hat': 'wide-brim' }), hat = h.meshes['garment.hat'];
    h.update({ 'outfit.hatColor': '#6d5a45', 'outfit.hatBandColor': '#4c1f22' });
    expect(h.meshes['garment.hat']).toBe(hat);
    expect(((hat as Mesh).material as MeshStandardMaterial).color.getHexString()).toBe('6d5a45');
    expect(h.meshes['hair.scalp']).toBeUndefined();
    // Cropped hair was not grown for the hat, so it is pressed flat.
    const skull = readSkull(h.kernel.evaluateMorph(h.params)), room = hatRoom(skull, { style: 'wide-brim' }), p = h.meshes['hair.main'].geometry.attributes.position;
    for (let v = 0; v < p.count; v++) if (p.getY(v) > bandHeight(skull, room, p.getZ(v)) + 0.004) {
      const d = [p.getX(v) - skull.centre[0], p.getY(v) - skull.centre[1], p.getZ(v) - skull.centre[2]], l = Math.hypot(...d);
      expect(l - skull.radius([d[0] / l, d[1] / l, d[2] / l])).toBeLessThan(room.room);
    }
    h.dispose();
    const old = make({ 'style.hairStyle': 'crop' });
    expect(Object.keys(old.meshes).some((n) => n.startsWith('garment.hat'))).toBe(false);
    old.dispose();
    expect(sanitizeParamPatch({ 'style.hairStyle': 'low-bun', 'outfit.hat': 'top-hat' }).adjusted).toEqual([]);
  });

  it.each(HATS)('gives the painter a %s without folds in its layout', (shape) => {
    const h = make({ 'style.hairStyle': 'low-bun', 'outfit.hat': shape }), painted = paintableMeshes(h).map((m) => m.mesh.name);
    expect(painted).toContain('garment.hat');
    expect(painted.some((n) => n.startsWith('hair') || n.endsWith('.lining'))).toBe(false);
    expect(paintedGarments(h).filter((g) => g.slot === 'hat')).toHaveLength(1);
    const s = figureScene(h).surfaces.find((q) => q.id === 'garment.hat')!, cell = 256, owner = new Int32Array(cell * cell).fill(-1);
    let shared = 0, used = 0;
    for (let t = 0; t < s.index.length; t += 3) {
      const [a, b, c] = [0, 1, 2].map((k) => [s.uv[s.index[t + k] * 2] * cell, s.uv[s.index[t + k] * 2 + 1] * cell]), side = (p: number[], q: number[], x: number, y: number) => (q[0] - p[0]) * (y - p[1]) - (q[1] - p[1]) * (x - p[0]);
      const area = side(a, b, c[0], c[1]);
      if (Math.abs(area) < 1e-9) continue;
      for (let y = Math.floor(Math.min(a[1], b[1], c[1])); y <= Math.max(a[1], b[1], c[1]); y++) for (let x = Math.floor(Math.min(a[0], b[0], c[0])); x <= Math.max(a[0], b[0], c[0]); x++) {
        if ([side(a, b, x + 0.5, y + 0.5), side(b, c, x + 0.5, y + 0.5), side(c, a, x + 0.5, y + 0.5)].some((v) => v / area <= 1e-6)) continue;
        used++;
        if (owner[y * cell + x] >= 0) shared++;
        owner[y * cell + x] = t;
      }
    }
    expect(used).toBeGreaterThan(5_000);
    expect(shared).toBe(0);
    h.dispose();
  });

  const DRESSED = { 'outfit.top': 'shirt', 'outfit.neckline': 'standing', 'outfit.cloak': 'coat', 'outfit.lapels': 'notched' } as const;
  it.each(BODIES)('lays long hair on the shoulders of the %s body and over its coat, not through it', (basis) => {
    const h = make({ ...DRESSED, 'frame.basis': basis, 'style.hairStyle': 'loose' }), skull = readSkull(h.kernel.evaluateMorph(h.params)), high = { low: 12_000, medium: 23_000, high: 53_000 };
    const worn = ['body.skin', 'garment.shirt', 'garment.coat'].map((n) => h.meshes[n].geometry), start = performance.now(), ground = readShoulders(skull, worn, hairEnd(skull, 'one-braid', 1.4)), took = performance.now() - start;
    if (process.env.HAIR_REPORT) console.log(basis, 'shoulders', `${Math.round(took)} ms`, ground.ridge, skull.centre[2]);
    // Everything worn, by where it is seen from straight ahead: a point is inside with some of it before and some behind.
    const cells = new Map<number, number[][]>(), key = (i: number, j: number): number => i * 10_000 + j;
    for (const { attributes, index } of worn) for (let t = 0, p = attributes.position; t < index!.count; t += 3) {
      const q = [0, 1, 2].flatMap((k) => { const v = index!.getX(t + k); return [p.getX(v), p.getY(v), p.getZ(v)]; }), range = (k: number): number[] => [q[k], q[k + 3], q[k + 6]].map((x) => Math.floor(x / 0.01) + 500).sort((a, b) => a - b);
      const x = range(0), y = range(1);
      for (let i = x[0]; i <= x[2]; i++) for (let j = y[0]; j <= y[2]; j++) cells.set(key(i, j), [...(cells.get(key(i, j)) ?? []), q]);
    }
    const inside = ([x, y, z]: number[]): boolean => {
      let front = -Infinity, back = Infinity;
      for (const [ax, ay, az, bx, by, bz, cx, cy, cz] of cells.get(key(Math.floor(x / 0.01) + 500, Math.floor(y / 0.01) + 500)) ?? []) {
        const area = (bx - ax) * (cy - ay) - (cx - ax) * (by - ay), u = ((x - ax) * (cy - ay) - (cx - ax) * (y - ay)) / area, v = ((bx - ax) * (y - ay) - (x - ax) * (by - ay)) / area;
        if (!(u >= 0 && v >= 0 && u + v <= 1)) continue;
        const at = az + u * (bz - az) + v * (cz - az);
        front = Math.max(front, at);
        back = Math.min(back, at);
      }
      return z < front - 0.002 && z > back + 0.002;
    };
    for (const style of LONG) for (const quality of ['low', 'medium', 'high'] as const) for (const more of (quality === 'low' ? [{}, { fall: 'front', length: 1.4, wave: 1 }, { fall: 'behind', length: 0.55, volume: 1 }] : [{}]) as Partial<ScalpHairOptions>[]) {
      const from = performance.now(), parts = buildScalpHair(skull, { style, quality, ground, headBone: 5000, ...more }), name = `${basis} ${style} ${quality} ${JSON.stringify(more)}`, took = performance.now() - from;
      expect(tris(parts), name).toBeLessThan(high[quality]);
      // A side of a lock with no width across the texture shows one column of it, whose strands end in steps.
      const { indices: t, uvs } = parts[0];
      let blank = 0;
      for (let i = 0; i < t.length; i += 3) if (uvs[t[i] * 2] === uvs[t[i + 1] * 2] && uvs[t[i] * 2] === uvs[t[i + 2] * 2]) blank++;
      expect(blank, name).toBe(0);
      const [locks] = parts, { ids, shares } = locks.bones!, end = hairEnd(skull, style, more.length), count = locks.positions.length / 3;
      if (quality !== 'low') continue;
      let through = 0, below = 0, lowest = Infinity, wrong = 0;
      for (let v = 0; v < count; v++) {
        const p = [0, 1, 2].map((k) => locks.positions[v * 3 + k]) as [number, number, number], own = [...ids.subarray(v * 8, v * 8 + 8)].reduce((n, id, k) => n + (id === 5000 ? shares[v * 8 + k] : 0), 0);
        lowest = Math.min(lowest, p[1]);
        if (Math.abs(shares.subarray(v * 8, v * 8 + 8).reduce((a, b) => a + b, 0) - 1) > 1e-4) wrong++;
        // The head carries what is on it, and nothing that lies on the shoulders.
        if (p[1] > skull.eyeY && own < 0.999) wrong++;
        if (p[1] > skull.eyeY - 0.8 * skull.high) continue;
        below++;
        if (p[1] < ground.ridge.y && own > 0.3) wrong++;
        if (inside(p)) through++;
      }
      if (process.env.HAIR_REPORT) console.log(name, tris(parts), `${Math.round(took)} ms`, 'through', ((100 * through) / below).toFixed(2), 'end', (lowest - end).toFixed(3));
      expect(wrong, name).toBe(0);
      expect(below, name).toBeGreaterThan(200);
      expect(through / below, name).toBeLessThan(0.02);
      expect(Math.abs(lowest - end), name).toBeLessThan(0.04);
    }
    h.dispose();
  }, 120_000);

  it('lets long hair follow the head above and the body below, and lays it again when the cloth settles', async () => {
    const h = make({ ...DRESSED, 'style.hairStyle': 'one-braid' }), mesh = h.meshes['hair.main'] as SkinnedMesh, { position } = mesh.geometry.attributes, spot = new Vector3();
    const all = (): Vector3[] => { h.root.updateMatrixWorld(true); h.skeleton.skeleton.update(); return Array.from({ length: position.count }, (_, v) => mesh.applyBoneTransform(v, spot.fromBufferAttribute(position, v)).clone()); };
    h.setPose({ rotations: {} });
    const still = all();
    h.setPose({ rotations: { neck: [0, 25, 0], head: [0, 35, 0] } });
    const turned = all(), order = [...still.keys()].sort((a, b) => still[a].y - still[b].y), moved = (of: number[]): number => of.reduce((n, v) => n + still[v].distanceTo(turned[v]), 0) / of.length;
    expect(moved(order.slice(0, 200))).toBeLessThan(0.01);
    expect(moved(order.slice(-200))).toBeGreaterThan(0.04);
    const hair = Object.keys(h.meshes).filter((n) => /^hair\.(main|tie)$/.test(n)), before = hair.map((n) => h.meshes[n].geometry), mean = (g: Mesh['geometry']): number => { const p = g.attributes.position; let z = 0; for (let v = 0; v < p.count; v++) z += p.getZ(v); return z / p.count; };
    expect(hair).toHaveLength(2);
    const out = Float32Array.from(h.meshes['garment.coat'].geometry.attributes.position.array, (x, i) => (i % 3 === 2 ? x - 0.05 : x));
    expect(applyNedoDrape(h, { source: nedoSource(h), report: {} as never, positions: { 'garment.coat': encodeWords(out) } })).toBe(true);
    expect(mean(h.meshes['hair.main'].geometry) - mean(before[0])).toBeLessThan(-0.005);
    resetNedoDrape(h);
    hair.forEach((n, k) => expect(h.meshes[n].geometry).toBe(before[k]));
    expect((await exportVdtmProfile(h)).metadata.part_ranges.filter((p) => p.garmentName === 'hair').map((p) => p.name)).toEqual(expect.arrayContaining(hair));
    h.setHeadless(true);
    for (const n of hair) expect(h.meshes[n].visible, n).toBe(false);
    h.dispose();
  }, 60_000);
});
