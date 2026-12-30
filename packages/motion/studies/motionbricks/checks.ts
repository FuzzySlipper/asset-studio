import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { Quaternion as Q, Vector3 as V } from 'three';
import { correct, encode } from './model.ts';
import { plant } from './contacts.ts';
import { heading, joints, place, pose, rotation6d, yaw } from './soma.ts';
import { surfaceTrace } from './surface.ts';
import { rollBetween, rollingStep } from './swing.ts';

function frame(z: number) {
  const rest = joints.map(() => new V(0, 0.1, 0));
  rest[22].set(0.1, -0.1, 0);
  rest[26].set(-0.1, -0.1, 0);
  return pose(
    new V(0, 0.95, z),
    joints.map(() => new Q()),
    rest,
  );
}

test('SOMA encoding is invariant to station translation and yaw, even for one target', () => {
  const path = [0, 0.04, 0.08, 0.12, 1].map(frame);
  const features = (poses: typeof path) => encode(poses.slice(0, 4), poses.slice(4));
  const src = features(path);
  const other = features(path.map((p) => place(p, yaw(-1.9), new V(4, 0, -7))));
  for (const key of ['g', 'r', 'a'] as const) {
    assert.ok(src[key].every((x, i) => Math.abs(x - other[key][i]) < 1e-5));
  }
  assert.deepEqual([...src.mask], [1, 1, 1, 1, 1, 0, 0, 0]);
  assert.deepEqual([...src.vel], [1, 1, 1, 0, 0, 0, 0, 0]);
  assert.ok(Math.abs(src.r[1] - 1.2) < 1e-5);
  for (let i = 0; i < 8; i++) {
    const q = rotation6d(src.a, 267 * i + 87);
    assert.ok(q.angleTo(yaw(Math.PI / 2)) < 1e-5);
  }
});

test('endpoint correction keeps incoming and outgoing orientation and joint offsets', () => {
  const first = place(frame(0), yaw(0.11), new V(0.02, 0, 0.03));
  const last = place(frame(1), yaw(-0.12), new V(-0.01, 0, 0.04));
  const result = correct([frame(0), frame(0.5), frame(1)], first, last);
  assert.ok(result[0].p[0].distanceTo(first.p[0]) < 1e-6);
  assert.ok(result[2].p[25].distanceTo(last.p[25]) < 1e-6);
  assert.ok(Math.abs(heading(result[2]) + 0.12) < 1e-6);
  for (const f of result) assert.ok(Math.abs(f.p[22].distanceTo(f.p[26]) - 0.2) < 1e-6);
});

test('a planted turn lifts the turning foot only after the other foot supports it', () => {
  const roots = Array.from({ length: 75 }, () => new V());
  const feet = [0, 1].map((k) => ({
    scale: 1,
    soleHeight: () => 0.09,
    roll: () => new V(),
    locks: [{ from: k * 10, to: 74 }],
    samples: roots.map((_, i) => ({
      foot: yaw(k === 0 && i < 18 ? 1.2 : 0),
      toe: new Q(),
      horizontal: new V(0, 0, i * 0.0002),
      lift: 0,
      planted: true,
    })),
  }));
  const [left, right] = plant(feet, roots);
  assert.equal(left.locks.length, 2);
  assert.equal(right.locks.length, 1);
  assert.ok(left.locks[0].to > right.locks[0].from);
  assert.ok(left.targets.some((p) => p.y > 0.13));
  for (const lock of left.locks)
    for (let i = lock.from; i <= lock.to; i++) {
      assert.ok(left.targets[i].distanceTo(left.targets[lock.from]) < 1e-6);
      assert.ok(left.samples[i].foot.angleTo(left.samples[lock.from].foot) < 1e-6);
    }
});

test('a short low swivel between distinct supports also clears the floor', () => {
  const roots = Array.from({ length: 75 }, () => new V());
  const feet = [0, 1].map((k) => ({
    scale: 1,
    soleHeight: () => 0.09,
    roll: () => new V(),
    locks: k
      ? [{ from: 0, to: 74 }]
      : [
          { from: 0, to: 22 },
          { from: 32, to: 74 },
        ],
    samples: roots.map((_, i) => ({
      foot: yaw(!k && i < 28 ? 1.2 : 0),
      toe: new Q(),
      horizontal: new V(),
      lift: 0,
      planted: true,
    })),
  }));
  const [left, right] = plant(feet, roots);
  assert.ok(left.targets[27].y > 0.13);
  assert.equal(right.targets[27].y, 0.09);
  assert.ok(left.samples[27].foot.angleTo(yaw(0.6)) < 1e-6);
});

test('same-point displacement distinguishes a slide from a low flyby and a change of support', () => {
  const trace = surfaceTrace(3);
  for (let i = 0; i < 4; i++) {
    // A stays in contact for only the first and last frame. B moves
    // 9 mm just off the floor, C skates 3 mm per frame on the floor.
    trace.sample(0, { x: i * 0.1, y: i === 0 || i === 3 ? 0 : 0.05, z: 0 }, i / 60, 'L');
    trace.sample(1, { x: 0, y: 0.012, z: i * 0.009 }, i / 60, 'L');
    trace.sample(2, { x: i * 0.003, y: 0.0002, z: 0 }, i / 60, 'L');
    trace.endFoot(i / 60, 'L');
  }
  const peaks = trace.result().drift.map((b) => b.peak?.mm);
  assert.deepEqual(peaks, [9, 9, 9, 27]);
  assert.equal(trace.at(0.033, 'L')?.points, 1);
  assert.equal(trace.at(0.033, 'L')?.movementMm, 3);
  assert.equal(trace.at(0, 'L')?.movementMm, null);
});

test('rolling translation cancels the motion of the bearing toe, not the ankle', () => {
  const ball = new V(0, -0.05, 0.15);
  const toe = new V(0, -0.02, 0.05);
  const step = rollingStep([new V(0, -0.01, -0.04)], [toe], ball);
  const a = { foot: new Q(), toe: new Q() };
  const b = { foot: new Q().setFromAxisAngle(new V(1, 0, 0), 0.21), toe: yaw(0.12) };
  const p = ball.clone().add(toe);
  const offset = step(a, b);
  const after = ball.clone().applyQuaternion(b.foot).add(toe.clone().applyQuaternion(b.toe)).add(offset);
  assert.ok(offset.length() > 0.001);
  assert.ok(Math.hypot(p.x - after.x, p.z - after.z) < 1e-7);
});

test('keeps the anchors and clearance while transferring travel into swing', () => {
  const keys = [0, 0.001, 0.015, 0.04, 0.033, 0.012, 0.001, 0].map((lift, i) => ({
    lift,
    at: new V(i * 0.05, 0, i * 0.012),
    shoe: { foot: yaw(i * 0.16), toe: yaw(i * 0.16) },
  }));
  const original = keys.map((k) => k.at.clone());
  rollBetween(keys, 0, 7, () => new V());
  for (const i of [0, 1]) assert.ok(keys[i].at.distanceTo(original[0]) < 1e-7);
  for (const i of [6, 7]) assert.ok(keys[i].at.distanceTo(original[7]) < 1e-7);
  assert.equal(keys[3].lift, 0.04);
  assert.ok(keys[7].shoe.foot.angleTo(yaw(1.12)) < 1e-7);
});
