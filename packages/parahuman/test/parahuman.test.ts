import { beforeAll, describe, expect, it } from 'vitest';
import {
  createHuman,
  exportVdtmProfile,
  MPFB_RIG_PROFILE,
  PRESETS,
  presetParams,
  snapshot,
  VDTM_RUNTIME_BONES,
} from '../src/index.js';
import { initMpfbPacksFromDir } from '../src/node.js';

// Polyfill minimal FileReader for Three.js GLTFExporter in Node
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

describe('@asset-studio/parahuman (MPFB2-only + lazy .aspack)', () => {
  beforeAll(async () => {
    await initMpfbPacksFromDir();
  });

  it('loads curated MPFB2 presets and builds a 123-bone human across surface modes', () => {
    expect(PRESETS.length).toBeGreaterThanOrEqual(10);
    const human = createHuman({
      params: presetParams('mpfb-wayfarer'),
      quality: 'low',
      surfaceMode: 'styled',
      textures: false,
      seed: 1,
    });
    expect(human.rigProfile).toBe(MPFB_RIG_PROFILE);
    expect(human.skeleton.mpfbRig).toBeDefined();
    expect(human.skeleton.skeleton.bones.length).toBe(123);

    human.setPose('portrait');
    const surf = snapshot(human, true);
    expect(surf.points.length).toBeGreaterThan(3000);
    expect(surf.faces.length).toBeGreaterThan(3000);

    human.setSurfaceMode('mannequin');
    expect(human.surfaceMode).toBe('mannequin');
    human.dispose();
  });

  it('exports a valid 14-bone VDTM outer-shell profile (GLB + metadata)', async () => {
    const human = createHuman({
      params: presetParams('mpfb-wayfarer'),
      quality: 'low',
      surfaceMode: 'styled',
      textures: false,
      seed: 1,
    });
    human.setPose('portrait');
    const exported = await exportVdtmProfile(human, { sourceBuild: { commit: 'test', dirty: false } });
    expect(exported.glb.byteLength).toBeGreaterThan(10_000);
    expect(exported.metadata.schema).toBe('parahuman-vdtm/1');
    expect(exported.metadata.bone_names.length).toBe(VDTM_RUNTIME_BONES.length);
    expect(exported.metadata.tri_part_ids.length).toBeGreaterThan(1000);
    human.dispose();
  });
});
