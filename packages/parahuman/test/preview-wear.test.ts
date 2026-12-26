import './node-file-reader';
import { beforeAll, describe, expect, it } from 'vitest';
import type { MeshStandardMaterial } from 'three';
import { createHuman, exportGLB, previewWearShown, type HumanParams } from '../src/index';
import { copyMaterial } from '../src/copy-material';
import { initGnmPackFromDir } from '../src/node';

const bare: Partial<HumanParams> = { 'frame.basis': 'gnm', 'outfit.top': 'none', 'outfit.bottom': 'none', 'outfit.cloak': 'none', 'outfit.armor': 'none', 'outfit.belt': 'none', 'outfit.shoes': 'barefoot' };

describe('preview top and shorts', () => {
  beforeAll(() => initGnmPackFromDir());

  it('are off unless asked for, and cover only what the clothes leave bare', () => {
    const h = createHuman({ params: bare, quality: 'low', textures: false });
    expect(previewWearShown(h.meshes)).toEqual({ top: false, shorts: false });
    h.setPreviewWear(true);
    expect(previewWearShown(h.meshes)).toEqual({ top: true, shorts: true });
    h.update({ 'outfit.top': 'shirt' });
    expect(previewWearShown(h.meshes)).toEqual({ top: false, shorts: true });
    h.update({ 'outfit.top': 'none', 'outfit.bottom': 'trousers', 'outfit.cloak': 'coat' });
    expect(previewWearShown(h.meshes)).toEqual({ top: true, shorts: false });
    h.setPreviewWear(false);
    expect(previewWearShown(h.meshes)).toEqual({ top: false, shorts: false });
    h.dispose();
  }, 60_000);

  it('are drawn by the shader, painted copies included, and leave the export as it was', async () => {
    const plain = createHuman({ params: bare, quality: 'low', textures: false }), covered = createHuman({ params: bare, quality: 'low', textures: false, previewWear: true });
    expect(previewWearShown(covered.meshes)).toEqual({ top: true, shorts: true });
    const skin = copyMaterial(covered.meshes['body.skin'].material as MeshStandardMaterial), shader = { uniforms: {} as Record<string, { value: unknown }>, vertexShader: 'void main() {\n#include <skinning_vertex>\n}', fragmentShader: 'void main() {\n#include <color_fragment>\n#include <roughnessmap_fragment>\n}' };
    skin.onBeforeCompile(shader as never, null as never);
    expect(shader.fragmentShader).toContain('previewWearInside()');
    expect(shader.vertexShader).toContain('JOINTS_1' in covered.meshes['body.skin'].geometry.attributes ? 'WEIGHTS_1.x' : 'vRest');
    expect(shader.uniforms.previewWear.value).toMatchObject({ x: 1, y: 1 });
    const [a, b] = await Promise.all([plain, covered].map((h) => exportGLB(h.root)));
    expect(Buffer.from(b).equals(Buffer.from(a))).toBe(true);
    plain.dispose();
    covered.dispose();
  }, 60_000);
});
