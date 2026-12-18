import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { getRigProfile, isKnownProfileBone } from '@asset-studio/motion';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, '..');
const SCHEMAS_DIR = path.join(DATA_DIR, 'schemas');
const SAMPLES_DIR = path.join(DATA_DIR, 'samples');

function readJson<T = Record<string, unknown>>(filePath: string): T {
  return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
}

const SNAKE_ID_RE = /^[a-z][a-z0-9_]*$/;
const SLUG_RE = /^[a-z0-9][a-z0-9_-]*$/;
const PART_NODE_RE = /^(part|armor|stump|weakpoint|joint)_[a-z0-9_]+$/;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

interface FamilySlotDef {
  role: string;
  required: boolean;
  attachTo: string | null;
  bone: string;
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
  renderingPolicy: { pbrStandardGltf: boolean; vdtmTexturePipeline: boolean; vertexWearAttribute: string };
  domains: Record<
    'robot' | 'bug',
    {
      zones: Record<
        string,
        {
          materialBucket: 'opaque' | 'emissive';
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

interface ManifestPartEntry {
  partId: number;
  name: string;
  catalogPartId?: string;
  slot: string;
  socket: string | null;
  bone: string;
  kind: 'structural' | 'armor' | 'weapon' | 'joint_proximal' | 'joint_distal' | 'stump' | 'weakpoint';
  meshName: string;
  initialVisible: boolean;
  range?: { indexStart: number; indexCount: number; vertexStart: number; vertexCount: number };
  collider: { shape: 'box' | 'capsule' | 'sphere'; center: number[]; halfExtents?: number[]; radius?: number; height?: number };
  debrisPivotOffset: number[];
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
    initialVisMask: [number, number];
    meshes: Array<{ meshName: string; materialBucket: string; vertexCount: number; indexCount: number }>;
  };
  sockets: Record<
    string,
    { parentSocket: string | null; bone: string; worldPosition: number[]; localOffset: number[]; jointStyle?: string; role: string }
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
  clips?: Record<string, { seconds: number; loops: boolean; plantsFeet: boolean; speed?: number }>;
}

const familiesDoc = readJson<FamiliesDoc>(path.join(DATA_DIR, 'families.json'));
const jointsDoc = readJson<JointsDoc>(path.join(DATA_DIR, 'joints.json'));
const materialZonesDoc = readJson<MaterialZonesDoc>(path.join(DATA_DIR, 'material-zones.json'));

describe('@asset-studio/parabot-data contract schemas & tables', () => {
  it('ships valid JSON Schema 2020-12 files for part, recipe, and manifest', () => {
    const expectedSchemas = [
      ['parabot-part.schema.json', 'parabot-part/1'],
      ['parabot-recipe.schema.json', 'parabot-recipe/1'],
      ['parabot-manifest.schema.json', 'parabot-manifest/1'],
    ] as const;

    for (const [filename, schemaConst] of expectedSchemas) {
      const schema = readJson<Record<string, unknown>>(path.join(SCHEMAS_DIR, filename));
      expect(schema.$schema).toBe('https://json-schema.org/draft/2020-12/schema');
      expect(schema.$id).toBe(`https://asset-studio.local/schemas/${schemaConst}`);
      const props = schema.properties as Record<string, Record<string, unknown>>;
      expect(props.schema?.const).toBe(schemaConst);
    }
  });

  it('maps every Parabot family onto a registered @asset-studio/motion rig profile with valid canonical bones', () => {
    expect(familiesDoc.schema).toBe('parabot-families/1');
    expect(familiesDoc.contractVersion).toBe('parabot-v1');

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

      const slotIds = Object.keys(fam.slots);
      let rootSlotCount = 0;
      for (const [slotId, slot] of Object.entries(fam.slots)) {
        expect(slotId).toMatch(SNAKE_ID_RE);
        expect(slotId).not.toContain('.');
        if (slot.attachTo === null) {
          rootSlotCount++;
        } else {
          expect(slot.attachTo).toMatch(SNAKE_ID_RE);
          expect(slot.attachTo).not.toContain('.');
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

    const robotStyles = styleIds.filter((id) => jointsDoc.styles[id].domain === 'robot');
    const bugStyles = styleIds.filter((id) => jointsDoc.styles[id].domain === 'bug');
    expect(robotStyles).toHaveLength(5);
    expect(bugStyles).toHaveLength(3);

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

  it('defines PBR material zones with no vdtm-texture dependency and valid presets', () => {
    expect(materialZonesDoc.schema).toBe('parabot-material-zones/1');
    expect(materialZonesDoc.sand3dMaterialPrefix).toBe('zone:');
    expect(materialZonesDoc.renderingPolicy.pbrStandardGltf).toBe(true);
    expect(materialZonesDoc.renderingPolicy.vdtmTexturePipeline).toBe(false);

    for (const domain of ['robot', 'bug'] as const) {
      for (const [, z] of Object.entries(materialZonesDoc.domains[domain].zones)) {
        expect(z.defaults.color).toMatch(HEX_COLOR_RE);
        expect(z.defaults.emissive).toMatch(HEX_COLOR_RE);
        expect(z.defaults.roughness).toBeGreaterThanOrEqual(0);
        expect(z.defaults.roughness).toBeLessThanOrEqual(1);
        expect(z.defaults.metalness).toBeGreaterThanOrEqual(0);
        expect(z.defaults.metalness).toBeLessThanOrEqual(1);
      }
    }

    for (const [presetId, preset] of Object.entries(materialZonesDoc.presets)) {
      expect(presetId).toMatch(SLUG_RE);
      expect(preset.wear).toBeGreaterThanOrEqual(0);
      expect(preset.wear).toBeLessThanOrEqual(1);
      const validZones = materialZonesDoc.domains[preset.domain].zones;
      for (const [zoneName, override] of Object.entries(preset.zones)) {
        expect(validZones[zoneName]).toBeDefined();
        if (override.color) expect(override.color).toMatch(HEX_COLOR_RE);
        if (override.emissive) expect(override.emissive).toMatch(HEX_COLOR_RE);
      }
    }
  });
});

describe('@asset-studio/parabot-data worked samples', () => {
  it('validates all sample parabot-part/1 files (sand3d & external GLB)', () => {
    const partFiles = fs.readdirSync(SAMPLES_DIR).filter((f) => f.endsWith('.part.json'));
    expect(partFiles.length).toBeGreaterThanOrEqual(3);

    const allZoneNames = new Set([
      ...Object.keys(materialZonesDoc.domains.robot.zones),
      ...Object.keys(materialZonesDoc.domains.bug.zones),
    ]);

    for (const file of partFiles) {
      const part = readJson<Record<string, unknown>>(path.join(SAMPLES_DIR, file));
      expect(part.schema).toBe('parabot-part/1');
      expect(part.id).toMatch(SLUG_RE);
      expect(part.slot).toMatch(SNAKE_ID_RE);
      if (part.attachTo !== null) {
        expect(part.attachTo).toMatch(SNAKE_ID_RE);
      }

      const families = part.families as string[];
      expect(families.length).toBeGreaterThan(0);
      for (const famId of families) {
        const fam = familiesDoc.families[famId];
        expect(fam).toBeDefined();
        expect(fam.slots[part.slot as string]).toBeDefined();
      }

      const childSockets = part.childSockets as Record<string, { role: string; jointStyle?: string }>;
      for (const [sockId, sock] of Object.entries(childSockets)) {
        expect(sockId).toMatch(SNAKE_ID_RE);
        expect(sockId).not.toContain('.');
        if (sock.jointStyle) {
          expect(jointsDoc.styles[sock.jointStyle]).toBeDefined();
        }
      }

      const materials = part.materials as { zoneMap?: Record<string, string> };
      for (const zone of Object.values(materials.zoneMap ?? {})) {
        expect(allZoneNames.has(zone)).toBe(true);
      }
    }
  });

  it('validates all sample parabot-recipe/1 files (4-stream locked RNG & native L/R asymmetry)', () => {
    const recipeFiles = fs.readdirSync(SAMPLES_DIR).filter((f) => f.endsWith('.recipe.json'));
    expect(recipeFiles).toEqual(expect.arrayContaining(['biped-bot.recipe.json', 'hexapod-bug.recipe.json']));

    for (const file of recipeFiles) {
      const recipe = readJson<{
        schema: string;
        id: string;
        family: string;
        generatorVersion: string;
        seeds: Record<string, number>;
        slots: Record<string, { partId: string; jointStyle?: string }>;
        joints: { defaultStyle: string; overrides?: Record<string, string> };
        finish: { preset?: string; wear?: number };
      }>(path.join(SAMPLES_DIR, file));

      expect(recipe.schema).toBe('parabot-recipe/1');
      expect(recipe.id).toMatch(SLUG_RE);
      expect(Object.keys(recipe.seeds).sort()).toEqual(['finish', 'frame', 'joints', 'parts']);

      const fam = familiesDoc.families[recipe.family];
      expect(fam).toBeDefined();

      // Required slots must be populated
      for (const [slotId, slotDef] of Object.entries(fam.slots)) {
        if (slotDef.required) {
          expect(recipe.slots[slotId], `${file} missing required slot ${slotId}`).toBeDefined();
        }
      }
      // Every slot in recipe must belong to the family
      for (const [slotId, entry] of Object.entries(recipe.slots)) {
        expect(fam.slots[slotId], `${file} unknown slot ${slotId}`).toBeDefined();
        expect(entry.partId).toMatch(SLUG_RE);
        if (entry.jointStyle) expect(jointsDoc.styles[entry.jointStyle]).toBeDefined();
      }

      expect(jointsDoc.styles[recipe.joints.defaultStyle]).toBeDefined();
      for (const [sock, style] of Object.entries(recipe.joints.overrides ?? {})) {
        expect(sock).toMatch(SNAKE_ID_RE);
        expect(jointsDoc.styles[style]).toBeDefined();
      }
      if (recipe.finish.preset) {
        expect(materialZonesDoc.presets[recipe.finish.preset]?.domain).toBe(fam.domain);
      }
    }

    // Verify native L/R asymmetry in both worked recipes
    const botRecipe = readJson<{ slots: Record<string, { partId: string }> }>(
      path.join(SAMPLES_DIR, 'biped-bot.recipe.json'),
    );
    expect(botRecipe.slots.arm_lower_l.partId).not.toBe(botRecipe.slots.arm_lower_r.partId);

    const bugRecipe = readJson<{ slots: Record<string, { partId: string }> }>(
      path.join(SAMPLES_DIR, 'hexapod-bug.recipe.json'),
    );
    expect(bugRecipe.slots.forelimb_l.partId).not.toBe(bugRecipe.slots.forelimb_r.partId);
  });

  it('enforces all crowd-masking, partRange, collider, weakpoint & rig invariants on sample manifests', () => {
    const manifestFiles = fs.readdirSync(SAMPLES_DIR).filter((f) => f.endsWith('.manifest.json'));
    expect(manifestFiles).toEqual(expect.arrayContaining(['biped-bot.manifest.json', 'hexapod-bug.manifest.json']));

    for (const file of manifestFiles) {
      const m = readJson<ParabotManifestSample>(path.join(SAMPLES_DIR, file));
      expect(m.schema).toBe('parabot-manifest/1');
      expect(m.contractVersion).toBe('parabot-v1');
      expect(m.exportMode).toBe('merged');
      expect(m.axes).toEqual({ up: '+Y', forward: '+Z', left: '+X', units: 'meters' });

      const fam = familiesDoc.families[m.family];
      expect(fam).toBeDefined();
      expect(m.domain).toBe(fam.domain);
      expect(m.rigProfile).toBe(fam.rigProfile);
      expect(m.rigContractVersion).toBe(fam.rigContractVersion);

      const rigProfile = getRigProfile(m.rigProfile)!;
      expect(rigProfile).toBeDefined();

      // Crowd header checks
      expect(m.crowd.partIdAttribute).toBe('_PARABOT_PART_ID');
      expect(m.crowd.maxParts).toBe(64);
      expect(m.crowd.partCount).toBe(m.parts.length);
      expect(m.crowd.drawCallCount).toBe(m.crowd.meshes.length);
      expect(m.crowd.drawCallCount).toBeLessThanOrEqual(2);

      // Socket checks
      const socketIds = new Set(Object.keys(m.sockets));
      for (const [sockId, sock] of Object.entries(m.sockets)) {
        expect(sockId).toMatch(SNAKE_ID_RE);
        expect(sockId).not.toContain('.');
        if (sock.parentSocket !== null) {
          expect(socketIds.has(sock.parentSocket)).toBe(true);
        }
        expect(isKnownProfileBone(rigProfile, sock.bone)).toBe(true);
        if (sock.jointStyle) expect(jointsDoc.styles[sock.jointStyle]).toBeDefined();
      }

      // Per-part checks + recompute exact 64-bit initialVisMask + verify contiguous non-overlapping ranges
      const partById = new Map<number, ManifestPartEntry>();
      let expectedLo = 0;
      let expectedHi = 0;
      const meshRanges = new Map<string, Array<{ indexStart: number; indexCount: number; vertexStart: number; vertexCount: number }>>();

      for (const p of m.parts) {
        expect(Number.isInteger(p.partId) && p.partId >= 0 && p.partId < 64).toBe(true);
        expect(partById.has(p.partId), `${file} duplicate partId ${p.partId}`).toBe(false);
        partById.set(p.partId, p);

        expect(p.name).toMatch(PART_NODE_RE);
        expect(p.name).not.toContain('.');
        expect(p.slot).toMatch(SNAKE_ID_RE);
        if (p.socket !== null) expect(socketIds.has(p.socket)).toBe(true);
        expect(isKnownProfileBone(rigProfile, p.bone)).toBe(true);

        if (p.kind === 'stump') {
          expect(p.initialVisible, `${file} stump ${p.name} must start hidden`).toBe(false);
        }
        if (p.initialVisible) {
          if (p.partId < 32) expectedLo = (expectedLo | (1 << p.partId)) >>> 0;
          else expectedHi = (expectedHi | (1 << (p.partId - 32))) >>> 0;
        }

        expect(p.range).toBeDefined();
        expect(p.range!.indexCount % 3).toBe(0);
        const list = meshRanges.get(p.meshName) ?? [];
        list.push(p.range!);
        meshRanges.set(p.meshName, list);
      }

      expect(m.crowd.initialVisMask).toEqual([expectedLo, expectedHi]);

      // Verify exact contiguous non-overlapping vertex & index packing per mesh
      for (const mesh of m.crowd.meshes) {
        const ranges = (meshRanges.get(mesh.meshName) ?? []).slice().sort((a, b) => a.indexStart - b.indexStart);
        expect(ranges.length).toBeGreaterThan(0);
        let cursorI = 0;
        let cursorV = 0;
        for (const r of ranges) {
          expect(r.indexStart).toBe(cursorI);
          expect(r.vertexStart).toBe(cursorV);
          cursorI += r.indexCount;
          cursorV += r.vertexCount;
        }
        expect(cursorI).toBe(mesh.indexCount);
        expect(cursorV).toBe(mesh.vertexCount);
      }

      // Cross-reference damage cascades, stump reveals, weakpoints, and roleSummary
      const weakpointById = new Map(m.weakpoints.map((w) => [w.id, w]));
      for (const p of m.parts) {
        if (!p.damage) continue;
        for (const cid of p.damage.cascadePartIds) {
          expect(partById.has(cid)).toBe(true);
          expect(cid).not.toBe(p.partId);
        }
        if (p.damage.revealStumpPartId !== undefined) {
          const stump = partById.get(p.damage.revealStumpPartId);
          expect(stump).toBeDefined();
          expect(stump!.kind).toBe('stump');
          expect(stump!.initialVisible).toBe(false);
        }
        for (const wid of p.damage.exposeWeakpointIds ?? []) {
          expect(weakpointById.has(wid)).toBe(true);
        }
      }

      for (const wp of m.weakpoints) {
        const wpPart = partById.get(wp.partId);
        expect(wpPart).toBeDefined();
        expect(wpPart!.kind).toBe('weakpoint');
        expect(isKnownProfileBone(rigProfile, wp.bone)).toBe(true);
        expect(wp.damageMultiplier).toBeGreaterThan(1);
        expect(wp.protectedByPartIds.length).toBeGreaterThan(0);
        for (const pid of wp.protectedByPartIds) {
          const protector = partById.get(pid);
          expect(protector).toBeDefined();
          expect(protector!.damage?.detachable).toBe(true);
        }
      }

      for (const id of [
        ...m.roleSummary.mobilityPartIds,
        ...m.roleSummary.weaponPartIds,
        ...m.roleSummary.sensorPartIds,
        ...m.roleSummary.armorPartIds,
      ]) {
        expect(partById.has(id)).toBe(true);
      }
      for (const wid of m.roleSummary.coreWeakpointIds) {
        expect(weakpointById.has(wid)).toBe(true);
      }
    }
  });
});
