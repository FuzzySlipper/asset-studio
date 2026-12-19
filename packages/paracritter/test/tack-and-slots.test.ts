import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  AnimationClip,
  Bone,
  Box3,
  BoxGeometry,
  BufferAttribute,
  BufferGeometry,
  Group,
  MeshStandardMaterial,
  Quaternion,
  QuaternionKeyframeTrack,
  Ray,
  Skeleton,
  SkinnedMesh,
  Vector3,
  type Vector3Tuple,
} from 'three';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import { handleParacritter } from '../../../apps/node-worker/src/paracritter.js';
import {
  adoptCreatureGlb,
  applyTintToTackObject,
  createCritter,
  createSpeciesKernel,
  evaluateLiveSkinnedCloud,
  measureTackWorldClearance,
  readGlbAssetExtras,
  registerSpeciesKernel,
  unregisterSpeciesKernel,
  type CritterBoneSpec,
  type CritterRegionId,
  type SpeciesPack,
} from '../src/index.js';

// Node test polyfill for Three.js GLTFExporter binary Blob reading
beforeAll(() => {
  if (typeof globalThis.FileReader === 'undefined') {
    class NodeFileReader {
      result: ArrayBuffer | null = null;
      onloadend: (() => void) | null = null;
      onerror: ((err: unknown) => void) | null = null;
      readAsArrayBuffer(blob: Blob): void {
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
});

const registeredIds: string[] = [];

function registerTemp(pack: SpeciesPack): string {
  const kernel = createSpeciesKernel(pack);
  registerSpeciesKernel(kernel);
  registeredIds.push(pack.id);
  return pack.id;
}

afterEach(() => {
  while (registeredIds.length > 0) {
    const id = registeredIds.pop()!;
    unregisterSpeciesKernel(id);
  }
});

function worldMat(x: number, y: number, z: number): number[] {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1];
}

/** Build a smooth closed ellipsoidal/tube surface mesh with welded topology, outward normals, and optional grounded foot pads. */
function buildCapsuleCreatureMesh(
  bones: readonly CritterBoneSpec[],
  segments: readonly {
    z: number;
    y: number;
    rx: number;
    ry: number;
    boneIdx: number;
    region: CritterRegionId;
  }[],
  opts?: {
    ringsPerSlice?: number;
    footAnchors?: readonly { x: number; z: number; boneIdx: number; region: CritterRegionId }[];
  },
): Pick<
  SpeciesPack,
  'skinVerts' | 'renderVerts' | 'basePositions' | 'uvMap' | 'uv' | 'tri' | 'skinTri' | 'regions' | 'skinIdx4' | 'skinW4'
> {
  const ringsPerSlice = opts?.ringsPerSlice ?? 16;
  const footAnchors = opts?.footAnchors ?? [];
  const slices = segments.length;
  const bodyVerts = slices * ringsPerSlice;
  const footVertsPerLeg = 4;
  const skinVerts = bodyVerts + footAnchors.length * footVertsPerLeg;
  const basePositions = new Float32Array(skinVerts * 3);
  const uv = new Float32Array(skinVerts * 2);
  const uvMap = new Uint16Array(skinVerts);
  const regions = new Uint8Array(skinVerts);
  const skinIdx4 = new Uint16Array(skinVerts * 4);
  const skinW4 = new Float32Array(skinVerts * 4);

  // Detect z-ordering so triangle winding always produces strictly OUTWARD normals
  const zAscending = slices < 2 || segments[slices - 1].z >= segments[0].z;

  for (let s = 0; s < slices; s++) {
    const seg = segments[s];
    const bIdx = Math.max(0, Math.min(bones.length - 1, seg.boneIdx));
    for (let r = 0; r < ringsPerSlice; r++) {
      const idx = s * ringsPerSlice + r;
      const ang = (r / ringsPerSlice) * Math.PI * 2;
      basePositions[idx * 3] = Math.cos(ang) * seg.rx;
      basePositions[idx * 3 + 1] = seg.y + Math.sin(ang) * seg.ry;
      basePositions[idx * 3 + 2] = seg.z;
      uv[idx * 2] = r / ringsPerSlice;
      uv[idx * 2 + 1] = s / Math.max(1, slices - 1);
      uvMap[idx] = idx;
      regions[idx] = seg.region;
      skinIdx4[idx * 4] = bIdx;
      skinW4[idx * 4] = 1;
    }
  }

  const tris: number[] = [];
  for (let s = 0; s < slices - 1; s++) {
    for (let r = 0; r < ringsPerSlice; r++) {
      const rn = (r + 1) % ringsPerSlice;
      const a = s * ringsPerSlice + r;
      const b = s * ringsPerSlice + rn;
      const c = (s + 1) * ringsPerSlice + r;
      const d = (s + 1) * ringsPerSlice + rn;
      if (zAscending) {
        tris.push(a, b, c, b, d, c);
      } else {
        tris.push(a, c, b, b, c, d);
      }
    }
  }

  // Add tiny grounded hoof/paw contact pads at y = 0 so grounding checks see true stance height
  for (let f = 0; f < footAnchors.length; f++) {
    const fa = footAnchors[f];
    const base = bodyVerts + f * footVertsPerLeg;
    const bIdx = Math.max(0, Math.min(bones.length - 1, fa.boneIdx));
    const offsets: [number, number, number][] = [
      [-0.03, 0, -0.03],
      [0.03, 0, -0.03],
      [0.03, 0, 0.03],
      [-0.03, 0, 0.03],
    ];
    for (let k = 0; k < 4; k++) {
      const idx = base + k;
      basePositions[idx * 3] = fa.x + offsets[k][0];
      basePositions[idx * 3 + 1] = offsets[k][1];
      basePositions[idx * 3 + 2] = fa.z + offsets[k][2];
      uv[idx * 2] = 0.5;
      uv[idx * 2 + 1] = 0.5;
      uvMap[idx] = idx;
      regions[idx] = fa.region;
      skinIdx4[idx * 4] = bIdx;
      skinW4[idx * 4] = 1;
    }
    tris.push(base, base + 2, base + 1, base, base + 3, base + 2);
  }

  const tri = new Uint16Array(tris);
  return {
    skinVerts,
    renderVerts: skinVerts,
    basePositions,
    uvMap,
    uv,
    tri,
    skinTri: new Uint16Array(tri),
    regions,
    skinIdx4,
    skinW4,
  };
}

/** Build a simple looping locomotion AnimationClip oscillating trunk, neck, head, and legs. */
function makeLocomotionClip(
  name: string,
  duration: number,
  tracksSpec: ReadonlyArray<{ bone: string; axis: Vector3; deg: number }>,
): AnimationClip {
  const times = [0, duration * 0.25, duration * 0.5, duration * 0.75, duration];
  const tracks: QuaternionKeyframeTrack[] = [];
  const q0 = new Quaternion();
  const qPos = new Quaternion();
  const qNeg = new Quaternion();

  for (const spec of tracksSpec) {
    qPos.setFromAxisAngle(spec.axis, (spec.deg * Math.PI) / 180);
    qNeg.setFromAxisAngle(spec.axis, (-spec.deg * Math.PI) / 180);
    tracks.push(
      new QuaternionKeyframeTrack(`${spec.bone}.quaternion`, times, [
        q0.x, q0.y, q0.z, q0.w,
        qPos.x, qPos.y, qPos.z, qPos.w,
        q0.x, q0.y, q0.z, q0.w,
        qNeg.x, qNeg.y, qNeg.z, qNeg.w,
        q0.x, q0.y, q0.z, q0.w,
      ]),
    );
  }
  return new AnimationClip(name, duration, tracks);
}

/** Synthetic conformant `quad-v1` unguligrade species pack (horse/equid proportions). */
function makeQuadUngulatePack(id = 'test-quad-equid'): SpeciesPack {
  const bones: CritterBoneSpec[] = [
    { name: 'root', parent: -1, kind: 'root', world: worldMat(0, 0, 0) },
    { name: 'pelvis', parent: 0, kind: 'main', world: worldMat(0, 1.15, -0.45) },
    { name: 'spine_01', parent: 1, kind: 'main', world: worldMat(0, 1.18, -0.15) },
    { name: 'spine_02', parent: 2, kind: 'main', world: worldMat(0, 1.20, 0.15) },
    { name: 'chest', parent: 3, kind: 'main', world: worldMat(0, 1.22, 0.45) },
    { name: 'neck_01', parent: 4, kind: 'main', world: worldMat(0, 1.38, 0.68) },
    { name: 'neck_02', parent: 5, kind: 'main', world: worldMat(0, 1.56, 0.84) },
    { name: 'head', parent: 6, kind: 'main', world: worldMat(0, 1.68, 0.96) },
    { name: 'head_tip', parent: 7, kind: 'leaf', world: worldMat(0, 1.52, 1.32) },
    { name: 'jaw', parent: 7, kind: 'optional', world: worldMat(0, 1.58, 1.06) },
    { name: 'jaw_tip', parent: 9, kind: 'leaf', world: worldMat(0, 1.46, 1.30) },
    { name: 'tail_01', parent: 1, kind: 'optional', world: worldMat(0, 1.12, -0.68) },
    { name: 'tail_tip', parent: 11, kind: 'leaf', world: worldMat(0, 0.72, -0.84) },
    { name: 'front_upperarm_l', parent: 4, kind: 'main', world: worldMat(0.20, 1.05, 0.42) },
    { name: 'front_forearm_l', parent: 13, kind: 'main', world: worldMat(0.20, 0.72, 0.44) },
    { name: 'front_metacarpus_l', parent: 14, kind: 'main', world: worldMat(0.20, 0.40, 0.45) },
    { name: 'front_paw_l', parent: 15, kind: 'main', world: worldMat(0.20, 0.14, 0.46) },
    { name: 'front_hoof_l', parent: 16, kind: 'optional', world: worldMat(0.20, 0.04, 0.46) },
    { name: 'front_toe_tip_l', parent: 17, kind: 'leaf', world: worldMat(0.20, 0.0, 0.48) },
    { name: 'front_upperarm_r', parent: 4, kind: 'main', world: worldMat(-0.20, 1.05, 0.42) },
    { name: 'front_forearm_r', parent: 19, kind: 'main', world: worldMat(-0.20, 0.72, 0.44) },
    { name: 'front_metacarpus_r', parent: 20, kind: 'main', world: worldMat(-0.20, 0.40, 0.45) },
    { name: 'front_paw_r', parent: 21, kind: 'main', world: worldMat(-0.20, 0.14, 0.46) },
    { name: 'front_hoof_r', parent: 22, kind: 'optional', world: worldMat(-0.20, 0.04, 0.46) },
    { name: 'front_toe_tip_r', parent: 23, kind: 'leaf', world: worldMat(-0.20, 0.0, 0.48) },
    { name: 'hind_thigh_l', parent: 1, kind: 'main', world: worldMat(0.20, 1.06, -0.44) },
    { name: 'hind_shin_l', parent: 25, kind: 'main', world: worldMat(0.20, 0.72, -0.48) },
    { name: 'hind_metatarsus_l', parent: 26, kind: 'main', world: worldMat(0.20, 0.38, -0.48) },
    { name: 'hind_paw_l', parent: 27, kind: 'main', world: worldMat(0.20, 0.14, -0.46) },
    { name: 'hind_hoof_l', parent: 28, kind: 'optional', world: worldMat(0.20, 0.04, -0.46) },
    { name: 'hind_toe_tip_l', parent: 29, kind: 'leaf', world: worldMat(0.20, 0.0, -0.44) },
    { name: 'hind_thigh_r', parent: 1, kind: 'main', world: worldMat(-0.20, 1.06, -0.44) },
    { name: 'hind_shin_r', parent: 31, kind: 'main', world: worldMat(-0.20, 0.72, -0.48) },
    { name: 'hind_metatarsus_r', parent: 32, kind: 'main', world: worldMat(-0.20, 0.38, -0.48) },
    { name: 'hind_paw_r', parent: 33, kind: 'main', world: worldMat(-0.20, 0.14, -0.46) },
    { name: 'hind_hoof_r', parent: 34, kind: 'optional', world: worldMat(-0.20, 0.04, -0.46) },
    { name: 'hind_toe_tip_r', parent: 35, kind: 'leaf', world: worldMat(-0.20, 0.0, -0.44) },
  ];

  const mesh = buildCapsuleCreatureMesh(
    bones,
    [
      { z: -0.68, y: 1.15, rx: 0.16, ry: 0.18, boneIdx: 1, region: 0 },
      { z: -0.45, y: 1.18, rx: 0.25, ry: 0.24, boneIdx: 1, region: 0 },
      { z: -0.15, y: 1.16, rx: 0.26, ry: 0.25, boneIdx: 2, region: 0 },
      { z: 0.15, y: 1.18, rx: 0.27, ry: 0.26, boneIdx: 3, region: 0 },
      { z: 0.45, y: 1.22, rx: 0.25, ry: 0.26, boneIdx: 4, region: 0 },
      { z: 0.68, y: 1.38, rx: 0.15, ry: 0.16, boneIdx: 5, region: 2 },
      { z: 0.84, y: 1.56, rx: 0.12, ry: 0.13, boneIdx: 6, region: 2 },
      { z: 0.96, y: 1.66, rx: 0.11, ry: 0.12, boneIdx: 7, region: 1 },
      { z: 1.18, y: 1.58, rx: 0.08, ry: 0.09, boneIdx: 7, region: 1 },
      { z: 1.32, y: 1.52, rx: 0.05, ry: 0.06, boneIdx: 7, region: 1 },
    ],
    {
      footAnchors: [
        { x: 0.2, z: 0.46, boneIdx: 17, region: 4 },
        { x: -0.2, z: 0.46, boneIdx: 23, region: 5 },
        { x: 0.2, z: -0.46, boneIdx: 29, region: 6 },
        { x: -0.2, z: -0.46, boneIdx: 35, region: 7 },
      ],
    },
  );

  const walkClip = makeLocomotionClip('walk', 1.0, [
    { bone: 'spine_01', axis: new Vector3(1, 0, 0), deg: 3 },
    { bone: 'chest', axis: new Vector3(0, 1, 0), deg: 4 },
    { bone: 'neck_01', axis: new Vector3(1, 0, 0), deg: 5 },
    { bone: 'head', axis: new Vector3(1, 0, 0), deg: -4 },
    { bone: 'front_upperarm_l', axis: new Vector3(1, 0, 0), deg: 18 },
    { bone: 'front_upperarm_r', axis: new Vector3(1, 0, 0), deg: -18 },
  ]);
  const runClip = makeLocomotionClip('run', 0.6, [
    { bone: 'spine_01', axis: new Vector3(1, 0, 0), deg: 7 },
    { bone: 'chest', axis: new Vector3(1, 0, 0), deg: -6 },
    { bone: 'neck_01', axis: new Vector3(1, 0, 0), deg: 10 },
    { bone: 'head', axis: new Vector3(1, 0, 0), deg: -8 },
    { bone: 'front_upperarm_l', axis: new Vector3(1, 0, 0), deg: 32 },
    { bone: 'front_upperarm_r', axis: new Vector3(1, 0, 0), deg: -28 },
  ]);

  return {
    id,
    label: 'Test Quadruped Equid',
    family: 'quad-v1',
    footStyle: { front: 'unguligrade', hind: 'unguligrade', posture: 'parasagittal' },
    restPose: { grounded: true, facing: '+Z', jawState: 'closed', wingState: 'none' },
    bones,
    clips: [walkClip, runClip],
    ...mesh,
  };
}

/** Synthetic conformant `avian-v1` bipedal digitigrade strider pack (different limb family!). */
function makeAvianStriderPack(id = 'test-avian-strider'): SpeciesPack {
  const bones: CritterBoneSpec[] = [
    { name: 'root', parent: -1, kind: 'root', world: worldMat(0, 0, 0) },
    { name: 'pelvis', parent: 0, kind: 'main', world: worldMat(0, 1.05, -0.08) },
    { name: 'spine_01', parent: 1, kind: 'main', world: worldMat(0, 1.12, 0.14) },
    { name: 'chest', parent: 2, kind: 'main', world: worldMat(0, 1.22, 0.36) },
    { name: 'neck_01', parent: 3, kind: 'main', world: worldMat(0, 1.44, 0.50) },
    { name: 'neck_02', parent: 4, kind: 'main', world: worldMat(0, 1.66, 0.56) },
    { name: 'head', parent: 5, kind: 'main', world: worldMat(0, 1.82, 0.62) },
    { name: 'head_tip', parent: 6, kind: 'leaf', world: worldMat(0, 1.78, 0.94) },
    { name: 'jaw', parent: 6, kind: 'optional', world: worldMat(0, 1.75, 0.72) },
    { name: 'jaw_tip', parent: 8, kind: 'leaf', world: worldMat(0, 1.72, 0.92) },
    { name: 'wing_upper_l', parent: 3, kind: 'main', world: worldMat(0.22, 1.22, 0.28) },
    { name: 'wing_fore_l', parent: 10, kind: 'main', world: worldMat(0.32, 1.14, 0.12) },
    { name: 'wing_hand_l', parent: 11, kind: 'main', world: worldMat(0.36, 1.06, -0.04) },
    { name: 'wing_tip_l', parent: 12, kind: 'leaf', world: worldMat(0.38, 1.02, -0.18) },
    { name: 'wing_upper_r', parent: 3, kind: 'main', world: worldMat(-0.22, 1.22, 0.28) },
    { name: 'wing_fore_r', parent: 14, kind: 'main', world: worldMat(-0.32, 1.14, 0.12) },
    { name: 'wing_hand_r', parent: 15, kind: 'main', world: worldMat(-0.36, 1.06, -0.04) },
    { name: 'wing_tip_r', parent: 16, kind: 'leaf', world: worldMat(-0.38, 1.02, -0.18) },
    { name: 'hind_thigh_l', parent: 1, kind: 'main', world: worldMat(0.16, 0.96, -0.02) },
    { name: 'hind_shin_l', parent: 18, kind: 'main', world: worldMat(0.16, 0.62, 0.04) },
    { name: 'hind_metatarsus_l', parent: 19, kind: 'main', world: worldMat(0.16, 0.28, -0.02) },
    { name: 'hind_paw_l', parent: 20, kind: 'main', world: worldMat(0.16, 0.05, 0.02) },
    { name: 'hind_toe_tip_l', parent: 21, kind: 'leaf', world: worldMat(0.16, 0.0, 0.10) },
    { name: 'hind_thigh_r', parent: 1, kind: 'main', world: worldMat(-0.16, 0.96, -0.02) },
    { name: 'hind_shin_r', parent: 23, kind: 'main', world: worldMat(-0.16, 0.62, 0.04) },
    { name: 'hind_metatarsus_r', parent: 24, kind: 'main', world: worldMat(-0.16, 0.28, -0.02) },
    { name: 'hind_paw_r', parent: 25, kind: 'main', world: worldMat(-0.16, 0.05, 0.02) },
    { name: 'hind_toe_tip_r', parent: 26, kind: 'leaf', world: worldMat(-0.16, 0.0, 0.10) },
  ];

  const mesh = buildCapsuleCreatureMesh(
    bones,
    [
      { z: -0.34, y: 1.04, rx: 0.14, ry: 0.16, boneIdx: 1, region: 0 },
      { z: -0.08, y: 1.08, rx: 0.22, ry: 0.22, boneIdx: 1, region: 0 },
      { z: 0.14, y: 1.14, rx: 0.23, ry: 0.22, boneIdx: 2, region: 0 },
      { z: 0.36, y: 1.22, rx: 0.20, ry: 0.20, boneIdx: 3, region: 0 },
      { z: 0.50, y: 1.44, rx: 0.09, ry: 0.10, boneIdx: 4, region: 2 },
      { z: 0.56, y: 1.66, rx: 0.08, ry: 0.09, boneIdx: 5, region: 2 },
      { z: 0.62, y: 1.82, rx: 0.09, ry: 0.10, boneIdx: 6, region: 1 },
      { z: 0.80, y: 1.79, rx: 0.05, ry: 0.06, boneIdx: 6, region: 1 },
      { z: 0.94, y: 1.78, rx: 0.03, ry: 0.03, boneIdx: 6, region: 1 },
    ],
    {
      footAnchors: [
        { x: 0.16, z: 0.02, boneIdx: 21, region: 6 },
        { x: -0.16, z: 0.02, boneIdx: 26, region: 7 },
      ],
    },
  );

  const walkClip = makeLocomotionClip('walk', 0.9, [
    { bone: 'spine_01', axis: new Vector3(0, 1, 0), deg: 5 },
    { bone: 'neck_01', axis: new Vector3(1, 0, 0), deg: 6 },
    { bone: 'head', axis: new Vector3(1, 0, 0), deg: -5 },
    { bone: 'hind_thigh_l', axis: new Vector3(1, 0, 0), deg: 22 },
    { bone: 'hind_thigh_r', axis: new Vector3(1, 0, 0), deg: -22 },
  ]);
  const runClip = makeLocomotionClip('run', 0.55, [
    { bone: 'spine_01', axis: new Vector3(1, 0, 0), deg: 8 },
    { bone: 'neck_01', axis: new Vector3(1, 0, 0), deg: 11 },
    { bone: 'head', axis: new Vector3(1, 0, 0), deg: -9 },
    { bone: 'hind_thigh_l', axis: new Vector3(1, 0, 0), deg: 36 },
    { bone: 'hind_thigh_r', axis: new Vector3(1, 0, 0), deg: -36 },
  ]);

  return {
    id,
    label: 'Test Avian Strider',
    family: 'avian-v1',
    footStyle: { front: 'none', hind: 'digitigrade', posture: 'bipedal' },
    restPose: { grounded: true, facing: '+Z', jawState: 'closed', wingState: 'folded' },
    bones,
    clips: [walkClip, runClip],
    ...mesh,
  };
}

/** Minimal `serpent-v1` pack (has `root`, `body_01..03`, `head` — lacks `chest`, `spine`, `neck`, `pelvis`). */
function makeSerpentPack(id = 'test-serpent'): SpeciesPack {
  const bones: CritterBoneSpec[] = [
    { name: 'root', parent: -1, kind: 'root', world: worldMat(0, 0, 0) },
    { name: 'body_01', parent: 0, kind: 'main', world: worldMat(0, 0.12, 0.20) },
    { name: 'body_02', parent: 1, kind: 'main', world: worldMat(0, 0.10, -0.10) },
    { name: 'body_03', parent: 2, kind: 'main', world: worldMat(0, 0.08, -0.45) },
    { name: 'head', parent: 1, kind: 'main', world: worldMat(0, 0.16, 0.50) },
    { name: 'head_tip', parent: 4, kind: 'leaf', world: worldMat(0, 0.15, 0.72) },
  ];
  const mesh = buildCapsuleCreatureMesh(bones, [
    { z: -0.45, y: 0.08, rx: 0.04, ry: 0.04, boneIdx: 3, region: 3 },
    { z: -0.10, y: 0.10, rx: 0.07, ry: 0.07, boneIdx: 2, region: 0 },
    { z: 0.20, y: 0.12, rx: 0.08, ry: 0.08, boneIdx: 1, region: 0 },
    { z: 0.50, y: 0.16, rx: 0.07, ry: 0.06, boneIdx: 4, region: 1 },
    { z: 0.72, y: 0.15, rx: 0.03, ry: 0.03, boneIdx: 4, region: 1 },
  ]);
  return {
    id,
    label: 'Test Serpent',
    family: 'serpent-v1',
    restPose: { grounded: true, facing: '+Z', jawState: 'closed', wingState: 'none' },
    bones,
    ...mesh,
  };
}

/**
 * Synthesize a self-contained `-Z`-facing GLB matching the `rusty-dagger` horse bone convention
 * (`root`, `hips`, `spine`, `neck_1`, `neck_2`, `head`, `tail_1..3`, `lf/rf/lh/rh_1..4`) with
 * `Stand` & `Walk` clips — zero sibling-repo file dependencies.
 */
async function buildSyntheticRustyDaggerHorseGlb(): Promise<ArrayBuffer> {
  const root = new Group();
  root.name = 'RustyDaggerHorse';

  const specs: Array<{ name: string; parent: number; pos: Vector3Tuple }> = [
    { name: 'root', parent: -1, pos: [0, 0, 0] },
    { name: 'hips', parent: 0, pos: [0, 1.33, 0.56] },
    { name: 'spine', parent: 1, pos: [0, 1.34, 0.02] },
    { name: 'neck_1', parent: 2, pos: [0, 1.48, -0.56] },
    { name: 'neck_2', parent: 3, pos: [0, 1.62, -0.74] },
    { name: 'head', parent: 4, pos: [0, 1.72, -0.90] },
    { name: 'tail_1', parent: 1, pos: [0, 1.28, 0.88] },
    { name: 'tail_2', parent: 6, pos: [0, 0.96, 1.04] },
    { name: 'tail_3', parent: 7, pos: [0, 0.55, 1.12] },
    // Left fore (-X when facing -Z)
    { name: 'lf_1', parent: 2, pos: [-0.24, 1.12, -0.46] },
    { name: 'lf_2', parent: 9, pos: [-0.24, 0.78, -0.46] },
    { name: 'lf_3', parent: 10, pos: [-0.24, 0.44, -0.46] },
    { name: 'lf_4', parent: 11, pos: [-0.24, 0.06, -0.46] },
    // Right fore (+X)
    { name: 'rf_1', parent: 2, pos: [0.24, 1.12, -0.46] },
    { name: 'rf_2', parent: 13, pos: [0.24, 0.78, -0.46] },
    { name: 'rf_3', parent: 14, pos: [0.24, 0.44, -0.46] },
    { name: 'rf_4', parent: 15, pos: [0.24, 0.06, -0.46] },
    // Left hind (-X)
    { name: 'lh_1', parent: 1, pos: [-0.24, 1.14, 0.56] },
    { name: 'lh_2', parent: 17, pos: [-0.24, 0.78, 0.58] },
    { name: 'lh_3', parent: 18, pos: [-0.24, 0.42, 0.58] },
    { name: 'lh_4', parent: 19, pos: [-0.24, 0.06, 0.56] },
    // Right hind (+X)
    { name: 'rh_1', parent: 1, pos: [0.24, 1.14, 0.56] },
    { name: 'rh_2', parent: 21, pos: [0.24, 0.78, 0.58] },
    { name: 'rh_3', parent: 22, pos: [0.24, 0.42, 0.58] },
    { name: 'rh_4', parent: 23, pos: [0.24, 0.06, 0.56] },
  ];

  const bones: Bone[] = [];
  for (let i = 0; i < specs.length; i++) {
    const s = specs[i];
    const b = new Bone();
    b.name = s.name;
    if (s.parent >= 0) {
      const p = specs[s.parent];
      b.position.set(s.pos[0] - p.pos[0], s.pos[1] - p.pos[1], s.pos[2] - p.pos[2]);
      bones[s.parent].add(b);
    } else {
      b.position.set(s.pos[0], s.pos[1], s.pos[2]);
      root.add(b);
    }
    bones.push(b);
  }

  const fakeBoneSpecs: CritterBoneSpec[] = specs.map((s) => ({
    name: s.name,
    parent: s.parent,
    world: worldMat(s.pos[0], s.pos[1], s.pos[2]),
  }));
  // Mesh oriented nose along -Z, seat around z = 0, back top at y ≈ 1.44
  const meshData = buildCapsuleCreatureMesh(
    fakeBoneSpecs,
    [
      { z: 0.85, y: 1.24, rx: 0.22, ry: 0.24, boneIdx: 1, region: 0 },
      { z: 0.45, y: 1.24, rx: 0.29, ry: 0.26, boneIdx: 1, region: 0 },
      { z: 0.0, y: 1.18, rx: 0.30, ry: 0.26, boneIdx: 2, region: 0 },
      { z: -0.45, y: 1.24, rx: 0.28, ry: 0.26, boneIdx: 2, region: 0 },
      { z: -0.68, y: 1.46, rx: 0.16, ry: 0.17, boneIdx: 3, region: 2 },
      { z: -0.84, y: 1.66, rx: 0.13, ry: 0.14, boneIdx: 4, region: 2 },
      { z: -0.96, y: 1.74, rx: 0.11, ry: 0.12, boneIdx: 5, region: 1 },
      { z: -1.16, y: 1.60, rx: 0.07, ry: 0.08, boneIdx: 5, region: 1 },
    ],
    {
      footAnchors: [
        { x: -0.24, z: -0.46, boneIdx: 12, region: 4 },
        { x: 0.24, z: -0.46, boneIdx: 16, region: 5 },
        { x: -0.24, z: 0.56, boneIdx: 20, region: 6 },
        { x: 0.24, z: 0.56, boneIdx: 24, region: 7 },
      ],
    },
  );

  const geom = new BufferGeometry();
  geom.setAttribute('position', new BufferAttribute(meshData.basePositions, 3));
  geom.setAttribute('uv', new BufferAttribute(meshData.uv, 2));
  geom.setAttribute('skinIndex', new BufferAttribute(meshData.skinIdx4, 4));
  geom.setAttribute('skinWeight', new BufferAttribute(meshData.skinW4, 4));
  geom.setIndex(new BufferAttribute(meshData.tri, 1));
  geom.computeVertexNormals();

  const mat = new MeshStandardMaterial({ name: 'Material_0', color: 0x8b5a2b });
  const sm = new SkinnedMesh(geom, mat);
  sm.name = 'horse';
  const skel = new Skeleton(bones);
  root.add(sm);
  root.updateMatrixWorld(true);
  sm.bind(skel);

  const walkClip = makeLocomotionClip('Walk', 1.1, [
    { bone: 'spine', axis: new Vector3(1, 0, 0), deg: 3 },
    { bone: 'neck_1', axis: new Vector3(1, 0, 0), deg: 6 },
    { bone: 'head', axis: new Vector3(1, 0, 0), deg: -5 },
    { bone: 'lf_1', axis: new Vector3(1, 0, 0), deg: 18 },
    { bone: 'rf_1', axis: new Vector3(1, 0, 0), deg: -18 },
  ]);
  const gallopClip = makeLocomotionClip('Gallop', 0.56, [
    { bone: 'spine', axis: new Vector3(1, 0, 0), deg: 6 },
    { bone: 'neck_1', axis: new Vector3(1, 0, 0), deg: 9 },
    { bone: 'head', axis: new Vector3(1, 0, 0), deg: -7 },
  ]);

  const exporter = new GLTFExporter();
  const glb = await new Promise<ArrayBuffer>((resolve, reject) => {
    exporter.parse(
      root,
      (res) => (res instanceof ArrayBuffer ? resolve(res) : reject(new Error('expected GLB'))),
      (err) => reject(err instanceof Error ? err : new Error(String(err))),
      { binary: true, animations: [walkClip, gallopClip] },
    );
  });
  geom.dispose();
  mat.dispose();
  skel.dispose();
  return glb;
}

/** Collect all world-space vertices of a mounted tack piece at the current live rig pose. */
function collectTackWorldVertices(critter: ReturnType<typeof createCritter>, slot: string): Vector3[] {
  const piece = critter.tack[slot];
  if (!piece) return [];
  critter.root.updateMatrixWorld(true);
  critter.rig.skeleton.update();
  const pts: Vector3[] = [];
  const tmp = new Vector3();

  for (const m of piece.meshes) {
    const pos = m.geometry.getAttribute('position') as BufferAttribute | undefined;
    if (!pos) continue;
    const sm = m as SkinnedMesh;
    for (let i = 0; i < pos.count; i++) {
      tmp.fromBufferAttribute(pos, i);
      if (sm.isSkinnedMesh) {
        sm.applyBoneTransform(i, tmp);
      }
      tmp.applyMatrix4(m.matrixWorld);
      pts.push(tmp.clone());
    }
  }
  return pts;
}

/**
 * Exact 6-axis ray-triangle inside-mesh check: counts tack vertices whose first hit along all
 * six axial directions (`±X, ±Y, ±Z`) exits a skinned body triangle (`dot(rayDir, triNormal) > 0`).
 */
function countVerticesInsideSkinnedBody(
  tackPts: readonly Vector3[],
  skinMesh: SkinnedMesh,
): number {
  skinMesh.updateMatrixWorld(true);
  skinMesh.skeleton.update();
  const geom = skinMesh.geometry;
  const posAttr = geom.getAttribute('position') as BufferAttribute;
  const idxAttr = geom.getIndex();
  const vCount = posAttr.count;
  const worldV = new Float32Array(vCount * 3);
  const tmp = new Vector3();
  for (let i = 0; i < vCount; i++) {
    tmp.fromBufferAttribute(posAttr, i);
    skinMesh.applyBoneTransform(i, tmp);
    tmp.applyMatrix4(skinMesh.matrixWorld);
    worldV[i * 3] = tmp.x;
    worldV[i * 3 + 1] = tmp.y;
    worldV[i * 3 + 2] = tmp.z;
  }

  const triCount = idxAttr ? Math.floor(idxAttr.count / 3) : Math.floor(vCount / 3);
  const tris: Array<{ a: Vector3; b: Vector3; c: Vector3; n: Vector3 }> = [];
  const ab = new Vector3();
  const ac = new Vector3();
  for (let t = 0; t < triCount; t++) {
    const ia = idxAttr ? idxAttr.getX(t * 3) : t * 3;
    const ib = idxAttr ? idxAttr.getX(t * 3 + 1) : t * 3 + 1;
    const ic = idxAttr ? idxAttr.getX(t * 3 + 2) : t * 3 + 2;
    const a = new Vector3(worldV[ia * 3], worldV[ia * 3 + 1], worldV[ia * 3 + 2]);
    const b = new Vector3(worldV[ib * 3], worldV[ib * 3 + 1], worldV[ib * 3 + 2]);
    const c = new Vector3(worldV[ic * 3], worldV[ic * 3 + 1], worldV[ic * 3 + 2]);
    ab.subVectors(b, a);
    ac.subVectors(c, a);
    const n = new Vector3().crossVectors(ab, ac);
    if (n.lengthSq() > 1e-12) {
      n.normalize();
      tris.push({ a, b, c, n });
    }
  }

  const dirs = [
    new Vector3(1, 0, 0),
    new Vector3(-1, 0, 0),
    new Vector3(0, 1, 0),
    new Vector3(0, -1, 0),
    new Vector3(0, 0, 1),
    new Vector3(0, 0, -1),
  ];
  const ray = new Ray();
  const hit = new Vector3();
  let insideCount = 0;

  for (const p of tackPts) {
    let allExit = true;
    for (const d of dirs) {
      ray.set(p, d);
      let bestDist = Infinity;
      let bestDot = 0;
      for (const tri of tris) {
        if (ray.intersectTriangle(tri.a, tri.b, tri.c, false, hit)) {
          const dist = hit.distanceTo(p);
          if (dist > 1e-5 && dist < bestDist) {
            bestDist = dist;
            bestDot = d.dot(tri.n);
          }
        }
      }
      if (!Number.isFinite(bestDist) || bestDot <= 0) {
        allExit = false;
        break;
      }
    }
    if (allExit) insideCount++;
  }
  return insideCount;
}

describe('Paracritter F: tack & anatomy slots (#11911)', () => {
  it('resolves landmark-derived tack & rider anchors cleanly through warp.js proportion sliders', () => {
    const id = registerTemp(makeQuadUngulatePack('tack-warp-equid'));
    const critter = createCritter({ species: id });
    try {
      // Canonical tack slots & rider/cart anchors exist on neutral equid
      expect(critter.capabilities.supportedTackSlots.has('saddle')).toBe(true);
      expect(critter.capabilities.supportedTackSlots.has('collar')).toBe(true);
      expect(critter.capabilities.supportedTackSlots.has('horns')).toBe(true);
      expect(critter.capabilities.supportedTackSlots.has('bridle')).toBe(true);
      expect(critter.capabilities.supportedTackSlots.has('harness')).toBe(true);
      expect(critter.capabilities.supportedTackSlots.has('barding')).toBe(true);
      expect(critter.capabilities.supportedTackSlots.has('saddlebags')).toBe(true);
      expect(critter.capabilities.supportedTackSlots.has('mane_crest')).toBe(true);

      expect(critter.capabilities.supportedRiderAnchors.has('rider_seat')).toBe(true);
      expect(critter.capabilities.supportedRiderAnchors.has('stirrup_l')).toBe(true);
      expect(critter.capabilities.supportedRiderAnchors.has('rein_hand_l')).toBe(true);
      expect(critter.capabilities.supportedRiderAnchors.has('bit_l')).toBe(true);
      expect(critter.capabilities.supportedRiderAnchors.has('cart_shaft_l')).toBe(true);

      const seatBefore = [...critter.anchors.rider_seat.worldPosition];
      const hornsBefore = [...critter.anchors.horns.worldPosition];
      const stirrupBefore = [...critter.anchors.stirrup_l.worldPosition];
      const shaftBefore = [...critter.anchors.cart_shaft_l.worldPosition];

      // Apply non-uniform spatial proportion warps
      critter.update({
        'frame.scale': 1.2,
        'frame.bodyLength': 1.18,
        'frame.barrelGirth': 1.25,
        'frame.legLength': 1.15,
        'frame.headSize': 1.22,
      });

      const seatAfter = critter.anchors.rider_seat.worldPosition;
      const hornsAfter = critter.anchors.horns.worldPosition;
      const stirrupAfter = critter.anchors.stirrup_l.worldPosition;
      const shaftAfter = critter.anchors.cart_shaft_l.worldPosition;

      // Anchors scale & warp smoothly in lockstep with the body and skeleton
      expect(seatAfter[1]).toBeGreaterThan(seatBefore[1] + 0.15);
      expect(hornsAfter[1]).toBeGreaterThan(hornsBefore[1] + 0.2);
      expect(Math.abs(stirrupAfter[0])).toBeGreaterThan(Math.abs(stirrupBefore[0]) * 1.18);
      // Mid-trunk cart shaft anchor expands by both scale (1.2) and barrelGirth (1.25)
      expect(Math.abs(shaftAfter[0])).toBeGreaterThan(Math.abs(shaftBefore[0]) * 1.35);

      // Every live socket world position matches its resolved anchor world position
      const sockSeat = critter.getRiderAnchorWorld('rider_seat')!;
      expect(sockSeat.distanceTo(new Vector3(...seatAfter))).toBeLessThan(0.003);

      const sockReinL = critter.getRiderAnchorWorld('rein_hand_l')!;
      expect(sockReinL.distanceTo(new Vector3(...critter.anchors.rein_hand_l.worldPosition))).toBeLessThan(0.003);
    } finally {
      critter.dispose();
    }
  });

  it('guards unsupported slots cleanly in capabilities and rejects wings as contract joints', () => {
    const serpentId = registerTemp(makeSerpentPack('tack-guard-serpent'));
    const serpent = createCritter({ species: serpentId });
    try {
      // Serpent has head (horns & bridle supported) but lacks chest/spine/neck/pelvis
      expect(serpent.capabilities.supportedTackSlots.has('horns')).toBe(true);
      expect(serpent.capabilities.supportedTackSlots.has('bridle')).toBe(true);
      expect(serpent.capabilities.supportedTackSlots.has('saddle')).toBe(false);
      expect(serpent.capabilities.supportedTackSlots.has('collar')).toBe(false);
      expect(serpent.capabilities.supportedTackSlots.has('harness')).toBe(false);
      expect(serpent.capabilities.supportedTackSlots.has('barding')).toBe(false);
      expect(serpent.capabilities.supportedTackSlots.has('saddlebags')).toBe(false);

      expect(serpent.capabilities.unsupportedTackSlots.saddle).toMatch(/missing required contract bone/i);
      expect(serpent.capabilities.unsupportedTackSlots.collar).toMatch(/missing required contract bone/i);

      // Equipping an unsupported slot must NOT throw; returns structured failure
      const saddleRes = serpent.equipTack({ slot: 'saddle' });
      expect(saddleRes.ok).toBe(false);
      expect(saddleRes.supported).toBe(false);
      expect(saddleRes.reason).toBeTruthy();

      // Equipping supported horns on serpent succeeds
      const hornsRes = serpent.equipTack({ slot: 'horns' });
      expect(hornsRes.ok).toBe(true);
      expect(hornsRes.supported).toBe(true);
      expect(serpent.tack.horns).toBeDefined();

      // Wings are explicitly NOT a tack slot (contract joints #11905)
      const wingCheck = serpent.isTackSlotSupported('wings');
      expect(wingCheck.supported).toBe(false);
      expect(wingCheck.reason).toMatch(/contract joints/i);
      const wingRes = serpent.equipTack({ slot: 'wings' });
      expect(wingRes.ok).toBe(false);
      expect(wingRes.supported).toBe(false);
      expect(wingRes.reason).toMatch(/contract joints/i);
    } finally {
      serpent.dispose();
    }

    // Species-level explicit disabledTackSlots guard (even when pack supplies an explicit anchor — R11911-3)
    const disabledId = registerTemp({
      ...makeQuadUngulatePack('tack-disabled-quad'),
      disabledTackSlots: ['saddle', 'barding'],
      anchors: {
        saddle: { bone: 'chest', localPosition: [0, 0.2, 0] },
        collar: { bone: 'chest', formula: { from: 'nonexistent_landmark' } },
      },
    });
    const critter = createCritter({ species: disabledId });
    try {
      // Disabled slot must stay disabled despite explicit anchor
      expect(critter.capabilities.supportedTackSlots.has('saddle')).toBe(false);
      expect(critter.capabilities.unsupportedTackSlots.saddle).toMatch(/disabled/i);
      expect(critter.equipTack({ slot: 'saddle' }).ok).toBe(false);
      expect(critter.equipTack({ slot: 'saddle' }).supported).toBe(false);

      // Unresolved explicit formula must NOT advertise support
      expect(critter.capabilities.supportedTackSlots.has('collar')).toBe(false);
      expect(critter.capabilities.unsupportedTackSlots.collar).toMatch(/nonexistent_landmark/i);
      expect(critter.isTackSlotSupported('collar').supported).toBe(false);
      expect(critter.equipTack({ slot: 'collar' }).ok).toBe(false);

      // Valid unaffected slots remain supported
      expect(critter.equipTack({ slot: 'horns' }).ok).toBe(true);
    } finally {
      critter.dispose();
    }
  });

  it('fits one saddle, one collar, and one pair of horns across two limb families (neutral + warped + 16-phase walk/run clips, zero poke-through)', () => {
    const quadId = registerTemp(makeQuadUngulatePack('cross-fam-quad'));
    const avianId = registerTemp(makeAvianStriderPack('cross-fam-avian'));

    for (const speciesId of [quadId, avianId]) {
      const critter = createCritter({ species: speciesId });
      try {
        const saddleRes = critter.equipTack({
          slot: 'saddle',
          tint: { primary: '#5a3319', secondary: '#7b221a' },
        });
        const collarRes = critter.equipTack({
          slot: 'collar',
          tint: { primary: '#3d2817', metal: '#d2ae54' },
        });
        const hornsRes = critter.equipTack({
          slot: 'horns',
          options: { hornStyle: 'curved' },
        });

        expect(saddleRes.ok).toBe(true);
        expect(collarRes.ok).toBe(true);
        expect(hornsRes.ok).toBe(true);

        const checkZeroPokeThrough = (label: string, checkExactInside = false) => {
          const skinMesh = critter.meshes['body.skin'] as SkinnedMesh;
          const trunkCloud = evaluateLiveSkinnedCloud(skinMesh, critter.topology.regions, new Set([0, 1, 2]));
          // Check saddle blanket/leather/girth and collar stay clear of the animated body surface
          const saddlePts = collectTackWorldVertices(critter, 'saddle');
          const saddleClear = measureTackWorldClearance(saddlePts, trunkCloud, 0.08);
          expect(saddleClear.evaluatedVertices, `${speciesId} ${label} saddle verts`).toBeGreaterThan(20);
          expect(saddleClear.penetratingVertices, `${speciesId} ${label} saddle penetration`).toBe(0);
          expect(saddleClear.meanClearanceM, `${speciesId} ${label} saddle mean clearance`).toBeGreaterThan(0.005);

          const collarPts = collectTackWorldVertices(critter, 'collar');
          const collarClear = measureTackWorldClearance(collarPts, trunkCloud, 0.08);
          expect(collarClear.evaluatedVertices, `${speciesId} ${label} collar verts`).toBeGreaterThan(10);
          expect(collarClear.penetratingVertices, `${speciesId} ${label} collar penetration`).toBe(0);

          if (checkExactInside) {
            expect(
              countVerticesInsideSkinnedBody(saddlePts, skinMesh),
              `${speciesId} ${label} saddle inside-mesh`,
            ).toBe(0);
            expect(
              countVerticesInsideSkinnedBody(collarPts, skinMesh),
              `${speciesId} ${label} collar inside-mesh`,
            ).toBe(0);
          }
        };

        // 1. Neutral proportions at rest
        checkZeroPokeThrough('neutral-rest', true);

        // 2. Neutral proportions across all 16 phases of walk and run clips (R11911-4)
        const hornsMesh = critter.tack.horns.meshes[0];
        const headBone = critter.rig.bonesByName.get('head')!;
        expect(hornsMesh.parent).toBe(headBone);

        for (const clipName of ['walk', 'run'] as const) {
          const clip = critter.getClip(clipName)!;
          for (let phaseIdx = 0; phaseIdx < 16; phaseIdx++) {
            const t = (phaseIdx / 16) * clip.duration;
            expect(critter.sampleClip(clipName, t)).toBe(true);
            // Run exact 6-axis inside-mesh check on key extremum phases (including 0.25 and 0.75 = 0.45s on run)
            const checkExact = phaseIdx % 4 === 0;
            checkZeroPokeThrough(`neutral-${clipName}-p${phaseIdx}`, checkExact);
          }
        }

        // 3. Warped proportions (wider barrel, deeper chest, longer body, larger head) -> auto-refits tack!
        critter.resetPose();
        critter.update({
          'frame.bodyLength': 1.18,
          'frame.barrelGirth': 1.26,
          'frame.barrelDepth': 1.20,
          'frame.headSize': 1.24,
          'frame.scale': 1.12,
        });
        expect(critter.tack.saddle).toBeDefined();
        expect(critter.tack.collar).toBeDefined();
        expect(critter.tack.horns).toBeDefined();

        checkZeroPokeThrough('warped-rest', true);
        for (const clipName of ['walk', 'run'] as const) {
          const clip = critter.getClip(clipName)!;
          for (let phaseIdx = 0; phaseIdx < 16; phaseIdx++) {
            const t = (phaseIdx / 16) * clip.duration;
            expect(critter.sampleClip(clipName, t)).toBe(true);
            const checkExact = phaseIdx % 4 === 0;
            checkZeroPokeThrough(`warped-${clipName}-p${phaseIdx}`, checkExact);
          }
        }
      } finally {
        critter.dispose();
      }
    }
  });

  it('preserves body inverse bind pose when equipping skinned tack during live animation (R11911-2)', () => {
    const id = registerTemp(makeQuadUngulatePack('live-bind-quad'));
    const critter = createCritter({ species: id });
    try {
      expect(critter.sampleClip('run', 0.25)).toBe(true);
      const skinMesh = critter.meshes['body.skin'] as SkinnedMesh;
      skinMesh.updateMatrixWorld(true);
      skinMesh.skeleton.update();
      const posAttr = skinMesh.geometry.getAttribute('position') as BufferAttribute;
      const beforeVerts: Vector3[] = [];
      const tmp = new Vector3();
      for (let i = 0; i < posAttr.count; i++) {
        tmp.fromBufferAttribute(posAttr, i);
        skinMesh.applyBoneTransform(i, tmp);
        tmp.applyMatrix4(skinMesh.matrixWorld);
        beforeVerts.push(tmp.clone());
      }

      // Equip bridle (skinned reins), saddle (skinned), and collar (skinned) WITHOUT resetting pose
      const bridleRes = critter.equipTack({ slot: 'bridle' });
      const saddleRes = critter.equipTack({ slot: 'saddle' });
      const collarRes = critter.equipTack({ slot: 'collar' });
      expect(bridleRes.ok).toBe(true);
      expect(saddleRes.ok).toBe(true);
      expect(collarRes.ok).toBe(true);

      // Verify EVERY body vertex stayed in place (0.0m shift — inverse bind pose untouched!)
      skinMesh.updateMatrixWorld(true);
      skinMesh.skeleton.update();
      let maxShift = 0;
      for (let i = 0; i < posAttr.count; i++) {
        tmp.fromBufferAttribute(posAttr, i);
        skinMesh.applyBoneTransform(i, tmp);
        tmp.applyMatrix4(skinMesh.matrixWorld);
        maxShift = Math.max(maxShift, tmp.distanceTo(beforeVerts[i]));
      }
      expect(maxShift).toBeLessThan(1e-5);

      // Verify skinned rein hand ends land directly on the animated hand sockets
      const handLAnim = critter.getRiderAnchorWorld('rein_hand_l')!;
      const handRAnim = critter.getRiderAnchorWorld('rein_hand_r')!;
      const reinsMesh = bridleRes.piece!.meshes.find((m) => m.name.endsWith('.reins')) as SkinnedMesh;
      const rPos = reinsMesh.geometry.getAttribute('position') as BufferAttribute;
      let minL = Infinity;
      let minR = Infinity;
      for (let i = 0; i < rPos.count; i++) {
        tmp.fromBufferAttribute(rPos, i);
        reinsMesh.applyBoneTransform(i, tmp);
        tmp.applyMatrix4(reinsMesh.matrixWorld);
        minL = Math.min(minL, tmp.distanceTo(handLAnim));
        minR = Math.min(minR, tmp.distanceTo(handRAnim));
      }
      expect(minL).toBeLessThan(0.005);
      expect(minR).toBeLessThan(0.005);
    } finally {
      critter.dispose();
    }
  });

  it('adopts a rusty-dagger-convention horse, mounts saddle & harness variants, and lands rein ends at manifest rider hands', async () => {
    const horseGlb = await buildSyntheticRustyDaggerHorseGlb();
    const adopted = await adoptCreatureGlb(horseGlb, {
      species: 'test-rd-horse',
      sourceLabel: 'horse-harness.glb',
    });
    expect(adopted.adapter.adapterId).toBe('rusty-dagger-horse');
    expect(adopted.pack.restPose?.facing).toBe('-Z');

    registerSpeciesKernel(adopted.kernel);
    registeredIds.push(adopted.species);

    const horse = createCritter({ species: adopted.species });
    try {
      // Verify manifest exposes rider_seat, rein_hand_l/r, bit_l/r, cart_shaft_l/r
      const anchors = horse.manifest.anchors!;
      expect(anchors.rider_seat).toBeDefined();
      expect(anchors.rein_hand_l).toBeDefined();
      expect(anchors.rein_hand_r).toBeDefined();
      expect(anchors.bit_l).toBeDefined();
      expect(anchors.bit_r).toBeDefined();
      expect(anchors.cart_shaft_l).toBeDefined();
      expect(anchors.cart_shaft_r).toBeDefined();

      // Verify rider hand targets match rusty-dagger's REINS_APART=0.09, REINS_HEIGHT=1.72, REINS_AHEAD=0.36 (-Z forward)
      const handLWorld = horse.getRiderAnchorWorld('rein_hand_l')!;
      const handRWorld = horse.getRiderAnchorWorld('rein_hand_r')!;
      expect(handLWorld.x).toBeCloseTo(-0.09, 2);
      expect(handLWorld.y).toBeCloseTo(1.72, 2);
      expect(handLWorld.z).toBeCloseTo(-0.36, 2);
      expect(handRWorld.x).toBeCloseTo(0.09, 2);
      expect(handRWorld.y).toBeCloseTo(1.72, 2);
      expect(handRWorld.z).toBeCloseTo(-0.36, 2);

      // Variant 1: Riding mount (saddle + bridle with skinned reins)
      const saddleRes = horse.equipTack({ slot: 'saddle' });
      const bridleRes = horse.equipTack({ slot: 'bridle' });
      expect(saddleRes.ok).toBe(true);
      expect(bridleRes.ok).toBe(true);
      expect(bridleRes.piece?.mountKind).toBe('skinned');
      expect(bridleRes.piece?.reinEndpoints).toBeDefined();

      // Verify rider_seat sits strictly ABOVE the fitted saddle leather surface & matches manifest/socket (R11911-7)
      const measureMaxLeatherYAtSeat = (seatPos: Vector3): number => {
        const leatherMesh = horse.tack.saddle.meshes.find((m) => m.name.endsWith('.leather')) as SkinnedMesh;
        horse.root.updateMatrixWorld(true);
        horse.rig.skeleton.update();
        const lPos = leatherMesh.geometry.getAttribute('position') as BufferAttribute;
        const lv = new Vector3();
        let maxY = -Infinity;
        for (let i = 0; i < lPos.count; i++) {
          lv.fromBufferAttribute(lPos, i);
          if (leatherMesh.isSkinnedMesh) leatherMesh.applyBoneTransform(i, lv);
          lv.applyMatrix4(leatherMesh.matrixWorld);
          if (Math.hypot(lv.x - seatPos.x, lv.z - seatPos.z) < 0.08 && lv.y > maxY) maxY = lv.y;
        }
        return maxY;
      };
      const seatNeutral = horse.getRiderAnchorWorld('rider_seat')!;
      const maxLeatherNeutral = measureMaxLeatherYAtSeat(seatNeutral);
      expect(seatNeutral.y).toBeGreaterThanOrEqual(maxLeatherNeutral);
      expect(seatNeutral.y - maxLeatherNeutral).toBeLessThan(0.02);
      expect(horse.manifest.anchors!.rider_seat.localPosition).toEqual(horse.anchors.rider_seat.localPosition);

      // Verify rider_seat stays aligned above fitted saddle leather after proportion warp edits (R11911-7)
      horse.update({ 'frame.scale': 1.15, 'frame.barrelDepth': 1.2 });
      const seatWarped = horse.getRiderAnchorWorld('rider_seat')!;
      const maxLeatherWarped = measureMaxLeatherYAtSeat(seatWarped);
      expect(seatWarped.y).toBeGreaterThanOrEqual(maxLeatherWarped);
      expect(seatWarped.y - maxLeatherWarped).toBeLessThan(0.02);
      expect(horse.manifest.anchors!.rider_seat.localPosition).toEqual(horse.anchors.rider_seat.localPosition);
      // Restore neutral proportions for the Walk/Harness assertions below
      horse.update({ 'frame.scale': 1.0, 'frame.barrelDepth': 1.0 });
      const handLNeutral = horse.getRiderAnchorWorld('rein_hand_l')!;
      const handRNeutral = horse.getRiderAnchorWorld('rein_hand_r')!;

      // Rein hand endpoints land EXACTLY where the manifest says the rider's hands are
      const ep = horse.tack.bridle.reinEndpoints!;
      expect(new Vector3(...ep.handL).distanceTo(handLNeutral)).toBeLessThan(0.002);
      expect(new Vector3(...ep.handR).distanceTo(handRNeutral)).toBeLessThan(0.002);

      // Verify actual skinned rein geometry end-cap vertices match manifest rein_hand_l/r even during Walk clip!
      expect(horse.sampleClip('Walk', 0.3)).toBe(true);
      const handLWalk = horse.getRiderAnchorWorld('rein_hand_l')!;
      const handRWalk = horse.getRiderAnchorWorld('rein_hand_r')!;
      const reinsMesh = horse.tack.bridle.meshes.find((m) => m.name.endsWith('.reins')) as SkinnedMesh;
      expect(reinsMesh).toBeDefined();
      expect(reinsMesh.isSkinnedMesh).toBe(true);

      horse.root.updateMatrixWorld(true);
      horse.rig.skeleton.update();
      const rPos = reinsMesh.geometry.getAttribute('position') as BufferAttribute;
      let minDistL = Infinity;
      let minDistR = Infinity;
      const vTmp = new Vector3();
      for (let i = 0; i < rPos.count; i++) {
        vTmp.fromBufferAttribute(rPos, i);
        reinsMesh.applyBoneTransform(i, vTmp);
        vTmp.applyMatrix4(reinsMesh.matrixWorld);
        minDistL = Math.min(minDistL, vTmp.distanceTo(handLWalk));
        minDistR = Math.min(minDistR, vTmp.distanceTo(handRWalk));
      }
      expect(minDistL).toBeLessThan(0.005);
      expect(minDistR).toBeLessThan(0.005);

      // Variant 2: Cart harness (mutually replaces saddle cleanly, adds shaft tug loops + driving reins)
      horse.resetPose();
      const harnessRes = horse.equipTack({ slot: 'harness' });
      expect(harnessRes.ok).toBe(true);
      expect(harnessRes.replacedSlots).toContain('saddle');
      expect(horse.tack.saddle).toBeUndefined();
      expect(horse.tack.harness).toBeDefined();
      expect(harnessRes.piece?.reinEndpoints).toBeDefined();
      expect(new Vector3(...harnessRes.piece!.reinEndpoints!.handL).distanceTo(handLNeutral)).toBeLessThan(0.002);

      // Verify breastcollar reaches BOTH left (-0.42) and right (+0.42) shaft anchors (R11911-6)
      const shaftLWorld = horse.getRiderAnchorWorld('cart_shaft_l')!;
      const shaftRWorld = horse.getRiderAnchorWorld('cart_shaft_r')!;
      expect(shaftLWorld.x).toBeLessThan(-0.35);
      expect(shaftRWorld.x).toBeGreaterThan(0.35);
      const harnessStraps = horse.tack.harness.meshes.find((m) => m.name.endsWith('.straps'))!;
      horse.root.updateMatrixWorld(true);
      const hsPos = harnessStraps.geometry.getAttribute('position') as BufferAttribute;
      let minShaftL = Infinity;
      let minShaftR = Infinity;
      for (let i = 0; i < hsPos.count; i++) {
        vTmp.fromBufferAttribute(hsPos, i).applyMatrix4(harnessStraps.matrixWorld);
        minShaftL = Math.min(minShaftL, vTmp.distanceTo(shaftLWorld));
        minShaftR = Math.min(minShaftR, vTmp.distanceTo(shaftRWorld));
      }
      expect(minShaftL).toBeLessThan(0.04);
      expect(minShaftR).toBeLessThan(0.04);
    } finally {
      horse.dispose();
    }
  });

  it('fits custom bone-box geometry with body clearance and tintable recolouring, and exports attached pieces + sockets in GLB', async () => {
    const id = registerTemp(makeQuadUngulatePack('tack-glb-export-equid'));
    const critter = createCritter({ species: id });
    try {
      // Custom bone-box geometry intentionally placed low to verify clearance swell kicks in
      const rawBox = new BoxGeometry(0.4, 0.14, 0.36, 4, 2, 4);
      const customRes = critter.equipTack({
        id: 'custom-pad',
        slot: 'saddle',
        geometries: [rawBox],
        fit: {
          boxMinM: [-0.22, -0.10, -0.18],
          boxMaxM: [0.22, 0.04, 0.18],
        },
        tint: { primary: '#2f5d3a' },
      });
      rawBox.dispose();
      expect(customRes.ok).toBe(true);
      expect(customRes.clearanceAppliedM).toBeGreaterThan(0.01);

      // Re-tint via applyTintToTackObject
      applyTintToTackObject(customRes.piece!.meshes[0], '#8b2635');
      const mat = customRes.piece!.meshes[0].material as MeshStandardMaterial;
      expect(mat.userData.tackTintHex).toBe('#8b2635');

      // Also equip bridle (skinned reins), collar, horns, saddlebags, barding
      expect(critter.equipTack({ slot: 'bridle' }).ok).toBe(true);
      expect(critter.equipTack({ slot: 'collar' }).ok).toBe(true);
      expect(critter.equipTack({ slot: 'horns', options: { hornStyle: 'antlers' } }).ok).toBe(true);
      expect(critter.equipTack({ slot: 'saddlebags' }).ok).toBe(true);
      expect(critter.equipTack({ slot: 'barding' }).ok).toBe(true);

      // Export binary GLB in headless Node (tests both rigid bone-parented meshes and skinned reins + DataTextures!)
      const glb = await critter.exportGLB();
      expect(glb.byteLength).toBeGreaterThan(2048);

      const extras = readGlbAssetExtras(glb);
      expect(extras).toBeTruthy();
      const manifest = extras?.paracritterManifest as { anchors?: Record<string, unknown> } | undefined;
      expect(manifest?.anchors?.rider_seat).toBeDefined();
      expect(manifest?.anchors?.stirrup_l).toBeDefined();
      expect(manifest?.anchors?.rein_hand_l).toBeDefined();
      expect(manifest?.anchors?.bit_l).toBeDefined();
      expect(manifest?.anchors?.cart_shaft_l).toBeDefined();

      const tackMeta = extras?.paracritterTack as Array<{ slot: string; mountKind: string }> | undefined;
      expect(tackMeta?.map((t) => t.slot).sort()).toEqual([
        'barding',
        'bridle',
        'collar',
        'horns',
        'saddle',
        'saddlebags',
      ]);

      // Parse glTF JSON chunk to confirm attached meshes, skinned reins, and rider/cart socket nodes exist
      const dv = new DataView(glb);
      const jsonLen = dv.getUint32(12, true);
      const doc = JSON.parse(new TextDecoder().decode(new Uint8Array(glb, 20, jsonLen))) as {
        nodes?: Array<{ name?: string; mesh?: number; skin?: number }>;
        meshes?: Array<{ name?: string; primitives?: Array<{ attributes?: Record<string, number> }> }>;
        textures?: unknown[];
      };

      const nodeNames = new Set((doc.nodes ?? []).map((n) => n.name));
      // Rider & cart sockets exported as glTF nodes
      expect(nodeNames.has('socket.rider_seat')).toBe(true);
      expect(nodeNames.has('socket.stirrup_l')).toBe(true);
      expect(nodeNames.has('socket.stirrup_r')).toBe(true);
      expect(nodeNames.has('socket.bit_l')).toBe(true);
      expect(nodeNames.has('socket.bit_r')).toBe(true);
      expect(nodeNames.has('socket.rein_hand_l')).toBe(true);
      expect(nodeNames.has('socket.rein_hand_r')).toBe(true);
      expect(nodeNames.has('socket.cart_shaft_l')).toBe(true);
      expect(nodeNames.has('socket.cart_shaft_r')).toBe(true);

      // Attached rigid & skinned tack mesh nodes exported in glTF scene (each bound to a real glTF mesh)
      const meshNodeNames = new Set(
        (doc.nodes ?? []).filter((n) => typeof n.mesh === 'number').map((n) => n.name),
      );
      expect(meshNodeNames.has('tack.custom-pad.part_0')).toBe(true);
      expect(meshNodeNames.has('tack.bridle.headstall')).toBe(true);
      expect(meshNodeNames.has('tack.bridle.reins')).toBe(true);
      expect(meshNodeNames.has('tack.collar.band')).toBe(true);
      expect(meshNodeNames.has('tack.horns.horns')).toBe(true);
      expect(meshNodeNames.has('tack.saddlebags.bags')).toBe(true);
      expect(meshNodeNames.has('tack.barding.peytral')).toBe(true);

      // Reins node is a skinned mesh bound to the skeleton
      const reinsNode = (doc.nodes ?? []).find((n) => n.name === 'tack.bridle.reins');
      expect(reinsNode?.skin).toBeTypeOf('number');
      const reinsMesh = reinsNode?.mesh !== undefined ? doc.meshes?.[reinsNode.mesh] : undefined;
      expect(reinsMesh?.primitives?.[0]?.attributes?.JOINTS_0).toBeTypeOf('number');
      expect(reinsMesh?.primitives?.[0]?.attributes?.WEIGHTS_0).toBeTypeOf('number');

      // Procedural tintable DataTextures embedded cleanly as glTF PNG textures
      expect((doc.textures ?? []).length).toBeGreaterThanOrEqual(4);
    } finally {
      critter.dispose();
    }
  });

  it('preserves companion clipGlbs on paracritter.tack and prevents GLB/manifest path collision (R11911-1, R11911-5)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paracritter-tack-rpc-'));
    try {
      const horseGlb = await buildSyntheticRustyDaggerHorseGlb();
      const basePath = path.join(tmpDir, 'horse_base.glb');
      fs.writeFileSync(basePath, Buffer.from(horseGlb));

      // Create a companion clip-only GLB carrying an extra `TrotExtra` clip
      const clipRoot = new Group();
      const bSpine = new Bone();
      bSpine.name = 'spine';
      clipRoot.add(bSpine);
      const extraClip = makeLocomotionClip('TrotExtra', 0.72, [
        { bone: 'spine', axis: new Vector3(1, 0, 0), deg: 4 },
      ]);
      const exporter = new GLTFExporter();
      const clipGlb = await new Promise<ArrayBuffer>((resolve, reject) => {
        exporter.parse(
          clipRoot,
          (res) => (res instanceof ArrayBuffer ? resolve(res) : reject(new Error('expected GLB'))),
          (err) => reject(err instanceof Error ? err : new Error(String(err))),
          { binary: true, animations: [extraClip] },
        );
      });
      const extraClipPath = path.join(tmpDir, 'trot_extra.glb');
      fs.writeFileSync(extraClipPath, Buffer.from(clipGlb));

      // Adopt via workstream C with companion clipGlbs -> produces .adopted.json bundle
      const adoptRes = (await handleParacritter('paracritter.adopt', {
        glbPath: basePath,
        clipGlbs: [extraClipPath],
        outDir: tmpDir,
      })) as { outBundle: string };
      expect(fs.existsSync(adoptRes.outBundle)).toBe(true);

      // 1. Extensionless --out must NOT overwrite GLB with manifest, AND must keep `TrotExtra` clip!
      const extlessOut = path.join(tmpDir, 'outfitted');
      const tackRes = (await handleParacritter('paracritter.tack', {
        creaturePath: adoptRes.outBundle,
        equip: 'saddle,bridle',
        out: extlessOut,
      })) as { ok: boolean; out: string; manifestOut: string; manifest: { clips: Record<string, unknown> } };

      expect(tackRes.ok).toBe(true);
      expect(tackRes.out).toBe(extlessOut);
      expect(tackRes.manifestOut).toBe(`${extlessOut}.manifest.json`);
      expect(fs.existsSync(extlessOut)).toBe(true);
      expect(fs.existsSync(tackRes.manifestOut)).toBe(true);

      // Output GLB must start with valid binary glTF magic (NOT overwritten by JSON!) and contain `TrotExtra`
      const outBytes = fs.readFileSync(extlessOut);
      expect(outBytes.readUInt32LE(0)).toBe(0x46546c67);
      const jLen = outBytes.readUInt32LE(12);
      const doc = JSON.parse(outBytes.subarray(20, 20 + jLen).toString('utf8')) as {
        animations?: Array<{ name?: string }>;
      };
      const animNames = (doc.animations ?? []).map((a) => a.name);
      expect(animNames).toContain('TrotExtra');
      expect(tackRes.manifest.clips.trotextra).toBeDefined();

      // 2. Reopen extensionless `outfitted.manifest.json` directly in paracritter.tack (R11911-9)
      const writtenManifestJson = JSON.parse(fs.readFileSync(tackRes.manifestOut, 'utf8')) as {
        glbPath?: string;
      };
      expect(writtenManifestJson.glbPath).toBe('outfitted');
      const reopenedOut = path.join(tmpDir, 'reopened.glb');
      const reopenRes = (await handleParacritter('paracritter.tack', {
        creaturePath: tackRes.manifestOut,
        equip: 'collar',
        out: reopenedOut,
      })) as { ok: boolean; out: string; manifest: { clips: Record<string, unknown> } };
      expect(reopenRes.ok).toBe(true);
      expect(fs.existsSync(reopenedOut)).toBe(true);
      expect(reopenRes.manifest.clips.trotextra).toBeDefined();

      // 3. Separately named --manifest-out in another directory records relative glbPath & reopens cleanly (R11911-9)
      const sepGlbOut = path.join(tmpDir, 'exports', 'mounted_horse.glb');
      const sepManifestOut = path.join(tmpDir, 'meta', 'horse_custom.json');
      const sepRes = (await handleParacritter('paracritter.tack', {
        creaturePath: adoptRes.outBundle,
        equip: 'saddle,bridle',
        out: sepGlbOut,
        manifestOut: sepManifestOut,
      })) as { ok: boolean; out: string; manifestOut: string };
      expect(sepRes.ok).toBe(true);
      const sepManifestJson = JSON.parse(fs.readFileSync(sepManifestOut, 'utf8')) as {
        glbPath?: string;
      };
      expect(sepManifestJson.glbPath).toBe(path.relative(path.dirname(sepManifestOut), sepGlbOut));
      const sepReopen = (await handleParacritter('paracritter.tack', {
        creaturePath: sepManifestOut,
        equip: 'collar',
      })) as { ok: boolean; manifest: { clips: Record<string, unknown> } };
      expect(sepReopen.ok).toBe(true);
      expect(sepReopen.manifest.clips.trotextra).toBeDefined();

      // 4. Explicit out === manifestOut collision must fail before writing either artifact
      const collidePath = path.join(tmpDir, 'collide.glb');
      await expect(
        handleParacritter('paracritter.tack', {
          creaturePath: adoptRes.outBundle,
          equip: 'saddle',
          out: collidePath,
          manifestOut: collidePath,
        }),
      ).rejects.toThrow(/must be distinct/i);
      expect(fs.existsSync(collidePath)).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('weights left and right reins independently to their own bit and hand anchor parent bones (R11911-8)', () => {
    const basePack = makeQuadUngulatePack('split-rein-parents-quad');
    const customId = registerTemp({
      ...basePack,
      anchors: {
        ...(basePack.anchors ?? {}),
        bit_l: { bone: 'head', formula: { from: 'head', to: 'snout_tip', t: 0.72, offset: [0.09, -0.02, 0] } },
        bit_r: { bone: 'neck_01', formula: { from: 'head', to: 'snout_tip', t: 0.72, offset: [-0.09, -0.02, 0] } },
        rein_hand_l: { bone: 'spine_01', formula: { from: 'chest', offset: [0.10, 0.42, 0.04] } },
        rein_hand_r: { bone: 'chest', formula: { from: 'chest', offset: [-0.10, 0.42, 0.04] } },
      },
    });
    const critter = createCritter({ species: customId });
    try {
      const bridleRes = critter.equipTack({ slot: 'bridle' });
      expect(bridleRes.ok).toBe(true);
      expect(bridleRes.piece!.boneNames).toEqual(
        expect.arrayContaining(['head', 'neck_01', 'spine_01', 'chest']),
      );

      // Sample mid-run where spine_01, chest, neck_01, and head rotate independently
      expect(critter.sampleClip('run', 0.15)).toBe(true);
      critter.root.updateMatrixWorld(true);
      critter.rig.skeleton.update();

      const bitLAnim = critter.getRiderAnchorWorld('bit_l')!;
      const bitRAnim = critter.getRiderAnchorWorld('bit_r')!;
      const handLAnim = critter.getRiderAnchorWorld('rein_hand_l')!;
      const handRAnim = critter.getRiderAnchorWorld('rein_hand_r')!;

      // Sanity check that the distinct parent bones actually separated in world space
      const mirroredHandL = new Vector3(-handLAnim.x, handLAnim.y, handLAnim.z);
      expect(mirroredHandL.distanceTo(handRAnim)).toBeGreaterThan(0.015);

      const reinsMesh = bridleRes.piece!.meshes.find((m) => m.name.endsWith('.reins')) as SkinnedMesh;
      expect(reinsMesh).toBeDefined();
      const rPos = reinsMesh.geometry.getAttribute('position') as BufferAttribute;
      const vTmp = new Vector3();
      let minBitL = Infinity;
      let minBitR = Infinity;
      let minHandL = Infinity;
      let minHandR = Infinity;
      for (let i = 0; i < rPos.count; i++) {
        vTmp.fromBufferAttribute(rPos, i);
        reinsMesh.applyBoneTransform(i, vTmp);
        vTmp.applyMatrix4(reinsMesh.matrixWorld);
        minBitL = Math.min(minBitL, vTmp.distanceTo(bitLAnim));
        minBitR = Math.min(minBitR, vTmp.distanceTo(bitRAnim));
        minHandL = Math.min(minHandL, vTmp.distanceTo(handLAnim));
        minHandR = Math.min(minHandR, vTmp.distanceTo(handRAnim));
      }
      expect(minBitL).toBeLessThan(0.005);
      expect(minBitR).toBeLessThan(0.005);
      expect(minHandL).toBeLessThan(0.005);
      expect(minHandR).toBeLessThan(0.005);
    } finally {
      critter.dispose();
    }
  });

  it('fits barding peytral proportionally to chest bounds without head/rump inflation on neutral, warped, and -Z rigs (#11959)', async () => {
    // 1. Construct a hipparion-like quadruped whose low muzzle/chin vertices sit inside [belly.y, withers.y]
    //    well ahead of the chest (the exact geometry that previously blew peytral width to ~2x body width).
    const basePack = makeQuadUngulatePack('tack-barding-hipparion');
    const extraVerts = 8;
    const origN = basePack.skinVerts;
    const newBasePos = new Float32Array((origN + extraVerts) * 3);
    const newRegions = new Uint8Array(origN + extraVerts);
    const newUv = new Float32Array((basePack.renderVerts + extraVerts) * 2);
    const newUvMap = new Uint16Array(basePack.renderVerts + extraVerts);
    newBasePos.set(basePack.basePositions);
    newRegions.set(basePack.regions);
    newUv.set(basePack.uv);
    newUvMap.set(basePack.uvMap);

    // Place low snout/chin vertices at Y=1.15..1.27 (between belly & withers) and Z=+1.45..+1.57 (far ahead of chest)
    for (let i = 0; i < extraVerts; i++) {
      const si = origN + i;
      const ri = basePack.renderVerts + i;
      const sx = ((i % 2) * 2 - 1) * 0.06;
      const sy = 1.15 + Math.floor(i / 2) * 0.04;
      const sz = 1.45 + (i % 4) * 0.04;
      newBasePos[si * 3] = sx;
      newBasePos[si * 3 + 1] = sy;
      newBasePos[si * 3 + 2] = sz;
      newRegions[si] = 1; // head region
      newUvMap[ri] = si;
    }

    const headIdx = Math.max(0, basePack.bones.findIndex((b) => b.name === 'head'));
    const newSkinIdx4 = new Uint16Array((origN + extraVerts) * 4);
    const newSkinW4 = new Float32Array((origN + extraVerts) * 4);
    newSkinIdx4.set(basePack.skinIdx4!);
    newSkinW4.set(basePack.skinW4!);
    for (let i = 0; i < extraVerts; i++) {
      const si = origN + i;
      newSkinIdx4[si * 4] = headIdx;
      newSkinW4[si * 4] = 1;
    }

    const id = registerTemp({
      ...basePack,
      skinVerts: origN + extraVerts,
      renderVerts: basePack.renderVerts + extraVerts,
      basePositions: newBasePos,
      regions: newRegions,
      uv: newUv,
      uvMap: newUvMap,
      skinIdx4: newSkinIdx4,
      skinW4: newSkinW4,
    });

    const critter = createCritter({ species: id });
    try {
      const res = critter.equipTack({ slot: 'barding' });
      expect(res.ok).toBe(true);
      critter.root.updateMatrixWorld(true);

      const measurePartBox = (meshName: string): Box3 => {
        const m = res.piece!.meshes.find((p) => p.name === meshName)!;
        expect(m).toBeDefined();
        m.updateWorldMatrix(true, false);
        return new Box3().setFromObject(m);
      };

      const bodyBox = new Box3().setFromObject(critter.meshes['body.skin']);
      const bodyW = bodyBox.max.x - bodyBox.min.x;
      const peytralBox = measurePartBox('tack.barding.peytral');
      const peytralW = peytralBox.max.x - peytralBox.min.x;
      const headZ = critter.rig.bonesByName.get('head')!.getWorldPosition(new Vector3()).z;

      // Peytral width must hug the chest proportionally (never 1.8x-2x lobster claws) and stay behind the head
      expect(peytralW).toBeGreaterThan(bodyW * 0.65);
      expect(peytralW).toBeLessThanOrEqual(bodyW * 1.25);
      expect(peytralBox.max.z).toBeLessThan(headZ + 0.05);

      // Zero body poke-through on chest/torso/neck-base
      const liveCloud = evaluateLiveSkinnedCloud(
        critter.meshes['body.skin'] as SkinnedMesh,
        critter.topology.regions,
        new Set([0, 2]),
      );
      const bardingPts = collectTackWorldVertices(critter, 'barding');
      const clearRep = measureTackWorldClearance(bardingPts, liveCloud, 0.08);
      expect(clearRep.evaluatedVertices).toBeGreaterThan(20);
      expect(clearRep.penetratingVertices).toBe(0);

      // Barrel-girth warp refits peytral proportionally without blowing up
      critter.set('frame.barrelGirth', 1.2);
      critter.root.updateMatrixWorld(true);
      const widePeytral = critter.tack.barding!.meshes.find((p) => p.name === 'tack.barding.peytral')!;
      widePeytral.updateWorldMatrix(true, false);
      const wideBox = new Box3().setFromObject(widePeytral);
      const wideW = wideBox.max.x - wideBox.min.x;
      expect(wideW).toBeGreaterThan(peytralW);
      expect(wideW).toBeLessThanOrEqual(bodyW * 1.2 * 1.25);
      expect(wideBox.max.z).toBeLessThan(headZ + 0.05);
    } finally {
      critter.dispose();
    }

    // 2. Also verify -Z facing single-spine adopted quadruped (rusty-dagger horse convention, R11959-1):
    //    `chest` aliases mid-back `spine`, while shoulders & neck sit further forward in -Z.
    //    Peytral must wrap the front chest cleanly ahead of the saddle blanket/leather with zero body poke-through.
    const horseGlb = await buildSyntheticRustyDaggerHorseGlb();
    const adopted = await adoptCreatureGlb(horseGlb, { species: 'tack-barding-negz', register: true });
    const horse = createCritter({ species: adopted.species });
    try {
      expect(horse.equipTack({ slot: 'saddle' }).ok).toBe(true);
      expect(horse.equipTack({ slot: 'bridle' }).ok).toBe(true);
      const res = horse.equipTack({ slot: 'barding' });
      expect(res.ok).toBe(true);
      horse.root.updateMatrixWorld(true);

      const bodyBox = new Box3().setFromObject(horse.meshes['body.skin']);
      const bodyW = bodyBox.max.x - bodyBox.min.x;
      const peytral = res.piece!.meshes.find((p) => p.name === 'tack.barding.peytral')!;
      peytral.updateWorldMatrix(true, false);
      const pBox = new Box3().setFromObject(peytral);
      const pW = pBox.max.x - pBox.min.x;
      expect(pW).toBeGreaterThan(bodyW * 0.65);
      expect(pW).toBeLessThanOrEqual(bodyW * 1.28);

      // Must sit cleanly ahead (-Z) of both saddle blanket and saddle leather (no saddle clipping!)
      const blanket = horse.tack.saddle!.meshes.find((m) => m.name.endsWith('.blanket'))!;
      const leather = horse.tack.saddle!.meshes.find((m) => m.name.endsWith('.leather'))!;
      blanket.updateWorldMatrix(true, false);
      leather.updateWorldMatrix(true, false);
      const blanketBox = new Box3().setFromObject(blanket);
      const leatherBox = new Box3().setFromObject(leather);
      expect(pBox.intersectsBox(blanketBox)).toBe(false);
      expect(pBox.intersectsBox(leatherBox)).toBe(false);
      expect(pBox.max.z).toBeLessThan(blanketBox.min.z + 0.02);

      // Zero body poke-through on the -Z horse's chest/neck-base surface
      const horseCloud = evaluateLiveSkinnedCloud(
        horse.meshes['body.skin'] as SkinnedMesh,
        horse.topology.regions,
        new Set([0, 2]),
      );
      const horseBardingPts = collectTackWorldVertices(horse, 'barding');
      const horseClear = measureTackWorldClearance(horseBardingPts, horseCloud, 0.08);
      expect(horseClear.evaluatedVertices).toBeGreaterThan(20);
      expect(horseClear.penetratingVertices).toBe(0);
    } finally {
      horse.dispose();
      unregisterSpeciesKernel(adopted.species);
    }
  });
});
