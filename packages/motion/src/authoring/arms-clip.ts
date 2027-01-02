/**
 * Edits weapon keys on first-person arms that already play the clip, with no body to solve on.
 *
 * A project bakes its clips with its own tools, which slide the shoulders out of view, hold the fingers and move a free
 * hand or a leg. So the baked clip is what shows, exactly, until a key changes. Then the weapon goes where the
 * changed keys put it, and the arms that hold it follow.
 */
import { Matrix4, Quaternion, Vector3, type AnimationClip, type Bone, type Interpolant, type Object3D, type Skeleton } from 'three';
import { gripForHandAxes } from '../retarget/first-person-rig.js';
import type { SpecRig } from './control-rig.js';
import { defaultFpsCameraConfig, fpsCameraBasis, resolveFpsEyePositionFromBase, weaponPoseAtTarget, type FpsCameraConfig } from './fps.js';
import { compileMotion, evaluateWeaponIkAt, type CompiledMotion, type MotionSpec, type WeaponIkKey, type WeaponIkLayer } from './spec.js';
import type { Side } from './types.js';
import { scaleWeaponGeometry, socketScale, type WeaponRigSpec } from './weapon-rig.js';
import { easedForearm, forearmForBend, handFrame, wristBendOf, wristEase, wristSpells, wristStrain, WristProbe, type ElbowView, type WristBend, type WristEase, type WristSample } from './wrist-strain.js';
import { isWeaponIkLayer } from './weapon-keys.js';

const DEG = Math.PI / 180;
/** Degrees kept clear of the end of the wrist's range. */
const WRIST_SPARE = 2;
/** A support hand within the first distance of its place on the weapon holds it; past the second it is free. */
const HOLD_NEAR_M = 0.02;
const HOLD_FAR_M = 0.08;
/** Seconds of retiming that cost as much as calling a key a new one. */
const NEW_KEY_COST_SEC = 0.2;
const CHANGED_KEY_COST_SEC = 0.05;
/** Times the forearms are turned and looked at again. */
const EASE_ROUNDS = 16;
/** How much of the way to the easiest elbow one round goes. */
const EASE_STEP = 0.7;
/** Share of the hand's roll each forearm twist joint takes, and of its own roll each upper arm one turns back. */
const FORE_TWISTS = [['lowerarm_twist_01', 0.8], ['lowerarm_twist_02', 0.2]] as const;
const UPPER_TWISTS = [['upperarm_twist_01', -0.8], ['upperarm_twist_02', -0.2]] as const;

/** How far a wrist may bend from straight, in degrees. */
export interface WristRange {
  flexion: number;
  extension: number;
  radial: number;
  ulnar: number;
}

export const DEFAULT_WRIST_RANGE: WristRange = { flexion: 70, extension: 60, radial: 20, ulnar: 35 };

export interface ArmsClipOptions {
  /** The model the arms are in. Poses are worked out in its space. */
  root: Object3D;
  skeleton: Skeleton;
  /** The clip as baked, and the spec it was baked from. */
  clip: AnimationClip;
  spec: MotionSpec;
  /** Compiles the specs: see `createSpecRig`. */
  rig: SpecRig;
  /** The weapon the clip was made with, and how the hand holds it. */
  weaponRig: WeaponRigSpec;
  /**
   * Another weapon to hold instead. It points where the first one did, a gun by its sights, with its grip (a gun's rear
   * sight) in the same place, and the fingers that hold it take its own solve and keep what the clip does with them.
   */
  refit?: WeaponRigSpec;
  camera?: Partial<FpsCameraConfig>;
  wrist?: Partial<WristRange>;
}

export interface ArmsPose {
  /** How far the forearm turns away from the way its keys ask, to keep the wrist in range. */
  forearmGaveDeg: number;
}

interface Rigid {
  p: Vector3;
  q: Quaternion;
}

interface ArmState {
  upper: Rigid;
  fore: Rigid;
  hand: Rigid;
  clavicle: Rigid;
  twists: Map<string, Quaternion>;
}

/** One version of the spec, ready to be read at any time. */
interface Plan {
  compiled: CompiledMotion;
  layer: WeaponIkLayer | null;
}

const ONE = new Vector3(1, 1, 1);
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const times = (a: Rigid, b: Rigid): Rigid => ({ p: b.p.clone().applyQuaternion(a.q).add(a.p), q: a.q.clone().multiply(b.q) });
const inverse = (a: Rigid): Rigid => {
  const q = a.q.clone().invert();
  return { p: a.p.clone().negate().applyQuaternion(q), q };
};
const between = (a: Rigid, b: Rigid, u: number): Rigid => ({ p: a.p.clone().lerp(b.p, u), q: a.q.clone().slerp(b.q, u) });
const direction = (from: Vector3, to: Vector3) => to.clone().sub(from).normalize();
const swing = (from: Vector3, to: Vector3) => new Quaternion().setFromUnitVectors(from, to);

/** The joint a weapon rig hangs its weapon from when that is not a hand, such as `weapon_r`. */
export function weaponCarrier(rig: { handBone?: string }, bones: { has(name: string): boolean }): string | null {
  return rig.handBone && /^weapon_[lr]$/.test(rig.handBone) && bones.has(rig.handBone) ? rig.handBone : null;
}

const seat = ({ socket }: WeaponRigSpec): Rigid => ({ p: new Vector3(...socket.position), q: new Quaternion(...socket.quaternion).normalize() });

/** Where `other` is, seen from the weapon it stands in for: sights on sights between guns, else grip on grip. */
function standIn(weapon: WeaponRigSpec, other: WeaponRigSpec): Rigid {
  const [was, now] = [weapon.parts?.sights, other.parts?.sights];
  const line = (s: { rear: number[]; front: number[] }) => direction(new Vector3(...(s.rear as [number, number, number])), new Vector3(...(s.front as [number, number, number])));
  const q = was && now ? swing(line(now), line(was)) : new Quaternion();
  const at = (rig: WeaponRigSpec) => new Vector3(...((was && now ? rig.parts?.sights?.rear : rig.parts?.primaryGrip?.point) ?? [0, 0, 0]));
  return { p: at(weapon).sub(at(other).applyQuaternion(q)), q };
}

/** The layer that places the weapon: the last unmuted absolute one. */
function placingLayer(spec: MotionSpec): WeaponIkLayer | null {
  return spec.layers.filter(isWeaponIkLayer).filter((l) => !l.mute && l.mode !== 'add').pop() ?? null;
}

/** What a key says of the weapon, whenever it says it. */
const saying = (k: WeaponIkKey) => JSON.stringify([k.pos, k.aim, k.rollDeg, k.edgeDir]);

/** For each key now, the baked key it came from, or -1 for a new one. Keys keep their order. */
export function matchWeaponKeys(now: readonly WeaponIkKey[], baked: readonly WeaponIkKey[]): number[] {
  const cost: number[][] = Array.from({ length: now.length + 1 }, (_, i) => Array.from({ length: baked.length + 1 }, (_, j) => (i + j) * NEW_KEY_COST_SEC));
  const pair = (i: number, j: number) => Math.abs(now[i].t - baked[j].t) + (saying(now[i]) === saying(baked[j]) ? 0 : CHANGED_KEY_COST_SEC);
  for (let i = 1; i <= now.length; i++) {
    for (let j = 1; j <= baked.length; j++) {
      cost[i][j] = Math.min(cost[i - 1][j - 1] + pair(i - 1, j - 1), cost[i - 1][j] + NEW_KEY_COST_SEC, cost[i][j - 1] + NEW_KEY_COST_SEC);
    }
  }
  const out = now.map(() => -1);
  let i = now.length;
  let j = baked.length;
  while (i > 0 && j > 0) {
    if (cost[i][j] === cost[i - 1][j - 1] + pair(i - 1, j - 1)) out[--i] = --j;
    else if (cost[i][j] === cost[i - 1][j] + NEW_KEY_COST_SEC) i--;
    else j--;
  }
  return out;
}

export class ArmsClip {
  private readonly root: Object3D;
  private readonly bones: Map<string, Bone>;
  private readonly rest: Map<string, Rigid>;
  /** Every joint at rest against its parent, for those a clip does not key. */
  private readonly restLocal: Array<[Bone, Rigid]>;
  private readonly rig: SpecRig;
  private readonly weaponRig: WeaponRigSpec;
  private readonly socket: Rigid;
  /** The joint that carries the weapon, when its rig names one of its own. Otherwise the hand does. */
  private readonly carrier: string | null;
  private readonly refit: { socket: Rigid; from: Rigid; fingers: Array<[Bone, Quaternion]> } | null;
  private readonly wrist: WristRange;
  private readonly probe: WristProbe;
  private camera: FpsCameraConfig;
  private tracks: Array<{ target: Vector3 | Quaternion; interpolant: Interpolant }> = [];
  private duration = 0;
  private baked!: Plan;
  /** Where the support hand sits on the weapon as the clip starts. */
  private support: Rigid | null = null;
  private edit: { spec: MotionSpec; plan: Plan; anchors: Array<[now: number, baked: number]>; strays: Array<{ t: number; stray: Rigid }> } | null = null;

  constructor(options: ArmsClipOptions) {
    this.root = options.root;
    this.bones = new Map(options.skeleton.bones.map((b) => [b.name, b]));
    const needed = ['r', 'l'].flatMap((s) => ['clavicle', 'upperarm', 'lowerarm', 'hand', 'index_01', 'middle_01', 'pinky_01'].map((n) => `${n}_${s}`));
    const missing = needed.filter((n) => !this.bones.has(n));
    if (missing.length) throw new Error(`these arms have no ${missing.join(', ')}`);
    this.rest = new Map(options.skeleton.bones.map((b, i) => [b.name, this.rigid(options.skeleton.boneInverses[i].clone().invert())]));
    this.restLocal = options.skeleton.bones.flatMap((b): Array<[Bone, Rigid]> => {
      const parent = b.parent && this.bones.get(b.parent.name) === b.parent ? this.rest.get(b.parent.name) : undefined;
      return parent ? [[b, times(inverse(parent), this.rest.get(b.name)!)]] : [];
    });
    this.rig = options.rig;
    this.camera = defaultFpsCameraConfig(options.camera);
    this.wrist = { ...DEFAULT_WRIST_RANGE, ...options.wrist };
    this.probe = new WristProbe(options.root, options.skeleton);
    const held = gripForHandAxes(options.weaponRig, options.skeleton);
    this.weaponRig = scaleWeaponGeometry(held, socketScale(held.socket));
    this.socket = seat(held);
    this.carrier = weaponCarrier(held, this.bones);
    this.refit = null;
    if (options.refit) {
      if (this.carrier || weaponCarrier(options.refit, this.bones)) throw new Error('a weapon on its own joint cannot be refitted: its rig does not say how the hand holds it');
      const other = gripForHandAxes(options.refit, options.skeleton);
      const fingers = Object.entries(other.fingerQuaternions ?? {}).flatMap(([name, q]): Array<[Bone, Quaternion]> => {
        const bone = this.bones.get(name);
        const was = held.fingerQuaternions?.[name];
        return bone && was ? [[bone, new Quaternion(...q).multiply(new Quaternion(...was).invert()).normalize()]] : [];
      });
      this.refit = { socket: seat(other), from: standIn(this.weaponRig, scaleWeaponGeometry(other, socketScale(other.socket))), fingers };
    }
    this.setBaked(options.clip, options.spec);
  }

  /** Takes a new bake, with the spec it was made from. */
  public setBaked(clip: AnimationClip, spec: MotionSpec): void {
    this.tracks = clip.tracks.flatMap((track) => {
      const dot = track.name.lastIndexOf('.');
      const bone = this.bones.get(track.name.slice(0, dot));
      const property = track.name.slice(dot + 1);
      if (!bone || (property !== 'position' && property !== 'quaternion' && property !== 'scale')) return [];
      // Typed loosely in three: every keyframe track makes its own interpolant.
      const interpolant = (track as unknown as { createInterpolant(result?: Float32Array): Interpolant }).createInterpolant();
      return [{ target: bone[property], interpolant }];
    });
    this.duration = clip.duration;
    this.edit = null;
    this.baked = this.planOf(spec);
    this.support = null;
    if (this.baked.layer) {
      this.sample(0);
      this.support = times(inverse(this.weaponIn('r')), this.at(`hand_${this.otherSide()}`));
    }
  }

  public setCamera(camera: Partial<FpsCameraConfig>): void {
    this.camera = defaultFpsCameraConfig(camera);
    this.edit = null;
  }

  /** Poses the arms as `spec` has them at `t`. Throws when the spec cannot be compiled. */
  public pose(spec: MotionSpec, t: number): ArmsPose {
    const edit = this.editOf(spec);
    const still: ArmsPose = { forearmGaveDeg: 0 };
    if (!edit.plan.layer || !this.baked.layer) {
      this.sample(t);
      return still;
    }
    const when = this.bakedTime(edit.anchors, t);
    const main = this.mainSide();
    const off = this.otherSide();
    this.sample(when);
    const states = { [main]: this.arm(main), [off]: this.arm(off) } as Record<'l' | 'r', ArmState>;
    const was = this.weaponIn(main);
    const joint = this.bones.get(`weapon_${main}`);
    const jointWas = joint && this.at(joint.name);
    const target = this.target(edit.plan, t);
    const before = this.target(this.baked, when);
    if (Math.abs(when - t) > 1e-7) this.sample(t);
    if (!target || !before) return still;

    // Between its keys a bake strays from the keyed path. A new key has the weapon right on it, and its neighbours share that out.
    const stray = this.strayOf(was, before);
    const made = this.strayAt(edit.strays, t);
    const now: Rigid = {
      q: stray.q.clone().multiply(made.q.clone().invert()).multiply(target.q),
      p: target.p.clone().add(stray.p).sub(made.p),
    };
    const moved = times(now, inverse(was));
    if (moved.p.length() < 1e-7 && moved.q.angleTo(new Quaternion()) < 1e-6 && Math.abs(when - t) < 1e-7 && spec === this.baked.compiled.spec && !this.refit) return still;

    const ask = (side: 'l' | 'r', plan: Plan, time: number) => this.forearmAsked(plan.layer!, side === main ? 'forearm' : 'offForearm', time);
    const hand = this.carrier ? times(moved, states[main].hand) : times(this.refit ? times(now, this.refit.from) : now, inverse(this.refit?.socket ?? this.socket));
    const gave = this.place(main, states[main], hand, moved, ask(main, this.baked, when), ask(main, edit.plan, t));
    if (joint?.parent && jointWas) this.setWorld(joint, times(moved, jointWas));

    for (const [bone, more] of this.refit?.fingers ?? []) bone.quaternion.premultiply(more);

    const holding = this.holding(edit.plan, t, was, states[off].hand);
    if (holding > 0) {
      const free = this.at(`hand_${off}`);
      const on = times(moved, states[off].hand);
      this.place(off, states[off], between(free, on, holding), moved, ask(off, this.baked, when), ask(off, edit.plan, t));
    }
    this.root.updateMatrixWorld(true);
    return { forearmGaveDeg: gave };
  }

  /** The weapon as the arms hold it now, in the model's space. */
  public weaponNow(): { position: Vector3; quaternion: Quaternion } {
    this.root.updateMatrixWorld(true);
    const { p, q } = this.weaponIn(this.mainSide());
    return { position: p, quaternion: q };
  }

  /** Where the keys alone put the weapon, in the model's space. */
  public weaponAsked(spec: MotionSpec, t: number): { position: Vector3; quaternion: Quaternion } | null {
    const target = this.target(this.editOf(spec).plan, t);
    return target ? { position: target.p, quaternion: target.q } : null;
  }

  // ---- The wrists ----------------------------------------------------------------------------------

  /** How a wrist is bent as the arms are posed now, and how hard that is on it. */
  public wristNow(side: Side): { bend: WristBend; strain: number; seen: boolean } {
    const { bend, at } = this.probe.read(this.sideOf(side));
    const { eye, right, up, forward } = this.view();
    const from = at.sub(eye);
    const half = Math.tan((this.camera.fovDeg * Math.PI) / 360) * from.dot(forward);
    return { bend, strain: wristStrain(bend), seen: half > 0 && Math.abs(from.dot(up)) <= half && Math.abs(from.dot(right)) <= half * this.camera.aspect };
  }

  /** What would ease that wrist. */
  public wristEase(side: Side): WristEase {
    return wristEase(this.sideOf(side), this.probe.read(this.sideOf(side)), this.view());
  }

  private view(): ElbowView {
    return { ...fpsCameraBasis(this.camera), eye: resolveFpsEyePositionFromBase(new Vector3(), this.camera) };
  }

  /** Both wrists through the whole of `spec`. Leaves the arms posed at its end. */
  public wristsThrough(spec: MotionSpec, frames = Math.max(1, Math.round(spec.duration * 30))): Record<Side, WristSample[]> {
    const out: Record<Side, WristSample[]> = { R: [], L: [] };
    for (let i = 0; i <= frames; i++) {
      const t = (spec.duration * i) / frames;
      this.pose(spec, t);
      for (const side of ['R', 'L'] as const) out[side].push({ t, ...this.wristNow(side) });
    }
    return out;
  }

  /** The key field that says which way this hand's forearm runs, when the clip was baked with one. */
  public forearmField(side: Side): 'forearm' | 'offForearm' | null {
    const field = this.sideOf(side) === this.mainSide() ? 'forearm' : 'offForearm';
    const named = this.baked.layer?.keys.some((k) => Array.isArray((k as unknown as Record<string, unknown>)[field]));
    return named && (field === 'forearm' || this.support) ? field : null;
  }

  /**
   * The same spec with its forearms turned, as little as it takes, until no wrist stays strained. Only the elbows move. An
   * elbow is never sent where a player's own could not be, so a hand that is turned badly on its weapon stays strained.
   * Keys in `keep` stay as they are, such as those that stand in a pose other clips share. A turn that strains the wrists more
   * between the keys, or whips the forearm about, is not taken.
   */
  public easeWrists(spec: MotionSpec, options: { sides?: readonly Side[]; keep?: readonly number[] } = {}): MotionSpec {
    const keep = new Set(options.keep);
    let out = structuredClone(spec);
    for (const side of options.sides ?? (['R', 'L'] as const)) {
      const field = this.forearmField(side);
      if (!field) continue;
      const s = this.sideOf(side);
      // What a clip costs: the strain past easy on average, its worst moment, and how much faster than it was its forearm turns.
      let [best, least, pace] = [out, Infinity, Infinity];
      const asked = out;
      for (let round = 0; round <= EASE_ROUNDS; round++) {
        const keys = placingLayer(out)!.keys as unknown as Array<{ t: number } & Record<string, unknown>>;
        const named = keys.flatMap((k, i) => (Array.isArray(k[field]) ? [i] : []));
        const more = new Map(named.map((i) => [i, { by: new Vector3(), weight: 0 }]));
        const samples = this.wristsThrough(out)[side];
        const held = wristSpells(samples).filter((w) => w.held);
        const fastest = this.forearmPace(out, s);
        if (!round) pace = fastest;
        const cost = samples.reduce((sum, w) => sum + Math.max(0, w.strain - 1), 0) / samples.length + Math.max(0, ...samples.map((w) => w.strain - 2)) / 4 + Math.max(0, fastest - pace * 1.25) / 600;
        // Moving an elbow has to be worth it.
        if (cost < least * (best === asked ? 0.8 : 1)) [best, least] = [out, cost];
        if (!held.length || round === EASE_ROUNDS) break;
        for (const { t, strain } of samples) {
          if (strain <= 1 || !held.some((w) => t >= w.from && t <= w.to)) continue;
          this.pose(out, t);
          const by = this.towardEase(s);
          const next = named.findIndex((i) => keys[i].t > t);
          const a = named[next < 0 ? named.length - 1 : Math.max(0, next - 1)];
          const b = next < 0 ? a : named[next];
          const u = keys[b].t > keys[a].t ? clamp((t - keys[a].t) / (keys[b].t - keys[a].t), 0, 1) : 0;
          for (const [i, w] of [[a, 1 - u], [b, u]] as const) {
            const share = more.get(i)!;
            share.by.addScaledVector(by, w);
            share.weight += w;
          }
        }
        out = structuredClone(out);
        const edited = placingLayer(out)!.keys as unknown as Array<Record<string, unknown>>;
        for (const [i, { by, weight }] of more) {
          if (weight < 1e-6 || keep.has(i)) continue;
          const way = new Vector3(...(edited[i][field] as [number, number, number])).normalize().addScaledVector(by, EASE_STEP / weight).normalize();
          edited[i][field] = way.toArray().map((n) => Math.round(n * 1000) / 1000);
        }
      }
      out = best;
    }
    return out;
  }

  /** The same spec with the forearms of one key turned so that its own pose is easy, as far as an elbow goes. */
  public easeKey(spec: MotionSpec, index: number, sides: readonly Side[] = ['R', 'L']): MotionSpec {
    let out = spec;
    for (const side of sides) {
      const field = this.forearmField(side);
      const s = this.sideOf(side);
      const at = placingLayer(out)?.keys[index];
      if (!field || !at || !Array.isArray((at as unknown as Record<string, unknown>)[field])) continue;
      const strainOf = (next: MotionSpec) => (this.pose(next, at.t), this.wristNow(side).strain);
      let [best, least, now] = [out, strainOf(out), out];
      for (let round = 0; round < EASE_ROUNDS && least > 1; round++) {
        this.pose(now, at.t);
        const by = this.towardEase(s);
        now = structuredClone(now);
        const key = placingLayer(now)!.keys[index] as unknown as Record<string, [number, number, number]>;
        key[field] = new Vector3(...key[field]).normalize().addScaledVector(by, EASE_STEP).normalize().toArray().map((n) => Math.round(n * 1000) / 1000) as [number, number, number];
        const strain = strainOf(now);
        if (strain < least) [best, least] = [now, strain];
      }
      out = best;
    }
    return out;
  }

  /** From where a forearm runs now to where it would ease the wrist, seen as right, up and ahead. */
  private towardEase(side: 'l' | 'r'): Vector3 {
    const view = this.view();
    const hand = this.probe.read(side);
    const now = forearmForBend(side, hand.frame, hand.bend).negate();
    return easedForearm(side, hand, view).way.sub(new Vector3(now.dot(view.right), now.dot(view.up), now.dot(view.forward)));
  }

  /** The fastest a forearm turns in `spec`, in degrees a second. */
  private forearmPace(spec: MotionSpec, side: 'l' | 'r'): number {
    const frames = Math.max(1, Math.round(spec.duration * 30));
    let [last, fastest] = [null as Vector3 | null, 0];
    for (let i = 0; i <= frames; i++) {
      this.pose(spec, (spec.duration * i) / frames);
      const { frame, bend } = this.probe.read(side);
      const way = forearmForBend(side, frame, bend);
      if (last) fastest = Math.max(fastest, (last.angleTo(way) * 180 * frames) / (Math.PI * Math.max(1e-6, spec.duration)));
      last = way;
    }
    return fastest;
  }

  // ---- The spec ------------------------------------------------------------------------------------

  private planOf(spec: MotionSpec): Plan {
    const compiled = compileMotion(spec, this.rig);
    if (compiled.errors.length) throw new Error(compiled.errors[0]);
    // The compiler keeps a copy; this tells whether a spec is the very one that was baked.
    return { compiled: { ...compiled, spec }, layer: placingLayer(spec) };
  }

  private editOf(spec: MotionSpec): NonNullable<ArmsClip['edit']> {
    if (this.edit?.spec === spec) return this.edit;
    const plan = this.planOf(spec);
    const now = plan.layer?.keys ?? [];
    const baked = this.baked.layer?.keys ?? [];
    const from = matchWeaponKeys(now, baked);
    const anchors: Array<[number, number]> = now.flatMap((k, i) => (from[i] >= 0 ? [[k.t, baked[from[i]].t] as [number, number]] : []));
    if (!anchors.length || (anchors[0][0] > 1e-6 && anchors[0][1] > 1e-6)) anchors.unshift([0, 0]);
    const last = anchors[anchors.length - 1];
    if (last[0] < spec.duration - 1e-6 && last[1] < this.duration - 1e-6) anchors.push([spec.duration, this.duration]);
    const strays = now.map((k, i) => {
      let stray: Rigid = { p: new Vector3(), q: new Quaternion() };
      if (from[i] < 0) {
        const when = this.bakedTime(anchors, k.t);
        const before = this.target(this.baked, when);
        this.sample(when);
        if (before) stray = this.strayOf(this.weaponIn(this.mainSide()), before);
      }
      return { t: k.t, stray };
    });
    this.edit = { spec, plan, anchors, strays };
    return this.edit;
  }

  /** The moment of the bake that a moment of the edited clip came from: retimed keys take their part of the swing with them. */
  private bakedTime(anchors: Array<[number, number]>, t: number): number {
    const next = anchors.findIndex(([now]) => now > t);
    const a = anchors[next < 0 ? anchors.length - 1 : Math.max(0, next - 1)];
    const b = next < 0 ? a : anchors[next];
    const when = b[0] - a[0] > 1e-9 ? a[1] + ((t - a[0]) / (b[0] - a[0])) * (b[1] - a[1]) : a[1] + t - a[0];
    return clamp(when, 0, this.duration);
  }

  private strayOf(got: Rigid, asked: Rigid): Rigid {
    return { p: got.p.clone().sub(asked.p), q: got.q.clone().multiply(asked.q.clone().invert()) };
  }

  private strayAt(strays: Array<{ t: number; stray: Rigid }>, t: number): Rigid {
    const next = strays.findIndex((s) => s.t > t);
    if (next === 0) return strays[0].stray;
    if (next < 0) return strays[strays.length - 1].stray;
    const [a, b] = [strays[next - 1], strays[next]];
    return between(a.stray, b.stray, (t - a.t) / (b.t - a.t));
  }

  private target(plan: Plan, t: number): Rigid | null {
    const side = plan.layer?.weaponIk;
    const target = side && evaluateWeaponIkAt(plan.compiled, clamp(t, 0, plan.compiled.duration))[side];
    if (!target) return null;
    const eye = resolveFpsEyePositionFromBase(new Vector3(), this.camera);
    const posAt = (plan.layer as { posAt?: string }).posAt;
    const parts = this.weaponRig.parts as Record<string, { point?: [number, number, number] } | undefined> | undefined;
    const part = posAt ? (this.weaponRig.parts?.custom?.[posAt] ?? parts?.[posAt]) : undefined;
    if (posAt && !part?.point) throw new Error(`the weapon rig has no part "${posAt}" for posAt`);
    const aimFrame = part?.point ? { ...this.weaponRig.aim, origin: part.point } : this.weaponRig.aim;
    const { origin, quaternion } = weaponPoseAtTarget(target, eye, { camera: this.camera, aimFrame, weaponRig: this.weaponRig });
    return { p: origin, q: quaternion };
  }

  /** The way a forearm runs from hand to elbow, when the layer's keys say. Keys are joined straight, without their ease. */
  private forearmAsked(layer: WeaponIkLayer, field: 'forearm' | 'offForearm', t: number): Vector3 | null {
    const named = layer.keys.flatMap((k) => {
      const way = (k as unknown as Record<string, unknown>)[field];
      return Array.isArray(way) && way.length === 3 ? [{ t: k.t, way: new Vector3(...(way as [number, number, number])) }] : [];
    });
    if (!named.length) return null;
    const next = named.findIndex((k) => k.t > t);
    const a = named[next < 0 ? named.length - 1 : Math.max(0, next - 1)];
    const b = next < 0 ? a : named[next];
    const way = a.way.clone().lerp(b.way, b.t > a.t ? clamp((t - a.t) / (b.t - a.t), 0, 1) : 0);
    const { forward, up, right } = fpsCameraBasis(this.camera);
    return new Vector3().addScaledVector(right, way.x).addScaledVector(up, way.y).addScaledVector(forward, way.z).normalize();
  }

  /**
   * How much the support hand goes with the weapon: 1 while the clip has it in its place there. Where the weapon has a
   * joint of its own, hands may slide along it or work at it, so they go with it wherever they are.
   */
  private holding(plan: Plan, t: number, weapon: Rigid, hand: Rigid): number {
    const side = plan.layer!.weaponIk;
    if (!this.support || !evaluateWeaponIkAt(plan.compiled, t)[side]?.lockOffHand) return 0;
    if (this.carrier) return 1;
    const off = times(weapon, this.support).p.distanceTo(hand.p);
    const u = clamp((HOLD_FAR_M - off) / (HOLD_FAR_M - HOLD_NEAR_M), 0, 1);
    return u * u * (3 - 2 * u);
  }

  // ---- The arms ------------------------------------------------------------------------------------

  private mainSide(): 'l' | 'r' {
    return this.sideOf(this.weaponRig.side);
  }

  private otherSide(): 'l' | 'r' {
    return this.mainSide() === 'r' ? 'l' : 'r';
  }

  private sideOf(side: Side): 'l' | 'r' {
    return side === 'L' ? 'l' : 'r';
  }

  private rigid(m: Matrix4): Rigid {
    const out = { p: new Vector3(), q: new Quaternion() };
    m.decompose(out.p, out.q, new Vector3());
    return out;
  }

  private sample(t: number): void {
    for (const [bone, { p, q }] of this.restLocal) {
      bone.position.copy(p);
      bone.quaternion.copy(q);
    }
    for (const { target, interpolant } of this.tracks) target.fromArray(interpolant.evaluate(clamp(t, 0, this.duration)) as unknown as number[]);
    this.root.updateMatrixWorld(true);
  }

  /** A joint in the model's space. */
  private at(name: string): Rigid {
    return this.rigid(this.root.matrixWorld.clone().invert().multiply(this.bones.get(name)!.matrixWorld));
  }

  private setWorld(bone: Bone, to: Rigid): void {
    const parent = bone.parent!;
    const local = parent.matrixWorld.clone().invert().multiply(this.root.matrixWorld).multiply(new Matrix4().compose(to.p, to.q, ONE));
    local.decompose(bone.position, bone.quaternion, new Vector3());
    bone.updateMatrixWorld(true);
  }

  private weaponIn(side: 'l' | 'r'): Rigid {
    return times(this.at(this.carrier ?? `hand_${side}`), this.socket);
  }

  private arm(s: 'l' | 'r'): ArmState {
    const twists = [...FORE_TWISTS, ...UPPER_TWISTS].flatMap(([n]) => (this.bones.has(`${n}_${s}`) ? [[n, this.at(`${n}_${s}`).q] as [string, Quaternion]] : []));
    return { upper: this.at(`upperarm_${s}`), fore: this.at(`lowerarm_${s}`), hand: this.at(`hand_${s}`), clavicle: this.at(`clavicle_${s}`), twists: new Map(twists) };
  }

  /** How a joint is turned from rest. */
  private turned(name: string, q: Quaternion): Quaternion {
    return q.clone().multiply(this.rest.get(name)!.q.clone().invert());
  }

  /** The forearm (elbow to wrist) nearest to the one asked for that the hand can keep its turn on. */
  private inReach(fore: Vector3, hand: Quaternion, s: 'l' | 'r'): Vector3 {
    const frame = this.turned(`hand_${s}`, hand).multiply(handFrame(s, (n) => this.rest.get(`${n}_${s}`)!.p));
    const { flexion, ulnar } = wristBendOf(s, frame, fore);
    return forearmForBend(s, frame, {
      flexion: clamp(flexion, WRIST_SPARE - this.wrist.extension, this.wrist.flexion - WRIST_SPARE),
      ulnar: clamp(ulnar, WRIST_SPARE - this.wrist.radial, this.wrist.ulnar - WRIST_SPARE),
    });
  }

  private roll(turn: Quaternion, axis: Vector3): number {
    return 2 * Math.atan2(turn.x * axis.x + turn.y * axis.y + turn.z * axis.z, turn.w);
  }

  /**
   * Puts a hand somewhere with its arm behind it: the forearm runs the way the keys ask, as far as the wrist can bend,
   * and the shoulder slides, out of view, toward its own place. Returns the degrees the forearm gave way.
   */
  private place(s: 'l' | 'r', was: ArmState, hand: Rigid, moved: Rigid, askedThen: Vector3 | null, askedNow: Vector3 | null): number {
    const line = direction(was.hand.p, was.fore.p);
    const before = askedThen && askedNow ? askedThen : line;
    const asked = askedThen && askedNow ? askedNow : line.clone().applyQuaternion(moved.q);
    // Whatever else the bake did to the forearm stays done to it.
    const kept = this.inReach(before.clone().negate(), was.hand.q, s).negate();
    const reached = this.inReach(asked.clone().negate(), hand.q, s).negate();
    const way = reached.clone().applyQuaternion(swing(kept, line)).normalize();
    const elbow = hand.p.clone().addScaledVector(way, was.fore.p.distanceTo(was.hand.p));

    const clavicle = this.at(`clavicle_${s}`);
    const restLocal = times(inverse(this.rest.get(`clavicle_${s}`)!), this.rest.get(`upperarm_${s}`)!);
    const length = was.fore.p.distanceTo(was.upper.p);
    const ran = direction(was.upper.p, was.fore.p);
    const wouldRun = direction(times(was.clavicle, restLocal).p, was.fore.p);
    const run = direction(times(clavicle, restLocal).p, elbow).applyQuaternion(swing(wouldRun, ran)).normalize();

    const upper: Rigid = { p: elbow.clone().addScaledVector(run, -length), q: swing(ran, run).multiply(was.upper.q) };
    const fore: Rigid = { p: elbow, q: swing(line, way).multiply(was.fore.q) };

    const rest = (n: string) => this.rest.get(`${n}_${s}`)!.p;
    const turned = (n: string, q: Quaternion) => this.turned(`${n}_${s}`, q);
    const foreAxis = direction(rest('lowerarm'), rest('hand'));
    const upperAxis = direction(rest('upperarm'), rest('lowerarm'));
    const rollOf = (parent: Quaternion, child: Quaternion, axis: Vector3) => this.roll(parent.clone().invert().multiply(child), axis);
    const change = (a: number, b: number) => Math.atan2(Math.sin(a - b), Math.cos(a - b));
    const wrung = change(rollOf(turned('lowerarm', fore.q), turned('hand', hand.q), foreAxis), rollOf(turned('lowerarm', was.fore.q), turned('hand', was.hand.q), foreAxis));
    const rolled = change(rollOf(turned('clavicle', clavicle.q), turned('upperarm', upper.q), upperAxis), rollOf(turned('clavicle', was.clavicle.q), turned('upperarm', was.upper.q), upperAxis));

    this.setWorld(this.bones.get(`upperarm_${s}`)!, upper);
    this.setWorld(this.bones.get(`lowerarm_${s}`)!, fore);
    this.setWorld(this.bones.get(`hand_${s}`)!, hand);
    for (const [names, bone, old, now, axis, by] of [
      [FORE_TWISTS, 'lowerarm', was.fore.q, fore.q, foreAxis, wrung],
      [UPPER_TWISTS, 'upperarm', was.upper.q, upper.q, upperAxis, rolled],
    ] as const) {
      for (const [name, share] of names) {
        const joint = this.bones.get(`${name}_${s}`);
        const then = was.twists.get(name);
        if (!joint || !then) continue;
        const q = turned(bone, now).multiply(new Quaternion().setFromAxisAngle(axis, by * share)).multiply(turned(bone, old).invert()).multiply(then);
        this.setWorld(joint, { p: this.at(joint.name).p, q });
      }
    }
    return asked.angleTo(reached) / DEG;
  }
}
