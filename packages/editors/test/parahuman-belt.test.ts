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
  it('cuts through long skirt triangles and fits the full height of a tapered band', () => {
    const human = waist();
    const skirt = human.meshes['garment.shirt'].geometry;
    const pos = skirt.attributes.position;
    const faces: number[] = [];
    for (let i = 0; i < 64; i++) {
      const j = (i + 1) % 64;
      faces.push(i, j, i + 64, j, j + 64, i + 64);
      const a = i * Math.PI / 32;
      pos.setXYZ(i, .165 * Math.sin(a), .9, .165 * Math.cos(a));
      pos.setXYZ(i + 64, .115 * Math.sin(a), 1.1, .115 * Math.cos(a));
      pos.setY(i + 128, 1.1);
    }
    skirt.setIndex(faces);
    const strap = rings([.16, .166]);
    const buckle = new BufferGeometry().setAttribute('position', new Float32BufferAttribute([0, 1, .176], 3));
    fitBeltContour(human, [strap, buckle], 1);
    const p = strap.attributes.position;
    expect(p.getZ(128)).toBeCloseTo(.142, 4);
    expect(p.getZ(0) - p.getZ(256)).toBeCloseTo(.0066, 4);
    expect(buckle.attributes.position.getZ(0) - p.getZ(128)).toBeCloseTo(.008, 4);
  });

  it('uses the inner leather edge when outer and inner vertices land in different angular bins', () => {
    const inner = rings([.16], 48);
    const outer = rings([.166], 48).rotateY(Math.PI / 48);
    fitBeltContour(waist(), [inner, outer], 1);
    const p = outer.attributes.position;
    for (let i = 48; i < 96; i++) {
      const radius = Math.hypot(p.getX(i), p.getZ(i));
      expect(radius).toBeGreaterThan(.1445);
      expect(radius).toBeLessThan(.147);
    }
  });

  it('sits over the shirt, beneath an open coat, at half the thickness of the model', () => {
    const strap = rings([0.16, 0.166]);
    fitBeltContour(waist(), [strap], 1);
    const p = strap.attributes.position;
    expect(p.getZ(128)).toBeCloseTo(0.142, 4);
    expect(p.getZ(192) - p.getZ(128)).toBeCloseTo(0.003, 4);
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

  it('wraps raised apron and waistcoat panels without including nearby hands', () => {
    const human = waist();
    const apron = waist().meshes['garment.shirt'];
    const vest = waist().meshes['garment.shirt'];
    const hand = waist().meshes['garment.shirt'] as SkinnedMesh;
    apron.geometry.translate(0, 0, .036);
    vest.geometry.translate(0, 0, -.048);
    hand.geometry.translate(.1, 0, 0);
    hand.skeleton.bones[0].name = 'hand_l';
    Object.assign(human.meshes, { 'garment.apron': apron, 'garment.waistcoat': vest, 'body.skin': hand });
    const strap = rings([.13, .136]);
    fitBeltContour(human, [strap], 1);
    const p = strap.attributes.position;
    expect(p.getZ(128)).toBeCloseTo(.178, 4);
    expect(p.getZ(160)).toBeCloseTo(-.190, 4);
    expect(p.getX(144)).toBeCloseTo(.142, 4);
  });
});
