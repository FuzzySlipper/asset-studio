import { MathUtils } from 'three';
import { duration, performanceAt } from './performance';

export type Look = {
  yaw: number;
  pitch: number;
  roll: number;
  yawDeg: number;
  pitchDeg: number;
};

export const forward: Look = { yaw: 0, pitch: 0, roll: 0, yawDeg: 0, pitchDeg: 0 };

// Time, head yaw, pitch and tilt, then the remaining horizontal and
// vertical angle of the eyes once the head catches up. Positive yaw goes
// toward the character's left. The three walkers notice different things.
type Beat = [number, number, number, number, number, number];
const paths: Beat[][] = [
  [
    [0.35, 29, 7, -3, 11, 3],
    [1.65, 36, 4, -4, 2, 1],
    [2.46, 8, 2, 0, -8, 0],
    [3.35, 3, 7, 2, 0, -3],
    [3.82, 0, 0, 0, 0, 0],
    [4.42, -25, -9, 3, -12, -8],
    [5.83, -38, 7, 2, -8, 6],
    [6.91, -32, 11, 1, 6, 0],
    [7.55, 10, 4, -1, 14, 1],
    [8.53, 18, -3, -4, 0, 0],
    [9.15, 16, 4, -2, 0, 0],
    [9.63, 0, 0, 0, 0, 0],
  ],
  [
    [0.26, -8, -6, 2, -10, -8],
    [1.13, -32, -5, -3, -9, 0],
    [2.51, -27, 1, 0, 7, -5],
    [3.07, -5, 3, 0, 4, 1],
    [4.12, 22, 6, -2, 13, 4],
    [5.34, 34, -3, 3, 6, -2],
    [6.19, 27, -6, 2, -7, 0],
    [6.84, -5, 6, 1, -9, 4],
    [7.87, -29, 8, -3, -5, 6],
    [8.83, -22, -2, -2, 8, -1],
    [9.42, 0, 0, 0, 0, 0],
  ],
  [
    [0.62, -20, 9, 4, -13, 4],
    [1.52, -34, 10, 2, -5, 0],
    [2.13, -26, 5, 1, 9, 3],
    [2.9, 9, -4, -2, 10, -5],
    [3.91, 35, 2, -3, 8, 4],
    [5.17, 32, 10, 1, -5, 3],
    [6.03, 4, 2, 0, -8, 0],
    [6.66, -23, -6, -3, -7, -9],
    [7.39, -29, 1, -1, 3, 5],
    [8.18, -6, 6, 1, 9, 1],
    [8.95, 13, 0, 3, 7, 0],
    [9.62, 0, 0, 0, 0, 0],
  ],
];

const mix = MathUtils.lerp;
export function glance(time: number, actor: number): Look {
  const path = paths[actor % paths.length];
  let previous: Beat = [0, 0, 0, 0, 0, 0];
  for (const beat of path) {
    const [start, yaw, pitch, roll, eyeX, eyeY] = beat;
    if (time < start) break;
    const t = time - start;
    // The gaze moves first. As the neck turns the eyes counter-rotate
    // to keep the same target rather than continuing to overshoot it.
    const eye = MathUtils.smoothstep(t, 0, 0.105);
    const span = 0.32 + Math.abs(yaw - previous[1]) * 0.0045;
    const turn = MathUtils.smootherstep(t, 0.085, span);
    const tilt = MathUtils.smootherstep(t, 0.12, span + 0.06);
    if (tilt < 1) {
      const h = mix(previous[1], yaw, turn);
      const v = mix(previous[2], pitch, turn);
      return {
        yaw: h,
        pitch: v,
        roll: mix(previous[3], roll, tilt),
        yawDeg: MathUtils.clamp(mix(previous[1] + previous[4], yaw + eyeX, eye) - h, -26, 26),
        pitchDeg: MathUtils.clamp(mix(previous[2] + previous[5], pitch + eyeY, eye) - v, -16, 16),
      };
    }
    previous = beat;
  }
  const [, yaw, pitch, roll, yawDeg, pitchDeg] = previous;
  return { yaw, pitch, roll, yawDeg, pitchDeg };
}

export function actionAt(time: number, actor: number) {
  const index = actor % paths.length;
  // Ten complete strides close the loop. The offsets avoid a parade
  // cadence and let one expression finish before the next person reacts.
  const stride = ((time / duration) * 10 + [0, 0.47, 0.21][index]) % 1;
  const faceTime = (time + [0, 3.88, 7.35][index]) % duration;
  return { stride, expression: performanceAt(faceTime), look: glance(time, index) };
}
