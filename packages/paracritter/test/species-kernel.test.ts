import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AnimationClip, BoxGeometry, SkinnedMesh, Vector3, VectorKeyframeTrack } from 'three';
import { auditGlbAnimation } from '@asset-studio/motion';
import {
  coerceParam,
  computeVarietyTintColor,
  CORE_CANONICAL_LANDMARKS,
  createCritter,
  createCritterRecipe,
  createDefaultCritterParams,
  createSpeciesKernel,
  critterParamsInStream,
  dyeTintRgb01,
  evaluateCritterRecipe,
  fitBoneBoxGeometries,
  FIXED_DRAWS_PER_PARAM,
  getSpeciesKernel,
  getSupportedParamsForSpecies,
  getValidSpeciesIds,
  hasSpeciesKernel,
  listCreatureFamilies,
  listSpeciesKernels,
  mirrorCreatureBoneName,
  packSpeciesPack,
  parameterIssues,
  parseCritterRecipe,
  readGlbAssetExtras,
  RECIPE_STREAMS,
  registerSpeciesKernel,
  registerSpeciesPack,
  rerollCritterRecipe,
  sanitizeParamPatch,
  serializeCritterRecipe,
  setRecipeOverride,
  setRecipeStreamLock,
  setRecipeTraitLock,
  unpackSpeciesPack,
  unregisterSpeciesKernel,
  type CritterCompiledRules,
} from '../src/index.js';
import {
  initSpeciesPackFromFile,
  loadParacritterContractFromDir,
  loadSpeciesRegistryFromDir,
  resolveParacritterDataDir,
} from '../src/node.js';
import {
  buildSyntheticAdoptedPack,
  buildSyntheticAvianPack,
  buildSyntheticDigitigradeQuadPack,
  buildSyntheticUnguligradeEquidPack,
} from './fixtures/synthetic-species.js';

// Polyfill minimal FileReader for Three.js GLTFExporter in Node (mirroring body-kernel.test.ts)
if (typeof globalThis.FileReader === 'undefined') {
  class NodeFileReader {
    result: ArrayBuffer | string | null = null;
    onloadend: (() => void) | null = null;
    onload: (() => void) | null = null;
    onerror: ((err: unknown) => void) | null = null;
    readAsArrayBuffer(blob: Blob) {
      blob
        .arrayBuffer()
        .then((buf) => {
          this.result = buf;
          this.onload?.();
          this.onloadend?.();
        })
        .catch((err) => this.onerror?.(err));
    }
  }
  (globalThis as unknown as { FileReader: unknown }).FileReader = NodeFileReader;
}

describe('Paracritter SpeciesKernel, registry, 4-stream RNG recipes, and CritterModel E2E', () => {
  afterEach(() => {
    for (const k of listSpeciesKernels()) {
      unregisterSpeciesKernel(k.id);
    }
  });

  it('starts with zero registered default/synthetic species and validates species IDs dynamically', () => {
    expect(listSpeciesKernels()).toEqual([]);
    expect(getValidSpeciesIds()).toEqual([]);
    expect(hasSpeciesKernel('test-canid')).toBe(false);
    expect(() => getSpeciesKernel('test-canid')).toThrow(/Unknown SpeciesKernel/);
    expect(() => createCritter()).toThrow(/requires a registered species ID/);
    expect(() => createCritter({ species: 'test-canid' })).toThrow(/Unknown SpeciesKernel/);

    // Unregistered species fails parameter validation and is stripped by sanitizeParamPatch
    expect(parameterIssues({ 'frame.species': 'test-canid' }).length).toBeGreaterThan(0);
    expect(coerceParam('frame.species', 'test-canid')).toBe('');
    const sanBefore = sanitizeParamPatch({ 'frame.species': 'test-canid', 'frame.scale': 99 });
    expect(sanBefore.params['frame.species']).toBeUndefined();
    expect(sanBefore.params['frame.scale']).toBe(2.2);
    expect(sanBefore.adjusted.length).toBe(2);

    // Register two species of different limb styles & families
    const canidKernel = createSpeciesKernel(buildSyntheticDigitigradeQuadPack('test-canid'));
    const equidKernel = createSpeciesKernel(buildSyntheticUnguligradeEquidPack('test-equid'));
    const avianKernel = createSpeciesKernel(buildSyntheticAvianPack('test-avian'));

    registerSpeciesKernel(canidKernel);
    registerSpeciesKernel(equidKernel);
    registerSpeciesKernel(avianKernel);

    expect(hasSpeciesKernel('test-canid')).toBe(true);
    expect(hasSpeciesKernel('test-equid')).toBe(true);
    expect(hasSpeciesKernel('test-avian')).toBe(true);
    expect(listSpeciesKernels().map((k) => k.id)).toEqual(['test-canid', 'test-equid', 'test-avian']);
    expect(getSupportedParamsForSpecies('test-canid')).toBe('all');

    // Capabilities reflect family, footStyle, optionalBones, and default standard PBR renderPipeline
    expect(canidKernel.capabilities.family).toBe('quad-v1');
    expect(canidKernel.capabilities.footStyle?.front).toBe('digitigrade');
    expect(canidKernel.capabilities.renderPipeline).toBe('pbr-mesh-v1');
    expect(canidKernel.capabilities.conformance).toBe('conformant');
    expect(canidKernel.capabilities.optionalBones.has('front_scapula_l')).toBe(true);
    expect(canidKernel.capabilities.optionalBones.has('jaw')).toBe(true);
    expect(canidKernel.capabilities.optionalBones.has('front_hoof_l')).toBe(false);

    expect(equidKernel.capabilities.footStyle?.front).toBe('unguligrade');
    expect(equidKernel.capabilities.optionalBones.has('front_hoof_l')).toBe(true);
    expect(equidKernel.capabilities.optionalBones.has('jaw')).toBe(false);

    expect(avianKernel.capabilities.family).toBe('avian-v1');
    expect(avianKernel.capabilities.footStyle?.front).toBe('none');
    expect(avianKernel.capabilities.footStyle?.hind).toBe('digitigrade');
    expect(avianKernel.capabilities.optionalBones.has('wing_upper_l')).toBe(true);

    // VALID_SPECIES_IDS hook accepts registered IDs cleanly
    expect(parameterIssues({ 'frame.species': 'test-canid' })).toEqual([]);
    expect(parameterIssues({ 'frame.species': 'test-avian' })).toEqual([]);
    expect(coerceParam('frame.species', 'test-equid')).toBe('test-equid');
    expect(sanitizeParamPatch({ 'frame.species': 'test-avian' }).params['frame.species']).toBe('test-avian');

    // Unregistering immediately removes the species from validation
    expect(unregisterSpeciesKernel('test-equid')).toBe(true);
    expect(unregisterSpeciesKernel('test-equid')).toBe(false);
    expect(hasSpeciesKernel('test-equid')).toBe(false);
    expect(parameterIssues({ 'frame.species': 'test-equid' }).length).toBeGreaterThan(0);
    expect(coerceParam('frame.species', 'test-equid')).toBe('');
  });

  it('evaluates deterministic 4-stream locked RNG recipes with fixed draw counts and zero cross-trait drift', () => {
    registerSpeciesKernel(createSpeciesKernel(buildSyntheticDigitigradeQuadPack('test-canid')));

    const base = createCritterRecipe('test-canid', { seed: 421908 });
    const evalA = evaluateCritterRecipe(base);
    const evalB = evaluateCritterRecipe(base);
    expect(evalA.params).toEqual(evalB.params);

    // Every stream consumes exact FIXED_DRAWS_PER_PARAM per parameter
    for (const stream of RECIPE_STREAMS) {
      expect(evalA.drawsConsumed[stream]).toBe(
        critterParamsInStream(stream).length * FIXED_DRAWS_PER_PARAM,
      );
    }

    // Lock anatomy stream and reroll color + pattern -> anatomy & motion stay bit-identical
    const lockedAnatomy = setRecipeStreamLock(base, 'anatomy', true);
    const rerolledCoat = rerollCritterRecipe(lockedAnatomy, {
      streams: ['anatomy', 'color', 'pattern'],
      entropy: 777,
    });
    expect(rerolledCoat.seeds.anatomy).toBe(base.seeds.anatomy);
    expect(rerolledCoat.seeds.motion).toBe(base.seeds.motion);
    expect(rerolledCoat.seeds.color).not.toBe(base.seeds.color);
    expect(rerolledCoat.seeds.pattern).not.toBe(base.seeds.pattern);

    const evalAfterCoat = evaluateCritterRecipe(rerolledCoat);
    for (const def of critterParamsInStream('anatomy')) {
      expect(evalAfterCoat.params[def.id]).toBe(evalA.params[def.id]);
    }
    for (const def of critterParamsInStream('motion')) {
      expect(evalAfterCoat.params[def.id]).toBe(evalA.params[def.id]);
    }
    // Color and pattern streams actually varied
    const colorChanged = critterParamsInStream('color').some(
      (def) => evalAfterCoat.params[def.id] !== evalA.params[def.id],
    );
    const patternChanged = critterParamsInStream('pattern').some(
      (def) => evalAfterCoat.params[def.id] !== evalA.params[def.id],
    );
    expect(colorChanged).toBe(true);
    expect(patternChanged).toBe(true);

    // Per-trait lock invariance: lock `coat.tint` and reroll `color` -> `coat.tint` is preserved,
    // AND every sibling `color` trait evaluates identically to an unlocked reroll with the same seed!
    const withTraitLock = setRecipeTraitLock(base, 'coat.tint', true);
    const rerolledWithLock = rerollCritterRecipe(withTraitLock, { streams: ['color'], entropy: 999 });
    const rerolledNoLock = rerollCritterRecipe(base, { streams: ['color'], entropy: 999 });
    expect(rerolledWithLock.seeds.color).toBe(rerolledNoLock.seeds.color);

    const evalWithLock = evaluateCritterRecipe(rerolledWithLock);
    const evalNoLock = evaluateCritterRecipe(rerolledNoLock);
    expect(evalWithLock.params['coat.tint']).toBe(evalA.params['coat.tint']);
    for (const def of critterParamsInStream('color')) {
      if (def.id === 'coat.tint') continue;
      expect(evalWithLock.params[def.id]).toBe(evalNoLock.params[def.id]);
    }

    // Serialization round-trip preserves seeds, locks, overrides, and exact evaluated params
    const withOverride = setRecipeOverride(rerolledWithLock, 'frame.scale', 1.35);
    const json = serializeCritterRecipe(withOverride);
    const parsed = parseCritterRecipe(json);
    expect(parsed).toEqual(withOverride);
    expect(evaluateCritterRecipe(parsed).params).toEqual(evaluateCritterRecipe(withOverride).params);
    expect(evaluateCritterRecipe(parsed).params['frame.scale']).toBe(1.35);
  });

  it('exposes self-describing CritterTopology and synthesizes omitted canonical landmarks & anchors', () => {
    const canidPack = buildSyntheticDigitigradeQuadPack('test-canid', { omitLandmarks: true });
    const avianPack = buildSyntheticAvianPack('test-avian');
    const canidKernel = createSpeciesKernel(canidPack);
    const avianKernel = createSpeciesKernel(avianPack);
    registerSpeciesKernel(canidKernel);
    registerSpeciesKernel(avianKernel);

    // Both packs omitted explicit landmarks & eyes — fallback synthesis must populate all core landmarks cleanly
    const canidMorph = canidKernel.evaluateMorph(createDefaultCritterParams('test-canid'));
    const avianMorph = avianKernel.evaluateMorph(createDefaultCritterParams('test-avian'));

    expect(canidMorph.topology.speciesId).toBe('test-canid');
    expect(canidMorph.topology.skinVerts).toBe(canidPack.skinVerts);
    expect(canidMorph.topology.renderVerts).toBe(canidPack.renderVerts);
    expect(avianMorph.topology.speciesId).toBe('test-avian');
    expect(avianMorph.topology.skinVerts).toBe(avianPack.skinVerts);
    expect(avianMorph.topology.skinVerts).not.toBe(canidMorph.topology.skinVerts);

    for (const morph of [canidMorph, avianMorph]) {
      for (const lmId of CORE_CANONICAL_LANDMARKS) {
        const pt = morph.landmarks[lmId];
        expect(pt, `missing synthesized landmark "${lmId}" on ${morph.topology.speciesId}`).toBeDefined();
        expect(pt.every((c) => Number.isFinite(c))).toBe(true);
      }
      expect(morph.eyeL).not.toBeNull();
      expect(morph.eyeR).not.toBeNull();
      expect(morph.eyeL!.center[0]).toBeGreaterThan(0);
      expect(morph.eyeR!.center[0]).toBeLessThan(0);
    }

    // Quadruped synthesizes fore & hind limb landmarks; avian synthesizes wings & hind feet but no fore feet
    expect(canidMorph.landmarks.fore_foot_l).toBeDefined();
    expect(canidMorph.landmarks.hind_foot_l).toBeDefined();
    expect(canidMorph.landmarks.wing_root_l).toBeUndefined();

    expect(avianMorph.landmarks.fore_foot_l).toBeUndefined();
    expect(avianMorph.landmarks.hind_foot_l).toBeDefined();
    expect(avianMorph.landmarks.wing_root_l).toBeDefined();
    expect(avianMorph.landmarks.wing_tip_r).toBeDefined();

    // Landmark-formula anchors resolve and scale in lockstep with `frame.scale`
    const baseBack = canidMorph.anchors.back_carry;
    expect(baseBack).toBeDefined();
    expect(baseBack.bone).toBe('spine_02');
    const scaledMorph = canidKernel.evaluateMorph({
      ...createDefaultCritterParams('test-canid'),
      'frame.scale': 1.5,
    });
    expect(scaledMorph.anchors.back_carry.worldPosition[1]).toBeCloseTo(
      baseBack.worldPosition[1] * 1.5,
      3,
    );
    expect(scaledMorph.supportHeightM).toBeCloseTo(canidMorph.supportHeightM * 1.5, 3);
  });

  it('guards optional bones, supports optional compiledRules, rebuilds cleanly on species change, and plays clips', () => {
    let customRuleCalls = 0;
    const customRules: CritterCompiledRules = {
      solve: () => {
        customRuleCalls++;
      },
    };
    const canidPack = buildSyntheticDigitigradeQuadPack('test-canid');
    const equidPack = buildSyntheticUnguligradeEquidPack('test-equid');
    const avianPack = buildSyntheticAvianPack('test-avian');
    avianPack.compiledRules = customRules;

    registerSpeciesKernel(createSpeciesKernel(canidPack));
    registerSpeciesKernel(createSpeciesKernel(equidPack));
    registerSpeciesKernel(createSpeciesKernel(avianPack));

    const critter = createCritter({
      species: 'test-canid',
      params: {
        'frame.scale': 1.1,
        'frame.barrelGirth': 1.25,
        'coat.brightness': 1.15,
        'coat.warmth': 0.35,
      },
    });

    try {
      expect(critter.species).toBe('test-canid');
      expect(critter.family).toBe('quad-v1');
      expect(critter.rigProfile).toBe('quad-v1');
      expect(critter.buildGeneration).toBe(1);
      // compiledRules is null by default
      expect(critter.rig.compiledRules).toBeNull();
      // Native sparse target fired on frame.barrelGirth
      expect(critter.morph.targetsApplied.some((t) => t.id === 'barrel.wide' && t.weight > 0.7)).toBe(true);

      // Present bones pose accurately; absent optional bones (wings, hooves) return false/null safely
      expect(critter.hasBone('jaw')).toBe(true);
      expect(critter.hasBone('wing_upper_l')).toBe(false);
      expect(critter.setBoneRotation('jaw', [25, 0, 0])).toBe(true);
      expect(critter.getBoneRotation('jaw')![0]).toBeCloseTo(25, 1);
      expect(critter.setBoneRotation('wing_upper_l', [30, 0, 0])).toBe(false);
      expect(critter.getBoneRotation('wing_upper_l')).toBeNull();
      expect(critter.setBoneRotation('front_hoof_l', [10, 0, 0])).toBe(false);
      expect(critter.getSocket('nonexistent_slot')).toBeNull();
      expect(critter.getSocket('collar')).not.toBeNull();

      // Contract clip sampling & playback updates animated bones cleanly
      expect(critter.listClips()).toContain('idle');
      expect(critter.sampleClip('idle', 0.4)).toBe(true);
      const neckAfterSample = critter.getBoneRotation('neck_01');
      expect(neckAfterSample).not.toBeNull();
      expect(Math.abs(neckAfterSample![0])).toBeGreaterThan(1.0);
      critter.updateAnimation(0.2);
      critter.resetPose();
      expect(critter.getBoneRotation('neck_01')![0]).toBeCloseTo(0, 3);

      // Species change rebuilds the entire model cleanly (fresh skeleton, topology, sockets, manifest)
      const prevSkeleton = critter.rig.skeleton;
      const prevVerts = critter.topology.skinVerts;
      critter.set('frame.species', 'test-equid');
      expect(critter.buildGeneration).toBe(2);
      expect(critter.species).toBe('test-equid');
      expect(critter.rig.skeleton).not.toBe(prevSkeleton);
      expect(critter.topology.skinVerts).not.toBe(prevVerts);
      expect(critter.root.userData.species).toBe('test-equid');
      expect(critter.hasBone('front_hoof_l')).toBe(true);
      expect(critter.hasBone('jaw')).toBe(false);
      expect(critter.setBoneRotation('jaw', [20, 0, 0])).toBe(false);
      expect(critter.setBoneRotation('ear_01_l', [15, 0, 0])).toBe(false);
      expect(critter.setBoneRotation('eye_l', [10, 0, 0])).toBe(false);
      expect(critter.getSocket('saddle')).not.toBeNull();
      expect(critter.getSocket('rider_seat')).not.toBeNull();

      // Switch to avian-v1 (different family) with custom compiledRules
      critter.update({ 'frame.species': 'test-avian' });
      expect(critter.buildGeneration).toBe(3);
      expect(critter.family).toBe('avian-v1');
      expect(critter.rigProfile).toBe('avian-v1');
      expect(critter.rig.compiledRules).toBe(customRules);
      expect(customRuleCalls).toBeGreaterThan(0);
      expect(critter.hasBone('wing_upper_l')).toBe(true);
      expect(critter.hasBone('front_upperarm_l')).toBe(false);
      const beforePoseCalls = customRuleCalls;
      expect(critter.setBoneRotation('wing_upper_l', [0, 0, 20])).toBe(true);
      expect(customRuleCalls).toBeGreaterThan(beforePoseCalls);
    } finally {
      critter.dispose();
    }
  });

  it('exports conformant GLBs for multiple families/limb styles passing @asset-studio/motion creature audit joint coverage', async () => {
    registerSpeciesKernel(createSpeciesKernel(buildSyntheticDigitigradeQuadPack('test-canid')));
    registerSpeciesKernel(createSpeciesKernel(buildSyntheticUnguligradeEquidPack('test-equid')));
    registerSpeciesKernel(createSpeciesKernel(buildSyntheticAvianPack('test-avian')));

    const cases: Array<{ species: string; expectedRig: string; expectedLegs: number }> = [
      { species: 'test-canid', expectedRig: 'quad-v1', expectedLegs: 4 },
      { species: 'test-equid', expectedRig: 'quad-v1', expectedLegs: 4 },
      { species: 'test-avian', expectedRig: 'avian-v1', expectedLegs: 2 },
    ];

    for (const tc of cases) {
      const recipe = createCritterRecipe(tc.species, { seed: 101 });
      const critter = createCritter({ recipe });
      try {
        // Pose before export to confirm default poseMode='rest' still exports clean rest bind
        critter.setBoneRotation('head', [18, -12, 0]);
        const glb = await critter.exportGLB();

        expect(glb.byteLength).toBeGreaterThan(1024);
        const magic = new TextDecoder().decode(new Uint8Array(glb, 0, 4));
        expect(magic).toBe('glTF');

        // Verify glTF asset.extras carry rigProfile, species metadata, recipe, and manifest
        const extras = readGlbAssetExtras(glb);
        expect(extras).not.toBeNull();
        expect(extras!.rigProfile).toBe(tc.expectedRig);
        expect(extras!.contractVersion).toBe('creature-v1');
        expect(extras!.species).toBe(tc.species);
        expect(extras!.conformance).toBe('conformant');
        expect(extras!.renderPipeline).toBe('pbr-mesh-v1');
        expect(extras!.paracritterRecipe).toBeDefined();
        const embeddedManifest = extras!.paracritterManifest as {
          schema: string;
          family: string;
          legs: unknown[];
          ikLegs: unknown[];
          body: { hindMetres: number; foreMetres: number; supportHeightMetres?: number };
        };
        expect(embeddedManifest.schema).toBe('paracritter-manifest/1');
        expect(embeddedManifest.family).toBe(tc.expectedRig);
        expect(embeddedManifest.legs.length).toBe(tc.expectedLegs);
        expect(embeddedManifest.ikLegs.length).toBe(tc.expectedLegs);
        expect(typeof embeddedManifest.body.hindMetres).toBe('number');
        expect(typeof embeddedManifest.body.foreMetres).toBe('number');
        expect(embeddedManifest.body.supportHeightMetres).toBeGreaterThan(0);

        // Run @asset-studio/motion creature audit directly on the exported GLB
        const report = await auditGlbAnimation(glb, { targetRig: tc.expectedRig });
        expect(report.rigKind).toBe('creature');
        expect(report.targetRig).toBe(tc.expectedRig);
        expect(report.armature.hasSkinnedMesh).toBe(true);
        expect(report.joints.missingJoints).toEqual([]);
        expect(report.joints.matchedCount).toBe(report.joints.expectedCount);
        expect(report.ok).toBe(true);
      } finally {
        critter.dispose();
      }
    }
  }, 30_000);

  it('round-trips provisional .aspack v2 species packs with fail-loud staleness checks and adapted utilities', () => {
    const pack = buildSyntheticDigitigradeQuadPack('test-canid');
    const bytes = packSpeciesPack(pack);
    expect(bytes[0]).toBe(0x41); // 'A'
    expect(bytes[4]).toBe(2); // v2 header

    // Matching digest unpacks cleanly
    const unpacked = unpackSpeciesPack(bytes, { expectedInputSha256: 'a'.repeat(64) });
    expect(unpacked.id).toBe('test-canid');
    expect(unpacked.skinVerts).toBe(pack.skinVerts);
    expect(unpacked.bones.length).toBe(pack.bones.length);
    expect(unpacked.targets?.has('barrel.wide')).toBe(true);

    // Mismatched digest fails loudly (never silently binds stale pack)
    expect(() =>
      unpackSpeciesPack(bytes, { expectedInputSha256: 'f'.repeat(64) }),
    ).toThrow(/Stale SpeciesPack/);

    // Register via bytes & verify Node file loader round-trip
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paracritter-aspack-'));
    try {
      const packPath = path.join(tmpDir, 'test-canid.aspack');
      fs.writeFileSync(packPath, bytes);
      const kernel = initSpeciesPackFromFile(packPath, { expectedInputSha256: 'a'.repeat(64) });
      expect(kernel.id).toBe('test-canid');
      expect(hasSpeciesKernel('test-canid')).toBe(true);

      // Register directly from memory bytes also works
      unregisterSpeciesKernel('test-canid');
      registerSpeciesPack(bytes);
      expect(hasSpeciesKernel('test-canid')).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // Contract data & Node directory loaders
    expect(listCreatureFamilies()).toContain('quad-v1');
    expect(listCreatureFamilies()).toContain('avian-v1');
    expect(resolveParacritterDataDir()).not.toBeNull();
    const loadedContract = loadParacritterContractFromDir();
    expect(loadedContract.rigContract.contractVersion).toBe('creature-v1');
    const registryDoc = loadSpeciesRegistryFromDir();
    expect(registryDoc.species).toEqual({});

    // Adapted utilities: bone-box fitter & shadow-preserving dye tinting
    const box = new BoxGeometry(0.2, 0.2, 0.2);
    const fitted = fitBoneBoxGeometries([box], new Vector3(0, 0.8, 0.2), {
      bone: 'head',
      boxMinM: [-0.08, 0.02, -0.05],
      boxMaxM: [0.08, 0.16, 0.08],
      mirror: true,
    });
    expect(fitted.left.length).toBe(1);
    expect(fitted.right?.length).toBe(1);
    expect(mirrorCreatureBoneName('ear_01_l')).toBe('ear_01_r');
    expect(mirrorCreatureBoneName('head')).toBeNull();
    box.dispose();
    fitted.left.forEach((g) => g.dispose());
    fitted.right?.forEach((g) => g.dispose());

    const [r, g, b] = dyeTintRgb01(0.58, 0.58, 0.58, 0.6, 0.3, 0.2);
    expect(r).toBeCloseTo(0.6, 2);
    expect(g).toBeCloseTo(0.3, 2);
    expect(b).toBeCloseTo(0.2, 2);
    const variety = computeVarietyTintColor('#ffffff', 1.1, 0.5);
    expect(variety.r).toBeGreaterThan(variety.b);
  });

  it('keeps shared SpeciesKernel stateless across concurrent instances, updates landmarks with pose, and supports adopted rigs', async () => {
    registerSpeciesKernel(createSpeciesKernel(buildSyntheticDigitigradeQuadPack('test-canid')));
    registerSpeciesKernel(createSpeciesKernel(buildSyntheticAdoptedPack('test-adopted')));

    const small = createCritter({ species: 'test-canid', params: { 'frame.scale': 0.75 } });
    const large = createCritter({ species: 'test-canid', params: { 'frame.scale': 1.5 } });
    const adopted = createCritter({ species: 'test-adopted' });

    try {
      // Independent concurrent instances sharing one SpeciesKernel do not leak state
      expect(large.morph.supportHeightM).toBeCloseTo(small.morph.supportHeightM * 2.0, 2);
      const smallSnoutRest = small.getLandmarkWorld('snout_tip');
      const largeSnoutRest = large.getLandmarkWorld('snout_tip');
      expect(largeSnoutRest.y).toBeCloseTo(smallSnoutRest.y * 2.0, 2);

      // Posing head moves bone-bound snout_tip landmark live in world space
      small.setBoneRotation('head', [35, 0, 0]);
      const smallSnoutPosed = small.getLandmarkWorld('snout_tip');
      expect(smallSnoutPosed.distanceTo(smallSnoutRest)).toBeGreaterThan(0.03);
      small.resetPose();
      expect(small.getLandmarkWorld('snout_tip').distanceTo(smallSnoutRest)).toBeLessThan(1e-4);

      // Adopted foreign-rig creature loads, synthesizes fallback landmarks, and exports valid GLB + manifest
      expect(adopted.conformance).toBe('adopted');
      expect(adopted.rigProfile).toBe('adopted:custom/test');
      expect(adopted.manifest.conformance).toBe('adopted');
      expect(adopted.hasLandmark('crown')).toBe(true);
      expect(adopted.hasLandmark('withers')).toBe(true);
      expect(adopted.setBoneRotation('wing_upper_l', [10, 0, 0])).toBe(false);
      const glb = await adopted.exportGLB();
      const extras = readGlbAssetExtras(glb);
      expect(extras?.conformance).toBe('adopted');
      expect(extras?.rigProfile).toBe('adopted:custom/test');
    } finally {
      small.dispose();
      large.dispose();
      adopted.dispose();
    }
  });

  it('keeps CritterTopology and rendered geometry in exact sync across LOD switches (R11908-1)', () => {
    const pack = buildSyntheticDigitigradeQuadPack('test-canid');
    pack.lods = {
      low: {
        skinVerts: 3,
        renderVerts: 3,
        basePositions: new Float32Array([0, 0, 0.32, 0.1, 0.54, 0, -0.1, 0.54, -0.32]),
        uvMap: new Uint16Array([0, 1, 2]),
        uv: new Float32Array([0, 0, 1, 0, 0.5, 1]),
        tri: new Uint16Array([0, 1, 2]),
        skinTri: new Uint16Array([0, 1, 2]),
        regions: new Uint8Array([4, 0, 6]),
        skinIdx4: new Uint16Array([0, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]),
        skinW4: new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]),
      },
    };
    registerSpeciesKernel(createSpeciesKernel(pack));

    const critter = createCritter({ species: 'test-canid', quality: 'low' });
    try {
      expect(critter.morph.quality).toBe('low');
      expect(critter.topology.skinVerts).toBe(3);
      expect(critter.topology.renderVerts).toBe(3);
      expect(critter.topology.skinTri.length).toBe(3);
      expect(critter.topology.regions.length).toBe(3);
      expect(Array.from(critter.topology.regions)).toEqual([4, 0, 6]);
      expect(critter.meshes['body.skin'].geometry.getAttribute('position').count).toBe(3);

      // Switching back to medium updates both topology and rendered geometry in lockstep
      critter.setQuality('medium');
      expect(critter.morph.quality).toBe('medium');
      expect(critter.topology.skinVerts).toBe(pack.skinVerts);
      expect(critter.topology.renderVerts).toBe(pack.renderVerts);
      expect(critter.meshes['body.skin'].geometry.getAttribute('position').count).toBe(pack.renderVerts);
    } finally {
      critter.dispose();
    }
  });

  it('computes manifest rest contacts from model-local rest data even when posed or translated before addClip (R11908-2)', async () => {
    registerSpeciesKernel(createSpeciesKernel(buildSyntheticDigitigradeQuadPack('test-canid')));
    const critter = createCritter({ species: 'test-canid' });
    try {
      const restFl = critter.manifest.ikLegs?.find((l) => l.id === 'fl')?.restContactMetres;
      expect(restFl).toBeDefined();
      const restBody = structuredClone(critter.manifest.body);

      // Pose forelimb strongly AND move scene root away from origin before adding a clip
      critter.setBoneRotation('front_upperarm_l', [50, 0, 0]);
      critter.root.position.set(4.5, 1.2, -3.0);
      critter.root.updateMatrixWorld(true);

      const extraClip = new AnimationClip('alert', 1.0, []);
      critter.addClip(extraClip, { loops: true, plantsFeet: true });

      const flAfterAdd = critter.manifest.ikLegs?.find((l) => l.id === 'fl')?.restContactMetres;
      expect(flAfterAdd).toEqual(restFl);
      expect(critter.manifest.body).toEqual(restBody);

      const glb = await critter.exportGLB();
      const extras = readGlbAssetExtras(glb);
      const embedded = extras?.paracritterManifest as {
        ikLegs?: Array<{ id: string; restContactMetres?: number[] }>;
        body?: Record<string, unknown>;
      };
      expect(embedded.ikLegs?.find((l) => l.id === 'fl')?.restContactMetres).toEqual(restFl);
      expect(embedded.body).toEqual(restBody);
    } finally {
      critter.dispose();
    }
  });

  it('keeps eight-weight species undeformed at rest on live SkinnedMesh while retaining full 8-weight export data (R11908-3)', async () => {
    const pack = buildSyntheticDigitigradeQuadPack('test-canid-8w');
    const skinIdx8 = new Uint16Array(pack.skinVerts * 8);
    const skinW8 = new Float32Array(pack.skinVerts * 8);
    for (let v = 0; v < pack.skinVerts; v++) {
      for (let k = 0; k < 8; k++) {
        skinIdx8[v * 8 + k] = k % pack.bones.length;
        skinW8[v * 8 + k] = 0.125;
      }
    }
    delete pack.skinIdx4;
    delete pack.skinW4;
    pack.skinIdx8 = skinIdx8;
    pack.skinW8 = skinW8;
    registerSpeciesKernel(createSpeciesKernel(pack));

    const critter = createCritter({ species: 'test-canid-8w' });
    try {
      const skinMesh = critter.meshes['body.skin'] as SkinnedMesh;
      const geom = skinMesh.geometry;
      const posAttr = geom.getAttribute('position');
      const wAttr = geom.getAttribute('skinWeight');

      // Live skinWeight sums to 1.0 (no JOINTS_1/WEIGHTS_1 half-weight shrinkage on stock Three.js SkinnedMesh)
      expect(geom.getAttribute('JOINTS_1')).toBeUndefined();
      expect(geom.getAttribute('WEIGHTS_1')).toBeUndefined();
      const wSum = wAttr.getX(0) + wAttr.getY(0) + wAttr.getZ(0) + wAttr.getW(0);
      expect(wSum).toBeCloseTo(1.0, 5);

      // Applying Three.js bone skinning at rest leaves vertex 0 at its exact rest position
      skinMesh.skeleton.update();
      const restV0 = new Vector3().fromBufferAttribute(posAttr, 0);
      const skinnedV0 = restV0.clone();
      skinMesh.applyBoneTransform(0, skinnedV0);
      expect(skinnedV0.distanceTo(restV0)).toBeLessThan(1e-5);

      // Opt-in 8-weight GLB export writes JOINTS_1/WEIGHTS_1 and restores live 4-weight geometry afterwards
      const glb8 = await critter.exportGLB({ maxWeights: 8 });
      const view = new DataView(glb8);
      const jsonLen = view.getUint32(12, true);
      const doc = JSON.parse(new TextDecoder().decode(new Uint8Array(glb8, 20, jsonLen))) as {
        meshes?: Array<{ primitives?: Array<{ attributes?: Record<string, number> }> }>;
      };
      const attrs = doc.meshes?.[0]?.primitives?.[0]?.attributes ?? {};
      expect(attrs.JOINTS_0).toBeDefined();
      expect(attrs.WEIGHTS_0).toBeDefined();
      expect(attrs.JOINTS_1).toBeDefined();
      expect(attrs.WEIGHTS_1).toBeDefined();
      expect(skinMesh.geometry.getAttribute('JOINTS_1')).toBeUndefined();
    } finally {
      critter.dispose();
    }
  });

  it('derives reroll entropy per stream so locking one stream never changes other streams (R11908-4)', () => {
    registerSpeciesKernel(createSpeciesKernel(buildSyntheticDigitigradeQuadPack('test-canid')));
    const base = createCritterRecipe('test-canid', { seed: 42 });
    const lockedAnatomy = setRecipeStreamLock(base, 'anatomy', true);

    const unlockedReroll = rerollCritterRecipe(base, {
      streams: ['anatomy', 'color', 'pattern'],
      entropy: 999,
    });
    const lockedReroll = rerollCritterRecipe(lockedAnatomy, {
      streams: ['anatomy', 'color', 'pattern'],
      entropy: 999,
    });
    const colorOnlyReroll = rerollCritterRecipe(base, {
      streams: ['color'],
      entropy: 999,
    });

    // Locking anatomy leaves anatomy untouched while giving color & pattern bit-identical rerolls
    expect(lockedReroll.seeds.anatomy).toBe(base.seeds.anatomy);
    expect(lockedReroll.seeds.color).toBe(unlockedReroll.seeds.color);
    expect(lockedReroll.seeds.pattern).toBe(unlockedReroll.seeds.pattern);
    expect(colorOnlyReroll.seeds.color).toBe(unlockedReroll.seeds.color);

    const evalUnlocked = evaluateCritterRecipe(unlockedReroll).params;
    const evalLocked = evaluateCritterRecipe(lockedReroll).params;
    expect(evalLocked['coat.tint']).toBe(evalUnlocked['coat.tint']);
    for (const def of [...critterParamsInStream('color'), ...critterParamsInStream('pattern')]) {
      expect(evalLocked[def.id]).toBe(evalUnlocked[def.id]);
    }
  });

  it('preserves live animated bone translations and scales across rest-mode GLB export (R11908-5)', async () => {
    registerSpeciesKernel(createSpeciesKernel(buildSyntheticDigitigradeQuadPack('test-canid')));
    const critter = createCritter({ species: 'test-canid' });
    try {
      const pelvisBone = critter.rig.bonesByName.get('pelvis')!;
      const chestBone = critter.rig.bonesByName.get('chest')!;
      const restPelvisLocal = pelvisBone.position.clone();

      const jumpClip = new AnimationClip('jump_test', 1.0, [
        new VectorKeyframeTrack(
          'pelvis.position',
          [0, 0.5, 1.0],
          [
            restPelvisLocal.x, restPelvisLocal.y, restPelvisLocal.z,
            restPelvisLocal.x, restPelvisLocal.y + 0.20, restPelvisLocal.z,
            restPelvisLocal.x, restPelvisLocal.y, restPelvisLocal.z,
          ],
        ),
        new VectorKeyframeTrack(
          'chest.scale',
          [0, 0.5, 1.0],
          [1, 1, 1, 1.08, 1.04, 1.06, 1, 1, 1],
        ),
      ]);

      critter.addClip(jumpClip, { loops: false, plantsFeet: false });
      expect(critter.sampleClip('jump_test', 0.5)).toBe(true);

      const pelvisWorldBefore = critter.getBoneWorldPosition('pelvis')!;
      expect(pelvisWorldBefore.y).toBeCloseTo(0.74, 3);
      expect(chestBone.scale.x).toBeCloseTo(1.08, 4);

      const glb = await critter.exportGLB();
      expect(glb.byteLength).toBeGreaterThan(1024);

      // Live animated translation and scale remain completely intact after rest-mode export
      const pelvisWorldAfter = critter.getBoneWorldPosition('pelvis')!;
      expect(pelvisWorldAfter.y).toBeCloseTo(pelvisWorldBefore.y, 5);
      expect(chestBone.scale.x).toBeCloseTo(1.08, 5);
      expect(chestBone.scale.y).toBeCloseTo(1.04, 5);
      expect(chestBone.scale.z).toBeCloseTo(1.06, 5);
    } finally {
      critter.dispose();
    }
  });

  it('round-trips 32-bit triangle and uvMap index arrays losslessly on small meshes in .aspack (R11908-6)', () => {
    const pack = buildSyntheticDigitigradeQuadPack('test-canid-u32');
    expect(pack.renderVerts).toBeLessThan(65535);
    const tri32 = Uint32Array.from(pack.tri);
    const skinTri32 = Uint32Array.from(pack.skinTri);
    const uvMap32 = Uint32Array.from(pack.uvMap);
    pack.tri = tri32;
    pack.skinTri = skinTri32;
    pack.uvMap = uvMap32;

    const bytes = packSpeciesPack(pack);
    const unpacked = unpackSpeciesPack(bytes);

    expect(unpacked.tri).toBeInstanceOf(Uint32Array);
    expect(unpacked.skinTri).toBeInstanceOf(Uint32Array);
    expect(unpacked.uvMap).toBeInstanceOf(Uint32Array);
    expect(unpacked.tri.length).toBe(tri32.length);
    expect(unpacked.skinTri.length).toBe(skinTri32.length);
    expect(unpacked.uvMap.length).toBe(uvMap32.length);
    expect(Array.from(unpacked.tri.slice(0, 12))).toEqual(Array.from(tri32.slice(0, 12)));
    expect(Array.from(unpacked.skinTri.slice(0, 12))).toEqual(Array.from(skinTri32.slice(0, 12)));
    expect(Array.from(unpacked.uvMap.slice(0, 12))).toEqual(Array.from(uvMap32.slice(0, 12)));
  });

  it('isolates overlapping GLB exports so mixed weight/pose modes never interfere or corrupt live mesh/pose (R11908-7)', async () => {
    const pack = buildSyntheticDigitigradeQuadPack('test-canid-concurrent');
    const skinIdx8 = new Uint16Array(pack.skinVerts * 8);
    const skinW8 = new Float32Array(pack.skinVerts * 8);
    for (let v = 0; v < pack.skinVerts; v++) {
      for (let k = 0; k < 8; k++) {
        skinIdx8[v * 8 + k] = k % pack.bones.length;
        skinW8[v * 8 + k] = 0.125;
      }
    }
    delete pack.skinIdx4;
    delete pack.skinW4;
    pack.skinIdx8 = skinIdx8;
    pack.skinW8 = skinW8;
    registerSpeciesKernel(createSpeciesKernel(pack));

    const critter = createCritter({ species: 'test-canid-concurrent' });
    try {
      const skinMesh = critter.meshes['body.skin'] as SkinnedMesh;
      const liveGeomBefore = skinMesh.geometry;
      const pelvisBone = critter.rig.bonesByName.get('pelvis')!;
      const restPelvisLocal = pelvisBone.position.clone();

      // Apply live pose + animated translation before firing overlapping exports
      const shiftClip = new AnimationClip('shift', 1.0, [
        new VectorKeyframeTrack(
          'pelvis.position',
          [0, 1.0],
          [
            restPelvisLocal.x, restPelvisLocal.y + 0.15, restPelvisLocal.z,
            restPelvisLocal.x, restPelvisLocal.y + 0.15, restPelvisLocal.z,
          ],
        ),
      ]);
      critter.addClip(shiftClip, { loops: false, plantsFeet: false });
      critter.sampleClip('shift', 0.5);
      critter.setBoneRotation('head', [33, 0, 0]);
      const pelvisYBefore = critter.getBoneWorldPosition('pelvis')!.y;

      // Start four overlapping exports without awaiting between them
      const p4 = critter.exportGLB();
      const p8a = critter.exportGLB({ maxWeights: 8 });
      const p8b = critter.exportGLB({ maxWeights: 8 });
      const pCurrent = critter.exportGLB({ poseMode: 'current' });

      const [glb4, glb8a, glb8b, glbCurrent] = await Promise.all([p4, p8a, p8b, pCurrent]);

      const readPrimAttrs = (glb: ArrayBuffer): Record<string, number> => {
        const dv = new DataView(glb);
        const len = dv.getUint32(12, true);
        const doc = JSON.parse(new TextDecoder().decode(new Uint8Array(glb, 20, len))) as {
          meshes?: Array<{ primitives?: Array<{ attributes?: Record<string, number> }> }>;
        };
        return doc.meshes?.[0]?.primitives?.[0]?.attributes ?? {};
      };

      // Default 4-weight exports MUST NOT leak JOINTS_1/WEIGHTS_1 from overlapping 8-weight exports
      const attrs4 = readPrimAttrs(glb4);
      expect(attrs4.JOINTS_0).toBeDefined();
      expect(attrs4.WEIGHTS_0).toBeDefined();
      expect(attrs4.JOINTS_1).toBeUndefined();
      expect(attrs4.WEIGHTS_1).toBeUndefined();

      const attrsCurrent = readPrimAttrs(glbCurrent);
      expect(attrsCurrent.JOINTS_1).toBeUndefined();
      expect(attrsCurrent.WEIGHTS_1).toBeUndefined();

      // Both overlapping 8-weight exports MUST contain full JOINTS_1/WEIGHTS_1
      for (const glb8 of [glb8a, glb8b]) {
        const attrs8 = readPrimAttrs(glb8);
        expect(attrs8.JOINTS_0).toBeDefined();
        expect(attrs8.WEIGHTS_0).toBeDefined();
        expect(attrs8.JOINTS_1).toBeDefined();
        expect(attrs8.WEIGHTS_1).toBeDefined();
      }

      // Live pose, animated translation, and live geometry remain 100% untouched (never disposed or mutated)
      expect(critter.getBoneRotation('head')![0]).toBeCloseTo(33, 3);
      expect(critter.getBoneWorldPosition('pelvis')!.y).toBeCloseTo(pelvisYBefore, 5);
      expect(skinMesh.geometry).toBe(liveGeomBefore);
      expect(skinMesh.geometry.getAttribute('JOINTS_1')).toBeUndefined();
      expect(skinMesh.geometry.getAttribute('WEIGHTS_1')).toBeUndefined();
      const wAttr = skinMesh.geometry.getAttribute('skinWeight');
      expect(wAttr.getX(0) + wAttr.getY(0) + wAttr.getZ(0) + wAttr.getW(0)).toBeCloseTo(1.0, 5);

      // Rest-mode 4-weight GLB still passes full @asset-studio/motion creature audit
      const audit = await auditGlbAnimation(glb4, { targetRig: 'quad-v1' });
      expect(audit.ok).toBe(true);
      expect(audit.joints.missingJoints).toEqual([]);
    } finally {
      critter.dispose();
    }
  }, 20_000);

  it('remaps UUID-targeted animation tracks across isolated GLB export clones (R11908-8)', async () => {
    registerSpeciesKernel(createSpeciesKernel(buildSyntheticDigitigradeQuadPack('test-canid')));
    const critter = createCritter({ species: 'test-canid' });
    try {
      const headBone = critter.rig.bonesByName.get('head')!;
      const restHeadLocal = headBone.position.clone();
      const uuidTrackName = `${headBone.uuid}.position`;
      const uuidClip = new AnimationClip('uuid_nod', 1.0, [
        new VectorKeyframeTrack(
          uuidTrackName,
          [0, 0.5, 1.0],
          [
            restHeadLocal.x, restHeadLocal.y, restHeadLocal.z,
            restHeadLocal.x, restHeadLocal.y + 0.04, restHeadLocal.z,
            restHeadLocal.x, restHeadLocal.y, restHeadLocal.z,
          ],
        ),
      ]);

      critter.addClip(uuidClip, { loops: true, plantsFeet: true });
      // Track plays live on the CritterModel
      expect(critter.sampleClip('uuid_nod', 0.5)).toBe(true);
      expect(headBone.position.y).toBeCloseTo(restHeadLocal.y + 0.04, 4);

      const glb = await critter.exportGLB({ animations: [uuidClip] });
      const dv = new DataView(glb);
      const jsonLen = dv.getUint32(12, true);
      const doc = JSON.parse(new TextDecoder().decode(new Uint8Array(glb, 20, jsonLen))) as {
        nodes?: Array<{ name?: string }>;
        animations?: Array<{ name?: string; channels?: Array<{ target?: { node?: number; path?: string } }> }>;
      };

      // Original clip track name was not mutated
      expect(uuidClip.tracks[0].name).toBe(uuidTrackName);
      // Exported GLB preserves the animation channel targeting the `head` node
      const exportedAnim = doc.animations?.find((a) => a.name === 'uuid_nod');
      expect(exportedAnim).toBeDefined();
      expect(exportedAnim!.channels?.length).toBe(1);
      const targetNodeIdx = exportedAnim!.channels![0].target?.node;
      expect(targetNodeIdx).toBeDefined();
      expect(doc.nodes?.[targetNodeIdx!]?.name).toBe('head');
      expect(exportedAnim!.channels![0].target?.path).toBe('translation');
    } finally {
      critter.dispose();
    }
  });

  it('applies optional compiledRules helper solver to default rest-mode GLB exports without mutating live rig (R11908-9)', async () => {
    const pack = buildSyntheticDigitigradeQuadPack('test-canid-rules');
    const ruleOffsetY = 0.035;
    pack.compiledRules = {
      solve: (liveRig) => {
        const head = liveRig.bonesByName.get('head');
        const restPos = liveRig.restLocalPos.get('head');
        if (head && restPos) {
          head.position.set(restPos.x, restPos.y + ruleOffsetY, restPos.z);
        }
      },
    };
    registerSpeciesKernel(createSpeciesKernel(pack));

    const critter = createCritter({ species: 'test-canid-rules' });
    try {
      const restLocalHead = critter.rig.restLocalPos.get('head')!;
      const solvedRestHeadY = restLocalHead.y + ruleOffsetY;

      // Live rest pose applies the helper rule
      expect(critter.rig.bonesByName.get('head')!.position.y).toBeCloseTo(solvedRestHeadY, 5);

      // Pose head away from rest before running default rest-mode export
      critter.setBoneRotation('head', [28, 0, 0]);
      const restGlb = await critter.exportGLB();

      // Exported rest GLB carries the exact solved helper offset (+0.035 m) on `head`
      const readHeadTranslationY = (glb: ArrayBuffer): number => {
        const dv = new DataView(glb);
        const len = dv.getUint32(12, true);
        const doc = JSON.parse(new TextDecoder().decode(new Uint8Array(glb, 20, len))) as {
          nodes?: Array<{ name?: string; translation?: [number, number, number] }>;
        };
        const headNode = doc.nodes?.find((n) => n.name === 'head');
        expect(headNode?.translation).toBeDefined();
        return headNode!.translation![1];
      };

      expect(readHeadTranslationY(restGlb)).toBeCloseTo(solvedRestHeadY, 4);

      // Live rotation remained completely untouched by default rest export
      expect(critter.getBoneRotation('head')![0]).toBeCloseTo(28, 3);
      critter.resetPose();
      const currentGlb = await critter.exportGLB({ poseMode: 'current' });
      expect(readHeadTranslationY(restGlb)).toBeCloseTo(readHeadTranslationY(currentGlb), 5);
    } finally {
      critter.dispose();
    }
  });

  it('preserves animation-level userData extras on both named and UUID-remapped exported clips (R11908-10)', async () => {
    registerSpeciesKernel(createSpeciesKernel(buildSyntheticDigitigradeQuadPack('test-canid')));
    const critter = createCritter({ species: 'test-canid' });
    try {
      const headBone = critter.rig.bonesByName.get('head')!;
      const restHeadLocal = headBone.position.clone();

      const namedClip = new AnimationClip('named_nod', 1.0, [
        new VectorKeyframeTrack(
          'head.position',
          [0, 0.5, 1.0],
          [
            restHeadLocal.x, restHeadLocal.y, restHeadLocal.z,
            restHeadLocal.x, restHeadLocal.y + 0.03, restHeadLocal.z,
            restHeadLocal.x, restHeadLocal.y, restHeadLocal.z,
          ],
        ),
      ]);
      namedClip.userData = {
        contactMarkers: [{ time: 0.5, foot: 'front_paw_l' }],
        source: 'paracritter-named',
      };

      const uuidTrackName = `${headBone.uuid}.position`;
      const uuidClip = new AnimationClip('uuid_nod_extras', 1.0, [
        new VectorKeyframeTrack(
          uuidTrackName,
          [0, 0.5, 1.0],
          [
            restHeadLocal.x, restHeadLocal.y, restHeadLocal.z,
            restHeadLocal.x, restHeadLocal.y + 0.05, restHeadLocal.z,
            restHeadLocal.x, restHeadLocal.y, restHeadLocal.z,
          ],
        ),
      ]);
      uuidClip.userData = {
        contactMarkers: [{ time: 0.25, foot: 'hind_paw_r' }, { time: 0.75, foot: 'front_paw_r' }],
        source: 'paracritter-uuid',
      };

      const glb = await critter.exportGLB({ animations: [namedClip, uuidClip] });
      const dv = new DataView(glb);
      const jsonLen = dv.getUint32(12, true);
      const doc = JSON.parse(new TextDecoder().decode(new Uint8Array(glb, 20, jsonLen))) as {
        nodes?: Array<{ name?: string }>;
        animations?: Array<{
          name?: string;
          extras?: Record<string, unknown>;
          channels?: Array<{ target?: { node?: number; path?: string } }>;
        }>;
      };

      const exportedNamed = doc.animations?.find((a) => a.name === 'named_nod');
      expect(exportedNamed).toBeDefined();
      expect(exportedNamed!.channels?.length).toBe(1);
      expect(doc.nodes?.[exportedNamed!.channels![0].target!.node!]?.name).toBe('head');
      expect(exportedNamed!.extras).toEqual({
        contactMarkers: [{ time: 0.5, foot: 'front_paw_l' }],
        source: 'paracritter-named',
      });

      const exportedUuid = doc.animations?.find((a) => a.name === 'uuid_nod_extras');
      expect(exportedUuid).toBeDefined();
      expect(exportedUuid!.channels?.length).toBe(1);
      expect(doc.nodes?.[exportedUuid!.channels![0].target!.node!]?.name).toBe('head');
      expect(exportedUuid!.extras).toEqual({
        contactMarkers: [{ time: 0.25, foot: 'hind_paw_r' }, { time: 0.75, foot: 'front_paw_r' }],
        source: 'paracritter-uuid',
      });

      // Live clips remain unmutated
      expect(uuidClip.tracks[0].name).toBe(uuidTrackName);
      expect(namedClip.userData.source).toBe('paracritter-named');
    } finally {
      critter.dispose();
    }
  });
});
