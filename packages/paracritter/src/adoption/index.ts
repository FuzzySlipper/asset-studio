export {
  BONE_MAP_SCHEMA,
  detectCreatureAdapter,
  extractRawGlbMetadata,
  getAllCreatureAdapters,
  getCreatureAdapter,
  listCreatureAdapters,
  parseCustomBoneMap,
  toMotionBoneMapOverride,
  type AdapterChainRule,
  type AdapterCollapsedJoint,
  type AdapterUnmappedNote,
  type CreatureAdapterSummary,
  type CreatureBoneMapAdapter,
  type DetectCreatureAdapterOptions,
  type RawGlbMetadata,
  type ResolvedCreatureAdapter,
} from './adapters.js';

export {
  adoptCreatureGlb,
  type AdoptCreatureOptions,
  type AdoptCreatureResult,
  type SourceCreatureManifest,
} from './adopt.js';

export {
  auditCreatureGlb,
  auditLiveCritter,
  type AuditCreatureOptions,
  type AuditLiveCritterOptions,
  type ChainLengthGap,
  type CreatureContractGapReport,
  type CritterAdoptionAuditReport,
  type IkLegGap,
  type UnmappedBoneGap,
} from './audit.js';

export {
  convertCreatureGlbToConformant,
  type ConvertCreatureOptions,
  type ConvertCreatureResult,
  type ConvertedClipReport,
} from './convert.js';
