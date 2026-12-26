import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { duration, speech } from './sequences';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Mesh, Vector3 } from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import '../../test/node-file-reader';
import {
  blank,
  bones,
  controls,
  keys,
  pads,
  targets,
  skin,
  evaluate,
  looks,
  tissueMl,
  loadSettings,
  type Recipe,
} from './model';
import { checkFit, eyeCases } from './check-eyes';
import { decode, topology, type Catalog } from './pack';
import { exportFace } from './render';
import { checkCharacters } from './check-character';
import { checkSync, checkOnFaces } from './check-sync';
import { animation } from './motion';
import { checkMotion, motionCases, checkSpeech, speechCases } from './check-motion';

export async function check(out: string) {
  const html = readFileSync(join(out, 'index.html'), 'utf8');
  // Decode the actual embedded companion. Catch a missing recording or
  // a changed trim that would put the voice out of step with the clip.
  const audio = Buffer.from(html.match(/data:audio\/flac;base64,([^"]+)/)![1], 'base64');
  const pcm = execFileSync(
    'ffmpeg',
    ['-loglevel', 'error', '-i', 'pipe:0', '-f', 's16le', '-ar', '24000', '-ac', '1', 'pipe:1'],
    { input: audio },
  );
  const sample = (seconds: number) => Math.round(seconds * 24000);
  assert.equal(pcm.length, 2 * sample(duration(speech)));
  for (const [start, end] of [
    [0.3, 1.95],
    [2.35, 3.4],
    [4, 4.8],
  ]) {
    const segment = new Int16Array(pcm.buffer, pcm.byteOffset + 2 * sample(start), sample(end - start));
    assert.ok(
      segment.some((s) => Math.abs(s) > 1000),
      'silent speech at ' + start,
    );
  }
  const catalog: Catalog = JSON.parse(html.match(/id="catalog">([^<]+)/)![1]);
  const assets = new Map(
    [...html.matchAll(/id="face-([^"]+)">([^<]+)/g)].map((m) => [m[1], Buffer.from(m[2], 'base64')]),
  );
  const read = (key: string) => {
    const bytes = assets.get(key)!;
    assert.ok(bytes.equals(readFileSync(join(out, 'inputs', key + '.gz'))), key + ' embedded data mismatch');
    return bytes;
  };
  const meshes = topology(read('topology')),
    model = skin(meshes[0]);
  const characterAssets = new Map(
    [...html.matchAll(/id="asset-([^"]+)">([^<]+)/g)].map((m) => [m[1], Buffer.from(m[2], 'base64')]),
  );
  const animate = animation(meshes, read('motion'));
  const modelBytes = characterAssets.get('speech-v4.onnx');
  const river = Buffer.from(html.match(/id="river-data"[^>]*>([^<]+)/)![1], 'base64');
  const takes = modelBytes ? await checkSync(modelBytes, audio, river) : [];
  const checkAuto = takes[0] && checkOnFaces(animate, meshes[0], takes[0]);
  if (modelBytes) assert.ok(characterAssets.get('speech-ort.wasm')!.length > 0);
  await checkCharacters(catalog, meshes, read, (key) => characterAssets.get(key)!, animate, takes);
  const first = catalog.names[0],
    second = catalog.names[1];
  const v1 = {
    format: 'studio-face-study/1',
    first,
    second,
    recipe: {
      cheekWidth: 3,
      cheekHeight: 1.5,
      cheekDepth: 1.5,
      jawWidth: 3,
      chinDepth: 2,
      chinLength: 0,
      malar: 0,
      buccal: -3,
      jowl: 0,
      drape: 0.75,
    },
  };
  assert.deepEqual(loadSettings(JSON.stringify(v1), catalog.names)?.recipe, looks.Sculpted);
  for (const recipe of Object.values(looks)) {
    const saved = JSON.stringify({ format: 'studio-face-study/2', first, second, recipe });
    assert.deepEqual(loadSettings(saved, catalog.names), { first, second, recipe });
  }
  assert.equal(new Set(catalog.names).size, 29);
  assert.deepEqual(
    meshes.map((m) => m.count),
    [24049, 4246, 770, 770],
  );
  const cases: Record<string, Recipe> = { blank, ...looks, ...eyeCases };
  cases.fullMouth = {
    ...blank,
    mouthWidth: 5,
    upperLip: 30,
    lowerLip: 30,
    mouthHeight: -3,
    muzzle: -4,
    jawWidth: 5,
    chinDepth: -4,
  };
  cases.thinMouth = {
    ...blank,
    mouthWidth: -5,
    upperLip: -30,
    lowerLip: -30,
    mouthHeight: 3,
    muzzle: 4,
    jawWidth: -5,
    chinDepth: 4,
  };
  for (const k of keys(controls))
    for (const sign of [1, -1]) cases[k + sign] = { ...blank, [k]: sign * controls[k][1] };
  for (const key of keys(bones)) for (const amount of [-6, 6]) cases[key + amount] = { ...blank, [key]: amount };
  for (const key of keys(pads)) {
    cases[key + '-full'] = { ...blank, [key]: targets[key], drape: 0 };
    cases[key + '-settled'] = { ...blank, [key]: targets[key], drape: 1 };
    cases[key + '-thin'] = { ...blank, [key]: -Math.round(targets[key] / 2) };
  }
  for (const sign of [1, -1]) {
    const extreme = { ...blank };
    for (const k of keys(bones)) extreme[k] = 6 * sign;
    for (const k of keys(pads)) extreme[k] = sign === 1 ? targets[k] : -Math.round(targets[k] / 2);
    cases['extreme' + sign] = extreme;
  }
  cases.redistributed = { ...blank, malar: -4, buccal: -2, jowl: 6 };
  const { tri, offset, end } = model;
  const anatomy = meshes[0].anatomy!;
  const a = new Vector3(),
    b = new Vector3(),
    c = new Vector3(),
    normal = new Vector3();
  function face(points: Float32Array, i: number) {
    a.fromArray(points, 3 * tri[i]);
    return normal.crossVectors(
      b.fromArray(points, 3 * tri[i + 1]).sub(a),
      c.fromArray(points, 3 * tri[i + 2]).sub(a),
    );
  }
  const loader = new GLTFLoader();
  const prior: Float32Array[] = [];
  let drift = 0;
  for (const name of catalog.names) {
    const frame = decode(catalog, meshes, name, read(name), read(name + '.light'));
    assert.equal(frame.light.length, meshes[0].count);
    const x = frame.base.subarray(offset, end);
    for (const old of prior)
      assert.ok(
        x.some((v, i) => Math.abs(v - old[i]) > 1),
        name + ' duplicate identity',
      );
    prior.push(x);
    const rest = new Float64Array(tri.length);
    for (let i = 0; i < tri.length; i += 3) face(x, i).toArray(rest, i);
    const samples = new Map<string, Float32Array>();
    const checkEyes = checkFit(meshes, frame);
    for (const [label, r] of Object.entries(cases)) {
      const { points, edited, structure } = evaluate(model, frame, r);
      const id = name + ' ' + label;
      if (motionCases.has(label)) checkMotion(id, meshes, points, animate);
      if (speechCases.has(label)) {
        checkSpeech(id, meshes, points, animate);
        checkAuto?.(id, points);
      }
      if (label === 'blank') assert.deepEqual(points, frame.base);
      else
        assert.ok(
          edited.some((v, i) => Math.abs(v - x[i]) > 0.8),
          id + ' ineffective',
        );
      assert.ok(points.every(Number.isFinite), id);
      const teeth = meshes[1];
      for (let i = 3 * teeth.offset; i < 3 * (teeth.offset + teeth.count); i++) {
        const shift = i % 3 === 1 ? r.mouthHeight : i % 3 === 2 ? r.muzzle : 0;
        if (Math.abs(points[i] - frame.base[i] - shift) > 0.0001) assert.fail(id + ' distorted teeth');
      }
      checkEyes(label, points, r);
      const fixed = keys(controls).some((k) => r[k]) ? anatomy.seam : catalog.fixed;
      for (const vertex of fixed)
        for (let i = 3 * vertex; i < vertex * 3 + 3; i++)
          assert.equal(edited[i], x[i], id + ' moved locked vertex ' + vertex);
      for (let i = 0; i < tri.length; i += 3) {
        const n = face(edited, i);
        if (n.x * rest[i] + n.y * rest[i + 1] + n.z * rest[i + 2] <= 0) assert.fail(id + ' folded triangle ' + i / 3);
      }
      const target = keys(pads).reduce((sum, k) => sum + r[k], 0);
      const error = Math.abs(tissueMl(model, structure, edited) / 2 - target);
      drift = Math.max(drift, error);
      assert.ok(error < 0.05, id + ' tissue error ' + error + ' mL per side');
      samples.set(label, edited);
    }
    for (const pad of keys(pads)) {
      const up = samples.get(pad + '-full')!,
        down = samples.get(pad + '-settled')!;
      // Compare gravity travel per added mL. The under-eye pad holds
      // only 2 mL while the lower cheek accepts 13 mL.
      let travel = 0,
        rise = 0;
      for (let i = 1; i < up.length; i += 3) {
        travel = Math.max(travel, up[i] - down[i]);
        rise = Math.max(rise, down[i] - up[i]);
      }
      if (pad === 'masseter') assert.deepEqual(up, down, name + ' muscle must stay anchored under gravity');
      // The neck distributes its larger target over most of the throat.
      // Require a visible millimetre there, without assuming cheek area.
      else
        assert.ok(
          travel > (pad === 'neckPad' ? 1 : 0.05 * targets[pad]) && travel > 2 * rise,
          name + ' ' + pad + ' gravity travel ' + travel,
        );
    }
    for (const [control, marker, axis, sign] of [
      ['cheekWidth', 'cheekbone_L', 0, 1],
      ['cheekDepth', 'cheekbone_L', 2, 1],
      ['cheekHeight', 'cheekbone_L', 1, 1],
      ['jawWidth', 'jaw_L', 0, 1],
      ['chinLength', 'chin', 1, -1],
      ['chinDepth', 'chin', 2, 1],
    ] as const) {
      const i = catalog.markers[marker] * 3 + axis - offset;
      assert.ok(
        sign * (samples.get(control + '6')![i] - samples.get(control + '-6')![i]) > 8,
        name + ' ' + control + ' range',
      );
    }
    // Round-trip the actual export through a second reader, including all
    // UV splits and millimetre-to-metre conversion.
    const { points } = evaluate(model, frame, eyeCases.coupled);
    const glb = await exportFace(meshes, points, name, eyeCases.coupled);
    const { scene } = await loader.parseAsync(glb, '');
    for (const m of meshes) {
      const node = scene.getObjectByName(m.name) as Mesh;
      const geo = node.geometry;
      assert.equal(geo.index!.count, m.triangles.length);
      assert.equal(geo.getAttribute('uv').count, m.map.length);
      const p = geo.getAttribute('position').array;
      for (let i = 0; i < p.length; i++) {
        const expected = points[3 * (m.offset + m.map[Math.floor(i / 3)]) + (i % 3)];
        if (Math.abs(p[i] * 1000 - expected) > 0.0001) assert.fail(name + ' export mismatch at ' + m.name + ' ' + i);
      }
      geo.dispose();
    }
    console.log(name, 'passed');
  }
  console.log(
    catalog.names.length * Object.keys(cases).length,
    'shapes,',
    catalog.names.length * motionCases.size,
    'motion cases,',
    catalog.names.length * speechCases.size,
    'jaw and speech cases,',
    catalog.names.length,
    'GLBs, max drift',
    drift.toFixed(4),
    'mL per side',
  );
}
