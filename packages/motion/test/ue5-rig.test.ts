import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  Bone,
  BoxGeometry,
  BufferAttribute,
  Group,
  Matrix4,
  MeshStandardMaterial,
  Quaternion,
  Skeleton,
  SkinnedMesh,
  Vector3,
} from 'three';
import { describe, expect, it } from 'vitest';
import {
  CANONICAL_FPS_RIG_ID,
  CANONICAL_HUMANOID_RIG_ID,
  HUMANOID_RIG_CONTRACT,
  resolveRigProfile,
  UE5_CORE_82_JOINT_NAMES,
  UE5_FPS_72_JOINT_NAMES,
} from '../src/authoring/rig-registry.js';
import {
  buildCanonicalUe5Skeleton,
  convertCharacterSceneToUe5Core82,
  convertGlbToUe5Core82,
  isUe5DistalFirstTwistLayout,
  solveUe5TwistBones,
  UE5_TWIST_CHAINS,
} from '../src/retarget/ue5-rig.js';
import { retargetCanonicalHumanoid, somaMotionToSkeletonClip } from '../src/retarget/soma-retarget.js';
import { validateSomaMotionDocument } from '../src/authoring/index.js';
import { exportSkeletonOnlyClipsGlb } from '../src/authoring/fps-rig.js';
import { auditGlbAnimation } from '../src/authoring/audit-glb.js';
import { loadGlbAsset } from '../src/pack-loader.js';
import { validateMotionBankSpec, MOTION_BANK_SCHEMA } from '../src/authoring/bank-schemas.js';
import { validateMotionPackSpec, MOTION_PACK_SCHEMA } from '../src/authoring/pack-schemas.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

// Minimal FileReader polyfill for Three.js GLTFExporter in Vitest Node environment
if (typeof globalThis.FileReader === 'undefined') {
  class NodeFileReader {
    result: ArrayBuffer | null = null;
    onloadend: (() => void) | null = null;
    onerror: ((err: unknown) => void) | null = null;
    readAsArrayBuffer(blob: Blob) {
      blob
        .arrayBuffer()
        .then((buf) => {
          this.result = buf;
          this.onloadend?.();
        })
        .catch((err) => this.onerror?.(err));
    }
  }
  (globalThis as unknown as { FileReader: typeof NodeFileReader }).FileReader = NodeFileReader;
}

/** Build a synthetic legacy MPFB-style 4-spine character with -90 deg X Root, reversed twists, h_deltoid_l, and eye.L/R locators. */
function buildSyntheticLegacyMpfbScene(): { root: Group; eyeLWorld: Vector3; eyeRWorld: Vector3 } {
  const root = new Group();
  root.name = 'LegacyParahuman';

  const makeBone = (name: string, worldPos: [number, number, number], parent?: Bone, localRot?: Quaternion): Bone => {
    const b = new Bone();
    b.name = name;
    if (parent) {
      parent.updateMatrixWorld(true);
      const invP = parent.matrixWorld.clone().invert();
      const localP = new Vector3(...worldPos).applyMatrix4(invP);
      b.position.copy(localP);
      if (localRot) b.quaternion.copy(localRot);
      parent.add(b);
    } else {
      b.position.set(...worldPos);
      if (localRot) b.quaternion.copy(localRot);
      root.add(b);
    }
    b.updateMatrixWorld(true);
    return b;
  };

  // Classic legacy Z-up Root rotated -90 deg around X
  const rotNeg90X = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), -Math.PI / 2);
  const bRoot = makeBone('Root', [0, 0, 0], undefined, rotNeg90X);
  const pelvis = makeBone('pelvis', [0, 0.96, 0], bRoot);
  const s1 = makeBone('spine_01', [0, 1.06, 0], pelvis);
  const s2 = makeBone('spine_02', [0, 1.18, 0], s1);
  const s3 = makeBone('spine_03', [0, 1.30, 0], s2);
  const s4 = makeBone('spine_04', [0, 1.44, 0], s3);
  const neck1 = makeBone('neck_01', [0, 1.52, 0], s4);
  const head = makeBone('head', [0, 1.62, 0], neck1);
  const breastL = makeBone('breast_l', [0.09, 1.34, 0.09], s4);

  // Non-joint eye locators under head (matches real Parahuman GLB structure)
  const eyeL = new Group();
  eyeL.name = 'eye.L';
  const eyeLWorld = new Vector3(0.034, 1.69, 0.095);
  head.updateMatrixWorld(true);
  eyeL.position.copy(eyeLWorld.clone().applyMatrix4(head.matrixWorld.clone().invert()));
  head.add(eyeL);

  const eyeR = new Group();
  eyeR.name = 'eye.R';
  const eyeRWorld = new Vector3(-0.034, 1.69, 0.095);
  eyeR.position.copy(eyeRWorld.clone().applyMatrix4(head.matrixWorld.clone().invert()));
  head.add(eyeR);

  // Left arm with LEGACY proximal-first lowerarm_twist_01/02 + h_deltoid_l
  const clavL = makeBone('clavicle_l', [0.06, 1.44, 0], s4);
  const hDeltoidL = makeBone('h_deltoid_l', [0.16, 1.43, 0], clavL);
  const uaL = makeBone('upperarm_l', [0.18, 1.42, 0], clavL);
  const laL = makeBone('lowerarm_l', [0.42, 1.24, 0], uaL);
  // Legacy MPFB: twist_01 near elbow, twist_02 near wrist (opposite of UE5!)
  const laTw1L = makeBone('lowerarm_twist_01_l', [0.48, 1.19, 0], laL);
  const laTw2L = makeBone('lowerarm_twist_02_l', [0.58, 1.11, 0], laL);
  const handL = makeBone('hand_l', [0.64, 1.06, 0], laL);
  const idx1L = makeBone('index_01_l', [0.71, 1.01, 0.02], handL);
  const idx2L = makeBone('index_02_l', [0.74, 0.99, 0.02], idx1L);
  const idx3L = makeBone('index_03_l', [0.76, 0.97, 0.02], idx2L);

  // Right arm & legs (minimal set; remaining joints fall back cleanly to stature-scaled contract offsets)
  const clavR = makeBone('clavicle_r', [-0.06, 1.44, 0], s4);
  const uaR = makeBone('upperarm_r', [-0.18, 1.42, 0], clavR);
  const laR = makeBone('lowerarm_r', [-0.42, 1.24, 0], uaR);
  const handR = makeBone('hand_r', [-0.64, 1.06, 0], laR);
  const thighL = makeBone('thigh_l', [0.10, 0.92, 0], pelvis);
  const calfL = makeBone('calf_l', [0.10, 0.50, 0], thighL);
  const footL = makeBone('foot_l', [0.10, 0.08, 0], calfL);
  const ballL = makeBone('ball_l', [0.10, 0.02, 0.14], footL);
  const thighR = makeBone('thigh_r', [-0.10, 0.92, 0], pelvis);
  const calfR = makeBone('calf_r', [-0.10, 0.50, 0], thighR);
  const footR = makeBone('foot_r', [-0.10, 0.08, 0], calfR);
  const ballR = makeBone('ball_r', [-0.10, 0.02, 0.14], footR);

  const bones = [
    bRoot, pelvis, s1, s2, s3, s4, neck1, head, breastL,
    clavL, hDeltoidL, uaL, laL, laTw1L, laTw2L, handL, idx1L, idx2L, idx3L,
    clavR, uaR, laR, handR,
    thighL, calfL, footL, ballL, thighR, calfR, footR, ballR,
  ];
  const geom = new BoxGeometry(0.4, 1.6, 0.25, 2, 4, 2);
  geom.translate(0, 0.9, 0);
  const vCount = geom.getAttribute('position').count;
  const idx0 = new Uint16Array(vCount * 4);
  const w0 = new Float32Array(vCount * 4);
  const idx1 = new Uint16Array(vCount * 4);
  const w1 = new Float32Array(vCount * 4);
  for (let v = 0; v < vCount; v++) {
    // 6 influences across s4, breast_l, h_deltoid_l, lowerarm_twist_01_l, neck_01, pelvis
    idx0.set([5, 8, 10, 13], v * 4);
    w0.set([0.30, 0.15, 0.20, 0.15], v * 4);
    idx1.set([6, 1, 0, 0], v * 4);
    w1.set([0.10, 0.10, 0, 0], v * 4);
  }
  geom.setAttribute('skinIndex', new BufferAttribute(idx0, 4));
  geom.setAttribute('skinWeight', new BufferAttribute(w0, 4));
  geom.setAttribute('skinIndex1', new BufferAttribute(idx1, 4));
  geom.setAttribute('skinWeight1', new BufferAttribute(w1, 4));

  // Add a facial morph target to verify preservation
  const morphPos = new Float32Array(vCount * 3);
  morphPos[1] = 0.015;
  geom.morphAttributes.position = [new BufferAttribute(morphPos, 3)];

  const mesh = new SkinnedMesh(geom, new MeshStandardMaterial({ color: 0xcccccc }));
  mesh.name = 'body.skin';
  mesh.morphTargetDictionary = { jawOpen: 0 };
  mesh.morphTargetInfluences = [0];
  root.updateMatrixWorld(true);
  const skel = new Skeleton(bones);
  skel.calculateInverses();
  mesh.bind(skel, new Matrix4());
  root.add(mesh);
  root.updateMatrixWorld(true);

  return { root, eyeLWorld, eyeRWorld };
}

/** Synthesize a minimal binary GLB with legacy MPFB joints, embedded PNG texture, morph target, socket.hand.R, and legacy animation. */
function buildSyntheticLegacyGlb(): { glb: ArrayBuffer; socketWorldPos: Vector3 } {
  // 4-joint legacy skeleton: 0=Root (-90 X), 1=pelvis, 2=spine_04, 3=hand_r + 4=socket.hand.R + 5=mesh
  const rotNeg90X = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), -Math.PI / 2);
  const mRoot = new Matrix4().makeRotationFromQuaternion(rotNeg90X);
  const mPelvis = new Matrix4().makeTranslation(0, 0.96, 0);
  const mSpine4 = new Matrix4().makeTranslation(0, 1.44, 0);
  const mHandR = new Matrix4().makeTranslation(-0.62, 1.04, 0.02);
  const socketWorldPos = new Vector3(-0.64, 1.07, 0.05);

  const rel = (parent: Matrix4, child: Matrix4) => {
    const l = parent.clone().invert().multiply(child);
    const p = new Vector3();
    const q = new Quaternion();
    const s = new Vector3();
    l.decompose(p, q, s);
    return { t: [p.x, p.y, p.z], r: [q.x, q.y, q.z, q.w] };
  };

  const pelRel = rel(mRoot, mPelvis);
  const sp4Rel = rel(mPelvis, mSpine4);
  const hndRel = rel(mSpine4, mHandR);
  const sockRel = rel(mHandR, new Matrix4().makeTranslation(socketWorldPos.x, socketWorldPos.y, socketWorldPos.z));

  const positions = new Float32Array([0, 0.9, 0, 0.1, 1.4, 0, -0.1, 1.4, 0]);
  const morphDelta = new Float32Array([0, 0.01, 0, 0, 0.01, 0, 0, 0.01, 0]);
  const joints0 = new Uint16Array([1, 2, 3, 0, 2, 1, 0, 0, 3, 2, 0, 0]);
  const weights0 = new Float32Array([0.6, 0.3, 0.1, 0, 0.7, 0.3, 0, 0, 0.8, 0.2, 0, 0]);
  const indices = new Uint16Array([0, 1, 2]);
  const ibms = new Float32Array(4 * 16);
  [mRoot, mPelvis, mSpine4, mHandR].forEach((m, i) => ibms.set(m.clone().invert().elements, i * 16));
  const animTimes = new Float32Array([0, 1]);
  const animQuats = new Float32Array([0, 0, 0, 1, 0.1, 0, 0, 0.994987]);
  const dummyPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

  const chunks: Uint8Array[] = [];
  const bufferViews: Array<{ buffer: number; byteOffset: number; byteLength: number }> = [];
  let cursor = 0;
  const pushBv = (arr: ArrayBufferView): number => {
    const u8 = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
    const idx = bufferViews.length;
    bufferViews.push({ buffer: 0, byteOffset: cursor, byteLength: u8.byteLength });
    const padded = (u8.byteLength + 3) & ~3;
    chunks.push(u8);
    if (padded > u8.byteLength) chunks.push(new Uint8Array(padded - u8.byteLength));
    cursor += padded;
    return idx;
  };

  const bvPos = pushBv(positions);
  const bvMorph = pushBv(morphDelta);
  const bvJ0 = pushBv(joints0);
  const bvW0 = pushBv(weights0);
  const bvIdx = pushBv(indices);
  const bvIbm = pushBv(ibms);
  const bvTime = pushBv(animTimes);
  const bvRot = pushBv(animQuats);
  const bvPng = pushBv(dummyPng);

  const doc = {
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0, 5] }],
    nodes: [
      { name: 'Root', rotation: [rotNeg90X.x, rotNeg90X.y, rotNeg90X.z, rotNeg90X.w], children: [1] },
      { name: 'pelvis', translation: pelRel.t, rotation: pelRel.r, children: [2] },
      { name: 'spine_04', translation: sp4Rel.t, rotation: sp4Rel.r, children: [3] },
      { name: 'hand_r', translation: hndRel.t, rotation: hndRel.r, children: [4] },
      { name: 'socket.hand.R', translation: sockRel.t, rotation: sockRel.r },
      { name: 'body.skin', mesh: 0, skin: 0 },
    ],
    skins: [{ joints: [0, 1, 2, 3], skeleton: 0, inverseBindMatrices: 5 }],
    meshes: [
      {
        name: 'body.skin',
        extras: { targetNames: ['blink_L'] },
        primitives: [
          {
            attributes: { POSITION: 0, JOINTS_0: 2, WEIGHTS_0: 3 },
            indices: 4,
            material: 0,
            targets: [{ POSITION: 1 }],
          },
        ],
      },
    ],
    materials: [{ name: 'skin', pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
    textures: [{ source: 0 }],
    images: [{ bufferView: bvPng, mimeType: 'image/png', name: 'atlas' }],
    animations: [
      {
        name: 'hand.close.R',
        samplers: [{ input: 6, output: 7 }],
        channels: [{ sampler: 0, target: { node: 3, path: 'rotation' } }],
      },
    ],
    accessors: [
      { bufferView: bvPos, componentType: 5126, count: 3, type: 'VEC3', min: [-0.1, 0.9, 0], max: [0.1, 1.4, 0] },
      { bufferView: bvMorph, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0.01, 0], max: [0, 0.01, 0] },
      { bufferView: bvJ0, componentType: 5123, count: 3, type: 'VEC4' },
      { bufferView: bvW0, componentType: 5126, count: 3, type: 'VEC4' },
      { bufferView: bvIdx, componentType: 5123, count: 3, type: 'SCALAR' },
      { bufferView: bvIbm, componentType: 5126, count: 4, type: 'MAT4' },
      { bufferView: bvTime, componentType: 5126, count: 2, type: 'SCALAR', min: [0], max: [1] },
      { bufferView: bvRot, componentType: 5126, count: 2, type: 'VEC4' },
    ],
    bufferViews,
    buffers: [{ byteLength: cursor }],
  };

  const jsonBytes = new TextEncoder().encode(JSON.stringify(doc));
  const jsonPadLen = (jsonBytes.byteLength + 3) & ~3;
  const totalLen = 12 + 8 + jsonPadLen + 8 + cursor;
  const out = new ArrayBuffer(totalLen);
  const u8 = new Uint8Array(out);
  const dv = new DataView(out);
  dv.setUint32(0, 0x46546c67, true);
  dv.setUint32(4, 2, true);
  dv.setUint32(8, totalLen, true);
  dv.setUint32(12, jsonPadLen, true);
  dv.setUint32(16, 0x4e4f534a, true);
  u8.set(jsonBytes, 20);
  for (let i = jsonBytes.byteLength; i < jsonPadLen; i++) u8[20 + i] = 0x20;
  const binOff = 20 + jsonPadLen;
  dv.setUint32(binOff, cursor, true);
  dv.setUint32(binOff + 4, 0x004e4942, true);
  let p = binOff + 8;
  for (const ch of chunks) {
    u8.set(ch, p);
    p += ch.byteLength;
  }
  return { glb: out, socketWorldPos };
}

describe('humanoid-v2 rig contract (ue5-core-82 & ue5-fps-72)', () => {
  it('enforces all structural invariants in humanoid-rig-contract.json', () => {
    expect(CANONICAL_HUMANOID_RIG_ID).toBe('ue5-core-82');
    expect(CANONICAL_FPS_RIG_ID).toBe('fp-view-68');
    expect(UE5_CORE_82_JOINT_NAMES).toHaveLength(82);
    expect(UE5_FPS_72_JOINT_NAMES).toHaveLength(72);

    const seen = new Set<string>();
    for (const j of HUMANOID_RIG_CONTRACT.joints) {
      expect(j.name).toMatch(/^[a-z0-9_]+$/);
      expect(seen.has(j.name)).toBe(false);
      if (j.parent !== null) {
        expect(seen.has(j.parent)).toBe(true); // strict parent-before-child
      }
      seen.add(j.name);
    }

    // FPS 72 is a strict subset omitting eye_l, eye_r, and the 8 leg twist bones
    const coreSet = new Set(UE5_CORE_82_JOINT_NAMES);
    const fpsSet = new Set(UE5_FPS_72_JOINT_NAMES);
    for (const name of UE5_FPS_72_JOINT_NAMES) {
      expect(coreSet.has(name)).toBe(true);
    }
    const omitted = UE5_CORE_82_JOINT_NAMES.filter((n) => !fpsSet.has(n));
    expect(omitted.sort()).toEqual([
      'calf_twist_01_l',
      'calf_twist_01_r',
      'calf_twist_02_l',
      'calf_twist_02_r',
      'eye_l',
      'eye_r',
      'thigh_twist_01_l',
      'thigh_twist_01_r',
      'thigh_twist_02_l',
      'thigh_twist_02_r',
    ]);

    // Root is exact identity Y-up at (0, 0, 0)
    const rootEntry = HUMANOID_RIG_CONTRACT.joints[0];
    expect(rootEntry.name).toBe('root');
    expect(rootEntry.parent).toBeNull();
    expect(rootEntry.world).toEqual([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

    // All 8 twist chains reference valid contract joints
    expect(UE5_TWIST_CHAINS).toHaveLength(8);
    for (const ch of UE5_TWIST_CHAINS) {
      expect(coreSet.has(ch.driver)).toBe(true);
      for (const out of ch.outputs) {
        expect(coreSet.has(out.bone)).toBe(true);
      }
    }
  });

  it('registers aliases in rig-registry and accepts ue5 profiles in pack/bank schemas', () => {
    for (const alias of ['ue5-core-82', 'humanoid-v2', 'ue5-core', 'metahuman-core', 'ue5']) {
      expect(resolveRigProfile(alias)?.id).toBe('ue5-core-82');
    }
    for (const alias of ['ue5-fps-72', 'humanoid-v2-fps', 'ue5-fps']) {
      expect(resolveRigProfile(alias)?.id).toBe('ue5-fps-72');
    }

    const packRes = validateMotionPackSpec({
      schema: MOTION_PACK_SCHEMA,
      id: 'ue5-test-pack',
      rig: 'ue5-core-82',
      clips: [{ id: 'walk', name: 'Walk', source: { kind: 'seed', seedId: 'villager_walk_loop' } }],
    });
    expect(packRes.ok).toBe(true);

    const bankRes = validateMotionBankSpec({
      schema: MOTION_BANK_SCHEMA,
      id: 'ue5-test-bank',
      version: '1.0.0',
      rig: 'ue5-core-82',
      frames: { adult: { referenceGlb: 'man.glb', packs: ['villager_locomotion'] } },
      activities: { walk: { mode: 'locomotion', clip: 'Walk' } },
    });
    expect(bankRes.ok).toBe(true);
  });

  it('builds canonical ue5-core-82 / ue5-fps-72 skeletons and solves UE5 twist shares accurately', () => {
    const full = buildCanonicalUe5Skeleton('ue5-core-82');
    expect(full.skeleton.bones).toHaveLength(82);
    expect(isUe5DistalFirstTwistLayout(full.bonesByName)).toBe(true);
    const rootBone = full.bonesByName.get('root')!;
    expect(rootBone.position.length()).toBe(0);
    expect(rootBone.quaternion.angleTo(new Quaternion())).toBeLessThan(1e-6);

    const fps = buildCanonicalUe5Skeleton('ue5-fps-72');
    expect(fps.skeleton.bones).toHaveLength(72);
    expect(fps.bonesByName.has('eye_l')).toBe(false);
    expect(fps.bonesByName.has('calf_twist_01_l')).toBe(false);

    // Rotate hand_l +60 deg around local X -> lowerarm_twist_01_l gets +48 deg (+0.80), 02 gets +12 deg (+0.20)
    const handL = full.bonesByName.get('hand_l')!;
    const handRest = full.restLocalQuats.get('hand_l')!;
    const rot60X = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), (60 * Math.PI) / 180);
    handL.quaternion.copy(handRest).multiply(rot60X).normalize();

    // Rotate upperarm_l +50 deg around local X -> upperarm_twist_01_l counter-rotates -40 deg (-0.80)
    const uaL = full.bonesByName.get('upperarm_l')!;
    const uaRest = full.restLocalQuats.get('upperarm_l')!;
    const rot50X = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), (50 * Math.PI) / 180);
    uaL.quaternion.copy(uaRest).multiply(rot50X).normalize();

    solveUe5TwistBones(full.bonesByName, full.restLocalQuats);

    const measureLocalXDeg = (boneName: string): number => {
      const b = full.bonesByName.get(boneName)!;
      const r = full.restLocalQuats.get(boneName)!;
      const d = r.clone().invert().multiply(b.quaternion).normalize();
      return (2 * Math.atan2(d.x, d.w) * 180) / Math.PI;
    };

    expect(measureLocalXDeg('lowerarm_twist_01_l')).toBeCloseTo(48, 1);
    expect(measureLocalXDeg('lowerarm_twist_02_l')).toBeCloseTo(12, 1);
    expect(measureLocalXDeg('upperarm_twist_01_l')).toBeCloseTo(-40, 1);
    expect(measureLocalXDeg('upperarm_twist_02_l')).toBeCloseTo(-10, 1);
  });

  it('converts a legacy MPFB Three.js scene to ue5-core-82 with 0.00 mm rest drift and max-4 skinning', () => {
    const { root, eyeLWorld, eyeRWorld } = buildSyntheticLegacyMpfbScene();
    const { root: outRoot, skeleton, report } = convertCharacterSceneToUe5Core82(root, { profile: 'ue5-core-82' });

    expect(report.profile).toBe('ue5-core-82');
    expect(report.targetJointCount).toBe(82);
    expect(report.sourceWasLegacyMpfb).toBe(true);
    expect(report.maxRestVertexDriftMm).toBeLessThan(0.01);
    expect(report.jointsInserted).toContain('spine_05');
    expect(report.jointsInserted).toContain('neck_02');
    expect(report.jointsInserted).toContain('index_metacarpal_l');

    const boneMap = new Map(skeleton.bones.map((b) => [b.name, b]));
    expect(isUe5DistalFirstTwistLayout(boneMap)).toBe(true);
    expect(boneMap.get('root')!.quaternion.angleTo(new Quaternion())).toBeLessThan(1e-6);

    // Eye bones match legacy eye.L / eye.R world positions
    const outEyeL = new Vector3();
    const outEyeR = new Vector3();
    boneMap.get('eye_l')!.getWorldPosition(outEyeL);
    boneMap.get('eye_r')!.getWorldPosition(outEyeR);
    expect(outEyeL.distanceTo(eyeLWorld)).toBeLessThan(1e-4);
    expect(outEyeR.distanceTo(eyeRWorld)).toBeLessThan(1e-4);

    // Max-4 skin weights, normalized to 1.0, and morph target preserved
    const mesh = outRoot.children.find((c): c is SkinnedMesh => (c as SkinnedMesh).isSkinnedMesh)!;
    expect(mesh).toBeDefined();
    expect(mesh.geometry.getAttribute('skinIndex1')).toBeUndefined();
    expect(mesh.geometry.getAttribute('skinWeight1')).toBeUndefined();
    expect(mesh.morphTargetDictionary?.jawOpen).toBe(0);

    const wAttr = mesh.geometry.getAttribute('skinWeight');
    for (let v = 0; v < wAttr.count; v++) {
      const sum = wAttr.getX(v) + wAttr.getY(v) + wAttr.getZ(v) + wAttr.getW(v);
      expect(sum).toBeCloseTo(1.0, 5);
    }
  });

  it('losslessly converts a binary GLB to ue5-core-82 preserving textures, morphs, and sockets', async () => {
    const { glb: srcGlb, socketWorldPos } = buildSyntheticLegacyGlb();
    const { glb: outGlb, report } = convertGlbToUe5Core82(srcGlb, { profile: 'ue5-core-82' });

    expect(report.targetJointCount).toBe(82);
    expect(report.maxRestVertexDriftMm).toBeLessThan(0.01);
    expect(report.preservedSockets).toEqual(['socket.hand.R']);
    expect(report.strippedAnimations).toEqual(['hand.close.R']);

    // Inspect raw GLB JSON chunk directly
    const dv = new DataView(outGlb);
    const jsonLen = dv.getUint32(12, true);
    const doc = JSON.parse(new TextDecoder().decode(new Uint8Array(outGlb, 20, jsonLen)));
    expect(doc.skins).toHaveLength(1);
    expect(doc.skins[0].joints).toHaveLength(82);
    expect(doc.nodes[0].name).toBe('root');
    expect(doc.nodes[0].rotation).toBeUndefined();
    expect(doc.nodes[0].translation).toBeUndefined();
    expect(doc.images).toHaveLength(1);
    expect(doc.textures).toHaveLength(1);
    expect(doc.materials).toHaveLength(1);
    expect(doc.meshes[0].extras?.targetNames).toEqual(['blink_L']);
    expect(doc.animations).toBeUndefined();
    expect(doc.asset.extras.rigProfile).toBe('ue5-core-82');
    expect(doc.asset.extras.contractVersion).toBe('humanoid-v2');
    const rawSockIdx = doc.nodes.findIndex((n: { name?: string }) => n.name === 'socket.hand.R');
    expect(rawSockIdx).toBeGreaterThanOrEqual(82);
    const rawHandRIdx = doc.nodes.findIndex((n: { name?: string }) => n.name === 'hand_r');
    expect(doc.nodes[rawHandRIdx].children).toContain(rawSockIdx);

    // Reload via Three.js GLTFLoader (Three sanitizes '.' in node names -> 'sockethandR')
    const loaded = await loadGlbAsset(outGlb, { skipTextures: true });
    loaded.scene.updateMatrixWorld(true);
    const sockNode =
      loaded.scene.getObjectByName('socket.hand.R') ?? loaded.scene.getObjectByName('sockethandR');
    expect(sockNode).toBeDefined();
    expect(sockNode!.parent?.name).toBe('hand_r');
    const outSockPos = new Vector3();
    sockNode!.getWorldPosition(outSockPos);
    expect(outSockPos.distanceTo(socketWorldPos)).toBeLessThan(1e-4);
  });

  it('retargets a real SOMA Golden Seed onto ue5-core-82 and passes auditGlbAnimation with zero root-pivot warnings', async () => {
    const seedPath = path.join(REPO_ROOT, 'docs/motion/library/specs/villager_walk_loop.soma.json');
    const raw = JSON.parse(readFileSync(seedPath, 'utf8'));
    const val = validateSomaMotionDocument(raw);
    expect(val.ok).toBe(true);
    const src = somaMotionToSkeletonClip(val.doc!);

    const target = buildCanonicalUe5Skeleton('ue5-core-82');
    const ret = retargetCanonicalHumanoid(src.root, src.skeleton, src.clip, target.root, target.skeleton, {
      fps: 30,
      clipName: 'Villager_Walk_UE5',
      applySoleClearance: false,
      applyGarmentClearance: false,
    });

    const trackNames = new Set(ret.clip.tracks.map((t) => t.name));
    expect(trackNames.has('pelvis.position')).toBe(true);
    expect(trackNames.has('spine_05.quaternion')).toBe(true);
    expect(trackNames.has('neck_02.quaternion')).toBe(true);
    expect(trackNames.has('lowerarm_twist_01_l.quaternion')).toBe(true);
    expect(trackNames.has('lowerarm_twist_02_l.quaternion')).toBe(true);
    expect(trackNames.has('calf_twist_01_l.quaternion')).toBe(true);
    expect(trackNames.has('calf_twist_02_l.quaternion')).toBe(true);

    // Reset target skeleton back to rest before exporting
    const restTarget = buildCanonicalUe5Skeleton('ue5-core-82');
    const glb = await exportSkeletonOnlyClipsGlb(restTarget.skeleton, [{ clip: ret.clip }], {
      rig: 'ue5-core-82',
      fps: 30,
      referenceSkeleton: restTarget.skeleton,
    });

    const audit = await auditGlbAnimation(glb, { targetRig: 'ue5-core-82', fps: 30 });
    expect(audit.ok).toBe(true);
    expect(audit.armature.rootBoneName).toBe('root');
    expect(audit.armature.rootRotationDeg).toBeLessThan(0.01);
    expect(audit.joints.expectedCount).toBe(82);
    expect(audit.joints.matchedCount).toBe(82);
    expect(audit.joints.missingJoints).toEqual([]);
    expect(audit.issues.filter((i) => i.code === 'root-pivot-rotation')).toHaveLength(0);
    expect(audit.issues.filter((i) => i.severity === 'error')).toHaveLength(0);
  });
});
