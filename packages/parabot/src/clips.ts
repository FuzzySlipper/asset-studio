import {
  AnimationClip,
  Bone,
  Euler,
  Quaternion,
  QuaternionKeyframeTrack,
  Skeleton,
} from 'three';
import {
  buildBuiltinHumanClips,
  buildRigTemplateArmature,
  ensureBuiltinCreatureClipBackends,
  exportSkeletonOnlyClipsGlb,
  generateCreatureClips,
  loadGlbAsset,
  SkeletonType,
  type CreatureClipSpec,
} from '@asset-studio/motion';
import { bindClipToParabot } from './assembler.js';
import type { ParabotModel } from './types.js';

function makeEulerTrack(
  boneName: string,
  times: number[],
  eulersDeg: Array<[number, number, number]>,
): QuaternionKeyframeTrack {
  const values: number[] = [];
  const q = new Quaternion();
  const e = new Euler();
  const d2r = Math.PI / 180;
  for (const [rx, ry, rz] of eulersDeg) {
    e.set(rx * d2r, ry * d2r, rz * d2r, 'XYZ');
    q.setFromEuler(e);
    values.push(q.x, q.y, q.z, q.w);
  }
  return new QuaternionKeyframeTrack(`${boneName}.quaternion`, times, values);
}

let cachedHumanoidRawClipsPromise: Promise<AnimationClip[]> | null = null;

/**
 * Generates (and memoizes) the built-in `mixamo-22` humanoid clips (`Idle_Breathing`, `Walk_Cycle`,
 * `Combat_Strike`) from `@asset-studio/motion`'s canonical Human rig template so both the CLI
 * (`studio parabot export-glb --clips builtin`) and zero-server `<as-parabot-editor>` share the
 * exact same real retargeted clips.
 */
export async function getBuiltinHumanoidParabotClips(): Promise<AnimationClip[]> {
  if (!cachedHumanoidRawClipsPromise) {
    cachedHumanoidRawClipsPromise = (async () => {
      const armature = buildRigTemplateArmature(SkeletonType.Human);
      armature.updateMatrixWorld(true);
      const bones: Bone[] = [];
      armature.traverse((obj) => {
        if (obj instanceof Bone) bones.push(obj);
      });
      const skeleton = new Skeleton(bones);
      skeleton.calculateInverses();

      const builtin = buildBuiltinHumanClips();
      const idleClip = builtin.find((c) => c.name === 'Idle_Breathing');
      const walkClip = builtin.find((c) => c.name === 'Walk_Cycle');

      const combatTimes = [0, 0.2, 0.45, 0.75, 1.0];
      const combatClip = new AnimationClip('Combat_Strike', 1.0, [
        makeEulerTrack('spine_01', combatTimes, [
          [0, 0, 0],
          [4, -18, 0],
          [8, 26, 0],
          [4, 10, 0],
          [0, 0, 0],
        ]),
        makeEulerTrack('spine_02', combatTimes, [
          [0, 0, 0],
          [4, -14, 0],
          [10, 22, 0],
          [4, 8, 0],
          [0, 0, 0],
        ]),
        makeEulerTrack('upperarm_r', combatTimes, [
          [0, 0, 68],
          [-35, -20, 20],
          [55, 25, 35],
          [20, 10, 52],
          [0, 0, 68],
        ]),
        makeEulerTrack('lowerarm_r', combatTimes, [
          [0, -15, 0],
          [0, -75, 0],
          [0, -18, 0],
          [0, -25, 0],
          [0, -15, 0],
        ]),
        makeEulerTrack('upperarm_l', combatTimes, [
          [0, 0, -68],
          [20, 10, -52],
          [-18, -12, -60],
          [5, 0, -65],
          [0, 0, -68],
        ]),
        makeEulerTrack('lowerarm_l', combatTimes, [
          [0, 15, 0],
          [0, 45, 0],
          [0, 35, 0],
          [0, 20, 0],
          [0, 15, 0],
        ]),
      ]);

      const clipEntries: Array<{ clip: AnimationClip; extras?: Record<string, unknown> }> = [];
      if (idleClip) clipEntries.push({ clip: idleClip, extras: { id: 'idle' } });
      if (walkClip) clipEntries.push({ clip: walkClip, extras: { id: 'walk' } });
      clipEntries.push({ clip: combatClip, extras: { id: 'combat' } });

      const glb = await exportSkeletonOnlyClipsGlb(skeleton, clipEntries, { rig: 'mixamo-22', fps: 30 });
      const loaded = await loadGlbAsset(glb);
      return loaded.animations;
    })();
  }
  const clips = await cachedHumanoidRawClipsPromise;
  return clips.map((c) => c.clone());
}

/** Default declarative-gait clip spec for the `hexapod-bug` (`arachnid-v1`) family. */
export const DEFAULT_HEXAPOD_GAIT_SPEC: CreatureClipSpec = {
  schema: 'creature-clip-spec/1',
  id: 'hexapod-builtin-gait',
  family: 'arachnid-v1',
  species: 'hexapod-bug',
  backend: 'declarative-gait',
  footStyle: 'digitigrade',
  posture: 'sprawling',
  fps: 30,
  clips: [
    { id: 'idle', kind: 'idle', seconds: 2.0, loops: true, plantsFeet: true },
    {
      id: 'walk',
      kind: 'walk',
      seconds: 1.0,
      loops: true,
      plantsFeet: true,
      gait: {
        stride: 0.24,
        duty: 0.62,
        phases: {
          leg_01_l: 0.0,
          leg_02_r: 0.0,
          leg_03_l: 0.0,
          leg_01_r: 0.5,
          leg_02_l: 0.5,
          leg_03_r: 0.5,
        },
        lift: 0.06,
        bob: 0.012,
        swayDeg: 1.2,
        topSegmentShare: 0.3,
      },
    },
  ],
};

/**
 * Generates family-appropriate built-in clips for any assembled `ParabotModel`:
 * - `biped-bot`: `mixamo-22` clips (`Idle_Breathing`, `Walk_Cycle`, `Combat_Strike`) bound to `model`.
 * - `hexapod-bug`: `declarative-gait` alternating tripod clips (`idle`, `walk`).
 */
export async function buildBuiltinClipsForParabot(model: ParabotModel): Promise<AnimationClip[]> {
  if (model.family === 'biped-bot') {
    const raw = await getBuiltinHumanoidParabotClips();
    return raw.map((clip) => bindClipToParabot(model, clip));
  }
  ensureBuiltinCreatureClipBackends();
  model.skeleton.pose();
  model.root.updateMatrixWorld(true);
  const baked = generateCreatureClips(DEFAULT_HEXAPOD_GAIT_SPEC, {
    root: model.root,
    skeleton: model.skeleton,
    footStyle: 'digitigrade',
  });
  return baked.clips.map((c) => c.clip);
}
