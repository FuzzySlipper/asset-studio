/**
 * Declarative Motion Pack (`motion-pack/1`) and Golden Seed Library (`motion-seed-library/1`)
 * schemas and validators for the Motion Foundry production pipeline.
 *
 * - `motion-pack/1` describes a full profession/NPC animation pack (e.g. `blacksmith.pack.json`,
 *   `villager_social.pack.json`) that `studio motion build-pack` executes end-to-end: auto prop
 *   grip fitting, topological clip generation/bake/capture/retarget with incremental caching,
 *   Clip Finisher passes, strict humanoid + prop-orientation audit gate, multi-clip GLB merge,
 *   and optional 2x2 multi-angle critique renders.
 * - `motion-seed-library/1` indexes reusable, verified village-life seeds, station specs,
 *   capture recipes, and starter profession packs in `docs/motion/library/index.json`.
 *
 * Pure TypeScript, zero-server embedding invariant compliant.
 */
import type {
  CanonicalHubStanceId,
  MotionSequenceSegment,
  Vec3Tuple,
} from './foundry-schemas.js';
import type { PropAuditRole } from './prop-audit.js';
import type { Side } from './types.js';

export const MOTION_PACK_SCHEMA = 'motion-pack/1' as const;
export const MOTION_SEED_LIBRARY_SCHEMA = 'motion-seed-library/1' as const;

export type MotionPackRigProfile = 'ue5-core-82' | 'ue5-fps-72' | 'mpfb-123' | 'mpfb-57-fps' | 'mixamo-22';

// ── 1. Declarative Pack Schema (`motion-pack/1`) ────────────────────────────────────────────

export interface MotionPackPropSpec {
  /** Built-in proxy preset (`hammer`, `tongs`, `axe`, `sword`, `dagger`, `pistol`, `rifle`). */
  preset?: string;
  /** Optional relative/absolute prop mesh GLB path (overrides `preset`). */
  glb?: string;
  /** Hand holding the prop (`R` or `L`). */
  hand: Side;
  /** Grip recipe (`axe`, `dagger`, `sword`, `staff`, `torch`, `pistol`, `rifle`, ...). */
  recipe?: string;
  /**
   * `'auto'` (default) runs `studio motion grip` against the target `--reference-rig` and caches
   * `<out-dir>/props/<key>.weapon-rig.json`. Otherwise a path to an authored `weapon-rig/1` JSON.
   */
  weaponRig?: 'auto' | string;
  pick?: Vec3Tuple;
  handleAxis?: string;
  muzzleAxis?: string;
  stop?: string;
  slide?: number;
  depth?: number;
  roll?: number;
  pitch?: number;
  flip?: boolean;
  flipEdge?: boolean;
  length?: number;
  /** Semantic role for `auditMountedProps` (`auto` | `strike` | `hold` | `aim`). */
  role?: PropAuditRole;
}

export type MotionPackClipSource =
  | {
      kind: 'seed';
      /** Seed ID from `docs/motion/library/index.json` (e.g. `blacksmith.forge_strike_loop`). */
      seedId: string;
      /** Optional target seat height in metres to auto-fit seated specs to each frame's rest proportions. */
      seatHeightM?: number;
      /** Optional local path override (e.g. pre-captured `.smpl.npz` or pre-baked `.glb`). */
      fromSmplNpz?: string;
      ingestDir?: string;
      host?: string;
      seeds?: number[];
      model?: string;
      startPoseFromClip?: string;
      startPoseTimeSec?: number;
      endPoseFromClip?: string;
      endPoseTimeSec?: number;
    }
  | {
      kind: 'spec';
      /** Path to `motion-spec/1` JSON (resolved relative to pack file or repo root). */
      path: string;
      strict?: boolean;
      keepDigitsNeutral?: boolean;
      /** Optional target seat height in metres to auto-fit seated specs to each frame's rest proportions. */
      seatHeightM?: number;
    }
  | {
      kind: 'capture';
      /** Local video file path. */
      video?: string;
      /** Curated public video URL (cached on demand under `<out-dir>/downloads/`). */
      videoUrl?: string;
      /** Pre-extracted `.smpl.npz` / `hmr4d_results.pt` converted locally without GPU. */
      fromSmplNpz?: string;
      /** Pre-run GVHMR output directory (`result.json` + `*.soma.json`). */
      ingestDir?: string;
      startSec?: number;
      endSec?: number;
      staticCam?: boolean;
      smoothHz?: number;
      alignFacing?: '+Z' | 'none';
      yawOffsetDeg?: number;
      groundClearanceM?: number;
      centerMode?: 'auto' | 'mean' | 'initial' | 'none';
      host?: string;
    }
  | {
      kind: 'kimodo';
      /** Path to `motion-choreo/1` JSON. */
      choreo: string;
      model?: string;
      seeds?: number[];
      host?: string;
      ingestDir?: string;
      /** Optional clip ID in this pack whose frame seeds `startPoseFrom`. */
      startPoseFromClip?: string;
      startPoseTimeSec?: number;
      /** Optional clip ID in this pack whose frame seeds `endPoseFrom`. */
      endPoseFromClip?: string;
      endPoseTimeSec?: number;
    }
  | {
      kind: 'glb';
      /** Path to source `.glb`, `.bvh`, or `.soma.json` to retarget onto the pack rig. */
      path: string;
      clip?: string;
      canonical?: boolean;
      handPose?: 'auto' | 'relaxed' | 'source' | 'neutral';
    };

export interface MotionPackFinishSpec {
  /** Explicitly toggle Clip Finisher (defaults to `true` when any finish option is set). */
  enabled?: boolean;
  loop?: boolean;
  loopBlendSec?: number;
  loopTravel?: 'auto' | 'in_place' | 'locomotion';
  hubIn?: CanonicalHubStanceId | string;
  hubOut?: CanonicalHubStanceId | string;
  hubBlendSec?: number;
  hubSnapFingers?: boolean;
  hubSnapLegs?: boolean;
  /** How far a pinned leg may stretch, as a share of its length (0.985 keeps knees bent by 20 degrees). Default: as straight as the motion has it. */
  legStretch?: number;
  /** Rolling-contact foot pinning & fitted-sole grounding (default `true` unless `upperBody`). */
  pinFeet?: boolean;
  useMarksContacts?: boolean;
  upperBody?: boolean;
  rootOffset?: Vec3Tuple;
  /** Soft arm IK + tool orientation pins (exact `studio motion finish --hand-pin` syntax). */
  handPins?: string[];
  twoHandLock?: string;
  propCarry?: string;
  /** Automatically pass bound prop `weapon-rig/1` files to `--finger-rig`/`--weapon-rig` (default `true`). */
  lockPropFingers?: boolean;
}

export interface MotionPackHandLayerRef {
  path: string;
  as?: string;
}

export interface MotionPackAuditSpec {
  /** Escalate humanoid smoothness / foot-slide / loop warnings to errors (default `true`). */
  strictHumanoid?: boolean;
  /** Force loop seam checks (defaults to `finish.loop`). */
  loop?: boolean;
  clipSpeedMps?: number;
  impactTimesSec?: number[];
  propTarget?: Vec3Tuple;
  /** Run 6-check mounted prop orientation & clearance audit when props are bound (default `true`). */
  auditProps?: boolean;
  /** Allow audit warnings without failing the pack gate (default `true`). */
  allowWarn?: boolean;
  /** Expected posture regime (`'standing'` default, `'kneel'`, or `'prone'`). */
  poseKind?: 'standing' | 'kneel' | 'prone';
  /** Downgrade foot-below-floor and skinned-foot-penetration violations to `info`. */
  floorClipExempt?: boolean;
}

export interface MotionPackCritiqueSpec {
  video?: boolean;
  loopCycles?: number;
  views?: string;
  size?: number;
  diagnostics?: boolean;
}

export interface MotionPackClipSpec {
  /** Unique clip slug within the pack (used by `--only`, `dependsOn`, and cache dirs). */
  id: string;
  /** Output clip name stored in the merged `<packId>.glb` and `.marks.json`. */
  name: string;
  description?: string;
  /** Optional clip IDs in this pack that must finish before this clip builds. */
  dependsOn?: string[];
  source: MotionPackClipSource;
  /** Optional target seat height in metres (shorthand for `source.seatHeightM` on spec/seed clips). */
  seatHeightM?: number;
  /** Optional clip-level station override (`"none"` clears the pack-level station). */
  station?: string;
  /** Map of hand side (`R`/`L`) to prop key declared in `pack.props`. */
  props?: Partial<Record<Side, string>>;
  finish?: MotionPackFinishSpec;
  handLayers?: MotionPackHandLayerRef[];
  audit?: MotionPackAuditSpec;
  critique?: MotionPackCritiqueSpec;
}

export interface MotionPackSequenceSpec {
  id: string;
  name: string;
  station?: string;
  props?: Partial<Record<Side, string>>;
  segments: MotionSequenceSegment[];
}

export interface MotionPackSpec {
  schema: typeof MOTION_PACK_SCHEMA;
  id: string;
  version?: string;
  description?: string;
  rig?: MotionPackRigProfile;
  fps?: number;
  /** Built-in station ID (`anvil_work`, `workbench_standing`, `chair_table`, `crate_2h`) or path. */
  station?: string;
  props?: Record<string, MotionPackPropSpec>;
  clips: MotionPackClipSpec[];
  sequences?: MotionPackSequenceSpec[];
}

// ── 2. Golden Seed Library Schema (`motion-seed-library/1`) ─────────────────────────────────

export type MotionSeedCategory =
  | 'craft'
  | 'locomotion'
  | 'social'
  | 'carry'
  | 'idle'
  | 'hand_layer'
  | 'combat';

export type MotionSeedQuality = 'golden' | 'verified' | 'template';

export type MotionSeedPosture = 'upright' | 'seated' | 'kneeling' | 'hunched' | 'additive';

export interface MotionSeedSourceSpec {
  kind: 'spec' | 'kimodo' | 'capture_recipe' | 'hand_layer' | 'glb';
  /** Repo-relative path to `.motion.json`, `.choreo.json`, `.hand.json`, `.soma.json`, `.bvh`, or `.glb`. */
  path?: string;
  /** For `capture_recipe`: curated public video source URL + recommended capture settings. */
  videoUrl?: string;
  license?: string;
  attribution?: string;
  startSec?: number;
  endSec?: number;
  fps?: number;
  staticCam?: boolean;
  smoothHz?: number;
  alignFacing?: '+Z' | 'none';
  yawOffsetDeg?: number;
}

export interface MotionSeedEntry {
  id: string;
  label: string;
  category: MotionSeedCategory;
  quality: MotionSeedQuality;
  /** True when the seed can build 100% locally without a GPU or network fetch. */
  offlineReady: boolean;
  posture: MotionSeedPosture;
  durationSec?: number;
  loop?: boolean;
  hubIn?: CanonicalHubStanceId | string;
  hubOut?: CanonicalHubStanceId | string;
  station?: string;
  props?: Partial<Record<Side, string>>;
  source: MotionSeedSourceSpec;
  recommendedFinish?: MotionPackFinishSpec;
  recommendedAudit?: MotionPackAuditSpec;
  captureNotes?: string;
  verifiedMetrics?: Record<string, number | string | boolean>;
  tags: string[];
}

export interface MotionSeedStationEntry {
  id: string;
  label: string;
  path?: string;
  workSurfaceHeightM: number;
  hubIn?: string;
  hubOut?: string;
  props?: Partial<Record<Side, string>>;
  description: string;
  tags: string[];
}

export interface MotionSeedPackEntry {
  id: string;
  label: string;
  path: string;
  offlineReady: boolean;
  clipCount: number;
  station?: string;
  description: string;
  tags: string[];
}

export interface MotionSeedLibraryDocument {
  schema: typeof MOTION_SEED_LIBRARY_SCHEMA;
  version: string;
  updatedAt?: string;
  description?: string;
  captureGuidePath?: string;
  stations: MotionSeedStationEntry[];
  packs: MotionSeedPackEntry[];
  seeds: MotionSeedEntry[];
}

// ── 3. Validators & Topological Dependency Ordering ─────────────────────────────────────────

function isVec3(v: unknown): v is Vec3Tuple {
  return Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === 'number' && Number.isFinite(n));
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

const VALID_RIGS = new Set(['ue5-core-82', 'ue5-fps-72', 'mpfb-123', 'mpfb-57-fps', 'mixamo-22']);
const VALID_SIDES = new Set(['L', 'R']);
const VALID_SEED_CATEGORIES = new Set<MotionSeedCategory>([
  'craft',
  'locomotion',
  'social',
  'carry',
  'idle',
  'hand_layer',
  'combat',
]);
const VALID_SEED_QUALITIES = new Set<MotionSeedQuality>(['golden', 'verified', 'template']);
const VALID_SEED_POSTURES = new Set<MotionSeedPosture>(['upright', 'seated', 'kneeling', 'hunched', 'additive']);

/**
 * Compute all implicit and explicit dependency clip IDs for a clip (`dependsOn` plus
 * `startPoseFromClip` / `endPoseFromClip` references on `kimodo` / `seed` sources).
 */
export function collectPackClipDependencies(clip: MotionPackClipSpec): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (id?: string) => {
    const t = typeof id === 'string' ? id.trim() : '';
    if (!t || seen.has(t)) return;
    seen.add(t);
    out.push(t);
  };
  if (Array.isArray(clip.dependsOn)) {
    for (const d of clip.dependsOn) add(d);
  }
  if (clip.source && (clip.source.kind === 'kimodo' || clip.source.kind === 'seed')) {
    add(clip.source.startPoseFromClip);
    add(clip.source.endPoseFromClip);
  }
  return out;
}

/**
 * Deterministic topological sort (Kahn's algorithm preserving declaration order among ready clips).
 * Returns `{ ok: false, cycle }` if a dependency cycle exists.
 */
export function topoSortPackClips(clips: readonly MotionPackClipSpec[]): {
  ok: boolean;
  order: MotionPackClipSpec[];
  cycle?: string[];
} {
  const indexById = new Map<string, number>();
  const clipById = new Map<string, MotionPackClipSpec>();
  for (let i = 0; i < clips.length; i++) {
    indexById.set(clips[i].id, i);
    clipById.set(clips[i].id, clips[i]);
  }

  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const c of clips) {
    inDegree.set(c.id, 0);
    dependents.set(c.id, []);
  }

  for (const c of clips) {
    const deps = collectPackClipDependencies(c);
    for (const d of deps) {
      if (!clipById.has(d)) continue;
      inDegree.set(c.id, (inDegree.get(c.id) ?? 0) + 1);
      dependents.get(d)!.push(c.id);
    }
  }

  const ready: string[] = [];
  for (const c of clips) {
    if ((inDegree.get(c.id) ?? 0) === 0) ready.push(c.id);
  }

  const order: MotionPackClipSpec[] = [];
  while (ready.length > 0) {
    // Pick lowest declaration index for deterministic ordering
    let bestIdx = 0;
    for (let i = 1; i < ready.length; i++) {
      if ((indexById.get(ready[i]) ?? 0) < (indexById.get(ready[bestIdx]) ?? 0)) {
        bestIdx = i;
      }
    }
    const id = ready.splice(bestIdx, 1)[0];
    order.push(clipById.get(id)!);
    for (const nextId of dependents.get(id) ?? []) {
      const deg = (inDegree.get(nextId) ?? 0) - 1;
      inDegree.set(nextId, deg);
      if (deg === 0) ready.push(nextId);
    }
  }

  if (order.length !== clips.length) {
    const remaining = clips.filter((c) => (inDegree.get(c.id) ?? 0) > 0).map((c) => c.id);
    return { ok: false, order: [], cycle: remaining };
  }
  return { ok: true, order };
}

export function validateMotionPackSpec(raw: unknown): {
  ok: boolean;
  errors: string[];
  spec?: MotionPackSpec;
} {
  const errors: string[] = [];
  if (!raw || typeof raw !== 'object') {
    return { ok: false, errors: ['motion-pack/1 must be a JSON object'] };
  }
  const obj = raw as Record<string, unknown>;
  if (obj.schema !== MOTION_PACK_SCHEMA) {
    errors.push(`expected schema "${MOTION_PACK_SCHEMA}", got ${JSON.stringify(obj.schema)}`);
  }
  if (!isNonEmptyString(obj.id)) {
    errors.push('motion-pack/1 requires non-empty string "id"');
  }
  if (obj.rig !== undefined && (!isNonEmptyString(obj.rig) || !VALID_RIGS.has(obj.rig))) {
    errors.push(`invalid rig ${JSON.stringify(obj.rig)} (expected ue5-core-82 | ue5-fps-72 | mpfb-123 | mpfb-57-fps | mixamo-22)`);
  }
  if (obj.fps !== undefined && (typeof obj.fps !== 'number' || !Number.isFinite(obj.fps) || obj.fps <= 0)) {
    errors.push('"fps" must be a positive number');
  }

  const declaredProps = new Set<string>();
  if (obj.props !== undefined) {
    if (!obj.props || typeof obj.props !== 'object' || Array.isArray(obj.props)) {
      errors.push('"props" must be an object mapping prop key -> prop spec');
    } else {
      for (const [key, val] of Object.entries(obj.props as Record<string, unknown>)) {
        declaredProps.add(key);
        if (!val || typeof val !== 'object' || Array.isArray(val)) {
          errors.push(`props.${key} must be an object`);
          continue;
        }
        const ps = val as Record<string, unknown>;
        if (!isNonEmptyString(ps.preset) && !isNonEmptyString(ps.glb)) {
          errors.push(`props.${key} requires either "preset" or "glb"`);
        }
        if (!isNonEmptyString(ps.hand) || !VALID_SIDES.has(ps.hand)) {
          errors.push(`props.${key}.hand must be "R" or "L"`);
        }
        if (ps.pick !== undefined && !isVec3(ps.pick)) {
          errors.push(`props.${key}.pick must be [x,y,z]`);
        }
      }
    }
  }

  const clipIds = new Set<string>();
  const clipNames = new Set<string>();
  const clipsArr: MotionPackClipSpec[] = [];

  if (!Array.isArray(obj.clips) || obj.clips.length === 0) {
    errors.push('motion-pack/1 requires a non-empty "clips" array');
  } else {
    for (let i = 0; i < obj.clips.length; i++) {
      const c = obj.clips[i] as Record<string, unknown>;
      const prefix = `clips[${i}]`;
      if (!c || typeof c !== 'object' || Array.isArray(c)) {
        errors.push(`${prefix} must be an object`);
        continue;
      }
      if (!isNonEmptyString(c.id)) {
        errors.push(`${prefix}.id must be a non-empty string`);
      } else if (clipIds.has(c.id)) {
        errors.push(`duplicate clip id ${JSON.stringify(c.id)}`);
      } else {
        clipIds.add(c.id);
      }

      if (!isNonEmptyString(c.name)) {
        errors.push(`${prefix}.name must be a non-empty string`);
      } else if (clipNames.has(c.name)) {
        errors.push(`duplicate clip name ${JSON.stringify(c.name)}`);
      } else {
        clipNames.add(c.name);
      }

      const src = c.source as Record<string, unknown> | undefined;
      if (!src || typeof src !== 'object' || Array.isArray(src)) {
        errors.push(`${prefix}.source must be an object`);
      } else {
        switch (src.kind) {
          case 'seed':
            if (!isNonEmptyString(src.seedId)) errors.push(`${prefix}.source.seedId is required for kind "seed"`);
            break;
          case 'spec':
            if (!isNonEmptyString(src.path)) errors.push(`${prefix}.source.path is required for kind "spec"`);
            break;
          case 'capture':
            if (
              !isNonEmptyString(src.video) &&
              !isNonEmptyString(src.videoUrl) &&
              !isNonEmptyString(src.fromSmplNpz) &&
              !isNonEmptyString(src.ingestDir)
            ) {
              errors.push(`${prefix}.source (capture) requires one of video, videoUrl, fromSmplNpz, or ingestDir`);
            }
            break;
          case 'kimodo':
            if (!isNonEmptyString(src.choreo)) errors.push(`${prefix}.source.choreo is required for kind "kimodo"`);
            break;
          case 'glb':
            if (!isNonEmptyString(src.path)) errors.push(`${prefix}.source.path is required for kind "glb"`);
            break;
          default:
            errors.push(`${prefix}.source.kind must be seed | spec | capture | kimodo | glb, got ${JSON.stringify(src.kind)}`);
        }
      }

      if (c.props !== undefined) {
        if (!c.props || typeof c.props !== 'object' || Array.isArray(c.props)) {
          errors.push(`${prefix}.props must be an object mapping R/L -> prop key`);
        } else {
          for (const [side, propKey] of Object.entries(c.props as Record<string, unknown>)) {
            if (!VALID_SIDES.has(side)) {
              errors.push(`${prefix}.props key ${JSON.stringify(side)} must be "R" or "L"`);
            }
            if (!isNonEmptyString(propKey)) {
              errors.push(`${prefix}.props.${side} must be a non-empty prop key`);
            } else if (!declaredProps.has(propKey)) {
              errors.push(`${prefix}.props.${side} references unknown prop ${JSON.stringify(propKey)}`);
            }
          }
        }
      }

      if (c.finish && typeof c.finish === 'object') {
        const fin = c.finish as Record<string, unknown>;
        if (fin.rootOffset !== undefined && !isVec3(fin.rootOffset)) {
          errors.push(`${prefix}.finish.rootOffset must be [x,y,z]`);
        }
        if (fin.handPins !== undefined && (!Array.isArray(fin.handPins) || !fin.handPins.every(isNonEmptyString))) {
          errors.push(`${prefix}.finish.handPins must be string[]`);
        }
      }

      if (c.audit && typeof c.audit === 'object') {
        const aud = c.audit as Record<string, unknown>;
        if (aud.propTarget !== undefined && !isVec3(aud.propTarget)) {
          errors.push(`${prefix}.audit.propTarget must be [x,y,z]`);
        }
        if (
          aud.impactTimesSec !== undefined &&
          (!Array.isArray(aud.impactTimesSec) || !aud.impactTimesSec.every((n) => typeof n === 'number' && Number.isFinite(n)))
        ) {
          errors.push(`${prefix}.audit.impactTimesSec must be number[]`);
        }
        if (
          aud.poseKind !== undefined &&
          aud.poseKind !== 'standing' &&
          aud.poseKind !== 'kneel' &&
          aud.poseKind !== 'prone'
        ) {
          errors.push(`${prefix}.audit.poseKind must be "standing" | "kneel" | "prone"`);
        }
      }

      clipsArr.push(c as unknown as MotionPackClipSpec);
    }

    // Validate cross-clip references and DAG acyclicity
    for (let i = 0; i < clipsArr.length; i++) {
      const c = clipsArr[i];
      if (!isNonEmptyString(c.id)) continue;
      for (const dep of collectPackClipDependencies(c)) {
        if (dep === c.id) {
          errors.push(`clips[${i}] (${c.id}) cannot depend on itself`);
        } else if (!clipIds.has(dep)) {
          errors.push(`clips[${i}] (${c.id}) references unknown dependency clip ${JSON.stringify(dep)}`);
        }
      }
    }

    if (errors.length === 0) {
      const topo = topoSortPackClips(clipsArr);
      if (!topo.ok) {
        errors.push(`clip dependency cycle detected involving: ${(topo.cycle ?? []).join(', ')}`);
      }
    }
  }

  if (obj.sequences !== undefined) {
    if (!Array.isArray(obj.sequences)) {
      errors.push('"sequences" must be an array');
    } else {
      const seqIds = new Set<string>();
      for (let i = 0; i < obj.sequences.length; i++) {
        const s = obj.sequences[i] as Record<string, unknown>;
        const prefix = `sequences[${i}]`;
        if (!s || typeof s !== 'object' || Array.isArray(s)) {
          errors.push(`${prefix} must be an object`);
          continue;
        }
        if (!isNonEmptyString(s.id)) errors.push(`${prefix}.id must be a non-empty string`);
        else if (seqIds.has(s.id)) errors.push(`duplicate sequence id ${JSON.stringify(s.id)}`);
        else seqIds.add(s.id);

        if (!isNonEmptyString(s.name)) errors.push(`${prefix}.name must be a non-empty string`);
        if (s.props && typeof s.props === 'object') {
          for (const [side, propKey] of Object.entries(s.props as Record<string, unknown>)) {
            if (!VALID_SIDES.has(side)) errors.push(`${prefix}.props key ${JSON.stringify(side)} must be "R" or "L"`);
            if (!isNonEmptyString(propKey) || !declaredProps.has(propKey)) {
              errors.push(`${prefix}.props.${side} references unknown prop ${JSON.stringify(propKey)}`);
            }
          }
        }
        if (!Array.isArray(s.segments) || s.segments.length === 0) {
          errors.push(`${prefix}.segments must be a non-empty array`);
        } else {
          for (let j = 0; j < s.segments.length; j++) {
            const seg = s.segments[j] as Record<string, unknown>;
            if (!seg || !isNonEmptyString(seg.clip)) {
              errors.push(`${prefix}.segments[${j}].clip must be a non-empty string`);
            } else if (!clipNames.has(seg.clip) && !isNonEmptyString(seg.glb)) {
              errors.push(`${prefix}.segments[${j}].clip ${JSON.stringify(seg.clip)} does not match any clip name in pack`);
            }
          }
        }
      }
    }
  }

  return errors.length === 0
    ? { ok: true, errors: [], spec: raw as MotionPackSpec }
    : { ok: false, errors };
}

export function validateMotionSeedLibrary(raw: unknown): {
  ok: boolean;
  errors: string[];
  doc?: MotionSeedLibraryDocument;
} {
  const errors: string[] = [];
  if (!raw || typeof raw !== 'object') {
    return { ok: false, errors: ['motion-seed-library/1 must be a JSON object'] };
  }
  const obj = raw as Record<string, unknown>;
  if (obj.schema !== MOTION_SEED_LIBRARY_SCHEMA) {
    errors.push(`expected schema "${MOTION_SEED_LIBRARY_SCHEMA}", got ${JSON.stringify(obj.schema)}`);
  }
  if (!isNonEmptyString(obj.version)) {
    errors.push('motion-seed-library/1 requires non-empty string "version"');
  }
  if (!Array.isArray(obj.stations)) {
    errors.push('motion-seed-library/1 requires "stations" array');
  }
  if (!Array.isArray(obj.packs)) {
    errors.push('motion-seed-library/1 requires "packs" array');
  }
  if (!Array.isArray(obj.seeds) || obj.seeds.length === 0) {
    errors.push('motion-seed-library/1 requires non-empty "seeds" array');
  } else {
    const ids = new Set<string>();
    for (let i = 0; i < obj.seeds.length; i++) {
      const s = obj.seeds[i] as Record<string, unknown>;
      const prefix = `seeds[${i}]`;
      if (!s || typeof s !== 'object' || Array.isArray(s)) {
        errors.push(`${prefix} must be an object`);
        continue;
      }
      if (!isNonEmptyString(s.id)) errors.push(`${prefix}.id must be a non-empty string`);
      else if (ids.has(s.id)) errors.push(`duplicate seed id ${JSON.stringify(s.id)}`);
      else ids.add(s.id);

      if (!isNonEmptyString(s.label)) errors.push(`${prefix}.label must be a non-empty string`);
      if (!VALID_SEED_CATEGORIES.has(s.category as MotionSeedCategory)) {
        errors.push(`${prefix}.category invalid: ${JSON.stringify(s.category)}`);
      }
      if (!VALID_SEED_QUALITIES.has(s.quality as MotionSeedQuality)) {
        errors.push(`${prefix}.quality invalid: ${JSON.stringify(s.quality)}`);
      }
      if (!VALID_SEED_POSTURES.has(s.posture as MotionSeedPosture)) {
        errors.push(`${prefix}.posture invalid: ${JSON.stringify(s.posture)}`);
      }
      if (typeof s.offlineReady !== 'boolean') {
        errors.push(`${prefix}.offlineReady must be boolean`);
      }
      const src = s.source as Record<string, unknown> | undefined;
      if (!src || typeof src !== 'object') {
        errors.push(`${prefix}.source must be an object`);
      } else if (src.kind === 'capture_recipe') {
        if (!isNonEmptyString(src.videoUrl) && !isNonEmptyString(src.path)) {
          errors.push(`${prefix}.source (capture_recipe) requires videoUrl or path`);
        }
      } else if (src.kind === 'spec' || src.kind === 'kimodo' || src.kind === 'hand_layer' || src.kind === 'glb') {
        if (!isNonEmptyString(src.path)) {
          errors.push(`${prefix}.source (${src.kind}) requires path`);
        }
      } else {
        errors.push(`${prefix}.source.kind invalid: ${JSON.stringify(src.kind)}`);
      }
      if (!Array.isArray(s.tags) || !s.tags.every(isNonEmptyString)) {
        errors.push(`${prefix}.tags must be string[]`);
      }
    }
  }

  return errors.length === 0
    ? { ok: true, errors: [], doc: raw as MotionSeedLibraryDocument }
    : { ok: false, errors };
}
