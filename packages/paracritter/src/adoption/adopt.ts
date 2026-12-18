/**
 * Foreign-rigged creature adoption (`adoptCreatureGlb`) for `@asset-studio/paracritter`.
 *
 * Wraps an existing rigged GLB (rusty-wandering, rusty-dagger, asset-pipeline, Mesh2Motion,
 * or custom `--bone-map`) as an `adopted` `SpeciesPack` + `SpeciesKernel` with ZERO re-rigging:
 * - Preserves the exact foreign skeleton hierarchy, bone names, rest transforms, and vertex weights.
 * - Attaches the bone-map adapter so canonical landmarks, tack slots, coat variety, audit, and
 *   GLB export all work seamlessly.
 * - Keeps all native clips playable directly through `CritterModel`.
 * - Optionally merges rusty-wandering per-build `.manifest.json` metadata (`species`, `body`, `legs`, `clips`).
 */
import {
  Matrix4,
  PropertyBinding,
  Vector3,
  type AnimationClip,
  type Bone,
  type SkinnedMesh,
} from 'three';
import {
  extractSkeletonFromGlbScene,
  getRigProfile,
  loadGlbAsset,
  measureCreatureBodyScaleM,
  PARACRITTER_MANIFEST_SCHEMA,
  resolveLegRuntimeIk,
  type CreatureFamilyId,
  type CreaturePostureMode,
} from '@asset-studio/motion';
import { createSpeciesKernel } from '../kernel/create-species-kernel.js';
import { registerSpeciesKernel, type SpeciesKernel } from '../kernel/species-kernel.js';
import { decodePngToRgba, extractBaseColorPngFromGlb } from '../export.js';
import type {
  CritterAnchorSpec,
  CritterBoneSpec,
  CritterManifest,
  CritterManifestClipEntry,
  CritterManifestIkLeg,
  CritterRegionId,
  SpeciesBasePaintData,
  SpeciesClipMetadata,
  SpeciesFootStyleInfo,
  SpeciesPack,
  SpeciesRestPoseInfo,
} from '../kernel/types.js';
import {
  detectCreatureAdapter,
  extractRawGlbMetadata,
  type CreatureBoneMapAdapter,
  type ResolvedCreatureAdapter,
} from './adapters.js';

/** Backwards-compatible shape of a `rusty-wandering` per-build `<creature>.manifest.json`. */
export interface SourceCreatureManifest {
  species?: string;
  family?: string;
  body?: {
    hindMetres?: number;
    foreMetres?: number;
    supportHeightMetres?: number;
    meanLegLengthMetres?: number;
  };
  legs?: Array<[string, string, string]>;
  clips?: Record<
    string,
    {
      seconds?: number;
      loops?: boolean;
      plantsFeet?: boolean;
      speed?: number;
      gait?: string;
    }
  >;
}

export interface AdoptCreatureOptions {
  /** Optional explicit species ID (sanitized lowercase slug; defaults to sourceManifest.species or file stem). */
  species?: string;
  /** Optional human-readable label (defaults to species ID). */
  label?: string;
  /** Optional explicit built-in adapter name or alias (e.g. `rusty-dagger-horse`, `asset-pipeline-wolf`). */
  adapter?: string;
  /** Optional custom bone-map adapter (e.g. parsed from `--bone-map`). */
  boneMap?: CreatureBoneMapAdapter;
  /** Optional rusty-wandering per-build `.manifest.json` data to carry forward `body`, `legs`, and `clips` metadata. */
  sourceManifest?: SourceCreatureManifest | null;
  /** Optional companion clip GLB buffers (e.g. separate `walk.glb`, `idle.glb`) merged onto the adopted species. */
  extraClipGlbs?: readonly ArrayBuffer[];
  /** Optional source filename/label for provenance reporting (never a hardcoded sibling path). */
  sourceLabel?: string;
  /** Inject an identity virtual `root` parent when the foreign skeleton has no `root` bone (default `true`). */
  injectVirtualRoot?: boolean;
  /** Optional material names to exclude when extracting body geometry (e.g. legacy baked tack `['blanket', 'leather', 'strap']`). */
  excludeMaterials?: readonly string[];
  /** Optional explicit tack/rider/cart anchor overrides merged onto the adopted `SpeciesPack`. */
  anchors?: Record<string, CritterAnchorSpec>;
  /** Register the created `SpeciesKernel` in the global registry immediately (default `false`). */
  register?: boolean;
}

export interface AdoptCreatureResult {
  species: string;
  conformance: 'adopted';
  adapter: ResolvedCreatureAdapter;
  pack: SpeciesPack;
  kernel: SpeciesKernel;
  manifest: CritterManifest;
  clips: AnimationClip[];
  warnings: string[];
  stats: {
    boneCount: number;
    virtualRootInjected: boolean;
    skinnedMeshCount: number;
    skinVerts: number;
    renderVerts: number;
    triangleCount: number;
    clipCount: number;
    mappedBoneCount: number;
    unmappedBoneCount: number;
  };
}

function sanitizeSpeciesId(raw: string): string {
  const clean = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return clean || 'adopted-creature';
}

function sanitizeClipId(raw: string): string {
  const clean = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^[_-]+|[_-]+$/g, '');
  return clean || 'clip';
}

function classifyCanonicalBoneRegion(canonName: string): CritterRegionId {
  const n = canonName.toLowerCase();
  if (n.includes('jaw') || n.includes('tongue')) return 11;
  if (n.includes('ear')) return 10;
  if (n.includes('wing') && n.endsWith('_l')) return 8;
  if (n.includes('wing') && n.endsWith('_r')) return 9;
  if (n.includes('wing')) return 8;
  if (n.includes('head') || n.includes('eye') || n.includes('snout') || n.includes('trunk')) return 1;
  if (n.includes('neck')) return 2;
  if (n.includes('tail')) return 3;
  if ((n.startsWith('front_') || n.startsWith('arm_')) && n.endsWith('_l')) return 4;
  if ((n.startsWith('front_') || n.startsWith('arm_')) && n.endsWith('_r')) return 5;
  if ((n.startsWith('hind_') || n.startsWith('leg_')) && n.endsWith('_l')) return 6;
  if ((n.startsWith('hind_') || n.startsWith('leg_')) && n.endsWith('_r')) return 7;
  return 0;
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

/** Order skeleton bones strictly parent-before-child while preserving all source bone transforms. */
function buildOrderedAdoptedBones(
  sourceBones: readonly Bone[],
  injectVirtualRoot: boolean,
): {
  orderedBones: Bone[];
  specs: CritterBoneSpec[];
  oldToNewIndex: Map<Bone, number>;
  virtualRootInjected: boolean;
} {
  const boneSet = new Set<Bone>(sourceBones);
  const ordered: Bone[] = [];
  const visited = new Set<Bone>();

  const visit = (b: Bone) => {
    if (visited.has(b)) return;
    if (b.parent && boneSet.has(b.parent as Bone)) {
      visit(b.parent as Bone);
    }
    visited.add(b);
    ordered.push(b);
  };
  for (const b of sourceBones) visit(b);

  const hasRootNamed = ordered.some((b) => b.name.toLowerCase() === 'root');
  const shouldInjectRoot = injectVirtualRoot && !hasRootNamed;

  const specs: CritterBoneSpec[] = [];
  const oldToNewIndex = new Map<Bone, number>();
  const offset = shouldInjectRoot ? 1 : 0;

  if (shouldInjectRoot) {
    specs.push({
      name: 'root',
      parent: -1,
      kind: 'root',
      world: new Matrix4().identity().toArray(),
    });
  }

  const indexOfOrdered = new Map<Bone, number>();
  for (let i = 0; i < ordered.length; i++) {
    indexOfOrdered.set(ordered[i], i + offset);
    oldToNewIndex.set(ordered[i], i + offset);
  }

  for (let i = 0; i < ordered.length; i++) {
    const b = ordered[i];
    const parentBone = b.parent && boneSet.has(b.parent as Bone) ? (b.parent as Bone) : null;
    const parentIdx = parentBone ? indexOfOrdered.get(parentBone)! : shouldInjectRoot ? 0 : -1;
    specs.push({
      name: b.name,
      parent: parentIdx,
      kind: b.name.toLowerCase() === 'root' && parentIdx < 0 ? 'root' : 'main',
      world: Array.from(b.matrixWorld.elements),
    });
  }

  return {
    orderedBones: ordered,
    specs,
    oldToNewIndex,
    virtualRootInjected: shouldInjectRoot,
  };
}

/**
 * Extract merged mesh geometry & normalized top-4 skin weights from one or more `SkinnedMesh`es
 * into `SpeciesPack` flat typed buffers without altering skeleton topology.
 */
function extractAdoptedMeshBuffers(
  skinnedMeshes: readonly SkinnedMesh[],
  boneToPackIndex: ReadonlyMap<Bone, number>,
  boneIndexByName: ReadonlyMap<string, number>,
  packBoneNames: readonly string[],
  srcToCanon: Readonly<Record<string, string>>,
  warnings: string[],
): {
  skinVerts: number;
  renderVerts: number;
  basePositions: Float32Array;
  uvMap: Uint16Array | Uint32Array;
  uv: Float32Array;
  tri: Uint16Array | Uint32Array;
  skinTri: Uint16Array | Uint32Array;
  regions: Uint8Array;
  skinIdx4: Uint16Array;
  skinW4: Float32Array;
} {
  let totalVerts = 0;
  let totalTriIndices = 0;

  const meshInfos: Array<{
    sm: SkinnedMesh;
    vertCount: number;
    triIndices: number[];
    boneRemap: number[];
  }> = [];

  for (const sm of skinnedMeshes) {
    const posAttr = sm.geometry.getAttribute('position');
    if (!posAttr || posAttr.count === 0) continue;

    // Build source skeleton bone index -> pack bone index lookup
    const boneRemap: number[] = [];
    const skBones = sm.skeleton?.bones ?? [];
    for (let i = 0; i < skBones.length; i++) {
      const sb = skBones[i];
      const mapped = boneToPackIndex.get(sb) ?? boneIndexByName.get(sb.name) ?? 0;
      boneRemap.push(mapped);
    }

    const triIndices: number[] = [];
    const idxAttr = sm.geometry.getIndex();
    if (idxAttr && idxAttr.count >= 3) {
      for (let i = 0; i + 2 < idxAttr.count; i += 3) {
        triIndices.push(idxAttr.getX(i), idxAttr.getX(i + 1), idxAttr.getX(i + 2));
      }
    } else if (posAttr.count >= 3 && !sm.geometry.userData?.isPointCloud) {
      // Only treat non-indexed geometry as triangles if count is divisible by 3 and mesh is a standard triangle mesh
      // (skip 0-triangle splat point clouds like asset-pipeline `.glb` shells)
      if (posAttr.count % 3 === 0 && (sm as unknown as { isPoints?: boolean }).isPoints !== true) {
        for (let i = 0; i < posAttr.count; i++) triIndices.push(i);
      }
    }

    meshInfos.push({ sm, vertCount: posAttr.count, triIndices, boneRemap });
    totalVerts += posAttr.count;
    totalTriIndices += triIndices.length;
  }

  // Fallback minimal placeholder triangle if GLB has skeleton-only (0 mesh vertices) so SpeciesKernel builds cleanly
  if (totalVerts === 0) {
    warnings.push('GLB contains no SkinnedMesh vertices (skeleton-only); built minimal degenerate surface placeholder for SpeciesKernel.');
    return {
      skinVerts: 3,
      renderVerts: 3,
      basePositions: new Float32Array([0, 0, 0, 0.01, 0, 0, 0, 0.01, 0]),
      uvMap: new Uint16Array([0, 1, 2]),
      uv: new Float32Array([0, 0, 1, 0, 0, 1]),
      tri: new Uint16Array([0, 1, 2]),
      skinTri: new Uint16Array([0, 1, 2]),
      regions: new Uint8Array([0, 0, 0]),
      skinIdx4: new Uint16Array([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
      skinW4: new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]),
    };
  }

  const useU32 = totalVerts > 65535;
  const basePositions = new Float32Array(totalVerts * 3);
  const uv = new Float32Array(totalVerts * 2);
  const uvMap = useU32 ? new Uint32Array(totalVerts) : new Uint16Array(totalVerts);
  const tri = useU32 ? new Uint32Array(totalTriIndices) : new Uint16Array(totalTriIndices);
  const skinTri = useU32 ? new Uint32Array(totalTriIndices) : new Uint16Array(totalTriIndices);
  const regions = new Uint8Array(totalVerts);
  const skinIdx4 = new Uint16Array(totalVerts * 4);
  const skinW4 = new Float32Array(totalVerts * 4);

  const tmpV = new Vector3();
  const pairs: Array<[number, number]> = [];
  let vOff = 0;
  let tOff = 0;

  for (const info of meshInfos) {
    const { sm, vertCount, triIndices, boneRemap } = info;
    const geom = sm.geometry;
    const posAttr = geom.getAttribute('position');
    const uvAttr = geom.getAttribute('uv');
    const idx0 = geom.getAttribute('skinIndex');
    const w0 = geom.getAttribute('skinWeight');
    const idx1 = geom.getAttribute('JOINTS_1') ?? geom.getAttribute('skinIndex1');
    const w1 = geom.getAttribute('WEIGHTS_1') ?? geom.getAttribute('skinWeight1');
    const bindMat = sm.matrixWorld;

    for (let v = 0; v < vertCount; v++) {
      const dstV = vOff + v;
      tmpV.set(posAttr.getX(v), posAttr.getY(v), posAttr.getZ(v)).applyMatrix4(bindMat);
      basePositions[dstV * 3] = tmpV.x;
      basePositions[dstV * 3 + 1] = tmpV.y;
      basePositions[dstV * 3 + 2] = tmpV.z;

      uvMap[dstV] = dstV;
      if (uvAttr) {
        uv[dstV * 2] = uvAttr.getX(v);
        uv[dstV * 2 + 1] = uvAttr.getY(v);
      }

      pairs.length = 0;
      if (idx0 && w0) {
        const n0 = Math.min(4, idx0.itemSize);
        for (let k = 0; k < n0; k++) {
          const wt = w0.getComponent(v, k);
          if (wt > 0) {
            const rawIdx = Math.max(0, Math.round(idx0.getComponent(v, k)));
            pairs.push([boneRemap[rawIdx] ?? 0, wt]);
          }
        }
      }
      if (idx1 && w1) {
        const n1 = Math.min(4, idx1.itemSize);
        for (let k = 0; k < n1; k++) {
          const wt = w1.getComponent(v, k);
          if (wt > 0) {
            const rawIdx = Math.max(0, Math.round(idx1.getComponent(v, k)));
            pairs.push([boneRemap[rawIdx] ?? 0, wt]);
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

      const base = dstV * 4;
      if (take === 0 || sum <= 1e-8) {
        skinIdx4[base] = 0;
        skinW4[base] = 1;
        regions[dstV] = 0;
      } else {
        const inv = 1 / sum;
        for (let k = 0; k < take; k++) {
          skinIdx4[base + k] = pairs[k][0];
          skinW4[base + k] = pairs[k][1] * inv;
        }
        const domBoneName = packBoneNames[pairs[0][0]] ?? '';
        const canonName = srcToCanon[domBoneName] ?? domBoneName;
        regions[dstV] = classifyCanonicalBoneRegion(canonName);
      }
    }

    for (let i = 0; i < triIndices.length; i++) {
      const idxVal = triIndices[i] + vOff;
      tri[tOff + i] = idxVal;
      skinTri[tOff + i] = idxVal;
    }

    vOff += vertCount;
    tOff += triIndices.length;
  }

  return {
    skinVerts: totalVerts,
    renderVerts: totalVerts,
    basePositions,
    uvMap,
    uv,
    tri,
    skinTri,
    regions,
    skinIdx4,
    skinW4,
  };
}

/**
 * Adopt a foreign-rigged creature GLB into `@asset-studio/paracritter` with zero re-rigging.
 *
 * Returns a ready-to-register `SpeciesKernel`, provisional `SpeciesPack`, `paracritter-manifest/1`
 * (`conformance: 'adopted'`), and all native `AnimationClip`s ready to play on `CritterModel`.
 */
export async function adoptCreatureGlb(
  glbBuffer: ArrayBuffer,
  options: AdoptCreatureOptions = {},
): Promise<AdoptCreatureResult> {
  const warnings: string[] = [];
  const rawMeta = extractRawGlbMetadata(glbBuffer);
  const loaded = await loadGlbAsset(glbBuffer, { skipTextures: true });
  loaded.scene.updateMatrixWorld(true);

  const extracted = extractSkeletonFromGlbScene(loaded.scene, loaded.skeletons, loaded.animations);
  if (!extracted || extracted.skeleton.bones.length === 0) {
    throw new Error('adoptCreatureGlb: GLB contains no skeleton or animated bone hierarchy');
  }

  const sourceBones = extracted.skeleton.bones;
  const resolvedAdapter = detectCreatureAdapter(
    sourceBones.map((b) => b.name),
    {
      adapter: options.adapter,
      boneMap: options.boneMap,
      rawNameBySanitized: rawMeta.rawNameBySanitized,
      conformanceHint: rawMeta.manifestFromExtras?.conformance,
    },
  );

  // Merge any extra companion clip GLBs (deduping by clip name)
  const clips: AnimationClip[] = [...loaded.animations];
  const seenClipNames = new Set(clips.map((c) => c.name.toLowerCase()));
  if (options.extraClipGlbs) {
    for (const extraBuf of options.extraClipGlbs) {
      const extraLoaded = await loadGlbAsset(extraBuf, { skipTextures: true });
      for (const c of extraLoaded.animations) {
        if (!seenClipNames.has(c.name.toLowerCase())) {
          clips.push(c);
          seenClipNames.add(c.name.toLowerCase());
        }
      }
    }
  }

  // Build parent-before-child foreign bone specs (injecting identity virtual root only if missing)
  const ordered = buildOrderedAdoptedBones(sourceBones, options.injectVirtualRoot ?? true);
  if (ordered.virtualRootInjected) {
    warnings.push(
      'Source rig had no root bone; injected an identity virtual root at (0, 0, 0) so native clips play untouched.',
    );
  }

  const packBoneNames = ordered.specs.map((b) => b.name);
  const boneIndexByName = new Map<string, number>();
  for (let i = 0; i < ordered.specs.length; i++) boneIndexByName.set(ordered.specs[i].name, i);

  // Build exact boneMap keyed by Three.js bone names present in pack.bones (plus virtual root if injected)
  const packBoneMap: Record<string, string> = {};
  for (const spec of ordered.specs) {
    const raw = rawMeta.rawNameBySanitized.get(spec.name) ?? spec.name;
    const mapped =
      resolvedAdapter.srcToCanon[spec.name] ??
      resolvedAdapter.srcToCanon[raw] ??
      (spec.name === 'root' ? 'root' : undefined);
    if (mapped) {
      packBoneMap[spec.name] = mapped;
    }
  }

  // Extract mesh buffers (optionally excluding legacy baked tack material primitives)
  const excludeMatSet = options.excludeMaterials?.length
    ? new Set(options.excludeMaterials.map((m) => m.trim().toLowerCase()))
    : null;
  const filteredMeshes = excludeMatSet
    ? loaded.skinnedMeshes.filter((sm) => {
        const mats = Array.isArray(sm.material) ? sm.material : [sm.material];
        const names = mats.map((m) => (m?.name ?? '').trim().toLowerCase()).filter(Boolean);
        return names.length === 0 || !names.every((n) => excludeMatSet.has(n));
      })
    : loaded.skinnedMeshes;
  const meshBufs = extractAdoptedMeshBuffers(
    filteredMeshes.length > 0 ? filteredMeshes : loaded.skinnedMeshes,
    ordered.oldToNewIndex,
    boneIndexByName,
    packBoneNames,
    packBoneMap,
    warnings,
  );

  const speciesId = sanitizeSpeciesId(
    options.species ??
      options.sourceManifest?.species ??
      (options.sourceLabel ? options.sourceLabel.replace(/\.glb$/i, '') : '') ??
      'adopted-creature',
  );
  const label = options.label?.trim() || speciesId;
  const family: CreatureFamilyId = resolvedAdapter.targetFamily;
  const footStyleId = resolvedAdapter.footStyle;

  const footStyle: SpeciesFootStyleInfo = {
    front: resolvedAdapter.adapter?.footStyle?.front ?? (family === 'avian-v1' || family === 'flyer-v1' || family === 'serpent-v1' ? 'none' : footStyleId),
    hind: resolvedAdapter.adapter?.footStyle?.hind ?? (family === 'flyer-v1' || family === 'serpent-v1' ? 'none' : footStyleId),
    posture: inferDefaultPosture(family, footStyleId),
  };
  const restPose: SpeciesRestPoseInfo = {
    grounded: family !== 'flyer-v1',
    facing: Math.abs(resolvedAdapter.facingOffsetDeg % 360) === 180 ? '-Z' : '+Z',
    jawState: 'closed',
    wingState:
      Object.values(packBoneMap).some((c) => c.startsWith('wing_')) ? 'spread' : 'none',
  };

  // Merge per-clip metadata from optional rusty-wandering sourceManifest
  const srcClipMeta = options.sourceManifest?.clips ?? {};
  const srcClipMetaLower = new Map<string, NonNullable<SourceCreatureManifest['clips']>[string]>();
  for (const [k, v] of Object.entries(srcClipMeta)) {
    srcClipMetaLower.set(k.toLowerCase(), v);
    srcClipMetaLower.set(sanitizeClipId(k), v);
  }

  const clipMeta: Record<string, SpeciesClipMetadata> = {};
  const manifestClips: Record<string, CritterManifestClipEntry> = {};
  for (const clip of clips) {
    const cid = sanitizeClipId(clip.name);
    const fromSrc = srcClipMetaLower.get(clip.name.toLowerCase()) ?? srcClipMetaLower.get(cid);
    const inferred = inferClipFlags(clip.name);
    const loops = typeof fromSrc?.loops === 'boolean' ? fromSrc.loops : inferred.loops;
    const plantsFeet = typeof fromSrc?.plantsFeet === 'boolean' ? fromSrc.plantsFeet : inferred.plantsFeet;
    const speed = typeof fromSrc?.speed === 'number' && fromSrc.speed >= 0 ? fromSrc.speed : undefined;
    const seconds = Math.max(0.001, Number((clip.duration || fromSrc?.seconds || 1.0).toFixed(3)));

    clipMeta[clip.name] = {
      loops,
      plantsFeet,
      ...(speed !== undefined ? { speed } : {}),
      gait: fromSrc?.gait ?? cid,
      backend: 'adopted-native',
    };
    manifestClips[cid] = {
      seconds,
      loops,
      plantsFeet,
      ...(speed !== undefined && speed > 1e-4 ? { speed: Number(speed.toFixed(3)) } : {}),
      gait: fromSrc?.gait ?? cid,
      backend: 'adopted-native',
      auditStatus: 'untested',
    };
  }

  // Compute adopted body metrics & IK leg tuples (preferring sourceManifest when provided, else measuring from mapped bones)
  const profile = getRigProfile(family);
  const canonSet = new Set(Object.values(packBoneMap));
  const canonToBone = new Map<string, Bone>();
  for (const b of ordered.orderedBones) {
    const canon = packBoneMap[b.name];
    if (canon && !canonToBone.has(canon)) canonToBone.set(canon, b);
  }
  const wp = new Vector3();
  const foreZs: number[] = [];
  const hindZs: number[] = [];
  const footYs: number[] = [];
  const ikLegs: CritterManifestIkLeg[] = [];
  const legs: Array<[string, string, string]> = [];

  if (profile && profile.kind === 'creature') {
    for (const leg of profile.ikLegs) {
      const ik = resolveLegRuntimeIk(leg, footStyleId, canonSet);
      if (!ik) continue;
      // Record foreign bone names in adopted manifest legs so native runtime IK works without re-rigging
      const srcChain = ik.chain.map((cn) => resolvedAdapter.canonToSrc[cn] ?? cn) as [string, string, string];
      const srcBaker = leg.bones
        .filter((cn) => canonSet.has(cn))
        .map((cn) => resolvedAdapter.canonToSrc[cn] ?? cn);
      const contactBone =
        canonToBone.get(leg.leaf) ??
        canonToBone.get(ik.groundContactBone) ??
        canonToBone.get(ik.chain[2]);
      let restContactMetres: [number, number, number] | undefined;
      if (contactBone) {
        contactBone.getWorldPosition(wp);
        restContactMetres = [
          Number(wp.x.toFixed(4)),
          Number(wp.y.toFixed(4)),
          Number(wp.z.toFixed(4)),
        ];
        footYs.push(wp.y);
        if (leg.kind === 'fore') foreZs.push(wp.z);
        else if (leg.kind === 'hind') hindZs.push(wp.z);
      }
      legs.push(srcChain);
      ikLegs.push({
        id: leg.id,
        side: leg.side,
        kind: leg.kind,
        footStyle: leg.kind === 'radial' ? 'radial' : footStyleId,
        bakerChain: srcBaker.length >= 2 ? srcBaker : srcChain,
        runtimeIk: {
          chain: srcChain,
          bendJoint: resolvedAdapter.canonToSrc[ik.bendJoint] ?? ik.bendJoint,
          poleDirection: [...ik.poleDirection],
        },
        ...(restContactMetres ? { restContactMetres } : {}),
      });
    }
  }

  // If sourceManifest explicitly declared `legs` and resolved legs is empty, carry sourceManifest legs
  const finalLegs: Array<[string, string, string]> =
    legs.length > 0
      ? legs
      : Array.isArray(options.sourceManifest?.legs)
        ? options.sourceManifest!.legs.map((l) => [
            PropertyBinding.sanitizeNodeName(l[0]),
            PropertyBinding.sanitizeNodeName(l[1]),
            PropertyBinding.sanitizeNodeName(l[2]),
          ])
        : [];

  const mean = (arr: number[]) => (arr.length > 0 ? arr.reduce((a, b) => a + b, 0) / arr.length : 0);
  const measuredHindZ = Number(mean(hindZs).toFixed(4));
  const measuredForeZ = Number(mean(foreZs).toFixed(4));
  const hindMetres = options.sourceManifest?.body?.hindMetres ?? measuredHindZ;
  const foreMetres = options.sourceManifest?.body?.foreMetres ?? measuredForeZ;

  // Support height from mapped pelvis/chest above feet
  const refYs: number[] = [];
  for (const refCanon of ['pelvis', 'chest']) {
    const rb = canonToBone.get(refCanon);
    if (rb) {
      rb.getWorldPosition(wp);
      refYs.push(wp.y);
    }
  }
  const supportHeightMetres =
    options.sourceManifest?.body?.supportHeightMetres ??
    (refYs.length > 0
      ? Math.max(0.01, Number((mean(refYs) - (footYs.length > 0 ? mean(footYs) : 0)).toFixed(4)))
      : undefined);

  const meanLegLengthMetres =
    options.sourceManifest?.body?.meanLegLengthMetres ??
    (profile && profile.kind === 'creature'
      ? Number(measureCreatureBodyScaleM(profile, ordered.orderedBones, packBoneMap).toFixed(4))
      : undefined);

  // Declared chain counts measured through boneMap
  const chains: Record<string, number> = {};
  if (profile && profile.kind === 'creature') {
    for (const [cid, cspec] of Object.entries(profile.declaredChains)) {
      const suffix = cspec.side ? `_${cspec.side}` : '';
      const re = new RegExp(`^${cspec.stem}_(\\d{2})${suffix}$`);
      let count = 0;
      for (const cn of canonSet) {
        if (re.test(cn)) count++;
      }
      chains[cid] = count;
    }
  }

  const rigProfile = `adopted:${resolvedAdapter.adapterId}`;
  const manifest: CritterManifest = {
    schema: PARACRITTER_MANIFEST_SCHEMA,
    contractVersion: 'creature-v1',
    species: speciesId,
    family,
    rigProfile,
    conformance: 'adopted',
    axes: { up: '+Y', forward: '+Z', left: '+X', units: 'meters' },
    restPose,
    footStyle,
    body: {
      hindMetres,
      foreMetres,
      ...(supportHeightMetres !== undefined && supportHeightMetres > 0 ? { supportHeightMetres } : {}),
      ...(meanLegLengthMetres !== undefined && meanLegLengthMetres > 0 ? { meanLegLengthMetres } : {}),
    },
    chains,
    legs: finalLegs,
    ...(ikLegs.length > 0 && ikLegs.length === finalLegs.length ? { ikLegs } : {}),
    clips: manifestClips,
    provenance: {
      source: options.sourceLabel ?? 'adopted-glb',
      generator: 'paracritter-adopt',
      adapter: resolvedAdapter.adapterId,
    },
  };

  // Adapter-specific canonical mount/rider anchor formulas (e.g. rusty-dagger horse first-person
  // rider hand coupling: seat over z=0, hands 0.36m ahead, 1.72m above ground, ±0.09m apart).
  const adapterAnchors: Record<string, CritterAnchorSpec> = {};
  if (
    resolvedAdapter.adapterId === 'rusty-dagger-horse' ||
    resolvedAdapter.adapterId === 'rusty-dagger/horse'
  ) {
    const spineBone = resolvedAdapter.canonToSrc.chest ?? 'spine';
    const headBone = resolvedAdapter.canonToSrc.head ?? 'head';
    const facingSign = restPose.facing === '-Z' ? -1 : 1;
    const leftSign = facingSign;
    // Measure dorsal saddle height near z=0 so rider_seat & rein_hand_l/r land accurately at rest
    // while traveling cleanly through spatial warps via landmark formulas.
    let seatTopY = 1.42;
    let foundTop = -Infinity;
    for (let i = 0; i < meshBufs.skinVerts; i++) {
      const x = meshBufs.basePositions[i * 3];
      const y = meshBufs.basePositions[i * 3 + 1];
      const z = meshBufs.basePositions[i * 3 + 2];
      if (Math.abs(x) < 0.14 && Math.abs(z) < 0.18 && y > foundTop) foundTop = y;
    }
    if (foundTop > 0.5) seatTopY = foundTop;
    const reinRiseFromBack = Number((1.72 - seatTopY).toFixed(4));
    adapterAnchors.saddle = {
      bone: spineBone,
      formula: { from: 'root', offset: [0, Number(seatTopY.toFixed(4)), 0] },
    };
    adapterAnchors.rider_seat = {
      bone: spineBone,
      formula: { from: 'root', offset: [0, Number((seatTopY + 0.045).toFixed(4)), 0] },
    };
    adapterAnchors.stirrup_l = {
      bone: spineBone,
      formula: {
        from: 'root',
        offset: [Number((leftSign * 0.36).toFixed(4)), Number((seatTopY - 0.54).toFixed(4)), Number((facingSign * 0.04).toFixed(4))],
      },
    };
    adapterAnchors.stirrup_r = {
      bone: spineBone,
      formula: {
        from: 'root',
        offset: [Number((-leftSign * 0.36).toFixed(4)), Number((seatTopY - 0.54).toFixed(4)), Number((facingSign * 0.04).toFixed(4))],
      },
    };
    adapterAnchors.rein_hand_l = {
      bone: spineBone,
      formula: {
        from: 'root',
        offset: [
          Number((leftSign * 0.09).toFixed(4)),
          Number((seatTopY + reinRiseFromBack).toFixed(4)),
          Number((facingSign * 0.36).toFixed(4)),
        ],
      },
    };
    adapterAnchors.rein_hand_r = {
      bone: spineBone,
      formula: {
        from: 'root',
        offset: [
          Number((-leftSign * 0.09).toFixed(4)),
          Number((seatTopY + reinRiseFromBack).toFixed(4)),
          Number((facingSign * 0.36).toFixed(4)),
        ],
      },
    };
    adapterAnchors.bit_l = {
      bone: headBone,
      formula: { from: 'head', to: 'snout_tip', t: 0.78, offset: [Number((leftSign * 0.075).toFixed(4)), -0.03, 0] },
    };
    adapterAnchors.bit_r = {
      bone: headBone,
      formula: { from: 'head', to: 'snout_tip', t: 0.78, offset: [Number((-leftSign * 0.075).toFixed(4)), -0.03, 0] },
    };
    adapterAnchors.cart_shaft_l = {
      bone: spineBone,
      formula: { from: 'root', offset: [Number((leftSign * 0.42).toFixed(4)), 1.04, Number((-facingSign * 0.08).toFixed(4))] },
    };
    adapterAnchors.cart_shaft_r = {
      bone: spineBone,
      formula: { from: 'root', offset: [Number((-leftSign * 0.42).toFixed(4)), 1.04, Number((-facingSign * 0.08).toFixed(4))] },
    };
  }
  const mergedAnchors: Record<string, CritterAnchorSpec> | undefined =
    Object.keys(adapterAnchors).length > 0 || options.anchors
      ? { ...adapterAnchors, ...(options.anchors ?? {}) }
      : undefined;

  // Preserve embedded PNG base-coat paint (when present) inside the adopted SpeciesPack so
  // zero-server editors and Workstream E coat layers render the real painted coat directly.
  let embeddedBasePaint: SpeciesBasePaintData | undefined;
  try {
    const extracted = extractBaseColorPngFromGlb(glbBuffer, options.excludeMaterials);
    if (extracted) {
      const decoded = decodePngToRgba(extracted.png);
      embeddedBasePaint = {
        width: decoded.width,
        height: decoded.height,
        rgba: decoded.rgba,
        sampler: extracted.nearest ? 'nearest' : 'linear',
      };
    }
  } catch {
    // Non-PNG or unsupported PNG variant: fall back gracefully to vertex/factor shading
  }

  const pack: SpeciesPack = {
    id: speciesId,
    label,
    description: `Adopted ${speciesId} (${resolvedAdapter.label})`,
    family,
    rigProfile,
    conformance: 'adopted',
    skinStrategy: 'external-maps',
    renderPipeline: 'pbr-mesh-v1',
    footStyle,
    restPose,
    skinVerts: meshBufs.skinVerts,
    renderVerts: meshBufs.renderVerts,
    basePositions: meshBufs.basePositions,
    uvMap: meshBufs.uvMap,
    uv: meshBufs.uv,
    tri: meshBufs.tri,
    skinTri: meshBufs.skinTri,
    regions: meshBufs.regions,
    bones: ordered.specs,
    skinIdx4: meshBufs.skinIdx4,
    skinW4: meshBufs.skinW4,
    ...(mergedAnchors ? { anchors: mergedAnchors } : {}),
    clips,
    clipMeta,
    boneMap: packBoneMap,
    facingOffsetDeg: resolvedAdapter.facingOffsetDeg,
    manifestOverrides: {
      body: manifest.body,
      chains: manifest.chains,
      legs: manifest.legs,
      ...(manifest.ikLegs ? { ikLegs: manifest.ikLegs } : {}),
    },
    ...(embeddedBasePaint
      ? {
          basePaint: embeddedBasePaint,
          paint: {
            sampler: embeddedBasePaint.sampler,
            format: 'rgba8',
          },
        }
      : {}),
    provenance: manifest.provenance,
  };

  const kernel = createSpeciesKernel(pack);
  if (options.register) {
    registerSpeciesKernel(kernel);
  }

  // Carry resolved rider/cart & tack anchors onto the returned adopted manifest
  const initialMorph = kernel.evaluateMorph(
    {
      'frame.species': speciesId,
      'frame.scale': 1,
      'frame.age': 0.5,
      'frame.bodyLength': 1,
      'frame.neckLength': 1,
      'frame.legLength': 1,
      'frame.barrelGirth': 1,
      'frame.barrelDepth': 1,
      'frame.headSize': 1,
      'frame.snoutLength': 1,
      'frame.tailLength': 1,
      'frame.earSize': 1,
      'coat.brightness': 1,
      'coat.warmth': 0,
      'coat.tint': '#ffffff',
      'coat.secondaryColor': '#d8cfc2',
      'coat.markingColor': '#3b3028',
      'coat.eyeColor': '#b88836',
      'coat.pattern': 'solid',
      'coat.patternScale': 1,
      'coat.patternCoverage': 0.35,
      'coat.patternSoftness': 0.35,
      'coat.countershading': 0.25,
      'motion.gaitBias': 1,
      'motion.energy': 0.5,
      'motion.tailCarriage': 0,
      'motion.earAlertness': 0,
      'motion.headCarriage': 0,
    },
  );
  if (Object.keys(initialMorph.anchors).length > 0) {
    manifest.anchors = {};
    for (const [id, anchor] of Object.entries(initialMorph.anchors)) {
      manifest.anchors[id] = {
        bone: anchor.bone,
        ...(anchor.formula ? { formula: anchor.formula } : {}),
        localPosition: [...anchor.localPosition],
        localRotation: [...anchor.localRotation],
      };
    }
  }

  return {
    species: speciesId,
    conformance: 'adopted',
    adapter: resolvedAdapter,
    pack,
    kernel,
    manifest,
    clips,
    warnings,
    stats: {
      boneCount: ordered.specs.length,
      virtualRootInjected: ordered.virtualRootInjected,
      skinnedMeshCount: loaded.skinnedMeshes.length,
      skinVerts: meshBufs.skinVerts,
      renderVerts: meshBufs.renderVerts,
      triangleCount: Math.floor(meshBufs.tri.length / 3),
      clipCount: clips.length,
      mappedBoneCount: resolvedAdapter.mappedCount,
      unmappedBoneCount: resolvedAdapter.unmappedSourceBones.length,
    },
  };
}
