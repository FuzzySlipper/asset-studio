/**
 * Data-driven rig-profile registry for `@asset-studio/motion` and `studio motion …`.
 *
 * Replaces hardcoded `mixamo-22 | mpfb-57-fps | mpfb-123` ternaries with one uniform
 * `RigProfileDefinition` registry populated from:
 * - Built-in Parahuman humanoid profiles (`mixamo-22`, `mpfb-57-fps`, `mpfb-123`)
 * - Canonical Paracritter creature contract JSON data (`@asset-studio/paracritter-data`:
 *   `rig-contract.json`, `families.json`, `bone-maps.json`) covering all 7 families
 *   (`quad-v1`, `avian-v1`, `flyer-v1`, `serpent-v1`, `arachnid-v1`, `tripod-v1`, `polypod-v1`).
 */
import rigContractJson from '@asset-studio/paracritter-data/rig-contract.json' with { type: 'json' };
import familiesJson from '@asset-studio/paracritter-data/families.json' with { type: 'json' };
import boneMapsJson from '@asset-studio/paracritter-data/bone-maps.json' with { type: 'json' };
import firstPersonRigContractJson from './first-person-rig-contract.json' with { type: 'json' };
import humanoidRigContractJson from './humanoid-rig-contract.json' with { type: 'json' };
import { MIXAMO_22_BONE_SPECS, MIXAMO_22_OPTIONAL_EYES } from './mixamo-rig.js';

export type HumanoidRigProfileId = 'ue5-core-82' | 'fp-view-68' | 'ue5-fps-72' | 'mpfb-123' | 'mpfb-57-fps' | 'mixamo-22';

export const CANONICAL_HUMANOID_RIG_ID: HumanoidRigProfileId = 'ue5-core-82';
export const CANONICAL_FPS_RIG_ID: HumanoidRigProfileId = 'fp-view-68';
export const HUMANOID_RIG_CONTRACT = humanoidRigContractJson;
export const UE5_CORE_82_JOINT_NAMES: readonly string[] = humanoidRigContractJson.joints.map((j) => j.name);
export const UE5_FPS_72_JOINT_NAMES: readonly string[] = [...humanoidRigContractJson.fpsJointNames];

export type CreatureFamilyId =
  | 'quad-v1'
  | 'avian-v1'
  | 'flyer-v1'
  | 'serpent-v1'
  | 'arachnid-v1'
  | 'tripod-v1'
  | 'polypod-v1';

export type CanonicalRigProfileId = HumanoidRigProfileId | CreatureFamilyId;

export type FootStyleId = 'digitigrade' | 'unguligrade' | 'plantigrade' | 'graviportal';

export type ContactLayoutKind = 'fore_hind' | 'bipedal_hind' | 'radial' | 'none';

export interface RigChainSpec {
  id: string;
  /** Stem prefix for 1-based 2-digit indexed bones (`{stem}_{01..N}[_{side}]`). */
  stem: string;
  side?: 'l' | 'r';
  pattern: string;
  parent: string;
  child?: string;
  min: number;
  max: number;
  defaultCount: number;
  leaf?: string;
  optional?: boolean;
  direction?: string;
}

export interface FootStyleLimbIkSpec {
  runtimeIkChain: readonly [string, string, string];
  bendJoint: string;
  poleDirection: readonly [number, number, number];
  groundContactBone: string;
}

export interface RigLegSpec {
  id: string;
  side: 'l' | 'r' | 'c';
  kind: 'fore' | 'hind' | 'radial';
  parent: string;
  /** Ordered full anatomical chain (`?`-stripped names), proximal to distal before `leaf`. */
  bones: readonly string[];
  requiredBones: readonly string[];
  optionalBones: readonly string[];
  leaf: string;
  /** Family-defined contract runtime IK override (used by `arachnid-v1`, `polypod-v1` radial legs). */
  runtimeIk?: {
    chain: readonly [string, string, string];
    poleDirection: readonly [number, number, number];
    bendJoint: string;
  };
}

export interface ResolvedLegIk {
  legId: string;
  side: 'l' | 'r' | 'c';
  kind: 'fore' | 'hind' | 'radial';
  chain: [string, string, string];
  bendJoint: string;
  poleDirection: [number, number, number];
  groundContactBone: string;
  leaf: string;
}

export interface RigExpectedRest {
  up: '+Y';
  forward: '+Z';
  left: '+X';
  grounded: boolean;
  /** Pair of left/right hip or girdle bones used to verify +Z facing on humanoid rigs. */
  facingCheckPair?: readonly [string, string];
  /** Expected world Y bounds (m) for rest hips/pelvis (humanoid rigs). */
  hipsHeightBoundsM?: readonly [number, number];
  /** Expected world Y bounds (m) for animated hips/pelvis (humanoid rigs). */
  hipsMotionBoundsM?: readonly [number, number];
  /** Longitudinal origin invariant max `|z_mid|` in metres (creature rigs: 0.005 m). */
  originZMaxM?: number;
}

export interface RigProfileDefinition {
  id: string;
  label: string;
  aliases: readonly string[];
  kind: 'humanoid' | 'creature';
  contractVersion: 'humanoid-v2' | 'first-person-v1' | 'humanoid-v1' | 'creature-v1';
  family?: CreatureFamilyId;
  contactLayout: ContactLayoutKind;
  rootBone: string;
  primaryRoot: string;
  torsoAnchor: string;
  /** Canonical bones whose rest world Y above mean feet defines non-tail-inclusive support height. */
  supportReferenceBones?: readonly string[];
  /** Reported expected joint count when a GLB has no skeleton or for coverage denominator. */
  expectedJointCount: number;
  /** Static required joint names always expected on conformant rigs of this profile. */
  requiredJoints: readonly string[];
  /** Static optional joint names recognized cleanly without counting as extra joints. */
  optionalJoints: readonly string[];
  /** Patterns matching valid declared chains and optional features (e.g. `tail_01`, `ear_01_l`). */
  optionalPatterns: readonly RegExp[];
  declaredChains: Readonly<Record<string, RigChainSpec>>;
  ikLegs: readonly RigLegSpec[];
  supportedFootStyles?: readonly FootStyleId[];
  wingsRequired?: boolean;
  /** Humanoid foot/toe contact nodes with sole offsets. */
  footNodes?: ReadonlyArray<{ name: string; soleOffsetM: number }>;
  /** Reference parent->child pairs for canonical rest-direction comparison (e.g. Mixamo T-pose). */
  restChildPairs?: ReadonlyArray<readonly [string, string]>;
  allowPrefixStripping: boolean;
  expectedRest: RigExpectedRest;
}

/** Raw typed views of the canonical `@asset-studio/paracritter-data` JSON contract files. */
export const PARACRITTER_CONTRACT = rigContractJson;
export const PARACRITTER_FAMILIES = familiesJson;
export const PARACRITTER_BONE_MAPS = boneMapsJson;

/**
 * Exact 57-bone FPS skeleton hierarchy matching `rusty-parahuman` (`mpfb-57-fps`) in parent-before-child order.
 * Kept here so `rig-registry.ts` and `fps-rig.ts` have zero circular import dependency.
 */
export const MPFB_57_CORE_JOINT_NAMES: readonly string[] = [
  'pelvis', 'spine_01', 'spine_02', 'spine_03', 'spine_04', 'neck_01', 'head',
  'clavicle_l', 'upperarm_l', 'lowerarm_l', 'hand_l', 'lowerarm_twist_01_l', 'lowerarm_twist_02_l',
  'middle_01_l', 'middle_02_l', 'middle_03_l',
  'index_01_l', 'index_02_l', 'index_03_l',
  'ring_01_l', 'ring_02_l', 'ring_03_l',
  'pinky_01_l', 'pinky_02_l', 'pinky_03_l',
  'thumb_01_l', 'thumb_02_l', 'thumb_03_l',
  'clavicle_r', 'upperarm_r', 'lowerarm_r', 'hand_r', 'lowerarm_twist_01_r', 'lowerarm_twist_02_r',
  'middle_01_r', 'middle_02_r', 'middle_03_r',
  'index_01_r', 'index_02_r', 'index_03_r',
  'ring_01_r', 'ring_02_r', 'ring_03_r',
  'pinky_01_r', 'pinky_02_r', 'pinky_03_r',
  'thumb_01_r', 'thumb_02_r', 'thumb_03_r',
  'thigh_l', 'calf_l', 'foot_l', 'ball_l',
  'thigh_r', 'calf_r', 'foot_r', 'ball_r',
];

const MIXAMO_REST_CHILD_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['mixamorig:Hips', 'mixamorig:Spine'],
  ['mixamorig:Spine', 'mixamorig:Spine1'],
  ['mixamorig:Spine1', 'mixamorig:Spine2'],
  ['mixamorig:Spine2', 'mixamorig:Neck'],
  ['mixamorig:Neck', 'mixamorig:Head'],
  ['mixamorig:LeftShoulder', 'mixamorig:LeftArm'],
  ['mixamorig:LeftArm', 'mixamorig:LeftForeArm'],
  ['mixamorig:LeftForeArm', 'mixamorig:LeftHand'],
  ['mixamorig:RightShoulder', 'mixamorig:RightArm'],
  ['mixamorig:RightArm', 'mixamorig:RightForeArm'],
  ['mixamorig:RightForeArm', 'mixamorig:RightHand'],
  ['mixamorig:LeftUpLeg', 'mixamorig:LeftLeg'],
  ['mixamorig:LeftLeg', 'mixamorig:LeftFoot'],
  ['mixamorig:LeftFoot', 'mixamorig:LeftToeBase'],
  ['mixamorig:RightUpLeg', 'mixamorig:RightLeg'],
  ['mixamorig:RightLeg', 'mixamorig:RightFoot'],
  ['mixamorig:RightFoot', 'mixamorig:RightToeBase'],
];

const HUMANOID_PROFILES: RigProfileDefinition[] = [
  {
    id: 'ue5-core-82',
    label: 'UE5/MetaHuman Core 82-Bone Canonical Humanoid (humanoid-v2)',
    aliases: ['humanoid-v2', 'ue5-core', 'metahuman-core', 'ue5', 'ue5-82'],
    kind: 'humanoid',
    contractVersion: 'humanoid-v2',
    contactLayout: 'bipedal_hind',
    rootBone: 'root',
    primaryRoot: 'pelvis',
    torsoAnchor: 'spine_05',
    expectedJointCount: UE5_CORE_82_JOINT_NAMES.length,
    requiredJoints: UE5_CORE_82_JOINT_NAMES,
    optionalJoints: [],
    optionalPatterns: [],
    declaredChains: {},
    ikLegs: [
      {
        id: 'hl',
        side: 'l',
        kind: 'hind',
        parent: 'pelvis',
        bones: ['thigh_l', 'calf_l', 'foot_l', 'ball_l'],
        requiredBones: ['thigh_l', 'calf_l', 'foot_l', 'ball_l'],
        optionalBones: [],
        leaf: 'ball_l',
      },
      {
        id: 'hr',
        side: 'r',
        kind: 'hind',
        parent: 'pelvis',
        bones: ['thigh_r', 'calf_r', 'foot_r', 'ball_r'],
        requiredBones: ['thigh_r', 'calf_r', 'foot_r', 'ball_r'],
        optionalBones: [],
        leaf: 'ball_r',
      },
    ],
    footNodes: [
      { name: 'ball_l', soleOffsetM: 0.015 },
      { name: 'ball_r', soleOffsetM: 0.015 },
      { name: 'foot_l', soleOffsetM: 0.079 },
      { name: 'foot_r', soleOffsetM: 0.079 },
    ],
    allowPrefixStripping: false,
    expectedRest: {
      up: '+Y',
      forward: '+Z',
      left: '+X',
      grounded: true,
      facingCheckPair: ['thigh_l', 'thigh_r'],
      hipsHeightBoundsM: [0.55, 1.35],
      hipsMotionBoundsM: [0.20, 1.55],
    },
  },
  {
    id: 'fp-view-68',
    label: 'First-Person View Rig (68 joints, rooted at the eye, UE5 arm and leg axes)',
    aliases: ['first-person-v1', 'fp-view', 'fp-rig'],
    kind: 'humanoid',
    contractVersion: 'first-person-v1',
    contactLayout: 'none',
    rootBone: 'root',
    primaryRoot: 'spine_05',
    torsoAnchor: 'spine_05',
    expectedJointCount: firstPersonRigContractJson.joints.length,
    requiredJoints: firstPersonRigContractJson.joints.map((j) => j.name),
    optionalJoints: [],
    optionalPatterns: [],
    declaredChains: {},
    ikLegs: [],
    footNodes: [],
    allowPrefixStripping: false,
    expectedRest: { up: '+Y', forward: '+Z', left: '+X', grounded: false, facingCheckPair: ['upperarm_l', 'upperarm_r'] },
  },
  {
    id: 'ue5-fps-72',
    label: 'UE5/MetaHuman Core 72-Bone First-Person Subset (humanoid-v2)',
    aliases: ['humanoid-v2-fps', 'ue5-fps', 'ue5-72-fps'],
    kind: 'humanoid',
    contractVersion: 'humanoid-v2',
    contactLayout: 'bipedal_hind',
    rootBone: 'root',
    primaryRoot: 'pelvis',
    torsoAnchor: 'spine_05',
    expectedJointCount: UE5_FPS_72_JOINT_NAMES.length,
    requiredJoints: UE5_FPS_72_JOINT_NAMES,
    optionalJoints: [],
    optionalPatterns: [],
    declaredChains: {},
    ikLegs: [
      {
        id: 'hl',
        side: 'l',
        kind: 'hind',
        parent: 'pelvis',
        bones: ['thigh_l', 'calf_l', 'foot_l', 'ball_l'],
        requiredBones: ['thigh_l', 'calf_l', 'foot_l', 'ball_l'],
        optionalBones: [],
        leaf: 'ball_l',
      },
      {
        id: 'hr',
        side: 'r',
        kind: 'hind',
        parent: 'pelvis',
        bones: ['thigh_r', 'calf_r', 'foot_r', 'ball_r'],
        requiredBones: ['thigh_r', 'calf_r', 'foot_r', 'ball_r'],
        optionalBones: [],
        leaf: 'ball_r',
      },
    ],
    footNodes: [
      { name: 'ball_l', soleOffsetM: 0.015 },
      { name: 'ball_r', soleOffsetM: 0.015 },
      { name: 'foot_l', soleOffsetM: 0.079 },
      { name: 'foot_r', soleOffsetM: 0.079 },
    ],
    allowPrefixStripping: false,
    expectedRest: {
      up: '+Y',
      forward: '+Z',
      left: '+X',
      grounded: true,
      facingCheckPair: ['thigh_l', 'thigh_r'],
      hipsHeightBoundsM: [0.55, 1.35],
      hipsMotionBoundsM: [0.20, 1.55],
    },
  },
  {
    id: 'mixamo-22',
    label: 'Mixamo-22 Humanoid',
    aliases: ['mixamo-22+eyes', 'mixamo', 'mixamo22'],
    kind: 'humanoid',
    contractVersion: 'humanoid-v1',
    contactLayout: 'bipedal_hind',
    rootBone: 'mixamorig:Hips',
    primaryRoot: 'mixamorig:Hips',
    torsoAnchor: 'mixamorig:Spine2',
    expectedJointCount: MIXAMO_22_BONE_SPECS.length,
    requiredJoints: MIXAMO_22_BONE_SPECS.map((s) => s.name),
    optionalJoints: [...MIXAMO_22_OPTIONAL_EYES],
    optionalPatterns: [],
    declaredChains: {},
    ikLegs: [
      {
        id: 'hl',
        side: 'l',
        kind: 'hind',
        parent: 'mixamorig:Hips',
        bones: ['mixamorig:LeftUpLeg', 'mixamorig:LeftLeg', 'mixamorig:LeftFoot', 'mixamorig:LeftToeBase'],
        requiredBones: ['mixamorig:LeftUpLeg', 'mixamorig:LeftLeg', 'mixamorig:LeftFoot', 'mixamorig:LeftToeBase'],
        optionalBones: [],
        leaf: 'mixamorig:LeftToeBase',
      },
      {
        id: 'hr',
        side: 'r',
        kind: 'hind',
        parent: 'mixamorig:Hips',
        bones: ['mixamorig:RightUpLeg', 'mixamorig:RightLeg', 'mixamorig:RightFoot', 'mixamorig:RightToeBase'],
        requiredBones: ['mixamorig:RightUpLeg', 'mixamorig:RightLeg', 'mixamorig:RightFoot', 'mixamorig:RightToeBase'],
        optionalBones: [],
        leaf: 'mixamorig:RightToeBase',
      },
    ],
    footNodes: [
      { name: 'mixamorig:LeftToeBase', soleOffsetM: 0.02 },
      { name: 'mixamorig:RightToeBase', soleOffsetM: 0.02 },
      { name: 'mixamorig:LeftFoot', soleOffsetM: 0.085 },
      { name: 'mixamorig:RightFoot', soleOffsetM: 0.085 },
    ],
    restChildPairs: MIXAMO_REST_CHILD_PAIRS,
    allowPrefixStripping: true,
    expectedRest: {
      up: '+Y',
      forward: '+Z',
      left: '+X',
      grounded: true,
      facingCheckPair: ['mixamorig:LeftUpLeg', 'mixamorig:RightUpLeg'],
      hipsHeightBoundsM: [0.55, 1.35],
      hipsMotionBoundsM: [0.20, 1.55],
    },
  },
  {
    id: 'mpfb-57-fps',
    label: 'MPFB2 57-Bone First-Person Humanoid',
    aliases: ['fps-57', 'fps-56', 'first-person', 'fps'],
    kind: 'humanoid',
    contractVersion: 'humanoid-v1',
    contactLayout: 'bipedal_hind',
    rootBone: 'pelvis',
    primaryRoot: 'pelvis',
    torsoAnchor: 'spine_04',
    expectedJointCount: MPFB_57_CORE_JOINT_NAMES.length,
    requiredJoints: MPFB_57_CORE_JOINT_NAMES,
    optionalJoints: [],
    optionalPatterns: [],
    declaredChains: {},
    ikLegs: [
      {
        id: 'hl',
        side: 'l',
        kind: 'hind',
        parent: 'pelvis',
        bones: ['thigh_l', 'calf_l', 'foot_l', 'ball_l'],
        requiredBones: ['thigh_l', 'calf_l', 'foot_l', 'ball_l'],
        optionalBones: [],
        leaf: 'ball_l',
      },
      {
        id: 'hr',
        side: 'r',
        kind: 'hind',
        parent: 'pelvis',
        bones: ['thigh_r', 'calf_r', 'foot_r', 'ball_r'],
        requiredBones: ['thigh_r', 'calf_r', 'foot_r', 'ball_r'],
        optionalBones: [],
        leaf: 'ball_r',
      },
    ],
    footNodes: [
      { name: 'ball_l', soleOffsetM: 0.02 },
      { name: 'ball_r', soleOffsetM: 0.02 },
      { name: 'foot_l', soleOffsetM: 0.085 },
      { name: 'foot_r', soleOffsetM: 0.085 },
    ],
    allowPrefixStripping: false,
    expectedRest: {
      up: '+Y',
      forward: '+Z',
      left: '+X',
      grounded: true,
      facingCheckPair: ['thigh_l', 'thigh_r'],
      hipsHeightBoundsM: [0.55, 1.35],
      hipsMotionBoundsM: [0.20, 1.55],
    },
  },
  {
    id: 'mpfb-123',
    label: 'MPFB2 123-Bone Full Humanoid',
    aliases: ['parahuman-mpfb-123-v1', 'mpfb'],
    kind: 'humanoid',
    contractVersion: 'humanoid-v1',
    contactLayout: 'bipedal_hind',
    rootBone: 'pelvis',
    primaryRoot: 'pelvis',
    torsoAnchor: 'spine_04',
    expectedJointCount: 123,
    requiredJoints: MPFB_57_CORE_JOINT_NAMES,
    optionalJoints: [],
    optionalPatterns: [/^.*_(l|r)$/, /^spine_\d{2}$/, /^neck_\d{2}$/],
    declaredChains: {},
    ikLegs: [
      {
        id: 'hl',
        side: 'l',
        kind: 'hind',
        parent: 'pelvis',
        bones: ['thigh_l', 'calf_l', 'foot_l', 'ball_l'],
        requiredBones: ['thigh_l', 'calf_l', 'foot_l', 'ball_l'],
        optionalBones: [],
        leaf: 'ball_l',
      },
      {
        id: 'hr',
        side: 'r',
        kind: 'hind',
        parent: 'pelvis',
        bones: ['thigh_r', 'calf_r', 'foot_r', 'ball_r'],
        requiredBones: ['thigh_r', 'calf_r', 'foot_r', 'ball_r'],
        optionalBones: [],
        leaf: 'ball_r',
      },
    ],
    footNodes: [
      { name: 'ball_l', soleOffsetM: 0.02 },
      { name: 'ball_r', soleOffsetM: 0.02 },
      { name: 'foot_l', soleOffsetM: 0.085 },
      { name: 'foot_r', soleOffsetM: 0.085 },
    ],
    allowPrefixStripping: false,
    expectedRest: {
      up: '+Y',
      forward: '+Z',
      left: '+X',
      grounded: true,
      facingCheckPair: ['thigh_l', 'thigh_r'],
      hipsHeightBoundsM: [0.55, 1.35],
      hipsMotionBoundsM: [0.20, 1.55],
    },
  },
];

/** Expand a 1-based zero-padded canonical chain (`{stem}_{01..N}[_{side}]`). */
export function expandChainBones(stem: string, count: number, side?: 'l' | 'r'): string[] {
  const out: string[] = [];
  const suffix = side ? `_${side}` : '';
  for (let i = 1; i <= count; i++) {
    out.push(`${stem}_${String(i).padStart(2, '0')}${suffix}`);
  }
  return out;
}

/** Build a regex matching an optional feature pattern from `families.json`. */
function optionalFeatureToRegex(expr: string): RegExp | null {
  const escaped = expr
    .replace(/[.*+?^$()|[\]\\{}]/g, '\\$&')
    .replace(/\\\{l,r\\\}/g, '(?:l|r)')
    .replace(/\\\{upper,fore,hand\\\}/g, '(?:upper|fore|hand|tip)')
    .replace(/\\\{upper,fore,paw\\\}/g, '(?:upper|fore|paw|tip)')
    .replace(/\\\{01\\\.\\\.[A-Z0-9]+\\\}/g, '\\d{2}');
  try {
    return new RegExp(`^${escaped}$`);
  } catch {
    return null;
  }
}

function buildCreatureProfilesFromContract(): RigProfileDefinition[] {
  const profiles: RigProfileDefinition[] = [];
  const rawFamilies = familiesJson.families as Record<string, Record<string, unknown>>;

  const familyAliases: Record<CreatureFamilyId, string[]> = {
    'quad-v1': ['creature-v1', 'creature', 'quad', 'quadruped', 'paracritter', 'paracritter-quad'],
    'avian-v1': ['avian', 'bird', 'theropod', 'strider'],
    'flyer-v1': ['flyer', 'bat'],
    'serpent-v1': ['serpent', 'snake', 'swimmer'],
    'arachnid-v1': ['arachnid', 'spider', 'scorpion'],
    'tripod-v1': ['tripod'],
    'polypod-v1': ['polypod'],
  };

  for (const [familyKey, fam] of Object.entries(rawFamilies)) {
    const familyId = familyKey as CreatureFamilyId;
    const coreBones = (fam.coreBones as string[] | undefined) ?? ['root', 'head'];
    const slotRes = (fam.slotResolution as Record<string, string> | undefined) ?? {};
    const contactLayout = ((fam.contactLayout as ContactLayoutKind | undefined) ?? 'none');
    const wingsRequired = fam.wingsRequired === true;

    const declaredChains: Record<string, RigChainSpec> = {};
    const rawChains = (fam.declaredChains as Record<string, Record<string, unknown>> | undefined) ?? {};
    const optionalPatterns: RegExp[] = [];
    const requiredJoints: string[] = [...coreBones];
    const optionalJoints: string[] = [];

    if (coreBones.includes('head')) {
      optionalJoints.push('head_tip');
    }

    for (const [cid, cdef] of Object.entries(rawChains)) {
      const pattern = String(cdef.pattern ?? `${cid}_{01..N}`);
      const stem = pattern.split('_')[0] || cid;
      const min = Number(cdef.min ?? 0);
      const max = Number(cdef.max ?? 16);
      const defaultCount = Number(cdef.default ?? Math.max(1, min));
      const leaf = typeof cdef.leaf === 'string' ? cdef.leaf : undefined;
      declaredChains[cid] = {
        id: cid,
        stem,
        pattern,
        parent: String(cdef.parent ?? 'pelvis'),
        child: typeof cdef.child === 'string' ? cdef.child : undefined,
        min,
        max,
        defaultCount,
        leaf,
        direction: typeof cdef.direction === 'string' ? cdef.direction : undefined,
      };
      // Require minimum count segments (e.g. spine_01 when min=1, body_01..04 on serpent-v1)
      for (const reqBone of expandChainBones(stem, min)) {
        if (!requiredJoints.includes(reqBone)) requiredJoints.push(reqBone);
      }
      optionalPatterns.push(new RegExp(`^${stem}_\\d{2}$`));
      if (leaf) optionalJoints.push(leaf);
    }

    // Standard optional cranial chains (ears, tongue, trunk) from rig-contract.json
    declaredChains.ear_l = {
      id: 'ear_l', stem: 'ear', side: 'l', pattern: 'ear_{01..K}_l', parent: 'head',
      min: 0, max: 4, defaultCount: 1, leaf: 'ear_tip_l', optional: true,
    };
    declaredChains.ear_r = {
      id: 'ear_r', stem: 'ear', side: 'r', pattern: 'ear_{01..K}_r', parent: 'head',
      min: 0, max: 4, defaultCount: 1, leaf: 'ear_tip_r', optional: true,
    };
    declaredChains.tongue = {
      id: 'tongue', stem: 'tongue', pattern: 'tongue_{01..K}', parent: 'jaw',
      min: 0, max: 4, defaultCount: 0, leaf: 'tongue_tip', optional: true,
    };
    declaredChains.trunk = {
      id: 'trunk', stem: 'trunk', pattern: 'trunk_{01..K}', parent: 'head',
      min: 0, max: 8, defaultCount: 0, leaf: 'trunk_tip', optional: true,
    };
    optionalPatterns.push(/^ear_\d{2}_[lr]$/, /^tongue_\d{2}$/, /^trunk_\d{2}$/);
    optionalJoints.push('jaw', 'jaw_tip', 'ear_tip_l', 'ear_tip_r', 'eye_l', 'eye_r', 'crest', 'crest_tip', 'tongue_tip', 'trunk_tip');

    // Legs from families.json (`legs` or `legPairs`)
    const ikLegs: RigLegSpec[] = [];
    const rawLegs = (fam.legs as Record<string, Record<string, unknown>> | undefined) ?? {};
    for (const [legId, ldef] of Object.entries(rawLegs)) {
      const rawBones = (ldef.bones as string[] | undefined) ?? [];
      const bones: string[] = [];
      const reqBones: string[] = [];
      const optBones: string[] = [];
      for (const b of rawBones) {
        const isOpt = b.endsWith('?');
        const clean = isOpt ? b.slice(0, -1) : b;
        bones.push(clean);
        if (isOpt) {
          optBones.push(clean);
          if (!optionalJoints.includes(clean)) optionalJoints.push(clean);
        } else {
          reqBones.push(clean);
          if (!requiredJoints.includes(clean)) requiredJoints.push(clean);
        }
      }
      const leaf = String(ldef.leaf ?? `${bones[bones.length - 1]}_tip`);
      optionalJoints.push(leaf);
      ikLegs.push({
        id: legId,
        side: (ldef.side as 'l' | 'r' | 'c') ?? 'l',
        kind: (ldef.kind as 'fore' | 'hind' | 'radial') ?? 'fore',
        parent: String(ldef.parent ?? 'pelvis'),
        bones,
        requiredBones: reqBones,
        optionalBones: optBones,
        leaf,
      });
    }

    // Radial multi-pair legs (`arachnid-v1`, `polypod-v1`) — expand across full declared `countRange[1]`
    // and carry the exact contract `runtimeIk.chain` and `poleDirection` from `families.json`!
    const rawLegPairs = fam.legPairs as
      | {
          parent?: string;
          countRange?: [number, number];
          defaultCount?: number;
          segments?: string[];
          optionalSegments?: string[];
          leaf?: string;
          runtimeIk?: {
            chain?: [string, string, string];
            poleDirection?: [number, number, number];
          };
        }
      | undefined;
    if (rawLegPairs) {
      const countRange = rawLegPairs.countRange;
      const defaultPairs = Number(rawLegPairs.defaultCount ?? 4);
      const maxPairs = Math.max(defaultPairs, Number(countRange?.[1] ?? defaultPairs));
      const segs = rawLegPairs.segments ?? ['thigh', 'shin', 'paw'];
      const optSegs = rawLegPairs.optionalSegments ?? [];
      const parent = String(rawLegPairs.parent ?? 'pelvis');
      const leafTpl = String(rawLegPairs.leaf ?? 'leg_{p:02d}_tip_{s}');
      const rtChainTpl = rawLegPairs.runtimeIk?.chain;
      const rtPole = rawLegPairs.runtimeIk?.poleDirection;

      // Order arachnid optional segments anatomically (`coxa -> trochanter? -> femur -> patella? -> tibia -> metatarsus? -> tarsus`)
      const anatomicalOrder = (() => {
        if (optSegs.length === 0) return [...segs];
        const canonicalArachnid = ['coxa', 'trochanter', 'femur', 'patella', 'tibia', 'metatarsus', 'tarsus'];
        const all = [...segs, ...optSegs];
        const known = canonicalArachnid.filter((s) => all.includes(s));
        const rest = all.filter((s) => !known.includes(s));
        return [...known, ...rest];
      })();

      for (let p = 1; p <= maxPairs; p++) {
        const pp = String(p).padStart(2, '0');
        for (const side of ['l', 'r'] as const) {
          const subst = (tpl: string) => tpl.replace(/\{p:02d\}/g, pp).replace(/\{s\}/g, side);
          const orderedBones = anatomicalOrder.map((sg) => `leg_${pp}_${sg}_${side}`);
          const reqBones = segs.map((sg) => `leg_${pp}_${sg}_${side}`);
          const optBones = optSegs.map((sg) => `leg_${pp}_${sg}_${side}`);
          const leaf = subst(leafTpl);

          let runtimeIk: RigLegSpec['runtimeIk'];
          if (rtChainTpl && rtChainTpl.length === 3 && rtPole && rtPole.length === 3) {
            const chain: [string, string, string] = [
              subst(rtChainTpl[0]),
              subst(rtChainTpl[1]),
              subst(rtChainTpl[2]),
            ];
            const midParts = chain[1].split('_');
            const bendJoint = midParts.length >= 3 ? midParts[2] : 'knee';
            runtimeIk = {
              chain,
              poleDirection: [rtPole[0], rtPole[1], rtPole[2]],
              bendJoint,
            };
          }

          ikLegs.push({
            id: `leg_${pp}_${side}`,
            side,
            kind: 'radial',
            parent,
            bones: orderedBones,
            requiredBones: reqBones,
            optionalBones: optBones,
            leaf,
            runtimeIk,
          });
        }
      }
      optionalPatterns.push(/^leg_\d{2}_[a-z]+_[lr]$/);
    }

    if (wingsRequired) {
      for (const side of ['l', 'r'] as const) {
        for (const wb of [`wing_upper_${side}`, `wing_fore_${side}`, `wing_hand_${side}`]) {
          if (!requiredJoints.includes(wb)) requiredJoints.push(wb);
        }
        optionalJoints.push(`wing_tip_${side}`);
      }
    }

    const optFeatures = (fam.optionalFeatures as string[] | undefined) ?? [];
    for (const feat of optFeatures) {
      const re = optionalFeatureToRegex(feat);
      if (re) optionalPatterns.push(re);
    }
    optionalPatterns.push(/^wing_(upper|fore|hand|tip)_[lr]$/, /^wing_digit_\d{2}_(\d{2}|tip)_[lr]$/, /^wing_(primary|secondary)_\d{2}_[lr]$/, /^tail_feather_\d{2}_[lr]$/);

    const uniqueRequired = [...new Set(requiredJoints)];
    const uniqueOptional = [...new Set(optionalJoints)].filter((n) => !uniqueRequired.includes(n));

    profiles.push({
      id: familyId,
      label: String(fam.label ?? familyId),
      aliases: familyAliases[familyId] ?? [],
      kind: 'creature',
      contractVersion: 'creature-v1',
      family: familyId,
      contactLayout,
      rootBone: 'root',
      primaryRoot: slotRes.primaryRoot ?? 'pelvis',
      torsoAnchor: slotRes.torsoAnchor ?? 'chest',
      supportReferenceBones: (fam.supportReferenceBones as string[] | undefined) ?? [],
      expectedJointCount: uniqueRequired.length,
      requiredJoints: uniqueRequired,
      optionalJoints: uniqueOptional,
      optionalPatterns,
      declaredChains,
      ikLegs,
      supportedFootStyles: fam.supportedFootStyles as FootStyleId[] | undefined,
      wingsRequired,
      allowPrefixStripping: false,
      expectedRest: {
        up: '+Y',
        forward: '+Z',
        left: '+X',
        grounded: contactLayout !== 'none',
        facingCheckPair:
          ikLegs.some((l) => l.id === 'hl') && ikLegs.some((l) => l.id === 'hr')
            ? ['hind_thigh_l', 'hind_thigh_r']
            : undefined,
        originZMaxM: 0.005,
      },
    });
  }

  return profiles;
}

const registryById = new Map<string, RigProfileDefinition>();
const aliasToId = new Map<string, string>();

export function registerRigProfile(def: RigProfileDefinition): void {
  const key = def.id.trim().toLowerCase();
  registryById.set(key, def);
  aliasToId.set(key, key);
  for (const a of def.aliases) {
    aliasToId.set(a.trim().toLowerCase(), key);
  }
}

for (const hp of HUMANOID_PROFILES) registerRigProfile(hp);
for (const cp of buildCreatureProfilesFromContract()) registerRigProfile(cp);

/** Return all registered rig profiles (humanoid + creature families). */
export function listRigProfiles(): RigProfileDefinition[] {
  return [...registryById.values()];
}

/** Look up a rig profile by canonical ID or alias (case-insensitive). Returns `undefined` if unknown. */
export function getRigProfile(idOrAlias?: string): RigProfileDefinition | undefined {
  const key = (idOrAlias ?? '').trim().toLowerCase();
  if (!key) return undefined;
  const resolved = aliasToId.get(key);
  return resolved ? registryById.get(resolved) : undefined;
}

/** Resolve a rig profile by ID or alias, throwing a descriptive error if unknown. */
export function resolveRigProfile(idOrAlias?: string, fallbackId = 'mixamo-22'): RigProfileDefinition {
  const raw = (idOrAlias ?? '').trim();
  if (!raw) {
    const fb = getRigProfile(fallbackId);
    if (!fb) throw new Error(`Unknown fallback rig profile "${fallbackId}"`);
    return fb;
  }
  const hit = getRigProfile(raw);
  if (hit) return hit;
  const known = listRigProfiles().map((p) => p.id).join(', ');
  throw new Error(`Unknown rig profile "${raw}" (registered: ${known}; alias "creature-v1" maps to creature contract)`);
}

/** True when `idOrAlias` resolves to a `creature-v1` family profile (or the umbrella `creature-v1` alias). */
export function isCreatureRigProfile(idOrAlias?: string): boolean {
  return getRigProfile(idOrAlias)?.kind === 'creature';
}

/**
 * When the caller passes the umbrella `'creature-v1'` / `'creature'` contract alias, infer the
 * specific family from present bone names if unambiguous (defaulting to `'quad-v1'`).
 * Explicit family names (`'quad-v1'`, `'avian-v1'`, etc.) are always honored verbatim.
 */
export function resolveCreatureProfileForBones(
  requestedRig: string | undefined,
  boneNames: readonly string[],
): RigProfileDefinition {
  const raw = (requestedRig ?? '').trim().toLowerCase();
  const isUmbrella = raw === 'creature-v1' || raw === 'creature' || raw === 'paracritter';
  if (!isUmbrella) {
    return resolveRigProfile(requestedRig, 'quad-v1');
  }
  const set = new Set(boneNames.map((n) => n.toLowerCase()));
  if (set.has('body_01') && !set.has('pelvis')) return resolveRigProfile('serpent-v1');
  if (set.has('hind_thigh_c')) return resolveRigProfile('tripod-v1');
  if ([...set].some((n) => /^leg_01_femur_[lr]$/.test(n))) return resolveRigProfile('arachnid-v1');
  if ([...set].some((n) => /^leg_01_thigh_[lr]$/.test(n))) return resolveRigProfile('polypod-v1');
  const hasFore = set.has('front_upperarm_l') || set.has('front_forearm_l');
  const hasHind = set.has('hind_thigh_l') || set.has('hind_shin_l');
  const hasWing = set.has('wing_upper_l') || set.has('wing_fore_l');
  if (hasWing && !hasFore && !hasHind) return resolveRigProfile('flyer-v1');
  if (hasHind && !hasFore) return resolveRigProfile('avian-v1');
  return resolveRigProfile('quad-v1');
}

/**
 * Resolve a leg's 2-bone runtime IK chain `[rootBone, midBone, endBone]`, bend joint label,
 * and rest-space pole direction directly from `rig-contract.json` `footStyleProfiles`.
 */
export function resolveLegRuntimeIk(
  leg: RigLegSpec,
  footStyle: FootStyleId,
  presentBones?: ReadonlySet<string>,
): ResolvedLegIk | null {
  if (leg.runtimeIk) {
    return {
      legId: leg.id,
      side: leg.side,
      kind: leg.kind,
      chain: [leg.runtimeIk.chain[0], leg.runtimeIk.chain[1], leg.runtimeIk.chain[2]],
      bendJoint: leg.runtimeIk.bendJoint,
      poleDirection: [
        leg.runtimeIk.poleDirection[0],
        leg.runtimeIk.poleDirection[1],
        leg.runtimeIk.poleDirection[2],
      ],
      groundContactBone: leg.runtimeIk.chain[2],
      leaf: leg.leaf,
    };
  }
  if (leg.kind === 'radial') {
    const bones = leg.requiredBones.length >= 3 ? leg.requiredBones : leg.bones;
    if (bones.length < 3) return null;
    const start = Math.max(0, bones.length - 3);
    const chain: [string, string, string] = [bones[start], bones[start + 1], bones[start + 2]];
    return {
      legId: leg.id,
      side: leg.side,
      kind: 'radial',
      chain,
      bendJoint: 'knee',
      poleDirection: [0, 1, 0],
      groundContactBone: chain[2],
      leaf: leg.leaf,
    };
  }

  const profiles = rigContractJson.footStyleProfiles as unknown as Record<
    string,
    { fore: FootStyleLimbIkSpec; hind: FootStyleLimbIkSpec }
  >;
  const styleSpec = profiles[footStyle] ?? profiles.digitigrade;
  const limbSpec = leg.kind === 'fore' ? styleSpec.fore : styleSpec.hind;
  const sub = (tpl: string) => tpl.replace(/\{s\}/g, leg.side);
  const chain: [string, string, string] = [
    sub(limbSpec.runtimeIkChain[0]),
    sub(limbSpec.runtimeIkChain[1]),
    sub(limbSpec.runtimeIkChain[2]),
  ];

  // Resolve groundContactBone choice (e.g. "front_hoof_{s} | front_paw_{s}")
  const contactChoices = limbSpec.groundContactBone.split('|').map((s) => sub(s.trim()));
  const groundContactBone =
    (presentBones && contactChoices.find((c) => presentBones.has(c))) ??
    contactChoices[contactChoices.length - 1];

  return {
    legId: leg.id,
    side: leg.side,
    kind: leg.kind,
    chain,
    bendJoint: limbSpec.bendJoint,
    poleDirection: [limbSpec.poleDirection[0], limbSpec.poleDirection[1], limbSpec.poleDirection[2]],
    groundContactBone,
    leaf: leg.leaf,
  };
}

/**
 * True if `boneName` is recognized by `profile` (either a static required/optional joint or
 * matching a declared chain/feature pattern).
 */
export function isKnownProfileBone(profile: RigProfileDefinition, boneName: string): boolean {
  if (profile.requiredJoints.includes(boneName)) return true;
  if (profile.optionalJoints.includes(boneName)) return true;
  return profile.optionalPatterns.some((re) => re.test(boneName));
}
