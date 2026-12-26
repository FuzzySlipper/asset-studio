import { strict as assert } from 'node:assert';
import { Texture, Vector3, Mesh, SkinnedMesh } from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import {
  bodyFor,
  library,
  fitted,
  joined,
  resolveTissue,
  saveComparison,
  loadComparison,
  type Body,
} from './character';
import { exportCharacter } from './character-export';
import { checkClips } from './check-motion';
import { checkGame } from './check-game';
import type { Animator } from './motion';
import type { Take } from './lip-sync';
import { unpackSource } from '../gnm-anatomy/source';
import { decode as decodeBody } from '../gnm-anatomy/model';
import { decode, type Catalog } from './pack';
import { blank, evaluate, keys, looks, pads, skin, type Frame, type Mesh as Shape, type Recipe } from './model';

type Asset = (name: string) => Uint8Array;
async function roundTrip(
  meshes: Shape[],
  f: Frame,
  body: Body,
  points: Float32Array,
  r: Recipe,
  asset: Asset,
  animate?: Animator,
  take?: Take,
) {
  const colorBytes = asset(f.name + '.color.jpg'),
    normalBytes = asset(f.name + '.normal.jpg');
  const dentalBytes = asset('dental.jpg');
  const glb = await exportCharacter(
    meshes,
    points,
    f.name,
    r,
    body,
    { colorBytes, normalBytes, dentalBytes },
    animate,
    take,
  );
  const bytes = Buffer.from(glb),
    start = 20 + bytes.readUInt32LE(12);
  const doc = JSON.parse(bytes.toString('utf8', 20, start));
  assert.equal(doc.meshes.length, 4);
  assert.equal(doc.skins.length, 1);
  assert.equal(doc.images.length, 3);
  const mat = doc.materials[doc.meshes[0].primitives[0].material];
  const dentalNode = doc.nodes.find((m: { name: string }) => m.name === meshes[1].name);
  const mouth = doc.materials[doc.meshes[dentalNode.mesh].primitives[0].material];
  for (const [index, expected] of [
    [mat.pbrMetallicRoughness.baseColorTexture.index, colorBytes],
    [mat.normalTexture.index, normalBytes],
    [mouth.pbrMetallicRoughness.baseColorTexture.index, dentalBytes],
  ] as const) {
    const im = doc.images[doc.textures[index].source];
    const view = doc.bufferViews[im.bufferView];
    const offset = start + 8 + view.byteOffset;
    assert.equal(im.mimeType, 'image/jpeg');
    assert.ok(bytes.subarray(offset, offset + expected.byteLength).equals(expected));
  }
  // Node has no browser image decoder. Validate the exact images above,
  // then load the geometry, joints and bind matrices from the same binary.
  const loader = new GLTFLoader();
  loader.register(() => ({ name: 'ignoreImages', loadTexture: () => Promise.resolve(new Texture()) }));
  const gltf = await loader.parseAsync(glb, '');
  const { scene } = gltf;
  const skinMesh = scene.getObjectByName('Character') as SkinnedMesh;
  assert.equal(skinMesh.skeleton.bones.length, body.surface.bones.length);
  assert.equal(skinMesh.geometry.getAttribute('kitDistance'), undefined);
  const p = new Vector3(),
    q = new Vector3();
  const world = joined(body, meshes[0], points).points;
  const { pack } = body.frame;
  for (let i = 0; i < pack.renderVerts; i++) {
    p.fromArray(world, 3 * pack.uvMap[i]);
    if (p.distanceTo(skinMesh.getVertexPosition(i, q)) > 0.00001) assert.fail(f.name + ' bind mismatch ' + i);
    const uv = skinMesh.geometry.getAttribute('uv');
    if (Math.abs(uv.getY(i) - (1 - pack.uv[2 * i + 1])) > 1e-6 || uv.getX(i) !== pack.uv[2 * i])
      assert.fail('changed skin UV');
  }
  const head = scene.getObjectByName('head')!;
  for (const m of meshes.slice(1)) {
    const obj = scene.getObjectByName(m.name) as Mesh;
    assert.equal(obj.parent, head);
    p.fromArray(points, 3 * (m.offset + m.map[0])).applyMatrix4(body.world);
    q.fromBufferAttribute(obj.geometry.getAttribute('position'), 0).applyMatrix4(obj.matrixWorld);
    assert.ok(p.distanceTo(q) < 1e-5, m.name + ' at wrong position');
  }
  // Turn the neck and check that the eye remains seated in the skull.
  if (animate) checkClips(gltf, meshes, points, animate, body, take);
  else assert.equal(gltf.animations.length, 0);
  const eye = scene.getObjectByName(meshes[2].name) as Mesh;
  const eyeBefore = eye.getWorldPosition(p).clone();
  head.rotateY(0.35);
  scene.updateMatrixWorld(true);
  assert.ok(eye.getWorldPosition(q).distanceTo(eyeBefore) > 0.01);
  skinMesh.skeleton.dispose();
  scene.traverse((o) => {
    if (o instanceof Mesh) o.geometry.dispose();
  });
}

export async function checkCharacters(
  c: Catalog,
  meshes: Shape[],
  read: Asset,
  asset: Asset,
  animate: Animator,
  takes: Take[],
) {
  const frames = Object.keys(c.registration.transforms);
  assert.equal(frames.length, 18);
  const model = skin(meshes[0]),
    builds = library(frames);
  const all = new Set(keys(pads));
  const manual = new Set(all);
  manual.delete('submental');
  const saved = { ...blank, submental: 3 };
  const regular = builds.find((v) => v.key === 'f_med_nrw-original')!;
  const heavy = builds.find((v) => v.key === 'f_med_ovw-heavy')!;
  const a = resolveTissue(saved, manual, regular),
    b = resolveTissue(saved, manual, heavy);
  assert.equal(a.submental, 3);
  assert.equal(b.submental, 3);
  assert.ok(b.buccal > a.buccal);
  assert.ok(resolveTissue(saved, all, heavy).submental > b.submental);
  const pair = {
    first: 'Ada',
    second: 'Bruce',
    bodies: [regular, heavy],
    recipe: saved,
    automatic: [...manual],
    texturing: true,
  };
  const loaded = loadComparison(saveComparison(pair), c.names, c.registration)!;
  assert.deepEqual(loaded, pair);
  assert.deepEqual(resolveTissue(loaded.recipe, new Set(loaded.automatic), loaded.bodies[1]!), b);
  const old = loadComparison(JSON.stringify({ ...pair, format: 'studio-face-study/2' }), c.names, c.registration)!;
  assert.deepEqual(old.bodies, [null, null]);
  assert.deepEqual(old.automatic, []);
  const faces = c.names.map((name) => decode(c, meshes, name, read(name), read(name + '.light')));
  for (const name of c.names)
    for (const kind of ['color', 'normal']) {
      const bytes = asset(name + '.' + kind + '.jpg');
      assert.ok(bytes.length > 10000 && bytes[0] === 255 && bytes[1] === 216, name + ' missing ' + kind);
    }
  const seam = new Set<number>();
  let pairs = 0;
  for (const [index, id] of frames.entries()) {
    const rig = decodeBody(unpackSource(asset(id + '.primary.gz'), asset(id + '.physique.gz')), id);
    const tri = rig.pack.skinTri;
    assert.ok(model.tri.every((v, i) => v === tri[i]));
    for (let i = model.tri.length; i < tri.length; i++) if (tri[i] < meshes[0].count) seam.add(tri[i]);
    assert.equal(seam.size, 92);
    const build = builds.find((b) => b.frame === id && b.name === 'Original')!;
    const body = bodyFor(rig, build, c.registration);
    const r = resolveTissue(blank, all, build);
    for (const face of faces) {
      const fittedFace = fitted(face, body, c.registration, meshes[0]);
      const { points, edited } = evaluate(model, fittedFace, r);
      for (const v of seam)
        for (let k = 0; k < 3; k++)
          if (body.local[v * 3 + k] !== edited[v * 3 + k]) assert.fail(id + ' ' + face.name + ' seam split at ' + v);
      assert.ok(points.every(Number.isFinite));
      pairs++;
    }
    if (index % 3 === 0) {
      const shaped = builds.find(
        (b) => b.frame === id && b.name === ['Titan', 'Heavy', 'Hourglass'][(index / 3) % 3],
      )!;
      const body = bodyFor(rig, shaped, c.registration);
      const f = fitted(faces[index], body, c.registration, meshes[0]);
      const recipe = resolveTissue(looks.Open, all, shaped);
      const { points } = evaluate(model, f, recipe);
      await checkGame(c.rigs, meshes, f.name, body, recipe, points, animate, index);
      await roundTrip(meshes, f, body, points, recipe, asset);
      if (index % 6 === 0) await roundTrip(meshes, f, body, points, recipe, asset, animate, takes[index / 6]);
    } else {
      const f = fitted(faces[index], body, c.registration, meshes[0]);
      await checkGame(c.rigs, meshes, f.name, body, r, evaluate(model, f, r).points, animate, index);
    }
    console.log(id, 'character fits passed');
  }
  console.log(pairs, 'character fits, six static, three animated, 36 original and 36 reduced game GLBs checked');
}
