/**
 * Browser-safe zero-server loaders for canonical `@asset-studio/paracritter-data`
 * contract files (`rig-contract.json`, `families.json`, `bone-maps.json`).
 */
import rigContractJson from '@asset-studio/paracritter-data/rig-contract.json' with { type: 'json' };
import familiesJson from '@asset-studio/paracritter-data/families.json' with { type: 'json' };
import boneMapsJson from '@asset-studio/paracritter-data/bone-maps.json' with { type: 'json' };
import type { CreatureFamilyId } from '@asset-studio/motion';

export const CREATURE_CONTRACT_VERSION = 'creature-v1' as const;

export const PARACRITTER_RIG_CONTRACT = rigContractJson;
export const PARACRITTER_FAMILIES_DATA = familiesJson;
export const PARACRITTER_BONE_MAPS_DATA = boneMapsJson;

export interface FamilyContractSummary {
  id: CreatureFamilyId;
  label: string;
  description: string;
  coreBones: readonly string[];
  omittedCoreSlots: readonly string[];
  contactLayout: 'fore_hind' | 'bipedal_hind' | 'radial' | 'none';
  supportReferenceBones: readonly string[];
  slotResolution: {
    primaryRoot: string;
    torsoAnchor: string;
    hitBone: string;
    headParent: string;
  };
  wingsRequired: boolean;
}

/** Return the list of versioned canonical family IDs declared in `families.json`. */
export function listCreatureFamilies(): readonly CreatureFamilyId[] {
  return Object.keys(familiesJson.families) as CreatureFamilyId[];
}

/** Look up a family contract summary by canonical family ID (`quad-v1`, `avian-v1`, etc.). */
export function getCreatureFamilyContract(familyId: string): FamilyContractSummary | null {
  const raw = (familiesJson.families as Record<string, Record<string, unknown>>)[familyId];
  if (!raw) return null;
  const sr = (raw.slotResolution as Record<string, string> | undefined) ?? {};
  return {
    id: familyId as CreatureFamilyId,
    label: String(raw.label ?? familyId),
    description: String(raw.description ?? ''),
    coreBones: (raw.coreBones as string[] | undefined) ?? ['root', 'head'],
    omittedCoreSlots: (raw.omittedCoreSlots as string[] | undefined) ?? [],
    contactLayout: (raw.contactLayout as FamilyContractSummary['contactLayout'] | undefined) ?? 'none',
    supportReferenceBones: (raw.supportReferenceBones as string[] | undefined) ?? [],
    slotResolution: {
      primaryRoot: sr.primaryRoot ?? 'pelvis',
      torsoAnchor: sr.torsoAnchor ?? 'chest',
      hitBone: sr.hitBone ?? 'chest',
      headParent: sr.headParent ?? 'last(neck) | chest',
    },
    wingsRequired: raw.wingsRequired === true,
  };
}

/** Canonical tack slot default bone resolution rules from `rig-contract.json`. */
export function getContractTackSlots(): Readonly<Record<string, { defaultBoneSlot: string; purpose: string }>> {
  return (rigContractJson.attachmentSlots.tackSlots ?? {}) as Record<
    string,
    { defaultBoneSlot: string; purpose: string }
  >;
}

/** Canonical rider/mount anchor default bone resolution rules from `rig-contract.json`. */
export function getContractRiderAnchors(): Readonly<Record<string, { defaultBoneSlot: string; purpose: string }>> {
  return (rigContractJson.attachmentSlots.riderAndMountAnchors ?? {}) as Record<
    string,
    { defaultBoneSlot: string; purpose: string }
  >;
}
