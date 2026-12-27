import './node-file-reader';
import { beforeAll, describe, expect, it } from 'vitest';
import { DataTexture, Mesh, MeshStandardMaterial, SphereGeometry, type MeshPhysicalMaterial } from 'three';
import { createHuman, exportGLB, type HumanModel } from '../src/index';
import { initGnmPackFromDir, initMpfbPacksFromDir } from '../src/node';
import {
  defaultPaint, figureScene, LivePainter, ownMaterial, PAINT_STYLES, PaintCoat, paintFigure, readFigure, readPaintSettings, resolveDials,
  type PaintedSurface, type PaintFrame, type PaintScene, type PaintSurface, type Vec3,
} from '../src/paint/index';
import { hexToSrgb, srgbToLab } from '../src/paint/color';
import { behindRim } from '../src/paint/hairline';
import { paintLocks } from '../src/paint/locks';

const SMALL = { skinSize: 512, wearSize: 256, sliceMs: 1e9 };
const frame: PaintFrame = {
  eyeL: [0.03, 1.6, 0.08], eyeR: [-0.03, 1.6, 0.08], eyeRadius: 0.012, noseTipY: 1.56, mouthY: 1.53, upperLipY: 1.535, lowerLipY: 1.525,
  chinY: 1.49, crownY: 1.72, limbs: [], groundY: 0, heightM: 1.75, masculine: 0.5, hair: [0.2, 0.15, 0.1], haired: false,
};

/** A plain ball stands in for a garment: the rules may not need a body. */
function ball(color: string, id = 'garment.ball'): PaintSurface {
  const g = new SphereGeometry(0.2, 48, 32);
  g.translate(0, 1, 0);
  return {
    id, kind: 'cloth', color: hexToSrgb(color),
    positions: Float32Array.from(g.getAttribute('position').array), uv: Float32Array.from(g.getAttribute('uv').array), index: Uint32Array.from(g.getIndex()!.array),
  };
}
function mean({ rgba }: PaintedSurface): Vec3 {
  const sum: Vec3 = [0, 0, 0];
  for (let i = 0; i < rgba.length; i += 4) for (let c = 0; c < 3; c++) sum[c] += rgba[i + c] / 255;
  return srgbToLab(sum.map((x) => (x * 4) / rgba.length) as Vec3);
}
async function paint(scene: PaintScene, settings = defaultPaint(), sizes = {}) {
  return (await paintFigure((await readFigure(scene))!, settings, { ...SMALL, ...sizes }))!;
}

describe('paint settings', () => {
  it('reads saved settings, holds dials to their range and drops what it does not know', () => {
    const read = readPaintSettings({ schema: 'parahuman-paint/1', style: 'fresco', seed: 4.7, dials: { size: 99, dirt: -3, folds: 0.4, glitter: 1, wear: 'lots' } });
    expect(read).toEqual({ schema: 'parahuman-paint/1', style: 'oil', seed: 4, dials: { size: 2.5, dirt: 0, folds: 0.4 } });
    expect(readPaintSettings({ schema: 'parahuman-paint/2' })).toBeNull();
    expect(readPaintSettings(undefined)).toBeNull();
  });

  it('starts beard shadow and cropped hair from the figure until they are set', () => {
    const man = { masculine: 1, haired: true };
    expect(resolveDials(defaultPaint(), man)).toMatchObject({ stubble: 0.8, crop: 0.9 });
    expect(resolveDials({ ...defaultPaint(), dials: { stubble: 0, crop: 0 } }, man)).toMatchObject({ stubble: 0, crop: 0 });
    expect(resolveDials(defaultPaint(), { masculine: 0, haired: false })).toMatchObject({ stubble: 0, crop: 0 });
  });
});

describe('brushwork', () => {
  it.each(PAINT_STYLES.map((s) => s.id))('keeps the hue that was picked in style %s', async (style) => {
    for (const color of ['#7a2f2a', '#a89f87', '#22304a']) {
      const { surfaces: [s] } = await paint({ surfaces: [ball(color)], frame }, defaultPaint(style));
      const got = mean(s), want = srgbToLab(hexToSrgb(color));
      // A lone ball stands in full light all round, so it may come out lighter than a worn garment.
      expect(got[0] - want[0]).toBeGreaterThan(-0.03);
      expect(got[0] - want[0]).toBeLessThan(0.14);
      expect(Math.hypot(got[1] - want[1], got[2] - want[2])).toBeLessThan(0.03);
      expect(s.strokes).toBeGreaterThan(200);
      for (let i = 3; i < s.rgba.length; i += 4) if (s.rgba[i] !== 255) throw new Error('paint must be opaque');
    }
  }, 60000);

  it('repeats itself for a seed and changes with it', async () => {
    const scene = { surfaces: [ball('#7a2f2a')], frame };
    const [a, b, c] = [await paint(scene), await paint(scene), await paint(scene, { ...defaultPaint(), seed: 2 })];
    expect(Buffer.compare(a.surfaces[0].rgba, b.surfaces[0].rgba)).toBe(0);
    expect(Buffer.compare(a.surfaces[0].rgba, c.surfaces[0].rgba)).not.toBe(0);
  });

  it('picks its colours up from art already on the surface', async () => {
    const size = 64, data = new Uint8Array(size * size * 4);
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) data.set(y < size / 2 ? [40, 60, 150, 255] : [170, 50, 40, 255], (y * size + x) * 4);
    const { surfaces: [s] } = await paint({ surfaces: [{ ...ball('#ffffff'), art: { width: size, height: size, data } }], frame });
    const half = (from: number): number => mean({ ...s, rgba: s.rgba.slice(from, from + s.rgba.length / 4) })[2];
    expect(half(0)).toBeLessThan(-0.04);
    expect(half((s.rgba.length * 3) / 4)).toBeGreaterThan(0.03);
  });

  it('stops when asked to', async () => {
    const figure = (await readFigure({ surfaces: [ball('#7a2f2a')], frame }))!;
    expect(await paintFigure(figure, defaultPaint(), { ...SMALL, sliceMs: 0, onProgress: () => false })).toBeNull();
  });
});

describe('painted figures', () => {
  const figures: Record<string, HumanModel> = {};
  beforeAll(async () => {
    await initMpfbPacksFromDir();
    for (const basis of initGnmPackFromDir() ? ['mpfb', 'gnm'] : ['mpfb']) {
      figures[basis] = createHuman({ quality: 'medium', clothQuality: 'low', textures: false, params: { 'frame.basis': basis, 'outfit.top': 'tunic', 'outfit.bottom': 'none', 'outfit.cloak': 'none', 'outfit.belt': 'none', 'outfit.shoes': 'barefoot', 'body.gender': basis === 'gnm' ? 1 : 0 } });
    }
    return () => Object.values(figures).forEach((h) => h.dispose());
  }, 120000);

  it('finds the lips of every body by its shape', async () => {
    for (const [basis, human] of Object.entries(figures)) {
      const scene = figureScene(human), skin = scene.surfaces.find((s) => s.id === 'body.skin')!;
      const { surfaces } = await paint({ ...scene, surfaces: [skin] }, { ...defaultPaint(), dials: { stubble: 0, flush: 0 } }, { skinSize: 1024 });
      const { size, rgba } = surfaces[0], { eyeL, eyeR, chinY, noseTipY } = scene.frame;
      // Open the jaw: the lips part where moving skin meets skin that stays, whoever painted it.
      // Not on a male MPFB2 face: its mouth landmark, and with it this shape, sits 2 cm too high.
      const skinMesh = human.meshes['body.skin'] as Mesh;
      const open = skinMesh.geometry.morphAttributes.position![skinMesh.morphTargetDictionary!.mouth_open];
      const drop = (i: number): number => open.getY(i) - skin.positions[i * 3 + 1];
      const ipd = eyeL[0] - eyeR[0], front = eyeL[2] - 0.1 * ipd;
      const chinward: number[] = [];
      const middle = [...Array(open.count).keys()].filter((i) => {
        const [x, y, z] = skin.positions.subarray(i * 3, i * 3 + 3);
        return Math.abs(x) < 0.12 * ipd && y < noseTipY && y > chinY && z > front;
      });
      const most = Math.min(...middle.map(drop));
      for (const i of middle) if (drop(i) < 0.5 * most) chinward.push(skin.positions[i * 3 + 1]);
      const mouthY = Math.max(...chinward);
      const pink = (test: (x: number, y: number, z: number) => boolean): number => {
        let sum = 0, n = 0;
        // Triangle centres: vertices are sparse between lip and chin.
        for (let t = 0; t < skin.index.length; t += 3) {
          const [a, b, c] = skin.index.subarray(t, t + 3);
          const at = (d: number): number => (skin.positions[a * 3 + d] + skin.positions[b * 3 + d] + skin.positions[c * 3 + d]) / 3;
          if (!test(at(0), at(1), at(2))) continue;
          const u = (skin.uv[a * 2] + skin.uv[b * 2] + skin.uv[c * 2]) / 3, v = (skin.uv[a * 2 + 1] + skin.uv[b * 2 + 1] + skin.uv[c * 2 + 1]) / 3;
          const o = (Math.floor(v * size) * size + Math.floor(u * size)) * 4;
          const lab = srgbToLab([rgba[o] / 255, rgba[o + 1] / 255, rgba[o + 2] / 255]);
          sum += lab[1] - lab[2];
          n++;
        }
        expect(n, `${basis}, mouth at ${mouthY}, chin at ${chinY}`).toBeGreaterThan(3);
        return sum / n;
      };
      const band = (from: number, to: number) => pink((x, y, z) => Math.abs(x) < 0.22 * ipd && y > from && y < to && z > front);
      const lip = band(mouthY - 0.1 * ipd, mouthY - 0.01 * ipd), chin = band(chinY + 0.1 * (mouthY - chinY), chinY + 0.45 * (mouthY - chinY));
      const nose = band(noseTipY - 0.05 * ipd, noseTipY + 0.15 * ipd);
      expect(lip, `${basis} lip against chin`).toBeGreaterThan(chin + 0.015);
      expect(lip, `${basis} lip against nose`).toBeGreaterThan(nose + 0.015);
      // Blush belongs on the cheekbone and stays well under the lips, or every sitter looks like a doll.
      const cheek = pink((x, y, z) => Math.abs(x) > 0.5 * ipd && Math.abs(x) < 0.9 * ipd && y > mouthY + 0.2 * ipd && y < noseTipY + 0.2 * ipd && z > front - 0.6 * ipd);
      expect(cheek, `${basis} cheek against chin`).toBeLessThan(chin + 0.012);
    }
  }, 120000);

  it('keeps clothes at the lightness that was picked, folds and all', async () => {
    for (const human of Object.values(figures)) {
      human.update({ 'outfit.topColor': '#7a2f2a' });
      const scene = figureScene(human), tunic = scene.surfaces.find((s) => s.id === 'garment.tunic')!;
      const { surfaces: [s] } = await paint(scene).then((p) => ({ surfaces: p.surfaces.filter((x) => x.id === tunic.id) }));
      let light = 0;
      for (let i = 0; i < tunic.uv.length; i += 2) {
        const o = (Math.min(s.size - 1, Math.floor(tunic.uv[i + 1] * s.size)) * s.size + Math.min(s.size - 1, Math.floor(tunic.uv[i] * s.size))) * 4;
        light += srgbToLab([s.rgba[o] / 255, s.rgba[o + 1] / 255, s.rgba[o + 2] / 255])[0] / (tunic.uv.length / 2);
      }
      expect(Math.abs(light - srgbToLab(hexToSrgb('#7a2f2a'))[0])).toBeLessThan(0.08);
    }
  }, 60000);

  it('goes on over the figure without touching its materials, and comes off again', async () => {
    const human = figures.gnm ?? figures.mpfb, mesh = human.meshes['body.skin'], own = mesh.material as MeshStandardMaterial;
    const colour = own.color.getHex(), scene = figureScene(human);
    const coat = new PaintCoat();
    const flat = (s: PaintSurface): PaintedSurface => ({ id: s.id, size: 2, rgba: new Uint8Array(16).fill(255), height: new Uint8Array(4).fill(128), strokes: 0 });
    coat.put(scene.surfaces.map(flat), scene);
    coat.wear(human, defaultPaint(), { ridge: 1, brows: 1, hair: 1, size: 1 });
    const worn = mesh.material as MeshStandardMaterial;
    expect(worn).not.toBe(own);
    // Skinning beyond four weights lives in these hooks. Without them limbs come apart.
    expect(worn.onBeforeCompile).toBe(own.onBeforeCompile);
    expect(worn.customProgramCacheKey()).toBe(own.customProgramCacheKey());
    expect(ownMaterial(mesh)).toBe(own);
    expect(human.meshes['hair.eyebrows']?.visible ?? false).toBe(false);
    expect(Object.keys(mesh.userData).some((k) => /paint/i.test(k))).toBe(false);
    coat.release();
    expect(mesh.material).toBe(own);
    expect(own.color.getHex()).toBe(colour);
    expect(own.map).toBeNull();
    expect(human.meshes['hair.eyebrows']?.visible ?? true).toBe(true);
  });

  it('paints grown hair in strokes and gives the strands back', async () => {
    const human = createHuman({ quality: 'low', params: { 'frame.basis': figures.gnm ? 'gnm' : 'mpfb', 'style.hairStyle': 'side-parted', 'outfit.top': 'tunic' } });
    const hair = human.meshes['hair.main'], own = hair.material as MeshPhysicalMaterial, strands = own.map, coat = new PaintCoat(), dials = { ridge: 1, brows: 0, size: 1 };
    expect(own.anisotropy).toBeGreaterThan(0);
    const scene = figureScene(human);
    coat.put(scene.surfaces.map((x): PaintedSurface => ({ id: x.id, size: 2, rgba: new Uint8Array(16).fill(255), height: new Uint8Array(4), strokes: 0 })), scene);
    coat.wear(human, defaultPaint(), { ...dials, hair: 0 });
    expect(hair.material).toBe(own);
    coat.wear(human, defaultPaint(), { ...dials, hair: 1 });
    const worn = hair.material as MeshPhysicalMaterial;
    expect(worn.map).not.toBe(strands);
    expect(worn.anisotropy).toBe(0);
    expect(worn.alphaTest).toBe(own.alphaTest);
    expect(worn.onBeforeCompile).toBe(own.onBeforeCompile);
    // The lift for matte hair must not run up each time the coat goes on.
    const lifted = worn.color.getHex();
    coat.wear(human, defaultPaint(), { ...dials, hair: 1 });
    expect((hair.material as MeshPhysicalMaterial).color.getHex()).toBe(lifted);
    expect((hair.material as MeshPhysicalMaterial).map).toBe(worn.map);
    coat.release();
    expect(hair.material).toBe(own);
    expect(own.map).toBe(strands);
    human.dispose();
  });

  it.each([['short', {}], ['side-parted', { 'style.hairPart': 'swept' }], ['low-bun', {}]])('paints the scalp up to where %s hair grows and no further', async (style, more) => {
    const human = createHuman({ quality: 'medium', textures: false, params: { 'frame.basis': figures.gnm ? 'gnm' : 'mpfb', 'style.hairStyle': style, 'style.hairColor': '#2a1a10', 'outfit.top': 'tunic', ...more } });
    const scene = figureScene(human), skin = scene.surfaces.find((s) => s.kind === 'skin')!, { eyeL, crownY, hairline } = scene.frame, behind = behindRim(hairline!);
    const cap = human.meshes['hair.scalp'].geometry.getAttribute('position').array;
    for (let i = 0; i < cap.length; i += 3) expect(behind(cap.subarray(i, i + 3) as Float32Array)).toBeGreaterThan(-0.001);
    const { surfaces: [{ rgba, size }] } = (await paintFigure((await readFigure(scene))!, defaultPaint(), { ...SMALL, skinSize: 1024, only: (s) => s.kind === 'skin' }))!;
    // How many of these spots have the lightness of hair instead of skin.
    const dark = (test: (d: number, y: number, z: number) => boolean): number => {
      let hair = 0, n = 0;
      for (let t = 0; t < skin.index.length; t += 3) {
        const corner = skin.index.subarray(t, t + 3), mid = [0, 1, 2].map((d) => corner.reduce((m, i) => m + skin.positions[i * 3 + d] / 3, 0));
        if (mid[1] < eyeL[1] || !test(behind(mid), mid[1], mid[2])) continue;
        const [u, v] = [0, 1].map((d) => Math.floor(corner.reduce((m, i) => m + skin.uv[i * 2 + d] / 3, 0) * size)), o = (v * size + u) * 4;
        if (srgbToLab([rgba[o] / 255, rgba[o + 1] / 255, rgba[o + 2] / 255])[0] < 0.5) hair++;
        n++;
      }
      expect(n).toBeGreaterThan(20);
      return hair / n;
    };
    expect(dark((d) => d > 0.008)).toBeGreaterThan(0.97);
    expect(dark((d, y, z) => d < -0.012 && y > eyeL[1] + 0.35 * (crownY - eyeL[1]) && z > eyeL[2] - 0.05)).toBeLessThan(0.02);
    human.dispose();
  }, 60000);

  it('leaves no holes or black specks in the strokes of hair', () => {
    for (const { id, dry } of PAINT_STYLES) for (const size of [0.6, 1, 2.5]) {
      const { color } = paintLocks(3, { size, bold: 1, dry }, 128);
      let darkest = 255, thin = 255;
      for (let i = 0; i < color.length; i += 4) { darkest = Math.min(darkest, color[i], color[i + 1], color[i + 2]); thin = Math.min(thin, color[i + 3]); }
      expect(darkest, `${id} at size ${size}`).toBeGreaterThan(70);
      expect(thin, `${id} at size ${size}`).toBeGreaterThanOrEqual(127);
    }
  });

  it('colours the lips of men less than those of women', () => {
    expect(resolveDials(defaultPaint(), { masculine: 1, haired: true }).lips).toBeLessThan(resolveDials(defaultPaint(), { masculine: 0, haired: true }).lips);
  });

  it('repaints only what a dial touches', async () => {
    const human = figures.mpfb, passes: string[] = [];
    const painter = new LivePainter({ figure: () => human, onWear: () => passes.push('wear') }, { skin: 256, wear: 128 });
    painter.set(defaultPaint());
    await painter.ready();
    const map = (id: string) => (human.meshes[id].material as MeshStandardMaterial).map;
    const [skin, tunic] = [map('body.skin'), map('garment.tunic')];
    expect(skin?.image.width).toBe(256);
    expect(tunic?.image.width).toBe(128);
    painter.set({ ...defaultPaint(), dials: { dirt: 2 } });
    await painter.ready();
    expect(map('body.skin')).toBe(skin);
    expect(map('garment.tunic')).not.toBe(tunic);
    painter.set(null);
    expect(map('body.skin')).toBeNull();
    expect(passes.length).toBeGreaterThan(1);
  }, 60000);
});

it('leaves paint relief out of a GLB, which has nowhere to put it', async () => {
  const relief = new DataTexture(new Uint8Array(4), 2, 2);
  const mesh = new Mesh(new SphereGeometry(1, 8, 6), new MeshStandardMaterial({ bumpMap: relief, bumpScale: 1.4 }));
  const glb = await exportGLB(mesh);
  const json = JSON.parse(new TextDecoder().decode(new Uint8Array(glb, 20, new DataView(glb).getUint32(12, true))));
  expect(json.extensionsUsed ?? []).not.toContain('EXT_materials_bump');
  expect(json.images).toBeUndefined();
  expect((mesh.material as MeshStandardMaterial).bumpMap).toBe(relief);
});
