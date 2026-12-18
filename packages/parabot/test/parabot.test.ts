import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv2020 from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';
import {
  AnimationClip,
  Euler,
  Matrix4,
  Quaternion,
  QuaternionKeyframeTrack,
  Vector3,
  VectorKeyframeTrack,
} from 'three';
import {
  ensureBuiltinCreatureClipBackends,
  generateCreatureClips,
  type AuditGlbReport,
  type CreatureClipSpec,
} from '@asset-studio/motion';
import { buildProcMesh, exportProcMeshGLB } from '@asset-studio/proc-mesh';
import {
  assembleParabot,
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
const DATA_DIR = path.resolve(__dirname, '../../parabot-data');

async function loadSchemaValidator(schemaFile: string) {
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  const raw = await readFile(path.join(DATA_DIR, 'schemas', schemaFile), 'utf-8');
  return ajv.compile(JSON.parse(raw));
}

/** Synthesizes a clean looping Mixamo-22 walk clip directly in canonical bone-local space. */
function buildSyntheticMixamoWalkClip(model: Awaited<ReturnType<typeof assembleParabot>>): AnimationClip {
  const duration = 1.0;
  const fps = 30;
  const frames = Math.round(duration * fps);
  const times = new Float32Array(frames + 1);
  for (let i = 0; i <= frames; i++) times[i] = (i / frames) * duration;

  const tracks: Array<VectorKeyframeTrack | QuaternionKeyframeTrack> = [];
  const hips = model.boneByName.get('mixamorig:Hips')!;
  const hipsPos = new Float32Array((frames + 1) * 3);
  for (let i = 0; i <= frames; i++) {
    const phase = (i / frames) * Math.PI * 2;
    hipsPos[i * 3 + 0] = hips.position.x + Math.sin(phase) * 0.015;
    hipsPos[i * 3 + 1] = hips.position.y + Math.abs(Math.sin(phase)) * 0.025;
    hipsPos[i * 3 + 2] = hips.position.z;
  }
  tracks.push(new VectorKeyframeTrack('mixamorig:Hips.position', times, hipsPos));

  const addSwingTrack = (boneName: string, axis: 'x' | 'z', ampRad: number, phaseOffset = 0, kneeBend = false) => {
    const bone = model.boneByName.get(boneName);
    if (!bone) return;
    const baseQ = bone.quaternion.clone();
    const vals = new Float32Array((frames + 1) * 4);
    const deltaQ = new Quaternion();
    const outQ = new Quaternion();
    const ax = axis === 'x' ? new Vector3(1, 0, 0) : new Vector3(0, 0, 1);
    for (let i = 0; i <= frames; i++) {
      const phase = (i / frames) * Math.PI * 2 + phaseOffset;
      const angle = kneeBend ? Math.max(0, Math.sin(phase)) * ampRad : Math.sin(phase) * ampRad;
      deltaQ.setFromAxisAngle(ax, angle);
      outQ.copy(baseQ).multiply(deltaQ).normalize();
      vals[i * 4 + 0] = outQ.x;
      vals[i * 4 + 1] = outQ.y;
      vals[i * 4 + 2] = outQ.z;
      vals[i * 4 + 3] = outQ.w;
    }
    tracks.push(new QuaternionKeyframeTrack(`${boneName}.quaternion`, times, vals));
  };

  // Counter-swinging thighs, knees, and shoulders
  addSwingTrack('mixamorig:LeftUpLeg', 'x', 0.35, 0);
  addSwingTrack('mixamorig:RightUpLeg', 'x', 0.35, Math.PI);
  addSwingTrack('mixamorig:LeftLeg', 'x', -0.45, Math.PI, true);
  addSwingTrack('mixamorig:RightLeg', 'x', -0.45, 0, true);
  addSwingTrack('mixamorig:LeftArm', 'z', 0.25, Math.PI);
  addSwingTrack('mixamorig:RightArm', 'z', 0.25, 0);

  return new AnimationClip('walk_loop', duration, tracks);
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

    // Verify mirrorable parts synthesized their right-side counterparts cleanly
    expect(catalog.hasPart('arm-upper-heavy-r')).toBe(true);
    expect(catalog.hasPart('leg-upper-armored-r')).toBe(true);
    expect(catalog.hasPart('bug-leg-01-femur-r')).toBe(true);
    expect(catalog.hasPart('bug-leg-03-tarsus-r')).toBe(true);
    // Explicit asymmetric right-side parts remain intact alongside mirrors
    expect(catalog.hasPart('forearm-cannon-r')).toBe(true);
    expect(catalog.hasPart('forelimb-pincer-r')).toBe(true);
  });

  it('enforces 4-stream locked RNG determinism, slot locks, and native L/R asymmetry', async () => {
    const validateRecipe = await loadSchemaValidator('parabot-recipe.schema.json');
    const catalog = await loadStarterKit('biped-bot');
    const base = createDefaultRecipe('biped-bot', catalog, { id: 'rng-test-bot' });
    expect(validateRecipe(base)).toBe(true);

    // Deterministic repeatability
    const r1 = randomizeRecipe(base, catalog, { seeds: { frame: 11, parts: 22, joints: 33, finish: 44 }, mirrorLR: false });
    const r2 = randomizeRecipe(base, catalog, { seeds: { frame: 11, parts: 22, joints: 33, finish: 44 }, mirrorLR: false });
    expect(r1).toEqual(r2);
    expect(validateRecipe(r1)).toBe(true);

    // Lock parts stream + lock arm_lower_r slot specifically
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

    // Unlock parts stream while keeping arm_lower_r slot locked
    lockedBase.locks.streams!.parts = false;
    const rSlotLocked = randomizeRecipe(lockedBase, catalog, { seeds: { parts: 555 }, mirrorLR: false });
    expect(rSlotLocked.slots.arm_lower_r.partId).toBe('forearm-cannon-r');
  });

  it('assembles asymmetric biped-bot (mixamo-22), exports crowd-fast <=2 draw-call GLB, passes schema & auditGlbAnimation', async () => {
    const validateManifest = await loadSchemaValidator('parabot-manifest.schema.json');
    const catalog = await loadStarterKit('biped-bot');
    const recipe = createDefaultRecipe('biped-bot', catalog, { id: 'heavy-cannon-bot', preset: 'industrial-ochre' });
    // Asymmetric right forearm cannon replacing right arm_lower + omitting right hand
    recipe.slots.arm_lower_r = { partId: 'forearm-cannon-r' };
    delete recipe.slots.hand_r;

    const model = await assembleParabot(recipe, catalog);
    try {
      expect(model.manifest.rigProfile).toBe('mixamo-22');
      expect(model.bones.length).toBe(22);
      expect(model.manifest.crowd.drawCallCount).toBeLessThanOrEqual(2);
      expect(model.manifest.crowd.meshes.map((m) => m.meshName)).toEqual(['parabot_opaque', 'parabot_emissive']);

      // Bake looping Mixamo-22 walk clip & export merged GLB
      const walkClip = buildSyntheticMixamoWalkClip(model);
      const exported = await exportParabotGLB(model, { exportMode: 'merged', animations: [walkClip] });

      // Validate manifest against Draft 2020-12 JSON schema
      const schemaOk = validateManifest(exported.manifest);
      if (!schemaOk) {
        throw new Error(`biped-bot manifest failed schema: ${JSON.stringify(validateManifest.errors)}`);
      }
      expect(schemaOk).toBe(true);
      expect(exported.drawCallCount).toBeLessThanOrEqual(2);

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

      // Run full Parabot validator + @asset-studio/motion auditGlbAnimation(mixamo-22)
      const report = await validateParabotModel(model, {
        glb: exported.glb,
        runMotionAudit: true,
        motionAuditOptions: { loop: true },
      });
      if (!report.ok) {
        throw new Error(`biped-bot validation failed: ${JSON.stringify(report.issues, null, 2)}`);
      }
      expect(report.ok).toBe(true);
      expect(report.stats.maxWeightsPerVertex).toBe(1);
      expect(report.stats.drawCallCount).toBeLessThanOrEqual(2);
      const audit = report.motionAudit as AuditGlbReport;
      expect(audit.ok).toBe(true);
      expect(audit.joints.missingJoints).toEqual([]);

      // Also verify split exportMode + default shared-pack manifest both pass schema
      const splitExport = await exportParabotGLB(model, { exportMode: 'split' });
      expect(splitExport.drawCallCount).toBeGreaterThan(10);
      expect(splitExport.manifest.exportMode).toBe('split');
      expect(splitExport.manifest.animation.mode).toBe('shared-pack');
      expect(validateManifest(splitExport.manifest)).toBe(true);
    } finally {
      model.dispose();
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

  it('assembles asymmetric hexapod-bug (3-pair arachnid-v1), bakes declarative-gait tripod walk/idle, and passes auditGlbAnimation', async () => {
    ensureBuiltinCreatureClipBackends();
    const validateManifest = await loadSchemaValidator('parabot-manifest.schema.json');
    const catalog = await loadStarterKit('hexapod-bug');
    const recipe = createDefaultRecipe('hexapod-bug', catalog, { id: 'mantis-stalker', preset: 'emerald-mantis' });
    // Asymmetric forelimbs: left scythe + right heavy crusher pincer
    recipe.slots.forelimb_l = { partId: 'forelimb-scythe-l' };
    recipe.slots.forelimb_r = { partId: 'forelimb-pincer-r' };

    const model = await assembleParabot(recipe, catalog);
    try {
      expect(model.manifest.rigProfile).toBe('arachnid-v1');
      expect(model.manifest.crowd.drawCallCount).toBeLessThanOrEqual(2);

      // Bake real @asset-studio/motion declarative-gait 6-leg alternating-tripod walk + idle clips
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
              // Classic insect alternating-tripod gait: (L1, R2, L3) at 0.0, (R1, L2, R3) at 0.5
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
      // Strict 1-bone rigid weights -> 0% triangle edge stretch!
      const walkAudit = audit.clips.find((c) => c.name === 'walk');
      expect(walkAudit?.creature?.stretch?.stretch15Pct ?? 0).toBe(0);
    } finally {
      model.dispose();
    }
  });

  it('supports inline proc-mesh/1 parts and preserveAuthoredMaterials external GLB parts through the same contract', async () => {
    const catalog = await loadStarterKit('biped-bot');

    // 1. Register inline pure-TS proc-mesh/1 shoulder weapon pod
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

    // 2. Register an external GLB part with preserveAuthoredMaterials=true
    // Ensure Node FileReader polyfill exists before exportProcMeshGLB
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
    // Minimal FileReader polyfill for exportProcMeshGLB in Node
    if (typeof globalThis.FileReader === 'undefined') {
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
      // Standard opaque + emissive + 1 custom mesh for preserveAuthoredMaterials=true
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

    // --- Test A: biped-bot armor stripping + both detach orders + 45 deg rotated elbow debris ---
    const botRecipe = createDefaultRecipe('biped-bot', catalog, { id: 'damage-test-bot' });
    botRecipe.slots.arm_lower_r = { partId: 'forearm-cannon-r' };
    delete botRecipe.slots.hand_r;

    const bot = await assembleParabot(botRecipe, catalog);
    try {
      // 1. Armor stripping exposes recessed reactor weakpoint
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

      // 2. Order A (intact whole-arm detach while elbow is bent 45 deg!)
      const rForearmBone = bot.boneByName.get('mixamorig:RightForeArm')!;
      const savedForearmQ = rForearmBone.quaternion.clone();
      rForearmBone.quaternion.multiply(new Quaternion().setFromEuler(new Euler(Math.PI / 4, 0, 0))).normalize();
      bot.root.updateMatrixWorld(true);

      // Sample a live posed cannon vertex before detachment to verify exact debris alignment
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
      // Pre-event D(upperR, V_pre) includes upperR, lowerR, pauldronR, and EXCLUDES hidden elbowStump!
      expect(wholeArmDetach.debrisPartIds).toContain(upperR.partId);
      expect(wholeArmDetach.debrisPartIds).toContain(lowerR.partId);
      expect(wholeArmDetach.debrisPartIds).toContain(pauldronR.partId);
      expect(wholeArmDetach.debrisPartIds).not.toContain(elbowStumpId);
      expect(wholeArmDetach.revealedStumpPartId).toBe(shoulderStumpId);
      expect(bot.isPartVisible(shoulderStumpId)).toBe(true);
      expect(bot.isPartVisible(elbowStumpId)).toBe(false);
      expect(bot.isPartVisible(upperR.partId)).toBe(false);
      expect(bot.isPartVisible(lowerR.partId)).toBe(false);

      // Verify debris mesh contains the exact live posed cannon vertex within < 1e-4 m!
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

      // 3. Order B (repair -> detach forearm first -> then detach upper arm)
      rForearmBone.quaternion.copy(savedForearmQ);
      bot.root.updateMatrixWorld(true);
      bot.repairAll();
      expect(bot.isPartVisible(upperR.partId)).toBe(true);
      expect(bot.isPartVisible(lowerR.partId)).toBe(true);
      expect(bot.isPartVisible(shoulderStumpId)).toBe(false);
      expect(bot.isPartVisible(elbowStumpId)).toBe(false);

      const forearmDetach = bot.detachPart(lowerR.partId);
      expect(forearmDetach.debrisPartIds).toEqual([lowerR.partId]);
      expect(forearmDetach.revealedStumpPartId).toBe(elbowStumpId);
      expect(bot.isPartVisible(elbowStumpId)).toBe(true);
      for (const d of forearmDetach.debris) d.mesh.geometry.dispose();

      const upperAfterForearm = bot.detachPart(upperR.partId);
      // Now elbowStump WAS visible pre-event so it travels with the severed upper arm, while lowerR is excluded!
      expect(upperAfterForearm.debrisPartIds).toContain(upperR.partId);
      expect(upperAfterForearm.debrisPartIds).toContain(pauldronR.partId);
      expect(upperAfterForearm.debrisPartIds).toContain(elbowStumpId);
      expect(upperAfterForearm.debrisPartIds).not.toContain(lowerR.partId);
      // Post-event: elbowStump cleared on live character, shoulderStump revealed!
      expect(bot.isPartVisible(elbowStumpId)).toBe(false);
      expect(bot.isPartVisible(shoulderStumpId)).toBe(true);
      for (const d of upperAfterForearm.debris) d.mesh.geometry.dispose();
    } finally {
      bot.dispose();
    }

    // --- Test B: hexapod-bug dorsal carapace strip exposes bioluminescent sac weakpoint ---
    const bugRecipe = createDefaultRecipe('hexapod-bug', catalog, { id: 'damage-test-bug' });
    const bug = await assembleParabot(bugRecipe, catalog);
    try {
      expect(bug.isWeakpointExposed('core_thorax_sac')).toBe(false);
      const carapaceStrip = bug.detachPart('carapace_dorsal');
      expect(carapaceStrip.newlyExposedWeakpoints).toEqual(['core_thorax_sac']);
      expect(bug.isWeakpointExposed('core_thorax_sac')).toBe(true);
      for (const d of carapaceStrip.debris) d.mesh.geometry.dispose();

      // Detach a front bug leg femur -> cascades tibia + tarsus and reveals sealed chitin stump!
      const legDetach = bug.detachPart('leg_01_upper_l');
      expect(legDetach.debrisPartIds.length).toBeGreaterThanOrEqual(3); // femur + tibia + tarsus
      expect(legDetach.revealedStumpPartId).toBeTypeOf('number');
      expect(bug.isPartVisible(legDetach.revealedStumpPartId!)).toBe(true);
      for (const d of legDetach.debris) d.mesh.geometry.dispose();
    } finally {
      bug.dispose();
    }
  });
});
