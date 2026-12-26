import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { inspectGlb, parseGlb, readGlbAccessorAsFloat32 } from '../../core/src/glb';
import outfits from '../studies/metahuman-faces/demo-outfits.json';

// Exercise the distributed GLBs without requiring local character data in CI.
const dir = process.env.PARAHUMAN_WARDROBE_CAST;
for (const [id, outfit] of Object.entries(outfits)) {
  it.runIf(dir)(`keeps ${id}'s dressed 30k character bound through Balanced packing`, () => {
    const file = Uint8Array.from(readFileSync(join(dir!, id, id + '.glb'))).buffer;
    const info = inspectGlb(file);
    expect(Math.abs(info.triangleCount - 30000)).toBeLessThan(100);
    expect(info.animationNames).toEqual(['Walk', 'Wave', 'Crouch', 'Standing-Idle', 'LookAndTalk']);
    const glb = parseGlb(file);
    const { nodes, meshes, skins, images } = glb.json;
    const rig = skins![nodes!.find((n) => n.name === 'Character')!.skin!].joints;
    expect(rig.length).toBe(125);
    const formats = (images as { mimeType: string }[]).map((im) => im.mimeType);
    expect(formats.filter((f) => f === 'image/png')).toHaveLength(2);
    expect(formats).toContain('image/webp');
    for (const part of [
      'hair.main',
      'garment.boots',
      'garment.' + outfit.params['outfit.top'],
      'garment.' + outfit.params['outfit.bottom'],
    ]) {
      const node = nodes!.find((n) => n.name === part)!;
      expect(skins![node.skin!].joints).toEqual(rig);
      for (const { attributes } of meshes![node.mesh!].primitives) {
        const ids = readGlbAccessorAsFloat32(glb, attributes.JOINTS_0);
        const weights = readGlbAccessorAsFloat32(glb, attributes.WEIGHTS_0);
        expect(ids.every((i) => i < rig.length)).toBe(true);
        let drift = 0;
        for (let i = 0; i < weights.length; i += 4)
          drift = Math.max(drift, Math.abs(1 - weights[i] - weights[i + 1] - weights[i + 2] - weights[i + 3]));
        expect(drift, part).toBeLessThan(0.0001);
      }
    }
  });
}
