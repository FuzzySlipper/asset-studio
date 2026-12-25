import { strict as assert } from 'node:assert';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { SkinnedMesh, Vector3 } from 'three';
import { blank, channels, evaluate, examples, figure, type Recipe } from './model';
import { editable, joint, volume, vector } from './geometry';
import { loadFrame } from './library';
import { bodyKey } from './recipes';

const out = process.argv[2];
const ids: string[] = JSON.parse(readFileSync(join(out, 'frames.json'), 'utf8'));
if (ids.includes('Lean')) assert.deepEqual(ids, ['Lean', 'Broad', 'Long']);
else {
  const expected = [];
  for (const sex of ['m', 'f'])
    for (const h of ['srt', 'med', 'tal'])
      for (const b of ['unw', 'nrw', 'ovw']) expected.push([sex, h, b].join('_'));
  assert.deepEqual(ids.slice().sort(), expected.sort());
}
const entries: { key: string; frame: string; build: string; mesh: string; statureM: number }[] = JSON.parse(
  readFileSync(join(out, 'library/index.json'), 'utf8'),
).bodies;
const files = new Map(entries.map((e) => [e.key, e]));
assert.equal(entries.length, files.size);
assert.equal(files.size, ids.length * Object.keys(examples).length);
const loader = new GLTFLoader();
let shapes = 0,
  verified = 0;
for (const name of ids) {
  const frame = loadFrame(out, name),
    b = frame.pack;
  const x = b.basePositions,
    f = b.skinTri;
  assert.deepEqual(evaluate(frame, blank), x);
  const length = joint(b, 'upperarm_r').distanceTo(joint(b, 'lowerarm_r'));
  const base = volume(x, f);
  const pelvis = b.bones.findIndex((bone) => bone.name === 'pelvis');
  if (b.skinIdx12 && b.skinW12) {
    for (let i = 0; i < b.skinVerts; i++) {
      if (Math.abs(x[i * 3]) < frame.height * 0.23) continue;
      for (let j = 12 * i; j < 12 * (i + 1); j++)
        if (b.skinIdx12[j] === pelvis) assert.equal(b.skinW12[j], 0, name + ' distant vertex follows pelvis');
    }
  }
  const a = new Vector3(),
    u = new Vector3(),
    v = new Vector3(),
    normal = new Vector3();
  const face = (p: Float32Array, i: number, target: Vector3) => {
    a.fromArray(p, 3 * f[i]);
    return target.crossVectors(u.fromArray(p, 3 * f[i + 1]).sub(a), v.fromArray(p, 3 * f[i + 2]).sub(a));
  };
  const rest = new Float64Array(f.length);
  for (let i = 0; i < f.length; i += 3) face(x, i, normal).toArray(rest, i);
  const checks: Record<string, Recipe> = {
    ...examples,
    Peak: {
      ...blank,
      relief: 1,
      deltoid: 1.35,
      biceps: 1.35,
      triceps: 1.35,
      brachialis: 1.35,
      forearm: 1.35,
      cover: -0.2,
    },
    Fat: { ...blank, deltoid: 1.35, biceps: 1.35, triceps: 1.35, brachialis: 1.35, forearm: 1.35, cover: 1 },
  };
  for (const c of channels) checks[c] = { ...blank, [c]: 1 };
  for (const pattern of ['front', 'lower', 'flanks', 'even'] as const) {
    for (const litres of [2, 4]) {
      for (const support of [0, 1]) checks[pattern + litres + support] = { ...blank, litres, support, pattern };
      checks[pattern + litres + 'unsagged'] = { ...blank, litres, gravity: false, pattern };
    }
  }
  const original = new Vector3();
  const presets = new Map<string, Float32Array>();
  for (const [label, r] of Object.entries(checks)) {
    const p = evaluate(frame, r);
    assert.ok(p.every(Number.isFinite));
    let peak = 0;
    for (let i = 0; i < p.length; i++) {
      const dist = Math.abs(x[i] - p[i]);
      if (!editable(b.regions[Math.floor(i / 3)])) assert.equal(dist, 0);
      peak = Math.max(peak, dist);
    }
    if (label !== 'Original') assert.ok(peak > 0.0001, name + ' ' + label + ' has no effect');
    for (let i = 0; i < f.length; i += 3) {
      if (face(p, i, normal).dot(original.fromArray(rest, i)) <= 0)
        assert.fail(name + ' ' + label + ' reversed skin triangle ' + i / 3);
    }
    if (!channels.some((c) => r[c] !== 0)) {
      const litres = (1000 * (volume(p, f) - base)) / frame.scale ** 3;
      assert.ok(Math.abs(litres - r.litres) < 0.06, name + ' ' + label + ' volume drift: ' + litres);
    }
    shapes++;
    if (!Object.hasOwn(examples, label)) continue;
    for (const [other, points] of presets)
      assert.ok(
        p.some((value, i) => Math.abs(value - points[i]) > 0.001),
        name + ' duplicate presets ' + label + ' and ' + other,
      );
    presets.set(label, p);
    const item = files.get(bodyKey(name, label))!;
    assert.equal(item.frame, name);
    assert.equal(item.build, label);
    assert.ok(existsSync(join(out, 'cards', item.key + '.png')), item.key + ' preview missing');
    assert.equal(item.statureM, frame.height);
    const glb = readFileSync(join(out, 'library', item.mesh));
    const { scene } = await loader.parseAsync(Uint8Array.from(glb).buffer, '');
    const meshes: SkinnedMesh[] = [];
    scene.traverse((obj) => {
      if (obj instanceof SkinnedMesh) meshes.push(obj);
    });
    assert.equal(meshes.length, 1);
    const skin = meshes[0];
    assert.equal(skin.skeleton.bones.length, b.bones.length);
    assert.equal(skin.geometry.index?.count, f.length);
    assert.equal(skin.geometry.attributes.uv.count, b.renderVerts);
    assert.equal(skin.morphTargetInfluences?.length ?? 0, 0);
    const get = (n: string) => scene.getObjectByName(n)!.getWorldPosition(new Vector3());
    assert.ok(Math.abs(get('upperarm_r').distanceTo(get('lowerarm_r')) - length) < 1e-6);
    for (let i = 0; i < b.renderVerts; i++) {
      const error = skin.getVertexPosition(i, a).distanceTo(u.fromArray(p, 3 * b.uvMap[i]));
      assert.ok(error < 1e-5, item.mesh + ' vertex ' + i + ' mismatch');
    }
    skin.geometry.dispose();
    skin.skeleton.dispose();
    verified++;
  }
  // A direction swap can leave volumes looking plausible while inflating
  // the wrong side of the arm. Check the actual registered muscle fields.
  function travel(key: string) {
    const z = frame.fields[key].filter((_, i) => i % 3 === 2 && b.regions[Math.floor(i / 3)] === 4);
    return { front: Math.max(...z), back: -Math.min(...z) };
  }
  const bi = travel('biceps'),
    tri = travel('triceps');
  assert.ok(bi.front > bi.back && tri.back > tri.front, name + ' muscle registration');
  const fig = figure(frame, evaluate(frame, examples.Power));
  for (const pose of ['Rest', 'Curl', 'Raise', 'Twist', 'Step']) {
    if (b.dnaBehavior && pose !== 'Rest') {
      fig.pose(pose, false);
      const baseline = fig.mesh.skeleton.bones.map((bone) => bone.quaternion.clone());
      fig.pose(pose);
      const moved = fig.mesh.skeleton.bones.some(
        (bone, i) => b.bones[i].kind !== 'main' && baseline[i].angleTo(bone.quaternion) > 0.01,
      );
      assert.ok(moved, name + ' ' + pose + ' did not drive any corrective joints');
    }
    fig.pose(pose);
    const xyz = (n: string) => fig.mesh.getObjectByName(n)!.getWorldPosition(new Vector3());
    assert.ok(Math.abs(xyz('upperarm_r').distanceTo(xyz('lowerarm_r')) - length) < 1e-6);
    for (let i = 0; i < b.renderVerts; i++)
      assert.ok(Number.isFinite(fig.mesh.getVertexPosition(i, new Vector3()).lengthSq()));
  }
  fig.dispose();
  console.log(name, 'rest skin round-trip and pose checks passed');
}
console.log(shapes, 'shapes and', verified, 'GLBs verified on', ids.length, 'frames');
