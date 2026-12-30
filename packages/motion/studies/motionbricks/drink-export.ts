import * as T from 'three';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import { type DrinkTrack } from './cup-track.ts';
import type { DrinkStation } from './drink-station.ts';
import { service } from './table.ts';

// Flatten this performance into an ordinary, self-contained GLB. The
// character comes from a fresh decode so the viewer's current pose,
// including its paused expression, never becomes part of the bind.
export async function exportDrink(
  character: T.Group,
  chair: T.Group,
  base: T.AnimationClip,
  take: DrinkTrack,
  layout: DrinkStation,
) {
  const scene = new T.Scene();
  scene.add(character, chair.clone());
  const { prop, liquid, play } = service(scene, layout);
  const clip = base.clone();
  const times = take.frames.map((_, i) => i / take.fps);
  clip.tracks.push(
    new T.VectorKeyframeTrack(
      prop.name + '.position',
      times,
      take.frames.flatMap((f) => f.p),
    ),
    new T.QuaternionKeyframeTrack(
      prop.name + '.quaternion',
      times,
      take.frames.flatMap((f) => f.q),
    ),
  );
  const face = character.getObjectByName('face') as T.SkinnedMesh;
  const shapes: number[] = [],
    levels: number[] = [];
  const eyes = ['eyeL', 'eyeR', 'eyeL_1', 'eyeR_1']
    .map((n) => character.getObjectByName(n))
    .filter((eye): eye is T.Object3D => !!eye);
  const rotations = eyes.map(() => [] as number[]);
  const up = new T.Vector3(),
    inverse = new T.Quaternion();
  for (const t of times) {
    play(take, character, t);
    shapes.push(...face.morphTargetInfluences!);
    eyes.forEach((eye, i) => rotations[i].push(...eye.quaternion.toArray()));
    up.set(0, 1, 0).applyQuaternion(inverse.copy(prop.quaternion).invert());
    const center = liquid.geometry.attributes.position.getY(0);
    levels.push(center, -up.x / up.y, -up.z / up.y);
  }
  play(take, character, 0);
  for (const [i, eye] of eyes.entries())
    clip.tracks.push(new T.QuaternionKeyframeTrack(eye.name + '.quaternion', times, rotations[i]));
  clip.tracks.push(new T.NumberKeyframeTrack(face.name + '.morphTargetInfluences', times, shapes));
  clip.tracks.push(liquidTrack(liquid, times, levels));
  scene.updateMatrixWorld(true);
  return (await new GLTFExporter().parseAsync(scene, {
    binary: true,
    animations: [clip],
    trs: true,
  })) as ArrayBuffer;
}

export function liquidTrack(liquid: T.Mesh, times: number[], levels: number[]) {
  // The liquid is a plane in cup space. Store its intercept and two
  // slopes as morph weights so it stays horizontal through the sip.
  const geometry = liquid.geometry;
  const points = geometry.attributes.position;
  for (let i = 0; i < points.count; i++) points.setY(i, 0);
  geometry.morphTargetsRelative = true;
  geometry.morphAttributes.position = [() => 1, (i: number) => points.getX(i), (i: number) => points.getZ(i)].map(
    (value) => {
      const deltas = new Float32Array(points.count * 3);
      for (let i = 0; i < points.count; i++) deltas[3 * i + 1] = value(i);
      return new T.Float32BufferAttribute(deltas, 3);
    },
  );
  liquid.updateMorphTargets();
  return new T.NumberKeyframeTrack(liquid.name + '.morphTargetInfluences', times, levels);
}
