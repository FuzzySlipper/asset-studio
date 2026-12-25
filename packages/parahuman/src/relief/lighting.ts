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
