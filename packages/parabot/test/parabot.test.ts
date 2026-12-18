import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv2020 from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';
import {
  AnimationClip,
  AnimationMixer,
  Bone,
  Euler,
  Quaternion,
  QuaternionKeyframeTrack,
  Skeleton,
  Vector3,
} from 'three';
import {
  buildBuiltinHumanClips,
  buildRigTemplateArmature,
  ensureBuiltinCreatureClipBackends,
  exportSkeletonOnlyClipsGlb,
  generateCreatureClips,
  loadGlbAsset,
  SkeletonType,
  type AuditGlbReport,
  type CreatureClipSpec,
} from '@asset-studio/motion';
import { buildProcMesh, exportProcMeshGLB } from '@asset-studio/proc-mesh';
import {
  assembleParabot,
  bindClipToParabot,
  buildStumpCapGeometry,
  buildTwoHalfJointGeometry,
  createDefaultRecipe,
  exportParabotGLB,
  loadAllStarterKits,
  loadStarterKit,
  PARABOT_JOINT_STYLE_IDS,
  parseGlbBinary,
  randomizeRecipe,
  validateParabotModel,
  type ParabotPartDef,
  type ParabotStumpStyle,
} from '../src/node.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../..');
const DATA_DIR = path.resolve(__dirname, '../../parabot-data');

async function loadSchemaValidator(schemaFile: string) {
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  const raw = await readFile(path.join(DATA_DIR, 'schemas', schemaFile), 'utf-8');
  return ajv.compile(JSON.parse(raw));
}

function ensureNodeFileReader(): void {
  if (typeof globalThis.FileReader !== 'undefined') return;
  (globalThis as unknown as { FileReader: unknown }).FileReader = class {
    result: ArrayBuffer | null = null;
    onloadend: (() => void) | null = null;
    readAsArrayBuffer(blob: Blob) {
      blob.arrayBuffer().then((b) => {
        this.result = b;
        this.onloadend?.();
      });
    }
  };
}

function makeEulerTrack(
  boneName: string,
  times: number[],
  eulersDeg: Array<[number, number, number]>,
): QuaternionKeyframeTrack {
  const values: number[] = [];
  const q = new Quaternion();
  const e = new Euler();
  const d2r = Math.PI / 180;
  for (const [rx, ry, rz] of eulersDeg) {
    e.set(rx * d2r, ry * d2r, rz * d2r, 'XYZ');
    q.setFromEuler(e);
    values.push(q.x, q.y, q.z, q.w);
  }
  return new QuaternionKeyframeTrack(`${boneName}.quaternion`, times, values);
}

/**
 * Builds an independent shared `mixamo-22` humanoid clip-pack GLB (`idle`, `walk`, `combat`)
 * from `@asset-studio/motion`'s canonical Human template skeleton (`RIG_TEMPLATES[Human]`),
 * NOT seeded from the assembled robot's own skeleton.
 */
async function buildIndependentHumanoidSharedPackGlb(): Promise<ArrayBuffer> {
  ensureNodeFileReader();
  const armature = buildRigTemplateArmature(SkeletonType.Human);
  armature.updateMatrixWorld(true);
  const bones: Bone[] = [];
  armature.traverse((obj) => {
    if (obj instanceof Bone) bones.push(obj);
  });
  const skeleton = new Skeleton(bones);
  skeleton.calculateInverses();
  const builtin = buildBuiltinHumanClips();
  const idleClip = builtin.find((c) => c.name === 'Idle_Breathing')!;
  const walkClip = builtin.find((c) => c.name === 'Walk_Cycle')!;

  // Combat strike clip authored in canonical Mesh2Motion Human template space (independent of Parabot)
  const combatTimes = [0, 0.2, 0.45, 0.75, 1.0];
  const combatClip = new AnimationClip('Combat_Strike', 1.0, [
    makeEulerTrack('spine_01', combatTimes, [[0, 0, 0], [4, -18, 0], [8, 26, 0], [4, 10, 0], [0, 0, 0]]),
    makeEulerTrack('spine_02', combatTimes, [[0, 0, 0], [4, -14, 0], [10, 22, 0], [4, 8, 0], [0, 0, 0]]),
    makeEulerTrack('upperarm_r', combatTimes, [[0, 0, 68], [-35, -20, 20], [55, 25, 35], [20, 10, 52], [0, 0, 68]]),
    makeEulerTrack('lowerarm_r', combatTimes, [[0, -15, 0], [0, -75, 0], [0, -18, 0], [0, -25, 0], [0, -15, 0]]),
    makeEulerTrack('upperarm_l', combatTimes, [[0, 0, -68], [20, 10, -52], [-18, -12, -60], [5, 0, -65], [0, 0, -68]]),
    makeEulerTrack('lowerarm_l', combatTimes, [[0, 15, 0], [0, 45, 0], [0, 35, 0], [0, 20, 0], [0, 15, 0]]),
  ]);

  return exportSkeletonOnlyClipsGlb(
    skeleton,
    [
      { clip: idleClip, extras: { id: 'idle' } },
      { clip: walkClip, extras: { id: 'walk' } },
      { clip: combatClip, extras: { id: 'combat' } },
    ],
    { rig: 'mixamo-22', fps: 30 },
  );
}

describe('@asset-studio/parabot — Starter Kits, Assembly, Export, Animation & Damage', () => {
  it('validates all compiled sand3d starter kit .part.json files against parabot-part/1 schema', async () => {
    const validatePart = await loadSchemaValidator('parabot-part.schema.json');
    const catalog = await loadAllStarterKits();
    const authoredParts = catalog.listParts({ includeMirrors: false });
    expect(authoredParts.length).toBe(30); // 15 biped-bot + 15 hexapod-bug

    for (const part of authoredParts) {
      const ok = validatePart(part);
      if (!ok) {
        throw new Error(`Part "${part.id}" failed parabot-part/1 schema: ${JSON.stringify(validatePart.errors)}`);
      }
      expect(ok).toBe(true);
      expect(part.source.kind).toBe('glb');
      if (part.source.kind === 'glb') {
        expect(part.source.compiler).toBe('sand3d');
      }
      expect(part.budget?.vertices).toBeGreaterThan(10);
      expect(part.budget?.triangles).toBeGreaterThan(10);
    }

    expect(catalog.hasPart('arm-upper-heavy-r')).toBe(true);
    expect(catalog.hasPart('leg-upper-armored-r')).toBe(true);
    expect(catalog.hasPart('bug-leg-01-femur-r')).toBe(true);
    expect(catalog.hasPart('bug-leg-03-tarsus-r')).toBe(true);
    expect(catalog.hasPart('forearm-cannon-r')).toBe(true);
    expect(catalog.hasPart('forelimb-pincer-r')).toBe(true);
  });

  it('enforces 4-stream locked RNG determinism, slot locks, and native L/R asymmetry', async () => {
    const validateRecipe = await loadSchemaValidator('parabot-recipe.schema.json');
    const catalog = await loadStarterKit('biped-bot');
    const base = createDefaultRecipe('biped-bot', catalog, { id: 'rng-test-bot' });
    expect(validateRecipe(base)).toBe(true);

    const r1 = randomizeRecipe(base, catalog, { seeds: { frame: 11, parts: 22, joints: 33, finish: 44 }, mirrorLR: false });
    const r2 = randomizeRecipe(base, catalog, { seeds: { frame: 11, parts: 22, joints: 33, finish: 44 }, mirrorLR: false });
    expect(r1).toEqual(r2);
    expect(validateRecipe(r1)).toBe(true);

    const lockedBase = structuredClone(base);
    lockedBase.slots.arm_lower_r = { partId: 'forearm-cannon-r' };
    lockedBase.locks = {
      streams: { frame: false, parts: true, joints: false, finish: true },
      slots: { arm_lower_r: true },
    };
    const rLocked = randomizeRecipe(lockedBase, catalog, { seeds: { frame: 99, parts: 777, joints: 88, finish: 66 } });
    expect(rLocked.slots).toEqual(lockedBase.slots);
    expect(rLocked.finish).toEqual(lockedBase.finish);
    expect(rLocked.frame.scale).not.toEqual(lockedBase.frame.scale);

    lockedBase.locks.streams!.parts = false;
    const rSlotLocked = randomizeRecipe(lockedBase, catalog, { seeds: { parts: 555 }, mirrorLR: false });
    expect(rSlotLocked.slots.arm_lower_r.partId).toBe('forearm-cannon-r');
  });

  it('assembles asymmetric biped-bot (mixamo-22), loads real independent shared-pack idle/walk/combat clips, verifies playback & auditGlbAnimation, and preserves split multi-bucket materials', async () => {
    const validateManifest = await loadSchemaValidator('parabot-manifest.schema.json');
    const catalog = await loadStarterKit('biped-bot');
    const recipe = createDefaultRecipe('biped-bot', catalog, { id: 'heavy-cannon-bot', preset: 'industrial-ochre' });
    recipe.slots.arm_lower_r = { partId: 'forearm-cannon-r' };
    delete recipe.slots.hand_r;

    // 1. Build independent shared mixamo-22 clip pack GLB (idle, walk, combat) and exercise shared-pack URI loading!
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'parabot-shared-pack-'));
    const sharedPackGlb = await buildIndependentHumanoidSharedPackGlb();
    const model = await assembleParabot(recipe, catalog, {
      animation: {
        mode: 'shared-pack',
        rigProfile: 'mixamo-22',
        manifestSchema: 'asset-studio.motion-pack/1',
        clipPackUri: './humanoid.clips.glb',
        clipMap: {
          idle: 'Idle_Breathing',
          walk: 'Walk_Cycle',
          combat: 'Combat_Strike',
        },
      },
    });

    try {
      const manifestPath = path.join(tmpDir, 'parabot.manifest.json');
      const packPath = path.join(tmpDir, 'humanoid.clips.glb');
      await writeFile(packPath, Buffer.from(sharedPackGlb));
      await writeFile(manifestPath, JSON.stringify(model.manifest, null, 2));

      // Resolve shared-pack URI relative to manifest dir (exact runtime consumer contract)
      const resolvedPackPath = path.resolve(path.dirname(manifestPath), model.manifest.animation.clipPackUri!);
      const packBuf = await readFile(resolvedPackPath);
      const loadedPack = await loadGlbAsset(
        packBuf.buffer.slice(packBuf.byteOffset, packBuf.byteOffset + packBuf.byteLength),
      );
      expect(loadedPack.animations.map((c) => c.name).sort()).toEqual([
        'Combat_Strike',
        'Idle_Breathing',
        'Walk_Cycle',
      ]);

      // Play all three real shared-pack clips directly onto the assembled biped-bot via AnimationMixer
      const mixer = new AnimationMixer(model.root);
      const restLeftLegQ = model.boneByName.get('mixamorig:LeftUpLeg')!.quaternion.clone();
      const restRightArmQ = model.boneByName.get('mixamorig:RightArm')!.quaternion.clone();
      const restSpineQ = model.boneByName.get('mixamorig:Spine')!.quaternion.clone();

      const measurePeakAngleDelta = (clipName: string, boneName: string, restQ: Quaternion): number => {
        const rawClip = loadedPack.animations.find((c) => c.name === clipName)!;
        const boundClip = bindClipToParabot(model, rawClip);
        mixer.stopAllAction();
        const action = mixer.clipAction(boundClip);
        action.reset().play();
        let maxDeg = 0;
        const bone = model.boneByName.get(boneName)!;
        for (let step = 0; step <= 10; step++) {
          mixer.setTime((step / 10) * boundClip.duration);
          const deg = (bone.quaternion.angleTo(restQ) * 180) / Math.PI;
          if (deg > maxDeg) maxDeg = deg;
        }
        action.stop();
        return maxDeg;
      };

      expect(measurePeakAngleDelta('Idle_Breathing', 'mixamorig:Spine', restSpineQ)).toBeGreaterThan(1.0);
      expect(measurePeakAngleDelta('Walk_Cycle', 'mixamorig:LeftUpLeg', restLeftLegQ)).toBeGreaterThan(12.0);
      expect(measurePeakAngleDelta('Combat_Strike', 'mixamorig:RightArm', restRightArmQ)).toBeGreaterThan(20.0);

      // Reset pose cleanly before export
      mixer.stopAllAction();
      model.skeleton.pose();
      model.root.updateMatrixWorld(true);

      // Export merged GLB embedding the real shared-pack idle, walk, and combat clips and run full auditGlbAnimation
      const exported = await exportParabotGLB(model, {
        exportMode: 'merged',
        animations: loadedPack.animations,
      });

      const schemaOk = validateManifest(exported.manifest);
      if (!schemaOk) {
        throw new Error(`biped-bot manifest failed schema: ${JSON.stringify(validateManifest.errors)}`);
      }
      expect(schemaOk).toBe(true);
      expect(exported.drawCallCount).toBeLessThanOrEqual(2);
      expect(exported.manifest.crowd.meshes.map((m) => m.meshName)).toEqual(['parabot_opaque', 'parabot_emissive']);

      // Inspect raw GLB binary: _PARABOT_PART_ID, 16x1 NEAREST LUT PNGs, zero emission on opaque, asset.extras.parabot
      const parsed = parseGlbBinary(exported.glb);
      const gltfMats = parsed.json.materials as Array<Record<string, unknown>>;
      const opaqueMat = gltfMats.find((m) => m.name === 'parabot_opaque_lut')!;
      expect(opaqueMat).toBeDefined();
      expect(opaqueMat.emissiveFactor).toEqual([0, 0, 0]);
      const pbr = opaqueMat.pbrMetallicRoughness as Record<string, unknown>;
      expect(pbr.baseColorTexture).toBeDefined();
      expect(pbr.metallicRoughnessTexture).toBeDefined();
      const samplers = parsed.json.samplers as Array<{ magFilter: number; minFilter: number }>;
      expect(samplers.some((s) => s.magFilter === 9728 && s.minFilter === 9728)).toBe(true);
      const extras = (parsed.json.asset as { extras?: { parabot?: { schema?: string } } }).extras;
      expect(extras?.parabot?.schema).toBe('parabot-manifest/1');

      const report = await validateParabotModel(model, {
        glb: exported.glb,
        manifest: exported.manifest,
        runMotionAudit: true,
      });
      if (!report.ok) {
        throw new Error(`biped-bot validation failed: ${JSON.stringify(report.issues, null, 2)}`);
      }
      expect(report.ok).toBe(true);
      expect(report.stats.maxWeightsPerVertex).toBe(1);
      const audit = report.motionAudit as AuditGlbReport;
      expect(audit.ok).toBe(true);
      expect(audit.joints.missingJoints).toEqual([]);
      expect(audit.clips.map((c) => c.name).sort()).toEqual(['Combat_Strike', 'Idle_Breathing', 'Walk_Cycle']);

      // Verify split export preserves BOTH opaque AND emissive materials on multi-bucket forearm-cannon-r
      // and emits accurate non-stale slice mesh names!
      const splitExport = await exportParabotGLB(model, { exportMode: 'split' });
      expect(splitExport.manifest.exportMode).toBe('split');
      expect(splitExport.manifest.animation.mode).toBe('shared-pack');
      expect(validateManifest(splitExport.manifest)).toBe(true);

      const cannonPart = splitExport.manifest.parts.find((p) => p.slot === 'arm_lower_r')!;
      expect(cannonPart.slices.length).toBe(2);
      expect(cannonPart.slices.map((s) => s.materialBucket).sort()).toEqual(['emissive', 'opaque']);
      // Zero stale merged mesh names in split export!
      for (const p of splitExport.manifest.parts) {
        for (const sl of p.slices) {
          expect(sl.meshName).not.toBe('parabot_opaque');
          expect(sl.meshName).not.toBe('parabot_emissive');
        }
      }
      // Verify GLB binary actually assigns parabot_emissive_mat to the cannon's emissive mesh
      const splitParsed = parseGlbBinary(splitExport.glb);
      const splitMats = splitParsed.json.materials as Array<{ name?: string }>;
      const splitMeshes = splitParsed.json.meshes as Array<{ name?: string; primitives?: Array<{ material?: number }> }>;
      const cannonEmissiveSlice = cannonPart.slices.find((s) => s.materialBucket === 'emissive')!;
      const cannonEmissiveGlbMesh = splitMeshes.find((m) => m.name === cannonEmissiveSlice.meshName);
      expect(cannonEmissiveGlbMesh).toBeDefined();
      const matIdx = cannonEmissiveGlbMesh!.primitives![0].material!;
      expect(splitMats[matIdx].name).toBe('parabot_emissive_mat');

      const splitReport = await validateParabotModel(model, {
        glb: splitExport.glb,
        manifest: splitExport.manifest,
      });
      if (!splitReport.ok) {
        throw new Error(`split validation failed: ${JSON.stringify(splitReport.issues, null, 2)}`);
      }
      expect(splitReport.ok).toBe(true);
    } finally {
      model.dispose();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('assembles asymmetric hexapod-bug (3-pair arachnid-v1), bakes declarative-gait tripod walk/idle, and passes auditGlbAnimation', async () => {
    ensureBuiltinCreatureClipBackends();
    const validateManifest = await loadSchemaValidator('parabot-manifest.schema.json');
    const catalog = await loadStarterKit('hexapod-bug');
    const recipe = createDefaultRecipe('hexapod-bug', catalog, { id: 'mantis-stalker', preset: 'emerald-mantis' });
    recipe.slots.forelimb_l = { partId: 'forelimb-scythe-l' };
    recipe.slots.forelimb_r = { partId: 'forelimb-pincer-r' };

    const model = await assembleParabot(recipe, catalog);
    try {
      expect(model.manifest.rigProfile).toBe('arachnid-v1');
      expect(model.manifest.crowd.drawCallCount).toBeLessThanOrEqual(2);

      const gaitSpec: CreatureClipSpec = {
        schema: 'creature-clip-spec/1',
        id: 'hexapod-stalker-pack',
        family: 'arachnid-v1',
        species: 'mantis-stalker',
        backend: 'declarative-gait',
        footStyle: 'digitigrade',
        posture: 'sprawling',
        fps: 30,
        clips: [
          { id: 'idle', kind: 'idle', seconds: 2.0, loops: true, plantsFeet: true },
          {
            id: 'walk',
            kind: 'walk',
            seconds: 1.0,
            loops: true,
            plantsFeet: true,
            gait: {
              stride: 0.24,
              duty: 0.62,
              phases: {
                leg_01_l: 0.0,
                leg_02_r: 0.0,
                leg_03_l: 0.0,
                leg_01_r: 0.5,
                leg_02_l: 0.5,
                leg_03_r: 0.5,
              },
              lift: 0.06,
              bob: 0.012,
              swayDeg: 1.2,
              topSegmentShare: 0.3,
            },
          },
        ],
      };

      const baked = generateCreatureClips(gaitSpec, {
        root: model.root,
        skeleton: model.skeleton,
        footStyle: 'digitigrade',
      });
      expect(baked.clips.length).toBe(2);
      expect(Math.abs(baked.support.originZMidMetres ?? 0)).toBeLessThanOrEqual(0.005);

      const exported = await exportParabotGLB(model, {
        exportMode: 'merged',
        animations: baked.clips.map((c) => c.clip),
      });

      const schemaOk = validateManifest(exported.manifest);
      if (!schemaOk) {
        throw new Error(`hexapod-bug manifest failed schema: ${JSON.stringify(validateManifest.errors)}`);
      }
      expect(schemaOk).toBe(true);

      const walkMeta = baked.manifest.clips.walk;
      const report = await validateParabotModel(model, {
        glb: exported.glb,
        manifest: exported.manifest,
        runMotionAudit: true,
        motionAuditOptions: {
          clipName: 'walk',
          loop: true,
          plantsFeet: true,
          clipSpeedMps: walkMeta?.speed,
          footStyle: 'digitigrade',
        },
      });
      if (!report.ok) {
        throw new Error(`hexapod-bug validation failed: ${JSON.stringify(report.issues, null, 2)}`);
      }
      expect(report.ok).toBe(true);
      expect(report.stats.maxWeightsPerVertex).toBe(1);
      const audit = report.motionAudit as AuditGlbReport;
      expect(audit.ok).toBe(true);
      const walkAudit = audit.clips.find((c) => c.name === 'walk');
      expect(walkAudit?.creature?.stretch?.stretch15Pct ?? 0).toBe(0);
    } finally {
      model.dispose();
    }
  });

  it('honors authored bone-local hitboxes and debrisPivotLocal verbatim (regression R11941-3)', async () => {
    const validateManifest = await loadSchemaValidator('parabot-manifest.schema.json');
    const catalog = await loadStarterKit('biped-bot');

    // Clone arm-upper-heavy-l with an explicit bone-local capsule collider & debrisPivotLocal
    const origEntry = catalog.getEntry('arm-upper-heavy-l')!;
    const customArm: ParabotPartDef = {
      ...structuredClone(origEntry.part),
      id: 'arm-upper-capsule-l',
      mirrorable: false,
      collider: {
        shape: 'capsule',
        center: [0, 0.15, 0],
        radius: 0.055,
        height: 0.28,
        axis: 'y',
      },
      damage: {
        ...structuredClone(origEntry.part.damage),
        debrisPivotLocal: [0, 0.15, 0],
      },
    };
    catalog.registerPart(customArm, origEntry.glbBuffer!);

    const recipe = createDefaultRecipe('biped-bot', catalog, { id: 'authored-hitbox-bot' });
    recipe.slots.arm_upper_l = { partId: 'arm-upper-capsule-l' };

    const model = await assembleParabot(recipe, catalog);
    try {
      expect(validateManifest(model.manifest)).toBe(true);
      const armPart = model.manifest.parts.find((p) => p.slot === 'arm_upper_l')!;
      expect(armPart.collider).toEqual({
        shape: 'capsule',
        center: [0, 0.15, 0],
        radius: 0.055,
        height: 0.28,
        axis: 'y',
      });
      expect(armPart.debrisPivotLocal).toEqual([0, 0.15, 0]);
    } finally {
      model.dispose();
    }
  });

  it('rejects floating geometry, cross-bone triangles, and misassigned slice part IDs in validator (regression R11941-2)', async () => {
    const catalog = await loadStarterKit('biped-bot');
    const recipe = createDefaultRecipe('biped-bot', catalog, { id: 'validator-mutation-bot' });
    const model = await assembleParabot(recipe, catalog);

    try {
      const cleanReport = await validateParabotModel(model);
      expect(cleanReport.ok).toBe(true);

      const armPart = model.manifest.parts.find((p) => p.slot === 'arm_upper_l')!;
      const armSlice = armPart.slices[0];
      const opaqueMesh = model.skinnedMeshes.find((m) => m.name === armSlice.meshName)!;

      // Mutation 1: Translate arm_upper_l's slice vertices by +1.0m without moving bones
      const posAttr = opaqueMesh.geometry.getAttribute('position');
      const savedX: number[] = [];
      for (let v = armSlice.vertexStart; v < armSlice.vertexStart + armSlice.vertexCount; v++) {
        savedX.push(posAttr.getX(v));
        posAttr.setX(v, posAttr.getX(v) + 1.0);
      }
      const floatReport = await validateParabotModel(model);
      expect(floatReport.ok).toBe(false);
      expect(floatReport.issues.some((i) => i.code === 'FLOATING_PART_GEOMETRY')).toBe(true);
      expect(floatReport.stats.maxSocketGapM).toBeGreaterThan(0.8);

      // Restore positions
      for (let i = 0; i < savedX.length; i++) {
        posAttr.setX(armSlice.vertexStart + i, savedX[i]);
      }

      // Mutation 2: Corrupt ONE vertex of an indexed triangle to another valid bone and another valid partId
      const siAttr = opaqueMesh.geometry.getAttribute('skinIndex');
      const pidAttr = opaqueMesh.geometry.getAttribute('_PARABOT_PART_ID');
      const vCorrupt = armSlice.vertexStart;
      const origBone = siAttr.getX(vCorrupt);
      const origPid = pidAttr.getX(vCorrupt);
      siAttr.setX(vCorrupt, origBone === 0 ? 1 : 0);
      pidAttr.setX(vCorrupt, origPid === 0 ? 1 : 0);

      const corruptReport = await validateParabotModel(model);
      expect(corruptReport.ok).toBe(false);
      const codes = new Set(corruptReport.issues.map((i) => i.code));
      expect(codes.has('CROSS_BONE_TRIANGLE')).toBe(true);
      expect(codes.has('CROSS_PART_TRIANGLE')).toBe(true);
      expect(codes.has('SLICE_PART_ID_MISMATCH')).toBe(true);
      expect(codes.has('SLICE_BONE_MISMATCH')).toBe(true);

      // Restore & confirm clean again
      siAttr.setX(vCorrupt, origBone);
      pidAttr.setX(vCorrupt, origPid);
      expect((await validateParabotModel(model)).ok).toBe(true);
    } finally {
      model.dispose();
    }
  });

  it('preserves full 4x4 mount and child socket frame rotations in compile_sand3d_part.py (regression R11941-6)', async () => {
    const blenderBin = '/usr/local/bin/blender';
    const sand3dPath = '/home/agent/.local/lib/sand3d-py313';
    if (!existsSync(blenderBin) || !existsSync(sand3dPath)) return;

    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'parabot-sand3d-rot-'));
    try {
      const scriptPath = path.join(tmpDir, 'rotated-bracket.sand3d.py');
      await writeFile(
        scriptPath,
        `import sand3d as s3d

PART_META = {
    "id": "rotated-bracket",
    "label": "Rotated Frame Test Bracket",
    "domain": "robot",
    "families": ["biped-bot"],
    "slot": "arm_upper_l",
    "attachTo": "shoulder_l",
    "facets": 8,
    "damage": {
        "detachable": True,
        "roleTag": "weapon",
        "armorTier": "light",
        "hpRatio": 0.1,
        "cascadeChildren": False,
        "debrisMode": "whole-subtree",
        "massKg": 1.0,
    },
}

def BUILD():
    s3d.units("m")
    s3d.facets(8)
    # Bar along +X in Blender (0..0.3m), mounted on a frame rotated +90 deg around Z (so in mount space it runs along -Y -> +Z in glTF!)
    bar = s3d.box("bar", 0.30, 0.04, 0.04)
    s3d.at(bar, x=0.15, z=-0.02)
    tag_zone(bar, "primaryArmor")
    mount_frame = s3d.Frame((0.0, 0.0, 0.0)).turn(rz=90)
    child_frame = s3d.Frame((0.30, 0.0, 0.0)).turn(rz=90).turn(rx=30)
    return {
        "root": bar,
        "mount": mount_frame,
        "sockets": {
            "elbow_l": child_frame,
        },
    }
`,
      );

      execFileSync(
        blenderBin,
        [
          '--background',
          '--python-use-system-env',
          '--python',
          path.join(REPO_ROOT, 'workers/py/blender/compile_sand3d_part.py'),
          '--',
          '--script',
          scriptPath,
          '--out-dir',
          tmpDir,
        ],
        {
          env: { ...process.env, PYTHONPATH: sand3dPath },
          stdio: 'pipe',
        },
      );

      const partJson = JSON.parse(await readFile(path.join(tmpDir, 'rotated-bracket.part.json'), 'utf-8')) as ParabotPartDef;
      // In mount frame (rotated +90 deg Z), Blender (0.30, 0, 0) becomes local (0, -0.30, 0),
      // which converts to glTF Y-up as (0, 0, +0.30)!
      const sock = partJson.childSockets.elbow_l;
      expect(sock.position[0]).toBeCloseTo(0, 4);
      expect(sock.position[1]).toBeCloseTo(0, 4);
      expect(sock.position[2]).toBeCloseTo(0.3, 4);
      // Relative rotation rx=30 deg around mount's X -> glTF rotationDeg[0] ~= 30 deg!
      expect(sock.rotationDeg).toBeDefined();
      expect(Math.abs(sock.rotationDeg![0] - 30)).toBeLessThan(0.1);
      // Compiler must NOT emit fake mesh-space collider when unauthored
      expect(partJson.collider).toBeUndefined();
      expect(partJson.damage.debrisPivotLocal).toBeUndefined();

      // Verify compiled GLB mesh vertices were also rotated by mount_frame.inverted()!
      const glbBuf = await readFile(path.join(tmpDir, 'rotated-bracket.glb'));
      const loaded = await loadGlbAsset(
        glbBuf.buffer.slice(glbBuf.byteOffset, glbBuf.byteOffset + glbBuf.byteLength),
      );
      let maxZ = -Infinity;
      let maxX = -Infinity;
      loaded.scene.traverse((obj) => {
        if ('geometry' in obj && obj.geometry) {
          const pos = (obj.geometry as { getAttribute: (n: string) => { count: number; getX: (i: number) => number; getZ: (i: number) => number } }).getAttribute('position');
          for (let i = 0; i < pos.count; i++) {
            if (pos.getZ(i) > maxZ) maxZ = pos.getZ(i);
            if (pos.getX(i) > maxX) maxX = pos.getX(i);
          }
        }
      });
      // Bar extended along +Z to 0.30m (NOT +X 0.30m!) because mount_frame rotation was applied!
      expect(maxZ).toBeCloseTo(0.3, 2);
      expect(maxX).toBeLessThan(0.05);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('builds all 8 two-half rigid joint styles, all 4 non-gore stump styles, and explicit-entries joint representation', async () => {
    const validateManifest = await loadSchemaValidator('parabot-manifest.schema.json');
    const axis = new Vector3(1, 0.2, 0).normalize();

    for (const style of PARABOT_JOINT_STYLE_IDS) {
      const built = buildTwoHalfJointGeometry(style, 0.05, axis);
      expect(built.proximal.length).toBeGreaterThan(0);
      expect(built.distal.length).toBeGreaterThan(0);
      for (const c of [...built.proximal, ...built.distal]) {
        expect(c.geometry.getAttribute('position').count).toBeGreaterThanOrEqual(12);
        c.geometry.dispose();
      }
    }

    const stumpStyles: ParabotStumpStyle[] = [
      'sheared-conduit-servo',
      'sparking-hydraulic-port',
      'sealed-chitin-cup',
      'luminescent-chitin-vent',
    ];
    for (const style of stumpStyles) {
      const chunks = buildStumpCapGeometry(style, 0.05, 0.016, axis);
      expect(chunks.length).toBeGreaterThan(0);
      for (const c of chunks) {
        expect(c.geometry.getAttribute('position').count).toBeGreaterThanOrEqual(12);
        c.geometry.dispose();
      }
    }

    const catalog = await loadStarterKit('biped-bot');
    const recipe = createDefaultRecipe('biped-bot', catalog, { id: 'explicit-joints-bot' });
    const model = await assembleParabot(recipe, catalog, { jointRepresentation: 'explicit-entries' });
    try {
      expect(model.manifest.crowd.jointRepresentation).toBe('explicit-entries');
      const proxJoints = model.manifest.parts.filter((p) => p.kind === 'joint_proximal');
      const distJoints = model.manifest.parts.filter((p) => p.kind === 'joint_distal');
      expect(proxJoints.length).toBeGreaterThan(8);
      expect(distJoints.length).toBe(proxJoints.length);
      expect(validateManifest(model.manifest)).toBe(true);
      const report = await validateParabotModel(model);
      expect(report.ok).toBe(true);
    } finally {
      model.dispose();
    }
  });

  it('supports inline proc-mesh/1 parts and preserveAuthoredMaterials external GLB parts through the same contract', async () => {
    ensureNodeFileReader();
    const catalog = await loadStarterKit('biped-bot');

    const podPart: ParabotPartDef = {
      schema: 'parabot-part/1',
      id: 'shoulder-missile-pod-l',
      label: 'Procedural Shoulder Missile Pod (L)',
      domain: 'robot',
      families: ['biped-bot'],
      slot: 'hardpoint_shoulder_l',
      attachTo: 'hardpoint_shoulder_l',
      source: {
        kind: 'proc-mesh',
        recipe: {
          schema: 'proc-mesh/1',
          name: 'shoulder_missile_pod',
          parts: [
            {
              id: 'pod_box',
              kind: 'bevel-box',
              size: [0.14, 0.12, 0.18],
              bevel: 0.015,
              position: [0, 0.06, 0],
              materialZone: 'primaryArmor',
            },
            {
              id: 'sensor_strip',
              kind: 'extrude-plate',
              contour: [
                [-0.04, -0.015],
                [0.04, -0.015],
                [0.04, 0.015],
                [-0.04, 0.015],
              ],
              thickness: 0.012,
              position: [0, 0.09, 0.092],
              materialZone: 'emissiveOptics',
            },
          ],
        },
      },
      mountTransform: { position: [0, 0, 0] },
      childSockets: {},
      materials: { preserveAuthoredMaterials: false, supportsVertexWear: false },
      damage: {
        detachable: true,
        roleTag: 'weapon',
        armorTier: 'light',
        hpRatio: 0.1,
        cascadeChildren: false,
        debrisMode: 'whole-subtree',
        massKg: 3.0,
      },
    };
    catalog.registerPart(podPart);

    const extBuilt = buildProcMesh({
      schema: 'proc-mesh/1',
      name: 'custom_back_pack',
      parts: [
        {
          id: 'custom_plate',
          kind: 'bevel-box',
          size: [0.22, 0.18, 0.06],
          bevel: 0.012,
          material: { color: '#ff00aa', metalness: 0.9, roughness: 0.15 },
        },
      ],
    });
    const extGlb = await exportProcMeshGLB(extBuilt);
    extBuilt.dispose();

    const extPart: ParabotPartDef = {
      schema: 'parabot-part/1',
      id: 'custom-back-shield',
      label: 'Custom Authored Back Shield',
      domain: 'robot',
      families: ['biped-bot'],
      slot: 'armor_chest_back',
      attachTo: 'armor_chest_back',
      source: { kind: 'glb', uri: 'custom-back-shield.glb', compiler: 'external' },
      mountTransform: { position: [0, 0, -0.03] },
      childSockets: {},
      materials: { preserveAuthoredMaterials: true, supportsVertexWear: false },
      damage: {
        detachable: true,
        roleTag: 'armor',
        armorTier: 'heavy',
        hpRatio: 0.15,
        cascadeChildren: false,
        debrisMode: 'whole-subtree',
        massKg: 5.0,
      },
    };
    catalog.registerPart(extPart, extGlb);

    const recipe = createDefaultRecipe('biped-bot', catalog, { id: 'hybrid-sources-bot' });
    recipe.slots.hardpoint_shoulder_l = { partId: 'shoulder-missile-pod-l' };
    recipe.slots.armor_chest_back = { partId: 'custom-back-shield' };

    const model = await assembleParabot(recipe, catalog);
    try {
      expect(model.manifest.crowd.drawCallCount).toBe(3);
      expect(model.manifest.crowd.meshes.some((m) => m.materialBucket === 'custom')).toBe(true);
      const report = await validateParabotModel(model);
      expect(report.ok).toBe(true);
    } finally {
      model.dispose();
    }
  });

  it('handles armor-stripping weakpoint exposure, both limb-detach orders, and exact rotated-bone debris math', async () => {
    const catalog = await loadAllStarterKits();

    const botRecipe = createDefaultRecipe('biped-bot', catalog, { id: 'damage-test-bot' });
    botRecipe.slots.arm_lower_r = { partId: 'forearm-cannon-r' };
    delete botRecipe.slots.hand_r;

    const bot = await assembleParabot(botRecipe, catalog);
    try {
      expect(bot.isWeakpointExposed('core_chest')).toBe(false);
      const chestStrip = bot.detachPart('armor_chest_front');
      expect(chestStrip.newlyExposedWeakpoints).toEqual(['core_chest']);
      expect(bot.isWeakpointExposed('core_chest')).toBe(true);
      expect(bot.isPartVisible(chestStrip.detachedPartId)).toBe(false);

      const upperR = bot.manifest.parts.find((p) => p.slot === 'arm_upper_r')!;
      const lowerR = bot.manifest.parts.find((p) => p.slot === 'arm_lower_r')!;
      const pauldronR = bot.manifest.parts.find((p) => p.slot === 'pauldron_r')!;
      const elbowStumpId = lowerR.damage!.revealStumpPartId!;
      const shoulderStumpId = upperR.damage!.revealStumpPartId!;
      expect(elbowStumpId).toBeTypeOf('number');
      expect(shoulderStumpId).toBeTypeOf('number');
      expect(bot.isPartVisible(elbowStumpId)).toBe(false);
      expect(bot.isPartVisible(shoulderStumpId)).toBe(false);

      // Order A: intact whole-arm detach while elbow is bent 45 deg
      const rForearmBone = bot.boneByName.get('mixamorig:RightForeArm')!;
      const savedForearmQ = rForearmBone.quaternion.clone();
      rForearmBone.quaternion.multiply(new Quaternion().setFromEuler(new Euler(Math.PI / 4, 0, 0))).normalize();
      bot.root.updateMatrixWorld(true);

      const cannonSlice = lowerR.slices[0];
      const opaqueMesh = bot.skinnedMeshes.find((m) => m.name === cannonSlice.meshName)!;
      const posAttr = opaqueMesh.geometry.getAttribute('position');
      const vBind = new Vector3(
        posAttr.getX(cannonSlice.vertexStart),
        posAttr.getY(cannonSlice.vertexStart),
        posAttr.getZ(cannonSlice.vertexStart),
      );
      const forearmIdx = bot.bones.indexOf(rForearmBone);
      const expectedLiveWorld = vBind
        .clone()
        .applyMatrix4(bot.skeleton.boneInverses[forearmIdx])
        .applyMatrix4(rForearmBone.matrixWorld);

      const wholeArmDetach = bot.detachPart(upperR.partId);
      expect(wholeArmDetach.debrisPartIds).toContain(upperR.partId);
      expect(wholeArmDetach.debrisPartIds).toContain(lowerR.partId);
      expect(wholeArmDetach.debrisPartIds).toContain(pauldronR.partId);
      expect(wholeArmDetach.debrisPartIds).not.toContain(elbowStumpId);
      expect(wholeArmDetach.revealedStumpPartId).toBe(shoulderStumpId);
      expect(bot.isPartVisible(shoulderStumpId)).toBe(true);
      expect(bot.isPartVisible(elbowStumpId)).toBe(false);

      expect(wholeArmDetach.debris.length).toBe(1);
      const debrisPiece = wholeArmDetach.debris[0];
      const dPos = debrisPiece.mesh.geometry.getAttribute('position');
      let minDist = Infinity;
      const tmp = new Vector3();
      for (let i = 0; i < dPos.count; i++) {
        tmp.set(dPos.getX(i), dPos.getY(i), dPos.getZ(i)).applyMatrix4(debrisPiece.worldMatrix);
        const dist = tmp.distanceTo(expectedLiveWorld);
        if (dist < minDist) minDist = dist;
      }
      expect(minDist).toBeLessThan(1e-4);
      debrisPiece.mesh.geometry.dispose();

      // Order B: detach forearm first -> then detach upper arm
      rForearmBone.quaternion.copy(savedForearmQ);
      bot.root.updateMatrixWorld(true);
      bot.repairAll();
      const forearmDetach = bot.detachPart(lowerR.partId);
      expect(forearmDetach.debrisPartIds).toEqual([lowerR.partId]);
      expect(forearmDetach.revealedStumpPartId).toBe(elbowStumpId);
      expect(bot.isPartVisible(elbowStumpId)).toBe(true);
      for (const d of forearmDetach.debris) d.mesh.geometry.dispose();

      const upperAfterForearm = bot.detachPart(upperR.partId);
      expect(upperAfterForearm.debrisPartIds).toContain(upperR.partId);
      expect(upperAfterForearm.debrisPartIds).toContain(pauldronR.partId);
      expect(upperAfterForearm.debrisPartIds).toContain(elbowStumpId);
      expect(upperAfterForearm.debrisPartIds).not.toContain(lowerR.partId);
      expect(bot.isPartVisible(elbowStumpId)).toBe(false);
      expect(bot.isPartVisible(shoulderStumpId)).toBe(true);
      for (const d of upperAfterForearm.debris) d.mesh.geometry.dispose();
    } finally {
      bot.dispose();
    }

    const bugRecipe = createDefaultRecipe('hexapod-bug', catalog, { id: 'damage-test-bug' });
    const bug = await assembleParabot(bugRecipe, catalog);
    try {
      expect(bug.isWeakpointExposed('core_thorax_sac')).toBe(false);
      const carapaceStrip = bug.detachPart('carapace_dorsal');
      expect(carapaceStrip.newlyExposedWeakpoints).toEqual(['core_thorax_sac']);
      expect(bug.isWeakpointExposed('core_thorax_sac')).toBe(true);
      for (const d of carapaceStrip.debris) d.mesh.geometry.dispose();

      const legDetach = bug.detachPart('leg_01_upper_l');
      expect(legDetach.debrisPartIds.length).toBeGreaterThanOrEqual(3);
      expect(legDetach.revealedStumpPartId).toBeTypeOf('number');
      expect(bug.isPartVisible(legDetach.revealedStumpPartId!)).toBe(true);
      for (const d of legDetach.debris) d.mesh.geometry.dispose();
    } finally {
      bug.dispose();
    }
  });
});
