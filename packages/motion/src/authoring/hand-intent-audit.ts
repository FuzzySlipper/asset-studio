import { AnimationClip, AnimationMixer, LoopOnce, Object3D, Quaternion, Vector3 } from 'three';
import type { HandIntentReport } from './hand-intent.js';

/** Re-sample a delivered animation, including frames between the bake keys.
 * A constant attachment can still have a bad initial fit. These metrics
 * measure changes relative to the first sample, not penetration. */
export function auditHandIntents(
  root: Object3D,
  clip: AnimationClip,
  spans: readonly HandIntentReport[],
  hz = 120,
) {
  const mixer = new AnimationMixer(root),
    action = mixer.clipAction(clip).setLoop(LoopOnce, 1);
  action.clampWhenFinished = true;
  action.play();
  function locate(name: string) {
    const node = root.getObjectByName(name);
    // Otherwise a lost attachment channel could look like zero measured drift.
    if (!node) throw new Error('Missing hand intent node in delivered scene: ' + name);
    return node;
  }
  const read = (node: Object3D, parent?: Object3D) => {
    const p = node.getWorldPosition(new Vector3()),
      q = node.getWorldQuaternion(new Quaternion());
    if (parent) {
      parent.worldToLocal(p);
      q.premultiply(parent.getWorldQuaternion(new Quaternion()).invert());
    }
    return { p, q: q.normalize() };
  };
  const degrees = (q: Quaternion, r: Quaternion) => (q.angleTo(r) * 180) / Math.PI;
  try {
    return spans.map((span) => {
      if (span.mode === 'free' || span.mode === 'release') return { ...span, samples: 0 };
      const suffix = span.side.toLowerCase(),
        wrist = locate('hand_' + suffix);
      const anchor = span.anchor && span.anchor !== 'world' ? locate(span.anchor) : undefined;
      const prop = span.prop ? locate(span.prop) : undefined;
      const fingers: Object3D[] = [];
      wrist.traverse((n) => {
        if (/^(thumb|index|middle|ring|pinky)_\d+_[lr]$/.test(n.name)) fingers.push(n);
      });
      const start = span.startSec + span.blendSec;
      let grip: ReturnType<typeof read> | undefined,
        hand: ReturnType<typeof read> | undefined,
        shape: Quaternion[] | undefined;
      let samples = 0,
        maxPropDriftMm = 0,
        maxPropAngleDeg = 0,
        maxAnchorDriftMm = 0,
        maxAnchorAngleDeg = 0,
        maxFingerAngleDeg = 0;
      for (let i = 0; start + i / hz < span.endSec - 1e-6; i++) {
        mixer.setTime(start + i / hz);
        root.updateMatrixWorld(true);
        samples++;
        if (prop) {
          const cur = read(prop, wrist);
          grip ??= cur;
          maxPropDriftMm = Math.max(maxPropDriftMm, 1000 * grip.p.distanceTo(cur.p));
          maxPropAngleDeg = Math.max(maxPropAngleDeg, degrees(grip.q, cur.q));
        }
        if (span.anchor) {
          const cur = read(wrist, anchor);
          hand ??= cur;
          maxAnchorDriftMm = Math.max(maxAnchorDriftMm, 1000 * hand.p.distanceTo(cur.p));
          maxAnchorAngleDeg = Math.max(maxAnchorAngleDeg, degrees(hand.q, cur.q));
        }
        shape ??= fingers.map((n) => n.quaternion.clone().normalize());
        for (const [k, b] of fingers.entries())
          maxFingerAngleDeg = Math.max(maxFingerAngleDeg, degrees(shape[k], b.quaternion.clone().normalize()));
      }
      return {
        ...span,
        samples,
        ...(samples && fingers.length ? { maxFingerAngleDeg } : {}),
        ...(samples && prop ? { maxPropDriftMm, maxPropAngleDeg } : {}),
        ...(samples && span.anchor ? { maxAnchorDriftMm, maxAnchorAngleDeg } : {}),
      };
    });
  } finally {
    mixer.stopAllAction();
    root.updateMatrixWorld(true);
  }
}
