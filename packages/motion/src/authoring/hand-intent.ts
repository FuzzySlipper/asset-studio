import {
  AnimationClip,
  type Bone,
  type Object3D,
  Quaternion,
  QuaternionKeyframeTrack,
  type Skeleton,
  Vector3,
  VectorKeyframeTrack,
} from 'three';
import { solveTwoBoneLimbIk } from '../retarget/clip-finisher.js';
import { bindHandLayer, handAngles, type HandShape, type FingerLocks } from './hand-layer.js';
import { ensureQuaternionContinuity } from './mixamo-rig.js';
import type { Side } from './types.js';

/** A change of ownership, not a key that has to be repeated on each clip. */
export interface HandIntent {
  side: Side;
  /** Seconds from entry into the trimmed segment, including the overlap. */
  timeSec: number;
  mode: 'rest' | 'reach' | 'support' | 'hold' | 'release' | 'free';
  blendSec?: number;
  /** 'world' or the name of a moving node. Omit for a fingers-only hold. */
  anchor?: string;
  /** Wrist in anchor space. Unspecified components are captured at the cue. */
  position?: [number, number, number];
  rotation?: [number, number, number, number];
  shape?: HandShape;
  grip?: FingerLocks;
  /** Rigid node attached at hold, parked on release, or handed back on free. */
  prop?: string;
}

export interface HandIntentReport {
  side: Side;
  mode: HandIntent['mode'];
  startSec: number;
  endSec: number;
  blendSec: number;
  anchor?: string;
  prop?: string;
  maxTargetErrorMm: number;
}
export interface HandIntentRig {
  root: Object3D;
  skeleton: Skeleton;
  onReport?: (report: HandIntentReport[]) => void;
}

const position = (node: Object3D) => node.getWorldPosition(new Vector3());
const rotation = (node: Object3D) => node.getWorldQuaternion(new Quaternion());
const ease = (t: number) => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t));
type Frame = { p: Vector3; q: Quaternion };
function relative(node: Object3D, anchor?: Object3D): Frame {
  const p = position(node),
    q = rotation(node);
  if (anchor) {
    anchor.worldToLocal(p);
    q.premultiply(rotation(anchor).invert());
  }
  return { p, q };
}
function toWorld(frame: Frame, anchor?: Object3D) {
  const p = frame.p.clone(),
    q = frame.q.clone();
  if (anchor) {
    anchor.localToWorld(p);
    q.premultiply(rotation(anchor));
  }
  return { p, q };
}
function put(node: Object3D, frame: Frame) {
  node.position.copy(frame.p);
  node.quaternion.copy(frame.q);
  if (node.parent) {
    node.parent.worldToLocal(node.position);
    node.quaternion.premultiply(rotation(node.parent).invert());
  }
  node.updateMatrixWorld(true);
}

const isFree = (cue: HandIntent) => cue.mode === 'free' || cue.mode === 'release';
const blendTime = (cue: HandIntent) =>
  cue.blendSec ?? (cue.mode === 'rest' || cue.mode === 'reach' || isFree(cue) ? 0.22 : 0);
const targeted = (cue: HandIntent) =>
  !!(cue.anchor || cue.position || cue.rotation || cue.mode === 'support' || cue.mode === 'reach');

// Wrist identity distinguishes two actors using the same side.
type PropOwners = Map<Object3D, { wrist: Bone; parked?: Frame }>;
function handController(
  rig: HandIntentRig,
  side: Side,
  lookup: (name: string) => Object3D,
  report: HandIntentReport[] | undefined,
  end: number,
  props: PropOwners,
) {
  const suffix = side.toLowerCase();
  const joint = (name: string) => lookup(name + '_' + suffix) as Bone;
  const upper = joint('upperarm'),
    fore = joint('lowerarm'),
    wrist = joint('hand');
  const layer = bindHandLayer(rig.root, rig.skeleton, side);
  const fingers = layer.digits.map((d) => d.bone);
  // Keep the captured arm's local sleeve and twist channels while a
  // different body clip is active. They are siblings of the IK chain.
  const helpers = rig.skeleton.bones.filter(
    (b) =>
      b.name.endsWith('_' + suffix) &&
      /^(upperarm_twist|lowerarm_twist|h_(bicep|forearm|elbow|armtop|deltoid|deltfront|deltrear))_/.test(b.name),
  );
  const arm = [upper, fore, wrist, ...helpers];
  const pose = (bones: Bone[]) => bones.map((b) => b.quaternion.clone());
  const set = (bones: Bone[], values: Quaternion[]) => bones.forEach((b, i) => b.quaternion.copy(values[i]));
  type Owner = {
    cue: HandIntent;
    report: HandIntentReport;
    start: Quaternion[];
    digits: Quaternion[];
    startArm: Quaternion[];
    startOffsets: Vector3[];
    controlsArm: boolean;
    anchor?: Object3D;
    target?: Frame;
    prop?: Object3D;
    mount?: Frame;
  };
  let state: Owner | undefined;
  let latest: HandIntentReport | undefined;

  function enter(cue: HandIntent) {
    const old = state;
    if (latest) latest.endSec = cue.timeSec;
    const start = pose(fingers);
    // A hold inherits the solved grasp, including any intentional finger
    // motion from an interrupted reach. A rest can request a fitted shape.
    const digits =
      cue.shape || cue.mode === 'rest' ? layer.rotations(handAngles(cue.shape)) : start.map((q) => q.clone());
    fingers.forEach((bone, k) => {
      const lock = cue.grip?.[bone.name];
      if (lock) digits[k].fromArray(lock).normalize();
    });
    const anchor = cue.anchor && cue.anchor !== 'world' ? lookup(cue.anchor) : undefined;
    const target = targeted(cue) ? relative(wrist, anchor) : undefined;
    if (cue.position) target!.p.fromArray(cue.position);
    if (cue.rotation) target!.q.fromArray(cue.rotation).normalize();

    const prop = cue.mode === 'hold' && cue.prop ? lookup(cue.prop) : undefined;
    if (old?.prop && old.prop !== prop) {
      if (cue.mode === 'free') props.delete(old.prop);
      else props.set(old.prop, { wrist, parked: relative(old.prop) });
    }
    if (prop) {
      const owner = props.get(prop);
      // Two independent rigid attachments would make the transform depend on evaluation order.
      if (owner && owner.wrist !== wrist && !owner.parked)
        throw new Error('Release ' + prop.name + ' before changing hands');
      props.set(prop, { wrist });
    }
    const entry: HandIntentReport = {
      side,
      mode: cue.mode,
      startSec: cue.timeSec,
      endSec: end,
      blendSec: blendTime(cue),
      anchor: target ? (cue.anchor ?? 'world') : undefined,
      prop: prop?.name,
      maxTargetErrorMm: 0,
    };
    latest = entry;
    report?.push(entry);
    state = {
      cue,
      report: entry,
      start,
      digits,
      startArm: pose(arm),
      startOffsets: helpers.map((o) => o.position.clone()),
      controlsArm: !!(target || old?.target),
      target,
      anchor,
      prop,
      mount: prop ? relative(prop, wrist) : undefined,
    };
  }

  let sourceArm: Quaternion[], sourceFingers: Quaternion[], sourceOffsets: Vector3[];
  function apply(t: number) {
    if (!state) return;
    const { cue, target, anchor, startArm, start, digits, prop, mount } = state;
    const duration = blendTime(cue);
    const weight = duration > 0 ? ease((t - cue.timeSec) / duration) : 1;
    const dest = isFree(cue) ? sourceFingers : digits;
    fingers.forEach((b, k) => b.quaternion.copy(start[k]).slerp(dest[k], weight));
    if (target) {
      // Reconstruct the captured elbow plane on the new torso before IK.
      // A fully keyed idle on the next clip must not drive the elbow.
      set(arm, startArm);
      helpers.forEach((b, k) => b.position.copy(state!.startOffsets[k]));
      upper.updateWorldMatrix(true, true);
      const goal = toWorld(target, anchor);
      const p = position(wrist).lerp(goal.p, weight);
      const q = rotation(wrist).slerp(goal.q, weight);
      solveTwoBoneLimbIk(upper, fore, wrist, p, undefined, 1);
      wrist.quaternion.copy(rotation(fore).invert().multiply(q));
      state.report.maxTargetErrorMm = Math.max(
        state.report.maxTargetErrorMm,
        position(wrist).distanceTo(p) * 1000,
      );
    } else if (state.controlsArm) {
      arm.forEach((b, k) => b.quaternion.copy(startArm[k]).slerp(sourceArm[k], weight));
      helpers.forEach((b, k) => b.position.lerpVectors(state!.startOffsets[k], sourceOffsets[k], weight));
    }
    upper.updateWorldMatrix(true, true);
    if (prop && mount) put(prop, toWorld(mount, wrist));
    if (weight === 1 && isFree(cue)) state = undefined;
  }
  function sample(time: number) {
    sourceArm = pose(arm);
    sourceFingers = pose(fingers);
    sourceOffsets = helpers.map((b) => b.position.clone());
    apply(time);
  }
  function change(cue: HandIntent) {
    enter(cue);
    apply(cue.timeSec);
  }
  return { arm, helpers, fingers, sample, change, active: () => state?.cue };
}

type Controller = ReturnType<typeof handController>;
function sampleHands(time: number, controllers: Iterable<Controller>, props: PropOwners) {
  for (const [node, owner] of props) if (owner.parked) put(node, owner.parked);
  // Existing drivers move their objects before other hands follow.
  const list = [...controllers];
  for (const c of list) if (c.active()?.prop) c.sample(time);
  for (const c of list) if (!c.active()?.prop) c.sample(time);
}

function changeHands(changes: readonly { controller: Controller; cue: HandIntent }[]) {
  // Both poses are now current. Detach before acquiring, irrespective
  // of callback order, without reparenting the object or losing a frame.
  for (const { controller, cue } of changes) if (isFree(cue)) controller.change(cue);
  for (const { controller, cue } of changes) if (!isFree(cue) && cue.prop) controller.change(cue);
  for (const { controller, cue } of changes) if (!isFree(cue) && !cue.prop) controller.change(cue);
}

function intentSystem(
  rig: HandIntentRig,
  lookup: (name: string) => Object3D,
  end: number,
  report?: HandIntentReport[],
) {
  const props: PropOwners = new Map();
  const controllers = new Map<Side, ReturnType<typeof handController>>();
  function get(side: Side) {
    if (!controllers.has(side)) controllers.set(side, handController(rig, side, lookup, report, end, props));
    return controllers.get(side)!;
  }
  function evaluate(t: number, batch: readonly HandIntent[] = []) {
    rig.root.updateMatrixWorld(true);
    const changes = batch.map((cue) => ({ controller: get(cue.side), cue }));
    sampleHands(t, controllers.values(), props);
    changeHands(changes);
  }
  return { get, evaluate, active: (side: Side) => controllers.get(side)?.active() };
}

export type HandCommand = Omit<HandIntent, 'timeSec'>;

/** Live playback. Send changes once, on the frame they take effect.
 * Supply the unmodified mixer update as the callback. Restore the previous
 * result first, since Three can skip writing constant-valued channels.
 * Use a monotonic simulation clock and reset before discontinuous seeks. */
export function createHandIntentController(rig: HandIntentRig) {
  const single = createHandIntentGroup({ self: rig });
  return {
    update(timeSec: number, updateBody: () => void, changes: readonly HandCommand[] = []) {
      single.update(
        timeSec,
        updateBody,
        changes.map((c) => ({ ...c, actor: 'self' })),
      );
    },
    current: (side: Side) => single.current('self', side),
    reset: single.reset,
  };
}

export interface ActorHand {
  actor: string;
  side: Side;
}
export type ActorHandCommand = HandCommand & ActorHand;

/** One simulation clock and one driver per shared object. Bone names
 * remain local to each rig, including when both participants use hand_r. */
export function createHandIntentGroup(
  actors: Readonly<Record<string, HandIntentRig>>,
  shared: Readonly<Record<string, Object3D>> = {},
) {
  const props: PropOwners = new Map();
  const hands = new Map<string, Controller>();
  const wrists = new Map<Object3D, ActorHand>();
  const saved = new Map<Object3D, Frame>();
  const key = (actor: string, side: Side) => actor + '/' + side;
  function watch(node: Object3D) {
    if (!saved.has(node)) saved.set(node, { p: node.position.clone(), q: node.quaternion.clone() });
  }
  function lookup(actor: string, name: string) {
    const rig = actors[actor];
    const node = rig?.skeleton.getBoneByName(name) ?? shared[name] ?? rig?.root.getObjectByName(name);
    // A missing participant must not cause a pickup on the other skeleton.
    if (!rig || !node) throw new Error('Hand intent cannot find ' + name + ' on ' + actor);
    return node;
  }
  function get(actor: string, side: Side, timeSec: number) {
    const id = key(actor, side);
    let c = hands.get(id);
    if (!c) {
      const wrist = lookup(actor, 'hand_' + side.toLowerCase());
      c = handController(actors[actor], side, (name) => lookup(actor, name), undefined, Infinity, props);
      c.arm.forEach(watch);
      c.fingers.forEach(watch);
      hands.set(id, c);
      wrists.set(wrist, { actor, side });
      c.sample(timeSec);
    }
    return c;
  }
  function refresh() {
    for (const rig of Object.values(actors)) rig.root.updateWorldMatrix(true, true);
  }
  function restore() {
    for (const [node, frame] of saved) {
      node.position.copy(frame.p);
      node.quaternion.copy(frame.q);
    }
    if (saved.size) {
      refresh();
      for (const o of props.keys()) o.updateWorldMatrix(true, true);
    }
  }
  return {
    update(
      timeSec: number,
      updateBodies: () => void,
      changes: readonly ActorHandCommand[] | (() => readonly ActorHandCommand[]) = [],
    ) {
      restore();
      updateBodies();
      refresh();
      for (const [node, frame] of saved) {
        frame.p.copy(node.position);
        frame.q.copy(node.quaternion);
      }
      // Contact queries must see the *current* held prop and the solved
      // support, even when the body mixer keyed the prop back at rest.
      sampleHands(timeSec, hands.values(), props);
      const batch = (typeof changes === 'function' ? changes() : changes).map(({ actor, ...command }) => {
        const controller = get(actor, command.side, timeSec);
        if (command.prop) watch(lookup(actor, command.prop));
        return { controller, cue: { ...command, timeSec } };
      });
      changeHands(batch);
    },
    current(actor: string, side: Side) {
      const cue = hands.get(key(actor, side))?.active();
      return cue ? { ...cue } : undefined;
    },
    owner(node: Object3D) {
      const owner = props.get(node);
      const hand = owner && !owner.parked ? wrists.get(owner.wrist) : undefined;
      return hand ? { ...hand } : undefined;
    },
    reset() {
      restore();
      saved.clear();
      hands.clear();
      wrists.clear();
      props.clear();
    },
  };
}

/** Bake chronological cues in sequence time. Sampling always starts from
 * the unmodified source at that time. Only owned tracks are replaced. */
export function bakeHandIntents(
  clip: AnimationClip,
  cues: readonly HandIntent[],
  rig: HandIntentRig,
  rate = 60,
): AnimationClip {
  if (!cues.length) return clip;
  // A cue outside this action would extend the output beyond its clock.
  if (cues.some((c) => !Number.isFinite(c.timeSec) || c.timeSec < 0 || c.timeSec > clip.duration + 1e-5))
    throw new Error('Hand intent must lie inside the action');
  const nodes = new Map<string, Object3D>();
  rig.root.traverse((o) => {
    if (o.name) nodes.set(o.name, o);
  });
  for (const b of rig.skeleton.bones) nodes.set(b.name, b);
  const lookup = (name: string) => {
    const node = nodes.get(name);
    // A typo must not silently release a carried object or pin to the origin.
    if (!node) throw new Error('Hand intent cannot find ' + name + ' on the playback rig');
    return node;
  };
  const saved = [...nodes.values()].map((node) => ({
    node,
    p: node.position.clone(),
    q: node.quaternion.clone(),
    s: node.scale.clone(),
  }));
  const restore = () => {
    for (const { node, p, q, s } of saved) {
      node.position.copy(p);
      node.quaternion.copy(q);
      node.scale.copy(s);
    }
  };
  const base = clip.tracks.flatMap((track) => {
    const dot = track.name.lastIndexOf('.');
    const node = nodes.get(track.name.slice(0, dot)),
      field = track.name.slice(dot + 1);
    if (!node || (field !== 'position' && field !== 'quaternion' && field !== 'scale')) return [];
    const sampler = (
      track as unknown as { createInterpolant: () => { evaluate: (t: number) => ArrayLike<number> } }
    ).createInterpolant();
    return [{ channel: node[field], sampler }];
  });
  const report: HandIntentReport[] = [];
  const outputs = new Map<string, { channel: Vector3 | Quaternion; values: number[] }>();
  const add = (node: Object3D, key: 'position' | 'quaternion') =>
    outputs.set(node.name + '.' + key, { channel: node[key], values: [] });
  const system = intentSystem(rig, lookup, clip.duration, report);
  for (const side of new Set(cues.map((c) => c.side))) {
    const controller = system.get(side);
    for (const finger of controller.fingers) add(finger, 'quaternion');
    if (cues.some((c) => c.side === side && targeted(c))) {
      for (const bone of controller.arm) add(bone, 'quaternion');
      for (const bone of controller.helpers) add(bone, 'position');
    }
  }
  const events = new Map<number, HandIntent[]>();
  const times = new Set<number>([0, Math.fround(clip.duration)]);
  // Use the stitched clip's grid. Float32 duration rounding must not
  // create pairs of almost identical keys a microsecond apart.
  const frames = Math.max(1, Math.round(clip.duration * (rate > 0 && Number.isFinite(rate) ? rate : 60)));
  for (let i = 1; i < frames; i++) times.add(Math.fround((i / frames) * clip.duration));
  function keyTime(t: number) {
    if (clip.duration === 0) return 0;
    const nearest = (Math.round((t / clip.duration) * frames) / frames) * clip.duration;
    return Math.fround(Math.abs(nearest - t) < 1e-6 ? nearest : t);
  }
  for (const cue of cues) {
    const t = keyTime(cue.timeSec);
    times.add(t);
    times.add(keyTime(Math.min(clip.duration, t + blendTime(cue))));
    const batch = events.get(t) ?? [];
    batch.push({ ...cue, timeSec: t });
    events.set(t, batch);
    if (cue.prop) {
      const prop = lookup(cue.prop);
      add(prop, 'position');
      add(prop, 'quaternion');
    }
  }
  for (const tr of clip.tracks) if (outputs.has(tr.name)) for (const t of tr.times) times.add(keyTime(t));
  const samples = Float32Array.from([...times].sort((a, b) => a - b));
  try {
    for (const t of samples) {
      restore();
      for (const { channel, sampler } of base) channel.fromArray(sampler.evaluate(t));
      system.evaluate(t, events.get(t));
      for (const { channel, values } of outputs.values()) channel.toArray(values, values.length);
    }
    const tracks = clip.tracks.filter((tr) => !outputs.has(tr.name));
    for (const [name, { channel, values }] of outputs) {
      const Track = channel instanceof Quaternion ? QuaternionKeyframeTrack : VectorKeyframeTrack;
      tracks.push(new Track(name, samples, values));
    }
    rig.onReport?.(report);
    return ensureQuaternionContinuity(new AnimationClip(clip.name, clip.duration, tracks, clip.blendMode));
  } finally {
    restore();
    rig.root.updateMatrixWorld(true);
  }
}
