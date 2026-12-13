import { beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { createHuman, presetParams, type HumanModel } from '@asset-studio/parahuman';
import { initMpfbPacksFromDir } from '../../parahuman/src/node.js';
import { createParahumanControlRig } from '../src/parahuman.js';
import {
  ANATOMICAL_JOINT_LIMITS,
  buildFpsWeaponProxy,
  buildGripAnimationClip,
  defaultFpsPropConfig,
  detectWeaponHandle,
  GRIP_FINGER_NAMES,
  MOTION_SPEC_SCHEMA,
  runMotion,
  solveContactDrivenGrip,
  type ControlRig,
  type MotionSpec,
} from '../src/authoring/index.js';

const PACKS = path.resolve(process.cwd(), 'packages/parahuman-data/packs');
const hasPacks = fs.existsSync(path.join(PACKS, 'mesh.aspack'));

describe.skipIf(!hasPacks)('contact-driven weapon auto-seat & hand grip solver', () => {
  let human: HumanModel;
  let rig: ControlRig;

  beforeAll(async () => {
    await initMpfbPacksFromDir(PACKS);
    human = createHuman({
      params: presetParams('mpfb-wayfarer'),
      surfaceMode: 'styled',
      quality: 'medium',
    });
    human.root.updateMatrixWorld(true);
    rig = createParahumanControlRig(human);
  });

  it('detects handle from named sub-mesh and from an unlabelled merged weapon mesh via PCA', () => {
    const sword = buildFpsWeaponProxy(defaultFpsPropConfig('sword'));
    const named = detectWeaponHandle(sword, { recipe: 'sword' });
    expect(named.source).toBe('named-node');
    expect(named.confidence).toBeGreaterThan(0.85);
    expect(named.axis[1]).toBeGreaterThan(0.95); // +Y points toward blade
    expect(named.radiusM).toBeGreaterThan(0.008);
    expect(named.radiusM).toBeLessThan(0.03);

    // Strip all mesh names to force unlabelled PCA cross-section band detection
    const anon = sword.clone(true);
    anon.traverse((o) => {
      o.name = 'mesh_part';
    });
    const auto = detectWeaponHandle(anon, { recipe: 'sword' });
    expect(auto.source).toBe('pca-auto');
    expect(Math.abs(auto.axis[1])).toBeGreaterThan(0.9);
    expect(auto.overallLengthM).toBeGreaterThan(0.7);
  });

  it('supports explicit 1-click handle pick override', () => {
    const axe = buildFpsWeaponProxy(defaultFpsPropConfig('axe'));
    const picked = detectWeaponHandle(axe, { pickPointLocal: [0, 0.08, 0], recipe: 'axe' });
    expect(picked.source).toBe('picked');
    expect(picked.confidence).toBeGreaterThan(0.95);
    expect(picked.center[1]).toBeCloseTo(0.08, 3);
  });

  it('solves contact-driven sword grip on R and L hands with high fit score and ContactPose thumb IP cap', () => {
    const sword = buildFpsWeaponProxy(defaultFpsPropConfig('sword'));

    for (const side of ['R', 'L'] as const) {
      rig.reset();
      const res = solveContactDrivenGrip(human.root, human.skeleton.skeleton, side, sword, {
        recipe: 'sword',
        autoSeat: true,
      });
      expect(res.score).toBeGreaterThanOrEqual(75);
      expect(res.touchingCount).toBeGreaterThanOrEqual(4);
      expect(res.fingers.thumb.flexDeg[2]).toBeLessThanOrEqual(ANATOMICAL_JOINT_LIMITS.thumb.maxFlex[2] + 0.1);
      expect(Object.keys(res.handPose.boneQuaternions)).toHaveLength(15);
      expect(res.gripJson.schema).toBe('asset-studio.grip/1');
      expect(res.gripJson.handBone).toBe(side === 'R' ? 'hand_r' : 'hand_l');
      // Verify every quaternion is normalized & finite
      for (const q of Object.values(res.handPose.boneQuaternions)) {
        const len = Math.hypot(q[0], q[1], q[2], q[3]);
        expect(len).toBeCloseTo(1, 4);
      }
    }
  });

  it('stops fingers earlier on a thick shaft than on a thin shaft (true contact-driven collision)', () => {
    const thinShaft = new THREE.Group();
    const thinMesh = new THREE.Mesh(new THREE.CylinderGeometry(0.011, 0.011, 0.45, 16));
    thinMesh.name = 'handle';
    thinShaft.add(thinMesh);

    const thickShaft = new THREE.Group();
    const thickMesh = new THREE.Mesh(new THREE.CylinderGeometry(0.028, 0.028, 0.45, 16));
    thickMesh.name = 'handle';
    thickShaft.add(thickMesh);

    rig.reset();
    const thinRes = solveContactDrivenGrip(human.root, human.skeleton.skeleton, 'R', thinShaft, {
      recipe: 'staff',
      autoSeat: true,
    });
    rig.reset();
    const thickRes = solveContactDrivenGrip(human.root, human.skeleton.skeleton, 'R', thickShaft, {
      recipe: 'staff',
      autoSeat: true,
    });

    const sumCurl = (r: typeof thinRes) =>
      (['index', 'middle', 'ring', 'pinky'] as const).reduce(
        (acc, f) => acc + r.fingers[f].flexDeg[0] + r.fingers[f].flexDeg[1] + r.fingers[f].flexDeg[2],
        0,
      );
    // Thick cylinder MUST arrest finger curl significantly earlier than thin cylinder
    expect(sumCurl(thickRes)).toBeLessThan(sumCurl(thinRes) - 25);
  });

  it('keeps index finger extended on pistol safe grip while wrapping middle/ring/pinky', () => {
    const pistol = buildFpsWeaponProxy(defaultFpsPropConfig('pistol'));
    rig.reset();
    const res = solveContactDrivenGrip(human.root, human.skeleton.skeleton, 'R', pistol, {
      recipe: 'pistol',
      autoSeat: true,
    });
    const idxSum = res.fingers.index.flexDeg[0] + res.fingers.index.flexDeg[1] + res.fingers.index.flexDeg[2];
    const midSum = res.fingers.middle.flexDeg[0] + res.fingers.middle.flexDeg[1] + res.fingers.middle.flexDeg[2];
    expect(idxSum).toBeLessThan(40);
    expect(midSum).toBeGreaterThan(idxSum + 40);
    expect(res.fingers.index.missed).toBe(false);
  });

  it('solves empty-hand fist, relaxed (Lee & Jung), and open shapes and bakes cleanly into MotionSpec', () => {
    rig.reset();
    const fist = solveContactDrivenGrip(human.root, human.skeleton.skeleton, 'R', null, { recipe: 'fist' });
    const relaxed = solveContactDrivenGrip(human.root, human.skeleton.skeleton, 'R', null, { recipe: 'relaxed' });
    const open = solveContactDrivenGrip(human.root, human.skeleton.skeleton, 'R', null, { recipe: 'open' });

    const totalFlex = (r: typeof fist) =>
      GRIP_FINGER_NAMES.reduce((a, f) => a + r.fingers[f].flexDeg[0] + r.fingers[f].flexDeg[1] + r.fingers[f].flexDeg[2], 0);
    expect(totalFlex(fist)).toBeGreaterThan(totalFlex(relaxed));
    expect(totalFlex(relaxed)).toBeGreaterThan(totalFlex(open));

    // Bake into a MotionSpec via handGrips and verify clip tracks
    const spec: MotionSpec = {
      schema: MOTION_SPEC_SCHEMA,
      rig: rig.profile.id,
      name: 'Grip Bake Test',
      fps: 30,
      duration: 0.2,
      stance: 'relaxed',
      handGrips: { R: fist.handPose },
      layers: [],
    };
    const baked = runMotion(spec, rig, { bake: true, diagnostics: false });
    expect(baked.report.ok).toBe(true);
    expect(baked.clip).toBeDefined();
    expect(baked.clip!.tracks.some((t) => t.name === 'index_01_r.quaternion')).toBe(true);

    const standalone = buildGripAnimationClip(fist.handPose, 'grip');
    expect(standalone.tracks).toHaveLength(15);
  });
});
