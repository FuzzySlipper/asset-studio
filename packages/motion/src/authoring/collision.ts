import { Vector3 } from 'three';
import type { ControlRig } from './control-rig.js';
import type { CollisionTemplate } from './types.js';

interface Volume {
  id: string;
  from: string;
  to: string;
  fromOffset?: Vector3;
  toOffset?: Vector3;
  radius: number;
  ignoreStart: number;
}

export interface CollisionHit {
  a: string;
  b: string;
  /** Penetration beyond tolerance (m). */
  depth: number;
}

export interface CollisionSummary {
  a: string;
  b: string;
  from: number;
  to: number;
  frames: number;
  worst: { time: number; depth: number };
}

/** Closest distance between segments p0-p1 and q0-q1 (Ericson, Real-Time Collision Detection 5.1.9). */
export function segmentDistance(p0: Vector3, p1: Vector3, q0: Vector3, q1: Vector3): number {
  const d1 = p1.clone().sub(p0);
  const d2 = q1.clone().sub(q0);
  const r = p0.clone().sub(q0);
  const a = d1.dot(d1);
  const e = d2.dot(d2);
  const f = d2.dot(r);
  let s: number;
  let t: number;
  if (a <= 1e-12 && e <= 1e-12) return p0.distanceTo(q0);
  if (a <= 1e-12) {
    s = 0;
    t = Math.min(1, Math.max(0, f / e));
  } else {
    const c = d1.dot(r);
    if (e <= 1e-12) {
      t = 0;
      s = Math.min(1, Math.max(0, -c / a));
    } else {
      const b = d1.dot(d2);
      const denom = a * e - b * b;
      s = denom !== 0 ? Math.min(1, Math.max(0, (b * f - c * e) / denom)) : 0;
      t = (b * s + f) / e;
      if (t < 0) {
        t = 0;
        s = Math.min(1, Math.max(0, -c / a));
      } else if (t > 1) {
        t = 1;
        s = Math.min(1, Math.max(0, (b - c) / a));
      }
    }
  }
  return p0.clone().addScaledVector(d1, s).distanceTo(q0.clone().addScaledVector(d2, t));
}

export interface CollisionChecker {
  /** Test the rig's current pose. */
  check(): CollisionHit[];
}

/** Build a checker from the profile's collision volumes (radii scaled to this body). */
export function createCollisionChecker(rig: ControlRig, def: CollisionTemplate | undefined): CollisionChecker {
  if (!def) return { check: () => [] };
  const sides = ['L', 'R'] as const;
  const sub = (t: string, side: 'L' | 'R') =>
    t.replace(/\{S\}/g, side).replace(/\{s\}/g, side.toLowerCase()).replace(/\{O\}/g, side === 'L' ? 'R' : 'L');
  const scale = def.scaleRef
    ? rig.restBonePosition(def.scaleRef.a).distanceTo(rig.restBonePosition(def.scaleRef.b)) / def.scaleRef.length
    : 1;
  const volumes = new Map<string, Volume>();
  for (const v of def.volumes) {
    for (const side of v.sided ? sides : ([null] as const)) {
      const s = (t: string) => (side ? sub(t, side) : t);
      const id = s(v.id);
      volumes.set(id, {
        id,
        from: s(v.from),
        to: s(v.to ?? v.from),
        fromOffset: v.fromOffset ? new Vector3(...v.fromOffset).multiplyScalar(scale) : undefined,
        toOffset: v.toOffset ? new Vector3(...v.toOffset).multiplyScalar(scale) : undefined,
        radius: v.radius * scale,
        ignoreStart: v.ignoreStart ?? 0,
      });
    }
  }
  const pairs: Array<[Volume, Volume]> = [];
  const seen = new Set<string>();
  for (const p of def.pairs) {
    for (const side of p.sided ? sides : ([null] as const)) {
      const a = side ? sub(p.a, side) : p.a;
      const b = side ? sub(p.b, side) : p.b;
      const key = [a, b].sort().join('|');
      if (seen.has(key)) continue;
      const va = volumes.get(a);
      const vb = volumes.get(b);
      if (!va || !vb) throw new Error(`collision pair ${a} / ${b} references an unknown volume`);
      seen.add(key);
      pairs.push([va, vb]);
    }
  }
  const tolerance = def.tolerance ?? 0.01;

  const endpoints = (v: Volume): [Vector3, Vector3] => {
    const p0 = rig.bonePosition(v.from);
    if (v.fromOffset) p0.add(v.fromOffset.clone().applyQuaternion(rig.boneCarry(v.from)));
    const p1 = rig.bonePosition(v.to);
    if (v.toOffset) p1.add(v.toOffset.clone().applyQuaternion(rig.boneCarry(v.to)));
    if (v.ignoreStart > 0) p0.lerp(p1, v.ignoreStart);
    return [p0, p1];
  };

  return {
    check() {
      const cache = new Map<string, [Vector3, Vector3]>();
      const get = (v: Volume) => {
        let e = cache.get(v.id);
        if (!e) cache.set(v.id, (e = endpoints(v)));
        return e;
      };
      const hits: CollisionHit[] = [];
      for (const [va, vb] of pairs) {
        const [a0, a1] = get(va);
        const [b0, b1] = get(vb);
        const depth = va.radius + vb.radius - segmentDistance(a0, a1, b0, b1);
        if (depth > tolerance) hits.push({ a: va.id, b: vb.id, depth: depth - tolerance });
      }
      return hits;
    },
  };
}

export class CollisionCollector {
  private readonly map = new Map<string, CollisionSummary>();
  add(time: number, hits: CollisionHit[]): void {
    for (const h of hits) {
      const key = `${h.a}|${h.b}`;
      const cur = this.map.get(key);
      if (!cur) this.map.set(key, { a: h.a, b: h.b, from: time, to: time, frames: 1, worst: { time, depth: h.depth } });
      else {
        cur.to = time;
        cur.frames++;
        if (h.depth > cur.worst.depth) cur.worst = { time, depth: h.depth };
      }
    }
  }
  list(): CollisionSummary[] {
    return [...this.map.values()].sort((a, b) => a.from - b.from);
  }
}
