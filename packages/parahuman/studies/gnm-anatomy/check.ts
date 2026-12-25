import { strict as assert } from 'node:assert';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { SkinnedMesh, Vector3 } from 'three';
import '../../test/node-file-reader';
import { blank, channels, decode, evaluate, examples, exportSkin, figure, type Recipe } from './model';
import { joint, volume, vector } from './geometry';
import type { Packet } from './bake';

const out = process.argv[2];
const all: Record<string, Packet> = JSON.parse(gunzipSync(readFileSync(join(out, 'study.gz'))).toString());
for (const [name, data] of Object.entries(all)) {
  const frame = decode(data),
    b = frame.pack;
  const x = b.basePositions,
    f = b.skinTri;
  assert.deepEqual(evaluate(frame, blank), x);
  const length = joint(b, 'upperarm_r').distanceTo(joint(b, 'lowerarm_r'));
  const base = volume(x, f);

  const face = (p: Float32Array, i: number) => {
    const a = vector(p, f[i]);
    return vector(p, f[i + 1])
      .sub(a)
      .cross(vector(p, f[i + 2]).sub(a));
  };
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
  for (const pattern of ['front', 'lower', 'flanks', 'even']) {
    for (const litres of [2, 4]) {
      for (const support of [0, 1]) checks[pattern + litres + support] = { ...blank, litres, support, pattern };
      checks[pattern + litres + 'unsagged'] = { ...blank, litres, gravity: false, pattern };
    }
  }
  for (const [label, r] of Object.entries(checks)) {
    const p = evaluate(frame, r);
    assert.ok(p.every(Number.isFinite));
    const litres = (volume(p, f) - base) * 1000;
    let flipped = 0,
      min = 1,
      peak = 0;
    for (let i = 0; i < f.length; i += 3) {
      const a = face(x, i),
        v = face(p, i);
      const ratio = v.dot(a) / a.lengthSq();
      min = Math.min(min, ratio);
      if (ratio <= 0) flipped++;
    }
    for (let i = 0; i < b.skinVerts; i++) {
      const diff = vector(p, i).distanceTo(vector(x, i));
      if (b.regions[i] !== 0 && b.regions[i] !== 3 && b.regions[i] !== 4) assert.equal(diff, 0);
      if (b.regions[i] === 4) peak = Math.max(peak, diff);
    }
    assert.equal(flipped, 0, name + ' ' + label + ' reversed a skin triangle');
    if (channels.some((c) => r[c] !== 0)) assert.ok(peak > 0);
    else assert.ok(Math.abs(litres - r.litres) < 0.06, name + ' ' + label + ' volume drift');
    console.log(
      name,
      label,
      litres.toFixed(3),
      'L',
      Math.round(peak * 1000),
      'mm arm',
      flipped,
      'flips',
      min.toFixed(2),
    );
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
  const sample = examples[name === 'Broad' || name === 'Stocky' ? 'Heavy' : 'Power'];
  const glb = await exportSkin(frame, sample);
  const file = join(out, name + '.glb');
  writeFileSync(file, new Uint8Array(glb));
  const { scene } = await new GLTFLoader().parseAsync(glb, '');
  const meshes: SkinnedMesh[] = [];
  scene.traverse((obj) => {
    if (obj instanceof SkinnedMesh) meshes.push(obj);
  });
  assert.equal(meshes.length, 1);
  const skin = meshes[0];
  assert.equal(skin.skeleton.bones.length, b.bones.length);
  assert.equal(skin.geometry.index?.count, b.skinTri.length);
  assert.equal(skin.geometry.attributes.uv.count, b.renderVerts);
  const get = (n: string) => scene.getObjectByName(n)!.getWorldPosition(new Vector3());
  assert.ok(Math.abs(get('upperarm_r').distanceTo(get('lowerarm_r')) - length) < 1e-6);
  const target = evaluate(frame, sample);
  for (let i = 0; i < b.renderVerts; i++)
    assert.ok(skin.getVertexPosition(i, new Vector3()).distanceTo(vector(target, b.uvMap[i])) < 1e-5);
  const fig = figure(frame, target);
  for (const pose of ['Rest', 'Curl', 'Raise', 'Twist']) {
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
