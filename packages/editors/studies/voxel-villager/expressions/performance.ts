import { EXPRESSION_NAMES, type ExpressionWeights } from '@asset-studio/parahuman';

export const poses: Record<string, ExpressionWeights> = {
  Neutral: {},
  Smile: { mouth_smile: 0.94, brow_up: 0.28 },
  Frown: { mouth_frown: 0.91, brow_furrow: 0.96 },
  Surprise: { brow_up: 1, mouth_open: 0.85 },
  'Rounded O': { mouth_oh: 1, brow_up: 0.49 },
  Wink: { blink_L: 1, mouth_smile: 0.73, brow_up: 0.2 },
  Blink: { blink_L: 1, blink_R: 1 },
  Laugh: { mouth_smile: 1, mouth_open: 0.65, blink_L: 0.59, blink_R: 0.59, brow_up: 0.32 },
};

// Interpolate the same performance on every face. Brief holds separate
// the mouth poses. The two eyes can close separately or together.
const track: [number, ExpressionWeights][] = [
  [0, {}],
  [0.6, {}],
  [0.7, poses.Blink],
  [0.75, poses.Blink],
  [0.85, {}],
  [1.57, poses.Smile],
  [2.08, poses.Smile],
  [2.25, poses.Wink],
  [2.5, poses.Wink],
  [2.7, poses.Smile],
  [3.45, poses.Laugh],
  [3.9, poses.Laugh],
  [4.4, {}],
  [5.15, poses.Frown],
  [5.83, poses.Frown],
  [6.11, poses.Blink],
  [6.17, poses.Blink],
  [6.31, {}],
  [6.93, poses.Surprise],
  [7.42, poses.Surprise],
  [7.84, poses['Rounded O']],
  [8.3, poses['Rounded O']],
  [8.67, { mouth_open: 0.42, brow_up: 0.22 }],
  [8.95, { mouth_smile: 0.22 }],
  [9.32, poses.Smile],
  [9.76, poses.Smile],
  [10.4, {}],
];
export const duration = track[track.length - 1][0];

export function performanceAt(time: number): ExpressionWeights {
  const high = track.findIndex(([end]) => end > time);
  if (high < 1) return {};
  const [start, a] = track[high - 1],
    [end, b] = track[high];
  const x = (time - start) / (end - start),
    t = x * x * (3 - 2 * x);
  return Object.fromEntries(
    EXPRESSION_NAMES.map((key) => [key, (1 - t) * (a[key] ?? 0) + t * (b[key] ?? 0)]),
  );
}
