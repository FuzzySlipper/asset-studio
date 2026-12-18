import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BoxGeometry, Vector3 } from 'three';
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
});
