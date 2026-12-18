/**
 * Pure gait trajectory and easing math ported from `rusty-wandering/authoring/tools/creatures/gait.py`
 * (zero Blender / zero sibling-repo dependencies).
 *
 * Every locomotion clip is baked in-place: during stance (`phi < duty`), planted feet sweep
 * linearly backward along `-Z` at exact constant ground speed `v = stride / cycleSeconds`,
 * independent of duty factor. Runtime plays the clip at rate `groundSpeed / v` for zero slide.
 */

export const TAU = Math.PI * 2;
export const DEG = Math.PI / 180;

export function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

export function smoothstep(x: number): number {
  const t = clamp(x, 0, 1);
  return t * t * (3 - 2 * t);
}

export function wrap01(x: number): number {
  return x - Math.floor(x);
}

export interface FootSample {
  /** Forward offset from rest contact Z (metres; `+` toward `+Z` nose, `-` toward `-Z` tail). */
  forward: number;
  /** Vertical clearance above rest contact Y (metres; `0` during stance, `>= 0` during swing). */
  up: number;
  /** Swing progress factor `sin(pi * s)` in `[0, 1]` during swing, `0` during stance. */
  swing: number;
  /** True when foot is planted on the ground (`phi < duty`). */
  planted: boolean;
}

export function planted(phase: number, duty: number): boolean {
  return wrap01(phase) < duty;
}

/**
 * Computes in-place foot trajectory at normalized cycle phase `phase` (`[0, 1)`).
 * - Stance (`phi < duty`): linear backward sweep from `+0.5 * W` to `-0.5 * W` (`W = stride * duty`).
 * - Swing (`phi >= duty`): smoothstep forward recovery from `-0.5 * W` to `+0.5 * W` + half-sine arch `lift * sin(pi * s)`.
 */
export function sampleFoot(phase: number, duty: number, stride: number, lift: number): FootSample {
  const phi = wrap01(phase);
  const d = clamp(duty, 0.05, 0.95);
  const sweep = stride * d;
  if (phi < d) {
    const s = phi / d;
    return {
      forward: sweep * (0.5 - s),
      up: 0,
      swing: 0,
      planted: true,
    };
  }
  const s = (phi - d) / (1 - d);
  const sw = Math.sin(Math.PI * s);
  return {
    forward: sweep * (-0.5 + smoothstep(s)),
    up: lift * sw,
    swing: sw,
    planted: false,
  };
}

/**
 * Exact slide-free ground speed (m/s) for a clip baked with `sampleFoot(phase, duty, stride, lift)`:
 * during stance `d(forward)/dt = -(stride * duty) / (duty * cycleSeconds) = -stride / cycleSeconds`.
 */
export function slideFreeSpeed(stride: number, cycleSeconds: number): number {
  return cycleSeconds > 1e-6 ? stride / cycleSeconds : 0;
}

export function wave(t: number, cycles = 1.0, lag = 0.0): number {
  return Math.sin(TAU * (cycles * t - lag));
}

export function easeInOut(t: number, start: number, end: number): number {
  if (end <= start) return t >= end ? 1 : 0;
  return smoothstep((t - start) / (end - start));
}

export function riseHoldFall(t: number, riseEnd: number, fallStart: number, fallEnd = 1.0): number {
  return easeInOut(t, 0, riseEnd) * (1 - easeInOut(t, fallStart, fallEnd));
}
