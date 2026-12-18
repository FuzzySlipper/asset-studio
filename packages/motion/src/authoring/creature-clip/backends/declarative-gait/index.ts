/**
 * Declarative Family-Gait Backend (`declarative-gait`).
 *
 * Ports the clean per-family gait & pose generator model from `rusty-wandering`
 * (`gait.py`, `families.py`, `build_creature.py`) and `rusty-dagger` (`horse.py`) onto
 * `#11905` `creature-v1` canonical slots across all 7 creature families (`quad-v1`, `avian-v1`,
 * `flyer-v1`, `serpent-v1`, `arachnid-v1`, `tripod-v1`, `polypod-v1`), zero Blender in the loop.
 */
import {
  AnimationClip,
  Bone,
  Quaternion,
  QuaternionKeyframeTrack,
  Skeleton,
  Vector3,
  VectorKeyframeTrack,
  type Object3D,
} from 'three';
import {
  resolveRigProfile,
  type CreatureFamilyId,
  type FootStyleId,
  type ResolvedLegIk,
} from '../../../rig-registry.js';
import { registerCreatureClipGenerator } from '../../registry.js';
import {
  buildConformantCreatureRig,
  buildParacritterManifest,
  ensureClipQuatContinuity,
  inferCreatureFootStyle,
  measureCreatureSupportMetrics,
  solveContractTwoBoneLegIk,
} from '../../support.js';
import type {
  CreatureBakedClipInfo,
  CreatureClipBakeResult,
  CreatureClipEntrySpec,
  CreatureClipGenerator,
  CreatureClipSpec,
  CreatureClipValidation,
  CreatureGaitParams,
  CreatureGenerateOptions,
  CreatureGeneratorDescriptor,
  CreatureLiftSpec,
  CreaturePostureMode,
  CreatureRigTarget,
} from '../../types.js';
import { DEG, riseHoldFall, sampleFoot, slideFreeSpeed, smoothstep, TAU, wave } from './gait.js';
import {
  DECLARATIVE_SPECIES_PRESETS,
  getDeclarativePreset,
  type DeclarativeSpeciesPreset,
} from './presets.js';

const ALL_CREATURE_FAMILIES: readonly CreatureFamilyId[] = [
  'quad-v1',
  'avian-v1',
  'flyer-v1',
  'serpent-v1',
  'arachnid-v1',
  'tripod-v1',
  'polypod-v1',
];

const SUPPORTED_ACTIONS: readonly string[] = [
  'rest',
  'idle',
  'walk',
  'trot',
  'canter',
  'gallop',
  'run',
  'stalk',
  'graze',
  'eat',
  'peck',
  'sit',
  'lie',
  'sleep',
  'alert',
  'threat',
  'attack',
  'bite',
  'kick',
  'rear',
  'hurt',
  'die',
  'slither',
  'swim',
  'hang',
  'drop',
  'strike',
  'hover',
  'flap',
  'glide',
];

const GAIT_KINDS = new Set(['walk', 'trot', 'canter', 'gallop', 'run', 'stalk']);

const X_AXIS = new Vector3(1, 0, 0);
const Y_AXIS = new Vector3(0, 1, 0);
const Z_AXIS = new Vector3(0, 0, 1);

/** Normalize `rusty-wandering` leg phase keys (`fore.L`, `hind.R`, `hind.C`, `mid.L`, etc.) to `#11905` contract leg ids. */
function normalizePhaseMap(raw?: Record<string, number>): Record<string, number> {
  if (!raw) return {};
  const alias: Record<string, string> = {
    'fore.L': 'fl',
    'fore.R': 'fr',
    'hind.L': 'hl',
    'hind.R': 'hr',
    'hind.C': 'hc',
    'front.L': 'fl',
    'front.R': 'fr',
    lf: 'fl',
    rf: 'fr',
    lh: 'hl',
    rh: 'hr',
    'fore_l': 'fl',
    'fore_r': 'fr',
    'hind_l': 'hl',
    'hind_r': 'hr',
    'hind_c': 'hc',
    'mid.L': 'leg_02_l',
    'mid.R': 'leg_02_r',
  };
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw)) {
    const mapped = alias[k] ?? k.toLowerCase();
    out[mapped] = v;
  }
  return out;
}

function defaultPhaseForLeg(ik: ResolvedLegIk, index: number, total: number, kind: string): number {
  if (total === 2) return ik.side === 'l' ? 0.0 : 0.5;
  if (total === 3) {
    if (ik.legId === 'fl') return 0.0;
    if (ik.legId === 'fr') return 1 / 3;
    return 2 / 3;
  }
  if (ik.kind === 'radial') {
    const pairIdx = parseInt(ik.legId.match(/(\d{2})/)?.[1] ?? String(index + 1), 10) - 1;
    const isLeft = ik.side === 'l';
    return (pairIdx % 2 === 0) === isLeft ? 0.0 : 0.5;
  }
  if (kind === 'trot') {
    if (ik.legId === 'hl') return 0.0;
    if (ik.legId === 'fr') return 0.02;
    if (ik.legId === 'hr') return 0.5;
    return 0.52;
  }
  if (kind === 'gallop' || kind === 'run' || kind === 'canter') {
    if (ik.legId === 'hl') return 0.0;
    if (ik.legId === 'hr') return 0.1;
    if (ik.legId === 'fl') return 0.5;
    return 0.6;
  }
  // Lateral-sequence quadruped walk
  if (ik.legId === 'hl') return 0.0;
  if (ik.legId === 'fl') return 0.25;
  if (ik.legId === 'hr') return 0.5;
  return 0.75;
}

function resolveLegLift(lift: CreatureLiftSpec | undefined, ik: ResolvedLegIk, scaleS: number): number {
  if (typeof lift === 'number') return lift;
  if (lift && typeof lift === 'object') {
    if (lift.byLeg && lift.byLeg[ik.legId] !== undefined) return lift.byLeg[ik.legId];
    if (ik.kind === 'fore' && lift.fore !== undefined) return lift.fore;
    if (ik.kind === 'hind' && lift.hind !== undefined) return lift.hind;
    if (ik.kind === 'radial' && lift.radial !== undefined) return lift.radial;
    return lift.hind ?? lift.fore ?? lift.radial ?? 0.1 * scaleS;
  }
  return 0.1 * scaleS;
}

/**
 * Applies a world-space Euler offset (`pitchDeg` around world +X: negative = nose/leg up or forward;
 * `yawDeg` around world +Y: positive = left; `rollDeg` around world +Z: positive = left side up)
 * on top of `bone`'s rest world orientation, updating `bone.quaternion` in parent-local space.
 */
function applyWorldEulerDelta(
  bone: Bone,
  restWorldQ: Quaternion,
  pitchDeg: number,
  yawDeg: number,
  rollDeg: number,
): void {
  const dq = new Quaternion();
  if (Math.abs(yawDeg) > 1e-6) {
    dq.multiply(new Quaternion().setFromAxisAngle(Y_AXIS, yawDeg * DEG));
  }
  if (Math.abs(rollDeg) > 1e-6) {
    dq.multiply(new Quaternion().setFromAxisAngle(Z_AXIS, rollDeg * DEG));
  }
  if (Math.abs(pitchDeg) > 1e-6) {
    dq.multiply(new Quaternion().setFromAxisAngle(X_AXIS, pitchDeg * DEG));
  }
  const targetWorldQ = dq.multiply(restWorldQ.clone()).normalize();
  bone.parent?.updateMatrixWorld(true);
  const parentWQ = bone.parent ? bone.parent.getWorldQuaternion(new Quaternion()) : new Quaternion();
  bone.quaternion.copy(parentWQ.invert()).multiply(targetWorldQ).normalize();
}

/**
 * Additive world-axis rotation layered on top of `bone`'s CURRENT world orientation.
 */
function rotateBoneWorld(bone: Bone, axis: Vector3, angleRad: number): void {
  if (Math.abs(angleRad) < 1e-7) return;
  bone.parent?.updateMatrixWorld(true);
  const curWQ = bone.getWorldQuaternion(new Quaternion());
  const dq = new Quaternion().setFromAxisAngle(axis, angleRad);
  const targetWQ = dq.multiply(curWQ).normalize();
  const parWQ = bone.parent ? bone.parent.getWorldQuaternion(new Quaternion()) : new Quaternion();
  bone.quaternion.copy(parWQ.invert()).multiply(targetWQ).normalize();
}

function bakeDeclarativeClip(params: {
  family: CreatureFamilyId;
  preset: DeclarativeSpeciesPreset;
  entry: CreatureClipEntrySpec;
  targetRoot: Object3D;
  targetSkeleton: Skeleton;
  resolvedIkLegs: readonly ResolvedLegIk[];
  scaleS: number;
  fps: number;
}): CreatureBakedClipInfo {
  const { family, preset, entry, targetRoot, targetSkeleton, resolvedIkLegs, scaleS, fps } = params;
  const profile = resolveRigProfile(family);
  const kind = (entry.kind ?? entry.id).trim().toLowerCase();
  const presetClip = preset.clips[entry.id] ?? preset.clips[kind];

  const defaultLoops =
    presetClip?.loops ??
    (GAIT_KINDS.has(kind) || ['idle', 'graze', 'eat', 'alert', 'slither', 'swim', 'hang', 'hover', 'flap', 'glide'].includes(kind));
  const defaultPlantsFeet =
    presetClip?.plantsFeet ??
    (profile.contactLayout !== 'none' &&
      !['sit', 'lie', 'sleep', 'rear', 'kick', 'die', 'hurt', 'drop', 'flap', 'glide', 'hover', 'slither', 'swim', 'hang'].includes(kind));

  const loops = entry.loops ?? defaultLoops;
  const plantsFeet = entry.plantsFeet ?? defaultPlantsFeet;
  const seconds =
    entry.seconds && entry.seconds > 0
      ? entry.seconds
      : presetClip?.seconds ?? (GAIT_KINDS.has(kind) ? 1.2 : kind === 'idle' ? 3.2 : 1.4);

  const gait: CreatureGaitParams = {
    ...(presetClip?.gait ?? {}),
    ...(entry.gait ?? {}),
  };
  if (entry.speed !== undefined && entry.speed > 0 && gait.stride === undefined) {
    gait.stride = entry.speed * seconds;
  } else if (gait.speed !== undefined && gait.speed > 0 && gait.stride === undefined) {
    gait.stride = gait.speed * seconds;
  }

  const targetBones = targetSkeleton.bones;
  const byName = new Map(targetBones.map((b) => [b.name, b]));

  // Snapshot rest transforms
  targetRoot.updateMatrixWorld(true);
  const restLocalP = new Map<string, Vector3>();
  const restLocalQ = new Map<string, Quaternion>();
  const restWorldQ = new Map<string, Quaternion>();
  const restWorldP = new Map<string, Vector3>();
  for (const b of targetBones) {
    restLocalP.set(b.name, b.position.clone());
    restLocalQ.set(b.name, b.quaternion.clone());
    restWorldQ.set(b.name, b.getWorldQuaternion(new Quaternion()).normalize());
    restWorldP.set(b.name, b.getWorldPosition(new Vector3()));
  }

  const restoreRest = () => {
    for (const b of targetBones) {
      b.position.copy(restLocalP.get(b.name)!);
      b.quaternion.copy(restLocalQ.get(b.name)!);
    }
    targetRoot.updateMatrixWorld(true);
  };

  // Pre-collect chains by canonical prefix
  const spineBones = targetBones.filter((b) => /^spine_\d{2}$/.test(b.name)).sort((a, b) => a.name.localeCompare(b.name));
  const neckBones = targetBones.filter((b) => /^neck_\d{2}$/.test(b.name)).sort((a, b) => a.name.localeCompare(b.name));
  const tailBones = targetBones.filter((b) => /^tail_\d{2}$/.test(b.name)).sort((a, b) => a.name.localeCompare(b.name));
  const bodyBones = targetBones.filter((b) => /^body_\d{2}$/.test(b.name)).sort((a, b) => a.name.localeCompare(b.name));
  const primaryRoot = byName.get(profile.primaryRoot) ?? byName.get('pelvis') ?? targetBones[0];
  const pelvisB = byName.get('pelvis');
  const chestB = byName.get('chest');
  const headB = byName.get('head');
  const jawB = byName.get('jaw');

  // Pre-compute leg IK descriptors and rest contact geometry
  const legInfos = resolvedIkLegs
    .map((ik, idx) => {
      const rootB = byName.get(ik.chain[0]);
      const midB = byName.get(ik.chain[1]);
      const endB = byName.get(ik.chain[2]);
      if (!rootB || !midB || !endB) return null;
      const proxName =
        ik.kind === 'fore'
          ? `front_upperarm_${ik.side}`
          : ik.kind === 'hind'
            ? `hind_thigh_${ik.side}`
            : ik.legId.startsWith('leg_')
              ? `${ik.legId.slice(0, -2)}_coxa_${ik.side}`
              : undefined;
      const scapName = ik.kind === 'fore' ? `front_scapula_${ik.side}` : undefined;
      const proxB = proxName && proxName !== ik.chain[0] ? byName.get(proxName) : undefined;
      const scapB = scapName && scapName !== ik.chain[0] ? byName.get(scapName) : undefined;
      const leafB = byName.get(ik.leaf);
      const restEndP = restWorldP.get(endB.name)!.clone();
      const restLeafP = leafB ? restWorldP.get(leafB.name)!.clone() : restEndP.clone();
      const restEndQ = restWorldQ.get(endB.name)!.clone();
      const topRefB = proxB ?? rootB;
      const topP = restWorldP.get(topRefB.name)!;
      const legLen = Math.max(0.05, topP.distanceTo(restEndP));

      // Guard against excessive stride sweeping beyond physical reach (clamp to safe 88% full leg reach)
      const fullReach =
        (scapB ? restWorldP.get(scapB.name)!.distanceTo(topP) : 0) +
        (proxB ? topP.distanceTo(restWorldP.get(rootB.name)!) : 0) +
        restWorldP.get(rootB.name)!.distanceTo(restWorldP.get(midB.name)!) +
        restWorldP.get(midB.name)!.distanceTo(restEndP);

      return {
        ik,
        idx,
        rootB,
        midB,
        endB,
        proxB,
        scapB,
        restEndP,
        restLeafP,
        restEndQ,
        legLen,
        fullReach,
        poleVec: new Vector3(ik.poleDirection[0], ik.poleDirection[1], ik.poleDirection[2]),
      };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);

  const phaseMap = normalizePhaseMap(gait.phases);
  const frameCount = Math.max(2, Math.round(seconds * fps) + 1);
  const times = new Float32Array(frameCount);

  // Determine exact slide-free speed for locomotion clips
  let clipSpeed = 0;
  let effectiveStride = gait.stride ?? 0;
  let moveCrouchY = 0;
  if (GAIT_KINDS.has(kind) && legInfos.length > 0) {
    const duty = gait.duty ?? (kind === 'walk' || kind === 'stalk' ? 0.64 : kind === 'trot' ? 0.48 : 0.32);
    const bob = gait.bob ?? 0.025 * scaleS;
    const defaultStride = (kind === 'walk' ? 1.55 : kind === 'trot' ? 2.4 : 3.2) * scaleS;
    effectiveStride = gait.stride ?? defaultStride;

    // Bias body slightly lower during locomotion (`moveCrouch`) so legs retain comfortable knee/hock
    // flexion margin across the full horizontal sweep without locking straight.
    moveCrouchY = Math.min(0.05 * scaleS, bob * 0.8);

    // Clamp sweep W = stride * duty safely inside physical leg reach so planted feet never pull off track.
    const minReach = Math.min(...legInfos.map((l) => l.fullReach));
    const maxSafeSweep = Math.max(0.12 * scaleS, 1.38 * minReach);
    if (effectiveStride * duty > maxSafeSweep) {
      effectiveStride = maxSafeSweep / duty;
    }
    clipSpeed = slideFreeSpeed(effectiveStride, seconds);
  } else if (kind === 'slither' || kind === 'swim' || kind === 'flap' || kind === 'glide') {
    clipSpeed = gait.stride ? slideFreeSpeed(gait.stride, seconds) : 0;
  }

  const qFrames: Array<Map<string, Quaternion>> = [];
  const pFrames: Array<Map<string, Vector3>> = [];

  const setRootOffset = (dx: number, dy: number, dz: number) => {
    const rp = restLocalP.get(primaryRoot.name)!;
    const par = primaryRoot.parent;
    if (par) {
      par.updateMatrixWorld(true);
      const invParQ = par.getWorldQuaternion(new Quaternion()).invert();
      const localOff = new Vector3(dx, dy, dz).applyQuaternion(invParQ);
      primaryRoot.position.copy(rp).add(localOff);
    } else {
      primaryRoot.position.set(rp.x + dx, rp.y + dy, rp.z + dz);
    }
  };

  for (let f = 0; f < frameCount; f++) {
    const u = frameCount > 1 ? f / (frameCount - 1) : 0;
    times[f] = u * seconds;
    // For looping clips, evaluate frame N-1 at exact u = 0 for bit-exact periodic closure
    const t = loops && f === frameCount - 1 ? 0 : u;
    restoreRest();

    if (kind === 'rest') {
      // Static bind pose
    } else if (family === 'serpent-v1') {
      // Serpent / legless axial wave (`rusty-wandering` serpent_slither / hang / drop / strike)
      const bendDeg = gait.bendDeg ?? (kind === 'idle' ? 5.0 : kind === 'hang' ? 8.0 : 18.0);
      const waveSegs = gait.waveSegments ?? 8;
      if (kind === 'hang') {
        setRootOffset(0, 0.35 * scaleS, 0);
        for (let i = 0; i < bodyBones.length; i++) {
          const frac = i / Math.max(1, bodyBones.length - 1);
          const swayYaw = bendDeg * (0.3 + 0.7 * frac) * Math.sin(TAU * (t - i / waveSegs));
          const hangPitch = i === 0 ? -82 : 0;
          applyWorldEulerDelta(bodyBones[i], restWorldQ.get(bodyBones[i].name)!, hangPitch, swayYaw, 0);
        }
      } else if (kind === 'drop') {
        const dropFrac = smoothstep(Math.min(1, t / 0.55));
        const settle = Math.sin(Math.PI * Math.max(0, (t - 0.55) / 0.45)) * 0.03 * scaleS;
        setRootOffset(0, (1 - dropFrac) * 0.45 * scaleS + settle, 0);
        for (let i = 0; i < bodyBones.length; i++) {
          const curlYaw = 14 * dropFrac * Math.sin((i / Math.max(1, bodyBones.length)) * Math.PI * 2);
          applyWorldEulerDelta(bodyBones[i], restWorldQ.get(bodyBones[i].name)!, 0, curlYaw, 0);
        }
      } else if (kind === 'strike') {
        const env = riseHoldFall(t, 0.3, 0.45, 0.95);
        setRootOffset(0, 0.08 * scaleS * env, 0.16 * scaleS * env);
        for (let i = 0; i < bodyBones.length; i++) {
          const frac = i / Math.max(1, bodyBones.length - 1);
          const yaw = (i < 4 ? 12 : -8) * env * Math.sin(frac * Math.PI);
          applyWorldEulerDelta(bodyBones[i], restWorldQ.get(bodyBones[i].name)!, i < 3 ? -8 * env : 0, yaw, 0);
        }
        if (jawB) applyWorldEulerDelta(jawB, restWorldQ.get(jawB.name)!, 32 * env, 0, 0);
      } else {
        // Slither / swim / idle travelling yaw wave with head stabilization
        for (let i = 0; i < bodyBones.length; i++) {
          const frac = i / Math.max(1, bodyBones.length - 1);
          const bell = 0.35 + 0.65 * Math.sin(frac * Math.PI);
          const yaw = bendDeg * bell * Math.sin(TAU * (t - i / waveSegs));
          applyWorldEulerDelta(bodyBones[i], restWorldQ.get(bodyBones[i].name)!, 0, yaw, 0);
        }
        if (headB) {
          const counterYaw = -0.35 * bendDeg * Math.sin(TAU * t);
          applyWorldEulerDelta(headB, restWorldQ.get(headB.name)!, 0, counterYaw, 0);
        }
      }
    } else if (family === 'flyer-v1' && ['hover', 'flap', 'glide', 'idle'].includes(kind)) {
      const stroke = gait.wingStrokeDeg ?? (kind === 'glide' ? 4 : kind === 'hover' ? 32 : 38);
      const bob = gait.bob ?? (kind === 'glide' ? 0.015 : 0.05) * scaleS;
      setRootOffset(0, -bob * Math.cos(TAU * t), 0);
      if (pelvisB) applyWorldEulerDelta(pelvisB, restWorldQ.get(pelvisB.name)!, -3 * wave(t), 0, 0);
      for (const [side, sx] of [
        ['l', 1],
        ['r', -1],
      ] as const) {
        const wUpper = byName.get(`wing_upper_${side}`);
        const wFore = byName.get(`wing_fore_${side}`);
        const wHand = byName.get(`wing_hand_${side}`);
        if (wUpper) applyWorldEulerDelta(wUpper, restWorldQ.get(wUpper.name)!, 0, 0, sx * stroke * wave(t, 1, 0.0));
        if (wFore) applyWorldEulerDelta(wFore, restWorldQ.get(wFore.name)!, 0, 0, sx * stroke * 0.75 * wave(t, 1, 0.1));
        if (wHand) applyWorldEulerDelta(wHand, restWorldQ.get(wHand.name)!, 0, 0, sx * stroke * 0.5 * wave(t, 1, 0.2));
      }
      for (let i = 0; i < tailBones.length; i++) {
        applyWorldEulerDelta(tailBones[i], restWorldQ.get(tailBones[i].name)!, -4 * wave(t, 1, 0.15 + 0.08 * i), 0, 0);
      }
    } else if (GAIT_KINDS.has(kind) && legInfos.length > 0) {
      // Declarative locomotion gait (`rusty-wandering` families.py + gait.py)
      const duty = gait.duty ?? (kind === 'walk' || kind === 'stalk' ? 0.64 : kind === 'trot' ? 0.48 : 0.32);
      const bob = gait.bob ?? 0.025 * scaleS;
      const sway = gait.swayDeg ?? 2.0;
      const nod = gait.nodDeg ?? 3.0;
      const spineFlex = gait.spineFlexDeg ?? (kind === 'walk' ? 0.8 : 4.0);
      const toePitch = gait.toePitchDeg ?? 28;
      const topShare = gait.topSegmentShare ?? 0.55;
      const bobCycles = family === 'tripod-v1' ? 3 : 2;

      // Body bob & lateral shift (`hips` / `pelvis`), biased downward by `moveCrouchY` for reach headroom
      const latShiftX = (gait.swingMetres ?? 0) * wave(t, 1, 0);
      const bobY = -bob * Math.cos(bobCycles * TAU * t) - moveCrouchY;
      setRootOffset(latShiftX, bobY, 0);

      // Trunk articulation per archetype
      if (pelvisB) {
        if (preset.archetype === 'saurian') {
          const hlPhase = phaseMap.hl ?? 0;
          const lean = wave(t, 1, hlPhase + 0.25 - duty / 2);
          const bend = gait.bendDeg ?? 7.0;
          applyWorldEulerDelta(pelvisB, restWorldQ.get(pelvisB.name)!, 0, -bend * lean, sway * lean);
          for (let i = 0; i < spineBones.length; i++) {
            const w = i === spineBones.length - 1 ? 0.7 : 0.9;
            applyWorldEulerDelta(spineBones[i], restWorldQ.get(spineBones[i].name)!, 0, w * bend * lean, 0);
          }
          if (chestB) applyWorldEulerDelta(chestB, restWorldQ.get(chestB.name)!, 0, 0.5 * bend * lean, -sway * lean);
          const headSwing = gait.headSwingFactor ?? 0.5;
          if (neckBones[0]) applyWorldEulerDelta(neckBones[0], restWorldQ.get(neckBones[0].name)!, 0, -headSwing * bend * lean, 0);
          if (headB) applyWorldEulerDelta(headB, restWorldQ.get(headB.name)!, 0, -0.4 * bend * lean, 0);
        } else {
          const flexCycles = kind === 'gallop' || kind === 'run' || kind === 'canter' ? 1 : 2;
          const pPitch = spineFlex * wave(t, flexCycles, 0.25);
          const pRoll = sway * wave(t, 1, 0);
          const pYaw = (preset.archetype === 'plantigrade' || preset.archetype === 'strider' ? 0.6 : 0.25) * sway * wave(t, 1, 0.1);
          applyWorldEulerDelta(pelvisB, restWorldQ.get(pelvisB.name)!, pPitch, pYaw, pRoll);

          if (!gait.rigidTrunk) {
            for (let i = 0; i < spineBones.length; i++) {
              const frac = (i + 1) / (spineBones.length + 1);
              applyWorldEulerDelta(
                spineBones[i],
                restWorldQ.get(spineBones[i].name)!,
                (spineFlex / Math.max(1, spineBones.length)) * wave(t, flexCycles, 0.1 * i),
                -0.4 * sway * frac * wave(t, 1, 0.15),
                -0.3 * sway * frac * wave(t, 1, 0.15),
              );
            }
            if (chestB) {
              applyWorldEulerDelta(
                chestB,
                restWorldQ.get(chestB.name)!,
                -spineFlex * 0.6 * wave(t, flexCycles, 0.25),
                0,
                -0.6 * sway * wave(t, 1, 0.2),
              );
            }
          }

          // Neck & head 2x-stride nod (3x for tripod)
          for (let i = 0; i < neckBones.length; i++) {
            const sign = i === 0 ? 1 : -0.6;
            applyWorldEulerDelta(
              neckBones[i],
              restWorldQ.get(neckBones[i].name)!,
              sign * nod * wave(t, bobCycles, 0.1 + 0.08 * i),
              0,
              0,
            );
          }
          if (headB) {
            applyWorldEulerDelta(
              headB,
              restWorldQ.get(headB.name)!,
              -0.5 * nod * wave(t, bobCycles, 0.3),
              -0.4 * sway * wave(t, 1, 0.3),
              0,
            );
          }
        }
      }

      // Tail carriage + travelling yaw wave
      const tailLift = gait.tailLiftDeg ?? 0;
      const tailWag = gait.tailWagDeg ?? Math.max(2.0, 1.5 * sway);
      for (let i = 0; i < tailBones.length; i++) {
        applyWorldEulerDelta(
          tailBones[i],
          restWorldQ.get(tailBones[i].name)!,
          i === 0 ? tailLift : 0,
          tailWag * (0.4 + 0.35 * i) * wave(t, 1, 0.2 + 0.1 * i),
          0,
        );
      }

      // Counter-swinging strider arms when present on `avian-v1`
      if (family === 'avian-v1' && gait.armSwingDeg) {
        for (const [side, lag] of [
          ['l', 0.58],
          ['r', 0.08],
        ] as const) {
          const uArm = byName.get(`front_upperarm_${side}`);
          if (uArm) {
            applyWorldEulerDelta(uArm, restWorldQ.get(uArm.name)!, -gait.armSwingDeg * wave(t, 1, lag), 0, 0);
          }
        }
      }

      targetRoot.updateMatrixWorld(true);

      // Leg IK along exact `gait.sampleFoot()` trajectories
      for (const li of legInfos) {
        const legPhase = phaseMap[li.ik.legId] ?? defaultPhaseForLeg(li.ik, li.idx, legInfos.length, kind);
        const liftH = resolveLegLift(gait.lift, li.ik, scaleS);
        const fs = sampleFoot(t - legPhase, duty, effectiveStride, liftH);

        // Swing outward arc for sprawling saurians
        const sideSign = li.ik.side === 'l' ? 1 : li.ik.side === 'r' ? -1 : 0;
        const sideOut = (gait.swingOutMetres ?? 0) * fs.swing * sideSign;

        // Upper-segment reach share (`front_upperarm`/`hind_thigh`) on 3-segment legs per `families.py`:
        // Negative X rotation swings a downward-hanging limb forward (+Z)!
        if (li.proxB && li.ik.kind !== 'radial') {
          const reachRad = Math.asin(Math.max(-0.85, Math.min(0.85, fs.forward / li.legLen)));
          if (li.scapB) {
            rotateBoneWorld(li.scapB, X_AXIS, -0.2 * topShare * reachRad);
          }
          rotateBoneWorld(li.proxB, X_AXIS, -topShare * reachRad);
          targetRoot.updateMatrixWorld(true);
        }

        // Exact world foot target: linear `-Z` backward sweep on `y = restEndP.y` during stance,
        // smoothstep + half-sine arch during swing!
        const desiredEndWorld = new Vector3(
          li.restEndP.x + sideOut,
          li.restEndP.y + fs.up,
          li.restEndP.z + fs.forward,
        );

        // During stance, keep paw/hoof locked to flat rest world orientation; during swing, droop toe downward (+X pitch)
        const swingToeQ = new Quaternion().setFromAxisAngle(X_AXIS, toePitch * DEG * fs.swing);
        const desiredEndQ = swingToeQ.multiply(li.restEndQ.clone()).normalize();

        solveContractTwoBoneLegIk(li.rootB, li.midB, li.endB, desiredEndWorld, li.poleVec, {
          proximalParent: li.proxB,
          desiredEndWorldQ: desiredEndQ,
        });
      }
    } else if (kind === 'idle' || kind === 'alert' || kind === 'threat' || kind === 'graze' || kind === 'eat' || kind === 'peck') {
      // Grounded standing actions: subtle breathing bob, neck/head motion, tail wave, feet locked on ground via IK!
      const breath = wave(t, 1, 0);
      const bobAmp = 0.008 * scaleS;
      setRootOffset(0, bobAmp * breath, 0);
      if (pelvisB) applyWorldEulerDelta(pelvisB, restWorldQ.get(pelvisB.name)!, 0.6 * breath, 0, 0.5 * wave(t, 1, 0.25));

      if (kind === 'graze' || kind === 'eat' || kind === 'peck') {
        const chew = wave(t, 4, 0);
        const dip = kind === 'peck' ? riseHoldFall(t, 0.35, 0.55, 0.95) : 1.0;
        for (let i = 0; i < neckBones.length; i++) {
          applyWorldEulerDelta(
            neckBones[i],
            restWorldQ.get(neckBones[i].name)!,
            (46 / Math.max(1, neckBones.length)) * dip + 2.5 * chew * dip,
            0,
            0,
          );
        }
        if (headB) applyWorldEulerDelta(headB, restWorldQ.get(headB.name)!, 22 * dip + 4 * chew * dip, 4 * wave(t, 1, 0.1), 0);
        if (jawB) applyWorldEulerDelta(jawB, restWorldQ.get(jawB.name)!, Math.max(0, 12 * dip * (0.5 + 0.5 * chew)), 0, 0);
      } else if (kind === 'alert' || kind === 'threat') {
        const liftHead = kind === 'threat' ? -18 : -12;
        if (neckBones[0]) applyWorldEulerDelta(neckBones[0], restWorldQ.get(neckBones[0].name)!, liftHead, 0, 0);
        if (headB) applyWorldEulerDelta(headB, restWorldQ.get(headB.name)!, liftHead * 0.5, 6 * wave(t, 1, 0), 0);
        if (jawB && kind === 'threat') applyWorldEulerDelta(jawB, restWorldQ.get(jawB.name)!, 22 * (0.5 + 0.5 * wave(t, 2, 0)), 0, 0);
      } else {
        // Gentle idle head look & breath
        if (neckBones[0]) applyWorldEulerDelta(neckBones[0], restWorldQ.get(neckBones[0].name)!, 1.5 * breath, 4 * wave(t, 1, 0.15), 0);
        if (headB) applyWorldEulerDelta(headB, restWorldQ.get(headB.name)!, 2.0 * breath, 7 * wave(t, 1, 0.25), 0);
      }

      for (let i = 0; i < tailBones.length; i++) {
        applyWorldEulerDelta(tailBones[i], restWorldQ.get(tailBones[i].name)!, 0, (4 + 2 * i) * wave(t, 1, 0.12 * i), 0);
      }

      targetRoot.updateMatrixWorld(true);
      // Lock all feet solidly onto rest contacts so idle/graze/alert has 0.0% S foot slide!
      for (const li of legInfos) {
        solveContractTwoBoneLegIk(li.rootB, li.midB, li.endB, li.restEndP, li.poleVec, {
          proximalParent: li.proxB,
          desiredEndWorldQ: li.restEndQ,
        });
      }
    } else if (kind === 'attack' || kind === 'bite' || kind === 'kick' || kind === 'rear' || kind === 'hurt') {
      const env = riseHoldFall(t, 0.28, 0.52, 0.96);
      if (kind === 'rear') {
        setRootOffset(0, 0.14 * scaleS * env, -0.06 * scaleS * env);
        if (pelvisB) applyWorldEulerDelta(pelvisB, restWorldQ.get(pelvisB.name)!, -38 * env, 0, 0);
        targetRoot.updateMatrixWorld(true);
        for (const li of legInfos) {
          const target =
            li.ik.kind === 'fore'
              ? li.restEndP.clone().add(new Vector3(0, 0.45 * scaleS * env, 0.12 * scaleS * env))
              : li.restEndP;
          solveContractTwoBoneLegIk(li.rootB, li.midB, li.endB, target, li.poleVec, {
            proximalParent: li.proxB,
            desiredEndWorldQ: li.restEndQ,
          });
        }
      } else if (kind === 'kick') {
        setRootOffset(0, 0.04 * scaleS * env, 0.05 * scaleS * env);
        if (pelvisB) applyWorldEulerDelta(pelvisB, restWorldQ.get(pelvisB.name)!, 14 * env, 0, 0);
        targetRoot.updateMatrixWorld(true);
        for (const li of legInfos) {
          const target =
            li.ik.kind === 'hind'
              ? li.restEndP.clone().add(new Vector3(0, 0.35 * scaleS * env, -0.42 * scaleS * env))
              : li.restEndP;
          solveContractTwoBoneLegIk(li.rootB, li.midB, li.endB, target, li.poleVec, {
            proximalParent: li.proxB,
            desiredEndWorldQ: li.restEndQ,
          });
        }
      } else if (kind === 'hurt') {
        setRootOffset(0, -0.04 * scaleS * env, -0.08 * scaleS * env);
        if (pelvisB) applyWorldEulerDelta(pelvisB, restWorldQ.get(pelvisB.name)!, -8 * env, 12 * env, 10 * env);
        if (headB) applyWorldEulerDelta(headB, restWorldQ.get(headB.name)!, -15 * env, -14 * env, 0);
      } else {
        // Bite / lunge attack with planted feet
        setRootOffset(0, -0.04 * scaleS * env, 0.10 * scaleS * env);
        if (pelvisB) applyWorldEulerDelta(pelvisB, restWorldQ.get(pelvisB.name)!, 6 * env, 0, 0);
        if (neckBones[0]) applyWorldEulerDelta(neckBones[0], restWorldQ.get(neckBones[0].name)!, 14 * env, 0, 0);
        if (headB) applyWorldEulerDelta(headB, restWorldQ.get(headB.name)!, 10 * env, 0, 0);
        if (jawB) applyWorldEulerDelta(jawB, restWorldQ.get(jawB.name)!, 36 * riseHoldFall(t, 0.25, 0.4, 0.7), 0, 0);
        targetRoot.updateMatrixWorld(true);
        for (const li of legInfos) {
          solveContractTwoBoneLegIk(li.rootB, li.midB, li.endB, li.restEndP, li.poleVec, {
            proximalParent: li.proxB,
            desiredEndWorldQ: li.restEndQ,
          });
        }
      }
    } else if (kind === 'sit' || kind === 'lie' || kind === 'sleep' || kind === 'die') {
      const p = smoothstep(Math.min(1, t / 0.72));
      if (kind === 'sit') {
        setRootOffset(0, -0.34 * scaleS * p, -0.06 * scaleS * p);
        if (pelvisB) applyWorldEulerDelta(pelvisB, restWorldQ.get(pelvisB.name)!, -28 * p, 0, 0);
        if (chestB) applyWorldEulerDelta(chestB, restWorldQ.get(chestB.name)!, -12 * p, 0, 0);
        targetRoot.updateMatrixWorld(true);
        for (const li of legInfos) {
          const target =
            li.ik.kind === 'hind'
              ? li.restEndP.clone().add(new Vector3(0, 0, 0.14 * scaleS * p))
              : li.restEndP;
          solveContractTwoBoneLegIk(li.rootB, li.midB, li.endB, target, li.poleVec, {
            proximalParent: li.proxB,
            desiredEndWorldQ: li.restEndQ,
          });
        }
      } else if (kind === 'die') {
        // Controlled collapse onto sternal ground rest while keeping all joints cleanly above y = 0
        const restRootY = restWorldP.get(primaryRoot.name)!.y;
        const dropY = Math.max(0.08 * scaleS, restRootY * 0.42) * p;
        setRootOffset(0, -dropY, 0);
        if (pelvisB) applyWorldEulerDelta(pelvisB, restWorldQ.get(pelvisB.name)!, 6 * p, 0, 12 * p);
        if (chestB) applyWorldEulerDelta(chestB, restWorldQ.get(chestB.name)!, 10 * p, 0, 8 * p);
        if (headB) applyWorldEulerDelta(headB, restWorldQ.get(headB.name)!, 16 * p, 14 * p, 8 * p);
        targetRoot.updateMatrixWorld(true);
        for (const li of legInfos) {
          const outX = (li.ik.side === 'l' ? 1 : -1) * 0.08 * scaleS * p;
          const tuckZ = (li.ik.kind === 'fore' ? 0.14 : -0.10) * scaleS * p;
          solveContractTwoBoneLegIk(
            li.rootB,
            li.midB,
            li.endB,
            new Vector3(li.restEndP.x + outX, Math.max(li.restEndP.y, 0.03 * scaleS), li.restEndP.z + tuckZ),
            li.poleVec,
            { proximalParent: li.proxB, desiredEndWorldQ: li.restEndQ },
          );
        }
      } else {
        // Sternal lie / sleep
        const dropY = Math.max(0.1 * scaleS, restWorldP.get(primaryRoot.name)!.y - 0.24 * scaleS) * p;
        setRootOffset(0, -dropY, 0);
        if (pelvisB) applyWorldEulerDelta(pelvisB, restWorldQ.get(pelvisB.name)!, 0, 0, kind === 'sleep' ? 18 * p : 0);
        if (headB) applyWorldEulerDelta(headB, restWorldQ.get(headB.name)!, 20 * p, kind === 'sleep' ? 22 * p : 0, 0);
        targetRoot.updateMatrixWorld(true);
        for (const li of legInfos) {
          const tuck = li.ik.kind === 'fore' ? 0.12 * scaleS * p : 0.10 * scaleS * p;
          solveContractTwoBoneLegIk(
            li.rootB,
            li.midB,
            li.endB,
            li.restEndP.clone().add(new Vector3(0, 0.02 * scaleS * p, tuck)),
            li.poleVec,
            { proximalParent: li.proxB, desiredEndWorldQ: li.restEndQ },
          );
        }
      }
    }

    targetRoot.updateMatrixWorld(true);
    const qMap = new Map<string, Quaternion>();
    const pMap = new Map<string, Vector3>();
    for (const db of targetBones) {
      qMap.set(db.name, db.quaternion.clone().normalize());
      pMap.set(db.name, db.position.clone());
    }
    qFrames.push(qMap);
    pFrames.push(pMap);
  }

  restoreRest();

  // Emit standard hierarchical glTF KeyframeTracks
  const tracks: Array<QuaternionKeyframeTrack | VectorKeyframeTrack> = [];
  for (const db of targetBones) {
    if (db.name === 'root' || db.name.endsWith('_tip')) continue;
    const qVals = new Float32Array(frameCount * 4);
    for (let f = 0; f < frameCount; f++) {
      const q = qFrames[f].get(db.name) ?? restLocalQ.get(db.name)!;
      qVals[f * 4] = q.x;
      qVals[f * 4 + 1] = q.y;
      qVals[f * 4 + 2] = q.z;
      qVals[f * 4 + 3] = q.w;
    }
    tracks.push(new QuaternionKeyframeTrack(`${db.name}.quaternion`, times, qVals));

    if (db.name === primaryRoot.name) {
      const pVals = new Float32Array(frameCount * 3);
      for (let f = 0; f < frameCount; f++) {
        const p = pFrames[f].get(db.name) ?? restLocalP.get(db.name)!;
        pVals[f * 3] = p.x;
        pVals[f * 3 + 1] = p.y;
        pVals[f * 3 + 2] = p.z;
      }
      tracks.push(new VectorKeyframeTrack(`${db.name}.position`, times, pVals));
    }
  }

  return {
    id: entry.id,
    kind,
    clip: ensureClipQuatContinuity(new AnimationClip(entry.id, seconds, tracks)),
    seconds,
    fps,
    frameCount,
    loops,
    plantsFeet,
    speed: Math.round(clipSpeed * 1000) / 1000,
    breathingScaleStripped: true,
  };
}

export function createDeclarativeGaitBackend(): CreatureClipGenerator {
  return {
    id: 'declarative-gait',
    label: 'Declarative Family-Gait Generator (rusty-wandering / rusty-dagger model)',
    description:
      'Data-driven per-family gait and pose generator across all 7 creature-v1 families: footfall phases -> gait.foot() trajectories -> contract 2-bone leg IK + keyed spine/neck/head/jaw/tail/wings/serpent waves.',
    supportedFamilies: ALL_CREATURE_FAMILIES,

    describe(): CreatureGeneratorDescriptor {
      return {
        id: 'declarative-gait',
        label: 'Declarative Family-Gait Generator',
        description:
          'Declarative gait/pose generator supporting all 7 creature-v1 families (quad-v1, avian-v1, flyer-v1, serpent-v1, arachnid-v1, tripod-v1, polypod-v1) with exact slide-free speed = stride / seconds.',
        supportedFamilies: ALL_CREATURE_FAMILIES,
        speciesPresets: Object.values(DECLARATIVE_SPECIES_PRESETS).map((p) => ({
          id: p.id,
          family: p.family,
          footStyle: p.footStyle,
          posture: p.posture,
          description: p.label,
        })),
        supportedActions: SUPPORTED_ACTIONS,
      };
    },

    validate(spec: CreatureClipSpec, target?: CreatureRigTarget): CreatureClipValidation {
      const errors: string[] = [];
      const warnings: string[] = [];
      const preset = getDeclarativePreset(spec.species, spec.family);
      if (!preset && !target?.skeleton) {
        errors.push(
          `No declarative-gait species preset found for species "${spec.species}" / family "${spec.family}" and no external target skeleton was supplied`,
        );
      }
      if (preset && preset.family !== spec.family) {
        warnings.push(
          `Preset "${preset.id}" belongs to family "${preset.family}" while spec targets "${spec.family}"`,
        );
      }
      for (const c of spec.clips) {
        const g = c.gait;
        if (g?.duty !== undefined && (g.duty <= 0.05 || g.duty >= 0.95)) {
          errors.push(`Clip "${c.id}" duty factor ${g.duty} must be in (0.05, 0.95)`);
        }
        if (c.seconds !== undefined && c.seconds <= 0) {
          errors.push(`Clip "${c.id}" seconds must be > 0`);
        }
      }
      return { ok: errors.length === 0, errors, warnings };
    },

    generate(
      spec: CreatureClipSpec,
      target?: CreatureRigTarget,
      options?: CreatureGenerateOptions,
    ): CreatureClipBakeResult {
      const profile = resolveRigProfile(spec.family);
      const preset = getDeclarativePreset(spec.species, spec.family);
      if (!preset) {
        throw new Error(`No declarative-gait preset available for family "${spec.family}"`);
      }

      const sizeScale = spec.sizeScale && spec.sizeScale > 0 ? spec.sizeScale : 1.0;
      const fps = options?.fps ?? spec.fps ?? 30;
      const posture: CreaturePostureMode = spec.posture ?? preset.posture;
      const warnings: string[] = [];

      let targetRoot: Object3D;
      let targetSkeleton: Skeleton;
      let footStyle: FootStyleId;

      if (target?.root && target?.skeleton) {
        targetRoot = target.root;
        targetSkeleton = target.skeleton;
        targetRoot.updateMatrixWorld(true);
        footStyle = inferCreatureFootStyle(profile, targetSkeleton.bones, target.footStyle ?? spec.footStyle ?? preset.footStyle);
      } else {
        footStyle = target?.footStyle ?? spec.footStyle ?? preset.footStyle;
        const built = buildConformantCreatureRig(profile, preset.buildBones(sizeScale), {
          name: `Paracritter_${spec.species}_${spec.family}`,
          groundFeet: profile.contactLayout !== 'none',
          recenterOriginZ: true,
          footStyle,
        });
        targetRoot = built.root;
        targetSkeleton = built.skeleton;
      }

      const support = measureCreatureSupportMetrics(profile, targetSkeleton.bones, footStyle);
      const clips: CreatureBakedClipInfo[] = [];

      for (const entry of spec.clips) {
        clips.push(
          bakeDeclarativeClip({
            family: spec.family,
            preset,
            entry,
            targetRoot,
            targetSkeleton,
            resolvedIkLegs: support.resolvedIkLegs,
            scaleS: support.meanLegLengthMetres,
            fps,
          }),
        );
      }

      targetRoot.updateMatrixWorld(true);
      targetSkeleton.calculateInverses();

      const manifest = buildParacritterManifest({
        family: spec.family,
        species: spec.species,
        backend: 'declarative-gait',
        footStyle,
        posture,
        bones: targetSkeleton.bones,
        support,
        clips,
      });

      return {
        backend: 'declarative-gait',
        family: spec.family,
        species: spec.species,
        footStyle,
        targetRoot,
        targetSkeleton,
        support,
        clips,
        manifest,
        warnings,
      };
    },
  };
}

registerCreatureClipGenerator(createDeclarativeGaitBackend());
