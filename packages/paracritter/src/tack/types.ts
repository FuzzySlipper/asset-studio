/**
 * Canonical tack & anatomy slot types for `@asset-studio/paracritter` (Workstream F, #11911).
 *
 * Key contract invariants:
 * - Slots are addressed by canonical `creature-v1` contract slot so one piece fits across
 *   species and limb families (`horns`, `bridle`, `collar`, `mane_crest`, `saddle`,
 *   `saddlebags`, `barding`, `harness`).
 * - Wings are explicitly NOT a tack slot — they are contract joints owned by the species (#11905).
 * - Rigid or skinned pieces only; zero cloth simulation.
 * - Unsupported slots are guarded and reported in `capabilities` rather than throwing.
 */
import type { BufferGeometry, Mesh, Object3D, Vector3Tuple } from 'three';
import type { BoneBoxFitSpec, BoneBoxLiveTweak } from '../utils/bone-box.js';

/** Canonical tack & anatomy slots defined in `packages/paracritter-data/rig-contract.json`. */
export const CANONICAL_TACK_SLOTS = [
  'horns',
  'bridle',
  'collar',
  'mane_crest',
  'saddle',
  'saddlebags',
  'barding',
  'harness',
] as const;

export type CanonicalTackSlotId = (typeof CANONICAL_TACK_SLOTS)[number];

/** Canonical rider, mount, and cart attachment points defined in `rig-contract.json`. */
export const CANONICAL_RIDER_ANCHORS = [
  'rider_seat',
  'stirrup_l',
  'stirrup_r',
  'bit_l',
  'bit_r',
  'rein_hand_l',
  'rein_hand_r',
  'cart_shaft_l',
  'cart_shaft_r',
  'mouth_hold',
  'back_carry',
] as const;

export type CanonicalRiderAnchorId = (typeof CANONICAL_RIDER_ANCHORS)[number];

/** Aliases accepted by the slot API and normalized to a canonical contract slot ID. */
export const TACK_SLOT_ALIASES: Readonly<Record<string, CanonicalTackSlotId>> = {
  horns: 'horns',
  horn: 'horns',
  antlers: 'horns',
  antler: 'horns',
  bridle: 'bridle',
  headstall: 'bridle',
  reins: 'bridle',
  collar: 'collar',
  mane_crest: 'mane_crest',
  mane: 'mane_crest',
  crest: 'mane_crest',
  ruff: 'mane_crest',
  saddle: 'saddle',
  saddlebags: 'saddlebags',
  pack: 'saddlebags',
  packs: 'saddlebags',
  barding: 'barding',
  armor: 'barding',
  harness: 'harness',
};

/** Built-in canonical procedural tack presets shipped in `@asset-studio/paracritter`. */
export type BuiltinTackPresetId =
  | 'saddle'
  | 'harness'
  | 'bridle'
  | 'collar'
  | 'horns'
  | 'antlers'
  | 'saddlebags'
  | 'barding'
  | 'mane_crest';

export type TackMountKind = 'rigid' | 'skinned';

export type TackClearanceMode = 'dorsal' | 'radial' | 'surface-push';

export interface TackClearanceOptions {
  /** Enable body-clearance swelling pass (`make_shells.py` style; default `true`). */
  enabled?: boolean;
  /** Minimum clearance distance above/outside body surface in metres. */
  clearanceM?: number;
  /** Neighborhood reach radius in metres for surface envelope queries. */
  reachM?: number;
  /** Number of Laplacian smoothing passes over lifted vertices (default `6`). */
  easeIters?: number;
  /** Clearance projection strategy (`'dorsal'` for caps/saddles, `'radial'` for rings/straps, `'surface-push'` for generic meshes). */
  mode?: TackClearanceMode;
  /** Restrict body envelope to trunk/neck/head vertices, ignoring swinging limbs (default `true` for torso tack). */
  trunkRegionsOnly?: boolean;
}

export interface TackTintOptions {
  /** Primary leather/horn/plate tint hex (applied via shadow-preserving `dyeTintRgb01`). */
  primary?: string;
  /** Secondary blanket/lining/trim tint hex. */
  secondary?: string;
  /** Hardware metal/brass/iron accent hex. */
  metal?: string;
  /** Override material roughness (`0..1`). */
  roughness?: number;
  /** Override material metalness (`0..1`). */
  metalness?: number;
  /** Use crisp NEAREST texture filtering (default matches species paint sampler). */
  nearest?: boolean;
}

export interface TackPieceOptions {
  /** Horn/antler geometry variant when `slot === 'horns'`. */
  hornStyle?: 'curved' | 'ram' | 'straight' | 'antlers';
  /** Whether bridle/harness includes skinned reins from `bit_l`/`bit_r` to `rein_hand_l`/`rein_hand_r` (default `true`). */
  includeReins?: boolean;
  /** Whether saddle includes stirrup leathers & irons down to `stirrup_l`/`stirrup_r` (default `true`). */
  includeStirrups?: boolean;
  /** Whether collar includes a ventral brass ring/bell (default `true`). */
  includeBell?: boolean;
  /** Barding coverage (`'chest'` peytral only or `'full'` peytral + dorsal + crupper; default `'full'`). */
  bardingCoverage?: 'chest' | 'full';
  /** Overall scale multiplier on procedural piece dimensions (default `1.0`). */
  scale?: number;
}

export interface TackPieceSpec {
  /** Unique piece identifier (defaults to `preset ?? slot`). */
  id?: string;
  /** Canonical contract slot (or accepted alias such as `'antlers'`, `'pack'`, `'mane'`, `'crest'`). */
  slot: CanonicalTackSlotId | (string & {});
  /** Built-in canonical preset generator (omitted when supplying custom `geometries`). */
  preset?: BuiltinTackPresetId;
  /** Custom rigid or pre-built geometries to fit via `bone-box` + clearance pass. */
  geometries?: readonly BufferGeometry[];
  /** Optional explicit `bone-box` fitting box/transform for custom `geometries`. */
  fit?: Partial<BoneBoxFitSpec>;
  /** Optional live adjustment tweak layered over the fitted box. */
  tweak?: BoneBoxLiveTweak;
  /** Tintable material styling (leather, blanket, hardware, horn). */
  tint?: TackTintOptions;
  /** `make_shells.py`-style body-clearance pass settings. */
  clearance?: TackClearanceOptions;
  /** Piece-specific procedural options. */
  options?: TackPieceOptions;
  /** Canonical slots automatically unequipped when this piece is mounted (e.g. `['saddle']` for `harness`). */
  conflictsWith?: readonly CanonicalTackSlotId[];
}

export interface MountedTackPiece {
  readonly id: string;
  readonly slot: CanonicalTackSlotId;
  readonly mountKind: TackMountKind;
  readonly boneNames: readonly string[];
  readonly object: Object3D;
  readonly meshes: readonly Mesh[];
  /** Maximum clearance swell applied during body-clearance fitting (metres). */
  readonly clearanceAppliedM: number;
  /** World-space rein endpoints when reins are generated (`bit` -> `rein_hand`). */
  readonly reinEndpoints?: {
    bitL: Vector3Tuple;
    bitR: Vector3Tuple;
    handL: Vector3Tuple;
    handR: Vector3Tuple;
  };
  /** Fitted world-space rider pelvis contact point directly above a mounted saddle seat (R11911-7). */
  readonly riderSeatWorld?: Vector3Tuple;
  readonly spec: TackPieceSpec;
}

export interface TackSlotSupportInfo {
  readonly requestedSlot: string;
  readonly canonicalSlot: CanonicalTackSlotId | null;
  readonly supported: boolean;
  readonly bone: string | null;
  readonly reason?: string;
}

export interface TackEquipResult {
  readonly ok: boolean;
  readonly slot: string;
  readonly canonicalSlot: CanonicalTackSlotId | null;
  readonly pieceId: string;
  readonly supported: boolean;
  readonly reason?: string;
  readonly replacedSlots: readonly string[];
  readonly clearanceAppliedM: number;
  readonly piece?: MountedTackPiece;
}

export interface TackBodyClearanceReport {
  /** Number of tack vertices evaluated against the body envelope. */
  readonly evaluatedVertices: number;
  /** Number of tack vertices penetrating inside the body surface (`signedClearance < 0`). */
  readonly penetratingVertices: number;
  /** Worst (minimum) signed clearance distance in metres (`>= 0` means zero poke-through). */
  readonly minClearanceM: number;
  /** Mean clearance distance across evaluated tack vertices (metres). */
  readonly meanClearanceM: number;
}

export const WINGS_NOT_A_TACK_SLOT_REASON =
  'Wings are first-class contract joints owned by the species (#11905), not a tack slot.';

/** Returns `true` when `slotId` refers to wings, which are contract joints rather than a tack slot. */
export function isForbiddenWingSlot(slotId: string): boolean {
  const norm = slotId.trim().toLowerCase();
  return norm === 'wing' || norm === 'wings' || norm === 'wing_l' || norm === 'wing_r';
}

/** Normalize a slot ID or alias to its canonical `creature-v1` tack slot, or `null` if unknown/forbidden. */
export function normalizeCanonicalTackSlot(slotId: string): CanonicalTackSlotId | null {
  const norm = slotId.trim().toLowerCase();
  if (!norm || isForbiddenWingSlot(norm)) return null;
  return TACK_SLOT_ALIASES[norm] ?? null;
}

/** Default mutual-exclusion rules (e.g. cart `harness` vs riding `saddle`). */
export function defaultConflictingTackSlots(slot: CanonicalTackSlotId): readonly CanonicalTackSlotId[] {
  if (slot === 'harness') return ['saddle'];
  if (slot === 'saddle') return ['harness'];
  return [];
}
