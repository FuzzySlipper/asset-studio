/**
 * Clips for the first-person rig (`fp-view-68`, `docs/motion/FIRST_PERSON_RIG_CONTRACT.md`).
 *
 * The rig is rooted at the eye, so a clip stores what the camera sees: the chest joint, the weapon and
 * the camera move in view space, and the arms keep the joint rotations of `ue5-core-82`.
 */
import { AnimationClip, AnimationMixer, type Bone, Matrix4, type Object3D, Quaternion, QuaternionKeyframeTrack, type Skeleton, Vector3, VectorKeyframeTrack } from 'three';
import firstPersonRigContractJson from '../authoring/first-person-rig-contract.json' with { type: 'json' };
import humanoidRigContractJson from '../authoring/humanoid-rig-contract.json' with { type: 'json' };
import { type FpsCameraConfig, fpsCameraBasis, palmFrameFromJoints } from '../authoring/fps.js';
import type { Side } from '../authoring/types.js';
import type { SocketLocalTransform, WeaponAimFrame, WeaponMetadataSpec, WeaponRigSpec } from '../authoring/weapon-rig.js';
import { solveUe5TwistBones } from './ue5-rig.js';

export const FIRST_PERSON_RIG_CONTRACT = firstPersonRigContractJson;
export const FP_VIEW_68_JOINT_NAMES: readonly string[] = firstPersonRigContractJson.joints.map((j) => j.name);

const SIDES = ['l', 'r'] as const;
const BODY_JOINTS = firstPersonRigContractJson.joints.filter((j) => j.kind === 'core').map((j) => j.name);

/** Joints to read when the source has no joint of the same name (GNM and MPFB bodies stop at `spine_04`). */
const SOURCE_FALLBACK: Record<string, string> = { spine_05: 'spine_04' };

/** Rigid pose of the view in the source character's space: origin at the eye, +Z where the camera looks. */
export function firstPersonViewMatrix(eye: Vector3, camera: FpsCameraConfig): Matrix4 {
  const { forward, up, right } = fpsCameraBasis(camera);
  return new Matrix4().makeBasis(right.clone().negate(), up, forward).setPosition(eye);
}

/**
 * Where the weapon joint sits on a weapon, in weapon-local space: origin at the primary grip,
 * +Z along the aim axis, +Y towards the weapon's top.
 */
export function weaponJointFrame(
  aim: WeaponAimFrame,
  parts?: WeaponRigSpec['parts'] | WeaponMetadataSpec['parts'],
): { position: Vector3; quaternion: Quaternion } {
  const z = new Vector3(...aim.axis).normalize();
  const y = new Vector3(...aim.up);
  if (y.clone().cross(z).lengthSq() < 1e-8) y.set(0, Math.abs(z.y) > 0.9 ? 0 : 1, Math.abs(z.y) > 0.9 ? 1 : 0);
  y.addScaledVector(z, -y.dot(z)).normalize();
  const x = new Vector3().crossVectors(y, z);
  return {
    position: new Vector3(...(parts?.primaryGrip?.point ?? aim.origin)),
    quaternion: new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(x, y, z)),
  };
}

/** Transform that hangs a weapon model on its weapon joint: the inverse of {@link weaponJointFrame}. */
export function weaponMountTransform(
  aim: WeaponAimFrame,
  parts?: WeaponRigSpec['parts'] | WeaponMetadataSpec['parts'],
  scale = 1,
): { position: [number, number, number]; quaternion: [number, number, number, number]; scale: number } {
  const frame = weaponJointFrame(aim, parts);
  const q = frame.quaternion.clone().invert();
  const p = frame.position.multiplyScalar(-scale).applyQuaternion(q);
  return { position: [p.x, p.y, p.z], quaternion: [q.x, q.y, q.z, q.w], scale };
}

const ue5RestQuat = new Map(humanoidRigContractJson.joints.map((j) => [j.name, new Quaternion().setFromRotationMatrix(new Matrix4().fromArray(j.world))]));
const ue5Parent = new Map(humanoidRigContractJson.joints.map((j) => [j.name, j.parent]));

/** Bind-pose rotation of a joint, whatever pose the skeleton is in now. */
function bindQuat(skeleton: Skeleton, name: string): Quaternion | undefined {
  const i = skeleton.bones.findIndex((b) => b.name === name);
  return i < 0 ? undefined : new Quaternion().setFromRotationMatrix(skeleton.boneInverses[i].clone().invert()).normalize();
}

/** True when this skeleton's hand has UE5 joint axes. */
export function hasUe5HandAxes(skeleton: Skeleton, side: Side): boolean {
  const name = side === 'L' ? 'hand_l' : 'hand_r';
  const hand = bindQuat(skeleton, name);
  return !!hand && hand.angleTo(ue5RestQuat.get(name)!) < 3 * (Math.PI / 180);
}

/**
 * Re-express a grip solved on a UE5 hand (`handAxes: 'ue5'`) for the hand of `skeleton`, which may use other
 * joint axes. Anything else comes back unchanged.
 */
export function gripForHandAxes<
  T extends { side: Side; handAxes?: 'ue5'; socket: SocketLocalTransform; fingerQuaternions?: Record<string, [number, number, number, number]> },
>(grip: T, skeleton: Skeleton): T {
  if (grip.handAxes !== 'ue5') return grip;
  const bones = new Map(skeleton.bones.map((b) => [b.name, b]));
  const handName = grip.side === 'L' ? 'hand_l' : 'hand_r';
  const hand = bones.get(handName);
  if (!hand) return grip;
  /** From this joint's UE5 axes to the skeleton's own. */
  const turn = (name: string) => ue5RestQuat.get(name)!.clone().invert().multiply(bindQuat(skeleton, name)!);
  const tuple = (q: Quaternion): [number, number, number, number] => [q.x, q.y, q.z, q.w];

  const toHand = turn(handName).invert();
  const position = new Vector3(...grip.socket.position).applyQuaternion(toHand);
  const quaternion = toHand.clone().multiply(new Quaternion(...grip.socket.quaternion)).normalize();
  const fingers = grip.fingerQuaternions;
  /** UE5 joint rotation as seen from the hand; joints the grip leaves out (the palm bones) are at rest. */
  const fromHand = (name: string): Quaternion => {
    if (name === handName) return new Quaternion();
    const parent = ue5Parent.get(name)!;
    const local = fingers?.[name] ? new Quaternion(...fingers[name]) : ue5RestQuat.get(parent)!.clone().invert().multiply(ue5RestQuat.get(name)!);
    return fromHand(parent).multiply(local);
  };
  const converted = Object.entries(fingers ?? {}).flatMap(([name, q]): Array<[string, [number, number, number, number]]> => {
    const bone = bones.get(name);
    const parent = bone?.parent?.name ?? '';
    if (!bone || !ue5RestQuat.has(name) || !ue5RestQuat.has(parent)) return bone ? [[name, q]] : [];
    const local = turn(parent).invert().multiply(fromHand(parent).invert()).multiply(fromHand(name)).multiply(turn(name));
    return [[name, tuple(local.normalize())]];
  });
  const out: T = {
    ...grip,
    socket: { ...grip.socket, position: [position.x, position.y, position.z], quaternion: tuple(quaternion) },
    ...(fingers ? { fingerQuaternions: Object.fromEntries(converted) } : {}),
  };
  delete out.handAxes;
  return out;
}

export interface FirstPersonClipOptions {
  fps?: number;
  /** View pose in source space, from {@link firstPersonViewMatrix}. */
  view: Matrix4;
  /** The held weapon. Without one, each weapon joint rides in its own palm. */
  weapon?: {
    side: Side;
    /** Weapon pose in the source hand's local space. */
    socket: SocketLocalTransform;
    aim: WeaponAimFrame;
    parts?: WeaponRigSpec['parts'] | WeaponMetadataSpec['parts'];
  };
}

/**
 * Turn a clip that plays on a full character into a first-person clip.
 *
 * `targetSkeleton` is the `fp-view-68` rig fitted to the same character (`convertCharacterSceneToUe5Core82`
 * with that profile). Hands then land where the source put them, because the joint positions are equal and
 * the chest joint is placed from the clavicles. Both skeletons must be in their rest pose, and are left in it.
 */
export function bakeFirstPersonClip(
  sourceRoot: Object3D,
  sourceSkeleton: Skeleton,
  clip: AnimationClip,
  targetRoot: Object3D,
  targetSkeleton: Skeleton,
  options: FirstPersonClipOptions,
): AnimationClip {
  const fps = options.fps && options.fps > 0 ? options.fps : 30;
  const src = new Map(sourceSkeleton.bones.map((b) => [b.name, b]));
  const dst = new Map(targetSkeleton.bones.map((b) => [b.name, b]));
  const missing = FP_VIEW_68_JOINT_NAMES.filter((n) => !dst.has(n));
  if (missing.length) throw new Error(`bakeFirstPersonClip: target is not an fp-view-68 rig (no ${missing.join(', ')})`);

  sourceRoot.updateMatrixWorld(true);
  targetRoot.updateMatrixWorld(true);
  const toView = options.view.clone().invert();
  const viewQuatInv = new Quaternion().setFromRotationMatrix(toView);
  const worldPos = (b: Object3D) => b.getWorldPosition(new Vector3());
  const worldQuat = (b: Object3D) => b.getWorldQuaternion(new Quaternion()).normalize();

  // Rest pose of both rigs. Source deltas are taken in source space, then turned into the view.
  const links = BODY_JOINTS.flatMap((name) => {
    const s = src.get(name) ?? src.get(SOURCE_FALLBACK[name] ?? '');
    const d = dst.get(name)!;
    return s ? [{ name, s, d, sRestInv: worldQuat(s).invert(), dRest: worldQuat(d) }] : [];
  });
  const linked = new Set(links.map((l) => l.name));
  const lost = ['spine_05', ...SIDES.flatMap((s) => [`clavicle_${s}`, `upperarm_${s}`, `lowerarm_${s}`, `hand_${s}`])].filter((n) => !linked.has(n));
  if (lost.length) throw new Error(`bakeFirstPersonClip: source has no ${lost.join(', ')}`);
  const restLocal = new Map(targetSkeleton.bones.map((b) => [b.name, { p: b.position.clone(), q: b.quaternion.clone() }]));
  const restQuats = new Map([...restLocal].map(([n, t]) => [n, t.q]));

  // The weapon joint as seen from each hand.
  const inHand = new Map<'l' | 'r', Matrix4>();
  for (const s of SIDES) {
    const hand = src.get(`hand_${s}`)!;
    const side: Side = s === 'l' ? 'L' : 'R';
    if (options.weapon?.side === side) {
      const { socket, aim, parts } = options.weapon;
      const scale = typeof socket.scale === 'number' ? new Vector3().setScalar(socket.scale) : new Vector3(...(socket.scale ?? [1, 1, 1]));
      const frame = weaponJointFrame(aim, parts);
      const sq = new Quaternion(...socket.quaternion).normalize();
      const p = frame.position.multiply(scale).applyQuaternion(sq).add(new Vector3(...socket.position));
      inHand.set(s, new Matrix4().compose(p, sq.multiply(frame.quaternion), new Vector3(1, 1, 1)));
    } else {
      const joints = (['hand', 'index_01', 'middle_01', 'pinky_01'] as const).map((j) => [j, src.get(`${j}_${s}`) ?? hand] as const);
      const at = new Map(joints.map(([j, b]) => [j, worldPos(b)]));
      const palm = palmFrameFromJoints((j) => at.get(j)!, side);
      const handRest = new Matrix4().compose(worldPos(hand), worldQuat(hand), new Vector3(1, 1, 1));
      inHand.set(s, handRest.invert().multiply(new Matrix4().compose(palm.position, palm.quaternion, new Vector3(1, 1, 1))));
    }
  }

  const sourceRest = sourceSkeleton.bones.map((b) => ({ b, p: b.position.clone(), q: b.quaternion.clone(), s: b.scale.clone() }));
  const frames = clip.duration > 1e-4 ? Math.max(2, Math.round(clip.duration * fps) + 1) : 1;
  const baseTimes = Array.from({ length: frames }, (_, i) => (frames > 1 ? (clip.duration * i) / (frames - 1) : 0));

  // Retargeted clips (`retargetFirstPersonArms`) slide the limbs on their sockets; authored ones do not.
  const slid = links.filter((l) => /^(upperarm|thigh)_[lr]$/.test(l.name) && clip.tracks.some((t) => t.name === `${l.s.name}.position`));
  const posKeyNames = [...firstPersonRigContractJson.keyedTranslations, ...slid.map((l) => l.name)];

  const mixer = new AnimationMixer(sourceRoot);
  const action = mixer.clipAction(clip);
  action.play();

  interface SampledFpFrame {
    time: number;
    rot: Map<string, Quaternion>;
    pos: Map<string, Vector3>;
    weaponPos: { l: Vector3; r: Vector3 };
  }

  const parentQuat = new Quaternion();
  const q = new Quaternion();
  const evaluateFrame = (time: number, twistAngles: Map<string, number>): SampledFpFrame => {
    action.time = time;
    mixer.update(0);
    sourceRoot.updateMatrixWorld(true);
    for (const [name, t] of restLocal) {
      const b = dst.get(name)!;
      b.position.copy(t.p);
      b.quaternion.copy(t.q);
    }

    // Parents come before children in the contract, so each parent's world rotation is already set.
    const posed = new Map<string, Quaternion>();
    const worldOf = (b: Bone): Quaternion => {
      const hit = posed.get(b.name);
      if (hit) return hit;
      const parent = b.parent && dst.get(b.parent.name) === b.parent ? worldOf(b.parent as Bone) : new Quaternion();
      const w = parent.clone().multiply(b.quaternion);
      posed.set(b.name, w);
      return w;
    };
    for (const l of links) {
      const w = worldQuat(l.s).multiply(q.copy(l.sRestInv)).multiply(l.dRest);
      w.premultiply(viewQuatInv).normalize();
      parentQuat.copy(worldOf(l.d.parent as Bone)).invert();
      l.d.quaternion.copy(parentQuat.multiply(w)).normalize();
      posed.set(l.name, w);
    }

    // Seat the chest so the clavicles sit where the source has them.
    const chest = dst.get('spine_05')!;
    chest.position.set(0, 0, 0);
    for (const s of SIDES) {
      const offset = restLocal.get(`clavicle_${s}`)!.p.clone().applyQuaternion(chest.quaternion);
      chest.position.addScaledVector(worldPos(src.get(`clavicle_${s}`)!).applyMatrix4(toView).sub(offset), 0.5);
    }
    const pelvis = src.get('pelvis');
    if (pelvis) dst.get('pelvis')!.position.copy(worldPos(pelvis).applyMatrix4(toView));

    for (const l of slid) {
      // Parent position and turn in the view: the thigh hangs from the pelvis, the upper arm from a clavicle.
      const parent = l.d.parent as Bone;
      const at = parent.position.clone();
      if (parent.name.startsWith('clavicle_')) at.applyQuaternion(chest.quaternion).add(chest.position);
      l.d.position.copy(worldPos(l.s).applyMatrix4(toView).sub(at).applyQuaternion(worldOf(parent).clone().invert()));
    }

    for (const s of SIDES) {
      const hand = src.get(`hand_${s}`)!;
      const m = new Matrix4().compose(worldPos(hand), worldQuat(hand), new Vector3(1, 1, 1)).multiply(inHand.get(s)!).premultiply(toView);
      const joint = dst.get(`weapon_${s}`)!;
      m.decompose(joint.position, joint.quaternion, new Vector3());
    }
    solveUe5TwistBones(dst, restQuats, twistAngles);

    const rot = new Map<string, Quaternion>();
    for (const b of targetSkeleton.bones) rot.set(b.name, b.quaternion.clone());
    const pos = new Map<string, Vector3>();
    for (const name of posKeyNames) pos.set(name, dst.get(name)!.position.clone());
    return {
      time,
      rot,
      pos,
      weaponPos: {
        l: dst.get('weapon_l')!.position.clone(),
        r: dst.get('weapon_r')!.position.clone(),
      },
    };
  };

  // Start with uniform samples at `fps`, then adaptively subdivide intervals where fast wrist/arm
  // rotation causes linear interpolation of root-parented `weapon_*` to sag off the FK hand arc
  // by more than 1.5 mm (prevents chord-sagitta drift on fast melee snaps without bloating slow clips).
  const MAX_SAGITTA_M = 0.001;
  const MAX_SUBDIV_DEPTH = 4;
  const baseTwist = new Map<string, number>();
  const baseSamples = baseTimes.map((t) => evaluateFrame(t, baseTwist));
  const finalTimes: number[] = [];
  const collectSubdivided = (a: SampledFpFrame, b: SampledFpFrame, depth: number) => {
    if (depth < MAX_SUBDIV_DEPTH && b.time - a.time > 1e-4) {
      const tMid = (a.time + b.time) * 0.5;
      const mid = evaluateFrame(tMid, new Map());
      const errL = mid.weaponPos.l.distanceTo(a.weaponPos.l.clone().lerp(b.weaponPos.l, 0.5));
      const errR = mid.weaponPos.r.distanceTo(a.weaponPos.r.clone().lerp(b.weaponPos.r, 0.5));
      if (Math.max(errL, errR) > MAX_SAGITTA_M) {
        collectSubdivided(a, mid, depth + 1);
        collectSubdivided(mid, b, depth + 1);
        return;
      }
    }
    finalTimes.push(b.time);
  };
  if (baseSamples.length > 0) {
    finalTimes.push(baseSamples[0].time);
    for (let i = 0; i + 1 < baseSamples.length; i++) {
      collectSubdivided(baseSamples[i], baseSamples[i + 1], 0);
    }
  }

  // Re-evaluate in strictly monotonic time order so twist unwrapping stays continuous across 180 deg.
  const rotations = new Map<string, number[]>(targetSkeleton.bones.map((b) => [b.name, []]));
  const positions = new Map<string, number[]>(posKeyNames.map((n) => [n, []]));
  const orderedTwist = new Map<string, number>();
  const orderedFrames =
    finalTimes.length === baseSamples.length ? baseSamples : finalTimes.map((t) => evaluateFrame(t, orderedTwist));
  for (const frame of orderedFrames) {
    for (const b of targetSkeleton.bones) {
      const out = rotations.get(b.name)!;
      const n = out.length;
      const k = frame.rot.get(b.name)!;
      const sign = n && out[n - 4] * k.x + out[n - 3] * k.y + out[n - 2] * k.z + out[n - 1] * k.w < 0 ? -1 : 1;
      out.push(sign * k.x, sign * k.y, sign * k.z, sign * k.w);
    }
    for (const name of posKeyNames) positions.get(name)!.push(...frame.pos.get(name)!.toArray());
  }
  const times = finalTimes;

  action.stop();
  mixer.uncacheRoot(sourceRoot);
  for (const r of sourceRest) {
    r.b.position.copy(r.p);
    r.b.quaternion.copy(r.q);
    r.b.scale.copy(r.s);
  }
  for (const [name, t] of restLocal) {
    dst.get(name)!.position.copy(t.p);
    dst.get(name)!.quaternion.copy(t.q);
  }
  sourceRoot.updateMatrixWorld(true);
  targetRoot.updateMatrixWorld(true);

  const tracks = FP_VIEW_68_JOINT_NAMES.filter((n) => n !== 'root').flatMap((name) => [
    ...(positions.has(name) ? [new VectorKeyframeTrack(`${name}.position`, times, positions.get(name)!)] : []),
    new QuaternionKeyframeTrack(`${name}.quaternion`, times, rotations.get(name)!),
  ]);
  return new AnimationClip(clip.name, clip.duration, tracks);
}
