import { beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { createHuman, presetParams, type HumanModel } from '@asset-studio/parahuman';
import { initGnmPackFromDir, initMpfbPacksFromDir } from '../../parahuman/src/node.js';
import { createParahumanControlRig } from '../src/parahuman.js';
import {
  ANATOMICAL_JOINT_LIMITS,
  buildFpsWeaponProxy,
  buildGripAnimationClip,
  buildWeaponRigFromGrip,
  defaultFpsPropConfig,
  detectWeaponHandle,
  GRIP_FINGER_NAMES,
  lineCrossesTriangles,
  MOTION_SPEC_SCHEMA,
  pistolGripWarnings,
  resolveGripRecipeId,
  runMotion,
  solveContactDrivenGrip,
  WEAPON_RIG_SCHEMA,
  type ControlRig,
  type MotionSpec,
  type SolveGripOptions,
} from '../src/authoring/index.js';
import { loadGlbAsset, stripGlbTextures } from '../src/pack-loader.js';

const PACKS = path.resolve(process.cwd(), 'packages/parahuman-data/packs');
const hasPacks = fs.existsSync(path.join(PACKS, 'mesh.aspack'));

describe('pistol grip warnings', () => {
  it('sees a thumb that passes through the handle, and not one that stops short or goes round', () => {
    const tri = [-1, 0, -1, 1, 0, -1, 0, 0, 1];
    const line = (...ys: number[]) => ys.map((y) => new THREE.Vector3(0, y, 0));
    expect(lineCrossesTriangles(line(1, 0.5, -0.5), tri)).toBe(true);
    expect(lineCrossesTriangles(line(1, 0.5, 0.1), tri)).toBe(false);
    expect(lineCrossesTriangles([new THREE.Vector3(2, 1, 0), new THREE.Vector3(2, -1, 0)], tri)).toBe(false);
  });

  it('flags a pistol gripped along its barrel, and only that', () => {
    const barrel: [number, number, number] = [0, 1, 0];
    expect(pistolGripWarnings('pistol', { axis: [0, 1, 0], aimAxis: barrel })[0]).toMatch(/trigger guard/);
    expect(pistolGripWarnings('pistol', { axis: [0, 0.85, 0.52], aimAxis: barrel })).toEqual([]);
    expect(pistolGripWarnings('sword', { axis: [0, 1, 0], aimAxis: barrel })).toEqual([]);
  });
});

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
  }, 60000);

  it('refines a scaled authored grip against the whole hand without mutating the bind pose', () => {
    const sword = buildFpsWeaponProxy(defaultFpsPropConfig('sword'));
    const skel = human.skeleton.skeleton;
    rig.reset();
    const initial = skel.getBoneByName('middle_02_l')!.quaternion.clone();
    const solved = solveContactDrivenGrip(human.root, skel, 'L', sword, {
      recipe: 'sword', applyToSkeleton: false, weaponScale: 1.3, refineSurface: true,
      weaponParts: { offHand: { point: [0, 0.13, 0], axis: [0,1,0], normal: [0,0,-1] } },
    });
    expect(solved.gripJson.fit.surfaceFit).toBe(true);
    expect(solved.gripJson.fit.maxPenetrationMm).toBeLessThan(4);
    expect(solved.gripJson.handLocal.scale).toBe(1.3);
    expect(solved.gripJson.support?.side).toBe('R');
    expect(solved.gripJson.support?.handLocal.scale).toBe(1.3);
    expect(Object.keys(solved.handPose.boneQuaternions)).toHaveLength(15);
    expect(skel.getBoneByName('middle_02_l')!.quaternion.equals(initial)).toBe(true);
  }, 60000);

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

  it('seats handles flush against the central palm hollow (<= 2.5mm gap) and honors depthBiasM', () => {
    const sword = buildFpsWeaponProxy(defaultFpsPropConfig('sword'));
    const pistol = buildFpsWeaponProxy(defaultFpsPropConfig('pistol'));

    rig.reset();
    const swordRes = solveContactDrivenGrip(human.root, human.skeleton.skeleton, 'R', sword, {
      recipe: 'sword',
      autoSeat: true,
    });
    expect(swordRes.gripJson.fit.palmGapMm).not.toBeNull();
    expect(swordRes.gripJson.fit.palmGapMm!).toBeLessThanOrEqual(2.5);
    expect(swordRes.gripJson.handMetrics?.palmLengthMm).toBeGreaterThan(55);

    rig.reset();
    const pistolDefault = solveContactDrivenGrip(human.root, human.skeleton.skeleton, 'R', pistol, {
      recipe: 'pistol',
      autoSeat: true,
    });
    expect(pistolDefault.gripJson.fit.palmGapMm!).toBeLessThanOrEqual(2.5);

    rig.reset();
    const pistolDeeper = solveContactDrivenGrip(human.root, human.skeleton.skeleton, 'R', pistol, {
      recipe: 'pistol',
      autoSeat: true,
      seat: { depthBiasM: -0.008 },
    });
    // Negative depthBiasM seats deeper along -palmIn (smaller +X gripOffset on R hand)
    expect(pistolDeeper.mount!.gripOffset[0]).toBeLessThan(pistolDefault.mount!.gripOffset[0] - 0.004);
  });

  it('supports pitchDeg, handleAxisLocal overrides, and straight-stock longarm/shotgun recipe', () => {
    expect(resolveGripRecipeId('shotgun')).toBe('longarm');
    expect(resolveGripRecipeId('coach-gun')).toBe('longarm');

    // Pitch override on pistol (e.g. leveling a swept-back dueling flintlock barrel)
    const pistol = buildFpsWeaponProxy(defaultFpsPropConfig('pistol'));
    rig.reset();
    const basePistol = solveContactDrivenGrip(human.root, human.skeleton.skeleton, 'R', pistol, {
      recipe: 'pistol',
      autoSeat: true,
    });
    rig.reset();
    const pitchedPistol = solveContactDrivenGrip(human.root, human.skeleton.skeleton, 'R', pistol, {
      recipe: 'pistol',
      autoSeat: true,
      seat: { pitchDeg: 25 },
    });
    expect(pitchedPistol.score).toBeGreaterThanOrEqual(80);
    // Quaternion angle between base and pitched mount should be ~25 deg
    const qA = new THREE.Quaternion().setFromEuler(
      new THREE.Euler(
        (basePistol.mount!.gripRotationDeg[0] * Math.PI) / 180,
        (basePistol.mount!.gripRotationDeg[1] * Math.PI) / 180,
        (basePistol.mount!.gripRotationDeg[2] * Math.PI) / 180,
        'XYZ',
      ),
    );
    const qB = new THREE.Quaternion().setFromEuler(
      new THREE.Euler(
        (pitchedPistol.mount!.gripRotationDeg[0] * Math.PI) / 180,
        (pitchedPistol.mount!.gripRotationDeg[1] * Math.PI) / 180,
        (pitchedPistol.mount!.gripRotationDeg[2] * Math.PI) / 180,
        'XYZ',
      ),
    );
    const deltaDeg = (qA.angleTo(qB) * 180) / Math.PI;
    expect(deltaDeg).toBeGreaterThan(20);
    expect(deltaDeg).toBeLessThan(30);

    // Inline straight-stock shotgun (horizontal along -Z) with explicit handleAxisLocal
    const coachGun = new THREE.Group();
    const stock = new THREE.Mesh(new THREE.CylinderGeometry(0.017, 0.020, 0.34, 14));
    stock.rotation.x = Math.PI / 2;
    stock.position.set(0, 0, 0.08);
    const barrels = new THREE.Mesh(new THREE.CylinderGeometry(0.024, 0.026, 0.56, 14));
    barrels.rotation.x = Math.PI / 2;
    barrels.position.set(0, 0.01, -0.34);
    coachGun.add(stock, barrels);

    const detected = detectWeaponHandle(coachGun, {
      handleAxisLocal: [0, 0, -1],
      recipe: 'longarm',
    });
    expect(detected.axis[2]).toBeCloseTo(-1, 3);
    expect(detected.confidence).toBeGreaterThanOrEqual(0.88);

    rig.reset();
    const longarmRes = solveContactDrivenGrip(human.root, human.skeleton.skeleton, 'R', coachGun, {
      recipe: 'longarm',
      handleAxisLocal: [0, 0, -1],
      autoSeat: true,
    });
    expect(longarmRes.score).toBeGreaterThanOrEqual(75);
    expect(longarmRes.gripJson.fit.palmGapMm!).toBeLessThanOrEqual(3.0);
  });

  it('loads GLBs with embedded textures in headless Node without throwing self is not defined', async () => {
    // Build a minimal valid GLB v2 containing a triangle mesh AND an embedded 1x1 PNG image/texture/sampler
    const pos = new Float32Array([0, 0, 0, 0.02, 0, 0, 0, 0.14, 0]);
    const png1x1 = Uint8Array.from(
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
        'base64',
      ),
    );
    const binLen = ((pos.byteLength + png1x1.byteLength + 3) & ~3);
    const bin = new Uint8Array(binLen);
    bin.set(new Uint8Array(pos.buffer), 0);
    bin.set(png1x1, pos.byteLength);

    const gltf = {
      asset: { version: '2.0' },
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [{ name: 'handle', mesh: 0 }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }],
      materials: [
        {
          name: 'textured_hilt',
          pbrMetallicRoughness: { baseColorTexture: { index: 0 } },
          normalTexture: { index: 0 },
        },
      ],
      textures: [{ sampler: 0, source: 0 }],
      samplers: [{ magFilter: 9729, minFilter: 9987 }],
      images: [{ bufferView: 1, mimeType: 'image/png' }],
      bufferViews: [
        { buffer: 0, byteOffset: 0, byteLength: pos.byteLength },
        { buffer: 0, byteOffset: pos.byteLength, byteLength: png1x1.byteLength },
      ],
      accessors: [
        { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [0.02, 0.14, 0] },
      ],
      buffers: [{ byteLength: bin.byteLength }],
    };
    const jsonBytes = new TextEncoder().encode(JSON.stringify(gltf));
    const jsonPadded = (jsonBytes.byteLength + 3) & ~3;
    const totalLen = 12 + 8 + jsonPadded + 8 + bin.byteLength;
    const glb = new ArrayBuffer(totalLen);
    const view = new DataView(glb);
    const out = new Uint8Array(glb);
    view.setUint32(0, 0x46546c67, true);
    view.setUint32(4, 2, true);
    view.setUint32(8, totalLen, true);
    view.setUint32(12, jsonPadded, true);
    view.setUint32(16, 0x4e4f534a, true);
    out.set(jsonBytes, 20);
    for (let i = jsonBytes.byteLength; i < jsonPadded; i++) out[20 + i] = 0x20;
    const binHeaderOff = 20 + jsonPadded;
    view.setUint32(binHeaderOff, bin.byteLength, true);
    view.setUint32(binHeaderOff + 4, 0x004e4942, true);
    out.set(bin, binHeaderOff + 8);

    const stripped = stripGlbTextures(glb);
    expect(stripped.byteLength).toBeLessThan(glb.byteLength);

    const loaded = await loadGlbAsset(glb);
    let meshCount = 0;
    loaded.scene.traverse((o) => {
      if ((o as THREE.Mesh).isMesh) meshCount++;
    });
    expect(meshCount).toBe(1);
  });

  it('does not flip unlabelled pump shotguns 180 degrees and honors --muzzle-axis + weapon-rig/1 export', () => {
    // Build an unlabelled shotgun (no named "handle" node!):
    // wide buttstock at z = -0.35..-0.06, receiver at z = -0.06..0.14, slim barrel at z = 0.14..0.70 (+Z muzzle)
    const shotgun = new THREE.Group();
    const stock = new THREE.Mesh(new THREE.BoxGeometry(0.055, 0.14, 0.28));
    stock.name = 'part_a';
    stock.position.set(0, -0.02, -0.20);
    const receiver = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.08, 0.20));
    receiver.name = 'part_b';
    receiver.position.set(0, 0.01, 0.04);
    const barrel = new THREE.Mesh(new THREE.CylinderGeometry(0.016, 0.016, 0.56, 12));
    barrel.name = 'part_c';
    barrel.rotation.x = Math.PI * 0.5;
    barrel.position.set(0, 0.03, 0.42);
    shotgun.add(stock, receiver, barrel);

    const autoDetected = detectWeaponHandle(shotgun, { recipe: 'longarm' });
    // +aimAxis MUST point toward +Z (muzzle), NOT flipped -Z toward the stock!
    expect(autoDetected.aimAxis?.[2]).toBeGreaterThan(0.9);
    // Handle center MUST sit in the rear grip/stock-wrist corridor, NOT out near the barrel tip!
    expect(autoDetected.center[2]).toBeLessThan(0.18);
    // Muzzle tip MUST be at the +Z barrel end, and off-hand fore-end MUST sit forward of the grip!
    expect(autoDetected.tipLocal[2]).toBeGreaterThan(0.55);
    expect(autoDetected.offHandLocal[2]).toBeGreaterThan(autoDetected.center[2] + 0.1);

    // Explicit muzzleAxisLocal guarantees orientation even on a symmetric longarm
    const forced = detectWeaponHandle(shotgun, { recipe: 'longarm', muzzleAxisLocal: [0, 0, 1] });
    expect(forced.aimAxis).toEqual([0, 0, 1]);
    expect(forced.confidence).toBeGreaterThanOrEqual(0.88);

    rig.reset();
    const solved = solveContactDrivenGrip(human.root, human.skeleton.skeleton, 'R', shotgun, {
      recipe: 'longarm',
      muzzleAxisLocal: [0, 0, 1],
    });
    const wr = buildWeaponRigFromGrip(solved.gripJson, { weapon: 'pump_shotgun.glb', muzzleAxisOverride: [0, 0, 1] });
    expect(wr.schema).toBe(WEAPON_RIG_SCHEMA);
    expect(wr.aim.axis).toEqual([0, 0, 1]);
    expect(wr.aim.muzzle[2]).toBeGreaterThan(0.55);
    expect(wr.offHandSocket?.[2]).toBeGreaterThan(wr.aim.origin[2]);
  });

  it('detects downward pistol grips behind magazines on firearms and supports rigid Mixamo hands', () => {
    // Build an unlabelled tactical carbine/shotgun with a rear pistol grip (z ≈ 0, y = -0.09..+0.02)
    // AND a forward magazine (z ≈ +0.18, y = -0.11..+0.02), plus receiver & +Z barrel.
    const carbine = new THREE.Group();
    const stock = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.11, 0.24));
    stock.position.set(0, 0.06, -0.20);
    const receiver = new THREE.Mesh(new THREE.BoxGeometry(0.055, 0.10, 0.34));
    receiver.position.set(0, 0.08, 0.08);
    const barrel = new THREE.Mesh(new THREE.CylinderGeometry(0.015, 0.015, 0.36, 12));
    barrel.rotation.x = Math.PI * 0.5;
    barrel.position.set(0, 0.09, 0.43);
    const pistolGrip = new THREE.Mesh(new THREE.BoxGeometry(0.034, 0.11, 0.045));
    pistolGrip.position.set(0, -0.025, 0.0);
    pistolGrip.rotation.x = 0.22;
    const magazine = new THREE.Mesh(new THREE.BoxGeometry(0.036, 0.13, 0.055));
    magazine.position.set(0, -0.035, 0.18);
    carbine.add(stock, receiver, barrel, pistolGrip, magazine);

    const detected = detectWeaponHandle(carbine, { recipe: 'longarm' });
    expect(detected.hasPistolGrip).toBe(true);
    // Must pick the rear pistol grip (z ≈ 0), NOT the forward magazine (z ≈ 0.18) or receiver!
    expect(Math.abs(detected.center[2])).toBeLessThan(0.05);
    expect(detected.center[1]).toBeLessThan(0.02);
    // Handle axis must point UP along the pistol grip (+Y), while aimAxis points forward (+Z)
    expect(detected.axis[1]).toBeGreaterThan(0.8);
    expect(detected.aimAxis?.[2]).toBeGreaterThan(0.9);
    expect(detected.forwardAxis[2]).toBeGreaterThan(0.8);

    // Rigid fingerless Mixamo skeleton (mixamo-22 style) must solve cleanly without throwing
    const fore = new THREE.Bone();
    fore.name = 'mixamorig:RightForeArm';
    fore.position.set(-0.5, 1.5, 0);
    const hand = new THREE.Bone();
    hand.name = 'mixamorig:RightHand';
    hand.position.set(-0.28, 0, 0);
    fore.add(hand);
    const root = new THREE.Group();
    root.add(fore);
    root.updateMatrixWorld(true);
    const skel = new THREE.Skeleton([fore, hand]);
    skel.calculateInverses();

    const rigidSolved = solveContactDrivenGrip(root, skel, 'R', carbine, { recipe: 'rifle' });
    expect(rigidSolved.gripJson.handBone).toBe('mixamorig:RightHand');
    expect(rigidSolved.score).toBeGreaterThanOrEqual(75);
    expect(Object.keys(rigidSolved.handPose.boneQuaternions)).toEqual([]);
  });

  it('orients vertical straight-stock firearms right-side up with underside cradle offHandGrip and detects 2H axe hafts', () => {
    // 1. Vertical-exported straight-stock rifle (+Y barrel, -Z dropped buttstock, +Z top of barrel)
    const musket = new THREE.Group();
    const butt = new THREE.Mesh(new THREE.BoxGeometry(0.036, 0.24, 0.11, 1, 8, 1));
    butt.position.set(0, -0.20, -0.055);
    const wrist = new THREE.Mesh(new THREE.BoxGeometry(0.032, 0.14, 0.038, 1, 4, 1));
    wrist.position.set(0, -0.02, 0.0);
    const forend = new THREE.Mesh(new THREE.BoxGeometry(0.044, 0.42, 0.052, 1, 10, 1));
    forend.position.set(0, 0.26, 0.028);
    const barrel = new THREE.Mesh(new THREE.CylinderGeometry(0.013, 0.013, 0.85, 10));
    barrel.position.set(0, 0.46, 0.045);
    musket.add(butt, wrist, forend, barrel);

    const detRifle = detectWeaponHandle(musket, { recipe: 'longarm' });
    expect(detRifle.aimAxis?.[1]).toBeGreaterThan(0.95);
    // Density-invariant per-bin butt-vs-barrel silhouette MUST resolve +Z as weapon-up (never flipped -Z!)
    expect(detRifle.aimUp?.[2]).toBeGreaterThan(0.85);
    // Dropped straight buttstock must NOT falsely trigger pistol-grip detection
    expect(detRifle.hasPistolGrip).toBeUndefined();
    // Mesh-scanned offHandGrip must cradle the underside of the forend ahead of the stock wrist
    expect(detRifle.offHandGrip?.mode).toBe('cradle');
    expect(detRifle.offHandGrip!.center[1]).toBeGreaterThan(detRifle.center[1] + 0.18);
    expect(detRifle.offHandGrip!.normal[2]).toBeLessThan(-0.8);

    // 2. Two-handed felling axe with named `felling_axe_haft` + wide iron head at +Y
    const axe = new THREE.Group();
    const haft = new THREE.Mesh(new THREE.CylinderGeometry(0.015, 0.016, 0.78, 10));
    haft.name = 'felling_axe_haft';
    haft.position.set(0, 0.17, 0);
    const head = new THREE.Mesh(new THREE.BoxGeometry(0.036, 0.14, 0.18));
    head.name = 'felling_axe_head';
    head.position.set(0, 0.54, 0.055);
    axe.add(haft, head);

    const detAxe = detectWeaponHandle(axe, { recipe: 'axe' });
    expect(detAxe.source).toBe('named-node');
    expect(detAxe.matchedNodeName).toBe('felling_axe_haft');
    // +axis points toward the iron axe head (+Y), and aimUp points away from the forward blade edge (-Z)
    expect(detAxe.axis[1]).toBeGreaterThan(0.95);
    expect(detAxe.aimUp?.[2]).toBeLessThan(-0.8);
    // Off-hand wrap sits cleanly below the upper-mid primary grip station on the wooden haft
    expect(detAxe.offHandGrip?.mode).toBe('wrap');
    expect(detAxe.offHandGrip!.center[1]).toBeLessThan(detAxe.center[1] - 0.15);

    // 3. Authored `weaponParts` act as Priority-0 ground truth overriding geometry heuristics
    const detAuthored = detectWeaponHandle(axe, {
      recipe: 'axe',
      weaponParts: {
        primaryGrip: { point: [0, 0.30, 0], axis: [0, 1, 0], facing: [0, 0, -1], radiusM: 0.018, lengthM: 0.20 },
        cuttingEdge: { point: [0, 0.54, -0.08], dir: [0, 0, -1], kind: 'edge' },
        offHand: { point: [0, -0.05, 0], axis: [0, 1, 0], mode: 'wrap', halfWidthM: 0.016, halfHeightM: 0.016 },
      },
    });
    expect(detAuthored.source).toBe('authored-parts');
    expect(detAuthored.confidence).toBe(1);
    expect(detAuthored.center).toEqual([0, 0.3, 0]);
    expect(detAuthored.forwardAxis[2]).toBeLessThan(-0.99);
    expect(detAuthored.aimUp?.[2]).toBeGreaterThan(0.99);
    expect(detAuthored.offHandGrip?.center).toEqual([0, -0.05, 0]);
  });
});

it.skipIf(!hasPacks || !fs.existsSync(path.join(PACKS, 'bases/gnm.aspack')))(
  'repairs a shallow little finger on an oval hilt and a missed index target on a sloping stock',
  async () => {
    await initMpfbPacksFromDir(PACKS);
    initGnmPackFromDir(PACKS);
    const human = createHuman({
      params: { ...presetParams('mpfb-wayfarer'), 'frame.basis': 'gnm' },
      quality: 'high', surfaceMode: 'styled', textures: false, headless: true,
    });
    const solve = (prop: THREE.Group, options: SolveGripOptions, autoRepair: boolean) =>
      solveContactDrivenGrip(human.root, human.skeleton.skeleton, 'R', prop, {
        ...options, refineSurface: true, applyToSkeleton: false, autoRepair,
      }).gripJson.fit;
    try {
      const knife = new THREE.Group();
      const handle = new THREE.Mesh(new THREE.CylinderGeometry(0.012, 0.012, 0.15, 16));
      handle.name = 'handle';
      handle.scale.z = 1.38;
      const guard = new THREE.Mesh(new THREE.BoxGeometry(0.025, 0.014, 0.084));
      guard.position.y = 0.074;
      knife.add(handle, guard);
      const hilt: SolveGripOptions = {
        recipe: 'dagger', weaponScale: 1.6,
        weaponParts: { primaryGrip: { point: [0,0,0], axis: [0,1,0], facing: [0,0,1], lengthM: 0.14, radiusM: 0.015 } },
        seedMount: { gripOffset: [0.0185,-0.0315,-0.0118], gripRotationDeg: [20,0,0], offHandSocket: [0,0,0], tipOffset: [0,0.488,0] },
      };
      const loose = solve(knife, hilt, false);
      const closed = solve(knife, hilt, true);
      expect(closed.wrapDeg!.pinky!).toBeGreaterThanOrEqual(130);
      expect(closed.wrapDeg!.pinky!).toBeGreaterThanOrEqual(loose.wrapDeg!.pinky!);
      expect(closed.openFingers).toEqual([]);
      expect(closed.maxPenetrationMm).toBeLessThanOrEqual(2);

      const pistol = new THREE.Group();
      const stock = new THREE.Mesh(new THREE.CylinderGeometry(0.024, 0.022, 0.28, 16));
      stock.name = 'handle';
      stock.rotation.x = 0.55;
      stock.position.set(-0.001,-0.023,0.004);
      const barrel = new THREE.Mesh(new THREE.BoxGeometry(0.043,0.38,0.05));
      barrel.position.set(0,0.20,0.062);
      const trigger = new THREE.Mesh(new THREE.BoxGeometry(0.006,0.006,0.043));
      trigger.name = 'trigger';
      trigger.position.set(0,0.126,-0.006);
      pistol.add(stock, barrel, trigger);
      const grip: SolveGripOptions = {
        recipe: 'pistol', weaponScale: 1.05,
        weaponParts: {
          primaryGrip: { point: [0,-0.0286,0.0229], axis: [0,0.8518,0.5238], facing: [0,0,-1], lengthM: 0.11, radiusM: 0.0215 },
          muzzle: { point: [0,0.4277,0.0638], dir: [0,1,0], up: [0,0,1] },
          trigger: { point: [0,0.1276,0.0116], dir: [0,-1,0] },
        },
        seedMount: { gripOffset: [0.0238,0.0372,0.0694], gripRotationDeg: [-108.41,0,-180], offHandSocket: [0,0,0], tipOffset: [0,0.45,0.067] },
      };
      const before = solve(pistol, grip, false);
      const after = solve(pistol, grip, true);
      expect(after.triggerErrorMm!).toBeLessThan(before.triggerErrorMm!);
      expect(after.triggerErrorMm!).toBeLessThan(5);
      // Measured on the real triangles. The solver's own coarser field reads this fingertip on the thin trigger 0.6 mm shallower.
      expect(after.maxPenetrationMm).toBeLessThanOrEqual(3);
      expect(after.openFingers).toEqual([]);
    } finally {
      human.dispose();
    }
  }, 90000,
);
