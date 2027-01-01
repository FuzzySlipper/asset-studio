/**
 * Parahuman adapter for range-limited motion authoring.
 * Import from `@asset-studio/motion/parahuman` (keeps the main entry free of the Parahuman dependency).
 */
import { Matrix4, Quaternion, Skeleton, Vector3, type AnimationClip, type Bone } from 'three';
import { applyTwistAndHelperSolve, type HumanModel } from '@asset-studio/parahuman';
import { createControlRig, type ControlRig } from './authoring/control-rig.js';
import { BUILTIN_PARAHUMAN_SPECS, loadControlProfile } from './authoring/index.js';
import { runMotion } from './authoring/run.js';
import type { MotionSpec } from './authoring/spec.js';
import { loadGlbAsset, retargetClipBetweenSkeletons } from './pack-loader.js';
import { Utility } from './utilities.js';
import type { BoneRestTransform } from './retarget/interfaces/BoneRestTransform.js';

export const PARAHUMAN_CONTROL_PROFILE_ID = 'parahuman-mpfb-123-v1';

/** Exact bind-pose transforms for every bone of a Parahuman skeleton (independent of its current pose). */
export function parahumanRestTransforms(human: HumanModel): BoneRestTransform[] {
  const rig = human.skeleton.mpfbRig;
  return human.skeleton.skeleton.bones.map((b: Bone) => ({
    position: (rig?.restLocalPos.get(b.name) ?? b.position).clone(),
    quaternion: (rig?.restLocalQuat.get(b.name) ?? b.quaternion).clone(),
    scale: b.scale.clone(),
  }));
}

/** Joints that must share rest orientation before clips can be copied between two MPFB2 skeletons. */
const FIT_PROBE_BONES = ['pelvis', 'spine_03', 'upperarm_l', 'lowerarm_l', 'hand_l', 'upperarm_r', 'lowerarm_r', 'hand_r'];

/**
 * Rest transforms for `human` with its joints moved onto `target`'s rest joint positions, so motion can be
 * solved on the proportions of the character that will play it. Returns `null` unless `target` is an MPFB2
 * skeleton (any subset, e.g. `mpfb-57-fps`) with the same rest orientations. `target` must be in rest pose.
 */
export function fitParahumanRestToSkeleton(
  human: HumanModel,
  target: Skeleton,
  /** Joint positions are enough when the clip is transferred by rest-relative rotation, as first-person clips are. */
  options: { positionsOnly?: boolean } = {},
): BoneRestTransform[] | null {
  const targetByName = new Map(target.bones.map((b) => [b.name, b]));
  // GLTFLoader sanitizes dots in node names for track binding, and UE5 rigs use eye_l / eye_r.
  // Map all of them onto the MPFB eye bone names so the fitted eye anchor matches the target.
  for (const b of target.bones) {
    if (b.userData.name === 'eye.L' || b.name === 'eye_l') targetByName.set('eye.L', b);
    if (b.userData.name === 'eye.R' || b.name === 'eye_r') targetByName.set('eye.R', b);
  }
  target.bones[0]?.updateWorldMatrix(true, true);
  human.root.updateMatrixWorld(true);
  const bones = human.skeleton.skeleton.bones;
  const rest = parahumanRestTransforms(human);
  const index = new Map(bones.map((b, i) => [b, i]));
  const world = new Map<Bone, Matrix4>();
  const targetPos = new Vector3();
  const ownQuat = new Quaternion();
  const targetQuat = new Quaternion();
  const scratch = new Vector3();
  let probes = 0;
  let aligned = true;
  // The bone list is not in hierarchy order (spine_04 follows the clavicles), so place parents on demand.
  const place = (bone: Bone): Matrix4 => {
    const done = world.get(bone);
    if (done) return done;
    const i = index.get(bone)!;
    const parentBone = bone.parent as Bone | null;
    const parent = parentBone && index.has(parentBone) ? place(parentBone) : (parentBone?.matrixWorld ?? new Matrix4());
    const match = targetByName.get(bone.name);
    if (match) {
      match.matrixWorld.decompose(targetPos, targetQuat, scratch);
      rest[i].position.copy(targetPos).applyMatrix4(parent.clone().invert());
    }
    const m = parent.clone().multiply(new Matrix4().compose(rest[i].position, rest[i].quaternion, rest[i].scale));
    world.set(bone, m);
    if (match && FIT_PROBE_BONES.includes(bone.name)) {
      m.decompose(scratch, ownQuat, new Vector3());
      if (ownQuat.angleTo(targetQuat) > (1.5 * Math.PI) / 180) aligned = false;
      probes++;
    }
    return m;
  };
  for (const bone of bones) place(bone);
  // First-person arms have no spine_03.
  if (options.positionsOnly) return probes >= FIT_PROBE_BONES.length - 1 ? rest : null;
  return aligned && probes === FIT_PROBE_BONES.length ? rest : null;
}

/**
 * Control rig for a Parahuman: profile `parahuman-mpfb-123-v1`, hand curl clips and twist/helper solve wired in.
 * Pass `restTransforms` from `fitParahumanRestToSkeleton` to solve on another character's proportions.
 */
export function createParahumanControlRig(
  human: HumanModel,
  options: { restTransforms?: BoneRestTransform[] } = {},
): ControlRig {
  const live = human.skeleton.mpfbRig;
  if (!live) throw new Error('createParahumanControlRig: human has no MPFB rig');
  const ownRest = parahumanRestTransforms(human);
  const fitted = options.restTransforms;
  // The twist/helper solve places its bones from this human's own rest, so carry over the fitted offset.
  const solvedKinds = new Map(live.fitted.bones.map((b) => [b.name, b.kind]));
  const offsets = fitted
    ? human.skeleton.skeleton.bones.flatMap((bone, i) => {
        const kind = solvedKinds.get(bone.name);
        // The post-solve also resets the two breast sockets to their
        // source positions. Preserve their reference offsets as well.
        if (kind !== 'twist' && kind !== 'helper' && kind !== 'breast') return [];
        return [{ bone, offset: fitted[i].position.clone().sub(ownRest[i].position) }];
      })
    : [];
  return createControlRig(loadControlProfile(PARAHUMAN_CONTROL_PROFILE_ID), human.skeleton.skeleton, {
    restTransforms: fitted ?? ownRest,
    clips: {
      'hand.close.L': human.getHandCurlClip('L'),
      'hand.close.R': human.getHandCurlClip('R'),
      'hand.spread.L': human.getHandSpreadClip('L'),
      'hand.spread.R': human.getHandSpreadClip('R'),
      'hand.trigger.L': human.getHandTriggerClip('L'),
      'hand.trigger.R': human.getHandTriggerClip('R'),
      'hand.thumb.L': human.getThumbOpposeClip('L'),
      'hand.thumb.R': human.getThumbOpposeClip('R'),
    },
    postSolve: () => {
      applyTwistAndHelperSolve(live);
      if (!offsets.length) return;
      for (const { bone, offset } of offsets) bone.position.add(offset);
      human.root.updateMatrixWorld(true);
    },
    modelRoot: human.root,
  });
}

export interface BuiltinParahumanClip {
  spec: MotionSpec;
  clip: AnimationClip;
}

/**
 * Bake the canonical authored built-in clips (`Standing-Idle`, `Walk`, `Wave`, `Jump`)
 * directly onto a Parahuman's 123-bone MPFB2 skeleton via its range-limited control rig.
 * Restores the skeleton to its bind pose before returning.
 */
export function buildBuiltinParahumanClips(
  human: HumanModel,
  specs: readonly MotionSpec[] = BUILTIN_PARAHUMAN_SPECS,
): BuiltinParahumanClip[] {
  const rig = createParahumanControlRig(human);
  const out: BuiltinParahumanClip[] = [];
  try {
    for (const spec of specs) {
      const { clip } = runMotion(spec, rig, { bake: true, diagnostics: false });
      if (clip && clip.tracks.length > 0) {
        out.push({ spec: structuredClone(spec), clip });
      }
    }
  } finally {
    rig.reset();
  }
  return out;
}

export interface LoadedParahumanClip {
  clip: AnimationClip;
  sourceClipName: string;
  availableClips: string[];
  retargeted: boolean;
  mappingSummary: string;
}

/**
 * Load an animated GLB (URL or ArrayBuffer) and return a clip playable directly on `human`.
 * Native MPFB2 clips pass through untouched; Mixamo / Viggle / UAL / CC0 / humanoid rigs are
 * automatically retargeted onto the Parahuman skeleton.
 */
export async function loadClipForParahuman(
  source: string | ArrayBuffer,
  human: HumanModel,
  options: { clipName?: string; fps?: number } = {},
): Promise<LoadedParahumanClip> {
  const asset = await loadGlbAsset(source);
  if (!asset.animations.length) {
    throw new Error('GLB contains no animation clips');
  }
  const availableClips = asset.animations.map((a) => a.name || '(unnamed)');
  let selected = asset.animations[0];
  if (options.clipName) {
    const want = options.clipName.trim().toLowerCase();
    const exact = asset.animations.find((a) => a.name.toLowerCase() === want);
    const partial = asset.animations.find((a) => a.name.toLowerCase().includes(want));
    if (!exact && !partial) {
      throw new Error(`clip "${options.clipName}" not found (available: ${availableClips.join(', ')})`);
    }
    selected = (exact ?? partial)!;
  }

  let srcSkel = asset.skeletons[0];
  if (!srcSkel) {
    const bones = Utility.bone_list_from_hierarchy(asset.scene);
    if (bones.length) {
      srcSkel = new Skeleton(bones);
    }
  }

  // Detect genuine native MPFB2 tracks: matching bone names AND matching rest orientations.
  // (UE5/Viggle MetaHuman rigs share names like pelvis/upperarm_l/thigh_l with MPFB2 but have
  // completely different bone axes and MUST go through swing-twist retargeting!)
  const trackBones = new Set(selected.tracks.map((t) => t.name.split('.')[0]));
  const mpfbTargetNames = new Set(human.skeleton.skeleton.bones.map((b) => b.name));
  const probeNames = ['pelvis', 'spine_01', 'upperarm_l', 'upperarm_r', 'thigh_l', 'thigh_r'];
  const nativeHits = probeNames.filter((n) => trackBones.has(n) && mpfbTargetNames.has(n)).length;

  let isNativeMpfb = false;
  if (nativeHits >= 2) {
    if (!srcSkel) {
      isNativeMpfb = true;
    } else if (srcSkel.bones.length <= 160) {
      asset.scene.updateMatrixWorld(true);
      human.root.updateMatrixWorld(true);
      const srcByName = new Map(srcSkel.bones.map((b) => [b.name, b]));
      const dstByName = new Map(human.skeleton.skeleton.bones.map((b) => [b.name, b]));
      const qa = new Quaternion();
      const qb = new Quaternion();
      let checked = 0;
      let matched = 0;
      for (const n of probeNames) {
        const sb = srcByName.get(n);
        const db = dstByName.get(n);
        if (!sb || !db) continue;
        checked++;
        sb.getWorldQuaternion(qa);
        db.getWorldQuaternion(qb);
        if (Math.abs(qa.dot(qb)) > 0.985) matched++; // within ~10 deg
      }
      isNativeMpfb = checked >= 3 && matched === checked;
    }
  }

  if (isNativeMpfb) {
    return {
      clip: selected.clone(),
      sourceClipName: selected.name || '(unnamed)',
      availableClips,
      retargeted: false,
      mappingSummary: 'native MPFB2',
    };
  }

  if (!srcSkel) {
    throw new Error('Source GLB has no skeleton/bones to retarget from');
  }
  const res = retargetClipBetweenSkeletons(
    selected,
    asset.scene,
    srcSkel,
    human.root,
    human.skeleton.skeleton,
    {
      fps: options.fps ?? 30,
      clipName: selected.name || 'Retargeted',
      targetRestTransforms: parahumanRestTransforms(human),
    },
  );
  return {
    clip: res.clip,
    sourceClipName: selected.name || '(unnamed)',
    availableClips,
    retargeted: true,
    mappingSummary: `${res.mappingType} (${res.boneMapping.size} bones${res.usedSwingTwist ? ', swing-twist' : ''})`,
  };
}
