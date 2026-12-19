import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv2020 from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';
import {
  AnimationMixer,
  Euler,
  Quaternion,
  Vector3,
} from 'three';
import {
  ensureBuiltinCreatureClipBackends,
  generateCreatureClips,
  loadGlbAsset,
  type AuditGlbReport,
  type CreatureClipSpec,
} from '@asset-studio/motion';
import { buildProcMesh, exportProcMeshGLB } from '@asset-studio/proc-mesh';
import {
  applyParabotPelvisBias,
  assembleParabot,
  bindClipToParabot,
  buildBuiltinClipsForParabot,
  buildFpsClipsForParabot,
  buildStumpCapGeometry,
  buildTwoHalfJointGeometry,
  createDefaultRecipe,
  exportParabotGLB,
  getAuthoredParabotClipPack,
  getBundledClipPackGlb,
  loadAllStarterKits,
  loadBundledStarterKits,
  loadStarterKit,
  mirrorParabotClipX,
  PARABOT_JOINT_STYLE_IDS,
  resolveParabotLocomotionState,
  parseGlbBinary,
  randomizeRecipe,
  validateParabotGlb,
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

/**
 * Returns the real Motion Builder `mixamo-22` shared clip-pack GLB (`Standing-Idle`, `Walk`, `Wave`, `Point`),
 * baked from `docs/motion/specs/*.motion.json` (independent of any assembled Parabot skeleton).
 */
async function buildIndependentHumanoidSharedPackGlb(): Promise<ArrayBuffer> {
  return getBundledClipPackGlb('biped-bot');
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
          idle: 'Standing-Idle',
          walk: 'Walk',
          wave: 'Wave',
          point: 'Point',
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
        'Crawl',
        'Limp',
        'Point',
        'Standing-Idle',
        'Walk',
        'Wave',
      ]);

      // Play all real Motion Builder shared-pack clips directly onto the assembled biped-bot via AnimationMixer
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

      expect(measurePeakAngleDelta('Standing-Idle', 'mixamorig:Spine', restSpineQ)).toBeGreaterThan(0.5);
      expect(measurePeakAngleDelta('Walk', 'mixamorig:LeftUpLeg', restLeftLegQ)).toBeGreaterThan(12.0);
      expect(measurePeakAngleDelta('Wave', 'mixamorig:RightArm', restRightArmQ)).toBeGreaterThan(20.0);

      // Reset pose cleanly before export
      mixer.stopAllAction();
      model.skeleton.pose();
      model.root.updateMatrixWorld(true);

      // Export merged GLB embedding the real Motion Builder clips and run full auditGlbAnimation
      const exported = await exportParabotGLB(model, {
        exportMode: 'merged',
        animations: await buildBuiltinClipsForParabot(model),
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
      expect(audit.clips.map((c) => c.name).sort()).toEqual([
        'Crawl',
        'Limp',
        'Point',
        'Standing-Idle',
        'Walk',
        'Wave',
      ]);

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

  it('honors authored bone-local hitboxes and debrisPivotLocal under unit and non-uniform slot scaling (regressions R11941-3, R11941-11)', async () => {
    const validateManifest = await loadSchemaValidator('parabot-manifest.schema.json');
    const catalog = await loadStarterKit('biped-bot');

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

    // Unit scale: verbatim preservation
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

    // Non-uniform slot scale [2, 1, 1] along character X (= bone-local +Y for mixamorig:LeftArm)
    const scaledRecipe = createDefaultRecipe('biped-bot', catalog, { id: 'scaled-hitbox-bot' });
    scaledRecipe.slots.arm_upper_l = { partId: 'arm-upper-capsule-l', scale: [2, 1, 1] };
    const scaledModel = await assembleParabot(scaledRecipe, catalog);
    try {
      expect(validateManifest(scaledModel.manifest)).toBe(true);
      const armPart = scaledModel.manifest.parts.find((p) => p.slot === 'arm_upper_l')!;
      expect(armPart.collider.shape).toBe('capsule');
      expect(armPart.collider.center[0]).toBeCloseTo(0, 5);
      expect(armPart.collider.center[1]).toBeCloseTo(0.3, 5);
      expect(armPart.collider.center[2]).toBeCloseTo(0, 5);
      expect(armPart.collider.height).toBeCloseTo(0.56, 5);
      expect(armPart.collider.radius).toBeCloseTo(0.055, 5);
      expect(armPart.debrisPivotLocal[0]).toBeCloseTo(0, 5);
      expect(armPart.debrisPivotLocal[1]).toBeCloseTo(0.3, 5);
      expect(armPart.debrisPivotLocal[2]).toBeCloseTo(0, 5);
    } finally {
      scaledModel.dispose();
    }

    // Regression R11941-13: Rotated authored box under non-uniform slot scaling [2, 1, 1] must contain 100% of all 8 transformed corners!
    const rotatedBoxArm: ParabotPartDef = {
      ...structuredClone(origEntry.part),
      id: 'arm-upper-rotbox-l',
      mirrorable: false,
      collider: {
        shape: 'box',
        center: [0, 0.15, 0],
        halfExtents: [0.02, 0.12, 0.02],
        rotationDeg: [0, 0, 45],
      },
      damage: {
        ...structuredClone(origEntry.part.damage),
        debrisPivotLocal: [0, 0.15, 0],
      },
    };
    catalog.registerPart(rotatedBoxArm, origEntry.glbBuffer!);

    const rotRecipe = createDefaultRecipe('biped-bot', catalog, { id: 'rotated-box-scaled-bot' });
    rotRecipe.slots.arm_upper_l = { partId: 'arm-upper-rotbox-l', scale: [2, 1, 1] };
    const rotModel = await assembleParabot(rotRecipe, catalog);
    try {
      expect(validateManifest(rotModel.manifest)).toBe(true);
      expect((await validateParabotModel(rotModel)).ok).toBe(true);

      const armPart = rotModel.manifest.parts.find((p) => p.slot === 'arm_upper_l')!;
      expect(armPart.collider.shape).toBe('box');
      expect(armPart.collider.center[1]).toBeCloseTo(0.3, 5);

      // Verify ALL 8 authored corners transformed by bone-local scale diag(1, 2, 1) lie strictly inside the emitted box!
      const DEG = Math.PI / 180;
      const qOrig = new Quaternion().setFromEuler(new Euler(0, 0, 45 * DEG, 'XYZ'));
      const qEmit = armPart.collider.rotationDeg
        ? new Quaternion().setFromEuler(
            new Euler(
              armPart.collider.rotationDeg[0] * DEG,
              armPart.collider.rotationDeg[1] * DEG,
              armPart.collider.rotationDeg[2] * DEG,
              'XYZ',
            ),
          )
        : new Quaternion();
      const invQEmit = qEmit.clone().invert();
      const [ehx, ehy, ehz] = armPart.collider.halfExtents!;
      for (const sx of [-1, 1]) {
        for (const sy of [-1, 1]) {
          for (const sz of [-1, 1]) {
            // Corner in bone-local relative to authored center, rotated 45 deg Z, then scaled by bone-local diag(1, 2, 1)
            const c = new Vector3(sx * 0.02, sy * 0.12, sz * 0.02).applyQuaternion(qOrig);
            c.y *= 2;
            const localInEmit = c.clone().applyQuaternion(invQEmit);
            expect(Math.abs(localInEmit.x)).toBeLessThanOrEqual(ehx + 1e-5);
            expect(Math.abs(localInEmit.y)).toBeLessThanOrEqual(ehy + 1e-5);
            expect(Math.abs(localInEmit.z)).toBeLessThanOrEqual(ehz + 1e-5);
          }
        }
      }
    } finally {
      rotModel.dispose();
    }

    // Regression R11941-14: Tilted capsule, obliquely scaled sphere, and rolled untilted capsule containment!
    const DEG = Math.PI / 180;
    const sampleCapsuleSurface = (r: number, h: number): Vector3[] => {
      const halfCyl = Math.max(0, h * 0.5 - r);
      const pts: Vector3[] = [];
      for (const endSign of [-1, 1]) {
        for (let i = 0; i <= 6; i++) {
          const phi = (i / 6) * (Math.PI / 2);
          const y = endSign * (halfCyl + r * Math.sin(phi));
          const ringR = r * Math.cos(phi);
          for (let j = 0; j < 12; j++) {
            const th = (j / 12) * Math.PI * 2;
            pts.push(new Vector3(ringR * Math.cos(th), y, ringR * Math.sin(th)));
          }
        }
      }
      return pts;
    };
    const pointDistToCapsuleSpine = (
      pt: Vector3,
      col: { radius?: number; height?: number; axis?: 'x' | 'y' | 'z'; rotationDeg?: [number, number, number] },
    ): number => {
      const r = col.radius!;
      const halfCyl = Math.max(0, col.height! * 0.5 - r);
      const baseAx =
        col.axis === 'x' ? new Vector3(1, 0, 0) : col.axis === 'z' ? new Vector3(0, 0, 1) : new Vector3(0, 1, 0);
      const q = col.rotationDeg
        ? new Quaternion().setFromEuler(
            new Euler(col.rotationDeg[0] * DEG, col.rotationDeg[1] * DEG, col.rotationDeg[2] * DEG, 'XYZ'),
          )
        : new Quaternion();
      const axDir = baseAx.applyQuaternion(q).normalize();
      const t = Math.max(-halfCyl, Math.min(halfCyl, pt.dot(axDir)));
      return pt.distanceTo(axDir.clone().multiplyScalar(t));
    };

    // Case 1: Tilted capsule (mountTransform.rotationDeg = [0, 0, 45], slot scale = [2, 1, 1])
    const tiltedCapArm: ParabotPartDef = {
      ...structuredClone(origEntry.part),
      id: 'arm-upper-tilted-cap-l',
      mirrorable: false,
      mountTransform: { position: [0, 0, 0], rotationDeg: [0, 0, 45] },
      collider: { shape: 'capsule', center: [0, 0.15, 0], radius: 0.055, height: 0.28, axis: 'y' },
    };
    catalog.registerPart(tiltedCapArm, origEntry.glbBuffer!);
    const tiltedCapRecipe = createDefaultRecipe('biped-bot', catalog, { id: 'tilted-cap-bot' });
    tiltedCapRecipe.slots.arm_upper_l = { partId: 'arm-upper-tilted-cap-l', scale: [2, 1, 1] };
    const tiltedCapModel = await assembleParabot(tiltedCapRecipe, catalog);
    try {
      const armPart = tiltedCapModel.manifest.parts.find((p) => p.slot === 'arm_upper_l')!;
      const armBone = tiltedCapModel.boneByName.get('mixamorig:LeftArm')!;
      tiltedCapModel.root.updateMatrixWorld(true);
      const bQ = armBone.getWorldQuaternion(new Quaternion());
      const invBQ = bQ.clone().invert();
      const partQ = new Quaternion().setFromEuler(new Euler(0, 0, 45 * DEG, 'XYZ'));
      const invPartQ = partQ.clone().invert();
      const sVec = new Vector3(2, 1, 1);

      expect(armPart.collider.radius).toBeCloseTo(0.11, 4);
      for (const localPt of sampleCapsuleSurface(0.055, 0.28)) {
        const transformed = localPt
          .clone()
          .applyQuaternion(bQ)
          .applyQuaternion(invPartQ)
          .multiply(sVec)
          .applyQuaternion(partQ)
          .applyQuaternion(invBQ);
        expect(pointDistToCapsuleSpine(transformed, armPart.collider)).toBeLessThanOrEqual(
          armPart.collider.radius! + 1e-4,
        );
      }
    } finally {
      tiltedCapModel.dispose();
    }

    // Case 2: Obliquely scaled sphere (mountTransform.rotationDeg = [0, 0, 45], slot scale = [2, 1, 1], r = 0.055 -> 0.110)
    const tiltedSphereArm: ParabotPartDef = {
      ...structuredClone(origEntry.part),
      id: 'arm-upper-tilted-sphere-l',
      mirrorable: false,
      mountTransform: { position: [0, 0, 0], rotationDeg: [0, 0, 45] },
      collider: { shape: 'sphere', center: [0, 0.15, 0], radius: 0.055 },
    };
    catalog.registerPart(tiltedSphereArm, origEntry.glbBuffer!);
    const tiltedSphereRecipe = createDefaultRecipe('biped-bot', catalog, { id: 'tilted-sphere-bot' });
    tiltedSphereRecipe.slots.arm_upper_l = { partId: 'arm-upper-tilted-sphere-l', scale: [2, 1, 1] };
    const tiltedSphereModel = await assembleParabot(tiltedSphereRecipe, catalog);
    try {
      const armPart = tiltedSphereModel.manifest.parts.find((p) => p.slot === 'arm_upper_l')!;
      expect(armPart.collider.shape).toBe('sphere');
      expect(armPart.collider.radius).toBeCloseTo(0.11, 4);
    } finally {
      tiltedSphereModel.dispose();
    }

    // Case 3: Rolled untilted capsule (slot scale = [1, 2, 1], rotationDeg = [0, 45, 0] around unchanged Y axis -> r = 0.110)
    const rolledCapArm: ParabotPartDef = {
      ...structuredClone(origEntry.part),
      id: 'arm-upper-rolled-cap-l',
      mirrorable: false,
      collider: {
        shape: 'capsule',
        center: [0, 0.15, 0],
        radius: 0.055,
        height: 0.28,
        axis: 'y',
        rotationDeg: [0, 45, 0],
      },
    };
    catalog.registerPart(rolledCapArm, origEntry.glbBuffer!);
    const rolledCapRecipe = createDefaultRecipe('biped-bot', catalog, { id: 'rolled-cap-bot' });
    rolledCapRecipe.slots.arm_upper_l = { partId: 'arm-upper-rolled-cap-l', scale: [1, 2, 1] };
    const rolledCapModel = await assembleParabot(rolledCapRecipe, catalog);
    try {
      const armPart = rolledCapModel.manifest.parts.find((p) => p.slot === 'arm_upper_l')!;
      expect(armPart.collider.shape).toBe('capsule');
      expect(armPart.collider.radius).toBeCloseTo(0.11, 4);
      const armBone = rolledCapModel.boneByName.get('mixamorig:LeftArm')!;
      rolledCapModel.root.updateMatrixWorld(true);
      const bQ = armBone.getWorldQuaternion(new Quaternion());
      const invBQ = bQ.clone().invert();
      const sVec = new Vector3(1, 2, 1);
      for (const localPt of sampleCapsuleSurface(0.055, 0.28)) {
        const transformed = localPt.clone().applyQuaternion(bQ).multiply(sVec).applyQuaternion(invBQ);
        expect(pointDistToCapsuleSpine(transformed, armPart.collider)).toBeLessThanOrEqual(
          armPart.collider.radius! + 1e-4,
        );
      }
    } finally {
      rolledCapModel.dispose();
    }
  });

  it('validates split-assembled models immediately before export (regression R11941-9)', async () => {
    const validateManifest = await loadSchemaValidator('parabot-manifest.schema.json');
    const catalog = await loadStarterKit('biped-bot');
    const recipe = createDefaultRecipe('biped-bot', catalog, { id: 'split-assembled-bot' });
    recipe.slots.arm_lower_r = { partId: 'forearm-cannon-r' };
    delete recipe.slots.hand_r;

    const splitModel = await assembleParabot(recipe, catalog, { exportMode: 'split' });
    try {
      expect(splitModel.manifest.exportMode).toBe('split');
      expect(validateManifest(splitModel.manifest)).toBe(true);
      const preExportReport = await validateParabotModel(splitModel);
      if (!preExportReport.ok) {
        throw new Error(`split pre-export validation failed: ${JSON.stringify(preExportReport.issues, null, 2)}`);
      }
      expect(preExportReport.ok).toBe(true);

      // Exporting a split-assembled model in merged mode also produces a valid merged manifest/GLB
      const mergedFromSplit = await exportParabotGLB(splitModel, { exportMode: 'merged' });
      expect(mergedFromSplit.manifest.exportMode).toBe('merged');
      expect(mergedFromSplit.drawCallCount).toBeLessThanOrEqual(2);
      expect(validateManifest(mergedFromSplit.manifest)).toBe(true);
      const mergedReport = await validateParabotModel(splitModel, {
        glb: mergedFromSplit.glb,
        manifest: mergedFromSplit.manifest,
      });
      expect(mergedReport.ok).toBe(true);
    } finally {
      splitModel.dispose();
    }
  });

  it('rejects visibly detached shoulders (+0.10m), fractional part IDs (+0.25), cross-bone triangles, and misassigned slice part IDs (regressions R11941-2, R11941-7, R11941-8)', async () => {
    const catalog = await loadStarterKit('biped-bot');
    const recipe = createDefaultRecipe('biped-bot', catalog, { id: 'validator-mutation-bot' });
    const model = await assembleParabot(recipe, catalog);

    try {
      const cleanReport = await validateParabotModel(model);
      if (!cleanReport.ok) {
        throw new Error(`clean model failed validation: ${JSON.stringify(cleanReport.issues, null, 2)}`);
      }
      expect(cleanReport.ok).toBe(true);

      const armPart = model.manifest.parts.find((p) => p.slot === 'arm_upper_l')!;
      const armSlice = armPart.slices[0];
      const opaqueMesh = model.skinnedMeshes.find((m) => m.name === armSlice.meshName)!;

      // Mutation 1 (R11941-7): Shift arm_upper_l's slice vertices ONLY +0.10 m along X (visibly detached ~25.8mm gap!)
      const posAttr = opaqueMesh.geometry.getAttribute('position');
      const savedX: number[] = [];
      for (let v = armSlice.vertexStart; v < armSlice.vertexStart + armSlice.vertexCount; v++) {
        savedX.push(posAttr.getX(v));
        posAttr.setX(v, posAttr.getX(v) + 0.1);
      }
      const detachedShoulderReport = await validateParabotModel(model);
      expect(detachedShoulderReport.ok).toBe(false);
      expect(detachedShoulderReport.issues.some((i) => i.code === 'FLOATING_PART_GEOMETRY')).toBe(true);
      expect(detachedShoulderReport.stats.maxSocketGapM).toBeGreaterThan(0.02);

      // Restore positions
      for (let i = 0; i < savedX.length; i++) {
        posAttr.setX(armSlice.vertexStart + i, savedX[i]);
      }

      // Mutation 2 (R11941-8): Fractional _PARABOT_PART_ID (+0.25) must NOT round into a valid integer ID
      const pidAttr = opaqueMesh.geometry.getAttribute('_PARABOT_PART_ID');
      const vCorrupt = armSlice.vertexStart;
      const origPid = pidAttr.getX(vCorrupt);
      pidAttr.setX(vCorrupt, origPid + 0.25);

      const fracReport = await validateParabotModel(model);
      expect(fracReport.ok).toBe(false);
      const fracCodes = new Set(fracReport.issues.map((i) => i.code));
      expect(fracCodes.has('NON_INTEGER_PART_ID')).toBe(true);
      expect(fracCodes.has('SLICE_PART_ID_MISMATCH')).toBe(true);
      pidAttr.setX(vCorrupt, origPid);

      // Mutation 3 (R11941-2): Corrupt ONE vertex of an indexed triangle to another valid bone and another valid partId
      const siAttr = opaqueMesh.geometry.getAttribute('skinIndex');
      const origBone = siAttr.getX(vCorrupt);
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

      // Mutation 4 (R11941-12): Invalid negative box halfExtent & non-positive weakpoint radius must fail validation!
      const savedHalfX = armPart.collider.halfExtents![0];
      armPart.collider.halfExtents![0] = -0.01;
      const badBoxReport = await validateParabotModel(model);
      expect(badBoxReport.ok).toBe(false);
      expect(badBoxReport.issues.some((i) => i.code === 'INVALID_COLLIDER')).toBe(true);
      armPart.collider.halfExtents![0] = savedHalfX;

      const wp = model.manifest.weakpoints[0];
      const savedWpRad = wp.collider.radius!;
      wp.collider.radius = 0;
      const badWpReport = await validateParabotModel(model);
      expect(badWpReport.ok).toBe(false);
      expect(badWpReport.issues.some((i) => i.code === 'INVALID_COLLIDER')).toBe(true);
      wp.collider.radius = savedWpRad;
      expect((await validateParabotModel(model)).ok).toBe(true);
    } finally {
      model.dispose();
    }
  });

  it('preserves full 4x4 mount and compound child socket frame rotations in compile_sand3d_part.py (regressions R11941-6, R11941-10)', async () => {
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
    bar = s3d.box("bar", 0.30, 0.04, 0.04)
    s3d.at(bar, x=0.15, z=-0.02)
    tag_zone(bar, "primaryArmor")
    mount_frame = s3d.Frame((0.0, 0.0, 0.0)).turn(rz=90)
    child_frame = s3d.Frame((0.30, 0.0, 0.0)).turn(rz=90).turn(rx=25).turn(ry=35)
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
      const sock = partJson.childSockets.elbow_l;
      expect(sock.position[0]).toBeCloseTo(0, 4);
      expect(sock.position[1]).toBeCloseTo(0, 4);
      expect(sock.position[2]).toBeCloseTo(0.3, 4);
      expect(sock.rotationDeg).toBeDefined();

      // Reconstruct the 3x3 basis in Three.js using the exact Euler('XYZ') convention used by assembler.ts
      const DEG = Math.PI / 180;
      const qThree = new Quaternion().setFromEuler(
        new Euler(sock.rotationDeg![0] * DEG, sock.rotationDeg![1] * DEG, sock.rotationDeg![2] * DEG, 'XYZ'),
      );
      // Expected glTF relative rotation for Blender `turn(rx=25).turn(ry=35)`:
      // Blender X -> glTF X, Blender Y -> glTF -Z, Blender Z -> glTF Y
      // So Blender intrinsic Rx(25) * Ry(35) equals glTF intrinsic Rx(25) * Rz(-35)!
      const qExpected = new Quaternion()
        .setFromAxisAngle(new Vector3(1, 0, 0), 25 * DEG)
        .multiply(new Quaternion().setFromAxisAngle(new Vector3(0, 0, -1), 35 * DEG));

      for (const axis of [new Vector3(1, 0, 0), new Vector3(0, 1, 0), new Vector3(0, 0, 1)]) {
        const got = axis.clone().applyQuaternion(qThree);
        const exp = axis.clone().applyQuaternion(qExpected);
        expect(got.distanceTo(exp)).toBeLessThan(1e-3);
      }

      // Compiler must NOT emit fake mesh-space collider when unauthored
      expect(partJson.collider).toBeUndefined();
      expect(partJson.damage.debrisPivotLocal).toBeUndefined();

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

  it('validateParabotGlb validates standalone merged and split GLBs without a live model', async () => {
    const catalog = await loadAllStarterKits();
    const recipe = createDefaultRecipe('biped-bot', catalog, { id: 'standalone-glb-test' });
    const bot = await assembleParabot(recipe, catalog);
    try {
      const merged = await exportParabotGLB(bot, { exportMode: 'merged' });
      const mergedReport = await validateParabotGlb(merged.glb, { rig: 'mixamo-22', runMotionAudit: false });
      expect(mergedReport.ok).toBe(true);
      expect(mergedReport.stats.maxWeightsPerVertex).toBe(1);
      expect(mergedReport.stats.boneCount).toBe(22);

      const badRig = await validateParabotGlb(merged.glb, { rig: 'creature-v1', runMotionAudit: false });
      expect(badRig.ok).toBe(false);
      expect(badRig.issues.some((i) => i.code === 'RIG_PROFILE_MISMATCH')).toBe(true);

      const split = await exportParabotGLB(bot, { exportMode: 'split' });
      const splitReport = await validateParabotGlb(split.glb, { runMotionAudit: false });
      expect(splitReport.ok).toBe(true);
    } finally {
      bot.dispose();
    }
  });

  it('loadBundledStarterKits + buildBuiltinClipsForParabot work zero-server for biped-bot and hexapod-bug', async () => {
    const browserCatalog = loadBundledStarterKits();
    expect(browserCatalog.listParts({ includeMirrors: false }).length).toBe(30);

    for (const family of ['biped-bot', 'hexapod-bug'] as const) {
      const recipe = createDefaultRecipe(family, browserCatalog, { id: `bundled-${family}` });
      const model = await assembleParabot(recipe, browserCatalog);
      try {
        const clips = await buildBuiltinClipsForParabot(model);
        for (const c of clips) {
          expect(['Idle_Breathing', 'Walk_Cycle', 'Wave_Greeting', 'Jump_Hop', 'Combat_Strike']).not.toContain(c.name);
        }
        if (family === 'biped-bot') {
          expect(clips.map((c) => c.name).sort()).toEqual([
            'Crawl',
            'Limp',
            'Point',
            'Standing-Idle',
            'Walk',
            'Wave',
          ]);
        } else {
          expect(clips.map((c) => c.name).sort()).toEqual([
            'Bite',
            'Crawl',
            'Drag_Rear',
            'Idle',
            'Limp',
            'Threat',
            'Walk',
          ]);
          // Regression guard: ensure Mesh2Motion spider clips actually articulate all 6 hexapod legs
          // with realistic grounded pelvis bob (not stiff legs + huge pelvis warp).
          const walkClip = clips.find((c) => c.name === 'Walk')!;
          const threatClip = clips.find((c) => c.name === 'Threat')!;
          const mixer = new AnimationMixer(model.root);
          const wp = new Vector3();
          const boneByName = new Map(model.bones.map((b) => [b.name, b]));
          const restFemurQ = new Map<string, Quaternion>();
          for (const p of ['01', '02', '03']) {
            for (const s of ['l', 'r']) {
              const nm = `leg_${p}_femur_${s}`;
              restFemurQ.set(nm, boneByName.get(nm)!.quaternion.clone());
            }
          }
          const walkAction = mixer.clipAction(walkClip);
          walkAction.play();
          let minPelvisY = Infinity;
          let maxPelvisY = -Infinity;
          const maxFemurDeg = new Map<string, number>();
          let maxFrontFootY = 0;
          for (let i = 0; i <= 24; i++) {
            mixer.setTime((i / 24) * walkClip.duration);
            model.root.updateMatrixWorld(true);
            boneByName.get('pelvis')!.getWorldPosition(wp);
            minPelvisY = Math.min(minPelvisY, wp.y);
            maxPelvisY = Math.max(maxPelvisY, wp.y);
            boneByName.get('leg_01_tip_l')!.getWorldPosition(wp);
            maxFrontFootY = Math.max(maxFrontFootY, wp.y);
            for (const [nm, rq] of restFemurQ) {
              const deg = (rq.angleTo(boneByName.get(nm)!.quaternion) * 180) / Math.PI;
              maxFemurDeg.set(nm, Math.max(maxFemurDeg.get(nm) ?? 0, deg));
            }
          }
          walkAction.stop();
          expect(maxPelvisY - minPelvisY).toBeLessThan(0.06);
          expect(maxFrontFootY).toBeGreaterThan(0.08);
          for (const [nm, deg] of maxFemurDeg) {
            expect(deg, `${nm} femur swing in Walk`).toBeGreaterThan(15);
          }

          // Threat clip must rear front legs clearly off the floor without warping pelvis sky-high
          const threatAction = mixer.clipAction(threatClip);
          threatAction.play();
          let maxThreatFrontY = 0;
          let maxThreatPelvisY = -Infinity;
          for (let i = 0; i <= 24; i++) {
            mixer.setTime((i / 24) * threatClip.duration);
            model.root.updateMatrixWorld(true);
            boneByName.get('pelvis')!.getWorldPosition(wp);
            maxThreatPelvisY = Math.max(maxThreatPelvisY, wp.y);
            boneByName.get('leg_01_tip_l')!.getWorldPosition(wp);
            maxThreatFrontY = Math.max(maxThreatFrontY, wp.y);
          }
          threatAction.stop();
          mixer.stopAllAction();
          model.skeleton.pose();
          model.root.updateMatrixWorld(true);
          expect(maxThreatFrontY).toBeGreaterThan(0.25);
          expect(maxThreatPelvisY).toBeLessThan(0.5);
        }
        const exported = await exportParabotGLB(model, { exportMode: 'merged', animations: clips });
        const report = await validateParabotGlb(exported.glb, { runMotionAudit: true });
        expect(report.ok).toBe(true);
      } finally {
        model.dispose();
      }
    }
  });

  it('rejects missing mount sockets and unskinned mesh nodes in standalone GLB validation (regressions R11942-1, R11942-4)', async () => {
    const repackGlb = (jsonObj: Record<string, unknown>, bin: Uint8Array): ArrayBuffer => {
      const jsonRaw = Buffer.from(JSON.stringify(jsonObj), 'utf8');
      const jsonPad = (4 - (jsonRaw.length % 4)) % 4;
      const jsonChunkLen = jsonRaw.length + jsonPad;
      const binPad = (4 - (bin.byteLength % 4)) % 4;
      const binChunkLen = bin.byteLength + binPad;
      const total = 12 + 8 + jsonChunkLen + 8 + binChunkLen;
      const out = new Uint8Array(total);
      const dv = new DataView(out.buffer);
      dv.setUint32(0, 0x46546c67, true);
      dv.setUint32(4, 2, true);
      dv.setUint32(8, total, true);
      dv.setUint32(12, jsonChunkLen, true);
      dv.setUint32(16, 0x4e4f534a, true);
      out.set(jsonRaw, 20);
      for (let i = 0; i < jsonPad; i++) out[20 + jsonRaw.length + i] = 0x20;
      const binOff = 20 + jsonChunkLen;
      dv.setUint32(binOff, binChunkLen, true);
      dv.setUint32(binOff + 4, 0x004e4942, true);
      out.set(bin, binOff + 8);
      return out.buffer;
    };

    const browserCatalog = loadBundledStarterKits();
    const recipe = createDefaultRecipe('biped-bot', browserCatalog, { id: 'reg-11942-bot' });
    const bot = await assembleParabot(recipe, browserCatalog);
    try {
      const clips = await buildBuiltinClipsForParabot(bot);
      bot.skeleton.pose();
      bot.root.updateMatrixWorld(true);
      const exported = await exportParabotGLB(bot, { exportMode: 'merged', animations: clips });

      // Sanity: unmodified animated GLB passes full validation + motion audit
      const okReport = await validateParabotGlb(exported.glb, { rig: 'mixamo-22', runMotionAudit: true });
      expect(okReport.ok).toBe(true);

      // R11942-1: Deleting the referenced 'waist' socket from asset.extras.parabot must fail seam validation
      const parsed1 = parseGlbBinary(exported.glb);
      const json1 = structuredClone(parsed1.json) as {
        asset?: { extras?: { parabot?: { sockets?: Record<string, unknown> } } };
      };
      delete json1.asset!.extras!.parabot!.sockets!.waist;
      const missingSockGlb = repackGlb(json1 as unknown as Record<string, unknown>, parsed1.bin);
      const sockReport = await validateParabotGlb(missingSockGlb, { runMotionAudit: false });
      expect(sockReport.ok).toBe(false);
      expect(sockReport.issues.some((i) => i.code === 'MISSING_MOUNT_SOCKET' && i.socket === 'waist')).toBe(true);

      // R11942-4: Removing node.skin from parabot_opaque while keeping skins[0] must fail skin binding validation
      const parsed2 = parseGlbBinary(exported.glb);
      const json2 = structuredClone(parsed2.json) as {
        nodes?: Array<{ name?: string; mesh?: number; skin?: number }>;
        meshes?: Array<{ name?: string }>;
      };
      const opaqueMeshIdx = json2.meshes!.findIndex((m) => m.name === 'parabot_opaque');
      expect(opaqueMeshIdx).toBeGreaterThanOrEqual(0);
      const opaqueNode = json2.nodes!.find((n) => n.mesh === opaqueMeshIdx)!;
      expect(opaqueNode).toBeDefined();
      delete opaqueNode.skin;
      const unskinnedGlb = repackGlb(json2 as unknown as Record<string, unknown>, parsed2.bin);
      const skinReport = await validateParabotGlb(unskinnedGlb, { rig: 'mixamo-22', runMotionAudit: true });
      expect(skinReport.ok).toBe(false);
      expect(skinReport.issues.some((i) => i.code === 'GLB_MISSING_SKIN_BINDING')).toBe(true);
    } finally {
      bot.dispose();
    }
  });

  it('preserves embedded PBR image textures losslessly on preserveAuthoredMaterials parts in Node with zero JSON extras bloat', async () => {
    const catalog = loadBundledStarterKits();
    const tinyPng = new Uint8Array([
      137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 31, 21, 196,
      137, 0, 0, 0, 13, 73, 68, 65, 84, 120, 1, 99, 248, 207, 192, 240, 31, 0, 5, 0, 1, 255, 137, 153, 61, 29, 0, 0, 0,
      0, 73, 69, 78, 68, 174, 66, 96, 130,
    ]);

    // Take an existing compiled armor plate GLB and inject an authored baseColorTexture PNG + tex:shared_armor material
    const srcEntry = catalog.getEntry('armor-chest-reactive')!;
    const parsed = parseGlbBinary(srcEntry.glbBuffer!);
    const json = structuredClone(parsed.json) as Record<string, unknown>;
    const align4 = (n: number) => (n + 3) & ~3;
    const imgOff = align4(parsed.bin.length);
    const grown = new Uint8Array(align4(imgOff + tinyPng.length));
    grown.set(parsed.bin, 0);
    grown.set(tinyPng, imgOff);
    const bvs = (json.bufferViews as Array<Record<string, unknown>>) ?? [];
    const bvIdx = bvs.length;
    bvs.push({ buffer: 0, byteOffset: imgOff, byteLength: tinyPng.length });
    json.bufferViews = bvs;
    (json.buffers as Array<{ byteLength: number }>)[0].byteLength = grown.length;
    json.images = [{ name: 'test_armor_tex', mimeType: 'image/png', bufferView: bvIdx }];
    json.samplers = [{ magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497 }];
    json.textures = [{ name: 'test_armor_tex', sampler: 0, source: 0 }];
    const mats = json.materials as Array<Record<string, unknown>>;
    mats[0].name = 'tex:shared_armor';
    mats[0].pbrMetallicRoughness = {
      baseColorFactor: [1, 1, 1, 1],
      baseColorTexture: { index: 0 },
      roughnessFactor: 0.4,
      metallicFactor: 0.3,
    };

    const jsonRaw = Buffer.from(JSON.stringify(json), 'utf8');
    const jPad = (4 - (jsonRaw.length % 4)) % 4;
    const jLen = jsonRaw.length + jPad;
    const total = 12 + 8 + jLen + 8 + grown.length;
    const texPartGlb = new Uint8Array(total);
    const dv = new DataView(texPartGlb.buffer);
    dv.setUint32(0, 0x46546c67, true);
    dv.setUint32(4, 2, true);
    dv.setUint32(8, total, true);
    dv.setUint32(12, jLen, true);
    dv.setUint32(16, 0x4e4f534a, true);
    texPartGlb.set(jsonRaw, 20);
    for (let i = 0; i < jPad; i++) texPartGlb[20 + jsonRaw.length + i] = 0x20;
    dv.setUint32(20 + jLen, grown.length, true);
    dv.setUint32(24 + jLen, 0x004e4942, true);
    texPartGlb.set(grown, 28 + jLen);

    const texPartDef: ParabotPartDef = {
      ...structuredClone(srcEntry.part),
      id: 'tex-armor-chest-reactive',
      materials: { preserveAuthoredMaterials: true, supportsVertexWear: true, zoneMap: {} },
    };
    catalog.registerPart(texPartDef, texPartGlb.buffer);

    const recipe = createDefaultRecipe('biped-bot', catalog, { id: 'textured-test-bot' });
    recipe.slots.armor_chest_front = { partId: 'tex-armor-chest-reactive' };
    const bot = await assembleParabot(recipe, catalog);
    try {
      const exported = await exportParabotGLB(bot, { exportMode: 'merged' });
      const outParsed = parseGlbBinary(exported.glb);
      const outImages = (outParsed.json.images as Array<{ name?: string; mimeType?: string }>) ?? [];
      expect(outImages.some((img) => img.name === 'test_armor_tex' && img.mimeType === 'image/png')).toBe(true);
      const outJsonText = JSON.stringify(outParsed.json);
      expect(outJsonText).not.toContain('__parabotAuthoredTextures');
      const report = await validateParabotGlb(exported.glb, { runMotionAudit: false });
      expect(report.ok).toBe(true);
    } finally {
      bot.dispose();
    }
  });

  it('resolveParabotLocomotionState, applyParabotPelvisBias, and mirrorParabotClipX map missing limbs into crowd-friendly buckets without runtime IK', async () => {
    // 1. Biped-bot bucket progression
    expect(resolveParabotLocomotionState('biped-bot', [])).toMatchObject({
      bucket: 'normal',
      clipName: 'Walk',
      mirrorX: false,
      speedScale: 1,
      survivingLegs: 2,
      canMove: true,
    });
    expect(resolveParabotLocomotionState('biped-bot', ['arm_upper_l'])).toMatchObject({
      bucket: 'normal',
      clipName: 'Walk',
      survivingLegs: 2,
    });
    expect(resolveParabotLocomotionState('biped-bot', ['leg_lower_l'])).toMatchObject({
      bucket: 'limp_l',
      clipName: 'Limp',
      mirrorX: false,
      survivingLegs: 1,
      canMove: true,
    });
    expect(resolveParabotLocomotionState('biped-bot', ['leg_upper_r'])).toMatchObject({
      bucket: 'limp_r',
      clipName: 'Limp',
      mirrorX: true,
      survivingLegs: 1,
      canMove: true,
    });
    expect(
      resolveParabotLocomotionState('biped-bot', ['leg_upper_r'], { bipedOneLegMode: 'crawl' }),
    ).toMatchObject({
      bucket: 'crawl',
      clipName: 'Crawl',
      mirrorX: false,
    });
    expect(resolveParabotLocomotionState('biped-bot', ['leg_upper_l', 'leg_upper_r'])).toMatchObject({
      bucket: 'crawl',
      clipName: 'Crawl',
      survivingLegs: 0,
      canMove: true,
    });
    expect(
      resolveParabotLocomotionState('biped-bot', ['leg_upper_l', 'leg_upper_r', 'arm_upper_l', 'arm_upper_r']),
    ).toMatchObject({
      bucket: 'immobile',
      speedScale: 0,
      canMove: false,
    });

    // 2. Hexapod-bug bucket progression & 2D support-vector pelvis tilt
    const hexIntact = resolveParabotLocomotionState('hexapod-bug', []);
    expect(hexIntact).toMatchObject({ bucket: 'normal', clipName: 'Walk', speedScale: 1, survivingLegs: 6 });

    // Losing 1 front-left leg keeps Walk but drops speed & leans toward (+X left, +Z front)
    const hexMissingFL = resolveParabotLocomotionState('hexapod-bug', ['leg_01_upper_l']);
    expect(hexMissingFL.bucket).toBe('normal');
    expect(hexMissingFL.clipName).toBe('Walk');
    expect(hexMissingFL.speedScale).toBeLessThan(1);
    expect(hexMissingFL.pelvisRollRad).toBeLessThan(0); // negative Z roll drops +X left side
    expect(hexMissingFL.pelvisPitchRad).toBeGreaterThan(0); // positive X pitch drops +Z nose
    expect(hexMissingFL.pelvisDropM).toBeLessThan(0);

    // Losing 2 left legs -> Limp (left-crippled); losing 2 right legs -> Limp mirrored across X
    expect(resolveParabotLocomotionState('hexapod-bug', ['leg_01_upper_l', 'leg_02_lower_l'])).toMatchObject({
      bucket: 'limp_l',
      clipName: 'Limp',
      mirrorX: false,
      survivingLegs: 4,
    });
    expect(resolveParabotLocomotionState('hexapod-bug', ['leg_01_upper_r', 'leg_02_upper_r'])).toMatchObject({
      bucket: 'limp_r',
      clipName: 'Limp',
      mirrorX: true,
      survivingLegs: 4,
    });

    // Losing both rear legs -> Drag_Rear
    expect(resolveParabotLocomotionState('hexapod-bug', ['leg_03_upper_l', 'leg_03_upper_r'])).toMatchObject({
      bucket: 'drag_rear',
      clipName: 'Drag_Rear',
      survivingLegs: 4,
    });

    // Losing both front legs -> scuttle_frontless (Walk pitched nose-down)
    const hexFrontless = resolveParabotLocomotionState('hexapod-bug', ['leg_01_upper_l', 'leg_01_upper_r']);
    expect(hexFrontless).toMatchObject({ bucket: 'scuttle_frontless', clipName: 'Walk', survivingLegs: 4 });
    expect(hexFrontless.pelvisPitchRad).toBeGreaterThan(0.1);

    // Losing an entire side (3 legs on left) or leaving <=2 legs -> Crawl
    expect(
      resolveParabotLocomotionState('hexapod-bug', ['leg_01_upper_l', 'leg_02_upper_l', 'leg_03_upper_l']),
    ).toMatchObject({ bucket: 'crawl', clipName: 'Crawl', survivingLegs: 3, canMove: true });
    expect(
      resolveParabotLocomotionState('hexapod-bug', [
        'leg_01_upper_l',
        'leg_01_upper_r',
        'leg_02_upper_l',
        'leg_02_upper_r',
      ]),
    ).toMatchObject({ bucket: 'crawl', clipName: 'Crawl', survivingLegs: 2, canMove: true });

    // Losing all 6 legs + both forelimbs -> immobile
    expect(
      resolveParabotLocomotionState('hexapod-bug', [
        'leg_01_upper_l', 'leg_01_upper_r',
        'leg_02_upper_l', 'leg_02_upper_r',
        'leg_03_upper_l', 'leg_03_upper_r',
        'forelimb_l', 'forelimb_r',
      ]),
    ).toMatchObject({ bucket: 'immobile', speedScale: 0, canMove: false });

    // 3. applyParabotPelvisBias & mirrorParabotClipX end-to-end on live assembled hexapod & biped
    const catalog = loadBundledStarterKits();
    const bug = await assembleParabot(createDefaultRecipe('hexapod-bug', catalog, { id: 'loco-bug' }), catalog);
    try {
      const pelvis = bug.bones.find((b) => b.name === 'pelvis')!;
      const beforeY = pelvis.position.y;
      const beforeQ = pelvis.quaternion.clone();
      applyParabotPelvisBias(bug, hexMissingFL);
      expect(pelvis.position.y).toBeCloseTo(beforeY + hexMissingFL.pelvisDropM, 4);
      expect(pelvis.quaternion.angleTo(beforeQ)).toBeGreaterThan(0.05);
      bug.skeleton.pose();
      bug.root.updateMatrixWorld(true);

      // Mirror hexapod Limp (limp_l -> Limp_R) and verify clean motion audit!
      const hexPack = await getAuthoredParabotClipPack('hexapod-bug');
      const rawLimp = hexPack.clips.find((c) => c.name === 'Limp')!;
      const mirroredLimp = mirrorParabotClipX(rawLimp, { name: 'Limp_R' });
      expect(mirroredLimp.tracks.some((t) => t.name === 'leg_01_femur_r.quaternion')).toBe(true);
      const boundMirrored = bindClipToParabot(bug, mirroredLimp, { sourceRestRootY: hexPack.restRootY });
      const exported = await exportParabotGLB(bug, { exportMode: 'merged', animations: [boundMirrored] });
      const report = await validateParabotGlb(exported.glb, { runMotionAudit: true });
      expect(report.ok).toBe(true);
    } finally {
      bug.dispose();
    }

    const bot = await assembleParabot(createDefaultRecipe('biped-bot', catalog, { id: 'loco-bot' }), catalog);
    try {
      const botPack = await getAuthoredParabotClipPack('biped-bot');
      const rawLimp = botPack.clips.find((c) => c.name === 'Limp')!;
      const mirroredLimp = mirrorParabotClipX(rawLimp, { name: 'Limp_R' });
      expect(mirroredLimp.tracks.some((t) => t.name.includes('RightUpLeg'))).toBe(true);
      const boundMirrored = bindClipToParabot(bot, mirroredLimp, { sourceRestRootY: botPack.restRootY });
      const exported = await exportParabotGLB(bot, { exportMode: 'merged', animations: [boundMirrored] });
      const report = await validateParabotGlb(exported.glb, { runMotionAudit: true });
      expect(report.ok).toBe(true);
    } finally {
      bot.dispose();
    }
  });

  it('supports headless FPS assembly/export (eyeMidpoint + zero head/neck triangles), runtime setHeadless bitmask, and mixamo-22 FPS weapon clip pack (#11960)', async () => {
    const catalog = loadBundledStarterKits();
    const recipe = createDefaultRecipe('biped-bot', catalog, { id: 'fps-marine-bot' });
    const validateSchema = await loadSchemaValidator('parabot-manifest.schema.json');

    // 1. Assembly-time headless bot strips head/neck parts while keeping full mixamo-22 armature & FPS weapon clips
    let headlessAssembledTriCount = 0;
    const headlessBot = await assembleParabot(recipe, catalog, { headless: true });
    try {
      expect(headlessBot.headless).toBe(true);
      expect(headlessBot.bones.length).toBe(22);
      expect(headlessBot.boneByName.has('mixamorig:Head')).toBe(true);
      expect(headlessBot.boneByName.has('mixamorig:RightHand')).toBe(true);
      expect(headlessBot.manifest.parts.some((p) => p.slot === 'head' || p.bone === 'mixamorig:Head' || p.socket === 'neck')).toBe(false);
      expect(headlessBot.manifest.eyeMidpoint).toBeDefined();

      const fpsClips = await buildFpsClipsForParabot(headlessBot);
      expect(fpsClips.map((c) => c.name).sort()).toEqual([
        'FPS_Kick',
        'FPS_Melee_Slash',
        'FPS_Pistol_Fire',
        'FPS_Pistol_Idle',
        'FPS_Rifle_Fire',
        'FPS_Rifle_Idle',
        'FPS_Rifle_Walk',
      ]);

      const exported = await exportParabotGLB(headlessBot, {
        exportMode: 'merged',
        animations: fpsClips,
      });
      headlessAssembledTriCount = exported.triangleCount;
      expect(validateSchema(exported.manifest)).toBe(true);
      const report = await validateParabotGlb(exported.glb, { runMotionAudit: true });
      expect(report.ok, `headless FPS animated GLB: ${JSON.stringify(report.issues)}`).toBe(true);
    } finally {
      headlessBot.dispose();
    }

    // 2. Full-body bot (default folded-into-owner joints) isolates neck collar for R11960-1 and
    // layers FPS perspective mask over structural damage state for R11960-2
    const fullBot = await assembleParabot(recipe, catalog);
    try {
      expect(fullBot.headless).toBe(false);
      expect(fullBot.manifest.crowd.jointRepresentation).toBe('folded-into-owner');
      expect(fullBot.eyeMidpoint).toHaveLength(3);
      expect(fullBot.eyeMidpoint[1]).toBeGreaterThan(1.4);
      expect(fullBot.eyeMidpoint[1]).toBeLessThan(1.9);
      expect(validateSchema(fullBot.manifest)).toBe(true);
      const fullValidation = await validateParabotModel(fullBot);
      expect(fullValidation.ok, `full-body folded bot: ${JSON.stringify(fullValidation.issues)}`).toBe(true);

      // R11960-1: neck proximal collar is isolated from chassis.foldedJoints and included in headPartIds/headVisMask
      const chassisPart = fullBot.manifest.parts.find((p) => p.slot === 'chassis')!;
      expect(chassisPart.foldedJoints?.proximalSockets ?? []).not.toContain('neck');
      const headPart = fullBot.manifest.parts.find((p) => p.slot === 'head')!;
      const neckCollarPart = fullBot.manifest.parts.find((p) => p.kind === 'joint_proximal' && p.socket === 'neck');
      const neckStumpPart = fullBot.manifest.parts.find((p) => p.kind === 'stump' && p.socket === 'neck')!;
      expect(neckCollarPart).toBeDefined();
      expect(fullBot.headPartIds).toContain(headPart.partId);
      expect(fullBot.headPartIds).toContain(neckCollarPart!.partId);
      expect(fullBot.headPartIds).toContain(neckStumpPart.partId);
      expect(fullBot.manifest.firstPerson?.headPartIds).toEqual(fullBot.headPartIds);

      const maskHas = (mask: [number, number], pid: number) =>
        pid < 32 ? ((mask[0] >>> pid) & 1) === 1 : ((mask[1] >>> (pid - 32)) & 1) === 1;
      expect(maskHas(fullBot.manifest.firstPerson!.headVisMask, neckCollarPart!.partId)).toBe(true);

      // Runtime toggle hides head + neck collar, then restores them cleanly on undamaged bot
      expect(fullBot.isPartVisible(headPart.partId)).toBe(true);
      expect(fullBot.isPartVisible(neckCollarPart!.partId)).toBe(true);
      fullBot.setHeadless(true);
      expect(fullBot.headless).toBe(true);
      expect(fullBot.isPartVisible(headPart.partId)).toBe(false);
      expect(fullBot.isPartVisible(neckCollarPart!.partId)).toBe(false);
      fullBot.setHeadless(false);
      expect(fullBot.headless).toBe(false);
      expect(fullBot.isPartVisible(headPart.partId)).toBe(true);
      expect(fullBot.isPartVisible(neckCollarPart!.partId)).toBe(true);

      // R11960-1: Export-time headless stripping (merged & split) removes head + neck collar + neck stump
      // with exact triangle parity against assembly-time headless and zero folded neck socket on chassis
      for (const exportMode of ['merged', 'split'] as const) {
        const exp = await exportParabotGLB(fullBot, { exportMode, headless: true });
        expect(exp.manifest.headless).toBe(true);
        expect(exp.manifest.eyeMidpoint).toEqual(fullBot.eyeMidpoint);
        expect(exp.manifest.firstPerson?.headPartIds).toEqual([]);
        expect(exp.triangleCount).toBe(headlessAssembledTriCount);
        const expChassis = exp.manifest.parts.find((p) => p.slot === 'chassis')!;
        expect(expChassis.foldedJoints?.proximalSockets ?? []).not.toContain('neck');
        expect(exp.manifest.parts.some((p) => p.socket === 'neck')).toBe(false);
        expect(validateSchema(exp.manifest)).toBe(true);
        const parsed = parseGlbBinary(exp.glb);
        const extras = (parsed.json.asset as { extras?: Record<string, unknown> })?.extras;
        expect(extras?.headless).toBe(true);
        expect(extras?.eyeMidpoint).toEqual(fullBot.eyeMidpoint);
        const rep = await validateParabotGlb(exp.glb, { runMotionAudit: false });
        expect(rep.ok, `export-time headless (${exportMode}): ${JSON.stringify(rep.issues)}`).toBe(true);
      }

      // R11960-2: Switching a damaged bot into and out of first person preserves detached head & exposed stump
      const det = fullBot.detachPart('head');
      expect(det.revealedStumpPartId).toBe(neckStumpPart.partId);
      expect([fullBot.isPartVisible(headPart.partId), fullBot.isPartVisible(neckStumpPart.partId)]).toEqual([false, true]);
      fullBot.setHeadless(true);
      expect([
        fullBot.isPartVisible(headPart.partId),
        fullBot.isPartVisible(neckCollarPart!.partId),
        fullBot.isPartVisible(neckStumpPart.partId),
      ]).toEqual([false, false, false]);
      fullBot.setHeadless(false);
      expect([
        fullBot.isPartVisible(headPart.partId),
        fullBot.isPartVisible(neckCollarPart!.partId),
        fullBot.isPartVisible(neckStumpPart.partId),
      ]).toEqual([false, true, true]);

      // Also verify detaching the head WHILE in first person works and reveals stump on third-person switch
      fullBot.repairAll();
      fullBot.setHeadless(true);
      const detInFps = fullBot.detachPart('head');
      expect(detInFps.debrisPartIds).toContain(headPart.partId);
      expect(detInFps.revealedStumpPartId).toBe(neckStumpPart.partId);
      expect(fullBot.isPartVisible(neckStumpPart.partId)).toBe(false);
      fullBot.setHeadless(false);
      expect([fullBot.isPartVisible(headPart.partId), fullBot.isPartVisible(neckStumpPart.partId)]).toEqual([false, true]);
    } finally {
      fullBot.dispose();
    }
  });
});
