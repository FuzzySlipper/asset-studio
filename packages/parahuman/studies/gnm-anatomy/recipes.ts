import catalog from '../../../parahuman-data/sources/bodies.json';

// Controls belong to the study. Library consumers only need a body key and the
// corresponding mesh. The same recipes are evaluated separately on each frame.
export const arms = {
  deltoid: 'Deltoids',
  biceps: 'Biceps',
  brachialis: 'Brachialis',
  triceps: 'Triceps',
  forearm: 'Forearms',
};
export const trunk = {
  neck: 'Neck',
  traps: 'Trapezius',
  pecs: 'Pectorals',
  lats: 'Lats',
  erectors: 'Lower back',
  abs: 'Abdominals',
  obliques: 'Obliques',
};
export const legs = {
  glutes: 'Glutes',
  quads: 'Quadriceps',
  hamstrings: 'Hamstrings',
  adductors: 'Adductors',
  calves: 'Calves',
  shins: 'Shins',
};
export const fat = {
  neckFat: 'Neck',
  cover: 'Arms',
  chestFat: 'Chest',
  backFat: 'Upper back',
  waistFat: 'Waist',
  hipFat: 'Hips',
  seatFat: 'Seat',
  thighFat: 'Thighs',
  calfFat: 'Lower legs',
};
export const labels = { ...arms, ...trunk, ...legs, ...fat };
export const proportions = {
  shoulderSpan: 'Shoulder span',
  upperMass: 'Upper mass',
  hipSpan: 'Hip span',
  waistCinch: 'Waist cinch',
};
export const bustControls = {
  bust: 'Volume',
  bustProjection: 'Projection',
  bustDrape: 'Drape',
  bustSupport: 'Support',
  bustLift: 'Lift',
};
export const shaping = { ...proportions, ...bustControls };
export type Proportion = keyof typeof shaping;
export type Channel = keyof typeof labels;
export const keys = <T extends object>(group: T) => Object.keys(group) as (keyof T)[];
export const channels = keys(labels);
export type Recipe = Record<Channel | Proportion, number> & {
  relief: number;
  pattern: 'front' | 'lower' | 'flanks' | 'even';
  litres: number;
  support: number;
  gravity: boolean;
  bustPattern: 'natural' | 'lower' | 'wide' | 'close';
  bustGravity: boolean;
};
export const blank: Recipe = {
  ...(Object.fromEntries([...channels, ...keys(shaping)].map((c) => [c, 0])) as Record<Channel | Proportion, number>),
  relief: 0,
  pattern: 'front',
  litres: 0,
  support: 0,
  gravity: true,
  bustGravity: true,
  bustPattern: 'natural',
  ...catalog.tissueDefaults,
};
export const limits = { ...catalog.limits, ...catalog.proportions };
// Authoring shortcuts stay out of the project's approved defaults.
export const templates: Record<string, Recipe> = Object.fromEntries(
  Object.entries(catalog.templates).map(([name, edits]) => [name, { ...blank, ...edits } as Recipe]),
);
export const examples: Record<string, Recipe> = Object.fromEntries(
  Object.entries(catalog.physiques).map(([name, edits]) => [name, { ...blank, ...edits } as Recipe]),
);

export const dimensions = {
  sex: { m: 'Male', f: 'Female' },
  size: { srt: 'Short', med: 'Medium', tal: 'Tall' },
  build: { unw: 'Lean', nrw: 'Regular', ovw: 'Stocky' },
};
export function describeFrame(id: string) {
  const [sex, size, build] = id.split('_');
  const labels = Object.values(dimensions).map(
    (group, i) => (group as Record<string, string>)[[sex, size, build][i]],
  );
  return labels.every(Boolean) ? labels.join(' · ') : id;
}
export const bodyKey = (frame: string, example: string) => frame + '-' + example.toLowerCase();
