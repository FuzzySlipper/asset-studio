// Settings use the same percentages as the controls and the exported file.
export const regions = ['face', 'skin', 'cloth', 'hair', 'leather'] as const;
export interface LightMix {
  facets: number;
  planes: number;
  banding: number;
}
export type Lighting = Record<(typeof regions)[number], LightMix> & {
  skinSteps: number;
  outfitSteps: number;
  protection: number;
  tint: number;
};

const mix = (facets: number, planes: number, banding: number): LightMix => ({ facets, planes, banding });
const original: Lighting = {
  face: mix(0, 0, 0),
  skin: mix(0, 0, 0),
  cloth: mix(12, 0, 78),
  hair: mix(27, 0, 78),
  leather: mix(35, 0, 78),
  skinSteps: 5,
  outfitSteps: 5,
  protection: 0,
  tint: 100,
};
const raised: Lighting = { ...original, face: mix(15, 48, 62), skin: mix(23, 58, 72), protection: 70 };
const softer: Lighting = {
  ...original,
  cloth: mix(4, 0, 25),
  hair: mix(8, 0, 30),
  leather: mix(12, 0, 38),
  tint: 30,
};
const balanced: Lighting = {
  face: mix(7, 48, 48),
  skin: mix(14, 58, 60),
  cloth: mix(10, 0, 65),
  hair: mix(19, 0, 65),
  leather: mix(24, 0, 68),
  skinSteps: 5,
  outfitSteps: 5,
  protection: 75,
  tint: 78,
};

export const presets: Record<string, Lighting> = {
  Original: original,
  Balanced: balanced,
  Sculpted: { ...raised, face: mix(12, 84, 72), skin: mix(20, 90, 78), skinSteps: 4, protection: 75 },
  'Stronger skin': raised,
  'Softer outfit': softer,
  'Bold skin': { ...raised, face: mix(30, 75, 86), skin: mix(40, 85, 90), skinSteps: 4, protection: 60 },
  'Soft lighting': { ...softer, cloth: mix(0, 0, 0), hair: mix(0, 0, 0), leather: mix(0, 0, 0), tint: 0 },
  'Voxel faces': { ...raised, face: mix(22, 0, 0), skin: mix(30, 0, 0) },
  'Shared planes': { ...raised, face: mix(0, 85, 0), skin: mix(0, 95, 0) },
  'Light bands': { ...raised, face: mix(0, 0, 100), skin: mix(0, 0, 100), skinSteps: 3 },
  'Gentle facets': { ...original, face: mix(8, 0, 0), skin: mix(14, 0, 0) },
  'Hard facets': { ...original, face: mix(46, 0, 0), skin: mix(55, 0, 0) },
  'Softer face': { ...raised, face: mix(0, 0, 0) },
  'Crisp face': { ...raised, face: mix(30, 75, 85) },
  'Even mix': {
    ...original,
    face: mix(18, 40, 62),
    skin: mix(18, 40, 62),
    cloth: mix(18, 40, 62),
    hair: mix(18, 40, 62),
    leather: mix(18, 40, 62),
  },
};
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
