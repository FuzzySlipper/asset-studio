/**
 * Declarative Game Motion Bank (`motion-bank/1`) and Runtime Bank (`motion-bank-runtime/1`)
 * schemas, license-policy checks, and validators.
 *
 * Bridges Asset Studio authoring -> a game repository's cast & activity vocabulary ->
 * `RustyWorlds` runtime loaders -> `RustyEngine` (`Animation`, `Crowd`, `Spatial`):
 *
 * - `motion-bank/1` (`bank.json`, authored in the game repo): declares skeleton `frames`,
 *   character `bodies` sharing those frames, which `motion-pack/1` manifests bake onto each
 *   frame, domain `activities` (game code never names clips, bones, or GLBs), optional
 *   multi-actor `interactions` (Astra/MotionBricks rendezvous & handoffs), and a hard
 *   `licensePolicy` (`redistributable-only` by default for public/commercial games).
 * - `motion-bank-runtime/1` (`bank.runtime.json`, emitted by `studio motion build-bank`):
 *   consolidates pre-measured clip metadata (`strideM`, `footContacts`, `interruptWindows`,
 *   `morphTargets`), fitted prop sockets (`weapon-rig/1`), stations, activities, calibrated
 *   interactions, and full license provenance into one runtime JSON index.
 *
 * Pure TypeScript, zero-server embedding invariant compliant.
 */
import type { CanonicalHubStanceId, Vec3Tuple } from './foundry-schemas.js';
import type { MotionPackRigProfile } from './pack-schemas.js';
import type { PropAuditRole } from './prop-audit.js';
import type { Side } from './types.js';

export const MOTION_BANK_SCHEMA = 'motion-bank/1' as const;
export const MOTION_BANK_RUNTIME_SCHEMA = 'motion-bank-runtime/1' as const;

export type MotionBankLicensePolicy = 'redistributable-only' | 'internal-eval';

export type MotionBankActivityMode = 'loop' | 'oneshot' | 'station' | 'locomotion' | 'pose';

// ── 1. Authored Game Motion Bank (`motion-bank/1`) ──────────────────────────────────────────

export interface MotionBankLodPreset {
  triangles?: number;
  picture?: number;
  cleanFace?: boolean;
  /** Keep top/bottom garment triangles under outerwear when thinning near bodies (default true for near). */
  keepCoveredAuto?: boolean;
  keepCovered?: string[];
  /** Strip morph targets & embedded clips for distant crowd LODs (default true for far). */
  plainFar?: boolean;
}

export interface MotionBankLodConfig {
  near?: MotionBankLodPreset;
  far?: MotionBankLodPreset;
}

export interface MotionBankPackRef {
  /** Pack ID (matches `docs/motion/library/index.json` when `path` is omitted). */
  id: string;
  /** Optional explicit path to a `motion-pack/1` JSON file (resolved relative to bank file or repo root). */
  path?: string;
  /** Optional output filename relative to `<out-dir>` (defaults to `motions/<frame>-<packId>.glb`). */
  outFile?: string;
  /** Optional subset of clip IDs to build from the pack. */
  only?: string[];
}

export interface MotionBankFrameSpec {
  description?: string;
  /** Pre-built fitted character GLB for this skeleton frame (optional if `referenceBody` exports it). */
  referenceGlb?: string;
  /** Body ID in `bodies` whose recipe produces the canonical skeleton for this frame. */
  referenceBody?: string;
  /** Approximate standing height in metres (documentation / sanity check). */
  heightM?: number;
  /** Motion packs baked onto this frame's exact skeleton proportions. */
  packs: Array<string | MotionBankPackRef>;
}

export interface MotionBankBodySpec {
  /** Skeleton frame ID from `frames` (all bodies on one frame share identical rest bone transforms). */
  frame: string;
  /** Optional Parahuman recipe JSON path to export near/far GLBs during `studio motion build-bank`. */
  recipe?: string;
  /** Near GLB output path relative to `<out-dir>` (defaults to `<bodyId>.glb`). */
  model?: string;
  /** Optional far-LOD GLB output path relative to `<out-dir>` (defaults to `<bodyId>-far.glb` when `recipe` is set). */
  far?: string;
  /** Explicit license identifier for this body's base mesh & garments (e.g. `Apache-2.0`, `MIT`). */
  license?: string;
  attribution?: string;
}

export interface MotionBankLocomotionSpec {
  /** `crowd_matched` keeps root owned by Engine `Crowd` and advances gait by travel/strideM; `root_motion` uses clip root. */
  driveMode?: 'crowd_matched' | 'root_motion';
  /** Enable runtime world-space 2-bone leg IK foot planting (`Steps.cs` / `FootPlanter`). */
  plantFeet?: boolean;
  /** True for lateral strafing/sidestep clips (measure stride along +X instead of +Z). */
  lateral?: boolean;
}

export interface MotionBankMorphOverrideSpec {
  weight: number;
  /** Engine `#13223` `SetMorphWeights` share (0 = clip only, 1 = product override; default 1). */
  share?: number;
}

export interface MotionBankMorphSpec {
  /** Close eyelids during this activity (e.g. sleeping in bed). */
  closeEyes?: boolean;
  /** Natural periodic blink track expected on loops >= 4 s. */
  blinkLoop?: boolean;
  /** Named morph target overrides fed to `Animation.SetMorphWeights`. */
  overrides?: Record<string, MotionBankMorphOverrideSpec>;
}

export interface MotionBankHandIntentSpec {
  side: Side;
  mode: 'hold' | 'support' | 'reach' | 'rest' | 'release' | 'free';
  anchor?: string;
  prop?: string;
  blendSec?: number;
}

export interface MotionBankActivitySpec {
  description?: string;
  mode: MotionBankActivityMode;
  /** Primary clip name (used by `loop`, `oneshot`, `locomotion`, `pose`). */
  clip?: string;
  /** Lifecycle clips (used by `station` activities: `in -> loop [-> ack] -> out`). */
  inClip?: string;
  loopClip?: string;
  ackClip?: string;
  outClip?: string;
  /** Optional station ID (`anvil_work`, `workbench_standing`, `chair_table`, `crate_2h`) or path to `station-spec/1`. */
  station?: string;
  /** Held props keyed by hand (`R` / `L`) referencing prop keys defined in the frame's packs. */
  props?: Partial<Record<Side, string>>;
  hubIn?: CanonicalHubStanceId | string;
  hubOut?: CanonicalHubStanceId | string;
  /** Default crossfade duration in seconds (default 0.25). */
  blendSec?: number;
  locomotion?: MotionBankLocomotionSpec;
  morphs?: MotionBankMorphSpec;
  handIntents?: MotionBankHandIntentSpec[];
  tags?: string[];
}

export interface MotionBankInteractionFormationSpec {
  giverOffset: [number, number];
  giverYawDeg: number;
  receiverOffset: [number, number];
  receiverYawDeg: number;
  propHeightM: number;
  laneSeparationM?: number;
}

export interface MotionBankInteractionTimingSpec {
  contactStartNorm: number;
  transferNorm: number;
  contactEndNorm: number;
  /** Continuous shared-grip confirmation window in seconds (Astra pilot default: 0.22). */
  secureSec: number;
  timeoutSec?: number;
}

export interface MotionBankInteractionTolerancesSpec {
  stopPosM?: number;
  stopYawDeg?: number;
  maxReachShortfallM?: number;
}

export interface MotionBankInteractionSpec {
  description?: string;
  kind: 'handoff_standing' | 'handoff_seated' | 'coupled_action';
  prop?: string;
  giverActivity: string;
  receiverActivity: string;
  refuseActivity?: string;
  formation: MotionBankInteractionFormationSpec;
  timing: MotionBankInteractionTimingSpec;
  tolerances?: MotionBankInteractionTolerancesSpec;
}

export interface MotionBankSpec {
  schema: typeof MOTION_BANK_SCHEMA;
  id: string;
  version: string;
  title?: string;
  description?: string;
  rig?: MotionPackRigProfile;
  fps?: number;
  /** Default `'redistributable-only'` — hard-blocks evaluation-only or unlicensed assets at build time. */
  licensePolicy?: MotionBankLicensePolicy;
  lod?: MotionBankLodConfig;
  frames: Record<string, MotionBankFrameSpec>;
  bodies?: Record<string, MotionBankBodySpec>;
  /** Optional mapping of game character/role names (e.g. `"Ada"`, `"smith"`) to body IDs. */
  cast?: Record<string, string>;
  activities: Record<string, MotionBankActivitySpec>;
  interactions?: Record<string, MotionBankInteractionSpec>;
}

// ── 2. Built Runtime Bank Manifest (`motion-bank-runtime/1`) ────────────────────────────────

export interface RuntimeFootContactSpan {
  startSec: number;
  endSec: number;
  startNorm: number;
  endNorm: number;
  zone?: string;
}

export interface RuntimeInterruptWindow {
  phase: string;
  startSec: number;
  endSec: number;
  priority?: string;
}

export interface RuntimeClipEntry {
  packId: string;
  glb: string;
  durationSec: number;
  loop: boolean;
  strideM?: number;
  footContacts?: {
    left: RuntimeFootContactSpan[];
    right: RuntimeFootContactSpan[];
  };
  interruptWindows?: RuntimeInterruptWindow[];
  hubIn?: string;
  hubOut?: string;
  stationId?: string;
  morphTargets?: string[];
  auditStatus?: 'pass' | 'warn' | 'fail';
}

export interface RuntimePropSocketEntry {
  hand: Side;
  attachBone: string;
  preset?: string;
  propGlb?: string;
  role?: PropAuditRole;
  socket: {
    position: Vec3Tuple;
    rotation: [number, number, number, number];
    scale: number;
  };
  fingerQuaternions?: Record<string, [number, number, number, number]>;
  fitScore?: number;
  weaponRigPath?: string;
}

export interface RuntimeFramePackEntry {
  packId: string;
  glb: string;
  marks?: string;
  license: string;
  clips: string[];
}

export interface RuntimeFrameEntry {
  rigSignature: string;
  referenceGlb: string;
  heightM?: number;
  clipPacks: RuntimeFramePackEntry[];
  clips: Record<string, RuntimeClipEntry>;
  props: Record<string, RuntimePropSocketEntry>;
}

export interface RuntimeBodyEntry {
  frame: string;
  nearGlb: string;
  farGlb?: string;
  license: string;
  attribution?: string;
}

export interface RuntimeStationEntry {
  id: string;
  label?: string;
  workSurfaceHeightM?: number;
  seatHeightM?: number;
  hubIn?: string;
  hubOut?: string;
  standOrigin?: Vec3Tuple;
  props?: Partial<Record<Side, string>>;
}

export interface RuntimeProvenanceEntry {
  asset: string;
  kind: 'body' | 'pack' | 'seed' | 'prop';
  source: string;
  license: string;
  attribution?: string;
  redistributable: boolean;
}

export interface MotionBankRuntimeManifest {
  schema: typeof MOTION_BANK_RUNTIME_SCHEMA;
  bankId: string;
  version: string;
  builtAt: string;
  rig: MotionPackRigProfile;
  fps: number;
  licensePolicy: MotionBankLicensePolicy;
  frames: Record<string, RuntimeFrameEntry>;
  bodies: Record<string, RuntimeBodyEntry>;
  cast: Record<string, string>;
  stations: Record<string, RuntimeStationEntry>;
  activities: Record<string, MotionBankActivitySpec>;
  interactions: Record<string, MotionBankInteractionSpec>;
  provenance: RuntimeProvenanceEntry[];
}

// ── 3. License Policy Classification ────────────────────────────────────────────────────────

const RESTRICTED_LICENSE_RE =
  /(evaluation|non-?commercial|restricted|proprietary|mixamo|internal[- ]only|no[- ]redistrib|all[- ]rights[- ]reserved)/i;

const KNOWN_REDISTRIBUTABLE_LICENSES = new Set([
  'MIT',
  'Apache-2.0',
  'CC0-1.0',
  'CC-BY-4.0',
  'CC-BY-SA-4.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'ISC',
  'Unlicense',
  'NVIDIA-Open-Model-License',
  'Project-Own',
]);

export interface LicenseCheckResult {
  allowed: boolean;
  redistributable: boolean;
  reason?: string;
}

export function checkLicenseAgainstPolicy(
  license: string | undefined,
  policy: MotionBankLicensePolicy = 'redistributable-only',
): LicenseCheckResult {
  const clean = (license ?? '').trim();
  if (!clean) {
    return {
      allowed: policy === 'internal-eval',
      redistributable: false,
      reason: 'missing license identifier',
    };
  }
  if (RESTRICTED_LICENSE_RE.test(clean)) {
    return {
      allowed: policy === 'internal-eval',
      redistributable: false,
      reason: `license "${clean}" prohibits redistribution`,
    };
  }
  const redistributable = KNOWN_REDISTRIBUTABLE_LICENSES.has(clean);
  if (!redistributable && policy === 'redistributable-only') {
    return {
      allowed: false,
      redistributable: false,
      reason: `license "${clean}" is not in the approved redistributable allowlist (${[...KNOWN_REDISTRIBUTABLE_LICENSES].join(', ')})`,
    };
  }
  return { allowed: true, redistributable };
}

// ── 4. Validators ───────────────────────────────────────────────────────────────────────────

export interface MotionBankValidationResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
  spec?: MotionBankSpec;
}

const VALID_RIGS = new Set<MotionPackRigProfile>(['mpfb-123', 'mpfb-57-fps', 'mixamo-22']);
const VALID_POLICIES = new Set<MotionBankLicensePolicy>(['redistributable-only', 'internal-eval']);
const VALID_ACTIVITY_MODES = new Set<MotionBankActivityMode>(['loop', 'oneshot', 'station', 'locomotion', 'pose']);
const VALID_INTERACTION_KINDS = new Set(['handoff_standing', 'handoff_seated', 'coupled_action']);
const VALID_HAND_MODES = new Set(['hold', 'support', 'reach', 'rest', 'release', 'free']);

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isVec2(v: unknown): v is [number, number] {
  return Array.isArray(v) && v.length === 2 && v.every((n) => typeof n === 'number' && Number.isFinite(n));
}

export function normalizeBankPackRef(ref: string | MotionBankPackRef): MotionBankPackRef {
  return typeof ref === 'string' ? { id: ref } : ref;
}

export function validateMotionBankSpec(raw: unknown): MotionBankValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!isRecord(raw)) {
    return { ok: false, errors: ['motion-bank/1 root must be a JSON object'], warnings };
  }
  if (raw.schema !== MOTION_BANK_SCHEMA) {
    errors.push(`schema must be "${MOTION_BANK_SCHEMA}", got ${JSON.stringify(raw.schema)}`);
  }
  if (!isNonEmptyString(raw.id)) {
    errors.push('id must be a non-empty string');
  }
  if (!isNonEmptyString(raw.version)) {
    errors.push('version must be a non-empty string');
  }
  if (raw.rig !== undefined && !VALID_RIGS.has(raw.rig as MotionPackRigProfile)) {
    errors.push(`rig must be one of mpfb-123 | mpfb-57-fps | mixamo-22, got ${JSON.stringify(raw.rig)}`);
  }
  if (raw.fps !== undefined && (typeof raw.fps !== 'number' || !Number.isFinite(raw.fps) || raw.fps <= 0)) {
    errors.push(`fps must be a positive number, got ${JSON.stringify(raw.fps)}`);
  }
  if (raw.licensePolicy !== undefined && !VALID_POLICIES.has(raw.licensePolicy as MotionBankLicensePolicy)) {
    errors.push(`licensePolicy must be "redistributable-only" or "internal-eval", got ${JSON.stringify(raw.licensePolicy)}`);
  }
  const policy: MotionBankLicensePolicy = (raw.licensePolicy as MotionBankLicensePolicy) ?? 'redistributable-only';

  const frameIds = new Set<string>();
  const bodyIds = new Set<string>();

  if (!isRecord(raw.frames) || Object.keys(raw.frames).length === 0) {
    errors.push('frames must be a non-empty object mapping frame IDs to frame definitions');
  } else {
    for (const [fid, fval] of Object.entries(raw.frames)) {
      frameIds.add(fid);
      if (!isRecord(fval)) {
        errors.push(`frames.${fid} must be an object`);
        continue;
      }
      if (!isNonEmptyString(fval.referenceGlb) && !isNonEmptyString(fval.referenceBody)) {
        errors.push(`frames.${fid} must set either referenceGlb or referenceBody`);
      }
      if (!Array.isArray(fval.packs) || fval.packs.length === 0) {
        errors.push(`frames.${fid}.packs must be a non-empty array of pack IDs or pack refs`);
      } else {
        const seenPack = new Set<string>();
        fval.packs.forEach((p, idx) => {
          if (typeof p === 'string') {
            if (!p.trim()) errors.push(`frames.${fid}.packs[${idx}] must be a non-empty string`);
            else if (seenPack.has(p)) errors.push(`frames.${fid}.packs[${idx}] duplicates pack id "${p}"`);
            else seenPack.add(p);
          } else if (isRecord(p)) {
            if (!isNonEmptyString(p.id)) errors.push(`frames.${fid}.packs[${idx}].id must be a non-empty string`);
            else if (seenPack.has(p.id)) errors.push(`frames.${fid}.packs[${idx}] duplicates pack id "${p.id}"`);
            else seenPack.add(p.id);
          } else {
            errors.push(`frames.${fid}.packs[${idx}] must be a string or object`);
          }
        });
      }
    }
  }

  if (raw.bodies !== undefined) {
    if (!isRecord(raw.bodies)) {
      errors.push('bodies must be an object');
    } else {
      for (const [bid, bval] of Object.entries(raw.bodies)) {
        bodyIds.add(bid);
        if (!isRecord(bval)) {
          errors.push(`bodies.${bid} must be an object`);
          continue;
        }
        if (!isNonEmptyString(bval.frame) || !frameIds.has(bval.frame)) {
          errors.push(`bodies.${bid}.frame references unknown frame ${JSON.stringify(bval.frame)}`);
        }
        if (!isNonEmptyString(bval.recipe) && !isNonEmptyString(bval.model)) {
          errors.push(`bodies.${bid} must set recipe or model`);
        }
        if (bval.license !== undefined) {
          const lc = checkLicenseAgainstPolicy(String(bval.license), policy);
          if (!lc.allowed) {
            errors.push(`bodies.${bid} violates licensePolicy (${policy}): ${lc.reason}`);
          }
        }
      }
    }
  }

  // Verify every frame's referenceBody points to a declared body on that same frame
  if (isRecord(raw.frames)) {
    for (const [fid, fval] of Object.entries(raw.frames)) {
      if (!isRecord(fval) || !isNonEmptyString(fval.referenceBody)) continue;
      if (!bodyIds.has(fval.referenceBody)) {
        errors.push(`frames.${fid}.referenceBody references unknown body "${fval.referenceBody}"`);
      } else if (isRecord(raw.bodies) && isRecord(raw.bodies[fval.referenceBody])) {
        const bFrame = (raw.bodies[fval.referenceBody] as Record<string, unknown>).frame;
        if (bFrame !== fid) {
          errors.push(`frames.${fid}.referenceBody "${fval.referenceBody}" belongs to frame ${JSON.stringify(bFrame)}, not "${fid}"`);
        }
      }
    }
  }

  if (raw.cast !== undefined) {
    if (!isRecord(raw.cast)) {
      errors.push('cast must be an object mapping character names to body IDs');
    } else {
      for (const [cname, bid] of Object.entries(raw.cast)) {
        if (!isNonEmptyString(bid) || !bodyIds.has(bid)) {
          errors.push(`cast.${cname} references unknown body ${JSON.stringify(bid)}`);
        }
      }
    }
  }

  const activityIds = new Set<string>();
  if (!isRecord(raw.activities) || Object.keys(raw.activities).length === 0) {
    errors.push('activities must be a non-empty object mapping domain activity IDs to activity bindings');
  } else {
    for (const [aid, aval] of Object.entries(raw.activities)) {
      activityIds.add(aid);
      if (!isRecord(aval)) {
        errors.push(`activities.${aid} must be an object`);
        continue;
      }
      if (!VALID_ACTIVITY_MODES.has(aval.mode as MotionBankActivityMode)) {
        errors.push(`activities.${aid}.mode invalid: ${JSON.stringify(aval.mode)}`);
      }
      if (aval.mode === 'station') {
        if (!isNonEmptyString(aval.loopClip) && !isNonEmptyString(aval.clip)) {
          errors.push(`activities.${aid} (mode=station) requires loopClip (or clip)`);
        }
      } else if (!isNonEmptyString(aval.clip)) {
        errors.push(`activities.${aid} (mode=${String(aval.mode)}) requires clip`);
      }
      if (aval.handIntents !== undefined) {
        if (!Array.isArray(aval.handIntents)) {
          errors.push(`activities.${aid}.handIntents must be an array`);
        } else {
          aval.handIntents.forEach((hi, idx) => {
            if (!isRecord(hi)) {
              errors.push(`activities.${aid}.handIntents[${idx}] must be an object`);
              return;
            }
            if (hi.side !== 'R' && hi.side !== 'L') {
              errors.push(`activities.${aid}.handIntents[${idx}].side must be "R" or "L"`);
            }
            if (!VALID_HAND_MODES.has(String(hi.mode))) {
              errors.push(`activities.${aid}.handIntents[${idx}].mode invalid: ${JSON.stringify(hi.mode)}`);
            }
          });
        }
      }
    }
  }

  if (raw.interactions !== undefined) {
    if (!isRecord(raw.interactions)) {
      errors.push('interactions must be an object');
    } else {
      for (const [iid, ival] of Object.entries(raw.interactions)) {
        if (!isRecord(ival)) {
          errors.push(`interactions.${iid} must be an object`);
          continue;
        }
        if (!VALID_INTERACTION_KINDS.has(String(ival.kind))) {
          errors.push(`interactions.${iid}.kind invalid: ${JSON.stringify(ival.kind)}`);
        }
        if (!isNonEmptyString(ival.giverActivity) || !activityIds.has(ival.giverActivity)) {
          errors.push(`interactions.${iid}.giverActivity references unknown activity ${JSON.stringify(ival.giverActivity)}`);
        }
        if (!isNonEmptyString(ival.receiverActivity) || !activityIds.has(ival.receiverActivity)) {
          errors.push(`interactions.${iid}.receiverActivity references unknown activity ${JSON.stringify(ival.receiverActivity)}`);
        }
        if (ival.refuseActivity !== undefined && (!isNonEmptyString(ival.refuseActivity) || !activityIds.has(ival.refuseActivity))) {
          errors.push(`interactions.${iid}.refuseActivity references unknown activity ${JSON.stringify(ival.refuseActivity)}`);
        }
        if (!isRecord(ival.formation)) {
          errors.push(`interactions.${iid}.formation must be an object`);
        } else {
          if (!isVec2(ival.formation.giverOffset)) errors.push(`interactions.${iid}.formation.giverOffset must be [x, z]`);
          if (!isVec2(ival.formation.receiverOffset)) errors.push(`interactions.${iid}.formation.receiverOffset must be [x, z]`);
          if (typeof ival.formation.propHeightM !== 'number' || !Number.isFinite(ival.formation.propHeightM)) {
            errors.push(`interactions.${iid}.formation.propHeightM must be a finite number`);
          }
        }
        if (!isRecord(ival.timing)) {
          errors.push(`interactions.${iid}.timing must be an object`);
        } else {
          const t = ival.timing;
          for (const k of ['contactStartNorm', 'transferNorm', 'contactEndNorm', 'secureSec']) {
            if (typeof t[k] !== 'number' || !Number.isFinite(t[k] as number)) {
              errors.push(`interactions.${iid}.timing.${k} must be a finite number`);
            }
          }
          if (
            typeof t.contactStartNorm === 'number' &&
            typeof t.transferNorm === 'number' &&
            typeof t.contactEndNorm === 'number' &&
            !(t.contactStartNorm <= t.transferNorm && t.transferNorm <= t.contactEndNorm)
          ) {
            errors.push(`interactions.${iid}.timing requires contactStartNorm <= transferNorm <= contactEndNorm`);
          }
        }
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    spec: errors.length === 0 ? (raw as unknown as MotionBankSpec) : undefined,
  };
}
