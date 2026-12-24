import { afterEach, expect, it, vi } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, Texture } from 'three';
import { GLTFLoader, type GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { loadWardrobePiece } from '../src/parahuman-wardrobe';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each([
  ['one unbound texture', 1, undefined, true],
  ['explicit material binding', 1, 0, false],
  ['ambiguous unbound materials', 2, undefined, false],
] as const)('wardrobe base color for %s', async (_, count, material, recover) => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false }));
  const texture = new Texture();
  const scene = new Group();
  const mesh = new Mesh(new BoxGeometry(), new MeshStandardMaterial());
  scene.add(mesh);
  const getDependency = vi.fn().mockResolvedValue(new MeshStandardMaterial({ map: texture }));
  const parser = {
    json: {
      materials: Array(count).fill({ pbrMetallicRoughness: { baseColorTexture: { index: 1 } } }),
      meshes: [{ primitives: [{ material }] }],
    },
    getDependency,
  };
  vi.spyOn(GLTFLoader.prototype, 'loadAsync').mockResolvedValue({ scene, parser } as unknown as GLTF);
  const asset = await loadWardrobePiece('/wardrobe', 'hair', 'curls');
  expect(getDependency).toHaveBeenCalledTimes(recover ? 1 : 0);
  expect((asset.parts[0].material as MeshStandardMaterial).map).toBe(recover ? texture : null);
});
