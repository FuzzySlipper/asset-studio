import { beforeAll, expect, it } from 'vitest';
import { createDefaultParams } from '../src/index';
import { initGnmPackFromDir, initMpfbPacksFromDir } from '../src/node';
import { anatomyFields, faceLayerLookup, paintSkin, skinAtlas } from '../src/skin';

beforeAll(async () => { await initMpfbPacksFromDir(); });

it('paints the GNM layout, registers HM08 face stamps only on the face and preserves the active fit', () => {
  const kernel = initGnmPackFromDir();
  if (!kernel) return;
  const params = { ...createDefaultParams(), 'frame.basis': kernel.id, 'body.fat': 0.78 };
  const mesh = kernel.skinLayout();
  const morph = kernel.evaluateMorph(params);
  const before = kernel.fitSkeleton(morph, params);
  const fields = anatomyFields(params, { aoDirections: 4, aoSize: 64 });
  expect(fields.nv).toBe(mesh.skinVerts);
  const size = 256;
  const atlas = skinAtlas(size, mesh);
  const paint = paintSkin(params, { size, fields });
  expect(paint.report.coveredTexels).toBe(atlas.covered);
  expect(paint.report.coveredTexels).not.toBe(skinAtlas(size).covered);
  const map = faceLayerLookup(params, size)!;
  let face = 0, hands = 0, wrong = 0;
  for (let i = 0; i < map.pixel.length; i++) {
    const t = atlas.tri[i];
    if (t < 0) continue;
    const region = mesh.regions[mesh.uvMap[mesh.tri[t * 3]]];
    if (region === 5 || region === 6) {
      hands++;
      if (paint.head[i] > 20 || map.pixel[i] !== -1) wrong++;
    }
    if (map.pixel[i] >= 0 && map.opacity[i] > 0.9) {
      face++;
      if (region !== 1 || paint.head[i] < 128 || map.pixel[i] >= size * size) wrong++;
    }
  }
  expect(wrong).toBe(0);
  expect(face).toBeGreaterThan(300);
  expect(hands).toBeGreaterThan(100);
  expect(faceLayerLookup(createDefaultParams(), size)).toBeNull();
  kernel.evaluateMorph({ ...params, 'body.fat': 0, 'frame.height': 1.5 });
  expect(kernel.fitSkeleton(morph, params).bones).toEqual(before.bones);
});

it('uses local feature and stature gains without changing the neutral recipe or upper skull', () => {
  const k = initGnmPackFromDir();
  if (!k) return;
  const params = { ...createDefaultParams(), 'frame.basis': k.id };
  const neutral = k.evaluateMorph(params);
  for (const [key, value, minMm, maxMm] of [
    ['body.waistHeight', 1, 25, 45], ['frame.pelvisHeight', 1.1, 18, 35],
    ['head.mouthWidth', 1.15, 2, 5], ['head.noseWidth', 1.2, 2, 5],
    ['head.eyeSpacing', 1.1, 2, 4], ['body.heroicMuscle', 1, 30, 50],
  ] as const) {
    const morph = k.evaluateMorph({ ...params, [key]: value });
    const a = neutral.skinPositions, b = morph.skinPositions;
    let max = 0, skull = 0;
    for (let i = 0; i < a.length; i += 3) {
      const mm = 1000 * Math.hypot(a[i] - b[i], a[i + 1] - b[i + 1], a[i + 2] - b[i + 2]);
      max = Math.max(max, mm);
      if (a[i + 1] > neutral.eyeL.center[1] + 0.045) skull = Math.max(skull, mm);
    }
    expect(max, key).toBeGreaterThan(minMm);
    expect(max, key).toBeLessThan(maxMm);
    if (key.startsWith('head.')) expect(skull).toBeLessThan(0.05);
  }
  expect(params).toEqual({ ...createDefaultParams(), 'frame.basis': k.id });
});
