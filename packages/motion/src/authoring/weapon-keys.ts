/**
 * Edits to the keys of a `weaponIk` layer, as used by Motion Studio's FPS Lab. Every function returns a new
 * layer and leaves the one it was given alone.
 *
 * Camera space here is `[right, up, forward]` from the eye, as in `WeaponIkKey.edgeDir`.
 */
import type { SpecRig } from './control-rig.js';
import type { FpsCameraConfig } from './fps.js';
import {
  compileMotion,
  ease,
  evaluateWeaponIkAt,
  type CompiledMotion,
  type EvaluatedWeaponIkTarget,
  type MotionLayer,
  type MotionSpec,
  type WeaponIkKey,
  type WeaponIkLayer,
} from './spec.js';
import type { Side } from './types.js';

type Vec3 = [number, number, number];

const DEG = Math.PI / 180;
/** Keys closer together than this count as one; the compiler needs times that increase. */
export const WEAPON_KEY_MIN_GAP_SEC = 0.005;
/** The solver never brings the weapon closer to the eye than this. */
const MIN_REACH_M = 0.1;
/** Where the solver puts the crosshair it aims at. */
const CROSSHAIR_M = 50;

const round = (v: number, places = 3): number => {
  const f = 10 ** places;
  const r = Math.round(v * f) / f;
  return r === 0 ? 0 : r;
};
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const unit = (v: Vec3): Vec3 => {
  const l = Math.hypot(...v);
  return l > 1e-9 ? [v[0] / l, v[1] / l, v[2] / l] : v;
};
/** The part of `v` square to the unit vector `n`. */
const square = (v: Vec3, n: Vec3): Vec3 => {
  const d = dot(v, n);
  return [v[0] - n[0] * d, v[1] - n[1] * d, v[2] - n[2] * d];
};

export function isWeaponIkLayer(layer: MotionLayer | undefined): layer is WeaponIkLayer {
  return Boolean(layer && 'weaponIk' in layer);
}

/** Index of the key at `t`, or -1. */
export function weaponKeyIndexAt(layer: WeaponIkLayer, t: number, tolerance = WEAPON_KEY_MIN_GAP_SEC): number {
  let best = -1;
  layer.keys.forEach((k, i) => {
    const d = Math.abs(k.t - t);
    if (d <= tolerance + 1e-9 && (best < 0 || d < Math.abs(layer.keys[best].t - t))) best = i;
  });
  return best;
}

/** Fields that blend between keys; the rest hold from one key to the next. */
const BLENDED = ['pos', 'aim', 'rollDeg', 'edgeDir', 'elbowDrop', 'offHandRollDeg', 'partPhases'] as const;
const HELD = ['leadWith', 'lockOffHand', 'offHandPart', 'ease'] as const;

/**
 * What this layer alone says at `t`: absolute values on a `set` layer, offsets on an `add` layer. Only fields that
 * some key of the layer defines are returned, so adding the result as a key leaves the pose at `t` as it was.
 */
export function sampleWeaponLayer(
  layer: WeaponIkLayer,
  t: number,
  rig: SpecRig,
  clip: Pick<MotionSpec, 'schema' | 'rig' | 'name' | 'duration' | 'loop'>,
): WeaponIkKey {
  const key: WeaponIkKey = { t: round(t) };
  const add = layer.mode === 'add';
  const compiled = compileMotion(
    {
      schema: clip.schema,
      rig: clip.rig,
      name: clip.name,
      duration: clip.duration,
      loop: clip.loop,
      layers: [{ ...layer, mute: false }],
      // Offsets come out on their own when what is underneath is zero.
      ...(add ? { anchor: { weaponIk: { [layer.weaponIk]: { pos: [0, 0, 0], aim: [0, 0], rollDeg: 0 } } } } : {}),
    } as MotionSpec,
    rig,
  );
  const at = evaluateWeaponIkAt(compiled, t)[layer.weaponIk];
  if (!at) return key;
  const used = new Set<string>(BLENDED.filter((f) => layer.keys.some((k) => k[f] !== undefined)));
  if (used.has('pos')) key.pos = at.pos.map((v) => round(v, 4)) as Vec3;
  if (used.has('aim')) {
    const cross = !add && at.aimMode === 'crosshair';
    key.aim = cross ? 'crosshair' : [round(at.aimAngles[0]), round(at.aimAngles[1])];
  }
  // A roll can also be written as the third aim number.
  if (used.has('rollDeg') || layer.keys.some((k) => Array.isArray(k.aim) && k.aim.length === 3)) key.rollDeg = round(at.rollDeg);
  if (used.has('edgeDir') && at.edgeDir) key.edgeDir = at.edgeDir.map((v) => round(v, 4)) as Vec3;
  if (used.has('elbowDrop')) key.elbowDrop = round(at.elbowDrop);
  if (used.has('offHandRollDeg')) key.offHandRollDeg = round(at.offHandRollDeg);
  if (used.has('partPhases') && at.partPhases) {
    key.partPhases = Object.fromEntries(Object.entries(at.partPhases).map(([k, v]) => [k, round(v)]));
  }
  const before = [...layer.keys].reverse().find((k) => k.t <= t + 1e-9) ?? layer.keys[0];
  for (const f of HELD) if (before?.[f] !== undefined) (key as unknown as Record<string, unknown>)[f] = structuredClone(before[f]);
  return { ...projectFields(layer, t), ...key };
}

const OWN_FIELDS: ReadonlySet<string> = new Set([...BLENDED, ...HELD, 't', 'speed', 'hitPause', 'offHandElbow']);

/**
 * Fields a project keeps on keys for its own tools (rusty-dagger's `forearm`): numbers blend between the keys around
 * `t`, anything else holds. A tool may need its field on every key, so a new key must not leave a gap. A yes or no marks
 * its own key only (rusty-dagger's `idle`), so a new key goes without.
 */
function projectFields(layer: WeaponIkLayer, t: number): Partial<WeaponIkKey> {
  const extra = (k: WeaponIkKey | undefined) => Object.entries(k ?? {}).filter(([f, v]) => !OWN_FIELDS.has(f) && typeof v !== 'boolean');
  const next = layer.keys.findIndex((k) => k.t > t);
  const b = layer.keys[next < 0 ? layer.keys.length - 1 : next];
  const a = next < 0 ? b : (layer.keys[next - 1] ?? b);
  if (!a || !b) return {};
  const u = b.t > a.t ? ease(a.ease ?? layer.ease ?? 'inOut', Math.max(0, (t - a.t) / (b.t - a.t))) : 0;
  const to = new Map(extra(b));
  const numbers = (v: unknown): v is number[] => Array.isArray(v) && v.every((n) => typeof n === 'number');
  return Object.fromEntries(
    extra(a).map(([f, from]) => {
      const end = to.get(f);
      if (typeof from === 'number' && typeof end === 'number') return [f, round(from + (end - from) * u, 4)];
      if (numbers(from) && numbers(end) && from.length === end.length) return [f, from.map((v, i) => round(v + (end[i] - v) * u, 4))];
      return [f, structuredClone(from)];
    }),
  );
}

/** Puts `key` into the layer in time order, replacing one already at its time. Returns where it went. */
export function putWeaponKey(layer: WeaponIkLayer, key: WeaponIkKey): { layer: WeaponIkLayer; index: number } {
  const at = weaponKeyIndexAt(layer, key.t);
  const keys = [...layer.keys];
  if (at >= 0) keys[at] = { ...structuredClone(key), t: keys[at].t };
  else keys.push(structuredClone(key));
  const placed = at >= 0 ? keys[at] : keys[keys.length - 1];
  keys.sort((a, b) => a.t - b.t);
  return { layer: { ...layer, keys }, index: keys.indexOf(placed) };
}

/** A layer needs a key, so the last one stays. */
export function removeWeaponKey(layer: WeaponIkLayer, index: number): WeaponIkLayer {
  if (layer.keys.length < 2 || !layer.keys[index]) return layer;
  return { ...layer, keys: layer.keys.filter((_, i) => i !== index) };
}

/** Moves a key in time. It stops short of its neighbours: keys never swap places. */
export function retimeWeaponKey(layer: WeaponIkLayer, index: number, t: number, duration: number): WeaponIkLayer {
  const key = layer.keys[index];
  if (!key || !Number.isFinite(t)) return layer;
  const min = index > 0 ? layer.keys[index - 1].t + WEAPON_KEY_MIN_GAP_SEC : 0;
  const max = index < layer.keys.length - 1 ? layer.keys[index + 1].t - WEAPON_KEY_MIN_GAP_SEC : Math.max(duration, 0);
  if (max < min) return layer;
  const next = round(Math.min(max, Math.max(min, t)), 4);
  return { ...layer, keys: layer.keys.map((k, i) => (i === index ? { ...k, t: next } : k)) };
}

/** Sets fields on the given keys; `undefined` takes a field off, so the pose underneath or the layer decides it. */
export function patchWeaponKeys(
  layer: WeaponIkLayer,
  indices: readonly number[],
  patch: Partial<Omit<WeaponIkKey, 't'>>,
): WeaponIkLayer {
  return {
    ...layer,
    keys: layer.keys.map((k, i) => {
      if (!indices.includes(i)) return k;
      const next = { ...k, ...structuredClone(patch) } as WeaponIkKey;
      for (const [f, v] of Object.entries(patch)) if (v === undefined) delete (next as unknown as Record<string, unknown>)[f];
      return next;
    }),
  };
}

const POSE_FIELDS = [...BLENDED, 'leadWith', 'lockOffHand', 'offHandPart'] as const;

/**
 * Keys an edit to `index` has to reach. On a looping clip whose first and last keys hold the same pose, both move
 * together, or the loop would jump.
 */
export function linkedWeaponKeys(layer: WeaponIkLayer, index: number, loop: boolean, duration: number): number[] {
  const last = layer.keys.length - 1;
  if (!loop || last < 1 || (index !== 0 && index !== last)) return [index];
  const a = layer.keys[0];
  const b = layer.keys[last];
  if (a.t > 1e-6 || b.t < duration - 1e-6) return [index];
  const pose = (k: WeaponIkKey) => JSON.stringify(POSE_FIELDS.map((f) => k[f] ?? null));
  return pose(a) === pose(b) ? [0, last] : [index];
}

/** Camera-space unit direction for `[yawDeg, pitchDeg]`. */
export function weaponAimDirection([yaw, pitch]: readonly [number, number, ...number[]]): Vec3 {
  return [
    Math.cos(pitch * DEG) * Math.sin(yaw * DEG),
    Math.sin(pitch * DEG),
    Math.cos(pitch * DEG) * Math.cos(yaw * DEG),
  ];
}

/** Camera-space point for a weapon position `[rightDeg, upDeg, reachM]`. */
const point = (pos: Vec3): Vec3 => {
  const reach = Math.max(MIN_REACH_M, pos[2]);
  const d = weaponAimDirection([pos[0], pos[1]]);
  return [d[0] * reach, d[1] * reach, d[2] * reach];
};

/** Where the weapon really points: a crosshair aim is turned into the direction it works out as. */
export function evaluatedAimDirection(target: Pick<EvaluatedWeaponIkTarget, 'pos' | 'aimMode' | 'aimAngles'>): Vec3 {
  if (target.aimMode !== 'crosshair') return weaponAimDirection(target.aimAngles);
  const p = point(target.pos);
  const [x, y, z] = unit([-p[0], -p[1], CROSSHAIR_M - p[2]]);
  return weaponAimDirection([
    Math.atan2(x, z) / DEG + target.aimAngles[0],
    Math.asin(Math.max(-1, Math.min(1, y))) / DEG + target.aimAngles[1],
  ]);
}

/** `[yawDeg, pitchDeg]` of a camera-space direction. */
export function aimAnglesOf(dir: Vec3): [number, number] {
  const [x, y, z] = unit(dir);
  return [round(Math.atan2(x, z) / DEG, 2), round(Math.asin(Math.max(-1, Math.min(1, y))) / DEG, 2)];
}

/** Turns a direction about the aim axis the way the solver turns `rollDeg`: seen by the player, up goes to the left. */
export function turnEdgeDir(edgeDir: Vec3, aimDir: Vec3, deg: number): Vec3 {
  const k = unit(aimDir);
  const c = Math.cos(deg * DEG);
  const s = Math.sin(deg * DEG);
  const x: Vec3 = [
    k[1] * edgeDir[2] - k[2] * edgeDir[1],
    k[2] * edgeDir[0] - k[0] * edgeDir[2],
    k[0] * edgeDir[1] - k[1] * edgeDir[0],
  ];
  const along = dot(edgeDir, k) * (1 - c);
  return [0, 1, 2].map((i) => round(edgeDir[i] * c + x[i] * s + k[i] * along, 4)) as Vec3;
}

/** Where the edge faces around the aim axis, in degrees from straight up, positive to the left like `rollDeg` (-180..180). */
export function edgeTurnDeg(edgeDir: Vec3, aimDir: Vec3): number {
  const k = unit(aimDir);
  let up = square([0, 1, 0], k);
  // Pointing straight up, "up" is what it turns into: back towards the player.
  if (Math.hypot(...up) < 1e-3) up = square([0, 0, k[1] > 0 ? -1 : 1], k);
  up = unit(up);
  const side = turnEdgeDir(up, k, 90);
  const e = square(edgeDir, k);
  return Math.hypot(...e) < 1e-6 ? 0 : round(Math.atan2(dot(e, side), dot(e, up)) / DEG, 1);
}

export interface WeaponKeyOffset {
  /** `[right°, up°, reach m]`. */
  pos?: Vec3;
  /** `[yaw°, pitch°]`. Keys aimed at the crosshair are left alone. */
  aim?: [number, number];
  rollDeg?: number;
  /** Degrees to turn `edgeDir` about the aim. */
  edgeTurnDeg?: number;
}

/**
 * Shifts keys by an amount. A field a key does not have yet starts from `seed`, the pose that is showing there now.
 */
export function offsetWeaponKeys(
  layer: WeaponIkLayer,
  indices: readonly number[],
  offset: WeaponKeyOffset,
  seed: (index: number) => EvaluatedWeaponIkTarget | undefined = () => undefined,
): WeaponIkLayer {
  const add = layer.mode === 'add';
  return {
    ...layer,
    keys: layer.keys.map((k, i) => {
      if (!indices.includes(i)) return k;
      const from = seed(i);
      const next: WeaponIkKey = { ...k };
      if (offset.pos) {
        const p: Vec3 = k.pos ?? (add ? [0, 0, 0] : (from?.pos ?? [0, 0, 0.4]));
        const reach = p[2] + offset.pos[2];
        next.pos = [round(p[0] + offset.pos[0], 2), round(p[1] + offset.pos[1], 2), round(add ? reach : Math.max(MIN_REACH_M, reach), 4)];
      }
      if (offset.aim && k.aim !== 'crosshair') {
        const a: readonly number[] = k.aim ?? (add ? [0, 0] : from ? aimAnglesOf(evaluatedAimDirection(from)) : [0, 0]);
        const [yaw, pitch] = [round(a[0] + offset.aim[0], 2), round(a[1] + offset.aim[1], 2)];
        next.aim = a.length === 3 ? [yaw, pitch, a[2]] : [yaw, pitch];
      }
      if (offset.rollDeg !== undefined) {
        if (k.rollDeg === undefined && Array.isArray(next.aim) && next.aim.length === 3) {
          next.aim = [next.aim[0], next.aim[1], round(next.aim[2] + offset.rollDeg, 2)];
        } else {
          next.rollDeg = round((k.rollDeg ?? (add ? 0 : (from?.rollDeg ?? 0))) + offset.rollDeg, 2);
        }
      }
      if (offset.edgeTurnDeg !== undefined) {
        const aim =
          from ? evaluatedAimDirection(from) : Array.isArray(k.aim) ? weaponAimDirection([k.aim[0], k.aim[1]]) : ([0, 0, 1] as Vec3);
        next.edgeDir = turnEdgeDir(k.edgeDir ?? from?.edgeDir ?? [0, 0, 1], aim, offset.edgeTurnDeg);
      }
      return next;
    }),
  };
}

type Lens = Pick<FpsCameraConfig, 'fovDeg' | 'aspect'>;

/** Screen position (-1..1, up positive) of a camera-space point; null at or behind the eye. */
function toScreen(p: Vec3, lens: Lens): [number, number] | null {
  if (p[2] < 0.01) return null;
  const v = Math.tan(lens.fovDeg * 0.5 * DEG);
  return [p[0] / (p[2] * v * lens.aspect), p[1] / (p[2] * v)];
}

/** The change in `[right°, up°]` that carries a weapon position by a screen distance, at the same reach. */
export function screenDragToBearing(pos: Vec3, dx: number, dy: number, lens: Lens): [number, number] {
  const at = toScreen(point(pos), lens);
  if (!at) return [0, 0];
  const v = Math.tan(lens.fovDeg * 0.5 * DEG);
  const to = unit([(at[0] + dx) * v * lens.aspect, (at[1] + dy) * v, 1]);
  return [Math.atan2(to[0], to[2]) / DEG - pos[0], Math.asin(to[1]) / DEG - pos[1]];
}

export interface WeaponPathPoint {
  t: number;
  /** Screen position (-1..1, up positive) of the hold and of the weapon's far end; null when behind the eye. */
  grip: [number, number] | null;
  tip: [number, number] | null;
}

/** Where the spec sends the weapon across the screen, sampled at `times`. */
export function weaponScreenPath(
  compiled: CompiledMotion,
  side: Side,
  times: readonly number[],
  lens: Lens,
  lengthM: number,
): WeaponPathPoint[] {
  const out: WeaponPathPoint[] = [];
  for (const t of times) {
    const at = evaluateWeaponIkAt(compiled, t)[side];
    if (!at) continue;
    const p = point(at.pos);
    const d = evaluatedAimDirection(at);
    out.push({ t, grip: toScreen(p, lens), tip: toScreen([p[0] + d[0] * lengthM, p[1] + d[1] * lengthM, p[2] + d[2] * lengthM], lens) });
  }
  return out;
}
