import {
  AnimationClip,
  QuaternionKeyframeTrack,
  Quaternion,
  Vector3,
  VectorKeyframeTrack,
  type Bone,
  type KeyframeTrack,
  type Object3D,
  type Skeleton,
} from 'three';

/** How far apart two rest orientations of one bone may lie before local rotations can't be copied, in radians. */
const SAME_REST = (0.5 * Math.PI) / 180;

/**
 * Carries a clip over between two skeletons with the same bone names whose bones lie differently at rest.
 *
 * Local rotations only mean the same on both when their rest orientations match. A spec bakes on the studio's own
 * Parahuman, whose pelvis axis lies 16 degrees off a fitted character's, so copied rotations tip the whole body over.
 * The two also stand differently at rest, thighs a little ahead or back and elbows more or less bent. So limbs and fingers
 * point where they point in the clip. Pelvis, spine, head and feet keep their world rotation relative to rest: where their
 * joints lie inside a body says nothing about how it holds itself. The pelvis keeps its way from its rest position, scaled
 * by how high it is on each.
 * Returns the clip itself when the rests match already.
 * Both skeletons have to be in their rest pose, and are left in it.
 */
export function rebaseClipOntoRest(clip: AnimationClip, source: Skeleton, target: Skeleton, fps = 30): AnimationClip {
  const from = restOf(source);
  const to = restOf(target);
  const shared = [...to.keys()].filter((name) => from.has(name));
  // How each bone of the target would lie in the source's rest pose.
  const asSource = new Map(shared.map((name) => [name, swingToSource(name, from, to).multiply(to.get(name)!.world)]));
  if (shared.every((name) => from.get(name)!.world.angleTo(to.get(name)!.world) <= SAME_REST)) return clip;

  const rotations = new Map<string, Sampler>();
  let pelvisAt: Sampler | null = null;
  const kept: KeyframeTrack[] = [];
  for (const track of clip.tracks) {
    const dot = track.name.lastIndexOf('.');
    const bone = track.name.slice(0, dot);
    const property = track.name.slice(dot + 1);
    if (property === 'quaternion' && from.has(bone) && to.has(bone)) rotations.set(bone, samplerOf(track));
    else if (property === 'position' && bone === 'pelvis' && from.has(bone) && to.has(bone)) pelvisAt = samplerOf(track);
    else kept.push(track);
  }

  // Whatever hangs from a bone that turns has to be worked out as well, or it would turn along by the wrong rest.
  const moved = shared.filter((name) => {
    for (let b: Bone | null = to.get(name)!.bone; b; b = parentBone(b)) if (rotations.has(b.name)) return true;
    return !from.get(name)!.local.equals(to.get(name)!.local);
  });
  const frames = Math.max(2, Math.round(clip.duration * fps) + 1);
  const times = Array.from({ length: frames }, (_, f) => (f / (frames - 1)) * clip.duration);
  const turned = new Map(moved.map((name) => [name, [] as number[]]));
  const places: number[] = [];

  for (const t of times) {
    const sourceWorld = new Map<string, Quaternion>();
    const targetWorld = new Map<string, Quaternion>();
    const inSource = (rest: Rest): Quaternion => {
      const done = sourceWorld.get(rest.bone.name);
      if (done) return done;
      const local = rotations.has(rest.bone.name) ? new Quaternion().fromArray(rotations.get(rest.bone.name)!(t)).normalize() : rest.local;
      const world = aboveOf(rest, from, inSource).multiply(local);
      sourceWorld.set(rest.bone.name, world);
      return world;
    };
    const inTarget = (rest: Rest): Quaternion => {
      const done = targetWorld.get(rest.bone.name);
      if (done) return done;
      const its = from.get(rest.bone.name);
      const world = its
        ? inSource(its).clone().multiply(its.world.clone().invert()).multiply(asSource.get(rest.bone.name)!)
        : aboveOf(rest, to, inTarget).multiply(rest.local);
      targetWorld.set(rest.bone.name, world);
      return world;
    };
    for (const name of moved) {
      const rest = to.get(name)!;
      const local = aboveOf(rest, to, inTarget).invert().multiply(inTarget(rest)).normalize();
      const values = turned.get(name)!;
      const n = values.length;
      if (n && local.x * values[n - 4] + local.y * values[n - 3] + local.z * values[n - 2] + local.w * values[n - 1] < 0) {
        local.set(-local.x, -local.y, -local.z, -local.w);
      }
      values.push(local.x, local.y, local.z, local.w);
    }
    if (pelvisAt) {
      const its = from.get('pelvis')!;
      const rest = to.get('pelvis')!;
      const scale = its.at.y > 0.01 ? rest.at.y / its.at.y : 1;
      const goes = placeUnder(its, aboveOf(its, from, inSource), new Vector3().fromArray(pelvisAt(t))).sub(its.at).multiplyScalar(scale);
      const place = rest.at.clone().add(goes).sub(rest.parentAt).applyQuaternion(aboveOf(rest, to, inTarget).invert()).divide(rest.parentScale);
      places.push(place.x, place.y, place.z);
    }
  }

  const tracks: KeyframeTrack[] = [...turned].map(([name, values]) => new QuaternionKeyframeTrack(`${name}.quaternion`, times, values));
  if (pelvisAt) tracks.push(new VectorKeyframeTrack('pelvis.position', times, places));
  return new AnimationClip(clip.name, clip.duration, [...tracks, ...kept]);
}

type Sampler = (t: number) => ArrayLike<number> & number[];

interface Rest {
  bone: Bone;
  local: Quaternion;
  world: Quaternion;
  at: Vector3;
  parentAt: Vector3;
  parentWorld: Quaternion;
  parentScale: Vector3;
}

/** The joint a bone points to, or null for one that keeps its turn from rest: pelvis, spine, head and feet. */
function pointsTo(name: string): [string, string] | null {
  const [, limb, side] = /^(thigh|calf|upperarm|lowerarm)(?:_twist_\d+)?(_[lr])$/.exec(name) ?? [];
  if (limb) return [limb + side, { thigh: 'calf', calf: 'foot', upperarm: 'lowerarm', lowerarm: 'hand' }[limb]! + side];
  const [, of] = /^(?:clavicle|hand)(_[lr])$/.exec(name) ?? [];
  if (of) return [name, (name.startsWith('hand') ? 'middle_01' : 'upperarm') + of];
  const [, finger, joint, hand] = /^(thumb|index|middle|ring|pinky)_0([123])(_[lr])$/.exec(name) ?? [];
  return finger ? [`${finger}_0${Math.min(2, Number(joint))}${hand}`, `${finger}_0${Math.min(3, Number(joint) + 1)}${hand}`] : null;
}

function swingToSource(name: string, from: Map<string, Rest>, to: Map<string, Rest>): Quaternion {
  const joints = pointsTo(name);
  const [a, b, c, d] = joints ? [from.get(joints[0]), from.get(joints[1]), to.get(joints[0]), to.get(joints[1])] : [];
  if (!a || !b || !c || !d) return new Quaternion();
  const was = d.at.clone().sub(c.at);
  const is = b.at.clone().sub(a.at);
  return was.lengthSq() < 1e-8 || is.lengthSq() < 1e-8 ? new Quaternion() : new Quaternion().setFromUnitVectors(was.normalize(), is.normalize());
}

function samplerOf(track: KeyframeTrack): Sampler {
  const interpolant = (track as unknown as { createInterpolant: () => { evaluate: (t: number) => ArrayLike<number> } }).createInterpolant();
  return (t) => Array.from(interpolant.evaluate(t));
}

function parentBone(bone: Bone): Bone | null {
  return (bone.parent as Object3D & { isBone?: boolean })?.isBone ? (bone.parent as Bone) : null;
}

function restOf(skeleton: Skeleton): Map<string, Rest> {
  skeleton.bones[0]?.updateWorldMatrix(true, true);
  const all = new Map<string, Rest>();
  for (const bone of skeleton.bones) {
    const above = bone.parent;
    all.set(bone.name, {
      bone,
      local: bone.quaternion.clone().normalize(),
      world: bone.getWorldQuaternion(new Quaternion()).normalize(),
      at: bone.getWorldPosition(new Vector3()),
      parentAt: above ? above.getWorldPosition(new Vector3()) : new Vector3(),
      parentWorld: above ? above.getWorldQuaternion(new Quaternion()).normalize() : new Quaternion(),
      parentScale: above ? above.getWorldScale(new Vector3()) : new Vector3(1, 1, 1),
    });
  }
  return all;
}

/** How whatever a bone hangs from is turned in the world now. */
function aboveOf(rest: Rest, all: Map<string, Rest>, worldOf: (rest: Rest) => Quaternion): Quaternion {
  const above = parentBone(rest.bone);
  const its = above ? all.get(above.name) : undefined;
  return (its ? worldOf(its) : rest.parentWorld).clone();
}

function placeUnder(rest: Rest, above: Quaternion, local: Vector3): Vector3 {
  return local.multiply(rest.parentScale).applyQuaternion(above).add(rest.parentAt);
}
