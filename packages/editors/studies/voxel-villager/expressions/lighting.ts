import { presets, regions, type Lighting } from '@asset-studio/parahuman/relief';
export { presets, regions, type Lighting, type LightMix } from '@asset-studio/parahuman/relief';

export const comparisons: Record<string, [string, string, string]> = {
  'Starting points': ['Original', 'Balanced', 'Sculpted'],
  'Three approaches': ['Softer outfit', 'Balanced', 'Stronger skin'],
  'Increase skin': ['Original', 'Stronger skin', 'Bold skin'],
  'Soften outfit': ['Original', 'Softer outfit', 'Soft lighting'],
  'Face only': ['Softer face', 'Stronger skin', 'Crisp face'],
  'Isolate effects': ['Voxel faces', 'Shared planes', 'Light bands'],
  'Voxel faces only': ['Original', 'Gentle facets', 'Hard facets'],
};

export interface Sample {
  preset: string;
  settings: Lighting;
}
export function sample(preset: string): Sample {
  return { preset, settings: structuredClone(presets[preset]) };
}
export function samplesFor(name: string) {
  return comparisons[name].map(sample);
}
export function changed(slot: Sample) {
  const ref = presets[slot.preset],
    v = slot.settings;
  return (
    ref.skinSteps !== v.skinSteps ||
    ref.outfitSteps !== v.outfitSteps ||
    ref.protection !== v.protection ||
    ref.tint !== v.tint ||
    regions.some(
      (k) =>
        v[k].facets !== ref[k].facets || v[k].planes !== ref[k].planes || v[k].banding !== ref[k].banding,
    )
  );
}
export function readSamples(text: string): Sample[] | undefined {
  const slots: Sample[] = JSON.parse(text);
  const inRange = (value: number, min = 0, max = 100) =>
    Number.isInteger(value) && value >= min && value <= max;
  const usable = (v: Lighting) =>
    v &&
    inRange(v.skinSteps, 2, 12) &&
    inRange(v.outfitSteps, 2, 12) &&
    inRange(v.protection) &&
    inRange(v.tint) &&
    regions.every((k) => v[k] && inRange(v[k].facets) && inRange(v[k].planes) && inRange(v[k].banding));
  if (
    Array.isArray(slots) &&
    slots.length === 3 &&
    slots.every((s) => s && Object.hasOwn(presets, s.preset) && usable(s.settings))
  )
    return slots;
}
