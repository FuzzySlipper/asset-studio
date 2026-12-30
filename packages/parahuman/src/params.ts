/**
 * The single source of truth for everything the modeler can change.
 *
 * Every handle the library exposes has an entry here: a stable dotted id, a human
 * label, a range, a description of the geometry it drives, and (for the important
 * proportions) a 3D drag handle. The studio builds its inspector directly from
 * this list, and tests assert that it covers every field of `HumanParams`.
 */

export type { Side } from './rig/bones';
export type { BodyBasisId } from './kernel/types';
import type { BodyBasisId } from './kernel/types';

/** Registered `frame.basis` identifiers accepted by `parameterIssues` / `coerceParam` / `sanitizeParamPatch`. */
const VALID_BASIS_IDS = new Set<string>(['mpfb', 'gnm', 'hm08', 'procedural']);

/** Called by `registerBodyKernel` so newly registered bases validate cleanly on `frame.basis`. */
export function registerValidBasisId(id: string): void {
  if (id) VALID_BASIS_IDS.add(id);
}

/** Called by `unregisterBodyKernel` when a non-builtin kernel is removed. */
export function unregisterValidBasisId(id: string): void {
  if (id !== 'mpfb' && id !== 'gnm' && id !== 'hm08' && id !== 'procedural') {
    VALID_BASIS_IDS.delete(id);
  }
}

function isValidBasisValue(value: unknown): value is string {
  return typeof value === 'string' && VALID_BASIS_IDS.has(value);
}

export type ParamGroupId = 'frame' | 'body' | 'head' | 'style' | 'outfit';

export type HairStyle =
  | 'bald'
  | 'buzz'
  | 'crop'
  | 'short'
  | 'side-parted'
  | 'low-bun'
  | 'loose'
  | 'one-braid'
  | 'two-braids';

/** Legacy floating/hanging procedural hair styles removed in favor of sculpted wardrobe wigs. */
const REMOVED_FLOATING_HAIR_STYLES: ReadonlySet<string> = new Set([
  'bob',
  'long',
  'half-up',
  'ponytail',
  'braid',
  'twin-braids',
  'bun',
  'topknot',
  'curly',
  'mohawk',
]);

export type HatStyle = 'none' | 'top-hat' | 'wide-brim' | 'bowler' | 'slouch';
export type TuskStyle = 'orc-lower' | 'boar-curved' | 'upper-fangs' | 'sabre';
export type HornStyle = 'none' | 'devil' | 'oni' | 'ram' | 'swept' | 'antlers';
export type WingStyle = 'none' | 'bat' | 'feathered' | 'fairy' | 'bone';
export type TailStyle = 'none' | 'demon' | 'reptile' | 'feline' | 'tufted';
export type LowerBodyStyle = 'biped' | 'serpent' | 'arachnid';
export type FantasyToneMode = 'skin' | 'custom';
export type HairPart = 'style' | 'center' | 'left' | 'right' | 'swept';
export type HairFall = 'style' | 'behind' | 'front';
export type HairBangs = 'none' | 'wispy' | 'curtain' | 'full';

export type TopStyle = 'tee' | 'longsleeve' | 'tank' | 'tunic' | 'robe' | 'shirt' | 'jerkin' | 'none';
export type NecklineStyle = 'crew' | 'v-neck' | 'slit' | 'scoop' | 'square' | 'mandarin' | 'folded' | 'standing' | 'turndown';
export type CloakStyle = 'none' | 'short' | 'long' | 'tabard' | 'poncho' | 'coat' | 'waistcoat' | 'apron';
/** `soft` is the collar flap draped with the coat. The others are cut as pieces of their own. */
export type LapelStyle = 'soft' | 'none' | 'notched' | 'peak' | 'shawl';
export type FacingStyle = 'self' | 'velvet' | 'accent';
export type CuffStyle = 'plain' | 'turned';
export type PocketStyle = 'none' | 'flaps';
export type ButtonStyle = 'none' | 'horn' | 'brass' | 'covered';
export type BreastStyle = 'single' | 'double';
/** A waistcoat worn under the outerwear, by how it buttons. */
export type WaistcoatStyle = 'none' | BreastStyle;
export type ArmorStyle = 'none' | 'scout' | 'plate';
export type GuardStyle = 'none' | 'smooth' | 'plated';
export type GuardFinish = 'composite' | 'leather' | 'metal';
export type BeltStyle = 'none' | 'cinched' | 'sash';
export type BottomStyle =
  | 'jeans'
  | 'shorts'
  | 'trousers'
  | 'breeches'
  | 'skirt'
  | 'long-skirt'
  | 'kilt'
  | 'loincloth'
  | 'none';
export type ShoeStyle = 'sneakers' | 'boots' | 'riding-boots' | 'laced-boots' | 'elastic-boots' | 'button-boots' | 'tall-boots' | 'low-shoes' | 'barefoot';
export type ToeShape = 'style' | 'round' | 'square' | 'pointed';
export type ToeCap = 'style' | 'none' | 'plain';
export type TrouserLegs = 'style' | 'over' | 'tucked';
export const NEUTRAL_BUST_VOLUME = 0.18;
export type FacialHair = 'none' | 'stubble' | 'moustache' | 'beard';

/** Anchors the studio can project to the screen and attach drag handles to. */
export type LandmarkId =
  | 'crown'
  | 'head.center'
  | 'head.L'
  | 'head.R'
  | 'jaw.L'
  | 'jaw.R'
  | 'eye.L'
  | 'eye.R'
  | 'nose.tip'
  | 'neck'
  | 'shoulder.L'
  | 'shoulder.R'
  | 'chest.front'
  | 'waist.L'
  | 'waist.R'
  | 'hip.L'
  | 'hip.R'
  | 'belly.front'
  | 'bicep.L'
  | 'bicep.R'
  | 'forearm.L'
  | 'forearm.R'
  | 'thigh.L'
  | 'thigh.R'
  | 'knee.L'
  | 'knee.R'
  | 'wrist.L'
  | 'wrist.R'
  | 'hand.L'
  | 'hand.R'
  | 'calf.L'
  | 'calf.R'
  | 'ankle.L'
  | 'ankle.R'
  | 'heel.L'
  | 'heel.R'
  | 'toe.L'
  | 'toe.R';

export type ArchetypeId =
  | 'neutral'
  | 'heroic-warrior'
  | 'stout-innkeeper'
  | 'soldier'
  | 'heroic-dancer'
  | 'heroic-fae'
  | 'agile-rogue';

export interface HumanParams {
  'frame.basis': BodyBasisId;
  'frame.height': number;
  'frame.headSize': number;
  'frame.legLength': number;
  'frame.torsoLength': number;
  'frame.armLength': number;
  'frame.neckLength': number;
  'frame.upperTorsoLength': number;
  'frame.lowerTorsoLength': number;
  'frame.pelvisHeight': number;
  'frame.upperArmLength': number;
  'frame.forearmLength': number;
  'frame.thighLength': number;
  'frame.shinLength': number;

  'body.archetype': ArchetypeId;
  'body.gender': number;
  'body.age': number;
  'body.proportions': number;
  'body.muscle': number;
  'body.heroicMuscle': number;
  'body.hourglass': number;
  'body.fat': number;
  'body.shoulderWidth': number;
  'body.chestWidth': number;
  'body.chestDepth': number;
  'body.chestShape': number;
  'body.nippleProjection': number;
  'body.bustLift': number;
  'body.bustSpacing': number;
  'body.bustPoint': number;
  'body.bustVertical': number;
  'body.bustRootBlend': number;
  'body.waistWidth': number;
  'body.hipWidth': number;
  'body.hipDepth': number;
  'body.belly': number;
  'body.glutes': number;
  'body.armGirth': number;
  'body.legGirth': number;
  'body.neckGirth': number;
  'body.shoulderSlope': number;
  'body.waistHeight': number;
  'body.neckWidth': number;
  'body.neckDepth': number;
  'body.nape': number;
  'body.wristGirth': number;
  'body.thighGirth': number;
  'body.kneeGirth': number;
  'body.calfGirth': number;
  'body.ankleGirth': number;
  'body.legValgus': number;
  'body.armFat': number;
  'body.legFat': number;
  'body.pectorals': number;
  'body.lats': number;
  'body.deltoids': number;
  'body.upperArmMuscle': number;
  'body.forearmMuscle': number;
  'body.thighMuscle': number;
  'body.calfMuscle': number;
  'body.stomachTone': number;
  'body.handSize': number;
  'body.fingerLength': number;
  'body.fingerGirth': number;
  'body.handClaws': number;
  'body.hunch': number;
  'body.bruteBulk': number;
  'body.emaciated': number;
  'body.footSize': number;
  'body.footWidth': number;
  'body.footLength': number;

  'head.width': number;
  'head.height': number;
  'head.depth': number;
  'head.jawWidth': number;
  'head.chin': number;
  'head.cheekbones': number;
  'head.brow': number;
  'head.noseWidth': number;
  'head.noseLength': number;
  'head.noseTip': number;
  'head.eyeSize': number;
  'head.eyeSpacing': number;
  'head.eyeTilt': number;
  'head.mouthWidth': number;
  'head.lipThickness': number;
  'head.earSize': number;
  'head.earPointed': number;
  'head.backDepth': number;
  'head.fullness': number;
  'head.maturity': number;
  'head.doubleChin': number;
  'head.shapeRound': number;
  'head.shapeOval': number;
  'head.shapeSquare': number;
  'head.shapeRectangular': number;
  'head.shapeTriangular': number;
  'head.shapeInvertedTriangular': number;
  'head.shapeDiamond': number;
  'head.underbite': number;
  'head.tusks': number;

  'fantasy.tuskStyle': TuskStyle;
  'fantasy.horns': HornStyle;
  'fantasy.hornSize': number;
  'fantasy.hornColor': string;
  'fantasy.wings': WingStyle;
  'fantasy.wingSpan': number;
  'fantasy.wingFold': number;
  'fantasy.wingColor': string;
  'fantasy.tail': TailStyle;
  'fantasy.tailLength': number;
  'fantasy.tailThickness': number;
  'fantasy.tailColor': string;
  'fantasy.lowerBody': LowerBodyStyle;
  'fantasy.lowerBodyLength': number;
  'fantasy.lowerBodyColor': string;
  'fantasy.lowerBodyAccent': string;
  'fantasy.skinMatch': FantasyToneMode;

  'style.skinTone': string;
  'style.hairColor': string;
  'style.eyeColor': string;
  'style.scleraColor': string;
  'style.eyeEmissive': number;
  'style.hairStyle': HairStyle;
  'style.hairPart': HairPart;
  'style.hairFall': HairFall;
  'style.hairBangs': HairBangs;
  'style.hairLength': number;
  'style.hairVolume': number;
  'style.hairWave': number;
  'style.hairRecede': number;
  'style.facialHair': FacialHair;

  'outfit.top': TopStyle;
  'outfit.topColor': string;
  'outfit.belt': BeltStyle;
  'outfit.cloak': CloakStyle;
  'outfit.cloakColor': string;
  'outfit.lapels': LapelStyle;
  'outfit.facing': FacingStyle;
  'outfit.cuffs': CuffStyle;
  'outfit.pockets': PocketStyle;
  'outfit.buttons': ButtonStyle;
  'outfit.breast': BreastStyle;
  /** Millimetres. */
  'outfit.outerThickness': number;
  /** Millimetres. */
  'outfit.clothThickness': number;
  'outfit.waistcoat': WaistcoatStyle;
  'outfit.waistcoatColor': string;
  'outfit.waistcoatLapels': Exclude<LapelStyle, 'soft'>;
  'outfit.waistcoatButtons': ButtonStyle;
  'outfit.armor': ArmorStyle;
  'outfit.armorColor': string;
  'outfit.bracers': GuardStyle;
  'outfit.shoulderGuards': GuardStyle;
  'outfit.kneeGuards': GuardStyle;
  'outfit.shinGuards': GuardStyle;
  /** Millimetres. */
  'outfit.guardThickness': number;
  'outfit.guardStiffness': number;
  'outfit.guardFinish': GuardFinish;
  'outfit.guardColor': string;
  'outfit.bottom': BottomStyle;
  'outfit.bottomColor': string;
  'outfit.shoes': ShoeStyle;
  'outfit.bootHeight': number;
  'outfit.bootCuffHeight': number;
  'outfit.bootFlare': number;
  'outfit.toeShape': ToeShape;
  'outfit.toeCap': ToeCap;
  'outfit.heelHeight': number;
  'outfit.bootCuff': 'none' | 'turned';
  'outfit.trouserLegs': TrouserLegs;
  'outfit.shoeColor': string;
  'outfit.soleColor': string;
  'outfit.laceColor': string;
  'outfit.accentColor': string;
  'outfit.hat': HatStyle;
  'outfit.hatCrown': number;
  'outfit.hatBrim': number;
  'outfit.hatColor': string;
  'outfit.hatBandColor': string;
  'outfit.fit': number;
  'outfit.fullness': number;
  'outfit.hemLength': number;
  'outfit.sleeveLength': number;
  'outfit.neckline': NecklineStyle;
  'outfit.neckDepth': number;
  'outfit.neckWidth': number;
  'outfit.hemFlare': number;
}

export type ParamId = keyof HumanParams;
export type ParamValue = HumanParams[ParamId];

export interface ParamGroup {
  id: ParamGroupId;
  label: string;
  /** One line shown in the inspector header. */
  hint: string;
  color: string;
}

export const PARAM_GROUPS: readonly ParamGroup[] = [
  { id: 'frame', label: 'Frame', hint: 'Overall scale and limb-to-torso ratios.', color: '#e0b374' },
  { id: 'body', label: 'Body', hint: 'Mass, muscle and silhouette.', color: '#d9896a' },
  { id: 'head', label: 'Head & Face', hint: 'Skull, jaw and feature placement.', color: '#b49bdc' },
  { id: 'style', label: 'Skin & Hair', hint: 'Surface color and hair silhouette.', color: '#79c8b4' },
  { id: 'outfit', label: 'Outfit', hint: 'Garment cut, color and footwear.', color: '#7fa8d9' },
] as const;

export interface HandleSpec {
  landmark: LandmarkId;
  /** World axis the pointer delta is projected onto. */
  axis: 'x' | 'y' | 'z';
  /** Parameter units per world unit dragged. */
  gain: number;
}

interface ParamBase {
  id: ParamId;
  label: string;
  group: ParamGroupId;
  section: string;
  description: string;
  affects: string;
  handle?: HandleSpec;
  /** Advanced controls are collapsed behind a disclosure in the studio. */
  advanced?: boolean;
}

export interface RangeParam extends ParamBase {
  kind: 'range';
  default: number;
  min: number;
  max: number;
  step: number;
  unit?: string;
  display?: 'number' | 'percent' | 'meters' | 'degrees';
}

export interface ColorParam extends ParamBase {
  kind: 'color';
  default: string;
  swatches: readonly string[];
}

export interface EnumParam extends ParamBase {
  kind: 'enum';
  default: string;
  options: readonly { value: string; label: string }[];
}

export type ParamDef = RangeParam | ColorParam | EnumParam;

const guard = (id: 'outfit.bracers' | 'outfit.shoulderGuards' | 'outfit.kneeGuards' | 'outfit.shinGuards', label: string, description: string, affects: string): ParamDef => ({
  kind: 'enum', id, label, group: 'outfit', section: 'Guards', default: 'none', description, affects,
  options: [
    { value: 'none', label: 'None' },
    { value: 'smooth', label: 'Smooth' },
    { value: 'plated', label: 'Plated' },
  ],
});

const n = (
  id: ParamId,
  label: string,
  group: ParamGroupId,
  section: string,
  def: number,
  min: number,
  max: number,
  step: number,
  description: string,
  affects: string,
  extra: Partial<RangeParam> = {},
): RangeParam => ({
  id, label, group, section, kind: 'range', default: def, min, max, step, description, affects, ...extra,
});

export const PARAMS: readonly ParamDef[] = [
  {
    kind: 'enum', id: 'frame.basis', label: 'Anatomical basis', group: 'frame', section: 'Stature',
    default: 'mpfb', options: [
      { value: 'gnm', label: 'GNM Body v4' },
      { value: 'mpfb', label: 'MPFB Morph Kernel' },
      { value: 'hm08', label: 'Measured HM08 (legacy)' },
      { value: 'procedural', label: 'Original blockout (legacy)' },
    ],
    description: 'New figures use GNM when installed. Saved figures keep their original mesh basis.',
    affects: 'Topology, canonical UVs, morph stack, and skeleton fitting.',
  },
  // ── Frame ──────────────────────────────────────────────────────────────────
  n('frame.height', 'Height', 'frame', 'Stature', 1.78, 0.95, 2.60, 0.005,
    'Floor-to-crown height of the finished figure, in metres (0.95 m goblins/imps up to 2.60 m towering trolls/daemons).',
    'Every landmark, bone and garment. The model is rebuilt in proportion, not scaled.',
    {
      unit: 'm', display: 'meters',
      handle: { landmark: 'crown', axis: 'y', gain: 1 },
    }),
  n('frame.headSize', 'Head size', 'frame', 'Proportions', 1, 0.86, 1.14, 0.005,
    'Head-to-body ratio. Larger values read younger or more stylized.',
    'Skull, face, hair, eyes and the head-to-shoulder relationship.',
    { display: 'percent' }),
  n('frame.legLength', 'Leg length', 'frame', 'Proportions', 1, 0.88, 1.12, 0.005,
    'Inseam as a share of total height.',
    'Hip, knee and ankle height; torso compression follows automatically.',
    {
      display: 'percent',
      handle: { landmark: 'knee.L', axis: 'y', gain: 0.7 },
    }),
  n('frame.torsoLength', 'Torso length', 'frame', 'Proportions', 1, 0.9, 1.1, 0.005,
    'Raises or lowers the shoulder line relative to the hips.',
    'Chest, waist, shoulder and arm-root height.',
    { display: 'percent' }),
  n('frame.armLength', 'Arm length', 'frame', 'Proportions', 1, 0.88, 1.12, 0.005,
    'Upper arm and forearm length together.',
    'Elbow, wrist and finger root placement.',
    { display: 'percent' }),
  n('frame.neckLength', 'Neck length', 'frame', 'Proportions', 1, 0.85, 1.15, 0.005,
    'Length of the neck between the collar and the skull.',
    'Head height above the shoulders, collar opening and hair drop.',
    { display: 'percent' }),
  n('frame.upperTorsoLength', 'Upper torso length', 'frame', 'Proportions', 1, 0.9, 1.1, 0.005,
    'Nape-to-waist distance: the ribcage part of the torso.',
    'Shoulder and bust height above the waist; arms and head ride with it.',
    { display: 'percent' }),
  n('frame.lowerTorsoLength', 'Lower torso length', 'frame', 'Proportions', 1, 0.9, 1.1, 0.005,
    'Waist-to-hip distance: the belly and pelvis part of the torso.',
    'Waist height above the hips and the rise of trousers.',
    { display: 'percent' }),
  n('frame.pelvisHeight', 'Pelvis height', 'frame', 'Proportions', 1, 0.9, 1.1, 0.005,
    'Vertical size of the pelvis block.',
    'Hip crest and crotch height, and the leg roots.',
    { display: 'percent' }),
  n('frame.upperArmLength', 'Upper arm length', 'frame', 'Proportions', 1, 0.88, 1.12, 0.005,
    'Shoulder-to-elbow length, on top of Arm length.',
    'Elbow placement; the forearm and hand ride with it.',
    { display: 'percent' }),
  n('frame.forearmLength', 'Forearm length', 'frame', 'Proportions', 1, 0.88, 1.12, 0.005,
    'Elbow-to-wrist length, on top of Arm length.',
    'Wrist placement; the hand rides with it.',
    { display: 'percent' }),
  n('frame.thighLength', 'Thigh length', 'frame', 'Proportions', 1, 0.88, 1.12, 0.005,
    'Hip-to-knee length, on top of Leg length.',
    'Knee height; the shin and foot ride with it.',
    { display: 'percent' }),
  n('frame.shinLength', 'Shin length', 'frame', 'Proportions', 1, 0.88, 1.12, 0.005,
    'Knee-to-ankle length, on top of Leg length.',
    'Ankle height; the foot rides with it.',
    { display: 'percent' }),

  // ── Body ───────────────────────────────────────────────────────────────────
  {
    kind: 'enum', id: 'body.archetype', label: 'Archetype', group: 'body', section: 'Shape',
    default: 'neutral', options: [
      { value: 'neutral', label: 'Neutral' },
      { value: 'heroic-warrior', label: 'Heroic warrior' },
      { value: 'stout-innkeeper', label: 'Stout innkeeper' },
      { value: 'soldier', label: 'Soldier' },
      { value: 'heroic-dancer', label: 'Heroic dancer' },
      { value: 'heroic-fae', label: 'Heroic fae' },
      { value: 'agile-rogue', label: 'Agile rogue' },
    ],
    description: 'Optional shared-topology archetype delta calibrated from examples/bodies/ (MPFB kernel).',
    affects: 'Extreme heroic and RPG body diversity while keeping canonical UVs and the 123-bone rig.',
  },
  n('body.gender', 'Gender expression', 'body', 'Shape', 0.5, 0, 1, 0.01,
    'Convex MakeHuman macro blend from feminine (0%) to masculine (100%).',
    'Bone structure, torso taper, pelvis, shoulders, facial planes and voice of macro targets.',
    { display: 'percent' }),
  n('body.age', 'Age', 'body', 'Shape', 0.5, 0.19, 1, 0.01,
    'Convex MakeHuman macro age from youth (~10y at 19%) through adult (50%) to elder (100%).',
    'Proportions, posture, soft tissue and facial maturity.',
    { display: 'percent' }),
  n('body.proportions', 'Ideal proportions', 'body', 'Shape', 0.5, 0, 1, 0.01,
    'MakeHuman macro proportions: compact/uncommon (0%), average (50%), or heroic 8-head ideal (100%).',
    'Head-to-body ratio, limb elegance and torso balance.',
    { display: 'percent' }),
  n('body.muscle', 'Muscle', 'body', 'Shape', 0.42, 0, 1, 0.01,
    'Global muscle volume. Shapes the shoulders, arms, chest, glutes and calves.',
    'Deltoid caps, bicep and forearm swells, pectorals, lats, glutes and calves.',
    {
      display: 'percent',
      handle: { landmark: 'bicep.L', axis: 'x', gain: 1.35 },
    }),
  n('body.heroicMuscle', 'Heroic musculature', 'body', 'Shape', 0, 0, 1, 0.01,
    'Builds a V-taper with rounded shoulders, upper arms and a fuller upper chest.',
    'Clavicle span, deltoids, biceps, triceps, pectorals, lats and thigh volume.',
    { display: 'percent' }),
  n('body.hourglass', 'Hourglass', 'body', 'Shape', 0, 0, 1, 0.01,
    'Shapes a narrower waist between a fuller bust and wider hips.',
    'Paired bust contours, waist, pelvis, glutes and upper thighs.',
    { display: 'percent' }),
  n('body.chestShape', 'Bust volume', 'body', 'Shape', NEUTRAL_BUST_VOLUME, 0, 1, 0.01,
    'Adjusts breast fullness from a shallow chest through to a pronounced heroic profile.',
    'Paired breast volume, upper slope, lower curve and fitted clothing.',
    { display: 'percent' }),
  n('body.nippleProjection', 'Nipple projection', 'body', 'Shape', 0.5, 0, 1, 0.01,
    'Controls bust apex smoothness and nipple projection: 0% smooths into a bra-ready dome, 50% is natural anatomy, 100% accentuates projection.',
    'Bust apex geometry, low/medium/high LODs, and draped cloth clearance.',
    { display: 'percent' }),

  n('body.fat', 'Body fat', 'body', 'Shape', 0.3, 0, 1, 0.01,
    'Soft tissue volume layered over the muscle frame.',
    'Waist, belly, hips, upper arms, thighs and face fullness.',
    { display: 'percent' }),

  // ── Bust placement (MPFB kernel) ──────────────────────────────────────────
  n('body.bustLift', 'Bust height', 'body', 'Bust', 0.5, 0, 1, 0.01,
    'Vertical position of the breast mound on the ribcage: 0% sits low, 50% is the macro default, 100% is lifted.',
    'Breast root height, the underbust fold and where a neckline or strap crosses the chest.',
    { display: 'percent' }),
  n('body.bustSpacing', 'Bust spacing', 'body', 'Bust', 0.5, 0, 1, 0.01,
    'Distance between the two breast peaks: 0% closes the cleavage, 50% is the macro default, 100% sets them wide.',
    'Sternum valley, cleavage width and how cloth bridges between the breasts.',
    { display: 'percent' }),
  n('body.bustPoint', 'Bust pointedness', 'body', 'Bust', 0.5, 0, 1, 0.01,
    'Apex shape from a broad round mound (0%) through the macro default (50%) to a narrower, more projected peak (100%).',
    'Breast apex, upper slope and the tension lines a fitted top shows across the chest.',
    { display: 'percent' }),
  n('body.bustVertical', 'Bust volume height', 'body', 'Bust', 0.5, 0, 1, 0.01,
    'Distributes breast volume between the lower and upper pole: 0% fills the lower curve, 50% is the macro default, 100% fills the upper slope.',
    'Upper slope, lower curve and the hem a shirt or tunic forms over the bust.',
    { display: 'percent' }),
  n('body.bustRootBlend', 'Bust root blend', 'body', 'Bust', 0, 0, 1, 0.01,
    'Relaxes the crease where the breast mound meets the ribcage — the upper slope step and the underbust fold — without changing breast volume.',
    'The junction a draped top has to bridge, and how sharply cloth folds under the bust.',
    { display: 'percent' }),
  n('body.shoulderWidth', 'Shoulder width', 'body', 'Torso', 1, 0.82, 1.18, 0.005,
    'Biacromial width — the distance between the two shoulder joints.',
    'Shoulder joints, clavicles, deltoid roots and arm spacing.',
    {
      display: 'percent',
      handle: { landmark: 'shoulder.L', axis: 'x', gain: 1.8 },
    }),
  n('body.chestWidth', 'Chest width', 'body', 'Torso', 1, 0.85, 1.15, 0.005,
    'Ribcage width below the armpits.',
    'Ribcage rings, armpit position and shirt fit.',
    { display: 'percent' }),
  n('body.chestDepth', 'Chest depth', 'body', 'Torso', 1, 0.85, 1.15, 0.005,
    'Front-to-back ribcage depth.',
    'Sternum projection, back arc and side silhouette.',
    {
      display: 'percent',
      handle: { landmark: 'chest.front', axis: 'z', gain: 1.8 },
    }),
  n('body.waistWidth', 'Waist width', 'body', 'Torso', 1, 0.82, 1.18, 0.005,
    'Narrowest point between ribcage and hips.',
    'Waist ring and the shirt/pants transition.',
    {
      display: 'percent',
      handle: { landmark: 'waist.L', axis: 'x', gain: 1.8 },
    }),
  n('body.hipWidth', 'Hip width', 'body', 'Torso', 1, 0.85, 1.15, 0.005,
    'Width across the greater trochanters.',
    'Pelvis rings, leg root spacing, glute mass and trouser fit.',
    {
      display: 'percent',
      handle: { landmark: 'hip.L', axis: 'x', gain: 1.8 },
    }),
  n('body.hipDepth', 'Hip depth', 'body', 'Torso', 1, 0.85, 1.15, 0.005,
    'Front-to-back depth of the pelvis, independent of hip width.',
    'Pelvis front and back, glute projection and the trouser seat.',
    { display: 'percent' }),
  n('body.belly', 'Belly', 'body', 'Torso', 0.2, 0, 1, 0.01,
    'Forward softness below the navel.',
    'Lower-abdomen arc and how the waistband sits.',
    {
      display: 'percent',
      handle: { landmark: 'belly.front', axis: 'z', gain: 1.5 },
    }),
  n('body.glutes', 'Glutes', 'body', 'Torso', 0.45, 0, 1, 0.01,
    'Backward mass at the pelvis.',
    'Rear pelvis rings and trouser seat.',
    { display: 'percent' }),
  n('body.armGirth', 'Arm girth', 'body', 'Limbs', 1, 0.85, 1.15, 0.005,
    'Thickness of the upper arm and forearm.',
    'Deltoid taper, elbow and wrist radius.',
    {
      display: 'percent',
      handle: { landmark: 'forearm.L', axis: 'x', gain: 1.65 },
    }),
  n('body.legGirth', 'Leg girth', 'body', 'Limbs', 1, 0.85, 1.15, 0.005,
    'Thickness of the thigh and calf.',
    'Thigh and calf radii and trouser drape.',
    {
      display: 'percent',
      handle: { landmark: 'thigh.L', axis: 'x', gain: 1.65 },
    }),
  n('body.neckGirth', 'Neck girth', 'body', 'Neck', 1, 0.85, 1.15, 0.005,
    'Neck thickness where it meets the skull.',
    'Neck loft, collar opening and head-to-torso transition.',
    { display: 'percent' }),
  n('body.shoulderSlope', 'Shoulder slope', 'body', 'Torso', 0.5, 0, 1, 0.01,
    'Square shoulders at zero, sloping trapezius at one.',
    'Clavicle line, trapezius ramp and the shirt shoulder seam.',
    { display: 'percent' }),
  n('body.waistHeight', 'Waist height', 'body', 'Torso', 0.5, 0, 1, 0.01,
    'Where the narrowest point sits between ribcage and hips: low at 0%, the base at 50%, high at 100%.',
    'Waist line, hip flare start and where a belt sits.',
    { display: 'percent' }),

  // ── Neck ─────────────────────────────────────────────────────────────────
  n('body.neckWidth', 'Neck width', 'body', 'Neck', 1, 0.85, 1.15, 0.005,
    'Side-to-side width of the neck, independent of its girth.',
    'Front silhouette of the neck and the collar opening.',
    { display: 'percent' }),
  n('body.neckDepth', 'Neck depth', 'body', 'Neck', 1, 0.85, 1.15, 0.005,
    'Front-to-back depth of the neck.',
    'Side silhouette of the neck and throat.',
    { display: 'percent' }),
  n('body.nape', 'Nape', 'body', 'Neck', 0.5, 0, 1, 0.01,
    'Mass at the back of the neck: lean at 0%, the base at 50%, thick at 100%.',
    'Back-of-neck profile where it meets the trapezius.',
    { display: 'percent' }),

  // ── Limb segments ────────────────────────────────────────────────────────
  n('body.wristGirth', 'Wrist girth', 'body', 'Limbs', 1, 0.85, 1.15, 0.005,
    'Thickness at the wrist.',
    'Forearm taper and cuff fit.',
    { display: 'percent' }),
  n('body.thighGirth', 'Thigh girth', 'body', 'Limbs', 1, 0.85, 1.15, 0.005,
    'Thickness of the thigh, on top of Leg girth.',
    'Upper-leg silhouette and trouser seat.',
    { display: 'percent' }),
  n('body.kneeGirth', 'Knee girth', 'body', 'Limbs', 1, 0.85, 1.15, 0.005,
    'Thickness at the knee.',
    'Thigh-to-calf transition.',
    { display: 'percent' }),
  n('body.calfGirth', 'Calf girth', 'body', 'Limbs', 1, 0.85, 1.15, 0.005,
    'Thickness of the calf, on top of Leg girth.',
    'Lower-leg silhouette and boot shaft fit.',
    { display: 'percent' }),
  n('body.ankleGirth', 'Ankle girth', 'body', 'Limbs', 1, 0.85, 1.15, 0.005,
    'Thickness at the ankle.',
    'Calf taper and boot ankle fit.',
    { display: 'percent' }),
  n('body.legValgus', 'Knee alignment', 'body', 'Limbs', 0.5, 0, 1, 0.01,
    'Bow-legged at 0%, the base at 50%, knock-kneed at 100%.',
    'Knee spacing and the line of the legs from the front.',
    { display: 'percent' }),
  n('body.armFat', 'Arm softness', 'body', 'Limbs', 0.5, 0, 1, 0.01,
    'Soft tissue on the upper arm and forearm: lean at 0%, the base at 50%, full at 100%.',
    'Underside of the upper arm and forearm fullness.',
    { display: 'percent' }),
  n('body.legFat', 'Leg softness', 'body', 'Limbs', 0.5, 0, 1, 0.01,
    'Soft tissue on the thigh and lower leg: lean at 0%, the base at 50%, full at 100%.',
    'Inner and outer thigh fullness and the lower-leg line.',
    { display: 'percent' }),

  // ── Muscle by region ─────────────────────────────────────────────────────
  n('body.pectorals', 'Pectorals', 'body', 'Muscle', 0.5, 0, 1, 0.01,
    'Chest muscle mass: flat at 0%, the base at 50%, built at 100%. Adds to Heroic musculature.',
    'Pectoral shelf and upper-chest depth.',
    { display: 'percent' }),
  n('body.lats', 'Lats', 'body', 'Muscle', 0.5, 0, 1, 0.01,
    'Back width under the armpits: narrow at 0%, the base at 50%, flared at 100%. Adds to Heroic musculature.',
    'Latissimus flare and the V of the back.',
    { display: 'percent' }),
  n('body.deltoids', 'Deltoids', 'body', 'Muscle', 0.5, 0, 1, 0.01,
    'Shoulder cap mass: slight at 0%, the base at 50%, rounded at 100%. Adds to Heroic musculature.',
    'Shoulder caps and the outer silhouette at the arm root.',
    { display: 'percent' }),
  n('body.upperArmMuscle', 'Upper arm muscle', 'body', 'Muscle', 0.5, 0, 1, 0.01,
    'Bicep and tricep mass: slight at 0%, the base at 50%, built at 100%. Adds to Heroic musculature.',
    'Upper-arm swell.',
    { display: 'percent' }),
  n('body.forearmMuscle', 'Forearm muscle', 'body', 'Muscle', 0.5, 0, 1, 0.01,
    'Forearm mass: slight at 0%, the base at 50%, built at 100%. Adds to Heroic musculature.',
    'Forearm swell below the elbow.',
    { display: 'percent' }),
  n('body.thighMuscle', 'Thigh muscle', 'body', 'Muscle', 0.5, 0, 1, 0.01,
    'Quadricep and hamstring mass: slight at 0%, the base at 50%, built at 100%. Adds to Heroic musculature.',
    'Thigh swell.',
    { display: 'percent' }),
  n('body.calfMuscle', 'Calf muscle', 'body', 'Muscle', 0.5, 0, 1, 0.01,
    'Calf mass: slight at 0%, the base at 50%, built at 100%.',
    'Calf swell below the knee.',
    { display: 'percent' }),
  n('body.stomachTone', 'Stomach tone', 'body', 'Muscle', 0.5, 0, 1, 0.01,
    'Soft at 0%, the base at 50%, toned at 100%. Adds to Heroic musculature and Hourglass.',
    'Abdomen surface between ribcage and pelvis.',
    { display: 'percent' }),

  // ── Hands & feet ─────────────────────────────────────────────────────────
  n('body.handSize', 'Hand size', 'body', 'Hands & feet', 1, 0.85, 1.15, 0.005,
    'Overall size of the hands, scaled from the wrist.',
    'Palm, fingers and thumb together.',
    { display: 'percent' }),
  n('body.fingerLength', 'Finger length', 'body', 'Hands & feet', 1, 0.85, 1.15, 0.005,
    'Length of the fingers relative to the palm.',
    'Fingers and thumb.',
    { display: 'percent' }),
  n('body.fingerGirth', 'Finger girth', 'body', 'Hands & feet', 1, 0.85, 1.15, 0.005,
    'Thickness of the fingers.',
    'Fingers and thumb.',
    { display: 'percent' }),
  n('body.handClaws', 'Hand claws', 'body', 'Hands & feet', 0, 0, 1, 0.01,
    'Tapers and extends the distal fingertips into hooked predatory claws/talons while preserving finger bones and weapon grips.',
    'All ten fingertips and distal phalanges.',
    { display: 'percent' }),
  n('body.hunch', 'Hunch', 'body', 'Fantasy', 0, 0, 1, 0.01,
    'Forward thoracic hunch, rolled shoulders, and forward-thrust head posture for orcs, trolls, goblins, and undead.',
    'Upper back, trapezius, shoulders, neck, head, and arms.',
    { display: 'percent' }),
  n('body.bruteBulk', 'Brute bulk', 'body', 'Fantasy', 0, 0, 1, 0.01,
    'Non-human monstrous bulk beyond athletic muscle: hulking traps, barrel ribcage, heavy gorilla forearms, and pillar legs.',
    'Upper back, ribcage, shoulders, arms, hands, legs, and lower jaw.',
    { display: 'percent' }),
  n('body.emaciated', 'Emaciated', 'body', 'Fantasy', 0, 0, 1, 0.01,
    'Gaunt skeletal frame with narrowed torso, thinned limbs, and hollowed undead cheeks and temples.',
    'Ribcage, abdomen, limbs, neck, cheeks, and temples.',
    { display: 'percent' }),
  {
    kind: 'enum', id: 'fantasy.wings', label: 'Wings', group: 'body', section: 'Fantasy',
    default: 'none',
    description: 'Procedural articulated wings anchored to the scapular upper back with unified wing skeleton bones.',
    affects: 'Bilateral upper-back wings and optional wing bones (wing_root, wing_01..03_l/r).',
    options: [
      { value: 'none', label: 'None' },
      { value: 'bat', label: 'Bat / Dragon' },
      { value: 'feathered', label: 'Feathered' },
      { value: 'fairy', label: 'Fairy / Gossamer' },
      { value: 'bone', label: 'Skeletal / Bone' },
    ],
  },
  n('fantasy.wingSpan', 'Wing span', 'body', 'Fantasy', 1, 0.5, 1.6, 0.02,
    'Overall span scale of procedural wings relative to shoulder breadth.',
    'Wing bone lengths, spars, membranes, and flight feathers.',
    { display: 'percent' }),
  n('fantasy.wingFold', 'Wing fold', 'body', 'Fantasy', 0.15, 0, 1, 0.02,
    'Folds the anatomical shoulder, elbow, and wrist wing joints from full spread (0%) to tucked behind the back (100%).',
    'Wing joint posture, membrane slack, and feather fan.',
    { display: 'percent' }),
  {
    kind: 'enum', id: 'fantasy.tail', label: 'Tail', group: 'body', section: 'Fantasy',
    default: 'none',
    description: 'Procedural gravity-settled tail anchored to the sacral lower back with a 5-bone caudal chain (tail_01..05).',
    affects: 'Sacral tail geometry and optional caudal skeleton bones.',
    options: [
      { value: 'none', label: 'None' },
      { value: 'demon', label: 'Demon / Spade' },
      { value: 'reptile', label: 'Reptile / Dragon' },
      { value: 'feline', label: 'Feline' },
      { value: 'tufted', label: 'Tufted' },
    ],
  },
  n('fantasy.tailLength', 'Tail length', 'body', 'Fantasy', 1, 0.5, 1.5, 0.02,
    'Arc length of the gravity-settled caudal spine.',
    'Tail bone chain and shaft length.',
    { display: 'percent' }),
  n('fantasy.tailThickness', 'Tail thickness', 'body', 'Fantasy', 1, 0.6, 1.5, 0.02,
    'Cross-sectional girth of the tail shaft and sacral root collar.',
    'Tail shaft radius and taper.',
    { display: 'percent' }),
  {
    kind: 'enum', id: 'fantasy.lowerBody', label: 'Lower body', group: 'body', section: 'Fantasy',
    default: 'biped',
    description: 'Replaces human legs below the waist with a procedural serpentine coil (naga/lamia) or arachnid cephalothorax, abdomen, and eight IK-rigged legs (drider).',
    affects: 'Hides lower-limb skin/garments, measures waist collar, and appends unified lower-body locomotion bones.',
    options: [
      { value: 'biped', label: 'Human (Biped)' },
      { value: 'serpent', label: 'Serpent / Naga' },
      { value: 'arachnid', label: 'Arachnid / Drider' },
    ],
  },
  n('fantasy.lowerBodyLength', 'Lower body scale', 'body', 'Fantasy', 1, 0.6, 1.5, 0.02,
    'Overall length of the serpent coil or stance span and abdomen scale of the arachnid lower body.',
    'Serpent tail chain length or spider leg reach and opisthosoma proportions.',
    { display: 'percent' }),
  {
    kind: 'color', id: 'fantasy.lowerBodyColor', label: 'Lower body color', group: 'body', section: 'Fantasy',
    default: '#3e5c45',
    description: 'Primary dorsal scale or chitin carapace color for non-bipedal lower bodies.',
    affects: 'Serpent dorsal body or arachnid prosoma, abdomen, and legs.',
    swatches: ['#3e5c45', '#2a2630', '#5e2b2b', '#2e4756', '#6b533b', '#4d3a59', '#7d6b4c'],
  },
  {
    kind: 'color', id: 'fantasy.lowerBodyAccent', label: 'Lower body accent', group: 'body', section: 'Fantasy',
    default: '#a8ba96',
    description: 'Ventral belly scutes on serpent bodies, or dorsal markings and joint bands on arachnid bodies.',
    affects: 'Ventral scales, waist collar trim, and carapace chevron markings.',
    swatches: ['#a8ba96', '#9e2a2b', '#c4a678', '#52495e', '#d6c7a1', '#3b8278', '#8a5a3a'],
  },
  {
    kind: 'enum', id: 'fantasy.skinMatch', label: 'Appendage tone', group: 'body', section: 'Fantasy',
    default: 'skin',
    description: 'Automatically inherit style.skinTone on fleshy wings and tails, or use explicit custom wing/tail colors.',
    affects: 'Bat/dragon wing arms & membrane and demon/reptile/feline/tufted tail tint.',
    options: [
      { value: 'skin', label: 'Match skin tone' },
      { value: 'custom', label: 'Custom colors' },
    ],
  },
  {
    kind: 'color', id: 'fantasy.wingColor', label: 'Wing color', group: 'body', section: 'Fantasy',
    default: '#5d332d',
    description: 'Custom wing color (used directly for fairy/feathered tinting and when Appendage tone is Custom).',
    affects: 'Procedural wing spars, feathers, and membranes.',
    swatches: ['#ece7dc', '#262328', '#5d332d', '#8c2e26', '#4a5d48', '#607898', '#8ad6d4', '#cbb894'],
  },
  {
    kind: 'color', id: 'fantasy.tailColor', label: 'Tail color', group: 'body', section: 'Fantasy',
    default: '#7d3932',
    description: 'Custom tail color when Appendage tone is set to Custom.',
    affects: 'Procedural tail shaft and spade/ridge surface.',
    swatches: ['#7d3932', '#4c5e44', '#564e5c', '#3c3634', '#8e6c4e', '#c58e67', '#2b3648'],
  },
  n('body.footSize', 'Foot size', 'body', 'Hands & feet', 1, 0.85, 1.15, 0.005,
    'Overall size of the feet.',
    'Heel, arch and toes together, and shoe fit.',
    { display: 'percent' }),
  n('body.footWidth', 'Foot width', 'body', 'Hands & feet', 1, 0.85, 1.15, 0.005,
    'Width across the ball of the foot.',
    'Forefoot and toe box.',
    { display: 'percent' }),
  n('body.footLength', 'Foot length', 'body', 'Hands & feet', 1, 0.85, 1.15, 0.005,
    'Heel-to-toe length.',
    'Sole length and shoe fit.',
    { display: 'percent' }),

  // ── Head ───────────────────────────────────────────────────────────────────
  n('head.width', 'Head width', 'head', 'Skull', 1, 0.9, 1.1, 0.005,
    'Bitemporal width of the skull.',
    'Cranium, temples, eye spacing and hair cap.',
    {
      display: 'percent',
      handle: { landmark: 'head.L', axis: 'x', gain: 1.5 },
    }),
  n('head.height', 'Head height', 'head', 'Skull', 1, 0.92, 1.08, 0.005,
    'Crown-to-chin height.',
    'Every facial landmark, ear position and hairline.',
    { display: 'percent' }),
  n('head.depth', 'Head depth', 'head', 'Skull', 1, 0.9, 1.1, 0.005,
    'Occiput-to-face-plane depth.',
    'Cranium, brow, jaw angle and profile.',
    { display: 'percent' }),
  n('head.jawWidth', 'Jaw width', 'head', 'Skull', 1, 0.85, 1.15, 0.005,
    'Width of the mandible at the gonial angle.',
    'Jawline, chin transition and lower-face silhouette.',
    {
      display: 'percent',
      handle: { landmark: 'jaw.L', axis: 'x', gain: 1.8 },
    }),
  n('head.chin', 'Chin projection', 'head', 'Skull', 1, 0.8, 1.2, 0.005,
    'Forward projection and height of the chin.',
    'Lower face profile, lip support and beard coverage.',
    { display: 'percent' }),
  n('head.cheekbones', 'Cheekbones', 'head', 'Skull', 0.45, 0, 1, 0.01,
    'Zygomatic width and definition.',
    'Cheek highlight, eye support and midface width.',
    { display: 'percent' }),
  n('head.brow', 'Brow ridge', 'head', 'Features', 0.4, 0, 1, 0.01,
    'Forward projection of the brow ridge.',
    'Forehead profile, eye shadow and brow strip.',
    { display: 'percent' }),
  n('head.noseWidth', 'Nose width', 'head', 'Features', 1, 0.8, 1.2, 0.005,
    'Width across the nostril wings.',
    'Nose base, tip and nostril placement.',
    { display: 'percent' }),
  n('head.noseLength', 'Nose length', 'head', 'Features', 1, 0.85, 1.15, 0.005,
    'Bridge length from brow to tip.',
    'Nose profile and the vertical position of the tip.',
    {
      display: 'percent',
      handle: { landmark: 'nose.tip', axis: 'y', gain: 2.4 },
    }),
  n('head.noseTip', 'Nose tip', 'head', 'Features', 0.5, 0, 1, 0.01,
    'Tip projection and roundness.',
    'Bridge slope, tip volume and nostril opening.',
    { display: 'percent' }),
  n('head.eyeSize', 'Eye size', 'head', 'Features', 1, 0.85, 1.15, 0.005,
    'Scale of the eyeball and iris.',
    'Eye opening, lid coverage and the overall expression.',
    { display: 'percent' }),
  n('head.eyeSpacing', 'Eye spacing', 'head', 'Features', 1, 0.9, 1.1, 0.005,
    'Distance between the pupils.',
    'Eye placement, inner brow gap and nose bridge width.',
    {
      display: 'percent',
      handle: { landmark: 'eye.L', axis: 'x', gain: 2.2 },
    }),
  n('head.eyeTilt', 'Eye tilt', 'head', 'Features', 0, -10, 10, 0.5,
    'Outer-corner elevation, in degrees.',
    'Eyelid arc, brow angle and expression.',
    { unit: '°', display: 'degrees' }),
  n('head.mouthWidth', 'Mouth width', 'head', 'Features', 1, 0.85, 1.15, 0.005,
    'Corner-to-corner width of the mouth.',
    'Lip curves, philtrum width and smile read.',
    { display: 'percent' }),
  n('head.lipThickness', 'Lip thickness', 'head', 'Features', 1, 0.7, 1.3, 0.005,
    'Combined volume of the upper and lower lips.',
    'Lip loft and mouth shadow.',
    { display: 'percent' }),
  n('head.earSize', 'Ear size', 'head', 'Features', 1, 0.8, 1.2, 0.005,
    'Scales the ear around its attachment to the scalp.',
    'Outer rim, inner folds, bowl and earlobe.',
    { display: 'percent' }),
  n('head.earPointed', 'Pointed ears', 'head', 'Features', 0, 0, 1, 0.01,
    'Elven / fae pointed ear tips (MPFB kernel).',
    'Upper ear helix taper into a fantasy point.',
    { display: 'percent' }),
  n('head.backDepth', 'Back of head', 'head', 'Skull', 1, 0.9, 1.1, 0.005,
    'Depth of the skull behind the ears.',
    'Occiput profile and how hair sits at the back.',
    { display: 'percent' }),
  n('head.fullness', 'Face fullness', 'head', 'Skull', 0.5, 0, 1, 0.01,
    'Soft tissue on the face: gaunt at 0%, the base at 50%, full at 100%.',
    'Cheeks, jowls and under-jaw.',
    { display: 'percent' }),
  n('head.maturity', 'Face maturity', 'head', 'Skull', 0.5, 0, 1, 0.01,
    'Facial proportions from younger (0%) through the base (50%) to older (100%), independent of body age.',
    'Relative size of the cranium, jaw and features.',
    { display: 'percent' }),
  n('head.doubleChin', 'Under-chin', 'head', 'Skull', 0.5, 0, 1, 0.01,
    'Fullness under the jaw: taut at 0%, the base at 50%, a double chin at 100%.',
    'Throat line from chin to neck.',
    { display: 'percent' }),

  // ── Head shape ───────────────────────────────────────────────────────────
  n('head.shapeRound', 'Round', 'head', 'Head shape', 0, 0, 1, 0.01,
    'Blends the head outline toward a round face.',
    'Skull width, cheeks and jaw outline.',
    { display: 'percent' }),
  n('head.shapeOval', 'Oval', 'head', 'Head shape', 0, 0, 1, 0.01,
    'Blends the head outline toward an oval face.',
    'Skull height, cheeks and jaw outline.',
    { display: 'percent' }),
  n('head.shapeSquare', 'Square', 'head', 'Head shape', 0, 0, 1, 0.01,
    'Blends the head outline toward a square face.',
    'Jaw corners and temples.',
    { display: 'percent' }),
  n('head.shapeRectangular', 'Rectangular', 'head', 'Head shape', 0, 0, 1, 0.01,
    'Blends the head outline toward a long rectangular face.',
    'Jaw corners, temples and face length.',
    { display: 'percent' }),
  n('head.shapeTriangular', 'Triangular', 'head', 'Head shape', 0, 0, 1, 0.01,
    'Blends the head outline toward a wide jaw under a narrow forehead.',
    'Jaw width against forehead width.',
    { display: 'percent' }),
  n('head.shapeInvertedTriangular', 'Inverted triangular', 'head', 'Head shape', 0, 0, 1, 0.01,
    'Blends the head outline toward a wide forehead over a narrow jaw.',
    'Forehead width against jaw width.',
    { display: 'percent' }),
  n('head.shapeDiamond', 'Diamond', 'head', 'Head shape', 0, 0, 1, 0.01,
    'Blends the head outline toward wide cheekbones with a narrow forehead and jaw.',
    'Cheekbone width against forehead and jaw.',
    { display: 'percent' }),
  n('head.underbite', 'Underbite & brow', 'head', 'Fantasy', 0, 0, 1, 0.01,
    'Prognathic forward lower jaw thrust, square mandible, and heavy overhanging brow ridge for orcs, trolls, and daemons.',
    'Lower jaw, chin, supraorbital brow ridge, and nose bridge.',
    { display: 'percent' }),
  n('head.tusks', 'Tusks & fangs', 'head', 'Fantasy', 0, 0, 1, 0.01,
    'Procedural curved ivory canine tusks or fangs anchored to the lip corners and tracked with jaw speech/expressions.',
    'Bilateral ivory tusks or upper fangs.',
    { display: 'percent' }),
  {
    kind: 'enum', id: 'fantasy.tuskStyle', label: 'Tusk style', group: 'head', section: 'Fantasy',
    default: 'orc-lower',
    description: 'Silhouette and jaw mounting of procedural tusks/fangs.',
    affects: 'Lower-jaw tusks (orc/boar) or upper-jaw fangs (vampire/sabre).',
    options: [
      { value: 'orc-lower', label: 'Orc lower tusks' },
      { value: 'boar-curved', label: 'Boar curved tusks' },
      { value: 'upper-fangs', label: 'Upper fangs' },
      { value: 'sabre', label: 'Sabre fangs' },
    ],
  },
  {
    kind: 'enum', id: 'fantasy.horns', label: 'Horns & antlers', group: 'head', section: 'Fantasy',
    default: 'none',
    description: 'Procedural keratin horns or branched antlers rooted directly on the measured skull surface.',
    affects: 'Bilateral cranial horns/antlers and scalp-hair parting around horn bases.',
    options: [
      { value: 'none', label: 'None' },
      { value: 'devil', label: 'Devil / Curved' },
      { value: 'oni', label: 'Oni / Brow' },
      { value: 'ram', label: 'Ram / Spiral' },
      { value: 'swept', label: 'Swept / Tiefling' },
      { value: 'antlers', label: 'Stag antlers' },
    ],
  },
  n('fantasy.hornSize', 'Horn size', 'head', 'Fantasy', 1, 0.5, 1.6, 0.02,
    'Overall length and thickness scale of procedural horns or antlers.',
    'Horn/antler reach and root diameter.',
    { display: 'percent' }),
  {
    kind: 'color', id: 'fantasy.hornColor', label: 'Horn color', group: 'head', section: 'Fantasy',
    default: '#3a312c',
    description: 'Base keratin or bone albedo for procedural horns and antlers.',
    affects: 'Procedural horns, antlers, and reptile tail ridge accents.',
    swatches: ['#2a2422', '#3a312c', '#634d3d', '#9f8769', '#cbbca2', '#7a2c26', '#4c525e'],
  },

  // ── Skin & hair ────────────────────────────────────────────────────────────
  {
    kind: 'color', id: 'style.skinTone', label: 'Skin tone', group: 'style', section: 'Skin',
    default: '#c58e67',
    description: 'Base albedo for skin. Lips, shadow tint and stubble are mixed from it.',
    affects: 'Skin material, lips, nails, eyelid edges and facial-hair tint.',
    swatches: ['#f1c9a5', '#e2b08a', '#c58e67', '#a96b47', '#82502f', '#5f3a25', '#3f2a1e'],
  },
  {
    kind: 'color', id: 'style.hairColor', label: 'Hair color', group: 'style', section: 'Hair',
    default: '#3a2a22',
    description: 'Hair and brow base color.',
    affects: 'Hair geometry, brows and facial-hair tint.',
    swatches: ['#1c1713', '#3a2a22', '#6c4a2e', '#a8773d', '#c9a86a', '#8b8c8f', '#d9d3c6', '#7d2f2b'],
  },
  {
    kind: 'color', id: 'style.eyeColor', label: 'Eye color', group: 'style', section: 'Skin',
    default: '#6a4b34',
    description: 'Iris albedo (and glow color when Eye emissive > 0).',
    affects: 'Iris discs only.',
    swatches: ['#4d3626', '#6a4b34', '#94712f', '#5b7b62', '#47708d', '#e8a224', '#d93228', '#52e3f0'],
  },
  {
    kind: 'color', id: 'style.scleraColor', label: 'Sclera color', group: 'style', section: 'Skin',
    default: '#f0eae1',
    description: 'Eyeball sclera color (off-white for humans; dark/black, crimson, sulfur, or spectral for daemons, gargoyles, and undead).',
    affects: 'Eyeball sclera spheres.',
    swatches: ['#f0eae1', '#e4d8b8', '#18161a', '#2e2632', '#6e221d', '#c9b44a', '#3aa8b8'],
  },
  n('style.eyeEmissive', 'Eye glow', 'style', 'Skin', 0, 0, 1, 0.02,
    'Emissive glow intensity on the iris (and subtle sclera bleed) for daemons, gargoyles, liches, and spectral eyes.',
    'Iris and sclera emissive materials.',
    { display: 'percent' }),
  {
    kind: 'enum', id: 'style.hairStyle', label: 'Hair style', group: 'style', section: 'Hair',
    default: 'crop',
    description: 'Grown from the scalp of the figure lock by lock, except the simple styles, to fit any head and any hat made here. Loose hair and braids lie on the shoulders and on the clothes worn there.',
    affects: 'All hair on the head.',
    options: [
      { value: 'short', label: 'Short' },
      { value: 'side-parted', label: 'Side parting' },
      { value: 'low-bun', label: 'Centre parting and low bun' },
      { value: 'loose', label: 'Long and loose' },
      { value: 'one-braid', label: 'One braid' },
      { value: 'two-braids', label: 'Two braids' },
      { value: 'bald', label: 'Bald' },
      { value: 'buzz', label: 'Buzz (simple)' },
      { value: 'crop', label: 'Crop (simple)' },
    ],
  },
  {
    kind: 'enum', id: 'style.hairPart', label: 'Parting', group: 'style', section: 'Hair',
    default: 'style',
    description: 'Where the hair is parted. Each style has its own parting unless one is chosen.',
    affects: 'Which way the hair is combed.',
    options: [
      { value: 'style', label: 'As the style' },
      { value: 'left', label: 'Left part' },
      { value: 'center', label: 'Center' },
      { value: 'right', label: 'Right part' },
      { value: 'swept', label: 'Swept back' },
    ],
  },
  {
    kind: 'enum', id: 'style.hairFall', label: 'Falls', group: 'style', section: 'Hair',
    default: 'style',
    description: 'Which side of the shoulders long hair falls on. Shorter styles ignore it.',
    affects: 'Loose hair and braids.',
    options: [
      { value: 'style', label: 'As the style' },
      { value: 'behind', label: 'Behind the shoulders' },
      { value: 'front', label: 'Over the shoulders' },
    ],
  },
  {
    kind: 'enum', id: 'style.hairBangs', label: 'Bangs / fringe', group: 'style', section: 'Hair',
    default: 'none',
    description: 'Adds skull-hugging forehead bangs over the simple styles. Hair grown from the scalp ignores it.',
    affects: 'Forehead framing locks conforming to brow ridge and skull curvature.',
    options: [
      { value: 'none', label: 'None' },
      { value: 'wispy', label: 'Wispy' },
      { value: 'curtain', label: 'Curtain' },
      { value: 'full', label: 'Full fringe' },
    ],
  },
  n('style.hairLength', 'Hair length', 'style', 'Hair', 1.0, 0.55, 1.40, 0.02,
    'Length of the hair, as a share of what the style usually has. It sets the size of a bun and how far down long hair reaches. The simple styles ignore it.',
    'Locks grown from the scalp.',
    { display: 'percent' }),
  n('style.hairVolume', 'Hair volume', 'style', 'Hair', 0.5, 0, 1, 0.01,
    'How far the hair stands off the head, and the fullness of a beard.',
    'Hair and facial hair.',
    { display: 'percent' }),
  n('style.hairWave', 'Hair wave', 'style', 'Hair', 0.25, 0, 1, 0.01,
    'From straight to wavy. The simple styles ignore it.',
    'Locks grown from the scalp.',
    { display: 'percent' }),
  n('style.hairRecede', 'Receding hairline', 'style', 'Hair', 0, 0, 1, 0.01,
    'How far the hairline has gone back at the temples. The simple styles ignore it.',
    'Hairline of hair grown from the scalp.',
    { display: 'percent' }),
  {
    kind: 'enum', id: 'style.facialHair', label: 'Facial hair', group: 'style', section: 'Hair',
    default: 'none',
    description: 'Tint and geometry for facial hair. Stubble is a surface tint, not a texture map.',
    affects: 'Jaw tint, moustache and beard silhouettes.',
    options: [
      { value: 'none', label: 'Clean' },
      { value: 'stubble', label: 'Stubble' },
      { value: 'moustache', label: 'Moustache' },
      { value: 'beard', label: 'Beard' },
    ],
  },

  // ── Outfit ─────────────────────────────────────────────────────────────────
  {
    kind: 'enum', id: 'outfit.top', label: 'Top', group: 'outfit', section: 'Top',
    default: 'tee',
    description: 'Upper-body garment. Pattern Tunic, Robe, Shirt, and Jerkin drape from 2D sewing panels on the MPFB body.',
    affects: 'Torso garment, sleeves, neckline, and hem drape.',
    options: [
      { value: 'tunic', label: 'Pattern Tunic' },
      { value: 'robe', label: 'Pattern Robe' },
      { value: 'shirt', label: 'Pattern Shirt' },
      { value: 'jerkin', label: 'Pattern Jerkin' },
      { value: 'tee', label: 'T-shirt' },
      { value: 'longsleeve', label: 'Long sleeve' },
      { value: 'tank', label: 'Tank' },
      { value: 'none', label: 'None' },
    ],
  },
  {
    kind: 'color', id: 'outfit.topColor', label: 'Top color', group: 'outfit', section: 'Top',
    default: '#46566a',
    description: 'Main fabric color.',
    affects: 'The shirt or draped tunic/robe panels.',
    swatches: ['#e8e1d2', '#c3c8cb', '#46566a', '#315a56', '#7a3630', '#c4923f', '#2c2b2e', '#6b5a7c'],
  },
  {
    kind: 'enum', id: 'outfit.belt', label: 'Waist belt', group: 'outfit', section: 'Top',
    default: 'cinched',
    description: 'Gathers the draped torso layer at the waist and adds a tailored leather belt with buckle or wide cloth sash.',
    affects: 'Waist gather, belt/sash band, and skirt flare on draped pattern garments.',
    options: [
      { value: 'cinched', label: 'Leather belt' },
      { value: 'sash', label: 'Cloth sash' },
      { value: 'none', label: 'Unbelted' },
    ],
  },
  {
    kind: 'enum', id: 'outfit.cloak', label: 'Outerwear', group: 'outfit', section: 'Outerwear',
    default: 'none',
    description: '2D-pattern cloak, short cape, heraldic tabard, shoulder-draping poncho/shawl, open-front frock coat/waistcoat, or work apron layered cleanly over inner garments.',
    affects: 'Shoulder collar drape, cloak folds, shoulder-draping poncho/serape/shawl, open-front coat/waistcoat panels with lapels, or front work apron.',
    options: [
      { value: 'none', label: 'None' },
      { value: 'short', label: 'Short cape' },
      { value: 'long', label: 'Long cloak' },
      { value: 'tabard', label: 'Heraldic tabard' },
      { value: 'poncho', label: 'Poncho / shawl' },
      { value: 'coat', label: 'Open frock coat' },
      { value: 'waistcoat', label: 'Open waistcoat' },
      { value: 'apron', label: 'Work apron' },
    ],
  },
  {
    kind: 'color', id: 'outfit.cloakColor', label: 'Outerwear color', group: 'outfit', section: 'Outerwear',
    default: '#632929',
    description: 'Main fabric color for the draped cloak or heraldic tabard.',
    affects: 'Cloak or tabard cloth panels.',
    swatches: ['#632929', '#2b3d34', '#2e384d', '#4b3b57', '#5a4534', '#26262a', '#c8beae'],
  },
  {
    kind: 'enum', id: 'outfit.lapels', label: 'Lapels', group: 'outfit', section: 'Tailoring',
    default: 'soft',
    description: 'Collar and lapels of a coat or waistcoat. All but the soft flap are cut as separate pieces and laid on the finished coat.',
    affects: 'Collar, lapels and front edge of the coat or waistcoat.',
    options: [
      { value: 'soft', label: 'Soft flap' },
      { value: 'none', label: 'None' },
      { value: 'notched', label: 'Notched' },
      { value: 'peak', label: 'Peaked' },
      { value: 'shawl', label: 'Shawl' },
    ],
  },
  {
    kind: 'enum', id: 'outfit.facing', label: 'Facing cloth', group: 'outfit', section: 'Tailoring',
    default: 'self',
    description: 'What the collar, lapels and cuffs are faced with: the coat cloth, a dark velvet collar, or the accent color.',
    affects: 'Collar, lapels and turned cuffs.',
    options: [
      { value: 'self', label: 'Coat cloth' },
      { value: 'velvet', label: 'Velvet collar' },
      { value: 'accent', label: 'Accent color' },
    ],
  },
  {
    kind: 'enum', id: 'outfit.breast', label: 'Breast', group: 'outfit', section: 'Tailoring',
    default: 'single',
    description: 'One or two columns of buttons. A double breast also widens the lapels.',
    affects: 'Buttons and lapel width.',
    options: [
      { value: 'single', label: 'Single' },
      { value: 'double', label: 'Double' },
    ],
  },
  {
    kind: 'enum', id: 'outfit.buttons', label: 'Buttons', group: 'outfit', section: 'Tailoring',
    default: 'none',
    description: 'Buttons down the front, at the back waist and on the cuffs of a coat or waistcoat.',
    affects: 'Button pieces on the coat or waistcoat.',
    options: [
      { value: 'none', label: 'None' },
      { value: 'horn', label: 'Horn' },
      { value: 'brass', label: 'Brass' },
      { value: 'covered', label: 'Cloth covered' },
    ],
  },
  {
    kind: 'enum', id: 'outfit.cuffs', label: 'Cuffs', group: 'outfit', section: 'Tailoring',
    default: 'plain',
    description: 'Turned back coat cuffs, cut as separate pieces.',
    affects: 'Coat sleeve ends.',
    options: [
      { value: 'plain', label: 'Plain' },
      { value: 'turned', label: 'Turned back' },
    ],
  },
  {
    kind: 'enum', id: 'outfit.pockets', label: 'Pockets', group: 'outfit', section: 'Tailoring',
    default: 'none',
    description: 'Pocket flaps on the front of a coat or waistcoat.',
    affects: 'Hip pocket flaps.',
    options: [
      { value: 'none', label: 'None' },
      { value: 'flaps', label: 'Flaps' },
    ],
  },
  n('outfit.outerThickness', 'Outerwear thickness (mm)', 'outfit', 'Tailoring', 0, 0, 14, 0.5,
    'Makes a coat, cloak, poncho, tabard or apron of solid cloth this thick. Its edges are closed and lie down on the clothes beneath. Zero leaves it a thin sheet.',
    'Hems, cuffs, lapels, neck and front edges of the outerwear.'),
  n('outfit.clothThickness', 'Clothes thickness (mm)', 'outfit', 'Tailoring', 0, 0, 6, 0.5,
    'The same for the top, the waistcoat and the skirt or trousers.',
    'Hems, cuffs, necklines and armholes under the outerwear.'),
  {
    kind: 'enum', id: 'outfit.waistcoat', label: 'Waistcoat', group: 'outfit', section: 'Waistcoat',
    default: 'none',
    description: 'A buttoned waistcoat worn over the shirt and under a coat, cloak or apron, or by itself. It has no effect when the outerwear is already the open waistcoat.',
    affects: 'Waistcoat layer between the top and the outerwear.',
    options: [
      { value: 'none', label: 'None' },
      { value: 'single', label: 'Single breasted' },
      { value: 'double', label: 'Double breasted' },
    ],
  },
  {
    kind: 'color', id: 'outfit.waistcoatColor', label: 'Waistcoat color', group: 'outfit', section: 'Waistcoat',
    default: '#8a7448',
    description: 'Cloth color of the waistcoat worn under the outerwear.',
    affects: 'Waistcoat cloth, lapels and covered buttons.',
    swatches: ['#8a7448', '#c9bfa4', '#6e2f35', '#33473f', '#3a4560', '#59504a', '#26262a'],
  },
  {
    kind: 'enum', id: 'outfit.waistcoatLapels', label: 'Waistcoat lapels', group: 'outfit', section: 'Waistcoat',
    default: 'none',
    description: 'Collar and lapels of the waistcoat, cut as separate pieces like those of the coat.',
    affects: 'Collar and lapels of the waistcoat.',
    options: [
      { value: 'none', label: 'None' },
      { value: 'notched', label: 'Notched' },
      { value: 'peak', label: 'Peaked' },
      { value: 'shawl', label: 'Shawl' },
    ],
  },
  {
    kind: 'enum', id: 'outfit.waistcoatButtons', label: 'Waistcoat buttons', group: 'outfit', section: 'Waistcoat',
    default: 'horn',
    description: 'Buttons down the front of the waistcoat.',
    affects: 'Button pieces on the waistcoat.',
    options: [
      { value: 'none', label: 'None' },
      { value: 'horn', label: 'Horn' },
      { value: 'brass', label: 'Brass' },
      { value: 'covered', label: 'Cloth covered' },
    ],
  },
  {
    kind: 'enum', id: 'outfit.armor', label: 'Plate armor', group: 'outfit', section: 'Outerwear',
    default: 'none',
    description: 'Track 2 rigid plate armor seated via seatSolid over cloth layers and bound rigidly to the 123-bone rig.',
    affects: 'Cuirass, layered pauldrons, tapered bracers, and shin greaves.',
    options: [
      { value: 'none', label: 'None' },
      { value: 'scout', label: 'Scout (Pauldrons + Bracers)' },
      { value: 'plate', label: 'Full Plate' },
    ],
  },
  {
    kind: 'color', id: 'outfit.armorColor', label: 'Armor metal', group: 'outfit', section: 'Outerwear',
    default: '#9aa3af',
    description: 'Forged metal tint for rigid plate armor pieces.',
    affects: 'Cuirass, pauldrons, bracers, and greaves.',
    swatches: ['#9aa3af', '#4a4f57', '#8d6c45', '#b99752', '#c8d1dc', '#5f463d'],
  },
  guard('outfit.bracers', 'Bracers', 'Guards round the forearms, over the sleeves.', 'Forearms, and the sleeves under the guards.'),
  guard('outfit.shoulderGuards', 'Shoulder guards', 'Guards over the shoulders and the tops of the arms.', 'Shoulders, and the cloth under the guards.'),
  guard('outfit.kneeGuards', 'Knee guards', 'Pads over the front of the knees, which bend with the leg.', 'Knees, and the trousers under the guards.'),
  guard('outfit.shinGuards', 'Shin guards', 'Guards over the front and sides of the shins, outside the boots.', 'Shins, and the trousers under the guards.'),
  n('outfit.guardThickness', 'Guard thickness (mm)', 'outfit', 'Guards', 14, 4, 35, 0.5,
    'How thick the guards are. They follow the body at any thickness, and hold the clothes down under them.',
    'All guards.'),
  n('outfit.guardStiffness', 'Guard stiffness', 'outfit', 'Guards', 0.7, 0, 1, 0.01,
    'Soft guards bend with the skin. Stiff ones move as one piece, as far as the joint they cover allows.',
    'How the guards move in a pose.', { display: 'percent' }),
  {
    kind: 'enum', id: 'outfit.guardFinish', label: 'Guard finish', group: 'outfit', section: 'Guards',
    default: 'composite',
    description: 'What the guards are made of.',
    affects: 'Shine of the guards, and how they are painted.',
    options: [
      { value: 'composite', label: 'Composite' },
      { value: 'leather', label: 'Leather' },
      { value: 'metal', label: 'Metal' },
    ],
  },
  {
    kind: 'color', id: 'outfit.guardColor', label: 'Guard color', group: 'outfit', section: 'Guards',
    default: '#4a5145',
    description: 'Color of the guards.',
    affects: 'All guards.',
    swatches: ['#4a5145', '#2b2d30', '#6e6a5c', '#5a3d28', '#8a6a45', '#8d949c', '#394a5c'],
  },
  {
    kind: 'enum', id: 'outfit.bottom', label: 'Bottom', group: 'outfit', section: 'Bottom',
    default: 'jeans',
    description: 'Lower-body garment. Pattern Trousers, Breeches, and Skirt drape from 2D sewing panels on the MPFB body.',
    affects: 'Pelvis shell, leg tubes, skirt flare, waistband and hem.',
    options: [
      { value: 'trousers', label: 'Pattern Trousers' },
      { value: 'breeches', label: 'Pattern Breeches' },
      { value: 'skirt', label: 'Pattern Skirt' },
      { value: 'long-skirt', label: 'Long Skirt (Ankle)' },
      { value: 'kilt', label: 'Warrior Kilt' },
      { value: 'loincloth', label: 'Loincloth' },
      { value: 'jeans', label: 'Jeans' },
      { value: 'shorts', label: 'Shorts' },
      { value: 'none', label: 'None' },
    ],
  },
  {
    kind: 'color', id: 'outfit.bottomColor', label: 'Bottom color', group: 'outfit', section: 'Bottom',
    default: '#33414f',
    description: 'Main trouser or skirt fabric color.',
    affects: 'Pelvis, leg tubes, or skirt panels.',
    swatches: ['#33414f', '#202a36', '#6b6558', '#3f4a33', '#72503b', '#2c2b2e', '#a99f8c'],
  },
  {
    kind: 'enum', id: 'outfit.shoes', label: 'Footwear', group: 'outfit', section: 'Footwear',
    default: 'sneakers',
    description: 'What is worn on the feet. The first five are made on a last formed from the foot, with a sole, a heel and real fastenings.',
    affects: 'Shoes, the feet inside them and the trouser legs near them.',
    options: [
      { value: 'laced-boots', label: 'Laced boots' },
      { value: 'elastic-boots', label: 'Elastic-sided boots' },
      { value: 'button-boots', label: 'Button boots' },
      { value: 'tall-boots', label: 'Tall riding boots' },
      { value: 'low-shoes', label: 'Low laced shoes' },
      { value: 'riding-boots', label: 'Riding boots (simple)' },
      { value: 'sneakers', label: 'Sneakers (simple)' },
      { value: 'boots', label: 'Boots (simple)' },
      { value: 'barefoot', label: 'Barefoot' },
    ],
  },
  {
    kind: 'color', id: 'outfit.shoeColor', label: 'Shoe color', group: 'outfit', section: 'Footwear',
    default: '#d6d0c4',
    description: 'Upper and sole base color.',
    affects: 'Shoe shell and toe cap.',
    swatches: ['#d6d0c4', '#ece7dd', '#2c2b2e', '#6a3f2e', '#4d5a48', '#b35a3f', '#5a3a24', '#33241c'],
  },
  {
    kind: 'enum', id: 'outfit.toeShape', label: 'Toe shape', group: 'outfit', section: 'Footwear',
    default: 'style',
    description: 'Shape of the toe. Each style has its own unless one is chosen. The simple footwear ignores it.',
    affects: 'Front of the shoe and its sole.',
    options: [
      { value: 'style', label: 'As the style' },
      { value: 'round', label: 'Round' },
      { value: 'square', label: 'Square' },
      { value: 'pointed', label: 'Pointed' },
    ],
  },
  {
    kind: 'enum', id: 'outfit.toeCap', label: 'Toe cap', group: 'outfit', section: 'Footwear',
    default: 'style',
    description: 'A second layer of leather sewn over the toe. The simple footwear ignores it.',
    affects: 'Front of the shoe.',
    options: [
      { value: 'style', label: 'As the style' },
      { value: 'none', label: 'None' },
      { value: 'plain', label: 'Plain' },
    ],
  },
  n('outfit.heelHeight', 'Heel height', 'outfit', 'Footwear', 1, 0, 2, 0.05,
    'Height of the heel, as a share of what the style usually has. The simple footwear ignores it.', 'Heel, and the slope of the shoe.', { display: 'percent' }),
  {
    kind: 'enum', id: 'outfit.bootCuff', label: 'Boot top', group: 'outfit', section: 'Footwear',
    default: 'none',
    description: 'Turn the top of a boot down. Folded cuff height sets how far. The simple footwear ignores it.',
    affects: 'Top of the boot.',
    options: [
      { value: 'none', label: 'Plain' },
      { value: 'turned', label: 'Turned down' },
    ],
  },
  {
    kind: 'enum', id: 'outfit.trouserLegs', label: 'Trouser legs', group: 'outfit', section: 'Footwear',
    default: 'style',
    description: 'Hang trousers over the boots or tuck them in. Tall riding boots and breeches are tucked in unless chosen otherwise. The simple footwear ignores it.',
    affects: 'Trousers from the boot top down.',
    options: [
      { value: 'style', label: 'As the style' },
      { value: 'over', label: 'Over the boots' },
      { value: 'tucked', label: 'Tucked in' },
    ],
  },
  {
    kind: 'color', id: 'outfit.soleColor', label: 'Sole color', group: 'outfit', section: 'Footwear',
    default: '#2f2119',
    description: 'Color of sole and heel. The simple footwear ignores it.',
    affects: 'Sole and heel.',
    swatches: ['#2f2119', '#17130f', '#5b3d26', '#8a6844'],
  },
  {
    kind: 'color', id: 'outfit.laceColor', label: 'Lace color', group: 'outfit', section: 'Footwear',
    default: '#2b2019',
    description: 'Color of laces, elastic and the socks worn with low shoes. The simple footwear ignores it.',
    affects: 'Laces, elastic and socks.',
    swatches: ['#2b2019', '#17130f', '#6b5136', '#b9a888'],
  },
  {
    kind: 'color', id: 'outfit.accentColor', label: 'Accent color', group: 'outfit', section: 'Footwear',
    default: '#c08a4a',
    description: 'Sole stripe, lace band and cuff accent.',
    affects: 'Shoe sole, laces and the trouser waistband stitch.',
    swatches: ['#c08a4a', '#e8e1d2', '#2c2b2e', '#5d8a84', '#a94a3c'],
  },
  {
    kind: 'enum', id: 'outfit.hat', label: 'Hat', group: 'outfit', section: 'Hat',
    default: 'none',
    description: 'A hat formed on the head of the figure. Hair lies flat inside it and falls free below the band.',
    affects: 'Hat, and the hair under it.',
    options: [
      { value: 'none', label: 'None' },
      { value: 'top-hat', label: 'Top hat' },
      { value: 'wide-brim', label: 'Wide brim' },
      { value: 'bowler', label: 'Bowler' },
      { value: 'slouch', label: 'Slouch hat' },
    ],
  },
  n('outfit.hatCrown', 'Crown height', 'outfit', 'Hat', 1, 0.5, 1.5, 0.05,
    'Height of the hat, as a share of what the style usually has.', 'Hat above the band.', { display: 'percent' }),
  n('outfit.hatBrim', 'Brim width', 'outfit', 'Hat', 1, 0.4, 1.6, 0.05,
    'Width of the brim, as a share of what the style usually has.', 'Hat brim.', { display: 'percent' }),
  {
    kind: 'color', id: 'outfit.hatColor', label: 'Hat color', group: 'outfit', section: 'Hat',
    default: '#241f22',
    description: 'Color of crown and brim.',
    affects: 'Hat.',
    swatches: ['#241f22', '#6d5a45', '#4a3626', '#8b7a5e', '#5d5a55', '#b9a888'],
  },
  {
    kind: 'color', id: 'outfit.hatBandColor', label: 'Hat band color', group: 'outfit', section: 'Hat',
    default: '#17120f',
    description: 'Color of the ribbon round the crown.',
    affects: 'Hat band.',
    swatches: ['#17120f', '#2b1d14', '#4c1f22', '#26303f', '#8b7a5e'],
  },
  n('outfit.bootHeight', 'Boot shaft height', 'outfit', 'Footwear', 1, 0.55, 1.22, 0.01,
    'Sets the height of a riding boot above the ankle.', 'Boot shaft and folded cuff.', {
      display: 'percent',
      handle: { landmark: 'ankle.L', axis: 'y', gain: 2.0 },
    }),
  n('outfit.bootCuffHeight', 'Folded cuff height', 'outfit', 'Footwear', 0.18, 0, 0.38, 0.01,
    'Length of the turned-down leather band as a fraction of the shaft.', 'Boot cuff and lower folded edge.', { display: 'percent' }),
  n('outfit.bootFlare', 'Boot cuff flare', 'outfit', 'Footwear', 0.20, 0, 1.25, 0.01,
    'Extra radius at the hanging edge of the cuff, from snug riding boots to wide folded medieval cuffs.', 'Front and side boot profile.', {
      display: 'percent',
      handle: { landmark: 'calf.L', axis: 'x', gain: 3.2 },
    }),
  n('outfit.fit', 'Garment fit', 'outfit', 'Top', 0.55, 0, 1, 0.01,
    'Close torso tailoring at one, relaxed shoulder/chest ease at zero.',
    'Cloth offset from skin and upper-torso tailoring.',
    {
      display: 'percent',
      handle: { landmark: 'waist.L', axis: 'x', gain: -2.4 },
    }),
  n('outfit.fullness', 'Garment fullness', 'outfit', 'Top', 0.50, 0, 1.5, 0.01,
    'Independent sleeve billow, tunic/skirt flare and trouser leg room without shrinking the body.',
    'Sleeve width, tunic/robe/skirt hem flare, and breeches/trousers leg volume.',
    {
      display: 'percent',
      handle: { landmark: 'hip.L', axis: 'x', gain: 3.0 },
    }),
  n('outfit.hemLength', 'Hem length', 'outfit', 'Top', 0, -0.22, 0.36, 0.005,
    'Continuous vertical hem shift in metres: positive lengthens tunics, shirts, robes, skirts and tabards; negative shortens them.',
    'Lower hem boundary of tops, robes, skirts and tabards.',
    { unit: 'm', display: 'meters' }),
  n('outfit.sleeveLength', 'Sleeve length', 'outfit', 'Top', 1, 0.2, 1.35, 0.01,
    'Continuous sleeve reach: below 100% shortens sleeves, above 100% extends short/elbow sleeves toward the wrist.',
    'Sleeve cuff boundary along the upper arm and forearm.',
    { display: 'percent' }),
  {
    kind: 'enum', id: 'outfit.neckline', label: 'Collar / neckline', group: 'outfit', section: 'Top',
    default: 'crew',
    description: 'Front collar cut on 2D-pattern tops, tunics, shirts, robes and tabards while keeping a tailored nape curve in back.',
    affects: 'Front neckline silhouette and exposed collarbone/chest area.',
    options: [
      { value: 'crew', label: 'Crew (round)' },
      { value: 'v-neck', label: 'V-neck' },
      { value: 'slit', label: 'Keyhole slit' },
      { value: 'scoop', label: 'Scoop' },
      { value: 'square', label: 'Square' },
      { value: 'mandarin', label: 'Mandarin collar' },
      { value: 'folded', label: 'Folded collar' },
      { value: 'standing', label: 'Standing collar (cut)' },
      { value: 'turndown', label: 'Turned-down collar (cut)' },
    ],
  },
  n('outfit.neckDepth', 'Neckline depth', 'outfit', 'Top', 0, -0.035, 0.14, 0.005,
    'Adjusts front collar/neckline depth in metres: negative raises toward a high collar, positive deepens the front opening.',
    'Front neckline boundary on tops and tabards.',
    { unit: 'm', display: 'meters' }),
  n('outfit.neckWidth', 'Collar width', 'outfit', 'Top', 0, -0.025, 0.045, 0.005,
    'Widens or narrows the collar opening along the clavicle in metres.',
    'Horizontal collar opening width on tops and tabards.',
    { unit: 'm', display: 'meters' }),
  n('outfit.hemFlare', 'Hem flare', 'outfit', 'Top', 0, -0.25, 0.65, 0.01,
    'Independent A-line skirt and tunic hem flare without altering shoulder/chest tailoring or sleeve girth.',
    'Lower hem sweep on tunics, robes, shirts, skirts and tabards.',
    { display: 'percent' }),
] as const;

/** Convenience lookup used by the engine and by consumers building their own UI. */
export const PARAM_BY_ID: ReadonlyMap<ParamId, ParamDef> = new Map(
  PARAMS.map((param) => [param.id, param]),
);

export function paramsInGroup(group: ParamGroupId): ParamDef[] {
  return PARAMS.filter((param) => param.group === group);
}

export const DEFAULT_PARAMS: HumanParams = Object.fromEntries(
  PARAMS.map((param) => [param.id, param.default]),
) as unknown as HumanParams;

export function createDefaultParams(): HumanParams {
  return { ...DEFAULT_PARAMS };
}

/** Typed shallow merge that also guards unknown ids at runtime. */
export function mergeParams(base: HumanParams, patch: Partial<HumanParams>): HumanParams {
  const next = { ...base };
  for (const [id, value] of Object.entries(patch)) {
    if (!PARAM_BY_ID.has(id as ParamId)) {
      throw new Error(`Unknown human parameter "${id}". See PARAMS for the full handle list.`);
    }
    (next as Record<string, unknown>)[id] = value;
  }
  return next;
}

/** Clamp a range parameter to its declared bounds. */
export function coerceParam(id: ParamId, value: unknown): ParamValue {
  const def = PARAM_BY_ID.get(id);
  if (!def) throw new Error(`Unknown human parameter "${id}".`);
  if (def.kind === 'range') {
    const numeric = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(numeric)) return def.default;
    return Math.min(def.max, Math.max(def.min, numeric));
  }
  if (def.kind === 'color') {
    return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? value : def.default;
  }
  if (id === 'frame.basis' && isValidBasisValue(value)) {
    return value;
  }
  const allowed = def.options.some((option) => option.value === value);
  return allowed ? (value as string) : def.default;
}

export function clampParams(params: HumanParams): HumanParams {
  const next = { ...params };
  for (const param of PARAMS) {
    (next as Record<string, ParamValue>)[param.id] = coerceParam(param.id, next[param.id]);
  }
  return next;
}

/** Whether trousers hang over the boots or are tucked in. Legwear that ends above them does neither. */
export function trousersAtBoots(params: HumanParams): 'over' | 'tucked' | null {
  const legs = params['outfit.bottom'];
  if (legs !== 'trousers' && legs !== 'jeans' && legs !== 'breeches') return null;
  const chosen = params['outfit.trouserLegs'] ?? 'style';
  return chosen !== 'style' ? chosen : legs === 'breeches' || params['outfit.shoes'] === 'tall-boots' ? 'tucked' : 'over';
}

/** Whether a waistcoat is worn as a layer of its own. A figure whose outerwear is the open waistcoat has one already. */
export const wearsWaistcoat = (params: HumanParams): boolean => (params['outfit.waistcoat'] ?? 'none') !== 'none' && params['outfit.cloak'] !== 'waistcoat';

/** These colours are entirely material-driven. Skin and hair colours can also
 * drive baked vertex tints, so those edits go through surface construction. */
export const MATERIAL_ONLY_PARAMS: ReadonlySet<ParamId> = new Set<ParamId>([
  'style.eyeColor',
  'style.scleraColor',
  'style.eyeEmissive',
  'outfit.topColor',
  'outfit.cloakColor',
  'outfit.waistcoatColor',
  'outfit.armorColor',
  'outfit.guardColor',
  'outfit.bottomColor',
  'outfit.shoeColor',
  'outfit.soleColor',
  'outfit.laceColor',
  'outfit.accentColor',
  'outfit.hatColor',
  'outfit.hatBandColor',
  'fantasy.hornColor',
  'fantasy.wingColor',
  'fantasy.tailColor',
  'fantasy.lowerBodyColor',
  'fantasy.lowerBodyAccent',
  'fantasy.skinMatch',
]);

/** Report bad document fields together so an imported preset cannot silently
 * turn into a different body as a result of a misspelling or a fallback. */
export function parameterIssues(patch: unknown): string[] {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return ['params must be an object'];
  const issues: string[] = [];
  for (const [id, value] of Object.entries(patch)) {
    const def = PARAM_BY_ID.get(id as ParamId);
    if (!def) issues.push(`${id}: unknown parameter`);
    else if (def.kind === 'range' && (typeof value !== 'number' || !Number.isFinite(value) || value < def.min || value > def.max)) {
      issues.push(`${id}: expected a number from ${def.min} to ${def.max}`);
    } else if (def.kind === 'color' && (typeof value !== 'string' || !/^#[0-9a-f]{6}$/i.test(value))) {
      issues.push(`${id}: expected #RRGGBB`);
    } else if (def.kind === 'enum') {
      const valid =
        (id === 'frame.basis' && isValidBasisValue(value)) ||
        def.options.some((option) => option.value === value);
      if (!valid) {
        const expected =
          id === 'frame.basis'
            ? [...VALID_BASIS_IDS].join(', ')
            : def.options.map((option) => option.value).join(', ');
        issues.push(`${id}: expected ${expected}`);
      }
    }
  }
  return issues;
}

export function resolveParams(base: HumanParams, patch: Partial<HumanParams>): HumanParams {
  const issues = parameterIssues(patch);
  if (issues.length) throw new Error(issues.join('\n'));
  return { ...base, ...patch };
}

/**
 * Sanitize an untrusted/saved parameter patch for non-fatal loading (editors,
 * CLI pipelines, older/product configs): clamps finite numeric range params to
 * `[def.min, def.max]` and drops unknown keys or malformed values, reporting
 * every adjustment so callers can log a non-blocking notice.
 */
export function sanitizeParamPatch(patch: unknown): {
  params: Partial<HumanParams>;
  adjusted: string[];
} {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return { params: {}, adjusted: [] };
  }
  const params: Record<string, ParamValue> = {};
  const adjusted: string[] = [];
  for (const [id, value] of Object.entries(patch)) {
    const def = PARAM_BY_ID.get(id as ParamId);
    if (!def) {
      adjusted.push(`${id}: unknown parameter (ignored)`);
      continue;
    }
    if (def.kind === 'range') {
      const nv = typeof value === 'number' ? value : Number(value);
      if (!Number.isFinite(nv)) {
        adjusted.push(`${id}: invalid number (ignored)`);
        continue;
      }
      const clamped = Math.min(def.max, Math.max(def.min, nv));
      if (clamped !== nv) {
        adjusted.push(`${id}: clamped ${nv} -> ${clamped}`);
      }
      params[id] = clamped;
    } else if (def.kind === 'color') {
      if (typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value)) {
        params[id] = value;
      } else {
        adjusted.push(`${id}: invalid color "${String(value)}" (ignored)`);
      }
    } else {
      if ((id === 'frame.basis' && isValidBasisValue(value)) || def.options.some((option) => option.value === value)) {
        params[id] = value as string;
      } else if (id === 'style.hairStyle' && typeof value === 'string' && REMOVED_FLOATING_HAIR_STYLES.has(value)) {
        params[id] = 'bald';
        adjusted.push(`${id}: removed legacy floating procedural style "${value}" -> "bald" (attach a sculpted wardrobe wig instead)`);
      } else {
        adjusted.push(`${id}: unknown option "${String(value)}" (ignored)`);
      }
    }
  }
  return { params: params as Partial<HumanParams>, adjusted };
}
