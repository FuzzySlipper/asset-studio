// Sample the exported GLB, including between keys. The sidecar provides
// event times and identities, never the poses used to measure contact.
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { AnimationMixer, LoopOnce, Quaternion as Q, Vector3 as V, type SkinnedMesh } from 'three';
import { loadGlbAsset } from '../../src/pack-loader.ts';
import { walkProbe } from './verify-passing.ts';
import { tabletopGap } from './drink-station.ts';
import { layout, sides, finish, home, clock, type ExchangeTake } from './exchange.ts';
const [dir, filter = '', rate = '120'] = process.argv.slice(2);
const hz = Number(rate);
const mm = (v: number) => v * 1000,
  deg = (v: number) => (v * 180) / Math.PI;
const round = (v: number) => Math.round(v * 10000) / 10000;
// A vertex gap alone can miss crossing triangles. Bound separation
// conservatively using the axis-aligned bounds of each hand triangle.
// A positive distance rules out intersection at this sample.
function surface(mesh: SkinnedMesh, vertices: { i: number; p: V }[]) {
  const points = new Map(vertices.map((v) => [v.i, v.p]));
  const index = mesh.geometry.index!.array;
  const boxes = [];
  for (let j = 0; j < index.length; j += 3) {
    const a = points.get(index[j]),
      b = points.get(index[j + 1]),
      c = points.get(index[j + 2]);
    if (a && b && c) boxes.push({ a, b, c, min: new V(), max: new V() });
  }
  return boxes;
}
type Bounds = ReturnType<typeof surface>;
function lowerBound(left: Bounds, right: Bounds, limit: number) {
  for (const group of [left, right]) {
    for (const { min, max, a, b, c } of group) {
      min.copy(a).min(b).min(c);
      max.copy(a).max(b).max(c);
    }
    group.sort((a, b) => a.min.x - b.min.x);
  }
  let start = 0;
  for (const a of left) {
    while (start < right.length && right[start].max.x < a.min.x - limit) start++;
    for (let j = start; j < right.length && right[j].min.x < a.max.x + limit; j++) {
      const b = right[j];
      const y = Math.max(0, a.min.y - b.max.y, b.min.y - a.max.y);
      if (y >= limit) continue;
      const z = Math.max(0, a.min.z - b.max.z, b.min.z - a.max.z);
      if (z >= limit) continue;
      const x = Math.max(0, a.min.x - b.max.x, b.min.x - a.max.x);
      limit = Math.min(limit, Math.sqrt(x * x + y * y + z * z));
    }
  }
  return limit;
}
const reports = [];
for (const file of readdirSync(dir).filter((s) => s.endsWith('.glb') && s.includes(filter))) {
  const {
    scene,
    animations: [clip],
  } = await loadGlbAsset(new Uint8Array(readFileSync(resolve(dir, file))).buffer);
  const spec: ExchangeTake = JSON.parse(readFileSync(resolve(dir, clip.name + '.exchange.json'), 'utf8'));
  const mix = new AnimationMixer(scene),
    action = mix.clipAction(clip);
  action.setLoop(LoopOnce, 1);
  action.clampWhenFinished = true;
  action.play();
  action.paused = true;
  const at = (name: string) => spec.events.find((e) => e.name === name)?.time ?? Infinity;
  const passing = spec.passing;
  const accepted = spec.timing === 'accept' || spec.timing === 'late';
  const transfer = at('transfer'),
    contact = at('contact'),
    place = at('place');
  const expectedOrder = passing
    ? accepted
      ? 'giver,receiver'
      : 'giver'
    : accepted
      ? 'table,giver,receiver,table'
      : 'table,giver,table';
  const cup = scene.getObjectByName('DrinkingCup')!;
  const metrics: Record<string, { value: number; time: number; zone?: string }> = {};
  let time = 0;
  function record(key: string, n: number, zone?: string, low = false) {
    if (!metrics[key] || (low ? n < metrics[key].value : n > metrics[key].value))
      metrics[key] = { value: n, time: round(time), zone };
  }
  const actors = sides.map((role, k) => {
    const mesh = scene.getObjectByName(role + '_bodyskin') as SkinnedMesh;
    const sk = mesh.skeleton,
      face = scene.getObjectByName(role + '_face') as SkinnedMesh;
    const bone = (s: string) => sk.getBoneByName(role + '_' + s)!;
    const wrist = bone('hand_r'),
      elbow = bone('lowerarm_r'),
      middle = bone('middle_01_r');
    const joints = [
      'upperarm_r',
      'lowerarm_r',
      'hand_r',
      'clavicle_r',
      'index_01_r',
      'thumb_01_r',
      'head',
      'upperarm_l',
      'lowerarm_l',
      'hand_l',
      ...(passing ? ['foot_l', 'foot_r', 'calf_r', 'calf_l', 'thigh_r', 'thigh_l'] : []),
    ].map((n) => ({ b: bone(n), q: new Q() }));
    const pts = [...new Set(mesh.geometry.index!.array)].flatMap((i) => {
      const n = sk.bones[mesh.geometry.attributes.skinIndex.getX(i)].name.slice(role.length + 1);
      const hand = /^(hand|thumb|pinky|index|middle|ring|palm)(_[0-9]+)?_r$/.test(n);
      return /^(lowerarm|upperarm|hand|thumb|index|middle|ring|pinky|palm|h_elbow|h_forearm|h_bicep)/.test(n)
        ? [{ i, n, hand, p: new V() }]
        : [];
    });
    const fingers = pts.filter((p) => p.hand);
    return {
      mesh,
      face,
      joints,
      wrist,
      elbow,
      middle,
      pts,
      fingers,
      walk: passing ? walkProbe(mesh, role, passing.walkers[k]) : undefined,
      boxes: surface(mesh, fingers),
      anchor: undefined as V | undefined,
      handQ: undefined as Q | undefined,
    };
  });
  const p = new V(),
    q = new Q(),
    v = new V(),
    inv = new Q(),
    s = new V();
  const before = new V(),
    velocity = new V(),
    lastV = new V();
  const owners = spec.frames.flatMap((f, i) => (spec.frames[i - 1]?.owner === f.owner ? [] : [f.owner]));
  let cups = 0;
  scene.traverse((o) => {
    if (o.name.startsWith('DrinkingCup')) cups++;
  });
  let closest = 0.05,
    bound = 0.05;
  for (let tick = 0; tick <= Math.round(spec.duration * hz); tick++) {
    time = tick / hz;
    action.time = Math.min(clip.duration, time);
    mix.update(0);
    scene.updateMatrixWorld(true);
    cup.getWorldPosition(p);
    cup.getWorldQuaternion(q).normalize();
    inv.copy(q).invert();
    const frame = spec.frames[Math.min(spec.frames.length - 1, Math.floor(time * spec.fps + 1e-6))];
    const overlap = time >= contact && time <= transfer;
    if (passing) {
      const giver = actors[0].walk!,
        receiver = actors[1].walk!;
      giver.sample(time, record);
      receiver.sample(time, record);
      const dx = receiver.x() - giver.x();
      if (time > at('step out') && Math.abs(dx) < 0.7) {
        const left = giver.innerEdge(),
          right = receiver.innerEdge();
        record('laneClearanceMm', mm(-left - right), undefined, true);
        record(
          'passCupClearanceMm',
          mm((frame.owner === 'giver' ? -p.z - right : p.z - left) - layout.lipRadius),
          undefined,
          true,
        );
      }
      if (time >= at('offer') && time <= Math.min(transfer, at('withdrawn')))
        record('offerExcursionMm', mm(p.distanceTo(v.fromArray(passing.meeting))));
      if (tick === Math.round(spec.duration * hz)) record('exitSeparationM', -dx);
    }
    if (tick > 0) {
      velocity.copy(p).sub(before).multiplyScalar(hz);
      record('cupSpeedMps', velocity.length());
      if (tick > 1) record('cupAccelerationMps2', velocity.distanceTo(lastV) * hz);
      if (Math.abs(time - transfer) < 1 / hz + 0.0001) {
        record('switchStepMm', mm(p.distanceTo(before)));
        record('switchDeltaVelocityMps', velocity.distanceTo(lastV));
      }
      lastV.copy(velocity);
    }
    before.copy(p);
    if (frame.owner === 'table')
      record('tableDriftMm', mm(p.distanceTo(time >= place && accepted ? finish : home)));
    for (const [k, a] of actors.entries()) {
      const role = sides[k];
      const held = frame.owner === role || overlap;
      for (const { b, q } of a.joints) {
        const rot = b.quaternion.clone().normalize();
        if (tick) record('jointStepDeg', deg(rot.angleTo(q)), b.name);
        q.copy(rot);
      }
      const w = a.wrist.getWorldPosition(new V());
      const bend = w.clone().sub(a.elbow.getWorldPosition(s)).angleTo(a.middle.getWorldPosition(v).sub(w));
      record(role + 'WristDeg', deg(bend));
      if (held) {
        const mount = w.sub(p).applyQuaternion(inv);
        const rot = a.wrist.getWorldQuaternion(new Q()).premultiply(inv).normalize();
        a.anchor ??= mount.clone();
        a.handQ ??= rot.clone();
        record(role + 'GripDriftMm', mm(mount.distanceTo(a.anchor)));
        record(role + 'GripDriftDeg', deg(rot.angleTo(a.handQ)));
      }
      let thumb = Infinity,
        finger = Infinity,
        palm = Infinity;
      for (const pt of a.pts) {
        const { i, n, p: point, hand } = pt;
        a.mesh.getVertexPosition(i, point).applyMatrix4(a.mesh.matrixWorld);
        if (!passing) record(role + 'TableMm', mm(tabletopGap(point, layout.table)), n, true);
        if (!hand) continue;
        v.copy(point).sub(p).applyQuaternion(inv);
        const gap = Math.max(Math.hypot(v.x, v.z) - layout.cupRadius, Math.abs(v.y) - layout.cupHeight / 2);
        record(role + 'CupMm', mm(gap), n, true);
        if (n.startsWith('thumb')) thumb = Math.min(thumb, gap);
        else if (n === 'hand_r') palm = Math.min(palm, gap);
        else finger = Math.min(finger, gap);
      }
      if (held) {
        record(role + 'MaxContactGapMm', mm(Math.max(thumb, finger, palm)));
        if (overlap) record('sharedContactGapMm', mm(Math.max(thumb, finger, palm)), role);
      }
      if (!passing && k === 1 && time >= transfer + 1.92 && time <= transfer + 3.02) {
        a.face
          .getVertexPosition(spec.actors[k].lip, v)
          .applyMatrix4(a.face.matrixWorld)
          .sub(p)
          .applyQuaternion(inv);
        record('lipRimGapMm', mm(Math.hypot(Math.hypot(v.x, v.z) - layout.lipRadius, v.y - layout.cupHeight / 2)));
      }
    }
    // Sweep in X, then check the 3D nearest skin vertex pair. Limit to
    // 50 mm so a declined reach needs no quadratic all-pairs search.
    const [left, right] = actors.map((a) => a.fingers.sort((a, b) => a.p.x - b.p.x));
    if (left[left.length - 1].p.x + bound > right[0].p.x && right[right.length - 1].p.x + bound > left[0].p.x) {
      const distance = lowerBound(actors[0].boxes, actors[1].boxes, bound);
      if (distance < bound) {
        bound = distance;
        record('handSurfaceLowerBoundMm', mm(bound), undefined, true);
      }
    }
    let start = 0;
    for (const a of left) {
      while (start < right.length && right[start].p.x < a.p.x - closest) start++;
      for (let j = start; j < right.length && right[j].p.x < a.p.x + closest; j++) {
        const b = right[j],
          d = a.p.distanceToSquared(b.p);
        if (d < closest * closest) {
          closest = Math.sqrt(d);
          record('handVertexGapMm', mm(closest), a.n + ' / ' + b.n, true);
        }
      }
    }
  }
  const overlapSec = accepted ? transfer - contact : 0;
  const order =
    owners.join() === expectedOrder &&
    spec.frames.every(({ owner, phase }, i) => {
      const t = i / spec.fps;
      const expected = !passing && (t < at('grasp') || t >= place) ? 'table' : t < transfer ? 'giver' : 'receiver';
      return owner === expected && (phase === 'shared') === (t >= contact && t < transfer);
    });
  // Study tolerances are in millimetres. Keep event/ownership checks
  // separate from the spatial checks against the reloaded mesh.
  const peak = (key: string) => metrics[key]?.value;
  const checks = {
    oneCup: cups === 1,
    order,
    timing: accepted
      ? overlapSec >= clock.wait && transfer < (passing?.deadline ?? clock.deadline)
      : isFinite(at('withdrawn')) && !isFinite(transfer),
    ...(passing
      ? {
          handClearance: peak('clothingIntersection') === 0,
          movement: peak('jointStepDeg') * hz < 720 && peak('cupAccelerationMps2') < 12,
          stance: !metrics.missingPlant && peak('stopDriftMm') < 1 && peak('plantDriftMm') < 2,
          floor: peak('floorMm') > -3 && peak('plantedHeightMm') < 4 && peak('bothFeetOffGroundMm') < 5,
          walkBy: peak('exitSeparationM') > 1.5 && peak('laneClearanceMm') > 0 && peak('passCupClearanceMm') > 0,
          wait: peak('offerExcursionMm') < 15,
          withdrawal: accepted || peak('receiverCupMm') > 4,
        }
      : { table: peak('tableDriftMm') < 0.1, sip: !accepted || peak('lipRimGapMm') < 2 }),
    clearance:
      actors.every((a) => a.boxes.length > 0) &&
      bound > 0 &&
      sides.every((r) => (passing || peak(r + 'TableMm') >= 0) && peak(r + 'CupMm') >= -1),
    grip: sides.every(
      (r) => (!accepted && r === 'receiver') || (peak(r + 'GripDriftMm') < 1 && peak(r + 'MaxContactGapMm') < 4),
    ),
    exchange: !accepted || (peak('sharedContactGapMm') < 4 && peak('switchDeltaVelocityMps') < 0.01),
  };
  for (const m of Object.values(metrics)) m.value = round(m.value);
  reports.push({
    name: clip.name,
    hz,
    cups,
    owners,
    overlapSec: round(overlapSec),
    ok: Object.values(checks).every(Boolean),
    checks,
    metrics,
  });
}
console.log(JSON.stringify(reports, null, 2));
