import { beforeAll, expect, it } from 'vitest';
import { createDefaultParams, createHuman, preferredBodyBasis, randomParams, unregisterBodyKernel, presetParams } from '../src/index';
import { validatePresetDraft } from '../src/presets';
import { initGnmPackFromDir, initMpfbPacksFromDir } from '../src/node';

beforeAll(async () => { await initMpfbPacksFromDir(); });

it('prefers installed GNM for fresh bodies and keeps legacy or explicit MPFB parameters intact', () => {
  unregisterBodyKernel('gnm');
  expect(preferredBodyBasis()).toBe('mpfb');
  const kernel = initGnmPackFromDir();
  if (!kernel) return;
  const fresh = createHuman({ quality: 'low', textures: false });
  const legacy = createHuman({ quality: 'low', textures: false, params: { 'frame.height': 1.72 } });
  try {
    expect(fresh.basis).toBe('gnm');
    const draft = validatePresetDraft({ id: 'gnm-body-test', params: fresh.params });
    expect(draft.ok && presetParams(draft.preset.id, [draft.preset])['frame.basis']).toBe('gnm');
    expect(legacy.basis).toBe('mpfb');
    expect(randomParams(3).params['frame.basis']).toBe('gnm');
    expect(randomParams(3, legacy.params).params['frame.basis']).toBe('mpfb');
  } finally {
    fresh.dispose();
    legacy.dispose();
  }
}, 60000);

it('keeps the two touching GNM lip surfaces and eyelids on their own side during a pose', () => {
  const kernel = initGnmPackFromDir();
  if (!kernel) return;
  const params = { ...createDefaultParams(), 'frame.basis': kernel.id };
  const body = kernel.evaluateMorph(params);
  const fitted = kernel.fitSkeleton(body, params);
  const map = kernel.skinLayout().uvMap;
  const g = kernel.buildSkinGeometry(body, fitted, params, 'high');
  const slots = kernel.attachExpressions(g, body);
  const y = (id: number, name?: string) => {
    const attr = name ? g.morphAttributes.position![slots[name]] : g.attributes.position;
    return attr.getY(map.indexOf(id));
  };
  for (const target of ['mouth_open', 'mouth_oh']) {
    // The centre and the adjacent lip loops must separate even when
    // their original vertical order is reversed by a fit.
    for (const [upper, lower] of [[26027, 26025], [24012, 24008], [30580, 30577]]) {
      expect(y(upper, target) - y(lower, target)).toBeGreaterThan(.009);
      expect(Math.abs(y(upper, target) - y(upper))).toBeLessThan(.003);
    }
  }
  for (const [eye, upper, lower, other] of [
    ['blink_L', 20494, 20532, 27145], ['blink_R', 27145, 27183, 20494],
  ] as const) {
    expect(y(upper, eye) - y(lower, eye)).toBeLessThan(.0005);
    expect(y(upper, eye) - y(lower, eye)).toBeGreaterThan(-.002);
    expect(y(other, eye)).toBe(y(other));
  }
  g.dispose();
  for (const quality of ['low', 'medium'] as const) {
    const lod = kernel.buildSkinGeometry(body, fitted, params, quality);
    const ids = kernel.attachExpressions(lod, body);
    const open = lod.morphAttributes.position![ids.mouth_open];
    const base = lod.attributes.position;
    for (const id of [26027, 26025]) {
      const k = 3 * id;
      let nearest = -1, distance = Infinity;
      for (let i = 0; i < base.count; i++) {
        const d = Math.hypot(base.getX(i) - body.skinPositions[k],
          base.getY(i) - body.skinPositions[k + 1], base.getZ(i) - body.skinPositions[k + 2]);
        if (d < distance) { distance = d; nearest = i; }
      }
      expect(distance).toBeLessThan(.004);
      expect(open.getY(nearest)).toBeCloseTo(y(id, 'mouth_open'), 2);
    }
    lod.dispose();
  }
});

it('leaves a real fingertip beyond each distal joint on the GNM rig', () => {
  const kernel = initGnmPackFromDir();
  if (!kernel) return;
  const params = { ...createDefaultParams(), 'frame.basis': kernel.id };
  const body = kernel.evaluateMorph(params);
  const { bones, skinIdx8, skinW8 } = kernel.fitSkeleton(body, params);
  const nails = kernel.skinLayout().nails!;
  const distal = bones.filter(b => /^(thumb|index|middle|ring|pinky)_03_[lr]$/.test(b.name));
  expect(distal).toHaveLength(10);
  for (const bone of distal) {
    const i = bones.indexOf(bone);
    const joint = bone.world.slice(12, 15);
    const direction = joint.map((v, j) => v - bones[bone.parent].world[12 + j]);
    const length = Math.hypot(...direction);
    let tip = 0, nail = 0;
    for (let v = 0; v < nails.length; v++) {
      if (skinIdx8[v * 8] !== i || skinW8[v * 8] < .5) continue;
      const reach = direction.reduce((sum, d, j) => sum + d * (body.skinPositions[v * 3 + j] - joint[j]), 0) / length;
      tip = Math.max(tip, reach);
      nail = Math.max(nail, nails[v]);
    }
    expect(tip, bone.name).toBeGreaterThan(.010);
    expect(tip, bone.name).toBeLessThan(.042);
    expect(nail, bone.name).toBeGreaterThan(.5);
  }
});
