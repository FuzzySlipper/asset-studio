import { beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import {
  createHuman,
  presetParams,
  quantizeSkinWeightsMax4,
  type HumanModel,
} from '@asset-studio/parahuman';
import { initMpfbPacksFromDir } from '../../parahuman/src/node.js';
import { createParahumanControlRig } from '../src/parahuman.js';
import {
  applyWeaponMovingParts,
  applyWeaponRigFingerGrip,
  buildEdgeLeadingSwingKeys,
  buildFigure8WeaponSwayKeys,
  buildFpsStarterPack,
  buildFpsStarterTemplate,
  buildFpsWeaponProxy,
  buildRecoilWeaponKickKeys,
  compileMotion,
  createWeaponRigGizmo,
  defaultFpsCameraConfig,
  defaultFpsPropConfig,
  defaultWeaponAimFrame,
  detectCandidateMovingParts,
  DIGIT_BONE_NAMES,
  ease,
  evaluateSpecWeaponPartPhases,
  exportSkeletonOnlyClipsGlb,
  flipWeaponCuttingEdge,
  FPS_STARTER_ANCHORS,
  FPS_STARTER_TEMPLATES,
  frameTimes,
  HAND_GRIP_PRESETS,
  handGripControls,
  inlineAnchorPoseIntoSpec,
  inspectFpsMeshCoverage,
  inspectWeaponAim,
  MOTION_POSE_SCHEMA,
  MOTION_SPEC_SCHEMA,
  mountPropWithGrip,
  MPFB_57_FPS_BONE_SPECS,
  normalizeBakeRigProfile,
  parseAspectRatio,
  parseAxisShorthand,
  parseSocketDocument,
  parseWeaponPartsDocument,
  phaseWarpedDuration,
  offHandLockWarnings,
  postSolveTargetGlbOffHandLock,
  resolveFpsEyePositionFromBase,
  resolvePreviewViews,
  resolveWeaponPartOffHandGrip,
  runMotion,
  solveEdgeLeadingWeaponQuat,
  solveHandToCameraBearing,
  solveOffHandSocketLockPose,
  solveWeaponInCameraSpace,
  stageMotionSpecForFps,
  validateFpsMotion,
  validateGlbFpsMotion,
  warpPhaseTime,
  WEAPON_RIG_SCHEMA,
  type ControlRig,
  type MotionPoseSpec,
  type MotionSpec,
  type WeaponMetadataSpec,
} from '../src/authoring/index.js';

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

const PACKS = path.resolve(process.cwd(), 'packages/parahuman-data/packs');
const hasPacks = fs.existsSync(path.join(PACKS, 'mesh.aspack'));

function parseGlbJson(buf: ArrayBuffer): Record<string, any> {
  const view = new DataView(buf);
  expect(view.getUint32(0, true)).toBe(0x46546c67);
  const jsonLen = view.getUint32(12, true);
  const text = new TextDecoder().decode(new Uint8Array(buf, 20, jsonLen));
  return JSON.parse(text);
}

describe('First-person motion authoring & export (Tier 1-3)', () => {
  it('retains serialized inverse binds by joint name and recomputes stale ones', async () => {
    const root = new THREE.Bone(), child = new THREE.Bone();
    root.name = 'pelvis';
    child.name = 'spine_01';
    child.position.y = 0.25;
    root.position.y = 1;
    root.add(child);
    root.updateMatrixWorld(true);
    const src = new THREE.Skeleton([root, child]);
    const ref = new THREE.Skeleton([child, root]);
    const authored = Math.fround(-1.2500006);
    ref.boneInverses[0].elements[13] = authored;
    ref.boneInverses[1].identity();
    const clip = new THREE.AnimationClip('step', 1, [
      new THREE.VectorKeyframeTrack('pelvis.position', [0, 1], [0, 1, 0, 0, 1, 0.5]),
    ]);
    const bytes = await exportSkeletonOnlyClipsGlb(src, [{ clip }], { rig: 'mpfb-123', referenceSkeleton: ref });
    const gltf = parseGlbJson(bytes);
    const accessor = gltf.accessors[gltf.skins[0].inverseBindMatrices];
    const bin = 28 + new DataView(bytes).getUint32(12, true);
    const matrices = new Float32Array(bytes, bin + gltf.bufferViews[accessor.bufferView].byteOffset + (accessor.byteOffset ?? 0), 32);
    expect(matrices[13]).toBe(-1);
    expect(matrices[29]).toBe(authored);
  });

  it('preserves exact reference rest after fitting, without substituting a different rig', async () => {
    const makeRig = (height: number, eyeName: string) => {
      const pelvis = new THREE.Bone(), eye = new THREE.Bone();
      pelvis.name = 'pelvis';
      pelvis.position.y = height;
      eye.name = eyeName;
      eye.userData.name = 'eye.L';
      pelvis.add(eye);
      pelvis.updateMatrixWorld(true);
      return new THREE.Skeleton([pelvis, eye]);
    };
    const source = makeRig(1, 'eye.L');
    const track = new THREE.VectorKeyframeTrack('pelvis.position', [0, 1], [0, 1, 0, 0, 1, 0.5]);
    const clip = new THREE.AnimationClip('step', 1, [track]);
    const bakedHeight = async (height: number) => {
      const referenceSkeleton = makeRig(height, 'eyeL');
      const glb = await exportSkeletonOnlyClipsGlb(source, [{ clip }], { rig: 'mpfb-123', referenceSkeleton });
      return parseGlbJson(glb).nodes.find((n: { name: string }) => n.name === 'pelvis').translation[1];
    };
    expect(await bakedHeight(1.0000001)).toBe(1.0000001);
    expect(await bakedHeight(1.1)).toBe(1);
  });

  it('defines exact 57-bone mpfb-57-fps skeleton profile matching rusty-parahuman and fps+side preview views', () => {
    expect(MPFB_57_FPS_BONE_SPECS.length).toBe(57);
    const ordered = MPFB_57_FPS_BONE_SPECS.map((s) => s.name);
    const names = new Set(ordered);
    expect(names.size).toBe(57);
    // Keeps all 4 MPFB2 spine bones (`spine_01..04`)
    expect(ordered.slice(0, 7)).toEqual(['pelvis', 'spine_01', 'spine_02', 'spine_03', 'spine_04', 'neck_01', 'head']);
    // `hand_l` precedes `lowerarm_twist_01_l`, and `middle_01_l` precedes `index_01_l` & `thumb_01_l`
    expect(ordered.indexOf('hand_l')).toBeLessThan(ordered.indexOf('lowerarm_twist_01_l'));
    expect(ordered.indexOf('middle_01_l')).toBeLessThan(ordered.indexOf('index_01_l'));
    expect(ordered.indexOf('index_01_l')).toBeLessThan(ordered.indexOf('thumb_01_l'));
    expect(normalizeBakeRigProfile('fps-56')).toBe('mpfb-57-fps');
    expect(normalizeBakeRigProfile('first-person')).toBe('mpfb-57-fps');
    expect(normalizeBakeRigProfile('mpfb-57-fps')).toBe('mpfb-57-fps');

    const views = resolvePreviewViews(['fps+side']);
    expect(views.map((v) => v.label)).toEqual(['fps', 'side']);
    expect(views[0].mode).toBe('fps');
  });

  it('quantizeSkinWeightsMax4 collapses 8-influence geometry to strict top-4 normalized weights', () => {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0], 3));
    g.setAttribute('skinIndex', new THREE.Uint16BufferAttribute([1, 2, 3, 4, 0, 1, 2, 3], 4));
    g.setAttribute('skinWeight', new THREE.Float32BufferAttribute([0.1, 0.05, 0.25, 0.15, 0.5, 0.3, 0.1, 0.1], 4));
    g.setAttribute('skinIndex1', new THREE.Uint16BufferAttribute([5, 6, 7, 8, 9, 10, 11, 12], 4));
    g.setAttribute('skinWeight1', new THREE.Float32BufferAttribute([0.3, 0.1, 0.05, 0.0, 0, 0, 0, 0], 4));

    const q = quantizeSkinWeightsMax4(g);
    expect(q.getAttribute('skinIndex1')).toBeUndefined();
    expect(q.getAttribute('skinWeight1')).toBeUndefined();
    const si = q.getAttribute('skinIndex');
    const sw = q.getAttribute('skinWeight');
    // Vertex 0 top 4 joints should be 5 (0.3), 3 (0.25), 4 (0.15), 1 or 6 (0.1)
    expect(si.getX(0)).toBe(5);
    expect(si.getY(0)).toBe(3);
    const sum0 = sw.getX(0) + sw.getY(0) + sw.getZ(0) + sw.getW(0);
    expect(sum0).toBeCloseTo(1.0, 5);
    q.dispose();
    g.dispose();
  });

  it('maps phase-warped playback cleanly across ClipMarks', () => {
    const spec: Pick<MotionSpec, 'duration' | 'marks'> = {
      duration: 1.0,
      marks: { start: 0.0, strike: 0.4, recover: 0.6, end: 1.0 },
    };
    const timing = { windup: 0.18, commit: 0.08, recovery: 0.3 };
    expect(phaseWarpedDuration(timing)).toBeCloseTo(0.56, 5);
    expect(warpPhaseTime(spec, 0, timing)).toBeCloseTo(0.0, 5);
    expect(warpPhaseTime(spec, 0.18, timing)).toBeCloseTo(0.4, 5);
    expect(warpPhaseTime(spec, 0.26, timing)).toBeCloseTo(0.6, 5);
    expect(warpPhaseTime(spec, 0.56, timing)).toBeCloseTo(1.0, 5);
  });

  describe.skipIf(!hasPacks)('Parahuman MPFB2 FPS rig integration', () => {
    let human: HumanModel;
    let rig: ControlRig;

    beforeAll(async () => {
      await initMpfbPacksFromDir(PACKS);
      human = createHuman({
        params: presetParams('mpfb-wayfarer'),
        surfaceMode: 'mannequin',
        quality: 'low',
        headless: true,
      });
      human.root.updateMatrixWorld(true);
      rig = createParahumanControlRig(human);
    });

    it('exposes FirstPersonAnchors and exports headless onlyVisible + maxWeights=4 GLB cleanly', async () => {
      const anchors = human.getFirstPersonAnchors();
      expect(anchors.eyeAnchorRest.y).toBeGreaterThan(1.3);
      expect(anchors.shoulderLRest.x).toBeGreaterThan(0.05);
      expect(anchors.shoulderRRest.x).toBeLessThan(-0.05);
      expect(anchors.palmR.quaternion.length()).toBeCloseTo(1, 4);

      const glb = await human.exportGLB({ onlyVisible: true, maxWeights: 4 });
      const doc = parseGlbJson(glb);
      expect(doc.meshes?.length ?? 0).toBeGreaterThan(0);
      for (const m of doc.meshes ?? []) {
        for (const p of m.primitives ?? []) {
          expect(p.attributes.JOINTS_1).toBeUndefined();
          expect(p.attributes.WEIGHTS_1).toBeUndefined();
        }
      }
    });

    it('supports hand.trigger, hand.thumb, named grip presets, and keepDigitsNeutral baking', () => {
      const pistol = handGripControls('R', 'pistol');
      expect(pistol['R.hand.trigger']).toBeLessThan(-0.5);
      expect(Object.keys(HAND_GRIP_PRESETS)).toContain('sword-hilt');
      expect(Object.keys(HAND_GRIP_PRESETS)).toContain('pinch-mag');

      const spec: MotionSpec = {
        schema: MOTION_SPEC_SCHEMA,
        rig: 'parahuman-mpfb-123-v1',
        name: 'Pistol Ready',
        duration: 0.6,
        fps: 20,
        marks: { start: 0, strike: 0.2, recover: 0.35, end: 0.6 },
        events: [{ time: 0.2, name: 'Cock' }],
        layers: [
          { track: 'R.arm.raise', keys: [[0, 62], [0.6, 62]] },
          { track: 'R.arm.direction', keys: [[0, 78], [0.6, 78]] },
          { track: 'R.elbow.bend', keys: [[0, 74], [0.6, 74]] },
          { track: 'R.hand.curl', keys: [[0, pistol['R.hand.curl']]] },
          { track: 'R.hand.trigger', keys: [[0, -0.78], [0.25, 0.45], [0.6, -0.78]] },
          { track: 'R.hand.thumb', keys: [[0, pistol['R.hand.thumb']]] },
        ],
      };

      const compiled = compileMotion(spec, rig);
      expect(compiled.errors).toEqual([]);

      const withDigits = runMotion(spec, rig, { bake: true, diagnostics: false });
      expect(withDigits.report.ok).toBe(true);
      expect(withDigits.clip?.tracks.some((t) => t.name.startsWith('index_02_r.'))).toBe(true);

      const neutralDigits = runMotion(spec, rig, { bake: true, diagnostics: false, keepDigitsNeutral: true });
      expect(neutralDigits.report.ok).toBe(true);
      expect(neutralDigits.clip?.tracks.some((t) => DIGIT_BONE_NAMES.has(t.name.split('.')[0]))).toBe(false);
    });

    it('solves camera-space hand IK and off-hand weapon socket lock within range limits', () => {
      const base = rig.stance('rest');
      const cam = defaultFpsCameraConfig();
      const eye = human.getEyeAnchorRest();
      const aimR = solveHandToCameraBearing(rig, 'R', 16, -13, 0.36, base, cam, eye);
      expect(aimR.errorMm).toBeLessThan(20);
      expect(aimR.eyeClearanceM).toBeGreaterThan(0.24);

      // Two-handed centerline guard (+6° right, -15° down, 0.30 m from eye) -> left hand locks cleanly onto hilt/pistol
      const twoHandR = solveHandToCameraBearing(rig, 'R', 6, -15, 0.30, base, cam, eye);
      expect(twoHandR.errorMm).toBeLessThan(20);
      const merged = { ...base, ...twoHandR.controls };
      const sword = defaultFpsPropConfig('sword');
      const swordLock = solveOffHandSocketLockPose(rig, sword, merged, cam, eye);
      expect(swordLock.errorMm).toBeLessThan(25);
      expect(swordLock.eyeClearanceM).toBeGreaterThan(0.22);

      const pistol = defaultFpsPropConfig('pistol');
      const pistolLock = solveOffHandSocketLockPose(rig, pistol, merged, cam, eye);
      expect(pistolLock.errorMm).toBeLessThan(25);
      expect(pistolLock.eyeClearanceM).toBeGreaterThan(0.22);
    });

    it('stages a 3rd-person spec into FPS space, validates FPS clearance, and packs fps-56 skeleton-only GLB', async () => {
      const roughSpec: MotionSpec = {
        schema: MOTION_SPEC_SCHEMA,
        rig: 'parahuman-mpfb-123-v1',
        name: 'Slash Draft',
        duration: 0.8,
        fps: 20,
        marks: { start: 0, strike: 0.3, recover: 0.5, end: 0.8 },
        events: [{ time: 0.35, name: 'Hit' }],
        layers: [
          { track: 'pelvis.height', keys: [[0, -0.35], [0.8, -0.35]] },
          { track: 'spine.bend', keys: [[0, 45], [0.8, 45]] },
          { track: 'R.arm.raise', keys: [[0, 30], [0.3, 110], [0.55, 50], [0.8, 30]] },
          { track: 'R.arm.direction', keys: [[0, -45], [0.3, 15], [0.55, 105], [0.8, -45]] },
          { track: 'R.elbow.bend', keys: [[0, 30], [0.3, 70], [0.55, 45], [0.8, 30]] },
        ],
      };

      const staged = stageMotionSpecForFps(roughSpec, rig, {
        eyeAnchorRest: human.getEyeAnchorRest(),
      });
      expect(staged.stats.activeTracks).toBeGreaterThan(0);
      expect(staged.stats.minElbowClearanceM).toBeGreaterThan(0.24);
      // Lower body & pelvis crouch must be stripped
      expect(staged.spec.layers.some((l) => 'track' in l && l.track === 'pelvis.height')).toBe(false);

      const fpsReport = validateFpsMotion(staged.spec, rig, {
        eyeAnchorRest: human.getEyeAnchorRest(),
        prop: defaultFpsPropConfig('sword'),
      });
      expect(fpsReport.ok).toBe(true);
      expect(fpsReport.handR.onScreenPct).toBeGreaterThan(50);
      expect(fpsReport.weaponArc.length).toBeGreaterThan(2);

      // Bake multi-clip compact mpfb-57-fps skeleton-only pack GLB
      const { clip: clip1 } = runMotion(staged.spec, rig, { bake: true, diagnostics: false });
      const { clip: clip2 } = runMotion(
        { ...staged.spec, id: 'slash-alt', name: 'Slash Alt' },
        rig,
        { bake: true, diagnostics: false },
      );
      expect(clip1).toBeDefined();
      expect(clip2).toBeDefined();

      rig.reset();
      human.root.updateMatrixWorld(true);
      const packGlb = await exportSkeletonOnlyClipsGlb(
        human.skeleton.skeleton,
        [
          { clip: clip1!, extras: { id: 'slash-draft', marks: staged.spec.marks, events: staged.spec.events } },
          { clip: clip2!, extras: { id: 'slash-alt' } },
        ],
        { rig: 'mpfb-57-fps' },
      );
      expect(packGlb.byteLength).toBeLessThan(200_000); // compact: << 1.6 MB mesh GLB
      const doc = parseGlbJson(packGlb);
      expect(doc.meshes).toBeUndefined();
      expect(doc.asset?.extras?.rigProfile).toBe('mpfb-57-fps');
      expect(doc.asset?.extras?.boneCount).toBe(57);
      const nodes = (doc.nodes ?? []) as Array<{ name?: string; children?: number[] }>;
      const nodeNames = nodes.map((n) => n.name).filter((n): n is string => Boolean(n && n !== 'ParahumanMPFB57FPSRig'));
      expect(nodeNames.length).toBe(57);
      expect(new Set(nodeNames)).toEqual(new Set(MPFB_57_FPS_BONE_SPECS.map((s) => s.name)));
      // Verify exact child order on multi-child hubs (`lowerarm_l` -> hand before twists, `hand_l` -> middle first)
      const lowerL = nodes.find((n) => n.name === 'lowerarm_l');
      expect((lowerL?.children ?? []).map((i) => nodes[i]?.name)).toEqual([
        'hand_l',
        'lowerarm_twist_01_l',
        'lowerarm_twist_02_l',
      ]);
      const handL = nodes.find((n) => n.name === 'hand_l');
      expect((handL?.children ?? []).map((i) => nodes[i]?.name)).toEqual([
        'middle_01_l',
        'index_01_l',
        'ring_01_l',
        'pinky_01_l',
        'thumb_01_l',
      ]);
      expect(doc.animations?.length).toBe(2);
      expect(doc.animations?.[0]?.extras?.marks?.strike).toBe(0.3);
      expect(doc.animations?.[0]?.extras?.events?.[0]?.name).toBe('Hit');
      expect((doc as { skins?: Array<{ joints: number[] }> }).skins?.[0]?.joints?.length).toBe(57);
    }, 20_000);

    it('preserves sub-frame 20ms flick keys and mark/event timestamps at 30fps bake (no aliasing drop)', () => {
      const flickSpec: MotionSpec = {
        schema: MOTION_SPEC_SCHEMA,
        rig: 'parahuman-mpfb-123-v1',
        name: 'Wrist_Flick_30fps',
        fps: 30,
        duration: 0.5,
        stance: 'relaxed',
        marks: { start: 0, strike: 0.25, recover: 0.26, end: 0.5 },
        events: [{ time: 0.25, name: 'Hit' }],
        layers: [
          {
            track: 'R.wrist.bend',
            ease: 'linear',
            keys: [
              [0.0, 0],
              [0.24, 0],
              [0.25, 18],
              [0.26, 0],
              [0.5, 0],
            ],
          },
        ],
      };
      const compiled = compileMotion(flickSpec, rig);
      expect(compiled.errors).toEqual([]);
      const times = frameTimes(compiled);
      expect(times.some((t) => Math.abs(t - 0.25) < 1e-4)).toBe(true);

      const { report, clip, frames } = runMotion(flickSpec, rig, { bake: true });
      expect(report.ok).toBe(true);
      expect(clip).toBeDefined();
      expect(clip!.tracks.some((tr) => tr.name === 'hand_r.quaternion')).toBe(true);
      const peakFrame = frames!.find((f) => Math.abs(f.t - 0.25) < 1e-4);
      expect(peakFrame).toBeDefined();
      expect(peakFrame!.values['R.wrist.bend']).toBeCloseTo(18, 1);
    });

    it('inherits shared motion-pose/1 anchor and solves 6-DOF weaponIk aimed at the crosshair when asked to', () => {
      const readyAnchor: MotionPoseSpec = {
        schema: MOTION_POSE_SCHEMA,
        rig: 'parahuman-mpfb-123-v1',
        name: 'Rifle_Ready',
        stance: 'relaxed',
        weaponIk: {
          R: { pos: [16, -13, 0.44], aim: 'crosshair', rollDeg: 0, elbowDrop: 0.45 },
        },
      };
      const recoilChild: MotionSpec = {
        schema: MOTION_SPEC_SCHEMA,
        rig: 'parahuman-mpfb-123-v1',
        name: 'Rifle_Fire_Delta',
        fps: 30,
        duration: 0.35,
        marks: { start: 0, strike: 0.04, recover: 0.16, end: 0.35 },
        layers: [
          {
            weaponIk: 'R',
            mode: 'add',
            keys: [
              { t: 0.0, pos: [0, 0, 0], aim: [0, 0], rollDeg: 0, ease: 'snapOut' },
              { t: 0.05, pos: [0, 2.5, -0.05], aim: [0, 7], rollDeg: -3, ease: 'backOut' },
              { t: 0.35, pos: [0, 0, 0], aim: [0, 0], rollDeg: 0 },
            ],
          },
        ],
      };

      const inlined = inlineAnchorPoseIntoSpec(recoilChild, readyAnchor, rig);
      const anchors = human.getFirstPersonAnchors();
      const palmR = anchors.palmR;
      const palmSocket = {
        position: [palmR.localPosition.x, palmR.localPosition.y, palmR.localPosition.z] as [number, number, number],
        quaternion: [palmR.localQuaternion.x, palmR.localQuaternion.y, palmR.localQuaternion.z, palmR.localQuaternion.w] as [number, number, number, number],
      };
      const aimFrame = defaultWeaponAimFrame('rifle', 0.86);
      const handBone = human.skeleton.skeleton.bones.find((b) => b.name === 'hand_r')!;
      const rifleMesh = buildFpsWeaponProxy(defaultFpsPropConfig('rifle'));
      const mounted = mountPropWithGrip(handBone, rifleMesh, palmSocket);

      try {
        const cam = defaultFpsCameraConfig({ fovDeg: 75, aspect: 16 / 9, nearM: 0.05 });
        const { report, frames } = runMotion(inlined, rig, {
          bake: true,
          weaponIk: {
            camera: cam,
            eyeAnchorRest: human.getEyeAnchorRest(),
            socket: palmSocket,
            aimFrame,
          },
        });
        expect(report.ok).toBe(true);
        expect(report.weaponIk?.frames).toBeGreaterThan(5);
        expect(report.weaponIk!.maxPosErrorMm).toBeLessThan(15);
        expect(report.weaponIk!.maxRotErrorDeg).toBeLessThan(5);

        // Pose at t=0 (ready anchor) and verify barrel points straight at the crosshair!
        rig.apply(frames![0].values, frames![0].values);
        human.root.updateMatrixWorld(true);
        const eye = human.getEyeAnchorRest().clone().add(new THREE.Vector3(...cam.eyeOffset));
        const aimT0 = inspectWeaponAim(mounted, aimFrame, eye, cam);
        expect(Math.abs(aimT0.aimYawDeg)).toBeLessThan(4);
        expect(Math.abs(aimT0.aimPitchDeg)).toBeLessThan(4);
        expect(Math.abs(aimT0.rollDeg)).toBeLessThan(6);

        // Pose at t=0.05 (recoil peak) and verify muzzle visibly kicked upward by ~+7°!
        const peakF = frames!.find((f) => Math.abs(f.t - 0.05) < 0.01)!;
        rig.apply(peakF.values, peakF.values);
        human.root.updateMatrixWorld(true);
        const aimPeak = inspectWeaponAim(mounted, aimFrame, eye, cam);
        expect(aimPeak.aimPitchDeg).toBeGreaterThan(aimT0.aimPitchDeg + 4);
      } finally {
        mounted.removeFromParent();
        rig.reset();
        human.root.updateMatrixWorld(true);
      }
    }, 20_000);

    it('compiles all 12 FPS starter templates cleanly and solves rifle/shotgun/pistol templates', () => {
      const pack = buildFpsStarterPack('all', { inlineAnchor: true });
      expect(pack.anchors.length).toBe(4);
      expect(pack.specs.length).toBe(12);
      for (const entry of pack.specs) {
        const compiled = compileMotion(entry.spec, rig);
        expect(compiled.errors, `template ${entry.id}`).toEqual([]);
        expect(compiled.weaponIkChannels.length).toBeGreaterThanOrEqual(2); // anchor + additive layer
      }

      // Solve fps_rifle_fire & fps_shotgun_fire through 6-DOF weaponIk and confirm clean convergence
      const anchors = human.getFirstPersonAnchors();
      const palmR = anchors.palmR;
      const palmSocket = {
        position: [palmR.localPosition.x, palmR.localPosition.y, palmR.localPosition.z] as [number, number, number],
        quaternion: [palmR.localQuaternion.x, palmR.localQuaternion.y, palmR.localQuaternion.z, palmR.localQuaternion.w] as [number, number, number, number],
      };
      const cam = defaultFpsCameraConfig({ fovDeg: 80, aspect: 16 / 9, nearM: 0.05 });
      for (const tid of ['fps_rifle_idle', 'fps_rifle_fire', 'fps_shotgun_fire', 'fps_pistol_fire'] as const) {
        const spec = buildFpsStarterTemplate(tid, { inlineAnchor: true });
        const { report } = runMotion(spec, rig, {
          bake: true,
          weaponIk: {
            camera: cam,
            eyeAnchorRest: human.getEyeAnchorRest(),
            socket: palmSocket,
            aimFrame: defaultWeaponAimFrame(tid.includes('pistol') ? 'pistol' : 'rifle', 0.8),
          },
        });
        expect(report.ok, tid).toBe(true);
        expect(report.weaponIk?.frames ?? 0, tid).toBeGreaterThan(5);
        expect(report.weaponIk?.maxRotErrorDeg ?? 999, tid).toBeLessThan(8);
      }
    }, 20_000);

    it('keeps thumb distal flexion anatomical (<= 55 deg) when hand.curl and hand.thumb stack at 0.8-1.0', () => {
      rig.reset();
      const thumbR03 = human.root.getObjectByName('thumb_03_r')!;
      const thumbL03 = human.root.getObjectByName('thumb_03_l')!;
      expect(thumbR03).toBeTruthy();
      expect(thumbL03).toBeTruthy();
      const restR = thumbR03.quaternion.clone();
      const restL = thumbL03.quaternion.clone();

      for (const [curl, thumb] of [
        [0.92, 0.85],
        [1.0, 1.0],
      ] as const) {
        rig.reset();
        rig.apply({
          ...rig.stance('rest'),
          'R.hand.curl': curl,
          'R.hand.thumb': thumb,
          'L.hand.curl': curl,
          'L.hand.thumb': thumb,
        });
        const degR = (thumbR03.quaternion.angleTo(restR) * 180) / Math.PI;
        const degL = (thumbL03.quaternion.angleTo(restL) * 180) / Math.PI;
        expect(degR).toBeGreaterThan(36);
        expect(degR).toBeLessThanOrEqual(56);
        expect(degL).toBeGreaterThan(36);
        expect(degL).toBeLessThanOrEqual(56);
      }
      rig.reset();
    });
  });

  describe('weapon-rig/1, fps-context/1, barrel aim & mesh occlusion diagnostics', () => {
    it('parses axis shorthands, aspect ratios, Tales Euler sockets, and eyeHeightM + fpsOffset math', () => {
      expect(parseAxisShorthand('+Z')).toEqual([0, 0, 1]);
      expect(parseAxisShorthand('-Y')).toEqual([0, -1, 0]);
      expect(parseAxisShorthand('0,0,2')).toEqual([0, 0, 1]);
      expect(parseAspectRatio('16:9')).toBeCloseTo(16 / 9, 4);
      expect(parseAspectRatio('21:9')).toBeCloseTo(21 / 9, 4);

      const talesSocket = parseSocketDocument({
        figure: {
          sockets: {
            hand_r: { offset: [0, 0.06, 0.02], rotation: [-58, 22, -130] },
          },
        },
      });
      expect(talesSocket).not.toBeNull();
      expect(talesSocket!.side).toBe('R');
      expect(talesSocket!.socket.position).toEqual([0, 0.06, 0.02]);
      const qLen = Math.hypot(...talesSocket!.socket.quaternion);
      expect(qLen).toBeCloseTo(1, 4);

      const wrSocket = parseSocketDocument({
        schema: WEAPON_RIG_SCHEMA,
        recipe: 'longarm',
        side: 'R',
        handBone: 'hand_r',
        socket: { position: [0.01, 0.02, 0.03], quaternion: [0, 0, 0, 1] },
        aim: { origin: [0, 0, 0], axis: [0, 0, 1], up: [0, 1, 0], muzzle: [0, 0, 0.65] },
      });
      expect(wrSocket?.aim?.axis).toEqual([0, 0, 1]);

      // Verify eyeHeightM + fpsOffset: [right, up, forward] convention matches Tales body shift:
      // Lowering a tall bot by up = -0.40 and pulling it back by forward = -0.28 moves the camera eye
      // UP by +0.40 and FORWARD by +0.28 relative to the bot.
      const eye = resolveFpsEyePositionFromBase(new THREE.Vector3(0, 1.5, 0.08), {
        ...defaultFpsCameraConfig(),
        eyeOffset: [0, 0, 0],
        eyeHeightM: 1.32,
        fpsOffset: [0.05, -0.4, -0.28],
      });
      expect(eye.x).toBeCloseTo(0.05, 4);
      expect(eye.y).toBeCloseTo(1.72, 4);
      expect(eye.z).toBeCloseTo(0.36, 4);
    });

    it('detects barrel aim yaw/pitch/roll misalignment and center crosshair mesh occlusion', () => {
      const cam = defaultFpsCameraConfig({ fovDeg: 90, aspect: 16 / 9, nearM: 0.05, eyeOffset: [0, 0, 0] });
      const eye = new THREE.Vector3(0, 1.5, 0);
      const aimFrame = defaultWeaponAimFrame('rifle', 0.8);

      // Case 1: Clean lower-right rifle pointing straight ahead (+Z)
      const rootGood = new THREE.Group();
      const headGood = new THREE.Bone();
      headGood.name = 'head';
      headGood.position.set(0, 1.44, -0.08);
      const handRGood = new THREE.Bone();
      handRGood.name = 'hand_r';
      handRGood.position.set(-0.22, 1.30, 0.35);
      rootGood.add(headGood, handRGood);
      const rifleGood = buildFpsWeaponProxy(defaultFpsPropConfig('rifle'));
      handRGood.add(rifleGood);
      rootGood.updateMatrixWorld(true);

      const aimGood = inspectWeaponAim(rifleGood, aimFrame, eye, cam);
      expect(Math.abs(aimGood.aimYawDeg)).toBeLessThan(1);
      expect(Math.abs(aimGood.aimPitchDeg)).toBeLessThan(1);
      expect(Math.abs(aimGood.rollDeg)).toBeLessThan(1);

      const covGood = inspectFpsMeshCoverage(rootGood, eye, cam, { weaponObject: rifleGood });
      expect(covGood.centerConeOccluded).toBe(false);
      expect(covGood.weaponCoveragePct).toBeGreaterThan(0);

      const repGood = validateGlbFpsMotion(rootGood, undefined, {
        camera: cam,
        eyeAnchorRest: eye,
        mountedPropObject: rifleGood,
        weaponAimFrame: aimFrame,
        clipName: 'FPS_Idle',
      });
      expect(repGood.ok).toBe(true);
      expect(repGood.weaponAim?.meanAimYawDeg).toBeCloseTo(0, 0);

      // Case 2: Misaligned rifle skewed ~22° left across the center crosshair and rolled 35°
      const rootBad = new THREE.Group();
      const handRBad = new THREE.Bone();
      handRBad.name = 'hand_r';
      handRBad.position.set(-0.08, 1.45, 0.22);
      handRBad.rotation.set(0, (22 * Math.PI) / 180, (35 * Math.PI) / 180, 'YXZ');
      rootBad.add(handRBad);
      const rifleBad = buildFpsWeaponProxy(defaultFpsPropConfig('rifle'));
      handRBad.add(rifleBad);
      rootBad.updateMatrixWorld(true);

      const aimBad = inspectWeaponAim(rifleBad, aimFrame, eye, cam);
      expect(aimBad.aimYawDeg).toBeLessThan(-18);
      expect(Math.abs(aimBad.rollDeg)).toBeGreaterThan(25);

      const repBad = validateGlbFpsMotion(rootBad, undefined, {
        camera: cam,
        eyeAnchorRest: eye,
        mountedPropObject: rifleBad,
        weaponAimFrame: aimFrame,
        clipName: 'FPS_Rifle_Ads',
      });
      expect(repBad.ok).toBe(false);
      expect(repBad.issues.some((i) => i.part === 'weapon_aim')).toBe(true);

      // At the hip the same direction is nobody's business: the shot is a raycast from the view's centre.
      const repHip = validateGlbFpsMotion(rootBad, undefined, {
        camera: cam,
        eyeAnchorRest: eye,
        mountedPropObject: rifleBad,
        weaponAimFrame: aimFrame,
        clipName: 'FPS_Idle',
      });
      expect(repHip.issues.some((i) => i.part === 'weapon_aim')).toBe(false);
    });

    describe('Piece 3: expressive eases, exact 30fps bake sampling, anchor poses & 6-DOF weaponIk', () => {
    it('evaluates named FPS curves, cubic Beziers, and damped springs accurately', () => {
      expect(ease('whipIn', 0)).toBe(0);
      expect(ease('whipIn', 1)).toBe(1);
      expect(ease('whipIn', 0.25)).toBeLessThan(0.15); // slow anticipation hold

      expect(ease('snapOut', 0.25)).toBeGreaterThan(0.75); // explosive commit punch
      expect(ease('backOut', 0.65)).toBeGreaterThan(1.0); // energetic overshoot
      expect(ease('backOut', 1)).toBe(1);
      expect(ease('anticipation', 0.15)).toBeLessThan(0); // counter-pull dip before commit

      expect(ease([0.1, 0.9, 0.2, 1.0], 0.25)).toBeGreaterThan(0.7);
      expect(ease({ spring: [260, 12] }, 0)).toBe(0);
      expect(ease({ spring: [260, 12] }, 1)).toBeCloseTo(1, 5);
      // Underdamped spring overshoots 1.0 mid-curve
      let maxSpring = 0;
      for (let i = 1; i < 20; i++) maxSpring = Math.max(maxSpring, ease({ spring: [260, 12] }, i / 20));
      expect(maxSpring).toBeGreaterThan(1.05);
    });

    it('generates loop-exact figure-8 sway keys, parameterized recoil kicks, and complete FPS starter pack metadata', () => {
      const sway = buildFigure8WeaponSwayKeys({ duration: 2.0, samples: 12, ampRightDeg: 1.0, ampUpDeg: 0.8 });
      expect(sway.length).toBe(13);
      expect(sway[0].t).toBe(0);
      expect(sway[sway.length - 1].t).toBe(2.0);
      expect(sway[0].pos).toEqual(sway[sway.length - 1].pos);
      expect(sway[0].rollDeg).toBe(sway[sway.length - 1].rollDeg);

      const kick = buildRecoilWeaponKickKeys({ duration: 0.4, peakSec: 0.05, kickBackM: 0.06, muzzleRiseDeg: 8 });
      expect(kick.length).toBe(4);
      expect(kick[1].t).toBe(0.05);
      expect(kick[1].pos![2]).toBeCloseTo(-0.06, 4);
      expect(kick[kick.length - 1].pos).toEqual([0, 0, 0]);

      expect(Object.keys(FPS_STARTER_ANCHORS)).toEqual(['rifle', 'shotgun', 'pistol', 'melee']);
      expect(FPS_STARTER_TEMPLATES.length).toBe(12);
      const fireSpec = buildFpsStarterTemplate('fps_rifle_fire');
      expect(fireSpec.anchor).toBe('./fps_rifle_ready.pose.json');
      expect(fireSpec.cameraImpulses?.length).toBeGreaterThan(0);
      expect(fireSpec.marks?.strike).toBeCloseTo(0.045, 3);
    });

    it('locks off-hand onto weapon forend with exact 2-bone IK on wide-shouldered Mixamo target skeletons', () => {
      // Build a wide-shouldered (0.52m span) Mixamo-like upper-body skeleton (GLTF-sanitized names)
      const root = new THREE.Group();
      const spine = new THREE.Bone();
      spine.name = 'mixamorigSpine2';
      spine.position.set(0, 1.4, 0);
      root.add(spine);

      const rArm = new THREE.Bone();
      rArm.name = 'mixamorigRightArm';
      rArm.position.set(-0.26, 0.12, 0);
      const rFore = new THREE.Bone();
      rFore.name = 'mixamorigRightForeArm';
      rFore.position.set(-0.34, 0, 0);
      const rHand = new THREE.Bone();
      rHand.name = 'mixamorigRightHand';
      rHand.position.set(-0.32, 0, 0);
      spine.add(rArm);
      rArm.add(rFore);
      rFore.add(rHand);

      const lArm = new THREE.Bone();
      lArm.name = 'mixamorigLeftArm';
      lArm.position.set(0.26, 0.12, 0);
      const lFore = new THREE.Bone();
      lFore.name = 'mixamorigLeftForeArm';
      lFore.position.set(0.34, 0, 0);
      const lHand = new THREE.Bone();
      lHand.name = 'mixamorigLeftHand';
      lHand.position.set(0.32, 0, 0);
      spine.add(lArm);
      lArm.add(lFore);
      lFore.add(lHand);
      root.updateMatrixWorld(true);

      // Pose right arm shouldered holding a carbine across the chest; leave left arm drifting wide out to +X!
      const qRightUpper = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, Math.PI * 0.36, 0.35));
      const qRightFore = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, Math.PI * 0.56, 0));
      const qRightHand = qRightUpper.clone().multiply(qRightFore).invert().multiply(
        new THREE.Quaternion().setFromEuler(new THREE.Euler(0, 0.22, 0)),
      );
      const qLeftDrift = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, -Math.PI * 0.15, 0));
      const times = new Float32Array([0, 0.5]);
      const trackFor = (name: string, q: THREE.Quaternion) =>
        new THREE.QuaternionKeyframeTrack(`${name}.quaternion`, times, new Float32Array([q.x, q.y, q.z, q.w, q.x, q.y, q.z, q.w]));
      const clip = new THREE.AnimationClip('WideBotTest', 0.5, [
        trackFor('mixamorigRightArm', qRightUpper),
        trackFor('mixamorigRightForeArm', qRightFore),
        trackFor('mixamorigRightHand', qRightHand),
        trackFor('mixamorigLeftArm', qLeftDrift),
        trackFor('mixamorigLeftForeArm', new THREE.Quaternion()),
        trackFor('mixamorigLeftHand', new THREE.Quaternion()),
      ]);

      const spec = buildFpsStarterTemplate('fps_rifle_idle', { inlineAnchor: true });
      const res = postSolveTargetGlbOffHandLock(clip, root, {
        spec,
        socket: { position: [0, 0, 0], quaternion: [0, 0, 0, 1] },
        side: 'R',
        offHandGrip: {
          mode: 'cradle',
          center: [0, 0.03, 0.22],
          surfacePoint: [0, 0.0, 0.22],
          axis: [0, 0, 1],
          normal: [0, -1, 0],
          halfWidthM: 0.028,
          halfHeightM: 0.030,
        },
        aimFrame: defaultWeaponAimFrame('rifle', 0.7),
      });
      expect(res.framesSolved).toBe(2);
      expect(res.maxErrorMm).toBeLessThan(5);

      // The solver's arm flips from one side to the other between the frames: the elbow jumps, and the bake says so.
      const elbowsWith = (offHandElbow?: [number, number, number]) => {
        const flipping = clip.clone();
        const arm = flipping.tracks.find((tr) => tr.name === 'mixamorigLeftArm.quaternion')!;
        const up = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, 0, Math.PI * 0.4));
        arm.values.set([up.x, up.y, up.z, up.w], 4);
        const anchor = spec.anchor as MotionPoseSpec;
        const held = { ...spec, anchor: { ...anchor, weaponIk: { R: { ...anchor.weaponIk!.R!, offHandElbow } } } };
        return postSolveTargetGlbOffHandLock(flipping, root, {
          spec: held,
          socket: { position: [0, 0, 0], quaternion: [0, 0, 0, 1] },
          side: 'R',
          offHandSocket: [0, 0.03, 0.05],
        });
      };
      const flipped = elbowsWith();
      expect(flipped.elbowJumpMm).toBeGreaterThan(40);
      expect(offHandLockWarnings(flipped).join()).toMatch(/support elbow jumps .*offHandElbow/);
      const steady = elbowsWith([-0.8, -1, -0.2]);
      expect(steady.elbowJumpMm).toBe(0);
      expect(offHandLockWarnings({ ...steady, maxErrorMm: 0 })).toEqual([]);
      expect(resolvePreviewViews(['2h-proof']).map((v) => v.label)).toEqual([
        'fps',
        'three-quarter-left',
        'three-quarter-right',
        'top',
      ]);
    });

    it('supports standardized weapon parts, cuttingEdge edge-leading, movingParts articulation, and 3D gizmos', () => {
      // 1. Partial authoring-only weapon-rig/1 metadata (no socket required yet)
      const axeMeta: WeaponMetadataSpec = {
        schema: WEAPON_RIG_SCHEMA,
        id: 'felling_axe',
        recipe: 'axe',
        aim: { origin: [0, 0.25, 0], axis: [0, 1, 0], up: [0, 0, -1], muzzle: [0, 0.62, 0] },
        parts: {
          primaryGrip: { point: [0, 0.25, 0], axis: [0, 1, 0], facing: [0, 0, 1], radiusM: 0.015 },
          offHand: { point: [0, 0, 0], axis: [0, 1, 0], mode: 'wrap' },
          cuttingEdge: {
            point: [0, 0.56, 0.08],
            start: [0, 0.49, 0.08],
            end: [0, 0.63, 0.08],
            dir: [0, 0, 1],
            planeNormal: [1, 0, 0],
            kind: 'edge',
          },
        },
      };
      const parsedMeta = parseWeaponPartsDocument(axeMeta);
      expect(parsedMeta?.parts?.cuttingEdge?.dir).toEqual([0, 0, 1]);
      expect(parsedMeta?.socket).toBeUndefined();

      // 2. Edge-leading orientation aligns cuttingEdge.dir directly with swing tangent (even after 180° flip!)
      const desiredShaft = new THREE.Vector3(0, 0.8, 0.6).normalize();
      const desiredCut = new THREE.Vector3(-0.7, -0.5, 0.5).normalize();
      const qEdge = solveEdgeLeadingWeaponQuat(axeMeta, axeMeta.aim!, desiredShaft, desiredCut);
      const achievedShaft = new THREE.Vector3(0, 1, 0).applyQuaternion(qEdge);
      const achievedEdge = new THREE.Vector3(0, 0, 1).applyQuaternion(qEdge);
      expect(achievedShaft.dot(desiredShaft)).toBeGreaterThan(0.999);
      const expectedOrthoCut = desiredCut.clone().addScaledVector(desiredShaft, -desiredCut.dot(desiredShaft)).normalize();
      expect(achievedEdge.dot(expectedOrthoCut)).toBeGreaterThan(0.999);

      const flippedAxe = flipWeaponCuttingEdge(axeMeta);
      expect(flippedAxe.parts?.cuttingEdge?.dir[2]).toBeLessThan(-0.99);
      const qFlipped = solveEdgeLeadingWeaponQuat(flippedAxe, flippedAxe.aim!, desiredShaft, desiredCut);
      const flippedEdgeWorld = new THREE.Vector3(...flippedAxe.parts!.cuttingEdge!.dir).applyQuaternion(qFlipped);
      expect(flippedEdgeWorld.dot(expectedOrthoCut)).toBeGreaterThan(0.999);

      const swingKeys = buildEdgeLeadingSwingKeys({ pattern: 'chop', duration: 0.65 });
      expect(swingKeys.length).toBe(7);
      expect(swingKeys[2].leadWith).toBe('cuttingEdge');

      // 3. Auto-detect moving parts + bow coupled limb flexing + live gripPoint tracking + idempotent reset
      const bow = new THREE.Group();
      const riser = new THREE.Mesh(new THREE.BoxGeometry(0.03, 0.30, 0.04));
      riser.name = 'bow_riser';
      const upperLimb = new THREE.Mesh(new THREE.BoxGeometry(0.025, 0.45, 0.02));
      upperLimb.name = 'upper_limb';
      upperLimb.position.set(0, 0.38, 0);
      const lowerLimb = new THREE.Mesh(new THREE.BoxGeometry(0.025, 0.45, 0.02));
      lowerLimb.name = 'lower_limb';
      lowerLimb.position.set(0, -0.38, 0);
      const bowstring = new THREE.Mesh(new THREE.CylinderGeometry(0.002, 0.002, 1.1, 6));
      bowstring.name = 'bowstring';
      bowstring.position.set(0, 0, -0.14);
      const fakeTube = new THREE.Mesh(new THREE.CylinderGeometry(0.01, 0.01, 0.4, 6));
      fakeTube.name = 'sg_mag_tube';
      bow.add(riser, upperLimb, lowerLimb, bowstring, fakeTube);
      bow.updateMatrixWorld(true);

      const detected = detectCandidateMovingParts(bow, defaultWeaponAimFrame('rifle'));
      expect(detected.bowstring?.kind).toBe('bowstring');
      expect(detected.bowstring?.coupledParts?.length).toBe(2);
      // Fixed tubular magazine tube must NOT be falsely flagged as detachable box mag
      expect(detected.mag).toBeUndefined();

      const bowRig: WeaponMetadataSpec = {
        schema: WEAPON_RIG_SCHEMA,
        recipe: 'rifle',
        aim: defaultWeaponAimFrame('rifle'),
        parts: {
          bowRest: { point: [0, 0.05, 0.03], dir: [0, 0, 1] },
          bowString: { point: [0, 0, -0.14], drawAxis: [0, 0, -1], maxDrawM: 0.50, upperTip: [0, 0.6, -0.12], lowerTip: [0, -0.6, -0.12] },
        },
        movingParts: detected,
      };
      // Applying movingParts on a rig WITHOUT movingParts must be a safe no-op
      expect(applyWeaponMovingParts(bow, axeMeta, {})).toEqual([]);

      // Draw bowstring to phase=1.0 -> string shifts back by 0.52m AND both limbs flex symmetrically!
      const applied = applyWeaponMovingParts(bow, bowRig, { bowstring: 1.0 });
      expect(applied).toContain('bowstring');
      expect(bowstring.position.z).toBeCloseTo(-0.14 - 0.52, 3);
      expect(Math.abs(upperLimb.quaternion.x)).toBeGreaterThan(0.05);
      expect(Math.abs(lowerLimb.quaternion.x)).toBeGreaterThan(0.05);

      const drawnGrip = resolveWeaponPartOffHandGrip(bowRig, 'bowstring', { bowstring: 1.0 });
      const restGrip = resolveWeaponPartOffHandGrip(bowRig, 'bowstring', { bowstring: 0.0 });
      expect(drawnGrip!.center[2]).toBeCloseTo(restGrip!.center[2] - 0.52, 3);

      // Reset to phase=0 -> returns to exact rest position
      applyWeaponMovingParts(bow, bowRig, { bowstring: 0.0 });
      expect(bowstring.position.z).toBeCloseTo(-0.14, 4);
      expect(upperLimb.quaternion.angleTo(new THREE.Quaternion())).toBeLessThan(1e-4);

      // 4. Shotgun fire template interpolates `partPhases.pump` cleanly (0 -> 1 @ 0.38s -> 0 @ 0.54s)
      const sgFire = buildFpsStarterTemplate('fps_shotgun_fire', { inlineAnchor: true });
      expect(evaluateSpecWeaponPartPhases(sgFire, 0.0).pump).toBeCloseTo(0, 3);
      expect(evaluateSpecWeaponPartPhases(sgFire, 0.38).pump).toBeCloseTo(1, 3);
      expect(evaluateSpecWeaponPartPhases(sgFire, 0.54).pump).toBeCloseTo(0, 3);

      // 5. 3D WeaponRigGizmo constructs, updates phases, and disposes cleanly
      const gizmo = createWeaponRigGizmo(axeMeta);
      expect(gizmo.group.children.length).toBeGreaterThan(6);
      gizmo.update(bowRig, { bowstring: 0.5 });
      expect(gizmo.group.children.length).toBeGreaterThan(6);
      gizmo.dispose();
      expect(gizmo.group.children.length).toBe(0);
    });

    it('injects weaponRig.fingerQuaternions via applyWeaponRigFingerGrip while respecting finger animation overrides', () => {
      const fakeQuats: Record<string, [number, number, number, number]> = {
        index_01_r: [0.1, 0, 0, 0.995],
        index_02_r: [0.2, 0, 0, 0.98],
        index_03_r: [0.15, 0, 0, 0.989],
        middle_01_r: [0.3, 0, 0, 0.954],
        thumb_01_r: [0.12, 0.08, 0.05, 0.988],
      };
      const parsedRig = { side: 'R' as const, recipe: 'longarm' as const, fingerQuaternions: fakeQuats };

      // 1. Idle spec with no finger tracks gets all contact-solved fingerQuaternions
      const idle = buildFpsStarterTemplate('fps_rifle_idle', { inlineAnchor: true });
      const idleWithGrip = applyWeaponRigFingerGrip(idle, parsedRig, false);
      expect(Object.keys(idleWithGrip.handGrips?.R?.boneQuaternions ?? {}).sort()).toEqual(
        Object.keys(fakeQuats).sort(),
      );

      // 2. Fire spec animating only R.hand.trigger preserves index trigger squeeze while locking other digits
      const fire = buildFpsStarterTemplate('fps_rifle_fire', { inlineAnchor: true });
      const fireWithGrip = applyWeaponRigFingerGrip(fire, parsedRig, false);
      const fireBones = Object.keys(fireWithGrip.handGrips?.R?.boneQuaternions ?? {});
      expect(fireBones).toContain('middle_01_r');
      expect(fireBones).toContain('thumb_01_r');
      expect(fireBones.some((b) => b.startsWith('index_'))).toBe(false);

      // 3. Spec animating R.hand.curl skips static finger override so release/open animates cleanly
      const openSpec: MotionSpec = {
        ...idle,
        layers: [...idle.layers, { track: 'R.hand.curl', keys: [[0, 0.9], [0.5, -0.5]] }],
      };
      expect(applyWeaponRigFingerGrip(openSpec, parsedRig, false)).toBe(openSpec);

      // 4. keepDigitsNeutral or explicit spec.handGrips[side] are never clobbered
      expect(applyWeaponRigFingerGrip(idle, parsedRig, true)).toBe(idle);
      const explicit: MotionSpec = {
        ...idle,
        handGrips: { R: { side: 'R', recipe: 'pistol', boneQuaternions: { thumb_01_r: [0, 0, 0, 1] } } },
      };
      expect(applyWeaponRigFingerGrip(explicit, parsedRig, false)).toBe(explicit);
    });

    it('postSolveTargetGlbOffHandLock binds mixamorig:* colon bone names without flipping the off-arm', () => {
      const root = new THREE.Group();
      const spine = new THREE.Bone();
      spine.name = 'mixamorig:Spine2';
      spine.position.set(0, 1.4, 0);
      root.add(spine);

      const rArm = new THREE.Bone();
      rArm.name = 'mixamorig:RightArm';
      rArm.position.set(-0.26, 0.12, 0);
      const rFore = new THREE.Bone();
      rFore.name = 'mixamorig:RightForeArm';
      rFore.position.set(-0.34, 0, 0);
      const rHand = new THREE.Bone();
      rHand.name = 'mixamorig:RightHand';
      rHand.position.set(-0.32, 0, 0);
      spine.add(rArm);
      rArm.add(rFore);
      rFore.add(rHand);

      const lArm = new THREE.Bone();
      lArm.name = 'mixamorig:LeftArm';
      lArm.position.set(0.26, 0.12, 0);
      const lFore = new THREE.Bone();
      lFore.name = 'mixamorig:LeftForeArm';
      lFore.position.set(0.34, 0, 0);
      const lHand = new THREE.Bone();
      lHand.name = 'mixamorig:LeftHand';
      lHand.position.set(0.32, 0, 0);
      spine.add(lArm);
      lArm.add(lFore);
      lFore.add(lHand);
      root.updateMatrixWorld(true);

      const qRightUpper = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, Math.PI * 0.36, 0.35));
      const qRightFore = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, Math.PI * 0.56, 0));
      const qRightHand = qRightUpper.clone().multiply(qRightFore).invert().multiply(
        new THREE.Quaternion().setFromEuler(new THREE.Euler(0, 0.22, 0)),
      );
      const qLeftDrift = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, -Math.PI * 0.15, 0));
      const times = new Float32Array([0, 0.5]);
      const trackFor = (name: string, q: THREE.Quaternion) =>
        new THREE.QuaternionKeyframeTrack(`${name}.quaternion`, times, new Float32Array([q.x, q.y, q.z, q.w, q.x, q.y, q.z, q.w]));
      const clip = new THREE.AnimationClip('WideColonBotTest', 0.5, [
        trackFor('mixamorig:RightArm', qRightUpper),
        trackFor('mixamorig:RightForeArm', qRightFore),
        trackFor('mixamorig:RightHand', qRightHand),
        trackFor('mixamorig:LeftArm', qLeftDrift),
        trackFor('mixamorig:LeftForeArm', new THREE.Quaternion()),
        trackFor('mixamorig:LeftHand', new THREE.Quaternion()),
      ]);

      const spec = buildFpsStarterTemplate('fps_rifle_idle', { inlineAnchor: true });
      const res = postSolveTargetGlbOffHandLock(clip, root, {
        spec,
        socket: { position: [0, 0, 0], quaternion: [0, 0, 0, 1] },
        side: 'R',
        offHandGrip: {
          mode: 'cradle',
          center: [0, 0.03, 0.22],
          surfacePoint: [0, 0.0, 0.22],
          axis: [0, 0, 1],
          normal: [0, -1, 0],
          halfWidthM: 0.028,
          halfHeightM: 0.030,
        },
        aimFrame: defaultWeaponAimFrame('rifle', 0.7),
      });
      expect(res.framesSolved).toBe(2);
      expect(res.maxErrorMm).toBeLessThan(5);
      // Bone names and clip tracks must preserve exact mixamorig: colons
      expect(rHand.name).toBe('mixamorig:RightHand');
      expect(lArm.name).toBe('mixamorig:LeftArm');
      expect(clip.tracks.length).toBe(6);
      const leftArmTrack = clip.tracks.find((t) => t.name === 'mixamorig:LeftArm.quaternion')!;
      expect(leftArmTrack).toBeTruthy();
      // Verify solved LeftArm points FORWARD (+Z) toward the rifle forend, NOT backward behind the back!
      const solvedLArmQ = new THREE.Quaternion(
        leftArmTrack.values[0],
        leftArmTrack.values[1],
        leftArmTrack.values[2],
        leftArmTrack.values[3],
      );
      const leftForeDir = new THREE.Vector3(1, 0, 0).applyQuaternion(solvedLArmQ);
      expect(leftForeDir.z).toBeGreaterThan(0.2);
    });
    });
  });
});
