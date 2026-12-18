import familiesData from '@asset-studio/parabot-data/families.json' with { type: 'json' };
import jointsData from '@asset-studio/parabot-data/joints.json' with { type: 'json' };
import materialZonesData from '@asset-studio/parabot-data/material-zones.json' with { type: 'json' };
import type {
  ParabotDomain,
  ParabotFamilyId,
  ParabotFamilySpec,
  ParabotJointStyleId,
  ParabotJointStyleSpec,
  ParabotMaterialZoneId,
} from './types.js';

export interface PalettePresetSpec {
  domain: ParabotDomain;
  label: string;
  wear: number;
  zones: Record<
    string,
    {
      color?: string;
      roughness?: number;
      metalness?: number;
      emissive?: string;
      emissiveIntensity?: number;
    }
  >;
}

export interface MaterialZoneSpec {
  label: string;
  materialBucket: 'opaque' | 'emissive';
  lutIndex: number;
  description: string;
  defaults: {
    color: string;
    roughness: number;
    metalness: number;
    emissive: string;
    emissiveIntensity: number;
  };
}

const FAMILIES = familiesData.families as unknown as Record<ParabotFamilyId, ParabotFamilySpec>;
const JOINTS = jointsData.styles as unknown as Record<ParabotJointStyleId, ParabotJointStyleSpec>;
const DOMAINS = materialZonesData.domains as unknown as Record<
  ParabotDomain,
  { zones: Record<string, MaterialZoneSpec> }
>;
const PRESETS = materialZonesData.presets as unknown as Record<string, PalettePresetSpec>;

export const PARABOT_FAMILY_IDS: readonly ParabotFamilyId[] = Object.keys(FAMILIES) as ParabotFamilyId[];
export const PARABOT_JOINT_STYLE_IDS: readonly ParabotJointStyleId[] = Object.keys(JOINTS) as ParabotJointStyleId[];
export const PARABOT_PALETTE_PRESET_IDS: readonly string[] = Object.keys(PRESETS);

export function getFamilySpec(familyId: ParabotFamilyId): ParabotFamilySpec {
  const fam = FAMILIES[familyId];
  if (!fam) {
    throw new Error(`Unknown parabot family "${familyId}" (known: ${PARABOT_FAMILY_IDS.join(', ')})`);
  }
  return fam;
}

export function listFamilies(): Array<{ id: ParabotFamilyId; spec: ParabotFamilySpec }> {
  return PARABOT_FAMILY_IDS.map((id) => ({ id, spec: FAMILIES[id] }));
}

export function getJointStyleSpec(styleId: ParabotJointStyleId): ParabotJointStyleSpec {
  const j = JOINTS[styleId];
  if (!j) {
    throw new Error(`Unknown parabot joint style "${styleId}" (known: ${PARABOT_JOINT_STYLE_IDS.join(', ')})`);
  }
  return j;
}

export function listJointStyles(domain?: ParabotDomain): ParabotJointStyleSpec[] {
  const all = Object.values(JOINTS);
  return domain ? all.filter((j) => j.domain === domain) : all;
}

export function getDomainMaterialZones(domain: ParabotDomain): Record<string, MaterialZoneSpec> {
  return DOMAINS[domain].zones;
}

export function getAllCanonicalZoneSpecs(): Record<ParabotMaterialZoneId, MaterialZoneSpec> {
  return {
    ...DOMAINS.robot.zones,
    ...DOMAINS.bug.zones,
  } as Record<ParabotMaterialZoneId, MaterialZoneSpec>;
}

export function getPalettePreset(presetId: string): PalettePresetSpec | undefined {
  return PRESETS[presetId];
}

export function listPalettePresets(domain?: ParabotDomain): Array<{ id: string; spec: PalettePresetSpec }> {
  return Object.entries(PRESETS)
    .filter(([, spec]) => !domain || spec.domain === domain)
    .map(([id, spec]) => ({ id, spec }));
}
