import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { AnimationMixer, LoopOnce, Vector3 as V, Quaternion as Q, type SkinnedMesh } from 'three';
import { loadGlbAsset } from '../../src/pack-loader.ts';
import { sides, layout } from './exchange.ts';
import { handSurface } from './hand-surface.ts';
import type { RunLog } from './live-record.ts';

const [dir, filter = '', rate = '120'] = process.argv.slice(2);
const hz = Number(rate),
  round = (v: number) => Math.round(v * 1e4) / 1e4;
const reports = [];
for (const file of readdirSync(dir).filter((f) => f.endsWith('.live.json') && f.includes(filter))) {
  const name = file.slice(0, -10);
  const log: RunLog = JSON.parse(readFileSync(resolve(dir, file), 'utf8'));
  const {
    scene,
    animations: [clip],
  } = await loadGlbAsset(new Uint8Array(readFileSync(resolve(dir, name + '.glb'))).buffer);
  const mixer = new AnimationMixer(scene),
    action = mixer.clipAction(clip).setLoop(LoopOnce, 1);
  action.clampWhenFinished = true;
  action.play();
  action.paused = true;
  const cup = scene.getObjectByName('DrinkingCup')!;
  const time = (s: string) => log.events.find((e) => e.name === s)?.time ?? Infinity;
  const shared = time('shared'),
    transfer = time('transferred'),
    leave = time('leave'),
    arrived = time('both planted');
  let t = 0,
    edit = 0,
    contacts = 0;
  const metrics: Record<string, { value: number; at: number; part: string }> = {};
  function measure(key: string, value: number, part = '', min = false) {
    if (!metrics[key] || (min ? metrics[key].value > value : metrics[key].value < value))
      metrics[key] = { value, at: round(t), part };
  }
  const people = sides.map((role) => {
    const mesh = scene.getObjectByName(role + '_bodyskin') as SkinnedMesh;
    const bone = (n: string) => mesh.skeleton.getBoneByName(role + '_' + n)!;
    const skin = [...new Set(mesh.geometry.index!.array)].map((i) => {
      const n = mesh.skeleton.bones[mesh.geometry.attributes.skinIndex.getX(i)].name.slice(role.length + 1);
      return { i, n, p: new V(), lock: new V() };
    });
    const feet = ['l', 'r'].map((side) => {
      const points = skin.filter(({ n }) => n === 'foot_' + side || n === 'ball_' + side);
      return { side, points, patch: [] as typeof points };
    });
    const active = skin.filter(({ n }) => /^(hand|index|thumb|middle|pinky|ring|palm)(_[0-9]+)?_r$/.test(n));
    const joints = [
      'foot_l',
      'foot_r',
      'thigh_l',
      'thigh_r',
      'calf_l',
      'calf_r',
      'hand_r',
      'hand_l',
      'lowerarm_r',
      'lowerarm_l',
      'head',
    ].map((n) => ({ b: bone(n), prev: new Q() }));
    const suit = handSurface(mesh, role + '_', (n) => /pelvis|spine|thigh|hip|belly|waist|chest/.test(n));
    return {
      skin,
      mesh,
      feet,
      active,
      joints,
      suit,
      pelvis: bone('pelvis'),
      wrist: bone('hand_r'),
      mount: undefined as V | undefined,
    };
  });
  const point = new V(),
    inverse = new Q(),
    v = new V(),
    prior = new V(),
    last = new V(),
    velocity = new V();
  for (let tick = 0; tick <= Math.round(clip.duration * hz); tick++) {
    t = tick / hz;
    action.time = Math.min(t, clip.duration);
    mixer.update(0);
    scene.updateMatrixWorld(true);
    const sample = log.samples[Math.min(log.samples.length - 1, Math.floor(t * log.fps + 1e-6))];
    const next = log.samples[Math.min(log.samples.length - 1, Math.ceil(t * log.fps - 1e-6))];
    while (log.changes[edit + 1]?.time <= t + 1e-6) edit++;
    cup.getWorldPosition(point);
    cup.getWorldQuaternion(inverse).normalize().invert();
    if (tick) {
      velocity.copy(point).sub(prior).multiplyScalar(hz);
      measure('cupSpeedMps', velocity.length());
      if (tick > 1) measure('cupAccelMps2', velocity.distanceTo(last) * hz);
      if (Math.abs(t - transfer) < 1 / hz + 0.00001) measure('switchStepMm', point.distanceTo(prior) * 1000);
      last.copy(velocity);
    }
    prior.copy(point);
    const positions = people.map((a) => a.pelvis.getWorldPosition(new V()));
    const room = Math.hypot(positions[0].x - positions[1].x, positions[0].z - positions[1].z);
    measure('pelvisSpacingMm', room * 1000, '', true);
    const overlap = t >= shared - 1e-6 && t <= transfer + 1e-6;
    if (overlap) contacts++;
    for (const [k, a] of people.entries()) {
      const role = sides[k],
        rig = a.mesh;
      if (Math.abs(t - arrived) < 0.4 / hz) {
        const stop = log.plans.at(-1)!.plan!.stops[k];
        measure('stopErrorMm', 1000 * Math.hypot(positions[k].x - stop.x, positions[k].z - stop.z), role);
      }
      const world = (v: { i: number; p: V }) => rig.getVertexPosition(v.i, v.p).applyMatrix4(rig.matrixWorld);
      for (const { b, prev } of a.joints) {
        const q = b.quaternion.clone().normalize();
        if (tick) measure('stepDeg', (180 / Math.PI) * q.angleTo(prev), b.name);
        prev.copy(q);
      }
      let ground = Infinity;
      for (const [j, f] of a.feet.entries()) {
        let low = Infinity;
        for (const p of f.points) low = Math.min(low, world(p).y);
        ground = Math.min(ground, low);
        measure('floorMm', low * 1000, role + '_' + f.side, true);
        // A sample between a support key and the first swing key
        // already contains release motion. Report the edge separately.
        const swing = j === sample.feet[k],
          nextSwing = j === next.feet[k];
        if (!swing && nextSwing)
          for (const { p, lock } of f.patch)
            measure('releaseMotionMm', 1000 * Math.hypot(p.x - lock.x, p.z - lock.z), role + '_' + f.side);
        if (swing || nextSwing) {
          f.patch = [];
          continue;
        }
        if (!f.patch.length) {
          f.patch = f.points.filter((v) => v.p.y <= low + 0.005);
          for (const p of f.patch) p.lock.copy(p.p);
        }
        measure('plantedHeightMm', Math.abs(low) * 1000, role + '_' + f.side);
        for (const { p, lock } of f.patch) {
          const d = 1000 * Math.hypot(p.x - lock.x, p.z - lock.z);
          measure('supportDriftMm', d, role + '_' + f.side);
          if (t >= arrived && t <= leave) measure('waitingDriftMm', d, role + '_' + f.side);
        }
      }
      measure('airMm', ground * 1000, role);
      if (sample.owner === role || overlap) {
        const offset = a.wrist.getWorldPosition(v).sub(point).applyQuaternion(inverse);
        a.mount ??= offset.clone();
        measure('gripDriftMm', offset.distanceTo(a.mount) * 1000, role);
        let finger = Infinity,
          thumb = Infinity,
          palm = Infinity;
        for (const vertex of a.active) {
          v.copy(world(vertex)).sub(point).applyQuaternion(inverse);
          const d = Math.max(Math.hypot(v.x, v.z) - layout.cupRadius, Math.abs(v.y) - layout.cupHeight * 0.5);
          if (vertex.n === 'hand_r') palm = Math.min(palm, d);
          else if (vertex.n.startsWith('thumb')) thumb = Math.min(thumb, d);
          else finger = Math.min(finger, d);
        }
        measure('gripGapMm', 1000 * Math.max(thumb, palm, finger), role);
      }
      // Evaluate the deformed dressed body when near any barrel.
      const obstacles = log.changes[edit].setup.obstacles.filter(
        (o) => Math.hypot(o.x - positions[k].x, o.z - positions[k].z) < o.radius + 1,
      );
      if (obstacles.length)
        for (const v of a.skin) {
          const p = world(v);
          for (const o of obstacles) {
            const gap = Math.max(Math.hypot(p.x - o.x, p.z - o.z) - o.radius, p.y - 2.4 * o.radius);
            if (gap < 0.6) measure('barrelGapMm', 1000 * gap, role + '_' + v.n, true);
          }
        }
      if (tick % Math.max(1, Math.round(hz / 30)) === 0) {
        a.suit.refresh();
        for (const side of [0, 1]) {
          const c = a.suit.crossing(side);
          measure('clothingCrossing', Number(c.palmHit || c.digitHit), role + side);
        }
      }
    }
  }
  const ownership = log.samples.every(
    (s, i) => s.owner === (i / log.fps < transfer - 1e-6 ? 'giver' : 'receiver'),
  );
  const peak = (key: string) => metrics[key]?.value;
  const checks = {
    complete:
      log.events.at(-1)?.name === 'end' &&
      isFinite(transfer) &&
      arrived < shared &&
      contacts > 0 &&
      transfer - shared >= 0.22,
    ownership,
    meeting: peak('stopErrorMm') < 1,
    grip: peak('gripDriftMm') < 1 && peak('gripGapMm') < 4 && peak('switchStepMm') < 1,
    plants:
      peak('floorMm') > -3 &&
      peak('airMm') < 4 &&
      peak('supportDriftMm') < 2 &&
      peak('releaseMotionMm') < 2 &&
      peak('waitingDriftMm') < 1,
    clearance: peak('pelvisSpacingMm') > 800 && (!metrics.barrelGapMm || peak('barrelGapMm') >= 0),
    clothing: peak('clothingCrossing') === 0,
  };
  for (const metric of Object.values(metrics)) metric.value = round(metric.value);
  reports.push({ name, hz, ok: Object.values(checks).every(Boolean), checks, events: log.events, metrics });
}
console.log(JSON.stringify(reports, null, 2));
