import { smooth } from '../gnm-anatomy/geometry';
import { neutral, poses, type Pose } from './sequences';
import type { Animator } from './motion';
import type { Prediction } from './speech-solver';

// Drive a continuous mixture of the same fitted targets used by the
// speech study and the GLB. Neither recording duration nor identity
// changes the number of morph targets.
export const mouthKeys = ['MBP', 'FV', 'OO', 'TH', 'L', 'S', 'EE', 'AH', 'EH', 'Soft', 'ER'] as const;
export type MouthKey = (typeof mouthKeys)[number];
export type Blend = Record<MouthKey, number>;
export interface SpeechFrame {
  time: number;
  mouth: Blend;
  blink: number;
  level: number;
}
export interface Take {
  duration: number;
  frames: SpeechFrame[];
}

function articulation(c: Float32Array, activity: number): Blend {
  // StreamingADA v4 GUI channel order. This study uses bilateral controls.
  // Calibrate related signals together. A loud vowel can be either wide
  // or rounded and a lip seal can happen over a moving jaw.
  const pair = (i: number) => (c[i] + c[i + 1]) * 0.5;
  const jaw = c[67],
    stretch = pair(27),
    depress = pair(23),
    raise = pair(21);
  const purse = (pair(33) + pair(35)) * 0.5,
    funnel = (pair(41) + pair(43)) * 0.5;
  const closeUpper = pair(45),
    closeLower = pair(47);
  const chin = pair(70),
    tip = c[75],
    retracted = c[74];
  let remaining = activity;
  function use(amount: number) {
    const w = remaining * Math.max(0, Math.min(1, amount));
    remaining -= w;
    return w;
  }
  const roundedSeal = smooth(0.16, 0.28, purse) * smooth(0.18, 0.1, jaw) * smooth(0.15, 0.065, funnel);
  const MBP = use(Math.max(roundedSeal, smooth(0.065, 0.33, closeUpper + 0.35 * closeLower)));
  const FV = use(
    smooth(0.02, 0.095, closeLower + 0.35 * pair(51)) *
      smooth(0.24, 0.12, jaw) *
      smooth(0.18, 0.025, depress) *
      smooth(0, 0.045, chin),
  );
  const OO = use(smooth(0.085, 0.275, purse + 0.3 * funnel) * smooth(0.25, 0.07, stretch) * smooth(0.025, 0.15, jaw));
  const TH = use(smooth(0.24, 0, retracted) * smooth(0.04, 0.16, jaw));
  const S = use(smooth(0.21, 0.08, jaw) * smooth(0.1, 0.36, depress + 0.35 * raise));
  const L = use(smooth(0.06, 0.34, tip) * smooth(0.7, 0.33, retracted));
  const EE = use(smooth(0.08, 0.32, stretch) * smooth(0.38, 0.22, jaw));
  const ER = use(0.62 * smooth(0.09, 0.3, funnel) * smooth(0.35, 0.18, jaw));
  const AH = use(smooth(0.21, 0.43, jaw));
  const EH = use(smooth(0.125, 0.3, jaw + 0.1 * depress));
  const Soft = use(smooth(0.055, 0.18, jaw + 0.16 * raise));
  return { MBP, FV, OO, TH, L, S, EE, AH, EH, Soft, ER };
}

export function performanceFromAudio(raw: Prediction[], duration: number): Take {
  const levels = raw.map((f) => f.level).sort((a, b) => a - b);
  const reference = Math.max(0.002, levels[Math.floor(levels.length * 0.95)]);
  const predictions = raw.map(({ curves, level }, i) => {
    let nearby = 0;
    for (let j = Math.max(i - 3, 0); j <= Math.min(i + 3, raw.length - 1); j++)
      nearby = Math.max(nearby, raw[j].level * (1 - 0.19 * Math.abs(i - j)));
    const activity = smooth(0.015, 0.125, nearby / reference);
    return {
      time: i * 0.02,
      mouth: articulation(curves, activity),
      blink: smooth(0.045, 1, (curves[8] + curves[9]) / 2),
      level: Math.min(1, level / reference),
    };
  });
  // Centre the smoothing kernel so it introduces no extra latency. A
  // short bilabial stop still has to close fully, even before a vowel.
  const frames = predictions.map((frame, i) => {
    const mouth = { ...frame.mouth };
    for (const key of mouthKeys) {
      let sum = 0;
      for (let k = -2; k <= 2; k++)
        sum += (3 - Math.abs(k)) * predictions[Math.max(0, Math.min(raw.length - 1, i + k))].mouth[key];
      mouth[key] = sum / 9;
    }
    if (frame.mouth.MBP > mouth.MBP) {
      const remaining = (1 - frame.mouth.MBP) / (1 - mouth.MBP);
      for (const key of mouthKeys) mouth[key] *= remaining;
      mouth.MBP = frame.mouth.MBP;
    }
    return { ...frame, mouth };
  });
  frames.push({ ...frames[frames.length - 1], time: duration });
  return { duration, frames };
}

export function sampleTake(take: Take, time: number): SpeechFrame {
  const index = Math.max(0, Math.min(take.frames.length - 2, Math.floor(time * 50)));
  const a = take.frames[index],
    b = take.frames[index + 1];
  const t = Math.max(0, Math.min(1, (time - a.time) / (b.time - a.time)));
  const mouth = { ...a.mouth };
  for (const k of mouthKeys) mouth[k] += (b.mouth[k] - a.mouth[k]) * t;
  return { time, mouth, blink: a.blink + (b.blink - a.blink) * t, level: a.level };
}

export function controlsAt(frame: SpeechFrame) {
  const pose = { ...neutral, blink: frame.blink };
  for (const k of mouthKeys)
    if (frame.mouth[k])
      for (const p of Object.keys(neutral) as (keyof Pose)[]) pose[p] += poses[k][p] * frame.mouth[k];
  return pose;
}

export function playback(animate: Animator) {
  const cache = new WeakMap<Float32Array, Partial<Record<MouthKey, Float32Array>>>();
  return (rest: Float32Array, frame: SpeechFrame) => {
    let basis = cache.get(rest);
    if (!basis) cache.set(rest, (basis = {}));
    const p = frame.blink > 0 ? animate(rest, { ...neutral, blink: frame.blink }).points : rest.slice();
    for (const key of mouthKeys) {
      const w = frame.mouth[key];
      if (w === 0) continue;
      const target = (basis[key] ??= animate(rest, poses[key]).points);
      for (let i = 0; i < p.length; i++) p[i] += w * (target[i] - rest[i]);
    }
    return p;
  };
}
