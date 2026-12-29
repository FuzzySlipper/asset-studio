import { describe, expect, it } from 'vitest';
import {
  buildFoliageCards,
  buildGroundSkirt,
  dilatePictureRgb,
  extractAnchorClumps,
  modelGlb,
  pruneFloatingVoxels,
  readModel,
  resolveFoliageClumps,
  shadeWoodVertices,
  type PixelPicture,
  type SurfaceSetSpec,
  type VoxelModelSpec,
} from '../src/models.js';

function makeLeafAtlas(): PixelPicture {
  const w = 32;
  const h = 32;
  const data = new Uint8Array(w * h * 4);
  const paintCell = (col: number, row: number, r: number, g: number, b: number) => {
    const x0 = col * 16 + 3;
    const y0 = row * 16 + 3;
    for (let y = y0; y < y0 + 10; y += 1) {
      for (let x = x0; x < x0 + 10; x += 1) {
        const p = (y * w + x) * 4;
        data[p] = r;
        data[p + 1] = g;
        data[p + 2] = b;
        data[p + 3] = 255;
      }
    }
  };
  paintCell(0, 0, 48, 128, 42);
  paintCell(1, 0, 62, 148, 48);
  paintCell(0, 1, 38, 108, 36);
  paintCell(1, 1, 74, 158, 54);
  return { width: w, height: h, data };
}

function parseGlbJson(bytes: Uint8Array): Record<string, unknown> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  expect(view.getUint32(0, true)).toBe(0x46546c67);
  const jsonLen = view.getUint32(12, true);
  const text = new TextDecoder().decode(bytes.subarray(20, 20 + jsonLen));
  return JSON.parse(text) as Record<string, unknown>;
}

const treeSet: SurfaceSetSpec = {
  type: 'surface_set',
  id: 'forest',
  surfaces: {
    bark: { color: '#6b4a2f', roughness: 0.92 },
    leaf_anchor: { color: '#40aa38', roughness: 1.0 },
  },
};

const treeSpec: VoxelModelSpec = {
  type: 'voxel_model',
  id: 'gnarled_oak',
  surfaces: 'forest',
  cube: 0.0625,
  size: [6, 6, 12],
  legend: {
    b: 'bark',
    L: 'leaf_anchor',
  },
  layers: [
    // Grounded root flare at y=0
    { times: 2, rows: ['......', '..bb..', '.bbbb.', '.bbbb.', '..bb..', '......'] },
    // Trunk shaft y=2..7, plus 1 disconnected floating bark crumb at (0,0) on y=5
    { times: 3, rows: ['......', '......', '..bb..', '..bb..', '......', '......'] },
    { times: 1, rows: ['b.....', '......', '..bb..', '..bb..', '......', '......'] },
    { times: 2, rows: ['......', '......', '..bb..', '..bb..', '......', '......'] },
    // Upper boughs y=8..9 (face-connected to trunk)
    { times: 2, rows: ['......', '..bb..', '.bbbb.', '.bbbb.', '..bb..', '......'] },
    // Foliage anchor voxel clumps y=10..11
    { times: 2, rows: ['......', '.L..L.', '..LL..', '..LL..', '.L..L.', '......'] },
  ],
};

describe('hybrid micro-voxel tree + foliage-card exporter', () => {
  it('prunes disconnected floating voxels while keeping grounded trunk', () => {
    const body = readModel(treeSpec);
    const { body: withoutAnchors, clumps } = extractAnchorClumps(body, ['L']);
    expect(clumps.length).toBeGreaterThanOrEqual(1);
    const { body: prunedBody, pruned } = pruneFloatingVoxels(withoutAnchors);
    expect(pruned).toBe(1);
    // Floating crumb at (0, 5, 0) is cleared, grounded trunk remains intact.
    expect(prunedBody.grid.get(0, 5, 0)).toBe(0);
    expect(prunedBody.grid.get(2, 0, 2)).toBeGreaterThan(0);
  });

  it('blends outward normals and computes root-heel + under-canopy COLOR_0 shading', () => {
    const body = readModel(treeSpec);
    const clumps = resolveFoliageClumps(body, { atlas: 'leaves.png', clumps: [{ at: [0, 0, 11], radius: [0.5, 0.35, 0.5] }] });
    // Two test vertices: one at root base (y=0), one mid-trunk below canopy (y=0.5)
    const positions = new Float32Array([0.1, 0.0, 0.0, 0.1, 0.5, 0.0]);
    const normals = new Float32Array([0, 0, 1, 0, 0, 1]);
    const { normals: outN, colors } = shadeWoodVertices(positions, normals, body, {
      outward_normal_blend: 0.55,
      root_heel_ao: 0.65,
      root_heel_height: 0.3,
      under_canopy_ao: 0.6,
    }, clumps);
    // Normal should blend toward +X (outward from center x=0) and stay unit length.
    expect(outN[0]).toBeGreaterThan(0.2);
    expect(Math.hypot(outN[0], outN[1], outN[2])).toBeCloseTo(1, 5);
    // Root vertex should be darkened by root_heel_ao.
    expect(colors[0]).toBeLessThan(0.75);
    expect(colors[3]).toBe(1);
    // Vertex under canopy should be darkened by under_canopy_ao.
    expect(colors[4]).toBeLessThan(0.95);
  });

  it('generates cascading and domed foliage cards with spherical normals, vertical AO, and dilated binary alpha', () => {
    const atlas = makeLeafAtlas();
    const dilated = dilatePictureRgb(atlas, 128);
    // Transparent corner (0,0) gets nearest green RGB while keeping alpha = 0.
    expect(dilated.data[3]).toBe(0);
    expect(dilated.data[1]).toBeGreaterThan(80);
    // Opaque leaf texel stays alpha = 255.
    expect(dilated.data[(5 * 32 + 5) * 4 + 3]).toBe(255);

    const clumps = [{ center: [0, 1.2, 0] as [number, number, number], radius: [0.6, 0.4, 0.6] as [number, number, number] }];
    for (const style of ['cascading', 'domed'] as const) {
      const cards = buildFoliageCards(clumps, { atlas: 'leaves.png', grid: [2, 2], style, cards_per_clump: 14, ao_gradient: [0.55, 1.0], seed: 7 }, 32, 32);
      expect(cards.cardCount).toBe(14);
      expect(cards.indices.length).toBe(14 * 6);
      // Normals are unit-length spherical canopy normals.
      for (let i = 0; i < cards.normals.length; i += 3) {
        expect(Math.hypot(cards.normals[i], cards.normals[i + 1], cards.normals[i + 2])).toBeCloseTo(1, 4);
      }
      // Every triangle's geometric winding must face outward (matching summed spherical shading normals)
      // and for cascading cards every front face must point upward (+Y) so Three.js never backface-flips sunlit tops.
      let opposingTriangles = 0;
      let downwardCascading = 0;
      for (let ti = 0; ti < cards.indices.length; ti += 3) {
        const i0 = cards.indices[ti];
        const i1 = cards.indices[ti + 1];
        const i2 = cards.indices[ti + 2];
        const e1x = cards.positions[i1 * 3] - cards.positions[i0 * 3];
        const e1y = cards.positions[i1 * 3 + 1] - cards.positions[i0 * 3 + 1];
        const e1z = cards.positions[i1 * 3 + 2] - cards.positions[i0 * 3 + 2];
        const e2x = cards.positions[i2 * 3] - cards.positions[i0 * 3];
        const e2y = cards.positions[i2 * 3 + 1] - cards.positions[i0 * 3 + 1];
        const e2z = cards.positions[i2 * 3 + 2] - cards.positions[i0 * 3 + 2];
        const gx = e1y * e2z - e1z * e2y;
        const gy = e1z * e2x - e1x * e2z;
        const gz = e1x * e2y - e1y * e2x;
        const sx = cards.normals[i0 * 3] + cards.normals[i1 * 3] + cards.normals[i2 * 3];
        const sy = cards.normals[i0 * 3 + 1] + cards.normals[i1 * 3 + 1] + cards.normals[i2 * 3 + 1];
        const sz = cards.normals[i0 * 3 + 2] + cards.normals[i1 * 3 + 2] + cards.normals[i2 * 3 + 2];
        if (gx * sx + gy * sy + gz * sz <= 0) opposingTriangles += 1;
        if (style === 'cascading' && gy <= 0) downwardCascading += 1;
      }
      expect(opposingTriangles).toBe(0);
      expect(downwardCascading).toBe(0);
      // Vertical AO gradient stays within [0.55, 1.0].
      let minAo = Infinity;
      let maxAo = -Infinity;
      for (let i = 0; i < cards.colors.length; i += 4) {
        minAo = Math.min(minAo, cards.colors[i]);
        maxAo = Math.max(maxAo, cards.colors[i]);
      }
      expect(minAo).toBeGreaterThanOrEqual(0.549);
      expect(maxAo).toBeLessThanOrEqual(1.001);
      expect(maxAo - minAo).toBeGreaterThan(0.2);
    }
  });

  it('builds organic radial root-shadow + wildflower ground skirt', () => {
    const { mesh, texture } = buildGroundSkirt({ radius: 0.9, wildflower_colors: ['#e8d054', '#ffffff'], tufts: 6, seed: 3 });
    expect(mesh.indices.length).toBeGreaterThan(0);
    expect(texture.width).toBe(64);
    expect(texture.height).toBe(64);
    // Center is opaque root shadow, corners are transparent (no square mat!).
    expect(texture.data[(32 * 64 + 32) * 4 + 3]).toBe(255);
    expect(texture.data[3]).toBe(0);
  });

  it('exports a single multi-primitive GLB with wood (Prim 0), strictly matte foliage (Prim 1), and ground skirt (Prim 2)', async () => {
    const body = readModel(treeSpec);
    const atlas = makeLeafAtlas();
    const glb = await modelGlb(body, treeSet, {}, {
      wood: { prune_floating: true, outward_normal_blend: 0.55, root_heel_ao: 0.68, under_canopy_ao: 0.62 },
      foliage: { atlas: 'leaves.png', grid: [2, 2], style: 'cascading', anchor_marks: ['L'], cards_per_clump: 10, seed: 4 },
      foliageAtlas: atlas,
      groundSkirt: { enabled: true, radius: 0.85, wildflower_colors: ['#e8d054'], seed: 4 },
    });

    expect(glb.prunedVoxels).toBe(1);
    expect(glb.foliageCards).toBeGreaterThanOrEqual(10);
    expect(glb.primitives).toBe(3);
    expect(glb.materials).toEqual(['bark', 'foliage', 'ground_skirt']);

    const doc = parseGlbJson(glb.bytes);
    const meshes = doc.meshes as { primitives: { attributes: Record<string, number>; material: number }[] }[];
    expect(meshes).toHaveLength(1);
    expect(meshes[0].primitives).toHaveLength(3);
    // Primitive 0: wood with COLOR_0 shading
    expect(meshes[0].primitives[0].attributes.COLOR_0).toBeTypeOf('number');
    // Primitive 1: foliage cards with COLOR_0 vertical AO
    expect(meshes[0].primitives[1].attributes.COLOR_0).toBeTypeOf('number');
    // Primitive 2: ground skirt
    expect(meshes[0].primitives[2].attributes.TEXCOORD_0).toBeTypeOf('number');

    const materials = doc.materials as { name: string; alphaMode?: string; doubleSided?: boolean; pbrMetallicRoughness: { roughnessFactor: number; metallicFactor: number } }[];
    const foliageMat = materials.find((m) => m.name === 'foliage')!;
    expect(foliageMat.alphaMode).toBe('MASK');
    expect(foliageMat.doubleSided).toBe(true);
    expect(foliageMat.pbrMetallicRoughness.roughnessFactor).toBe(1.0);
    expect(foliageMat.pbrMetallicRoughness.metallicFactor).toBe(0.0);

    const skirtMat = materials.find((m) => m.name === 'ground_skirt')!;
    expect(skirtMat.alphaMode).toBe('MASK');
    expect(skirtMat.pbrMetallicRoughness.roughnessFactor).toBe(1.0);
    expect(skirtMat.pbrMetallicRoughness.metallicFactor).toBe(0.0);
  });
});
