import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import {
  auditGlbAnimation,
  buildCanonicalMixamo22Skeleton,
  classifyCreatureRootTranslation,
  exportCreatureClipsGlb,
  extractSkeletonFromGlbScene,
  getRigProfile,
  isCreatureRigProfile,
  listRigProfiles,
  measureCreatureBodyScaleM,
  normalizeBakeRigProfile,
  patchGlbExtras,
  registerRigProfile,
  resolveCreatureProfileForBones,
  resolveLegRuntimeIk,
  resolveRigProfile,
  type CreatureProofSheetRequest,
} from '../src/authoring/index.js';
import {
  buildConformantTargetFromMappedSource,
  detectSourceCreatureConvention,
  retargetCreatureClip,
  type CreatureRetargetResult,
} from '../src/retarget/creature-retarget.js';
import { loadGlbAsset } from '../src/pack-loader.js';

// Minimal FileReader polyfill for Three.js GLTFExporter binary export in Vitest Node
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

const FOX_WALK_GLB = path.resolve(process.cwd(), 'packages/motion-data/packs/mesh2motion/fox/animations/walk.glb');
const HORSE_WALK_GLB = path.resolve(process.cwd(), 'packages/motion-data/packs/mesh2motion/horse/animations/walk.glb');
const hasFoxWalk = fs.existsSync(FOX_WALK_GLB);
const hasHorseWalk = fs.existsSync(HORSE_WALK_GLB);

function readArrayBuffer(filePath: string): ArrayBuffer {
  const buf = fs.readFileSync(filePath);
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

function parseGlbJsonChunk(glb: ArrayBuffer): Record<string, unknown> {
  const view = new DataView(glb);
  expect(view.getUint32(0, true)).toBe(0x46546c67);
  const jsonLen = view.getUint32(12, true);
  const jsonBytes = new Uint8Array(glb, 20, jsonLen);
  return JSON.parse(new TextDecoder().decode(jsonBytes)) as Record<string, unknown>;
}

/**
 * Builds a clean conformant `quad-v1` skeleton (+Y up, +Z forward, +X left, metres,
 * feet grounded at y = 0, longitudinal origin centered at z_mid = 0) with configurable
 * declared chain lengths (`spine`, `neck`, `tail`) for testing chain resampling & audit checks.
 */
function buildSyntheticQuadV1Skeleton(opts: {
  spineCount?: number;
  neckCount?: number;
  tailCount?: number;
  footStyle?: 'digitigrade' | 'unguligrade';
} = {}): { root: THREE.Group; skeleton: THREE.Skeleton; bonesByName: Map<string, THREE.Bone> } {
  const spineCount = opts.spineCount ?? 3;
  const neckCount = opts.neckCount ?? 2;
  const tailCount = opts.tailCount ?? 5;
  const footStyle = opts.footStyle ?? 'digitigrade';

  const worldPos = new Map<string, THREE.Vector3>();
  const parentOf = new Map<string, string | null>();
  const order: string[] = [];

  const add = (name: string, parent: string | null, x: number, y: number, z: number) => {
    order.push(name);
    parentOf.set(name, parent);
    worldPos.set(name, new THREE.Vector3(x, y, z));
  };

  // Canonical quadruped proportions (realistic canine bend reserve: hip/shoulder ~0.48m, leg chain ~0.64m, z_mid = 0.000m)
  add('root', null, 0, 0, 0);
  add('pelvis', 'root', 0, 0.48, -0.28);

  let spineParent = 'pelvis';
  for (let i = 1; i <= spineCount; i++) {
    const t = i / (spineCount + 1);
    const nm = `spine_${String(i).padStart(2, '0')}`;
    add(nm, spineParent, 0, 0.48 + 0.04 * t, -0.28 + 0.52 * t);
    spineParent = nm;
  }
  add('chest', spineParent, 0, 0.52, 0.24);

  let neckParent = 'chest';
  for (let i = 1; i <= neckCount; i++) {
    const t = i / (neckCount + 1);
    const nm = `neck_${String(i).padStart(2, '0')}`;
    add(nm, neckParent, 0, 0.52 + 0.14 * t, 0.24 + 0.18 * t);
    neckParent = nm;
  }
  add('head', neckParent, 0, 0.66, 0.42);
  add('head_tip', 'head', 0, 0.66, 0.58);
  add('jaw', 'head', 0, 0.61, 0.46);
  add('jaw_tip', 'jaw', 0, 0.60, 0.56);

  let tailParent = 'pelvis';
  for (let i = 1; i <= tailCount; i++) {
    const nm = `tail_${String(i).padStart(2, '0')}`;
    add(nm, tailParent, 0, 0.48 - 0.02 * i, -0.28 - 0.10 * i);
    tailParent = nm;
  }
  add('tail_tip', tailParent, 0, 0.48 - 0.02 * (tailCount + 1), -0.28 - 0.10 * (tailCount + 1));

  // Legs (symmetrical L = +X, R = -X) matching exact `rig-contract.json` slot names
  for (const s of ['l', 'r'] as const) {
    const sx = s === 'l' ? 1 : -1;
    // Foreleg: elbow back (-Z), carpus (front_metacarpus) forward (+Z); toe_tip at +0.32m
    add(`front_scapula_${s}`, 'chest', sx * 0.09, 0.54, 0.22);
    add(`front_upperarm_${s}`, `front_scapula_${s}`, sx * 0.11, 0.46, 0.27);
    add(`front_forearm_${s}`, `front_upperarm_${s}`, sx * 0.11, 0.30, 0.17);
    add(`front_metacarpus_${s}`, `front_forearm_${s}`, sx * 0.11, 0.15, 0.26);
    if (footStyle === 'unguligrade') {
      add(`front_paw_${s}`, `front_metacarpus_${s}`, sx * 0.11, 0.06, 0.28);
      add(`front_hoof_${s}`, `front_paw_${s}`, sx * 0.11, 0.01, 0.29);
      add(`front_toe_tip_${s}`, `front_hoof_${s}`, sx * 0.11, 0.0, 0.32);
    } else {
      add(`front_paw_${s}`, `front_metacarpus_${s}`, sx * 0.11, 0.02, 0.26);
      add(`front_toe_tip_${s}`, `front_paw_${s}`, sx * 0.11, 0.0, 0.32);
    }

    // Hindleg: knee (hind_shin) bends forward (+Z), hock (hind_metatarsus) bends backward (-Z); toe_tip at -0.32m (z_mid = 0.000m!)
    add(`hind_thigh_${s}`, 'pelvis', sx * 0.11, 0.47, -0.29);
    add(`hind_shin_${s}`, `hind_thigh_${s}`, sx * 0.11, 0.32, -0.18);
    add(`hind_metatarsus_${s}`, `hind_shin_${s}`, sx * 0.11, 0.17, -0.40);
    if (footStyle === 'unguligrade') {
      add(`hind_paw_${s}`, `hind_metatarsus_${s}`, sx * 0.11, 0.06, -0.37);
      add(`hind_hoof_${s}`, `hind_paw_${s}`, sx * 0.11, 0.01, -0.35);
      add(`hind_toe_tip_${s}`, `hind_hoof_${s}`, sx * 0.11, 0.0, -0.32);
    } else {
      add(`hind_paw_${s}`, `hind_metatarsus_${s}`, sx * 0.11, 0.02, -0.38);
      add(`hind_toe_tip_${s}`, `hind_paw_${s}`, sx * 0.11, 0.0, -0.32);
    }
  }

  const root = new THREE.Group();
  root.name = 'SyntheticQuadV1';
  const bonesByName = new Map<string, THREE.Bone>();
  const bones: THREE.Bone[] = [];

  for (const nm of order) {
    const b = new THREE.Bone();
    b.name = nm;
    const pName = parentOf.get(nm);
    const wp = worldPos.get(nm)!;
    if (pName && bonesByName.has(pName)) {
      const pWp = worldPos.get(pName)!;
      b.position.copy(wp).sub(pWp);
      bonesByName.get(pName)!.add(b);
    } else {
      b.position.copy(wp);
      root.add(b);
    }
    bonesByName.set(nm, b);
    bones.push(b);
  }

  root.updateMatrixWorld(true);
  const skeleton = new THREE.Skeleton(bones);
  skeleton.calculateInverses();
  return { root, skeleton, bonesByName };
}

/**
 * Attaches a minimal skinned belly/torso box mesh to a synthetic `quad-v1` skeleton
 * so CPU-skinned surface penetration and posed triangle stretch tests exercise real `SkinnedMesh` paths.
 */
function attachSkinnedTorsoMesh(
  root: THREE.Group,
  skeleton: THREE.Skeleton,
  opts: { bellyBottomY: number; bridgePelvisToChest?: boolean },
): THREE.SkinnedMesh {
  const pelvisIdx = skeleton.bones.findIndex((b) => b.name === 'pelvis');
  const chestIdx = skeleton.bones.findIndex((b) => b.name === 'chest');
  const geo = new THREE.BoxGeometry(0.24, 0.24, 0.54, 2, 2, 4);
  // Shift box so its bottom sits at `bellyBottomY` and spans pelvis..chest in Z
  geo.translate(0, opts.bellyBottomY + 0.12, -0.02);

  const pos = geo.attributes.position as THREE.BufferAttribute;
  const vCount = pos.count;
  const skinIndex = new Uint16Array(vCount * 4);
  const skinWeight = new Float32Array(vCount * 4);
  for (let i = 0; i < vCount; i++) {
    const z = pos.getZ(i);
    if (opts.bridgePelvisToChest) {
      // Split vertices rigidly across pelvis (z < 0) and chest (z >= 0) so separating them stretches bridging triangles
      const bIdx = z < 0 ? pelvisIdx : chestIdx;
      skinIndex[i * 4] = bIdx;
      skinWeight[i * 4] = 1;
    } else {
      skinIndex[i * 4] = pelvisIdx;
      skinWeight[i * 4] = 1;
    }
  }
  geo.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(skinIndex, 4));
  geo.setAttribute('skinWeight', new THREE.Float32BufferAttribute(skinWeight, 4));

  const mesh = new THREE.SkinnedMesh(geo, new THREE.MeshStandardMaterial());
  mesh.name = 'TorsoMesh';
  mesh.add(skeleton.bones[0]);
  mesh.bind(skeleton);
  root.add(mesh);
  root.updateMatrixWorld(true);
  return mesh;
}

async function exportSceneGlb(root: THREE.Object3D, clips: THREE.AnimationClip[]): Promise<ArrayBuffer> {
  return new Promise<ArrayBuffer>((resolve, reject) => {
    const exporter = new GLTFExporter();
    exporter.parse(
      root,
      (res) => {
        if (res instanceof ArrayBuffer) resolve(res);
        else reject(new Error('Expected binary GLB'));
      },
      (err) => reject(err instanceof Error ? err : new Error(String(err))),
      { binary: true, animations: clips },
    );
  });
}

describe('Data-driven rig-profile registry (@asset-studio/paracritter-data)', () => {
  it('registers all 3 humanoid profiles and all 7 creature-v1 family profiles from contract JSON', () => {
    const ids = listRigProfiles().map((p) => p.id);
    expect(ids).toEqual(
      expect.arrayContaining([
        'mixamo-22',
        'mpfb-57-fps',
        'mpfb-123',
        'quad-v1',
        'avian-v1',
        'flyer-v1',
        'serpent-v1',
        'arachnid-v1',
        'tripod-v1',
        'polypod-v1',
      ]),
    );

    // Humanoid aliases preserve exact legacy behavior
    expect(normalizeBakeRigProfile('fps-56')).toBe('mpfb-57-fps');
    expect(normalizeBakeRigProfile('first-person')).toBe('mpfb-57-fps');
    expect(normalizeBakeRigProfile('mixamo-22+eyes')).toBe('mixamo-22');
    expect(normalizeBakeRigProfile(undefined)).toBe('mpfb-123');
    expect(isCreatureRigProfile('mixamo-22')).toBe(false);
    expect(isCreatureRigProfile('mpfb-57-fps')).toBe(false);

    // Creature umbrella alias & explicit family IDs
    expect(isCreatureRigProfile('creature-v1')).toBe(true);
    expect(isCreatureRigProfile('quad-v1')).toBe(true);
    expect(isCreatureRigProfile('avian-v1')).toBe(true);
    expect(normalizeBakeRigProfile('quad-v1')).toBe('quad-v1');
    expect(normalizeBakeRigProfile('serpent-v1')).toBe('serpent-v1');

    // Umbrella `creature-v1` auto-infers specific family from present bone names
    expect(resolveCreatureProfileForBones('creature-v1', ['root', 'body_01', 'body_02', 'head']).id).toBe('serpent-v1');
    expect(resolveCreatureProfileForBones('creature-v1', ['root', 'pelvis', 'hind_thigh_l', 'hind_shin_l', 'hind_thigh_c']).id).toBe('tripod-v1');
    expect(resolveCreatureProfileForBones('creature-v1', ['root', 'pelvis', 'hind_thigh_l', 'hind_shin_l']).id).toBe('avian-v1');
    expect(resolveCreatureProfileForBones('creature-v1', ['root', 'pelvis', 'front_upperarm_l', 'hind_thigh_l']).id).toBe('quad-v1');
  });

  it('resolves contract runtimeIk chains and poleDirection across all 4 quadruped foot styles', () => {
    const quad = resolveRigProfile('quad-v1');
    const fl = quad.ikLegs.find((l) => l.id === 'fl')!;
    const hl = quad.ikLegs.find((l) => l.id === 'hl')!;

    const digFore = resolveLegRuntimeIk(fl, 'digitigrade')!;
    const digHind = resolveLegRuntimeIk(hl, 'digitigrade')!;
    expect(digFore.chain).toEqual(['front_forearm_l', 'front_metacarpus_l', 'front_paw_l']);
    expect(digFore.bendJoint).toBe('carpus');
    expect(digFore.poleDirection).toEqual([0, 0, 1]); // carpus bends forward
    expect(digHind.chain).toEqual(['hind_shin_l', 'hind_metatarsus_l', 'hind_paw_l']);
    expect(digHind.bendJoint).toBe('hock');
    expect(digHind.poleDirection).toEqual([0, 0, -1]); // hock bends backward

    const ungPresent = new Set(['front_hoof_l', 'hind_hoof_l', 'front_paw_l', 'hind_paw_l']);
    const ungFore = resolveLegRuntimeIk(fl, 'unguligrade', ungPresent)!;
    const ungHind = resolveLegRuntimeIk(hl, 'unguligrade', ungPresent)!;
    expect(ungFore.chain).toEqual(['front_forearm_l', 'front_metacarpus_l', 'front_paw_l']);
    expect(ungFore.groundContactBone).toBe('front_hoof_l');
    expect(ungHind.chain).toEqual(['hind_shin_l', 'hind_metatarsus_l', 'hind_paw_l']);
    expect(ungHind.groundContactBone).toBe('hind_hoof_l');

    const plantHind = resolveLegRuntimeIk(hl, 'plantigrade')!;
    expect(plantHind.chain).toEqual(['hind_thigh_l', 'hind_shin_l', 'hind_metatarsus_l']);
    expect(plantHind.poleDirection).toEqual([0, 0, 1]); // knee bends forward

    // Supports runtime custom profile registration without touching hardcoded switches
    const custom = { ...quad, id: 'custom-quad-test-v1', aliases: ['custom-quad-test'] };
    registerRigProfile(custom);
    expect(getRigProfile('custom-quad-test')?.id).toBe('custom-quad-test-v1');
  });
});

describe('Mesh2Motion CC0 creature retarget & audit (fox + horse)', () => {
  it.skipIf(!hasFoxWalk)(
    'retargets Mesh2Motion fox walk.glb onto quad-v1, reduces foot slide via 2-bone IK re-planting, synthesizes skins[0], and passes audit',
    async () => {
      const loaded = await loadGlbAsset(readArrayBuffer(FOX_WALK_GLB), { skipTextures: true });
      const extracted = extractSkeletonFromGlbScene(loaded.scene, loaded.skeletons, loaded.animations);
      expect(extracted).not.toBeNull();
      expect(loaded.animations.length).toBeGreaterThan(0);

      const exported = await exportCreatureClipsGlb(
        extracted!.skeleton,
        [{ clip: loaded.animations[0] }],
        { rig: 'quad-v1', fps: 30, loop: true },
      );

      const rc: CreatureRetargetResult = exported.clips[0];
      expect(rc.sourceConvention).toBe('mesh2motion/fox');
      expect(rc.targetProfileId).toBe('quad-v1');
      expect(rc.footStyle).toBe('digitigrade');
      expect(rc.replanted).toBe(true);
      expect(rc.footSlideBefore.stanceCount).toBeGreaterThan(0);
      expect(rc.footSlideAfter.slideMaxPctS).toBeLessThan(rc.footSlideBefore.slideMaxPctS);

      // Verify synthesized skins[0] + inverseBindMatrices for Rusty Engine
      const gltfDoc = parseGlbJsonChunk(exported.glb);
      const skins = gltfDoc.skins as Array<{ joints: number[]; inverseBindMatrices?: number }>;
      expect(Array.isArray(skins)).toBe(true);
      expect(skins.length).toBe(1);
      expect(skins[0].joints.length).toBe(exported.boneCount);
      expect(typeof skins[0].inverseBindMatrices).toBe('number');

      // Audit exported GLB against `quad-v1` contract + verify proof-sheet hook
      const proofCalls: CreatureProofSheetRequest[] = [];
      const audit = await auditGlbAnimation(exported.glb, {
        targetRig: 'quad-v1',
        loop: true,
        fps: 30,
        proofSheetHook: (req) => proofCalls.push(req),
      });

      expect(audit.rigKind).toBe('creature');
      expect(audit.creature?.family).toBe('quad-v1');
      expect(audit.creature?.footStyle).toBe('digitigrade');
      expect(audit.creature?.bodyScaleM).toBeGreaterThan(0.2);
      expect(Math.abs(audit.creature?.originZMidM ?? 99)).toBeLessThanOrEqual(0.005);

      const clipReport = audit.clips[0];
      expect(clipReport.creature).toBeDefined();
      expect(clipReport.creature!.slideFreeSpeedMps).toBeGreaterThan(0.1);
      expect(clipReport.creature!.footSlide.status).toBe('pass');
      expect(clipReport.creature!.stanceSweep.status).toBe('pass');
      expect(clipReport.creature!.ikBend.status).toBe('pass');
      expect(clipReport.creature!.penetration.status).toBe('pass');
      expect(clipReport.creature!.jitterPops.status).not.toBe('fail');
      expect(audit.ok).toBe(true);

      // Proof-sheet hook received side + 3/4 view plan
      expect(proofCalls.length).toBe(1);
      expect(proofCalls[0].views.map((v) => v.id)).toEqual(['side', 'threeQuarter']);
      expect(proofCalls[0].frames.length).toBeGreaterThanOrEqual(2);
    },
  );

  it.skipIf(!hasFoxWalk)(
    'resamples chains of different declared lengths (fox 2-spine/2-neck/4-tail -> 4-spine/3-neck/7-tail target)',
    async () => {
      const loaded = await loadGlbAsset(readArrayBuffer(FOX_WALK_GLB), { skipTextures: true });
      const extracted = extractSkeletonFromGlbScene(loaded.scene, loaded.skeletons, loaded.animations);
      const match = detectSourceCreatureConvention(extracted!.skeleton.bones);
      const customTarget = buildConformantTargetFromMappedSource(
        extracted!.skeleton,
        match,
        resolveRigProfile('quad-v1'),
        { chainCounts: { spine: 4, neck: 3, tail: 7 } },
      );

      const exported = await exportCreatureClipsGlb(
        extracted!.skeleton,
        [{ clip: loaded.animations[0] }],
        {
          rig: 'quad-v1',
          referenceSkeleton: customTarget.skeleton,
          fps: 30,
          loop: true,
        },
      );

      const rc = exported.clips[0];
      const byChain = new Map(rc.chainResamplings.map((r) => [r.chain, r]));
      expect(byChain.get('spine')).toEqual({ chain: 'spine', sourceCount: 2, targetCount: 4 });
      expect(byChain.get('neck')).toEqual({ chain: 'neck', sourceCount: 2, targetCount: 3 });
      expect(byChain.get('tail')).toEqual({ chain: 'tail', sourceCount: 4, targetCount: 7 });
      expect(rc.footSlideAfter.slideMaxPctS).toBeLessThan(rc.footSlideBefore.slideMaxPctS);

      // Every resampled bone receives a valid finite quaternion track
      const trackNames = new Set(rc.clip.tracks.map((t) => t.name));
      for (const boneName of ['spine_01', 'spine_02', 'spine_03', 'spine_04', 'neck_01', 'neck_02', 'neck_03', 'tail_07']) {
        expect(trackNames.has(`${boneName}.quaternion`)).toBe(true);
      }

      const audit = await auditGlbAnimation(exported.glb, { targetRig: 'quad-v1', loop: true, fps: 30 });
      expect(audit.creature?.declaredChains.spine).toBe(4);
      expect(audit.creature?.declaredChains.neck).toBe(3);
      expect(audit.creature?.declaredChains.tail).toBe(7);
      expect(audit.ok).toBe(true);
    },
  );

  it.skipIf(!hasHorseWalk)(
    'retargets Mesh2Motion horse walk.glb onto unguligrade quad-v1, reduces foot slide, and passes audit',
    async () => {
      const loaded = await loadGlbAsset(readArrayBuffer(HORSE_WALK_GLB), { skipTextures: true });
      const extracted = extractSkeletonFromGlbScene(loaded.scene, loaded.skeletons, loaded.animations);
      expect(extracted).not.toBeNull();

      const exported = await exportCreatureClipsGlb(
        extracted!.skeleton,
        [{ clip: loaded.animations[0] }],
        { rig: 'quad-v1', fps: 30, loop: true },
      );

      const rc = exported.clips[0];
      expect(rc.sourceConvention).toBe('mesh2motion/horse');
      expect(rc.targetProfileId).toBe('quad-v1');
      expect(rc.footStyle).toBe('unguligrade');
      expect(rc.replanted).toBe(true);
      expect(rc.footSlideBefore.stanceCount).toBeGreaterThan(0);
      expect(rc.footSlideAfter.slideMaxPctS).toBeLessThan(rc.footSlideBefore.slideMaxPctS);

      const audit = await auditGlbAnimation(exported.glb, {
        targetRig: 'quad-v1',
        footStyle: 'unguligrade',
        loop: true,
        fps: 30,
      });

      expect(audit.creature?.family).toBe('quad-v1');
      expect(audit.creature?.footStyle).toBe('unguligrade');
      expect(audit.clips[0].creature?.footSlide.status).toBe('pass');
      expect(audit.clips[0].creature?.stanceSweep.status).toBe('pass');
      expect(audit.clips[0].creature?.ikBend.status).toBe('pass');
      expect(audit.ok).toBe(true);
    },
  );
});

describe('Creature audit failure detection (skinned surface penetration, stretch, sweep, IK bend, jitter/pops)', () => {
  it('catches CPU-skinned belly ground penetration even when all skeleton joints stay above y = 0', async () => {
    const { root, skeleton, bonesByName } = buildSyntheticQuadV1Skeleton();
    // Place belly mesh bottom at y = 0.04m in rest; dip pelvis by 0.12m so joints stay >= 0.44m (pelvis) while belly hits -0.08m!
    attachSkinnedTorsoMesh(root, skeleton, { bellyBottomY: 0.04 });
    const pelvis = bonesByName.get('pelvis')!;
    const p0 = pelvis.position.clone();
    const times = [0, 0.5, 1.0];
    const pVals = [
      p0.x, p0.y, p0.z,
      p0.x, p0.y - 0.12, p0.z,
      p0.x, p0.y, p0.z,
    ];
    // Hold legs abducted above ground throughout the clip so ALL skeleton joints stay strictly above y = 0
    // while belly mesh vertices sag 80mm below y = 0!
    const liftTracks: THREE.KeyframeTrack[] = [
      new THREE.VectorKeyframeTrack('pelvis.position', times, pVals),
    ];
    for (const s of ['l', 'r'] as const) {
      const qLift = new THREE.Quaternion().setFromAxisAngle(
        new THREE.Vector3(0, 0, 1),
        s === 'l' ? 1.4 : -1.4,
      );
      for (const bone of [`front_upperarm_${s}`, `hind_thigh_${s}`]) {
        liftTracks.push(
          new THREE.QuaternionKeyframeTrack(`${bone}.quaternion`, times, [
            qLift.x, qLift.y, qLift.z, qLift.w,
            qLift.x, qLift.y, qLift.z, qLift.w,
            qLift.x, qLift.y, qLift.z, qLift.w,
          ]),
        );
      }
    }
    const clip = new THREE.AnimationClip('lie_belly_sag', 1.0, liftTracks);
    const glb = await exportSceneGlb(root, [clip]);

    const audit = await auditGlbAnimation(glb, { targetRig: 'quad-v1', plantsFeet: false, fps: 30 });
    const pen = audit.clips[0].creature!.penetration;
    expect(pen.vertsSampled).toBeGreaterThan(0);
    expect(pen.jointsMaxPctS).toBeLessThan(1.0);
    expect(pen.vertsMaxPctS!).toBeGreaterThan(3.0);
    expect(pen.status).toBe('fail');
    expect(audit.issues.some((i) => i.code === 'ground-penetration-surface')).toBe(true);
    expect(audit.ok).toBe(false);
  });

  it('catches extreme posed triangle stretch on SkinnedMesh bridging joints', async () => {
    const { root, skeleton, bonesByName } = buildSyntheticQuadV1Skeleton();
    attachSkinnedTorsoMesh(root, skeleton, { bellyBottomY: 0.35, bridgePelvisToChest: true });
    const chest = bonesByName.get('chest')!;
    const c0 = chest.position.clone();
    const clip = new THREE.AnimationClip('stretch_test', 1.0, [
      new THREE.VectorKeyframeTrack('chest.position', [0, 0.5, 1.0], [
        c0.x, c0.y, c0.z,
        c0.x, c0.y, c0.z + 1.2, // pulls chest 1.2m forward -> >4x triangle stretch!
        c0.x, c0.y, c0.z,
      ]),
    ]);
    const glb = await exportSceneGlb(root, [clip]);

    const audit = await auditGlbAnimation(glb, { targetRig: 'quad-v1', plantsFeet: false, fps: 30 });
    const stretch = audit.clips[0].creature!.stretch;
    expect(stretch).not.toBeNull();
    expect(stretch!.trianglesMeasured).toBeGreaterThan(0);
    expect(stretch!.stretch3Pct).toBeGreaterThan(0);
    expect(stretch!.worstStretchRatio).toBeGreaterThan(3);
    expect(stretch!.worstClusters.length).toBeGreaterThan(0);
    expect(stretch!.status).toBe('fail');
    expect(audit.issues.some((i) => i.code === 'mesh-triangle-stretch')).toBe(true);
    expect(audit.ok).toBe(false);
  });

  it.skipIf(!hasFoxWalk)('catches reversed/moonwalk stance sweep when planted feet sweep forward (+Z)', async () => {
    const loaded = await loadGlbAsset(readArrayBuffer(FOX_WALK_GLB), { skipTextures: true });
    const extracted = extractSkeletonFromGlbScene(loaded.scene, loaded.skeletons, loaded.animations);
    const ret = retargetCreatureClip(extracted!.skeleton, loaded.animations[0], {
      targetRig: 'quad-v1',
      fps: 30,
      loop: true,
    });

    // Reverse every track in time -> planted feet now sweep +Z (moonwalk)!
    const revTracks = ret.clip.tracks.map((tr) => {
      const cloned = tr.clone();
      const stride = cloned.getValueSize();
      const n = cloned.times.length;
      const newVals = new Float32Array(cloned.values.length);
      for (let i = 0; i < n; i++) {
        const src = n - 1 - i;
        for (let k = 0; k < stride; k++) {
          newVals[i * stride + k] = cloned.values[src * stride + k];
        }
      }
      cloned.values = newVals;
      return cloned;
    });
    const moonwalk = new THREE.AnimationClip('Walk_Moonwalk', ret.clip.duration, revTracks);
    const glb = await exportSceneGlb(ret.targetRoot, [moonwalk]);

    const audit = await auditGlbAnimation(glb, { targetRig: 'quad-v1', plantsFeet: true, loop: true, fps: 30 });
    expect(audit.clips[0].creature!.stanceSweep.status).toBe('fail');
    expect(audit.clips[0].creature!.stanceSweep.backwardRatio!).toBeLessThan(0.35);
    expect(audit.issues.some((i) => i.code === 'stance-sweep-backward')).toBe(true);
    expect(audit.ok).toBe(false);
  });

  it('catches inverted IK joint bend direction at peak flexion (carpus bending backward instead of forward)', async () => {
    const { root } = buildSyntheticQuadV1Skeleton();
    // Digitigrade foreleg runtimeIkChain is [front_forearm_l, front_metacarpus_l, front_paw_l]
    // with bendJoint = carpus and contract poleDirection = [0, 0, +1] (carpus apex points +Z forward).
    // Rotating front_metacarpus_l by -80 deg around +X swings front_paw_l forward (+Z), forcing the
    // carpus apex backward (-Z) — opposite the contract pole!
    const q0 = new THREE.Quaternion();
    const qInvCarpus = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), (-80 * Math.PI) / 180);
    const clip = new THREE.AnimationClip('bad_carpus_bend', 1.0, [
      new THREE.QuaternionKeyframeTrack('front_metacarpus_l.quaternion', [0, 0.5, 1.0], [
        q0.x, q0.y, q0.z, q0.w,
        qInvCarpus.x, qInvCarpus.y, qInvCarpus.z, qInvCarpus.w,
        q0.x, q0.y, q0.z, q0.w,
      ]),
    ]);
    const glb = await exportSceneGlb(root, [clip]);

    const audit = await auditGlbAnimation(glb, { targetRig: 'quad-v1', plantsFeet: false, fps: 30 });
    const flBend = audit.clips[0].creature!.ikBend.legs.find((l) => l.legId === 'fl')!;
    expect(flBend.peakBendDeg).toBeGreaterThan(40);
    expect(flBend.poleDot!).toBeLessThan(-0.15);
    expect(flBend.status).toBe('fail');
    expect(audit.issues.some((i) => i.code === 'ik-bend-inverted')).toBe(true);
    expect(audit.ok).toBe(false);
  });

  it('catches high-frequency joint jitter and single-frame angular pops', async () => {
    const { root } = buildSyntheticQuadV1Skeleton();
    const n = 31;
    const times: number[] = [];
    const qVals: number[] = [];
    const q = new THREE.Quaternion();
    for (let i = 0; i < n; i++) {
      times.push(i / 30);
      // Violent alternating ±55° reversal every frame on neck_01 -> both reversal jitter & huge angular pop!
      const ang = i >= 10 && i <= 18 ? (i % 2 === 0 ? 0.95 : -0.95) : 0;
      q.setFromAxisAngle(new THREE.Vector3(0, 1, 0), ang);
      qVals.push(q.x, q.y, q.z, q.w);
    }
    const clip = new THREE.AnimationClip('jitter_pop_test', 1.0, [
      new THREE.QuaternionKeyframeTrack('neck_01.quaternion', times, qVals),
    ]);
    const glb = await exportSceneGlb(root, [clip]);

    const audit = await auditGlbAnimation(glb, { targetRig: 'quad-v1', plantsFeet: false, fps: 30 });
    const jp = audit.clips[0].creature!.jitterPops;
    expect(jp.status).toBe('fail');
    expect(audit.issues.some((i) => i.code === 'joint-jitter' || i.code === 'angular-pop')).toBe(true);
    expect(audit.ok).toBe(false);
  });
});

describe('Review regression guards (R11906-1..R11906-14)', () => {
  it('R11906-1: retains required anatomy & animation when retargeting serpent-v1 and flyer-v1 without a reference GLB', async () => {
    // 6-bone contract-shaped serpent: root, body_01..body_04, head + body_01 position & wave tracks
    const sRoot = new THREE.Group();
    const sBones: THREE.Bone[] = [];
    const sAdd = (name: string, parent: THREE.Object3D, x: number, y: number, z: number) => {
      const b = new THREE.Bone();
      b.name = name;
      b.position.set(x, y, z);
      parent.add(b);
      sBones.push(b);
      return b;
    };
    const rootB = sAdd('root', sRoot, 0, 0, 0);
    const b1 = sAdd('body_01', rootB, 0, 0.05, 0.3);
    const b2 = sAdd('body_02', b1, 0, 0, -0.3);
    const b3 = sAdd('body_03', b2, 0, 0, -0.3);
    const b4 = sAdd('body_04', b3, 0, 0, -0.3);
    sAdd('head', b1, 0, 0.02, 0.2);
    sRoot.updateMatrixWorld(true);
    const sSkel = new THREE.Skeleton(sBones);
    sSkel.calculateInverses();

    const q0 = new THREE.Quaternion();
    const qYaw = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), 0.35);
    const serpentClip = new THREE.AnimationClip('slither', 1.0, [
      new THREE.VectorKeyframeTrack('body_01.position', [0, 0.5, 1.0], [0, 0.05, 0.3, 0.06, 0.05, 0.3, 0, 0.05, 0.3]),
      new THREE.QuaternionKeyframeTrack('body_02.quaternion', [0, 0.5, 1.0], [
        q0.x, q0.y, q0.z, q0.w,
        qYaw.x, qYaw.y, qYaw.z, qYaw.w,
        q0.x, q0.y, q0.z, q0.w,
      ]),
    ]);

    const sExp = await exportCreatureClipsGlb(sSkel, [{ clip: serpentClip }], { rig: 'serpent-v1', fps: 30 });
    const sTargetNames = new Set(sExp.clips[0].targetSkeleton.bones.map((b) => b.name));
    for (const req of ['root', 'body_01', 'body_02', 'body_03', 'body_04', 'head']) {
      expect(sTargetNames.has(req)).toBe(true);
    }
    expect(sExp.clips[0].clip.tracks.some((t) => t.name === 'body_01.position')).toBe(true);
    expect(sExp.clips[0].clip.tracks.some((t) => t.name === 'body_02.quaternion')).toBe(true);
    const sAud = await auditGlbAnimation(sExp.glb, { targetRig: 'serpent-v1', fps: 30 });
    expect(sAud.creature?.family).toBe('serpent-v1');
    expect(sAud.joints.missingJoints).toEqual([]);
    expect(sAud.ok).toBe(true);

    // Reference-free flyer-v1 with required wing bones
    const fRoot = new THREE.Group();
    const fBones: THREE.Bone[] = [];
    const fAdd = (name: string, parent: THREE.Object3D, x: number, y: number, z: number) => {
      const b = new THREE.Bone();
      b.name = name;
      b.position.set(x, y, z);
      parent.add(b);
      fBones.push(b);
      return b;
    };
    const fRootB = fAdd('root', fRoot, 0, 0, 0);
    const fPelvis = fAdd('pelvis', fRootB, 0, 0.6, -0.15);
    const fChest = fAdd('chest', fPelvis, 0, 0.05, 0.25);
    const fNeck = fAdd('neck_01', fChest, 0, 0.08, 0.12);
    fAdd('head', fNeck, 0, 0.04, 0.1);
    for (const side of ['l', 'r'] as const) {
      const sx = side === 'l' ? 1 : -1;
      const wu = fAdd(`wing_upper_${side}`, fChest, sx * 0.12, 0.02, 0);
      const wf = fAdd(`wing_fore_${side}`, wu, sx * 0.28, 0, -0.02);
      const wh = fAdd(`wing_hand_${side}`, wf, sx * 0.28, 0, -0.03);
      fAdd(`wing_tip_${side}`, wh, sx * 0.24, 0, -0.02);
    }
    fRoot.updateMatrixWorld(true);
    const fSkel = new THREE.Skeleton(fBones);
    fSkel.calculateInverses();

    const qFlap = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), 0.5);
    const flyerClip = new THREE.AnimationClip('flap', 1.0, [
      new THREE.QuaternionKeyframeTrack('wing_upper_l.quaternion', [0, 0.5, 1.0], [
        q0.x, q0.y, q0.z, q0.w,
        qFlap.x, qFlap.y, qFlap.z, qFlap.w,
        q0.x, q0.y, q0.z, q0.w,
      ]),
    ]);

    const fExp = await exportCreatureClipsGlb(fSkel, [{ clip: flyerClip }], { rig: 'flyer-v1', fps: 30 });
    const fTargetNames = new Set(fExp.clips[0].targetSkeleton.bones.map((b) => b.name));
    for (const req of ['wing_upper_l', 'wing_fore_l', 'wing_hand_l', 'wing_upper_r', 'wing_fore_r', 'wing_hand_r']) {
      expect(fTargetNames.has(req)).toBe(true);
    }
    expect(fExp.clips[0].clip.tracks.some((t) => t.name === 'wing_upper_l.quaternion')).toBe(true);
    const fAud = await auditGlbAnimation(fExp.glb, { targetRig: 'flyer-v1', fps: 30 });
    expect(fAud.creature?.family).toBe('flyer-v1');
    expect(fAud.joints.missingJoints).toEqual([]);
    expect(fAud.ok).toBe(true);
  });

  it('R11906-2: preserves continuous displacement and speed on a translating Walk without final-frame rewind', () => {
    const { skeleton, bonesByName } = buildSyntheticQuadV1Skeleton();
    const p0 = bonesByName.get('pelvis')!.position.clone();
    const walkClip = new THREE.AnimationClip('Walk', 1.0, [
      new THREE.VectorKeyframeTrack('pelvis.position', [0, 1.0], [
        p0.x, p0.y, p0.z,
        p0.x, p0.y, p0.z + 1.0,
      ]),
    ]);

    const res = retargetCreatureClip(skeleton, walkClip, {
      targetRig: 'quad-v1',
      sourceConvention: 'creature-v1',
      fps: 30,
      replantFeet: false,
    });
    const posTrack = res.clip.tracks.find((t) => t.name === 'pelvis.position') as THREE.VectorKeyframeTrack;
    expect(posTrack).toBeDefined();
    const n = posTrack.times.length;
    const zStart = posTrack.values[2];
    const zPrev = posTrack.values[(n - 2) * 3 + 2];
    const zEnd = posTrack.values[(n - 1) * 3 + 2];

    // Monotonically advances to +1.0 m without rewinding on the final sample (both replantFeet: false and true)
    expect(zEnd).toBeGreaterThan(zPrev);
    expect(zEnd - zStart).toBeCloseTo(1.0, 2);
    expect(res.footSlideBefore.slideFreeSpeedMps).toBeCloseTo(1.0, 1);
    expect(res.footSlideAfter.slideFreeSpeedMps).toBeCloseTo(1.0, 1);

    const resReplanted = retargetCreatureClip(skeleton, walkClip, {
      targetRig: 'quad-v1',
      sourceConvention: 'creature-v1',
      fps: 30,
      replantFeet: true,
    });
    const posTrack2 = resReplanted.clip.tracks.find((t) => t.name === 'pelvis.position') as THREE.VectorKeyframeTrack;
    const n2 = posTrack2.times.length;
    expect(posTrack2.values[(n2 - 1) * 3 + 2]).toBeGreaterThan(posTrack2.values[(n2 - 2) * 3 + 2]);
    expect(posTrack2.values[(n2 - 1) * 3 + 2] - posTrack2.values[2]).toBeCloseTo(1.0, 2);
    expect(resReplanted.footSlideAfter.slideFreeSpeedMps).toBeCloseTo(1.0, 1);
  });

  it('R11906-3: keeps scale-normalized penetration severity invariant on small creatures (1.0x vs 0.1x scale)', async () => {
    const buildScaledDipGlb = async (scale: number): Promise<ArrayBuffer> => {
      const { root, bonesByName } = buildSyntheticQuadV1Skeleton();
      // Scale every bone's rest offset uniformly by `scale` (0.1x gives S ~ 0.066 m << 0.15 m!)
      root.traverse((o) => {
        if ((o as THREE.Bone).isBone) o.position.multiplyScalar(scale);
      });
      root.updateMatrixWorld(true);
      const pelvis = bonesByName.get('pelvis')!;
      const p0 = pelvis.position.clone();
      const dip = 0.04 * scale; // ~6% S penetration at BOTH 1.0x and 0.1x!
      const clip = new THREE.AnimationClip('dip', 0.5, [
        new THREE.VectorKeyframeTrack('pelvis.position', [0, 0.25, 0.5], [
          p0.x, p0.y, p0.z,
          p0.x, p0.y - dip, p0.z,
          p0.x, p0.y, p0.z,
        ]),
      ]);
      return exportSceneGlb(root, [clip]);
    };

    const glb1x = await buildScaledDipGlb(1.0);
    const glb01x = await buildScaledDipGlb(0.1);
    const aud1x = await auditGlbAnimation(glb1x, { targetRig: 'quad-v1', plantsFeet: false, fps: 30 });
    const aud01x = await auditGlbAnimation(glb01x, { targetRig: 'quad-v1', plantsFeet: false, fps: 30 });

    expect(aud01x.creature!.bodyScaleM).toBeLessThan(0.1);
    expect(aud01x.creature!.bodyScaleM).toBeCloseTo(aud1x.creature!.bodyScaleM * 0.1, 3);
    expect(aud01x.clips[0].creature!.penetration.jointsMaxPctS).toBeCloseTo(
      aud1x.clips[0].creature!.penetration.jointsMaxPctS,
      1,
    );
    expect(aud1x.clips[0].creature!.penetration.status).toBe('fail');
    expect(aud01x.clips[0].creature!.penetration.status).toBe('fail');
  });

  it('R11906-4: resolves exact contract radial runtimeIk chains, poles, and full pair countRange for arachnid-v1 & polypod-v1', async () => {
    const arachnid = resolveRigProfile('arachnid-v1');
    // Expands full countRange [3, 6] => 12 legs (pairs 01..06 L/R), not just defaultCount 4
    expect(arachnid.ikLegs.length).toBe(12);
    const aLeg01 = arachnid.ikLegs.find((l) => l.id === 'leg_01_l')!;
    const aLeg06 = arachnid.ikLegs.find((l) => l.id === 'leg_06_r')!;
    const aIk01 = resolveLegRuntimeIk(aLeg01, 'digitigrade')!;
    const aIk06 = resolveLegRuntimeIk(aLeg06, 'digitigrade')!;
    expect(aIk01.chain).toEqual(['leg_01_femur_l', 'leg_01_tibia_l', 'leg_01_tarsus_l']);
    expect(aIk01.poleDirection).toEqual([0, 1, 0]);
    expect(aIk06.chain).toEqual(['leg_06_femur_r', 'leg_06_tibia_r', 'leg_06_tarsus_r']);
    expect(aIk06.poleDirection).toEqual([0, 1, 0]);

    const polypod = resolveRigProfile('polypod-v1');
    // Expands full countRange [2, 4] => 8 legs (pairs 01..04 L/R), using contract pole [0, 0, 1]
    expect(polypod.ikLegs.length).toBe(8);
    const pLeg04 = polypod.ikLegs.find((l) => l.id === 'leg_04_l')!;
    const pIk04 = resolveLegRuntimeIk(pLeg04, 'digitigrade')!;
    expect(pIk04.chain).toEqual(['leg_04_thigh_l', 'leg_04_shin_l', 'leg_04_paw_l']);
    expect(pIk04.poleDirection).toEqual([0, 0, 1]);

    // End-to-end 5-pair arachnid (exceeds defaultCount 4, uses only required coxa/femur/tibia/tarsus segments)
    const aRoot = new THREE.Group();
    const aBones: THREE.Bone[] = [];
    const aAdd = (name: string, parent: THREE.Object3D, x: number, y: number, z: number) => {
      const b = new THREE.Bone();
      b.name = name;
      b.position.set(x, y, z);
      parent.add(b);
      aBones.push(b);
      return b;
    };
    const rB = aAdd('root', aRoot, 0, 0, 0);
    const pel = aAdd('pelvis', rB, 0, 0.2, 0);
    aAdd('head', pel, 0, 0.01, 0.14);
    aAdd('abdomen_01', pel, 0, 0.02, -0.18);
    for (let p = 1; p <= 5; p++) {
      const pp = String(p).padStart(2, '0');
      const zOff = (3 - p) * 0.08;
      for (const side of ['l', 'r'] as const) {
        const sx = side === 'l' ? 1 : -1;
        const coxa = aAdd(`leg_${pp}_coxa_${side}`, pel, sx * 0.08, 0, zOff);
        const femur = aAdd(`leg_${pp}_femur_${side}`, coxa, sx * 0.12, 0.08, 0);
        const tibia = aAdd(`leg_${pp}_tibia_${side}`, femur, sx * 0.16, 0.04, 0);
        const tarsus = aAdd(`leg_${pp}_tarsus_${side}`, tibia, sx * 0.12, -0.22, 0);
        aAdd(`leg_${pp}_tip_${side}`, tarsus, sx * 0.04, -0.1, 0);
      }
    }
    aRoot.updateMatrixWorld(true);
    const aSkel = new THREE.Skeleton(aBones);
    aSkel.calculateInverses();
    const q0 = new THREE.Quaternion();
    const qStep = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), 0.25);
    const aClip = new THREE.AnimationClip('idle', 0.5, [
      new THREE.QuaternionKeyframeTrack('leg_05_femur_l.quaternion', [0, 0.25, 0.5], [
        q0.x, q0.y, q0.z, q0.w,
        qStep.x, qStep.y, qStep.z, qStep.w,
        q0.x, q0.y, q0.z, q0.w,
      ]),
    ]);
    const aExp = await exportCreatureClipsGlb(aSkel, [{ clip: aClip }], { rig: 'arachnid-v1', fps: 30 });
    const aAud = await auditGlbAnimation(aExp.glb, { targetRig: 'arachnid-v1', fps: 30 });
    expect(aAud.creature?.family).toBe('arachnid-v1');
    expect(aAud.creature?.resolvedIkLegs.length).toBe(10); // all 5 pairs L/R resolved, including pair 05!
    expect(aAud.creature?.resolvedIkLegs.some((l) => l.legId === 'leg_05_l' && l.chain[0] === 'leg_05_femur_l')).toBe(true);
  });

  it('R11906-5: preserves imported GLB inverseBindMatrices when node defaults are already posed below rest', async () => {
    const { root, skeleton, bonesByName } = buildSyntheticQuadV1Skeleton();
    // Bind torso mesh in standing pose (belly bottom at y = +0.04m)
    attachSkinnedTorsoMesh(root, skeleton, { bellyBottomY: 0.04 });

    // Now lower pelvis by 0.15m in the EXPORTED NODE DEFAULTS AND in a held pose (belly moves to -0.11m = -110mm),
    // while keeping all leg joints abducted strictly above y = 0!
    const pelvis = bonesByName.get('pelvis')!;
    pelvis.position.y -= 0.15;
    for (const s of ['l', 'r'] as const) {
      const qLift = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), s === 'l' ? 1.4 : -1.4);
      bonesByName.get(`front_upperarm_${s}`)!.quaternion.copy(qLift);
      bonesByName.get(`hind_thigh_${s}`)!.quaternion.copy(qLift);
    }
    root.updateMatrixWorld(true);

    const pHeld = pelvis.position.clone();
    const heldClip = new THREE.AnimationClip('held_low_belly', 0.5, [
      new THREE.VectorKeyframeTrack('pelvis.position', [0, 0.5], [
        pHeld.x, pHeld.y, pHeld.z,
        pHeld.x, pHeld.y, pHeld.z,
      ]),
    ]);
    const glb = await exportSceneGlb(root, [heldClip]);

    // Cross-check against Three.js SkinnedMesh.getVertexPosition on the reloaded GLB
    const reloaded = await loadGlbAsset(glb, { skipTextures: true });
    reloaded.scene.updateMatrixWorld(true);
    const sm = reloaded.skinnedMeshes[0];
    const tmpV = new THREE.Vector3();
    let threeMinY = Infinity;
    for (let i = 0; i < sm.geometry.attributes.position.count; i++) {
      sm.getVertexPosition(i, tmpV).applyMatrix4(sm.matrixWorld);
      if (tmpV.y < threeMinY) threeMinY = tmpV.y;
    }
    expect(threeMinY).toBeCloseTo(-0.11, 2);

    // Audit must match Three.js's rendered skinned surface (~110 mm penetration), NOT zero it out!
    const audit = await auditGlbAnimation(glb, { targetRig: 'quad-v1', plantsFeet: false, fps: 30 });
    const pen = audit.clips[0].creature!.penetration;
    expect(pen.jointsMaxMm).toBe(0);
    expect(pen.vertsMaxMm!).toBeGreaterThan(100);
    expect(pen.vertsMaxMm!).toBeCloseTo(-threeMinY * 1000, 0);
    expect(pen.status).toBe('fail');
    expect(audit.issues.some((i) => i.code === 'ground-penetration-surface')).toBe(true);
    expect(audit.ok).toBe(false);
  });

  it('R11906-6: decodes normalized Uint8 skinWeight attributes via Three.js accessors (no 255x blowup)', async () => {
    const { root, skeleton, bonesByName } = buildSyntheticQuadV1Skeleton();
    const smOrig = attachSkinnedTorsoMesh(root, skeleton, { bellyBottomY: 0.04 });
    // Re-encode skinWeight as normalized UNSIGNED_BYTE ([255, 0, 0, 0] = weight 1.0)
    const oldSw = smOrig.geometry.attributes.skinWeight as THREE.BufferAttribute;
    const u8 = new Uint8Array(oldSw.count * 4);
    for (let i = 0; i < oldSw.count * 4; i++) {
      u8[i] = Math.round(oldSw.array[i] * 255);
    }
    smOrig.geometry.setAttribute('skinWeight', new THREE.Uint8BufferAttribute(u8, 4, true));

    // Pose belly -150mm below standing bind -> belly sits at -110mm while joints stay above y = 0
    const pelvis = bonesByName.get('pelvis')!;
    pelvis.position.y -= 0.15;
    for (const s of ['l', 'r'] as const) {
      const qLift = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), s === 'l' ? 1.4 : -1.4);
      bonesByName.get(`front_upperarm_${s}`)!.quaternion.copy(qLift);
      bonesByName.get(`hind_thigh_${s}`)!.quaternion.copy(qLift);
    }
    root.updateMatrixWorld(true);

    const pHeld = pelvis.position.clone();
    const heldClip = new THREE.AnimationClip('held_u8_weights', 0.5, [
      new THREE.VectorKeyframeTrack('pelvis.position', [0, 0.5], [
        pHeld.x, pHeld.y, pHeld.z,
        pHeld.x, pHeld.y, pHeld.z,
      ]),
    ]);
    const glb = await exportSceneGlb(root, [heldClip]);

    // Verify loaded GLB actually uses normalized Uint8 weights and evaluates to -110mm in Three.js
    const reloaded = await loadGlbAsset(glb, { skipTextures: true });
    reloaded.scene.updateMatrixWorld(true);
    const sm = reloaded.skinnedMeshes[0];
    const swLoaded = sm.geometry.attributes.skinWeight as THREE.BufferAttribute;
    expect(swLoaded.normalized).toBe(true);
    expect(swLoaded.array).toBeInstanceOf(Uint8Array);

    const audit = await auditGlbAnimation(glb, { targetRig: 'quad-v1', plantsFeet: false, fps: 30 });
    const pen = audit.clips[0].creature!.penetration;
    const stretch = audit.clips[0].creature!.stretch!;
    expect(pen.vertsMaxMm!).toBeGreaterThan(100);
    expect(pen.vertsMaxMm!).toBeLessThan(120); // ~110mm, NOT 28,050mm (255 * 110)!
    expect(stretch.worstStretchRatio).toBeLessThan(1.05); // rigid translation, NOT 255x stretch!
  });

  it('R11906-7: preserves arachnid tarsus world orientation during IK replanting when optional patella & metatarsus separate IK bones', () => {
    const aRoot = new THREE.Group();
    const aBones: THREE.Bone[] = [];
    const aAdd = (name: string, parent: THREE.Object3D, x: number, y: number, z: number, rotZ = 0) => {
      const b = new THREE.Bone();
      b.name = name;
      b.position.set(x, y, z);
      if (rotZ !== 0) b.quaternion.setFromAxisAngle(new THREE.Vector3(0, 0, 1), rotZ);
      parent.add(b);
      aBones.push(b);
      return b;
    };
    const rB = aAdd('root', aRoot, 0, 0, 0);
    const pel = aAdd('pelvis', rB, 0, 0.28, 0);
    aAdd('head', pel, 0, 0.01, 0.14);
    aAdd('abdomen_01', pel, 0, 0.02, -0.18);
    // Include ALL optional arachnid joints (`trochanter`, `patella`, `metatarsus`) with non-identity local rotations!
    for (let p = 1; p <= 4; p++) {
      const pp = String(p).padStart(2, '0');
      const zOff = (2.5 - p) * 0.09;
      for (const side of ['l', 'r'] as const) {
        const sx = side === 'l' ? 1 : -1;
        const coxa = aAdd(`leg_${pp}_coxa_${side}`, pel, sx * 0.08, 0, zOff);
        const troch = aAdd(`leg_${pp}_trochanter_${side}`, coxa, sx * 0.04, 0.01, 0, sx * 0.15);
        const femur = aAdd(`leg_${pp}_femur_${side}`, troch, sx * 0.14, 0.1, 0, sx * -0.35);
        const pat = aAdd(`leg_${pp}_patella_${side}`, femur, sx * 0.06, 0.02, 0, sx * -0.5);
        const tibia = aAdd(`leg_${pp}_tibia_${side}`, pat, sx * 0.14, -0.12, 0, sx * -0.4);
        const meta = aAdd(`leg_${pp}_metatarsus_${side}`, tibia, sx * 0.08, -0.12, 0, sx * 0.35);
        const tarsus = aAdd(`leg_${pp}_tarsus_${side}`, meta, sx * 0.04, -0.11, 0, sx * 0.25);
        aAdd(`leg_${pp}_tip_${side}`, tarsus, sx * 0.02, -0.06, 0);
      }
    }
    aRoot.updateMatrixWorld(true);
    const aSkel = new THREE.Skeleton(aBones);
    aSkel.calculateInverses();

    // Small translating stride with fixed source joint rotations so IK actively replants stance legs
    const walkClip = new THREE.AnimationClip('Walk', 0.5, [
      new THREE.VectorKeyframeTrack('pelvis.position', [0, 0.5], [0, 0.28, 0, 0, 0.28, 0.12]),
    ]);
    const res = retargetCreatureClip(aSkel, walkClip, {
      targetRig: 'arachnid-v1',
      sourceConvention: 'creature-v1',
      fps: 30,
      replantFeet: true,
    });
    expect(res.replanted).toBe(true);

    // Measure stance tarsus world orientation vs target rest world orientation (must stay level, << 5 deg, NOT ~53 deg!)
    const tarsus = res.targetSkeleton.bones.find((b) => b.name === 'leg_01_tarsus_l')!;
    res.targetRoot.updateMatrixWorld(true);
    const restWorldQ = new THREE.Quaternion();
    tarsus.getWorldQuaternion(restWorldQ);

    const mixer = new THREE.AnimationMixer(res.targetRoot);
    const action = mixer.clipAction(res.clip);
    action.play();
    let maxTarsusTiltDeg = 0;
    const curQ = new THREE.Quaternion();
    for (let f = 0; f <= 15; f++) {
      mixer.setTime((f / 15) * res.clip.duration * 0.999);
      res.targetRoot.updateMatrixWorld(true);
      tarsus.getWorldQuaternion(curQ);
      const angDeg = 2 * Math.acos(Math.min(1, Math.abs(restWorldQ.dot(curQ)))) * (180 / Math.PI);
      if (angDeg > maxTarsusTiltDeg) maxTarsusTiltDeg = angDeg;
    }
    expect(maxTarsusTiltDeg).toBeLessThan(2.0);
  });

  it('R11906-8: passes auditGlbAnimation on exported continuous translating Walk while still catching vertical drops and rewinds', async () => {
    const { root, skeleton, bonesByName } = buildSyntheticQuadV1Skeleton();
    const p0 = bonesByName.get('pelvis')!.position.clone();
    const walkClip = new THREE.AnimationClip('Walk', 1.0, [
      new THREE.VectorKeyframeTrack('pelvis.position', [0, 1.0], [
        p0.x, p0.y, p0.z,
        p0.x, p0.y, p0.z + 1.0,
      ]),
    ]);

    const exp = await exportCreatureClipsGlb(skeleton, [{ clip: walkClip }], {
      rig: 'quad-v1',
      sourceConvention: 'creature-v1',
      fps: 30,
      replantFeet: false,
      plantsFeet: false,
    });
    const audit = await auditGlbAnimation(exp.glb, {
      targetRig: 'quad-v1',
      plantsFeet: false,
      fps: 30,
    });
    expect(audit.clips[0].hipsHorizontalDriftM!).toBeCloseTo(1.0, 2);
    expect(audit.clips[0].creature!.slideFreeSpeedMps).toBeCloseTo(1.0, 1);
    expect(audit.clips[0].loopChecked).toBe(true);
    expect(audit.clips[0].loopHipsJumpCm!).toBeLessThan(1.0);
    expect(audit.issues.some((i) => i.code === 'loop-hips-jump')).toBe(false);
    expect(audit.ok).toBe(true);

    // Negative check 1: translating walk with a sudden vertical drop at the end must still fail `loop-hips-jump`
    const dropClip = new THREE.AnimationClip('Walk', 1.0, [
      new THREE.VectorKeyframeTrack('pelvis.position', [0, 0.9, 1.0], [
        p0.x, p0.y, p0.z,
        p0.x, p0.y, p0.z + 0.9,
        p0.x, p0.y - 0.12, p0.z + 1.0,
      ]),
    ]);
    const dropGlb = await exportSceneGlb(root, [dropClip]);
    const dropAudit = await auditGlbAnimation(dropGlb, { targetRig: 'quad-v1', plantsFeet: false, fps: 30 });
    expect(dropAudit.issues.some((i) => i.code === 'loop-hips-jump')).toBe(true);
    expect(dropAudit.ok).toBe(false);

    // Negative check 2: translating walk that rewinds backward on the final frame must still fail `loop-hips-jump`
    const rewindClip = new THREE.AnimationClip('Walk', 1.0, [
      new THREE.VectorKeyframeTrack('pelvis.position', [0, 29 / 30, 1.0], [
        p0.x, p0.y, p0.z,
        p0.x, p0.y, p0.z + 29 / 30,
        p0.x, p0.y, p0.z + 0.4,
      ]),
    ]);
    const rewindGlb = await exportSceneGlb(root, [rewindClip]);
    const rewindAudit = await auditGlbAnimation(rewindGlb, { targetRig: 'quad-v1', plantsFeet: false, fps: 30 });
    expect(rewindAudit.issues.some((i) => i.code === 'loop-hips-jump')).toBe(true);
    expect(rewindAudit.ok).toBe(false);
  });

  it('R11906-9: classifies continuous short strides (0.04m, 0.06m, 0.08m over 0.4s) consistently across retarget, speed, and audit without a cutoff gap', async () => {
    const { root, skeleton, bonesByName } = buildSyntheticQuadV1Skeleton();
    const p0 = bonesByName.get('pelvis')!.position.clone();

    for (const distM of [0.04, 0.06, 0.08]) {
      const dur = 0.4;
      const expectedSpeed = distM / dur;
      const walkClip = new THREE.AnimationClip('Walk', dur, [
        new THREE.VectorKeyframeTrack('pelvis.position', [0, dur], [
          p0.x, p0.y, p0.z,
          p0.x, p0.y, p0.z + distM,
        ]),
      ]);
      const exp = await exportCreatureClipsGlb(skeleton, [{ clip: walkClip }], {
        rig: 'quad-v1',
        sourceConvention: 'creature-v1',
        fps: 30,
        replantFeet: false,
        plantsFeet: false,
      });
      const audit = await auditGlbAnimation(exp.glb, {
        targetRig: 'quad-v1',
        plantsFeet: false,
        fps: 30,
      });
      expect(audit.clips[0].hipsHorizontalDriftM!).toBeCloseTo(distM, 3);
      expect(audit.clips[0].creature!.isInPlace).toBe(false);
      expect(audit.clips[0].creature!.slideFreeSpeedMps).toBeCloseTo(expectedSpeed, 2);
      expect(audit.clips[0].loopHipsJumpCm!).toBeLessThan(0.5);
      expect(audit.issues.some((i) => i.code === 'loop-hips-jump')).toBe(false);
      expect(audit.ok).toBe(true);
    }

    // Negative check: a single-frame 0.06 m teleport at the end of an in-place walk must NOT be
    // misclassified as continuous locomotion — it must still fail `loop-hips-jump`!
    const teleportClip = new THREE.AnimationClip('Walk', 0.4, [
      new THREE.VectorKeyframeTrack('pelvis.position', [0, 11 / 30, 0.4], [
        p0.x, p0.y, p0.z,
        p0.x, p0.y, p0.z,
        p0.x, p0.y, p0.z + 0.06,
      ]),
    ]);
    const teleGlb = await exportSceneGlb(root, [teleportClip]);
    const teleAudit = await auditGlbAnimation(teleGlb, { targetRig: 'quad-v1', plantsFeet: false, fps: 30 });
    expect(teleAudit.issues.some((i) => i.code === 'loop-hips-jump')).toBe(true);
    expect(teleAudit.ok).toBe(false);
  });

  it('R11906-10: legless serpent uses one canonical body scale across loop closure, retarget speed, and audit', async () => {
    // 6-bone serpent-v1 rig (root, body_01..body_04, head): target rig extent produces S = 0.56 m
    // (0.025 * 0.56 = 14 mm < 15 mm < 0.025 * 0.80 = 20 mm), with primary root height y = 0.05 m.
    const rootGroup = new THREE.Group();
    const bones: THREE.Bone[] = [];
    const addBone = (name: string, parent: THREE.Object3D, x: number, y: number, z: number) => {
      const b = new THREE.Bone();
      b.name = name;
      b.position.set(x, y, z);
      parent.add(b);
      bones.push(b);
      return b;
    };
    const bRoot = addBone('root', rootGroup, 0, 0, 0);
    const b1 = addBone('body_01', bRoot, 0, 0.05, 0.25);
    const b2 = addBone('body_02', b1, 0, 0, -0.25);
    const b3 = addBone('body_03', b2, 0, 0, -0.25);
    addBone('body_04', b3, 0, 0, -0.25);
    addBone('head', b1, 0, 0.02, 0.15);

    rootGroup.updateMatrixWorld(true);
    const skeleton = new THREE.Skeleton(bones);
    skeleton.calculateInverses();
    const serpentProfile = getRigProfile('serpent-v1');

    // 15 mm translation over 0.4 s: above 0.025 * 0.56 (14 mm) and below 0.025 * 0.80 (20 mm)
    const distM = 0.015;
    const dur = 0.4;
    const p0 = b1.position.clone();
    const slitherClip = new THREE.AnimationClip('Walk', dur, [
      new THREE.VectorKeyframeTrack('body_01.position', [0, dur], [
        p0.x, p0.y, p0.z,
        p0.x, p0.y, p0.z + distM,
      ]),
    ]);

    const retarget = retargetCreatureClip(skeleton, slitherClip, {
      targetRig: 'serpent-v1',
      sourceConvention: 'creature-v1',
      fps: 30,
      plantsFeet: false,
      replantFeet: false,
    });
    const exp = await exportCreatureClipsGlb(skeleton, [{ clip: slitherClip }], {
      rig: 'serpent-v1',
      sourceConvention: 'creature-v1',
      fps: 30,
      plantsFeet: false,
      replantFeet: false,
    });
    const audit = await auditGlbAnimation(exp.glb, {
      targetRig: 'serpent-v1',
      plantsFeet: false,
      fps: 30,
    });

    const targetScaleS = measureCreatureBodyScaleM(serpentProfile, retarget.targetSkeleton.bones);
    expect(targetScaleS).toBeCloseTo(0.56, 2);

    // Audit, retarget loop closure, and retarget speed report all agree on S, travel, and speed!
    expect(audit.creature!.bodyScaleM).toBeCloseTo(targetScaleS, 4);
    expect(audit.clips[0].hipsHorizontalDriftM!).toBeCloseTo(distM, 3);
    expect(audit.clips[0].creature!.isInPlace).toBe(false);
    expect(retarget.footSlideBefore.slideFreeSpeedMps).toBeCloseTo(distM / dur, 2);
    expect(retarget.footSlideAfter.slideFreeSpeedMps).toBeCloseTo(distM / dur, 2);
    expect(exp.clips[0].footSlideAfter.slideFreeSpeedMps).toBeCloseTo(distM / dur, 2);
    expect(audit.clips[0].creature!.slideFreeSpeedMps).toBeCloseTo(retarget.footSlideAfter.slideFreeSpeedMps, 2);
    expect(audit.issues.some((i) => i.code === 'loop-hips-jump')).toBe(false);
    expect(audit.ok).toBe(true);

    // Sub-threshold 8 mm drift (< 2.5% S) on the same serpent is consistently treated as in-place
    const tinyClip = new THREE.AnimationClip('Walk', dur, [
      new THREE.VectorKeyframeTrack('body_01.position', [0, dur], [
        p0.x, p0.y, p0.z,
        p0.x, p0.y, p0.z + 0.008,
      ]),
    ]);
    const tinyRetarget = retargetCreatureClip(skeleton, tinyClip, {
      targetRig: 'serpent-v1',
      sourceConvention: 'creature-v1',
      fps: 30,
      plantsFeet: false,
      replantFeet: false,
    });
    const tinyExp = await exportCreatureClipsGlb(skeleton, [{ clip: tinyClip }], {
      rig: 'serpent-v1',
      sourceConvention: 'creature-v1',
      fps: 30,
      plantsFeet: false,
      replantFeet: false,
    });
    const tinyAudit = await auditGlbAnimation(tinyExp.glb, {
      targetRig: 'serpent-v1',
      plantsFeet: false,
      fps: 30,
    });
    expect(tinyRetarget.footSlideAfter.slideFreeSpeedMps).toBe(0);
    expect(tinyAudit.clips[0].creature!.isInPlace).toBe(true);
    expect(tinyAudit.clips[0].creature!.slideFreeSpeedMps).toBe(0);
    expect(tinyAudit.clips[0].hipsHorizontalDriftM!).toBeCloseTo(0, 3);
    expect(tinyAudit.ok).toBe(true);
  });

  it('R11906-11: preserves smooth curved WalkTurn trajectories (90°, 180°, 270° arcs) without final-frame rewind while still rejecting reversals', async () => {
    const { root, skeleton, bonesByName } = buildSyntheticQuadV1Skeleton();
    const p0 = bonesByName.get('pelvis')!.position.clone();
    const q0 = bonesByName.get('pelvis')!.quaternion.clone();
    const R = 0.5;
    const dur = 2.0;
    const fps = 30;
    const nF = Math.round(dur * fps) + 1;

    for (const [arcDeg, withYaw] of [
      [90, false],
      [180, false],
      [180, true],
      [270, true],
    ] as const) {
      const arcRad = (arcDeg * Math.PI) / 180;
      const times = new Float32Array(nF);
      const posVals = new Float32Array(nF * 3);
      const quatVals = new Float32Array(nF * 4);
      const xzFrames: Array<[number, number]> = [];

      for (let f = 0; f < nF; f++) {
        const u = f / (nF - 1);
        const theta = u * arcRad;
        times[f] = u * dur;
        const x = p0.x + R * (1 - Math.cos(theta));
        const z = p0.z + R * Math.sin(theta);
        posVals[f * 3] = x;
        posVals[f * 3 + 1] = p0.y;
        posVals[f * 3 + 2] = z;
        xzFrames.push([x, z]);

        const yawQ = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), withYaw ? theta : 0);
        const q = yawQ.multiply(q0.clone()).normalize();
        quatVals[f * 4] = q.x;
        quatVals[f * 4 + 1] = q.y;
        quatVals[f * 4 + 2] = q.z;
        quatVals[f * 4 + 3] = q.w;
      }

      // Confirm 180° arc specifically falls below the old 0.65 linearity cutoff (2/pi ≈ 0.637)
      const cls = classifyCreatureRootTranslation(xzFrames, 0.8);
      if (arcDeg === 180) {
        expect(cls.linearityRatio).toBeLessThan(0.65);
        expect(cls.linearityRatio).toBeCloseTo(2 / Math.PI, 2);
      }
      expect(cls.isTranslating).toBe(true);
      expect(cls.smoothCurve).toBe(true);

      const tracks: THREE.KeyframeTrack[] = [
        new THREE.VectorKeyframeTrack('pelvis.position', times, posVals),
      ];
      if (withYaw) {
        tracks.push(new THREE.QuaternionKeyframeTrack('pelvis.quaternion', times, quatVals));
      }
      const turnClip = new THREE.AnimationClip('WalkTurn', dur, tracks);

      const retarget = retargetCreatureClip(skeleton, turnClip, {
        targetRig: 'quad-v1',
        sourceConvention: 'creature-v1',
        fps,
        plantsFeet: false,
        replantFeet: false,
      });
      const exp = await exportCreatureClipsGlb(skeleton, [{ clip: turnClip }], {
        rig: 'quad-v1',
        sourceConvention: 'creature-v1',
        fps,
        plantsFeet: false,
        replantFeet: false,
      });
      const audit = await auditGlbAnimation(exp.glb, {
        targetRig: 'quad-v1',
        plantsFeet: false,
        fps,
      });

      const expectedChord = 2 * R * Math.sin(arcRad / 2);
      const expectedArcSpeed = (R * arcRad) / dur;
      expect(audit.clips[0].hipsHorizontalDriftM!).toBeCloseTo(expectedChord, 2);
      expect(audit.clips[0].creature!.isInPlace).toBe(false);
      expect(retarget.footSlideAfter.slideFreeSpeedMps).toBeCloseTo(expectedArcSpeed, 2);
      expect(audit.clips[0].creature!.slideFreeSpeedMps).toBeCloseTo(expectedArcSpeed, 2);
      expect(audit.clips[0].loopHipsJumpCm!).toBeLessThan(1.0);
      expect(audit.issues.some((i) => i.code === 'loop-hips-jump')).toBe(false);
      expect(audit.issues.some((i) => i.code === 'loop-seam-jump')).toBe(false);
      expect(audit.ok).toBe(true);
    }

    // Negative check 1: oscillating 1D sway cut mid-cycle (sharp reversal, NOT smooth curved locomotion)
    const swayTimes = new Float32Array(31);
    const swayPos = new Float32Array(31 * 3);
    for (let f = 0; f < 31; f++) {
      const u = f / 30;
      swayTimes[f] = u * 1.0;
      swayPos[f * 3] = p0.x + 0.08 * Math.sin(1.5 * Math.PI * u); // 0 -> +0.08 -> -0.08 (reverses!)
      swayPos[f * 3 + 1] = p0.y;
      swayPos[f * 3 + 2] = p0.z;
    }
    const swayClip = new THREE.AnimationClip('Walk', 1.0, [
      new THREE.VectorKeyframeTrack('pelvis.position', swayTimes, swayPos),
    ]);
    const swayGlb = await exportSceneGlb(root, [swayClip]);
    const swayAudit = await auditGlbAnimation(swayGlb, { targetRig: 'quad-v1', plantsFeet: false, fps: 30 });
    expect(swayAudit.issues.some((i) => i.code === 'loop-hips-jump')).toBe(true);
    expect(swayAudit.ok).toBe(false);

    // Negative check 2: 180° WalkTurn with a 35° pitch tilt discontinuity still fails `loop-seam-jump`
    const badTimes = new Float32Array(nF);
    const badPos = new Float32Array(nF * 3);
    const badQuat = new Float32Array(nF * 4);
    for (let f = 0; f < nF; f++) {
      const u = f / (nF - 1);
      const theta = u * Math.PI;
      badTimes[f] = u * dur;
      badPos[f * 3] = p0.x + R * (1 - Math.cos(theta));
      badPos[f * 3 + 1] = p0.y;
      badPos[f * 3 + 2] = p0.z + R * Math.sin(theta);
      const yawQ = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), theta);
      const pitchQ = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), u * ((35 * Math.PI) / 180));
      const q = yawQ.multiply(pitchQ).multiply(q0.clone()).normalize();
      badQuat[f * 4] = q.x;
      badQuat[f * 4 + 1] = q.y;
      badQuat[f * 4 + 2] = q.z;
      badQuat[f * 4 + 3] = q.w;
    }
    const badTurnClip = new THREE.AnimationClip('WalkTurn', dur, [
      new THREE.VectorKeyframeTrack('pelvis.position', badTimes, badPos),
      new THREE.QuaternionKeyframeTrack('pelvis.quaternion', badTimes, badQuat),
    ]);
    const badTurnGlb = await exportSceneGlb(root, [badTurnClip]);
    const badTurnAudit = await auditGlbAnimation(badTurnGlb, { targetRig: 'quad-v1', plantsFeet: false, fps: 30 });
    expect(badTurnAudit.issues.some((i) => i.code === 'loop-seam-jump')).toBe(true);
    expect(badTurnAudit.ok).toBe(false);
  });

  it('R11906-12: preserves cubic-eased root travel through stationary holds and flags last-step rewinds even when endpoints coincide', async () => {
    const { root, skeleton, bonesByName } = buildSyntheticQuadV1Skeleton();
    const p0 = bonesByName.get('pelvis')!.position.clone();
    const q0 = bonesByName.get('pelvis')!.quaternion.clone();
    const fps = 30;
    const distM = 0.65;
    const moveDur = 0.8;

    const buildCubicEasedWalk = (totalDur: number, startHold: number, snapEndToStart = false) => {
      const nF = Math.round(totalDur * fps) + 1;
      const times = new Float32Array(nF);
      const posVals = new Float32Array(nF * 3);
      for (let f = 0; f < nF; f++) {
        const t = (f / (nF - 1)) * totalDur;
        times[f] = t;
        const u = Math.max(0, Math.min(1, (t - startHold) / moveDur));
        const eased = u * u * (3 - 2 * u);
        const z = snapEndToStart && f === nF - 1 ? p0.z : p0.z + distM * eased;
        posVals[f * 3] = p0.x;
        posVals[f * 3 + 1] = p0.y;
        posVals[f * 3 + 2] = z;
      }
      return new THREE.AnimationClip('Walk', totalDur, [
        new THREE.VectorKeyframeTrack('pelvis.position', times, posVals),
      ]);
    };

    // 1. Compare 0.8s cubic-eased Walk without holds vs padded to 3.5s with stationary start & end holds
    for (const [totalDur, startHold] of [
      [0.8, 0.0],
      [3.5, 1.35],
    ] as const) {
      const clip = buildCubicEasedWalk(totalDur, startHold, false);
      const retarget = retargetCreatureClip(skeleton, clip, {
        targetRig: 'quad-v1',
        sourceConvention: 'creature-v1',
        fps,
        plantsFeet: false,
        replantFeet: false,
      });
      const exp = await exportCreatureClipsGlb(skeleton, [{ clip }], {
        rig: 'quad-v1',
        sourceConvention: 'creature-v1',
        fps,
        plantsFeet: false,
        replantFeet: false,
      });
      const audit = await auditGlbAnimation(exp.glb, {
        targetRig: 'quad-v1',
        plantsFeet: false,
        fps,
      });

      const expectedSpeed = distM / totalDur;
      expect(audit.clips[0].hipsHorizontalDriftM!).toBeCloseTo(distM, 2);
      expect(audit.clips[0].creature!.isInPlace).toBe(false);
      expect(retarget.footSlideBefore.slideFreeSpeedMps).toBeCloseTo(expectedSpeed, 2);
      expect(retarget.footSlideAfter.slideFreeSpeedMps).toBeCloseTo(expectedSpeed, 2);
      expect(audit.clips[0].creature!.slideFreeSpeedMps).toBeCloseTo(expectedSpeed, 2);
      expect(audit.clips[0].loopHipsJumpCm!).toBeLessThan(1.0);
      expect(audit.issues.some((i) => i.code === 'loop-hips-jump')).toBe(false);
      expect(audit.ok).toBe(true);
    }

    // 2. Curved 180° WalkTurn with pelvis yaw padded with stationary holds to 3.5s also passes cleanly
    const holdDur = 3.5;
    const holdStart = 1.0;
    const turnDur = 1.5;
    const nTurnF = Math.round(holdDur * fps) + 1;
    const turnTimes = new Float32Array(nTurnF);
    const turnPos = new Float32Array(nTurnF * 3);
    const turnQuat = new Float32Array(nTurnF * 4);
    for (let f = 0; f < nTurnF; f++) {
      const t = (f / (nTurnF - 1)) * holdDur;
      turnTimes[f] = t;
      const u = Math.max(0, Math.min(1, (t - holdStart) / turnDur));
      const eased = u * u * (3 - 2 * u);
      const theta = eased * Math.PI;
      turnPos[f * 3] = p0.x + 0.5 * (1 - Math.cos(theta));
      turnPos[f * 3 + 1] = p0.y;
      turnPos[f * 3 + 2] = p0.z + 0.5 * Math.sin(theta);
      const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), theta).multiply(q0.clone()).normalize();
      turnQuat[f * 4] = q.x;
      turnQuat[f * 4 + 1] = q.y;
      turnQuat[f * 4 + 2] = q.z;
      turnQuat[f * 4 + 3] = q.w;
    }
    const paddedTurnClip = new THREE.AnimationClip('WalkTurn', holdDur, [
      new THREE.VectorKeyframeTrack('pelvis.position', turnTimes, turnPos),
      new THREE.QuaternionKeyframeTrack('pelvis.quaternion', turnTimes, turnQuat),
    ]);
    const paddedTurnExp = await exportCreatureClipsGlb(skeleton, [{ clip: paddedTurnClip }], {
      rig: 'quad-v1',
      sourceConvention: 'creature-v1',
      fps,
      plantsFeet: false,
      replantFeet: false,
    });
    const paddedTurnAudit = await auditGlbAnimation(paddedTurnExp.glb, {
      targetRig: 'quad-v1',
      plantsFeet: false,
      fps,
    });
    expect(paddedTurnAudit.clips[0].hipsHorizontalDriftM!).toBeCloseTo(1.0, 2);
    expect(paddedTurnAudit.issues.some((i) => i.code === 'loop-hips-jump')).toBe(false);
    expect(paddedTurnAudit.issues.some((i) => i.code === 'loop-seam-jump')).toBe(false);
    expect(paddedTurnAudit.ok).toBe(true);

    // 3. Negative check: a clip with a 65 cm final-frame rewind back to start (so endpoints coincide!)
    // MUST still be flagged as `loop-hips-jump` and fail audit (`audit.ok === false`).
    for (const [totalDur, startHold] of [
      [0.8, 0.0],
      [3.5, 1.35],
    ] as const) {
      const snappedClip = buildCubicEasedWalk(totalDur, startHold, true);
      const snappedGlb = await exportSceneGlb(root, [snappedClip]);
      const snappedAudit = await auditGlbAnimation(snappedGlb, {
        targetRig: 'quad-v1',
        plantsFeet: false,
        fps,
      });
      expect(snappedAudit.clips[0].hipsHorizontalDriftM!).toBeCloseTo(0, 2);
      expect(snappedAudit.clips[0].loopHipsJumpCm!).toBeGreaterThan(60);
      expect(snappedAudit.issues.some((i) => i.code === 'loop-hips-jump')).toBe(true);
      expect(snappedAudit.ok).toBe(false);
    }
  });

  it('R11906-13: preserves legacy humanoid seam checks (Mixamo Run_Loop at 10/15/30 fps) and avoids low-fps false positives on sinusoidal creature loops', async () => {
    // 1. Canonical Mixamo-22 Run_Loop with smooth 2 Hz sinusoidal pelvis bounce & lateral sway
    const mix = buildCanonicalMixamo22Skeleton();
    const renames: Record<string, string> = {};
    mix.root.traverse((o) => {
      if (o.name.includes(':')) {
        const safe = o.name.replace(/:/g, '');
        renames[safe] = o.name;
        o.name = safe;
      }
    });
    const hips = mix.bones.find((b) => /hips/i.test(b.name))!;
    const h0 = hips.position.clone();
    const dur = 1.0;
    const nKeys = 61;
    const times = new Float32Array(nKeys);
    const posVals = new Float32Array(nKeys * 3);
    for (let i = 0; i < nKeys; i++) {
      const u = i / (nKeys - 1);
      times[i] = u * dur;
      // Matching endpoint positions and velocities across the 1.0 s cycle (2 full bounces, feet above floor)
      posVals[i * 3] = h0.x + 0.08 * Math.sin(4 * Math.PI * u);
      posVals[i * 3 + 1] = h0.y + 0.04 * (1 - Math.cos(4 * Math.PI * u));
      posVals[i * 3 + 2] = h0.z;
    }
    const runClip = new THREE.AnimationClip('Run_Loop', dur, [
      new THREE.VectorKeyframeTrack(`${hips.name}.position`, times, posVals),
    ]);
    const mixGlb = patchGlbExtras(await exportSceneGlb(mix.root, [runClip]), { nodeRenames: renames });

    for (const fps of [10, 15, 30]) {
      const audit = await auditGlbAnimation(mixGlb, { targetRig: 'mixamo-22', fps });
      expect(audit.clips[0].loopHipsJumpCm).toBe(0);
      expect(audit.issues.some((i) => i.code === 'loop-hips-jump')).toBe(false);
      expect(audit.ok).toBe(true);
    }

    // 2. Smooth sinusoidal creature quad-v1 Run_Loop at 10, 15, and 30 fps also stays clean (0 cm excess)
    const { skeleton, bonesByName } = buildSyntheticQuadV1Skeleton();
    const p0 = bonesByName.get('pelvis')!.position.clone();
    const qPosVals = new Float32Array(nKeys * 3);
    for (let i = 0; i < nKeys; i++) {
      const u = i / (nKeys - 1);
      qPosVals[i * 3] = p0.x + 0.08 * Math.sin(4 * Math.PI * u);
      qPosVals[i * 3 + 1] = p0.y + 0.04 * (1 - Math.cos(4 * Math.PI * u));
      qPosVals[i * 3 + 2] = p0.z;
    }
    const quadRunClip = new THREE.AnimationClip('Run_Loop', dur, [
      new THREE.VectorKeyframeTrack('pelvis.position', times, qPosVals),
    ]);
    const quadExp = await exportCreatureClipsGlb(skeleton, [{ clip: quadRunClip }], {
      rig: 'quad-v1',
      sourceConvention: 'creature-v1',
      fps: 30,
      plantsFeet: false,
      replantFeet: false,
    });

    for (const fps of [10, 15, 30]) {
      const audit = await auditGlbAnimation(quadExp.glb, { targetRig: 'quad-v1', plantsFeet: false, fps });
      expect(audit.clips[0].loopHipsJumpCm).toBe(0);
      expect(audit.issues.some((i) => i.code === 'loop-hips-jump')).toBe(false);
      expect(audit.ok).toBe(true);
    }
  });

  it('R11906-14: resolves short periodic creature loops (0.4 s @ 120 fps) and coinciding-endpoint rewinds accurately even when audited at 10 fps', async () => {
    const { root, skeleton, bonesByName } = buildSyntheticQuadV1Skeleton();
    const p0 = bonesByName.get('pelvis')!.position.clone();
    const dur = 0.4;
    const nKeys = 49; // 120 fps over 0.4 s
    const times = new Float32Array(nKeys);
    const swayPos = new Float32Array(nKeys * 3);
    for (let i = 0; i < nKeys; i++) {
      const u = i / (nKeys - 1);
      times[i] = u * dur;
      // Single smooth sinusoidal root-sway cycle with matching endpoint position & velocity
      swayPos[i * 3] = p0.x + 0.10 * Math.sin(2 * Math.PI * u);
      swayPos[i * 3 + 1] = p0.y;
      swayPos[i * 3 + 2] = p0.z;
    }
    const shortRun = new THREE.AnimationClip('Run_Loop', dur, [
      new THREE.VectorKeyframeTrack('pelvis.position', times, swayPos),
    ]);

    // 1. Exported at 120 fps (and 30 fps) -> audited at 10, 15, and 30 fps: always 0 cm and ok
    for (const exportFps of [120, 30]) {
      const exp = await exportCreatureClipsGlb(skeleton, [{ clip: shortRun }], {
        rig: 'quad-v1',
        sourceConvention: 'creature-v1',
        fps: exportFps,
        plantsFeet: false,
        replantFeet: false,
      });
      for (const auditFps of [10, 15, 30]) {
        const audit = await auditGlbAnimation(exp.glb, {
          targetRig: 'quad-v1',
          plantsFeet: false,
          fps: auditFps,
        });
        expect(audit.clips[0].loopHipsJumpCm).toBe(0);
        expect(audit.issues.some((i) => i.code === 'loop-hips-jump')).toBe(false);
        expect(audit.ok).toBe(true);
      }
    }

    // 2. Genuine coinciding-endpoint rewind on 0.4 s @ 120 fps clip still fails at 10, 15, and 30 fps!
    const rewindPos = new Float32Array(nKeys * 3);
    for (let i = 0; i < nKeys; i++) {
      const u = i / (nKeys - 1);
      const eased = u * u * (3 - 2 * u);
      rewindPos[i * 3] = p0.x;
      rewindPos[i * 3 + 1] = p0.y;
      rewindPos[i * 3 + 2] = i === nKeys - 1 ? p0.z : p0.z + 0.65 * eased;
    }
    const rewindClip = new THREE.AnimationClip('Walk', dur, [
      new THREE.VectorKeyframeTrack('pelvis.position', times, rewindPos),
    ]);
    const rewindGlb = await exportSceneGlb(root, [rewindClip]);

    for (const auditFps of [10, 15, 30]) {
      const audit = await auditGlbAnimation(rewindGlb, {
        targetRig: 'quad-v1',
        plantsFeet: false,
        fps: auditFps,
      });
      expect(audit.clips[0].hipsHorizontalDriftM!).toBeCloseTo(0, 2);
      expect(audit.clips[0].loopHipsJumpCm!).toBeGreaterThan(60);
      expect(audit.issues.some((i) => i.code === 'loop-hips-jump')).toBe(true);
      expect(audit.ok).toBe(false);
    }
  });

  it('maps Mesh2Motion spider chainRules legs and scales radial pelvis motion by body scale onto a compact 3-pair arachnid-v1 rig', async () => {
    const spiderWalkPath = path.resolve(process.cwd(), 'packages/motion-data/packs/mesh2motion/spider/animations/walk.glb');
    const spiderLoaded = await loadGlbAsset(readArrayBuffer(spiderWalkPath));
    const { skeleton: spiderSkel } = extractSkeletonFromGlbScene(spiderLoaded.scene, spiderLoaded.skeletons);
    expect(spiderSkel.bones.length).toBeGreaterThan(40);
    const spiderWalk = spiderLoaded.animations[0];

    // Build a compact 3-pair hexapod arachnid-v1 target skeleton whose pelvis sits higher (0.34m)
    // than the 3m-wide Mesh2Motion spider (0.11m) while having ~0.44x leg length.
    const tRoot = new THREE.Group();
    const tBones: THREE.Bone[] = [];
    const addB = (name: string, parent: THREE.Object3D, x: number, y: number, z: number) => {
      const b = new THREE.Bone();
      b.name = name;
      b.position.set(x, y, z);
      parent.add(b);
      tBones.push(b);
      return b;
    };
    const rootB = addB('root', tRoot, 0, 0, 0);
    const pelB = addB('pelvis', rootB, 0, 0.34, 0);
    const headB = addB('head', pelB, 0, 0.01, 0.18);
    addB('head_tip', headB, 0, 0, 0.12);
    const abdB = addB('abdomen_01', pelB, 0, 0.01, -0.17);
    addB('abdomen_tip', abdB, 0, 0, -0.2);
    for (let p = 1; p <= 3; p++) {
      const pp = String(p).padStart(2, '0');
      const zSign = 2 - p;
      for (const side of ['l', 'r'] as const) {
        const sx = side === 'l' ? 1 : -1;
        const coxa = addB(`leg_${pp}_coxa_${side}`, pelB, sx * 0.14, -0.02, zSign * 0.11);
        const femur = addB(`leg_${pp}_femur_${side}`, coxa, sx * 0.05, 0.04, zSign * 0.03);
        const tibia = addB(`leg_${pp}_tibia_${side}`, femur, sx * 0.13, 0.16, zSign * 0.09);
        const tarsus = addB(`leg_${pp}_tarsus_${side}`, tibia, sx * 0.16, -0.3, zSign * 0.11);
        addB(`leg_${pp}_tip_${side}`, tarsus, sx * 0.06, -0.22, zSign * 0.05);
      }
    }
    tRoot.updateMatrixWorld(true);
    const targetSkel = new THREE.Skeleton(tBones);
    targetSkel.calculateInverses();

    const res = retargetCreatureClip(spiderSkel, spiderWalk, {
      targetRig: 'arachnid-v1',
      targetSkeleton: targetSkel,
      sourceConvention: 'mesh2motion/spider',
      fps: 30,
    });

    // All 40 spider leg bones + core bones must map cleanly via chainRules (was previously only ~12!)
    expect(res.mappedBoneCount).toBeGreaterThanOrEqual(48);

    // Leg femurs must carry real spider gait articulation (> 15 deg, not frozen 0-3 deg)
    const femurTrack = res.clip.tracks.find((t) => t.name === 'leg_01_femur_l.quaternion');
    expect(femurTrack).toBeDefined();
    const q0 = new THREE.Quaternion(
      femurTrack!.values[0],
      femurTrack!.values[1],
      femurTrack!.values[2],
      femurTrack!.values[3],
    ).normalize();
    let maxFemurSwingDeg = 0;
    for (let i = 4; i < femurTrack!.values.length; i += 4) {
      const qi = new THREE.Quaternion(
        femurTrack!.values[i],
        femurTrack!.values[i + 1],
        femurTrack!.values[i + 2],
        femurTrack!.values[i + 3],
      ).normalize();
      maxFemurSwingDeg = Math.max(maxFemurSwingDeg, THREE.MathUtils.radToDeg(q0.angleTo(qi)));
    }
    expect(maxFemurSwingDeg).toBeGreaterThan(20);

    // Pelvis vertical bob must scale by leg body scale (~2-4 cm), NOT inverted pelvis.y ratio (~18 cm!)
    const posTrack = res.clip.tracks.find((t) => t.name === 'pelvis.position');
    expect(posTrack).toBeDefined();
    let minY = Infinity;
    let maxY = -Infinity;
    for (let i = 1; i < posTrack!.values.length; i += 3) {
      minY = Math.min(minY, posTrack!.values[i]);
      maxY = Math.max(maxY, posTrack!.values[i]);
    }
    expect(maxY - minY).toBeLessThan(0.06);

    // Exported retargeted clip must pass full arachnid-v1 audit with real forward stride speed
    const exp = await exportCreatureClipsGlb(res.targetSkeleton, [{ clip: res.clip }], {
      rig: 'arachnid-v1',
      fps: 30,
    });
    const audit = await auditGlbAnimation(exp.glb, { targetRig: 'arachnid-v1', fps: 30 });
    expect(audit.ok).toBe(true);
    expect(audit.clips[0].creature?.slideFreeSpeedMps ?? 0).toBeGreaterThan(0.15);
  });
});
