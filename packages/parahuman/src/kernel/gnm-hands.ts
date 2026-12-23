import { Vector3 } from 'three';
import type { ExternalBodyPack } from './external-body-kernel';

const smooth = (x: number) => {
  const t = Math.max(0, Math.min(1, x));
  return t * t * (3 - 2 * t);
};
const bell = (x: number, radius: number) => Math.exp(-((x / radius) ** 2));

/** Resolve the hand once per pack in its own rest frame. Keep the original
 * topology, skinning and wrist seam, including UV-split copies. */
export function prepareGnmHands(pack: ExternalBodyPack) {
  const { skinIdx8, skinW8, regions } = pack;
  const positions = pack.basePositions.slice();
  const bones = pack.bones.map(b => ({ ...b, world: b.world.slice() }));
  const nails = new Float32Array(pack.skinVerts);
  const joint = (i: number) => new Vector3().fromArray(bones[i].world, 12);
  const point = new Vector3(), rel = new Vector3();
  for (const side of ['l', 'r']) {
    const find = (name: string) => bones.findIndex(b => b.name === name + '_' + side);
    const hand = find('hand');
    if (hand < 0 || find('pinky_01') < 0 || find('index_01') < 0) continue;
    const wrist = joint(hand);
    const dorsal = joint(find('index_01')).sub(wrist).cross(joint(find('pinky_01')).sub(wrist)).normalize();
    if ((side === 'l' ? 1 : -1) * dorsal.x < 0) dorsal.negate();
    const vertices: number[] = [];
    for (let i = 0; i < regions.length; i++) if (regions[i] === (side === 'l' ? 5 : 6)) vertices.push(i);

    const digits = [];
    for (const name of ['index', 'middle', 'ring', 'pinky', 'thumb']) {
      const start = find(name + '_01'), mid = find(name + '_02'), end = find(name + '_03');
      if (start < 0 || mid < 0 || end < 0) continue;
      const root = joint(start), pip = joint(mid), dip = joint(end);
      const axis = dip.clone().sub(pip).normalize();
      const transition = new Vector3();
      let sum = 0, length = 0;
      for (const i of vertices) {
        let w2 = 0, w3 = 0;
        for (let j = 8 * i; j < 8 * i + 8; j++) {
          if (skinIdx8[j] === mid) w2 = skinW8[j];
          if (skinIdx8[j] === end) w3 = skinW8[j];
        }
        if (!w3) continue;
        point.fromArray(positions, i * 3);
        if (w3 > 0.5) length = Math.max(length, rel.subVectors(point, pip).dot(axis));
        const weight = (w2 * w3) ** 3;
        transition.addScaledVector(point, weight);
        sum += weight;
      }
      // Older packs put the last bend at the tip. Recover the hinge from
      // the 02/03 weight transition only if no phalanx extends beyond it.
      if (sum && length > .02 && pip.distanceTo(dip) > .9 * length) {
        const offset = transition.multiplyScalar(1 / sum).sub(pip).dot(axis);
        dip.copy(pip).addScaledVector(axis, offset);
        dip.toArray(bones[end].world, 12);
      }
      const forward = pip.clone().sub(root).normalize();
      const thumb = name === 'thumb';
      const up = thumb ? axis.clone().cross(dorsal).normalize().multiplyScalar(side === 'l' ? -1 : 1) : dorsal;
      const ray = root.clone().sub(wrist);
      const reach = ray.length();
      if (reach < .001) continue;
      ray.normalize();
      const transverse = dorsal.clone().cross(ray);
      digits.push({ ray, reach, transverse, pip, dip, thumb, forward, axis, length, up, start, mid, end });
    }

    const offset = new Vector3(), local = new Vector3();
    for (const i of vertices) {
      point.fromArray(pack.basePositions, i * 3);
      local.subVectors(point, wrist);
      const height = local.dot(dorsal);
      const back = smooth((height - .001) / .009);
      let tendon = 0, knuckle = 0, palm = 0;
      offset.set(0, 0, 0);
      for (const finger of digits) {
        const { ray, reach, transverse, pip, dip, forward, axis, length, thumb, up, start, mid, end } = finger;
        if (!thumb && back > 0) {
          // Metacarpals fan out from the wrist. The four heads sit just
          // behind the joints, with shallower tendons running up to them.
          const along = local.dot(ray);
          const across = Math.abs(local.dot(transverse));
          const t = along / reach;
          const crest = smooth((t - .12) / .3) * smooth((1.14 - t) / .28);
          tendon = Math.max(tendon, crest * bell(across, .0055));
          knuckle = Math.max(knuckle, bell(across, .0075) * bell(along - reach + .004, .011));
          palm = Math.max(palm, crest * bell(across, .019));
        }
        let influence = 0;
        for (let j = 8 * i; j < 8 * i + 8; j++) {
          const bone = skinIdx8[j];
          if (bone === start || bone === mid || bone === end) influence += skinW8[j];
        }
        if (influence < .001) continue;
        const t = rel.subVectors(point, pip).dot(axis);
        const direction = t < 0 ? forward : axis;
        rel.addScaledVector(direction, -rel.dot(direction));
        const depth = rel.dot(up);
        const hinge = bell(t, .006) + .72 * bell(t - pip.distanceTo(dip), .005);
        const taper = smooth((length - t) / .012);
        offset.addScaledVector(rel, influence * taper * (-.105 + .093 * hinge));
        offset.addScaledVector(up, influence * smooth(depth / .008) * (.0011 * hinge - .00045 * taper));
        if (t > 0 && depth > 0) {
          const lateral = Math.sqrt(Math.max(0, rel.lengthSq() - depth * depth));
          const bed = Math.hypot(lateral / (thumb ? .007 : .0054), (length - t - .008) / .007);
          nails[i] = Math.max(nails[i], smooth(1.6 - bed) * smooth(depth / .004));
        }
      }
      offset.addScaledVector(dorsal, back * (.0018 * tendon + .0036 * knuckle - .0025 * palm));
      point.add(offset).toArray(positions, i * 3);
    }
  }
  return { pack: { ...pack, basePositions: positions, bones }, nails };
}
