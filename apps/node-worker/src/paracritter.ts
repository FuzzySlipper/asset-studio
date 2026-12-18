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
  listCreatureAdapters,
  packSpeciesPack,
  parseCustomBoneMap,
  registerSpeciesKernel,
  unregisterSpeciesKernel,
  type CreatureBoneMapAdapter,
  type CritterConformanceLevel,
  type SourceCreatureManifest,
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

  if (/\.adopted\.json$/i.test(abs)) {
    bundlePath = abs;
    conformanceHint = 'adopted';
    const desc = JSON.parse(fs.readFileSync(abs, 'utf-8')) as Partial<AdoptedBundleDescriptor>;
    if (!desc.sourceGlb) {
      throw new Error(`${abs} is missing sourceGlb`);
    }
    glbPath = path.isAbsolute(desc.sourceGlb) ? desc.sourceGlb : path.resolve(path.dirname(abs), desc.sourceGlb);
    if (!adapter && !boneMap && typeof desc.adapter === 'string' && desc.adapter && desc.adapter !== 'unmapped-foreign') {
      if (desc.boneMapPath && fs.existsSync(desc.boneMapPath)) {
        boneMap = loadCustomBoneMapFile(desc.boneMapPath);
      } else if (desc.boneMap && Object.keys(desc.boneMap).length > 0 && desc.adapter.startsWith('custom')) {
        boneMap = parseCustomBoneMap({ id: desc.adapter, targetFamily: desc.targetFamily, facingOffsetDeg: desc.facingOffsetDeg, boneMap: desc.boneMap });
      } else {
        adapter = desc.adapter;
      }
    }
    if (!sourceManifestPath && desc.sourceManifestPath && fs.existsSync(desc.sourceManifestPath)) {
      sourceManifestPath = desc.sourceManifestPath;
    }
    if (!speciesHint && desc.species) speciesHint = desc.species;
    if (Array.isArray(desc.clipGlbs)) {
      for (const cp of desc.clipGlbs) {
        if (typeof cp === 'string' && fs.existsSync(cp)) extraClipPaths.push(cp);
      }
    }
  } else if (/\.manifest\.json$/i.test(abs)) {
    const manifestObj = JSON.parse(fs.readFileSync(abs, 'utf-8')) as Record<string, unknown>;
    const declaredConformance =
      manifestObj.conformance === 'conformant' || manifestObj.conformance === 'adopted'
        ? manifestObj.conformance
        : undefined;
    const resolveManifestGlbRef = (rawRef: unknown): string | null => {
      if (typeof rawRef !== 'string' || !rawRef.trim()) return null;
      const cand = path.isAbsolute(rawRef) ? rawRef : path.resolve(path.dirname(abs), rawRef);
      return fs.existsSync(cand) ? cand : null;
    };
    const exactStemGlb = abs.replace(/\.manifest\.json$/i, '.glb');
    const renamedAdoptionGlb = /\.(paracritter(-\d+)?|adopted)\.manifest\.json$/i.test(abs)
      ? abs.replace(/\.(paracritter(-\d+)?|adopted)\.manifest\.json$/i, '.glb')
      : null;

    // Optional sibling `<species>.adopted.json` bundle matching this manifest
    let siblingBundle: Partial<AdoptedBundleDescriptor> | null = null;
    if (declaredConformance === 'adopted' && typeof manifestObj.species === 'string' && manifestObj.species.trim()) {
      const candBundle = path.join(path.dirname(abs), `${manifestObj.species.trim()}.adopted.json`);
      if (fs.existsSync(candBundle)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(candBundle, 'utf-8')) as Partial<AdoptedBundleDescriptor>;
          if (!parsed.manifestPath || sameFilePath(parsed.manifestPath, abs)) {
            siblingBundle = parsed;
          }
        } catch {
          // ignore malformed sibling bundle
        }
      }
    }

    if (declaredConformance === 'adopted') {
      // Adopted manifests always prefer their explicit recorded sourceGlb (avoiding unrelated
      // same-stem decoys like `<species>.adopted.glb` and working from separate `--out-dir` folders).
      const explicitSource =
        resolveManifestGlbRef(manifestObj.sourceGlb) ??
        resolveManifestGlbRef(siblingBundle?.sourceGlb);
      if (explicitSource) {
        glbPath = explicitSource;
      } else if (fs.existsSync(exactStemGlb)) {
        glbPath = exactStemGlb;
      } else if (renamedAdoptionGlb && fs.existsSync(renamedAdoptionGlb)) {
        glbPath = renamedAdoptionGlb;
      } else {
        throw new Error(`Could not locate companion .glb beside manifest ${abs}`);
      }
    } else {
      // Conformant / legacy manifests prefer their recorded exported glbPath, then exact companion
      // `<stem>.glb` (e.g. `horse.paracritter.manifest.json` -> `horse.paracritter.glb`), then fallback.
      const explicitExported = resolveManifestGlbRef(manifestObj.glbPath);
      const explicitSource = resolveManifestGlbRef(manifestObj.sourceGlb);
      if (explicitExported) {
        glbPath = explicitExported;
      } else if (fs.existsSync(exactStemGlb)) {
        glbPath = exactStemGlb;
      } else if (explicitSource) {
        glbPath = explicitSource;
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
    // Only forward provenance.adapter as an active adoption mapping when the manifest itself
    // represents an adopted (foreign-rigged) creature — never when conformance is 'conformant'
    // (where provenance.adapter records the historical pre-conversion source convention).
    const prov = manifestObj.provenance as { adapter?: string } | undefined;
    if (declaredConformance === 'adopted' && !adapter && !boneMap) {
      if (siblingBundle?.boneMapPath && fs.existsSync(siblingBundle.boneMapPath)) {
        boneMap = loadCustomBoneMapFile(siblingBundle.boneMapPath);
      } else if (
        siblingBundle?.boneMap &&
        Object.keys(siblingBundle.boneMap).length > 0 &&
        typeof siblingBundle.adapter === 'string' &&
        siblingBundle.adapter.startsWith('custom')
      ) {
        boneMap = parseCustomBoneMap({
          id: siblingBundle.adapter,
          targetFamily: siblingBundle.targetFamily,
          facingOffsetDeg: siblingBundle.facingOffsetDeg,
          boneMap: siblingBundle.boneMap,
        });
      } else if (typeof prov?.adapter === 'string' && prov.adapter && prov.adapter !== 'creature-v1') {
        adapter = prov.adapter;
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

    const relSourceGlb = path.relative(path.dirname(manifestOut), glbAbs) || path.basename(glbAbs);
    const writtenManifest = {
      ...adopted.manifest,
      sourceGlb: relSourceGlb,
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

  throw new Error(`Unknown paracritter RPC method "${method}"`);
}
