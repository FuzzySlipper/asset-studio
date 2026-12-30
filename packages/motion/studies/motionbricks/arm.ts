import { Bone, Quaternion as Q, Vector3 as V } from 'three';
export const pos = (b: Bone) => b.getWorldPosition(new V());
export const world = (b: Bone) => b.getWorldQuaternion(new Q());
export function turn(b: Bone, q: Q) {
  b.quaternion.copy(b.parent!.getWorldQuaternion(new Q()).invert().multiply(q));
}

export function arm(upper: Bone, lower: Bone, wrist: Bone) {
  const a = pos(upper),
    e = pos(lower),
    p = pos(wrist);
  const u = e.distanceTo(a),
    v = p.distanceTo(e);
  return { upper, lower, wrist, a, e, p, u, v, upperQ: world(upper), lowerQ: world(lower), q: world(wrist) };
}
function aim(direction: V, target: V) {
  return new Q().setFromUnitVectors(direction.normalize(), target.normalize());
}
// Work in world space to keep the stationary off hand where the lap
// solver put it, even when the spine and shoulders lean toward the cup.
export function placeArm(base: ReturnType<typeof arm>, goal: V, q: Q, weight: number, swivel = 0, poleHint?: V) {
  const { upper, lower, wrist, a, e, p, u, v, upperQ, lowerQ } = base;
  const start = pos(upper),
    axis = goal.clone().sub(start);
  const d = Math.min(u + v - 0.001, axis.length());
  axis.normalize();
  const hinge = (u * u - v * v + d * d) / (2 * d);
  const pole =
    poleHint?.clone() ??
    e
      .clone()
      .sub(a)
      .normalize()
      .lerp(new V(-0.66, -1, -0.12), weight);
  pole.addScaledVector(axis, -pole.dot(axis)).normalize().applyAxisAngle(axis, swivel);
  const elbow = start
    .clone()
    .addScaledVector(axis, hinge)
    .addScaledVector(pole, Math.sqrt(Math.max(0, u * u - hinge * hinge)));
  const fore = goal.clone().sub(elbow).normalize();
  turn(upper, aim(e.clone().sub(a), elbow.clone().sub(start)).multiply(upperQ));
  const swing = aim(p.clone().sub(e), fore);
  const twist = q.clone().multiply(base.q.clone().invert()).multiply(swing.clone().invert());
  const projected = fore.clone().multiplyScalar(fore.x * twist.x + fore.y * twist.y + fore.z * twist.z);
  const roll = new Q(projected.x, projected.y, projected.z, twist.w).normalize();
  turn(lower, roll.multiply(swing).multiply(lowerQ));
  turn(wrist, q);
  return pos(wrist).distanceTo(goal);
}
