import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Matrix4, Vector3, type SkinnedMesh } from 'three';
import {
  applyNedoDrape,
  decodePoints,
  encodeWords,
  hostNedoRunner,
  settleNedoDrape,
  resetNedoDrape,
  createDefaultParams,
  createExternalBodyKernel,
  createHuman,
  exportVdtmProfile,
  getBodyKernel,
  getSupportedParamsForBasis,
  hasBodyKernel,
  listBodyKernels,
  MPFB_RIG_PROFILE,
  MPFB_SKIN_VERTS,
  mpfbBodyKernel,
  PARAMS,
  parameterIssues,
  registerBodyKernel,
  resolveBasisId,
  sanitizeParamPatch,
  unregisterBodyKernel,
  type ClothSettleReport,
  type ExternalBodyPack,
  type ExternalBoneSpec,
  type ExternalSparseTarget,
} from '../src/index.js';
import { subdivide, subdividePoints } from '../src/cloth/index.js';
import { initGnmPackFromDir, initMetaHumanPackFromDir, initMpfbPacksFromDir } from '../src/node.js';

import './node-file-reader';

function colMat(x: number, y: number, z: number): number[] {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1];
}

/**
 * Build a self-contained synthetic non-MPFB humanoid pack (~720 vertices, 22 canonical bones,
 * all 11 anatomical regions) so tests exercise real cloth draping, expressions, posing,
 * GLB export, and live basis switching without touching any HM08 topology constants.
 */
function buildSyntheticAltPack(id = 'synthetic-alt'): ExternalBodyPack {
  const positions: number[] = [];
  const uvs: number[] = [];
  const regions: number[] = [];
  const tris: number[] = [];
  const boneAssignments: number[] = [];

  // 22 canonical bones in parent-before-child order
  const bones: ExternalBoneSpec[] = [
    { name: 'Root', parent: -1, world: colMat(0, 0, 0) }, // 0
    { name: 'pelvis', parent: 0, world: colMat(0, 0.94, 0) }, // 1
    { name: 'spine_01', parent: 1, world: colMat(0, 1.04, 0) }, // 2
    { name: 'spine_02', parent: 2, world: colMat(0, 1.15, 0) }, // 3
    { name: 'spine_03', parent: 3, world: colMat(0, 1.28, 0) }, // 4
    { name: 'spine_04', parent: 4, world: colMat(0, 1.38, 0) }, // 5
    { name: 'neck_01', parent: 5, world: colMat(0, 1.48, 0) }, // 6
    { name: 'head', parent: 6, world: colMat(0, 1.56, 0) }, // 7
    { name: 'clavicle_l', parent: 5, world: colMat(0.06, 1.44, 0) }, // 8
    { name: 'upperarm_l', parent: 8, world: colMat(0.18, 1.43, 0) }, // 9
    { name: 'lowerarm_l', parent: 9, world: colMat(0.42, 1.38, 0) }, // 10
    { name: 'hand_l', parent: 10, world: colMat(0.64, 1.34, 0) }, // 11
    { name: 'clavicle_r', parent: 5, world: colMat(-0.06, 1.44, 0) }, // 12
    { name: 'upperarm_r', parent: 12, world: colMat(-0.18, 1.43, 0) }, // 13
    { name: 'lowerarm_r', parent: 13, world: colMat(-0.42, 1.38, 0) }, // 14
    { name: 'hand_r', parent: 14, world: colMat(-0.64, 1.34, 0) }, // 15
    { name: 'thigh_l', parent: 1, world: colMat(0.10, 0.90, 0) }, // 16
    { name: 'calf_l', parent: 16, world: colMat(0.10, 0.48, 0) }, // 17
    { name: 'foot_l', parent: 17, world: colMat(0.10, 0.08, 0) }, // 18
    { name: 'ball_l', parent: 18, world: colMat(0.10, 0.02, 0.10) }, // 19
    { name: 'thigh_r', parent: 1, world: colMat(-0.10, 0.90, 0) }, // 20
    { name: 'calf_r', parent: 20, world: colMat(-0.10, 0.48, 0) }, // 21
    { name: 'foot_r', parent: 21, world: colMat(-0.10, 0.08, 0) }, // 22
    { name: 'ball_r', parent: 22, world: colMat(-0.10, 0.02, 0.10) }, // 23
  ];

  // Append a closed capsule/ellipsoid tube along a sequence of rings
  const addTube = (
    rings: Array<{ cx: number; cy: number; cz: number; rx: number; rz: number; region: number; bone: number }>,
    segs = 12,
    axis: 'y' | 'x' = 'y',
  ) => {
    const base = positions.length / 3;
    for (let r = 0; r < rings.length; r++) {
      const ring = rings[r];
      const vCoord = r / Math.max(1, rings.length - 1);
      for (let s = 0; s < segs; s++) {
        const ang = (s / segs) * Math.PI * 2;
        const ca = Math.cos(ang);
        const sa = Math.sin(ang);
        if (axis === 'y') {
          positions.push(ring.cx + ca * ring.rx, ring.cy, ring.cz + sa * ring.rz);
        } else {
          positions.push(ring.cx, ring.cy + ca * ring.rx, ring.cz + sa * ring.rz);
        }
        uvs.push(s / segs, vCoord);
        regions.push(ring.region);
        boneAssignments.push(ring.bone);
      }
    }
    for (let r = 0; r < rings.length - 1; r++) {
      const rowA = base + r * segs;
      const rowB = base + (r + 1) * segs;
      for (let s = 0; s < segs; s++) {
        const sNext = (s + 1) % segs;
        tris.push(rowA + s, rowB + s, rowB + sNext);
        tris.push(rowA + s, rowB + sNext, rowA + sNext);
      }
    }
  };

  // Torso + neck + head (regions 0, 2, 1)
  addTube([
    { cx: 0, cy: 0.86, cz: 0, rx: 0.15, rz: 0.10, region: 0, bone: 1 },
    { cx: 0, cy: 0.96, cz: 0, rx: 0.16, rz: 0.11, region: 0, bone: 1 },
    { cx: 0, cy: 1.12, cz: 0, rx: 0.135, rz: 0.095, region: 0, bone: 3 },
    { cx: 0, cy: 1.28, cz: 0, rx: 0.165, rz: 0.115, region: 0, bone: 4 },
    { cx: 0, cy: 1.43, cz: 0, rx: 0.185, rz: 0.105, region: 0, bone: 5 },
    { cx: 0, cy: 1.48, cz: 0, rx: 0.058, rz: 0.056, region: 2, bone: 6 },
    { cx: 0, cy: 1.54, cz: 0, rx: 0.056, rz: 0.054, region: 2, bone: 6 },
    { cx: 0, cy: 1.58, cz: 0.01, rx: 0.072, rz: 0.082, region: 1, bone: 7 },
    { cx: 0, cy: 1.66, cz: 0.01, rx: 0.088, rz: 0.100, region: 1, bone: 7 },
    { cx: 0, cy: 1.74, cz: 0.0, rx: 0.078, rz: 0.092, region: 1, bone: 7 },
    { cx: 0, cy: 1.78, cz: 0.0, rx: 0.025, rz: 0.028, region: 1, bone: 7 },
  ], 16, 'y');

  // Arms + hands (regions 3/5 left, 4/6 right)
  for (const side of [1, -1] as const) {
    const armReg = side > 0 ? 3 : 4;
    const handReg = side > 0 ? 5 : 6;
    const upper = side > 0 ? 9 : 13;
    const lower = side > 0 ? 10 : 14;
    const hand = side > 0 ? 11 : 15;
    addTube([
      { cx: side * 0.17, cy: 1.43, cz: 0, rx: 0.052, rz: 0.052, region: armReg, bone: upper },
      { cx: side * 0.30, cy: 1.40, cz: 0, rx: 0.045, rz: 0.045, region: armReg, bone: upper },
      { cx: side * 0.42, cy: 1.38, cz: 0, rx: 0.040, rz: 0.040, region: armReg, bone: lower },
      { cx: side * 0.56, cy: 1.35, cz: 0, rx: 0.032, rz: 0.030, region: armReg, bone: lower },
      { cx: side * 0.66, cy: 1.34, cz: 0, rx: 0.034, rz: 0.022, region: handReg, bone: hand },
      { cx: side * 0.74, cy: 1.33, cz: 0, rx: 0.026, rz: 0.016, region: handReg, bone: hand },
    ], 10, 'x');
  }

  // Legs + feet (regions 7/9 left, 8/10 right)
  for (const side of [1, -1] as const) {
    const legReg = side > 0 ? 7 : 8;
    const footReg = side > 0 ? 9 : 10;
    const thigh = side > 0 ? 16 : 20;
    const calf = side > 0 ? 17 : 21;
    const foot = side > 0 ? 18 : 22;
    const ball = side > 0 ? 19 : 23;
    addTube([
      { cx: side * 0.10, cy: 0.90, cz: 0, rx: 0.082, rz: 0.085, region: legReg, bone: thigh },
      { cx: side * 0.10, cy: 0.68, cz: 0, rx: 0.068, rz: 0.070, region: legReg, bone: thigh },
      { cx: side * 0.10, cy: 0.48, cz: 0, rx: 0.056, rz: 0.058, region: legReg, bone: calf },
      { cx: side * 0.10, cy: 0.28, cz: 0, rx: 0.050, rz: 0.052, region: legReg, bone: calf },
      { cx: side * 0.10, cy: 0.10, cz: 0, rx: 0.038, rz: 0.042, region: legReg, bone: foot },
      { cx: side * 0.10, cy: 0.04, cz: 0.03, rx: 0.044, rz: 0.085, region: footReg, bone: foot },
      { cx: side * 0.10, cy: 0.00, cz: 0.04, rx: 0.042, rz: 0.092, region: footReg, bone: ball },
    ], 12, 'y');
  }

  const skinVerts = positions.length / 3;
  const uvMap = new Uint16Array(skinVerts);
  const skinIdx8 = new Uint16Array(skinVerts * 8);
  const skinW8 = new Float32Array(skinVerts * 8);
  for (let i = 0; i < skinVerts; i++) {
    uvMap[i] = i;
    skinIdx8[i * 8] = boneAssignments[i];
    skinW8[i * 8] = 1;
  }

  // Native sparse morph target bound to `body.muscle`: inflates torso + arms radially
  const muscleIndices: number[] = [];
  const muscleDeltas: number[] = [];
  for (let i = 0; i < skinVerts; i++) {
    const reg = regions[i];
    if (reg === 0 || reg === 3 || reg === 4) {
      const x = positions[i * 3];
      const z = positions[i * 3 + 2];
      const r = Math.hypot(x, z) || 1;
      muscleIndices.push(i);
      muscleDeltas.push((x / r) * 0.025, 0.004, (z / r) * 0.02);
    }
  }
  const muscleTarget: ExternalSparseTarget = {
    indices: new Uint16Array(muscleIndices),
    deltas: new Float32Array(muscleDeltas),
  };

  // Native facial expression target on `mouth_smile` (overrides geometric fallback)
  const smileIndices: number[] = [];
  const smileDeltas: number[] = [];
  for (let i = 0; i < skinVerts; i++) {
    if (regions[i] === 1 && positions[i * 3 + 1] < 1.64 && positions[i * 3 + 2] > 0.02) {
      smileIndices.push(i);
      smileDeltas.push(Math.sign(positions[i * 3]) * 0.008, 0.012, 0.004);
    }
  }

  return {
    id,
    label: 'Synthetic Alt Base Body',
    description: 'Minimal non-MPFB humanoid body pack for BodyKernel decoupling verification.',
    rigProfile: 'parahuman-synthetic-alt-24-v1',
    skinStrategy: 'solid-palette',
    skinVerts,
    renderVerts: skinVerts,
    basePositions: new Float32Array(positions),
    uvMap,
    uv: new Float32Array(uvs),
    tri: new Uint16Array(tris),
    skinTri: new Uint16Array(tris),
    regions: new Uint8Array(regions),
    eyeL: { center: [0.032, 1.665, 0.095], radius: 0.012 },
    eyeR: { center: [-0.032, 1.665, 0.095], radius: 0.012 },
    landmarks: {
      pelvis: [0, 0.94, 0],
      spine: [0, 1.15, 0],
      chest: [0, 1.38, 0],
      neck: [0, 1.48, 0],
      head: [0, 1.66, 0.01],
      jaw: [0, 1.56, 0.07],
      crown: [0, 1.78, 0],
      shoulderL: [0.18, 1.43, 0],
      shoulderR: [-0.18, 1.43, 0],
      elbowL: [0.42, 1.38, 0],
      elbowR: [-0.42, 1.38, 0],
      wristL: [0.64, 1.34, 0],
      wristR: [-0.64, 1.34, 0],
      hipL: [0.10, 0.90, 0],
      hipR: [-0.10, 0.90, 0],
      kneeL: [0.10, 0.48, 0],
      kneeR: [-0.10, 0.48, 0],
      ankleL: [0.10, 0.08, 0],
      ankleR: [-0.10, 0.08, 0],
      toeL: [0.10, 0.01, 0.12],
      toeR: [-0.10, 0.01, 0.12],
    },
    bones,
    skinIdx8,
    skinW8,
    targets: new Map([['native.muscle', muscleTarget]]),
    sliderBindings: [
      { param: 'body.muscle', mode: 'unipolar', target: 'native.muscle', zero: 0, one: 1 },
    ],
    expressionTargets: {
      mouth_smile: {
        indices: new Uint16Array(smileIndices),
        deltas: new Float32Array(smileDeltas),
      },
    },
  };
}

/** A dressed figure has the skin of one level of detail, less the little that trousers hide between the legs. */
function expectSkin(tris: number, whole: number): void {
  expect(tris).toBeLessThanOrEqual(whole + 5);
  expect(tris).toBeGreaterThan(whole * 0.98);
}

describe('BodyKernel swappable base-body architecture', () => {
  beforeAll(async () => {
    await initMpfbPacksFromDir();
  });

  afterEach(() => {
    unregisterBodyKernel('synthetic-alt');
    unregisterBodyKernel('metahuman');
  });

  it('registers MPFB2 as default kernel and resolves legacy basis aliases cleanly', () => {
    expect(hasBodyKernel('mpfb')).toBe(true);
    expect(getBodyKernel('mpfb')).toBe(mpfbBodyKernel);
    expect(resolveBasisId(undefined)).toBe('mpfb');
    expect(resolveBasisId('hm08')).toBe('mpfb');
    expect(resolveBasisId('procedural')).toBe('mpfb');
    expect(getBodyKernel('hm08')).toBe(mpfbBodyKernel);
    expect(getSupportedParamsForBasis('mpfb')).toBe('all');
    expect(mpfbBodyKernel.isReady()).toBe(true);
    expect(unregisterBodyKernel('mpfb')).toBe(false);
    expect(() => getBodyKernel('nonexistent-basis')).toThrow(/Unknown BodyKernel basis/);
  });

  it('uses the fitted surface as the default while retaining manual face edits', () => {
    const pack = buildSyntheticAltPack();
    pack.fittedIdentity = true;
    const kernel = createExternalBodyKernel(pack);
    const heights = pack.basePositions.filter((_, i) => i % 3 === 1);
    const ground = Math.min(...heights);
    const params = { ...createDefaultParams(), 'frame.height': Math.max(...heights) - ground };
    const neutral = kernel.evaluateMorph(params);
    const manual = kernel.evaluateMorph({ ...params, 'head.width': 1.12 });
    let drift = 0, change = 0;
    for (let i = 0; i < pack.skinVerts; i++) {
      if (pack.regions[i] !== 1) continue;
      for (let j = 0; j < 3; j++) {
        const k = 3 * i + j;
        const stored = pack.basePositions[k] - (j === 1 ? ground : 0);
        drift = Math.max(drift, Math.abs(neutral.skinPositions[k] - stored));
        change = Math.max(change, Math.abs(neutral.skinPositions[k] - manual.skinPositions[k]));
      }
    }
    expect(drift).toBeLessThan(1e-6);
    expect(change).toBeGreaterThan(0.001);
  });

  it('builds, drapes cloth, poses, expresses, and exports GLB on a non-MPFB ExternalBodyPack', async () => {
    const pack = buildSyntheticAltPack('synthetic-alt');
    const altKernel = createExternalBodyKernel(pack);
    registerBodyKernel(altKernel);

    expect(hasBodyKernel('synthetic-alt')).toBe(true);
    expect(listBodyKernels().some((k) => k.id === 'synthetic-alt')).toBe(true);
    expect(parameterIssues({ 'frame.basis': 'synthetic-alt' })).toEqual([]);
    expect(sanitizeParamPatch({ 'frame.basis': 'synthetic-alt' }).params['frame.basis']).toBe('synthetic-alt');

    const supported = getSupportedParamsForBasis('synthetic-alt');
    expect(supported).toBe('all');

    const human = createHuman({
      quality: 'low',
      textures: false,
      params: {
        'frame.basis': 'synthetic-alt',
        'frame.height': 1.88,
        'body.muscle': 0.85,
        'body.shoulderWidth': 1.12,
        'outfit.top': 'shirt',
        'outfit.bottom': 'trousers',
        'outfit.shoes': 'boots',
      },
    });

    try {
      expect(human.basis).toBe('synthetic-alt');
      expect(human.kernel).toBe(altKernel);
      expect(human.rigProfile).toBe('parahuman-synthetic-alt-24-v1');
      expect(human.params['frame.basis']).toBe('synthetic-alt');

      // Skin mesh uses the non-MPFB topology (far fewer than MPFB's 13,380 verts)
      const skinMesh = human.meshes['body.skin'];
      expect(skinMesh).toBeDefined();
      const skinPos = skinMesh.geometry.getAttribute('position');
      expect(skinPos.count).toBe(pack.renderVerts);
      expect(skinPos.count).not.toBe(MPFB_SKIN_VERTS);

      const proxy = await exportVdtmProfile(human, { cullCoveredSkin: false });
      const skin = proxy.metadata.part_ranges.find(part => part.name === 'body.skin')!;
      const labels = proxy.triGarmentIds.slice(skin.triStart, skin.triStart + skin.triCount);
      // Only inspect the skin range. Hair and eyes have independent head labels.
      expect(new Set(labels)).toEqual(new Set([0, 1, 2, 3]));

      // Height slider scales crown accurately
      const crown = human.getLandmarkWorld('crown');
      expect(crown.y).toBeGreaterThan(1.82);
      expect(crown.y).toBeLessThan(1.94);

      // Native sparse morph target fired on body.muscle
      const appliedTargets = human.editLine?.steps.flatMap((s) => s.targetsApplied) ?? [];
      expect(appliedTargets.some((t) => t.id === 'native.muscle' && t.weight > 0.8)).toBe(true);

      // Downstream BodyField cloth draping works cleanly over the non-MPFB surface
      const clothKeys = Object.keys(human.meshes).filter((k) => k.startsWith('cloth.') || k.startsWith('outfit.') || k.startsWith('garment.'));
      expect(clothKeys.length).toBeGreaterThanOrEqual(3);
      for (const key of clothKeys) {
        const attr = human.meshes[key].geometry.getAttribute('position');
        expect(attr.count).toBeGreaterThan(30);
        for (let i = 0; i < Math.min(attr.count, 100); i++) {
          expect(Number.isFinite(attr.getX(i))).toBe(true);
          expect(Number.isFinite(attr.getY(i))).toBe(true);
          expect(Number.isFinite(attr.getZ(i))).toBe(true);
        }
      }

      // Expressions work (both native override + geometric fallback)
      expect(skinMesh.morphTargetDictionary?.mouth_smile).toBeDefined();
      expect(skinMesh.morphTargetDictionary?.blink_L).toBeDefined();
      human.setExpression('mouth_smile', 0.75);
      expect(human.getExpressions().mouth_smile).toBeCloseTo(0.75, 4);

      // Posing & bone rotations work without MPFB twist/helper rules
      human.setPose('a-pose');
      human.setBoneRotation('upperarm.L', [10, 0, -20]);
      human.resetPose();

      // GLB export produces valid binary glTF header
      const glb = await human.exportGLB();
      expect(glb.byteLength).toBeGreaterThan(1024);
      const magic = new TextDecoder().decode(new Uint8Array(glb, 0, 4));
      expect(magic).toBe('glTF');
    } finally {
      human.dispose();
    }
  }, 20_000);

  it('supports live A/B switching between MPFB2 and an alternate BodyKernel via frame.basis', () => {
    const pack = buildSyntheticAltPack('synthetic-alt');
    registerBodyKernel(createExternalBodyKernel(pack));

    const human = createHuman({
      quality: 'low',
      textures: false,
      params: {
        'frame.basis': 'mpfb',
        'outfit.top': 'tunic',
        'outfit.bottom': 'trousers',
        'outfit.shoes': 'barefoot',
      },
    });

    try {
      expect(human.basis).toBe('mpfb');
      expect(human.rigProfile).toBe(MPFB_RIG_PROFILE);
      const mpfbVertCount = human.meshes['body.skin'].geometry.getAttribute('position').count;
      expect(mpfbVertCount).toBeGreaterThan(pack.renderVerts);

      // Live switch MPFB -> synthetic-alt
      human.update({ 'frame.basis': 'synthetic-alt' });
      expect(human.basis).toBe('synthetic-alt');
      expect(human.rigProfile).toBe('parahuman-synthetic-alt-24-v1');
      expect(human.root.userData.bodyBasis).toBe('synthetic-alt');
      expect(human.meshes['body.skin'].geometry.getAttribute('position').count).toBe(pack.renderVerts);
      expect(human.sockets.head.parent).toBe(human.skeleton.bones.get('head'));
      expect(Object.keys(human.meshes).some((k) => k.startsWith('cloth.') || k.startsWith('outfit.') || k.startsWith('garment.'))).toBe(true);

      // Live switch synthetic-alt -> MPFB
      human.set('frame.basis', 'mpfb');
      expect(human.basis).toBe('mpfb');
      expect(human.rigProfile).toBe(MPFB_RIG_PROFILE);
      expect(human.root.userData.bodyBasis).toBe('mpfb');
      expect(human.meshes['body.skin'].geometry.getAttribute('position').count).toBe(mpfbVertCount);
      expect(human.sockets.head.parent).toBe(human.skeleton.bones.get('head'));
    } finally {
      human.dispose();
    }

    expect(unregisterBodyKernel('synthetic-alt')).toBe(true);
    expect(hasBodyKernel('synthetic-alt')).toBe(false);
    expect(parameterIssues({ 'frame.basis': 'synthetic-alt' }).length).toBeGreaterThan(0);
  }, 20_000);

  it('loads real extracted MetaHuman DNA pack (when present), drapes full outfit, poses, and exports GLB', async () => {
    const mhKernel = initMetaHumanPackFromDir();
    if (!mhKernel) return; // Optional local UE pack not present on this machine

    expect(mhKernel.id).toBe('metahuman');
    expect(hasBodyKernel('metahuman')).toBe(true);

    const human = createHuman({
      quality: 'low',
      textures: false,
      params: {
        'frame.basis': 'metahuman',
        'frame.height': 1.78,
        'body.shoulderWidth': 1.06,
        'outfit.top': 'tunic',
        'outfit.bottom': 'trousers',
        'outfit.shoes': 'boots',
      },
    });

    try {
      expect(human.basis).toBe('metahuman');
      expect(human.rigProfile).toMatch(/^parahuman-metahuman-\d+-v1$/);
      const lowTriCount = (human.meshes['body.skin'].geometry.getIndex()?.count ?? 0) / 3;
      expectSkin(lowTriCount, 9190);

      // Verify medium (27k tris) and full raw MetaHuman LOD0 high (108.8k tris!) quality switching
      human.setQuality('medium');
      const medTriCount = (human.meshes['body.skin'].geometry.getIndex()?.count ?? 0) / 3;
      expectSkin(medTriCount, 27146);

      human.setQuality('high');
      const highTriCount = (human.meshes['body.skin'].geometry.getIndex()?.count ?? 0) / 3;
      expectSkin(highTriCount, 108820);

      // Switch back to low for fast assertions + GLB export
      human.setQuality('low');

      // Verify head.size keeps eyes locked to head bone with zero vertical drift
      const eyeOffsetAt = (hs: number) => {
        human.set('frame.headSize', hs);
        const eyeW = human.getLandmarkWorld('eye.L');
        const headW = human.getLandmarkWorld('head.center');
        return eyeW.y - headW.y;
      };
      const dySmall = eyeOffsetAt(0.86);
      const dyLarge = eyeOffsetAt(1.14);
      // Scaled head should keep eye-to-head-center ratio strictly proportional (no pop-out drift)
      expect(Math.abs(dyLarge - dySmall)).toBeLessThan(0.015);
      human.set('frame.headSize', 1.0);

      const crown = human.getLandmarkWorld('crown');
      expect(crown.y).toBeGreaterThan(1.72);
      expect(crown.y).toBeLessThan(1.84);

      const clothKeys = Object.keys(human.meshes).filter((k) => k.startsWith('garment.'));
      expect(clothKeys.length).toBeGreaterThanOrEqual(3);
      for (const k of clothKeys) {
        const attr = human.meshes[k].geometry.getAttribute('position');
        expect(attr.count).toBeGreaterThan(50);
        for (let i = 0; i < Math.min(attr.count, 100); i++) {
          expect(Number.isFinite(attr.getX(i))).toBe(true);
          expect(Number.isFinite(attr.getY(i))).toBe(true);
          expect(Number.isFinite(attr.getZ(i))).toBe(true);
        }
      }

      human.setPose('a-pose');
      human.setExpression('mouth_smile', 0.6);
      const glb = await human.exportGLB();
      expect(glb.byteLength).toBeGreaterThan(100_000);
      expect(new TextDecoder().decode(new Uint8Array(glb, 0, 4))).toBe('glTF');

      // Live A/B switch MetaHuman -> MPFB2
      human.set('frame.basis', 'mpfb');
      expect(human.basis).toBe('mpfb');
      expect(human.rigProfile).toBe(MPFB_RIG_PROFILE);
    } finally {
      human.dispose();
    }
  }, 90_000);

  it('moves the MetaHuman mesh on every frame, body, and head range slider (zero dead controls)', () => {
    const mhKernel = initMetaHumanPackFromDir();
    if (!mhKernel) return;
    const baseParams = { ...createDefaultParams(), 'frame.basis': 'metahuman' };
    const baseP = mhKernel.evaluateMorph(baseParams).skinPositions;

    const maxMove = (patch: Record<string, number>) => {
      const P = mhKernel.evaluateMorph({ ...baseParams, ...patch }).skinPositions;
      let max = 0;
      for (let i = 0; i < P.length; i += 3) {
        const d = Math.hypot(P[i] - baseP[i], P[i + 1] - baseP[i + 1], P[i + 2] - baseP[i + 2]);
        if (d > max) max = d;
      }
      return max;
    };

    const dead: string[] = [];
    for (const def of PARAMS) {
      if (def.kind !== 'range' || !/^(frame|body|head)\./.test(def.id)) continue;
      if (def.id === 'head.tusks') continue; // procedural separate ivory tusk meshes, not skin vertices
      const ends = def.default === def.min ? [def.max] : [def.min, def.max];
      for (const value of ends) {
        if (maxMove({ [def.id]: value }) < 0.0005) dead.push(`${def.id}=${value}`);
      }
    }
    expect(dead).toEqual([]);
  }, 30_000);

  it('keeps all 94 MetaHuman sliders seam-free (<2.2x max edge stretch) and gives natural female bust projection', () => {
    const mhKernel = initMetaHumanPackFromDir();
    if (!mhKernel) return;
    const baseParams = { ...createDefaultParams(), 'frame.basis': 'metahuman' };
    const restMorph = mhKernel.evaluateMorph(baseParams);
    const restPos = restMorph.skinPositions;
    const tris = restMorph.topology.skinTri;

    const edgeSet = new Map<string, [number, number]>();
    for (let i = 0; i < tris.length; i += 3) {
      const a = tris[i]!, b = tris[i + 1]!, c = tris[i + 2]!;
      for (const [u, v] of [[a, b], [b, c], [c, a]]) {
        const lo = u < v ? u : v;
        const hi = u < v ? v : u;
        const key = `${lo}:${hi}`;
        if (!edgeSet.has(key)) edgeSet.set(key, [lo, hi]);
      }
    }
    const edges = [...edgeSet.values()];
    const restLens = new Float32Array(edges.length);
    for (let i = 0; i < edges.length; i++) {
      const [u, v] = edges[i]!;
      restLens[i] = Math.hypot(
        restPos[u * 3]! - restPos[v * 3]!,
        restPos[u * 3 + 1]! - restPos[v * 3 + 1]!,
        restPos[u * 3 + 2]! - restPos[v * 3 + 2]!,
      );
    }

    const maxStretch = (patch: Record<string, number>) => {
      const pos = mhKernel.evaluateMorph({ ...baseParams, ...patch }).skinPositions;
      let maxR = 0;
      for (let i = 0; i < edges.length; i++) {
        const rl = restLens[i]!;
        if (rl < 0.0008) continue;
        const [u, v] = edges[i]!;
        const r =
          Math.hypot(
            pos[u * 3]! - pos[v * 3]!,
            pos[u * 3 + 1]! - pos[v * 3 + 1]!,
            pos[u * 3 + 2]! - pos[v * 3 + 2]!,
          ) / rl;
        if (r > maxR) maxR = r;
      }
      return maxR;
    };

    const torn: string[] = [];
    for (const def of PARAMS) {
      if (def.kind !== 'range' || !/^(frame|body|head)\./.test(def.id)) continue;
      for (const value of [def.min, def.max]) {
        const r = maxStretch({ [def.id]: value });
        if (r > 2.2) torn.push(`${def.id}=${value} (${r.toFixed(2)}x)`);
      }
    }
    expect(torn).toEqual([]);

    // Verify female bust projection scales meaningfully across body.chestShape
    const measureBustProj = (chestShape: number, fat = 0.25) => {
      const pos = mhKernel.evaluateMorph({
        ...baseParams,
        'body.gender': 0,
        'body.fat': fat,
        'body.chestShape': chestShape,
      }).skinPositions;
      let maxBustZ = -Infinity;
      let sternumZ = -Infinity;
      for (let i = 0; i < pos.length / 3; i++) {
        const x = pos[i * 3]!, y = pos[i * 3 + 1]!, z = pos[i * 3 + 2]!;
        if (y > 1.16 && y < 1.32 && Math.abs(x) > 0.04 && Math.abs(x) < 0.12 && z > maxBustZ) maxBustZ = z;
        if (y > 1.24 && y < 1.32 && Math.abs(x) < 0.015 && z > sternumZ) sternumZ = z;
      }
      return maxBustZ - sternumZ;
    };
    expect(measureBustProj(0.0, 0.25)).toBeLessThan(0.025);
    expect(measureBustProj(0.85, 0.25)).toBeGreaterThan(0.055);
    expect(measureBustProj(0.90, 0.90)).toBeGreaterThan(0.060);
  }, 45_000);

  it('round-trips all eight posed weights through a cloth settle on the host and rejects an incomplete one', async () => {
    const k = initGnmPackFromDir();
    if (!k) return;
    const h = createHuman({
      params: { ...createDefaultParams(), 'frame.basis': k.id, 'outfit.top': 'shirt', 'outfit.bottom': 'none',
        'outfit.belt': 'none', 'outfit.cloak': 'none', 'outfit.shoes': 'barefoot' },
      quality: 'low', textures: false,
    });
    h.setPose('wave');
    h.root.rotation.y = 0.74;
    const shirt = h.meshes['garment.shirt'];
    const pattern = shirt.geometry;
    const before = Float32Array.from(pattern.attributes.position.array);
    // Where the shirt is in the pose the figure stands in. Settling may bind it to other skin, but must not move it there.
    const stands = (): Float32Array => {
      const g = shirt.geometry.attributes, out = new Float32Array(g.position.count * 3), { skeleton } = shirt as SkinnedMesh, p = new Vector3();
      h.root.updateMatrixWorld(true);
      const moves = skeleton.bones.map((b, i) => new Matrix4().multiplyMatrices(b.matrixWorld, skeleton.boneInverses[i]));
      for (let v = 0; v < g.position.count; v++) {
        const sum = new Vector3();
        for (const [ids, shares] of [['skinIndex', 'skinWeight'], ['JOINTS_1', 'WEIGHTS_1']]) for (let j = 0; j < 4; j++) {
          const w = g[shares].getComponent(v, j);
          if (w) sum.addScaledVector(p.fromBufferAttribute(g.position, v).applyMatrix4(moves[g[ids].getComponent(v, j)]), w);
        }
        sum.toArray(out, v * 3);
      }
      return out;
    };
    const moved = (a: Float32Array, b: Float32Array): number[] => Array.from({ length: a.length / 3 }, (_, v) => Math.hypot(a[v * 3] - b[v * 3], a[v * 3 + 1] - b[v * 3 + 1], a[v * 3 + 2] - b[v * 3 + 2])).sort((x, y) => x - y);
    const stood = stands();
    // Echo the input pose, refined once, to isolate the skinning round trip from the physical motion.
    const host = hostNedoRunner(async body => {
      const { positions, indices, parts, options } = JSON.parse(body);
      expect(options).toEqual({ fit: 'fitted' });
      expect(parts[0].name).toBe('body.skin');
      expect(parts[0].triCount).toBeCloseTo(3140, -1);
      const part = parts.find((p: { name: string }) => p.name === 'garment.shirt');
      const tris = new Uint32Array(decodePoints(indices).buffer).slice(part.triStart * 3, (part.triStart + part.triCount) * 3);
      const { parents } = subdivide(part.vertCount, tris.map(v => v - part.vertStart));
      const own = decodePoints(positions).slice(part.vertStart * 3, (part.vertStart + part.vertCount) * 3);
      return {
        garments: { 'garment.shirt': { positions: encodeWords(subdividePoints(own, parents)), subdivisions: 1 } },
        report: { device: 'test', steps: 120, iterations: 12, clothVerts: part.vertCount, fabric: 'tailored', parts: [{ name: 'garment.shirt' }] },
      };
    });
    const drape = await settleNedoDrape(h, host, { fit: 'fitted' });
    expect(applyNedoDrape(h, JSON.parse(JSON.stringify(drape)))).toBe(true);
    const settled = shirt.geometry.attributes.position;
    expect(settled.count).toBeGreaterThan(before.length / 3);
    expect(shirt.geometry.attributes.uv.count).toBe(settled.count);
    const by = moved(stood, stands());
    // This pattern cuts into the raised arm in places, and is lifted off it there.
    expect(by[Math.floor(0.5 * by.length)]).toBeLessThan(0.001);
    expect(by[Math.floor(0.9 * by.length)]).toBeLessThan(0.006);
    // Settling again must start from the pattern, not from the settled cloth.
    expect((await settleNedoDrape(h, host, { fit: 'fitted' })).positions).toEqual(drape.positions);
    resetNedoDrape(h);
    expect(shirt.geometry).toBe(pattern);
    expect(pattern.attributes.position.array).toEqual(before);

    // Drapes saved before the browser solver keep the pattern's own mesh.
    const old = { source: drape.source, report: drape.report, positions: { 'garment.shirt': encodeWords(before) } };
    expect(applyNedoDrape(h, old)).toBe(true);
    expect(shirt.geometry.attributes.position.count).toBe(before.length / 3);
    expect(applyNedoDrape(h, { ...drape, source: 'different build' })).toBe(false);
    await expect(settleNedoDrape(h, async () => ({ garments: {}, report: drape.report as ClothSettleReport }))).rejects.toThrow('Incomplete NeDO');
    h.dispose();
    unregisterBodyKernel(k.id);
  }, 60000);

  it('loads Apache-2.0 GNM Body v4.0 .aspack, builds dressed posed human, and responds smoothly to sliders', async () => {
    const gnmKernel = initGnmPackFromDir();
    if (!gnmKernel) return;
    expect(gnmKernel.id).toBe('gnm');
    expect(hasBodyKernel('gnm')).toBe(true);

    const human = createHuman({
      params: {
        ...createDefaultParams(),
        'frame.basis': 'gnm',
        'frame.height': 1.76,
        'body.gender': 0.1,
        'body.fat': 0.35,
        'outfit.top': 'shirt',
        'outfit.bottom': 'trousers',
        'outfit.shoes': 'boots',
      },
      quality: 'medium',
      textures: false,
      seed: 1,
    });
    expect(human.basis).toBe('gnm');
    expect(human.rigProfile).toBe(MPFB_RIG_PROFILE);
    const original = human.meshes['body.skin'].geometry;
    expectSkin(original.index!.count / 3, 26756);
    const morph = gnmKernel.evaluateMorph(human.params);
    const fitted = gnmKernel.fitSkeleton(morph, human.params);
    for (const [quality, count] of [['low', 3140], ['high', 63496]] as const) {
      const geo = gnmKernel.buildSkinGeometry(morph, fitted, human.params, quality);
      expect(geo.index!.count / 3).toBeCloseTo(count, -1);
      expect(geo.userData.mpfbRegions.length).toBe(geo.attributes.position.count);
      expect(Object.keys(gnmKernel.attachExpressions(geo, morph))).toHaveLength(8);
      geo.dispose();
    }
    const glb = await human.exportGLB({ triangleBudget: 8000 });
    const length = new DataView(glb).getUint32(12, true);
    const doc = JSON.parse(new TextDecoder().decode(new Uint8Array(glb, 20, length)));
    let triangles = 0;
    for (const mesh of doc.meshes) for (const primitive of mesh.primitives) {
      triangles += doc.accessors[primitive.indices].count / 3;
      expect(primitive.attributes.JOINTS_1).toBeUndefined();
      if (primitive.targets) expect(primitive.targets.length).toBe(8);
    }
    expect(triangles).toBeGreaterThan(7500);
    expect(triangles).toBeLessThan(8500);
    expect(doc.skins[0].joints).toHaveLength(125);
    expect(human.meshes['body.skin'].geometry).toBe(original);
    expect(original.attributes.JOINTS_1).toBeDefined();
    const rig = human.skeleton.mpfbRig!;
    const defaults = createDefaultParams();
    const donor = mpfbBodyKernel.fitSkeleton(mpfbBodyKernel.evaluateMorph(defaults), defaults);
    const layout = (bones: typeof donor.bones) => bones.map(({ name, kind, parent }) => [name, kind, parent]);
    expect(layout(rig.fitted.bones)).toEqual(layout(donor.bones));
    expect(rig.compiledRules).toBeTruthy();
    expect(human.skeleton.bones.size).toBe(52);
    const active = new Set<number>();
    for (let i = 0; i < rig.fitted.skinIdx8.length; i++) {
      if (rig.fitted.skinW8[i] > 0.001) active.add(rig.fitted.skinIdx8[i]);
    }
    for (const bone of ['upperarm_twist_01_l', 'h_pec_r', 'breast_l', 'breast_r']) {
      expect(active.has(rig.indexByName.get(bone)!)).toBe(true);
    }
    expect(human.getLandmarkWorld('crown').y).toBeCloseTo(1.76, 1);
    const wrist = human.getLandmarkWorld('wrist.R').clone();
    human.setPose('wave');
    expect(human.getLandmarkWorld('wrist.R').y).toBeGreaterThan(wrist.y + 0.5);
    human.update({ 'body.shoulderWidth': 1.08 });
    expect(human.skeleton.mpfbRig!.compiledRules).toBeTruthy();
    expect(human.getLandmarkWorld('wrist.R').y).toBeGreaterThan(wrist.y + 0.5);
    human.setExpressions({ blink_L: 0.8, mouth_smile: 0.4 });
    human.dispose();

    // Verify macro gender + fat sliders deform meaningfully without tearing
    const baseP = gnmKernel.evaluateMorph({ ...createDefaultParams(), 'frame.basis': 'gnm' }).skinPositions;
    const heavyMaleP = gnmKernel.evaluateMorph({
      ...createDefaultParams(),
      'frame.basis': 'gnm',
      'body.gender': 1,
      'body.fat': 0.9,
      'body.shoulderWidth': 1.15,
    }).skinPositions;
    let maxDisp = 0;
    for (let i = 0; i < baseP.length; i += 3) {
      const d = Math.hypot(
        heavyMaleP[i]! - baseP[i]!,
        heavyMaleP[i + 1]! - baseP[i + 1]!,
        heavyMaleP[i + 2]! - baseP[i + 2]!,
      );
      if (d > maxDisp) maxDisp = d;
    }
    expect(maxDisp).toBeGreaterThan(0.03);
    unregisterBodyKernel('gnm');
  }, 60_000);
});
