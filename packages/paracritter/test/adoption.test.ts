import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AnimationClip,
  Bone,
  BufferAttribute,
  BufferGeometry,
  Group,
  Matrix4,
  MeshStandardMaterial,
  Quaternion,
  QuaternionKeyframeTrack,
  Skeleton,
  SkinnedMesh,
  Vector3,
  VectorKeyframeTrack,
} from 'three';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import { auditGlbAnimation } from '@asset-studio/motion';
import {
  adoptCreatureGlb,
  auditCreatureGlb,
  convertCreatureGlbToConformant,
  createCritter,
  createSpeciesKernel,
  getCreatureAdapter,
  listCreatureAdapters,
  listSpeciesKernels,
  packSpeciesPack,
  parseCustomBoneMap,
  readGlbAssetExtras,
  registerSpeciesKernel,
  unpackSpeciesPack,
  unregisterSpeciesKernel,
  type CritterManifest,
  type SourceCreatureManifest,
} from '../src/index.js';
import { initSpeciesPackFromFile } from '../src/node.js';
import { handleParacritter } from '../../../apps/node-worker/src/paracritter.js';

beforeAll(() => {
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
});

afterEach(() => {
  for (const k of listSpeciesKernels()) {
    unregisterSpeciesKernel(k.id);
  }
});

interface TestForeignBoneDef {
  name: string;
  parent: number;
  pos: [number, number, number];
}

/**
 * Build a self-contained test-only rigged + skinned + animated GLB buffer in any foreign
 * bone-naming convention (zero sibling-repo path dependencies).
 */
async function buildForeignCreatureGlb(opts: {
  bones: readonly TestForeignBoneDef[];
  facingDegY?: number;
  armatureScale?: [number, number, number];
  clips?: Array<{
    name: string;
    duration: number;
    tracks: Array<{ boneName: string; kind: 'rotX' | 'posZ'; amplitude: number }>;
  }>;
  /** Optional extra bone index weighted onto the mesh to verify rollup during convert. */
  extraWeightBoneIndex?: number;
}): Promise<ArrayBuffer> {
  const rotY = ((opts.facingDegY ?? 0) * Math.PI) / 180;
  const rotQ = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), rotY);

  const rootGroup = new Group();
  rootGroup.name = 'ForeignCreature';
  const armatureParent = new Group();
  armatureParent.name = 'Armature';
  if (opts.armatureScale) {
    armatureParent.scale.set(opts.armatureScale[0], opts.armatureScale[1], opts.armatureScale[2]);
  }
  rootGroup.add(armatureParent);

  const worldPositions = opts.bones.map((b) => new Vector3(...b.pos).applyQuaternion(rotQ));
  const bones: Bone[] = [];
  for (let i = 0; i < opts.bones.length; i++) {
    const def = opts.bones[i];
    const b = new Bone();
    b.name = def.name;
    if (def.parent >= 0) {
      b.position.copy(worldPositions[i]).sub(worldPositions[def.parent]);
      bones[def.parent].add(b);
    } else {
      b.position.copy(worldPositions[i]);
      armatureParent.add(b);
    }
    bones.push(b);
  }

  rootGroup.updateMatrixWorld(true);
  const skeleton = new Skeleton(bones);
  skeleton.calculateInverses();

  // Build small octahedron/prism capsules around every non-root bone so the skinned mesh is valid & grounded
  const positions: number[] = [];
  const uvs: number[] = [];
  const skinIndices: number[] = [];
  const skinWeights: number[] = [];
  const indices: number[] = [];

  const addBoxAround = (center: Vector3, half: [number, number, number], boneIdx: number, secondaryIdx?: number) => {
    const baseV = positions.length / 3;
    const [hx, hy, hz] = half;
    const corners: Array<[number, number, number]> = [
      [-hx, -hy, -hz], [hx, -hy, -hz], [hx, hy, -hz], [-hx, hy, -hz],
      [-hx, -hy, hz],  [hx, -hy, hz],  [hx, hy, hz],  [-hx, hy, hz],
    ];
    for (let c = 0; c < 8; c++) {
      // Keep every mesh vertex >= y = 0.005 so rest pose is grounded cleanly
      const y = Math.max(0.005, center.y + corners[c][1]);
      positions.push(center.x + corners[c][0], y, center.z + corners[c][2]);
      uvs.push((c & 1) ? 1 : 0, (c & 2) ? 1 : 0);
      if (secondaryIdx !== undefined) {
        skinIndices.push(boneIdx, secondaryIdx, 0, 0);
        skinWeights.push(0.6, 0.4, 0, 0);
      } else {
        skinIndices.push(boneIdx, 0, 0, 0);
        skinWeights.push(1, 0, 0, 0);
      }
    }
    const tris = [
      0, 1, 2, 0, 2, 3,
      4, 6, 5, 4, 7, 6,
      0, 4, 5, 0, 5, 1,
      2, 6, 7, 2, 7, 3,
      0, 3, 7, 0, 7, 4,
      1, 5, 6, 1, 6, 2,
    ];
    for (const t of tris) indices.push(baseV + t);
  };

  for (let i = 0; i < bones.length; i++) {
    if (bones[i].name === 'root') continue;
    const sec = opts.extraWeightBoneIndex !== undefined && i === 1 ? opts.extraWeightBoneIndex : undefined;
    addBoxAround(worldPositions[i], [0.04, 0.03, 0.04], i, sec);
  }

  const geom = new BufferGeometry();
  geom.setAttribute('position', new BufferAttribute(new Float32Array(positions), 3));
  geom.setAttribute('uv', new BufferAttribute(new Float32Array(uvs), 2));
  geom.setAttribute('skinIndex', new BufferAttribute(new Uint16Array(skinIndices), 4));
  geom.setAttribute('skinWeight', new BufferAttribute(new Float32Array(skinWeights), 4));
  geom.setIndex(indices);
  geom.computeVertexNormals();

  const mat = new MeshStandardMaterial({ color: 0x8f7a62, roughness: 0.78, metalness: 0.0 });
  const mesh = new SkinnedMesh(geom, mat);
  mesh.name = 'body';
  mesh.bind(skeleton, new Matrix4());
  rootGroup.add(mesh);

  const animClips: AnimationClip[] = [];
  for (const cSpec of opts.clips ?? []) {
    const tracks = [];
    const nFrames = 13;
    const times = new Float32Array(nFrames);
    for (let f = 0; f < nFrames; f++) times[f] = (f / (nFrames - 1)) * cSpec.duration;

    for (const tr of cSpec.tracks) {
      const b = bones.find((bn) => bn.name === tr.boneName);
      if (!b) continue;
      if (tr.kind === 'rotX') {
        const vals = new Float32Array(nFrames * 4);
        const q = new Quaternion();
        for (let f = 0; f < nFrames; f++) {
          const phase = (f / (nFrames - 1)) * Math.PI * 2;
          q.setFromAxisAngle(new Vector3(1, 0, 0), Math.sin(phase) * tr.amplitude);
          vals[f * 4] = q.x;
          vals[f * 4 + 1] = q.y;
          vals[f * 4 + 2] = q.z;
          vals[f * 4 + 3] = q.w;
        }
        tracks.push(new QuaternionKeyframeTrack(`${b.name}.quaternion`, times, vals));
      } else {
        const vals = new Float32Array(nFrames * 3);
        for (let f = 0; f < nFrames; f++) {
          const phase = (f / (nFrames - 1)) * Math.PI * 2;
          vals[f * 3] = b.position.x;
          vals[f * 3 + 1] = b.position.y;
          vals[f * 3 + 2] = b.position.z + Math.sin(phase) * tr.amplitude;
        }
        tracks.push(new VectorKeyframeTrack(`${b.name}.position`, times, vals));
      }
    }
    animClips.push(new AnimationClip(cSpec.name, cSpec.duration, tracks));
  }

  rootGroup.updateMatrixWorld(true);
  const glb = await new Promise<ArrayBuffer>((resolve, reject) => {
    const exporter = new GLTFExporter();
    exporter.parse(
      rootGroup,
      (res) => {
        if (res instanceof ArrayBuffer) resolve(res);
        else reject(new Error('Expected binary GLB'));
      },
      (err) => reject(err instanceof Error ? err : new Error(String(err))),
      { binary: true, animations: animClips },
    );
  });

  geom.dispose();
  mat.dispose();
  skeleton.dispose();
  return glb;
}

/** Test-only rusty-wandering ungulate skeleton matching `families.py` (with -0.26 m Z midpoint offset). */
function buildRustyWanderingUngulateBones(): TestForeignBoneDef[] {
  const zOff = -0.26;
  return [
    { name: 'root', parent: -1, pos: [0, 0, 0] },
    { name: 'hips', parent: 0, pos: [0, 0.92, -0.45 + zOff] },
    { name: 'spine', parent: 1, pos: [0, 0.94, -0.05 + zOff] },
    { name: 'chest', parent: 2, pos: [0, 0.96, 0.35 + zOff] },
    { name: 'neck', parent: 3, pos: [0, 1.12, 0.52 + zOff] },
    { name: 'neck2', parent: 4, pos: [0, 1.28, 0.66 + zOff] },
    { name: 'head', parent: 5, pos: [0, 1.38, 0.80 + zOff] },
    { name: 'jaw', parent: 6, pos: [0, 1.30, 0.86 + zOff] },
    { name: 'tail1', parent: 1, pos: [0, 0.90, -0.58 + zOff] },
    { name: 'tail2', parent: 8, pos: [0, 0.82, -0.72 + zOff] },
    { name: 'tail3', parent: 9, pos: [0, 0.72, -0.82 + zOff] },
    // Fore left (.L)
    { name: 'upperarm.L', parent: 3, pos: [0.16, 0.84, 0.38 + zOff] },
    { name: 'forearm.L', parent: 11, pos: [0.16, 0.56, 0.34 + zOff] },
    { name: 'fcannon.L', parent: 12, pos: [0.16, 0.32, 0.38 + zOff] },
    { name: 'fhoof.L', parent: 13, pos: [0.16, 0.04, 0.40 + zOff] },
    // Fore right (.R)
    { name: 'upperarm.R', parent: 3, pos: [-0.16, 0.84, 0.38 + zOff] },
    { name: 'forearm.R', parent: 15, pos: [-0.16, 0.56, 0.34 + zOff] },
    { name: 'fcannon.R', parent: 16, pos: [-0.16, 0.32, 0.38 + zOff] },
    { name: 'fhoof.R', parent: 17, pos: [-0.16, 0.04, 0.40 + zOff] },
    // Hind left (.L)
    { name: 'thigh.L', parent: 1, pos: [0.16, 0.86, -0.42 + zOff] },
    { name: 'shin.L', parent: 19, pos: [0.16, 0.56, -0.36 + zOff] },
    { name: 'cannon.L', parent: 20, pos: [0.16, 0.32, -0.46 + zOff] },
    { name: 'hoof.L', parent: 21, pos: [0.16, 0.04, -0.44 + zOff] },
    // Hind right (.R)
    { name: 'thigh.R', parent: 1, pos: [-0.16, 0.86, -0.42 + zOff] },
    { name: 'shin.R', parent: 23, pos: [-0.16, 0.56, -0.36 + zOff] },
    { name: 'cannon.R', parent: 24, pos: [-0.16, 0.32, -0.46 + zOff] },
    { name: 'hoof.R', parent: 25, pos: [-0.16, 0.04, -0.44 + zOff] },
  ];
}

/** Test-only rusty-dagger horse skeleton (`mounts/horse.py`: facing -Z via 180° Y, single spine -> chest). */
function buildRustyDaggerHorseBones(): TestForeignBoneDef[] {
  const zOff = 0.16;
  return [
    { name: 'root', parent: -1, pos: [0, 0, 0] },
    { name: 'hips', parent: 0, pos: [0, 1.24, -0.50 + zOff] },
    { name: 'spine', parent: 1, pos: [0, 1.28, 0.42 + zOff] }, // maps to chest; spine_01 intentionally omitted!
    { name: 'neck_1', parent: 2, pos: [0, 1.46, 0.64 + zOff] },
    { name: 'neck_2', parent: 3, pos: [0, 1.66, 0.80 + zOff] },
    { name: 'head', parent: 4, pos: [0, 1.78, 0.96 + zOff] },
    { name: 'tail_1', parent: 1, pos: [0, 1.20, -0.68 + zOff] },
    { name: 'tail_2', parent: 6, pos: [0, 1.05, -0.82 + zOff] },
    { name: 'tail_3', parent: 7, pos: [0, 0.88, -0.90 + zOff] },
    { name: 'lf_1', parent: 2, pos: [0.18, 1.08, 0.46 + zOff] },
    { name: 'lf_2', parent: 9, pos: [0.18, 0.72, 0.42 + zOff] },
    { name: 'lf_3', parent: 10, pos: [0.18, 0.38, 0.46 + zOff] },
    { name: 'lf_4', parent: 11, pos: [0.18, 0.05, 0.48 + zOff] },
    { name: 'rf_1', parent: 2, pos: [-0.18, 1.08, 0.46 + zOff] },
    { name: 'rf_2', parent: 13, pos: [-0.18, 0.72, 0.42 + zOff] },
    { name: 'rf_3', parent: 14, pos: [-0.18, 0.38, 0.46 + zOff] },
    { name: 'rf_4', parent: 15, pos: [-0.18, 0.05, 0.48 + zOff] },
    { name: 'lh_1', parent: 1, pos: [0.18, 1.10, -0.48 + zOff] },
    { name: 'lh_2', parent: 17, pos: [0.18, 0.74, -0.42 + zOff] },
    { name: 'lh_3', parent: 18, pos: [0.18, 0.38, -0.52 + zOff] },
    { name: 'lh_4', parent: 19, pos: [0.18, 0.05, -0.50 + zOff] },
    { name: 'rh_1', parent: 1, pos: [-0.18, 1.10, -0.48 + zOff] },
    { name: 'rh_2', parent: 21, pos: [-0.18, 0.74, -0.42 + zOff] },
    { name: 'rh_3', parent: 22, pos: [-0.18, 0.38, -0.52 + zOff] },
    { name: 'rh_4', parent: 23, pos: [-0.18, 0.05, -0.50 + zOff] },
  ];
}

/** Test-only asset-pipeline anymove wolf skeleton (no root bone; includes unmapped `chest_tuft` spur). */
function buildAssetPipelineWolfBones(): TestForeignBoneDef[] {
  const zOff = 0.08;
  return [
    { name: 'pelvis', parent: -1, pos: [0, 0.62, -0.34 + zOff] },
    { name: 'spine1', parent: 0, pos: [0, 0.64, -0.10 + zOff] },
    { name: 'spine2', parent: 1, pos: [0, 0.66, 0.12 + zOff] },
    { name: 'chest', parent: 2, pos: [0, 0.67, 0.30 + zOff] },
    { name: 'neck1', parent: 3, pos: [0, 0.75, 0.44 + zOff] },
    { name: 'neck2', parent: 4, pos: [0, 0.82, 0.56 + zOff] },
    { name: 'head', parent: 5, pos: [0, 0.86, 0.68 + zOff] },
    { name: 'tail1', parent: 0, pos: [0, 0.60, -0.48 + zOff] },
    { name: 'tail2', parent: 7, pos: [0, 0.55, -0.62 + zOff] },
    { name: 'tail3', parent: 8, pos: [0, 0.48, -0.74 + zOff] },
    // Fore left with scapula
    { name: 'scapula_L', parent: 3, pos: [0.10, 0.70, 0.28 + zOff] },
    { name: 'upperarm_L', parent: 10, pos: [0.13, 0.56, 0.32 + zOff] },
    { name: 'forearm_L', parent: 11, pos: [0.13, 0.36, 0.28 + zOff] },
    { name: 'metacarpus_L', parent: 12, pos: [0.13, 0.14, 0.32 + zOff] },
    { name: 'fpaw_L', parent: 13, pos: [0.13, 0.03, 0.36 + zOff] },
    // Fore right with scapula
    { name: 'scapula_R', parent: 3, pos: [-0.10, 0.70, 0.28 + zOff] },
    { name: 'upperarm_R', parent: 15, pos: [-0.13, 0.56, 0.32 + zOff] },
    { name: 'forearm_R', parent: 16, pos: [-0.13, 0.36, 0.28 + zOff] },
    { name: 'metacarpus_R', parent: 17, pos: [-0.13, 0.14, 0.32 + zOff] },
    { name: 'fpaw_R', parent: 18, pos: [-0.13, 0.03, 0.36 + zOff] },
    // Hind left
    { name: 'thigh_L', parent: 0, pos: [0.13, 0.58, -0.34 + zOff] },
    { name: 'shin_L', parent: 20, pos: [0.13, 0.36, -0.28 + zOff] },
    { name: 'metatarsus_L', parent: 21, pos: [0.13, 0.16, -0.38 + zOff] },
    { name: 'hpaw_L', parent: 22, pos: [0.13, 0.03, -0.34 + zOff] },
    // Hind right
    { name: 'thigh_R', parent: 0, pos: [-0.13, 0.58, -0.34 + zOff] },
    { name: 'shin_R', parent: 24, pos: [-0.13, 0.36, -0.28 + zOff] },
    { name: 'metatarsus_R', parent: 25, pos: [-0.13, 0.16, -0.38 + zOff] },
    { name: 'hpaw_R', parent: 26, pos: [-0.13, 0.03, -0.34 + zOff] },
    // Unmapped fur-spring spur under chest (index 28)
    { name: 'chest_tuft', parent: 3, pos: [0, 0.52, 0.36 + zOff] },
  ];
}

describe('Paracritter C: bone-map adapters, adoption, conformance-aware audit, and conversion (#11909)', () => {
  it('ships in-repo bone-map adapters for rusty-wandering, asset-pipeline, rusty-dagger, and Mesh2Motion', () => {
    const adapters = listCreatureAdapters();
    expect(adapters.length).toBeGreaterThanOrEqual(10);

    const rwUngulate = getCreatureAdapter('rusty-wandering-ungulate');
    expect(rwUngulate).not.toBeNull();
    expect(rwUngulate!.targetFamily).toBe('quad-v1');
    expect(getCreatureAdapter('rusty-wandering/ungulate')?.id).toBe('rusty-wandering-ungulate');

    const apWolf = getCreatureAdapter('asset-pipeline-wolf');
    expect(apWolf).not.toBeNull();
    expect(apWolf!.boneMap['scapula_L']).toBe('front_scapula_l');
    expect(getCreatureAdapter('asset-pipeline-anymove/wolf-quadruped')?.id).toBe('asset-pipeline-wolf');

    const rdHorse = getCreatureAdapter('rusty-dagger-horse');
    expect(rdHorse).not.toBeNull();
    expect(rdHorse!.facingOffsetDeg).toBe(180);
    expect(rdHorse!.boneMap['lf_1']).toBe('front_upperarm_l');

    for (const id of ['mesh2motion-fox', 'mesh2motion-horse', 'mesh2motion-dragon']) {
      const m2m = getCreatureAdapter(id);
      expect(m2m).not.toBeNull();
      expect(m2m!.targetFamily).toBe('quad-v1');
    }

    // Custom flat bone-map JSON parses cleanly
    const custom = parseCustomBoneMap({ root: 'root', hip_node: 'pelvis', chest_node: 'chest' }, 'my-rig');
    expect(custom.id).toBe('my-rig');
    expect(custom.boneMap['hip_node']).toBe('pelvis');
  });

  it('adopts rusty-wandering, rusty-dagger, and asset-pipeline rigs with zero re-rigging, loads through SpeciesKernel, and plays native clips', async () => {
    // 1. rusty-wandering ungulate with per-build manifest
    const rwGlb = await buildForeignCreatureGlb({
      bones: buildRustyWanderingUngulateBones(),
      clips: [
        { name: 'idle', duration: 1.0, tracks: [{ boneName: 'head', kind: 'rotX', amplitude: 0.08 }] },
        { name: 'walk', duration: 1.0, tracks: [{ boneName: 'upperarm.L', kind: 'rotX', amplitude: 0.18 }] },
      ],
    });
    const rwSourceManifest: SourceCreatureManifest = {
      species: 'three-toed-horse',
      family: 'ungulate',
      body: { hindMetres: -0.70, foreMetres: 0.14 },
      clips: {
        idle: { seconds: 1.0, loops: true, plantsFeet: true },
        walk: { seconds: 1.0, loops: true, plantsFeet: true, speed: 1.2 },
      },
    };
    const rwAdopted = await adoptCreatureGlb(rwGlb, { sourceManifest: rwSourceManifest });
    expect(rwAdopted.conformance).toBe('adopted');
    expect(rwAdopted.adapter.adapterId).toBe('rusty-wandering-ungulate');
    expect(rwAdopted.adapter.autoDetected).toBe(true);
    expect(rwAdopted.species).toBe('three-toed-horse');
    expect(rwAdopted.manifest.conformance).toBe('adopted');
    expect(rwAdopted.manifest.body.hindMetres).toBe(-0.70);
    expect(rwAdopted.manifest.clips.walk?.speed).toBe(1.2);

    // Round-trip through .aspack and verify the RELOADED SpeciesKernel + CritterModel preserves
    // boneMap, clipMeta, and all native clips with live animated playback (R11909-4)
    const rwRepacked = unpackSpeciesPack(packSpeciesPack(rwAdopted.pack));
    expect(rwRepacked.boneMap?.['hips']).toBe('pelvis');
    expect(rwRepacked.clips?.map((c) => c.name)).toEqual(['idle', 'walk']);
    expect(rwRepacked.clipMeta?.walk?.speed).toBe(1.2);
    const rwReloadedKernel = createSpeciesKernel(rwRepacked);
    registerSpeciesKernel(rwReloadedKernel);
    const rwCritter = createCritter({ species: rwAdopted.species });
    try {
      expect(rwCritter.rigProfile).toBe('adopted:rusty-wandering-ungulate');
      expect(rwCritter.getSocket('saddle')).not.toBeNull();
      expect(rwCritter.getSocket('bridle')).not.toBeNull();
      expect(rwCritter.getLandmarkWorld('withers')).not.toBeNull();
      expect(rwCritter.listClips()).toEqual(['idle', 'walk']);
      expect(rwCritter.manifest.clips.walk?.speed).toBe(1.2);

      const upperL = rwCritter.rig.bonesByName.get('upperarmL')!;
      const restQuat = upperL.quaternion.clone();
      expect(rwCritter.sampleClip('idle', 0.25)).toBe(true);
      expect(rwCritter.sampleClip('walk', 0.25)).toBe(true);
      // Sampling the reloaded walk clip at t=0.25s genuinely moves the animated foreleg bone
      expect(upperL.quaternion.angleTo(restQuat)).toBeGreaterThan(0.05);
    } finally {
      rwCritter.dispose();
    }

    // 2. rusty-dagger horse (-Z facing, missing spine_01)
    const rdGlb = await buildForeignCreatureGlb({
      bones: buildRustyDaggerHorseBones(),
      facingDegY: 180,
      clips: [
        { name: 'Stand', duration: 1.0, tracks: [{ boneName: 'head', kind: 'rotX', amplitude: 0.05 }] },
      ],
    });
    const rdAdopted = await adoptCreatureGlb(rdGlb, { species: 'rd-horse' });
    expect(rdAdopted.adapter.adapterId).toBe('rusty-dagger-horse');
    expect(rdAdopted.adapter.facingOffsetDeg).toBe(180);
    expect(rdAdopted.manifest.restPose?.facing).toBe('-Z');
    registerSpeciesKernel(rdAdopted.kernel);
    const rdCritter = createCritter({ species: 'rd-horse' });
    try {
      expect(rdCritter.getSocket('bridle')).not.toBeNull();
      expect(rdCritter.getSocket('collar')).not.toBeNull();
      expect(rdCritter.sampleClip('Stand', 0.25)).toBe(true);
    } finally {
      rdCritter.dispose();
    }

    // 3. asset-pipeline wolf (no root bone -> virtual root injected, unmapped chest_tuft)
    const apGlb = await buildForeignCreatureGlb({
      bones: buildAssetPipelineWolfBones(),
      extraWeightBoneIndex: 28,
      clips: [
        { name: 'walking', duration: 1.0, tracks: [{ boneName: 'head', kind: 'rotX', amplitude: 0.08 }] },
      ],
    });
    const apAdopted = await adoptCreatureGlb(apGlb, { species: 'ap-wolf' });
    expect(apAdopted.adapter.adapterId).toBe('asset-pipeline-wolf');
    expect(apAdopted.stats.virtualRootInjected).toBe(true);
    expect(apAdopted.adapter.unmappedSourceBones).toContain('chest_tuft');
    registerSpeciesKernel(apAdopted.kernel);
    const apCritter = createCritter({ species: 'ap-wolf' });
    try {
      expect(apCritter.rig.bonesByName.has('root')).toBe(true);
      expect(apCritter.rig.bonesByName.has('scapula_L')).toBe(true);
      expect(apCritter.getSocket('saddle')).not.toBeNull();
      expect(apCritter.sampleClip('walking', 0.25)).toBe(true);
    } finally {
      apCritter.dispose();
    }
  });

  it('produces actionable gap reports on audit and applies gait/foot-slide checks as warnings unless failOnAdoptedGait is opted into', async () => {
    // rusty-dagger horse: reports missing spine_01, -Z facing, originZMid offset
    const rdGlb = await buildForeignCreatureGlb({
      bones: buildRustyDaggerHorseBones(),
      facingDegY: 180,
      clips: [
        { name: 'Stand', duration: 1.0, tracks: [{ boneName: 'head', kind: 'rotX', amplitude: 0.05 }] },
      ],
    });
    const rdAudit = await auditCreatureGlb(rdGlb);
    expect(rdAudit.conformance).toBe('adopted');
    expect(rdAudit.ok).toBe(true); // Never hard-rejects adopted creatures by default
    expect(rdAudit.status).toBe('warn');
    expect(rdAudit.gaps.missingRequiredSlots).toContain('spine_01');
    expect(rdAudit.gaps.restPose.facing).toBe('-Z');
    expect(rdAudit.gaps.axes.matchesContract).toBe(false);
    expect(rdAudit.gaps.ikLegs.resolvedCount).toBe(4);
    expect(rdAudit.gaps.conversionSteps.length).toBeGreaterThanOrEqual(3);

    // asset-pipeline wolf with deliberate heavy foot slide: warn by default, error with failOnAdoptedGait
    const apSlidingGlb = await buildForeignCreatureGlb({
      bones: buildAssetPipelineWolfBones(),
      extraWeightBoneIndex: 28,
      clips: [
        {
          name: 'walk',
          duration: 1.0,
          tracks: [
            // Swing front_paw forward/back while planted on ground -> triggers foot-slide
            { boneName: 'fpaw_L', kind: 'posZ', amplitude: 0.22 },
            { boneName: 'hpaw_R', kind: 'posZ', amplitude: 0.22 },
          ],
        },
      ],
    });

    const defaultAudit = await auditCreatureGlb(apSlidingGlb);
    expect(defaultAudit.conformance).toBe('adopted');
    expect(defaultAudit.ok).toBe(true);
    expect(defaultAudit.status).toBe('warn');
    expect(defaultAudit.gaps.missingRequiredSlots).toContain('root');
    expect(defaultAudit.gaps.unmappedSourceBones.some((u) => u.bone === 'chest_tuft' && u.rollupTarget === 'chest')).toBe(true);
    expect(defaultAudit.warnings.some((w) => w.code === 'foot-slide')).toBe(true);
    expect(defaultAudit.errors).toEqual([]);

    const strictGaitAudit = await auditCreatureGlb(apSlidingGlb, { failOnAdoptedGait: true });
    expect(strictGaitAudit.conformance).toBe('adopted');
    expect(strictGaitAudit.ok).toBe(false);
    expect(strictGaitAudit.status).toBe('fail');
    expect(strictGaitAudit.errors.some((e) => e.code === 'foot-slide')).toBe(true);
    // Pure contract gaps like missing root remain warnings even when failOnAdoptedGait=true
    expect(strictGaitAudit.warnings.some((w) => w.code === 'missing-joints')).toBe(true);
  });

  it('converts foreign-rigged creatures (rusty-wandering, -Z rusty-dagger, and asset-pipeline with weight rollup) to conformant creature-v1 passing strict audit', async () => {
    // 1. Convert rusty-dagger -Z-facing horse (rotates +180° Y, synthesizes spine_01, recenters Z)
    const rdGlb = await buildForeignCreatureGlb({
      bones: buildRustyDaggerHorseBones(),
      facingDegY: 180,
      clips: [
        { name: 'Stand', duration: 1.0, tracks: [{ boneName: 'head', kind: 'rotX', amplitude: 0.05 }] },
      ],
    });
    const rdConv = await convertCreatureGlbToConformant(rdGlb, {
      to: 'conformant',
      species: 'dagger-horse',
    });
    expect(rdConv.ok).toBe(true);
    expect(rdConv.before.conformance).toBe('adopted');
    expect(rdConv.before.missingRequiredSlots).toContain('spine_01');
    expect(rdConv.before.facingDotZ).toBeLessThan(-0.9);
    expect(rdConv.after.conformance).toBe('conformant');
    expect(rdConv.after.ok).toBe(true);
    expect(rdConv.after.missingRequiredSlots).toEqual([]);
    expect(rdConv.after.facingDotZ).toBeGreaterThan(0.95);
    expect(Math.abs(rdConv.after.originZMidM ?? 99)).toBeLessThanOrEqual(0.005);
    expect(rdConv.transforms.facingRotationDeg).toBe(180);
    expect(rdConv.transforms.synthesizedBones).toContain('spine_01');
    expect(rdConv.transforms.vertexCount).toBeGreaterThan(0);

    // Embedded asset.extras manifest matches returned manifest (including auditStatus!)
    const extras = readGlbAssetExtras(rdConv.glb);
    expect(extras?.rigProfile).toBe('quad-v1');
    expect(extras?.conformance).toBe('conformant');
    const embeddedManifest = extras?.paracritterManifest as CritterManifest;
    expect(embeddedManifest.conformance).toBe('conformant');
    expect(embeddedManifest.clips.stand?.auditStatus).toBe(rdConv.manifest.clips.stand?.auditStatus);

    // Strict @asset-studio/motion creature audit passes on the converted GLB
    const strictRdAudit = await auditGlbAnimation(rdConv.glb, {
      targetRig: 'quad-v1',
      footStyle: 'unguligrade',
      loop: true,
    });
    expect(strictRdAudit.ok).toBe(true);
    expect(strictRdAudit.joints.missingJoints).toEqual([]);

    // 2. Convert asset-pipeline wolf (synthesizes root, rolls up chest_tuft weights onto chest)
    const apGlb = await buildForeignCreatureGlb({
      bones: buildAssetPipelineWolfBones(),
      extraWeightBoneIndex: 28,
      clips: [
        { name: 'idle', duration: 1.0, tracks: [{ boneName: 'head', kind: 'rotX', amplitude: 0.06 }] },
      ],
    });
    const apConv = await convertCreatureGlbToConformant(apGlb, {
      to: 'conformant',
      species: 'pipeline-wolf',
      buildPack: true,
    });
    expect(apConv.ok).toBe(true);
    expect(apConv.transforms.synthesizedBones).toContain('root');
    expect(apConv.transforms.rolledUpBones).toEqual(
      expect.arrayContaining([{ from: 'chest_tuft', to: 'chest' }]),
    );
    expect(apConv.after.missingRequiredSlots).toEqual([]);
    expect(Math.abs(apConv.after.originZMidM ?? 99)).toBeLessThanOrEqual(0.005);
    expect(apConv.pack?.conformance).toBe('conformant');
    expect(apConv.pack?.rigProfile).toBe('quad-v1');

    // 3. Convert rusty-wandering ungulate with .L/.R sanitized bones
    const rwGlb = await buildForeignCreatureGlb({
      bones: buildRustyWanderingUngulateBones(),
      clips: [
        { name: 'idle', duration: 1.0, tracks: [{ boneName: 'head', kind: 'rotX', amplitude: 0.05 }] },
      ],
    });
    const rwConv = await convertCreatureGlbToConformant(rwGlb, {
      to: 'conformant',
      species: 'rw-hipparion',
    });
    expect(rwConv.ok).toBe(true);
    expect(rwConv.after.missingRequiredSlots).toEqual([]);
    expect(Math.abs(rwConv.after.originZMidM ?? 99)).toBeLessThanOrEqual(0.005);
  }, 20_000);

  it('downgrades non-unit armature scale to warnings on adopted rigs while keeping conformant scale checks strict (R11909-1)', async () => {
    const scaledGlb = await buildForeignCreatureGlb({
      bones: buildRustyWanderingUngulateBones(),
      armatureScale: [2, 2, 2],
      clips: [
        { name: 'rest', duration: 1.0, tracks: [{ boneName: 'head', kind: 'rotX', amplitude: 0.02 }] },
      ],
    });

    // Default adopted audit: non-unit-root-scale is a warning with measured [2, 2, 2], not a hard fail
    const defaultAudit = await auditCreatureGlb(scaledGlb);
    expect(defaultAudit.conformance).toBe('adopted');
    expect(defaultAudit.ok).toBe(true);
    expect(defaultAudit.status).toBe('warn');
    expect(defaultAudit.gaps.axes.rootScale).toEqual([2, 2, 2]);
    expect(defaultAudit.gaps.axes.matchesContract).toBe(false);
    expect(defaultAudit.warnings.some((w) => w.code === 'non-unit-root-scale' && w.message.includes('2, 2, 2'))).toBe(true);
    expect(defaultAudit.errors).toEqual([]);

    // Opting into gait-only enforcement still keeps scale as a contract-gap warning
    const gaitOnlyAudit = await auditCreatureGlb(scaledGlb, { failOnAdoptedGait: true });
    expect(gaitOnlyAudit.ok).toBe(true);
    expect(gaitOnlyAudit.warnings.some((w) => w.code === 'non-unit-root-scale')).toBe(true);
    expect(gaitOnlyAudit.errors).toEqual([]);

    // Strict conformant audit on a non-unit scaled rig still fails hard on non-unit-root-scale
    const strictAudit = await auditGlbAnimation(scaledGlb, {
      targetRig: 'quad-v1',
      conformance: 'conformant',
    });
    expect(strictAudit.ok).toBe(false);
    expect(strictAudit.issues.some((i) => i.severity === 'error' && i.code === 'non-unit-root-scale')).toBe(true);
  });

  it('never overwrites a source sidecar manifest on adopt, preserves clips via initSpeciesPackFromFile, and audits converted manifests as conformant (R11909-2, R11909-3, R11909-4)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paracritter-adopt-rpc-'));
    try {
      // R11909-2 & R11909-4: adopt into same directory as source GLB + source manifest
      const rwGlb = await buildForeignCreatureGlb({
        bones: buildRustyWanderingUngulateBones(),
        clips: [
          { name: 'idle', duration: 1.0, tracks: [{ boneName: 'head', kind: 'rotX', amplitude: 0.08 }] },
          { name: 'walk', duration: 1.0, tracks: [{ boneName: 'upperarm.L', kind: 'rotX', amplitude: 0.20 }] },
        ],
      });
      const glbPath = path.join(tmpDir, 'hipparion.glb');
      const srcManifestPath = path.join(tmpDir, 'hipparion.manifest.json');
      const originalSourceManifest = JSON.stringify(
        {
          species: 'hipparion',
          family: 'ungulate',
          body: { hindMetres: -0.7, foreMetres: 0.14 },
          clips: {
            idle: { seconds: 1.0, loops: true, plantsFeet: true },
            walk: { seconds: 1.0, loops: true, plantsFeet: true, speed: 1.4 },
          },
        },
        null,
        2,
      );
      fs.writeFileSync(glbPath, Buffer.from(rwGlb));
      fs.writeFileSync(srcManifestPath, originalSourceManifest, 'utf-8');

      // Default outManifest in same dir avoids colliding with hipparion.manifest.json
      const adoptRes = (await handleParacritter('paracritter.adopt', {
        glbPath,
        species: 'hipparion',
        outDir: tmpDir,
      })) as {
        outManifest: string;
        outPack: string;
        warnings: string[];
        verified: { reloadedFromPack: boolean; reloadedClipCount: number; clipsPlayable: boolean };
      };
      expect(fs.readFileSync(srcManifestPath, 'utf-8')).toBe(originalSourceManifest);
      expect(path.basename(adoptRes.outManifest)).toBe('hipparion.paracritter.manifest.json');
      expect(adoptRes.warnings.some((w) => w.includes('Avoided overwriting source manifest'))).toBe(true);
      expect(adoptRes.verified.reloadedFromPack).toBe(true);
      expect(adoptRes.verified.reloadedClipCount).toBe(2);
      expect(adoptRes.verified.clipsPlayable).toBe(true);

      // Explicit --out-manifest pointing at the source sidecar MUST fail rather than overwrite it
      await expect(
        handleParacritter('paracritter.adopt', {
          glbPath,
          species: 'hipparion',
          outManifest: srcManifestPath,
          outDir: tmpDir,
        }),
      ).rejects.toThrow(/would overwrite the source creature manifest/);
      expect(fs.readFileSync(srcManifestPath, 'utf-8')).toBe(originalSourceManifest);

      // Reloading the written .aspack via initSpeciesPackFromFile preserves native clips & playback (R11909-4)
      const loadedKernel = initSpeciesPackFromFile(adoptRes.outPack);
      const reloadedCritter = createCritter({ species: loadedKernel.id });
      try {
        expect(reloadedCritter.listClips()).toEqual(['idle', 'walk']);
        const upperL = reloadedCritter.rig.bonesByName.get('upperarmL')!;
        const restQ = upperL.quaternion.clone();
        expect(reloadedCritter.sampleClip('walk', 0.25)).toBe(true);
        expect(upperL.quaternion.angleTo(restQ)).toBeGreaterThan(0.05);
      } finally {
        reloadedCritter.dispose();
      }

      // R11909-3: convert rusty-dagger horse, then audit BOTH output .glb AND output .manifest.json
      const rdGlb = await buildForeignCreatureGlb({
        bones: buildRustyDaggerHorseBones(),
        facingDegY: 180,
        clips: [
          { name: 'Stand', duration: 1.0, tracks: [{ boneName: 'head', kind: 'rotX', amplitude: 0.05 }] },
        ],
      });
      const rdPath = path.join(tmpDir, 'rd-horse.glb');
      const convGlbPath = path.join(tmpDir, 'rd-horse-conformant.glb');
      fs.writeFileSync(rdPath, Buffer.from(rdGlb));

      const convRes = (await handleParacritter('paracritter.convert', {
        creaturePath: rdPath,
        to: 'conformant',
        out: convGlbPath,
      })) as { ok: boolean; out: string; manifestOut: string };
      expect(convRes.ok).toBe(true);

      const glbAudit = (await handleParacritter('paracritter.audit', {
        creaturePath: convRes.out,
      })) as { conformance: string; ok: boolean; status: string; adapter: { id: string } };
      const manifestAudit = (await handleParacritter('paracritter.audit', {
        creaturePath: convRes.manifestOut,
      })) as { conformance: string; ok: boolean; status: string; adapter: { id: string } };

      expect(glbAudit.conformance).toBe('conformant');
      expect(glbAudit.adapter.id).toBe('creature-v1');
      expect(glbAudit.ok).toBe(true);
      expect(glbAudit.status).toBe('pass');

      expect(manifestAudit.conformance).toBe('conformant');
      expect(manifestAudit.adapter.id).toBe('creature-v1');
      expect(manifestAudit.ok).toBe(true);
      expect(manifestAudit.status).toBe('pass');

      // R11909-7: --source-manifest none MUST still protect sibling hipparion.manifest.json from overwrite
      const optOutAdoptRes = (await handleParacritter('paracritter.adopt', {
        glbPath,
        species: 'hipparion',
        sourceManifest: 'none',
        outDir: tmpDir,
      })) as { outManifest: string; warnings: string[] };
      expect(fs.readFileSync(srcManifestPath, 'utf-8')).toBe(originalSourceManifest);
      expect(path.basename(optOutAdoptRes.outManifest)).toBe('hipparion.paracritter.manifest.json');
      expect(optOutAdoptRes.warnings.some((w) => w.includes('Avoided overwriting source manifest'))).toBe(true);
      await expect(
        handleParacritter('paracritter.adopt', {
          glbPath,
          species: 'hipparion',
          sourceManifest: 'none',
          outManifest: srcManifestPath,
          outDir: tmpDir,
        }),
      ).rejects.toThrow(/would overwrite the source creature manifest/);
      expect(fs.readFileSync(srcManifestPath, 'utf-8')).toBe(originalSourceManifest);

      // R11909-5: converting horse.glb -> horse.paracritter.glb in the same folder generates
      // horse.paracritter.manifest.json which MUST resolve to horse.paracritter.glb (NOT horse.glb)
      const horsePath = path.join(tmpDir, 'horse.glb');
      const horseParacritterGlb = path.join(tmpDir, 'horse.paracritter.glb');
      fs.writeFileSync(horsePath, Buffer.from(rdGlb));
      const horseConv = (await handleParacritter('paracritter.convert', {
        creaturePath: horsePath,
        to: 'conformant',
        out: horseParacritterGlb,
      })) as { ok: boolean; out: string; manifestOut: string };
      expect(horseConv.ok).toBe(true);
      expect(path.basename(horseConv.manifestOut)).toBe('horse.paracritter.manifest.json');

      const horseSidecarAudit = (await handleParacritter('paracritter.audit', {
        creaturePath: horseConv.manifestOut,
      })) as { conformance: string; ok: boolean; status: string; glbPath: string; adapter: { id: string } };
      expect(path.basename(horseSidecarAudit.glbPath)).toBe('horse.paracritter.glb');
      expect(horseSidecarAudit.conformance).toBe('conformant');
      expect(horseSidecarAudit.adapter.id).toBe('creature-v1');
      expect(horseSidecarAudit.ok).toBe(true);
      expect(horseSidecarAudit.status).toBe('pass');

      // Renamed adoption sidecar (no hipparion.paracritter.glb) still falls back to hipparion.glb
      const adoptionSidecarAudit = (await handleParacritter('paracritter.audit', {
        creaturePath: adoptRes.outManifest,
      })) as { conformance: string; glbPath: string; adapter: { id: string } };
      expect(path.basename(adoptionSidecarAudit.glbPath)).toBe('hipparion.glb');
      expect(adoptionSidecarAudit.conformance).toBe('adopted');
      expect(adoptionSidecarAudit.adapter.id).toBe('rusty-wandering-ungulate');

      // R11909-8: when BOTH hipparion.manifest.json AND an explicit hipparion.paracritter.manifest.json
      // authoring variant exist as protected inputs, fallback MUST pick a third non-colliding path
      const variantPath = path.join(tmpDir, 'hipparion.paracritter.manifest.json');
      const variantContents = JSON.stringify(
        {
          species: 'hipparion',
          family: 'ungulate',
          authoringNote: 'keep-me-intact',
          body: { hindMetres: -0.7, foreMetres: 0.14 },
          clips: { idle: { seconds: 1.0, loops: true, plantsFeet: true } },
        },
        null,
        2,
      );
      fs.writeFileSync(variantPath, variantContents, 'utf-8');
      const twoManifestAdopt = (await handleParacritter('paracritter.adopt', {
        glbPath,
        species: 'hipparion',
        sourceManifest: variantPath,
        outDir: tmpDir,
      })) as { outManifest: string; warnings: string[] };
      expect(fs.readFileSync(srcManifestPath, 'utf-8')).toBe(originalSourceManifest);
      expect(fs.readFileSync(variantPath, 'utf-8')).toBe(variantContents);
      expect(path.basename(twoManifestAdopt.outManifest)).toBe('hipparion.adopted.manifest.json');

      // R11909-9: even if an unrelated decoy GLB sits at `hipparion.adopted.glb` (e.g. rusty-dagger horse),
      // auditing `hipparion.adopted.manifest.json` MUST resolve to the adopted source `hipparion.glb`
      const decoyGlbPath = path.join(tmpDir, 'hipparion.adopted.glb');
      fs.writeFileSync(decoyGlbPath, Buffer.from(rdGlb));
      const fallbackAudit = (await handleParacritter('paracritter.audit', {
        creaturePath: twoManifestAdopt.outManifest,
      })) as { conformance: string; glbPath: string; adapter: { id: string } };
      expect(path.basename(fallbackAudit.glbPath)).toBe('hipparion.glb');
      expect(fallbackAudit.conformance).toBe('adopted');
      expect(fallbackAudit.adapter.id).toBe('rusty-wandering-ungulate');

      // R11909-9: adoption into a separate --out-dir emits a manifest that audits cleanly against the source GLB
      const separateOutDir = path.join(tmpDir, 'adopted-separate');
      const sepAdopt = (await handleParacritter('paracritter.adopt', {
        glbPath,
        outDir: separateOutDir,
      })) as { outManifest: string };
      const sepManifestAudit = (await handleParacritter('paracritter.audit', {
        creaturePath: sepAdopt.outManifest,
      })) as { conformance: string; glbPath: string; ok: boolean; adapter: { id: string } };
      expect(path.resolve(sepManifestAudit.glbPath)).toBe(path.resolve(glbPath));
      expect(sepManifestAudit.conformance).toBe('adopted');
      expect(sepManifestAudit.adapter.id).toBe('rusty-wandering-ungulate');
      expect(sepManifestAudit.ok).toBe(true);

      // R11909-11: When the recorded sourceGlb on an emitted adoption manifest is missing,
      // auditing the manifest MUST fail explicitly instead of silently redirecting to a same-stem decoy GLB.
      const movedGlbPath = path.join(tmpDir, 'hipparion.moved.glb');
      fs.renameSync(glbPath, movedGlbPath);
      await expect(
        handleParacritter('paracritter.audit', { creaturePath: twoManifestAdopt.outManifest }),
      ).rejects.toThrow(/Recorded sourceGlb for adopted manifest .* was not found/i);

      // Restore hipparion.glb and confirm manifests WITHOUT a recorded sourceGlb/glbPath still use name-based discovery
      fs.renameSync(movedGlbPath, glbPath);
      const legacyAudit = (await handleParacritter('paracritter.audit', {
        creaturePath: srcManifestPath,
      })) as { glbPath: string; ok: boolean; adapter: { id: string } };
      expect(path.resolve(legacyAudit.glbPath)).toBe(path.resolve(glbPath));
      expect(legacyAudit.adapter.id).toBe('rusty-wandering-ungulate');
      expect(legacyAudit.ok).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 20_000);

  it('audits a generated manifest for a custom unregistered --bone-map when --out-bundle is placed elsewhere (R11909-10)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paracritter-custom-map-'));
    try {
      const glbBuf = await buildForeignCreatureGlb({
        bones: buildRustyWanderingUngulateBones(),
        clips: [
          { name: 'idle', duration: 1.0, tracks: [{ boneName: 'head', kind: 'rotX', amplitude: 0.05 }] },
        ],
      });
      const glbPath = path.join(tmpDir, 'hipparion.glb');
      fs.writeFileSync(glbPath, Buffer.from(glbBuf));

      // Custom unregistered mapping ID (`my-game-ungulate`)
      const builtInUngulate = getCreatureAdapter('rusty-wandering-ungulate')!;
      const customMapPath = path.join(tmpDir, 'my-game-ungulate.bone-map.json');
      const customMapDoc = {
        ...builtInUngulate,
        id: 'my-game-ungulate',
        label: 'My Game Ungulate',
        aliases: [],
      };
      fs.writeFileSync(customMapPath, JSON.stringify(customMapDoc, null, 2));

      const outDir = path.join(tmpDir, 'adoption');
      const outBundle = path.join(tmpDir, 'bundles', 'hipparion.adopted.json');
      const adoptRes = (await handleParacritter('paracritter.adopt', {
        glbPath,
        boneMap: customMapPath,
        outDir,
        outBundle,
      })) as {
        ok: boolean;
        outManifest: string;
        outBundle: string;
        adapter: { id: string };
        verified: { clipsPlayable: boolean };
      };
      expect(adoptRes.ok).toBe(true);
      expect(adoptRes.adapter.id).toBe('my-game-ungulate');
      expect(adoptRes.verified.clipsPlayable).toBe(true);
      expect(path.resolve(adoptRes.outBundle)).toBe(path.resolve(outBundle));

      // Emitted manifest records relative sourceGlb, adoptedBundle, and boneMapPath
      const emittedManifest = JSON.parse(fs.readFileSync(adoptRes.outManifest, 'utf-8')) as Record<string, unknown>;
      expect(emittedManifest.schema).toBe('paracritter-manifest/1');
      expect(emittedManifest.conformance).toBe('adopted');
      expect(emittedManifest.sourceGlb).toBe(path.relative(outDir, glbPath));
      expect(emittedManifest.adoptedBundle).toBe(path.relative(outDir, outBundle));
      expect(emittedManifest.boneMapPath).toBe(path.relative(outDir, customMapPath));

      // Auditing the bundle in bundles/ works
      const bundleAudit = (await handleParacritter('paracritter.audit', {
        creaturePath: adoptRes.outBundle,
      })) as { ok: boolean; conformance: string; glbPath: string; adapter: { id: string } };
      expect(bundleAudit.ok).toBe(true);
      expect(bundleAudit.conformance).toBe('adopted');
      expect(bundleAudit.adapter.id).toBe('my-game-ungulate');
      expect(path.resolve(bundleAudit.glbPath)).toBe(path.resolve(glbPath));

      // Auditing the emitted manifest in adoption/ also resolves custom map `my-game-ungulate`
      const manifestAudit = (await handleParacritter('paracritter.audit', {
        creaturePath: adoptRes.outManifest,
      })) as { ok: boolean; conformance: string; glbPath: string; adapter: { id: string } };
      expect(manifestAudit.ok).toBe(true);
      expect(manifestAudit.conformance).toBe('adopted');
      expect(manifestAudit.adapter.id).toBe('my-game-ungulate');
      expect(path.resolve(manifestAudit.glbPath)).toBe(path.resolve(glbPath));

      // Even if the original custom map file is removed, auditing the manifest follows `adoptedBundle`
      // to bundles/hipparion.adopted.json and recovers its inline boneMap!
      const savedCustomMapText = fs.readFileSync(customMapPath, 'utf-8');
      fs.unlinkSync(customMapPath);
      const manifestViaBundleAudit = (await handleParacritter('paracritter.audit', {
        creaturePath: adoptRes.outManifest,
      })) as { ok: boolean; adapter: { id: string } };
      expect(manifestViaBundleAudit.ok).toBe(true);
      expect(manifestViaBundleAudit.adapter.id).toBe('my-game-ungulate');

      // Conversely, if the bundle is removed while the custom map file exists, manifest `boneMapPath` recovers it!
      fs.writeFileSync(customMapPath, savedCustomMapText);
      fs.unlinkSync(adoptRes.outBundle);
      const manifestViaBoneMapAudit = (await handleParacritter('paracritter.audit', {
        creaturePath: adoptRes.outManifest,
      })) as { ok: boolean; adapter: { id: string } };
      expect(manifestViaBoneMapAudit.ok).toBe(true);
      expect(manifestViaBoneMapAudit.adapter.id).toBe('my-game-ungulate');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 20_000);

  it('preserves glTF CUBICSPLINE animation tracks accurately across .aspack pack/unpack reload (R11909-6)', async () => {
    // Build a hipparion GLB, then inject a valid glTF 2.0 CUBICSPLINE quaternion track on `head`
    const baseGlb = await buildForeignCreatureGlb({
      bones: buildRustyWanderingUngulateBones(),
    });
    const dv = new DataView(baseGlb);
    const jsonLen = dv.getUint32(12, true);
    const jsonText = new TextDecoder().decode(new Uint8Array(baseGlb, 20, jsonLen));
    const doc = JSON.parse(jsonText) as {
      nodes: Array<{ name?: string }>;
      buffers: Array<{ byteLength: number }>;
      bufferViews: Array<{ buffer: number; byteOffset: number; byteLength: number }>;
      accessors: Array<Record<string, unknown>>;
      animations?: Array<Record<string, unknown>>;
    };
    const headIdx = doc.nodes.findIndex((n) => n.name === 'head');
    expect(headIdx).toBeGreaterThanOrEqual(0);

    // Original binary chunk bytes
    const binHeaderOff = 20 + jsonLen;
    const oldBinLen = dv.getUint32(binHeaderOff, true);
    const oldBin = new Uint8Array(baseGlb, binHeaderOff + 8, oldBinLen);

    // Append 2-keyframe CUBICSPLINE times [0, 1] and 2 * 3 * 4 floats:
    // t=0: inTangent=[0,0,0,0], value=[0,0,0,1], outTangent=[0,0,0,0]
    // t=1: inTangent=[0,0,0,0], value=[0,0,sin(pi/4),cos(pi/4)], outTangent=[0,0,0,0]
    // At t=0.5, Hermite cubic evaluates to normalized [0, 0, sin(pi/8), cos(pi/8)] ≈ [0, 0, 0.3827, 0.9239]
    const timesF32 = new Float32Array([0, 1]);
    const s45 = Math.SQRT1_2;
    const valsF32 = new Float32Array([
      0, 0, 0, 0,  0, 0, 0, 1,    0, 0, 0, 0,
      0, 0, 0, 0,  0, 0, s45, s45, 0, 0, 0, 0,
    ]);
    const pad4 = (n: number) => (n + 3) & ~3;
    const timesOff = pad4(oldBinLen);
    const valsOff = pad4(timesOff + timesF32.byteLength);
    const newBinLen = pad4(valsOff + valsF32.byteLength);
    const newBin = new Uint8Array(newBinLen);
    newBin.set(oldBin, 0);
    newBin.set(new Uint8Array(timesF32.buffer), timesOff);
    newBin.set(new Uint8Array(valsF32.buffer), valsOff);

    const timesBv = doc.bufferViews.length;
    doc.bufferViews.push({ buffer: 0, byteOffset: timesOff, byteLength: timesF32.byteLength });
    const valsBv = doc.bufferViews.length;
    doc.bufferViews.push({ buffer: 0, byteOffset: valsOff, byteLength: valsF32.byteLength });

    const timesAcc = doc.accessors.length;
    doc.accessors.push({ bufferView: timesBv, componentType: 5126, count: 2, type: 'SCALAR', min: [0], max: [1] });
    const valsAcc = doc.accessors.length;
    doc.accessors.push({ bufferView: valsBv, componentType: 5126, count: 6, type: 'VEC4' });
    doc.buffers[0].byteLength = newBinLen;
    doc.animations = [
      {
        name: 'cubic_head',
        samplers: [{ input: timesAcc, output: valsAcc, interpolation: 'CUBICSPLINE' }],
        channels: [{ sampler: 0, target: { node: headIdx, path: 'rotation' } }],
      },
    ];

    const newJsonRaw = new TextEncoder().encode(JSON.stringify(doc));
    const newJsonPadLen = pad4(newJsonRaw.byteLength);
    const newGlb = new ArrayBuffer(12 + 8 + newJsonPadLen + 8 + newBinLen);
    const outView = new DataView(newGlb);
    const outBytes = new Uint8Array(newGlb);
    outView.setUint32(0, 0x46546c67, true);
    outView.setUint32(4, 2, true);
    outView.setUint32(8, newGlb.byteLength, true);
    outView.setUint32(12, newJsonPadLen, true);
    outView.setUint32(16, 0x4e4f534a, true);
    outBytes.set(newJsonRaw, 20);
    for (let i = newJsonRaw.byteLength; i < newJsonPadLen; i++) outBytes[20 + i] = 0x20;
    const binOff = 20 + newJsonPadLen;
    outView.setUint32(binOff, newBinLen, true);
    outView.setUint32(binOff + 4, 0x004e4942, true);
    outBytes.set(newBin, binOff + 8);

    // Adopt from GLB, sample at t=0.5 in-memory, then pack -> unpack -> sample at t=0.5 from reloaded pack
    const adopted = await adoptCreatureGlb(newGlb, { species: 'cubic-hipparion' });
    registerSpeciesKernel(adopted.kernel);
    const inMemCritter = createCritter({ species: 'cubic-hipparion' });
    let expectedQuat: Quaternion;
    try {
      expect(inMemCritter.sampleClip('cubic_head', 0.5)).toBe(true);
      expectedQuat = inMemCritter.rig.bonesByName.get('head')!.quaternion.clone();
      expect(expectedQuat.z).toBeCloseTo(Math.sin(Math.PI / 8), 4);
      expect(expectedQuat.w).toBeCloseTo(Math.cos(Math.PI / 8), 4);
    } finally {
      inMemCritter.dispose();
    }

    const repacked = unpackSpeciesPack(packSpeciesPack(adopted.pack));
    const reloadedKernel = createSpeciesKernel({ ...repacked, id: 'cubic-hipparion-reloaded' });
    registerSpeciesKernel(reloadedKernel);
    const reloadedCritter = createCritter({ species: 'cubic-hipparion-reloaded' });
    try {
      expect(reloadedCritter.sampleClip('cubic_head', 0.5)).toBe(true);
      const actualQuat = reloadedCritter.rig.bonesByName.get('head')!.quaternion;
      expect(actualQuat.x).toBeCloseTo(expectedQuat.x, 4);
      expect(actualQuat.y).toBeCloseTo(expectedQuat.y, 4);
      expect(actualQuat.z).toBeCloseTo(expectedQuat.z, 4);
      expect(actualQuat.w).toBeCloseTo(expectedQuat.w, 4);
      expect(actualQuat.length()).toBeCloseTo(1.0, 4);
    } finally {
      reloadedCritter.dispose();
    }
  });
});
