import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  AnimationClip,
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
  encodeRgbaToPng,
  packSpeciesPack,
  unregisterSpeciesKernel,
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
      const stage3Rgba = new Uint8Array(32 * 32 * 4);
      for (let i = 0; i < 32 * 32; i++) {
        stage3Rgba[i * 4] = 160;
        stage3Rgba[i * 4 + 1] = 104;
        stage3Rgba[i * 4 + 2] = 62;
        stage3Rgba[i * 4 + 3] = 255;
      }
      const stage3Png = encodeRgbaToPng(stage3Rgba, 32, 32);
      ctrl.setBasePaintPng(stage3Png);
      expect(ctrl.getCritter()!.getBasePaint()?.width).toBe(32);
      ctrl.setParam('coat.pattern', 'dappled');
      ctrl.setMarkings({ blaze: 0.5, socks: 0.6 });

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
});
