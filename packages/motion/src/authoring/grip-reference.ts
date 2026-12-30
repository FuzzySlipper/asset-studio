/**
 * Anatomical hand-pose reference tables and weapon/prop grip recipes for Parahuman hands.
 *
 * Reference measurements and clinical joint limits are adapted from MIT-licensed derived tables:
 * - Lee & Jung (2014) resting hand posture
 * - AAOS clinical joint ranges of motion (including 70° thumb CMC palmar abduction)
 * - ContactPose (Brahmbhatt et al., ECCV 2020; MIT derived statistics over 2,258 grasps,
 *   including the 62° thumb IP flexion cap and per-object p5/median/p95 curl profiles)
 *
 * Compatible with Asset Studio's MPFB2 / MakeHuman game skeleton (`hand_{l,r}` + 15 finger bones/side).
 */

export type GripFingerName = 'thumb' | 'index' | 'middle' | 'ring' | 'pinky';
export const GRIP_FINGER_NAMES: readonly GripFingerName[] = ['thumb', 'index', 'middle', 'ring', 'pinky'];
export const GRIP_NON_THUMB_FINGERS: readonly Exclude<GripFingerName, 'thumb'>[] = ['index', 'middle', 'ring', 'pinky'];

export type GripRecipeId =
  | 'sword'
  | 'axe'
  | 'dagger'
  | 'pistol'
  | 'pistol-fire'
  | 'rifle'
  | 'longarm'
  | 'staff'
  | 'torch'
  | 'fist'
  | 'relaxed'
  | 'open';

export type GripStopRule = 'guard' | 'butt' | 'mid' | 'trigger';
export type GripTriggerMode = 'wrap' | 'guard' | 'trigger';
export type GripThumbStyle = 'lock_over' | 'along_shaft' | 'oppose' | 'relaxed';

export interface FingerJointLimitsDeg {
  /** `[MCP/CMC, PIP/MCP, DIP/IP]` minimum flexion (deg; negative = slight hyperextension). */
  minFlex: [number, number, number];
  /** `[MCP/CMC, PIP/MCP, DIP/IP]` maximum flexion (deg; AAOS / ContactPose p95). */
  maxFlex: [number, number, number];
  /** Maximum abduction/spread away from middle finger at joint 01 (deg). */
  maxSpread: number;
}

/**
 * Anatomical clinical joint limits (deg).
 * Thumb IP (`thumb_03`) is capped at 62° per ContactPose p95 to prevent MPFB2 skin tearing/pinching.
 */
export const ANATOMICAL_JOINT_LIMITS: Record<GripFingerName, FingerJointLimitsDeg> = {
  index: { minFlex: [-12, 0, 0], maxFlex: [90, 102, 76], maxSpread: 20 },
  middle: { minFlex: [-10, 0, 0], maxFlex: [92, 105, 78], maxSpread: 12 },
  ring: { minFlex: [-10, 0, 0], maxFlex: [92, 104, 76], maxSpread: 14 },
  pinky: { minFlex: [-12, 0, 0], maxFlex: [90, 100, 74], maxSpread: 22 },
  // Thumb: joint 01 = CMC palmar abduction/opposition, 02 = MCP flexion, 03 = IP flexion (capped at 62°).
  thumb: { minFlex: [-10, -8, -10], maxFlex: [70, 56, 62], maxSpread: 40 },
};

/**
 * Lee & Jung (2014) natural resting hand posture (degrees `[01, 02, 03]` flexion + `01` spread).
 * Positive spread fans away from the middle finger (index toward thumb, ring/pinky toward ulnar edge).
 */
export const RESTING_HAND_ANGLES_DEG: Record<GripFingerName, { flex: [number, number, number]; spread: number }> = {
  index: { flex: [22, 34, 16], spread: 5 },
  middle: { flex: [27, 40, 18], spread: 0 },
  ring: { flex: [32, 43, 19], spread: 4 },
  pinky: { flex: [36, 44, 21], spread: 8 },
  thumb: { flex: [28, 16, 12], spread: 14 },
};

export interface GripRecipe {
  id: GripRecipeId;
  label: string;
  description: string;
  /** Whether this recipe expects a mounted prop/weapon or produces an empty-hand shape. */
  kind: 'weapon' | 'empty';
  /** How to seat the handle along its principal axis relative to the palm. */
  stopRule: GripStopRule;
  /**
   * Handle axis tilt in canonical palm frame (degrees, XYZ).
   * In our canonical palm frame (`FirstPersonAnchors`):
   *   `+Z` = distal (wrist -> middle knuckle), `+Y` = radial (pinky -> index), `+X` = palm normal.
   * For swords/axes/daggers, the handle runs roughly along `+Y` (radial) pitched forward by ~18–22° (`+X` rot).
   */
  handlePitchDeg: number;
  handleYawDeg: number;
  /** Offset of handle grip center inside palm width/length fractions `[palmNormalFrac, radialFrac, distalFrac]`. */
  palmLineFrac: [number, number, number];
  /** Trigger-finger behavior for firearms vs full wrap for melee. */
  triggerMode: GripTriggerMode;
  /** Thumb closing strategy after the four fingers settle. */
  thumbStyle: GripThumbStyle;
  /** Target palmar abduction angle for `thumb_01` (deg; AAOS range 43°–70°). */
  thumbAbductDeg: number;
  /** Target opposition roll for `thumb_01` (deg; rotates thumb pad toward fingers/handle). */
  thumbOpposeDeg: number;
  /** Per-finger target flexion ceiling `[01, 02, 03]` in degrees (from ContactPose / AAOS). */
  fingerCapsDeg: Record<GripFingerName, [number, number, number]>;
  /** Initial finger spread away from middle finger in degrees. */
  spreadDeg: Record<GripFingerName, number>;
}

export const GRIP_RECIPES: Record<GripRecipeId, GripRecipe> = {
  sword: {
    id: 'sword',
    label: 'Sword Hilt',
    description: 'Diagonal saber/arming-sword grip seated snugly below the crossguard with thumb lock',
    kind: 'weapon',
    stopRule: 'guard',
    handlePitchDeg: 22,
    handleYawDeg: 0,
    palmLineFrac: [0, 0.04, 0.0],
    triggerMode: 'wrap',
    thumbStyle: 'lock_over',
    thumbAbductDeg: 52,
    thumbOpposeDeg: 38,
    fingerCapsDeg: {
      index: [78, 92, 62],
      middle: [84, 96, 66],
      ring: [86, 96, 66],
      pinky: [88, 92, 64],
      thumb: [54, 42, 52],
    },
    spreadDeg: { index: 3, middle: 0, ring: 2, pinky: 4, thumb: 18 },
  },
  axe: {
    id: 'axe',
    label: 'Axe / Hammer Haft',
    description: 'Heavy power grip around a thick haft with thumb locked across middle phalanx',
    kind: 'weapon',
    stopRule: 'butt',
    handlePitchDeg: 18,
    handleYawDeg: 0,
    palmLineFrac: [0, 0.02, 0.01],
    triggerMode: 'wrap',
    thumbStyle: 'lock_over',
    thumbAbductDeg: 55,
    thumbOpposeDeg: 40,
    fingerCapsDeg: {
      index: [82, 95, 64],
      middle: [86, 98, 68],
      ring: [88, 98, 68],
      pinky: [88, 94, 66],
      thumb: [56, 44, 54],
    },
    spreadDeg: { index: 4, middle: 0, ring: 3, pinky: 5, thumb: 20 },
  },
  dagger: {
    id: 'dagger',
    label: 'Dagger / Knife',
    description: 'Tight fencing/knife grip seated close to the guard with the thumb closed over the fingers',
    kind: 'weapon',
    stopRule: 'guard',
    handlePitchDeg: 20,
    handleYawDeg: 0,
    palmLineFrac: [0, 0.06, -0.01],
    triggerMode: 'wrap',
    thumbStyle: 'lock_over',
    thumbAbductDeg: 46,
    thumbOpposeDeg: 26,
    fingerCapsDeg: {
      index: [82, 96, 68],
      middle: [86, 98, 70],
      ring: [88, 98, 70],
      pinky: [88, 94, 68],
      thumb: [48, 34, 42],
    },
    spreadDeg: { index: 2, middle: 0, ring: 2, pinky: 3, thumb: 12 },
  },
  pistol: {
    id: 'pistol',
    label: 'Pistol (Safe)',
    description: 'High tang pistol grip with index finger indexed straight along the frame/guard',
    kind: 'weapon',
    stopRule: 'trigger',
    handlePitchDeg: 8,
    handleYawDeg: 0,
    palmLineFrac: [0, 0.08, -0.06],
    triggerMode: 'guard',
    thumbStyle: 'along_shaft',
    thumbAbductDeg: 44,
    thumbOpposeDeg: 22,
    fingerCapsDeg: {
      index: [12, 10, 6],
      middle: [82, 96, 66],
      ring: [86, 96, 66],
      pinky: [86, 92, 64],
      thumb: [46, 26, 24],
    },
    spreadDeg: { index: 6, middle: 0, ring: 2, pinky: 3, thumb: 10 },
  },
  'pistol-fire': {
    id: 'pistol-fire',
    label: 'Pistol (Trigger)',
    description: 'High tang pistol grip with index finger curved onto the trigger',
    kind: 'weapon',
    stopRule: 'trigger',
    handlePitchDeg: 8,
    handleYawDeg: 0,
    palmLineFrac: [0, 0.08, -0.06],
    triggerMode: 'trigger',
    thumbStyle: 'along_shaft',
    thumbAbductDeg: 44,
    thumbOpposeDeg: 22,
    fingerCapsDeg: {
      index: [34, 52, 28],
      middle: [84, 96, 68],
      ring: [86, 96, 68],
      pinky: [88, 92, 64],
      thumb: [46, 28, 26],
    },
    spreadDeg: { index: 4, middle: 0, ring: 2, pinky: 3, thumb: 10 },
  },
  rifle: {
    id: 'rifle',
    label: 'Rifle / Longarm',
    description: 'Firing-hand rifle grip seated at the pistol grip/wrist with trigger clearance',
    kind: 'weapon',
    stopRule: 'trigger',
    handlePitchDeg: 10,
    handleYawDeg: 0,
    palmLineFrac: [0, 0.06, -0.04],
    triggerMode: 'guard',
    thumbStyle: 'along_shaft',
    thumbAbductDeg: 46,
    thumbOpposeDeg: 24,
    fingerCapsDeg: {
      index: [18, 16, 10],
      middle: [80, 94, 64],
      ring: [84, 94, 64],
      pinky: [86, 90, 62],
      thumb: [48, 30, 32],
    },
    spreadDeg: { index: 5, middle: 0, ring: 2, pinky: 4, thumb: 14 },
  },
  longarm: {
    id: 'longarm',
    label: 'Longarm / Straight Stock',
    description: 'Inline straight-stock shotgun or musket grip seated into the thumb-web with thumb locked over the top tang and index indexed along the trigger guard',
    kind: 'weapon',
    stopRule: 'mid',
    handlePitchDeg: 70,
    handleYawDeg: 0,
    palmLineFrac: [0, 0.06, -0.03],
    triggerMode: 'guard',
    thumbStyle: 'lock_over',
    thumbAbductDeg: 50,
    thumbOpposeDeg: 34,
    fingerCapsDeg: {
      index: [44, 52, 32],
      middle: [80, 94, 64],
      ring: [84, 94, 64],
      pinky: [86, 90, 62],
      thumb: [52, 36, 44],
    },
    spreadDeg: { index: 6, middle: 0, ring: 2, pinky: 4, thumb: 16 },
  },
  staff: {
    id: 'staff',
    label: 'Staff / Polearm',
    description: 'Perpendicular wrap around a mid-shaft polearm or quarterstaff',
    kind: 'weapon',
    stopRule: 'mid',
    handlePitchDeg: 6,
    handleYawDeg: 0,
    palmLineFrac: [0, 0, 0.05],
    triggerMode: 'wrap',
    thumbStyle: 'oppose',
    thumbAbductDeg: 54,
    thumbOpposeDeg: 36,
    fingerCapsDeg: {
      index: [78, 92, 62],
      middle: [82, 94, 64],
      ring: [84, 94, 64],
      pinky: [84, 90, 62],
      thumb: [54, 40, 48],
    },
    spreadDeg: { index: 5, middle: 0, ring: 3, pinky: 6, thumb: 18 },
  },
  torch: {
    id: 'torch',
    label: 'Torch / Cylinder',
    description: 'Cylindrical wrap grip (ContactPose flashlight/bottle/torch statistics)',
    kind: 'weapon',
    stopRule: 'mid',
    handlePitchDeg: 8,
    handleYawDeg: 0,
    palmLineFrac: [0, 0, 0.05],
    triggerMode: 'wrap',
    thumbStyle: 'oppose',
    thumbAbductDeg: 58,
    thumbOpposeDeg: 42,
    fingerCapsDeg: {
      index: [74, 88, 58],
      middle: [78, 92, 60],
      ring: [80, 92, 60],
      pinky: [82, 88, 58],
      thumb: [58, 38, 46],
    },
    spreadDeg: { index: 5, middle: 0, ring: 3, pinky: 6, thumb: 22 },
  },
  fist: {
    id: 'fist',
    label: 'Closed Fist',
    description: 'Contact-driven closed fist (stops at palm skin with thumb folded across index/middle)',
    kind: 'empty',
    stopRule: 'mid',
    handlePitchDeg: 0,
    handleYawDeg: 0,
    palmLineFrac: [0, 0, 0],
    triggerMode: 'wrap',
    thumbStyle: 'lock_over',
    thumbAbductDeg: 58,
    thumbOpposeDeg: 48,
    fingerCapsDeg: {
      index: [88, 100, 72],
      middle: [90, 102, 74],
      ring: [90, 102, 74],
      pinky: [88, 98, 70],
      thumb: [62, 46, 56],
    },
    spreadDeg: { index: -2, middle: 0, ring: -2, pinky: -3, thumb: 16 },
  },
  relaxed: {
    id: 'relaxed',
    label: 'Relaxed (Lee & Jung)',
    description: 'Anatomically measured resting hand posture (Lee & Jung 2014)',
    kind: 'empty',
    stopRule: 'mid',
    handlePitchDeg: 0,
    handleYawDeg: 0,
    palmLineFrac: [0, 0, 0],
    triggerMode: 'wrap',
    thumbStyle: 'relaxed',
    thumbAbductDeg: 28,
    thumbOpposeDeg: 14,
    fingerCapsDeg: {
      index: [...RESTING_HAND_ANGLES_DEG.index.flex],
      middle: [...RESTING_HAND_ANGLES_DEG.middle.flex],
      ring: [...RESTING_HAND_ANGLES_DEG.ring.flex],
      pinky: [...RESTING_HAND_ANGLES_DEG.pinky.flex],
      thumb: [...RESTING_HAND_ANGLES_DEG.thumb.flex],
    },
    spreadDeg: {
      index: RESTING_HAND_ANGLES_DEG.index.spread,
      middle: RESTING_HAND_ANGLES_DEG.middle.spread,
      ring: RESTING_HAND_ANGLES_DEG.ring.spread,
      pinky: RESTING_HAND_ANGLES_DEG.pinky.spread,
      thumb: RESTING_HAND_ANGLES_DEG.thumb.spread,
    },
  },
  open: {
    id: 'open',
    label: 'Open Hand',
    description: 'Neutral open palm with gentle natural finger separation',
    kind: 'empty',
    stopRule: 'mid',
    handlePitchDeg: 0,
    handleYawDeg: 0,
    palmLineFrac: [0, 0, 0],
    triggerMode: 'wrap',
    thumbStyle: 'relaxed',
    thumbAbductDeg: 18,
    thumbOpposeDeg: 4,
    fingerCapsDeg: {
      index: [4, 4, 2],
      middle: [4, 4, 2],
      ring: [6, 5, 2],
      pinky: [8, 6, 3],
      thumb: [16, 4, 2],
    },
    spreadDeg: { index: 10, middle: 0, ring: 6, pinky: 12, thumb: 22 },
  },
};

/** Maps a recipe name or common alias (`shotgun`, `coach-gun`, `maul`, `flintlock`, etc.) to a canonical GripRecipeId. */
export function resolveGripRecipeId(raw?: string, fallbackProp?: string): GripRecipeId {
  const key = (raw ?? '').trim().toLowerCase();
  if (key && key in GRIP_RECIPES) return key as GripRecipeId;
  switch (key) {
    case 'shotgun':
    case 'coach-gun':
    case 'coachgun':
    case 'musket':
    case 'carbine':
    case 'straight-stock':
      return 'longarm';
    case 'maul':
    case 'hammer':
    case 'mace':
    case 'club':
      return 'axe';
    case 'flintlock':
    case 'revolver':
    case 'handgun':
      return 'pistol';
    case 'blade':
    case 'saber':
    case 'rapier':
    case 'katana':
      return 'sword';
    case 'wand':
    case 'scepter':
    case 'baton':
      return 'torch';
    case 'polearm':
    case 'spear':
      return 'staff';
    default:
      return fallbackProp ? defaultGripRecipeForProp(fallbackProp) : 'sword';
  }
}

/** Maps an FPS prop preset name (`sword`, `pistol`, `rifle`, `axe`, `dagger`, `shotgun`) to its default GripRecipeId. */
export function defaultGripRecipeForProp(propPreset?: string): GripRecipeId {
  switch ((propPreset ?? '').toLowerCase()) {
    case 'sword':
      return 'sword';
    case 'axe':
    case 'maul':
    case 'hammer':
      return 'axe';
    case 'dagger':
    case 'tongs':
      return 'dagger';
    case 'pistol':
    case 'flintlock':
      return 'pistol';
    case 'rifle':
      return 'rifle';
    case 'longarm':
    case 'shotgun':
    case 'coach-gun':
    case 'musket':
      return 'longarm';
    case 'staff':
    case 'polearm':
      return 'staff';
    case 'torch':
    case 'wand':
      return 'torch';
    default:
      return 'sword';
  }
}
