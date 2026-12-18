/**
 * Backend-agnostic Paracritter clip authoring contract (`creature-clip-spec/1`).
 *
 * Every clip generator backend (e.g. the siloed `procedural-animals` quadruped kinematics engine
 * and the `declarative-gait` multi-family gait/pose engine) implements `CreatureClipGenerator`
 * targeting `#11905` canonical `creature-v1` slots and emitting plain hierarchical glTF clips
 * plus `paracritter-manifest/1` metadata.
 */
import type { AnimationClip, Bone, Object3D, Skeleton } from 'three';
import type { CreatureFamilyId, FootStyleId, ResolvedLegIk } from '../rig-registry.js';

export const CREATURE_CLIP_SPEC_SCHEMA = 'creature-clip-spec/1';
export const PARACRITTER_MANIFEST_SCHEMA = 'paracritter-manifest/1';

export type CreaturePostureMode =
  | 'parasagittal'
  | 'columnar'
  | 'sprawling'
  | 'bipedal'
  | 'aerial'
  | 'serpentine'
  | 'radial';

/**
 * Per-leg lift override or fore/hind pair (metres).
 */
export type CreatureLiftSpec =
  | number
  | {
      fore?: number;
      hind?: number;
      radial?: number;
      byLeg?: Record<string, number>;
    };

/**
 * Declarative gait parameters carried over cleanly from `rusty-wandering` (`gait.py`, `families.py`)
 * and `rusty-dagger` (`horse.py`). All spatial values are in metres; angles in degrees.
 */
export interface CreatureGaitParams {
  /** Stride distance per full cycle (m). Slide-free ground speed is `stride / seconds`. */
  stride?: number;
  /** Explicit ground speed override (m/s). When set without `stride`, derives `stride = speed * seconds`. */
  speed?: number;
  /** Fraction of cycle each foot stays planted on the ground `(0, 1)`. */
  duty?: number;
  /** Per-leg normalized phase offsets in `[0, 1)` keyed by contract leg id (`fl`, `fr`, `hl`, `hr`, `hc`, `leg_01_l`, ...). */
  phases?: Record<string, number>;
  /** Swing foot clearance height above ground (m). */
  lift?: CreatureLiftSpec;
  /** Vertical root bob amplitude (m, typically 2 cycles/stride or 3 for tripod). */
  bob?: number;
  /** Lateral hips roll / sway amplitude (deg). */
  swayDeg?: number;
  /** Head/neck 2x-stride pitch nod amplitude (deg). */
  nodDeg?: number;
  /** Spine sagittal flexion amplitude (deg). */
  spineFlexDeg?: number;
  /** Lateral weight-shift X offset amplitude for bipeds/birds/striders (m). */
  swingMetres?: number;
  /** Outward lateral swing arc for sprawling saurians (m). */
  swingOutMetres?: number;
  /** Lateral trunk standing-wave bend amplitude for saurians / travelling wave for serpents (deg). */
  bendDeg?: number;
  /** Head counter-yaw factor relative to trunk bend (saurians, default 0.5). */
  headSwingFactor?: number;
  /** Swing-phase toe/hoof pitch droop (deg, positive = toe tips down during swing). */
  toePitchDeg?: number;
  /** Tail vertical pitch lift offset during gait (deg). */
  tailLiftDeg?: number;
  /** Tail lateral yaw wave amplitude (deg). */
  tailWagDeg?: number;
  /** Upper-segment reach share (`front_upperarm`/`hind_thigh`) on 3-segment legs (default 0.55). */
  topSegmentShare?: number;
  /** Counter-swinging arm amplitude for striders/polypods (deg). */
  armSwingDeg?: number;
  /** Number of body segments per full wave for `serpent-v1` slither/swim (default 10). */
  waveSegments?: number;
  /** Wing stroke roll amplitude for `flyer-v1` / winged creatures (deg). */
  wingStrokeDeg?: number;
  /** When true, keeps spine/chest rigid (e.g. shelled species). */
  rigidTrunk?: boolean;
}

/**
 * Single clip request inside a `creature-clip-spec/1` pack.
 */
export interface CreatureClipEntrySpec {
  /** Output clip name in the GLB & manifest (e.g. `"walk"`, `"trot"`, `"idle"`, `"sit"`). */
  id: string;
  /** Semantic action or gait kind (defaults to `id`, e.g. `"walk"`, `"trot"`, `"canter"`, `"gallop"`, `"run"`, `"idle"`, `"rest"`, `"sit"`, `"lie"`, `"sleep"`, `"eat"`, `"graze"`, `"drink"`, `"attack"`, `"bite"`, `"kick"`, `"rear"`, `"jump"`, `"alert"`, `"threat"`, `"hurt"`, `"die"`, `"slither"`, `"hang"`, `"drop"`, `"flap"`, `"glide"`, `"hover"`). */
  kind?: string;
  /** Explicit clip duration in seconds (optional; backends derive natural cycle duration when omitted). */
  seconds?: number;
  /** Whether the clip loops seamlessly (`true` for locomotion/idle/graze/slither/flap, `false` for one-shots). */
  loops?: boolean;
  /** Whether feet are expected to stay planted during stance (carried into manifest & B1 audit). */
  plantsFeet?: boolean;
  /** Explicit ground speed request in m/s (primarily for kinematics backends like `procedural-animals`). */
  speed?: number;
  /** Declarative gait/action parameters (primarily for `declarative-gait`, also optional overrides). */
  gait?: CreatureGaitParams;
  /** Backend-neutral action options (e.g. `{ style: 'bite-lunge' | 'graze' | 'lateral', side: 1 | -1 }`). */
  options?: Record<string, unknown>;
}

/**
 * Root `creature-clip-spec/1` JSON document.
 */
export interface CreatureClipSpec {
  schema: typeof CREATURE_CLIP_SPEC_SCHEMA;
  /** Pack identifier (used for default filenames and metadata). */
  id?: string;
  /** Target `#11905` creature family (`quad-v1`, `avian-v1`, `flyer-v1`, `serpent-v1`, `arachnid-v1`, `tripod-v1`, `polypod-v1`). */
  family: CreatureFamilyId;
  /** Species preset name (e.g. `"wolf"`, `"horse"`, `"hipparion"`, `"axe-beak"`, `"channel-sifter"`). */
  species: string;
  /** Generator backend id (`"procedural-animals"` or `"declarative-gait"`). */
  backend: string;
  /** Foot posture override (`digitigrade`, `unguligrade`, `plantigrade`, `graviportal`). */
  footStyle?: FootStyleId;
  /** Limb posture (`parasagittal`, `columnar`, `sprawling`). */
  posture?: CreaturePostureMode;
  /** Sample rate in frames per second (default 30). */
  fps?: number;
  /** Uniform scale multiplier when building a default reference skeleton for the species (default 1.0). */
  sizeScale?: number;
  /** When true (default), strips non-uniform torso breathing/compression scale tracks for rigid-bone engines. */
  stripBreathingScale?: boolean;
  /** Deterministic seed for subtle organic motion (default 1). */
  seed?: number;
  /** Optional custom declared chain counts when synthesizing a skeleton without an external reference GLB. */
  chainCounts?: Partial<Record<'spine' | 'neck' | 'tail' | 'body' | 'abdomen', number>>;
  /** Ordered list of clips to bake for this species. */
  clips: CreatureClipEntrySpec[];
}

/**
 * Target rig input passed to a `CreatureClipGenerator`.
 * Either wraps an existing conformant `#11905` skeleton (e.g. loaded from `--reference-rig`),
 * or omits `root`/`skeleton` so the backend synthesizes the species' canonical rest skeleton.
 */
export interface CreatureRigTarget {
  /** Optional existing conformant `creature-v1` scene root (cloned/mutated cleanly during bake). */
  root?: Object3D;
  /** Optional existing conformant `creature-v1` skeleton matching `root`. */
  skeleton?: Skeleton;
  /** Optional footStyle hint overriding auto-inference. */
  footStyle?: FootStyleId;
}

/**
 * Rest-pose support & anatomical metrics derived strictly from contract support reference bones
 * (`pelvis`, `chest`) above mean rest feet — never from a tail-inclusive bounding box.
 */
export interface CreatureSupportMetrics {
  /** Mean world Y of `supportReferenceBones` minus mean rest foot contact Y (metres). */
  supportHeightMetres: number;
  /** Canonical body scale `S` (mean leg-chain length for legged families; extent fallback for legless). */
  meanLegLengthMetres: number;
  /** Mean rest fore-foot Z (metres, or null for legless/biped). */
  foreMetres: number | null;
  /** Mean rest hind-foot Z (metres, or null for legless). */
  hindMetres: number | null;
  /** Longitudinal support midpoint Z (`0.5*(fore+hind)` or family equivalent; contract invariant `|Z| <= 0.005 m`). */
  originZMidMetres: number | null;
  /** Mean rest foot contact Y (metres; `0` when properly grounded). */
  meanFootYMetres: number;
  /** Per-leg rest contact positions in world space keyed by leg id. */
  restContactByLeg: Record<string, [number, number, number]>;
  /** Resolved contract runtime 2-bone IK descriptors for present legs. */
  resolvedIkLegs: ResolvedLegIk[];
}

export interface CreatureManifestClipEntry {
  seconds: number;
  loops: boolean;
  plantsFeet: boolean;
  /** Exact slide-free ground speed in m/s (emitted for locomotion clips). */
  speed?: number;
  /** Semantic gait/action kind. */
  gait?: string;
  /** Clip authoring backend that generated this clip. */
  backend?: string;
}

export interface ParacritterManifest {
  schema: typeof PARACRITTER_MANIFEST_SCHEMA;
  contractVersion: 'creature-v1';
  species: string;
  family: CreatureFamilyId;
  rigProfile: CreatureFamilyId;
  backend: string;
  conformance: 'conformant';
  axes: { up: '+Y'; forward: '+Z'; left: '+X'; units: 'meters' };
  restPose: {
    grounded: boolean;
    facing: '+Z';
    jawState: 'closed' | 'parted';
    wingState: 'none' | 'spread' | 'semi_folded' | 'folded';
  };
  footStyle: {
    front: FootStyleId | 'none';
    hind: FootStyleId | 'none';
    posture: CreaturePostureMode;
  };
  body: {
    hindMetres: number;
    foreMetres: number;
    supportHeightMetres?: number;
    meanLegLengthMetres?: number;
    originZMidMetres?: number;
  };
  chains: Record<string, number>;
  optionalJoints: string[];
  legs: Array<[string, string, string]>;
  ikLegs: Array<{
    id: string;
    side: 'l' | 'r' | 'c';
    kind: 'fore' | 'hind' | 'radial';
    footStyle: FootStyleId | 'radial';
    bakerChain: string[];
    runtimeIk: {
      chain: [string, string, string];
      bendJoint: string;
      poleDirection: [number, number, number];
    };
    restContactMetres: [number, number, number];
  }>;
  clips: Record<string, CreatureManifestClipEntry>;
  provenance?: {
    source?: string;
    generator?: string;
    license?: string;
    adapter?: string;
  };
}

export interface CreatureBakedClipInfo {
  id: string;
  kind: string;
  clip: AnimationClip;
  seconds: number;
  fps: number;
  frameCount: number;
  loops: boolean;
  plantsFeet: boolean;
  /** Exact slide-free ground speed (m/s), 0 for stationary clips. */
  speed: number;
  /** Whether non-uniform breathing/compression scale tracks were stripped. */
  breathingScaleStripped: boolean;
}

export interface CreatureClipBakeResult {
  backend: string;
  family: CreatureFamilyId;
  species: string;
  footStyle: FootStyleId;
  /** Conformant `#11905` target root (rest pose restored after baking). */
  targetRoot: Object3D;
  /** Conformant `#11905` target skeleton with exact rest inverseBindMatrices. */
  targetSkeleton: Skeleton;
  /** Derived rest support metrics (non-tail-inclusive support height + leg scale S). */
  support: CreatureSupportMetrics;
  /** Baked clips with exact hierarchical local TRS keyframes on `#11905` canonical bones. */
  clips: CreatureBakedClipInfo[];
  /** Ready-to-write `paracritter-manifest/1` metadata object. */
  manifest: ParacritterManifest;
  warnings: string[];
}

export interface CreatureClipValidation {
  ok: boolean;
  errors: string[];
  warnings: string[];
}

export interface CreatureGenerateOptions {
  /** Override sample rate (fps) from spec. */
  fps?: number;
  /** Override `stripBreathingScale` from spec. */
  stripBreathingScale?: boolean;
}

export interface CreatureGeneratorDescriptor {
  id: string;
  label: string;
  description: string;
  attribution?: string;
  supportedFamilies: readonly CreatureFamilyId[];
  speciesPresets: ReadonlyArray<{
    id: string;
    family: CreatureFamilyId;
    footStyle: FootStyleId;
    posture?: CreaturePostureMode;
    description?: string;
  }>;
  supportedActions: readonly string[];
}

/**
 * Pluggable creature clip generator interface implemented by all authoring backends.
 * All inputs and outputs cross strictly through `#11905` canonical slots and plain glTF clips.
 */
export interface CreatureClipGenerator {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly supportedFamilies: readonly CreatureFamilyId[];
  describe(): CreatureGeneratorDescriptor;
  validate(spec: CreatureClipSpec, target?: CreatureRigTarget): CreatureClipValidation;
  generate(
    spec: CreatureClipSpec,
    target?: CreatureRigTarget,
    options?: CreatureGenerateOptions,
  ): CreatureClipBakeResult;
}

/**
 * Spec for constructing a single canonical bone inside `buildConformantCreatureRig`.
 */
export interface CanonicalBoneSpec {
  name: string;
  parent: string | null;
  head: [number, number, number];
  tail: [number, number, number];
}

export type ReadonlyBoneList = readonly Bone[];
