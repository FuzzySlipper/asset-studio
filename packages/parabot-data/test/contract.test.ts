import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv2020 from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';
import { getRigProfile, isKnownProfileBone, MIXAMO_22_BONE_SPECS } from '@asset-studio/motion';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, '..');
const SCHEMAS_DIR = path.join(DATA_DIR, 'schemas');
const SAMPLES_DIR = path.join(DATA_DIR, 'samples');

function readJson<T = Record<string, unknown>>(filePath: string): T {
  return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
}

function cloneJson<T>(obj: T): T {
  return JSON.parse(JSON.stringify(obj)) as T;
}

const SNAKE_ID_RE = /^[a-z][a-z0-9_]*$/;
const SLUG_RE = /^[a-z0-9][a-z0-9_-]*$/;
const PART_NODE_RE = /^(part|armor|stump|weakpoint|joint)_[a-z0-9_]+$/;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

/** Verifies every parentSocket link exists and every chain terminates at null without cycles. */
function assertAcyclicSocketGraph(
  sockets: Record<string, { parentSocket: string | null }>,
  label: string,
): void {
  const keys = Object.keys(sockets);
  for (const start of keys) {
    const visited = new Set<string>();
    let cur: string | null = start;
    while (cur !== null) {
      if (visited.has(cur)) {
        throw new Error(`${label}: socket parent cycle detected at "${cur}"`);
      }
      const entry = sockets[cur];
      if (!entry) {
        throw new Error(`${label}: socket "${start}" references unknown parentSocket "${cur}"`);
      }
      visited.add(cur);
      cur = entry.parentSocket;
    }
  }
}

interface FamilySocketDef {
  parentSocket: string | null;
  ownerSlot: string;
  role: string;
  defaultJointStyle?: string;
}

interface FamilySlotDef {
  role: string;
  required: boolean;
  attachTo: string | null;
  bone: string;
  definesBoneOrigin: boolean;
  passThroughBones?: string[];
  leafBone?: string;
  virtualRootBone?: string;
  optionalChildBone?: string;
  optionalVirtualLeaf?: boolean;
  defaultJointStyle?: string;
  defaultRoleTag: string;
  detachableDefault: boolean;
}

interface FamilyDef {
  label: string;
  domain: 'robot' | 'bug';
  rigProfile: string;
  rigContractVersion: 'humanoid-v1' | 'creature-v1';
  legPairCount?: number;
  defaultJointStyle: string;
  defaultPalettePreset: string;
  sockets: Record<string, FamilySocketDef>;
  slots: Record<string, FamilySlotDef>;
  symmetryPairs: Array<[string, string]>;
}

interface FamiliesDoc {
  schema: string;
  contractVersion: string;
  families: Record<string, FamilyDef>;
}

interface JointStyleDef {
  id: string;
  domain: 'robot' | 'bug';
  dof: string;
  defaultRadiusM: number;
  overlapRatio: number;
  proximalHalf: { geometryKind: string; materialZone: string; staysOnDetach: boolean; surroundsStump: boolean };
  distalHalf: { geometryKind: string; materialZone: string; detachesWithChild: boolean };
}

interface JointsDoc {
  schema: string;
  contractVersion: string;
  rigidityInvariant: { maxBoneInfluencesPerVertex: number; requiredWeight: number };
  styles: Record<string, JointStyleDef>;
}

interface MaterialZonesDoc {
  schema: string;
  contractVersion: string;
  sand3dMaterialPrefix: string;
  renderingPolicy: {
    pbrStandardGltf: boolean;
    vdtmTexturePipeline: boolean;
    vertexWearAttribute: string;
    materialConsolidation: {
      mergedDefault: string;
      lutDimensions: [number, number];
      opaqueBucketMesh: string;
      emissiveBucketMesh: string;
    };
  };
  domains: Record<
    'robot' | 'bug',
    {
      zones: Record<
        string,
        {
          materialBucket: 'opaque' | 'emissive';
          lutIndex: number;
          defaults: { color: string; roughness: number; metalness: number; emissive: string; emissiveIntensity: number };
        }
      >;
    }
  >;
  presets: Record<
    string,
    {
      domain: 'robot' | 'bug';
      wear: number;
      zones: Record<string, { color?: string; roughness?: number; metalness?: number; emissive?: string; emissiveIntensity?: number }>;
    }
  >;
}

interface ManifestPartSlice {
  meshName: string;
  materialBucket: 'opaque' | 'emissive' | 'custom';
  indexStart: number;
  indexCount: number;
  vertexStart: number;
  vertexCount: number;
}

interface ManifestPartEntry {
  partId: number;
  name: string;
  catalogPartId?: string;
  slot: string;
  socket: string | null;
  bone: string;
  kind: 'structural' | 'armor' | 'weapon' | 'joint_proximal' | 'joint_distal' | 'stump' | 'weakpoint';
  slices: ManifestPartSlice[];
  initialVisible: boolean;
  foldedJoints?: { proximalSockets?: string[]; distalSocket?: string };
  collider: { shape: 'box' | 'capsule' | 'sphere'; center: number[]; halfExtents?: number[]; radius?: number; height?: number };
  debrisPivotLocal: number[];
  massKg: number;
  damage?: {
    detachable: boolean;
    roleTag: string;
    armorTier: string;
    hpRatio: number;
    cascadeChildren: boolean;
    cascadePartIds: number[];
    revealStumpPartId?: number;
    exposeWeakpointIds?: string[];
    debrisMode: 'whole-subtree' | 'shatter-children';
  };
}

interface ParabotManifestSample {
  schema: string;
  contractVersion: string;
  id: string;
  family: string;
  domain: 'robot' | 'bug';
  rigProfile: string;
  rigContractVersion: 'humanoid-v1' | 'creature-v1';
  exportMode: 'merged' | 'split';
  axes: { up: string; forward: string; left: string; units: string };
  crowd: {
    partIdAttribute: string;
    maxParts: number;
    partCount: number;
    drawCallCount: number;
    materialConsolidation: 'packed-zone-lut' | 'per-material-primitive';
    jointRepresentation: 'folded-into-owner' | 'explicit-entries' | 'hybrid';
    initialVisMask: [number, number];
    meshes: Array<{ meshName: string; materialBucket: string; primitiveCount: number; vertexCount: number; indexCount: number; zones?: string[] }>;
  };
  sockets: Record<
    string,
    { parentSocket: string | null; ownerSlot: string; bone: string; worldPosition: number[]; localOffset: number[]; jointStyle?: string; role: string }
  >;
  parts: ManifestPartEntry[];
  weakpoints: Array<{
    id: string;
    partId: number;
    bone: string;
    protectedByPartIds: number[];
    damageMultiplier: number;
    collider: { shape: string; center: number[]; radius?: number };
  }>;
  roleSummary: {
    mobilityPartIds: number[];
    weaponPartIds: number[];
    sensorPartIds: number[];
    armorPartIds: number[];
    coreWeakpointIds: string[];
  };
  animation: {
    mode: 'embedded' | 'external-manifest' | 'shared-pack';
    rigProfile: string;
    manifestSchema: string;
    manifestUri?: string;
    clipPackUri?: string;
    clipMap?: Record<string, string>;
  };
  clips?: Record<string, { seconds: number; loops: boolean; plantsFeet: boolean; speed?: number }>;
}

const familiesDoc = readJson<FamiliesDoc>(path.join(DATA_DIR, 'families.json'));
const jointsDoc = readJson<JointsDoc>(path.join(DATA_DIR, 'joints.json'));
const materialZonesDoc = readJson<MaterialZonesDoc>(path.join(DATA_DIR, 'material-zones.json'));

const partSchema = readJson<Record<string, unknown>>(path.join(SCHEMAS_DIR, 'parabot-part.schema.json'));
const recipeSchema = readJson<Record<string, unknown>>(path.join(SCHEMAS_DIR, 'parabot-recipe.schema.json'));
const manifestSchema = readJson<Record<string, unknown>>(path.join(SCHEMAS_DIR, 'parabot-manifest.schema.json'));

const ajv = new Ajv2020({ allErrors: true, strict: false });
const validatePart = ajv.compile(partSchema);
const validateRecipe = ajv.compile(recipeSchema);
const validateManifest = ajv.compile(manifestSchema);

describe('@asset-studio/parabot-data Draft 2020-12 JSON Schemas', () => {
  it('validates all three published schemas against the Draft 2020-12 metaschema', () => {
    const entries: Array<[string, Record<string, unknown>, string]> = [
      ['parabot-part.schema.json', partSchema, 'parabot-part/1'],
      ['parabot-recipe.schema.json', recipeSchema, 'parabot-recipe/1'],
      ['parabot-manifest.schema.json', manifestSchema, 'parabot-manifest/1'],
    ];

    for (const [name, schema, schemaConst] of entries) {
      expect(schema.$schema, `${name} $schema`).toBe('https://json-schema.org/draft/2020-12/schema');
      expect(schema.$id, `${name} $id`).toBe(`https://asset-studio.local/schemas/${schemaConst}`);
      expect(ajv.validateSchema(schema), `${name} metaschema errors: ${ajv.errorsText()}`).toBe(true);
    }
  });

  it('rejects malformed parts, recipes, colliders, zero-depth stumps, and missing animation refs', () => {
    const basePart = readJson<Record<string, unknown>>(
      path.join(SAMPLES_DIR, 'part.biped-bot.forearm-cannon-r.part.json'),
    );
    expect(validatePart(basePart), ajv.errorsText(validatePart.errors)).toBe(true);

    // Removing mountTransform must fail parabot-part/1
    const noMount = cloneJson(basePart);
    delete noMount.mountTransform;
    expect(validatePart(noMount)).toBe(false);

    // Zero recessedDepthM must fail parabot-part/1 (strictly recessed > 0)
    const zeroRecess = cloneJson(basePart);
    ((zeroRecess.damage as Record<string, unknown>).stumpCap as Record<string, unknown>).recessedDepthM = 0;
    expect(validatePart(zeroRecess)).toBe(false);

    // Missing recessedDepthM must fail parabot-part/1
    const noRecess = cloneJson(basePart);
    delete ((noRecess.damage as Record<string, unknown>).stumpCap as Record<string, unknown>).recessedDepthM;
    expect(validatePart(noRecess)).toBe(false);

    // Removing frame must fail parabot-recipe/1
    const baseRecipe = readJson<Record<string, unknown>>(path.join(SAMPLES_DIR, 'biped-bot.recipe.json'));
    expect(validateRecipe(baseRecipe), ajv.errorsText(validateRecipe.errors)).toBe(true);
    const noFrame = cloneJson(baseRecipe);
    delete noFrame.frame;
    expect(validateRecipe(noFrame)).toBe(false);

    // Opaque zone overrides in recipes MUST reject emissive / emissiveIntensity (R11940-12)
    const emissiveStumpRecipe = cloneJson(baseRecipe);
    ((emissiveStumpRecipe.finish as Record<string, unknown>).zones as Record<string, unknown>).stumpInterior = {
      emissive: '#ff7a1a',
      emissiveIntensity: 1,
    };
    expect(validateRecipe(emissiveStumpRecipe)).toBe(false);

    const emissiveArmorRecipe = cloneJson(baseRecipe);
    ((emissiveArmorRecipe.finish as Record<string, unknown>).zones as Record<string, unknown>).primaryArmor = {
      emissive: '#ffffff',
    };
    expect(validateRecipe(emissiveArmorRecipe)).toBe(false);

    // Non-emissive opaque zone override alongside emissiveOptics must pass
    const validOpaqueOverrideRecipe = cloneJson(baseRecipe);
    ((validOpaqueOverrideRecipe.finish as Record<string, unknown>).zones as Record<string, unknown>).stumpInterior = {
      color: '#2f333a',
      roughness: 0.5,
      metalness: 0.78,
    };
    expect(
      validateRecipe(validOpaqueOverrideRecipe),
      ajv.errorsText(validateRecipe.errors),
    ).toBe(true);

    // Manifest negative checks
    const baseManifest = readJson<ParabotManifestSample>(path.join(SAMPLES_DIR, 'biped-bot.manifest.json'));
    expect(validateManifest(baseManifest), ajv.errorsText(validateManifest.errors)).toBe(true);

    // Removing collider from first part must fail
    const noCollider = cloneJson(baseManifest) as unknown as Record<string, unknown>;
    delete ((noCollider.parts as Array<Record<string, unknown>>)[0]).collider;
    expect(validateManifest(noCollider)).toBe(false);

    // Removing halfExtents from a box collider must fail
    const badBox = cloneJson(baseManifest);
    delete badBox.parts[0].collider.halfExtents;
    expect(validateManifest(badBox)).toBe(false);

    // Zero halfExtents dimension must fail
    const zeroBox = cloneJson(baseManifest);
    zeroBox.parts[0].collider.halfExtents = [0.15, 0, 0.11];
    expect(validateManifest(zeroBox)).toBe(false);

    // Capsule collider missing height must fail
    const badCapsule = cloneJson(baseManifest);
    delete badCapsule.parts[3].collider.height;
    expect(validateManifest(badCapsule)).toBe(false);

    // Sphere collider missing radius must fail
    const badSphere = cloneJson(baseManifest);
    delete badSphere.parts[19].collider.radius;
    expect(validateManifest(badSphere)).toBe(false);

    // Missing animation block or missing mode-required URI must fail
    const noAnim = cloneJson(baseManifest) as unknown as Record<string, unknown>;
    delete noAnim.animation;
    expect(validateManifest(noAnim)).toBe(false);

    const badSharedPack = cloneJson(baseManifest);
    delete badSharedPack.animation.clipPackUri;
    expect(validateManifest(badSharedPack)).toBe(false);

    const bugManifest = readJson<ParabotManifestSample>(path.join(SAMPLES_DIR, 'hexapod-bug.manifest.json'));
    const badExtAnimNoManifest = cloneJson(bugManifest);
    delete badExtAnimNoManifest.animation.manifestUri;
    expect(validateManifest(badExtAnimNoManifest)).toBe(false);

    // external-manifest mode MUST also require clipPackUri (paracritter-manifest/1 has no GLB URI)
    const badExtAnimNoClips = cloneJson(bugManifest);
    delete badExtAnimNoClips.animation.clipPackUri;
    expect(validateManifest(badExtAnimNoClips)).toBe(false);
  });
});

describe('@asset-studio/parabot-data contract tables', () => {
  it('declares acyclic canonical socket graphs and valid rig-profile bones for every family', () => {
    expect(familiesDoc.schema).toBe('parabot-families/1');
    expect(familiesDoc.contractVersion).toBe('parabot-v1');

    // Sanity check cycle detector catches a 2-node socket cycle
    expect(() =>
      assertAcyclicSocketGraph(
        { sock_a: { parentSocket: 'sock_b' }, sock_b: { parentSocket: 'sock_a' } },
        'cycle-fixture',
      ),
    ).toThrow(/cycle/i);

    const familyEntries = Object.entries(familiesDoc.families);
    expect(familyEntries.length).toBeGreaterThanOrEqual(6);

    for (const [familyId, fam] of familyEntries) {
      expect(familyId).toMatch(SLUG_RE);

      const rigProfile = getRigProfile(fam.rigProfile);
      expect(rigProfile, `Family ${familyId} rigProfile ${fam.rigProfile} must exist in @asset-studio/motion`).toBeDefined();
      expect(rigProfile!.contractVersion).toBe(fam.rigContractVersion);

      expect(jointsDoc.styles[fam.defaultJointStyle]).toBeDefined();
      const preset = materialZonesDoc.presets[fam.defaultPalettePreset];
      expect(preset).toBeDefined();
      expect(preset.domain).toBe(fam.domain);

      // Validate canonical socket graph
      expect(Object.keys(fam.sockets).length).toBeGreaterThan(0);
      assertAcyclicSocketGraph(fam.sockets, `family:${familyId}`);

      for (const [sockId, sock] of Object.entries(fam.sockets)) {
        expect(sockId).toMatch(SNAKE_ID_RE);
        expect(sockId).not.toContain('.');
        const owner = fam.slots[sock.ownerSlot];
        expect(owner, `Family ${familyId} socket "${sockId}" ownerSlot "${sock.ownerSlot}" must exist`).toBeDefined();
        expect(
          sock.parentSocket,
          `Family ${familyId} socket "${sockId}" parentSocket must match ownerSlot "${sock.ownerSlot}".attachTo`,
        ).toBe(owner.attachTo);
        if (sock.defaultJointStyle) {
          expect(jointsDoc.styles[sock.defaultJointStyle]).toBeDefined();
        }
      }

      // Validate slots, unique bone-origin ownership & attachment resolution against family.sockets
      const slotIds = Object.keys(fam.slots);
      const boneDefiners = new Map<string, string>();
      let rootSlotCount = 0;
      for (const [slotId, slot] of Object.entries(fam.slots)) {
        expect(slotId).toMatch(SNAKE_ID_RE);
        expect(slotId).not.toContain('.');
        expect(typeof slot.definesBoneOrigin).toBe('boolean');
        if (slot.definesBoneOrigin) {
          expect(
            boneDefiners.has(slot.bone),
            `Family ${familyId} bone "${slot.bone}" has conflicting bone-origin definers "${boneDefiners.get(slot.bone)}" and "${slotId}"`,
          ).toBe(false);
          boneDefiners.set(slot.bone, slotId);
        }
        if (slot.attachTo === null) {
          rootSlotCount++;
        } else {
          expect(slot.attachTo).toMatch(SNAKE_ID_RE);
          expect(
            fam.sockets[slot.attachTo],
            `Family ${familyId} slot "${slotId}" attachTo "${slot.attachTo}" must exist in family.sockets`,
          ).toBeDefined();
        }
        if (slot.defaultJointStyle) {
          expect(jointsDoc.styles[slot.defaultJointStyle]).toBeDefined();
        }
        if (slot.optionalChildBone) {
          expect(slot.optionalChildBone).toMatch(SNAKE_ID_RE);
          expect(slot.optionalChildBone).not.toContain('.');
        }

        const bonesToCheck = [
          slot.bone,
          ...(slot.passThroughBones ?? []),
          ...(slot.leafBone ? [slot.leafBone] : []),
          ...(slot.virtualRootBone ? [slot.virtualRootBone] : []),
        ];
        for (const b of bonesToCheck) {
          expect(
            isKnownProfileBone(rigProfile!, b),
            `Family ${familyId} slot ${slotId} bone "${b}" must be known to rig profile "${rigProfile!.id}"`,
          ).toBe(true);
        }
      }
      // Every shared-bone slot (definesBoneOrigin === false) must inherit a bone defined by a structural slot
      for (const [slotId, slot] of Object.entries(fam.slots)) {
        if (!slot.definesBoneOrigin) {
          expect(
            boneDefiners.has(slot.bone),
            `Family ${familyId} shared-bone slot "${slotId}" references bone "${slot.bone}" with no definesBoneOrigin:true slot`,
          ).toBe(true);
        }
      }
      expect(rootSlotCount).toBe(1);

      for (const [leftSlot, rightSlot] of fam.symmetryPairs) {
        expect(slotIds).toContain(leftSlot);
        expect(slotIds).toContain(rightSlot);
      }
    }
  });

  it('defines all 8 two-half rigid overlapping joint styles with 1-bone weight purity', () => {
    expect(jointsDoc.schema).toBe('parabot-joints/1');
    expect(jointsDoc.rigidityInvariant.maxBoneInfluencesPerVertex).toBe(1);
    expect(jointsDoc.rigidityInvariant.requiredWeight).toBe(1.0);

    const styleIds = Object.keys(jointsDoc.styles);
    expect(styleIds).toHaveLength(8);
    expect(styleIds.filter((id) => jointsDoc.styles[id].domain === 'robot')).toHaveLength(5);
    expect(styleIds.filter((id) => jointsDoc.styles[id].domain === 'bug')).toHaveLength(3);

    for (const [id, style] of Object.entries(jointsDoc.styles)) {
      expect(id).toBe(style.id);
      expect(id).toMatch(SLUG_RE);
      expect(style.defaultRadiusM).toBeGreaterThan(0);
      expect(style.overlapRatio).toBeGreaterThan(0);
      expect(style.overlapRatio).toBeLessThan(1);
      expect(style.proximalHalf.staysOnDetach).toBe(true);
      expect(style.distalHalf.detachesWithChild).toBe(true);

      const domainZones = materialZonesDoc.domains[style.domain].zones;
      expect(domainZones[style.proximalHalf.materialZone]).toBeDefined();
      expect(domainZones[style.distalHalf.materialZone]).toBeDefined();
    }
  });

  it('defines PBR material zones with packed-zone-lut consolidation, no vdtm-texture, and valid presets', () => {
    expect(materialZonesDoc.schema).toBe('parabot-material-zones/1');
    expect(materialZonesDoc.sand3dMaterialPrefix).toBe('zone:');
    expect(materialZonesDoc.renderingPolicy.pbrStandardGltf).toBe(true);
    expect(materialZonesDoc.renderingPolicy.vdtmTexturePipeline).toBe(false);
    expect(materialZonesDoc.renderingPolicy.materialConsolidation.mergedDefault).toBe('packed-zone-lut');

    for (const domain of ['robot', 'bug'] as const) {
      const seenLut = new Set<number>();
      for (const [zoneName, z] of Object.entries(materialZonesDoc.domains[domain].zones)) {
        expect(seenLut.has(z.lutIndex)).toBe(false);
        seenLut.add(z.lutIndex);
        expect(z.defaults.color).toMatch(HEX_COLOR_RE);
        expect(z.defaults.emissive).toMatch(HEX_COLOR_RE);
        expect(z.defaults.roughness).toBeGreaterThanOrEqual(0);
        expect(z.defaults.roughness).toBeLessThanOrEqual(1);
        expect(z.defaults.metalness).toBeGreaterThanOrEqual(0);
        expect(z.defaults.metalness).toBeLessThanOrEqual(1);
        if (z.materialBucket === 'opaque') {
          expect(z.defaults.emissive, `${domain}.${zoneName} opaque zone must have zero emission`).toBe('#000000');
          expect(z.defaults.emissiveIntensity, `${domain}.${zoneName} opaque zone must have emissiveIntensity 0`).toBe(0);
        } else {
          expect(z.defaults.emissiveIntensity, `${domain}.${zoneName} emissive zone must have emissiveIntensity > 0`).toBeGreaterThan(0);
        }
      }
    }

    for (const [presetId, preset] of Object.entries(materialZonesDoc.presets)) {
      expect(presetId).toMatch(SLUG_RE);
      expect(preset.wear).toBeGreaterThanOrEqual(0);
      expect(preset.wear).toBeLessThanOrEqual(1);
      const validZones = materialZonesDoc.domains[preset.domain].zones;
      for (const [zoneName, override] of Object.entries(preset.zones)) {
        const zoneDef = validZones[zoneName];
        expect(zoneDef).toBeDefined();
        if (override.color) expect(override.color).toMatch(HEX_COLOR_RE);
        if (override.emissive) expect(override.emissive).toMatch(HEX_COLOR_RE);
        if (zoneDef.materialBucket === 'opaque') {
          expect(override.emissive, `preset ${presetId}.${zoneName} opaque override must not emit`).toBeUndefined();
          expect(override.emissiveIntensity, `preset ${presetId}.${zoneName} opaque override must not emit`).toBeUndefined();
        }
      }
    }
  });
});

describe('@asset-studio/parabot-data worked samples & semantic invariants', () => {
  it('validates all sample parabot-part/1 files against Draft 2020-12 schema and contract tables', () => {
    const partFiles = fs.readdirSync(SAMPLES_DIR).filter((f) => f.endsWith('.part.json'));
    expect(partFiles.length).toBeGreaterThanOrEqual(3);

    const allZoneNames = new Set([
      ...Object.keys(materialZonesDoc.domains.robot.zones),
      ...Object.keys(materialZonesDoc.domains.bug.zones),
    ]);

    for (const file of partFiles) {
      const part = readJson<Record<string, unknown>>(path.join(SAMPLES_DIR, file));
      expect(validatePart(part), `${file} schema errors: ${ajv.errorsText(validatePart.errors)}`).toBe(true);

      const families = part.families as string[];
      for (const famId of families) {
        const fam = familiesDoc.families[famId];
        expect(fam).toBeDefined();
        const slotDef = fam.slots[part.slot as string];
        expect(slotDef).toBeDefined();
        expect(part.attachTo).toBe(slotDef.attachTo);
      }

      const materials = part.materials as { zoneMap?: Record<string, string> };
      for (const zone of Object.values(materials.zoneMap ?? {})) {
        expect(allZoneNames.has(zone)).toBe(true);
      }
    }
  });

  it('validates paired sample recipes, manifests, complete slot coverage, multi-bucket slices, and joint/stump detach traces', () => {
    const pairs = [
      ['biped-bot.recipe.json', 'biped-bot.manifest.json'],
      ['hexapod-bug.recipe.json', 'hexapod-bug.manifest.json'],
    ] as const;

    for (const [recipeFile, manifestFile] of pairs) {
      const recipe = readJson<{
        schema: string;
        id: string;
        family: string;
        seeds: Record<string, number>;
        slots: Record<string, { partId: string; jointStyle?: string; disabled?: boolean }>;
        joints: { defaultStyle: string; overrides?: Record<string, string> };
        finish: { preset?: string; wear?: number };
      }>(path.join(SAMPLES_DIR, recipeFile));
      const m = readJson<ParabotManifestSample>(path.join(SAMPLES_DIR, manifestFile));

      // 1. Authoritative Draft 2020-12 schema validation FIRST
      expect(validateRecipe(recipe), `${recipeFile}: ${ajv.errorsText(validateRecipe.errors)}`).toBe(true);
      expect(validateManifest(m), `${manifestFile}: ${ajv.errorsText(validateManifest.errors)}`).toBe(true);

      // 2. Pair identity & family alignment
      expect(m.id).toBe(recipe.id);
      expect(m.family).toBe(recipe.family);
      const fam = familiesDoc.families[m.family];
      expect(fam).toBeDefined();
      expect(m.domain).toBe(fam.domain);
      expect(m.rigProfile).toBe(fam.rigProfile);
      expect(m.rigContractVersion).toBe(fam.rigContractVersion);
      const rigProfile = getRigProfile(m.rigProfile)!;

      // 3. Complete recipe-to-manifest slot coverage (every required family slot & every enabled recipe slot present!)
      for (const [slotId, slotDef] of Object.entries(fam.slots)) {
        if (slotDef.required) {
          expect(recipe.slots[slotId], `${recipeFile} missing required slot ${slotId}`).toBeDefined();
        }
      }
      for (const [slotId, rSlot] of Object.entries(recipe.slots)) {
        expect(fam.slots[slotId], `${recipeFile} unknown slot ${slotId}`).toBeDefined();
        if (rSlot.disabled) continue;
        const manifestPart = m.parts.find(
          (p) => p.slot === slotId && (p.kind === 'structural' || p.kind === 'armor' || p.kind === 'weapon'),
        );
        expect(manifestPart, `${manifestFile} omits recipe slot "${slotId}" (${rSlot.partId})`).toBeDefined();
        expect(manifestPart!.catalogPartId).toBe(rSlot.partId);
        expect(manifestPart!.bone).toBe(fam.slots[slotId].bone);
      }

      // 4. Crowd draw-call budget & single-primitive LUT consolidation
      expect(m.crowd.partCount).toBe(m.parts.length);
      const totalPrimitives = m.crowd.meshes.reduce((acc, mesh) => acc + mesh.primitiveCount, 0);
      expect(m.crowd.drawCallCount).toBe(totalPrimitives);
      expect(m.crowd.drawCallCount).toBeLessThanOrEqual(2);
      for (const mesh of m.crowd.meshes) {
        expect(mesh.primitiveCount).toBe(1);
      }

      // 5. Socket graph acyclicity & ownership consistency against family.sockets
      assertAcyclicSocketGraph(m.sockets, manifestFile);
      const socketIds = new Set(Object.keys(m.sockets));
      for (const [sockId, sock] of Object.entries(m.sockets)) {
        expect(sockId).toMatch(SNAKE_ID_RE);
        const famSock = fam.sockets[sockId];
        expect(famSock, `${manifestFile} socket "${sockId}" must exist in family.sockets`).toBeDefined();
        expect(sock.ownerSlot).toBe(famSock.ownerSlot);
        expect(sock.parentSocket).toBe(famSock.parentSocket);
        expect(isKnownProfileBone(rigProfile, sock.bone)).toBe(true);
      }

      // 6. Per-part ID uniqueness, 64-bit initialVisMask, and multi-bucket contiguous slice packing
      const partById = new Map<number, ManifestPartEntry>();
      let expectedLo = 0;
      let expectedHi = 0;
      const meshSlices = new Map<string, ManifestPartSlice[]>();

      for (const p of m.parts) {
        expect(partById.has(p.partId)).toBe(false);
        partById.set(p.partId, p);
        expect(p.name).toMatch(PART_NODE_RE);
        expect(p.name).not.toContain('.');
        if (p.socket !== null) expect(socketIds.has(p.socket)).toBe(true);
        expect(isKnownProfileBone(rigProfile, p.bone)).toBe(true);

        if (p.kind === 'stump') expect(p.initialVisible).toBe(false);
        if (p.initialVisible) {
          if (p.partId < 32) expectedLo = (expectedLo | (1 << p.partId)) >>> 0;
          else expectedHi = (expectedHi | (1 << (p.partId - 32))) >>> 0;
        }

        for (const sl of p.slices) {
          expect(sl.indexCount % 3).toBe(0);
          const list = meshSlices.get(sl.meshName) ?? [];
          list.push(sl);
          meshSlices.set(sl.meshName, list);
        }
      }

      expect(m.crowd.initialVisMask).toEqual([expectedLo, expectedHi]);

      for (const mesh of m.crowd.meshes) {
        const slices = (meshSlices.get(mesh.meshName) ?? []).slice().sort((a, b) => a.indexStart - b.indexStart);
        expect(slices.length).toBeGreaterThan(0);
        let cursorI = 0;
        let cursorV = 0;
        for (const sl of slices) {
          expect(sl.materialBucket).toBe(mesh.materialBucket);
          expect(sl.indexStart).toBe(cursorI);
          expect(sl.vertexStart).toBe(cursorV);
          cursorI += sl.indexCount;
          cursorV += sl.vertexCount;
        }
        expect(cursorI).toBe(mesh.indexCount);
        expect(cursorV).toBe(mesh.vertexCount);
      }

      // 7. Trace joint ownership for every structural socket in manifest
      for (const [sockId, sock] of Object.entries(m.sockets)) {
        if (!sock.jointStyle) continue;
        const hasExplicitProximal = m.parts.some((p) => p.kind === 'joint_proximal' && p.socket === sockId);
        const hasExplicitDistal = m.parts.some((p) => p.kind === 'joint_distal' && p.socket === sockId);
        const hasFoldedProximal = m.parts.some((p) => p.foldedJoints?.proximalSockets?.includes(sockId));
        const hasFoldedDistal = m.parts.some((p) => p.foldedJoints?.distalSocket === sockId);
        expect(hasExplicitProximal || hasFoldedProximal, `${manifestFile} socket "${sockId}" missing proximal joint owner`).toBe(true);
        expect(hasExplicitDistal || hasFoldedDistal, `${manifestFile} socket "${sockId}" missing distal joint owner`).toBe(true);
      }

      // 8. Cross-reference damage cascades, stump reveals, weakpoints, roleSummary, and animation reference
      const weakpointById = new Map(m.weakpoints.map((w) => [w.id, w]));
      for (const p of m.parts) {
        if (!p.damage) continue;
        for (const cid of p.damage.cascadePartIds) {
          expect(partById.has(cid)).toBe(true);
          expect(cid).not.toBe(p.partId);
        }
        if (p.damage.revealStumpPartId !== undefined) {
          const stump = partById.get(p.damage.revealStumpPartId);
          expect(stump?.kind).toBe('stump');
          expect(stump?.initialVisible).toBe(false);
        }
        for (const wid of p.damage.exposeWeakpointIds ?? []) {
          expect(weakpointById.has(wid)).toBe(true);
        }
      }

      for (const wp of m.weakpoints) {
        const wpPart = partById.get(wp.partId);
        expect(wpPart?.kind).toBe('weakpoint');
        expect(isKnownProfileBone(rigProfile, wp.bone)).toBe(true);
        for (const pid of wp.protectedByPartIds) {
          expect(partById.get(pid)?.damage?.detachable).toBe(true);
        }
      }

      expect(m.animation.rigProfile).toBe(m.rigProfile);
      for (const logicalClip of Object.keys(m.animation.clipMap ?? {})) {
        if (m.clips) expect(m.clips[logicalClip]).toBeDefined();
      }
    }

    // 9. Trace representative multi-bucket detach on forearm-cannon-r (biped-bot)
    const cannonPart = readJson<{ id: string; damage: { stumpCap?: unknown } }>(
      path.join(SAMPLES_DIR, 'part.biped-bot.forearm-cannon-r.part.json'),
    );
    const botManifest = readJson<ParabotManifestSample>(path.join(SAMPLES_DIR, 'biped-bot.manifest.json'));
    const cannonEntry = botManifest.parts.find((p) => p.catalogPartId === cannonPart.id)!;
    expect(cannonEntry).toBeDefined();
    // Multi-bucket under one partId (opaque housing + emissive plasma coil)
    expect(cannonEntry.slices.map((s) => s.materialBucket).sort()).toEqual(['emissive', 'opaque']);
    // Authored stumpCap on cannon has matching elbow_r stump reveal (2-slice opaque housing + emissive conduit glow)
    expect(cannonPart.damage.stumpCap).toBeDefined();
    expect(cannonEntry.damage?.revealStumpPartId).toBeDefined();
    const elbowStump = botManifest.parts.find((p) => p.partId === cannonEntry.damage!.revealStumpPartId)!;
    expect(elbowStump.name).toBe('stump_elbow_r');
    expect(elbowStump.socket).toBe('elbow_r');
    expect(elbowStump.bone).toBe('mixamorig:RightArm');
    expect(elbowStump.slices.map((s) => s.materialBucket).sort()).toEqual(['emissive', 'opaque']);
    // Distal elbow joint cascades off with cannon; proximal elbow joint stays intact on RightArm
    const elbowProximal = botManifest.parts.find((p) => p.name === 'joint_elbow_r_proximal')!;
    const elbowDistal = botManifest.parts.find((p) => p.name === 'joint_elbow_r_distal')!;
    expect(cannonEntry.damage!.cascadePartIds).toContain(elbowDistal.partId);
    expect(cannonEntry.damage!.cascadePartIds).not.toContain(elbowProximal.partId);

    // 10. Verify pre-event debris membership vs post-event visMask clearing across BOTH detach orders (R11940-10)
    const getBit = (mask: [number, number], id: number): boolean =>
      id < 32 ? ((mask[0] >>> id) & 1) === 1 : ((mask[1] >>> (id - 32)) & 1) === 1;
    const setBit = (mask: [number, number], id: number, on: boolean): [number, number] => {
      const next: [number, number] = [mask[0], mask[1]];
      if (id < 32) {
        next[0] = (on ? (next[0] | (1 << id)) : (next[0] & ~(1 << id))) >>> 0;
      } else {
        const b = id - 32;
        next[1] = (on ? (next[1] | (1 << b)) : (next[1] & ~(1 << b))) >>> 0;
      }
      return next;
    };
    const applyDetach = (
      manifest: ParabotManifestSample,
      preMask: [number, number],
      partId: number,
    ): { debrisPartIds: number[]; postMask: [number, number] } => {
      const entry = manifest.parts.find((p) => p.partId === partId)!;
      if (!getBit(preMask, partId) || !entry.damage?.detachable) {
        return { debrisPartIds: [], postMask: preMask };
      }
      const debrisPartIds = [partId, ...entry.damage.cascadePartIds.filter((cid) => getBit(preMask, cid))];
      let postMask = setBit(preMask, partId, false);
      for (const cid of entry.damage.cascadePartIds) {
        postMask = setBit(postMask, cid, false);
      }
      if (entry.damage.revealStumpPartId !== undefined) {
        postMask = setBit(postMask, entry.damage.revealStumpPartId, true);
      }
      return { debrisPartIds, postMask };
    };

    const shoulderPart = botManifest.parts.find((p) => p.name === 'part_arm_upper_r')!;
    const shoulderStump = botManifest.parts.find((p) => p.name === 'stump_shoulder_r')!;
    const pauldronR = botManifest.parts.find((p) => p.name === 'armor_pauldron_r')!;

    // Order A: Intact shoulder detach -> excludes hidden stump_elbow_r (22), reveals stump_shoulder_r (21)
    const orderA = applyDetach(botManifest, botManifest.crowd.initialVisMask, shoulderPart.partId);
    expect(orderA.debrisPartIds.sort((a, b) => a - b)).toEqual(
      [shoulderPart.partId, cannonEntry.partId, pauldronR.partId, elbowProximal.partId, elbowDistal.partId].sort(
        (a, b) => a - b,
      ),
    );
    expect(orderA.debrisPartIds).not.toContain(elbowStump.partId);
    expect(getBit(orderA.postMask, shoulderStump.partId)).toBe(true);
    expect(getBit(orderA.postMask, elbowStump.partId)).toBe(false);

    // Order B: Cannon detach first, then shoulder detach -> excludes already-detached cannon & distal joint, includes revealed stump_elbow_r
    const step1 = applyDetach(botManifest, botManifest.crowd.initialVisMask, cannonEntry.partId);
    expect(step1.debrisPartIds.sort((a, b) => a - b)).toEqual(
      [cannonEntry.partId, elbowDistal.partId].sort((a, b) => a - b),
    );
    expect(getBit(step1.postMask, elbowStump.partId)).toBe(true);
    expect(getBit(step1.postMask, elbowProximal.partId)).toBe(true);

    const step2 = applyDetach(botManifest, step1.postMask, shoulderPart.partId);
    expect(step2.debrisPartIds.sort((a, b) => a - b)).toEqual(
      [shoulderPart.partId, pauldronR.partId, elbowProximal.partId, elbowStump.partId].sort((a, b) => a - b),
    );
    expect(step2.debrisPartIds).not.toContain(cannonEntry.partId);
    expect(step2.debrisPartIds).not.toContain(elbowDistal.partId);
    expect(getBit(step2.postMask, shoulderStump.partId)).toBe(true);
    expect(getBit(step2.postMask, elbowStump.partId)).toBe(false);

    // 11. Verify single canonical Spine2 bind position on worked biped-bot chassis (R11940-11)
    const chassisPart = readJson<{
      owningBoneLocal: [number, number, number];
      passThroughBones: Record<string, [number, number, number]>;
    }>(path.join(SAMPLES_DIR, 'part.biped-bot.chassis-industrial.part.json'));
    const waistWorld = botManifest.sockets.waist.worldPosition;
    const spineWorldY = waistWorld[1] + chassisPart.passThroughBones['mixamorig:Spine'][1];
    const spine1WorldY = waistWorld[1] + chassisPart.passThroughBones['mixamorig:Spine1'][1];
    const spine2World = [
      waistWorld[0] + chassisPart.owningBoneLocal[0],
      waistWorld[1] + chassisPart.owningBoneLocal[1],
      waistWorld[2] + chassisPart.owningBoneLocal[2],
    ];
    // Monotonic upward spine chain: waist < Spine < Spine1 < Spine2 < neck
    expect(waistWorld[1]).toBeLessThan(spineWorldY);
    expect(spineWorldY).toBeLessThan(spine1WorldY);
    expect(spine1WorldY).toBeLessThan(spine2World[1]);
    expect(spine2World[1]).toBeLessThan(botManifest.sockets.neck.worldPosition[1]);

    // Every socket in biped-bot.manifest.json reconstructs its worldPosition via exact canonical Mixamo R_bone rotation (R11940-11, R11940-13)
    const norm3 = (v: readonly [number, number, number]): [number, number, number] => {
      const l = Math.hypot(v[0], v[1], v[2]);
      return [v[0] / l, v[1] / l, v[2] / l];
    };
    const cross3 = (a: [number, number, number], b: [number, number, number]): [number, number, number] => [
      a[1] * b[2] - a[2] * b[1],
      a[2] * b[0] - a[0] * b[2],
      a[0] * b[1] - a[1] * b[0],
    ];
    const basisByBone = new Map<string, { x: [number, number, number]; y: [number, number, number]; z: [number, number, number] }>();
    for (const sp of MIXAMO_22_BONE_SPECS) {
      const y = norm3(sp.boneDir);
      const zHint = norm3(sp.forwardHint);
      const xRaw = cross3(y, zHint);
      const x: [number, number, number] =
        xRaw[0] * xRaw[0] + xRaw[1] * xRaw[1] + xRaw[2] * xRaw[2] < 1e-6 ? [1, 0, 0] : norm3(xRaw);
      const z = norm3(cross3(x, y));
      basisByBone.set(sp.name, { x, y, z });
    }
    const boneWorldOrigins: Record<string, number[]> = {
      'mixamorig:Hips': [0, 0.98, 0],
      'mixamorig:Spine2': spine2World,
      'mixamorig:LeftArm': botManifest.sockets.shoulder_l.worldPosition,
      'mixamorig:LeftForeArm': botManifest.sockets.elbow_l.worldPosition,
      'mixamorig:RightArm': botManifest.sockets.shoulder_r.worldPosition,
      'mixamorig:RightForeArm': botManifest.sockets.elbow_r.worldPosition,
      'mixamorig:LeftUpLeg': botManifest.sockets.hip_l.worldPosition,
      'mixamorig:LeftLeg': botManifest.sockets.knee_l.worldPosition,
      'mixamorig:RightUpLeg': botManifest.sockets.hip_r.worldPosition,
      'mixamorig:RightLeg': botManifest.sockets.knee_r.worldPosition,
    };
    for (const [sockName, s] of Object.entries(botManifest.sockets)) {
      const bp = boneWorldOrigins[s.bone];
      const basis = basisByBone.get(s.bone);
      expect(bp, `missing bind origin for ${s.bone}`).toBeDefined();
      expect(basis, `missing canonical Mixamo basis for ${s.bone}`).toBeDefined();
      const [lx, ly, lz] = s.localOffset;
      const recon = [
        bp[0] + basis!.x[0] * lx + basis!.y[0] * ly + basis!.z[0] * lz,
        bp[1] + basis!.x[1] * lx + basis!.y[1] * ly + basis!.z[1] * lz,
        bp[2] + basis!.x[2] * lx + basis!.y[2] * ly + basis!.z[2] * lz,
      ];
      const err = Math.hypot(
        recon[0] - s.worldPosition[0],
        recon[1] - s.worldPosition[1],
        recon[2] - s.worldPosition[2],
      );
      expect(err, `socket "${sockName}" on ${s.bone} failed canonical R_bone forward reconstruction`).toBeLessThan(1e-5);
    }
  });

  it('verifies exact debris vertex and collider alignment on a rotated bind bone and posed frame', () => {
    type Vec3 = [number, number, number];
    // Column-major 4x4 matrix helpers (pure math, keeping @asset-studio/parabot-data zero-dependency)
    const norm = (v: Vec3): Vec3 => {
      const l = Math.hypot(v[0], v[1], v[2]);
      return [v[0] / l, v[1] / l, v[2] / l];
    };
    const cross = (a: Vec3, b: Vec3): Vec3 => [
      a[1] * b[2] - a[2] * b[1],
      a[2] * b[0] - a[0] * b[2],
      a[0] * b[1] - a[1] * b[0],
    ];
    const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
    const dist = (a: Vec3, b: Vec3): number => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
    const makeRigid = (x: Vec3, y: Vec3, z: Vec3, t: Vec3): number[] => [
      x[0], x[1], x[2], 0,
      y[0], y[1], y[2], 0,
      z[0], z[1], z[2], 0,
      t[0], t[1], t[2], 1,
    ];
    const makeTrans = (t: Vec3): number[] => makeRigid([1, 0, 0], [0, 1, 0], [0, 0, 1], t);
    const makeAxisAngle = (axisRaw: Vec3, rad: number): number[] => {
      const [ux, uy, uz] = norm(axisRaw);
      const c = Math.cos(rad);
      const s = Math.sin(rad);
      const omc = 1 - c;
      return makeRigid(
        [c + ux * ux * omc, uy * ux * omc + uz * s, uz * ux * omc - uy * s],
        [ux * uy * omc - uz * s, c + uy * uy * omc, uz * uy * omc + ux * s],
        [ux * uz * omc + uy * s, uy * uz * omc - ux * s, c + uz * uz * omc],
        [0, 0, 0],
      );
    };
    const mulMat4 = (a: number[], b: number[]): number[] => {
      const out = new Array<number>(16).fill(0);
      for (let col = 0; col < 4; col++) {
        for (let row = 0; row < 4; row++) {
          let sum = 0;
          for (let k = 0; k < 4; k++) sum += a[k * 4 + row] * b[col * 4 + k];
          out[col * 4 + row] = sum;
        }
      }
      return out;
    };
    const invertRigid = (m: number[]): number[] => {
      const r00 = m[0], r10 = m[1], r20 = m[2];
      const r01 = m[4], r11 = m[5], r21 = m[6];
      const r02 = m[8], r12 = m[9], r22 = m[10];
      const tx = m[12], ty = m[13], tz = m[14];
      return [
        r00, r01, r02, 0,
        r10, r11, r12, 0,
        r20, r21, r22, 0,
        -(r00 * tx + r10 * ty + r20 * tz),
        -(r01 * tx + r11 * ty + r21 * tz),
        -(r02 * tx + r12 * ty + r22 * tz),
        1,
      ];
    };
    const applyMat4 = (m: number[], v: Vec3): Vec3 => [
      m[0] * v[0] + m[4] * v[1] + m[8] * v[2] + m[12],
      m[1] * v[0] + m[5] * v[1] + m[9] * v[2] + m[13],
      m[2] * v[0] + m[6] * v[1] + m[10] * v[2] + m[14],
    ];

    const rightForeArmSpec = MIXAMO_22_BONE_SPECS.find((s) => s.name === 'mixamorig:RightForeArm')!;
    expect(rightForeArmSpec).toBeDefined();

    // Canonical rotated bind transform M_bind for mixamorig:RightForeArm (+Y along -X, +Z along -Y)
    const yAxis = norm([rightForeArmSpec.boneDir[0], rightForeArmSpec.boneDir[1], rightForeArmSpec.boneDir[2]]);
    const zHint = norm([rightForeArmSpec.forwardHint[0], rightForeArmSpec.forwardHint[1], rightForeArmSpec.forwardHint[2]]);
    const xAxis = norm(cross(yAxis, zHint));
    const zAxis = norm(cross(xAxis, yAxis));
    const bindPos: Vec3 = [-0.46, 1.42, -0.04];
    const mBind = makeRigid(xAxis, yAxis, zAxis, bindPos);
    const mInvBind = invertRigid(mBind);

    // Load worked cannon manifest entry (offset bone-local debrisPivotLocal & collider.center)
    const botManifest = readJson<ParabotManifestSample>(path.join(SAMPLES_DIR, 'biped-bot.manifest.json'));
    const cannon = botManifest.parts.find((p) => p.catalogPartId === 'forearm-cannon-r')!;
    const pivotLocal: Vec3 = [cannon.debrisPivotLocal[0], cannon.debrisPivotLocal[1], cannon.debrisPivotLocal[2]];
    const colliderCenterLocal: Vec3 = [cannon.collider.center[0], cannon.collider.center[1], cannon.collider.center[2]];

    // Sample cannon muzzle vertex in bind mesh space (0.34 m past elbow along -X, plus off-axis detail)
    const vBind: Vec3 = [-0.80, 1.45, -0.01];

    // 1. Extract debris-local vertex & collider center per contract section 6.2
    const vDebris = sub(applyMat4(mInvBind, vBind), pivotLocal);
    const cDebris = sub(colliderCenterLocal, pivotLocal);

    // 2. Test both rest pose (M_live = M_bind) AND animated pose (root translation + 45 deg elbow bend)
    const poses = [
      { name: 'rest', mLive: mBind },
      {
        name: 'posed-45deg-bend',
        mLive: mulMat4(mulMat4(makeTrans([0.35, -0.04, 1.2]), mBind), makeAxisAngle([1, 0.4, 0.2], Math.PI / 4)),
      },
    ];

    for (const pose of poses) {
      // Expected live world positions while still attached to skinned mesh
      const vLiveExpected = applyMat4(pose.mLive, applyMat4(mInvBind, vBind));
      const cLiveExpected = applyMat4(pose.mLive, colliderCenterLocal);

      // Spawn rigid-body debris at M_debris_world = M_live * Translate(debrisPivotLocal)
      const mDebrisWorld = mulMat4(pose.mLive, makeTrans(pivotLocal));
      const vDebrisWorld = applyMat4(mDebrisWorld, vDebris);
      const cDebrisWorld = applyMat4(mDebrisWorld, cDebris);

      expect(dist(vDebrisWorld, vLiveExpected), `${pose.name} vertex mismatch`).toBeLessThan(1e-6);
      expect(dist(cDebrisWorld, cLiveExpected), `${pose.name} collider mismatch`).toBeLessThan(1e-6);
    }
  });
});
