import { MathUtils, Quaternion, Vector3, type Bone, type Mesh, type Object3D, type Skeleton } from 'three';

const position = (bone: Bone) => bone.getWorldPosition(new Vector3());
const rotation = (bone: Bone) => bone.getWorldQuaternion(new Quaternion());

function aim(bone: Bone, from: Vector3, to: Vector3): void {
  const swing = new Quaternion().setFromUnitVectors(from.normalize(), to.normalize());
  const parent = bone.parent!.getWorldQuaternion(new Quaternion());
  bone.quaternion.premultiply(parent.clone().invert().multiply(swing).multiply(parent)).normalize();
}

/** Reach with the existing bend plane and segment lengths. */
function reachForward(upper: Bone, elbow: Bone, hand: Bone, target: Vector3): void {
  const a = position(upper), b = position(elbow), c = position(hand);
  const direction = target.clone().sub(a).normalize();
  const pole = b.clone().sub(a).projectOnPlane(direction);
  const u = b.distanceTo(a), v = c.distanceTo(b);
  const d = Math.min(a.distanceTo(target), u + v);
  if (pole.lengthSq() < 1e-8 || d <= Math.abs(u - v)) return;
  const along = (u * u - v * v + d * d) / (2 * d);
  const height = Math.sqrt(Math.max(0, u * u - along * along));
  const offset = direction.multiplyScalar(along).addScaledVector(pole.normalize(), height);
  aim(upper, b.sub(a), offset);
  const next = position(elbow);
  aim(elbow, position(hand).sub(next), target.sub(next));
}

/**
 * Give retargeted arms room for the actual fitted garment. Work in the
 * chest's moving frame so the allowance follows turning and leaning.
 * Only the detached bake skeleton changes, never authored or native tracks.
 */
export function garmentArmClearance(
  root: Object3D, skeleton: Skeleton, chains: Record<string, string[]>,
): (() => void) | undefined {
  // Fitted GNM identities have individual basis names and use the shared rig.
  const { rigProfile, bodyBasis } = root.userData;
  if (rigProfile !== 'parahuman-mpfb-123-v1' || !bodyBasis || bodyBasis === 'mpfb') return;
  const chest = skeleton.getBoneByName('spine_03');
  const hips = skeleton.getBoneByName('pelvis');
  if (!chest || !hips) return;
  const arms = (['l', 'r'] as const).flatMap(side => {
    const upper = skeleton.getBoneByName('upperarm_' + side);
    const elbow = skeleton.getBoneByName('lowerarm_' + side);
    const hand = skeleton.getBoneByName('hand_' + side);
    if (!upper || !elbow || !hand || !chains['arm' + side.toUpperCase()]?.includes(hand.name)) return [];
    return [{ upper, elbow, hand, sign: side === 'l' ? 1 : -1 }];
  });
  if (!arms.length) return;
  // Garment positions are in model space even when the character was
  // rotated in the scene before importing the animation.
  const rest = rotation(chest).invert().multiply(root.getWorldQuaternion(new Quaternion()));
  const scale = root.getWorldScale(new Vector3()).y;
  const hip = root.worldToLocal(position(hips));
  const spine = root.worldToLocal(position(chest));
  const height = hip.y;
  if (height <= 0) return;
  let hipRadius = 0, chestDepth = 0;
  root.traverse(obj => {
    if (!obj.visible || !obj.name.startsWith('garment.')) return;
    const pos = (obj as Mesh).geometry?.getAttribute('position');
    if (!pos) return;
    for (let i = 0; i < pos.count; i++) {
      const x = Math.abs(pos.getX(i) - hip.x), y = pos.getY(i);
      // Sample below the wrist so a sleeve cannot widen its own clearance.
      if (y > hip.y - height * 0.24 && y < hip.y - height * 0.10) hipRadius = Math.max(hipRadius, x);
      if (x < height * 0.14 && Math.abs(y - spine.y) < height * 0.12) {
        chestDepth = Math.max(chestDepth, pos.getZ(i) - spine.z);
      }
    }
  });
  if (!hipRadius && !chestDepth) return;
  // Express margins as fractions of hip height so the same motion works
  // for different statures. Allow roughly a palm's thickness at contact.
  const unit = height * scale;
  return () => {
    const frame = rotation(chest).multiply(rest);
    const local = frame.clone().invert();
    const origin = position(hips);
    const center = position(chest);
    for (const { upper, elbow, hand, sign } of arms) {
      const c = position(hand);
      const low = c.clone().sub(origin).applyQuaternion(local);
      const high = c.clone().sub(center).applyQuaternion(local);
      // Swing the whole hanging arm out slightly, keeping the elbow bend.
      const hang = (1 - MathUtils.smoothstep(low.y / unit, -0.04, 0.12))
        * MathUtils.smoothstep(sign * low.x / unit, 0.10, 0.20);
      if (hipRadius && hang) {
        const move = MathUtils.clamp(hipRadius * scale + 0.065 * unit - sign * low.x, 0, 0.10 * unit);
        if (move) {
          const dir = c.clone().sub(position(upper));
          aim(upper, dir.clone(), dir.add(new Vector3(sign * move * hang, 0, 0).applyQuaternion(frame)));
        }
      }
      // Only correct a forearm crossing the front of the torso. Avoid
      // pulling a hand from behind the back through the body.
      const across = 1 - MathUtils.smoothstep(sign * high.x / unit, 0.025, 0.16);
      const front = MathUtils.smoothstep(high.z / unit, 0, 0.09);
      const near = 1 - MathUtils.smoothstep(Math.abs(high.y / unit), 0.16, 0.29);
      const reach = MathUtils.clamp(chestDepth * scale + 0.06 * unit - high.z, 0, 0.18 * unit);
      const shift = reach * across * front * near;
      if (!chestDepth || !shift) continue;
      reachForward(upper, elbow, hand, c.add(new Vector3(0, 0, shift).applyQuaternion(frame)));
    }
  };
}
