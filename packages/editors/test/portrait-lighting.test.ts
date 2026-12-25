import { expect, it } from 'vitest';
import {
  changed,
  comparisons,
  presets,
  readSamples,
  samplesFor,
} from '../studies/voxel-villager/expressions/lighting';

it('keeps the original look and the other columns stable while editing a lighting comparison', () => {
  const [original, balanced, sculpted] = samplesFor('Starting points');
  expect(original.settings.face).toEqual({ facets: 0, planes: 0, banding: 0 });
  expect(original.settings.skin).toEqual(original.settings.face);
  expect(original.settings.hair.facets).toBe(27);
  expect(original.settings.outfitSteps).toBe(5);
  // The original and sculpted presets both start with the same hair settings.
  sculpted.settings.hair.facets = 5;
  expect(changed(sculpted)).toBe(true);
  expect(changed(original)).toBe(false);
  expect(changed(balanced)).toBe(false);
  expect(presets.Sculpted.hair.facets).toBe(27);
  expect(original.settings.hair.facets).toBe(27);
});

it('only changes the material under comparison in each one-variable sweep', () => {
  const outfit = ({ cloth, hair, leather, outfitSteps, tint }: typeof presets.Original) => ({
    cloth,
    hair,
    leather,
    outfitSteps,
    tint,
  });
  for (const group of ['Increase skin', 'Voxel faces only', 'Isolate effects']) {
    for (const { settings } of samplesFor(group)) {
      expect(outfit(settings)).toEqual(outfit(presets.Original));
    }
  }
  for (const { settings } of samplesFor('Soften outfit')) {
    expect(settings.face).toEqual(presets.Original.face);
    expect(settings.skin).toEqual(presets.Original.skin);
  }
  const neutral = samplesFor('Face only').map(({ settings: { face, ...rest } }) => rest);
  expect(neutral[0]).toEqual(neutral[1]);
  expect(neutral[1]).toEqual(neutral[2]);
});

it('restores complete lighting triplets, including custom values', () => {
  for (const key of Object.keys(comparisons)) {
    const looks = samplesFor(key);
    looks[1].settings.face.planes = 88;
    looks[1].settings.skinSteps = 3;
    const saved = JSON.stringify(looks);
    expect(readSamples(saved)).toEqual(looks);
    expect(readSamples(JSON.stringify(looks.slice(0, 2)))).toBeUndefined();
  }
});
