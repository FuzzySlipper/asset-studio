/**
 * TEST-ONLY synthetic `SpeciesPack` fixtures for `@asset-studio/paracritter` E2E verification.
 *
 * Policy invariant (Patch, 2026-12-17 / #11904 / #11908):
 * - This module lives strictly under `test/fixtures/` and is NEVER imported by `src/`,
 *   NEVER registered by default, NEVER exported from the package, and NEVER listed in an editor.
 */
import {
  AnimationClip,
  Matrix4,
  Quaternion,
  QuaternionKeyframeTrack,
  Vector3,
  type Vector3Tuple,
} from 'three';
import { buildContractBoneWorldQuat } from '@asset-studio/motion';
import type {
  CritterBoneKind,
  CritterBoneSpec,
  CritterSparseTarget,
  SpeciesPack,
} from '../../src/index.js';

interface BoneNodeInput {
  name: string;
  parent: string | null;
  head: Vector3Tuple;
  tail: Vector3Tuple;
  kind?: CritterBoneKind;
}

function buildBoneSpecsFromHeadTail(nodes: readonly BoneNodeInput[]): CritterBoneSpec[] {
  const indexByName = new Map<string, number>();
  const out: CritterBoneSpec[] = [];
  const mat = new Matrix4();
  const pos = new Vector3();
  const scale = new Vector3(1, 1, 1);

  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    const parentIdx = n.parent === null ? -1 : (indexByName.get(n.parent) ?? -1);
    if (n.parent !== null && parentIdx < 0) {
      throw new Error(`Fixture bone "${n.name}" references unknown parent "${n.parent}"`);
    }
    const q =
      n.name === 'root'
        ? new Quaternion()
        : buildContractBoneWorldQuat(
            new Vector3(...n.head),
            new Vector3(...n.tail),
          );
    pos.set(n.head[0], n.head[1], n.head[2]);
    mat.compose(pos, q, scale);
    out.push({
      name: n.name,
      parent: parentIdx,
      kind: n.kind,
      world: Array.from(mat.elements),
    });
    indexByName.set(n.name, i);
  }
  return out;
}

interface TubeRing {
  cx: number;
  cy: number;
  cz: number;
  rx: number;
  ry: number;
  rz: number;
  region: number;
  bone: number;
}

/** Build a lightweight closed capsule/tube mesh bound cleanly to bones for E2E skinning tests. */
function buildMeshFromTubes(
  tubes: ReadonlyArray<{ rings: readonly TubeRing[]; segs?: number; axis: 'z' | 'y' | 'x' }>,
): {
  skinVerts: number;
  renderVerts: number;
  basePositions: Float32Array;
  uvMap: Uint16Array;
  uv: Float32Array;
  tri: Uint16Array;
  skinTri: Uint16Array;
  regions: Uint8Array;
  skinIdx4: Uint16Array;
  skinW4: Float32Array;
} {
  const positions: number[] = [];
  const uvs: number[] = [];
  const regions: number[] = [];
  const tris: number[] = [];
  const bones: number[] = [];

  for (const tube of tubes) {
    const segs = tube.segs ?? 8;
    const base = positions.length / 3;
    for (let r = 0; r < tube.rings.length; r++) {
      const ring = tube.rings[r];
      const vCoord = r / Math.max(1, tube.rings.length - 1);
      for (let s = 0; s < segs; s++) {
        const ang = (s / segs) * Math.PI * 2;
        const ca = Math.cos(ang);
        const sa = Math.sin(ang);
        if (tube.axis === 'z') {
          positions.push(ring.cx + ca * ring.rx, ring.cy + sa * ring.ry, ring.cz);
        } else if (tube.axis === 'y') {
          positions.push(ring.cx + ca * ring.rx, ring.cy, ring.cz + sa * ring.rz);
        } else {
          positions.push(ring.cx, ring.cy + ca * ring.ry, ring.cz + sa * ring.rz);
        }
        uvs.push(s / segs, vCoord);
        regions.push(ring.region);
        bones.push(ring.bone);
      }
    }
    for (let r = 0; r < tube.rings.length - 1; r++) {
      const rowA = base + r * segs;
      const rowB = base + (r + 1) * segs;
      for (let s = 0; s < segs; s++) {
        const sNext = (s + 1) % segs;
        tris.push(rowA + s, rowB + s, rowB + sNext);
        tris.push(rowA + s, rowB + sNext, rowA + sNext);
      }
    }
  }

  const skinVerts = positions.length / 3;
  const uvMap = new Uint16Array(skinVerts);
  const skinIdx4 = new Uint16Array(skinVerts * 4);
  const skinW4 = new Float32Array(skinVerts * 4);
  for (let i = 0; i < skinVerts; i++) {
    uvMap[i] = i;
    skinIdx4[i * 4] = bones[i];
    skinW4[i * 4] = 1;
  }

  return {
    skinVerts,
    renderVerts: skinVerts,
    basePositions: new Float32Array(positions),
    uvMap,
    uv: new Float32Array(uvs),
    tri: new Uint16Array(tris),
    skinTri: new Uint16Array(tris),
    regions: new Uint8Array(regions),
    skinIdx4,
    skinW4,
  };
}

/** Create a clean looping gentle breathing/head-nod contract clip targeting canonical bones. */
export function buildSyntheticIdleClip(
  bones: readonly CritterBoneSpec[],
  name = 'idle',
  duration = 1.6,
): AnimationClip {
  const byName = new Map(bones.map((b) => [b.name, b]));
  const restLocalQ = (boneName: string): Quaternion | null => {
    const b = byName.get(boneName);
    if (!b) return null;
    const wm = new Matrix4().fromArray(b.world);
    const localM =
      b.parent >= 0
        ? new Matrix4().fromArray(bones[b.parent].world).invert().multiply(wm)
        : wm;
    const p = new Vector3();
    const q = new Quaternion();
    const s = new Vector3();
    localM.decompose(p, q, s);
    return q.normalize();
  };

  const times = [0, duration * 0.25, duration * 0.5, duration * 0.75, duration];
  const tracks: QuaternionKeyframeTrack[] = [];

  const addOsc = (boneName: string, axis: Vector3, ampRad: number) => {
    const baseQ = restLocalQ(boneName);
    if (!baseQ) return;
    const vals: number[] = [];
    const dq = new Quaternion();
    const q = new Quaternion();
    for (let i = 0; i < times.length; i++) {
      const phase = (i / (times.length - 1)) * Math.PI * 2;
      dq.setFromAxisAngle(axis, Math.sin(phase) * ampRad);
      q.copy(baseQ).multiply(dq).normalize();
      vals.push(q.x, q.y, q.z, q.w);
    }
    tracks.push(new QuaternionKeyframeTrack(`${boneName}.quaternion`, times, vals));
  };

  addOsc('neck_01', new Vector3(1, 0, 0), 0.06);
  addOsc('head', new Vector3(1, 0, 0), -0.04);
  addOsc('tail_01', new Vector3(0, 0, 1), 0.14);

  return new AnimationClip(name, duration, tracks);
}

/**
 * Conformant `quad-v1` digitigrade quadruped fixture (wolf-like proportions).
 * Includes optional `front_scapula`, `jaw`, `ear_01_l/r`, `eye_l/r`, 4-bone tail;
 * intentionally omits hooves and wings.
 */
export function buildSyntheticDigitigradeQuadPack(
  id = 'test-canid',
  options?: { omitLandmarks?: boolean },
): SpeciesPack {
  const nodes: BoneNodeInput[] = [
    { name: 'root', parent: null, head: [0, 0, 0], tail: [0, 0.1, 0], kind: 'root' },
    { name: 'pelvis', parent: 'root', head: [0, 0.54, -0.32], tail: [0, 0.56, -0.18], kind: 'main' },
    { name: 'spine_01', parent: 'pelvis', head: [0, 0.56, -0.18], tail: [0, 0.58, -0.03], kind: 'main' },
    { name: 'spine_02', parent: 'spine_01', head: [0, 0.58, -0.03], tail: [0, 0.60, 0.12], kind: 'main' },
    { name: 'spine_03', parent: 'spine_02', head: [0, 0.60, 0.12], tail: [0, 0.59, 0.25], kind: 'main' },
    { name: 'chest', parent: 'spine_03', head: [0, 0.59, 0.25], tail: [0, 0.62, 0.36], kind: 'main' },
    { name: 'neck_01', parent: 'chest', head: [0, 0.62, 0.36], tail: [0, 0.70, 0.45], kind: 'main' },
    { name: 'neck_02', parent: 'neck_01', head: [0, 0.70, 0.45], tail: [0, 0.75, 0.53], kind: 'main' },
    { name: 'head', parent: 'neck_02', head: [0, 0.75, 0.53], tail: [0, 0.73, 0.71], kind: 'main' },
    { name: 'head_tip', parent: 'head', head: [0, 0.73, 0.71], tail: [0, 0.73, 0.75], kind: 'leaf' },
    { name: 'jaw', parent: 'head', head: [0, 0.70, 0.56], tail: [0, 0.69, 0.69], kind: 'optional' },
    { name: 'jaw_tip', parent: 'jaw', head: [0, 0.69, 0.69], tail: [0, 0.69, 0.72], kind: 'leaf' },
    { name: 'ear_01_l', parent: 'head', head: [0.045, 0.81, 0.54], tail: [0.055, 0.90, 0.55], kind: 'optional' },
    { name: 'ear_tip_l', parent: 'ear_01_l', head: [0.055, 0.90, 0.55], tail: [0.058, 0.92, 0.55], kind: 'leaf' },
    { name: 'ear_01_r', parent: 'head', head: [-0.045, 0.81, 0.54], tail: [-0.055, 0.90, 0.55], kind: 'optional' },
    { name: 'ear_tip_r', parent: 'ear_01_r', head: [-0.055, 0.90, 0.55], tail: [-0.058, 0.92, 0.55], kind: 'leaf' },
    { name: 'eye_l', parent: 'head', head: [0.036, 0.76, 0.60], tail: [0.036, 0.76, 0.63], kind: 'eye' },
    { name: 'eye_r', parent: 'head', head: [-0.036, 0.76, 0.60], tail: [-0.036, 0.76, 0.63], kind: 'eye' },
    // Tail (4 bones + tip)
    { name: 'tail_01', parent: 'pelvis', head: [0, 0.53, -0.36], tail: [0, 0.48, -0.47], kind: 'main' },
    { name: 'tail_02', parent: 'tail_01', head: [0, 0.48, -0.47], tail: [0, 0.40, -0.57], kind: 'main' },
    { name: 'tail_03', parent: 'tail_02', head: [0, 0.40, -0.57], tail: [0, 0.34, -0.66], kind: 'main' },
    { name: 'tail_04', parent: 'tail_03', head: [0, 0.34, -0.66], tail: [0, 0.32, -0.75], kind: 'main' },
    { name: 'tail_tip', parent: 'tail_04', head: [0, 0.32, -0.75], tail: [0, 0.32, -0.78], kind: 'leaf' },
  ];

  // Forelimbs (front toes at z = +0.32) & Hindlimbs (hind toes at z = -0.32 -> z_mid = 0.000!)
  for (const [s, sign] of [['l', 1], ['r', -1]] as const) {
    nodes.push(
      { name: `front_scapula_${s}`, parent: 'chest', head: [sign * 0.08, 0.63, 0.25], tail: [sign * 0.095, 0.51, 0.31], kind: 'optional' },
      { name: `front_upperarm_${s}`, parent: `front_scapula_${s}`, head: [sign * 0.095, 0.51, 0.31], tail: [sign * 0.085, 0.35, 0.24], kind: 'main' },
      { name: `front_forearm_${s}`, parent: `front_upperarm_${s}`, head: [sign * 0.085, 0.35, 0.24], tail: [sign * 0.075, 0.14, 0.27], kind: 'main' },
      { name: `front_metacarpus_${s}`, parent: `front_forearm_${s}`, head: [sign * 0.075, 0.14, 0.27], tail: [sign * 0.075, 0.03, 0.29], kind: 'main' },
      { name: `front_paw_${s}`, parent: `front_metacarpus_${s}`, head: [sign * 0.075, 0.03, 0.29], tail: [sign * 0.075, 0.0, 0.32], kind: 'main' },
      { name: `front_toe_tip_${s}`, parent: `front_paw_${s}`, head: [sign * 0.075, 0.0, 0.32], tail: [sign * 0.075, 0.0, 0.35], kind: 'leaf' },

      { name: `hind_thigh_${s}`, parent: 'pelvis', head: [sign * 0.09, 0.53, -0.30], tail: [sign * 0.095, 0.35, -0.24], kind: 'main' },
      { name: `hind_shin_${s}`, parent: `hind_thigh_${s}`, head: [sign * 0.095, 0.35, -0.24], tail: [sign * 0.08, 0.17, -0.36], kind: 'main' },
      { name: `hind_metatarsus_${s}`, parent: `hind_shin_${s}`, head: [sign * 0.08, 0.17, -0.36], tail: [sign * 0.08, 0.03, -0.34], kind: 'main' },
      { name: `hind_paw_${s}`, parent: `hind_metatarsus_${s}`, head: [sign * 0.08, 0.03, -0.34], tail: [sign * 0.08, 0.0, -0.32], kind: 'main' },
      { name: `hind_toe_tip_${s}`, parent: `hind_paw_${s}`, head: [sign * 0.08, 0.0, -0.32], tail: [sign * 0.08, 0.0, -0.29], kind: 'leaf' },
    );
  }

  const bones = buildBoneSpecsFromHeadTail(nodes);
  const idx = (name: string) => bones.findIndex((b) => b.name === name);

  const mesh = buildMeshFromTubes([
    {
      axis: 'z',
      segs: 12,
      rings: [
        { cx: 0, cy: 0.54, cz: -0.36, rx: 0.10, ry: 0.10, rz: 0, region: 0, bone: idx('pelvis') },
        { cx: 0, cy: 0.56, cz: -0.18, rx: 0.11, ry: 0.12, rz: 0, region: 0, bone: idx('spine_01') },
        { cx: 0, cy: 0.58, cz: -0.02, rx: 0.12, ry: 0.14, rz: 0, region: 0, bone: idx('spine_02') },
        { cx: 0, cy: 0.59, cz: 0.14, rx: 0.14, ry: 0.16, rz: 0, region: 0, bone: idx('spine_03') },
        { cx: 0, cy: 0.59, cz: 0.30, rx: 0.13, ry: 0.15, rz: 0, region: 0, bone: idx('chest') },
        { cx: 0, cy: 0.67, cz: 0.44, rx: 0.075, ry: 0.08, rz: 0, region: 2, bone: idx('neck_01') },
        { cx: 0, cy: 0.74, cz: 0.55, rx: 0.075, ry: 0.075, rz: 0, region: 1, bone: idx('head') },
        { cx: 0, cy: 0.73, cz: 0.71, rx: 0.032, ry: 0.032, rz: 0, region: 1, bone: idx('head') },
      ],
    },
    // Tail tube
    {
      axis: 'z',
      segs: 8,
      rings: [
        { cx: 0, cy: 0.52, cz: -0.38, rx: 0.035, ry: 0.035, rz: 0, region: 3, bone: idx('tail_01') },
        { cx: 0, cy: 0.44, cz: -0.52, rx: 0.030, ry: 0.030, rz: 0, region: 3, bone: idx('tail_02') },
        { cx: 0, cy: 0.34, cz: -0.68, rx: 0.022, ry: 0.022, rz: 0, region: 3, bone: idx('tail_04') },
      ],
    },
    // 4 leg tubes reaching y=0
    ...(['l', 'r'] as const).flatMap((s) => {
      const sign = s === 'l' ? 1 : -1;
      const foreReg = s === 'l' ? 4 : 5;
      const hindReg = s === 'l' ? 6 : 7;
      return [
        {
          axis: 'y' as const,
          segs: 8,
          rings: [
            { cx: sign * 0.095, cy: 0.51, cz: 0.31, rx: 0.042, ry: 0, rz: 0.045, region: foreReg, bone: idx(`front_upperarm_${s}`) },
            { cx: sign * 0.085, cy: 0.35, cz: 0.24, rx: 0.032, ry: 0, rz: 0.034, region: foreReg, bone: idx(`front_forearm_${s}`) },
            { cx: sign * 0.075, cy: 0.14, cz: 0.27, rx: 0.024, ry: 0, rz: 0.026, region: foreReg, bone: idx(`front_metacarpus_${s}`) },
            { cx: sign * 0.075, cy: 0.0, cz: 0.31, rx: 0.028, ry: 0, rz: 0.038, region: foreReg, bone: idx(`front_paw_${s}`) },
          ],
        },
        {
          axis: 'y' as const,
          segs: 8,
          rings: [
            { cx: sign * 0.09, cy: 0.53, cz: -0.30, rx: 0.048, ry: 0, rz: 0.052, region: hindReg, bone: idx(`hind_thigh_${s}`) },
            { cx: sign * 0.095, cy: 0.35, cz: -0.24, rx: 0.034, ry: 0, rz: 0.038, region: hindReg, bone: idx(`hind_shin_${s}`) },
            { cx: sign * 0.08, cy: 0.17, cz: -0.36, rx: 0.024, ry: 0, rz: 0.028, region: hindReg, bone: idx(`hind_metatarsus_${s}`) },
            { cx: sign * 0.08, cy: 0.0, cz: -0.32, rx: 0.028, ry: 0, rz: 0.038, region: hindReg, bone: idx(`hind_paw_${s}`) },
          ],
        },
      ];
    }),
  ]);

  // Sparse morph target bound to `frame.barrelGirth` inflating torso laterally
  const girthIdx: number[] = [];
  const girthDelta: number[] = [];
  for (let i = 0; i < mesh.skinVerts; i++) {
    if (mesh.regions[i] === 0) {
      girthIdx.push(i);
      girthDelta.push(mesh.basePositions[i * 3] * 0.25, 0, 0);
    }
  }
  const barrelTarget: CritterSparseTarget = {
    indices: new Uint16Array(girthIdx),
    deltas: new Float32Array(girthDelta),
  };

  const idleClip = buildSyntheticIdleClip(bones, 'idle', 1.6);

  return {
    id,
    label: 'Synthetic Test Canid (Fixture Only)',
    description: 'Test-only digitigrade quad-v1 fixture.',
    family: 'quad-v1',
    rigProfile: 'quad-v1',
    conformance: 'conformant',
    skinStrategy: 'pbr-baked-uv',
    renderPipeline: 'pbr-mesh-v1',
    footStyle: { front: 'digitigrade', hind: 'digitigrade', posture: 'parasagittal', plantRestHind: false },
    restPose: { grounded: true, facing: '+Z', jawState: 'closed', wingState: 'none' },
    ...mesh,
    bones,
    eyeL: options?.omitLandmarks ? null : { center: [0.036, 0.76, 0.60], radius: 0.011 },
    eyeR: options?.omitLandmarks ? null : { center: [-0.036, 0.76, 0.60], radius: 0.011 },
    landmarks: options?.omitLandmarks
      ? undefined
      : {
          pelvis: [0, 0.54, -0.32],
          chest: [0, 0.59, 0.25],
          head: [0, 0.75, 0.53],
          snout_tip: [0, 0.73, 0.71],
        },
    anchors: {
      collar: { bone: 'neck_01', formula: { from: 'neck_01', to: 'neck_02', t: 0.45, offset: [0, 0, 0] } },
      back_carry: { bone: 'spine_02', formula: { from: 'spine_02', to: 'chest', t: 0.5, offset: [0, 0.14, 0] } },
      mouth_hold: { bone: 'head', formula: { from: 'jaw_tip', to: 'snout_tip', t: 0.35, offset: [0, 0, 0] } },
    },
    targets: new Map([['barrel.wide', barrelTarget]]),
    sliderBindings: [
      { param: 'frame.barrelGirth', mode: 'bipolar', neutral: 1.0, span: 0.3, posTarget: 'barrel.wide' },
    ],
    clips: [idleClip],
    clipMeta: {
      idle: { loops: true, plantsFeet: true, speed: 0, gait: 'idle' },
    },
    provenance: {
      source: 'test-fixture',
      generator: 'synthetic-species-fixture',
      license: 'MIT',
    },
    packIntegrity: {
      packSchemaVersion: 2,
      contractVersion: 'creature-v1',
      family: 'quad-v1',
      speciesId: id,
      builderVersion: 'test-fixture/1.0.0',
      inputSha256: 'a'.repeat(64),
      builtAt: '2026-12-18T00:00:00Z',
    },
  };
}

/**
 * Conformant `quad-v1` unguligrade quadruped fixture (horse-like proportions).
 * Includes articulated `front_hoof_l/r` & `hind_hoof_l/r` and saddle/rider/bit anchors;
 * intentionally omits `jaw`, `ear_01_l/r`, `eye_l/r`, and wings to test guarded optional bones.
 */
export function buildSyntheticUnguligradeEquidPack(id = 'test-equid'): SpeciesPack {
  const nodes: BoneNodeInput[] = [
    { name: 'root', parent: null, head: [0, 0, 0], tail: [0, 0.1, 0], kind: 'root' },
    { name: 'pelvis', parent: 'root', head: [0, 1.32, -0.58], tail: [0, 1.35, -0.35], kind: 'main' },
    { name: 'spine_01', parent: 'pelvis', head: [0, 1.35, -0.35], tail: [0, 1.37, -0.08], kind: 'main' },
    { name: 'spine_02', parent: 'spine_01', head: [0, 1.37, -0.08], tail: [0, 1.40, 0.18], kind: 'main' },
    { name: 'chest', parent: 'spine_02', head: [0, 1.40, 0.18], tail: [0, 1.44, 0.42], kind: 'main' },
    { name: 'neck_01', parent: 'chest', head: [0, 1.44, 0.42], tail: [0, 1.66, 0.64], kind: 'main' },
    { name: 'neck_02', parent: 'neck_01', head: [0, 1.66, 0.64], tail: [0, 1.88, 0.80], kind: 'main' },
    { name: 'head', parent: 'neck_02', head: [0, 1.88, 0.80], tail: [0, 1.66, 1.12], kind: 'main' },
    { name: 'head_tip', parent: 'head', head: [0, 1.66, 1.12], tail: [0, 1.64, 1.16], kind: 'leaf' },
    { name: 'tail_01', parent: 'pelvis', head: [0, 1.30, -0.66], tail: [0, 1.10, -0.82], kind: 'main' },
    { name: 'tail_02', parent: 'tail_01', head: [0, 1.10, -0.82], tail: [0, 0.78, -0.88], kind: 'main' },
    { name: 'tail_tip', parent: 'tail_02', head: [0, 0.78, -0.88], tail: [0, 0.72, -0.89], kind: 'leaf' },
  ];

  // Fore hooves at z = +0.56, hind hooves at z = -0.56 -> z_mid = 0.000
  for (const [s, sign] of [['l', 1], ['r', -1]] as const) {
    nodes.push(
      { name: `front_scapula_${s}`, parent: 'chest', head: [sign * 0.16, 1.46, 0.36], tail: [sign * 0.18, 1.20, 0.52], kind: 'optional' },
      { name: `front_upperarm_${s}`, parent: `front_scapula_${s}`, head: [sign * 0.18, 1.20, 0.52], tail: [sign * 0.16, 0.94, 0.42], kind: 'main' },
      { name: `front_forearm_${s}`, parent: `front_upperarm_${s}`, head: [sign * 0.16, 0.94, 0.42], tail: [sign * 0.14, 0.50, 0.49], kind: 'main' },
      { name: `front_metacarpus_${s}`, parent: `front_forearm_${s}`, head: [sign * 0.14, 0.50, 0.49], tail: [sign * 0.14, 0.16, 0.50], kind: 'main' },
      { name: `front_paw_${s}`, parent: `front_metacarpus_${s}`, head: [sign * 0.14, 0.16, 0.50], tail: [sign * 0.14, 0.05, 0.54], kind: 'main' },
      { name: `front_hoof_${s}`, parent: `front_paw_${s}`, head: [sign * 0.14, 0.05, 0.54], tail: [sign * 0.14, 0.0, 0.56], kind: 'optional' },
      { name: `front_toe_tip_${s}`, parent: `front_hoof_${s}`, head: [sign * 0.14, 0.0, 0.56], tail: [sign * 0.14, 0.0, 0.60], kind: 'leaf' },

      { name: `hind_thigh_${s}`, parent: 'pelvis', head: [sign * 0.17, 1.28, -0.54], tail: [sign * 0.18, 0.94, -0.42], kind: 'main' },
      { name: `hind_shin_${s}`, parent: `hind_thigh_${s}`, head: [sign * 0.18, 0.94, -0.42], tail: [sign * 0.15, 0.54, -0.62], kind: 'main' },
      { name: `hind_metatarsus_${s}`, parent: `hind_shin_${s}`, head: [sign * 0.15, 0.54, -0.62], tail: [sign * 0.15, 0.16, -0.59], kind: 'main' },
      { name: `hind_paw_${s}`, parent: `hind_metatarsus_${s}`, head: [sign * 0.15, 0.16, -0.59], tail: [sign * 0.15, 0.05, -0.57], kind: 'main' },
      { name: `hind_hoof_${s}`, parent: `hind_paw_${s}`, head: [sign * 0.15, 0.05, -0.57], tail: [sign * 0.15, 0.0, -0.56], kind: 'optional' },
      { name: `hind_toe_tip_${s}`, parent: `hind_hoof_${s}`, head: [sign * 0.15, 0.0, -0.56], tail: [sign * 0.15, 0.0, -0.52], kind: 'leaf' },
    );
  }

  const bones = buildBoneSpecsFromHeadTail(nodes);
  const idx = (name: string) => bones.findIndex((b) => b.name === name);

  const mesh = buildMeshFromTubes([
    {
      axis: 'z',
      segs: 10,
      rings: [
        { cx: 0, cy: 1.32, cz: -0.64, rx: 0.24, ry: 0.25, rz: 0, region: 0, bone: idx('pelvis') },
        { cx: 0, cy: 1.35, cz: -0.20, rx: 0.26, ry: 0.28, rz: 0, region: 0, bone: idx('spine_01') },
        { cx: 0, cy: 1.39, cz: 0.22, rx: 0.28, ry: 0.30, rz: 0, region: 0, bone: idx('chest') },
        { cx: 0, cy: 1.66, cz: 0.64, rx: 0.12, ry: 0.16, rz: 0, region: 2, bone: idx('neck_01') },
        { cx: 0, cy: 1.82, cz: 0.86, rx: 0.10, ry: 0.13, rz: 0, region: 1, bone: idx('head') },
        { cx: 0, cy: 1.66, cz: 1.12, rx: 0.06, ry: 0.07, rz: 0, region: 1, bone: idx('head') },
      ],
    },
    ...(['l', 'r'] as const).flatMap((s) => {
      const sign = s === 'l' ? 1 : -1;
      const foreReg = s === 'l' ? 4 : 5;
      const hindReg = s === 'l' ? 6 : 7;
      return [
        {
          axis: 'y' as const,
          segs: 6,
          rings: [
            { cx: sign * 0.18, cy: 1.20, cz: 0.52, rx: 0.08, ry: 0, rz: 0.09, region: foreReg, bone: idx(`front_upperarm_${s}`) },
            { cx: sign * 0.14, cy: 0.50, cz: 0.49, rx: 0.045, ry: 0, rz: 0.05, region: foreReg, bone: idx(`front_metacarpus_${s}`) },
            { cx: sign * 0.14, cy: 0.0, cz: 0.56, rx: 0.055, ry: 0, rz: 0.06, region: foreReg, bone: idx(`front_hoof_${s}`) },
          ],
        },
        {
          axis: 'y' as const,
          segs: 6,
          rings: [
            { cx: sign * 0.17, cy: 1.28, cz: -0.54, rx: 0.09, ry: 0, rz: 0.10, region: hindReg, bone: idx(`hind_thigh_${s}`) },
            { cx: sign * 0.15, cy: 0.54, cz: -0.62, rx: 0.045, ry: 0, rz: 0.05, region: hindReg, bone: idx(`hind_metatarsus_${s}`) },
            { cx: sign * 0.15, cy: 0.0, cz: -0.56, rx: 0.055, ry: 0, rz: 0.06, region: hindReg, bone: idx(`hind_hoof_${s}`) },
          ],
        },
      ];
    }),
  ]);

  return {
    id,
    label: 'Synthetic Test Equid (Fixture Only)',
    description: 'Test-only unguligrade quad-v1 fixture with hooves and omitted jaw/ears/eyes.',
    family: 'quad-v1',
    rigProfile: 'quad-v1',
    conformance: 'conformant',
    skinStrategy: 'pbr-baked-uv',
    renderPipeline: 'pbr-mesh-v1',
    footStyle: { front: 'unguligrade', hind: 'unguligrade', posture: 'parasagittal', plantRestHind: false },
    restPose: { grounded: true, facing: '+Z', jawState: 'closed', wingState: 'none' },
    ...mesh,
    bones,
    anchors: {
      saddle: { bone: 'spine_02', formula: { from: 'spine_01', to: 'chest', t: 0.55, offset: [0, 0.28, 0] } },
      rider_seat: { bone: 'spine_02', formula: { from: 'spine_01', to: 'chest', t: 0.50, offset: [0, 0.34, 0] } },
      bit_l: { bone: 'head', formula: { from: 'head', to: 'snout_tip', t: 0.78, offset: [0.065, -0.02, 0] } },
      bit_r: { bone: 'head', formula: { from: 'head', to: 'snout_tip', t: 0.78, offset: [-0.065, -0.02, 0] } },
    },
    clips: [buildSyntheticIdleClip(bones, 'idle', 2.0)],
    clipMeta: {
      idle: { loops: true, plantsFeet: true, speed: 0, gait: 'idle' },
    },
    provenance: {
      source: 'test-fixture',
      generator: 'synthetic-species-fixture',
      license: 'MIT',
    },
  };
}

/**
 * Conformant `avian-v1` bipedal bird fixture (different family & limb style from `quad-v1`).
 * Has 2 digitigrade hind legs (toes at z = 0.000) and contract wings, NO forelegs, NO ears,
 * NO jaw, and omits all explicit landmarks/eyes to verify full fallback synthesis.
 */
export function buildSyntheticAvianPack(id = 'test-avian'): SpeciesPack {
  const nodes: BoneNodeInput[] = [
    { name: 'root', parent: null, head: [0, 0, 0], tail: [0, 0.1, 0], kind: 'root' },
    { name: 'pelvis', parent: 'root', head: [0, 0.62, -0.04], tail: [0, 0.68, 0.05], kind: 'main' },
    { name: 'spine_01', parent: 'pelvis', head: [0, 0.68, 0.05], tail: [0, 0.76, 0.14], kind: 'main' },
    { name: 'chest', parent: 'spine_01', head: [0, 0.76, 0.14], tail: [0, 0.84, 0.22], kind: 'main' },
    { name: 'neck_01', parent: 'chest', head: [0, 0.84, 0.22], tail: [0, 0.96, 0.20], kind: 'main' },
    { name: 'neck_02', parent: 'neck_01', head: [0, 0.96, 0.20], tail: [0, 1.08, 0.24], kind: 'main' },
    { name: 'head', parent: 'neck_02', head: [0, 1.08, 0.24], tail: [0, 1.06, 0.42], kind: 'main' },
    { name: 'head_tip', parent: 'head', head: [0, 1.06, 0.42], tail: [0, 1.06, 0.46], kind: 'leaf' },
    { name: 'tail_01', parent: 'pelvis', head: [0, 0.60, -0.10], tail: [0, 0.56, -0.28], kind: 'main' },
    { name: 'tail_tip', parent: 'tail_01', head: [0, 0.56, -0.28], tail: [0, 0.55, -0.32], kind: 'leaf' },
  ];

  // Bipedal hind legs centered at z = 0.000 (`bipedal_hind` contactLayout) + wings on chest
  for (const [s, sign] of [['l', 1], ['r', -1]] as const) {
    nodes.push(
      { name: `hind_thigh_${s}`, parent: 'pelvis', head: [sign * 0.08, 0.60, -0.02], tail: [sign * 0.09, 0.42, 0.05], kind: 'main' },
      { name: `hind_shin_${s}`, parent: `hind_thigh_${s}`, head: [sign * 0.09, 0.42, 0.05], tail: [sign * 0.08, 0.22, -0.05], kind: 'main' },
      { name: `hind_metatarsus_${s}`, parent: `hind_shin_${s}`, head: [sign * 0.08, 0.22, -0.05], tail: [sign * 0.08, 0.03, -0.02], kind: 'main' },
      { name: `hind_paw_${s}`, parent: `hind_metatarsus_${s}`, head: [sign * 0.08, 0.03, -0.02], tail: [sign * 0.08, 0.0, 0.0], kind: 'main' },
      { name: `hind_toe_tip_${s}`, parent: `hind_paw_${s}`, head: [sign * 0.08, 0.0, 0.0], tail: [sign * 0.08, 0.0, 0.04], kind: 'leaf' },

      { name: `wing_upper_${s}`, parent: 'chest', head: [sign * 0.11, 0.80, 0.16], tail: [sign * 0.28, 0.78, 0.10], kind: 'optional' },
      { name: `wing_fore_${s}`, parent: `wing_upper_${s}`, head: [sign * 0.28, 0.78, 0.10], tail: [sign * 0.48, 0.80, 0.14], kind: 'optional' },
      { name: `wing_hand_${s}`, parent: `wing_fore_${s}`, head: [sign * 0.48, 0.80, 0.14], tail: [sign * 0.66, 0.82, 0.12], kind: 'optional' },
      { name: `wing_tip_${s}`, parent: `wing_hand_${s}`, head: [sign * 0.66, 0.82, 0.12], tail: [sign * 0.70, 0.82, 0.12], kind: 'leaf' },
    );
  }

  const bones = buildBoneSpecsFromHeadTail(nodes);
  const idx = (name: string) => bones.findIndex((b) => b.name === name);

  const mesh = buildMeshFromTubes([
    {
      axis: 'z',
      segs: 10,
      rings: [
        { cx: 0, cy: 0.60, cz: -0.14, rx: 0.10, ry: 0.10, rz: 0, region: 0, bone: idx('pelvis') },
        { cx: 0, cy: 0.70, cz: 0.06, rx: 0.13, ry: 0.14, rz: 0, region: 0, bone: idx('spine_01') },
        { cx: 0, cy: 0.78, cz: 0.22, rx: 0.12, ry: 0.13, rz: 0, region: 0, bone: idx('chest') },
        { cx: 0, cy: 1.06, cz: 0.24, rx: 0.06, ry: 0.07, rz: 0, region: 1, bone: idx('head') },
        { cx: 0, cy: 1.06, cz: 0.42, rx: 0.025, ry: 0.025, rz: 0, region: 1, bone: idx('head') },
      ],
    },
    ...(['l', 'r'] as const).flatMap((s) => {
      const sign = s === 'l' ? 1 : -1;
      const hindReg = s === 'l' ? 6 : 7;
      const wingReg = s === 'l' ? 8 : 9;
      return [
        {
          axis: 'y' as const,
          segs: 6,
          rings: [
            { cx: sign * 0.08, cy: 0.60, cz: -0.02, rx: 0.04, ry: 0, rz: 0.045, region: hindReg, bone: idx(`hind_thigh_${s}`) },
            { cx: sign * 0.08, cy: 0.22, cz: -0.05, rx: 0.02, ry: 0, rz: 0.022, region: hindReg, bone: idx(`hind_metatarsus_${s}`) },
            { cx: sign * 0.08, cy: 0.0, cz: 0.0, rx: 0.03, ry: 0, rz: 0.04, region: hindReg, bone: idx(`hind_paw_${s}`) },
          ],
        },
        {
          axis: 'x' as const,
          segs: 6,
          rings: [
            { cx: sign * 0.12, cy: 0.80, cz: 0.16, rx: 0, ry: 0.03, rz: 0.05, region: wingReg, bone: idx(`wing_upper_${s}`) },
            { cx: sign * 0.40, cy: 0.79, cz: 0.12, rx: 0, ry: 0.02, rz: 0.08, region: wingReg, bone: idx(`wing_fore_${s}`) },
            { cx: sign * 0.66, cy: 0.82, cz: 0.12, rx: 0, ry: 0.015, rz: 0.04, region: wingReg, bone: idx(`wing_hand_${s}`) },
          ],
        },
      ];
    }),
  ]);

  return {
    id,
    label: 'Synthetic Test Avian (Fixture Only)',
    description: 'Test-only bipedal avian-v1 fixture with omitted explicit landmarks.',
    family: 'avian-v1',
    rigProfile: 'avian-v1',
    conformance: 'conformant',
    skinStrategy: 'pbr-baked-uv',
    renderPipeline: 'pbr-mesh-v1',
    footStyle: { front: 'none', hind: 'digitigrade', posture: 'bipedal' },
    restPose: { grounded: true, facing: '+Z', jawState: 'closed', wingState: 'spread' },
    ...mesh,
    bones,
    // Intentionally omit `landmarks`, `eyeL`, `eyeR` to verify automatic fallback synthesis!
    clips: [buildSyntheticIdleClip(bones, 'idle', 1.4)],
    clipMeta: {
      idle: { loops: true, plantsFeet: true, speed: 0, gait: 'idle' },
    },
  };
}

/**
 * Minimal foreign-rig `adopted` species fixture (non-canonical bone names, e.g. `hips`, `spine`, `neck_1`).
 * Verifies adopted conformance reporting, fallback landmark synthesis, and manifest/GLB export.
 */
export function buildSyntheticAdoptedPack(id = 'test-adopted'): SpeciesPack {
  const nodes: BoneNodeInput[] = [
    { name: 'root', parent: null, head: [0, 0, 0], tail: [0, 0.1, 0], kind: 'root' },
    { name: 'hips', parent: 'root', head: [0, 0.85, -0.35], tail: [0, 0.88, 0.0], kind: 'main' },
    { name: 'spine', parent: 'hips', head: [0, 0.88, 0.0], tail: [0, 0.90, 0.35], kind: 'main' },
    { name: 'neck_1', parent: 'spine', head: [0, 0.90, 0.35], tail: [0, 1.05, 0.52], kind: 'main' },
    { name: 'head', parent: 'neck_1', head: [0, 1.05, 0.52], tail: [0, 1.02, 0.72], kind: 'main' },
  ];
  const bones = buildBoneSpecsFromHeadTail(nodes);
  const mesh = buildMeshFromTubes([
    {
      axis: 'z',
      segs: 8,
      rings: [
        { cx: 0, cy: 0.85, cz: -0.38, rx: 0.14, ry: 0.15, rz: 0, region: 0, bone: 1 },
        { cx: 0, cy: 0.89, cz: 0.05, rx: 0.16, ry: 0.18, rz: 0, region: 0, bone: 2 },
        { cx: 0, cy: 0.95, cz: 0.42, rx: 0.10, ry: 0.12, rz: 0, region: 2, bone: 3 },
        { cx: 0, cy: 1.04, cz: 0.65, rx: 0.08, ry: 0.09, rz: 0, region: 1, bone: 4 },
      ],
    },
  ]);

  return {
    id,
    label: 'Synthetic Adopted Creature (Fixture Only)',
    family: 'custom-foreign',
    rigProfile: 'adopted:custom/test',
    conformance: 'adopted',
    skinStrategy: 'solid-palette',
    renderPipeline: 'pbr-mesh-v1',
    restPose: { grounded: true, facing: '-Z', jawState: 'closed', wingState: 'none' },
    ...mesh,
    bones,
    provenance: {
      source: 'test-fixture-foreign',
      adapter: 'custom-foreign-v1',
      license: 'MIT',
    },
  };
}
