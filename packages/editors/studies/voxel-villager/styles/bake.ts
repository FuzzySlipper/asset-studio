import { BufferAttribute, Vector2, type Mesh, type BufferGeometry, type MeshStandardMaterial } from 'three';
import { reducePart } from '../../../../parahuman/src/kernel/reduction';
import type { FaceAnchors } from '@asset-studio/parahuman';
import { bake as bakeCharacter } from '../expressions/bake';

// The alternative changes the actual identity sliders before wardrobe
// fitting, facial targets, skeleton binding and detail sampling.
export const angular = {
  'head.fullness': 0.17,
  'head.cheekbones': 0.98,
  'head.jawWidth': 1.12,
  'head.chin': 1.16,
  'head.brow': 0.8,
  'head.noseLength': 1.12,
  'head.height': 1.04,
  'head.shapeSquare': 0.58,
  'head.maturity': 0.6,
};

// This version deliberately reduces the source *before* sampling. Keep
// every chosen vertex's original id for skinning and expression offsets.
function cutPlanes(mesh: Mesh, g: BufferGeometry) {
  const target =
    mesh.name === 'body.skin'
      ? 5900
      : mesh.name.includes('hair')
        ? 1540
        : mesh.name.includes('boots')
          ? 440
          : mesh.name.startsWith('garment.')
            ? 850
            : 0;
  if (!target) return;
  g.setAttribute(
    'sourceVertex',
    new BufferAttribute(
      Uint32Array.from({ length: g.attributes.position.count }, (_, i) => i),
      1,
    ),
  );
  // A single long triangle can cut through the white sphere during a blink.
  // Keep the actual eyelid loops and the margin around the cornea.
  const face = g.userData.faceAnchors as FaceAnchors | undefined;
  const pos = g.attributes.position;
  const lids = face && new Uint8Array(pos.count);
  if (face && lids) {
    for (let j = 0; j < pos.count; j++) {
      const [x, y, z] = pos.getX(j) > 0 ? face.eyeL : face.eyeR;
      if (Math.abs(pos.getX(j) - x) < 0.022 && Math.abs(pos.getY(j) - y) < 0.014 && pos.getZ(j) > z - 0.002)
        lids[j] = 1;
    }
  }
  const reduced = reducePart(g, target, lids);
  if (reduced === g) return;
  const flat = reduced.toNonIndexed();
  flat.computeVertexNormals();
  g.copy(flat);
  reduced.dispose();
  flat.dispose();
}
export async function bake(variant: 'rounded' | 'angular' | 'faceted') {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 2048;
  const ctx = canvas.getContext('2d')!;
  const texels: number[] = [];
  const uv = new Vector2();
  const used = new Set<string>();
  function capture(mesh: Mesh, g: BufferGeometry) {
    const mat = (Array.isArray(mesh.material) ? mesh.material[0] : mesh.material) as MeshStandardMaterial;
    const name = mesh.name;
    const slot =
      name === 'body.skin'
        ? 'skin'
        : name.includes('hair')
          ? 'hair'
          : name.includes('boots')
            ? 'boot'
            : name === 'garment.tunic'
              ? 'tunic'
              : name === 'garment.skirt'
                ? 'skirt'
                : name.split('.')[0];
    const [x, y, size] = (
      {
        skin: [0, 0, 512],
        hair: [512, 0, 512],
        boot: [0, 512, 512],
        tunic: [0, 1024, 1024],
        skirt: [1024, 0, 1024],
        iris: [512, 512, 128],
        sclera: [640, 512, 128],
        pupil: [768, 512, 128],
        mouth: [896, 512, 128],
      } as Record<string, number[]>
    )[slot];
    const map = mat.map;
    if (!used.has(slot)) {
      if (map) ctx.drawImage(map.image as CanvasImageSource, x, y, size, size);
      else {
        ctx.fillStyle = '#' + mat.color.getHexString();
        ctx.fillRect(x, y, size, size);
      }
      used.add(slot);
    }
    map?.updateMatrix();
    const coords = g.attributes.uv;
    for (let i = 0; i < g.attributes.position.count; i++) {
      if (map && coords) {
        uv.set(coords.getX(i), coords.getY(i));
        map.transformUv(uv);
      } else uv.set(0.5, 0.5);
      // Slot number drives material-specific paint. Preserve the seams
      // of the original UV islands, including the two eye caps.
      texels.push(
        +(Math.min(size - 0.5, Math.max(0.5, uv.x * size)) + x).toFixed(3),
        +(Math.min(size - 0.5, Math.max(0.5, uv.y * size)) + y).toFixed(3),
        ['skin', 'hair', 'boot', 'tunic', 'skirt', 'iris', 'sclera', 'pupil', 'mouth'].indexOf(slot),
      );
    }
  }
  const model = await bakeCharacter(undefined, {
    params: variant === 'rounded' ? {} : angular,
    prepare: variant === 'faceted' ? cutPlanes : undefined,
    capture,
  });
  const atlas = canvas.toDataURL('image/png');
  console.log(
    variant,
    'surface triangles',
    model.raw!.indices.length / 3,
    'vertices',
    model.raw!.vertices.length,
    'texels',
    texels.length / 3,
    'atlas',
    atlas.length,
  );
  return { ...model, texels, atlas, variant };
}
export type Subject = Awaited<ReturnType<typeof bake>>;
