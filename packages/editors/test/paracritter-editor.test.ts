import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  AnimationClip,
  DataTexture,
  MeshStandardMaterial,
  Quaternion,
  QuaternionKeyframeTrack,
  Vector3,
  type Vector3Tuple,
} from 'three';
import {
  createParacritterEditorController,
  defineParacritterEditorElement,
  mountParacritterEditor,
  summarizeParacritterAudit,
} from '../src/paracritter-editor.js';
import {
  createCritter,
  createCritterRecipe,
  decodePngToRgba,
  encodeRgbaToPng,
  extractBaseColorPngFromGlb,
  packSpeciesPack,
  registerSpeciesPackBundle,
  unregisterSpeciesKernel,
  type CritterAdoptionAuditReport,
  type CritterBoneSpec,
  type SpeciesPack,
} from '@asset-studio/paracritter';

// Polyfill FileReader for Three.js GLTFExporter inside headless Node Vitest runs
beforeAll(() => {
  if (typeof globalThis.FileReader === 'undefined') {
    class NodeFileReader {
      result: ArrayBuffer | string | null = null;
      onloadend: (() => void) | null = null;
      onload: (() => void) | null = null;
      onerror: ((err: unknown) => void) | null = null;
      readAsArrayBuffer(blob: Blob): void {
        blob
          .arrayBuffer()
          .then((buf) => {
            this.result = buf;
            this.onload?.();
            this.onloadend?.();
          })
          .catch((err) => this.onerror?.(err));
      }
      readAsDataURL(blob: Blob): void {
        blob
          .arrayBuffer()
          .then((buf) => {
            const b64 = Buffer.from(buf).toString('base64');
            this.result = `data:${blob.type || 'application/octet-stream'};base64,${b64}`;
            this.onload?.();
            this.onloadend?.();
          })
          .catch((err) => this.onerror?.(err));
      }
    }
    (globalThis as unknown as { FileReader: unknown }).FileReader = NodeFileReader;
  }
});

/** Build a clean watertight UV-mapped creature capsule mesh + grounded foot pads. */
function buildTestCreatureGeometry(opts: {
  lengthZ: number;
  radiusY: number;
  radiusX: number;
  centerY: number;
  facingSign: 1 | -1;
  bones: readonly CritterBoneSpec[];
  headBoneIdx: number;
  neckBoneIdx: number;
  torsoBoneIdx: number;
  pelvisBoneIdx: number;
}) {
  const rings = 14;
  const segs = 12;
  const verts: number[] = [];
  const uvs: number[] = [];
  const regions: number[] = [];
  const skinIdx4: number[] = [];
  const skinW4: number[] = [];
  const tris: number[] = [];

  for (let r = 0; r <= rings; r++) {
    const t = r / rings; // 0 = rear, 1 = snout
    const z = (t - 0.48) * opts.lengthZ * opts.facingSign;
    const taper = Math.sin(Math.max(0.08, Math.min(0.92, t)) * Math.PI);
    const rx = opts.radiusX * (0.35 + 0.65 * taper);
    const ry = opts.radiusY * (0.35 + 0.65 * taper);
    const cy = opts.centerY + (t > 0.72 ? (t - 0.72) * 0.45 : 0);

    const region = t > 0.84 ? 1 : t > 0.7 ? 2 : 0;
    const boneIdx =
      t > 0.84
        ? opts.headBoneIdx
        : t > 0.7
          ? opts.neckBoneIdx
          : t > 0.35
            ? opts.torsoBoneIdx
            : opts.pelvisBoneIdx;

    for (let s = 0; s <= segs; s++) {
      const a = (s / segs) * Math.PI * 2;
      verts.push(Math.cos(a) * rx, cy + Math.sin(a) * ry, z);
      uvs.push(s / segs, t);
      regions.push(region);
      skinIdx4.push(boneIdx, 0, 0, 0);
      skinW4.push(1, 0, 0, 0);
    }
  }
  const stride = segs + 1;
  for (let r = 0; r < rings; r++) {
    for (let s = 0; s < segs; s++) {
      const a = r * stride + s;
      const b = a + 1;
      const c = (r + 1) * stride + s;
      const d = c + 1;
      tris.push(a, b, c, b, d, c);
    }
  }
  // Add small grounded contact feet at y=0 so bounding box & grounding metrics start on y=0
  const baseV = verts.length / 3;
  for (const [fx, fz] of [
    [-0.18, 0.35 * opts.facingSign],
    [0.18, 0.35 * opts.facingSign],
    [-0.18, -0.35 * opts.facingSign],
    [0.18, -0.35 * opts.facingSign],
  ]) {
    verts.push(fx, 0, fz);
    uvs.push(0.5, 0.02);
    regions.push(3);
    skinIdx4.push(opts.pelvisBoneIdx, 0, 0, 0);
    skinW4.push(1, 0, 0, 0);
  }
  tris.push(baseV, baseV + 1, baseV + 2, baseV + 1, baseV + 3, baseV + 2);

  const n = verts.length / 3;
  const uvMap = new Uint16Array(n);
  for (let i = 0; i < n; i++) uvMap[i] = i;

  return {
    skinVerts: n,
    renderVerts: n,
    basePositions: new Float32Array(verts),
    uvMap,
    uv: new Float32Array(uvs),
    tri: new Uint16Array(tris),
    skinTri: new Uint16Array(tris),
    regions: new Uint8Array(regions),
    skinIdx4: new Uint16Array(skinIdx4),
    skinW4: new Float32Array(skinW4),
  };
}

function makeSimpleWalkClip(name: string, boneName: string, deg = 6): AnimationClip {
  const times = new Float32Array([0, 0.25, 0.5, 0.75, 1.0]);
  const axis = new Vector3(1, 0, 0);
  const angles = [0, deg, 0, -deg, 0];
  const vals = new Float32Array(angles.length * 4);
  const q = new Quaternion();
  for (let i = 0; i < angles.length; i++) {
    q.setFromAxisAngle(axis, (angles[i] * Math.PI) / 180);
    vals[i * 4] = q.x;
    vals[i * 4 + 1] = q.y;
    vals[i * 4 + 2] = q.z;
    vals[i * 4 + 3] = q.w;
  }
  return new AnimationClip(name, 1.0, [new QuaternionKeyframeTrack(`${boneName}.quaternion`, times, vals)]);
}

function makeBoneSpecs(
  defs: ReadonlyArray<{ name: string; parent: string | null; pos: Vector3Tuple }>,
): CritterBoneSpec[] {
  const idxByName = new Map<string, number>();
  return defs.map((d, i) => {
    idxByName.set(d.name, i);
    const parentIdx = d.parent === null ? -1 : (idxByName.get(d.parent) ?? -1);
    return {
      name: d.name,
      parent: parentIdx,
      world: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, d.pos[0], d.pos[1], d.pos[2], 1],
    };
  });
}

function makeQuadSpeciesPack(id: string, extra?: Partial<SpeciesPack>): SpeciesPack {
  const bones = makeBoneSpecs([
    { name: 'root', parent: null, pos: [0, 0, 0] },
    { name: 'pelvis', parent: 'root', pos: [0, 1.05, -0.35] },
    { name: 'spine_01', parent: 'pelvis', pos: [0, 1.08, 0.0] },
    { name: 'chest', parent: 'spine_01', pos: [0, 1.12, 0.38] },
    { name: 'neck_01', parent: 'chest', pos: [0, 1.32, 0.62] },
    { name: 'head', parent: 'neck_01', pos: [0, 1.54, 0.86] },
    { name: 'front_upper_l', parent: 'chest', pos: [0.22, 0.96, 0.36] },
    { name: 'front_lower_l', parent: 'front_upper_l', pos: [0.22, 0.52, 0.36] },
    { name: 'front_paw_l', parent: 'front_lower_l', pos: [0.22, 0.14, 0.36] },
    { name: 'front_hoof_l', parent: 'front_paw_l', pos: [0.22, 0.0, 0.36] },
    { name: 'front_upper_r', parent: 'chest', pos: [-0.22, 0.96, 0.36] },
    { name: 'front_lower_r', parent: 'front_upper_r', pos: [-0.22, 0.52, 0.36] },
    { name: 'front_paw_r', parent: 'front_lower_r', pos: [-0.22, 0.14, 0.36] },
    { name: 'front_hoof_r', parent: 'front_paw_r', pos: [-0.22, 0.0, 0.36] },
    { name: 'hind_upper_l', parent: 'pelvis', pos: [0.22, 0.96, -0.36] },
    { name: 'hind_lower_l', parent: 'hind_upper_l', pos: [0.22, 0.52, -0.36] },
    { name: 'hind_paw_l', parent: 'hind_lower_l', pos: [0.22, 0.14, -0.36] },
    { name: 'hind_hoof_l', parent: 'hind_paw_l', pos: [0.22, 0.0, -0.36] },
    { name: 'hind_upper_r', parent: 'pelvis', pos: [-0.22, 0.96, -0.36] },
    { name: 'hind_lower_r', parent: 'hind_upper_r', pos: [-0.22, 0.52, -0.36] },
    { name: 'hind_paw_r', parent: 'hind_lower_r', pos: [-0.22, 0.14, -0.36] },
    { name: 'hind_hoof_r', parent: 'hind_paw_r', pos: [-0.22, 0.0, -0.36] },
    { name: 'tail_01', parent: 'pelvis', pos: [0, 1.02, -0.58] },
  ]);
  const geom = buildTestCreatureGeometry({
    lengthZ: 1.55,
    radiusY: 0.28,
    radiusX: 0.24,
    centerY: 1.05,
    facingSign: 1,
    bones,
    headBoneIdx: 5,
    neckBoneIdx: 4,
    torsoBoneIdx: 3,
    pelvisBoneIdx: 1,
  });
  return {
    id,
    label: 'Steppe Equid',
    family: 'quad-v1',
    conformance: 'conformant',
    footStyle: { front: 'unguligrade', hind: 'unguligrade', posture: 'columnar' },
    restPose: { grounded: true, facing: '+Z', jawState: 'closed', wingState: 'none' },
    ...geom,
    bones,
    clips: [makeSimpleWalkClip('walk', 'spine_01', 5), makeSimpleWalkClip('run', 'chest', 8)],
    ...extra,
  };
}

function makeAvianSpeciesPack(id: string): SpeciesPack {
  const bones = makeBoneSpecs([
    { name: 'root', parent: null, pos: [0, 0, 0] },
    { name: 'pelvis', parent: 'root', pos: [0, 0.95, -0.08] },
    { name: 'spine_01', parent: 'pelvis', pos: [0, 1.02, 0.08] },
    { name: 'chest', parent: 'spine_01', pos: [0, 1.12, 0.22] },
    { name: 'neck_01', parent: 'chest', pos: [0, 1.38, 0.34] },
    { name: 'head', parent: 'neck_01', pos: [0, 1.62, 0.48] },
    { name: 'hind_upper_l', parent: 'pelvis', pos: [0.16, 0.88, -0.04] },
    { name: 'hind_lower_l', parent: 'hind_upper_l', pos: [0.16, 0.44, -0.06] },
    { name: 'hind_paw_l', parent: 'hind_lower_l', pos: [0.16, 0.0, 0.04] },
    { name: 'hind_upper_r', parent: 'pelvis', pos: [-0.16, 0.88, -0.04] },
    { name: 'hind_lower_r', parent: 'hind_upper_r', pos: [-0.16, 0.44, -0.06] },
    { name: 'hind_paw_r', parent: 'hind_lower_r', pos: [-0.16, 0.0, 0.04] },
    { name: 'tail_01', parent: 'pelvis', pos: [0, 0.94, -0.34] },
  ]);
  const geom = buildTestCreatureGeometry({
    lengthZ: 1.05,
    radiusY: 0.22,
    radiusX: 0.19,
    centerY: 1.06,
    facingSign: 1,
    bones,
    headBoneIdx: 5,
    neckBoneIdx: 4,
    torsoBoneIdx: 3,
    pelvisBoneIdx: 1,
  });
  return {
    id,
    label: 'Plains Strider',
    family: 'avian-v1',
    conformance: 'conformant',
    footStyle: { front: 'none', hind: 'digitigrade', posture: 'crouched' },
    restPose: { grounded: true, facing: '+Z', jawState: 'closed', wingState: 'none' },
    ...geom,
    bones,
    clips: [makeSimpleWalkClip('walk', 'pelvis', 6)],
  };
}

function makeAdoptedHorsePack(id: string): SpeciesPack {
  const bones = makeBoneSpecs([
    { name: 'hips', parent: null, pos: [0, 1.15, 0.38] },
    { name: 'spine', parent: 'hips', pos: [0, 1.18, -0.02] },
    { name: 'neck_1', parent: 'spine', pos: [0, 1.42, -0.42] },
    { name: 'head', parent: 'neck_1', pos: [0, 1.66, -0.78] },
    { name: 'lf_1', parent: 'spine', pos: [-0.22, 0.98, -0.34] },
    { name: 'lf_2', parent: 'lf_1', pos: [-0.22, 0.50, -0.34] },
    { name: 'lf_3', parent: 'lf_2', pos: [-0.22, 0.0, -0.34] },
    { name: 'rf_1', parent: 'spine', pos: [0.22, 0.98, -0.34] },
    { name: 'rf_2', parent: 'rf_1', pos: [0.22, 0.50, -0.34] },
    { name: 'rf_3', parent: 'rf_2', pos: [0.22, 0.0, -0.34] },
    { name: 'lh_1', parent: 'hips', pos: [-0.22, 0.98, 0.36] },
    { name: 'lh_2', parent: 'lh_1', pos: [-0.22, 0.50, 0.36] },
    { name: 'lh_3', parent: 'lh_2', pos: [-0.22, 0.0, 0.36] },
    { name: 'rh_1', parent: 'hips', pos: [0.22, 0.98, 0.36] },
    { name: 'rh_2', parent: 'rh_1', pos: [0.22, 0.50, 0.36] },
    { name: 'rh_3', parent: 'rh_2', pos: [0.22, 0.0, 0.36] },
  ]);
  const geom = buildTestCreatureGeometry({
    lengthZ: 1.55,
    radiusY: 0.28,
    radiusX: 0.25,
    centerY: 1.12,
    facingSign: -1,
    bones,
    headBoneIdx: 3,
    neckBoneIdx: 2,
    torsoBoneIdx: 1,
    pelvisBoneIdx: 0,
  });
  const basePaintRgba = new Uint8Array(16 * 16 * 4);
  for (let i = 0; i < 16 * 16; i++) {
    basePaintRgba[i * 4] = 132;
    basePaintRgba[i * 4 + 1] = 88;
    basePaintRgba[i * 4 + 2] = 56;
    basePaintRgba[i * 4 + 3] = 255;
  }
  return {
    id,
    label: 'Draft Horse (Adopted)',
    family: 'quad-v1',
    rigProfile: 'adopted:rusty-dagger-horse',
    conformance: 'adopted',
    footStyle: { front: 'unguligrade', hind: 'unguligrade', posture: 'columnar' },
    restPose: { grounded: true, facing: '-Z', jawState: 'closed', wingState: 'none' },
    facingOffsetDeg: 180,
    boneMap: {
      hips: 'pelvis',
      spine: 'chest',
      neck_1: 'neck_01',
      head: 'head',
      lf_1: 'front_upper_l',
      lf_2: 'front_lower_l',
      lf_3: 'front_paw_l',
      rf_1: 'front_upper_r',
      rf_2: 'front_lower_r',
      rf_3: 'front_paw_r',
      lh_1: 'hind_upper_l',
      lh_2: 'hind_lower_l',
      lh_3: 'hind_paw_l',
      rh_1: 'hind_upper_r',
      rh_2: 'hind_lower_r',
      rh_3: 'hind_paw_r',
    },
    ...geom,
    bones,
    basePaint: { width: 16, height: 16, rgba: basePaintRgba, sampler: 'linear' },
    clips: [makeSimpleWalkClip('Walk', 'spine', 5)],
    provenance: { source: 'horse-harness.glb', generator: 'paracritter-adopt', adapter: 'rusty-dagger-horse' },
  };
}

const registeredForCleanup: string[] = [];

afterEach(() => {
  while (registeredForCleanup.length > 0) {
    const id = registeredForCleanup.pop()!;
    unregisterSpeciesKernel(id);
  }
});

describe('Paracritter Editor & zero-server embed bundle (#11912)', () => {
  it('exports mountParacritterEditor + defineParacritterEditorElement and ships a zero-server paracritter-editor embed bundle', () => {
    expect(typeof mountParacritterEditor).toBe('function');
    expect(typeof defineParacritterEditorElement).toBe('function');
    expect(typeof createParacritterEditorController).toBe('function');

    const bundlePath = path.resolve(process.cwd(), 'dist/embed/paracritter-editor.bundle.mjs');
    const manifestPath = path.resolve(process.cwd(), 'dist/embed/embed-manifest.json');
    if (fs.existsSync(bundlePath) && fs.existsSync(manifestPath)) {
      const code = fs.readFileSync(bundlePath, 'utf8');
      expect(code).not.toMatch(/\.\.\/(api|media)\//);
      expect(code).not.toContain('importmap');
      expect(code).not.toContain('/paracritter-data/packs');
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
        bundles?: Record<string, { js: string; css: string }>;
      };
      expect(manifest.bundles?.['paracritter-editor']?.js).toBe('paracritter-editor.bundle.mjs');
      expect(manifest.bundles?.['paracritter-editor']?.css).toBe('paracritter-editor.css');
    }
  });

  it('boots from a static zero-server bundle of 2 limb families + 1 adopted creature, filters out test fixtures, rebuilds on species switch, and locks anatomy while rerolling coat/pattern', async () => {
    const quadId = 'steppe-equid';
    const avianId = 'plains-strider';
    const adoptedId = 'draft-horse';
    const hiddenStandInId = 'stand-in-debug';
    const hiddenFixtureId = 'hidden-fixture-pack';
    registeredForCleanup.push(quadId, avianId, adoptedId, hiddenStandInId, hiddenFixtureId);

    // Pack all species into binary .aspack buffers (zero server / static bundle)
    const staticBundle: Uint8Array[] = [
      packSpeciesPack(makeQuadSpeciesPack(quadId)),
      packSpeciesPack(makeAvianSpeciesPack(avianId)),
      packSpeciesPack(makeAdoptedHorsePack(adoptedId)),
      packSpeciesPack(makeQuadSpeciesPack(hiddenStandInId)),
      packSpeciesPack(makeQuadSpeciesPack(hiddenFixtureId, { hidden: true })),
    ];

    const speciesEvents: Array<{ id: string; gen: number }> = [];
    const ctrl = createParacritterEditorController({
      packs: staticBundle,
      species: quadId,
      onSpeciesChange: (id, gen) => speciesEvents.push({ id, gen }),
    });

    try {
      // 1. Real species only: hidden flag & stand-in IDs never appear in species picker
      const available = ctrl.listAvailableSpecies().map((k) => k.id);
      expect(available).toEqual(expect.arrayContaining([quadId, avianId, adoptedId]));
      expect(available).not.toContain(hiddenStandInId);
      expect(available).not.toContain(hiddenFixtureId);

      // Initial boot builds quad-v1 species cleanly
      expect(ctrl.getSpecies()).toBe(quadId);
      expect(ctrl.getBuildGeneration()).toBe(1);
      const firstCritter = ctrl.getCritter()!;
      expect(firstCritter.capabilities.family).toBe('quad-v1');
      expect(firstCritter.capabilities.conformance).toBe('conformant');

      // 2. Proportion warp sliders + 4-stream locks & independent reroll:
      //    Lock anatomy stream, reroll coat color + pattern -> anatomy stays bit-identical!
      ctrl.setParam('frame.barrelGirth', 1.22);
      ctrl.setParam('frame.bodyLength', 1.14);
      ctrl.toggleStreamLock('anatomy', true);
      const beforeAnatomy = {
        scale: ctrl.getParams()!['frame.scale'],
        age: ctrl.getParams()!['frame.age'],
        bodyLength: ctrl.getParams()!['frame.bodyLength'],
        barrelGirth: ctrl.getParams()!['frame.barrelGirth'],
        headSize: ctrl.getParams()!['frame.headSize'],
      };
      const beforeColorSeed = ctrl.getRecipe()!.seeds.color;
      const beforePatternSeed = ctrl.getRecipe()!.seeds.pattern;

      ctrl.rerollStream('color');
      ctrl.rerollStream('pattern');
      ctrl.rerollUnlocked();

      const afterParams = ctrl.getParams()!;
      expect(afterParams['frame.scale']).toBe(beforeAnatomy.scale);
      expect(afterParams['frame.age']).toBe(beforeAnatomy.age);
      expect(afterParams['frame.bodyLength']).toBe(beforeAnatomy.bodyLength);
      expect(afterParams['frame.barrelGirth']).toBe(beforeAnatomy.barrelGirth);
      expect(afterParams['frame.headSize']).toBe(beforeAnatomy.headSize);
      expect(ctrl.getRecipe()!.seeds.color).not.toBe(beforeColorSeed);
      expect(ctrl.getRecipe()!.seeds.pattern).not.toBe(beforePatternSeed);

      // 3. Stage 3 base-paint RGBA8 PNG ingestion feeds Workstream E coat layers cleanly
      //    AND survives anatomy-locked pattern rerolls AND proportion warps (R11912-3)!
      const stage3Rgba = new Uint8Array(4 * 4 * 4);
      for (let i = 0; i < 4 * 4; i++) {
        stage3Rgba[i * 4] = 160;
        stage3Rgba[i * 4 + 1] = 104;
        stage3Rgba[i * 4 + 2] = 62;
        stage3Rgba[i * 4 + 3] = 255;
      }
      const stage3Png = encodeRgbaToPng(stage3Rgba, 4, 4);
      ctrl.setBasePaintPng(stage3Png);
      expect(ctrl.getCritter()!.getBasePaint()?.width).toBe(4);
      ctrl.setParam('coat.pattern', 'dappled');
      ctrl.setMarkings({ blaze: 0.5, socks: 0.6 });

      // Reroll Pattern with anatomy locked -> imported Stage 3 paint MUST NOT be discarded!
      ctrl.rerollStream('pattern');
      expect(ctrl.getCritter()!.getBasePaint()?.width).toBe(4);
      expect(ctrl.getCritter()!.getBasePaint()!.rgba[0]).toBe(160);
      expect(ctrl.getCritter()!.getBasePaint()!.rgba[1]).toBe(104);
      expect(ctrl.getCritter()!.getBasePaint()!.rgba[2]).toBe(62);

      // Apply proportion warp -> imported Stage 3 paint MUST survive refitSameSpecies AND export into GLB!
      ctrl.setParam('frame.barrelGirth', 1.25);
      expect(ctrl.getCritter()!.getBasePaint()?.width).toBe(4);
      const glbWithStage3 = await ctrl.exportGlb();
      const exportedPaint = extractBaseColorPngFromGlb(glbWithStage3);
      expect(exportedPaint).not.toBeNull();
      const decodedExported = decodePngToRgba(exportedPaint!.png);
      expect(decodedExported.width).toBe(4);
      expect(decodedExported.height).toBe(4);

      // Equip tack on quad-v1
      const saddleRes = ctrl.equipTack({ slot: 'saddle' });
      expect(saddleRes?.ok).toBe(true);

      // 4. Switch to second limb family (avian-v1 bipedal) -> full CritterModel rebuild!
      await ctrl.setSpecies(avianId);
      expect(ctrl.getSpecies()).toBe(avianId);
      expect(ctrl.getBuildGeneration()).toBe(2);
      expect(ctrl.getCritter()).not.toBe(firstCritter);
      expect(ctrl.getCritter()!.capabilities.family).toBe('avian-v1');
      expect(ctrl.getCritter()!.capabilities.footStyle?.hind).toBe('digitigrade');
      expect(ctrl.equipTack({ slot: 'collar' })?.ok).toBe(true);

      // 5. Switch to adopted creature (rusty-dagger-horse) -> full rebuild + embedded basePaint + conformance & #11906 audit!
      await ctrl.setSpecies(adoptedId);
      expect(ctrl.getSpecies()).toBe(adoptedId);
      expect(ctrl.getBuildGeneration()).toBe(3);
      const adoptedCritter = ctrl.getCritter()!;
      expect(adoptedCritter.capabilities.conformance).toBe('adopted');
      expect(adoptedCritter.capabilities.restPose.facing).toBe('-Z');
      expect(adoptedCritter.getBasePaint()?.width).toBe(16);
      expect(ctrl.equipTack({ slot: 'harness' })?.ok).toBe(true);
      expect(ctrl.playClip('Walk')).toBe(true);

      const auditReport = await ctrl.runAudit('Walk');
      const summary = summarizeParacritterAudit(auditReport);
      expect(auditReport.conformance).toBe('adopted');
      expect(auditReport.gaps).toBeDefined();
      expect(summary.conformance).toBe('adopted');
      expect(summary.clipName).toBe('Walk');
      expect(speciesEvents.map((e) => e.id)).toEqual([quadId, avianId, adoptedId]);

      // Export GLB from zero-server controller works end-to-end
      const exportedGlb = await ctrl.exportGlb();
      expect(exportedGlb.byteLength).toBeGreaterThan(2048);
    } finally {
      ctrl.dispose();
    }
  });

  it('mounts cleanly with a static species bundle (and on reopen), switches families/adopted rig, and keeps range inputs mounted during drag (R11912-1, R11912-2)', async () => {
    const quadId = 'mount-steppe-equid';
    const avianId = 'mount-plains-strider';
    const adoptedId = 'mount-draft-horse';
    registeredForCleanup.push(quadId, avianId, adoptedId);

    const staticBundle: Uint8Array[] = [
      packSpeciesPack(makeQuadSpeciesPack(quadId)),
      packSpeciesPack(makeAvianSpeciesPack(avianId)),
      packSpeciesPack(makeAdoptedHorsePack(adoptedId)),
    ];

    // Minimal Node DOM element shim that tracks real child references & innerHTML replacement counts
    class MiniElement {
      tagName: string;
      className = '';
      value = '';
      textContent = '';
      style: Record<string, string> = {};
      attrs = new Map<string, string>();
      children: MiniElement[] = [];
      listeners = new Map<string, Array<(ev: unknown) => void>>();
      innerHTMLSetCount = 0;
      private _html = '';
      classList = {
        set: new Set<string>(),
        add: (...cls: string[]) => cls.forEach((c) => this.classList.set.add(c)),
        remove: (...cls: string[]) => cls.forEach((c) => this.classList.set.delete(c)),
      };
      constructor(tag: string) {
        this.tagName = tag.toUpperCase();
      }
      get innerHTML(): string {
        return this._html;
      }
      set innerHTML(v: string) {
        this.innerHTMLSetCount += 1;
        this._html = v;
        this.children = [];
        // Parse key interactive tags & data-* attributes so querySelector/querySelectorAll return real persistent node instances
        const tagRe = /<(div|canvas|button|select|input|span)\b([^>]*)>/gi;
        let m: RegExpExecArray | null;
        while ((m = tagRe.exec(v)) !== null) {
          const ch = new MiniElement(m[1]);
          const attrStr = m[2] ?? '';
          const attrRe = /([a-zA-Z0-9_-]+)="([^"]*)"/g;
          let am: RegExpExecArray | null;
          while ((am = attrRe.exec(attrStr)) !== null) {
            if (am[1] === 'class') ch.className = am[2];
            else if (am[1] === 'value') ch.value = am[2];
            else ch.attrs.set(am[1], am[2]);
          }
          this.children.push(ch);
        }
      }
      getAttribute(k: string): string | null {
        return this.attrs.get(k) ?? null;
      }
      appendChild(ch: MiniElement): MiniElement {
        this.children.push(ch);
        return ch;
      }
      addEventListener(type: string, fn: (ev: unknown) => void): void {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      }
      dispatchEvent(ev: { type: string; target?: unknown }): boolean {
        for (const fn of this.listeners.get(ev.type) ?? []) fn(ev);
        return true;
      }
      private matches(sel: string): boolean {
        if (sel.startsWith('.')) {
          return this.className.split(/\s+/).includes(sel.slice(1));
        }
        const eqM = /^\[([a-zA-Z0-9_-]+)="([^"]+)"\]$/.exec(sel);
        if (eqM) return this.attrs.get(eqM[1]) === eqM[2];
        const hasM = /^\[([a-zA-Z0-9_-]+)\]$/.exec(sel);
        if (hasM) return this.attrs.has(hasM[1]);
        return false;
      }
      querySelectorAll(sel: string): MiniElement[] {
        const out: MiniElement[] = [];
        const walk = (node: MiniElement) => {
          for (const ch of node.children) {
            if (ch.matches(sel)) out.push(ch);
            walk(ch);
          }
        };
        walk(this);
        return out;
      }
      querySelector(sel: string): MiniElement | null {
        return this.querySelectorAll(sel)[0] ?? null;
      }
    }

    const prevDocument = (globalThis as { document?: unknown }).document;
    const prevCustomEvent = (globalThis as { CustomEvent?: unknown }).CustomEvent;
    (globalThis as { document?: unknown }).document = {
      createElement: (tag: string) => new MiniElement(tag),
    };
    if (typeof prevCustomEvent === 'undefined') {
      (globalThis as { CustomEvent?: unknown }).CustomEvent = class {
        type: string;
        detail: unknown;
        constructor(type: string, init?: { detail?: unknown }) {
          this.type = type;
          this.detail = init?.detail;
        }
      };
    }

    try {
      const host = new MiniElement('div') as unknown as HTMLElement;
      // 1. Mount directly with preloaded static packs (previously threw ReferenceError on controller TDZ!)
      const editor = mountParacritterEditor(host, {
        packs: staticBundle,
        species: quadId,
        headless: true,
      });
      try {
        expect(editor.getSpecies()).toBe(quadId);
        expect(editor.listAvailableSpecies().map((k) => k.id)).toEqual(
          expect.arrayContaining([quadId, avianId, adoptedId]),
        );

        // 2. Enable Striped coat pattern and drag range slider: active <input> node MUST stay mounted
        //    during rapid input events, across a >90ms mid-drag debounce pause, AND on pointer-release change flush (R11912-2, R11912-10)!
        editor.setParam('coat.pattern', 'striped');
        editor.setMarkings({ blaze: 0.6, socks: 0.5 });
        const bodyEl = (host as unknown as MiniElement).querySelector('[data-el="body"]')!;
        const girthInput = bodyEl.querySelector('[data-param="frame.barrelGirth"]')!;
        expect(girthInput).toBeTruthy();
        const rendersBeforeDrag = bodyEl.innerHTMLSetCount;

        for (const nextVal of ['1.12', '1.20', '1.26']) {
          girthInput.value = nextVal;
          bodyEl.dispatchEvent({ type: 'input', target: girthInput });
        }
        expect(bodyEl.innerHTMLSetCount).toBe(rendersBeforeDrag);
        expect(bodyEl.querySelector('[data-param="frame.barrelGirth"]')).toBe(girthInput);
        expect(editor.getParams()!['frame.barrelGirth']).toBeCloseTo(1.26, 3);
        expect(bodyEl.querySelector('[data-val-for="frame.barrelGirth"]')?.textContent).toBe('126%');

        // Mid-drag pause (>90ms debounce window): deferred coat refresh runs without replacing bodyEl.innerHTML
        await new Promise((resolve) => setTimeout(resolve, 140));
        expect(bodyEl.innerHTMLSetCount).toBe(rendersBeforeDrag);
        expect(bodyEl.querySelector('[data-param="frame.barrelGirth"]')).toBe(girthInput);

        // Resume drag and release (`change` event consumes pending bake): slider node STILL survives untouched
        girthInput.value = '1.30';
        bodyEl.dispatchEvent({ type: 'input', target: girthInput });
        bodyEl.dispatchEvent({ type: 'change', target: girthInput });
        expect(bodyEl.innerHTMLSetCount).toBe(rendersBeforeDrag);
        expect(bodyEl.querySelector('[data-param="frame.barrelGirth"]')).toBe(girthInput);
        expect(editor.getParams()!['frame.barrelGirth']).toBeCloseTo(1.3, 3);
        expect(bodyEl.querySelector('[data-val-for="frame.barrelGirth"]')?.textContent).toBe('130%');

        // 3. Switch across families & adopted creature through the mounted editor
        await editor.setSpecies(avianId);
        expect(editor.getSpecies()).toBe(avianId);
        expect(editor.getCritter()!.capabilities.family).toBe('avian-v1');

        await editor.setSpecies(adoptedId);
        expect(editor.getSpecies()).toBe(adoptedId);
        expect(editor.getCritter()!.capabilities.conformance).toBe('adopted');
      } finally {
        editor.dispose();
      }

      // 4. Reopen mount when species are already registered (Hub reopen path) must also succeed cleanly!
      const host2 = new MiniElement('div') as unknown as HTMLElement;
      const reopened = mountParacritterEditor(host2, { headless: true });
      try {
        expect(reopened.getSpecies()).toBeTruthy();
      } finally {
        reopened.dispose();
      }
    } finally {
      (globalThis as { document?: unknown }).document = prevDocument;
      (globalThis as { CustomEvent?: unknown }).CustomEvent = prevCustomEvent;
    }
  });

  it('reports active foot slide for both slow and fast gait audit reports (R11912-5)', () => {
    const makeReport = (slideMaxPctS: number, slideFastMaxPctS: number): CritterAdoptionAuditReport =>
      ({
        ok: true,
        status: 'warn',
        conformance: 'conformant',
        failOnAdoptedGait: false,
        targetFamily: 'quad-v1',
        adapter: { id: 'creature-v1', label: 'Canonical', autoDetected: false, facingOffsetDeg: 0, mappedBoneCount: 20, unmappedBoneCount: 0 },
        gaps: {
          missingRequiredSlots: [],
          missingOptionalSlots: [],
          unmappedSourceBones: [],
          chainLengths: {},
          ikLegs: { expectedCount: 4, resolvedCount: 4, legs: [] },
          restPose: { grounded: true, minFootYM: 0, facing: '+Z', facingDotZ: 1, facingOffsetDeg: 0, originZMidM: 0, originZLimitM: 0.25, originZWithinLimit: true, hasRootBone: true, wingState: 'none', jawState: 'closed' },
          axes: { up: '+Y', forward: '+Z', left: '+X', rootScale: [1, 1, 1], rootRotationDeg: 0, matchesContract: true },
          conversionSteps: [],
        },
        motionAudit: {
          ok: true,
          status: 'warn',
          clips: [
            {
              name: slideFastMaxPctS > 0 ? 'run' : 'walk',
              creature: {
                bodyScaleM: 1.0,
                footStyle: 'unguligrade',
                footSlide: {
                  evaluated: true,
                  stanceCount: 8,
                  slideMaxPctS,
                  slideMeanPctS: Math.max(slideMaxPctS, slideFastMaxPctS) * 0.5,
                  slideFastMaxPctS,
                  status: 'warn',
                },
                penetration: { jointsMaxPctS: 0, jointsMaxMm: 0, vertsMaxPctS: 0.2, vertsMaxMm: 2.0, vertsSampled: 100, status: 'pass' },
                stretch: { trianglesMeasured: 100, posesSampled: 8, stretch15Pct: 0, stretch2Pct: 0, stretch3Pct: 0, compress2Pct: 0, compress3Pct: 0, worstStretchRatio: 1.05, worstClusters: [], status: 'pass' },
                stanceSweep: { evaluated: true, stanceIntervals: 8, backwardCount: 8, forwardCount: 0, backwardRatio: 1, meanDeltaZBodyM: -0.25, status: 'pass' },
              },
            },
          ],
          issues: [],
        },
        warnings: [],
        errors: [],
      }) as unknown as CritterAdoptionAuditReport;

    const slowSummary = summarizeParacritterAudit(makeReport(3.4, 0));
    expect(slowSummary.scaleNormalizedFootSlide).toBeCloseTo(0.034, 4);
    expect(slowSummary.maxFootSlideM).toBeCloseTo(0.034, 4);

    const fastSummary = summarizeParacritterAudit(makeReport(0, 8.2));
    expect(fastSummary.scaleNormalizedFootSlide).toBeCloseTo(0.082, 4);
    expect(fastSummary.maxFootSlideM).toBeCloseTo(0.082, 4);
  });

  it('resets runtime base paint on direct CritterModel species switch via set() and applyRecipe() (R11912-6)', async () => {
    const quadId = 'switch-quad-equid';
    const unpaintedAvianId = 'switch-unpainted-avian';
    const paintedAdoptedId = 'switch-painted-horse';
    registeredForCleanup.push(quadId, unpaintedAvianId, paintedAdoptedId);

    registerSpeciesPackBundle([
      packSpeciesPack(makeQuadSpeciesPack(quadId)),
      packSpeciesPack(makeAvianSpeciesPack(unpaintedAvianId)),
      packSpeciesPack(makeAdoptedHorsePack(paintedAdoptedId)),
    ]);

    const paint32 = new Uint8Array(32 * 32 * 4);
    for (let i = 0; i < 32 * 32; i++) {
      paint32[i * 4] = 180;
      paint32[i * 4 + 1] = 75;
      paint32[i * 4 + 2] = 45;
      paint32[i * 4 + 3] = 255;
    }

    const model = createCritter({ species: quadId });
    try {
      model.setBasePaintRgba(paint32, 32, 32);
      expect(model.getBasePaint()?.width).toBe(32);

      // 1. Direct set('frame.species', unpaintedAvianId) MUST reset paint to target kernel (null)
      model.set('frame.species', unpaintedAvianId);
      expect(model.species).toBe(unpaintedAvianId);
      expect(model.getBasePaint()).toBeNull();
      const avianMat = model.meshes['body.skin'].material as MeshStandardMaterial;
      expect(avianMat.map).toBeNull();
      const avianGlb = await model.exportGLB();
      expect(extractBaseColorPngFromGlb(avianGlb)).toBeNull();

      // 2. Reload 32x32 paint on avian, then switch via applyRecipe() to paintedAdoptedId (16x16 kernel paint)
      model.setBasePaintRgba(paint32, 32, 32);
      expect(model.getBasePaint()?.width).toBe(32);
      model.applyRecipe(createCritterRecipe(paintedAdoptedId));
      expect(model.species).toBe(paintedAdoptedId);
      expect(model.getBasePaint()?.width).toBe(16);
      expect(model.getBasePaint()?.height).toBe(16);

      // 3. Switch via applyRecipe() back to unpainted quadId -> paint resets to null
      model.applyRecipe(createCritterRecipe(quadId));
      expect(model.species).toBe(quadId);
      expect(model.getBasePaint()).toBeNull();
    } finally {
      model.dispose();
    }
  });

  it('preserves and refreshes the active coat pattern in the viewport across proportion edits and anatomy/motion rerolls (R11912-7)', () => {
    const quadId = 'pattern-refit-equid';
    registeredForCleanup.push(quadId);

    const ctrl = createParacritterEditorController({
      packs: [packSpeciesPack(makeQuadSpeciesPack(quadId))],
      species: quadId,
    });

    const countDiffChannels = (plain: Uint8Array): number => {
      const mat = ctrl.getCritter()!.meshes['body.skin'].material as MeshStandardMaterial;
      const tex = mat.map as DataTexture | null;
      expect(tex).not.toBeNull();
      const data = tex!.image.data as Uint8Array;
      expect(data.byteLength).toBe(plain.byteLength);
      let diff = 0;
      for (let i = 0; i < plain.byteLength; i++) {
        if (Math.abs(data[i] - plain[i]) > 2) diff++;
      }
      return diff;
    };

    try {
      const plain32 = new Uint8Array(32 * 32 * 4);
      for (let i = 0; i < 32 * 32; i++) {
        plain32[i * 4] = 148;
        plain32[i * 4 + 1] = 104;
        plain32[i * 4 + 2] = 68;
        plain32[i * 4 + 3] = 255;
      }
      ctrl.setParam('coat.pattern', 'solid');
      ctrl.setMarkings({ blaze: 0, socks: 0, dorsalStripe: 0 });
      ctrl.setBasePaintPng(encodeRgbaToPng(plain32, 32, 32));
      expect(countDiffChannels(plain32)).toBe(0);

      // Enable Striped pattern + markings -> viewport map differs from plain imported paint
      ctrl.setParam('coat.pattern', 'striped');
      ctrl.setMarkings({ blaze: 0.7, socks: 0.6, dorsalStripe: 0.5 });
      const initialDiff = countDiffChannels(plain32);
      expect(initialDiff).toBeGreaterThan(200);

      // Proportion edit (same-species refit) MUST keep the composed coat pattern on the viewport mesh
      ctrl.setParam('frame.barrelGirth', 1.25);
      expect(countDiffChannels(plain32)).toBeGreaterThan(200);

      // Lock color & pattern, reroll anatomy & motion independently -> viewport MUST retain composed coat pattern
      ctrl.toggleStreamLock('color', true);
      ctrl.toggleStreamLock('pattern', true);
      ctrl.rerollStream('anatomy');
      expect(countDiffChannels(plain32)).toBeGreaterThan(200);
      ctrl.rerollStream('motion');
      expect(countDiffChannels(plain32)).toBeGreaterThan(200);
      ctrl.rerollUnlocked();
      expect(countDiffChannels(plain32)).toBeGreaterThan(200);
    } finally {
      ctrl.dispose();
    }
  });

  it('retains the composed coat map during rapid proportion drags without synchronous atlas rebaking and coalesces the final rebake (R11912-9)', async () => {
    const quadId = 'perf-drag-equid';
    registeredForCleanup.push(quadId);

    const ctrl = createParacritterEditorController({
      packs: [packSpeciesPack(makeQuadSpeciesPack(quadId))],
      species: quadId,
    });

    try {
      // Load a 512x512 Stage 3 paint atlas and enable Striped + markings
      const w = 512;
      const h = 512;
      const plain512 = new Uint8Array(w * h * 4);
      for (let i = 0; i < w * h; i++) {
        plain512[i * 4] = 148;
        plain512[i * 4 + 1] = 104;
        plain512[i * 4 + 2] = 68;
        plain512[i * 4 + 3] = 255;
      }
      ctrl.setBasePaintRgba(plain512, w, h);
      ctrl.setParam('coat.pattern', 'striped');
      ctrl.setMarkings({ blaze: 0.7, socks: 0.6, dorsalStripe: 0.5 });

      const critter = ctrl.getCritter()!;
      const matBefore = critter.meshes['body.skin'].material as MeshStandardMaterial;
      const composedTexBefore = matBefore.map as DataTexture;
      expect(composedTexBefore).not.toBeNull();

      const bakeSpy = vi.spyOn(critter, 'bakePatternTexture');
      bakeSpy.mockClear();

      // Five rapid proportion edits must NOT synchronously rebake the 512x512 atlas,
      // must keep the composed texture bound on every edit, and must remain fast.
      const t0 = performance.now();
      for (const girth of [1.05, 1.1, 1.15, 1.2, 1.25]) {
        ctrl.setParam('frame.barrelGirth', girth);
        const curMat = critter.meshes['body.skin'].material as MeshStandardMaterial;
        expect(curMat.map).toBe(composedTexBefore);
      }
      const elapsedMs = performance.now() - t0;
      expect(bakeSpy).toHaveBeenCalledTimes(0);
      expect(elapsedMs).toBeLessThan(150);

      // Debounced coalesced rebake fires ONCE after interaction pauses and updates the texture for the final warp
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(bakeSpy).toHaveBeenCalledTimes(1);
      const matAfterDebounce = critter.meshes['body.skin'].material as MeshStandardMaterial;
      expect(matAfterDebounce.map).not.toBeNull();
      expect(matAfterDebounce.map).not.toBe(composedTexBefore);

      // Immediate flush on pointer-up (`change` -> flushCoatPreview) triggers 1 rebake and clears pending state
      bakeSpy.mockClear();
      ctrl.setParam('frame.barrelGirth', 0.9);
      expect(bakeSpy).toHaveBeenCalledTimes(0);
      expect(ctrl.flushCoatPreview()).toBe(true);
      expect(bakeSpy).toHaveBeenCalledTimes(1);
      expect(ctrl.flushCoatPreview()).toBe(false);
    } finally {
      ctrl.dispose();
    }
  });
});
