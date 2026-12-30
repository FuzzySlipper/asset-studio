import { Vector3 as V, type Group } from 'three';
import type { actor } from './fit.ts';
import { fitCup } from './cup-grip.ts';
import { layout } from './exchange.ts';
type Body = Awaited<ReturnType<typeof actor>>;
export function exchangeGrip(body: Body, k: number) {
  const { mesh, scene, skeleton, hands } = body;
  const contact = hands[1];
  const fit = fitCup(mesh, contact, layout);
  // Reserve clear bands above and below each grip. Check the actual
  // hand envelope in the cup frame, including the thumb and little finger.
  contact.apply(fit.grip);
  scene.updateMatrixWorld(true);
  const inverse = contact.hand.handBone.matrixWorld.clone().invert();
  const zones = [...new Set(mesh.geometry.index!.array)].flatMap((i) => {
    const name = skeleton.bones[mesh.geometry.attributes.skinIndex.getX(i)].name;
    return /^(hand|index|middle|ring|thumb|pinky)(_\d+)?_r$/.test(name) ? [{ i, name }] : [];
  });
  const heights = zones.map(
    ({ i }) =>
      mesh.getVertexPosition(i, new V()).applyMatrix4(inverse).applyQuaternion(fit.toPalm).sub(fit.center).y,
  );
  const band =
    k === 0
      ? layout.cupHeight / 2 - 0.009 - Math.max(...heights)
      : 0.009 - layout.cupHeight / 2 - Math.min(...heights);
  const center = fit.center.clone();
  center.y -= band;

  return { fit, contact, zones, band, center };
}

export function secureContact(
  { body, zones }: { body: Pick<Body, 'mesh'>; zones: ReturnType<typeof exchangeGrip>['zones'] },
  cup: Group,
) {
  const mesh = body.mesh,
    v = new V(),
    inverse = cup.matrixWorld.clone().invert();
  let thumb = Infinity,
    finger = Infinity,
    palm = Infinity,
    min = Infinity;
  for (const { i, name } of zones) {
    mesh.getVertexPosition(i, v).applyMatrix4(mesh.matrixWorld).applyMatrix4(inverse);
    const gap = Math.max(Math.hypot(v.x, v.z) - layout.cupRadius, Math.abs(v.y) - layout.cupHeight / 2);
    min = Math.min(min, gap);
    if (name.startsWith('thumb')) thumb = Math.min(thumb, gap);
    else if (name === 'hand_r') palm = Math.min(palm, gap);
    else finger = Math.min(finger, gap);
  }
  return Math.max(thumb, finger, palm) < 0.004 && min > -0.001;
}
