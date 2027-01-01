/**
 * Retargets first-person arm clips so that what the camera sees stays put.
 *
 * A body retarget copies joint rotations from the shoulder down, so a difference in arm length or hand size lands
 * on the hand, and the weapon in it drifts. Here the hands lead:
 *
 * - Each hand keeps its knuckle frame (along the fingers, across the knuckles) and its middle knuckle stays exactly
 *   where the source has it, so a held weapon keeps its place and turn.
 * - Each finger and thumb bone keeps its direction.
 * - Each forearm keeps its direction, so the arm keeps its line across the view. The elbow, and then the shoulder
 *   behind the camera, take up the difference in bone lengths by moving.
 * - Legs follow the ball of the foot the same way, for kicks.
 *
 * Clips therefore move the clavicle-to-upperarm and pelvis-to-thigh offsets as well as turning joints. A mesh that
 * plays them should be arms and legs only: a torso would stretch between them.
 *
 * Both skeletons need UE-style joint names (`upperarm_r`, `index_01_l`, ...), which MPFB2 and the UE mannequin share.
 */
import { keepKeys } from './keep-keys.js';
import { AnimationClip, Matrix4, Quaternion, QuaternionKeyframeTrack, Vector3, VectorKeyframeTrack } from 'three';
import type { GripSocketExport, WeaponOffHandGrip } from '../authoring/grip-solver.js';
import type { SocketLocalTransform } from '../authoring/weapon-rig.js';
import { palmFrameFromJoints } from '../authoring/fps.js';
import type { KeyframeTrack, Object3D, Skeleton } from 'three';
import { AnimationMixer } from 'three';

export type ArmSide = 'l' | 'r';

export interface FirstPersonRetargetOptions {
  /** The camera in the source model's space. It looks down -Z with +Y up. Default the origin. */
  sourceEye?: [number, number, number];
  /** Existing Parahuman arm exports generally face +Z, external FPS clips default to -Z. */
  sourceForward?: '+Z' | '-Z';
  /** The camera in the target's rest-pose space. The target faces +Z, as every Parahuman does. */
  targetEye: [number, number, number];
  /** Samples a second. Default 60. */
  fps?: number;
  /** Keys that a straight blend predicts this closely are dropped (degrees; millimetres for moves). Default 0.05. */
  tolerance?: number;
  /** One weapon family per batch. Use the idle pose to preserve finger motion relative to the new grip. */
  weapon?: {
    sourceSocket: SocketLocalTransform;
    grip: GripSocketExport;
    referenceClip?: AnimationClip;
    /** Author a support-hand release on one clip. Times in seconds include opening and closing. */
    supportRelease?: { clip: string; start: number; end: number; forend: WeaponOffHandGrip };
    /** Normalized weapon-side trigger motion for the clip, if available. */
    triggerPhase?: (clipName: string, time: number) => number | undefined;
  };
}

/** What moved between the two hands, for refitting whatever a game attaches to them. */
export interface FirstPersonHandFit {
  /** From wrist to middle knuckle (metres). A palm offset measured from the wrist changes by their difference. */
  sourceKnuckleM: number;
  targetKnuckleM: number;
  /** The source hand joint's frame in the target's: `target seat = this * source seat`. Quaternion is x, y, z, w. */
  sourceHandInTarget: { position: [number, number, number]; quaternion: [number, number, number, number] };
}

export interface FirstPersonClipReport {
  name: string;
  durationS: number;
  /** Middle knuckle error (mm) before the intentional adjustment to seat the fitted grip. */
  knuckleErrorMm: number;
  /** The most a hand rolls about its forearm from rest (degrees). Past about 120 the sleeve will pinch. */
  forearmRollDeg: number;
  /** Hand and finger joints the source shrinks to a point. They keep the rest pose's shape here: fix the source, or pose them. */
  collapsed: string[];
}

export interface FirstPersonRetargetResult {
  clips: AnimationClip[];
  hands: Record<ArmSide, FirstPersonHandFit>;
  reports: FirstPersonClipReport[];
}

const FINGERS = ['index', 'middle', 'ring', 'pinky'] as const;
const DIGITS = [...FINGERS, 'thumb'] as const;
const SIDES: ArmSide[] = ['l', 'r'];
/** Each forearm twist joint's share of the hand's roll, where the target has the joint. */
const FOREARM_TWISTS = [
  ['lowerarm_twist_01', 0.45],
  ['lowerarm_twist_02', 0.85],
] as const;

interface JointPose {
  p: Vector3;
  q: Quaternion;
}
type Pose = Map<string, JointPose>;

/** A rotation whose first two columns are `along` and `across` squared against it. */
function frame(along: Vector3, across: Vector3): Quaternion {
  const x = along.clone().normalize();
  const y = across.clone().addScaledVector(x, -across.dot(x)).normalize();
  return new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(x, y, new Vector3().crossVectors(x, y)));
}

/** The hand's frame: +Y from the wrist to the middle knuckle, +X toward the little finger on the right hand. */
export function knuckleFrame(wrist: Vector3, index: Vector3, middle: Vector3, pinky: Vector3, side: ArmSide): Quaternion {
  const y = middle.clone().sub(wrist).normalize();
  const x = side === 'l' ? index.clone().sub(pinky) : pinky.clone().sub(index);
  x.addScaledVector(y, -x.dot(y)).normalize();
  return new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(x, y, new Vector3().crossVectors(x, y)));
}

function handFrame(pose: Pose, side: ArmSide): Quaternion {
  const at = (n: string) => pose.get(`${n}_${side}`)!.p;
  return knuckleFrame(at('hand'), at('index_01'), at('middle_01'), at('pinky_01'), side);
}

function bindPose(skeleton: Skeleton): Pose {
  const pose: Pose = new Map();
  skeleton.bones.forEach((bone, i) => {
    const p = new Vector3();
    const q = new Quaternion();
    skeleton.boneInverses[i]!.clone().invert().decompose(p, q, new Vector3());
    pose.set(bone.name, { p, q: q.normalize() });
  });
  return pose;
}

function currentPose(skeleton: Skeleton): Pose {
  const pose: Pose = new Map();
  for (const bone of skeleton.bones) {
    const p = new Vector3();
    const q = new Quaternion();
    bone.matrixWorld.decompose(p, q, new Vector3());
    pose.set(bone.name, { p, q: q.normalize() });
  }
  return pose;
}

function required(): string[] {
  const names: string[] = [];
  for (const s of SIDES) {
    names.push(`upperarm_${s}`, `lowerarm_${s}`, `hand_${s}`);
    for (const d of DIGITS) for (const j of [1, 2, 3]) names.push(`${d}_0${j}_${s}`);
  }
  return names;
}

/** Where a joint's bone points: to `next`, or for a chain's last joint the way the bone before it runs in its own joint. */
function lastDirection(from: JointPose, to: JointPose): Vector3 {
  const along = to.p.clone().sub(from.p).normalize().applyQuaternion(from.q.clone().invert());
  return along.applyQuaternion(to.q);
}

/** How far a roll may run on past half a turn before it is taken the other way round (radians). */
const MOST_ROLL = (200 * Math.PI) / 180;

/** A bone this short against its rest is a hand or finger the source has shrunk out of sight, and points nowhere. */
const COLLAPSED = 0.2;

/** The twist of `turn` about the unit `axis` (radians, -PI to PI). */
function twistAbout(turn: Quaternion, axis: Vector3): number {
  const w = turn.w < 0 ? -1 : 1;
  const angle = 2 * Math.atan2(w * (turn.x * axis.x + turn.y * axis.y + turn.z * axis.z), w * turn.w);
  return angle > Math.PI ? angle - 2 * Math.PI : angle < -Math.PI ? angle + 2 * Math.PI : angle;
}

class Mapper {
  private readonly source: Pose;
  private readonly target: Pose;
  private readonly rolls = new Map<string, number>();

  constructor(source: Skeleton, target: Skeleton) {
    this.source = bindPose(source);
    this.target = bindPose(target);
    for (const [label, pose] of [['source', this.source], ['target', this.target]] as const) {
      const missing = required().filter((n) => !pose.has(n));
      if (missing.length) throw new Error(`first-person retarget: the ${label} skeleton has no ${missing.join(', ')}`);
    }
  }

  get targetRest(): Pose {
    return this.target;
  }

  hasLegs(): boolean {
    const names = SIDES.flatMap((s) => ['thigh', 'calf', 'foot', 'ball'].map((n) => `${n}_${s}`));
    return names.every((n) => this.source.has(n) && this.target.has(n));
  }

  /** A target joint's turn that lays its rest direction `rest` along `along`, rolled as the source joint has rolled. */
  private lay(
    name: string,
    posed: JointPose,
    along: Vector3,
    rest: Vector3,
    sourceAcross: Vector3,
    targetAcross: Vector3,
  ): Quaternion {
    const across = sourceAcross.clone().applyQuaternion(this.source.get(name)!.q.clone().invert()).applyQuaternion(posed.q);
    return frame(along, across).multiply(frame(rest, targetAcross).invert()).multiply(this.target.get(name)!.q).normalize();
  }

  private restDirection(pose: Pose, from: string, to: string): Vector3 {
    return pose.get(to)!.p.clone().sub(pose.get(from)!.p).normalize();
  }

  hand(side: ArmSide): FirstPersonHandFit & { knuckle: number } {
    const n = (name: string) => `${name}_${side}`;
    const fit = (pose: Pose) => {
      const wrist = pose.get(n('hand'))!;
      const canonical = handFrame(pose, side);
      const knuckle = pose.get(n('middle_01'))!.p.distanceTo(wrist.p);
      // The joint's turn in the canonical frame, with the middle knuckle as its origin.
      return { knuckle, q: canonical.clone().invert().multiply(wrist.q), p: new Vector3(0, -knuckle, 0) };
    };
    const s = fit(this.source);
    const t = fit(this.target);
    const inv = t.q.clone().invert();
    const p = s.p.clone().sub(t.p).applyQuaternion(inv);
    const q = inv.clone().multiply(s.q).normalize();
    return {
      knuckle: t.knuckle,
      sourceKnuckleM: s.knuckle,
      targetKnuckleM: t.knuckle,
      sourceHandInTarget: { position: [p.x, p.y, p.z], quaternion: [q.x, q.y, q.z, q.w] },
    };
  }

  private arm(posed: Pose, side: ArmSide, out: Pose): number {
    const n = (name: string) => `${name}_${side}`;
    const src = (name: string) => posed.get(n(name))!;
    const restS = (name: string) => this.source.get(n(name))!;
    const restT = (name: string) => this.target.get(n(name))!;
    const fit = this.hand(side);

    const canonical = handFrame(posed, side);
    const wrist = src('middle_01').p.clone().sub(new Vector3(0, fit.knuckle, 0).applyQuaternion(canonical));
    const canonicalRestT = handFrame(this.target, side);
    const canonicalRestS = handFrame(this.source, side);
    const hand = canonical.clone().multiply(canonicalRestT.clone().invert()).multiply(restT('hand').q).normalize();
    out.set(n('hand'), { p: wrist, q: hand });

    // Digits: each bone along the source's, its curl axis the knuckle line at rest carried by its own joint.
    const acrossS = new Vector3(1, 0, 0).applyQuaternion(canonicalRestS);
    const acrossT = new Vector3(1, 0, 0).applyQuaternion(canonicalRestT);
    for (const digit of DIGITS) {
      const names = [1, 2, 3].map((j) => n(`${digit}_0${j}`));
      let parent: JointPose = out.get(n('hand'))!;
      let parentRest: JointPose = restT('hand');
      names.forEach((name, i) => {
        const last = i === 2;
        const along = last
          ? lastDirection(posed.get(names[1]!)!, posed.get(name)!)
          : posed.get(names[i + 1]!)!.p.clone().sub(posed.get(name)!.p);
        const rest = last
          ? lastDirection(this.target.get(names[1]!)!, this.target.get(name)!)
          : this.restDirection(this.target, name, names[i + 1]!);
        const own = this.target.get(name)!;
        const p = own.p.clone().sub(parentRest.p).applyQuaternion(parentRest.q.clone().invert()).applyQuaternion(parent.q).add(parent.p);
        const posedJoint = { p, q: this.lay(name, posed.get(name)!, along, rest, acrossS, acrossT) };
        out.set(name, posedJoint);
        parent = posedJoint;
        parentRest = own;
      });
    }

    // The arm, from the wrist back: each bone along the source's, its bend plane carried by its own joint.
    const planeS = new Vector3().crossVectors(this.restDirection(this.source, n('upperarm'), n('lowerarm')), this.restDirection(this.source, n('lowerarm'), n('hand')));
    const upperT = this.restDirection(this.target, n('upperarm'), n('lowerarm'));
    const foreT = this.restDirection(this.target, n('lowerarm'), n('hand'));
    const planeT = new Vector3().crossVectors(upperT, foreT);
    const fore = src('hand').p.clone().sub(src('lowerarm').p).normalize();
    const upper = src('lowerarm').p.clone().sub(src('upperarm').p).normalize();
    const elbow = wrist.clone().addScaledVector(fore, -restT('hand').p.distanceTo(restT('lowerarm').p));
    const shoulder = elbow.clone().addScaledVector(upper, -restT('lowerarm').p.distanceTo(restT('upperarm').p));
    const lower: JointPose = { p: elbow, q: this.lay(n('lowerarm'), src('lowerarm'), fore, foreT, planeS, planeT) };
    out.set(n('lowerarm'), lower);
    out.set(n('upperarm'), { p: shoulder, q: this.lay(n('upperarm'), src('upperarm'), upper, upperT, planeS, planeT) });

    // The hand's roll about the forearm, shared down it. It may run on a little past half a turn, so a roll that hovers
    // there doesn't flicker, but never a full turn: a hand that lets go and grips again would leave the sleeve wrung.
    const foreTurn = lower.q.clone().multiply(restT('lowerarm').q.clone().invert());
    const handTurn = hand.clone().multiply(restT('hand').q.clone().invert());
    let roll = twistAbout(foreTurn.clone().invert().multiply(handTurn), foreT);
    const before = this.rolls.get(side);
    if (before !== undefined) {
      const onward = roll + Math.round((before - roll) / (2 * Math.PI)) * 2 * Math.PI;
      if (Math.abs(onward) <= MOST_ROLL) roll = onward;
    }
    this.rolls.set(side, roll);
    for (const [joint, share] of FOREARM_TWISTS) {
      const rest = this.target.get(n(joint));
      if (!rest) continue;
      const base = restT('lowerarm');
      const p = rest.p.clone().sub(base.p).applyQuaternion(base.q.clone().invert()).applyQuaternion(lower.q).add(lower.p);
      const q = foreTurn.clone().multiply(new Quaternion().setFromAxisAngle(foreT, roll * share)).multiply(rest.q).normalize();
      out.set(n(joint), { p, q });
    }
    return roll;
  }

  private leg(posed: Pose, side: ArmSide, out: Pose): void {
    const n = (name: string) => `${name}_${side}`;
    const chain = ['thigh', 'calf', 'foot', 'ball'].map(n);
    // Toes and shins roll about the body's left-right line at rest.
    const lateral = (pose: Pose) => pose.get('thigh_l')!.p.clone().sub(pose.get('thigh_r')!.p).normalize();
    const acrossS = lateral(this.source);
    const acrossT = lateral(this.target);
    let at = posed.get(chain[3]!)!.p.clone();
    const ball = this.target.get(chain[3]!)!;
    let footTurn = new Quaternion();
    for (let i = 2; i >= 0; i--) {
      const [name, next] = [chain[i]!, chain[i + 1]!];
      const along = posed.get(next)!.p.clone().sub(posed.get(name)!.p).normalize();
      const q = this.lay(name, posed.get(name)!, along, this.restDirection(this.target, name, next), acrossS, acrossT);
      if (i === 2) {
        footTurn = q.clone().multiply(this.target.get(name)!.q.clone().invert());
        // The toes keep to the foot: the two rigs' toe joints point different ways at rest.
        out.set(chain[3]!, { p: at.clone(), q: footTurn.clone().multiply(ball.q) });
      }
      at = at.clone().addScaledVector(along, -this.target.get(next)!.p.distanceTo(this.target.get(name)!.p));
      out.set(name, { p: at.clone(), q });
    }
  }

  /** Gives hands and fingers that the source shrinks to a point their rest shape back, in place. Returns their joints. */
  restore(posed: Pose): string[] {
    const found: string[] = [];
    for (const side of SIDES) {
      for (const digit of DIGITS) {
        const chain = [`hand_${side}`, ...[1, 2, 3].map((j) => `${digit}_0${j}_${side}`)];
        const before = chain.map((name) => ({ p: posed.get(name)!.p.clone(), q: posed.get(name)!.q.clone() }));
        for (let i = 1; i < chain.length; i++) {
          const [restParent, rest] = [this.source.get(chain[i - 1]!)!, this.source.get(chain[i]!)!];
          const gone = before[i]!.p.distanceTo(before[i - 1]!.p) < COLLAPSED * rest.p.distanceTo(restParent.p);
          if (gone) found.push(chain[i]!);
          // Where the joint sits on its parent: as at rest if it is gone, else as the clip has it.
          const [from, to] = gone ? [restParent, rest] : [before[i - 1]!, before[i]!];
          const inverse = from.q.clone().invert();
          const parent = posed.get(chain[i - 1]!)!;
          posed.set(chain[i]!, {
            p: to.p.clone().sub(from.p).applyQuaternion(inverse).applyQuaternion(parent.q).add(parent.p),
            q: parent.q.clone().multiply(inverse).multiply(to.q).normalize(),
          });
        }
      }
    }
    return found;
  }

  /** Starts a clip: rolls are followed from its own first frame. */
  begin(): void {
    this.rolls.clear();
  }

  map(posed: Pose): { pose: Pose; roll: number } {
    const out: Pose = new Map();
    let roll = 0;
    for (const side of SIDES) roll = Math.max(roll, Math.abs(this.arm(posed, side, out)));
    if (this.hasLegs()) for (const side of SIDES) this.leg(posed, side, out);
    return { pose: out, roll };
  }
}

function transform(pose: JointPose) {
  return new Matrix4().makeRotationFromQuaternion(pose.q).setPosition(pose.p);
}

/** The two sockets carry the same draw scale, which cancels in their relative transform. */
function rigidSocket(socket: SocketLocalTransform) {
  return transform({ p: new Vector3(...socket.position), q: new Quaternion(...socket.quaternion).normalize() });
}

/**
 * Which side of the weapon the other hand's palm is on in `clip`'s first frame, in the weapon's own space: `normal` out of
 * the handle into the palm, `up` towards the index finger. For a weapon whose `parts.offHand` does not say.
 */
export function supportPalmFromClip(
  sourceRoot: Object3D, source: Skeleton, clip: AnimationClip, socket: SocketLocalTransform, side: 'L' | 'R',
): { normal: [number, number, number]; up: [number, number, number] } {
  const mixer = new AnimationMixer(sourceRoot);
  const action = mixer.clipAction(clip).play();
  mixer.update(0);
  sourceRoot.updateMatrixWorld(true);
  const pose = currentPose(source);
  action.stop();
  mixer.uncacheClip(clip);
  const other = side === 'R' ? 'l' : 'r';
  const palm = palmFrameFromJoints((joint) => pose.get(`${joint}_${other}`)!.p, side === 'R' ? 'L' : 'R');
  const weapon = pose.get('hand_' + side.toLowerCase())!.q.clone().multiply(new Quaternion(...socket.quaternion).normalize()).invert();
  const inWeapon = (v: Vector3) => v.clone().applyQuaternion(weapon).toArray() as [number, number, number];
  return { normal: inWeapon(palm.xAxis.clone().multiplyScalar(other === 'l' ? 1 : -1)), up: inWeapon(palm.yAxis) };
}

function smoothStep(a: number, b: number, value: number): number {
  const t = Math.max(0, Math.min(1, (value - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

/** Open the hand around the stock, then withdraw it. All distances and directions
 * come from the hand and forend, so the same timing works on either side.
 */
function releaseSupport(
  target: Matrix4, prop: Matrix4, forend: WeaponOffHandGrip, side: string,
  palm: number, scale: number, t: number,
) {
  const envelope = (from: number, to: number) =>
    smoothStep(from, to, t) * smoothStep(from, to, 1 - t);
  const withdraw = envelope(0.12, 0.44);
  const open = envelope(0.0, 0.19);
  const swing = envelope(0.26, 0.49);
  const normal = new Vector3(...forend.normal).transformDirection(prop);
  const axis = new Vector3(...forend.axis).transformDirection(prop);
  const sign = side === 'l' ? 1 : -1;
  const lateral = new Vector3().crossVectors(axis, normal).multiplyScalar(sign);
  const radius = forend.halfHeightM * scale;
  const offset = normal.clone().multiplyScalar(open * radius + withdraw * palm * 1.2)
    .addScaledVector(lateral, swing * palm * 0.72 - 0.004 * open * (1 - withdraw))
    .addScaledVector(axis, -palm * withdraw * (1.25 - 0.62 * smoothStep(0.4, 0.75, t)));
  const roll = new Quaternion().setFromAxisAngle(axis, -sign * swing * 0.31);
  const turn = new Quaternion().setFromAxisAngle(normal, -sign * swing * 0.38);
  const wrist = new Vector3().setFromMatrixPosition(target).add(offset);
  const rotation = new Quaternion().setFromRotationMatrix(target).premultiply(roll).premultiply(turn);
  target.makeRotationFromQuaternion(rotation).setPosition(wrist);
  // The thumb sits on the near side. Abduct it before withdrawing or
  // interpolating straight toward the bind pose sweeps the tip through the wood.
  const spread = envelope(0.0, 0.15) * (1 - swing);
  const thumb = new Quaternion().setFromAxisAngle(axis.applyQuaternion(rotation.invert()), -sign * spread * 0.48);
  return { offset, thumb };
}

/** Finger pads lift in sequence. Return the tips to the wood after the palm
 * approaches it. Retain a slight, uneven curl while the wrist is clear. */
function fingerOpening(name: string, t: number): number {
  const digit = name.split('_')[0];
  const order = DIGITS.findIndex(d => d === digit);
  const delay = digit === 'thumb' ? 0 : (3 - order) * 0.012;
  const curl = digit === 'thumb' ? 0.22 : 0.16 + order * 0.06;
  return smoothStep(delay, 0.19 + delay, t) *
    smoothStep(delay, 0.21 + delay, 1 - t) *
    (0.9 - curl * smoothStep(0.23, 0.4, t) * smoothStep(0.23, 0.42, 1 - t));
}

/** Move the arm behind the weapon so switching hands leaves the authored weapon path intact.
 * Add each animated finger's change from the ready pose to its new resting rotation.
 */
function fitWeapon(weapon: NonNullable<FirstPersonRetargetOptions['weapon']>, ready: Pose, sourceReady: Pose, rest: Pose, parents: ReadonlyMap<string, string | null>) {
  const { grip } = weapon;
  const hand = (side: string) => 'hand_' + side.toLowerCase();
  const socket = rigidSocket(weapon.sourceSocket);
  const path = (src: Pose) => transform(src.get(hand(grip.side))!).multiply(socket);
  const holds = [grip, ...(grip.support ? [grip.support] : [])].map(hold => {
    const side = hold.side.toLowerCase();
    const wrist = hand(hold.side);
    const inverse = rigidSocket(hold.handLocal).invert();
    const ref = path(sourceReady).invert().multiply(transform(sourceReady.get(wrist)!));
    const fingers = new Map<string, Quaternion>();
    const open = new Map<string, Quaternion>();
    for (const [name, value] of Object.entries(hold.fingerQuaternions)) {
      const joint = ready.get(name);
      if (!joint) continue;
      const parent = name.includes('_01_') ? wrist : name.replace('_02_', '_01_').replace('_03_', '_02_');
      if (!ready.has(parent)) continue;
      // A palm bone between the wrist and the finger stays at rest in the hand.
      const direct = parents.get(name) ?? parent;
      const between = rest.get(parent)!.q.clone().invert().multiply(rest.get(direct)!.q);
      const local = ready.get(parent)!.q.clone().multiply(between).invert().multiply(joint.q);
      fingers.set(name, new Quaternion(...value).normalize().multiply(local.invert()));
      if (hold === grip.support && weapon.supportRelease) {
        open.set(name, rest.get(direct)!.q.clone().invert().multiply(rest.get(name)!.q));
      }
    }
    return { side, wrist, inverse, fingers, open, ref, support: hold !== grip };
  });
  let lastContact = -Infinity;
  return (src: Pose, pose: Pose, turns: Map<string, Quaternion[]>, clip: string, time: number, phase?: number) => {
    if (time === 0) lastContact = -Infinity;
    const prop = path(src);
    for (const { side, wrist, inverse, fingers, open, ref, support } of holds) {
      let weight = 1;
      const target = prop.clone().multiply(inverse);
      const move = new Vector3().setFromMatrixPosition(target).sub(pose.get(wrist)!.p);
      const lower = pose.get('lowerarm_' + side)!;
      const release = support && weapon.supportRelease?.clip === clip ? weapon.supportRelease : undefined;
      let releaseTime = 0;
      let thumb: Quaternion | undefined;
      if (release) {
        releaseTime = (time - release.start) / (release.end - release.start);
        const palm = (grip.handMetrics?.palmLengthMm ?? 90) / 1000;
        const { offset, thumb: spread } = releaseSupport(
          target, prop, release.forend, side, palm, grip.handLocal.scale ?? 1, releaseTime,
        );
        thumb = spread;
        // Swing the forearm toward the departing wrist. The shoulder absorbs
        // the residual reach without changing the length of either arm bone.
        const forearm = pose.get(wrist)!.p.clone().sub(lower.p);
        const swung = forearm.clone().addScaledVector(offset, 0.75).setLength(forearm.length());
        const swing = new Quaternion().setFromUnitVectors(forearm.clone().normalize(), swung.clone().normalize());
        lower.q.premultiply(swing);
        const upper = pose.get('upperarm_' + side)!;
        turns.get('lowerarm_' + side)!.at(-1)!.copy(upper.q).invert().multiply(lower.q);
        move.add(offset).add(forearm).sub(swung);
      } else if (support) {
        // Wrist roll alone does not release the stock. Keep contact while the
        // source or fitted hand is within a palm width of its seat, then blend
        // back to the unmodified reach as the hand leaves the weapon.
        const current = prop.clone().invert().multiply(transform(src.get(wrist)!));
        const travel = new Vector3().setFromMatrixPosition(current).distanceTo(new Vector3().setFromMatrixPosition(ref));
        const palm = Math.max(grip.handMetrics?.palmLengthMm ?? 90, grip.handMetrics?.palmWidthMm ?? 80) / 1000;
        const radius = (grip.handle?.offHandGrip?.halfWidthM ?? 0.02) * (grip.handLocal.scale ?? 1);
        const travelPastSeat = Math.min(travel, move.length()) - palm - radius;
        // A one-frame jump in an imported wrist track must not unseat the hand.
        if (travelPastSeat <= 0) lastContact = time;
        const t = Math.max(0, Math.min(1, travelPastSeat / palm, (time - lastContact - 0.05) / 0.09));
        weight = 1 - t * t * (3 - 2 * t);
      }
      pose.get('upperarm_' + side)!.p.addScaledVector(move, weight);
      // Record local finger rotations before replacing the wrist, preserving the
      // parent's original frame for each child. These are the final track values.
      const desired = lower.q.clone().invert().multiply(new Quaternion().setFromRotationMatrix(target));
      turns.get(wrist)!.at(-1)!.slerp(desired, weight);
      for (const [name, change] of fingers) {
        const q = turns.get(name)!.at(-1)!;
        if (support && grip.support) {
          const seated = new Quaternion(...grip.support.fingerQuaternions[name]).normalize();
          if (release) seated.slerp(open.get(name)!, fingerOpening(name, releaseTime));
          if (thumb && name.startsWith('thumb_01_')) seated.premultiply(thumb);
          q.slerp(seated, weight);
        } else if (phase !== undefined && grip.squeeze?.[name]) {
          q.fromArray(grip.fingerQuaternions[name]).normalize()
            .slerp(new Quaternion(...grip.squeeze[name]).normalize(), phase);
        } else {
          q.slerp(q.clone().premultiply(change), weight);
        }
      }
    }
  };
}

function quaternionTrack(name: string, times: number[], values: Quaternion[], tolerance: number): KeyframeTrack {
  for (let i = 1; i < values.length; i++) {
    if (values[i]!.dot(values[i - 1]!) < 0) values[i]!.set(-values[i]!.x, -values[i]!.y, -values[i]!.z, -values[i]!.w);
  }
  const q = new Quaternion();
  const within = (tolerance * Math.PI) / 180;
  const at = keepKeys(values.length, (a, b, i) => q.slerpQuaternions(values[a]!, values[b]!, (i - a) / (b - a)).angleTo(values[i]!), within);
  return new QuaternionKeyframeTrack(`${name}.quaternion`, at.map((i) => times[i]!), at.flatMap((i) => values[i]!.toArray()));
}

function positionTrack(name: string, times: number[], values: Vector3[], tolerance: number): KeyframeTrack {
  const v = new Vector3();
  const at = keepKeys(values.length, (a, b, i) => v.lerpVectors(values[a]!, values[b]!, (i - a) / (b - a)).distanceTo(values[i]!), tolerance / 1000);
  return new VectorKeyframeTrack(`${name}.position`, at.map((i) => times[i]!), at.flatMap((i) => values[i]!.toArray()));
}

/**
 * Converts `clips` from `sourceRoot`'s arms to `target`'s, with the hands leading (see the top of this file). The clips
 * come back as tracks on the target's joints, over its bind pose.
 */
export function retargetFirstPersonArms(
  sourceRoot: Object3D,
  source: Skeleton,
  clips: AnimationClip[],
  target: Skeleton,
  options: FirstPersonRetargetOptions,
): FirstPersonRetargetResult {
  const fps = options.fps && options.fps > 0 ? options.fps : 60;
  const tolerance = options.tolerance ?? 0.05;
  const mapper = new Mapper(source, target);
  const rest = mapper.targetRest;
  // The source looks down -Z and the target faces +Z: half a turn about Y, eye onto eye.
  const about = options.sourceForward === '+Z' ? new Quaternion() : new Quaternion(0, 1, 0, 0);
  const sourceEye = new Vector3(...(options.sourceEye ?? [0, 0, 0]));
  const targetEye = new Vector3(...options.targetEye);
  const parents = new Map(target.bones.map((b) => [b.name, b.parent && rest.has(b.parent.name) ? b.parent.name : null]));

  const mixer = new AnimationMixer(sourceRoot);
  let fit: ReturnType<typeof fitWeapon> | undefined;
  if (options.weapon && clips.length) {
    const ready = options.weapon.referenceClip ?? clips.find(c => /(?:^|_)idle(?:@|$)/i.test(c.name)) ?? clips[0];
    const action = mixer.clipAction(ready).play();
    mixer.update(0);
    sourceRoot.updateMatrixWorld(true);
    const posed = currentPose(source);
    mapper.restore(posed);
    fit = fitWeapon(options.weapon, mapper.map(posed).pose, posed, rest, parents);
    action.stop();
    mixer.uncacheClip(ready);
  }
  const out: AnimationClip[] = [];
  const reports: FirstPersonClipReport[] = [];
  for (const clip of clips) {
    mixer.stopAllAction();
    const action = mixer.clipAction(clip);
    action.play();
    mapper.begin();
    const count = Math.max(2, Math.round(clip.duration * fps) + 1);
    const times: number[] = [];
    const turns = new Map<string, Quaternion[]>();
    const moves = new Map<string, Vector3[]>();
    let knuckleErrorMm = 0;
    let roll = 0;
    const collapsed = new Set<string>();
    for (let i = 0; i < count; i++) {
      const time = (clip.duration * i) / (count - 1);
      times.push(time);
      // The last sample is a hair early: a mixer loops at the clip's very end.
      action.time = Math.min(time, clip.duration - 1e-5);
      mixer.update(0);
      sourceRoot.updateMatrixWorld(true);
      const posed = currentPose(source);
      for (const joint of posed.values()) {
        joint.p.sub(sourceEye).applyQuaternion(about).add(targetEye);
        joint.q.premultiply(about);
      }
      for (const name of mapper.restore(posed)) collapsed.add(name);
      const mapped = mapper.map(posed);
      roll = Math.max(roll, mapped.roll);
      const world = new Map(rest);
      for (const [name, joint] of mapped.pose) world.set(name, joint);
      // An unkeyed intermediate joint (e.g. a metacarpal between wrist
      // and finger) keeps its local rest rotation, not its world rotation.
      // Carry it with the nearest driven ancestor before writing local keys.
      const inherited = new Map<string, Quaternion>();
      function orientation(name: string): Quaternion {
        const keyed = mapped.pose.get(name);
        if (keyed) return keyed.q;
        const cached = inherited.get(name);
        if (cached) return cached;
        const parent = parents.get(name);
        const q = rest.get(name)!.q;
        if (!parent) return q;
        const result = orientation(parent).clone().multiply(rest.get(parent)!.q.clone().invert()).multiply(q);
        inherited.set(name, result);
        return result;
      }
      for (const side of SIDES) {
        const name = `middle_01_${side}`;
        knuckleErrorMm = Math.max(knuckleErrorMm, world.get(name)!.p.distanceTo(posed.get(name)!.p) * 1000);
      }
      for (const name of mapped.pose.keys()) {
        const parentName = parents.get(name) ?? null;
        const inverse = parentName ? orientation(parentName).clone().invert() : new Quaternion();
        const joint = world.get(name)!;
        if (!turns.has(name)) turns.set(name, []);
        turns.get(name)!.push(inverse.clone().multiply(joint.q).normalize());
      }
      fit?.(posed, mapped.pose, turns, clip.name, time, options.weapon?.triggerPhase?.(clip.name, time));
      for (const [name, joint] of mapped.pose) {
        if (!/^(upperarm|thigh)_[lr]$/.test(name)) continue;
        const parent = world.get(parents.get(name) ?? '');
        const p = joint.p.clone();
        if (parent) p.sub(parent.p).applyQuaternion(parent.q.clone().invert());
        if (!moves.has(name)) moves.set(name, []);
        moves.get(name)!.push(p);
      }
    }
    action.stop();
    mixer.uncacheClip(clip);
    const tracks: KeyframeTrack[] = [];
    for (const [name, values] of turns) tracks.push(quaternionTrack(name, times, values, tolerance));
    for (const [name, values] of moves) tracks.push(positionTrack(name, times, values, tolerance));
    out.push(new AnimationClip(clip.name, clip.duration, tracks));
    reports.push({
      name: clip.name,
      durationS: Math.round(clip.duration * 1000) / 1000,
      knuckleErrorMm: Math.round(knuckleErrorMm * 1000) / 1000,
      forearmRollDeg: Math.round((roll * 180) / Math.PI),
      collapsed: [...collapsed],
    });
  }
  const { knuckle: _l, ...l } = mapper.hand('l');
  const { knuckle: _r, ...r } = mapper.hand('r');
  return { clips: out, hands: { l, r }, reports };
}
