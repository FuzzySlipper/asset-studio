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
  buildFpsWeaponProxy,
  compileMotion,
  defaultFpsCameraConfig,
  defaultFpsPropConfig,
  defaultWeaponAimFrame,
  DIGIT_BONE_NAMES,
  exportSkeletonOnlyClipsGlb,
  HAND_GRIP_PRESETS,
  handGripControls,
  inspectFpsMeshCoverage,
  inspectWeaponAim,
  MOTION_SPEC_SCHEMA,
  MPFB_57_FPS_BONE_SPECS,
  normalizeBakeRigProfile,
  parseAspectRatio,
  parseAxisShorthand,
  parseSocketDocument,
  phaseWarpedDuration,
  resolveFpsEyePositionFromBase,
  resolvePreviewViews,
  runMotion,
  solveHandToCameraBearing,
  solveOffHandSocketLockPose,
  stageMotionSpecForFps,
  validateFpsMotion,
  validateGlbFpsMotion,
  warpPhaseTime,
  WEAPON_RIG_SCHEMA,
  type ControlRig,
  type MotionSpec,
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
        clipName: 'FPS_Idle',
      });
      expect(repBad.ok).toBe(false);
      expect(repBad.issues.some((i) => i.part === 'weapon_aim')).toBe(true);
    });
  });
});
