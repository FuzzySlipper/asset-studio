import { Vector3 } from 'three';
import type { Side } from './rig/bones';

export interface DigitPath {
  base: Vector3;
  bonePositions: [Vector3, Vector3, Vector3];
  tip: Vector3;
  segmentLengths: [number, number, number];
}

/** Place mesh rows from recipe-space hinges. Variations of body proportions
 * change skinning distances without changing the number or order of faces. */
export function hingeFractions(points: readonly (readonly number[])[]): [number, number] {
  const lengths = points.slice(1).map((p, i) => Math.hypot(p[0] - points[i][0], p[1] - points[i][1], p[2] - points[i][2]));
  const total = lengths[0] + lengths[1] + lengths[2];
  return [lengths[0] / total, (lengths[0] + lengths[1]) / total];
}

/** Smooth the section frame around each hinge while keeping the skeletal
 * centres exactly on their measured three-segment path. */
export function digitStation(path: DigitPath, t: number) {
  const { bonePositions: joints, segmentLengths: lengths, tip } = path;
  const points = [joints[0], joints[1], joints[2], tip];
  const total = lengths[0] + lengths[1] + lengths[2];
  const distance = Math.max(0, Math.min(1, t)) * total;
  const k = distance < lengths[0] ? 0 : distance < lengths[0] + lengths[1] ? 1 : 2;
  const start = k === 0 ? 0 : k === 1 ? lengths[0] : lengths[0] + lengths[1];
  const f = (distance - start) / lengths[k];
  const direction = (i: number) => points[i + 1].clone().sub(points[i]).normalize();
  const tangent = direction(k);
  if (k > 0 && f < 0.24) tangent.lerp(direction(k - 1), 0.5 * (1 - f / 0.24));
  if (k < 2 && f > 0.76) tangent.lerp(direction(k + 1), 0.5 * (f - 0.76) / 0.24);
  return { center: points[k].clone().lerp(points[k + 1], f), tangent: tangent.normalize() };
}

export function pathFromPoints(points: Vector3[]): DigitPath {
  return { base: points[0], bonePositions: [points[0], points[1], points[2]], tip: points[points.length - 1],
    segmentLengths: [points[0].distanceTo(points[1]), points[1].distanceTo(points[2]), points[2].distanceTo(points[3])] };
}

/** Across and dorsal axes in the rest model frame. Mirroring reverses the
 * handedness of the basis, including the thumb's rotated nail plane. */
export function digitAxes(tangent: Vector3, dorsalHint: Vector3, side: Side) {
  const sign = side === 'R' ? 1 : -1;
  const across = tangent.clone().cross(dorsalHint).multiplyScalar(sign).normalize();
  const dorsal = across.clone().cross(tangent).multiplyScalar(sign).normalize();
  return { across, dorsal };
}

export function dorsalOfDigit(palmar: Vector3, radial: Vector3, thumb: boolean): Vector3 {
  return thumb ? radial.clone().multiplyScalar(0.82).addScaledVector(palmar, -0.57).normalize() : palmar.clone().negate();
}
