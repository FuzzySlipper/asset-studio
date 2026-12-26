import { beforeAll, describe, expect, it } from 'vitest';
import {
  AnimationClip,
  Bone,
  BufferAttribute,
  BufferGeometry,
  MeshStandardMaterial,
  NumberKeyframeTrack,
  QuaternionKeyframeTrack,
  Skeleton,
  SkinnedMesh,
  VectorKeyframeTrack,
} from 'three';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import './node-file-reader';
import { parseGlb } from '../../core/src/glb';
import { packGame, profiles } from '../studies/metahuman-faces/game-pack';

describe('game GLB packing', () => {
  let source: ArrayBuffer;
  beforeAll(async () => {
    const geo = new BufferGeometry(),
      n = 90;
    const pos = Float32Array.from({ length: 3 * n }, (_, i) => Math.sin(i));
    const attr = (key: string, data: Float32Array | Uint16Array, size: number) =>
      geo.setAttribute(key, new BufferAttribute(data, size));
    attr('position', pos, 3);
    attr(
      'uv',
      Float32Array.from({ length: 2 * n }, (_, i) => i / (2 * n)),
      2,
    );
    attr(
      'skinIndex',
      Uint16Array.from({ length: 4 * n }, (_, i) => (i % 4 === 1 ? 1 : 0)),
      4,
    );
    attr(
      'skinWeight',
      Float32Array.from({ length: 4 * n }, (_, i) => [0.625, 0.375, 0, 0][i % 4]),
      4,
    );
    geo.setIndex(Array.from({ length: n }, (_, i) => i));
    geo.morphTargetsRelative = true;
    const change = new Float32Array(pos.length);
    change.set([0.002, 0.003, -0.01], 3 * 22);
    geo.morphAttributes.position = [new BufferAttribute(change, 3)];
    const skin = new SkinnedMesh(geo, new MeshStandardMaterial());
    skin.name = 'Character';
    const root = new Bone(),
      hand = new Bone();
    root.name = 'pelvis';
    hand.name = 'hand_l';
    root.add(hand);
    skin.add(root);
    skin.bind(new Skeleton([root, hand]));
    const times = [0, 0.12, 0.23, 0.249, 0.25, 0.8, 1];
    const angles = [0, 0, 0, 0.5, 0, 0, 0];
    const keys = [
      new VectorKeyframeTrack(
        'pelvis.position',
        times,
        times.flatMap((t) => [t, 0, 0]),
      ),
      new QuaternionKeyframeTrack(
        'hand_l.quaternion',
        times,
        angles.flatMap((t) => [0, Math.sin(t), 0, Math.cos(t)]),
      ),
      new NumberKeyframeTrack('Character.morphTargetInfluences', times, [0, 0.1, 0.4, 1, 0.5, 0.1, 0]),
    ];
    const animations = ['Walk', 'Talk'].map((name) => new AnimationClip(name, 1, keys));
    source = (await new GLTFExporter().parseAsync(skin, { binary: true, trs: true, animations })) as ArrayBuffer;
  });
  for (const profile of Object.keys(profiles) as (keyof typeof profiles)[]) {
    it(profile + ' keeps the bind, sparse morphs, precise facial timing and a short turn', async () => {
      const packed = await packGame(source, profile, async () => null);
      const { json } = parseGlb(packed);
      expect(packed.byteLength).toBeLessThan(source.byteLength);
      expect(json.accessors!.some((a) => 'sparse' in a)).toBe(true);
      expect(json.animations![1].samplers).toEqual(json.animations![0].samplers);
      const reader = new GLTFLoader();
      const ref = await reader.parseAsync(source, ''),
        actual = await reader.parseAsync(packed, '');
      const a = actual.scene.getObjectByName('Character') as SkinnedMesh,
        b = ref.scene.getObjectByName('Character') as SkinnedMesh;
      expect(a.skeleton.boneInverses).toEqual(b.skeleton.boneInverses);
      expect(a.geometry.morphAttributes.position![0].array).toEqual(b.geometry.morphAttributes.position![0].array);
      const weights = a.geometry.attributes.skinWeight;
      expect(weights.getX(0) + weights.getY(0)).toBeCloseTo(1, 8);
      expect(a.geometry.attributes.skinIndex.getY(0)).toBe(1);
      const [pos, turn, mouth] = actual.animations[0].tracks;
      expect(mouth.values).toEqual(ref.animations[0].tracks[2].values);
      expect(mouth.times).toEqual(ref.animations[0].tracks[2].times);
      expect(actual.animations.map((c) => [c.name, c.duration])).toEqual([
        ['Walk', 1],
        ['Talk', 1],
      ]);
      if (profile === 'exact') {
        for (const [j, t] of actual.animations[0].tracks.entries()) {
          expect(t.times).toEqual(ref.animations[0].tracks[j].times);
          expect(t.values).toEqual(ref.animations[0].tracks[j].values);
        }
      } else {
        expect(Array.from(pos.times)).toEqual([0, 1]);
        expect(turn.times).toContain(Math.fround(0.249));
        expect(Math.max(...turn.values)).toBeCloseTo(1, 4);
        expect(turn.values[turn.times.indexOf(Math.fround(0.249)) * 4 + 1]).toBeCloseTo(Math.sin(0.5), 4);
      }
    });
  }
});
