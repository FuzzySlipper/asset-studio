/**
 * `motion-spec/1`: JSON source of truth for an authored motion (docs/motion/authoring-v1.md).
 * A spec starts from a stance and stacks layers of keyframed tracks and primitives. Every frame is
 * resolved through the control rig, so ranges and couplings always apply.
 */
import type { ControlRig, ClampReport } from './control-rig.js';
import type { SolvedHandGripPose } from './grip-solver.js';
import type { ControlProfile, ControlValues, PrimitiveTemplate, PrimitiveValue, Side } from './types.js';

export const MOTION_SPEC_SCHEMA = 'motion-spec/1';

export type Ease = 'linear' | 'in' | 'out' | 'inOut' | 'step';
export const EASES: readonly Ease[] = ['linear', 'in', 'out', 'inOut', 'step'];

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

export type MotionLayer = TrackLayer | PrimitiveLayer;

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
  /** Optional gameplay action phase marks (`start`/`strike`/`recover`/`end`, in seconds). */
  marks?: MotionClipMarks;
  /** Optional named gameplay cue markers (`MagazineOut`, `Eject`, `Cock`, `Hit`, etc.). */
  events?: MotionEventCue[];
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

export interface CompiledMotion {
  spec: MotionSpec;
  id: string;
  fps: number;
  duration: number;
  base: ControlValues;
  channels: Channel[];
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

export function ease(kind: Ease, u: number): number {
  const t = Math.min(1, Math.max(0, u));
  switch (kind) {
    case 'linear': return t;
    case 'in': return t * t;
    case 'out': return 1 - (1 - t) * (1 - t);
    case 'step': return t < 1 ? 0 : 1;
    default: return t * t * (3 - 2 * t);
  }
}

function smoothstep(e0: number, e1: number, x: number): number {
  if (e1 <= e0) return x >= e1 ? 1 : 0;
  return ease('inOut', (x - e0) / (e1 - e0));
}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** Validate structure and compile a spec into channels. Problems are returned, never thrown. */
export function compileMotion(spec: MotionSpec, rig: ControlRig): CompiledMotion {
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

  const channels: Channel[] = [];
  const dur = isNum(duration) ? duration : 0;
  (Array.isArray(s.layers) ? s.layers : []).forEach((layer, i) => {
    const where = `layers[${i}]`;
    if (!layer || typeof layer !== 'object') {
      errors.push(`${where}: must be an object`);
      return;
    }
    if (layer.mute) return;
    if ('track' in layer) compileTrack(layer, where, i);
    else if ('primitive' in layer) compilePrimitive(layer, where, i);
    else errors.push(`${where}: needs "track" or "primitive"`);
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
    if (l.ease !== undefined && !EASES.includes(l.ease)) errors.push(`${where}.ease: must be one of ${EASES.join(', ')}`);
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
      if (k[2] !== undefined && !EASES.includes(k[2])) errors.push(`${where}.keys[${j}][2]: ease must be one of ${EASES.join(', ')}`);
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
    if (l.ease !== undefined && !EASES.includes(l.ease)) errors.push(`${where}.ease: must be one of ${EASES.join(', ')}`);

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

  return {
    spec,
    id: typeof s.id === 'string' && s.id.trim() ? slugify(s.id) : slugify(typeof s.name === 'string' ? s.name : 'motion'),
    fps: isNum(fps) ? fps : 30,
    duration: dur,
    base,
    channels,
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

/** Frame times 0..duration inclusive at the spec's fps (last frame lands exactly on duration). */
export function frameTimes(compiled: CompiledMotion): number[] {
  const n = Math.max(1, Math.round(compiled.duration * compiled.fps));
  return Array.from({ length: n + 1 }, (_, i) => Math.min(compiled.duration, i / compiled.fps));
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
