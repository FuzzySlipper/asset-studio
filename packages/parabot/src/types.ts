import type {
  AnimationClip,
  Bone,
  DataTexture,
  Group,
  Material,
  Matrix4,
  Mesh,
  Skeleton,
  SkinnedMesh,
} from 'three';
import type { ProcMeshRecipe } from '@asset-studio/proc-mesh';

export type Vec3 = [number, number, number];
export type Vec2 = [number, number];

export type ParabotDomain = 'robot' | 'bug';
export type ParabotPartDomain = 'robot' | 'bug' | 'shared';

export type ParabotFamilyId =
  | 'biped-bot'
  | 'biped-bug'
  | 'hexapod-bug'
  | 'arachnid-bug'
  | 'reverse-joint-mech'
  | 'quad-walker';

export type ParabotJointStyleId =
  | 'ball-gimbal'
  | 'clevis-hinge'
  | 'hydraulic-piston'
  | 'corrugated-sleeve'
  | 'turret-ring'
  | 'chitin-overlap-collar'
  | 'segmented-membrane-bellows'
  | 'socket-condyle';

export type ParabotOpaqueZoneId =
  | 'primaryArmor'
  | 'secondaryTrim'
  | 'frameJoints'
  | 'dorsalChitin'
  | 'ventralPlates'
  | 'jointMembrane'
  | 'stumpInterior';

export type ParabotEmissiveZoneId = 'emissiveOptics' | 'emissiveAccents';
export type ParabotMaterialZoneId = ParabotOpaqueZoneId | ParabotEmissiveZoneId;
export type ParabotMaterialBucket = 'opaque' | 'emissive' | 'custom';

export type ParabotRoleTag = 'chassis' | 'mobility' | 'weapon' | 'sensor' | 'armor' | 'core' | 'appendage';
export type ParabotArmorTier = 'light' | 'medium' | 'heavy';
export type ParabotSocketRole = 'structural' | 'armor' | 'weapon' | 'hardpoint' | 'weakpoint';
export type ParabotStumpStyle =
  | 'sheared-conduit-servo'
  | 'sparking-hydraulic-port'
  | 'sealed-chitin-cup'
  | 'luminescent-chitin-vent';
export type ParabotWeakpointStyle = 'reactor-core' | 'radiator-cells' | 'biolum-sac' | 'soft-underchitin';

export interface ParabotTransform {
  position: Vec3;
  rotationDeg?: Vec3;
  scale?: Vec3;
}

export interface ParabotCollider {
  shape: 'box' | 'capsule' | 'sphere';
  center: Vec3;
  halfExtents?: Vec3;
  radius?: number;
  height?: number;
  axis?: 'x' | 'y' | 'z';
  rotationDeg?: Vec3;
}

export interface ParabotChildSocketDef {
  position: Vec3;
  rotationDeg?: Vec3;
  role: ParabotSocketRole;
  jointStyle?: ParabotJointStyleId;
  jointRadiusM?: number;
  targetBone?: string;
  axisLimitsDeg?: {
    x?: Vec2;
    y?: Vec2;
    z?: Vec2;
  };
}

export interface ParabotPartSourceGlb {
  kind: 'glb';
  uri: string;
  nodeName?: string;
  sourceScript?: string;
  compiler?: 'sand3d' | 'blender' | 'dust' | 'external';
  facets?: number;
}

export interface ParabotPartSourceProcMesh {
  kind: 'proc-mesh';
  recipe: ProcMeshRecipe;
}

export type ParabotPartSource = ParabotPartSourceGlb | ParabotPartSourceProcMesh;

export interface ParabotStumpCapDef {
  kind: 'procedural' | 'glb';
  style: ParabotStumpStyle;
  uri?: string;
  recessedDepthM: number;
}

export interface ParabotWeakpointDef {
  id: string;
  protectedBySockets: string[];
  damageMultiplier: number;
  style?: ParabotWeakpointStyle;
  uri?: string;
  localPosition?: Vec3;
  collider?: ParabotCollider;
  vfxTag?: string;
}

export interface ParabotPartDamageDef {
  detachable: boolean;
  roleTag: ParabotRoleTag;
  armorTier: ParabotArmorTier;
  hpRatio: number;
  cascadeChildren: boolean;
  debrisMode: 'whole-subtree' | 'shatter-children';
  massKg?: number;
  debrisPivotLocal?: Vec3;
  vfxTag?: string;
  sfxTag?: string;
  stumpCap?: ParabotStumpCapDef;
  exposeWeakpoint?: ParabotWeakpointDef;
}

export interface ParabotPartDef {
  schema: 'parabot-part/1';
  id: string;
  label: string;
  domain: ParabotPartDomain;
  families: ParabotFamilyId[];
  slot: string;
  attachTo: string | null;
  mirrorable?: boolean;
  mirrorOf?: string;
  source: ParabotPartSource;
  mountTransform: ParabotTransform;
  childSockets: Record<string, ParabotChildSocketDef>;
  owningBoneLocal?: Vec3;
  passThroughBones?: Record<string, Vec3>;
  materials: {
    preserveAuthoredMaterials?: boolean;
    supportsVertexWear?: boolean;
    zoneMap?: Record<string, ParabotMaterialZoneId>;
  };
  collider?: ParabotCollider;
  damage: ParabotPartDamageDef;
  budget?: {
    vertices?: number;
    triangles?: number;
  };
  provenance?: {
    author?: string;
    license?: string;
    generator?: string;
    notes?: string;
  };
}

export interface ParabotOpaqueZoneOverride {
  color?: string;
  roughness?: number;
  metalness?: number;
}

export interface ParabotEmissiveZoneOverride {
  color?: string;
  roughness?: number;
  metalness?: number;
  emissive?: string;
  emissiveIntensity?: number;
}

export interface ParabotRecipeSlotSelection {
  partId: string;
  scale?: Vec3;
  jointStyle?: ParabotJointStyleId;
  disabled?: boolean;
}

export interface ParabotRecipe {
  schema: 'parabot-recipe/1';
  id: string;
  label?: string;
  family: ParabotFamilyId;
  generatorVersion: string;
  seeds: {
    frame: number;
    parts: number;
    joints: number;
    finish: number;
  };
  locks: {
    streams?: {
      frame?: boolean;
      parts?: boolean;
      joints?: boolean;
      finish?: boolean;
    };
    slots?: Record<string, boolean>;
    traits?: Record<string, boolean>;
  };
  frame: {
    scale: number;
    mirrorLR?: boolean;
    proportions?: Record<string, number>;
  };
  slots: Record<string, ParabotRecipeSlotSelection>;
  joints: {
    defaultStyle: ParabotJointStyleId;
    overrides?: Record<string, ParabotJointStyleId>;
  };
  finish: {
    preset?: string;
    wear?: number;
    zones?: Partial<Record<ParabotOpaqueZoneId, ParabotOpaqueZoneOverride>> &
      Partial<Record<ParabotEmissiveZoneId, ParabotEmissiveZoneOverride>>;
  };
}

export interface ParabotManifestSlice {
  meshName: string;
  materialBucket: ParabotMaterialBucket;
  indexStart: number;
  indexCount: number;
  vertexStart: number;
  vertexCount: number;
}

export interface ParabotManifestCrowdMesh {
  meshName: string;
  materialBucket: ParabotMaterialBucket;
  primitiveCount: number;
  vertexCount: number;
  indexCount: number;
  zones?: string[];
}

export interface ParabotManifestPartDamage {
  detachable: boolean;
  roleTag: ParabotRoleTag;
  armorTier: ParabotArmorTier;
  hpRatio: number;
  cascadeChildren: boolean;
  cascadePartIds: number[];
  revealStumpPartId?: number;
  exposeWeakpointIds?: string[];
  debrisMode: 'whole-subtree' | 'shatter-children';
  vfxTag?: string;
  sfxTag?: string;
}

export interface ParabotManifestPart {
  partId: number;
  name: string;
  catalogPartId?: string;
  slot: string;
  socket?: string | null;
  bone: string;
  kind: 'structural' | 'armor' | 'weapon' | 'joint_proximal' | 'joint_distal' | 'stump' | 'weakpoint';
  slices: ParabotManifestSlice[];
  initialVisible: boolean;
  foldedJoints?: {
    proximalSockets?: string[];
    distalSocket?: string;
  };
  collider: ParabotCollider;
  debrisPivotLocal: Vec3;
  massKg: number;
  damage?: ParabotManifestPartDamage;
}

export interface ParabotManifestWeakpoint {
  id: string;
  partId: number;
  bone: string;
  protectedByPartIds: number[];
  damageMultiplier: number;
  collider: ParabotCollider;
  vfxTag?: string;
}

export interface ParabotManifestAnimation {
  mode: 'shared-pack' | 'external-manifest' | 'embedded';
  rigProfile: 'mixamo-22' | 'arachnid-v1' | 'polypod-v1' | 'avian-v1' | 'quad-v1';
  manifestSchema: 'asset-studio.motion-pack/1' | 'paracritter-manifest/1' | 'embedded-glb';
  manifestUri?: string;
  clipPackUri?: string;
  clipMap?: Record<string, string>;
}

export interface ParabotManifestClipEntry {
  seconds: number;
  loops: boolean;
  plantsFeet: boolean;
  speed?: number;
  source?: string;
}

export interface ParabotFirstPersonMeta {
  /** Rest-space eye midpoint `[x, y, z]` in metres relative to root (mirrors Parahuman `eyeMidpoint`). */
  eyeMidpoint: Vec3;
  /** Part IDs belonging to head/helmet/neck geometry (empty when stripped via `headless: true`). */
  headPartIds: number[];
  /** 64-bit mask `[lo_u32, hi_u32]` of `headPartIds` for zero-cost runtime headless bitmask toggling. */
  headVisMask: [number, number];
  shoulderLRest?: Vec3;
  shoulderRRest?: Vec3;
  handLRest?: Vec3;
  handRRest?: Vec3;
}

export interface ParabotManifest {
  schema: 'parabot-manifest/1';
  contractVersion: 'parabot-v1';
  id: string;
  family: ParabotFamilyId;
  domain: ParabotDomain;
  rigProfile: 'mixamo-22' | 'arachnid-v1' | 'polypod-v1' | 'avian-v1' | 'quad-v1';
  rigContractVersion: 'humanoid-v1' | 'creature-v1';
  exportMode: 'merged' | 'split';
  /** True when head/helmet/neck geometry was stripped for first-person view. */
  headless?: boolean;
  /** Rest-space world camera tether offset `[x, y, z]` relative to root. */
  eyeMidpoint?: Vec3;
  /** First-person camera & runtime head-masking metadata. */
  firstPerson?: ParabotFirstPersonMeta;
  axes: {
    up: '+Y';
    forward: '+Z';
    left: '+X';
    units: 'meters';
  };
  crowd: {
    partIdAttribute: '_PARABOT_PART_ID';
    maxParts: 64;
    partCount: number;
    drawCallCount: number;
    materialConsolidation: 'packed-zone-lut' | 'per-material-primitive';
    jointRepresentation: 'folded-into-owner' | 'explicit-entries' | 'hybrid';
    initialVisMask: [number, number];
    meshes: ParabotManifestCrowdMesh[];
  };
  sockets: Record<
    string,
    {
      parentSocket: string | null;
      ownerSlot: string;
      bone: string;
      worldPosition: Vec3;
      localOffset: Vec3;
      jointStyle?: ParabotJointStyleId;
      role: ParabotSocketRole;
    }
  >;
  parts: ParabotManifestPart[];
  weakpoints: ParabotManifestWeakpoint[];
  roleSummary: {
    mobilityPartIds: number[];
    weaponPartIds: number[];
    sensorPartIds: number[];
    armorPartIds: number[];
    coreWeakpointIds: string[];
  };
  animation: ParabotManifestAnimation;
  clips?: Record<string, ParabotManifestClipEntry>;
  recipe?: ParabotRecipe;
}

export interface FamilySocketSpec {
  parentSocket: string | null;
  ownerSlot: string;
  role: ParabotSocketRole;
  defaultJointStyle?: ParabotJointStyleId;
}

export interface FamilySlotSpec {
  role: ParabotSocketRole;
  required: boolean;
  attachTo: string | null;
  bone: string;
  virtualRootBone?: string;
  passThroughBones?: string[];
  leafBone?: string;
  optionalVirtualLeaf?: boolean;
  optionalChildBone?: string;
  defaultJointStyle?: ParabotJointStyleId;
  defaultRoleTag: ParabotRoleTag;
  detachableDefault: boolean;
  definesBoneOrigin: boolean;
}

export interface ParabotFamilySpec {
  label: string;
  domain: ParabotDomain;
  description: string;
  rigProfile: 'mixamo-22' | 'arachnid-v1' | 'polypod-v1' | 'avian-v1' | 'quad-v1';
  rigContractVersion: 'humanoid-v1' | 'creature-v1';
  legPairCount?: number;
  defaultJointStyle: ParabotJointStyleId;
  defaultPalettePreset: string;
  defaultClipSource: string;
  restPose: {
    stance: string;
    facing: string;
    grounded: boolean;
    hipsHeightBoundsM?: [number, number];
    defaultHipsHeightM?: number;
    originZMaxM?: number;
  };
  sockets: Record<string, FamilySocketSpec>;
  slots: Record<string, FamilySlotSpec>;
  symmetryPairs: Array<[string, string]>;
}

export interface ParabotJointStyleSpec {
  id: ParabotJointStyleId;
  domain: ParabotDomain;
  label: string;
  description: string;
  dof: string;
  defaultRadiusM: number;
  overlapRatio: number;
  proximalHalf: {
    geometryKind: string;
    materialZone: ParabotMaterialZoneId;
    staysOnDetach: boolean;
    surroundsStump: boolean;
  };
  distalHalf: {
    geometryKind: string;
    materialZone: ParabotMaterialZoneId;
    detachesWithChild: boolean;
  };
  defaultLimitsDeg?: {
    x?: Vec2;
    y?: Vec2;
    z?: Vec2;
  };
}

export interface ResolvedMaterialZone {
  zone: ParabotMaterialZoneId;
  bucket: 'opaque' | 'emissive';
  lutIndex: number;
  color: string;
  roughness: number;
  metalness: number;
  emissive: string;
  emissiveIntensity: number;
}

export interface ResolvedMaterialPalette {
  domain: ParabotDomain;
  preset?: string;
  wear: number;
  zones: Record<ParabotMaterialZoneId, ResolvedMaterialZone>;
}

export interface ParabotDebrisPiece {
  partId: number;
  slot: string;
  name: string;
  bone: string;
  massKg: number;
  debrisPivotLocal: Vec3;
  collider: ParabotCollider;
  worldMatrix: Matrix4;
  mesh: Mesh;
  includedPartIds: number[];
}

export interface ParabotDetachResult {
  detachedPartId: number;
  debrisPartIds: number[];
  clearedPartIds: number[];
  revealedStumpPartId: number | null;
  newlyExposedWeakpoints: string[];
  visMask: [number, number];
  debris: ParabotDebrisPiece[];
}

export interface ParabotModel {
  id: string;
  family: ParabotFamilyId;
  recipe: ParabotRecipe;
  manifest: ParabotManifest;
  root: Group;
  skeleton: Skeleton;
  bones: Bone[];
  boneByName: Map<string, Bone>;
  skinnedMeshes: SkinnedMesh[];
  splitMeshes: SkinnedMesh[];
  palette: ResolvedMaterialPalette;
  textures: DataTexture[];
  materials: Material[];
  /** True when assembled headless or currently toggled headless via `setHeadless(true)`. */
  readonly headless: boolean;
  /** Rest-space eye midpoint `[x, y, z]` in metres relative to root. */
  readonly eyeMidpoint: Vec3;
  /** Part IDs belonging to head/helmet/neck geometry (empty when assembled with `headless: true`). */
  readonly headPartIds: readonly number[];
  setHeadless(enabled: boolean): void;
  getVisMask(): [number, number];
  isPartVisible(partId: number): boolean;
  isWeakpointExposed(weakpointId: string): boolean;
  detachPart(partIdOrSlot: number | string): ParabotDetachResult;
  repairAll(): void;
  dispose(): void;
}

export interface ParabotExportOptions {
  exportMode?: 'merged' | 'split';
  /** Strip head/helmet/neck geometry at export time if not already assembled headless. */
  headless?: boolean;
  animations?: AnimationClip[];
  animation?: ParabotManifestAnimation;
  clips?: Record<string, ParabotManifestClipEntry>;
  embedManifestInExtras?: boolean;
}

export interface ParabotExportResult {
  glb: ArrayBuffer;
  manifest: ParabotManifest;
  drawCallCount: number;
  vertexCount: number;
  triangleCount: number;
}

export interface ParabotValidationIssue {
  severity: 'error' | 'warn';
  code: string;
  message: string;
  partId?: number;
  socket?: string;
}

export interface ParabotValidationReport {
  ok: boolean;
  issues: ParabotValidationIssue[];
  stats: {
    partCount: number;
    boneCount: number;
    drawCallCount: number;
    maxWeightsPerVertex: number;
    maxSocketGapM: number;
    stumpCount: number;
    weakpointCount: number;
  };
  motionAudit?: unknown;
}
