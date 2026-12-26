import { strict as assert } from 'node:assert';
import { AnimationMixer, Box3, Ray, Vector3, type Mesh, type SkinnedMesh } from 'three';
import type { GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { vector } from '../gnm-anatomy/geometry';
import type { Body } from './character';
import { marginHeight } from './eyes';
import { gaps } from './check-eyes';
import type { Mesh as Shape } from './model';
import type { Animator } from './motion';
import { atTime, poses, jaw, speech } from './sequences';
import { playback, sampleTake, type Take } from './lip-sync';

export const motionCases = new Set(['blank', 'Open', 'Deep set', 'Broad', 'Full', 'recessed', 'prominent']);

// Closing the margins alone can leave a small patch of cornea visible
// through a thin lid. Cast toward the front camera from the globe itself.
function checkCoverage(id: string, head: Shape, eye: Shape, p: Float32Array, center: Vector3) {
  const rays: Ray[] = [];
  for (let i = eye.offset; i < eye.offset + eye.count; i++) {
    const origin = vector(p, i);
    if (origin.z >= center.z) rays.push(new Ray(origin, new Vector3(0, 0, 1)));
  }
  const { min, max } = new Box3().setFromPoints(rays.map((r) => r.origin));
  const a = new Vector3(),
    b = new Vector3(),
    c = new Vector3(),
    hit = new Vector3();
  const index = (k: number) => 3 * (head.offset + head.map[head.triangles[k]]);
  for (let k = 0; k < head.triangles.length && rays.length; k += 3) {
    a.fromArray(p, index(k));
    b.fromArray(p, index(k + 1));
    c.fromArray(p, index(k + 2));
    const lo = Math.min(a.x, b.x, c.x),
      hi = Math.max(a.x, b.x, c.x);
    if (
      lo > max.x ||
      hi < min.x ||
      Math.min(a.y, b.y, c.y) > max.y ||
      Math.max(a.y, b.y, c.y) < min.y ||
      Math.max(a.z, b.z, c.z) < min.z
    )
      continue;
    for (let j = rays.length - 1; j >= 0; j--) {
      const r = rays[j];
      if (r.origin.x >= lo && r.origin.x <= hi && r.intersectTriangle(c, b, a, true, hit)) rays.splice(j, 1);
    }
  }
  assert.equal(rays.length, 0, id + ' exposed globe behind a closed lid');
}

export function checkMotion(id: string, meshes: Shape[], rest: Float32Array, animate: Animator) {
  const head = meshes[0],
    a = head.anatomy!,
    untouched = rest.slice();
  const smile = animate(rest, poses.Smile).points,
    scowl = animate(rest, poses.Scowl).points;
  for (const i of a.corners) {
    assert.ok(smile[3 * i + 1] > rest[3 * i + 1] + 4, id + ' smile did not lift corners');
    assert.ok(scowl[3 * i + 1] < rest[3 * i + 1] - 1, id + ' scowl did not depress corners');
  }
  const half = animate(rest, { ...poses.Blink, blink: 0.5 }).points;
  const blink = animate(rest, poses.Blink).points;
  const closed = animate(rest, { ...poses.SmileBlink, x: 1, y: 1 }).points;
  const down = animate(rest, poses.Down).points;
  const up = animate(rest, poses.Up).points;
  const right = animate(rest, poses.Right).points;
  const left = animate(rest, poses.Left).points;
  for (const e of a.eyes) {
    const eye = meshes[e.mesh],
      pivot = 3 * e.joint;
    const opening = (p: Float32Array) => marginHeight(p, e.upper, p[pivot]) - marginHeight(p, e.lower, p[pivot]);
    assert.ok(opening(half) > 0 && opening(half) < opening(rest), id + ' half blink');
    assert.ok(opening(up) > opening(down), id + ' vertical lid follow');
    assert.ok(opening(smile) < opening(rest) && opening(scowl) < opening(rest), id + ' missing eye response');
    for (const p of [blink, closed]) {
      if (id.endsWith('recessed') || id.endsWith('prominent')) checkCoverage(id, head, eye, p, vector(p, e.joint));
      // Check all of both edge chains, including depth, with no dependence
      // on the order stored in the source landmark file.
      for (const j of e.upper)
        assert.ok(
          e.lower.some((k) => vector(p, j).distanceToSquared(vector(p, k)) < 1e-7),
          id + ' open lid at ' + j,
        );
    }
    if (id.endsWith('prominent')) {
      for (const p of [half, closed]) assert.ok(Math.min(...gaps(e, eye, p)) > 0.1, id + ' lid inside cornea');
    }
    // Compare direction about the moving pivot. Millimetres of tip travel
    // vary with the identity and the independently editable globe radius.
    const direction = (p: Float32Array) => vector(p, eye.offset).sub(vector(p, e.joint)).normalize();
    const l = direction(left),
      r = direction(right),
      u = direction(up),
      d = direction(down);
    assert.ok(r.x > l.x && Math.abs(r.angleTo(l) - 0.712) < 0.03, id + ' horizontal gaze');
    assert.ok(u.y > d.y && Math.abs(u.angleTo(d) - 0.51) < 0.03, id + ' vertical gaze');
    for (const p of [up, down, left, right, closed]) {
      const center = vector(p, e.joint),
        base = vector(rest, e.joint);
      for (let i = eye.offset; i < eye.offset + eye.count; i++) {
        const drift = Math.abs(vector(p, i).distanceTo(center) - vector(rest, i).distanceTo(base));
        if (drift > 0.0001) assert.fail(id + ' stretched globe');
      }
    }
  }
  for (const p of [smile, scowl, closed]) {
    assert.ok(p.every(Number.isFinite), id + ' non-finite pose');
    for (const i of a.seam) {
      const j = head.offset + i;
      assert.ok(vector(p, j).distanceTo(vector(rest, j)) < 0.0001, id + ' moved neck');
    }
    assert.deepEqual(
      p.subarray(3 * meshes[1].offset, 3 * meshes[2].offset),
      rest.subarray(3 * meshes[1].offset, 3 * meshes[2].offset),
    );
  }
  assert.deepEqual(rest, untouched, id + ' rest changed');
}

export function checkClips(
  gltf: GLTF,
  meshes: Shape[],
  rest: Float32Array,
  animate: Animator,
  body: Body,
  take?: Take,
) {
  const { scene, animations } = gltf;
  assert.deepEqual(
    animations.map((a) => a.name),
    ['Face study', 'Blink', 'Gaze', 'Smile', 'Scowl', 'Jaw', 'Speech', ...(take ? ['AutoSpeech'] : [])],
  );
  const skin = scene.getObjectByName('Character') as SkinnedMesh;
  const mixer = new AnimationMixer(scene);
  const a = meshes[0].anatomy!;
  const eyes = a.eyes.flatMap((e) => [...e.upper, ...e.lower]);
  const markers = [...eyes, ...a.seal, ...a.corners, a.bridge];
  const ids = markers.map((i) => body.frame.pack.uvMap.indexOf(i - meshes[0].offset));
  const q = new Vector3();
  const dental = meshes[1],
    mouth = scene.getObjectByName(dental.name) as Mesh;
  let peakKey = 0,
    peakMid = 0;
  const midpoints = [jaw, speech].flatMap((keys, i) =>
    keys.slice(1).map(([t], k) => {
      const mid = (keys[k][0] + t) / 2;
      return [i + 5, mid, atTime(mid, keys), 0.001] as const;
    }),
  );
  for (const [index, t, pose, tolerance = 1e-5] of [
    ...[0.465, 0.54, 1.5, 2.2, 3.1, 3.6, 5.2, 5.72, 8.5, 9.9].map((t) => [0, t, atTime(t)] as const),
    [1, 0.15, poses.Blink],
    [2, 0.5, poses.Left],
    [3, 1, poses.Smile],
    [4, 1, poses.Scowl],
    ...jaw.map(([t, k]) => [5, t, poses[k]] as const),
    ...speech.map(([t, k]) => [6, t, poses[k]] as const),
    ...midpoints,
  ] as const) {
    const action = mixer.clipAction(animations[index]).play();
    mixer.setTime(t);
    scene.updateMatrixWorld(true);
    const { points } = animate(rest, pose);
    const compare = (d: number, part: string, i: number) => {
      if (tolerance === 1e-5) peakKey = Math.max(peakKey, d);
      else peakMid = Math.max(peakMid, d);
      if (d > tolerance) assert.fail(part + ' mismatch at ' + t + ' vertex ' + i + ' drift ' + d);
    };
    for (const [j, i] of dental.map.entries()) {
      const expected = vector(points, dental.offset + i).applyMatrix4(body.world);
      const drift = mouth.getVertexPosition(j, q).applyMatrix4(mouth.matrixWorld).distanceTo(expected);
      compare(drift, 'oral surface', i);
    }
    for (const [k, i] of markers.entries()) {
      const expected = vector(points, i).applyMatrix4(body.world);
      const error = skin.getVertexPosition(ids[k], q).distanceTo(expected);
      compare(error, 'facial morph', i);
    }
    for (const e of a.eyes) {
      const mesh = meshes[e.mesh],
        obj = scene.getObjectByName(mesh.name) as Mesh;
      for (const [j, v] of mesh.map.entries()) {
        q.fromBufferAttribute(obj.geometry.getAttribute('position'), j).applyMatrix4(obj.matrixWorld);
        compare(q.distanceTo(vector(points, mesh.offset + v).applyMatrix4(body.world)), 'eye track', v);
      }
    }
    action.stop();
  }
  if (take) {
    const clip = animations[7],
      live = playback(animate);
    assert.ok(Math.abs(clip.duration - take.duration) < 0.0001);
    const action = mixer.clipAction(clip).play();
    let drift = 0;
    for (let t = 0.01; t < take.duration; t += 0.07) {
      mixer.setTime(t);
      scene.updateMatrixWorld(true);
      const p = live(rest, sampleTake(take, t));
      for (const [k, i] of markers.entries()) {
        if (k < eyes.length) continue; // eye rotation has its own samples above
        drift = Math.max(drift, skin.getVertexPosition(ids[k], q).distanceTo(vector(p, i).applyMatrix4(body.world)));
      }
      for (let j = 0; j < dental.map.length; j += 23) {
        const expected = vector(p, dental.offset + dental.map[j]).applyMatrix4(body.world);
        drift = Math.max(drift, mouth.getVertexPosition(j, q).applyMatrix4(mouth.matrixWorld).distanceTo(expected));
      }
    }
    assert.ok(drift < 0.0001, 'AutoSpeech mouth disagreement in metres ' + drift);
    console.log('AutoSpeech peak mouth difference (mm)', (drift * 1000).toFixed(4));
    action.stop();
  }
  mixer.uncacheRoot(scene);
  console.log(
    body.build.key,
    'peak key / transition midpoint (mm)',
    (peakKey * 1000).toFixed(4),
    (peakMid * 1000).toFixed(4),
  );
}

export const speechCases = new Set(['blank', 'Broad', 'coupled', 'fullMouth', 'thinMouth']);
export function checkSpeech(id: string, meshes: Shape[], rest: Float32Array, animate: Animator) {
  const head = meshes[0],
    { incisors, lowerTeeth, tongue, corners, seal, seam } = head.anatomy!;
  const hi = seal.slice(0, seal.length / 2),
    lo = seal.slice(seal.length / 2);
  const gap = (p: Float32Array) => marginHeight(p, hi, 0) - marginHeight(p, lo, 0);
  const width = (p: Float32Array) => p[3 * corners[0]] - p[3 * corners[1]];
  const run = (k: keyof typeof poses) => animate(rest, poses[k]).points;
  const open = run('JawOpen'),
    half = run('JawHalf'),
    closed = run('MBP'),
    bite = run('FV'),
    reach = run('TH');
  assert.ok(incisors.length && lowerTeeth.length && tongue.length);
  const tooth = lowerTeeth[0] * 3;
  assert.ok(gap(open) > gap(half) + 7 && gap(half) > gap(rest) + 7, id + ' jaw travel');
  assert.ok(open[tooth + 1] < rest[tooth + 1] - 18 && open[tooth + 2] < rest[tooth + 2] - 3, id + ' lower arch');
  assert.ok(run('JawLeft')[tooth] > run('JawRight')[tooth] + 6, id + ' lateral jaw');
  assert.ok(run('JawForward')[tooth + 2] > run('JawBack')[tooth + 2] + 5, id + ' protrusion');
  for (const p of [open, half, closed, bite, reach]) {
    assert.ok(p.every(Number.isFinite), id + ' non-finite mouth');
    for (const i of incisors)
      assert.ok(vector(p, i).distanceTo(vector(rest, i)) < 0.0001, id + ' moving upper teeth');
    const start = lowerTeeth[0],
      pivot = vector(p, start),
      base = vector(rest, start);
    for (const i of lowerTeeth) {
      const stretch = Math.abs(vector(p, i).distanceTo(pivot) - vector(rest, i).distanceTo(base));
      if (stretch > 0.0001) assert.fail(id + ' stretched lower arch ' + stretch);
    }
    for (const i of seam) {
      const j = head.offset + i;
      assert.ok(vector(p, j).distanceTo(vector(rest, j)) < 0.0001, id + ' moving neck seam');
    }
  }
  for (const i of hi)
    assert.ok(
      lo.some((j) => vector(closed, i).distanceToSquared(vector(closed, j)) < 1e-7),
      id + ' M/B/P air gap',
    );
  const edge = incisors.reduce((n, i) => n + bite[3 * i + 1], 0) / incisors.length;
  assert.ok(Math.abs(marginHeight(bite, lo, 0) - edge) < 0.4, id + ' lower lip missed F/V contact');
  const tip = (p: Float32Array) => Math.max(...tongue.map((i) => p[i * 3 + 2]));
  assert.ok(tip(reach) > tip(run('L')) + 2, id + ' tongue did not advance');
  assert.ok(width(run('EE')) > width(run('OO')) + 8, id + ' speech contrast');
}
