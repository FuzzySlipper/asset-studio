/**
 * Conformance-aware creature contract gap & motion auditor (`auditCreatureGlb`) for `@asset-studio/paracritter`.
 *
 * Reports conformance level (`adopted` vs `conformant`), an actionable contract gap report
 * (missing slots, chain lengths, IK legs, rest pose, axes, conversion plan), and `@asset-studio/motion`'s
 * full scale-normalized creature motion audit — emitting warnings with numbers rather than a hard reject
 * on adopted creatures until a project explicitly opts into `failOnAdoptedGait: true`.
 */
import { Vector3, type Bone } from 'three';
import {
  auditGlbAnimation,
  extractSkeletonFromGlbScene,
  getRigProfile,
  loadGlbAsset,
  resolveLegRuntimeIk,
  type AuditGlbReport,
  type AuditIssue,
  type CreatureFamilyId,
  type FootStyleId,
} from '@asset-studio/motion';
import type { CritterModel } from '../critter.js';
import type { CritterConformanceLevel } from '../kernel/types.js';
import {
  detectCreatureAdapter,
  extractRawGlbMetadata,
  parseCustomBoneMap,
  type CreatureBoneMapAdapter,
  type ResolvedCreatureAdapter,
} from './adapters.js';
import type { SourceCreatureManifest } from './adopt.js';

export interface ChainLengthGap {
  actual: number;
  min: number;
  max: number;
  status: 'ok' | 'short' | 'long';
}

export interface IkLegGap {
  id: string;
  kind: 'fore' | 'hind' | 'radial';
  side: 'l' | 'r' | 'c';
  status: 'ok' | 'partial' | 'missing';
  sourceChain: string[];
  canonicalChain: string[];
  missingBones: string[];
  bendJoint: string | null;
  restBendAngleDeg: number | null;
}

export interface UnmappedBoneGap {
  bone: string;
  rollupTarget: string | null;
  reason?: string;
}

export interface CreatureContractGapReport {
  missingRequiredSlots: string[];
  missingOptionalSlots: string[];
  unmappedSourceBones: UnmappedBoneGap[];
  chainLengths: Record<string, ChainLengthGap>;
  ikLegs: {
    expectedCount: number;
    resolvedCount: number;
    legs: IkLegGap[];
  };
  restPose: {
    grounded: boolean;
    minFootYM: number | null;
    facing: '+Z' | '-Z' | 'other';
    facingDotZ: number | null;
    facingOffsetDeg: number;
    originZMidM: number | null;
    originZLimitM: number;
    originZWithinLimit: boolean;
    hasRootBone: boolean;
    wingState: string;
    jawState: string;
  };
  axes: {
    up: string;
    forward: string;
    left: string;
    rootScale: [number, number, number];
    rootRotationDeg: number;
    matchesContract: boolean;
  };
  conversionSteps: string[];
}

export interface AuditCreatureOptions {
  /** Explicit built-in adapter name or alias (auto-detected if omitted). */
  adapter?: string;
  /** Explicit custom bone-map adapter (e.g. parsed from `--bone-map`). */
  boneMap?: CreatureBoneMapAdapter;
  /** Optional target contract family override (`quad-v1`, `avian-v1`, etc.). */
  targetRig?: CreatureFamilyId;
  /** Optional foot-style override. */
  footStyle?: FootStyleId;
  /** Optional single clip name filter. */
  clipName?: string;
  /** Sampling FPS (default `30`). */
  fps?: number;
  /** Force loop seam check on audited clips. */
  loop?: boolean;
  /** Optional source manifest (e.g. rusty-wandering `.manifest.json`) providing per-clip speed/plantsFeet hints. */
  sourceManifest?: SourceCreatureManifest | null;
  /**
   * When `true` on an `adopted` creature, escalate gait-family & foot-slide warnings to errors.
   * Defaults to `false` (adopted creatures emit warnings with numbers and are not hard-rejected).
   */
  failOnAdoptedGait?: boolean;
  /** Explicit conformance override (otherwise auto-detected from extras/bones/adapter). */
  conformance?: CritterConformanceLevel;
}

export interface CritterAdoptionAuditReport {
  ok: boolean;
  status: 'pass' | 'warn' | 'fail';
  conformance: CritterConformanceLevel;
  failOnAdoptedGait: boolean;
  targetFamily: CreatureFamilyId;
  adapter: {
    id: string;
    label: string;
    autoDetected: boolean;
    facingOffsetDeg: number;
    mappedBoneCount: number;
    unmappedBoneCount: number;
  };
  gaps: CreatureContractGapReport;
  motionAudit: AuditGlbReport;
  warnings: AuditIssue[];
  errors: AuditIssue[];
}

const r1 = (n: number): number => Math.round(n * 10) / 10;
const r3 = (n: number): number => Math.round(n * 1000) / 1000;

function computeJointBendAngleDeg(a: Vector3, b: Vector3, c: Vector3): number | null {
  const v1 = a.clone().sub(b);
  const v2 = c.clone().sub(b);
  if (v1.lengthSq() < 1e-8 || v2.lengthSq() < 1e-8) return null;
  const dot = Math.max(-1, Math.min(1, v1.normalize().dot(v2.normalize())));
  // Return flexion angle from straight line (0° = completely straight column, 45° = bent 45° from straight)
  const interiorDeg = (Math.acos(dot) * 180) / Math.PI;
  return r1(Math.max(0, 180 - interiorDeg));
}

function findRollupTargetForBone(
  bone: Bone,
  resolved: ResolvedCreatureAdapter,
  rawNameBySanitized: ReadonlyMap<string, string>,
): string | null {
  const raw = rawNameBySanitized.get(bone.name) ?? bone.name;
  const explicit = resolved.rollupToCanonical[bone.name] ?? resolved.rollupToCanonical[raw];
  if (explicit) return explicit;
  let cur = bone.parent;
  while (cur) {
    if ((cur as Bone).isBone) {
      const cRaw = rawNameBySanitized.get(cur.name) ?? cur.name;
      const mapped = resolved.srcToCanon[cur.name] ?? resolved.srcToCanon[cRaw];
      if (mapped) return mapped;
    }
    cur = cur.parent;
  }
  return null;
}

/**
 * Audit any conformant or foreign-rigged creature GLB against `creature-v1`, returning:
 * - conformance level (`adopted` | `conformant`),
 * - an actionable contract gap report with exact numbers, and
 * - the `@asset-studio/motion` creature motion audit (with gait-family and foot-slide checks
 *   applied as warnings on adopted creatures unless `failOnAdoptedGait: true`).
 */
export async function auditCreatureGlb(
  glbBuffer: ArrayBuffer,
  options: AuditCreatureOptions = {},
): Promise<CritterAdoptionAuditReport> {
  const rawMeta = extractRawGlbMetadata(glbBuffer);
  const loaded = await loadGlbAsset(glbBuffer, { skipTextures: true });
  loaded.scene.updateMatrixWorld(true);

  const extracted = extractSkeletonFromGlbScene(loaded.scene, loaded.skeletons, loaded.animations);
  if (!extracted || extracted.skeleton.bones.length === 0) {
    const emptyAudit = await auditGlbAnimation(glbBuffer, {
      targetRig: options.targetRig ?? 'quad-v1',
      fps: options.fps ?? 30,
    });
    return {
      ok: false,
      status: 'fail',
      conformance: options.conformance ?? 'adopted',
      failOnAdoptedGait: options.failOnAdoptedGait === true,
      targetFamily: options.targetRig ?? 'quad-v1',
      adapter: {
        id: 'none',
        label: 'No skeleton found',
        autoDetected: true,
        facingOffsetDeg: 0,
        mappedBoneCount: 0,
        unmappedBoneCount: 0,
      },
      gaps: {
        missingRequiredSlots: [...(getRigProfile(options.targetRig ?? 'quad-v1')?.requiredJoints ?? [])],
        missingOptionalSlots: [],
        unmappedSourceBones: [],
        chainLengths: {},
        ikLegs: { expectedCount: 0, resolvedCount: 0, legs: [] },
        restPose: {
          grounded: false,
          minFootYM: null,
          facing: 'other',
          facingDotZ: null,
          facingOffsetDeg: 0,
          originZMidM: null,
          originZLimitM: 0.005,
          originZWithinLimit: false,
          hasRootBone: false,
          wingState: 'none',
          jawState: 'closed',
        },
        axes: {
          up: '+Y',
          forward: 'unknown',
          left: 'unknown',
          rootScale: [1, 1, 1],
          rootRotationDeg: 0,
          matchesContract: false,
        },
        conversionSteps: ['Rig the mesh onto a creature-v1 skeleton before adopting or converting.'],
      },
      motionAudit: emptyAudit,
      warnings: emptyAudit.issues.filter((i) => i.severity === 'warn'),
      errors: emptyAudit.issues.filter((i) => i.severity === 'error'),
    };
  }

  const bones = extracted.skeleton.bones;
  const resolvedAdapter = detectCreatureAdapter(
    bones.map((b) => b.name),
    {
      adapter: options.adapter,
      boneMap: options.boneMap,
      rawNameBySanitized: rawMeta.rawNameBySanitized,
      conformanceHint: options.conformance ?? rawMeta.manifestFromExtras?.conformance,
    },
  );

  const conformance: CritterConformanceLevel =
    options.conformance ??
    (options.adapter || options.boneMap ? resolvedAdapter.conformance : rawMeta.manifestFromExtras?.conformance ?? resolvedAdapter.conformance);
  const failOnAdoptedGait = options.failOnAdoptedGait === true;
  const targetFamily: CreatureFamilyId = options.targetRig ?? resolvedAdapter.targetFamily;
  const footStyle: FootStyleId = options.footStyle ?? resolvedAdapter.footStyle;

  // Build canonical bone map lookup for gap analysis and aliased motion audit
  const boneAliases: Record<string, string> | undefined =
    conformance === 'adopted' && Object.keys(resolvedAdapter.srcToCanon).length > 0
      ? resolvedAdapter.srcToCanon
      : undefined;

  // Optional clip speed/plantsFeet hint from sourceManifest if auditing a single clip
  let clipSpeedMps: number | undefined;
  let plantsFeet: boolean | undefined;
  if (options.clipName && options.sourceManifest?.clips) {
    const key = Object.keys(options.sourceManifest.clips).find(
      (k) => k.toLowerCase() === options.clipName!.toLowerCase(),
    );
    const meta = key ? options.sourceManifest.clips[key] : undefined;
    if (meta) {
      if (typeof meta.speed === 'number' && meta.speed > 0) clipSpeedMps = meta.speed;
      if (typeof meta.plantsFeet === 'boolean') plantsFeet = meta.plantsFeet;
    }
  }

  // Run @asset-studio/motion's full creature motion audit with conformance policy & bone aliases
  const motionAudit = await auditGlbAnimation(glbBuffer, {
    targetRig: targetFamily,
    clipName: options.clipName,
    loop: options.loop,
    fps: options.fps ?? 30,
    footStyle,
    plantsFeet,
    clipSpeedMps,
    conformance,
    failOnAdoptedGait,
    boneAliases,
  });

  // Build detailed actionable contract gap report
  const profile = getRigProfile(targetFamily)!;
  const boneByName = new Map<string, Bone>();
  const boneByCanon = new Map<string, Bone>();
  for (const b of bones) {
    boneByName.set(b.name, b);
    const raw = rawMeta.rawNameBySanitized.get(b.name) ?? b.name;
    const canon = resolvedAdapter.srcToCanon[b.name] ?? resolvedAdapter.srcToCanon[raw] ?? raw;
    if (!boneByCanon.has(canon)) boneByCanon.set(canon, b);
  }
  const presentCanon = new Set(boneByCanon.keys());

  const missingRequiredSlots = profile.requiredJoints.filter((req) => !presentCanon.has(req));
  const missingOptionalSlots = profile.optionalJoints.filter((opt) => !presentCanon.has(opt));

  // Unmapped source bones with rollup target & adapter notes
  const unmappedSourceBones: UnmappedBoneGap[] = [];
  for (const b of bones) {
    const raw = rawMeta.rawNameBySanitized.get(b.name) ?? b.name;
    if (resolvedAdapter.srcToCanon[b.name] || resolvedAdapter.srcToCanon[raw]) continue;
    const rollupTarget = findRollupTargetForBone(b, resolvedAdapter, rawMeta.rawNameBySanitized);
    const noteHit = resolvedAdapter.adapter?.unmappedSourceBones?.find((u) =>
      u.pattern.toLowerCase().includes(raw.toLowerCase()),
    );
    unmappedSourceBones.push({
      bone: raw,
      rollupTarget,
      ...(noteHit ? { reason: noteHit.reason } : {}),
    });
  }

  // Chain lengths vs contract bounds
  const chainLengths: Record<string, ChainLengthGap> = {};
  for (const [cid, cspec] of Object.entries(profile.declaredChains)) {
    const suffix = cspec.side ? `_${cspec.side}` : '';
    const re = new RegExp(`^${cspec.stem}_(\\d{2})${suffix}$`);
    let count = 0;
    for (const cn of presentCanon) {
      if (re.test(cn)) count++;
    }
    const status: ChainLengthGap['status'] =
      count < cspec.min ? 'short' : count > cspec.max ? 'long' : 'ok';
    chainLengths[cid] = { actual: count, min: cspec.min, max: cspec.max, status };
  }

  // IK leg coverage & rest bend angles
  const ikLegsOut: IkLegGap[] = [];
  const pA = new Vector3();
  const pB = new Vector3();
  const pC = new Vector3();
  let minFootYM = Infinity;
  let resolvedCount = 0;

  for (const leg of profile.ikLegs) {
    const presentBones = leg.bones.filter((bn) => presentCanon.has(bn));
    if (leg.kind === 'radial' && presentBones.length === 0) continue;

    const missingBones = leg.requiredBones.filter((bn) => !presentCanon.has(bn));
    const ik = resolveLegRuntimeIk(leg, footStyle, presentCanon);
    const sourceChain = presentBones.map((cn) => {
      const b = boneByCanon.get(cn);
      return b ? rawMeta.rawNameBySanitized.get(b.name) ?? b.name : cn;
    });

    let restBendAngleDeg: number | null = null;
    if (ik) {
      resolvedCount++;
      const b0 = boneByCanon.get(ik.chain[0]);
      const b1 = boneByCanon.get(ik.chain[1]);
      const b2 = boneByCanon.get(ik.chain[2]);
      if (b0 && b1 && b2) {
        b0.getWorldPosition(pA);
        b1.getWorldPosition(pB);
        b2.getWorldPosition(pC);
        restBendAngleDeg = computeJointBendAngleDeg(pA, pB, pC);
      }
      const contactBone =
        boneByCanon.get(leg.leaf) ??
        boneByCanon.get(ik.groundContactBone) ??
        boneByCanon.get(ik.chain[2]);
      if (contactBone) {
        contactBone.getWorldPosition(pA);
        if (pA.y < minFootYM) minFootYM = pA.y;
      }
    }

    const status: IkLegGap['status'] =
      ik && missingBones.length === 0 ? 'ok' : presentBones.length >= 2 ? 'partial' : 'missing';

    ikLegsOut.push({
      id: leg.id,
      kind: leg.kind,
      side: leg.side,
      status,
      sourceChain,
      canonicalChain: presentBones,
      missingBones,
      bendJoint: ik?.bendJoint ?? null,
      restBendAngleDeg,
    });
  }

  // Rest pose & axes summary
  const facingDotZ = motionAudit.armature.facingDotZ;
  const facing: '+Z' | '-Z' | 'other' =
    facingDotZ !== null && facingDotZ >= 0.5
      ? '+Z'
      : facingDotZ !== null && facingDotZ <= -0.5
        ? '-Z'
        : Math.abs(resolvedAdapter.facingOffsetDeg % 360) === 180
          ? '-Z'
          : 'other';
  const originZMidM = motionAudit.creature?.originZMidM ?? null;
  const originZLimitM = 0.005;
  const originZWithinLimit = originZMidM !== null ? Math.abs(originZMidM) <= originZLimitM : true;
  const hasRootBone = presentCanon.has('root');
  const rootScale = motionAudit.armature.rootScale;
  const rootRotationDeg = motionAudit.armature.rootRotationDeg;
  const unitScale =
    Math.abs(rootScale[0] - 1) <= 0.02 &&
    Math.abs(rootScale[1] - 1) <= 0.02 &&
    Math.abs(rootScale[2] - 1) <= 0.02;
  const matchesContractAxes = facing === '+Z' && unitScale && rootRotationDeg <= 2;

  const wingState = [...presentCanon].some((n) => n.startsWith('wing_')) ? 'spread' : 'none';
  const jawState = 'closed';

  // Build actionable conversion cost / plan
  const conversionSteps: string[] = [];
  if (conformance === 'adopted') {
    if (!unitScale) {
      conversionSteps.push(
        `Normalize non-unit armature root scale [${rootScale.join(', ')}] to [1, 1, 1] metres.`,
      );
    }
    if (facing === '-Z' || Math.abs(resolvedAdapter.facingOffsetDeg % 360) === 180) {
      conversionSteps.push('Rotate armature and mesh +180° about Y (-Z -> +Z canonical forward).');
    }
    if (!hasRootBone) {
      conversionSteps.push('Synthesize canonical root bone at (0, 0, 0) parented above pelvis.');
    }
    if (originZMidM !== null && !originZWithinLimit) {
      conversionSteps.push(
        `Translate mesh, rest skeleton, and root tracks along Z by ${r3(-originZMidM)} m so |z_mid| <= 5 mm (currently ${r3(originZMidM)} m).`,
      );
    }
    if (resolvedAdapter.mappedCount > 0) {
      conversionSteps.push(
        `Re-skeleton & rename ${resolvedAdapter.mappedCount} bone(s) onto ${targetFamily} via adapter "${resolvedAdapter.adapterId}" while carrying mesh skin weights.`,
      );
    }
    const synthMissing = missingRequiredSlots.filter((s) => s !== 'root');
    if (synthMissing.length > 0) {
      conversionSteps.push(`Synthesize missing required contract bone(s): ${synthMissing.join(', ')}.`);
    }
    if (unmappedSourceBones.length > 0) {
      conversionSteps.push(
        `Roll up ${unmappedSourceBones.length} unmapped source bone(s) onto mapped canonical parent weights.`,
      );
    }
    if (loaded.animations.length > 0) {
      conversionSteps.push(
        `Retarget & foot-replant ${loaded.animations.length} clip(s) onto ${targetFamily} and write conformant paracritter-manifest/1.`,
      );
    }
  }

  const gaps: CreatureContractGapReport = {
    missingRequiredSlots,
    missingOptionalSlots,
    unmappedSourceBones,
    chainLengths,
    ikLegs: {
      expectedCount: profile.ikLegs.filter((l) => l.kind !== 'radial').length || ikLegsOut.length,
      resolvedCount,
      legs: ikLegsOut,
    },
    restPose: {
      grounded: Number.isFinite(minFootYM) ? Math.abs(minFootYM) < 0.25 : true,
      minFootYM: Number.isFinite(minFootYM) ? r3(minFootYM) : null,
      facing,
      facingDotZ,
      facingOffsetDeg: resolvedAdapter.facingOffsetDeg,
      originZMidM,
      originZLimitM,
      originZWithinLimit,
      hasRootBone,
      wingState,
      jawState,
    },
    axes: {
      up: '+Y',
      forward: facing === '-Z' ? '-Z' : facing === '+Z' ? '+Z' : 'other',
      left: facing === '-Z' ? '-X' : '+X',
      rootScale,
      rootRotationDeg,
      matchesContract: matchesContractAxes,
    },
    conversionSteps,
  };

  // Consolidate warnings & errors (gap findings emitted as warnings on adopted creatures)
  const allIssues: AuditIssue[] = [...motionAudit.issues];
  if (conformance === 'adopted' && unmappedSourceBones.length > 0) {
    allIssues.push({
      severity: 'warn',
      code: 'unmapped-source-bones',
      message: `${unmappedSourceBones.length} source bone(s) have no direct ${targetFamily} slot (${unmappedSourceBones.slice(0, 5).map((u) => u.bone).join(', ')}${unmappedSourceBones.length > 5 ? '…' : ''}); weights will roll up to parent on convert`,
    });
  }
  const shortChains = Object.entries(chainLengths).filter(([, v]) => v.status === 'short');
  for (const [cid, info] of shortChains) {
    if (!allIssues.some((i) => i.code === 'chain-under-min' && i.message.includes(`"${cid}"`))) {
      allIssues.push({
        severity: conformance === 'adopted' ? 'warn' : 'error',
        code: 'chain-under-min',
        message: `Chain "${cid}" has ${info.actual} segment(s) (contract min ${info.min} for ${targetFamily})`,
      });
    }
  }

  const warnings = allIssues.filter((i) => i.severity === 'warn');
  const errors = allIssues.filter((i) => i.severity === 'error');
  const ok = errors.length === 0;
  const status: 'pass' | 'warn' | 'fail' = errors.length > 0 ? 'fail' : warnings.length > 0 ? 'warn' : 'pass';

  return {
    ok,
    status,
    conformance,
    failOnAdoptedGait,
    targetFamily,
    adapter: {
      id: resolvedAdapter.adapterId,
      label: resolvedAdapter.label,
      autoDetected: resolvedAdapter.autoDetected,
      facingOffsetDeg: resolvedAdapter.facingOffsetDeg,
      mappedBoneCount: resolvedAdapter.mappedCount,
      unmappedBoneCount: resolvedAdapter.unmappedSourceBones.length,
    },
    gaps,
    motionAudit,
    warnings,
    errors,
  };
}

export interface AuditLiveCritterOptions {
  /** Optional single clip name to audit (omitting audits all bundled clips on the critter). */
  clipName?: string;
  /** Sampling FPS (default `30`). */
  fps?: number;
  /** Force loop seam check on audited clips. */
  loop?: boolean;
  /** Escalate adopted gait warnings to errors (default `false`). */
  failOnAdoptedGait?: boolean;
}

/**
 * Run the canonical conformance-aware `#11906` + `#11909` creature audit directly on a live
 * browser/Node `CritterModel` (zero server required).
 */
export async function auditLiveCritter(
  critter: CritterModel,
  options: AuditLiveCritterOptions = {},
): Promise<CritterAdoptionAuditReport> {
  const clipsToExport = options.clipName
    ? (() => {
        const found = critter.getClip(options.clipName);
        return found ? [found] : [];
      })()
    : undefined;

  const glb = await critter.exportGLB({
    bakePattern: false,
    ...(clipsToExport ? { animations: clipsToExport } : {}),
  });

  const caps = critter.capabilities;
  const rawAdapterId =
    critter.manifest.provenance?.adapter ??
    (caps.rigProfile.startsWith('adopted:') ? caps.rigProfile.slice('adopted:'.length) : undefined);

  const customBoneMap: CreatureBoneMapAdapter | undefined =
    caps.conformance === 'adopted' && caps.boneMap && Object.keys(caps.boneMap).length > 0
      ? parseCustomBoneMap({
          id: rawAdapterId || `adopted:${critter.species}`,
          label: `Adopted ${critter.species}`,
          targetFamily: caps.family as CreatureFamilyId,
          facingOffsetDeg: caps.facingOffsetDeg ?? (caps.restPose.facing === '-Z' ? 180 : 0),
          boneMap: { ...caps.boneMap },
        })
      : undefined;

  return auditCreatureGlb(glb, {
    targetRig: caps.family as CreatureFamilyId,
    footStyle: caps.footStyle?.front !== 'none' ? caps.footStyle?.front : caps.footStyle?.hind !== 'none' ? caps.footStyle?.hind : undefined,
    conformance: caps.conformance,
    ...(customBoneMap ? { boneMap: customBoneMap } : {}),
    ...(options.clipName ? { clipName: options.clipName } : {}),
    fps: options.fps ?? 30,
    ...(typeof options.loop === 'boolean' ? { loop: options.loop } : {}),
    failOnAdoptedGait: options.failOnAdoptedGait === true,
  });
}
