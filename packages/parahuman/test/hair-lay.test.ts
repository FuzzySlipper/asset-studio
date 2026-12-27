/// <reference types="@webgpu/types" />
import './node-file-reader';
import { beforeAll, describe, expect, it } from 'vitest';
import type { MeshPhysicalMaterial, SkinnedMesh } from 'three';
import { createHuman, type HumanModel, type HumanParams } from '../src/index';
import { openClothDevice } from '../src/cloth/index';
import { settleStrips, stripMesh } from '../src/cloth/hair';
import { stripsOf } from '../src/kernel/builder';
import { SCALP_HAIR } from '../src/kernel/scalp-hair';
import { applyNedoDrape, encodeWords, hostNedoRunner, nedoSource, resetNedoDrape, settleHair, type NedoDrape } from '../src/nedo';
import { initGnmPackFromDir, initMpfbPacksFromDir } from '../src/node';

const make = (params: Partial<HumanParams> = {}, more: { quality?: 'low' | 'medium'; textures?: boolean } = {}): HumanModel => createHuman({
  params: { 'frame.basis': 'gnm', 'outfit.top': 'shirt', 'outfit.bottom': 'trousers', 'outfit.shoes': 'barefoot', 'outfit.belt': 'none', 'style.hairStyle': 'loose', ...params }, quality: 'low', textures: false, ...more,
});
const points = (h: HumanModel): Float32Array => Float32Array.from(h.meshes['hair.main'].geometry.attributes.position.array);
const farthest = (a: Float32Array, b: Float32Array): number => { let far = 0; for (let i = 0; i < a.length; i += 3) far = Math.max(far, Math.hypot(a[i] - b[i], a[i + 1] - b[i + 1], a[i + 2] - b[i + 2])); return far; };
// Dawn aborts the process if its entry object is collected.
let gpu: GPU | undefined;

describe('loose hair laid down once', () => {
  beforeAll(async () => {
    await initMpfbPacksFromDir();
    initGnmPackFromDir();
  });

  it('hangs as many strips at every quality, and none for other styles', () => {
    const low = make(), medium = make({}, { quality: 'medium' }), a = stripsOf(low.meshes)!, b = stripsOf(medium.meshes)!;
    expect(a.strips.length).toBeGreaterThan(40);
    expect(b.strips).toHaveLength(a.strips.length);
    a.strips.forEach((s, k) => expect(Math.hypot(...s.path[0].map((x, c) => x - b.strips[k].path[0][c]))).toBeLessThan(0.02));
    const { rest, start, tris, pinned } = stripMesh(a);
    expect([...rest, ...start].every(Number.isFinite)).toBe(true);
    expect(Math.max(...tris)).toBe(rest.length / 3 - 1);
    // What the head holds starts where it hangs. The rest is let go a little way off.
    pinned.forEach((held, v) => { if (held) expect(farthest(rest.subarray(v * 3, v * 3 + 3), start.subarray(v * 3, v * 3 + 3))).toBeLessThan(1e-6); });
    expect(farthest(rest, start)).toBeGreaterThan(0.01);
    expect(farthest(rest, start)).toBeLessThan(0.05);
    for (const style of ['short', 'one-braid'] as const) { const h = make({ 'style.hairStyle': style }); expect(stripsOf(h.meshes), style).toBeNull(); h.dispose(); }
    low.dispose();
    medium.dispose();
  }, 60_000);

  it('goes along with the strips, is kept with the clothes, and is left out when the hair has changed', async () => {
    const h = make(), before = points(h), grown = h.meshes['hair.main'].geometry;
    const host = hostNedoRunner(async (body) => {
      const { hair } = JSON.parse(body);
      expect(typeof hair.ground.points).toBe('string');
      return { moved: hair.strips.map((s: { path: unknown[]; held: number }) => s.path.map((_, i) => [0, 0, i < s.held + 10 ? 0 : -0.03])), report: {} };
    });
    const hair = (await settleHair(h, host))!, laid = points(h);
    expect(laid).toHaveLength(before.length);
    expect(farthest(laid, before)).toBeGreaterThan(0.015);
    expect(farthest(laid, before)).toBeLessThan(0.08);
    const drape: NedoDrape = JSON.parse(JSON.stringify({ source: nedoSource(h), report: {}, positions: { 'garment.shirt': encodeWords(Float32Array.from(h.meshes['garment.shirt'].geometry.attributes.position.array)) }, hair }));
    resetNedoDrape(h);
    expect(h.meshes['hair.main'].geometry).toBe(grown);
    // The clothes alone move the hair too, so compare with those.
    const worn = (figure: HumanModel, over: NedoDrape): Float32Array => { expect(applyNedoDrape(figure, over)).toBe(true); return points(figure); };
    const kept = worn(h, drape), without = worn(h, { ...drape, hair: undefined });
    expect(farthest(kept, without)).toBeGreaterThan(0.015);
    expect(worn(h, drape)).toEqual(kept);
    h.dispose();
    const other = make({ 'style.hairLength': 0.7 });
    expect(worn(other, drape)).toEqual(worn(other, { ...drape, hair: undefined }));
    await expect(settleHair(other, hostNedoRunner(async () => ({ moved: [], report: {} })))).rejects.toThrow('Incomplete hair');
    other.dispose();
  }, 60_000);

  it('has single strands and a highlight across them in every style, and fades only where hair is loose', () => {
    for (const style of SCALP_HAIR) {
      const h = make({ 'style.hairStyle': style }, { textures: true }), mesh = h.meshes['hair.main'] as SkinnedMesh, m = mesh.material as MeshPhysicalMaterial, { tangent, normal, color } = mesh.geometry.attributes, index = mesh.geometry.index!;
      expect(m, style).toMatchObject({ alphaTest: 0.5, anisotropy: 0.7 });
      expect(m.normalMap, style).toBeTruthy();
      const at = (a: typeof tangent, v: number): number[] => [a.getX(v), a.getY(v), a.getZ(v)], dot = (a: number[], b: number[]): number => a.reduce((s, x, c) => s + x * b[c], 0);
      let wrong = 0, turned = 0, solid = 0;
      for (let v = 0; v < tangent.count; v++) {
        const t = at(tangent, v);
        if (!(Math.abs(Math.hypot(...t) - 1) < 1e-3 && Math.abs(dot(t, at(normal, v))) < 1e-2 && Math.abs(tangent.getW(v)) === 1)) wrong++;
        if (color.getW(v) > 0.999) solid++;
      }
      // Opposite directions at two corners cancel out between them, which shows as a white line.
      for (let i = 0; i < index.count; i += 3) for (let k = 0; k < 3; k++) if (dot(at(tangent, index.getX(i + k)), at(tangent, index.getX(i + (k + 1) % 3))) < -0.9) turned++;
      expect(wrong, style).toBe(0);
      expect(turned / index.count, style).toBeLessThan(0.01);
      expect(solid / color.count, style).toBeGreaterThan(0.05);
      expect(solid / color.count, style).toBeLessThan(0.95);
      h.dispose();
    }
    const plain = make({ 'style.hairStyle': 'crop' }, { textures: true });
    expect((plain.meshes['hair.main'].material as Partial<MeshPhysicalMaterial>).anisotropy ?? 0).toBe(0);
    plain.dispose();
  }, 90_000);

  it('comes to rest on the clothes, near where it hung', async ({ skip }) => {
    const { create, globals } = await import('webgpu');
    Object.assign(globalThis, globals);
    gpu = create([]) as GPU;
    const found = await openClothDevice(gpu);
    if (!found) return skip('no WebGPU adapter');
    const h = make(), hair = stripsOf(h.meshes)!, { moved, report } = await settleStrips(hair, {}, { device: found.device });
    expect(report.droppedContacts).toBe(0);
    let far = 0;
    moved.forEach((strip, k) => strip.forEach((d, i) => { const l = Math.hypot(...d); far = Math.max(far, l); if (i < hair.strips[k].held) expect(l).toBeLessThan(1e-4); }));
    expect(far).toBeGreaterThan(0.01);
    expect(far).toBeLessThan(0.12);
    found.device.destroy();
    h.dispose();
  }, 90_000);
});
