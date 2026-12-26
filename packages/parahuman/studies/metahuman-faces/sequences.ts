import { smooth } from '../gnm-anatomy/geometry';
export interface Pose {
  blink: number;
  x: number;
  y: number;
  smile: number;
  scowl: number;
  jaw: number;
  slide: number;
  advance: number;
  round: number;
  purse: number;
  wide: number;
  raise: number;
  drop: number;
  bite: number;
  tip: number;
  tongue: number;
  seal: number;
  narrow: number;
  toward: number;
}
export const neutral: Pose = {
  blink: 0,
  x: 0,
  y: 0,
  smile: 0,
  scowl: 0,
  jaw: 0,
  slide: 0,
  advance: 0,
  round: 0,
  purse: 0,
  wide: 0,
  raise: 0,
  drop: 0,
  bite: 0,
  tip: 0,
  tongue: 0,
  seal: 0,
  narrow: 0,
  toward: 0,
};

// A short, repeatable test. Hold each extreme, with quick saccades,
// a slower reopening than closing, and one blink within the smile.
export const poses = {
  Rest: neutral,
  Blink: { ...neutral, blink: 1 },
  Left: { ...neutral, x: -0.88 },
  Right: { ...neutral, x: 0.88 },
  Up: { ...neutral, y: 0.8 },
  Down: { ...neutral, y: -0.8 },
  Smile: { ...neutral, smile: 1 },
  SmileBlink: { ...neutral, smile: 1, blink: 1 },
  Scowl: { ...neutral, scowl: 1 },
  JawOpen: { ...neutral, jaw: 1 },
  JawHalf: { ...neutral, jaw: 0.5 },
  JawCenter: { ...neutral, jaw: 0.185 },
  JawLeft: { ...neutral, jaw: 0.21, slide: 1 },
  JawRight: { ...neutral, jaw: 0.21, slide: -1 },
  JawForward: { ...neutral, jaw: 0.16, advance: 1 },
  JawBack: { ...neutral, jaw: 0.16, advance: -1 },
  // Representative speech gestures, combined in control space. A lip
  // seal keeps a small space between the teeth. F and V roll the lower
  // lip under the upper incisors. L and TH put the tongue in different places.
  MBP: { ...neutral, jaw: 0.05, seal: 1, purse: 0.17 },
  FV: { ...neutral, jaw: 0.062, bite: 0.55, raise: 0.27 },
  L: { ...neutral, jaw: 0.22, tip: 0.75, tongue: 0.075, raise: 0.09 },
  TH: { ...neutral, jaw: 0.25, tip: 0.33, tongue: 0.235, raise: 0.24, drop: 0.025 },
  AH: { ...neutral, jaw: 0.47, raise: 0.28, drop: 0.05 },
  EE: { ...neutral, jaw: 0.12, wide: 0.4, smile: 0.28, raise: 0.34, drop: 0.04 },
  OO: { ...neutral, jaw: 0.15, round: 0.84, purse: 0.81, narrow: 0.65, toward: 0.45 },
  EH: { ...neutral, jaw: 0.27, raise: 0.13, wide: 0.15, drop: 0.09, smile: 0.11 },
  ER: { ...neutral, jaw: 0.2, purse: 0.36, round: 0.18, tip: 0.32 },
  S: { ...neutral, jaw: 0.065, wide: 0.25, raise: 0.19, drop: 0.1 },
  Soft: { ...neutral, jaw: 0.135, raise: 0.04 },
  K: { ...neutral, jaw: 0.2, raise: 0.05, wide: 0.09, tip: 0.29 },
  Glance: { ...neutral, x: 0.36, y: -0.12 },
  Pleased: { ...neutral, smile: 0.43 },
};
export type Key = keyof typeof poses;
export type Timeline = [number, Key][];
export const sequence: Timeline = [
  [0, 'Rest'],
  [0.4, 'Rest'],
  [0.53, 'Blink'],
  [0.6, 'Blink'],
  [0.81, 'Rest'],
  [1, 'Rest'],
  [1.17, 'Left'],
  [1.72, 'Left'],
  [1.96, 'Right'],
  [2.5, 'Right'],
  [2.7, 'Up'],
  [3.14, 'Up'],
  [3.38, 'Down'],
  [3.82, 'Down'],
  [4.02, 'Rest'],
  [4.26, 'Rest'],
  [4.98, 'Smile'],
  [5.56, 'Smile'],
  [5.69, 'SmileBlink'],
  [5.75, 'SmileBlink'],
  [5.98, 'Smile'],
  [6.38, 'Smile'],
  [7.02, 'Rest'],
  [7.32, 'Rest'],
  [7.97, 'Scowl'],
  [8.86, 'Scowl'],
  [9.58, 'Rest'],
  [10, 'Rest'],
];
export const jaw: Timeline = [
  [0, 'Rest'],
  [0.25, 'Rest'],
  [0.68, 'JawHalf'],
  [1.08, 'JawOpen'],
  [1.55, 'JawOpen'],
  [1.96, 'JawHalf'],
  [2.39, 'Rest'],
  [2.6, 'Rest'],
  [3.12, 'JawLeft'],
  [3.46, 'JawLeft'],
  [3.86, 'JawCenter'],
  [4.26, 'JawRight'],
  [4.6, 'JawRight'],
  [5.08, 'Rest'],
  [5.38, 'Rest'],
  [5.94, 'JawForward'],
  [6.29, 'JawForward'],
  [6.605, 'JawCenter'],
  [6.92, 'JawBack'],
  [7.18, 'JawBack'],
  [7.7, 'Rest'],
  [8, 'Rest'],
];
// Seconds on the bundled recording. Aim the lips just before vowel
// onset and hold the seal through the quiet part of a stop consonant.
export const speech: Timeline = [
  [0, 'Rest'],
  [0.16, 'Rest'],
  [0.28, 'MBP'],
  [0.36, 'MBP'],
  [0.43, 'OO'],
  [0.5, 'OO'],
  [0.556, 'FV'],
  [0.6, 'TH'],
  [0.647, 'Soft'],
  [0.677, 'MBP'],
  [0.707, 'MBP'],
  [0.75, 'L'],
  [0.816, 'OO'],
  [0.867, 'OO'],
  [0.926, 'FV'],
  [1.005, 'EH'],
  [1.106, 'EE'],
  [1.188, 'S'],
  [1.264, 'S'],
  [1.318, 'MBP'],
  [1.357, 'MBP'],
  [1.418, 'L'],
  [1.524, 'EE'],
  [1.663, 'EE'],
  [1.78, 'S'],
  [1.91, 'S'],
  [2.04, 'Rest'],
  [2.13, 'Blink'],
  [2.19, 'Blink'],
  [2.32, 'Rest'],
  [2.398, 'Soft'],
  [2.461, 'L'],
  [2.522, 'EE'],
  [2.58, 'K'],
  [2.624, 'Soft'],
  [2.693, 'L'],
  [2.769, 'FV'],
  [2.84, 'FV'],
  [2.956, 'AH'],
  [3.047, 'ER'],
  [3.095, 'TH'],
  [3.197, 'ER'],
  [3.285, 'ER'],
  [3.435, 'Rest'],
  [3.57, 'Glance'],
  [3.75, 'Glance'],
  [3.87, 'Rest'],
  [3.945, 'MBP'],
  [4.012, 'MBP'],
  [4.129, 'ER'],
  [4.2, 'ER'],
  [4.279, 'FV'],
  [4.322, 'FV'],
  [4.399, 'EH'],
  [4.51, 'K'],
  [4.61, 'S'],
  [4.735, 'S'],
  [4.955, 'Pleased'],
  [5.121, 'Pleased'],
  [5.4, 'Rest'],
];
export const script: [number, string][] = [
  [0.25, 'Move'],
  [0.58, 'the'],
  [0.675, 'blue'],
  [0.9, 'vase,'],
  [1.31, 'please.'],
  [2.04, ''],
  [2.34, 'A'],
  [2.445, 'little'],
  [2.74, 'farther.'],
  [3.43, ''],
  [3.93, 'Perfect!'],
  [4.84, ''],
];
export const tracks = { sequence, jaw, speech };
export type Track = keyof typeof tracks;
export const duration = (keys: Timeline) => keys[keys.length - 1][0];

export function atTime(t: number, keys = sequence) {
  const i = keys.findIndex(([s]) => s >= t);
  if (i < 1) return poses[i === 0 ? keys[0][1] : keys[keys.length - 1][1]];
  const [begin, a] = keys[i - 1],
    [end, b] = keys[i];
  const w = smooth(begin, end, t);
  const pose: Pose = { ...neutral };
  for (const k of Object.keys(pose) as (keyof Pose)[]) pose[k] = poses[a][k] * (1 - w) + poses[b][k] * w;
  return pose;
}
