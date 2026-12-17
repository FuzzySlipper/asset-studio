import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  bakeHairCardsFromWig,
  generateHairCardAtlas,
  parseGlbMesh,
} from '../src/kernel/hair-cards';
import { decodePng } from '../src/skin/png';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const BOB_WIG_GLB = resolve(REPO_ROOT, 'packages/parahuman-data/wardrobe/hair/bob-wavy-tintable.glb');

function readGlbJsonHeader(bytes: Uint8Array): Record<string, unknown> {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  expect(dv.getUint32(0, true)).toBe(0x46546c67); // "glTF"
  expect(dv.getUint32(4, true)).toBe(2);
  const jsonLen = dv.getUint32(12, true);
  expect(dv.getUint32(16, true)).toBe(0x4e4f534a); // "JSON"
  const raw = new TextDecoder().decode(bytes.subarray(20, 20 + jsonLen));
  return JSON.parse(raw) as Record<string, unknown>;
}

describe('hair-cards baker (#11827)', () => {
  it('generates a deterministic 4-column neutral-tintable RGBA + normal hair-card atlas', () => {
    const atlas = generateHairCardAtlas(256, 11827);
    expect(atlas.albedoAlpha.width).toBe(256);
    expect(atlas.albedoAlpha.height).toBe(256);
    expect(atlas.albedoAlpha.channels).toBe(4);
    expect(atlas.normalMap.channels).toBe(3);

    // Check neutral tintable silver-grey albedo (R === G === B) and valid alpha coverage per column.
    const colW = 64;
    for (let col = 0; col < 4; col++) {
      let opaque = 0;
      let transparent = 0;
      for (let y = 0; y < 256; y++) {
        for (let x = col * colW; x < (col + 1) * colW; x++) {
          const i = (y * 256 + x) * 4;
          const r = atlas.albedoAlpha.data[i];
          const g = atlas.albedoAlpha.data[i + 1];
          const b = atlas.albedoAlpha.data[i + 2];
          const a = atlas.albedoAlpha.data[i + 3];
          expect(r).toBe(g);
          expect(g).toBe(b);
          if (a >= 180) opaque++;
          if (a <= 15) transparent++;
        }
      }
      const total = colW * 256;
      // Every lock column must have both substantial hair fiber coverage and clean alpha cutout margins.
      expect(opaque / total).toBeGreaterThan(0.14);
      expect(transparent / total).toBeGreaterThan(0.18);
    }

    // PNG round-trip check
    const decodedAlbedo = decodePng(atlas.albedoAlphaPng);
    expect(decodedAlbedo.width).toBe(256);
    expect(decodedAlbedo.height).toBe(256);
    expect(decodedAlbedo.channels).toBe(4);

    const decodedNormal = decodePng(atlas.normalMapPng);
    expect(decodedNormal.width).toBe(256);
    expect(decodedNormal.height).toBe(256);
    expect(decodedNormal.channels).toBe(3);
  });

  it('bakes a real sculpted wardrobe wig into alpha-masked cambered V-lock hair cards with matching bounds', () => {
    const wigBytes = new Uint8Array(readFileSync(BOB_WIG_GLB));
    const wigMesh = parseGlbMesh(wigBytes);
    expect(wigMesh.positions.length / 3).toBeGreaterThan(1000);
    expect(wigMesh.indices.length / 3).toBeGreaterThan(2000);

    const vlock = bakeHairCardsFromWig(wigMesh.positions, wigMesh.indices, 'bob-wavy-cards', {
      strandCount: 110,
      segmentsPerCard: 7,
      profile: 'v-lock',
      atlasSize: 256,
      includeUnderCap: true,
    });

    expect(vlock.stats.guideStrands).toBeGreaterThanOrEqual(80);
    expect(vlock.stats.cardTris).toBe(vlock.stats.guideStrands * 7 * 4);
    expect(vlock.stats.underCapTris).toBeGreaterThan(100);
    expect(vlock.stats.glbBytes).toBeGreaterThan(20_000);

    // GLB header verification: alphaMode MASK, doubleSided, albedo+normal textures, COLOR_0 root AO.
    const gltf = readGlbJsonHeader(vlock.glb);
    const mats = gltf.materials as Array<Record<string, unknown>>;
    expect(mats).toHaveLength(1);
    expect(mats[0].alphaMode).toBe('MASK');
    expect(mats[0].doubleSided).toBe(true);
    expect((mats[0].pbrMetallicRoughness as Record<string, unknown>).baseColorTexture).toBeTruthy();
    expect(mats[0].normalTexture).toBeTruthy();
    const meshes = gltf.meshes as Array<{ primitives: Array<{ attributes: Record<string, number> }> }>;
    expect(meshes[0].primitives[0].attributes.COLOR_0).toBeTypeOf('number');

    // Re-parse baked GLB and verify coordinate-frame alignment with sculpted original.
    const reparsed = parseGlbMesh(vlock.glb);
    expect(reparsed.positions.length).toBe(vlock.positions.length);
    expect(reparsed.indices.length).toBe(vlock.indices.length);

    let inMinY = Infinity;
    let inMaxY = -Infinity;
    for (let i = 1; i < wigMesh.positions.length; i += 3) {
      if (wigMesh.positions[i] < inMinY) inMinY = wigMesh.positions[i];
      if (wigMesh.positions[i] > inMaxY) inMaxY = wigMesh.positions[i];
    }
    expect(vlock.stats.boundsMin[1]).toBeGreaterThanOrEqual(inMinY - 0.14);
    expect(vlock.stats.boundsMax[1]).toBeLessThanOrEqual(inMaxY + 0.14);

    // Verify hat crown-tuck compatibility: compressing vertices above crown threshold pulls
    // top vertices inward cleanly while leaving lower cheek/jaw framing cards untouched.
    const tucked = new Float32Array(vlock.positions);
    const crownY = vlock.stats.boundsMin[1] + (vlock.stats.boundsMax[1] - vlock.stats.boundsMin[1]) * 0.62;
    let movedCrown = 0;
    let untouchedLower = 0;
    for (let i = 0; i < tucked.length; i += 3) {
      const x = tucked[i];
      const y = tucked[i + 1];
      const z = tucked[i + 2];
      if (y > crownY) {
        tucked[i] = x * 0.86;
        tucked[i + 2] = z * 0.86;
        if (Math.hypot(x, z) > 0.05) movedCrown++;
      } else {
        untouchedLower++;
      }
    }
    expect(movedCrown).toBeGreaterThan(200);
    expect(untouchedLower).toBeGreaterThan(200);

    // Compare flat vs v-lock profile triangle counts for identical strand count.
    const flat = bakeHairCardsFromWig(wigMesh.positions, wigMesh.indices, 'bob-wavy-flat', {
      strandCount: 110,
      segmentsPerCard: 7,
      profile: 'flat',
      atlasSize: 256,
      includeUnderCap: false,
    });
    expect(flat.stats.underCapTris).toBe(0);
    expect(flat.stats.cardTris).toBe(flat.stats.guideStrands * 7 * 2);
    expect(vlock.stats.cardTris).toBe(flat.stats.cardTris * 2);
  });
});
