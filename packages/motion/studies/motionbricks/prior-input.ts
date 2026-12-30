// Supply body motion in the T-pose coordinate system of HandPrior's 24-joint template.
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { Vector3 as V, Quaternion as Q } from 'three';
import { delta } from './contacts.ts';
import { pose, type Pose } from './soma.ts';

const [source, modelData] = process.argv.slice(2);
const template = readFileSync(resolve(modelData, 'persona_T_body.bvh'), 'utf8').split('MOTION')[0];
const offsetsCm = Array.from(template.matchAll(/(?:ROOT|JOINT)\s+\w+\s+\{\s+OFFSET\s+([^\n]+)/g), (m) =>
  m[1].trim().split(/\s+/).map(Number),
);
const parents = [-1, 0, 1, 2, 3, 4, 5, 6, 4, 8, 9, 10, 4, 12, 13, 14, 0, 16, 17, 18, 0, 20, 21, 22];

function frame(f: Pose, previous: Q[]) {
  function segment(id: number, dir: V) {
    const target = f.p[id + 1].clone().sub(f.p[id]).normalize();
    const d = delta(f, id);
    return d.premultiply(new Q().setFromUnitVectors(dir.applyQuaternion(d), target));
  }
  const global = [
    delta(f, 0),
    delta(f, 1),
    delta(f, 2),
    delta(f, 2).slerp(delta(f, 3), 0.6),
    delta(f, 3),
    delta(f, 4),
    delta(f, 5),
    delta(f, 6),
  ];
  for (const j of [16, 10]) {
    const axis = () => new V(j === 10 ? 1 : -1, 0, 0);
    // HandPrior masks the two local wrist rotations on input.
    global.push(segment(j, axis()), segment(j + 1, axis()), segment(j + 2, axis()), new Q());
  }
  for (const j of [26, 22])
    global.push(segment(j, new V(0, -1, 0)), segment(j + 1, new V(0, -1, 0)), delta(f, j + 2), delta(f, j + 3));
  const local = global.map((q, i) => {
    const r = i === 0 || i === 11 || i === 15 ? q : global[parents[i]].clone().invert().multiply(q);
    if (previous[i] && previous[i].dot(r) < 0) r.set(-r.x, -r.y, -r.z, -r.w);
    previous[i] = r;
    return r.toArray();
  });
  return {
    hipsCm: f.p[0]
      .clone()
      .multiplyScalar(85.0875 / 0.998)
      .toArray(),
    local,
  };
}

const clips: Record<string, ReturnType<typeof frame>[]> = {};
for (const file of readdirSync(source)
  .filter((name) => name.endsWith('.soma.json'))
  .sort()) {
  const take = JSON.parse(readFileSync(resolve(source, file), 'utf8'));
  const rest = take.restOffsets.map((p: number[]) => new V().fromArray(p));
  const previous: Q[] = [];
  clips[take.name] = take.frames.map((f: { rootPos: number[]; globalQuats: number[][] }) =>
    frame(
      pose(
        new V().fromArray(f.rootPos),
        f.globalQuats.map((q) => new Q().fromArray(q)),
        rest,
      ),
      previous,
    ),
  );
}
process.stdout.write(JSON.stringify({ offsetsCm, parents, clips }));
