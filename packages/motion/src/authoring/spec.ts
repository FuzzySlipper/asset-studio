/**
 * `motion-spec/1`: JSON source of truth for an authored motion (docs/motion/authoring-v1.md).
 * A spec starts from a stance and stacks layers of keyframed tracks and primitives. Every frame is
 * resolved through the control rig, so ranges and couplings always apply.
 */
import type { ControlRig, ClampReport, SpecRig } from './control-rig.js';
import type { SolvedHandGripPose } from './grip-solver.js';
import type { ControlProfile, ControlValues, PrimitiveTemplate, PrimitiveValue, Side } from './types.js';
import { sampleFlowKeys } from './weapon-curve.js';

export const MOTION_SPEC_SCHEMA = 'motion-spec/1';
export const MOTION_POSE_SCHEMA = 'motion-pose/1';

export type EaseName =
  | 'linear'
  | 'in'
  | 'out'
  | 'inOut'
  | 'step'
  | 'whipIn'
  | 'snapOut'
  | 'backOut'
  | 'anticipation'
  | 'spring';

export type CubicBezierEase = [number, number, number, number];
export interface SpringEase {
  /** `[stiffness, damping]` for damped harmonic settle (e.g. `[220, 18]`). */
  spring: [number, number];
}
export type Ease = EaseName | CubicBezierEase | SpringEase;

export const EASES: readonly EaseName[] = [
  'linear',
  'in',
  'out',
  'inOut',
  'step',
  'whipIn',
  'snapOut',
  'backOut',
  'anticipation',
  'spring',
];

const NAMED_BEZIER: Partial<Record<EaseName, CubicBezierEase>> = {
  whipIn: [0.75, 0.0, 0.95, 0.35],
  snapOut: [0.05, 0.85, 0.15, 1.0],
  backOut: [0.22, 1.32, 0.36, 1.0],
  anticipation: [0.45, -0.35, 0.55, 1.0],
};

export function isValidEase(v: unknown): v is Ease {
  if (typeof v === 'string') return (EASES as readonly string[]).includes(v);
  if (Array.isArray(v) && v.length === 4 && v.every((n) => typeof n === 'number' && Number.isFinite(n))) {
    return v[0] >= 0 && v[0] <= 1 && v[2] >= 0 && v[2] <= 1;
  }
  if (v && typeof v === 'object' && 'spring' in v) {
    const sp = (v as { spring?: unknown }).spring;
    return (
      Array.isArray(sp) &&
      sp.length === 2 &&
      typeof sp[0] === 'number' &&
      Number.isFinite(sp[0]) &&
      sp[0] > 0 &&
      typeof sp[1] === 'number' &&
      Number.isFinite(sp[1]) &&
      sp[1] > 0
    );
  }
  return false;
}

export interface TrackLayer {
  /** Control id, e.g. `R.elbow.bend`. */
  track: string;
  /** `[time, value]` or `[time, value, ease]` (ease applies to the segment starting at that key). */
  keys: Array<[number, number] | [number, number, Ease]>;
  /** `set` (default) overrides what's underneath; `add` offsets it. */
  mode?: 'set' | 'add';
  /** Default segment ease (default `inOut`). */
  ease?: Ease;
  /** Hold the first value before the first key and the last value after the last key (default true). */
  hold?: boolean;
  mute?: boolean;
  label?: string;
}

export interface PrimitiveLayer {
  primitive: string;
  /** Required for sided primitives: `L`, `R` or `both`. */
  side?: 'L' | 'R' | 'both';
  start: number;
  end: number;
  params?: Record<string, number | string>;
  /** Oscillators only: `set` (default) or `add` (offset what's underneath). */
  mode?: 'set' | 'add';
  /** Ramps: ease over [start, end] (default `inOut`). */
  ease?: Ease;
  /** Ramps: keep the target after `end` (default true). */
  hold?: boolean;
  mute?: boolean;
  label?: string;
}

export type WeaponLeadWith = 'muzzle' | 'cuttingEdge' | 'backEdge' | 'tip';

export interface WeaponIkKey {
  /** Timestamp in seconds. */
  t: number;
  /**
   * Weapon origin in FPS camera spherical coords `[bearingRightDeg, bearingUpDeg, reachM]`
   * (or additive deltas `[dRightDeg, dUpDeg, dReachM]` when `mode === 'add'`).
   */
  pos?: [number, number, number];
  /**
   * Where the weapon aim axis (barrel/blade) points:
   * - `[yawDeg, pitchDeg]` or `[yawDeg, pitchDeg, rollDeg]`: angles relative to camera forward
   *   (`+yaw` = right, `+pitch` = up, `+roll` = top tips left). Use this for anything held at the hip, muzzle low:
   *   `[3, -13]` for a long gun. Shots are raycasts, so the gun only has to point vaguely ahead.
   * - `'crosshair'`: aim directly at the center crosshair convergence point. For aimed-down-sights poses only.
   */
  aim?: 'crosshair' | [number, number] | [number, number, number];
  /** Weapon roll around its aim axis in degrees (`0` = upright, `+` tips its top to the player's left). */
  rollDeg?: number;
  /**
   * Semantic leading feature for melee/firearm orientation:
   * - `'cuttingEdge'`: aligns `weaponRig.parts.cuttingEdge.dir` toward `edgeDir` (or camera forward) so slashes/chops always lead with the sharp edge!
   * - `'backEdge'`: aligns the spine/poll (`-cuttingEdge.dir`) toward `edgeDir` (e.g. blunt pommel/poll bash).
   * - `'tip'` / `'muzzle'`: aligns the canonical aim axis forward (default).
   */
  leadWith?: WeaponLeadWith;
  /**
   * Camera-space `[right, up, forward]` direction the leading edge (`cuttingEdge.dir` or `backEdge`)
   * should face on this keyframe (e.g. `[0, -1, 0.3]` for a downward chop, `[-1, 0, 0.2]` for a right-to-left slash).
   */
  edgeDir?: [number, number, number];
  /** Preferred elbow drop bias (`-1..+1`, default `0.35`). */
  elbowDrop?: number;
  /** Lock the off-hand onto the weapon's `offHandSocket` (or `offHandPart`) in 6-DOF on this segment. */
  lockOffHand?: boolean;
  /** Optional named weapon part or movingPart for off-hand targeting (`'pump'`, `'bolt'`, `'magWell'`, `'bowString'`, `'breech'`, etc.). */
  offHandPart?: string;
  /** Optional off-hand palm roll bias in degrees when locked. */
  offHandRollDeg?: number;
  /**
   * Direction the support elbow points from the arm's line, as `[right, up, forward]`, when the off hand is locked
   * on a bot or Mixamo skeleton. Set it on the ready pose or the layer (it is not keyed). Without it the elbow comes
   * from the solver, which can flip between two equally good arms from one frame to the next.
   */
  offHandElbow?: [number, number, number];
  /** Optional `0..1` articulation phases for `weaponRig.movingParts` on this keyframe (e.g. `{ pump: 1.0 }`). */
  partPhases?: Record<string, number>;
  /** Ease applied to the segment starting at this key (`curve: 'eased'` layers only). */
  ease?: Ease;
  /**
   * `curve: 'flow'` layers: how fast the weapon is carried through this key. `1` (default) is the natural
   * speed, `0` stops on the key, `1.5`-`3` whips through it (use on strike keys).
   */
  speed?: number;
  /** `curve: 'flow'` layers: seconds to freeze on this key before carrying on (hit-stop). */
  hitPause?: number;
}

/**
 * - `'eased'` (default): each segment runs its own `ease`; speed can jump at keys. Suits recoil kicks.
 * - `'flow'`: one velocity-continuous path through all keys. Use for melee swings, throws and gestures.
 */
export type WeaponCurve = 'eased' | 'flow';

export interface WeaponIkLayer {
  /** Primary weapon hand (`R` or `L`). Compiled via 6-DOF socket-inverting arm+wrist IK into range-limited controls. */
  weaponIk: Side;
  keys: WeaponIkKey[];
  /** `set` (default) sets absolute camera-space weapon target; `add` offsets the active target underneath. */
  mode?: 'set' | 'add';
  /** How the path runs through the keys (default `'eased'`). */
  curve?: WeaponCurve;
  /** Default segment ease (default `inOut`). */
  ease?: Ease;
  /** Hold first key before `keys[0].t` and last key after `keys[last].t` (default true). */
  hold?: boolean;
  /** Layer-wide default leading feature (`'cuttingEdge'`, `'backEdge'`, `'tip'`, `'muzzle'`). */
  leadWith?: WeaponLeadWith;
  /** Layer-wide default for off-hand 6-DOF socket lock. */
  lockOffHand?: boolean;
  /** Layer-wide default named part for off-hand targeting (`'pump'`, `'bolt'`, `'bowString'`, etc.). */
  offHandPart?: string;
  /** Layer-wide default elbow drop bias. */
  elbowDrop?: number;
  /** Layer-wide default off-hand roll offset (deg). */
  offHandRollDeg?: number;
  /** Support elbow direction, as in `WeaponIkKey`. */
  offHandElbow?: [number, number, number];
  mute?: boolean;
  label?: string;
}

export interface MotionPoseSpec {
  schema: typeof MOTION_POSE_SCHEMA;
  rig?: string;
  name?: string;
  stance?: string;
  values?: Record<string, number>;
  weaponIk?: Partial<Record<Side, Omit<WeaponIkKey, 't' | 'ease'>>>;
}

export type MotionAnchorRef =
  | string
  | {
      /** Relative path to a `motion-pose/1` JSON or another `motion-spec/1` JSON (optional `#mark` suffix). */
      file?: string;
      /** Optional timestamp (s) to sample when `file` points to a `motion-spec/1`. */
      at?: number;
      /** Optional mark name (`start`|`strike`|`recover`|`end`) to sample when `file` points to a `motion-spec/1`. */
      atMark?: keyof MotionClipMarks;
      /** Optional inline anchor control overrides (used when resolved or authored inline). */
      values?: Record<string, number>;
      /** Optional inline base weapon-space anchor pose per side (`R`/`L`). */
      weaponIk?: Partial<Record<Side, Omit<WeaponIkKey, 't' | 'ease'>>>;
    };

export type MotionLayer = TrackLayer | PrimitiveLayer | WeaponIkLayer;

export interface MotionClipMarks {
  start?: number;
  strike?: number;
  recover?: number;
  end?: number;
}

export interface MotionEventCue {
  time: number;
  name: string;
  payload?: Record<string, unknown>;
}

/** Optional procedural camera punch synced to weapon fire, impact, or rack cues (exported into `.marks.json`). */
export interface MotionCameraImpulse {
  time: number;
  /** Upward camera pitch kick in degrees (+ = nose up). */
  pitchDeg?: number;
  /** Horizontal camera yaw kick in degrees (+ = right, - = left). */
  yawDeg?: number;
  /** Camera roll impulse in degrees. */
  rollDeg?: number;
  /** Temporary FOV punch in degrees (+ = widen, - = tighten). */
  fovKickDeg?: number;
  /** Exponential settle duration in seconds (default 0.16). */
  decaySec?: number;
}

export interface MotionPhaseTiming {
  windup: number;
  commit: number;
  recovery: number;
}

export interface MotionSpec {
  schema: typeof MOTION_SPEC_SCHEMA;
  rig: string;
  /** File-safe id; defaults to a slug of `name`. */
  id?: string;
  name: string;
  description?: string;
  /** Frames per second for baking (default 30). */
  fps?: number;
  duration: number;
  loop?: boolean;
  /** Base pose: a stance name (default `relaxed`) or a stance plus overrides. */
  stance?: string | { from?: string; values: Record<string, number> };
  /**
   * Optional shared anchor pose (`motion-pose/1` file path, `other.motion.json#mark`, or inline pose/weaponIk).
   * Resolved before compiling so every clip in a weapon set inherits one ready pose with zero-pop seams.
   */
  anchor?: MotionAnchorRef;
  /** Optional gameplay action phase marks (`start`/`strike`/`recover`/`end`, in seconds). */
  marks?: MotionClipMarks;
  /** Optional named gameplay cue markers (`MagazineOut`, `Eject`, `Cock`, `Hit`, etc.). */
  events?: MotionEventCue[];
  /** Optional procedural camera kick impulses synced to animation marks/events (exported to `.marks.json`). */
  cameraImpulses?: MotionCameraImpulse[];
  /** When true, baking omits finger bone tracks so engine-side grip shaping owns digits (`digits: "Look"`). */
  keepDigitsNeutral?: boolean;
  /** Optional contact-driven finger bone grip poses (`L` / `R`) applied on top of control-rig poses. */
  handGrips?: Partial<Record<Side, SolvedHandGripPose>>;
  layers: MotionLayer[];
}

/** One compiled channel: writes a single control over time. */
type Channel =
  | { kind: 'keys'; control: string; times: number[]; values: number[]; eases: Ease[]; mode: 'set' | 'add'; hold: boolean; layer: number }
  | { kind: 'ramp'; control: string; start: number; end: number; target: number; ease: Ease; hold: boolean; layer: number }
  | { kind: 'osc'; control: string; start: number; end: number; from: number; to: number; hz: number; fade: number; mode: 'set' | 'add'; layer: number };

export interface CompiledWeaponIkKey {
  t: number;
  pos?: [number, number, number];
  aimMode?: 'crosshair' | 'angles';
  aimAngles?: [number, number];
  rollDeg?: number;
  leadWith?: WeaponLeadWith;
  edgeDir?: [number, number, number];
  elbowDrop?: number;
  lockOffHand?: boolean;
  offHandPart?: string;
  offHandRollDeg?: number;
  partPhases?: Record<string, number>;
  ease: Ease;
  speed?: number;
  hitPause?: number;
}

export interface CompiledWeaponIkChannel {
  side: Side;
  mode: 'set' | 'add';
  curve: WeaponCurve;
  hold: boolean;
  defaultLeadWith?: WeaponLeadWith;
  defaultLockOffHand?: boolean;
  defaultOffHandPart?: string;
  defaultElbowDrop?: number;
  defaultOffHandRollDeg?: number;
  keys: CompiledWeaponIkKey[];
  layer: number;
}

export interface EvaluatedWeaponIkTarget {
  side: Side;
  pos: [number, number, number];
  aimMode: 'crosshair' | 'angles';
  /** Offset added on top of `'crosshair'` or absolute `[yawDeg, pitchDeg]` when `aimMode === 'angles'`. */
  aimAngles: [number, number];
  rollDeg: number;
  leadWith?: WeaponLeadWith;
  edgeDir?: [number, number, number];
  elbowDrop: number;
  lockOffHand: boolean;
  offHandPart?: string;
  offHandRollDeg: number;
  partPhases?: Record<string, number>;
}

export interface CompiledMotion {
  spec: MotionSpec;
  id: string;
  fps: number;
  duration: number;
  base: ControlValues;
  channels: Channel[];
  weaponIkChannels: CompiledWeaponIkChannel[];
  errors: string[];
  warnings: string[];
}

export interface ClampSummary {
  control: string;
  reason: ClampReport['reason'];
  by?: string;
  /** First and last time (s) the clamp applied. */
  from: number;
  to: number;
  frames: number;
  /** Frame with the largest correction. */
  worst: { time: number; requested: number; applied: number };
}

export function slugify(text: string): string {
  return text.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'motion';
}

function evalCubicBezier(p1x: number, p1y: number, p2x: number, p2y: number, u: number): number {
  if (u <= 0) return 0;
  if (u >= 1) return 1;
  // Solve B_x(s) = u for s in [0, 1] using Newton-Raphson with bisection fallback
  const cx = 3 * p1x;
  const bx = 3 * (p2x - p1x) - cx;
  const ax = 1 - cx - bx;
  const sampleX = (s: number) => ((ax * s + bx) * s + cx) * s;
  const sampleDX = (s: number) => (3 * ax * s + 2 * bx) * s + cx;

  let s = u;
  for (let i = 0; i < 6; i++) {
    const err = sampleX(s) - u;
    if (Math.abs(err) < 1e-6) break;
    const dx = sampleDX(s);
    if (Math.abs(dx) < 1e-6) break;
    s = Math.min(1, Math.max(0, s - err / dx));
  }
  if (Math.abs(sampleX(s) - u) > 1e-5) {
    let lo = 0, hi = 1;
    s = u;
    for (let i = 0; i < 16; i++) {
      const mid = (lo + hi) * 0.5;
      if (sampleX(mid) < u) lo = mid;
      else hi = mid;
      s = mid;
    }
  }
  const cy = 3 * p1y;
  const by = 3 * (p2y - p1y) - cy;
  const ay = 1 - cy - by;
  return ((ay * s + by) * s + cy) * s;
}

function evalSpringEase(stiffness: number, damping: number, u: number): number {
  if (u <= 0) return 0;
  if (u >= 1) return 1;
  const k = Math.max(1, stiffness);
  const c = Math.max(0.1, damping);
  const w0 = Math.sqrt(k);
  const zeta = c / (2 * w0);
  // Evaluate unit-mass damped harmonic step response over normalized horizon T = 1.0s
  const raw = (t: number): number => {
    if (zeta < 0.999) {
      const wd = w0 * Math.sqrt(1 - zeta * zeta);
      const decay = Math.exp(-zeta * w0 * t);
      return 1 - decay * (Math.cos(wd * t) + ((zeta * w0) / wd) * Math.sin(wd * t));
    }
    if (zeta <= 1.001) {
      const decay = Math.exp(-w0 * t);
      return 1 - decay * (1 + w0 * t);
    }
    const r1 = -w0 * (zeta - Math.sqrt(zeta * zeta - 1));
    const r2 = -w0 * (zeta + Math.sqrt(zeta * zeta - 1));
    return 1 - (r2 * Math.exp(r1 * t) - r1 * Math.exp(r2 * t)) / (r2 - r1);
  };
  const endVal = raw(1);
  return Math.abs(endVal) > 1e-5 ? raw(u) / endVal : u;
}

export function ease(kind: Ease, u: number): number {
  const t = Math.min(1, Math.max(0, u));
  if (Array.isArray(kind) && kind.length === 4) {
    return evalCubicBezier(kind[0], kind[1], kind[2], kind[3], t);
  }
  if (kind && typeof kind === 'object' && 'spring' in kind) {
    return evalSpringEase(kind.spring[0], kind.spring[1], t);
  }
  switch (kind) {
    case 'linear': return t;
    case 'in': return t * t;
    case 'out': return 1 - (1 - t) * (1 - t);
    case 'step': return t < 1 ? 0 : 1;
    case 'spring': return evalSpringEase(220, 18, t);
    case 'whipIn':
    case 'snapOut':
    case 'backOut':
    case 'anticipation': {
      const b = NAMED_BEZIER[kind]!;
      return evalCubicBezier(b[0], b[1], b[2], b[3], t);
    }
    default: return t * t * (3 - 2 * t);
  }
}

function smoothstep(e0: number, e1: number, x: number): number {
  if (e1 <= e0) return x >= e1 ? 1 : 0;
  return ease('inOut', (x - e0) / (e1 - e0));
}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** Validate structure and compile a spec into channels. Problems are returned, never thrown. */
export function compileMotion(spec: MotionSpec, rig: SpecRig): CompiledMotion {
  const profile = rig.profile;
  const errors: string[] = [];
  const warnings: string[] = [];
  const s = (spec ?? {}) as Partial<MotionSpec>;
  if (s.schema !== MOTION_SPEC_SCHEMA) errors.push(`schema: expected "${MOTION_SPEC_SCHEMA}"`);
  if (s.rig !== profile.id) errors.push(`rig: expected "${profile.id}" (got ${JSON.stringify(s.rig)})`);
  if (typeof s.name !== 'string' || !s.name.trim()) errors.push('name: required');
  const fps = s.fps ?? 30;
  if (!isNum(fps) || fps < 1 || fps > 120) errors.push('fps: must be a number between 1 and 120');
  const duration = s.duration as number;
  if (!isNum(duration) || duration <= 0 || duration > 600) errors.push('duration: must be a number of seconds between 0 and 600');
  if (!Array.isArray(s.layers)) errors.push('layers: must be an array');

  // Base stance
  let base: ControlValues = {};
  const stanceName = typeof s.stance === 'string' ? s.stance : s.stance?.from ?? (profile.stances.relaxed ? 'relaxed' : 'rest');
  try {
    base = rig.stance(stanceName);
  } catch {
    errors.push(`stance: unknown stance "${stanceName}" (available: rest, ${Object.keys(profile.stances).join(', ')})`);
    base = rig.stance('rest');
  }
  if (s.stance && typeof s.stance === 'object') {
    for (const [k, v] of Object.entries(s.stance.values ?? {})) {
      if (!profile.controlById.has(k)) errors.push(`stance.values.${k}: unknown control`);
      else if (!isNum(v)) errors.push(`stance.values.${k}: must be a number`);
      else base[k] = v;
    }
  }

  // Optional inline anchor values & base weaponIk pose
  const dur = isNum(duration) ? duration : 0;
  const weaponIkChannels: CompiledWeaponIkChannel[] = [];
  if (s.anchor && typeof s.anchor === 'object') {
    if (s.anchor.values) {
      for (const [k, v] of Object.entries(s.anchor.values)) {
        if (!profile.controlById.has(k)) errors.push(`anchor.values.${k}: unknown control`);
        else if (!isNum(v)) errors.push(`anchor.values.${k}: must be a number`);
        else base[k] = v;
      }
    }
    if (s.anchor.weaponIk) {
      for (const side of ['R', 'L'] as const) {
        const wPose = s.anchor.weaponIk[side];
        if (!wPose) continue;
        compileWeaponIk(
          {
            weaponIk: side,
            mode: 'set',
            hold: true,
            keys: [{ t: 0, ...wPose }],
          },
          `anchor.weaponIk.${side}`,
          -1,
        );
      }
    }
  }

  const channels: Channel[] = [];
  (Array.isArray(s.layers) ? s.layers : []).forEach((layer, i) => {
    const where = `layers[${i}]`;
    if (!layer || typeof layer !== 'object') {
      errors.push(`${where}: must be an object`);
      return;
    }
    if (layer.mute) return;
    if ('track' in layer) compileTrack(layer, where, i);
    else if ('primitive' in layer) compilePrimitive(layer, where, i);
    else if ('weaponIk' in layer) compileWeaponIk(layer, where, i);
    else errors.push(`${where}: needs "track", "primitive", or "weaponIk"`);
  });

  // Validate optional action phase marks (`start`/`strike`/`recover`/`end`)
  if (s.marks !== undefined) {
    if (!s.marks || typeof s.marks !== 'object') {
      errors.push('marks: must be an object with optional start/strike/recover/end timestamps');
    } else {
      const order: Array<keyof MotionClipMarks> = ['start', 'strike', 'recover', 'end'];
      let prevKey: string | null = null;
      let prevVal = -Infinity;
      for (const k of order) {
        const v = s.marks[k];
        if (v === undefined) continue;
        if (!isNum(v)) {
          errors.push(`marks.${k}: must be a finite number`);
          continue;
        }
        if (v < 0 || v > dur + 1e-9) warnings.push(`marks.${k}: time ${v} is outside 0..${dur}`);
        if (v < prevVal - 1e-9 && prevKey) {
          warnings.push(`marks.${k} (${v}) precedes marks.${prevKey} (${prevVal})`);
        }
        prevKey = k;
        prevVal = v;
      }
    }
  }

  // Validate optional named event cues
  if (s.events !== undefined) {
    if (!Array.isArray(s.events)) {
      errors.push('events: must be an array of { time, name } objects');
    } else {
      s.events.forEach((ev, idx) => {
        if (!ev || typeof ev !== 'object') {
          errors.push(`events[${idx}]: must be an object`);
          return;
        }
        if (!isNum(ev.time)) errors.push(`events[${idx}].time: must be a finite number`);
        else if (ev.time < 0 || ev.time > dur + 1e-9) warnings.push(`events[${idx}].time (${ev.time}) is outside 0..${dur}`);
        if (typeof ev.name !== 'string' || !ev.name.trim()) errors.push(`events[${idx}].name: required non-empty string`);
      });
    }
  }

  function compileTrack(l: TrackLayer, where: string, index: number) {
    if (!profile.controlById.has(l.track)) {
      errors.push(`${where}.track: unknown control "${l.track}"${suggest(profile, l.track)}`);
      return;
    }
    if (l.mode !== undefined && l.mode !== 'set' && l.mode !== 'add') errors.push(`${where}.mode: must be "set" or "add"`);
    if (l.ease !== undefined && !isValidEase(l.ease)) errors.push(`${where}.ease: must be one of ${EASES.join(', ')}, [x1,y1,x2,y2], or {spring:[k,c]}`);
    if (!Array.isArray(l.keys) || l.keys.length === 0) {
      errors.push(`${where}.keys: needs at least one [time, value] key`);
      return;
    }
    const times: number[] = [];
    const values: number[] = [];
    const eases: Ease[] = [];
    let ok = true;
    l.keys.forEach((k, j) => {
      if (!Array.isArray(k) || !isNum(k[0]) || !isNum(k[1])) {
        errors.push(`${where}.keys[${j}]: must be [time, value] or [time, value, ease]`);
        ok = false;
        return;
      }
      if (k[2] !== undefined && !isValidEase(k[2])) errors.push(`${where}.keys[${j}][2]: invalid ease`);
      if (j > 0 && k[0] <= times[times.length - 1]) {
        errors.push(`${where}.keys[${j}]: times must increase`);
        ok = false;
      }
      if (k[0] < 0 || k[0] > dur + 1e-9) warnings.push(`${where}.keys[${j}]: time ${k[0]} is outside 0..${dur}`);
      times.push(k[0]);
      values.push(k[1]);
      eases.push(k[2] ?? l.ease ?? 'inOut');
    });
    if (!ok) return;
    channels.push({ kind: 'keys', control: l.track, times, values, eases, mode: l.mode ?? 'set', hold: l.hold ?? true, layer: index });
  }

  function compilePrimitive(l: PrimitiveLayer, where: string, index: number) {
    const def = profile.primitives[l.primitive];
    if (!def) {
      errors.push(`${where}.primitive: unknown primitive "${l.primitive}" (available: ${Object.keys(profile.primitives).join(', ')})`);
      return;
    }
    if (!isNum(l.start) || !isNum(l.end) || l.end <= l.start) {
      errors.push(`${where}: needs numeric start < end`);
      return;
    }
    if (l.start < 0 || l.end > dur + 1e-9) warnings.push(`${where}: span ${l.start}..${l.end} is outside 0..${dur}`);
    if (l.ease !== undefined && !isValidEase(l.ease)) errors.push(`${where}.ease: must be one of ${EASES.join(', ')}, [x1,y1,x2,y2], or {spring:[k,c]}`);

    // Sides
    let sides: Array<'L' | 'R' | null> = [null];
    const sided = def.kind === 'crouch' || Boolean(def.sided);
    if (def.kind === 'crouch') sides = ['L', 'R'];
    else if (sided) {
      if (l.side === 'L' || l.side === 'R') sides = [l.side];
      else if (l.side === 'both') sides = ['L', 'R'];
      else {
        errors.push(`${where}.side: "${l.primitive}" needs side "L", "R" or "both"`);
        return;
      }
    } else if (l.side !== undefined) warnings.push(`${where}.side: "${l.primitive}" is not sided; ignored`);

    // Params
    const params: Record<string, number | string> = {};
    const defs = def.params ?? {};
    for (const [k, v] of Object.entries(l.params ?? {})) {
      const p = defs[k];
      if (!p) {
        errors.push(`${where}.params.${k}: unknown parameter (available: ${Object.keys(defs).join(', ') || 'none'})`);
        continue;
      }
      if (p.type === 'number' && !isNum(v)) errors.push(`${where}.params.${k}: must be a number`);
      else if (p.type === 'control' && (typeof v !== 'string' || !profile.controlById.has(v))) {
        errors.push(`${where}.params.${k}: unknown control "${String(v)}"${typeof v === 'string' ? suggest(profile, v) : ''}`);
      } else params[k] = v;
    }
    for (const [k, p] of Object.entries(defs)) {
      if (params[k] === undefined && p.default !== undefined) params[k] = p.default;
      if (params[k] === undefined && !p.optional) errors.push(`${where}.params.${k}: required`);
    }

    const sub = (text: string, side: 'L' | 'R' | null) =>
      side ? text.replace(/\{S\}/g, side).replace(/\{s\}/g, side.toLowerCase()) : text;
    const value = (v: PrimitiveValue, control: string): number | undefined => {
      if (isNum(v)) return v;
      if (typeof v !== 'string') return undefined;
      if (v.startsWith('@')) {
        try {
          return rig.stance(v.slice(1))[control];
        } catch {
          errors.push(`${where}: primitive references unknown stance ${v}`);
          return undefined;
        }
      }
      const neg = v.startsWith('-$');
      const name = v.replace(/^-?\$/, '');
      const raw = params[name];
      if (!isNum(raw)) return undefined;
      return neg ? -raw : raw;
    };
    const controlOf = (c: string, side: 'L' | 'R' | null): string | undefined => {
      const id = c.startsWith('$') ? String(params[c.slice(1)] ?? '') : sub(c, side);
      if (!profile.controlById.has(id)) {
        errors.push(`${where}: primitive "${l.primitive}" writes unknown control "${id}"`);
        return undefined;
      }
      return id;
    };

    if (def.kind === 'ramp') {
      for (const side of sides) {
        for (const t of def.targets) {
          const control = controlOf(t.control, side);
          if (!control) continue;
          const target = value(t.value, control);
          if (target === undefined) continue;
          channels.push({ kind: 'ramp', control, start: l.start, end: l.end, target, ease: l.ease ?? 'inOut', hold: l.hold ?? true, layer: index });
        }
      }
    } else if (def.kind === 'oscillate') {
      if (l.mode !== undefined && l.mode !== 'set' && l.mode !== 'add') errors.push(`${where}.mode: must be "set" or "add"`);
      const span = l.end - l.start;
      const cycles = def.cycles !== undefined ? value(def.cycles, '') : undefined;
      const hz = cycles !== undefined ? cycles / span : def.hz !== undefined ? value(def.hz, '') : undefined;
      const fade = def.fade !== undefined ? value(def.fade, '') ?? 0.15 : 0.15;
      if (!isNum(hz) || hz <= 0) {
        errors.push(`${where}: oscillation rate must be a positive number`);
        return;
      }
      for (const side of sides) {
        for (const ch of def.channels) {
          const control = controlOf(ch.control, side);
          if (!control) continue;
          const from = value(ch.from, control);
          const to = value(ch.to, control);
          if (from === undefined || to === undefined) continue;
          channels.push({ kind: 'osc', control, start: l.start, end: l.end, from, to, hz, fade: Math.min(fade, span / 2), mode: l.mode ?? 'set', layer: index });
        }
      }
    } else {
      compileCrouch(def, l, params, index);
    }
  }

  function compileCrouch(def: Extract<PrimitiveTemplate, { kind: 'crouch' }>, l: PrimitiveLayer, params: Record<string, number | string>, index: number) {
    const drop = Number(params.drop);
    const subS = (t: string, side: 'L' | 'R') => t.replace(/\{S\}/g, side).replace(/\{s\}/g, side.toLowerCase());
    // Use the left leg's lengths for both sides (the rig is symmetric).
    const T = rig.restBonePosition(subS(def.legs.calf, 'L')).distanceTo(rig.restBonePosition(subS(def.legs.thigh, 'L')));
    const S = rig.restBonePosition(subS(def.legs.foot, 'L')).distanceTo(rig.restBonePosition(subS(def.legs.calf, 'L')));
    const D = Math.max(Math.abs(T - S) + 1e-3, T + S - drop);
    const kneeInterior = Math.acos(Math.max(-1, Math.min(1, (T * T + S * S - D * D) / (2 * T * S))));
    const knee = 180 - kneeInterior / (Math.PI / 180);
    const hip = Math.acos(Math.max(-1, Math.min(1, (T * T + D * D - S * S) / (2 * T * D)))) / (Math.PI / 180);
    const ankle = knee - hip;
    const lean = isNum(params.lean) ? params.lean : hip * 0.4;
    const push = (control: string, target: number) =>
      channels.push({ kind: 'ramp', control, start: l.start, end: l.end, target, ease: l.ease ?? 'inOut', hold: l.hold ?? true, layer: index });
    push(def.controls.height, -drop);
    for (const side of ['L', 'R'] as const) {
      push(subS(def.controls.legRaise, side), hip);
      push(subS(def.controls.knee, side), knee);
      push(subS(def.controls.ankle, side), ankle);
    }
    if (def.controls.lean) push(def.controls.lean, lean);
  }

  function compileWeaponIk(l: WeaponIkLayer, where: string, index: number) {
    if (l.weaponIk !== 'L' && l.weaponIk !== 'R') {
      errors.push(`${where}.weaponIk: must be "R" or "L"`);
      return;
    }
    if (l.mode !== undefined && l.mode !== 'set' && l.mode !== 'add') {
      errors.push(`${where}.mode: must be "set" or "add"`);
    }
    if (l.ease !== undefined && !isValidEase(l.ease)) {
      errors.push(`${where}.ease: invalid ease`);
    }
    if (l.curve !== undefined && l.curve !== 'eased' && l.curve !== 'flow') {
      errors.push(`${where}.curve: must be "eased" or "flow"`);
    }
    for (const [at, dir] of [[where, l.offHandElbow], ...(l.keys ?? []).map((k, i) => [`${where}.keys[${i}]`, k.offHandElbow])] as const) {
      if (dir === undefined) continue;
      if (!Array.isArray(dir) || dir.length !== 3 || !dir.every(isNum) || dir.every((v) => v === 0)) {
        errors.push(`${at}.offHandElbow: must be a [right, up, forward] direction`);
      } else if (at !== where && index >= 0) {
        warnings.push(`${at}.offHandElbow is ignored: set it on the layer or the ready pose`);
      }
    }
    const flow = l.curve === 'flow';
    if (flow && l.ease !== undefined) warnings.push(`${where}.ease: ignored on a "flow" curve`);
    if (!Array.isArray(l.keys) || l.keys.length === 0) {
      errors.push(`${where}.keys: needs at least one weaponIk key`);
      return;
    }
    const compiledKeys: CompiledWeaponIkKey[] = [];
    let ok = true;
    l.keys.forEach((k, j) => {
      if (!k || typeof k !== 'object' || !isNum(k.t)) {
        errors.push(`${where}.keys[${j}]: must be an object with numeric t`);
        ok = false;
        return;
      }
      if (j > 0 && k.t <= compiledKeys[compiledKeys.length - 1].t) {
        errors.push(`${where}.keys[${j}]: times must increase`);
        ok = false;
      }
      if (k.t < 0 || k.t > dur + 1e-9) warnings.push(`${where}.keys[${j}]: time ${k.t} is outside 0..${dur}`);
      if (k.ease !== undefined && !isValidEase(k.ease)) {
        errors.push(`${where}.keys[${j}].ease: invalid ease`);
      }
      if (flow && k.ease !== undefined) warnings.push(`${where}.keys[${j}].ease: ignored on a "flow" curve`);
      for (const f of ['speed', 'hitPause'] as const) {
        if (k[f] === undefined) continue;
        if (!isNum(k[f]) || k[f] < 0) errors.push(`${where}.keys[${j}].${f}: must be a number >= 0`);
        else if (!flow) warnings.push(`${where}.keys[${j}].${f}: only used on a "flow" curve`);
      }
      let pos: [number, number, number] | undefined;
      if (k.pos !== undefined) {
        if (!Array.isArray(k.pos) || k.pos.length !== 3 || !k.pos.every(isNum)) {
          errors.push(`${where}.keys[${j}].pos: must be [bearingRightDeg, bearingUpDeg, reachM]`);
          ok = false;
        } else {
          pos = [k.pos[0], k.pos[1], k.pos[2]];
        }
      }
      let aimMode: 'crosshair' | 'angles' | undefined;
      let aimAngles: [number, number] | undefined;
      let rollFromAim: number | undefined;
      if (k.aim === 'crosshair') {
        aimMode = 'crosshair';
        aimAngles = [0, 0];
      } else if (Array.isArray(k.aim) && (k.aim.length === 2 || k.aim.length === 3) && k.aim.every(isNum)) {
        aimMode = 'angles';
        aimAngles = [k.aim[0], k.aim[1]];
        if (k.aim.length === 3) rollFromAim = k.aim[2];
      } else if (k.aim !== undefined) {
        errors.push(`${where}.keys[${j}].aim: must be "crosshair", [yawDeg, pitchDeg], or [yawDeg, pitchDeg, rollDeg]`);
        ok = false;
      }
      let edgeDir: [number, number, number] | undefined;
      if (k.edgeDir !== undefined) {
        if (!Array.isArray(k.edgeDir) || k.edgeDir.length !== 3 || !k.edgeDir.every(isNum)) {
          errors.push(`${where}.keys[${j}].edgeDir: must be [right, up, forward]`);
          ok = false;
        } else {
          edgeDir = [k.edgeDir[0], k.edgeDir[1], k.edgeDir[2]];
        }
      }
      let partPhases: Record<string, number> | undefined;
      if (k.partPhases && typeof k.partPhases === 'object') {
        const cleaned: Record<string, number> = {};
        for (const [pk, pv] of Object.entries(k.partPhases)) {
          if (isNum(pv)) cleaned[pk] = pv;
        }
        if (Object.keys(cleaned).length > 0) partPhases = cleaned;
      }
      compiledKeys.push({
        t: k.t,
        pos,
        aimMode,
        aimAngles,
        rollDeg: isNum(k.rollDeg) ? k.rollDeg : rollFromAim,
        leadWith: k.leadWith,
        edgeDir,
        elbowDrop: isNum(k.elbowDrop) ? k.elbowDrop : undefined,
        lockOffHand: typeof k.lockOffHand === 'boolean' ? k.lockOffHand : undefined,
        offHandPart: typeof k.offHandPart === 'string' && k.offHandPart.trim() ? k.offHandPart.trim() : undefined,
        offHandRollDeg: isNum(k.offHandRollDeg) ? k.offHandRollDeg : undefined,
        partPhases,
        ease: k.ease ?? l.ease ?? 'inOut',
        speed: isNum(k.speed) ? k.speed : undefined,
        hitPause: isNum(k.hitPause) ? k.hitPause : undefined,
      });
    });
    if (!ok) return;
    weaponIkChannels.push({
      side: l.weaponIk,
      mode: l.mode ?? 'set',
      curve: flow ? 'flow' : 'eased',
      hold: l.hold ?? true,
      defaultLeadWith: l.leadWith,
      defaultLockOffHand: typeof l.lockOffHand === 'boolean' ? l.lockOffHand : undefined,
      defaultOffHandPart: typeof l.offHandPart === 'string' && l.offHandPart.trim() ? l.offHandPart.trim() : undefined,
      defaultElbowDrop: isNum(l.elbowDrop) ? l.elbowDrop : undefined,
      defaultOffHandRollDeg: isNum(l.offHandRollDeg) ? l.offHandRollDeg : undefined,
      keys: compiledKeys,
      layer: index,
    });
  }

  return {
    spec,
    id: typeof s.id === 'string' && s.id.trim() ? slugify(s.id) : slugify(typeof s.name === 'string' ? s.name : 'motion'),
    fps: isNum(fps) ? fps : 30,
    duration: dur,
    base,
    channels,
    weaponIkChannels,
    errors,
    warnings,
  };
}

function suggest(profile: ControlProfile, id: string): string {
  const parts = id.split('.');
  const prefix = parts.slice(0, -1).join('.') + '.';
  const last = parts[parts.length - 1];
  let hits = parts.length > 1 ? profile.controls.filter((c) => c.id.startsWith(prefix)) : [];
  if (!hits.length) hits = profile.controls.filter((c) => c.id.endsWith(`.${last}`));
  if (!hits.length) hits = profile.controls.filter((c) => editDistance(c.id, id) <= 3);
  hits = hits.slice(0, 5);
  return hits.length ? ` (did you mean ${hits.map((h) => h.id).join(', ')}?)` : '';
}

function editDistance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array<number>(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return d[a.length][b.length];
}

function evalChannel(ch: Channel, t: number, under: number): number | undefined {
  if (ch.kind === 'keys') {
    const n = ch.times.length;
    let v: number | undefined;
    if (t <= ch.times[0]) v = ch.hold || t === ch.times[0] ? ch.values[0] : undefined;
    else if (t >= ch.times[n - 1]) v = ch.hold || t === ch.times[n - 1] ? ch.values[n - 1] : undefined;
    else {
      let i = 0;
      while (i < n - 1 && t > ch.times[i + 1]) i++;
      const u = (t - ch.times[i]) / (ch.times[i + 1] - ch.times[i]);
      v = ch.values[i] + (ch.values[i + 1] - ch.values[i]) * ease(ch.eases[i], u);
    }
    if (v === undefined) return undefined;
    return ch.mode === 'add' ? under + v : v;
  }
  if (ch.kind === 'ramp') {
    if (t < ch.start) return undefined;
    if (t >= ch.end) return ch.hold ? ch.target : undefined;
    return under + (ch.target - under) * ease(ch.ease, (t - ch.start) / (ch.end - ch.start));
  }
  if (t < ch.start || t > ch.end) return undefined;
  const local = t - ch.start;
  const osc = ch.from + (ch.to - ch.from) * (1 - Math.cos(2 * Math.PI * ch.hz * local)) / 2;
  const w = ch.fade > 0 ? Math.min(smoothstep(0, ch.fade, local), smoothstep(0, ch.fade, ch.end - t)) : 1;
  if (ch.mode === 'add') return under + w * (osc - ch.from);
  return under + (osc - under) * w;
}

/** Raw (unclamped) control values at time t. */
export function evaluateMotionAt(compiled: CompiledMotion, t: number): ControlValues {
  const values: ControlValues = { ...compiled.base };
  for (const ch of compiled.channels) {
    const v = evalChannel(ch, t, values[ch.control]);
    if (v !== undefined) values[ch.control] = v;
  }
  return values;
}

/** Evaluates all active `weaponIk` camera-space targets at time `t`. */
export function evaluateWeaponIkAt(compiled: CompiledMotion, t: number): Partial<Record<Side, EvaluatedWeaponIkTarget>> {
  const out: Partial<Record<Side, EvaluatedWeaponIkTarget>> = {};
  for (const ch of compiled.weaponIkChannels) {
    const ks = ch.keys;
    if (ks.length === 0) continue;
    let active = true;
    let k0 = ks[0];
    let k1 = ks[0];
    let f = 0;
    if (t <= ks[0].t) {
      if (!ch.hold && Math.abs(t - ks[0].t) > 1e-6) active = false;
    } else if (t >= ks[ks.length - 1].t) {
      if (!ch.hold && Math.abs(t - ks[ks.length - 1].t) > 1e-6) active = false;
      k0 = ks[ks.length - 1];
      k1 = k0;
    } else {
      let i = 0;
      while (i < ks.length - 1 && t > ks[i + 1].t) i++;
      k0 = ks[i];
      k1 = ks[i + 1];
      const u = (t - k0.t) / Math.max(1e-9, k1.t - k0.t);
      f = ease(k0.ease, u);
    }
    if (!active) continue;

    if (ch.curve === 'flow') {
      const absoluteAim = !(ch.mode === 'add' && out[ch.side]) && ks.every((k) => k.aimMode !== 'crosshair');
      // Every field is already sampled at `t`; the blend below then only layers it over what is underneath.
      const sampled: CompiledWeaponIkKey = {
        ...k0,
        ...sampleFlowKeys(ks, t, { loop: compiled.spec.loop === true, absoluteAim }),
        aimMode: ks.some((k) => k.aimMode === 'angles') ? 'angles' : ks.find((k) => k.aimMode)?.aimMode,
      };
      k0 = sampled;
      k1 = sampled;
    }

    const lerpNum = (a: number | undefined, b: number | undefined, fallback: number): number => {
      const av = a ?? b ?? fallback;
      const bv = b ?? a ?? fallback;
      return av + (bv - av) * f;
    };
    const lerpVec3 = (
      a: [number, number, number] | undefined,
      b: [number, number, number] | undefined,
      fallback: [number, number, number],
    ): [number, number, number] => {
      const av = a ?? b ?? fallback;
      const bv = b ?? a ?? fallback;
      return [
        av[0] + (bv[0] - av[0]) * f,
        av[1] + (bv[1] - av[1]) * f,
        av[2] + (bv[2] - av[2]) * f,
      ];
    };
    const lerpVec2 = (
      a: [number, number] | undefined,
      b: [number, number] | undefined,
      fallback: [number, number],
    ): [number, number] => {
      const av = a ?? b ?? fallback;
      const bv = b ?? a ?? fallback;
      return [av[0] + (bv[0] - av[0]) * f, av[1] + (bv[1] - av[1]) * f];
    };

    const lerpPhases = (
      a: Record<string, number> | undefined,
      b: Record<string, number> | undefined,
      under: Record<string, number> | undefined,
    ): Record<string, number> | undefined => {
      if (!a && !b) return under;
      const merged: Record<string, number> = under ? { ...under } : {};
      const keys = new Set<string>([...Object.keys(a ?? {}), ...Object.keys(b ?? {})]);
      for (const pk of keys) {
        const av = a?.[pk] ?? b?.[pk] ?? merged[pk] ?? 0;
        const bv = b?.[pk] ?? a?.[pk] ?? merged[pk] ?? 0;
        merged[pk] = av + (bv - av) * f;
      }
      return Object.keys(merged).length > 0 ? merged : undefined;
    };

    const existing = out[ch.side];
    if (ch.mode === 'add' && existing) {
      const dPos = lerpVec3(k0.pos, k1.pos, [0, 0, 0]);
      const dAim = lerpVec2(k0.aimAngles, k1.aimAngles, [0, 0]);
      const dRoll = lerpNum(k0.rollDeg, k1.rollDeg, 0);
      const edgeDir =
        k0.edgeDir || k1.edgeDir
          ? lerpVec3(k0.edgeDir, k1.edgeDir, existing.edgeDir ?? [0, 0, 1])
          : existing.edgeDir;
      out[ch.side] = {
        ...existing,
        pos: [existing.pos[0] + dPos[0], existing.pos[1] + dPos[1], existing.pos[2] + dPos[2]],
        aimAngles: [existing.aimAngles[0] + dAim[0], existing.aimAngles[1] + dAim[1]],
        rollDeg: existing.rollDeg + dRoll,
        leadWith: k0.leadWith ?? ch.defaultLeadWith ?? existing.leadWith,
        edgeDir,
        lockOffHand: k0.lockOffHand ?? ch.defaultLockOffHand ?? existing.lockOffHand,
        offHandPart: k0.offHandPart ?? ch.defaultOffHandPart ?? existing.offHandPart,
        elbowDrop: k0.elbowDrop !== undefined || k1.elbowDrop !== undefined
          ? lerpNum(k0.elbowDrop, k1.elbowDrop, existing.elbowDrop)
          : existing.elbowDrop,
        offHandRollDeg: k0.offHandRollDeg !== undefined || k1.offHandRollDeg !== undefined
          ? lerpNum(k0.offHandRollDeg, k1.offHandRollDeg, existing.offHandRollDeg)
          : existing.offHandRollDeg,
        partPhases: lerpPhases(k0.partPhases, k1.partPhases, existing.partPhases),
      };
    } else {
      const defaultPos: [number, number, number] = ch.side === 'R' ? [16, -13, 0.42] : [-16, -13, 0.42];
      const pos = lerpVec3(k0.pos, k1.pos, existing?.pos ?? defaultPos);
      const aimMode: 'crosshair' | 'angles' =
        k0.aimMode === 'angles' || k1.aimMode === 'angles'
          ? 'angles'
          : k0.aimMode ?? k1.aimMode ?? existing?.aimMode ?? 'angles';
      const aimAngles = lerpVec2(k0.aimAngles, k1.aimAngles, existing?.aimAngles ?? [0, 0]);
      const rollDeg = lerpNum(k0.rollDeg, k1.rollDeg, existing?.rollDeg ?? 0);
      const leadWith = k0.leadWith ?? ch.defaultLeadWith ?? existing?.leadWith;
      const edgeDir =
        k0.edgeDir || k1.edgeDir
          ? lerpVec3(k0.edgeDir, k1.edgeDir, existing?.edgeDir ?? [0, 0, 1])
          : existing?.edgeDir;
      const elbowDrop = lerpNum(k0.elbowDrop, k1.elbowDrop, ch.defaultElbowDrop ?? existing?.elbowDrop ?? 0.35);
      const offHandRollDeg = lerpNum(
        k0.offHandRollDeg,
        k1.offHandRollDeg,
        ch.defaultOffHandRollDeg ?? existing?.offHandRollDeg ?? 0,
      );
      const lockOffHand = k0.lockOffHand ?? ch.defaultLockOffHand ?? existing?.lockOffHand ?? false;
      const offHandPart = k0.offHandPart ?? ch.defaultOffHandPart ?? existing?.offHandPart;
      const partPhases = lerpPhases(k0.partPhases, k1.partPhases, existing?.partPhases);
      out[ch.side] = {
        side: ch.side,
        pos,
        aimMode,
        aimAngles,
        rollDeg,
        ...(leadWith ? { leadWith } : {}),
        ...(edgeDir ? { edgeDir } : {}),
        elbowDrop,
        lockOffHand,
        ...(offHandPart ? { offHandPart } : {}),
        offHandRollDeg,
        ...(partPhases ? { partPhases } : {}),
      };
    }
  }
  return out;
}

/**
 * Frame times 0..duration inclusive at the spec's fps, unioned with exact track/weaponIk keyframe
 * times, action `marks.*`, and `events[*].time` so crisp 10-40ms FPS flicks never get aliased away
 * between uniform 30fps grid samples.
 */
export function frameTimes(compiled: CompiledMotion): number[] {
  const dur = Math.max(0, compiled.duration);
  const n = Math.max(1, Math.round(dur * compiled.fps));
  const raw: number[] = Array.from({ length: n + 1 }, (_, i) => Math.min(dur, i / compiled.fps));

  const pushExact = (t: unknown) => {
    if (typeof t === 'number' && Number.isFinite(t) && t >= 0 && t <= dur + 1e-6) {
      raw.push(Math.max(0, Math.min(dur, t)));
    }
  };
  for (const ch of compiled.channels) {
    if (ch.kind === 'keys') {
      for (const kt of ch.times) pushExact(kt);
    } else {
      pushExact(ch.start);
      pushExact(ch.end);
    }
  }
  for (const wch of compiled.weaponIkChannels) {
    for (const k of wch.keys) {
      pushExact(k.t);
      if (wch.curve === 'flow' && k.hitPause) pushExact(k.t + k.hitPause);
    }
  }
  const m = compiled.spec.marks;
  if (m) {
    pushExact(m.start);
    pushExact(m.strike);
    pushExact(m.recover);
    pushExact(m.end);
  }
  if (Array.isArray(compiled.spec.events)) {
    for (const ev of compiled.spec.events) pushExact(ev.time);
  }

  raw.sort((a, b) => a - b);
  const dedup: number[] = [];
  for (const t of raw) {
    if (dedup.length === 0 || t - dedup[dedup.length - 1] > 1e-4) {
      dedup.push(t);
    }
  }
  if (dedup.length > 0 && Math.abs(dedup[dedup.length - 1] - dur) > 1e-6) {
    dedup[dedup.length - 1] = dur;
  }
  return dedup;
}

/**
 * Merges a loaded `MotionPoseSpec` (`motion-pose/1`) or sampled `MotionSpec` into a child spec's
 * `anchor` / `stance` so the resulting spec is 100% self-contained (zero-server browser safe).
 */
export function inlineAnchorPoseIntoSpec(
  spec: MotionSpec,
  anchorDoc: MotionPoseSpec | MotionSpec,
  rig?: ControlRig,
  options: { at?: number; atMark?: keyof MotionClipMarks } = {},
): MotionSpec {
  const next: MotionSpec = structuredClone(spec);
  let anchorValues: Record<string, number> = {};
  let anchorWeaponIk: Partial<Record<Side, Omit<WeaponIkKey, 't' | 'ease'>>> | undefined;

  if (anchorDoc.schema === MOTION_POSE_SCHEMA) {
    anchorValues = { ...(anchorDoc.values ?? {}) };
    if (anchorDoc.weaponIk) anchorWeaponIk = structuredClone(anchorDoc.weaponIk);
    if (!next.stance && anchorDoc.stance) next.stance = anchorDoc.stance;
  } else if (anchorDoc.schema === MOTION_SPEC_SCHEMA && rig) {
    const comp = compileMotion(anchorDoc, rig);
    const markTime =
      options.atMark && anchorDoc.marks ? anchorDoc.marks[options.atMark] : undefined;
    const t = Math.max(0, Math.min(comp.duration, options.at ?? markTime ?? 0));
    const raw = evaluateMotionAt(comp, t);
    anchorValues = rig.apply(raw, raw).values;
    rig.reset();
    const wEval = evaluateWeaponIkAt(comp, t);
    if (wEval.R || wEval.L) {
      anchorWeaponIk = {};
      for (const side of ['R', 'L'] as const) {
        const w = wEval[side];
        if (!w) continue;
        anchorWeaponIk[side] = {
          pos: [...w.pos],
          aim: w.aimMode === 'crosshair' ? 'crosshair' : [...w.aimAngles],
          rollDeg: w.rollDeg,
          elbowDrop: w.elbowDrop,
          lockOffHand: w.lockOffHand,
          offHandRollDeg: w.offHandRollDeg,
        };
      }
    }
  }

  const prevInline = next.anchor && typeof next.anchor === 'object' ? next.anchor : {};
  next.anchor = {
    values: { ...anchorValues, ...(prevInline.values ?? {}) },
    ...(anchorWeaponIk || prevInline.weaponIk
      ? { weaponIk: { ...(anchorWeaponIk ?? {}), ...(prevInline.weaponIk ?? {}) } }
      : {}),
  };
  return next;
}

/** Merge per-frame clamp reports into spans. */
export class ClampCollector {
  private readonly map = new Map<string, ClampSummary>();
  add(time: number, reports: ClampReport[]): void {
    for (const r of reports) {
      const key = `${r.control}|${r.reason}|${r.by ?? ''}`;
      const cur = this.map.get(key);
      const excess = Math.abs(r.requested - r.applied);
      if (!cur) {
        this.map.set(key, { control: r.control, reason: r.reason, by: r.by, from: time, to: time, frames: 1, worst: { time, requested: r.requested, applied: r.applied } });
      } else {
        cur.to = time;
        cur.frames++;
        if (excess > Math.abs(cur.worst.requested - cur.worst.applied)) cur.worst = { time, requested: r.requested, applied: r.applied };
      }
    }
  }
  list(): ClampSummary[] {
    return [...this.map.values()].sort((a, b) => a.from - b.from || a.control.localeCompare(b.control));
  }
}

/**
 * Total warped playback duration for a gameplay `MotionPhaseTiming` (Windup + Commit + Recovery).
 */
export function phaseWarpedDuration(timing: MotionPhaseTiming): number {
  return Math.max(0.02, Math.max(0, timing.windup) + Math.max(0, timing.commit) + Math.max(0, timing.recovery));
}

/**
 * Maps a warped playback time `tPlay` (in `0..windup+commit+recovery`) onto the authored spec's
 * timeline using its `marks` (`start`, `strike`, `recover`, `end`).
 * Falls back cleanly to proportional splits if some marks are omitted.
 */
export function warpPhaseTime(spec: Pick<MotionSpec, 'duration' | 'marks'>, tPlay: number, timing: MotionPhaseTiming): number {
  const dur = Math.max(0.02, spec.duration || 1);
  const m = spec.marks ?? {};
  const mStart = Math.max(0, Math.min(dur, m.start ?? 0));
  const mEnd = Math.max(mStart, Math.min(dur, m.end ?? dur));
  const mStrike = Math.max(mStart, Math.min(mEnd, m.strike ?? mStart + (mEnd - mStart) * 0.35));
  const mRecover = Math.max(mStrike, Math.min(mEnd, m.recover ?? mStart + (mEnd - mStart) * 0.55));

  const w = Math.max(1e-4, timing.windup);
  const c = Math.max(1e-4, timing.commit);
  const r = Math.max(1e-4, timing.recovery);
  const t = Math.max(0, Math.min(w + c + r, tPlay));

  if (t <= w) {
    return mStart + (t / w) * (mStrike - mStart);
  }
  if (t <= w + c) {
    return mStrike + ((t - w) / c) * (mRecover - mStrike);
  }
  return mRecover + ((t - w - c) / r) * (mEnd - mRecover);
}
