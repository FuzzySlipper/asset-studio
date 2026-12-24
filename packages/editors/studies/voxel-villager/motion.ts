import { AnimationMixer, MathUtils, Matrix4, type Vector3, type Mesh, type Skeleton } from 'three';
import { loadClipForParahuman } from '@asset-studio/motion/parahuman';
import { applyTwistAndHelperSolve, type HumanModel } from '@asset-studio/parahuman';

// Capture one complete steady stride from the installed walking-gentle
// pack, in the same posed space that was used for the voxel sample.
export async function walkCycle(human: HumanModel) {
  const { bones } = human.skeleton.skeleton;
  const inverse = bones.map((b) => b.matrixWorld.clone().invert());
  const pelvis = bones.findIndex((b) => b.name === 'pelvis');
  const left = bones.findIndex((b) => b.name === 'thigh_l'),
    right = bones.findIndex((b) => b.name === 'thigh_r');
  human.resetPose();
  const { clip, mappingSummary } = await loadClipForParahuman('/walking-gentle.glb', human, { fps: 30 });
  console.log(clip.name, mappingSummary);
  const mixer = new AnimationMixer(human.root);
  mixer.clipAction(clip).play();
  const count = 31,
    start = 37;
  function sample(i: number) {
    mixer.setTime((start + i) / 30);
    human.setHandCurl('L', 0.29);
    human.setHandCurl('R', 0.29);
    if (human.skeleton.mpfbRig) applyTwistAndHelperSolve(human.skeleton.mpfbRig);
    human.root.updateMatrixWorld(true);
    return bones.map((bone, index) => new Matrix4().multiplyMatrices(bone.matrixWorld, inverse[index]));
  }
  const origin = sample(0)[pelvis].elements[14];
  const travel = sample(count)[pelvis].elements[14] - origin;
  const frames = Array.from({ length: count }, (_, i) => {
    const pose = sample(i);
    // Give the front and rear panels separate drivers. Fade between the
    // leading legs as the knees pass. This is a drape approximation.
    const a = pose[left].elements,
      b = pose[right].elements;
    const kneeZ = (m: number[], x: number) => x * m[2] + 0.42 * m[6] + m[14];
    const lead = Math.tanh((kneeZ(a, 0.1) - kneeZ(b, -0.1)) / 0.115);
    for (const weight of [0.5 + 0.5 * lead, 0.5 - 0.5 * lead]) {
      pose.push(new Matrix4().fromArray(a.map((v, j) => v * weight + b[j] * (1 - weight))));
    }
    return pose.flatMap((m) => {
      m.elements[14] -= origin + (travel * i) / count;
      return m.elements.filter((_, k) => k % 4 !== 3).map((v) => +v.toFixed(6));
    });
  });
  mixer.stopAllAction();
  return { frames, duration: count / 30, travel };
}

export type Walk = Awaited<ReturnType<typeof walkCycle>>;

// Project the triangle's skin weights to the closest point on the surface.
// Keep the strongest four influences. Stiff attachments need only one or two.
export function binding(mesh: Mesh, skeleton: Skeleton) {
  const joint = (name: string) => skeleton.bones.findIndex((b) => b.name === name);
  const head = joint('head');
  const hip = joint('pelvis'),
    left = joint('thigh_l'),
    right = joint('thigh_r');
  const front = skeleton.bones.length,
    back = front + 1;
  if (mesh.name.startsWith('wardrobe.boots.')) {
    const side = mesh.name.includes('.L.') ? 'l' : 'r';
    const ankle = joint('foot_' + side),
      shin = joint('calf_' + side);
    return (height: number) => {
      const t = MathUtils.smoothstep(height, 0.085, 0.2);
      return [ankle, 1 - t, shin, t];
    };
  }
  if (mesh.name.startsWith('wardrobe.belt.')) {
    const spine = joint('spine_01');
    return () => [spine, 1];
  }
  if (!mesh.geometry.attributes.skinIndex) return () => [head, 1];
  const sections = [
    ['skinIndex', 'skinWeight'],
    ['JOINTS_1', 'WEIGHTS_1'],
  ]
    .map(([j, w]) => [mesh.geometry.attributes[j], mesh.geometry.attributes[w]])
    .filter(([j]) => j);
  const totals = new Map<number, number>();
  return (height: number, first: number, bary: Vector3, x: number, z: number) => {
    if (mesh.name === 'garment.skirt' || (mesh.name === 'garment.tunic' && height < 0.94)) {
      // The hem spans both thighs. Let the leading leg push the entire
      // front panel forward, with a smaller contribution from each side.
      const hem = 0.6 * (1 - MathUtils.smoothstep(height, 0.47, 0.97));
      const side = MathUtils.smoothstep(x, -0.2, 0.2);
      const facing = MathUtils.smoothstep(z, -0.15, 0.15);
      return [
        hip,
        1 - hem,
        front,
        0.8 * hem * facing,
        back,
        0.8 * hem * (1 - facing),
        left,
        0.2 * hem * side,
        right,
        0.2 * hem * (1 - side),
      ];
    }
    if (mesh.name === 'body.skin' && height > 1.378) return [head, 1];
    totals.clear();
    for (let i = 0; i < 3; i++) {
      const v = mesh.geometry.index?.getX(first + i) ?? first + i;
      for (const [indices, weights] of sections)
        for (let k = 0; k < 4; k++) {
          const value = bary.getComponent(i) * weights.getComponent(v, k);
          if (value < 0.0001) continue;
          const bone = indices.getComponent(v, k);
          totals.set(bone, (totals.get(bone) ?? 0) + value);
        }
    }
    const ranked = [...totals].sort((a, b) => b[1] - a[1]).slice(0, 4);
    const sum = ranked.reduce((s, [, w]) => s + w, 0);
    return ranked.flatMap(([id, w]) => [id, w / sum]);
  };
}
