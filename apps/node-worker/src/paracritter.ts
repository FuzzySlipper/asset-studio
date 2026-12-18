/**
 * `paracritter.*` RPC methods for `studio paracritter <adapters|adopt|audit|convert>`.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  adoptCreatureGlb,
  auditCreatureGlb,
  convertCreatureGlbToConformant,
  createCritter,
  createSpeciesKernel,
  getCreatureAdapter,
  listCreatureAdapters,
  packSpeciesPack,
  parseCustomBoneMap,
  registerSpeciesKernel,
  unregisterSpeciesKernel,
  type CoatPatternId,
  type CreatureBoneMapAdapter,
  type CritterConformanceLevel,
  type CritterParams,
  type PatternBakeMode,
  type SourceCreatureManifest,
  type TackEquipResult,
} from '@asset-studio/paracritter';
import {
  loadCustomBoneMapFile,
  loadSourceManifestFile,
  readSpeciesPackFile,
  resolveCompanionManifestPath,
} from '@asset-studio/paracritter/node';
import type { CreatureFamilyId, FootStyleId } from '@asset-studio/motion';

export const PARACRITTER_METHODS = new Set([
  'paracritter.adapters',
  'paracritter.adopt',
  'paracritter.audit',
  'paracritter.convert',
  'paracritter.pattern',
  'paracritter.tack',
]);

async function withSilentStdout<T>(fn: () => Promise<T>): Promise<T> {
  const origLog = console.log;
  const origWarn = console.warn;
  const debug = process.env.STUDIO_DEBUG === '1';
  console.log = debug ? (...args: unknown[]) => console.error(...args) : () => {};
  console.warn = debug ? (...args: unknown[]) => console.error(...args) : () => {};
  try {
    return await fn();
  } finally {
    console.log = origLog;
    console.warn = origWarn;
  }
}

function readFileArrayBuffer(filePath: string): { abs: string; buffer: ArrayBuffer } {
  const abs = path.resolve(filePath);
  const buf = fs.readFileSync(abs);
  return { abs, buffer: buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) };
}

function parseFootStyle(raw: unknown): FootStyleId | undefined {
  if (typeof raw !== 'string') return undefined;
  const s = raw.trim().toLowerCase();
  if (s === 'digitigrade' || s === 'unguligrade' || s === 'plantigrade' || s === 'graviportal') {
    return s;
  }
  return undefined;
}

interface AdoptedBundleDescriptor {
  schema: 'paracritter-adopted/1';
  species: string;
  conformance: 'adopted';
  adapter: string;
  targetFamily: string;
  facingOffsetDeg: number;
  sourceGlb: string;
  packPath?: string;
  manifestPath?: string;
  sourceManifestPath?: string;
  boneMapPath?: string;
  boneMap?: Record<string, string>;
  clipGlbs?: string[];
  clipNames: string[];
}

function sameFilePath(a: string, b: string): boolean {
  const pa = path.resolve(a);
  const pb = path.resolve(b);
  if (pa === pb) return true;
  try {
    const ra = fs.existsSync(pa) ? fs.realpathSync(pa) : pa;
    const rb = fs.existsSync(pb) ? fs.realpathSync(pb) : pb;
    return ra === rb;
  } catch {
    return false;
  }
}

interface ResolvedCreatureInput {
  glbPath: string;
  adapter?: string;
  boneMap?: CreatureBoneMapAdapter;
  conformanceHint?: CritterConformanceLevel;
  sourceManifest?: SourceCreatureManifest | null;
  sourceManifestPath?: string;
  extraClipPaths: string[];
  speciesHint?: string;
  bundlePath?: string;
}

function resolveCreatureInput(inputPath: string, params: Record<string, unknown>): ResolvedCreatureInput {
  const abs = path.resolve(inputPath);
  if (!fs.existsSync(abs)) {
    throw new Error(`Creature file not found: ${abs}`);
  }

  let glbPath = abs;
  let adapter = typeof params.adapter === 'string' && params.adapter.trim() ? params.adapter.trim() : undefined;
  let boneMap: CreatureBoneMapAdapter | undefined;
  let conformanceHint: CritterConformanceLevel | undefined;
  const rawSourceManifest = typeof params.sourceManifest === 'string' ? params.sourceManifest.trim() : '';
  const skipSourceManifest = rawSourceManifest.toLowerCase() === 'none';
  let sourceManifestPath =
    rawSourceManifest && !skipSourceManifest ? path.resolve(rawSourceManifest) : undefined;
  let speciesHint = typeof params.species === 'string' && params.species.trim() ? params.species.trim() : undefined;
  let bundlePath: string | undefined;
  const extraClipPaths: string[] = [];

  if (typeof params.boneMap === 'string' && params.boneMap.trim()) {
    boneMap = loadCustomBoneMapFile(params.boneMap.trim());
  }

  const parseFileRef = (rawRef: unknown, baseDir: string): { resolved: string; exists: boolean } | null => {
    if (typeof rawRef !== 'string' || !rawRef.trim()) return null;
    const resolved = path.isAbsolute(rawRef) ? rawRef : path.resolve(baseDir, rawRef);
    return { resolved, exists: fs.existsSync(resolved) };
  };

  const isParacritterManifestJson = (filePath: string): boolean => {
    if (!/\.json$/i.test(filePath) || /\.adopted\.json$/i.test(filePath)) return false;
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as Record<string, unknown>;
      return parsed?.schema === 'paracritter-manifest/1';
    } catch {
      return false;
    }
  };

  if (/\.adopted\.json$/i.test(abs)) {
    bundlePath = abs;
    conformanceHint = 'adopted';
    const desc = JSON.parse(fs.readFileSync(abs, 'utf-8')) as Partial<AdoptedBundleDescriptor>;
    const descGlbRef = parseFileRef(desc.sourceGlb, path.dirname(abs));
    if (!descGlbRef) {
      throw new Error(`${abs} is missing sourceGlb`);
    }
    if (!descGlbRef.exists) {
      throw new Error(`Recorded sourceGlb for adopted bundle ${abs} was not found: ${descGlbRef.resolved}`);
    }
    glbPath = descGlbRef.resolved;
    if (!adapter && !boneMap && typeof desc.adapter === 'string' && desc.adapter && desc.adapter !== 'unmapped-foreign') {
      const descBoneMapRef = parseFileRef(desc.boneMapPath, path.dirname(abs));
      if (descBoneMapRef?.exists) {
        boneMap = loadCustomBoneMapFile(descBoneMapRef.resolved);
      } else if (desc.boneMap && Object.keys(desc.boneMap).length > 0 && !getCreatureAdapter(desc.adapter)) {
        boneMap = parseCustomBoneMap({
          id: desc.adapter,
          targetFamily: desc.targetFamily,
          facingOffsetDeg: desc.facingOffsetDeg,
          boneMap: desc.boneMap,
        });
      } else {
        adapter = desc.adapter;
      }
    }
    if (!sourceManifestPath && desc.sourceManifestPath) {
      const smRef = parseFileRef(desc.sourceManifestPath, path.dirname(abs));
      if (smRef?.exists) sourceManifestPath = smRef.resolved;
    }
    if (!speciesHint && desc.species) speciesHint = desc.species;
    if (Array.isArray(desc.clipGlbs)) {
      for (const cp of desc.clipGlbs) {
        const clipRef = parseFileRef(cp, path.dirname(abs));
        if (clipRef?.exists) extraClipPaths.push(clipRef.resolved);
      }
    }
  } else if (/\.manifest\.json$/i.test(abs) || isParacritterManifestJson(abs)) {
    const manifestObj = JSON.parse(fs.readFileSync(abs, 'utf-8')) as Record<string, unknown>;
    const manifestDir = path.dirname(abs);
    const declaredConformance =
      manifestObj.conformance === 'conformant' || manifestObj.conformance === 'adopted'
        ? manifestObj.conformance
        : undefined;
    const exactStemGlb = /\.manifest\.json$/i.test(abs)
      ? abs.replace(/\.manifest\.json$/i, '.glb')
      : abs.replace(/\.json$/i, '.glb');
    const renamedAdoptionGlb = /\.(paracritter(-\d+)?|adopted)\.manifest\.json$/i.test(abs)
      ? abs.replace(/\.(paracritter(-\d+)?|adopted)\.manifest\.json$/i, '.glb')
      : null;

    // Optional linked `.adopted.json` bundle: check recorded `adoptedBundle` first (supporting
    // `--out-bundle` anywhere on disk), then fall back to sibling `<species>.adopted.json`.
    let linkedBundle: Partial<AdoptedBundleDescriptor> | null = null;
    let linkedBundleDir = manifestDir;
    if (declaredConformance === 'adopted') {
      const bundleCandidates: string[] = [];
      const explicitBundleRef = parseFileRef(manifestObj.adoptedBundle, manifestDir);
      if (explicitBundleRef?.exists) {
        bundleCandidates.push(explicitBundleRef.resolved);
      }
      if (typeof manifestObj.species === 'string' && manifestObj.species.trim()) {
        const siblingCandidate = path.join(manifestDir, `${manifestObj.species.trim()}.adopted.json`);
        if (
          fs.existsSync(siblingCandidate) &&
          !bundleCandidates.some((c) => sameFilePath(c, siblingCandidate))
        ) {
          bundleCandidates.push(siblingCandidate);
        }
      }
      for (const candBundle of bundleCandidates) {
        try {
          const parsed = JSON.parse(fs.readFileSync(candBundle, 'utf-8')) as Partial<AdoptedBundleDescriptor>;
          const parsedManifestRef = parseFileRef(parsed.manifestPath, path.dirname(candBundle));
          if (!parsedManifestRef || sameFilePath(parsedManifestRef.resolved, abs)) {
            linkedBundle = parsed;
            linkedBundleDir = path.dirname(candBundle);
            break;
          }
        } catch {
          // ignore malformed bundle descriptor
        }
      }
    }

    // Honor an explicit exported `glbPath` first for both adopted and conformant manifests so
    // extensionless (`--out outfitted`) or separately named (`--manifest-out ...`) tack/convert
    // manifests always reopen the exact exported GLB (R11911-9).
    const recordedExported = parseFileRef(manifestObj.glbPath, manifestDir);
    if (recordedExported) {
      if (recordedExported.exists) {
        glbPath = recordedExported.resolved;
      } else {
        throw new Error(`Recorded glbPath for manifest ${abs} was not found: ${recordedExported.resolved}`);
      }
    } else if (declaredConformance === 'adopted') {
      // Adopted manifests with a recorded sourceGlb association must resolve through those
      // recorded associations and fail explicitly if missing — never silently falling back
      // to filename guessing (e.g. a decoy `<species>.adopted.glb`). Name-based discovery is
      // preserved for manifests without any recorded sourceGlb association.
      const recordedSourceRefs = [
        parseFileRef(manifestObj.sourceGlb, manifestDir),
        parseFileRef(linkedBundle?.sourceGlb, linkedBundleDir),
      ].filter((r): r is { resolved: string; exists: boolean } => r !== null);
      if (recordedSourceRefs.length > 0) {
        const existingSource = recordedSourceRefs.find((r) => r.exists);
        if (existingSource) {
          glbPath = existingSource.resolved;
        } else {
          const missingList = [...new Set(recordedSourceRefs.map((r) => r.resolved))].join(', ');
          throw new Error(`Recorded sourceGlb for adopted manifest ${abs} was not found: ${missingList}`);
        }
      } else if (fs.existsSync(exactStemGlb)) {
        glbPath = exactStemGlb;
      } else if (renamedAdoptionGlb && fs.existsSync(renamedAdoptionGlb)) {
        glbPath = renamedAdoptionGlb;
      } else {
        throw new Error(`Could not locate companion .glb beside manifest ${abs}`);
      }
    } else {
      // Conformant / legacy manifests honor recorded `sourceGlb` strictly when present,
      // and fall back to name-based discovery when no explicit path is recorded.
      const recordedSource = parseFileRef(manifestObj.sourceGlb, manifestDir);
      if (recordedSource) {
        if (recordedSource.exists) {
          glbPath = recordedSource.resolved;
        } else {
          throw new Error(`Recorded sourceGlb for manifest ${abs} was not found: ${recordedSource.resolved}`);
        }
      } else if (fs.existsSync(exactStemGlb)) {
        glbPath = exactStemGlb;
      } else if (renamedAdoptionGlb && fs.existsSync(renamedAdoptionGlb)) {
        glbPath = renamedAdoptionGlb;
      } else {
        throw new Error(`Could not locate companion .glb beside manifest ${abs}`);
      }
    }

    if (!sourceManifestPath) sourceManifestPath = abs;
    if (!speciesHint && typeof manifestObj.species === 'string') speciesHint = manifestObj.species;
    if (declaredConformance) {
      conformanceHint = declaredConformance;
    }
    if (Array.isArray(linkedBundle?.clipGlbs)) {
      for (const cp of linkedBundle.clipGlbs) {
        const clipRef = parseFileRef(cp, linkedBundleDir);
        if (clipRef?.exists) extraClipPaths.push(clipRef.resolved);
      }
    }
    // Only forward provenance.adapter / custom bone maps as an active adoption mapping when the
    // manifest itself represents an adopted (foreign-rigged) creature — never when conformance is
    // 'conformant' (where provenance.adapter records the historical pre-conversion source convention).
    const prov = manifestObj.provenance as { adapter?: string } | undefined;
    if (declaredConformance === 'adopted' && !adapter && !boneMap) {
      const manifestBoneMapRef = parseFileRef(manifestObj.boneMapPath, manifestDir);
      const bundleBoneMapRef = parseFileRef(linkedBundle?.boneMapPath, linkedBundleDir);
      if (manifestBoneMapRef?.exists) {
        boneMap = loadCustomBoneMapFile(manifestBoneMapRef.resolved);
      } else if (bundleBoneMapRef?.exists) {
        boneMap = loadCustomBoneMapFile(bundleBoneMapRef.resolved);
      } else if (
        linkedBundle?.boneMap &&
        Object.keys(linkedBundle.boneMap).length > 0 &&
        typeof linkedBundle.adapter === 'string' &&
        !getCreatureAdapter(linkedBundle.adapter)
      ) {
        boneMap = parseCustomBoneMap({
          id: linkedBundle.adapter,
          targetFamily: linkedBundle.targetFamily,
          facingOffsetDeg: linkedBundle.facingOffsetDeg,
          boneMap: linkedBundle.boneMap,
        });
      } else if (typeof prov?.adapter === 'string' && prov.adapter && prov.adapter !== 'creature-v1' && prov.adapter !== 'unmapped-foreign') {
        if (getCreatureAdapter(prov.adapter)) {
          adapter = prov.adapter;
        } else if (manifestBoneMapRef) {
          throw new Error(
            `Recorded boneMapPath for adopted manifest ${abs} was not found: ${manifestBoneMapRef.resolved} (adapter "${prov.adapter}")`,
          );
        } else {
          adapter = prov.adapter;
        }
      }
    }
  }

  if (Array.isArray(params.clipGlbs)) {
    for (const cp of params.clipGlbs) {
      if (typeof cp === 'string' && cp.trim()) {
        extraClipPaths.push(path.resolve(cp.trim()));
      }
    }
  }

  // Auto-discover sibling `<stem>.manifest.json` beside GLB unless explicitly disabled (`none`)
  let sourceManifest: SourceCreatureManifest | null = null;
  if (!skipSourceManifest) {
    if (!sourceManifestPath) {
      const comp = resolveCompanionManifestPath(glbPath);
      if (comp) sourceManifestPath = comp;
    }
    if (sourceManifestPath && fs.existsSync(sourceManifestPath)) {
      sourceManifest = loadSourceManifestFile(sourceManifestPath);
    }
  }

  return {
    glbPath,
    adapter,
    boneMap,
    conformanceHint,
    sourceManifest,
    sourceManifestPath,
    extraClipPaths,
    speciesHint,
    bundlePath,
  };
}

export async function handleParacritter(
  method: string,
  params: Record<string, unknown>,
): Promise<unknown> {
  if (method === 'paracritter.adapters') {
    return {
      schema: 'paracritter-adapter-index/1',
      contractVersion: 'creature-v1',
      adapters: listCreatureAdapters(),
    };
  }

  if (method === 'paracritter.adopt') {
    const rawIn = typeof params.glbPath === 'string' ? params.glbPath.trim() : '';
    if (!rawIn) throw new Error('paracritter.adopt requires params.glbPath');

    const resolved = resolveCreatureInput(rawIn, params);
    const { abs: glbAbs, buffer: glbBuf } = readFileArrayBuffer(resolved.glbPath);
    const extraClipGlbs = resolved.extraClipPaths.map((p) => readFileArrayBuffer(p).buffer);

    const adopted = await withSilentStdout(() =>
      adoptCreatureGlb(glbBuf, {
        species: resolved.speciesHint,
        label: typeof params.label === 'string' && params.label.trim() ? params.label.trim() : undefined,
        adapter: resolved.adapter,
        boneMap: resolved.boneMap,
        sourceManifest: resolved.sourceManifest,
        extraClipGlbs,
        sourceLabel: path.basename(glbAbs),
      }),
    );

    // Determine output file paths (defaulting into --out-dir or current working directory,
    // never silently overwriting the source creature GLB or its authoring sidecar manifest).
    const outDirRaw = typeof params.outDir === 'string' && params.outDir.trim() ? path.resolve(params.outDir.trim()) : '';
    const defaultDir = outDirRaw || process.cwd();
    const explicitOutManifest =
      typeof params.outManifest === 'string' && params.outManifest.trim()
        ? path.resolve(params.outManifest.trim())
        : null;
    let manifestOut = explicitOutManifest ?? path.join(defaultDir, `${adopted.species}.manifest.json`);
    const packOut =
      typeof params.outPack === 'string' && params.outPack.trim()
        ? path.resolve(params.outPack.trim())
        : path.join(defaultDir, `${adopted.species}.aspack`);
    const bundleOut =
      typeof params.outBundle === 'string' && params.outBundle.trim()
        ? path.resolve(params.outBundle.trim())
        : path.join(defaultDir, `${adopted.species}.adopted.json`);

    // Protect BOTH any explicitly supplied source manifest AND the actual sibling `<stem>.manifest.json`
    // beside the source GLB (even when `--source-manifest none` opted out of reading it).
    const protectedSourceManifests: string[] = [];
    if (resolved.sourceManifestPath) protectedSourceManifests.push(resolved.sourceManifestPath);
    const actualCompanionManifest = resolveCompanionManifestPath(glbAbs);
    if (
      actualCompanionManifest &&
      !protectedSourceManifests.some((p) => sameFilePath(p, actualCompanionManifest))
    ) {
      protectedSourceManifests.push(actualCompanionManifest);
    }

    const findProtectedCollision = (candidate: string): string | null => {
      if (sameFilePath(candidate, glbAbs)) return glbAbs;
      return protectedSourceManifests.find((p) => sameFilePath(candidate, p)) ?? null;
    };

    const initialManifestCollision = findProtectedCollision(manifestOut);
    if (initialManifestCollision) {
      if (explicitOutManifest) {
        throw new Error(
          `paracritter.adopt: --out-manifest (${manifestOut}) would overwrite the source creature manifest (${initialManifestCollision}); specify a different output path or --out-dir`,
        );
      }
      const fallbackCandidates = [
        path.join(defaultDir, `${adopted.species}.paracritter.manifest.json`),
        path.join(defaultDir, `${adopted.species}.adopted.manifest.json`),
      ];
      let chosen: string | null = null;
      for (const cand of fallbackCandidates) {
        if (!findProtectedCollision(cand)) {
          chosen = cand;
          break;
        }
      }
      for (let idx = 2; !chosen && idx < 1000; idx++) {
        const cand = path.join(defaultDir, `${adopted.species}.paracritter-${idx}.manifest.json`);
        if (!findProtectedCollision(cand)) {
          chosen = cand;
        }
      }
      if (!chosen || findProtectedCollision(chosen)) {
        throw new Error(
          `paracritter.adopt: unable to choose a non-colliding manifest path in ${defaultDir}; pass --out-manifest or a different --out-dir`,
        );
      }
      manifestOut = chosen;
      adopted.warnings.push(
        `Avoided overwriting source manifest ${initialManifestCollision}; wrote Paracritter manifest to ${manifestOut}.`,
      );
    }
    if (findProtectedCollision(manifestOut)) {
      throw new Error(`paracritter.adopt: output manifest path collides with protected source file (${manifestOut})`);
    }
    if (findProtectedCollision(packOut)) {
      throw new Error(`paracritter.adopt: output pack path collides with protected source file (${packOut})`);
    }
    if (findProtectedCollision(bundleOut)) {
      throw new Error(`paracritter.adopt: output bundle path collides with protected source file (${bundleOut})`);
    }

    const relFromManifest = (targetAbs: string): string =>
      path.relative(path.dirname(manifestOut), targetAbs) || path.basename(targetAbs);
    const boneMapAbs =
      typeof params.boneMap === 'string' && params.boneMap.trim()
        ? path.resolve(params.boneMap.trim())
        : undefined;
    const writtenManifest: Record<string, unknown> = {
      ...adopted.manifest,
      sourceGlb: relFromManifest(glbAbs),
      adoptedBundle: relFromManifest(bundleOut),
      ...(boneMapAbs ? { boneMapPath: relFromManifest(boneMapAbs) } : {}),
    };
    fs.mkdirSync(path.dirname(manifestOut), { recursive: true });
    fs.writeFileSync(manifestOut, JSON.stringify(writtenManifest, null, 2) + '\n', 'utf-8');

    const packBytes = packSpeciesPack(adopted.pack);
    fs.mkdirSync(path.dirname(packOut), { recursive: true });
    fs.writeFileSync(packOut, Buffer.from(packBytes));

    // Verify end-to-end reload from the WRITTEN .aspack through SpeciesKernel + CritterModel + native clip sampling
    const tempId = `__adopt_verify_${adopted.species}_${Date.now()}`;
    const reloadedPack = readSpeciesPackFile(packOut);
    const verifyKernel = createSpeciesKernel({ ...reloadedPack, id: tempId });
    let verifiedClipsPlayable = false;
    let verifiedSockets: string[] = [];
    let verifiedClipCount = 0;
    registerSpeciesKernel(verifyKernel);
    try {
      const critter = createCritter({ species: tempId });
      try {
        verifiedSockets = Object.keys(critter.sockets).sort();
        verifiedClipCount = critter.listClips().length;
        if (adopted.clips.length > 0) {
          verifiedClipsPlayable =
            verifiedClipCount === adopted.clips.length &&
            critter.sampleClip(adopted.clips[0].name, Math.min(0.25, adopted.clips[0].duration * 0.5));
        } else {
          verifiedClipsPlayable = true;
        }
      } finally {
        critter.dispose();
      }
    } finally {
      unregisterSpeciesKernel(tempId);
    }

    const bundleDoc: AdoptedBundleDescriptor = {
      schema: 'paracritter-adopted/1',
      species: adopted.species,
      conformance: 'adopted',
      adapter: adopted.adapter.adapterId,
      targetFamily: adopted.adapter.targetFamily,
      facingOffsetDeg: adopted.adapter.facingOffsetDeg,
      sourceGlb: glbAbs,
      packPath: packOut,
      manifestPath: manifestOut,
      ...(resolved.sourceManifestPath ? { sourceManifestPath: resolved.sourceManifestPath } : {}),
      ...(typeof params.boneMap === 'string' && params.boneMap.trim() ? { boneMapPath: path.resolve(params.boneMap.trim()) } : {}),
      boneMap: adopted.pack.boneMap,
      ...(resolved.extraClipPaths.length > 0 ? { clipGlbs: resolved.extraClipPaths } : {}),
      clipNames: adopted.clips.map((c) => c.name),
    };
    fs.mkdirSync(path.dirname(bundleOut), { recursive: true });
    fs.writeFileSync(bundleOut, JSON.stringify(bundleDoc, null, 2) + '\n', 'utf-8');

    return {
      ok: true,
      species: adopted.species,
      conformance: adopted.conformance,
      rigProfile: adopted.manifest.rigProfile,
      targetFamily: adopted.adapter.targetFamily,
      adapter: {
        id: adopted.adapter.adapterId,
        label: adopted.adapter.label,
        autoDetected: adopted.adapter.autoDetected,
        facingOffsetDeg: adopted.adapter.facingOffsetDeg,
        mappedBoneCount: adopted.adapter.mappedCount,
        unmappedBoneCount: adopted.adapter.unmappedSourceBones.length,
        unmappedSourceBones: adopted.adapter.unmappedSourceBones,
      },
      sourceGlb: glbAbs,
      sourceManifest: resolved.sourceManifestPath ?? null,
      outManifest: manifestOut,
      outPack: packOut,
      outBundle: bundleOut,
      packBytes: packBytes.byteLength,
      stats: adopted.stats,
      clips: adopted.clips.map((c) => ({ name: c.name, seconds: Number(c.duration.toFixed(3)), tracks: c.tracks.length })),
      verified: {
        loadedThroughSpeciesKernel: true,
        reloadedFromPack: true,
        reloadedClipCount: verifiedClipCount,
        clipsPlayable: verifiedClipsPlayable,
        sockets: verifiedSockets,
      },
      warnings: adopted.warnings,
      manifest: adopted.manifest,
    };
  }

  if (method === 'paracritter.audit') {
    const rawIn = typeof params.creaturePath === 'string' ? params.creaturePath.trim() : '';
    if (!rawIn) throw new Error('paracritter.audit requires params.creaturePath');

    const resolved = resolveCreatureInput(rawIn, params);
    const { abs: glbAbs, buffer: glbBuf } = readFileArrayBuffer(resolved.glbPath);
    const report = await withSilentStdout(() =>
      auditCreatureGlb(glbBuf, {
        adapter: resolved.adapter,
        boneMap: resolved.boneMap,
        targetRig:
          typeof params.targetRig === 'string' && params.targetRig.trim()
            ? (params.targetRig.trim() as CreatureFamilyId)
            : undefined,
        footStyle: parseFootStyle(params.footStyle),
        clipName: typeof params.clip === 'string' && params.clip.trim() ? params.clip.trim() : undefined,
        fps: typeof params.fps === 'number' && params.fps > 0 ? params.fps : 30,
        loop: params.loop === true ? true : undefined,
        sourceManifest: resolved.sourceManifest,
        failOnAdoptedGait: params.failOnAdoptedGait === true,
        ...(!resolved.adapter && !resolved.boneMap && resolved.conformanceHint
          ? { conformance: resolved.conformanceHint }
          : {}),
      }),
    );

    return {
      ...report,
      creaturePath: path.resolve(rawIn),
      glbPath: glbAbs,
      sourceManifest: resolved.sourceManifestPath ?? null,
    };
  }

  if (method === 'paracritter.convert') {
    const rawIn = typeof params.creaturePath === 'string' ? params.creaturePath.trim() : '';
    const outPath = typeof params.out === 'string' ? params.out.trim() : '';
    if (!rawIn) throw new Error('paracritter.convert requires params.creaturePath');
    if (!outPath) throw new Error('paracritter.convert requires params.out');

    const to = typeof params.to === 'string' && params.to.trim() ? params.to.trim().toLowerCase() : 'conformant';
    if (to !== 'conformant') {
      throw new Error(`paracritter.convert: unsupported --to "${to}" (expected "conformant")`);
    }

    const resolved = resolveCreatureInput(rawIn, params);
    const { abs: glbAbs, buffer: glbBuf } = readFileArrayBuffer(resolved.glbPath);
    const extraClipGlbs = resolved.extraClipPaths.map((p) => readFileArrayBuffer(p).buffer);

    const outAbs = path.resolve(outPath);
    const defaultManifestOut = /\.glb$/i.test(outAbs)
      ? outAbs.replace(/\.glb$/i, '.manifest.json')
      : `${outAbs}.manifest.json`;
    const manifestOut =
      typeof params.manifestOut === 'string' && params.manifestOut.trim()
        ? path.resolve(params.manifestOut.trim())
        : defaultManifestOut;
    const packOut =
      typeof params.packOut === 'string' && params.packOut.trim()
        ? path.resolve(params.packOut.trim())
        : undefined;

    const clipsFilter = Array.isArray(params.clips)
      ? params.clips.map((c) => String(c).trim()).filter(Boolean)
      : typeof params.clip === 'string' && params.clip.trim()
        ? [params.clip.trim()]
        : undefined;

    const converted = await withSilentStdout(() =>
      convertCreatureGlbToConformant(glbBuf, {
        to: 'conformant',
        species: resolved.speciesHint,
        adapter: resolved.adapter,
        boneMap: resolved.boneMap,
        targetRig:
          typeof params.targetRig === 'string' && params.targetRig.trim()
            ? (params.targetRig.trim() as CreatureFamilyId)
            : undefined,
        footStyle: parseFootStyle(params.footStyle),
        clips: clipsFilter,
        extraClipGlbs,
        sourceManifest: resolved.sourceManifest,
        fps: typeof params.fps === 'number' && params.fps > 0 ? params.fps : 30,
        replantFeet: params.replantFeet === false ? false : true,
        sourceLabel: path.basename(glbAbs),
        buildPack: Boolean(packOut),
      }),
    );

    fs.mkdirSync(path.dirname(outAbs), { recursive: true });
    fs.writeFileSync(outAbs, Buffer.from(converted.glb));

    const relExportedGlb = path.relative(path.dirname(manifestOut), outAbs) || path.basename(outAbs);
    const writtenConvertedManifest = {
      ...converted.manifest,
      glbPath: relExportedGlb,
    };
    fs.mkdirSync(path.dirname(manifestOut), { recursive: true });
    fs.writeFileSync(manifestOut, JSON.stringify(writtenConvertedManifest, null, 2) + '\n', 'utf-8');

    let packBytes: number | undefined;
    if (packOut && converted.pack) {
      const encoded = packSpeciesPack(converted.pack);
      fs.mkdirSync(path.dirname(packOut), { recursive: true });
      fs.writeFileSync(packOut, Buffer.from(encoded));
      packBytes = encoded.byteLength;
    }

    return {
      ok: converted.ok,
      species: converted.species,
      family: converted.family,
      footStyle: converted.footStyle,
      inGlb: glbAbs,
      out: outAbs,
      bytes: converted.glb.byteLength,
      manifestOut,
      ...(packOut ? { packOut, packBytes } : {}),
      transforms: converted.transforms,
      clips: converted.clips,
      before: {
        conformance: converted.before.conformance,
        status: converted.before.status,
        missingRequiredSlots: converted.before.missingRequiredSlots,
        originZMidM: converted.before.originZMidM,
        facingDotZ: converted.before.facingDotZ,
        warningCount: converted.before.warningCount,
        errorCount: converted.before.errorCount,
      },
      after: {
        conformance: converted.after.conformance,
        ok: converted.after.ok,
        status: converted.after.status,
        missingRequiredSlots: converted.after.missingRequiredSlots,
        originZMidM: converted.after.originZMidM,
        facingDotZ: converted.after.facingDotZ,
        warningCount: converted.after.warningCount,
        errorCount: converted.after.errorCount,
        issues: converted.after.audit.issues,
      },
      manifest: converted.manifest,
    };
  }

  if (method === 'paracritter.pattern') {
    const rawIn = String(params.creaturePath ?? params.glbPath ?? '');
    if (!rawIn) throw new Error('paracritter.pattern: missing creaturePath');
    const outRgbaPath = String(params.outRgbaPath ?? '');
    if (!outRgbaPath) throw new Error('paracritter.pattern: missing outRgbaPath');
    const width = Number(params.width ?? 512);
    const height = Number(params.height ?? 512);
    if (!(width > 0 && height > 0)) {
      throw new Error(`paracritter.pattern: invalid texture dimensions ${width}x${height}`);
    }

    const resolved = resolveCreatureInput(rawIn, params);
    const { abs: glbAbs, buffer: glbBuf } = readFileArrayBuffer(resolved.glbPath);
    const baseRgbaPath = typeof params.baseRgbaPath === 'string' && params.baseRgbaPath.trim()
      ? path.resolve(params.baseRgbaPath.trim())
      : null;
    const baseRgba = baseRgbaPath && fs.existsSync(baseRgbaPath)
      ? new Uint8Array(fs.readFileSync(baseRgbaPath))
      : null;

    const patternId = String(params.pattern ?? 'spotted') as CoatPatternId;
    const secondaryColor = typeof params.secondaryColor === 'string' && params.secondaryColor.trim()
      ? params.secondaryColor.trim()
      : '#e2d7c5';
    const markingColor = typeof params.markingColor === 'string' && params.markingColor.trim()
      ? params.markingColor.trim()
      : '#3b2d24';
    const primaryColor = typeof params.primaryColor === 'string' && params.primaryColor.trim()
      ? params.primaryColor.trim()
      : '#b89c7a';
    const mode: PatternBakeMode = params.mode === 'per-vertex' ? 'per-vertex' : 'per-texel';

    const baked = await withSilentStdout(async () => {
      const adopted = await adoptCreatureGlb(glbBuf, {
        sourceLabel: path.basename(glbAbs),
        species: resolved.speciesHint,
        adapter: resolved.adapter,
        boneMap: resolved.boneMap,
        sourceManifest: resolved.sourceManifest,
      });
      const tempId = `__pattern_bake_${adopted.species}_${Date.now()}`;
      const kernel = createSpeciesKernel({ ...adopted.pack, id: tempId });
      registerSpeciesKernel(kernel);
      try {
        const critter = createCritter({ species: tempId });
        try {
          return critter.bakePatternTexture({
            width,
            height,
            baseRgba,
            primaryColor,
            secondaryColor,
            markingColor,
            mode,
            gutterPx: typeof params.gutterPx === 'number' ? params.gutterPx : 3,
            blendStrength: typeof params.blendStrength === 'number' ? params.blendStrength : 1.0,
            seed: typeof params.seed === 'number' ? params.seed : 1,
            config: {
              pattern: patternId,
              patternScale: typeof params.patternScale === 'number' ? params.patternScale : 1.0,
              patternCoverage: typeof params.patternCoverage === 'number' ? params.patternCoverage : 0.45,
              patternSoftness: typeof params.patternSoftness === 'number' ? params.patternSoftness : 0.35,
              countershading: typeof params.countershading === 'number' ? params.countershading : 0.35,
            },
            markings: {
              blaze: typeof params.blaze === 'number' ? params.blaze : 0,
              socks: typeof params.socks === 'number' ? params.socks : 0,
              dorsalStripe: typeof params.dorsalStripe === 'number' ? params.dorsalStripe : 0,
            },
          });
        } finally {
          critter.dispose();
        }
      } finally {
        unregisterSpeciesKernel(tempId);
      }
    });

    const outAbs = path.resolve(outRgbaPath);
    fs.mkdirSync(path.dirname(outAbs), { recursive: true });
    fs.writeFileSync(outAbs, Buffer.from(baked.rgba));

    return {
      ok: true,
      width: baked.width,
      height: baked.height,
      mode: baked.mode,
      pattern: patternId,
      featureCount: baked.featureCount,
      coveredTexels: baked.coveredTexels,
      patternedTexels: baked.patternedTexels,
      dilatedTexels: baked.dilatedTexels,
      sourceGlb: glbAbs,
    };
  }

  if (method === 'paracritter.tack') {
    const rawIn = String(params.creaturePath ?? params.glbPath ?? '');
    if (!rawIn) throw new Error('paracritter.tack: missing creaturePath');

    const resolved = resolveCreatureInput(rawIn, params);
    const { abs: glbAbs, buffer: glbBuf } = readFileArrayBuffer(resolved.glbPath);

    // Extract primary baseColor PNG bytes from source GLB (if present) so exported GLB retains original coat paint
    const extractSourceBaseColorPng = (buf: ArrayBuffer): { png: Uint8Array; nearest: boolean } | null => {
      try {
        const dv = new DataView(buf);
        if (buf.byteLength < 20 || dv.getUint32(0, true) !== 0x46546c67) return null;
        const jsonLen = dv.getUint32(12, true);
        const doc = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 20, jsonLen))) as {
          materials?: Array<{ pbrMetallicRoughness?: { baseColorTexture?: { index?: number } } }>;
          textures?: Array<{ source?: number; sampler?: number }>;
          samplers?: Array<{ magFilter?: number }>;
          images?: Array<{ bufferView?: number; mimeType?: string }>;
          bufferViews?: Array<{ byteOffset?: number; byteLength?: number }>;
        };
        const binChunkStart = 20 + jsonLen;
        if (binChunkStart + 8 > buf.byteLength) return null;
        const binStart = binChunkStart + 8;
        for (const mat of doc.materials ?? []) {
          const texIdx = mat?.pbrMetallicRoughness?.baseColorTexture?.index;
          if (typeof texIdx !== 'number') continue;
          const tex = doc.textures?.[texIdx];
          if (!tex || typeof tex.source !== 'number') continue;
          const img = doc.images?.[tex.source];
          if (!img || typeof img.bufferView !== 'number' || img.mimeType !== 'image/png') continue;
          const bv = doc.bufferViews?.[img.bufferView];
          if (!bv || !bv.byteLength) continue;
          const off = binStart + (bv.byteOffset ?? 0);
          if (off + bv.byteLength > buf.byteLength) continue;
          const sampler = typeof tex.sampler === 'number' ? doc.samplers?.[tex.sampler] : undefined;
          return {
            png: Uint8Array.from(new Uint8Array(buf, off, bv.byteLength)),
            nearest: sampler?.magFilter === 9728,
          };
        }
      } catch {
        // Ignore non-PNG or malformed textures
      }
      return null;
    };

    const sourcePaint = extractSourceBaseColorPng(glbBuf);
    const excludeMaterials = Array.isArray(params.excludeMaterials)
      ? params.excludeMaterials.map((s) => String(s).trim()).filter(Boolean)
      : undefined;

    const rawSlots = Array.isArray(params.slots)
      ? params.slots.map((s) => String(s).trim()).filter(Boolean)
      : typeof params.equip === 'string' && params.equip.trim()
        ? params.equip.split(',').map((s) => s.trim()).filter(Boolean)
        : [];

    const warpPatch: Partial<CritterParams> = {};
    const warpKeys: Array<[string, keyof CritterParams]> = [
      ['scale', 'frame.scale'],
      ['age', 'frame.age'],
      ['bodyLength', 'frame.bodyLength'],
      ['neckLength', 'frame.neckLength'],
      ['legLength', 'frame.legLength'],
      ['barrelGirth', 'frame.barrelGirth'],
      ['barrelDepth', 'frame.barrelDepth'],
      ['headSize', 'frame.headSize'],
      ['snoutLength', 'frame.snoutLength'],
      ['tailLength', 'frame.tailLength'],
      ['earSize', 'frame.earSize'],
    ];
    for (const [k, paramId] of warpKeys) {
      const val = params[k];
      if (typeof val === 'number' && Number.isFinite(val)) {
        (warpPatch as Record<string, number>)[paramId] = val;
      }
    }

    const outPath = typeof params.out === 'string' && params.out.trim() ? path.resolve(params.out.trim()) : null;
    const defaultManifestOut = outPath
      ? /\.glb$/i.test(outPath)
        ? outPath.replace(/\.glb$/i, '.manifest.json')
        : `${outPath}.manifest.json`
      : null;
    const manifestOut =
      typeof params.manifestOut === 'string' && params.manifestOut.trim()
        ? path.resolve(params.manifestOut.trim())
        : defaultManifestOut;
    if (outPath && manifestOut && path.resolve(outPath) === path.resolve(manifestOut)) {
      throw new Error(
        `paracritter.tack: output GLB path and manifestOut path must be distinct (both resolved to "${outPath}")`,
      );
    }

    const extraClipGlbs = resolved.extraClipPaths.map((p) => readFileArrayBuffer(p).buffer);

    const tint = {
      ...(typeof params.tintPrimary === 'string' && params.tintPrimary.trim() ? { primary: params.tintPrimary.trim() } : {}),
      ...(typeof params.tintSecondary === 'string' && params.tintSecondary.trim() ? { secondary: params.tintSecondary.trim() } : {}),
      ...(typeof params.tintMetal === 'string' && params.tintMetal.trim() ? { metal: params.tintMetal.trim() } : {}),
    };
    const hornStyle =
      typeof params.hornStyle === 'string' && ['curved', 'ram', 'straight', 'antlers'].includes(params.hornStyle)
        ? (params.hornStyle as 'curved' | 'ram' | 'straight' | 'antlers')
        : undefined;

    const result = await withSilentStdout(async () => {
      const adopted = await adoptCreatureGlb(glbBuf, {
        sourceLabel: path.basename(glbAbs),
        species: resolved.speciesHint,
        adapter: resolved.adapter,
        boneMap: resolved.boneMap,
        sourceManifest: resolved.sourceManifest,
        extraClipGlbs,
        excludeMaterials,
      });

      const tempId = `__tack_${adopted.species}_${Date.now()}`;
      const kernel = createSpeciesKernel({
        ...adopted.pack,
        id: tempId,
        ...(sourcePaint?.nearest ? { paint: { ...adopted.pack.paint, sampler: 'nearest' } } : {}),
      });
      registerSpeciesKernel(kernel);
      try {
        const critter = createCritter({
          species: tempId,
          params: warpPatch,
        });
        try {
          const equipResults: Array<{
            slot: string;
            canonicalSlot: string | null;
            pieceId: string;
            ok: boolean;
            supported: boolean;
            reason?: string;
            replacedSlots: readonly string[];
            clearanceAppliedM: number;
            mountKind?: string;
            bones?: readonly string[];
            reinEndpoints?: NonNullable<TackEquipResult['piece']>['reinEndpoints'];
          }> = [];

          for (const slotToken of rawSlots) {
            const res = critter.equipTack({
              slot: slotToken,
              tint: Object.keys(tint).length > 0 ? tint : undefined,
              options: {
                ...(hornStyle ? { hornStyle } : {}),
                ...(params.noReins === true ? { includeReins: false } : {}),
                ...(params.noStirrups === true ? { includeStirrups: false } : {}),
              },
            });
            equipResults.push({
              slot: res.slot,
              canonicalSlot: res.canonicalSlot,
              pieceId: res.pieceId,
              ok: res.ok,
              supported: res.supported,
              ...(res.reason ? { reason: res.reason } : {}),
              replacedSlots: res.replacedSlots,
              clearanceAppliedM: res.clearanceAppliedM,
              ...(res.piece
                ? {
                    mountKind: res.piece.mountKind,
                    bones: res.piece.boneNames,
                    ...(res.piece.reinEndpoints ? { reinEndpoints: res.piece.reinEndpoints } : {}),
                  }
                : {}),
            });
          }

          let outBytes = 0;
          if (outPath) {
            const glbOut = await critter.exportGLB({
              bakePattern: false,
              ...(sourcePaint
                ? {
                    bakedBaseColorPng: sourcePaint.png,
                    bakedBaseColorMaterialName: `${tempId}.coat`,
                    baseColorNearest: sourcePaint.nearest,
                  }
                : {}),
            });
            fs.mkdirSync(path.dirname(outPath), { recursive: true });
            fs.writeFileSync(outPath, Buffer.from(glbOut));
            outBytes = glbOut.byteLength;
          }

          const cleanManifest: Record<string, unknown> = {
            ...critter.manifest,
            species: adopted.species,
          };
          if (manifestOut) {
            const relFromManifest = (targetAbs: string): string =>
              path.relative(path.dirname(manifestOut), targetAbs) || path.basename(targetAbs);
            // Record the actual exported GLB (or source GLB if manifest-only) so the sidecar can
            // reopen extensionless (`--out outfitted`) and separately named (`--manifest-out`) exports (R11911-9).
            if (outPath) {
              cleanManifest.glbPath = relFromManifest(outPath);
            } else {
              cleanManifest.sourceGlb = relFromManifest(glbAbs);
            }
            if (typeof params.boneMap === 'string' && params.boneMap.trim()) {
              cleanManifest.boneMapPath = relFromManifest(path.resolve(params.boneMap.trim()));
            }
            fs.mkdirSync(path.dirname(manifestOut), { recursive: true });
            fs.writeFileSync(manifestOut, JSON.stringify(cleanManifest, null, 2) + '\n', 'utf-8');
          }

          return {
            ok: equipResults.every((r) => r.ok),
            species: adopted.species,
            family: adopted.adapter.targetFamily,
            conformance: adopted.conformance,
            adapter: adopted.adapter.adapterId,
            supportedTackSlots: [...critter.capabilities.supportedTackSlots].sort(),
            unsupportedTackSlots: critter.capabilities.unsupportedTackSlots,
            supportedRiderAnchors: [...critter.capabilities.supportedRiderAnchors].sort(),
            equipped: equipResults,
            activeTack: critter.listTack().map((p) => ({
              id: p.id,
              slot: p.slot,
              mountKind: p.mountKind,
              bones: p.boneNames,
              clearanceAppliedM: p.clearanceAppliedM,
              ...(p.reinEndpoints ? { reinEndpoints: p.reinEndpoints } : {}),
            })),
            ...(outPath ? { out: outPath, bytes: outBytes } : {}),
            ...(manifestOut ? { manifestOut } : {}),
            manifest: cleanManifest,
          };
        } finally {
          critter.dispose();
        }
      } finally {
        unregisterSpeciesKernel(tempId);
      }
    });

    return result;
  }

  throw new Error(`Unknown paracritter RPC method "${method}"`);
}
