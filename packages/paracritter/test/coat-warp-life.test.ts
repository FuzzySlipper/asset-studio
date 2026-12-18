import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { unzlibSync } from 'fflate';
import {
  AnimationClip,
  Color,
  DataTexture,
  MeshStandardMaterial,
  RepeatWrapping,
  RGBAFormat,
  UnsignedByteType,
  Vector3,
  VectorKeyframeTrack,
} from 'three';
import {
  adoptCreatureGlb,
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

beforeAll(() => {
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
});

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

  it('bakes configured coat patterns into baseColorTexture during default exportGLB without requiring applyPreview (R11910-1)', async () => {
    const baseData = new Uint8Array(64 * 64 * 4);
    for (let i = 0; i < 64 * 64; i++) {
      baseData[i * 4] = 185;
      baseData[i * 4 + 1] = 148;
      baseData[i * 4 + 2] = 112;
      baseData[i * 4 + 3] = 255;
    }
    const baseTex = new DataTexture(baseData, 64, 64, RGBAFormat, UnsignedByteType);
    const pack = {
      ...buildSyntheticUnguligradeEquidPack('export-pattern-equid'),
      resolveSkinMaps: () => ({ map: baseTex }),
    };
    registerSpeciesKernel(createSpeciesKernel(pack));

    const spotted = createCritter({
      species: 'export-pattern-equid',
      params: {
        'coat.pattern': 'spotted',
        'coat.patternCoverage': 0.6,
        'coat.markingColor': '#281d15',
      },
    });
    const striped = createCritter({
      species: 'export-pattern-equid',
      params: {
        'coat.pattern': 'striped',
        'coat.patternCoverage': 0.55,
        'coat.markingColor': '#281d15',
      },
    });

    const parseGlbJsonAndImagePng = (buf: ArrayBuffer) => {
      const dv = new DataView(buf);
      const jsonLen = dv.getUint32(12, true);
      const doc = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 20, jsonLen))) as {
        images?: Array<{ bufferView?: number; mimeType?: string }>;
        textures?: Array<{ source?: number }>;
        materials?: Array<{ pbrMetallicRoughness?: { baseColorTexture?: { index?: number } } }>;
        bufferViews?: Array<{ byteOffset?: number; byteLength?: number }>;
      };
      const binOff = 20 + jsonLen + 8;
      const bctIdx = doc.materials?.[0]?.pbrMetallicRoughness?.baseColorTexture?.index;
      expect(bctIdx).toBeDefined();
      const imgIdx = doc.textures?.[bctIdx!]?.source;
      expect(imgIdx).toBeDefined();
      const bvIdx = doc.images?.[imgIdx!]?.bufferView;
      expect(bvIdx).toBeDefined();
      const bv = doc.bufferViews![bvIdx!];
      const png = new Uint8Array(buf, binOff + (bv.byteOffset ?? 0), bv.byteLength ?? 0);
      return { doc, png };
    };

    try {
      // Never called bakePatternTexture({ applyPreview: true }) — default exportGLB must still bake & embed!
      const spotGlb = await spotted.exportGLB();
      const stripeGlb = await striped.exportGLB();

      const spotParsed = parseGlbJsonAndImagePng(spotGlb);
      const stripeParsed = parseGlbJsonAndImagePng(stripeGlb);
      expect(spotParsed.doc.images?.length).toBeGreaterThanOrEqual(1);
      expect(spotParsed.doc.textures?.length).toBeGreaterThanOrEqual(1);
      // Verify valid PNG magic header (\x89PNG\r\n\x1a\n)
      expect(Array.from(spotParsed.png.subarray(0, 8))).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
      expect(Array.from(stripeParsed.png.subarray(0, 8))).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
      // Spotted and striped PNG payloads must differ (pattern genuinely baked into baseColorTexture)
      expect(Buffer.from(spotParsed.png).equals(Buffer.from(stripeParsed.png))).toBe(false);
    } finally {
      spotted.dispose();
      striped.dispose();
      baseTex.dispose();
    }
  });

  it('keeps life-control offsets stable over successive animation frames and clears cleanly at zero (R11910-3)', () => {
    registerSpeciesKernel(createSpeciesKernel(buildSyntheticDigitigradeQuadPack('life-anim-wolf')));
    const wolf = createCritter({ species: 'life-anim-wolf' });
    try {
      // Clip that ONLY keys root.position, leaving jaw.quaternion completely unkeyed
      const rootOnlyClip = new AnimationClip('bob', 1.0, [
        new VectorKeyframeTrack('root.position', [0, 0.5, 1.0], [0, 0, 0, 0, 0.05, 0, 0, 0, 0]),
      ]);
      wolf.addClip(rootOnlyClip);
      expect(wolf.playClip('bob', { loop: true })).toBe(true);

      wolf.setLifeControls({ jawOpen: 0.5 });
      const jawReadings: number[] = [];
      for (let i = 0; i < 6; i++) {
        wolf.updateAnimation(0.05);
        jawReadings.push(wolf.getBoneRotation('jaw')![0]);
      }
      // Every frame must hold steady near +19° (never drifting to 38°, 57°, 76°, 95°)
      for (const deg of jawReadings) {
        expect(deg).toBeCloseTo(19, 1);
      }

      // Zeroing jawOpen during playback clears the offset cleanly back to 0°
      wolf.setLifeControls({ jawOpen: 0 });
      expect(Math.abs(wolf.getBoneRotation('jaw')![0])).toBeLessThan(0.05);
      wolf.updateAnimation(0.05);
      expect(Math.abs(wolf.getBoneRotation('jaw')![0])).toBeLessThan(0.05);
    } finally {
      wolf.dispose();
    }
  });

  it('prevents head scaleAbout folding at juvenile slider extremes and warps attachment anchors in lockstep (R11910-5, R11910-7)', () => {
    // R11910-5: Juvenile extreme frame.age=0 + frame.headSize=1.30 (k=1.69) must stay strictly monotonic
    const wolfPack = buildSyntheticDigitigradeQuadPack('juv-monotonic-wolf');
    registerSpeciesKernel(createSpeciesKernel(wolfPack));
    const wolf = createCritter({
      species: 'juv-monotonic-wolf',
      params: { 'frame.age': 0.0, 'frame.headSize': 1.3 },
    });
    try {
      const derived = buildProportionWarps({
        params: wolf.params,
        bones: wolfPack.bones,
        bounds: {
          min: [-0.3, 0, -0.8],
          max: [0.3, 1.1, 0.8],
          heightM: 1.1,
          widthM: 0.6,
          depthM: 1.6,
        },
        restPose: wolf.capabilities.restPose,
        landmarks: wolfPack.landmarks,
      });
      expect(derived.warp).not.toBeNull();
      const headBone = wolfPack.bones.find((b) => b.name === 'head')!;
      const hx = headBone.world[12];
      const hy = headBone.world[13];
      const hz = headBone.world[14];
      // Sweep ascending Y samples outward from head center through the entire falloff shell
      let prevY = -Infinity;
      for (let i = 0; i <= 80; i++) {
        const sampleY = hy + i * 0.01;
        const out = derived.warp!([hx, sampleY, hz]);
        expect(out[1]).toBeGreaterThan(prevY);
        prevY = out[1];
      }
      // Normal quality remains clean (unit length, zero NaN, outward alignment)
      const nq = measureNormalAlignmentAgainstTriangles(
        wolf.morph.skinPositions,
        wolf.morph.skinNormals,
        wolf.topology.skinTri,
      );
      expect(nq.nanCount).toBe(0);
      expect(nq.minLen).toBeGreaterThan(0.999);
      expect(nq.meanFaceDot).toBeGreaterThan(0.85);
    } finally {
      wolf.dispose();
    }

    // R11910-7: Attachment anchors (e.g. equid bit_l) warp in exact lockstep with nonlinear head+snout warps
    const equidPack = buildSyntheticUnguligradeEquidPack('anchor-warp-equid');
    registerSpeciesKernel(createSpeciesKernel(equidPack));
    const equidBase = createCritter({ species: 'anchor-warp-equid' });
    const equidWarped = createCritter({
      species: 'anchor-warp-equid',
      params: { 'frame.headSize': 1.3, 'frame.snoutLength': 1.25 },
    });
    try {
      const baseBit = equidBase.anchors.bit_l.worldPosition;
      const derived = buildProportionWarps({
        params: equidWarped.params,
        bones: equidPack.bones,
        bounds: equidBase.morph.bounds,
        restPose: equidWarped.capabilities.restPose,
        landmarks: equidPack.landmarks,
      });
      const expectedBit = derived.warp!([baseBit[0], baseBit[1], baseBit[2]]);
      const actualBit = equidWarped.anchors.bit_l.worldPosition;
      expect(actualBit[0]).toBeCloseTo(expectedBit[0], 3);
      expect(actualBit[1]).toBeCloseTo(expectedBit[1] + equidWarped.morph.groundShiftY, 3);
      expect(actualBit[2]).toBeCloseTo(expectedBit[2], 3);
      // Live socket world position matches the exact warped anchor too
      const sockWorld = equidWarped.getSocket('bit_l')!.getWorldPosition(new Vector3());
      expect(sockWorld.x).toBeCloseTo(expectedBit[0], 3);
      expect(sockWorld.y).toBeCloseTo(expectedBit[1] + equidWarped.morph.groundShiftY, 3);
      expect(sockWorld.z).toBeCloseTo(expectedBit[2], 3);
    } finally {
      equidBase.dispose();
      equidWarped.dispose();
    }
  });

  it('preserves body 8-weight skinning and authored LODs when attaching grown pieces (R11910-4)', async () => {
    const basePack = buildSyntheticDigitigradeQuadPack('lod8-wolf');
    // Populate distinct 8-weight influences on vertex 0 + explicit low/high LOD surfaces
    const skinIdx8 = new Uint16Array(basePack.skinVerts * 8);
    const skinW8 = new Float32Array(basePack.skinVerts * 8);
    for (let v = 0; v < basePack.skinVerts; v++) {
      skinIdx8[v * 8] = basePack.skinIdx4![v * 4];
      skinW8[v * 8] = 0.7;
      skinIdx8[v * 8 + 1] = 1;
      skinW8[v * 8 + 1] = 0.1;
      skinIdx8[v * 8 + 2] = 2;
      skinW8[v * 8 + 2] = 0.08;
      skinIdx8[v * 8 + 3] = 3;
      skinW8[v * 8 + 3] = 0.06;
      skinIdx8[v * 8 + 4] = 4;
      skinW8[v * 8 + 4] = 0.06;
    }
    const lowLod = {
      skinVerts: basePack.skinVerts,
      renderVerts: basePack.renderVerts,
      basePositions: Float32Array.from(basePack.basePositions),
      uvMap: Uint16Array.from(basePack.uvMap),
      uv: Float32Array.from(basePack.uv),
      tri: Uint16Array.from(basePack.tri),
      skinTri: Uint16Array.from(basePack.skinTri),
      regions: Uint8Array.from(basePack.regions),
      skinIdx4: Uint16Array.from(basePack.skinIdx4!),
      skinW4: Float32Array.from(basePack.skinW4!),
      skinIdx8: Uint16Array.from(skinIdx8),
      skinW8: Float32Array.from(skinW8),
    };
    const packWith8AndLod = {
      ...basePack,
      skinIdx8,
      skinW8,
      lods: { low: lowLod },
    };

    const grown = attachGrownPiecesToSpeciesPack(packWith8AndLod, [
      { kind: 'crest', count: 2, lengthM: 0.12, widthM: 0.03 },
    ]);
    expect(grown.pack.skinIdx8).toBeDefined();
    expect(grown.pack.skinW8).toBeDefined();
    // Body 5th bone weight preserved intact
    expect(grown.pack.skinIdx8![4]).toBe(4);
    expect(grown.pack.skinW8![4]).toBeCloseTo(0.06, 5);
    // Grown piece vertices carry rigid weight 1.0 in 8-weight buffer too
    expect(grown.pack.skinIdx8![basePack.skinVerts * 8]).toBe(basePack.bones.length);
    expect(grown.pack.skinW8![basePack.skinVerts * 8]).toBe(1);
    // Authored low LOD preserved with grown pieces appended
    expect(grown.pack.lods?.low).toBeDefined();
    expect(grown.pack.lods!.low!.skinVerts).toBe(lowLod.skinVerts + grown.addedVertices);
    expect(grown.pack.lods!.low!.skinIdx8).toBeDefined();

    // 8-weight GLB export preserves JOINTS_1/WEIGHTS_1 & low quality uses the authored low LOD
    registerSpeciesKernel(createSpeciesKernel(grown.pack));
    const critter = createCritter({ species: 'lod8-wolf', quality: 'low' });
    try {
      expect(critter.morph.quality).toBe('low');
      expect(critter.topology.skinVerts).toBe(lowLod.skinVerts + grown.addedVertices);
      const glb8 = await critter.exportGLB({ maxWeights: 8 });
      const dv = new DataView(glb8);
      const jsonText = new TextDecoder().decode(new Uint8Array(glb8, 20, dv.getUint32(12, true)));
      expect(jsonText).toContain('JOINTS_1');
      expect(jsonText).toContain('WEIGHTS_1');
    } finally {
      critter.dispose();
    }
  });

  it('runs warp.js proportion sliders with normal quality and joint/landmark lockstep on two imported GLB meshes of different families (R11910-2)', async () => {
    // Export two distinct families (quad-v1 unguligrade equid + avian-v1 bipedal bird) to real binary GLBs,
    // then import both back through adoptCreatureGlb() -> createSpeciesKernel() -> createCritter().
    registerSpeciesKernel(createSpeciesKernel(buildSyntheticUnguligradeEquidPack('src-imp-equid')));
    registerSpeciesKernel(createSpeciesKernel(buildSyntheticAvianPack('src-imp-avian')));
    const srcEquid = createCritter({ species: 'src-imp-equid' });
    const srcAvian = createCritter({ species: 'src-imp-avian' });
    let equidGlb: ArrayBuffer;
    let avianGlb: ArrayBuffer;
    try {
      equidGlb = await srcEquid.exportGLB();
      avianGlb = await srcAvian.exportGLB();
    } finally {
      srcEquid.dispose();
      srcAvian.dispose();
    }

    const adoptedEquid = await adoptCreatureGlb(equidGlb, { species: 'imported-equid' });
    const adoptedAvian = await adoptCreatureGlb(avianGlb, { species: 'imported-avian' });
    registerSpeciesKernel(adoptedEquid.kernel);
    registerSpeciesKernel(adoptedAvian.kernel);

    const impEquidBase = createCritter({ species: 'imported-equid' });
    const impEquidWarped = createCritter({
      species: 'imported-equid',
      params: {
        'frame.scale': 1.12,
        'frame.legLength': 1.18,
        'frame.bodyLength': 1.15,
        'frame.neckLength': 1.2,
        'frame.headSize': 1.18,
        'frame.barrelGirth': 1.2,
      },
    });
    const impAvianBase = createCritter({ species: 'imported-avian' });
    const impAvianWarped = createCritter({
      species: 'imported-avian',
      params: {
        'frame.scale': 1.08,
        'frame.age': 0.15,
        'frame.legLength': 1.15,
        'frame.neckLength': 1.2,
        'frame.headSize': 1.2,
      },
    });

    try {
      // Imported quad-v1 equid: lockstep bones, landmarks, grounding, and outward unit normals
      expect(impEquidWarped.morph.supportHeightM).toBeGreaterThan(impEquidBase.morph.supportHeightM * 1.2);
      expect(impEquidWarped.getBoneWorldPosition('root')!.length()).toBeCloseTo(0, 4);
      const eqHeadBone = impEquidWarped.getBoneWorldPosition('head', new Vector3())!;
      const eqHeadLm = impEquidWarped.getLandmarkWorld('head', new Vector3());
      expect(eqHeadLm.distanceTo(eqHeadBone)).toBeLessThan(1e-3);
      const eqNormQ = measureNormalAlignmentAgainstTriangles(
        impEquidWarped.morph.skinPositions,
        impEquidWarped.morph.skinNormals,
        impEquidWarped.topology.skinTri,
      );
      expect(eqNormQ.nanCount).toBe(0);
      expect(eqNormQ.minLen).toBeGreaterThan(0.999);
      expect(eqNormQ.meanFaceDot).toBeGreaterThan(0.85);

      // Imported avian-v1 bipedal bird: lockstep bones, landmarks, grounding, and outward unit normals
      expect(impAvianWarped.getBoneWorldPosition('root')!.length()).toBeCloseTo(0, 4);
      const avHeadBone = impAvianWarped.getBoneWorldPosition('head', new Vector3())!;
      const avHeadLm = impAvianWarped.getLandmarkWorld('head', new Vector3());
      expect(avHeadLm.distanceTo(avHeadBone)).toBeLessThan(1e-3);
      expect(impAvianWarped.morph.bounds.heightM).toBeLessThan(impAvianBase.morph.bounds.heightM); // juvenile age=0.15 shrinks stature
      const avNormQ = measureNormalAlignmentAgainstTriangles(
        impAvianWarped.morph.skinPositions,
        impAvianWarped.morph.skinNormals,
        impAvianWarped.topology.skinTri,
      );
      expect(avNormQ.nanCount).toBe(0);
      expect(avNormQ.minLen).toBeGreaterThan(0.999);
      expect(avNormQ.meanFaceDot).toBeGreaterThan(0.85);
    } finally {
      impEquidBase.dispose();
      impEquidWarped.dispose();
      impAvianBase.dispose();
      impAvianWarped.dispose();
    }
  });

  it('normalizes flipY base paint alignment and preserves emissiveMap DataTextures in headless patterned exportGLB (R11910-10, R11910-11)', async () => {
    // 64x64 asymmetric base texture: top rows (0..31) pure RED, bottom rows (32..63) pure BLUE, with flipY=true.
    // Live Three.js WebGL sampling with flipY=true samples BLUE at v=0 and RED at v=1, so the exported
    // glTF PNG (flipY=false) must start BLUE at row 0 and end RED at row 63!
    const w = 64;
    const h = 64;
    const baseData = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      const isTop = y < h / 2;
      for (let x = 0; x < w; x++) {
        const off = (y * w + x) * 4;
        baseData[off] = isTop ? 220 : 30;
        baseData[off + 1] = 40;
        baseData[off + 2] = isTop ? 30 : 220;
        baseData[off + 3] = 255;
      }
    }
    const baseTex = new DataTexture(baseData, w, h, RGBAFormat, UnsignedByteType);
    baseTex.flipY = true;

    const emissiveData = new Uint8Array(16 * 16 * 4);
    for (let y = 0; y < 16; y++) {
      for (let x = 0; x < 16; x++) {
        const off = (y * 16 + x) * 4;
        const leftHalf = x < 8;
        emissiveData[off] = leftHalf ? 240 : 20;
        emissiveData[off + 1] = 40;
        emissiveData[off + 2] = leftHalf ? 20 : 240;
        emissiveData[off + 3] = 255;
      }
    }
    const emissiveTex = new DataTexture(emissiveData, 16, 16, RGBAFormat, UnsignedByteType);
    emissiveTex.wrapS = RepeatWrapping;
    emissiveTex.wrapT = RepeatWrapping;
    emissiveTex.offset.set(0.5, 0);

    // R11910-12: non-neutral normal map pixel [128, 180, 240, 255] on tangent-free mesh with normalScale=[1,1]
    // must invert G -> [128, 75, 240, 255] in headless GLB export to match Three.js GLTFExporter.
    const normalData = new Uint8Array(8 * 8 * 4);
    for (let i = 0; i < 8 * 8; i++) {
      normalData[i * 4] = 128;
      normalData[i * 4 + 1] = 180;
      normalData[i * 4 + 2] = 240;
      normalData[i * 4 + 3] = 255;
    }
    const normalTex = new DataTexture(normalData, 8, 8, RGBAFormat, UnsignedByteType);

    const pack = {
      ...buildSyntheticUnguligradeEquidPack('flipy-emissive-equid'),
      resolveSkinMaps: () => ({
        map: baseTex,
        emissiveMap: emissiveTex,
        normalMap: normalTex,
        emissive: '#ffaa22',
        emissiveIntensity: 1.2,
      }),
    };
    registerSpeciesKernel(createSpeciesKernel(pack));

    // Use `solid` with a tiny countershading + `bakePattern: true` (or `spotted` with low coverage) so
    // non-patterned top/bottom background pixels clearly prove flipY row order while emissiveMap survives!
    const critter = createCritter({
      species: 'flipy-emissive-equid',
      params: {
        'coat.pattern': 'spotted',
        'coat.patternCoverage': 0.25,
        'coat.countershading': 0.0,
        'coat.markingColor': '#222222',
      },
    });

    const decodeSimplePngRgba = (png: Uint8Array): { width: number; height: number; rgba: Uint8Array } => {
      const dv = new DataView(png.buffer, png.byteOffset, png.byteLength);
      const width = dv.getUint32(16, false);
      const height = dv.getUint32(20, false);
      let off = 8;
      const idats: Uint8Array[] = [];
      while (off + 8 <= png.byteLength) {
        const len = dv.getUint32(off, false);
        const type = String.fromCharCode(png[off + 4], png[off + 5], png[off + 6], png[off + 7]);
        if (type === 'IDAT') idats.push(png.subarray(off + 8, off + 8 + len));
        off += 12 + len;
      }
      const total = idats.reduce((s, a) => s + a.byteLength, 0);
      const joined = new Uint8Array(total);
      let p = 0;
      for (const a of idats) { joined.set(a, p); p += a.byteLength; }
      const raw = unzlibSync(joined);
      const rgba = new Uint8Array(width * height * 4);
      const stride = width * 4;
      for (let y = 0; y < height; y++) {
        rgba.set(raw.subarray(y * (1 + stride) + 1, (y + 1) * (1 + stride)), y * stride);
      }
      return { width, height, rgba };
    };

    try {
      const glbBuf = await critter.exportGLB();
      const dv = new DataView(glbBuf);
      const jsonLen = dv.getUint32(12, true);
      const doc = JSON.parse(new TextDecoder().decode(new Uint8Array(glbBuf, 20, jsonLen))) as {
        extensionsUsed?: string[];
        samplers?: Array<{ wrapS?: number; wrapT?: number }>;
        materials?: Array<{
          pbrMetallicRoughness?: { baseColorTexture?: { index?: number } };
          emissiveTexture?: {
            index?: number;
            extensions?: { KHR_texture_transform?: { offset?: number[] } };
          };
          normalTexture?: { index?: number };
          emissiveFactor?: number[];
        }>;
        textures?: Array<{ source?: number; sampler?: number }>;
        images?: Array<{ bufferView?: number }>;
        bufferViews?: Array<{ byteOffset?: number; byteLength?: number }>;
      };
      const binOff = 20 + jsonLen + 8;
      const mat0 = doc.materials![0];
      expect(mat0.pbrMetallicRoughness?.baseColorTexture?.index).toBeDefined();
      expect(mat0.emissiveTexture?.index).toBeDefined();
      expect(mat0.normalTexture?.index).toBeDefined();
      expect(mat0.emissiveFactor).toBeDefined();
      expect(mat0.emissiveFactor![0]).toBeGreaterThan(0.5);

      // R11910-13: emissiveTexture preserves KHR_texture_transform offset=[0.5, 0] and RepeatWrapping sampler
      expect(doc.extensionsUsed).toContain('KHR_texture_transform');
      expect(mat0.emissiveTexture!.extensions?.KHR_texture_transform?.offset).toEqual([0.5, 0]);
      const emTexObj = doc.textures![mat0.emissiveTexture!.index!];
      expect(doc.samplers![emTexObj.sampler!].wrapS).toBe(10497);
      expect(doc.samplers![emTexObj.sampler!].wrapT).toBe(10497);

      // Extract & decode baseColor PNG: row 0 must be BLUE (flipped from bottom), row 63 must be RED (flipped from top)
      const bctImgIdx = doc.textures![mat0.pbrMetallicRoughness!.baseColorTexture!.index!].source!;
      const bctBv = doc.bufferViews![doc.images![bctImgIdx].bufferView!];
      const bctPng = new Uint8Array(glbBuf, binOff + (bctBv.byteOffset ?? 0), bctBv.byteLength ?? 0);
      const decoded = decodeSimplePngRgba(bctPng);
      expect(decoded.width).toBe(64);
      expect(decoded.height).toBe(64);
      // Sample unpatterned corner texel at row 0 (top of PNG -> v=0) vs row 63 (bottom of PNG -> v=1)
      const topR = decoded.rgba[0], topB = decoded.rgba[2];
      const botOff = (63 * 64 + 63) * 4;
      const botR = decoded.rgba[botOff], botB = decoded.rgba[botOff + 2];
      expect(topB).toBeGreaterThan(topR + 100); // row 0 is BLUE
      expect(botR).toBeGreaterThan(botB + 100); // row 63 is RED

      // Emissive texture is a distinct valid PNG image
      const emImgIdx = emTexObj.source!;
      expect(emImgIdx).not.toBe(bctImgIdx);
      const emBv = doc.bufferViews![doc.images![emImgIdx].bufferView!];
      const emPng = new Uint8Array(glbBuf, binOff + (emBv.byteOffset ?? 0), emBv.byteLength ?? 0);
      expect(Array.from(emPng.subarray(0, 8))).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);

      // R11910-12: normalTexture green channel was inverted [128, 180, 240, 255] -> [128, 75, 240, 255]
      const nrmImgIdx = doc.textures![mat0.normalTexture!.index!].source!;
      const nrmBv = doc.bufferViews![doc.images![nrmImgIdx].bufferView!];
      const nrmPng = new Uint8Array(glbBuf, binOff + (nrmBv.byteOffset ?? 0), nrmBv.byteLength ?? 0);
      const decodedNrm = decodeSimplePngRgba(nrmPng);
      expect(Array.from(decodedNrm.rgba.subarray(0, 4))).toEqual([128, 75, 240, 255]);
    } finally {
      critter.dispose();
      baseTex.dispose();
      emissiveTex.dispose();
      normalTex.dispose();
    }
  });

  it('resolves surface-derived attachment anchors against the active authored LOD surface (R11910-9)', () => {
    const basePack = buildSyntheticUnguligradeEquidPack('lod-anchor-equid');
    // Build a low LOD whose head/crown vertices sit ~0.04 m lower than the medium base mesh
    const lowPos = Float32Array.from(basePack.basePositions);
    for (let v = 0; v < basePack.skinVerts; v++) {
      if (basePack.regions[v] === 1) {
        lowPos[v * 3 + 1] -= 0.04;
      }
    }
    const packWithLodAnchor = {
      ...basePack,
      anchors: {
        ...(basePack.anchors ?? {}),
        crown_crest: {
          bone: 'head',
          formula: { from: 'crown', offset: [0, 0, 0] as [number, number, number] },
        },
      },
      lods: {
        low: {
          skinVerts: basePack.skinVerts,
          renderVerts: basePack.renderVerts,
          basePositions: lowPos,
          uvMap: Uint16Array.from(basePack.uvMap),
          uv: Float32Array.from(basePack.uv),
          tri: Uint16Array.from(basePack.tri),
          skinTri: Uint16Array.from(basePack.skinTri),
          regions: Uint8Array.from(basePack.regions),
          skinIdx4: Uint16Array.from(basePack.skinIdx4!),
          skinW4: Float32Array.from(basePack.skinW4!),
        },
      },
    };
    registerSpeciesKernel(createSpeciesKernel(packWithLodAnchor));

    const med = createCritter({ species: 'lod-anchor-equid', quality: 'medium' });
    const low = createCritter({ species: 'lod-anchor-equid', quality: 'low' });
    try {
      const medCrownY = med.morph.landmarks.crown[1];
      const lowCrownY = low.morph.landmarks.crown[1];
      expect(medCrownY - lowCrownY).toBeGreaterThan(0.03);
      // Low LOD anchor must match the LOW LOD's synthesized crown (NOT medium's!)
      expect(low.anchors.crown_crest.worldPosition[1]).toBeCloseTo(lowCrownY, 3);
      expect(med.anchors.crown_crest.worldPosition[1]).toBeCloseTo(medCrownY, 3);
    } finally {
      med.dispose();
      low.dispose();
    }
  });
});
