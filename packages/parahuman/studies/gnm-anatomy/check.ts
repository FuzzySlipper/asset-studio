import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { SkinnedMesh, Vector3 } from 'three';
import {
  blank,
  channels,
  decode,
  embeddedSource,
  evaluate,
  examples,
  exportSkin,
  figure,
  type Recipe,
} from './model';
import { editable, joint, volume, vector } from './geometry';
import { loadSource } from './library';
import { bodyKey, keys, shaping, templates } from './recipes';
import { dimensionsOf } from './proportions';
import { belowCut, firstCrossing } from './check-contour';

const out = process.argv[2];
const ids: string[] = JSON.parse(readFileSync(join(out, 'frames.json'), 'utf8'));
// Exercise the actual portable document, including all assets a browser
// would otherwise need to resolve relative to the opened file.
const html = readFileSync(join(out, 'index.html'), 'utf8');
const embedded = new Map<string, string>();
for (const [, key, data] of html.matchAll(/<script type="application\/octet-stream" id="([^"]+)">([^<]+)<\/script>/g))
  embedded.set(key, data);
const read = (key: string) => {
  const value = embedded.get(key);
  assert.ok(value, key + ' missing from index.html');
  return value;
};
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
  const source = embeddedSource(name, read);
  const originalSource = loadSource(out, name);
  assert.deepEqual(source.fields, originalSource.fields);
  assert.equal(source.height, originalSource.height);
  for (const key of Object.keys(originalSource.pack) as (keyof typeof source.pack)[]) {
    const before = originalSource.pack[key],
      after = source.pack[key];
    const message = name + ' ' + key + ' packed incorrectly';
    // Geometry and weights stay binary. JSON rig metadata treats -0 and 0 as equal.
    if (ArrayBuffer.isView(before)) assert.deepEqual(after, before, message);
    else assert.equal(JSON.stringify(after), JSON.stringify(before), message);
  }
  const frame = decode(source, name),
    b = frame.pack;
  const x = b.basePositions,
    f = b.skinTri;
  assert.deepEqual(evaluate(frame, blank).points, x);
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
    ...templates,
    Combined: { ...templates.Titan, shoulderSpan: 1, upperMass: 1, hipSpan: 1, bust: 1, bustLift: 1, waistCinch: 1 },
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
  for (const c of keys(shaping))
    if (!['bustSupport', 'bustProjection', 'bustDrape'].includes(c)) checks[c] = { ...blank, [c]: 1 };
  for (const bustPattern of ['natural', 'lower', 'wide', 'close'] as const) {
    const full = { ...blank, bust: 1, bustPattern };
    checks[bustPattern + '-1L'] = { ...full, bust: 0.5, bustGravity: false };
    checks[bustPattern + '-2L'] = { ...full, bustGravity: false };
    checks[bustPattern + '-free'] = full;
    checks[bustPattern + '-held'] = { ...full, bustSupport: 1 };
    checks[bustPattern + '-lift'] = { ...full, bustSupport: 1, bustLift: 1 };
    const max = { ...full, bust: 2 };
    checks[bustPattern + '-3L'] = { ...full, bust: 1.5, bustDrape: 0.7, bustProjection: 0.6, bustSupport: 0.15 };
    checks[bustPattern + '-firm'] = { ...max, bustDrape: 0 };
    checks[bustPattern + '-soft'] = { ...max, bustDrape: 1 };
    checks[bustPattern + '-broad'] = { ...max, bustProjection: 0, bustDrape: 1 };
    checks[bustPattern + '-forward'] = { ...max, bustProjection: 1, bustDrape: 1 };
    checks[bustPattern + '-supported'] = { ...max, bustProjection: 1, bustSupport: 1, bustLift: 1 };
    checks[bustPattern + '-highRest'] = { ...max, bustGravity: false };
  }
  const chest = new Map<string, { drop: number; side: number; up: number; reach: number }>();
  // Hold all shape controls fixed and vary only the amount of tissue.
  for (let litres = 1; litres <= 4; litres++)
    checks['natural-hang' + litres] = { ...blank, bust: litres / 2, bustProjection: 0 };
  const { rise, hip } = frame.anchors;
  const cut = hip.y + 0.7 * rise;
  const below = belowCut(x, f, cut);
  let lowerShare = 0;
  const reference = dimensionsOf(frame.anchors, x);
  for (const pattern of ['front', 'lower', 'flanks', 'even'] as const) {
    for (const litres of [2, 4]) {
      for (const support of [0, 1]) checks[pattern + litres + support] = { ...blank, litres, support, pattern };
      checks[pattern + litres + 'unsagged'] = { ...blank, litres, gravity: false, pattern };
    }
  }
  const original = new Vector3();
  const inflated = new Vector3();
  const presets = new Map<string, Float32Array>();
  for (const [label, r] of Object.entries(checks)) {
    const surface = evaluate(frame, r);
    const { points: p, bones } = surface;
    const dimensions = dimensionsOf(frame.anchors, p);
    if (label === 'shoulderSpan') assert.ok(dimensions.shoulders > reference.shoulders + 0.1);
    if (label === 'bust' || label === 'hipSpan') {
      assert.ok(Math.abs(dimensions.waist - reference.waist) < 0.001);
      if (label === 'bust') {
        // A stocky frame's pre-existing sternum can project farther than
        // the original surface on either side of it. Measure the travel
        // of the affected material points and also check the total depth.
        let advance = 0;
        for (let i = 2; i < p.length; i += 3) advance = Math.max(advance, p[i] - x[i]);
        // Linear travel scales with stature, just as the target litres
        // scale with its cube. Check the 3 cm response at reference scale.
        assert.ok(
          advance > 0.03 * frame.scale && dimensions.chest > reference.chest,
          name + ' bust projection ' + advance,
        );
        assert.equal(dimensions.hips, reference.hips);
      } else {
        assert.ok(dimensions.hips > reference.hips + 0.06);
        assert.equal(dimensions.chest, reference.chest);
      }
    }
    if (label === 'waistCinch') assert.ok(dimensions.waist < reference.waist * 0.79);
    if (label.startsWith(r.bustPattern + '-')) {
      const litres = (1000 * (volume(p, f) - base)) / frame.scale ** 3;
      assert.ok(Math.abs(litres - 2 * r.bust) < 0.025, name + ' ' + label + ' added ' + litres + ' L');
      let drop = 0,
        up = 0,
        side = 0;
      for (let i = 0; i < x.length; i += 3) {
        drop = Math.max(drop, x[i + 1] - p[i + 1]);
        up = Math.max(up, p[i + 1] - x[i + 1]);
        side = Math.max(side, Math.abs(p[i]) - Math.abs(x[i]));
      }
      chest.set(label, { drop, side, up, reach: surface.forward });
      if (label.startsWith('natural-hang')) {
        const share = ((belowCut(p, f, cut) - below) * 1000) / (litres * frame.scale ** 3);
        assert.ok(
          share > lowerShare + 0.02,
          name + ' ' + label + ' lower volume share ' + share + ' after ' + lowerShare,
        );
        lowerShare = share;
        if (name.startsWith('f_') && r.bust === 2) {
          // The upper attachment should stay well behind the lower
          // fullness. An inflated upper chest also passes volume checks.
          let upper = 0;
          for (let i = 0; i < x.length; i += 3)
            if (x[i + 1] > hip.y + 0.925 * rise) upper = Math.max(upper, p[i + 2] - x[i + 2]);
          assert.ok(upper < surface.forward * 0.55, name + ' excess upper projection ' + upper);
        }
        assert.equal(firstCrossing(b, p, hip.y, rise), undefined, name + ' ' + label + ' skin crossing');
      }
    }
    if (label === 'Titan') {
      // Compare matched material points in two upper-arm sections. Even
      // the section just above the elbow must take part in the growth.
      const shoulder = joint(b, 'upperarm_r');
      const axis = joint(b, 'lowerarm_r').sub(shoulder);
      const length = axis.length();
      axis.normalize();
      const spread = shoulder.x - bones.find((bone) => bone.name === 'upperarm_r')!.world[12];
      const radialGain = (lo: number, hi: number) => {
        let sum = 0,
          count = 0;
        for (let i = 0; i < b.skinVerts; i++) {
          if (b.regions[i] !== 4) continue;
          const point = u.fromArray(x, i * 3);
          const radial = a.copy(point).sub(shoulder);
          const t = axis.dot(radial);
          if (t < lo * length || t > hi * length) continue;
          radial.addScaledVector(axis, -t).normalize();
          const change = v.fromArray(p, i * 3).sub(point);
          change.x += spread;
          sum += radial.dot(change);
          count++;
        }
        return sum / count;
      };
      const middle = radialGain(0.42, 0.62),
        elbow = radialGain(0.89, 0.99);
      assert.ok(
        elbow > 0.013 * frame.scale && elbow > middle * 0.45,
        name + ' pinched elbow ' + elbow + ' vs ' + middle,
      );
    }
    assert.ok(p.every(Number.isFinite));
    let peak = 0;
    for (let i = 0; i < p.length; i++) {
      const dist = Math.abs(x[i] - p[i]);
      const region = b.regions[Math.floor(i / 3)];
      if (!editable(region)) {
        // Hands and feet can translate as rigid units with the limb.
        const travel =
          region === 5 || region === 6
            ? r.shoulderSpan * frame.anchors.shoulderTravel
            : region === 9 || region === 10
              ? r.hipSpan * frame.anchors.hipTravel
              : 0;
        const expected = i % 3 === 0 ? Math.fround(x[i] + Math.sign(x[i]) * travel) : x[i];
        assert.equal(p[i], expected, name + ' ' + label + ' protected region ' + region);
      }
      peak = Math.max(peak, dist);
    }
    if (label !== 'Original') assert.ok(peak > 0.0001, name + ' ' + label + ' has no effect');
    const { slip } = surface;
    const bulk = slip ? p.slice() : p;
    if (slip) for (let i = 0; i < slip.length; i++) bulk[3 * i + 1] += slip[i];
    for (let i = 0; i < f.length; i += 3) {
      if (surface.reference === x) original.fromArray(rest, i);
      else face(surface.reference, i, original);
      if (face(bulk, i, inflated).dot(original) <= 0)
        assert.fail(name + ' ' + label + ' reversed skin triangle ' + i / 3);
      if (bulk === p) continue;
      // Only Y changes in the final slide, so the triangle's area
      // vector varies linearly. Test its minimum throughout the slide,
      // including a lower surface that rotates past the old tangent.
      const diff = face(p, i, normal).sub(inflated);
      if (!diff.lengthSq()) continue;
      const t = Math.max(0, Math.min(1, -inflated.dot(diff) / diff.lengthSq()));
      if (diff.multiplyScalar(t).add(inflated).lengthSq() <= 1e-6 * inflated.lengthSq())
        assert.fail(name + ' ' + label + ' collapsed in slide at triangle ' + i / 3);
    }
    if (![...channels, ...keys(shaping)].some((c) => r[c] !== blank[c])) {
      const litres = (1000 * (volume(p, f) - base)) / frame.scale ** 3;
      assert.ok(Math.abs(litres - r.litres) < 0.06, name + ' ' + label + ' volume drift: ' + litres);
    }
    shapes++;
    const template = Object.hasOwn(templates, label);
    if (!Object.hasOwn(examples, label) && !template) continue;
    for (const [other, points] of presets)
      assert.ok(
        p.some((value, i) => Math.abs(value - points[i]) > 0.001),
        name + ' duplicate presets ' + label + ' and ' + other,
      );
    presets.set(label, p);
    const item = template
      ? { frame: name, build: label, key: bodyKey(name, label), mesh: label + '.glb', statureM: frame.height }
      : files.get(bodyKey(name, label))!;
    assert.equal(item.frame, name);
    assert.equal(item.build, label);
    if (!template)
      assert.equal(read('card-' + item.key), readFileSync(join(out, 'cards', item.key + '.png'), 'base64'));
    assert.equal(item.statureM, frame.height);
    const glb = template
      ? Buffer.from(await exportSkin(frame, r, surface))
      : readFileSync(join(out, 'library', item.mesh));
    // The blue preview bands must never be painted, textured or modelled into a GLB.
    const doc = JSON.parse(glb.toString('utf8', 20, 20 + glb.readUInt32LE(12)));
    assert.equal(doc.meshes.length, 1);
    assert.equal(doc.meshes[0].primitives.length, 1);
    assert.equal(doc.materials.length, 1);
    assert.equal(doc.images?.length ?? 0, 0);
    assert.equal(doc.textures?.length ?? 0, 0);
    assert.deepEqual(Object.keys(doc.meshes[0].primitives[0].attributes).sort(), [
      'JOINTS_0',
      'NORMAL',
      'POSITION',
      'TEXCOORD_0',
      'WEIGHTS_0',
    ]);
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
    // Loader sanitization can change names (notably GNM helper names).
    // Skin indices must continue to address the same bind joints.
    for (const [i, bone] of bones.entries())
      assert.ok(
        skin.skeleton.bones[i].getWorldPosition(u).distanceTo(a.fromArray(bone.world, 12)) < 1e-5,
        item.mesh + ' ' + bone.name + ' bind mismatch',
      );
    assert.ok(Math.abs(get('upperarm_r').distanceTo(get('lowerarm_r')) - length) < 1e-6);
    for (let i = 0; i < b.renderVerts; i++) {
      const error = skin.getVertexPosition(i, a).distanceTo(u.fromArray(p, 3 * b.uvMap[i]));
      assert.ok(error < 1e-5, item.mesh + ' vertex ' + i + ' mismatch');
    }
    skin.geometry.dispose();
    skin.skeleton.dispose();
    verified++;
  }
  for (const pattern of ['natural', 'lower', 'wide', 'close']) {
    const firm = chest.get(pattern + '-firm')!,
      soft = chest.get(pattern + '-soft')!;
    assert.ok(soft.drop > firm.drop + 0.008 * frame.scale, name + ' ' + pattern + ' drape should increase drop');
    assert.ok(
      chest.get(pattern + '-forward')!.reach > chest.get(pattern + '-broad')!.reach + 0.006 * frame.scale,
      name + ' ' + pattern + ' projection should increase reach',
    );
    const free = chest.get(pattern + '-free')!,
      held = chest.get(pattern + '-held')!;
    assert.ok(free.drop > held.drop + 0.003 * frame.scale, name + ' ' + pattern + ' support failed to reduce drop');
    assert.ok(
      chest.get(pattern + '-lift')!.up > held.up + 0.008 * frame.scale,
      name + ' ' + pattern + ' lift ineffective',
    );
  }
  assert.ok(chest.get('wide-2L')!.side > chest.get('close-2L')!.side, name + ' bust distribution swapped');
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
  // Exercise the same live refit used when switching templates and
  // returning to neutral. A correct rest mesh alone can hide a stale rig.
  for (const r of [...Object.values(templates), examples.Power]) {
    const next = evaluate(frame, r);
    fig.update(next);
    fig.pose('Rest');
    for (const key of ['upperarm_r', 'hand_l', 'thigh_r', 'foot_l']) {
      const pos = fig.mesh.getObjectByName(key)!.getWorldPosition(new Vector3());
      assert.ok(
        pos.distanceTo(a.fromArray(next.bones.find((bone) => bone.name === key)!.world, 12)) < 1e-5,
        name + ' live refit ' + key,
      );
    }
    fig.pose('Step');
    for (let i = 0; i < b.renderVerts; i++) assert.ok(Number.isFinite(fig.mesh.getVertexPosition(i, a).lengthSq()));
  }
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
