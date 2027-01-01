import { createHuman, type HumanModel, presetParams } from '@asset-studio/parahuman';
import { AnimationClip, AnimationMixer, type Bone, Matrix4, type Object3D, Quaternion, QuaternionKeyframeTrack, type Skeleton, SkinnedMesh, Vector3 } from 'three';
import { beforeAll, describe, expect, it } from 'vitest';
import { initGnmPackFromDir, initMetaHumanPackFromDir, initMpfbPacksFromDir } from '../../parahuman/src/node.js';
import {
  auditGlbAnimation,
  bakeFirstPersonClip,
  buildCanonicalUe5Skeleton,
  buildFpsStarterTemplate,
  CANONICAL_FPS_RIG_ID,
  convertCharacterSceneToUe5Core82,
  defaultFpsCameraConfig,
  exportSkeletonOnlyClipsGlb,
  FIRST_PERSON_RIG_CONTRACT,
  firstPersonViewMatrix,
  FP_VIEW_68_JOINT_NAMES,
  type FpsStarterTemplateId,
  HUMANOID_RIG_CONTRACT,
  gripForHandAxes,
  hasUe5HandAxes,
  isCanonicalUe5Profile,
  resolveRigProfile,
  retargetFirstPersonArms,
  runMotion,
  solveUe5TwistBones,
  weaponJointFrame,
  weaponMountTransform,
} from '../src/index.js';
import { createParahumanControlRig, fitParahumanRestToSkeleton } from '../src/parahuman.js';

// Polyfill FileReader for Three.js GLTFExporter in Node
if (typeof globalThis.FileReader === 'undefined') {
  class NodeFileReader {
    result: ArrayBuffer | string | null = null;
    onloadend: (() => void) | null = null;
    onload: (() => void) | null = null;
    onerror: ((err: unknown) => void) | null = null;
    readAsArrayBuffer(blob: Blob) {
      blob
        .arrayBuffer()
        .then((buf) => {
          this.result = buf;
          this.onload?.();
          this.onloadend?.();
        })
        .catch((err) => this.onerror?.(err));
    }
  }
  (globalThis as unknown as { FileReader: unknown }).FileReader = NodeFileReader;
}

const PACKS = new URL('../../parahuman-data/packs', import.meta.url).pathname;
const MM = 1000;
const DEG = 180 / Math.PI;

/** A rifle-like weapon whose own axes differ from the joint's, so a missing conversion cannot pass. */
const AIM = {
  origin: [0, 0.03, 0.02] as [number, number, number],
  axis: [0, 0, -1] as [number, number, number],
  up: [0, 1, 0] as [number, number, number],
  muzzle: [0, 0.03, -0.5] as [number, number, number],
};
const PARTS = { primaryGrip: { point: [0.01, -0.04, 0.05] as [number, number, number] } };

const pos = (b: Object3D) => b.getWorldPosition(new Vector3());
const quat = (b: Object3D) => b.getWorldQuaternion(new Quaternion());
const byName = (s: Skeleton) => new Map<string, Bone>(s.bones.map((b) => [b.name, b]));

function applyClipAtTime(root: Object3D, clip: AnimationClip, time: number): void {
  const mixer = new AnimationMixer(root);
  const action = mixer.clipAction(clip).play();
  action.time = time;
  mixer.update(0);
}

describe('first-person rig contract (fp-view-68)', () => {
  const joints = FIRST_PERSON_RIG_CONTRACT.joints;
  const main = new Map(HUMANOID_RIG_CONTRACT.joints.map((j) => [j.name, j]));

  it('is the canonical first-person rig, parents first', () => {
    expect(CANONICAL_FPS_RIG_ID).toBe('fp-view-68');
    expect(isCanonicalUe5Profile('fp-view-68')).toBe(true);
    for (const alias of ['fp-view-68', 'first-person-v1', 'fp-rig']) expect(resolveRigProfile(alias)?.id).toBe('fp-view-68');
    expect(joints).toHaveLength(FIRST_PERSON_RIG_CONTRACT.jointCount);
    expect(new Set(FP_VIEW_68_JOINT_NAMES).size).toBe(68);
    const seen = new Set<string>();
    for (const j of joints) {
      expect(j.parent === null || seen.has(j.parent)).toBe(true);
      seen.add(j.name);
    }
    expect(joints.filter((j) => j.parent === 'root').map((j) => j.name)).toEqual(['camera', 'weapon_r', 'weapon_l', 'pelvis', 'spine_05']);
  });

  it('keeps every body joint of ue5-core-82 with its parent and axes, moved to the eye', () => {
    const eye = FIRST_PERSON_RIG_CONTRACT.referenceEyeM;
    const eyes = ['eye_l', 'eye_r'].map((n) => main.get(n)!.world);
    expect(eye[0]).toBe(0);
    for (const i of [1, 2]) expect(eye[i]).toBeCloseTo((eyes[0][12 + i] + eyes[1][12 + i]) / 2, 6);
    for (const j of joints) {
      if (j.kind === 'control') continue;
      const m = main.get(j.name)!;
      if (j.name !== 'pelvis' && j.name !== 'spine_05') expect(j.parent).toBe(m.parent);
      for (let i = 0; i < 12; i++) expect(j.world[i]).toBe(m.world[i]);
      for (let i = 0; i < 3; i++) expect(j.world[12 + i]).toBeCloseTo(m.world[12 + i] - eye[i], 6);
    }
    expect(FIRST_PERSON_RIG_CONTRACT.twistChains).toEqual(HUMANOID_RIG_CONTRACT.twistChains.filter((c) => /arm/.test(c.limb)));
  });

  it('gives the arms the same local rest rotations as the main rig, so arm clips and grips carry over', () => {
    const fp = buildCanonicalUe5Skeleton('fp-view-68');
    const body = buildCanonicalUe5Skeleton('ue5-core-82');
    expect(fp.skeleton.bones.map((b) => b.name)).toEqual(FP_VIEW_68_JOINT_NAMES);
    for (const n of FP_VIEW_68_JOINT_NAMES) {
      if (!/^(clavicle|upperarm|lowerarm|hand|thumb|index|middle|ring|pinky|thigh|calf|foot|ball)_/.test(n)) continue;
      expect(fp.restLocalQuats.get(n)!.angleTo(body.restLocalQuats.get(n)!) * DEG).toBeLessThan(0.01);
      expect(fp.bonesByName.get(n)!.position.distanceTo(body.bonesByName.get(n)!.position) * MM).toBeLessThan(0.01);
    }
    fp.bonesByName.get('hand_r')!.rotateX(1);
    solveUe5TwistBones(fp.bonesByName, fp.restLocalQuats);
    const twist = fp.bonesByName.get('lowerarm_twist_01_r')!;
    expect(twist.quaternion.angleTo(fp.restLocalQuats.get(twist.name)!)).toBeCloseTo(0.8, 3);

    // A wrist turning steadily through 180° must not make the forearm jump.
    const angles = new Map<string, number>();
    const hand = fp.bonesByName.get('hand_r')!;
    hand.quaternion.copy(fp.restLocalQuats.get('hand_r')!);
    let last: Quaternion | undefined;
    for (let i = 0; i < 24; i++) {
      solveUe5TwistBones(fp.bonesByName, fp.restLocalQuats, angles);
      if (last) expect(twist.quaternion.angleTo(last) * DEG).toBeCloseTo(8, 1);
      last = twist.quaternion.clone();
      hand.rotateX(10 / DEG);
    }
  });

  it('hangs a weapon with its grip on the joint and its barrel along +Z', () => {
    const mount = weaponMountTransform(AIM, PARTS);
    const m = new Matrix4().compose(new Vector3(...mount.position), new Quaternion(...mount.quaternion), new Vector3(1, 1, 1));
    expect(new Vector3(...PARTS.primaryGrip.point).applyMatrix4(m).length()).toBeLessThan(1e-9);
    expect(new Vector3(...AIM.axis).transformDirection(m).z).toBeCloseTo(1, 9);
    expect(new Vector3(...AIM.up).transformDirection(m).y).toBeCloseTo(1, 9);
    // Up along the barrel is no help; any square frame will do.
    const q = weaponJointFrame({ ...AIM, up: [0, 0, 1] }).quaternion;
    expect(q.length()).toBeCloseTo(1, 9);
  });
});

describe.each(['metahuman', 'gnm', 'mpfb'] as const)('first-person rig on a %s body', (basis) => {
  let human: HumanModel;
  beforeAll(async () => {
    await initMpfbPacksFromDir(PACKS);
    initMetaHumanPackFromDir(PACKS);
    initGnmPackFromDir(PACKS);
    human = createHuman({
      params: { ...presetParams('mpfb-wayfarer'), 'frame.basis': basis },
      quality: 'low',
      surfaceMode: 'mannequin',
      textures: false,
      headless: true,
    });
    human.root.updateMatrixWorld(true);
  }, 60_000);

  it('re-roots the body at the eye without moving the skin', () => {
    const eye = human.getEyeAnchorRest(new Vector3());
    const fp = convertCharacterSceneToUe5Core82(human.root, { profile: 'fp-view-68', eyeAnchorM: eye.toArray() });
    const core = convertCharacterSceneToUe5Core82(human.root, { profile: 'ue5-core-82' });
    expect(fp.skeleton.bones.map((b) => b.name)).toEqual(FP_VIEW_68_JOINT_NAMES);
    expect(fp.report.maxRestVertexDriftMm).toBeLessThan(0.01);
    const full = byName(core.skeleton);
    for (const n of ['clavicle_l', 'hand_r', 'index_03_l', 'foot_r', 'pelvis']) {
      expect(pos(byName(fp.skeleton).get(n)!).add(eye).distanceTo(pos(full.get(n)!)) * MM).toBeLessThan(0.01);
    }
    const skins = (root: Object3D) => {
      const out: SkinnedMesh[] = [];
      root.traverse((o) => {
        if (o instanceof SkinnedMesh) out.push(o);
      });
      return out;
    };
    const a = skins(fp.root);
    const b = skins(core.root);
    expect(a.length).toBeGreaterThan(0);
    a.forEach((m, i) => {
      const p = new Vector3().fromBufferAttribute(m.geometry.getAttribute('position') as never, 0).add(eye);
      expect(p.distanceTo(new Vector3().fromBufferAttribute(b[i].geometry.getAttribute('position') as never, 0)) * MM).toBeLessThan(0.01);
    });
    // Without an eye point it finds one near the real one.
    const found = convertCharacterSceneToUe5Core82(human.root, { profile: 'fp-view-68' }).report.eyeAnchorM!;
    expect(new Vector3(...found).distanceTo(eye) * MM).toBeLessThan(25);
  });

  it.each<FpsStarterTemplateId>(['fps_rifle_reload', 'fps_pistol_fire', 'fps_melee_slash'])('%s puts hands and weapon where the solve put them', async (id) => {
    const rig = createParahumanControlRig(human);
    const camera = defaultFpsCameraConfig();
    const eye = human.getEyeAnchorRest(new Vector3());
    const view = firstPersonViewMatrix(eye, camera);
    const socket = { position: [0.02, 0.08, 0.03] as [number, number, number], quaternion: new Quaternion(0.2, 0.5, -0.1, 0.8).normalize().toArray() as [number, number, number, number] };
    const { clip, report } = runMotion(buildFpsStarterTemplate(id, { inlineAnchor: true }), rig, {
      bake: true,
      weaponIk: { eyeAnchorRest: eye, camera },
    });
    expect(report.errors).toEqual([]);
    rig.reset();
    human.root.updateMatrixWorld(true);
    const fp = convertCharacterSceneToUe5Core82(human.root, { profile: 'fp-view-68', eyeAnchorM: eye.toArray() });
    const baked = bakeFirstPersonClip(human.root, human.skeleton.skeleton, clip!, fp.root, fp.skeleton, {
      fps: 30,
      view,
      weapon: { side: 'R', socket, aim: AIM, parts: PARTS },
    });
    expect(baked.tracks.some((t) => t.name.startsWith('root.'))).toBe(false);

    const src = byName(human.skeleton.skeleton);
    const dst = byName(fp.skeleton);
    const restTurn = (n: string) => quat(src.get(n)!).invert().multiply(quat(dst.get(n)!));
    const rest = new Map(['hand_l', 'hand_r', 'index_03_r'].map((n) => [n, restTurn(n)]));
    const frame = weaponJointFrame(AIM, PARTS);
    const times = baked.tracks[0].times;
    for (const time of [times[0], times[Math.floor(times.length * 0.4)], times[times.length - 1]]) {
      applyClipAtTime(human.root, clip!, time);
      applyClipAtTime(fp.root, baked, time);
      human.root.updateMatrixWorld(true);
      fp.root.updateMatrixWorld(true);
      for (const [n, turn] of rest) {
        expect(pos(dst.get(n)!).applyMatrix4(view).distanceTo(pos(src.get(n)!)) * MM).toBeLessThan(0.5);
        expect(quat(dst.get(n)!).angleTo(new Quaternion().setFromRotationMatrix(view).invert().multiply(quat(src.get(n)!)).multiply(turn)) * DEG).toBeLessThan(0.1);
      }
      // The grip point and barrel of a weapon held in the socket, against the weapon joint.
      const held = src.get('hand_r')!.matrixWorld.clone().multiply(new Matrix4().compose(new Vector3(...socket.position), new Quaternion(...socket.quaternion), new Vector3(1, 1, 1)));
      const joint = dst.get('weapon_r')!;
      expect(frame.position.clone().applyMatrix4(held).distanceTo(pos(joint).applyMatrix4(view)) * MM).toBeLessThan(0.1);
      const barrel = new Vector3(...AIM.axis).transformDirection(held);
      const z = new Vector3(0, 0, 1).applyQuaternion(quat(joint)).transformDirection(view);
      expect(barrel.angleTo(z) * DEG).toBeLessThan(0.1);
    }
    rig.reset();

    const clean = convertCharacterSceneToUe5Core82(human.root, { profile: 'fp-view-68', eyeAnchorM: eye.toArray() });
    const glb = await exportSkeletonOnlyClipsGlb(clean.skeleton, [{ clip: baked }], { rig: 'fp-view-68', fps: 30, referenceSkeleton: clean.skeleton });
    const audit = await auditGlbAnimation(glb, { targetRig: 'fp-view-68', fps: 30 });
    expect(audit.issues.filter((i) => i.severity === 'error')).toEqual([]);
  }, 60_000);

  it('reads a grip made on a UE5 hand as the same hold on this hand', () => {
    const core = convertCharacterSceneToUe5Core82(human.root, { profile: 'ue5-core-82' });
    expect(hasUe5HandAxes(core.skeleton, 'R')).toBe(true);
    expect(hasUe5HandAxes(human.skeleton.skeleton, 'R')).toBe(basis === 'metahuman');
    const bend = (n: string, a: number) => byName(core.skeleton).get(n)!.quaternion.clone().multiply(new Quaternion().setFromAxisAngle(new Vector3(0, 0, 1), a));
    const fingers = Object.fromEntries(
      ['index_01_r', 'index_02_r', 'index_03_r', 'thumb_01_r', 'pinky_02_r'].map((n, i) => [n, bend(n, 0.3 + i * 0.1).toArray() as [number, number, number, number]]),
    );
    const grip = {
      side: 'R' as const,
      handAxes: 'ue5' as const,
      socket: { position: [0.03, -0.05, 0.02] as [number, number, number], quaternion: new Quaternion(0.1, 0.6, 0.2, 0.7).normalize().toArray() as [number, number, number, number] },
      fingerQuaternions: fingers,
    };
    const own = gripForHandAxes(grip, human.skeleton.skeleton);
    const hold = (skeleton: Skeleton, root: Object3D, g: Pick<typeof grip, 'socket' | 'fingerQuaternions'>) => {
      const bones = byName(skeleton);
      const keep = new Map(skeleton.bones.map((b) => [b, b.quaternion.clone()]));
      for (const [n, q] of Object.entries(g.fingerQuaternions)) bones.get(n)!.quaternion.set(...q);
      root.updateMatrixWorld(true);
      const held = bones.get('hand_r')!.matrixWorld.clone().multiply(new Matrix4().compose(new Vector3(...g.socket.position), new Quaternion(...g.socket.quaternion), new Vector3(1, 1, 1)));
      const at = [...['index_03_r', 'pinky_03_r', 'thumb_02_r'].map((n) => pos(bones.get(n)!)), new Vector3(0, 0, 0.5).applyMatrix4(held)];
      for (const [b, q] of keep) b.quaternion.copy(q);
      root.updateMatrixWorld(true);
      return at;
    };
    const a = hold(core.skeleton, core.root, grip);
    const b = hold(human.skeleton.skeleton, human.root, own);
    a.forEach((p, i) => expect(p.distanceTo(b[i]) * MM).toBeLessThan(0.2));
  });

  it('carries imported arm clips, whose shoulders slide, without moving the knuckles', () => {
    const rig = createParahumanControlRig(human);
    const eye = human.getEyeAnchorRest(new Vector3());
    const { clip } = runMotion(buildFpsStarterTemplate('fps_rifle_reload', { inlineAnchor: true }), rig, {
      bake: true,
      weaponIk: { eyeAnchorRest: eye, camera: defaultFpsCameraConfig() },
    });
    rig.reset();
    human.root.updateMatrixWorld(true);
    // Arms of another length stand in for the character that will play the clip.
    const arms = buildCanonicalUe5Skeleton('fp-view-68', 1.08);
    const moved = retargetFirstPersonArms(human.root, human.skeleton.skeleton, [clip!], arms.skeleton, {
      sourceForward: '+Z',
      sourceEye: eye.toArray(),
      targetEye: [0, 0, 0],
      fps: 30,
    }).clips[0];
    expect(moved.tracks.some((t) => t.name === 'upperarm_r.position')).toBe(true);
    const fp = buildCanonicalUe5Skeleton('fp-view-68', 1.08);
    const view = firstPersonViewMatrix(new Vector3(), defaultFpsCameraConfig());
    const baked = bakeFirstPersonClip(arms.root, arms.skeleton, moved, fp.root, fp.skeleton, { fps: 30, view });
    const src = byName(human.skeleton.skeleton);
    const times = baked.tracks[0].times;
    for (const time of [times[0], times[times.length >> 1], times[times.length - 1]]) {
      applyClipAtTime(human.root, clip!, time);
      applyClipAtTime(fp.root, baked, time);
      human.root.updateMatrixWorld(true);
      fp.root.updateMatrixWorld(true);
      for (const n of ['middle_01_r', 'middle_01_l']) {
        expect(pos(fp.bonesByName.get(n)!).add(eye).distanceTo(pos(src.get(n)!)) * MM).toBeLessThan(1);
      }
    }
    rig.reset();
  });

  it('can be solved on again from the exported arms alone', () => {
    const eye = human.getEyeAnchorRest(new Vector3());
    const fp = convertCharacterSceneToUe5Core82(human.root, { profile: 'fp-view-68', eyeAnchorM: eye.toArray() });
    fp.root.position.copy(eye);
    fp.root.updateMatrixWorld(true);
    const rest = fitParahumanRestToSkeleton(human, fp.skeleton, { positionsOnly: true });
    expect(rest).not.toBeNull();
    const rig = createParahumanControlRig(human, { restTransforms: rest! });
    rig.reset();
    for (const n of ['upperarm_r', 'hand_r', 'hand_l']) {
      expect(rig.bonePosition(n).distanceTo(pos(byName(fp.skeleton).get(n)!)) * MM).toBeLessThan(0.1);
    }
  });

  it('fits a full-body ue5-core-82 skeleton by position (tall proportions + eye_l/eye_r)', () => {
    const tallUe5 = buildCanonicalUe5Skeleton('ue5-core-82', 1.12);
    const rest = fitParahumanRestToSkeleton(human, tallUe5.skeleton, { positionsOnly: true });
    expect(rest).not.toBeNull();
    const rig = createParahumanControlRig(human, { restTransforms: rest! });
    rig.reset();
    for (const n of ['pelvis', 'thigh_l', 'calf_l', 'foot_l', 'hand_r']) {
      expect(rig.bonePosition(n).distanceTo(pos(tallUe5.bonesByName.get(n)!)) * MM).toBeLessThan(0.1);
    }
  });

  it('adaptively subdivides fast melee wrist snaps to keep weapon_r chord-sagitta under 1.5 mm', () => {
    const eye = human.getEyeAnchorRest(new Vector3());
    const fp = convertCharacterSceneToUe5Core82(human.root, { profile: 'fp-view-68', eyeAnchorM: eye.toArray() });
    const view = firstPersonViewMatrix(eye, defaultFpsCameraConfig());
    const srcBones = byName(human.skeleton.skeleton);
    const elbow = srcBones.get('lowerarm_r')!;
    const q0 = elbow.quaternion.clone();
    const q1 = q0.clone().multiply(new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), (120 * Math.PI) / 180));
    const snapClip = new AnimationClip('FastSlashSnap', 0.05, [
      new QuaternionKeyframeTrack('lowerarm_r.quaternion', [0, 0.05], [q0.x, q0.y, q0.z, q0.w, q1.x, q1.y, q1.z, q1.w]),
    ]);
    const baked = bakeFirstPersonClip(human.root, human.skeleton.skeleton, snapClip, fp.root, fp.skeleton, {
      fps: 30,
      view,
    });
    const weaponPosTrack = baked.tracks.find((t) => t.name === 'weapon_r.position')!;
    // Uniform 30 fps over 0.05 s is only 2–3 frames; adaptive subdivision must add intermediate keys.
    expect(weaponPosTrack.times.length).toBeGreaterThan(3);

    // Measure mid-interval chord error between linearly interpolated weapon_r and true FK hand_r palm.
    const fpBones = byName(fp.skeleton);
    applyClipAtTime(fp.root, baked, 0);
    fp.root.updateMatrixWorld(true);
    const handToWeaponDist = pos(fpBones.get('hand_r')!).distanceTo(pos(fpBones.get('weapon_r')!));
    for (let i = 1; i <= 20; i++) {
      const t = (0.05 * i) / 20;
      applyClipAtTime(fp.root, baked, t);
      fp.root.updateMatrixWorld(true);
      const curDist = pos(fpBones.get('hand_r')!).distanceTo(pos(fpBones.get('weapon_r')!));
      expect(Math.abs(curDist - handToWeaponDist) * MM).toBeLessThan(1.0);
    }
  });
});
