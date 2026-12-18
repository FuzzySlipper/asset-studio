/**
 * Foreign-rigged creature conversion to `conformant` `creature-v1` (`convertCreatureGlbToConformant`).
 *
 * Re-skeletons an adopted/foreign GLB onto the canonical `creature-v1` contract:
 * 1. Runs a baseline `before` audit (conformance level, gaps, and motion metrics).
 * 2. Builds a clean canonical `creature-v1` skeleton (`+Y` up, `+Z` forward, `+X` left, metres,
 *    `root` at `(0, 0, 0)`, `|z_mid| <= 5 mm`), synthesizing any missing required slots.
 * 3. Transfers every `SkinnedMesh` (geometry, normals, UVs, materials) onto the canonical skeleton,
 *    remapping vertex skin weights with parent-chain rollup for unmapped source bones and top-4
 *    renormalization for Rusty Engine admission.
 * 4. Retargets & foot-replants selected/all animation clips onto the canonical skeleton.
 * 5. Exports a conformant binary GLB carrying `rigProfile`, `conformance: 'conformant'`, and
 *    `paracritterManifest`, then runs a post-conversion `after` creature audit and returns a
 *    structured before/after report.
 */
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import {
  BufferAttribute,
  BufferGeometry,
  Matrix3,
  Matrix4,
  MeshStandardMaterial,
  Quaternion,
  SkinnedMesh,
  Vector3,
  type AnimationClip,
  type Bone,
  type Material,
  type Skeleton,
} from 'three';
import {
  auditGlbAnimation,
  buildConformantTargetFromMappedSource,
  buildParacritterManifest,
  detectSourceCreatureConvention,
  extractSkeletonFromGlbScene,
  getRigProfile,
  loadGlbAsset,
  measureCreatureSupportMetrics,
  patchGlbExtras,
  retargetCreatureClip,
  type AuditGlbReport,
  type CreatureBakedClipInfo,
  type CreatureFamilyId,
  type CreaturePostureMode,
  type FootStyleId,
} from '@asset-studio/motion';
import { decodePngToRgba, extractBaseColorPngFromGlb } from '../export.js';
import type { CritterManifest, SpeciesBasePaintData, SpeciesPack } from '../kernel/types.js';
import {
  detectCreatureAdapter,
  extractRawGlbMetadata,
  toMotionBoneMapOverride,
  type CreatureBoneMapAdapter,
  type ResolvedCreatureAdapter,
} from './adapters.js';
import { adoptCreatureGlb, type SourceCreatureManifest } from './adopt.js';
import { auditCreatureGlb, type CritterAdoptionAuditReport } from './audit.js';

export interface ConvertCreatureOptions {
  /** Target conformance level (only `'conformant'` is currently supported). */
  to?: 'conformant';
  /** Optional species ID slug for the converted manifest/GLB. */
  species?: string;
  /** Optional explicit built-in adapter name or alias (auto-detected if omitted). */
  adapter?: string;
  /** Optional custom bone-map adapter (e.g. parsed from `--bone-map`). */
  boneMap?: CreatureBoneMapAdapter;
  /** Optional target contract family override (`quad-v1`, `avian-v1`, etc.). */
  targetRig?: CreatureFamilyId;
  /** Optional foot-style override (`digitigrade` | `unguligrade` | `plantigrade` | `graviportal`). */
  footStyle?: FootStyleId;
  /** Optional single clip name or list of clip names to retarget (default: all clips in GLB). */
  clips?: readonly string[];
  /** Optional companion clip GLB buffers (merged with embedded clips before retargeting). */
  extraClipGlbs?: readonly ArrayBuffer[];
  /** Optional source manifest (e.g. rusty-wandering `.manifest.json`) for per-clip loop/plantsFeet/speed hints. */
  sourceManifest?: SourceCreatureManifest | null;
  /** Sampling FPS for retargeted clips and audits (default `30`). */
  fps?: number;
  /** Enable contract-driven 2-bone leg IK foot re-planting (default `true`). */
  replantFeet?: boolean;
  /** Optional source filename/label for provenance. */
  sourceLabel?: string;
  /** Also build a conformant `SpeciesPack` for `.aspack` persistence (default `false`). */
  buildPack?: boolean;
}

export interface ConvertedClipReport {
  name: string;
  manifestId: string;
  seconds: number;
  loops: boolean;
  plantsFeet: boolean;
  speed: number;
  mappedBoneCount: number;
  replanted: boolean;
  footSlideBeforePctS: number;
  footSlideAfterPctS: number;
  afterAuditOk: boolean;
  afterAuditStatus: 'pass' | 'warn' | 'fail';
  afterPenetrationMm?: number;
  afterStanceSweep?: string;
  afterIkBend?: string;
}

export interface ConvertCreatureResult {
  ok: boolean;
  species: string;
  family: CreatureFamilyId;
  footStyle: FootStyleId;
  glb: ArrayBuffer;
  manifest: CritterManifest;
  pack?: SpeciesPack;
  transforms: {
    adapterId: string;
    facingRotationDeg: number;
    worldOffsetM: [number, number, number];
    sourceBoneCount: number;
    targetBoneCount: number;
    renamedBones: Array<{ from: string; to: string }>;
    synthesizedBones: string[];
    rolledUpBones: Array<{ from: string; to: string }>;
    skinnedMeshCount: number;
    vertexCount: number;
    triangleCount: number;
    clipsRetargeted: number;
  };
  clips: ConvertedClipReport[];
  before: {
    conformance: string;
    status: 'pass' | 'warn' | 'fail';
    missingRequiredSlots: string[];
    originZMidM: number | null;
    facingDotZ: number | null;
    warningCount: number;
    errorCount: number;
    audit: CritterAdoptionAuditReport;
  };
  after: {
    conformance: 'conformant';
    ok: boolean;
    status: 'pass' | 'warn' | 'fail';
    missingRequiredSlots: string[];
    originZMidM: number | null;
    facingDotZ: number | null;
    warningCount: number;
    errorCount: number;
    audit: AuditGlbReport;
  };
}

const r3 = (n: number): number => Math.round(n * 1000) / 1000;

function sanitizeSpeciesId(raw: string): string {
  const clean = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return clean || 'converted-creature';
}

function sanitizeClipId(raw: string): string {
  const clean = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^[_-]+|[_-]+$/g, '');
  return clean || 'clip';
}

function inferDefaultPosture(family: string, footStyle: string): CreaturePostureMode {
  if (family === 'avian-v1') return 'bipedal';
  if (family === 'flyer-v1') return 'aerial';
  if (family === 'serpent-v1') return 'serpentine';
  if (family === 'arachnid-v1' || family === 'polypod-v1') return 'radial';
  if (footStyle === 'graviportal' || footStyle === 'unguligrade') return 'columnar';
  return 'parasagittal';
}

function inferClipFlags(name: string): { loops: boolean; plantsFeet: boolean } {
  const loops = /loop|idle|stand|walk|run|trot|canter|gallop|graze|alert|sneak|stalk|swim|slither|flap|glide/i.test(name);
  const plantsFeet = !/die|death|jump|bolt|swim|flap|glide|takeoff|land|fall|sit|lie|sleep|rear/i.test(name);
  return { loops, plantsFeet };
}

function resolveTargetBoneIndexForSource(
  sb: Bone,
  resolved: ResolvedCreatureAdapter,
  rawNameBySanitized: ReadonlyMap<string, string>,
  targetIdxByName: ReadonlyMap<string, number>,
): { targetIdx: number; targetName: string; kind: 'direct' | 'rollup' | 'fallback' } {
  const raw = rawNameBySanitized.get(sb.name) ?? sb.name;
  const directCanon = resolved.srcToCanon[sb.name] ?? resolved.srcToCanon[raw];
  if (directCanon && targetIdxByName.has(directCanon)) {
    return { targetIdx: targetIdxByName.get(directCanon)!, targetName: directCanon, kind: 'direct' };
  }
  const explicitRollup = resolved.rollupToCanonical[sb.name] ?? resolved.rollupToCanonical[raw];
  if (explicitRollup && targetIdxByName.has(explicitRollup)) {
    return { targetIdx: targetIdxByName.get(explicitRollup)!, targetName: explicitRollup, kind: 'rollup' };
  }
  // Walk source parent chain until hitting a mapped canonical bone
  let cur = sb.parent;
  while (cur) {
    if ((cur as Bone).isBone) {
      const cRaw = rawNameBySanitized.get(cur.name) ?? cur.name;
      const mapped =
        resolved.srcToCanon[cur.name] ??
        resolved.srcToCanon[cRaw] ??
        resolved.rollupToCanonical[cur.name] ??
        resolved.rollupToCanonical[cRaw];
      if (mapped && targetIdxByName.has(mapped)) {
        return { targetIdx: targetIdxByName.get(mapped)!, targetName: mapped, kind: 'rollup' };
      }
    }
    cur = cur.parent;
  }
  const fallbackName = targetIdxByName.has('pelvis') ? 'pelvis' : [...targetIdxByName.keys()][0] ?? 'root';
  return { targetIdx: targetIdxByName.get(fallbackName) ?? 0, targetName: fallbackName, kind: 'fallback' };
}

function cloneMaterialForExport(mat: Material | Material[]): Material {
  const src = Array.isArray(mat) ? mat[0] : mat;
  if (src && (src as MeshStandardMaterial).isMeshStandardMaterial) {
    const std = src as MeshStandardMaterial;
    return new MeshStandardMaterial({
      name: std.name || 'creature_mat',
      color: std.color.clone(),
      roughness: std.roughness,
      metalness: std.metalness,
      side: std.side,
      transparent: std.transparent,
      opacity: std.opacity,
      ...(std.map ? { map: std.map } : {}),
      ...(std.normalMap ? { normalMap: std.normalMap } : {}),
      ...(std.roughnessMap ? { roughnessMap: std.roughnessMap } : {}),
    });
  }
  return new MeshStandardMaterial({ name: 'creature_mat', color: 0xb8b2a8, roughness: 0.78, metalness: 0.0 });
}

function transferSkinnedMeshToConformant(
  srcMesh: SkinnedMesh,
  targetSkeleton: Skeleton,
  targetIdxByName: ReadonlyMap<string, number>,
  resolved: ResolvedCreatureAdapter,
  rawNameBySanitized: ReadonlyMap<string, string>,
  facingQ: Quaternion,
  worldOffset: Vector3,
): { mesh: SkinnedMesh; vertexCount: number; triangleCount: number } | null {
  const srcGeom = srcMesh.geometry;
  const posAttr = srcGeom.getAttribute('position');
  if (!posAttr || posAttr.count === 0) return null;

  const skBones = srcMesh.skeleton?.bones ?? [];
  const boneRemap = new Int32Array(skBones.length);
  for (let i = 0; i < skBones.length; i++) {
    boneRemap[i] = resolveTargetBoneIndexForSource(
      skBones[i],
      resolved,
      rawNameBySanitized,
      targetIdxByName,
    ).targetIdx;
  }

  const count = posAttr.count;
  const outPos = new Float32Array(count * 3);
  const normAttr = srcGeom.getAttribute('normal');
  const outNorm = normAttr ? new Float32Array(count * 3) : null;
  const bindMat = srcMesh.matrixWorld;
  const normalMat = new Matrix3().getNormalMatrix(bindMat);
  const tmpV = new Vector3();
  const tmpN = new Vector3();

  for (let v = 0; v < count; v++) {
    tmpV.set(posAttr.getX(v), posAttr.getY(v), posAttr.getZ(v)).applyMatrix4(bindMat);
    tmpV.applyQuaternion(facingQ).add(worldOffset);
    outPos[v * 3] = tmpV.x;
    outPos[v * 3 + 1] = tmpV.y;
    outPos[v * 3 + 2] = tmpV.z;

    if (normAttr && outNorm) {
      tmpN.set(normAttr.getX(v), normAttr.getY(v), normAttr.getZ(v)).applyMatrix3(normalMat);
      tmpN.applyQuaternion(facingQ).normalize();
      outNorm[v * 3] = tmpN.x;
      outNorm[v * 3 + 1] = tmpN.y;
      outNorm[v * 3 + 2] = tmpN.z;
    }
  }

  // Remap skin weights with rollup accumulation & top-4 renormalization
  const idx0 = srcGeom.getAttribute('skinIndex');
  const w0 = srcGeom.getAttribute('skinWeight');
  const idx1 = srcGeom.getAttribute('JOINTS_1') ?? srcGeom.getAttribute('skinIndex1');
  const w1 = srcGeom.getAttribute('WEIGHTS_1') ?? srcGeom.getAttribute('skinWeight1');
  const outIdx = new Uint16Array(count * 4);
  const outW = new Float32Array(count * 4);
  const pairs: Array<[number, number]> = [];
  const fallbackRootIdx = targetIdxByName.get('pelvis') ?? 0;

  for (let v = 0; v < count; v++) {
    pairs.length = 0;
    if (idx0 && w0) {
      const n0 = Math.min(4, idx0.itemSize);
      for (let k = 0; k < n0; k++) {
        const wt = w0.getComponent(v, k);
        if (wt > 0) {
          const sIdx = Math.max(0, Math.round(idx0.getComponent(v, k)));
          const tIdx = sIdx < boneRemap.length ? boneRemap[sIdx] : fallbackRootIdx;
          pairs.push([tIdx, wt]);
        }
      }
    }
    if (idx1 && w1) {
      const n1 = Math.min(4, idx1.itemSize);
      for (let k = 0; k < n1; k++) {
        const wt = w1.getComponent(v, k);
        if (wt > 0) {
          const sIdx = Math.max(0, Math.round(idx1.getComponent(v, k)));
          const tIdx = sIdx < boneRemap.length ? boneRemap[sIdx] : fallbackRootIdx;
          pairs.push([tIdx, wt]);
        }
      }
    }
    if (pairs.length > 1) {
      for (let i = 0; i < pairs.length; i++) {
        for (let j = pairs.length - 1; j > i; j--) {
          if (pairs[j][0] === pairs[i][0]) {
            pairs[i][1] += pairs[j][1];
            pairs.splice(j, 1);
          }
        }
      }
      pairs.sort((a, b) => b[1] - a[1]);
    }
    const take = Math.min(4, pairs.length);
    let sum = 0;
    for (let k = 0; k < take; k++) sum += pairs[k][1];
    const base = v * 4;
    if (take === 0 || sum <= 1e-8) {
      outIdx[base] = fallbackRootIdx;
      outW[base] = 1;
    } else {
      const inv = 1 / sum;
      for (let k = 0; k < take; k++) {
        outIdx[base + k] = pairs[k][0];
        outW[base + k] = pairs[k][1] * inv;
      }
    }
  }

  const outGeom = new BufferGeometry();
  outGeom.setAttribute('position', new BufferAttribute(outPos, 3));
  if (outNorm) {
    outGeom.setAttribute('normal', new BufferAttribute(outNorm, 3));
  }
  const uvAttr = srcGeom.getAttribute('uv');
  if (uvAttr) {
    outGeom.setAttribute('uv', uvAttr.clone());
  }
  const colorAttr = srcGeom.getAttribute('color');
  if (colorAttr) {
    outGeom.setAttribute('color', colorAttr.clone());
  }
  outGeom.setAttribute('skinIndex', new BufferAttribute(outIdx, 4));
  outGeom.setAttribute('skinWeight', new BufferAttribute(outW, 4));

  let triangleCount = 0;
  const idxAttr = srcGeom.getIndex();
  if (idxAttr && idxAttr.count >= 3) {
    outGeom.setIndex(idxAttr.clone());
    triangleCount = Math.floor(idxAttr.count / 3);
  } else if (count >= 3 && count % 3 === 0) {
    triangleCount = Math.floor(count / 3);
  }
  if (!outNorm && triangleCount > 0) {
    outGeom.computeVertexNormals();
  }

  const outMesh = new SkinnedMesh(outGeom, cloneMaterialForExport(srcMesh.material));
  outMesh.name = srcMesh.name || 'creature_body';
  outMesh.bind(targetSkeleton, new Matrix4());
  return { mesh: outMesh, vertexCount: count, triangleCount };
}

/**
 * Convert a foreign-rigged creature GLB onto the canonical `creature-v1` rig contract,
 * transferring mesh geometry & skin weights, retargeting/foot-replanting clips, and running
 * a full before/after audit.
 */
export async function convertCreatureGlbToConformant(
  glbBuffer: ArrayBuffer,
  options: ConvertCreatureOptions = {},
): Promise<ConvertCreatureResult> {
  if (options.to && options.to !== 'conformant') {
    throw new Error(`Unsupported convert target "${options.to}" (expected "conformant")`);
  }

  const fps = options.fps && options.fps > 0 ? options.fps : 30;
  const replantFeet = options.replantFeet ?? true;

  // 1. Baseline before-audit (adopted policy)
  const beforeAudit = await auditCreatureGlb(glbBuffer, {
    adapter: options.adapter,
    boneMap: options.boneMap,
    targetRig: options.targetRig,
    footStyle: options.footStyle,
    sourceManifest: options.sourceManifest,
    fps,
  });

  // 2. Load source scene & extract skeleton/meshes/clips
  const rawMeta = extractRawGlbMetadata(glbBuffer);
  const loaded = await loadGlbAsset(glbBuffer, { skipTextures: true });
  loaded.scene.updateMatrixWorld(true);

  const extracted = extractSkeletonFromGlbScene(loaded.scene, loaded.skeletons, loaded.animations);
  if (!extracted || extracted.skeleton.bones.length === 0) {
    throw new Error('convertCreatureGlbToConformant: GLB contains no skeleton');
  }
  const srcSkeleton = extracted.skeleton;

  const resolvedAdapter = detectCreatureAdapter(
    srcSkeleton.bones.map((b) => b.name),
    {
      adapter: options.adapter,
      boneMap: options.boneMap,
      rawNameBySanitized: rawMeta.rawNameBySanitized,
      conformanceHint: rawMeta.manifestFromExtras?.conformance,
    },
  );
  const targetFamily: CreatureFamilyId = options.targetRig ?? resolvedAdapter.targetFamily;
  const footStyle: FootStyleId = options.footStyle ?? resolvedAdapter.footStyle;
  const profile = getRigProfile(targetFamily);
  if (!profile || profile.kind !== 'creature') {
    throw new Error(`Unknown creature target family "${targetFamily}"`);
  }

  const boneMapOverride = toMotionBoneMapOverride(resolvedAdapter);
  const motionMatch = detectSourceCreatureConvention(
    srcSkeleton.bones,
    resolvedAdapter.adapterId,
    boneMapOverride,
  );

  // 3. Build canonical creature-v1 target skeleton
  const builtTarget = buildConformantTargetFromMappedSource(srcSkeleton, motionMatch, profile);
  const { root: targetRoot, skeleton: targetSkeleton, bones: targetBones, worldOffset, facingRotY } = builtTarget;
  const facingQ = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), facingRotY);

  // Check if lowest converted mesh vertices dip below y = 0; if so, lift both mesh and non-root skeleton children
  let minTransformedMeshY = Infinity;
  const tmpCheck = new Vector3();
  for (const sm of loaded.skinnedMeshes) {
    const pa = sm.geometry.getAttribute('position');
    if (!pa) continue;
    for (let v = 0; v < pa.count; v++) {
      tmpCheck.set(pa.getX(v), pa.getY(v), pa.getZ(v)).applyMatrix4(sm.matrixWorld);
      tmpCheck.applyQuaternion(facingQ).add(worldOffset);
      if (tmpCheck.y < minTransformedMeshY) minTransformedMeshY = tmpCheck.y;
    }
  }
  if (Number.isFinite(minTransformedMeshY) && minTransformedMeshY < -0.002) {
    const liftY = -minTransformedMeshY + 0.001;
    worldOffset.y += liftY;
    const rootBone = targetBones.find((b) => b.name === 'root');
    if (rootBone) {
      for (const child of rootBone.children) {
        child.position.y += liftY;
      }
    }
    targetRoot.updateMatrixWorld(true);
    targetSkeleton.calculateInverses();
  }

  const targetIdxByName = new Map<string, number>();
  for (let i = 0; i < targetBones.length; i++) targetIdxByName.set(targetBones[i].name, i);

  // Record renamed, synthesized, and rolled-up bones for the conversion report
  const renamedBones: Array<{ from: string; to: string }> = [];
  const rolledUpBones: Array<{ from: string; to: string }> = [];
  const mappedTargets = new Set<string>();
  for (const sb of srcSkeleton.bones) {
    const raw = rawMeta.rawNameBySanitized.get(sb.name) ?? sb.name;
    const res = resolveTargetBoneIndexForSource(sb, resolvedAdapter, rawMeta.rawNameBySanitized, targetIdxByName);
    if (res.kind === 'direct') {
      mappedTargets.add(res.targetName);
      if (raw !== res.targetName) renamedBones.push({ from: raw, to: res.targetName });
    } else {
      rolledUpBones.push({ from: raw, to: res.targetName });
    }
  }
  const synthesizedBones = targetBones
    .map((b) => b.name)
    .filter((name) => !mappedTargets.has(name));

  // 4. Transfer all SkinnedMeshes onto the conformant skeleton
  const transferredMeshes: SkinnedMesh[] = [];
  let totalVertices = 0;
  let totalTriangles = 0;
  for (const sm of loaded.skinnedMeshes) {
    const tr = transferSkinnedMeshToConformant(
      sm,
      targetSkeleton,
      targetIdxByName,
      resolvedAdapter,
      rawMeta.rawNameBySanitized,
      facingQ,
      worldOffset,
    );
    if (tr) {
      targetRoot.add(tr.mesh);
      transferredMeshes.push(tr.mesh);
      totalVertices += tr.vertexCount;
      totalTriangles += tr.triangleCount;
    }
  }
  targetRoot.updateMatrixWorld(true);

  // 5. Gather and retarget selected animation clips onto targetSkeleton
  const allClips: AnimationClip[] = [...loaded.animations];
  const seenClipNames = new Set(allClips.map((c) => c.name.toLowerCase()));
  if (options.extraClipGlbs) {
    for (const extraBuf of options.extraClipGlbs) {
      const extraLoaded = await loadGlbAsset(extraBuf, { skipTextures: true });
      for (const c of extraLoaded.animations) {
        if (!seenClipNames.has(c.name.toLowerCase())) {
          allClips.push(c);
          seenClipNames.add(c.name.toLowerCase());
        }
      }
    }
  }

  let selectedClips = allClips;
  if (options.clips && options.clips.length > 0) {
    const want = new Set(options.clips.map((c) => c.trim().toLowerCase()).filter(Boolean));
    selectedClips = allClips.filter((c) => want.has(c.name.toLowerCase()));
    if (selectedClips.length === 0) {
      throw new Error(
        `convertCreatureGlbToConformant: none of requested clips [${options.clips.join(', ')}] matched (available: ${allClips.map((c) => c.name).join(', ') || 'none'})`,
      );
    }
  }

  const srcClipMetaLower = new Map<string, NonNullable<SourceCreatureManifest['clips']>[string]>();
  for (const [k, v] of Object.entries(options.sourceManifest?.clips ?? {})) {
    srcClipMetaLower.set(k.toLowerCase(), v);
    srcClipMetaLower.set(sanitizeClipId(k), v);
  }

  const retargetedClips: AnimationClip[] = [];
  const bakedClipInfos: CreatureBakedClipInfo[] = [];
  const clipReports: ConvertedClipReport[] = [];

  for (const srcClip of selectedClips) {
    const cid = sanitizeClipId(srcClip.name);
    const meta = srcClipMetaLower.get(srcClip.name.toLowerCase()) ?? srcClipMetaLower.get(cid);
    const inferred = inferClipFlags(srcClip.name);
    const loops = typeof meta?.loops === 'boolean' ? meta.loops : inferred.loops;
    const plantsFeet = typeof meta?.plantsFeet === 'boolean' ? meta.plantsFeet : inferred.plantsFeet;
    const clipSpeedMps = typeof meta?.speed === 'number' && meta.speed > 0 ? meta.speed : undefined;

    const rt = retargetCreatureClip(srcSkeleton, srcClip, {
      targetRig: targetFamily,
      targetSkeleton,
      sourceConvention: resolvedAdapter.adapterId,
      boneMapOverride,
      footStyle,
      fps,
      replantFeet,
      plantsFeet,
      loop: loops,
      clipSpeedMps,
      clipName: cid,
    });

    retargetedClips.push(rt.clip);
    const seconds = Math.max(0.001, Number((rt.clip.duration || srcClip.duration || 1.0).toFixed(3)));
    const speed =
      rt.footSlideAfter.slideFreeSpeedMps > 0
        ? rt.footSlideAfter.slideFreeSpeedMps
        : rt.footSlideBefore.slideFreeSpeedMps;
    const frameCount = Math.max(2, Math.round(seconds * fps) + 1);

    bakedClipInfos.push({
      id: cid,
      kind: meta?.gait ?? cid,
      clip: rt.clip,
      seconds,
      fps,
      frameCount,
      loops,
      plantsFeet,
      speed,
      breathingScaleStripped: true,
    });

    clipReports.push({
      name: srcClip.name,
      manifestId: cid,
      seconds,
      loops,
      plantsFeet,
      speed,
      mappedBoneCount: rt.mappedBoneCount,
      replanted: rt.replanted,
      footSlideBeforePctS: rt.footSlideBefore.slideMaxPctS,
      footSlideAfterPctS: rt.footSlideAfter.slideMaxPctS,
      afterAuditOk: true,
      afterAuditStatus: 'pass',
    });
  }

  // 6. Build conformant paracritter-manifest/1
  const speciesId = sanitizeSpeciesId(
    options.species ??
      options.sourceManifest?.species ??
      (options.sourceLabel ? options.sourceLabel.replace(/\.glb$/i, '') : '') ??
      'converted-creature',
  );
  const support = measureCreatureSupportMetrics(profile, targetBones, footStyle);
  const builtManifest = buildParacritterManifest({
    family: targetFamily,
    species: speciesId,
    backend: 'paracritter-convert',
    footStyle,
    posture: inferDefaultPosture(targetFamily, footStyle),
    bones: targetBones,
    support,
    clips: bakedClipInfos,
  });

  const manifest: CritterManifest = {
    ...builtManifest,
    rigProfile: targetFamily,
    conformance: 'conformant',
    provenance: {
      source: options.sourceLabel ?? 'converted-glb',
      generator: 'paracritter-convert',
      adapter: resolvedAdapter.adapterId,
    },
  };

  // 7. Export binary GLB
  const rawGlb = await new Promise<ArrayBuffer>((resolve, reject) => {
    const exporter = new GLTFExporter();
    exporter.parse(
      targetRoot,
      (res) => {
        if (res instanceof ArrayBuffer) resolve(res);
        else reject(new Error('GLTFExporter returned JSON; expected binary GLB'));
      },
      (err) => reject(err instanceof Error ? err : new Error(String(err))),
      {
        binary: true,
        onlyVisible: false,
        animations: retargetedClips,
      },
    );
  });

  // Dispose temporary geometries/materials created for export
  for (const tm of transferredMeshes) {
    tm.geometry.dispose();
    const mats = Array.isArray(tm.material) ? tm.material : [tm.material];
    for (const m of mats) m.dispose();
  }
  targetSkeleton.dispose();

  // 8. Run post-conversion conformant creature audit (overall + per-clip with exact loop/plantsFeet/speed)
  let afterAudit: AuditGlbReport;
  if (bakedClipInfos.length === 0) {
    afterAudit = await auditGlbAnimation(rawGlb, {
      targetRig: targetFamily,
      footStyle,
      fps,
      conformance: 'conformant',
    });
  } else {
    // Run exact per-clip audit so each clip's authored loops/plantsFeet/speed are respected
    let baseReport: AuditGlbReport | null = null;
    const mergedIssues: AuditGlbReport['issues'] = [];
    const seenBodyIssue = new Set<string>();
    const mergedClips: AuditGlbReport['clips'] = [];

    for (let i = 0; i < bakedClipInfos.length; i++) {
      const info = bakedClipInfos[i];
      const rep = await auditGlbAnimation(rawGlb, {
        targetRig: targetFamily,
        clipName: info.id,
        footStyle,
        loop: info.loops,
        plantsFeet: info.plantsFeet,
        clipSpeedMps: info.speed > 0 ? info.speed : undefined,
        fps,
        conformance: 'conformant',
      });
      if (!baseReport) baseReport = rep;
      if (rep.clips[0]) mergedClips.push(rep.clips[0]);
      for (const iss of rep.issues) {
        if (!iss.clip) {
          const key = `${iss.severity}|${iss.code}|${iss.joint ?? ''}|${iss.message}`;
          if (seenBodyIssue.has(key)) continue;
          seenBodyIssue.add(key);
        }
        mergedIssues.push(iss);
      }

      const cm = rep.clips[0]?.creature;
      clipReports[i].afterAuditOk = rep.ok;
      clipReports[i].afterAuditStatus = rep.status;
      clipReports[i].afterPenetrationMm = cm?.penetration?.jointsMaxMm;
      clipReports[i].afterStanceSweep = cm?.stanceSweep?.status;
      clipReports[i].afterIkBend = cm?.ikBend?.status;
      if (manifest.clips[info.id]) {
        manifest.clips[info.id].auditStatus = rep.status;
      }
    }

    const hasErr = mergedIssues.some((i) => i.severity === 'error');
    const hasWarn = mergedIssues.some((i) => i.severity === 'warn');
    afterAudit = {
      ...baseReport!,
      ok: !hasErr,
      status: hasErr ? 'fail' : hasWarn ? 'warn' : 'pass',
      clips: mergedClips,
      issues: mergedIssues,
    };
  }

  // Patch asset.extras AFTER clip auditStatus updates so embedded manifest matches on-disk .manifest.json
  const glb = patchGlbExtras(rawGlb, {
    assetExtras: {
      rigProfile: targetFamily,
      contractVersion: 'creature-v1',
      conformance: 'conformant',
      species: speciesId,
      family: targetFamily,
      boneCount: targetBones.length,
      convertedFromAdapter: resolvedAdapter.adapterId,
      paracritterManifest: manifest,
    },
  });

  let pack: SpeciesPack | undefined;
  if (options.buildPack) {
    const adoptedPack = await adoptCreatureGlb(glb, {
      species: speciesId,
      adapter: 'creature-v1',
      sourceLabel: options.sourceLabel ?? `${speciesId}.conformant.glb`,
      injectVirtualRoot: false,
    });
    let sourceBasePaint: SpeciesBasePaintData | undefined = adoptedPack.pack.basePaint;
    if (!sourceBasePaint) {
      try {
        const extracted = extractBaseColorPngFromGlb(glbBuffer);
        if (extracted) {
          const decoded = decodePngToRgba(extracted.png);
          sourceBasePaint = {
            width: decoded.width,
            height: decoded.height,
            rgba: decoded.rgba,
            sampler: extracted.nearest ? 'nearest' : 'linear',
          };
        }
      } catch {
        // Optional paint extraction fallback
      }
    }
    pack = {
      ...adoptedPack.pack,
      conformance: 'conformant',
      rigProfile: targetFamily,
      ...(sourceBasePaint
        ? {
            basePaint: sourceBasePaint,
            paint: {
              ...(adoptedPack.pack.paint ?? {}),
              sampler: sourceBasePaint.sampler,
              format: 'rgba8',
            },
          }
        : {}),
      provenance: manifest.provenance,
    };
  }

  return {
    ok: afterAudit.ok,
    species: speciesId,
    family: targetFamily,
    footStyle,
    glb,
    manifest,
    ...(pack ? { pack } : {}),
    transforms: {
      adapterId: resolvedAdapter.adapterId,
      facingRotationDeg: Math.round((facingRotY * 180) / Math.PI),
      worldOffsetM: [r3(worldOffset.x), r3(worldOffset.y), r3(worldOffset.z)],
      sourceBoneCount: srcSkeleton.bones.length,
      targetBoneCount: targetBones.length,
      renamedBones,
      synthesizedBones,
      rolledUpBones,
      skinnedMeshCount: transferredMeshes.length,
      vertexCount: totalVertices,
      triangleCount: totalTriangles,
      clipsRetargeted: retargetedClips.length,
    },
    clips: clipReports,
    before: {
      conformance: beforeAudit.conformance,
      status: beforeAudit.status,
      missingRequiredSlots: beforeAudit.gaps.missingRequiredSlots,
      originZMidM: beforeAudit.gaps.restPose.originZMidM,
      facingDotZ: beforeAudit.gaps.restPose.facingDotZ,
      warningCount: beforeAudit.warnings.length,
      errorCount: beforeAudit.errors.length,
      audit: beforeAudit,
    },
    after: {
      conformance: 'conformant',
      ok: afterAudit.ok,
      status: afterAudit.status,
      missingRequiredSlots: afterAudit.joints.missingJoints,
      originZMidM: afterAudit.creature?.originZMidM ?? null,
      facingDotZ: afterAudit.armature.facingDotZ,
      warningCount: afterAudit.issues.filter((i) => i.severity === 'warn').length,
      errorCount: afterAudit.issues.filter((i) => i.severity === 'error').length,
      audit: afterAudit,
    },
  };
}
