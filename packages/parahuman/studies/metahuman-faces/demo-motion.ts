import {
  AnimationClip,
  Quaternion,
  NumberKeyframeTrack,
  QuaternionKeyframeTrack,
  Vector3,
  type SkinnedMesh,
} from 'three';
import { clip, samples } from './demo-weights.json';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';

// A small silent conversation on the same idle used by the body tests.
// Use only the exported morphs and the two eye pivots. The demo never
// brings the authoring rig or sampled DNA channels back into the asset.
export async function demoMotion(pack: Uint8Array, dentalName: string) {
  const { animations } = await new GLTFLoader().parseAsync(Uint8Array.from(pack).buffer, '');
  const idle = animations.find((c) => c.name === 'Standing-Idle')!;
  return (skin: SkinnedMesh) => {
    const performance = idle.tracks.slice();
    const yaw = [0, 0, 0.18, 0.18, 0.03, 0.03, -0.2, -0.2, 0, 0];
    const times = [0, 0.55, 0.69, 2.1, 2.24, 4.1, 4.25, 6.35, 6.5, 8];
    for (const name of ['eye.L', 'eye.R']) {
      const bone = skin.skeleton.getBoneByName(name)!;
      const values = yaw.flatMap((a) =>
        bone.quaternion
          .clone()
          .multiply(new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), a))
          .toArray(),
      );
      performance.push(new QuaternionKeyframeTrack(bone.uuid + '.quaternion', times, values));
    }
    for (const mesh of [skin, skin.getObjectByName(dentalName) as SkinnedMesh]) {
      const values = samples.flatMap((row) => row.slice(mesh === skin ? 1 : 3));
      performance.push(
        new NumberKeyframeTrack(
          mesh.uuid + '.morphTargetInfluences',
          samples.map((k) => k[0]),
          values,
        ),
      );
    }
    return [...animations, new AnimationClip(clip, idle.duration, performance)];
  };
}
