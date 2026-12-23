import { Bone, BufferGeometry, Float32BufferAttribute, Group, Skeleton, SkinnedMesh } from 'three';
import { describe, expect, it } from 'vitest';
import type { HumanModel } from '@asset-studio/parahuman';
import { fitBeltContour } from '../src/parahuman-belt';

function rings(radii: number[], sides = 64) {
  const points: number[] = [];
  for (const y of [0.98, 1, 1.02]) {
    for (const radius of radii) {
      for (let i = 0; i < sides; i++) {
        const a = i * 2 * Math.PI / sides;
        points.push(radius * Math.sin(a), y, radius * Math.cos(a));
      }
    }
  }
  return new BufferGeometry().setAttribute('position', new Float32BufferAttribute(points, 3));
}

function waist() {
  const root = new Group();
  function layer(radius: number) {
    const geometry = rings([radius]);
    const count = geometry.attributes.position.count;
    geometry.setAttribute('skinIndex', new Float32BufferAttribute(new Float32Array(count * 4), 4));
    const weights = new Float32Array(count * 4);
    for (let i = 0; i < count; i++) weights[i * 4] = 1;
    geometry.setAttribute('skinWeight', new Float32BufferAttribute(weights, 4));
    const bone = new Bone();
    const mesh = new SkinnedMesh(geometry);
    root.add(mesh, bone);
    mesh.bind(new Skeleton([bone]));
    return mesh;
  }
  return { root, meshes: { 'body.skin': layer(0.12), 'garment.shirt': layer(0.14), 'garment.coat': layer(0.16) } } as unknown as HumanModel;
}

describe('dressed belt contour', () => {
  it('sits over the shirt, beneath an open coat, preserving the leather thickness', () => {
    const strap = rings([0.16, 0.166]);
    fitBeltContour(waist(), [strap], 1);
    const p = strap.attributes.position;
    expect(p.getZ(128)).toBeCloseTo(0.142, 4);
    expect(p.getZ(192) - p.getZ(128)).toBeCloseTo(0.006, 4);
    expect(p.getX(144)).toBeCloseTo(0.142, 4);
  });

  it('preserves the box fit if the waist is outside the sampled surfaces', () => {
    const strap = rings([0.16, 0.166]);
    const before = strap.attributes.position.array.slice();
    fitBeltContour(waist(), [strap], 1.3);
    expect(strap.attributes.position.array).toEqual(before);
  });

  it('includes a fitted waistcoat and handles a translated character', () => {
    const human = waist();
    human.meshes['garment.waistcoat'] = human.meshes['garment.coat'];
    human.root.position.y = 0.3;
    human.root.updateMatrixWorld(true);
    const strap = rings([0.145, 0.151]).translate(0, 0.3, 0);
    fitBeltContour(human, [strap], 1.3);
    expect(strap.attributes.position.getZ(128)).toBeCloseTo(0.162, 4);
  });
});
