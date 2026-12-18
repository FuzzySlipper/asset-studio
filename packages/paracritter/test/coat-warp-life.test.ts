import { afterEach, describe, expect, it } from 'vitest';
import { Color, DataTexture, MeshStandardMaterial, RGBAFormat, UnsignedByteType, Vector3 } from 'three';
import {
  attachGrownPiecesToSpeciesPack,
  buildProportionWarps,
  buildVertexNeighbors,
  composeWarps,
  createCritter,
  createSpeciesKernel,
  distPolyline,
  evaluateSpeciesVariety,
  featureDistance,
  listSpeciesKernels,
  packSpeciesPack,
  poissonFeatures,
  registerSpeciesKernel,
  smoothField,
  unpackSpeciesPack,
  unregisterSpeciesKernel,
  warpMesh,
  warpScaleAt,
} from '../src/index.js';
import {
  buildSyntheticAvianPack,
  buildSyntheticDigitigradeQuadPack,
  buildSyntheticUnguligradeEquidPack,
} from './fixtures/synthetic-species.js';

afterEach(() => {
  for (const k of listSpeciesKernels()) {
    unregisterSpeciesKernel(k.id);
  }
});

function measureNormalAlignmentAgainstTriangles(
  pos: Float32Array,
  nrm: Float32Array,
  tri: Uint16Array | Uint32Array,
): { minLen: number; maxLen: number; meanFaceDot: number; nanCount: number } {
  let minLen = Infinity;
  let maxLen = 0;
  let nanCount = 0;
  const nVerts = pos.length / 3;
  for (let i = 0; i < nVerts; i++) {
    const nx = nrm[i * 3];
    const ny = nrm[i * 3 + 1];
    const nz = nrm[i * 3 + 2];
    const l = Math.hypot(nx, ny, nz);
    if (!Number.isFinite(l)) {
      nanCount++;
      continue;
    }
    if (l < minLen) minLen = l;
    if (l > maxLen) maxLen = l;
  }

  let dotSum = 0;
  let validTris = 0;
  for (let t = 0; t + 2 < tri.length; t += 3) {
    const ia = tri[t] * 3;
    const ib = tri[t + 1] * 3;
    const ic = tri[t + 2] * 3;
    const abx = pos[ib] - pos[ia], aby = pos[ib + 1] - pos[ia + 1], abz = pos[ib + 2] - pos[ia + 2];
    const acx = pos[ic] - pos[ia], acy = pos[ic + 1] - pos[ia + 1], acz = pos[ic + 2] - pos[ia + 2];
    const fx = aby * acz - abz * acy;
    const fy = abz * acx - abx * acz;
    const fz = abx * acy - aby * acx;
    const fl = Math.hypot(fx, fy, fz);
    if (fl < 1e-8) continue;
    const anx = (nrm[ia] + nrm[ib] + nrm[ic]) / 3;
    const any = (nrm[ia + 1] + nrm[ib + 1] + nrm[ic + 1]) / 3;
    const anz = (nrm[ia + 2] + nrm[ib + 2] + nrm[ic + 2]) / 3;
    const al = Math.hypot(anx, any, anz);
    if (al < 1e-8) continue;
    dotSum += (fx * anx + fy * any + fz * anz) / (fl * al);
    validTris++;
  }

  return {
    minLen,
    maxLen,
    meanFaceDot: validTris > 0 ? dotSum / validTris : 1,
    nanCount,
  };
}

describe('Paracritter E: coat paint conventions, variety, warp.js proportions, grown pieces, and life controls (#11910)', () => {
  it('declares Layer 1 paint conventions, Layer 2 variety bounds, and Layer 5c coatSurface hooks across .aspack round-trip', () => {
    const basePack = buildSyntheticUnguligradeEquidPack('equid-paint');
    const richPack = {
      ...basePack,
      paint: {
        masterTexelsPerMetre: 128,
        reducedTexelsPerMetre: 64,
        paletteColors: 16,
        sampler: 'nearest' as const,
        format: 'rgba8' as const,
        variants: ['young', 'dappled-grey'],
      },
      variety: {
        sizeShare: 0.08,
        brightnessShare: 0.18,
        warmthShare: 0.12,
      },
      coatSurface: {
        sculptedSurface: true,
        grownPieces: ['mane'],
        proceduralCoat: {
          capability: 'procedural-coat-v1' as const,
          requires: ['procedural-coat-v1'],
          fallbackPbrIncluded: true,
        },
      },
    };

    const bytes = packSpeciesPack(richPack);
    const unpacked = unpackSpeciesPack(bytes);
    const kernel = createSpeciesKernel(unpacked);

    expect(kernel.capabilities.paint.masterTexelsPerMetre).toBe(128);
    expect(kernel.capabilities.paint.reducedTexelsPerMetre).toBe(64);
    expect(kernel.capabilities.paint.paletteColors).toBe(16);
    expect(kernel.capabilities.paint.sampler).toBe('nearest');
    expect(kernel.capabilities.paint.format).toBe('rgba8');
    expect(kernel.capabilities.paint.variants).toEqual(['young', 'dappled-grey']);

    expect(kernel.capabilities.variety).toEqual({
      sizeShare: 0.08,
      brightnessShare: 0.18,
      warmthShare: 0.12,
    });
    expect(kernel.capabilities.coatSurface.sculptedSurface).toBe(true);
    expect(kernel.capabilities.coatSurface.grownPieces).toEqual(['mane']);
    expect(kernel.capabilities.coatSurface.proceduralCoat).toEqual({
      capability: 'procedural-coat-v1',
      requires: ['procedural-coat-v1'],
      fallbackPbrIncluded: true,
    });
  });

  it('applies deterministic Layer 2 per-individual variety (size, brightness, warmth) while preserving emission without extra textures', () => {
    const emissiveTex = new DataTexture(new Uint8Array([255, 180, 40, 255]), 1, 1, RGBAFormat, UnsignedByteType);
    const baseTex = new DataTexture(new Uint8Array([160, 130, 100, 255]), 1, 1, RGBAFormat, UnsignedByteType);
    const quadPack = {
      ...buildSyntheticDigitigradeQuadPack('variety-wolf'),
      variety: { sizeShare: 0.07, brightnessShare: 0.2, warmthShare: 0.1 },
      resolveSkinMaps: () => ({
        map: baseTex,
        emissiveMap: emissiveTex,
        emissive: '#ffaa22',
        emissiveIntensity: 1.4,
      }),
    };
    const avianPack = {
      ...buildSyntheticAvianPack('variety-bird'),
      variety: { sizeShare: 0.1, brightnessShare: 0.15, warmthShare: 0.2 },
    };
    registerSpeciesKernel(createSpeciesKernel(quadPack));
    registerSpeciesKernel(createSpeciesKernel(avianPack));

    // Deterministic across repeated evaluations with same seed, distinct across different seeds
    const vA1 = evaluateSpeciesVariety(42, quadPack.variety);
    const vA2 = evaluateSpeciesVariety(42, quadPack.variety);
    const vB = evaluateSpeciesVariety(99, quadPack.variety);
    expect(vA1).toEqual(vA2);
    expect(vA1.scale).toBeGreaterThanOrEqual(0.93);
    expect(vA1.scale).toBeLessThanOrEqual(1.07);
    expect(vA1.brightness).toBeGreaterThanOrEqual(0.8);
    expect(vA1.brightness).toBeLessThanOrEqual(1.2);
    expect(vA1.warmth).toBeGreaterThanOrEqual(-0.1);
    expect(vA1.warmth).toBeLessThanOrEqual(0.1);
    expect(vA1.params).not.toEqual(vB.params);

    const wolf = createCritter({ species: 'variety-wolf', varietySeed: 42 });
    const bird = createCritter({ species: 'variety-bird', varietySeed: 42 });
    try {
      const mat = wolf.meshes['body.skin'].material as MeshStandardMaterial;
      expect(mat.map).toBe(baseTex); // Zero extra texture created
      expect(mat.emissiveMap).toBe(emissiveTex);
      expect(mat.emissiveIntensity).toBeCloseTo(1.4, 5);
      const expectedEmissive = new Color('#ffaa22');
      expect(mat.emissive.r).toBeCloseTo(expectedEmissive.r, 4);
      expect(mat.emissive.g).toBeCloseTo(expectedEmissive.g, 4);
      expect(mat.emissive.b).toBeCloseTo(expectedEmissive.b, 4);

      const colorBefore = mat.color.clone();
      wolf.applyVariety(777);
      // Material factor updated without creating new texture or altering emission
      const nextMat = wolf.meshes['body.skin'].material as MeshStandardMaterial;
      expect(nextMat.map).toBe(baseTex);
      expect(nextMat.emissiveMap).toBe(emissiveTex);
      expect(nextMat.emissive.r).toBeCloseTo(expectedEmissive.r, 4);
      expect(nextMat.color.equals(colorBefore)).toBe(false);

      // Works identically on avian-v1 with its own species variety bounds
      const birdSample = bird.applyVariety(1234);
      expect(birdSample.scale).toBeGreaterThanOrEqual(0.9);
      expect(birdSample.scale).toBeLessThanOrEqual(1.1);
      expect(bird.params['coat.brightness']).toBeCloseTo(birdSample.brightness, 4);
    } finally {
      wolf.dispose();
      bird.dispose();
      emissiveTex.dispose();
      baseTex.dispose();
    }
  });

  it('ports MIT warp.js C2 spatial warps with analytical Jacobian normals and lockstep rig/landmark fit across quad-v1 and avian-v1', () => {
    // 1. Direct Jacobian normal reorientation check on an anisotropic non-uniform warp
    const pos = new Float32Array([0.3, 0.4, 0.2, -0.3, 0.4, 0.2]);
    const nrm = new Float32Array([Math.SQRT1_2, Math.SQRT1_2, 0, -Math.SQRT1_2, Math.SQRT1_2, 0]);
    const warp = composeWarps([{ type: 'girth', k: 1.3, ky: 0.8, cy: 0.4, z0: -0.5, z1: 0.5 }])!;
    warpMesh(pos, nrm, warp);
    // Anisotropic stretch along X (1.3) and compression along Y (0.8) tilts normal toward Y
    expect(Math.hypot(nrm[0], nrm[1], nrm[2])).toBeCloseTo(1.0, 5);
    expect(Math.abs(nrm[1])).toBeGreaterThan(Math.abs(nrm[0]));
    expect(warpScaleAt(warp, [0, 0.4, 0.2])).toBeGreaterThan(0.8);

    // 2. Full kernel lockstep test on TWO different families/limb styles:
    //    - quad-v1 unguligrade (`equid`)
    //    - avian-v1 bipedal digitigrade (`avian`)
    const equidPack = buildSyntheticUnguligradeEquidPack('warp-equid');
    const avianPack = buildSyntheticAvianPack('warp-avian');
    registerSpeciesKernel(createSpeciesKernel(equidPack));
    registerSpeciesKernel(createSpeciesKernel(avianPack));

    const equidBase = createCritter({ species: 'warp-equid' });
    const equidWarped = createCritter({
      species: 'warp-equid',
      params: {
        'frame.scale': 1.15,
        'frame.bodyLength': 1.2,
        'frame.legLength': 1.18,
        'frame.neckLength': 1.22,
        'frame.barrelGirth': 1.25,
        'frame.barrelDepth': 1.15,
        'frame.headSize': 1.2,
        'frame.snoutLength': 1.15,
        'frame.tailLength': 1.25,
      },
    });
    const avianBase = createCritter({ species: 'warp-avian' });
    const avianWarped = createCritter({
      species: 'warp-avian',
      params: {
        'frame.scale': 1.1,
        'frame.legLength': 1.2,
        'frame.neckLength': 1.2,
        'frame.bodyLength': 1.15,
        'frame.headSize': 1.2,
      },
    });

    try {
      // Equid: longer legs -> taller support height, longer body -> greater depth, wider barrel -> greater width
      expect(equidWarped.morph.supportHeightM).toBeGreaterThan(equidBase.morph.supportHeightM * 1.25);
      expect(equidWarped.morph.bounds.depthM).toBeGreaterThan(equidBase.morph.bounds.depthM * 1.25);
      expect(equidWarped.morph.bounds.widthM).toBeGreaterThan(equidBase.morph.bounds.widthM * 1.2);
      // Root stays pinned at (0, 0, 0) and feet remain grounded near y = 0
      expect(equidWarped.getBoneWorldPosition('root')!.length()).toBeCloseTo(0, 4);
      expect(Math.abs(equidWarped.morph.bounds.min[1])).toBeLessThan(0.01);

      // Lockstep bone vs spatial warp check on equid
      const equidDerived = buildProportionWarps({
        params: equidWarped.params,
        bones: equidPack.bones,
        bounds: equidBase.morph.bounds,
        restPose: equidWarped.capabilities.restPose,
        landmarks: equidPack.landmarks,
      });
      expect(equidDerived.warp).not.toBeNull();
      for (const boneName of ['pelvis', 'chest', 'head', 'front_hoof_l', 'hind_hoof_r']) {
        const baseSpec = equidPack.bones.find((b) => b.name === boneName)!;
        const expected = equidDerived.warp!([baseSpec.world[12], baseSpec.world[13], baseSpec.world[14]]);
        const actual = equidWarped.getBoneWorldPosition(boneName, new Vector3())!;
        expect(actual.x).toBeCloseTo(expected[0], 3);
        expect(actual.y).toBeCloseTo(expected[1] + equidWarped.morph.groundShiftY, 3);
        expect(actual.z).toBeCloseTo(expected[2], 3);
      }
      // Landmarks & eyes track warped rig in lockstep
      const headBoneWorld = equidWarped.getBoneWorldPosition('head', new Vector3())!;
      const headLandmarkWorld = equidWarped.getLandmarkWorld('head', new Vector3());
      expect(headLandmarkWorld.distanceTo(headBoneWorld)).toBeLessThan(1e-3);
      expect(equidWarped.morph.eyeL!.radius).toBeGreaterThan(equidBase.morph.eyeL!.radius * 1.15);

      // Normal quality check on both warped species (unit length, zero NaN, outward alignment)
      const equidNormQ = measureNormalAlignmentAgainstTriangles(
        equidWarped.morph.skinPositions,
        equidWarped.morph.skinNormals,
        equidWarped.topology.skinTri,
      );
      expect(equidNormQ.nanCount).toBe(0);
      expect(equidNormQ.minLen).toBeGreaterThan(0.999);
      expect(equidNormQ.maxLen).toBeLessThan(1.001);
      expect(equidNormQ.meanFaceDot).toBeGreaterThan(0.85);

      // Avian (bipedal, different limb style/family): legs, neck, head, and normals all warp cleanly
      expect(avianWarped.morph.supportHeightM).toBeGreaterThan(avianBase.morph.supportHeightM * 1.2);
      expect(avianWarped.getBoneWorldPosition('root')!.length()).toBeCloseTo(0, 4);
      expect(Math.abs(avianWarped.morph.bounds.min[1])).toBeLessThan(0.01);
      const avianHeadBase = avianBase.getBoneWorldPosition('head', new Vector3())!;
      const avianHeadWarped = avianWarped.getBoneWorldPosition('head', new Vector3())!;
      expect(avianHeadWarped.y).toBeGreaterThan(avianHeadBase.y * 1.18);

      const avianNormQ = measureNormalAlignmentAgainstTriangles(
        avianWarped.morph.skinPositions,
        avianWarped.morph.skinNormals,
        avianWarped.topology.skinTri,
      );
      expect(avianNormQ.nanCount).toBe(0);
      expect(avianNormQ.minLen).toBeGreaterThan(0.999);
      expect(avianNormQ.maxLen).toBeLessThan(1.001);
      expect(avianNormQ.meanFaceDot).toBeGreaterThan(0.85);

      // Juvenile `frame.age = 0` composes smaller overall size + enlarged relative head-to-body ratio vs adult
      const adultHeight = equidBase.morph.bounds.heightM;
      const adultHeadEyeRatio = equidBase.morph.eyeL!.radius / adultHeight;
      equidBase.set('frame.age', 0.0);
      expect(equidBase.morph.bounds.heightM).toBeLessThan(adultHeight * 0.65);
      expect(equidBase.morph.eyeL!.radius / equidBase.morph.bounds.heightM).toBeGreaterThan(
        adultHeadEyeRatio * 1.15,
      );
    } finally {
      equidBase.dispose();
      equidWarped.dispose();
      avianBase.dispose();
      avianWarped.dispose();
    }
  });

  it('grows Layer 5b articulated ruff and crest pieces on their own bones weighted 1.0 to each piece bone', () => {
    const basePack = buildSyntheticDigitigradeQuadPack('ruffed-wolf');
    const grown = attachGrownPiecesToSpeciesPack(basePack, [
      { kind: 'ruff', count: 5, lengthM: 0.16, widthM: 0.06, radiusM: 0.09 },
      { kind: 'crest', count: 3, lengthM: 0.12, widthM: 0.03 },
    ]);

    expect(grown.addedBoneNames).toEqual([
      'ruff_01', 'ruff_02', 'ruff_03', 'ruff_04', 'ruff_05',
      'crest_01', 'crest_02', 'crest_03',
    ]);
    expect(grown.addedVertices).toBeGreaterThan(0);
    expect(grown.addedTriangles).toBeGreaterThan(0);
    expect(grown.pack.coatSurface?.grownPieces).toEqual(expect.arrayContaining(['ruff', 'crest']));

    // Verify every added vertex is weighted 1.0 to its own bone
    const firstNewBoneIdx = basePack.bones.length;
    for (let v = basePack.skinVerts; v < grown.pack.skinVerts; v++) {
      expect(grown.pack.skinIdx4![v * 4]).toBeGreaterThanOrEqual(firstNewBoneIdx);
      expect(grown.pack.skinW4![v * 4]).toBe(1);
    }

    // Survives .aspack round-trip and supports live bone flaring via CritterModel
    const reloaded = unpackSpeciesPack(packSpeciesPack(grown.pack));
    registerSpeciesKernel(createSpeciesKernel(reloaded));
    const critter = createCritter({ species: 'ruffed-wolf' });
    try {
      expect(critter.capabilities.coatSurface.grownPieces).toEqual(expect.arrayContaining(['ruff', 'crest']));
      expect(critter.hasBone('ruff_01')).toBe(true);
      expect(critter.hasBone('crest_03')).toBe(true);
      expect(critter.setBoneRotation('ruff_01', [0, 0, 35])).toBe(true);
      const rot = critter.getBoneRotation('ruff_01')!;
      expect(rot[2]).toBeCloseTo(35, 1);
    } finally {
      critter.dispose();
    }
  });

  it('applies Layer 7 life controls (jaw, ears, tail, eye look, blink) cleanly and guards absent joints across families', () => {
    registerSpeciesKernel(createSpeciesKernel(buildSyntheticDigitigradeQuadPack('life-wolf')));
    registerSpeciesKernel(createSpeciesKernel(buildSyntheticAvianPack('life-bird')));

    const wolf = createCritter({ species: 'life-wolf' });
    const bird = createCritter({ species: 'life-bird' });
    try {
      // Wolf has jaw, ear_01_l/r, tail_01..03, eye_l/r (no separate eyelid bones)
      const wolfRes = wolf.setLifeControls({
        jawOpen: 0.75,
        earTwitchL: 0.6,
        earTwitchR: -0.4,
        earFlatten: 0.5,
        tailSway: 0.8,
        eyeLook: [0.5, -0.3],
        eyeBlink: 0.9,
      });
      expect(wolfRes.applied).toEqual(
        expect.arrayContaining(['jawOpen', 'earTwitch', 'earFlatten', 'tailSway', 'eyeLook']),
      );
      expect(wolfRes.skipped).toContain('eyeBlink');
      expect(wolf.rig.rootBone.userData.critterEyeBlink).toBeCloseTo(0.9, 4);

      expect(wolf.getBoneRotation('jaw')![0]).toBeGreaterThan(20);
      expect(Math.abs(wolf.getBoneRotation('tail_01')![1])).toBeGreaterThan(2);
      expect(Math.abs(wolf.getBoneRotation('eye_l')![1])).toBeGreaterThan(8);
      expect(Math.abs(wolf.getBoneRotation('ear_01_l')![0])).toBeGreaterThan(15);

      wolf.resetLifeControls();
      expect(wolf.life.jawOpen).toBe(0);
      expect(Math.abs(wolf.getBoneRotation('jaw')![0])).toBeLessThan(0.01);

      // Bird lacks ear_01_l/r and eye_l/r? Whatever optional joints are absent MUST skip cleanly without throwing
      const birdRes = bird.setLifeControls({
        jawOpen: 0.6,
        earTwitch: 0.8,
        earFlatten: 0.7,
        tailSway: -0.5,
        eyeLook: [0.4, 0.2],
        eyeBlink: 1.0,
      });
      expect(birdRes.skipped).toEqual(expect.arrayContaining(['earTwitch', 'earFlatten', 'eyeBlink']));
      expect(birdRes.applied).toContain('tailSway');
      expect(Math.abs(bird.getBoneRotation('tail_01')![1])).toBeGreaterThan(2);
    } finally {
      wolf.dispose();
      bird.dispose();
    }
  });

  it('runs Layer 4 surface-space coatKit patterns and barycentric UV albedo baking across quad-v1 and avian-v1 without custom shaders', () => {
    // 1. Direct MIT coatKit primitives: distPolyline, smoothField, poissonFeatures, normal-gated featureDistance
    expect(distPolyline([0, 0, 0.5], [[0, 0, 0], [0, 0, 1]], [0.1, 0.1])).toBeCloseTo(-0.1, 5);
    expect(distPolyline([0.25, 0, 0.5], [[0, 0, 0], [0, 0, 1]], [0.1, 0.1])).toBeCloseTo(0.15, 5);

    const tinyTri = new Uint16Array([0, 1, 2]);
    const neighbors = buildVertexNeighbors(3, tinyTri);
    const field = new Float32Array([1, 0, 0]);
    smoothField(field, neighbors, 2, (v) => v === 0);
    expect(field[0]).toBe(1);
    expect(field[1]).toBeGreaterThan(0.2);

    const pos2 = new Float32Array([0, 0, 0, 0, 0, 0.01]);
    const nrm2 = new Float32Array([0, 1, 0, 0, -1, 0]);
    let s = 123;
    const rng = () => {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      return s / 4294967296;
    };
    const pSet = poissonFeatures({
      pos: pos2,
      nrm: nrm2,
      nV: 1, // seed only vertex 0 (upward normal +Y)
      radius: () => 0.05,
      rng,
    });
    expect(pSet.spots.length).toBe(1);
    // Point on opposite side (normal -Y) is gated out so spots never bleed through thin limbs/ears
    const [sameSideSd] = featureDistance(pSet, [0, 0, 0.01], [0, 1, 0]);
    const [oppSideSd] = featureDistance(pSet, [0, 0, 0.01], [0, -1, 0]);
    expect(sameSideSd).toBeLessThan(0);
    expect(oppSideSd).toBeGreaterThan(1e5);

    // 2. Full Layer 4 surface-space patterns + barycentric UV albedo bake on TWO families:
    //    - quad-v1 unguligrade (`equid`)
    //    - avian-v1 bipedal (`avian`)
    const equidPack = buildSyntheticUnguligradeEquidPack('pat-equid');
    const avianPack = buildSyntheticAvianPack('pat-avian');
    // Also build a UV-rotated clone of equidPack to prove surface-space masks are 100% UV-independent
    const equidAltUv = {
      ...equidPack,
      id: 'pat-equid-alt-uv',
      uv: Float32Array.from(equidPack.uv, (val, idx) => (idx % 2 === 0 ? 1 - val : (val + 0.37) % 1)),
    };
    registerSpeciesKernel(createSpeciesKernel(equidPack));
    registerSpeciesKernel(createSpeciesKernel(equidAltUv));
    registerSpeciesKernel(createSpeciesKernel(avianPack));

    const equid = createCritter({
      species: 'pat-equid',
      params: {
        'coat.pattern': 'spotted',
        'coat.patternScale': 1.2,
        'coat.patternCoverage': 0.6,
        'coat.patternSoftness': 0.25,
        'coat.countershading': 0.45,
        'coat.secondaryColor': '#ece6db',
        'coat.markingColor': '#2f241d',
      },
    });
    const equidAlt = createCritter({
      species: 'pat-equid-alt-uv',
      params: equid.params,
    });
    const avian = createCritter({
      species: 'pat-avian',
      params: {
        'coat.pattern': 'striped',
        'coat.patternScale': 1.3,
        'coat.patternCoverage': 0.55,
        'coat.patternSoftness': 0.25,
        'coat.countershading': 0.4,
        'coat.secondaryColor': '#e6dfd3',
        'coat.markingColor': '#312b28',
      },
    });

    try {
      // Determinism & UV-independence on spotted equid
      const eqSpotA = equid.evaluatePatternMasks({ seed: 42, markings: { blaze: 0.8, socks: 0.7 } });
      const eqSpotB = equid.evaluatePatternMasks({ seed: 42, markings: { blaze: 0.8, socks: 0.7 } });
      const eqSpotAltUv = equidAlt.evaluatePatternMasks({ seed: 42, markings: { blaze: 0.8, socks: 0.7 } });
      expect(eqSpotA.featureCount).toBeGreaterThan(2);
      expect(eqSpotA.markingMask).toEqual(eqSpotB.markingMask);
      expect(eqSpotA.secondaryMask).toEqual(eqSpotB.secondaryMask);
      expect(eqSpotA.markingMask).toEqual(eqSpotAltUv.markingMask); // 100% UV-independent!

      // Multiple coatKit patterns work on BOTH quad-v1 and avian-v1
      for (const pat of ['spotted', 'striped', 'dappled', 'piebald', 'bicolor', 'brindle', 'countershaded'] as const) {
        const eqM = equid.evaluatePatternMasks({ config: { pattern: pat }, seed: 7 });
        const avM = avian.evaluatePatternMasks({ config: { pattern: pat }, seed: 7 });
        const eqActive = eqM.markingMask.reduce((acc, v, i) => acc + (v > 0.05 || eqM.secondaryMask[i] > 0.05 ? 1 : 0), 0);
        const avActive = avM.markingMask.reduce((acc, v, i) => acc + (v > 0.05 || avM.secondaryMask[i] > 0.05 ? 1 : 0), 0);
        expect(eqActive).toBeGreaterThan(0);
        expect(avActive).toBeGreaterThan(0);
      }

      // Default per-texel barycentric UV albedo bake on BOTH species + preview DataTexture (standard MeshStandardMaterial, zero custom shader)
      const baseTex = new Uint8Array(128 * 128 * 4);
      for (let i = 0; i < 128 * 128; i++) {
        baseTex[i * 4] = 172;
        baseTex[i * 4 + 1] = 138;
        baseTex[i * 4 + 2] = 104;
        baseTex[i * 4 + 3] = 255;
      }

      const eqBaked = equid.bakePatternTexture({
        width: 128,
        height: 128,
        baseRgba: baseTex,
        seed: 42,
        mode: 'per-texel',
        gutterPx: 3,
        markings: { blaze: 0.8, socks: 0.7 },
        applyPreview: true,
      });
      expect(eqBaked.mode).toBe('per-texel');
      expect(eqBaked.coveredTexels).toBeGreaterThan(1000);
      expect(eqBaked.patternedTexels).toBeGreaterThan(100);
      expect(eqBaked.texture).toBeDefined();
      const eqMat = equid.meshes['body.skin'].material as MeshStandardMaterial;
      expect(eqMat.map).toBe(eqBaked.texture);
      expect(eqMat.type).toBe('MeshStandardMaterial');

      // Fast per-vertex preview mode + per-texel mode on avian-v1 (striped)
      const avBakedTexel = avian.bakePatternTexture({
        width: 128,
        height: 128,
        baseRgba: baseTex,
        seed: 19,
        mode: 'per-texel',
        gutterPx: 2,
      });
      const avBakedVertex = avian.bakePatternTexture({
        width: 128,
        height: 128,
        baseRgba: baseTex,
        seed: 19,
        mode: 'per-vertex',
        gutterPx: 2,
      });
      expect(avBakedTexel.coveredTexels).toBeGreaterThan(500);
      expect(avBakedTexel.patternedTexels).toBeGreaterThan(50);
      expect(avBakedVertex.patternedTexels).toBeGreaterThan(50);
      // Output buffer is strictly opaque RGBA8
      expect(avBakedTexel.rgba.length).toBe(128 * 128 * 4);
      expect(avBakedTexel.rgba[3]).toBe(255);
    } finally {
      equid.dispose();
      equidAlt.dispose();
      avian.dispose();
    }
  });
});
