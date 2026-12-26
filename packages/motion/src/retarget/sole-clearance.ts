import { MathUtils, Matrix4, Vector3, type Object3D, type Skeleton, type SkinnedMesh } from 'three';

/**
 * During a detached bake, measure the fitted soles in model space. A foot
 * joint alone misses toe roll and the change in thickness from footwear.
 * Only lift shallow penetrations. Keep jumps and intentional descents.
 */
export function soleClearance(
  root: Object3D, skeleton: Skeleton, chains: Record<string, string[]>,
): (() => void) | undefined {
  const { rigProfile, bodyBasis } = root.userData;
  if (rigProfile !== 'parahuman-mpfb-123-v1' || !bodyBasis || bodyBasis === 'mpfb') return;
  const hips = skeleton.getBoneByName('pelvis');
  const parent = hips?.parent;
  if (!hips || !parent || chains.pelvis?.[0] !== hips.name ||
      !chains.legL?.includes('foot_l') || !chains.legR?.includes('foot_r')) return;
  const height = root.worldToLocal(hips.getWorldPosition(new Vector3())).y;
  if (height <= 0) return;
  const mesh = ['garment.boots.sole', 'garment.boots', 'garment.sneakers', 'body.skin']
    .map(name => root.getObjectByName(name) as SkinnedMesh | undefined)
    .find(obj => obj?.visible && obj.geometry.attributes.skinWeight);
  if (!mesh) return;

  const a = mesh.geometry.attributes;
  const sets = [[a.skinIndex, a.skinWeight], [a.JOINTS_1, a.WEIGHTS_1]];
  const toModel = root.matrixWorld.clone().invert();
  const joints = new Map<number, { restInverse: Matrix4; pose: Matrix4 }>();
  const soles: { matrix: Matrix4; point: Vector3; weight: number }[][] = [];
  for (let i = 0; i < a.position.count; i++) {
    if (a.position.getY(i) > height * 0.055) continue;
    const point = new Vector3().fromBufferAttribute(a.position, i);
    const row: typeof soles[number] = [];
    for (const [indices, weights] of sets) {
      if (!indices || !weights) continue;
      for (let k = 0; k < 4; k++) {
        const weight = weights.getComponent(i, k);
        if (weight <= 0) continue;
        const index = indices.getComponent(i, k);
        const bone = skeleton.bones[index];
        if (!bone) continue;
        if (!joints.has(index)) {
          bone.updateWorldMatrix(true, false);
          const restInverse = bone.matrixWorld.clone().invert().multiply(root.matrixWorld);
          joints.set(index, { restInverse, pose: new Matrix4() });
        }
        const { restInverse, pose } = joints.get(index)!;
        row.push({ matrix: pose, point: point.clone().applyMatrix4(restInverse), weight });
      }
    }
    if (row.length) soles.push(row);
  }
  if (!soles.length) return;

  const toParent = new Matrix4();
  return () => {
    for (const [index, joint] of joints) {
      const bone = skeleton.bones[index];
      bone.updateWorldMatrix(true, false);
      joint.pose.multiplyMatrices(toModel, bone.matrixWorld);
    }
    let bottom = 0;
    for (const row of soles) {
      let y = 0;
      for (const { point, weight, matrix } of row) {
        const m = matrix.elements;
        y += weight * (m[1] * point.x + m[5] * point.y + m[9] * point.z + m[13]);
      }
      bottom = Math.min(bottom, y);
    }
    const lift = Math.min(-bottom, 0.055 * height) * (1 - MathUtils.smoothstep(-bottom / height, 0.065, 0.12));
    if (!lift) return;
    // Model Y is not necessarily pelvis-local Y (the Parahuman root is rotated).
    toParent.copy(parent.matrixWorld).invert().multiply(root.matrixWorld);
    hips.position.addScaledVector(new Vector3().setFromMatrixColumn(toParent, 1), lift);
  };
}
