/**
 * Shared Motion Foundry schemas (`station-spec/1`, extended `motion-marks/1`, `soma-motion/1`,
 * `motion-choreo/1`, `motion-job/1`, `motion-sequence/1`) and built-in canonical village hub
 * stances & station presets.
 *
 * Designed so offline motion generators (Kimodo SOMA-77, MotionBricks SOMA-30, SMPL-X),
 * Studio's retargeter/verifier, and runtime engine consumers (`rusty-engine` / `rusty-parahuman`)
 * share one consistent clock and metadata contract.
 */
import type { MotionClipMarks, MotionEventCue, MotionPoseSpec } from './spec.js';
import type { ControlValues, Side } from './types.js';
import type { HandIntent } from './hand-intent.js';

export type Vec3Tuple = [number, number, number];
export type QuatTuple = [number, number, number, number];

// ── 1. Canonical Hub Stances ────────────────────────────────────────────────────────────────

export type CanonicalHubStanceId =
  | 'stand_neutral'
  | 'stand_carry_2h'
  | 'sit_chair'
  | 'kneel_work'
  | 'combat_guard';

export const CANONICAL_HUB_STANCE_IDS: readonly CanonicalHubStanceId[] = [
  'stand_neutral',
  'stand_carry_2h',
  'sit_chair',
  'kneel_work',
  'combat_guard',
];

export interface HubStanceDefinition {
  id: CanonicalHubStanceId;
  label: string;
  description: string;
  occupiedHands: readonly Side[];
  values: ControlValues;
}

export const CANONICAL_HUB_STANCES: Readonly<Record<CanonicalHubStanceId, HubStanceDefinition>> = {
  stand_neutral: {
    id: 'stand_neutral',
    label: 'Standing Neutral',
    description: 'Universal standing hub stance: feet balanced, arms relaxed at sides, slight hand curl.',
    occupiedHands: [],
    values: {
      'pelvis.height': 0,
      'spine.bend': 2,
      'L.arm.raise': 9,
      'L.arm.direction': 18,
      'L.elbow.bend': 14,
      'L.hand.curl': 0.2,
      'R.arm.raise': 9,
      'R.arm.direction': 18,
      'R.elbow.bend': 14,
      'R.hand.curl': 0.2,
      'L.knee.bend': 4,
      'R.knee.bend': 4,
    },
  },
  stand_carry_2h: {
    id: 'stand_carry_2h',
    label: 'Standing Two-Hand Carry',
    description: 'Universal two-handed carry bus for crates, sacks, and barrels held near waist/chest.',
    occupiedHands: ['L', 'R'],
    values: {
      'pelvis.height': -0.01,
      'spine.bend': -2,
      'L.arm.raise': 16,
      'L.arm.direction': 78,
      'L.elbow.bend': 72,
      'L.forearm.turn': 0,
      'L.hand.curl': 0.45,
      'R.arm.raise': 16,
      'R.arm.direction': 78,
      'R.elbow.bend': 72,
      'R.forearm.turn': 0,
      'R.hand.curl': 0.45,
      'L.knee.bend': 4,
      'R.knee.bend': 4,
    },
  },
  sit_chair: {
    id: 'sit_chair',
    label: 'Seated Chair (0.45 m)',
    description: 'Canonical seated hub stance for 0.45 m chair/bench height; shared by sit-eat, sit-talk, sit-craft.',
    occupiedHands: [],
    values: {
      'pelvis.height': -0.44,
      'pelvis.tilt': -6,
      'spine.bend': 5,
      'L.leg.raise': 88,
      'L.leg.out': 8,
      'L.knee.bend': 92,
      'L.ankle.bend': 4,
      'R.leg.raise': 88,
      'R.leg.out': 8,
      'R.knee.bend': 92,
      'R.ankle.bend': 4,
      'L.arm.raise': 24,
      'L.arm.direction': 70,
      'L.elbow.bend': 64,
      'L.hand.curl': 0.25,
      'R.arm.raise': 24,
      'R.arm.direction': 70,
      'R.elbow.bend': 64,
      'R.hand.curl': 0.25,
    },
  },
  kneel_work: {
    id: 'kneel_work',
    label: 'Low Crouch / Kneel Work',
    description: 'Low-ground work hub for foraging, gardening, floor repair, and tending low hearths.',
    occupiedHands: [],
    values: {
      'pelvis.height': -0.42,
      'spine.bend': 28,
      'L.leg.raise': 96,
      'L.leg.out': 12,
      'L.knee.bend': 118,
      'L.ankle.bend': 26,
      'R.leg.raise': 82,
      'R.leg.out': 10,
      'R.knee.bend': 112,
      'R.ankle.bend': 20,
      'L.arm.raise': 38,
      'L.arm.direction': 82,
      'L.elbow.bend': 46,
      'R.arm.raise': 42,
      'R.arm.direction': 86,
      'R.elbow.bend': 52,
    },
  },
  combat_guard: {
    id: 'combat_guard',
    label: 'Combat Guard',
    description: 'Balanced melee ready stance with knees bent and right weapon arm raised.',
    occupiedHands: ['R'],
    values: {
      'pelvis.height': -0.06,
      'body.turn': -18,
      'spine.bend': 10,
      'spine.twist': 14,
      'L.leg.raise': 16,
      'L.knee.bend': 20,
      'R.leg.raise': -12,
      'R.knee.bend': 18,
      'L.arm.raise': 46,
      'L.arm.direction': 74,
      'L.elbow.bend': 72,
      'L.hand.curl': 0.7,
      'R.arm.raise': 58,
      'R.arm.direction': 68,
      'R.elbow.bend': 66,
      'R.hand.curl': 0.85,
    },
  },
};

export function hubStanceToPoseSpec(id: CanonicalHubStanceId): MotionPoseSpec {
  const def = CANONICAL_HUB_STANCES[id];
  return {
    schema: 'motion-pose/1',
    rig: 'parahuman-mpfb-123-v1',
    name: def.id,
    values: { ...def.values },
  };
}

// ── 2. Station Spec (`station-spec/1`) ──────────────────────────────────────────────────────

export interface StationApproachRegion {
  /** Station-local AABB minimum `[x, y, z]` in metres where entry may trigger. */
  min: Vec3Tuple;
  /** Station-local AABB maximum `[x, y, z]` in metres where entry may trigger. */
  max: Vec3Tuple;
  /** Allowed incoming facing yaw relative to station forward (`+Z` toward work surface), deg. */
  facingDegRange?: [number, number];
  /** Allowed incoming approach ground speed range, m/s. */
  speedMpsRange?: [number, number];
}

export interface StationSlideAxis {
  /** Unit axis in station-local space along which the actor may slide (e.g. bench length). */
  axis: Vec3Tuple;
  minM: number;
  maxM: number;
}

export interface StationProxyVolume {
  id: string;
  shape: 'box' | 'cylinder';
  /** Center position in station-local metres (`y=0` is floor). */
  center: Vec3Tuple;
  /** Box `[widthX, heightY, depthZ]` or cylinder `[diameterX, heightY, diameterZ]`, metres. */
  size: Vec3Tuple;
  /** Optional display colour hex for preview wireframes. */
  color?: string;
  label?: string;
}

export interface StationContactAnchor {
  id: string;
  /** Body joint or tool point to constrain (e.g. `hand_r`, `hammer.face`, `pelvis`, `hand_l`). */
  bodyPart: string;
  /** Optional prop-local contact point name (e.g. `face`, `grip`, `tongs_tip`). */
  propPoint?: string;
  /** Contact target position in station-local metres. */
  position: Vec3Tuple;
  /** Outward surface normal in station-local space. */
  normal?: Vec3Tuple;
  /** Allowed tolerance radius in metres (e.g. 0.03 m on anvil face). */
  radiusM?: number;
  /** Optional action phase label when contact is active (e.g. `impact`, `hold`, `seat`). */
  phase?: string;
  /** Keep this target fixed in world/station space even when the actor pivots their stance. */
  fixedOnPivot?: boolean;
}

export type StationInterruptPolicy = 'abort' | 'commit_then_ack' | 'immediate_exit';

export interface StationInterruptPhase {
  phase: string;
  startNorm: number;
  endNorm: number;
  policy: StationInterruptPolicy;
  allowHeadLookAt?: boolean;
  occupiedHands?: Side[];
}

export interface StationPropBinding {
  id: string;
  preset?: string;
  weaponRigPath?: string;
  massKg?: number;
}

export interface StationExitOption {
  id: string;
  hubOut?: CanonicalHubStanceId | string;
  yawDeg?: number;
  clearanceM?: number;
}

export interface StationSpec {
  schema: 'station-spec/1';
  id: string;
  label?: string;
  description?: string;
  /** Default character standing origin `[x, y, z]` in station-local metres (character faces `+Z`). */
  standOrigin: Vec3Tuple;
  /** Optional hub stance expected on arrival / departure. */
  hubIn?: CanonicalHubStanceId | string;
  hubOut?: CanonicalHubStanceId | string;
  approachRegion?: StationApproachRegion;
  slideAxis?: StationSlideAxis;
  pivotRangeDeg?: [number, number];
  /** Primary work/seat plane for contact solvers and metadata export. */
  workSurface?: {
    center: Vec3Tuple;
    size: Vec3Tuple;
    normal?: Vec3Tuple;
    label?: string;
  };
  /** Wireframe/collider volumes rendered in preview/critique and fed to physics. */
  proxies?: StationProxyVolume[];
  /** Object-local contact targets (hammer face, tongs rest, chair seat, crate handles). */
  objectLocalContacts?: StationContactAnchor[];
  /** Optional props held in left/right hands while using the station. */
  props?: Partial<Record<Side, StationPropBinding>>;
  validExits?: StationExitOption[];
  interruptPhases?: StationInterruptPhase[];
}

export const BUILTIN_STATION_SPECS: Readonly<Record<string, StationSpec>> = {
  anvil_work: {
    schema: 'station-spec/1',
    id: 'anvil_work',
    label: 'Blacksmith Anvil',
    description: 'Standing smithing station with fixed workpiece impact point on a 0.85 m anvil top.',
    standOrigin: [0, 0, 0],
    hubIn: 'stand_neutral',
    hubOut: 'stand_neutral',
    approachRegion: {
      min: [-0.9, 0, -1.1],
      max: [0.9, 0, -0.15],
      facingDegRange: [-55, 55],
      speedMpsRange: [0.3, 1.8],
    },
    pivotRangeDeg: [-25, 25],
    workSurface: {
      center: [0, 0.85, 0.56],
      size: [0.46, 0.04, 0.22],
      normal: [0, 1, 0],
      label: 'Anvil Face',
    },
    proxies: [
      { id: 'stump', shape: 'cylinder', center: [0, 0.28, 0.56], size: [0.46, 0.56, 0.46], color: '#8b5e3c', label: 'Anvil Stump' },
      { id: 'anvil_body', shape: 'box', center: [0, 0.71, 0.56], size: [0.48, 0.28, 0.22], color: '#64748b', label: 'Anvil' },
      { id: 'workpiece', shape: 'box', center: [0.02, 0.865, 0.54], size: [0.18, 0.03, 0.05], color: '#f97316', label: 'Hot Iron' },
    ],
    objectLocalContacts: [
      {
        id: 'hammer_strike',
        bodyPart: 'hand_r',
        propPoint: 'hammer.face',
        position: [0.04, 0.88, 0.54],
        normal: [0, 1, 0],
        radiusM: 0.035,
        phase: 'impact',
        fixedOnPivot: true,
      },
      {
        id: 'tongs_hold',
        bodyPart: 'hand_l',
        propPoint: 'tongs.jaw',
        position: [-0.07, 0.87, 0.54],
        normal: [0, 1, 0],
        radiusM: 0.04,
        phase: 'hold',
        fixedOnPivot: true,
      },
    ],
    props: {
      R: { id: 'blacksmith_hammer', preset: 'hammer', massKg: 1.6 },
      L: { id: 'blacksmith_tongs', preset: 'tongs', massKg: 0.7 },
    },
    validExits: [
      { id: 'step_back', hubOut: 'stand_neutral', yawDeg: 0, clearanceM: 0.45 },
      { id: 'turn_left_customer', hubOut: 'stand_neutral', yawDeg: 90, clearanceM: 0.5 },
      { id: 'turn_right_customer', hubOut: 'stand_neutral', yawDeg: -90, clearanceM: 0.5 },
    ],
    interruptPhases: [
      { phase: 'windup', startNorm: 0.0, endNorm: 0.32, policy: 'abort', allowHeadLookAt: true, occupiedHands: ['L', 'R'] },
      { phase: 'impact', startNorm: 0.32, endNorm: 0.58, policy: 'commit_then_ack', allowHeadLookAt: true, occupiedHands: ['L', 'R'] },
      { phase: 'recovery', startNorm: 0.58, endNorm: 1.0, policy: 'immediate_exit', allowHeadLookAt: true, occupiedHands: ['L', 'R'] },
    ],
  },
  chair_table: {
    schema: 'station-spec/1',
    id: 'chair_table',
    label: 'Chair / Bench Seat',
    description: 'Standard 0.45 m seated station supporting side/front approaches and optional table top.',
    standOrigin: [0, 0, 0.38],
    hubIn: 'stand_neutral',
    hubOut: 'stand_neutral',
    approachRegion: {
      min: [-0.95, 0, 0.15],
      max: [0.95, 0, 1.25],
      facingDegRange: [-95, 95],
      speedMpsRange: [0.3, 1.7],
    },
    slideAxis: { axis: [1, 0, 0], minM: -0.35, maxM: 0.35 },
    pivotRangeDeg: [-20, 20],
    workSurface: {
      center: [0, 0.45, 0],
      size: [0.46, 0.04, 0.44],
      normal: [0, 1, 0],
      label: 'Seat Pan',
    },
    proxies: [
      { id: 'seat', shape: 'box', center: [0, 0.43, 0], size: [0.46, 0.05, 0.44], color: '#a16207', label: 'Chair Seat' },
      { id: 'backrest', shape: 'box', center: [0, 0.72, -0.20], size: [0.46, 0.54, 0.05], color: '#854d0e', label: 'Backrest' },
    ],
    objectLocalContacts: [
      { id: 'pelvis_seat', bodyPart: 'pelvis', position: [0, 0.49, 0.02], normal: [0, 1, 0], radiusM: 0.05, phase: 'seat' },
    ],
    validExits: [
      { id: 'stand_forward', hubOut: 'stand_neutral', yawDeg: 0, clearanceM: 0.5 },
      { id: 'stand_left', hubOut: 'stand_neutral', yawDeg: 65, clearanceM: 0.5 },
      { id: 'stand_right', hubOut: 'stand_neutral', yawDeg: -65, clearanceM: 0.5 },
    ],
    interruptPhases: [
      { phase: 'approach_before_weight', startNorm: 0.0, endNorm: 0.45, policy: 'abort', allowHeadLookAt: true, occupiedHands: [] },
      { phase: 'seated_hold', startNorm: 0.45, endNorm: 1.0, policy: 'immediate_exit', allowHeadLookAt: true, occupiedHands: [] },
    ],
  },
  crate_2h: {
    schema: 'station-spec/1',
    id: 'crate_2h',
    label: 'Two-Hand Crate Pickup / Drop',
    description: 'Waist-to-ground crate pickup/set-down anchored to stand_carry_2h.',
    standOrigin: [0, 0, 0],
    hubIn: 'stand_neutral',
    hubOut: 'stand_carry_2h',
    workSurface: {
      center: [0, 0.36, 0.52],
      size: [0.44, 0.36, 0.38],
      normal: [0, 1, 0],
      label: 'Crate Top',
    },
    proxies: [
      { id: 'crate', shape: 'box', center: [0, 0.18, 0.52], size: [0.44, 0.36, 0.38], color: '#b45309', label: 'Supply Crate' },
    ],
    objectLocalContacts: [
      { id: 'handle_l', bodyPart: 'hand_l', position: [0.22, 0.24, 0.52], normal: [1, 0, 0], radiusM: 0.04, phase: 'grab' },
      { id: 'handle_r', bodyPart: 'hand_r', position: [-0.22, 0.24, 0.52], normal: [-1, 0, 0], radiusM: 0.04, phase: 'grab' },
    ],
    validExits: [{ id: 'carry_out', hubOut: 'stand_carry_2h', yawDeg: 0, clearanceM: 0.5 }],
  },
  workbench_standing: {
    schema: 'station-spec/1',
    id: 'workbench_standing',
    label: 'Standing Workbench / Counter',
    description: 'General 0.90 m standing counter for crafting, alchemy, cooking, and shopkeeping.',
    standOrigin: [0, 0, 0],
    hubIn: 'stand_neutral',
    hubOut: 'stand_neutral',
    slideAxis: { axis: [1, 0, 0], minM: -0.6, maxM: 0.6 },
    pivotRangeDeg: [-30, 30],
    workSurface: {
      center: [0, 0.90, 0.55],
      size: [1.4, 0.06, 0.65],
      normal: [0, 1, 0],
      label: 'Bench Top',
    },
    proxies: [
      { id: 'bench', shape: 'box', center: [0, 0.45, 0.62], size: [1.4, 0.90, 0.65], color: '#78716c', label: 'Workbench' },
    ],
  },
};

export function validateStationSpec(raw: unknown): { ok: boolean; errors: string[]; spec?: StationSpec } {
  const errors: string[] = [];
  if (!raw || typeof raw !== 'object') return { ok: false, errors: ['station-spec must be a JSON object'] };
  const obj = raw as Record<string, unknown>;
  if (obj.schema !== 'station-spec/1') errors.push(`expected schema "station-spec/1", got ${JSON.stringify(obj.schema)}`);
  if (typeof obj.id !== 'string' || !obj.id.trim()) errors.push('station-spec requires non-empty string "id"');
  if (!isVec3(obj.standOrigin)) errors.push('station-spec requires numeric 3-tuple "standOrigin"');
  if (obj.proxies !== undefined) {
    if (!Array.isArray(obj.proxies)) errors.push('"proxies" must be an array');
    else {
      for (let i = 0; i < obj.proxies.length; i++) {
        const p = obj.proxies[i] as Record<string, unknown>;
        if (!p || typeof p !== 'object') { errors.push(`proxies[${i}] must be an object`); continue; }
        if (p.shape !== 'box' && p.shape !== 'cylinder') errors.push(`proxies[${i}].shape must be "box" or "cylinder"`);
        if (!isVec3(p.center)) errors.push(`proxies[${i}].center must be [x,y,z]`);
        if (!isVec3(p.size)) errors.push(`proxies[${i}].size must be [x,y,z]`);
      }
    }
  }
  return errors.length === 0 ? { ok: true, errors: [], spec: raw as StationSpec } : { ok: false, errors };
}

// ── 3. Extended `motion-marks/1` (Same Clock, Backward-Compatible) ──────────────────────────

export type FootSupportZone = 'heel' | 'forefoot' | 'toe' | 'full';

export interface FootContactInterval {
  startSec: number;
  endSec: number;
  startNorm: number;
  endNorm: number;
  zone: FootSupportZone;
  maxSlideMmPerSec?: number;
  minHeightMm?: number;
}

export interface MotionBoundaryWindow {
  startSec: number;
  endSec: number;
  facingDeg?: number;
  speedMps?: number;
  supportFoot?: Side | 'both' | 'none';
  occupiedHands?: Side[];
}

export interface MotionInterruptWindow {
  phase?: string;
  startSec: number;
  endSec: number;
  policy: StationInterruptPolicy;
  allowHeadLookAt?: boolean;
  occupiedHands?: Side[];
}

export interface MotionRootSummary {
  mode: 'in_place' | 'root_delta';
  totalDeltaM: Vec3Tuple;
  horizontalDistanceM: number;
  avgSpeedMps: number;
  netYawDeg: number;
}

export interface StageDriftCheckpoint {
  stage: 'source' | 'fitted' | 'finished' | 'runtime';
  referenceStage: 'source' | 'fitted' | 'finished';
  meanEndEffectorMm: number;
  maxEndEffectorMm: number;
  worstJoint: string;
  worstTimeSec: number;
  perJointMeanMm?: Record<string, number>;
  pelvisMeanMm?: number;
}

export interface StageDriftReport {
  checkpoints: StageDriftCheckpoint[];
  notes?: string[];
}

export interface MotionMarksClipEntry {
  id: string;
  name: string;
  duration: number;
  marks: MotionClipMarks;
  events: MotionEventCue[];
  cameraImpulses?: unknown[];
  // Sandbox / Motion Foundry extensions (all on the same [0, duration] clock):
  hubIn?: string;
  hubOut?: string;
  entryWindow?: MotionBoundaryWindow;
  exitWindow?: MotionBoundaryWindow;
  interruptWindows?: MotionInterruptWindow[];
  mask?: 'full' | 'upper_body';
  stationId?: string;
  stationAnchors?: {
    standOrigin: Vec3Tuple;
    workSurface?: Vec3Tuple;
    seatHeightM?: number;
    ikTargets?: Record<string, Vec3Tuple>;
  };
  footContacts?: {
    left: FootContactInterval[];
    right: FootContactInterval[];
  };
  rootMotion?: MotionRootSummary;
  driftAttribution?: StageDriftReport;
}

export interface MotionMarksDocument {
  schema: 'motion-marks/1';
  rig: string;
  clips: MotionMarksClipEntry[];
}

export function buildMotionMarksDocument(rig: string, clips: MotionMarksClipEntry[]): MotionMarksDocument {
  return {
    schema: 'motion-marks/1',
    rig,
    clips,
  };
}

// ── 4. Canonical `soma-motion/1` Pose-Stream Contract (SOMA-30 / SOMA-77 / SMPL-X) ──────────

export type SomaSkeletonKind = 'soma-23' | 'soma-30' | 'soma-77' | 'smplx-22';

export interface SomaMotionFrame {
  /** Root / Hips world position `[x, y, z]` in Y-up metres. */
  rootPos: Vec3Tuple;
  /** Optional per-joint global orientations `[x, y, z, w]` matching `jointNames` order. */
  globalQuats?: QuatTuple[];
  /** Optional per-joint parent-local orientations `[x, y, z, w]` matching `jointNames` order. */
  localQuats?: QuatTuple[];
  /** Optional 4-channel foot contact probabilities `[L_heel, L_toe, R_heel, R_toe]` in `[0, 1]`. */
  contacts?: [number, number, number, number];
}

export interface SomaMotionDocument {
  schema: 'soma-motion/1';
  skeleton: SomaSkeletonKind;
  name?: string;
  fps: number;
  upAxis?: '+Y';
  unit?: 'm';
  /** Ordered joint names (e.g. matching `motionbricks/assets/onnx/soma/soma_n1.json` or Kimodo SOMA-77). */
  jointNames: string[];
  /** Optional parent index per joint (`-1` for root); inferred from standard SOMA/SMPL-X table if omitted. */
  parentIndices?: number[];
  /** Optional per-joint rest offsets `[x, y, z]` in metres. */
  restOffsets?: Vec3Tuple[];
  frames: SomaMotionFrame[];
  /** Optional station / seat registration carried from an upstream study (e.g. MotionBricks chair study). */
  stationRef?: {
    stationId?: string;
    seatHeightM?: number;
    origin?: Vec3Tuple;
    yawDeg?: number;
  };
}

export function validateSomaMotionDocument(raw: unknown): { ok: boolean; errors: string[]; doc?: SomaMotionDocument } {
  const errors: string[] = [];
  if (!raw || typeof raw !== 'object') return { ok: false, errors: ['soma-motion/1 must be a JSON object'] };
  const obj = raw as Record<string, unknown>;
  if (obj.schema !== 'soma-motion/1') errors.push(`expected schema "soma-motion/1", got ${JSON.stringify(obj.schema)}`);
  if (obj.skeleton !== 'soma-23' && obj.skeleton !== 'soma-30' && obj.skeleton !== 'soma-77' && obj.skeleton !== 'smplx-22') {
    errors.push(`skeleton must be "soma-23" | "soma-30" | "soma-77" | "smplx-22", got ${JSON.stringify(obj.skeleton)}`);
  }
  if (typeof obj.fps !== 'number' || !Number.isFinite(obj.fps) || obj.fps <= 0) errors.push('fps must be a positive number');
  if (!Array.isArray(obj.jointNames) || obj.jointNames.length === 0 || !obj.jointNames.every((j) => typeof j === 'string')) {
    errors.push('jointNames must be a non-empty string[]');
  }
  if (!Array.isArray(obj.frames) || obj.frames.length === 0) {
    errors.push('frames must be a non-empty array');
  } else {
    const jLen = Array.isArray(obj.jointNames) ? obj.jointNames.length : 0;
    for (let i = 0; i < Math.min(obj.frames.length, 4); i++) {
      const f = obj.frames[i] as Record<string, unknown>;
      if (!f || !isVec3(f.rootPos)) errors.push(`frames[${i}].rootPos must be [x,y,z]`);
      const hasGlobal = Array.isArray(f?.globalQuats);
      const hasLocal = Array.isArray(f?.localQuats);
      if (!hasGlobal && !hasLocal) errors.push(`frames[${i}] must provide globalQuats or localQuats`);
      if (hasGlobal && jLen > 0 && (f.globalQuats as unknown[]).length !== jLen) {
        errors.push(`frames[${i}].globalQuats length ${(f.globalQuats as unknown[]).length} !== jointNames.length ${jLen}`);
      }
      if (hasLocal && jLen > 0 && (f.localQuats as unknown[]).length !== jLen) {
        errors.push(`frames[${i}].localQuats length ${(f.localQuats as unknown[]).length} !== jointNames.length ${jLen}`);
      }
    }
  }
  return errors.length === 0 ? { ok: true, errors: [], doc: raw as SomaMotionDocument } : { ok: false, errors };
}

// ── 5. Declarative Choreography (`motion-choreo/1`) & Job Manifest (`motion-job/1`) ─────────

export interface MotionPromptSegment {
  start: number;
  end: number;
  text: string;
}

export interface MotionRootWaypoint {
  t: number;
  x: number;
  z: number;
  yawDeg?: number;
}

export interface MotionEndEffectorPin {
  t: number;
  /** SOMA or Parahuman joint name (e.g. `RightHand`, `hand_r`, `LeftFoot`, `pelvis`). */
  joint: string;
  position: Vec3Tuple;
  weight?: number;
  contactId?: string;
}

export interface MotionChoreoSpec {
  schema: 'motion-choreo/1';
  id: string;
  name: string;
  duration: number;
  fps?: number;
  loop?: boolean;
  hubIn?: CanonicalHubStanceId | string;
  hubOut?: CanonicalHubStanceId | string;
  stationId?: string;
  stationPath?: string;
  mask?: 'full' | 'upper_body';
  prompts: MotionPromptSegment[];
  rootPath?: MotionRootWaypoint[];
  pinStartPose?: boolean;
  pinEndPose?: boolean;
  endEffectorPins?: MotionEndEffectorPin[];
  /** Optional `motion-spec/1` path applied strictly as additive deltas after retargeting. */
  additiveSpecPath?: string;
  /** Optional `weapon-rig/1` or grip sidecar path for preserving held props on bake. */
  weaponRigPath?: string;
  /** Optional interrupt phase labels for downstream village testing. */
  interruptPhases?: StationInterruptPhase[];
  marks?: MotionClipMarks;
  events?: MotionEventCue[];
}

export interface MotionJobManifest {
  schema: 'motion-job/1';
  jobId: string;
  backend: 'kimodo' | 'hymotion';
  model: string;
  skeleton: SomaSkeletonKind;
  seeds: number[];
  fps: number;
  items: MotionChoreoSpec[];
  /** Optional station specs inlined so remote/Colab workers stay 100% self-contained. */
  stations?: Record<string, StationSpec>;
  /** Optional hub stance poses inlined for start/end pinning. */
  hubStances?: Record<string, HubStanceDefinition>;
}

export interface MotionJobCandidateOutput {
  itemId: string;
  seed: number;
  bvhPath?: string;
  npzPath?: string;
  somaJsonPath?: string;
  durationSec: number;
  elapsedSec?: number;
  model?: string;
  error?: string;
}

export interface MotionJobResult {
  schema: 'motion-job-result/1';
  jobId: string;
  backend: string;
  model: string;
  host?: string;
  ok: boolean;
  candidates: MotionJobCandidateOutput[];
  errors?: string[];
}

export function validateMotionChoreoSpec(raw: unknown): { ok: boolean; errors: string[]; spec?: MotionChoreoSpec } {
  const errors: string[] = [];
  if (!raw || typeof raw !== 'object') return { ok: false, errors: ['motion-choreo/1 must be a JSON object'] };
  const obj = raw as Record<string, unknown>;
  if (obj.schema !== 'motion-choreo/1') errors.push(`expected schema "motion-choreo/1", got ${JSON.stringify(obj.schema)}`);
  if (typeof obj.id !== 'string' || !obj.id.trim()) errors.push('motion-choreo requires non-empty "id"');
  if (typeof obj.name !== 'string' || !obj.name.trim()) errors.push('motion-choreo requires non-empty "name"');
  if (typeof obj.duration !== 'number' || !Number.isFinite(obj.duration) || obj.duration <= 0) {
    errors.push('motion-choreo requires positive numeric "duration"');
  }
  if (!Array.isArray(obj.prompts) || obj.prompts.length === 0) {
    errors.push('motion-choreo requires at least one entry in "prompts"');
  } else {
    for (let i = 0; i < obj.prompts.length; i++) {
      const p = obj.prompts[i] as Record<string, unknown>;
      if (!p || typeof p.text !== 'string' || !p.text.trim()) errors.push(`prompts[${i}].text must be a non-empty string`);
      if (typeof p.start !== 'number' || typeof p.end !== 'number' || p.end <= p.start) {
        errors.push(`prompts[${i}] requires start < end`);
      }
    }
  }
  return errors.length === 0 ? { ok: true, errors: [], spec: raw as MotionChoreoSpec } : { ok: false, errors };
}

// ── 6. Stitched Sequence Spec (`motion-sequence/1`) ─────────────────────────────────────────

export interface MotionSequenceSegment {
  /** Clip name inside the loaded GLB (or optional explicit per-segment `glb` path). */
  clip: string;
  glb?: string;
  label?: string;
  /** Number of loop repetitions (default 1). */
  loops?: number;
  /** Optional trim start/end within the source clip (seconds). */
  startSec?: number;
  endSec?: number;
  /** Crossfade blend-in duration from previous segment (seconds, default 0.18). */
  blendSec?: number;
  /** Replace an authored return to idle on entry. Seconds extend the overlap
   * into the outgoing tail and incoming head, independently per free hand.
   * Keep the arm path unless includeArm is set. */
  handTransition?: Partial<Record<Side, { beforeSec: number; afterSec: number; includeArm?: boolean }>>;
  /** Changes once on the first traversal. Omitted hands retain their previous intent across clips and loops. */
  handIntents?: HandIntent[];
  /** How to align root XZ between segments: `'chain'` continues from previous XZ, `'in_place'` keeps origin. */
  rootAlign?: 'chain' | 'in_place';
  /** Optional yaw offset applied to this segment (degrees). */
  yawOffsetDeg?: number;
}

export interface MotionSequenceSpec {
  schema: 'motion-sequence/1';
  name: string;
  /** Optional default GLB path if segments omit per-segment `glb`. */
  glb?: string;
  stationId?: string;
  stationPath?: string;
  fps?: number;
  segments: MotionSequenceSegment[];
}

export function validateMotionSequenceSpec(raw: unknown): { ok: boolean; errors: string[]; spec?: MotionSequenceSpec } {
  const errors: string[] = [];
  if (!raw || typeof raw !== 'object') return { ok: false, errors: ['motion-sequence/1 must be a JSON object'] };
  const obj = raw as Record<string, unknown>;
  if (obj.schema !== 'motion-sequence/1') errors.push(`expected schema "motion-sequence/1", got ${JSON.stringify(obj.schema)}`);
  if (typeof obj.name !== 'string' || !obj.name.trim()) errors.push('motion-sequence requires non-empty "name"');
  if (!Array.isArray(obj.segments) || obj.segments.length === 0) {
    errors.push('motion-sequence requires at least one segment');
  } else {
    for (let i = 0; i < obj.segments.length; i++) {
      const s = obj.segments[i] as Record<string, unknown>;
      if (!s || typeof s.clip !== 'string' || !s.clip.trim()) errors.push(`segments[${i}].clip must be a non-empty string`);
      if (s?.handIntents !== undefined) {
        if (!Array.isArray(s.handIntents)) errors.push(`segments[${i}].handIntents must be an array`);
        else for (const [j,cue] of s.handIntents.entries()) {
          const key = `segments[${i}].handIntents[${j}]`;
          if (!cue || !['L','R'].includes(cue.side) || !['free','release','reach','hold','rest','support'].includes(cue.mode)) {
            errors.push(`${key} requires a side (L/R) and known mode`);
            continue;
          }
          if (!Number.isFinite(cue.timeSec) || cue.timeSec < 0 || (cue.blendSec !== undefined && (!Number.isFinite(cue.blendSec) || cue.blendSec < 0)))
            errors.push(`${key} needs nonnegative seconds`);
          if(cue.position!==undefined && !isVec3(cue.position)) errors.push(`${key}.position needs three coordinates`);
          if(cue.anchor!==undefined && (typeof cue.anchor!=='string'||!cue.anchor.trim())) errors.push(`${key}.anchor needs a node name or world`);
          if((cue.mode==='free'||cue.mode==='release')&&(cue.anchor||cue.position||cue.rotation||cue.grip||cue.shape))
            errors.push(`${key} cannot pin and release the same hand at once`);
          if(cue.rotation!==undefined && (!Array.isArray(cue.rotation)||cue.rotation.length!==4||!cue.rotation.every(Number.isFinite)||Math.hypot(...cue.rotation)<1e-8))
            errors.push(`${key}.rotation needs an xyzw quaternion`);
          if(cue.mode==='reach' && !cue.position) errors.push(`${key} needs a wrist position for reach`);
          if(cue.prop!==undefined && (cue.mode!=='hold'||typeof cue.prop!=='string'||!cue.prop.trim()))
            errors.push(`${key}.prop names the node to attach during hold`);
        }
      }
      // Negative spans or an unknown side would blend unrelated action frames.
      if (s?.handTransition !== undefined) {
        const path = `segments[${i}].handTransition`;
        if (!s.handTransition || typeof s.handTransition !== 'object' || Array.isArray(s.handTransition)) {
          errors.push(`${path} expects L or R transition windows`);
        } else {
          for (const [side, window] of Object.entries(s.handTransition)) {
            const w = window as Record<string, unknown>;
            if (side !== 'L' && side !== 'R') errors.push(`${path} has unknown side ${side}`);
            if (![w?.beforeSec, w?.afterSec].every(v => typeof v === 'number' && Number.isFinite(v) && v >= 0))
              errors.push(`${path}.${side} needs nonnegative beforeSec and afterSec`);
            if (w?.includeArm !== undefined && typeof w.includeArm !== 'boolean')
              errors.push(`${path}.${side}.includeArm must be boolean`);
          }
        }
      }
    }
  }
  return errors.length === 0 ? { ok: true, errors: [], spec: raw as MotionSequenceSpec } : { ok: false, errors };
}

function isVec3(v: unknown): v is Vec3Tuple {
  return Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === 'number' && Number.isFinite(n));
}
