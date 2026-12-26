import { strict as assert } from 'node:assert';
import { Mesh, SkinnedMesh, Vector3 } from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { joined, type Body } from './character';
import { exportCharacter } from './character-export';
import { eyePositions, type GameTemplate } from './game-rig';
import type { Animator } from './motion';
import type { Mesh as Shape, Recipe } from './model';

// An FPS shoulder is allowed to leave the torso. Every triangle must
// travel with exactly one of the four independently keyed limbs.
function moveLimbs(skin: SkinnedMesh) {
  const positions = skin.geometry.getAttribute('position');
  const deltas = ['upperarm_l', 'upperarm_r', 'thigh_l', 'thigh_r'].map((name, i) => {
    const bone = skin.skeleton.getBoneByName(name)!;
    const before = bone.getWorldPosition(new Vector3());
    bone.position.x += 0.11 * (i + 1);
    return bone.getWorldPosition(new Vector3()).sub(before);
  });
  skin.updateMatrixWorld(true);
  const v = new Vector3(),
    p = new Vector3();
  const owner = new Int8Array(positions.count);
  for (let i = 0; i < positions.count; i++) {
    skin.getVertexPosition(i, v).sub(p.fromBufferAttribute(positions, i));
    owner[i] = deltas.findIndex((d) => d.distanceTo(v) < 1e-5);
    if (owner[i] < 0) assert.fail('FPS vertex crosses a cut at ' + i);
  }
  assert.equal(new Set(owner).size, 4);
  const tri = skin.geometry.index!.array;
  for (let i = 0; i < tri.length; i += 3)
    if (owner[tri[i]] !== owner[tri[i + 1]] || owner[tri[i]] !== owner[tri[i + 2]]) assert.fail('joined two limbs');
}

function moveMorph(mesh: SkinnedMesh, name: string, side = 0) {
  const index = mesh.morphTargetDictionary![name];
  const d = mesh.geometry.morphAttributes.position![index];
  const v = new Vector3();
  let peak = 0,
    best = 0;
  for (let i = 0; i < d.count; i++) {
    const size = v.fromBufferAttribute(d, i).lengthSq();
    if (size > peak) {
      peak = size;
      best = i;
    }
  }
  const p = mesh.getVertexPosition(best, new Vector3());
  if (side) assert.ok(p.x * side > 0, name + ' is on the wrong side');
  mesh.morphTargetInfluences![index] = 1;
  assert.ok(mesh.getVertexPosition(best, v).distanceTo(p) > 0.0001, name + ' has no effect');
  mesh.morphTargetInfluences![index] = 0;
}

export async function checkGame(
  template: GameTemplate,
  shapes: Shape[],
  name: string,
  body: Body,
  recipe: Recipe,
  points: Float32Array,
  animate: Animator,
  index: number,
) {
  const pivots = eyePositions(body, shapes[0], points);
  const world = joined(body, shapes[0], points).points;
  const target = [4000, 8000, 15000, 30000, 60000][index % 5];
  const positionKey = (v: Vector3) => v.toArray().join(',');
  const positions = new Set<string>();
  const point = new Vector3();
  for (let i = 0; i < world.length; i += 3) positions.add(positionKey(point.fromArray(world, i)));
  for (const profile of ['mpfb-123', 'mpfb-57-fps'] as const)
    for (const triangles of [undefined, target]) {
      const bytes = await exportCharacter(shapes, points, name, recipe, body, undefined, animate, undefined, {
        profile,
        template,
        triangles,
      });
      const { scene, parser, animations } = await new GLTFLoader().parseAsync(bytes, '');
      const fps = profile === 'mpfb-57-fps';
      const { asset, skins, meshes } = parser.json;
      assert.equal(asset.extras.rigProfile, profile);
      assert.equal(skins.length, 1);
      assert.equal(meshes.length, fps ? 1 : 4);
      assert.equal(animations.length, 0);
      const skin = scene.getObjectByName('Character') as SkinnedMesh;
      const { bones } = skin.skeleton;
      assert.equal(bones.length, fps ? 57 : 125);
      const spec = fps ? template.fps : template.standard;
      assert.deepEqual(
        bones.map((b) => b.userData.name),
        spec.map((b) => b.name),
      );
      for (const [i, b] of bones.entries()) if (spec[i].parent) assert.equal(b.parent!.userData.name, spec[i].parent);
      const weights = skin.geometry.getAttribute('skinWeight'),
        joints = skin.geometry.getAttribute('skinIndex');
      const p = new Vector3(),
        q = new Vector3();
      const retained = new Set<string>();
      if (triangles) {
        let count = 0;
        scene.traverse((o) => {
          if (o instanceof Mesh) count += o.geometry.index!.count / 3;
        });
        assert.equal(count, asset.extras.triangles);
        assert.ok(count <= triangles + 2 && count > triangles * 0.75, name + ' unexpected triangle count ' + count);
      }
      for (let i = 0; i < weights.count; i++) {
        let sum = 0;
        for (let k = 4 * i; k < 4 * i + 4; k++) {
          if (!(weights.array[k] >= 0 && joints.array[k] < bones.length)) assert.fail('invalid weight or joint');
          sum += weights.array[k];
        }
        if (Math.abs(sum - 1) > 1e-6) assert.fail('unnormalized game skin');
        if (triangles) {
          p.fromBufferAttribute(skin.geometry.getAttribute('position'), i);
          const key = positionKey(p);
          if (!positions.has(key) || !(p.distanceTo(skin.getVertexPosition(i, q)) < 1e-5))
            assert.fail('reduced game bind changed a retained point');
          retained.add(key);
        } else if (!fps) {
          p.fromArray(world, 3 * body.frame.pack.uvMap[i]);
          if (!(p.distanceTo(skin.getVertexPosition(i, q)) < 1e-5)) assert.fail('game bind changed shape');
        }
      }
      if (fps) {
        assert.ok(weights.count < world.length / 3);
        assert.equal(skin.morphTargetInfluences, undefined);
        moveLimbs(skin);
      } else {
        if (triangles) {
          const head = shapes[0],
            { eyes, seal } = head.anatomy!;
          for (const i of [...seal, ...eyes.flatMap((e) => [...e.upper, ...e.lower])]) {
            p.fromArray(world, 3 * (i - head.offset));
            assert.ok(retained.has(positionKey(p)), name + ' lost a contact vertex ' + i);
          }
        }
        const mouth = scene.getObjectByName(shapes[1].name) as SkinnedMesh;
        moveMorph(skin, 'blink_L', 1);
        moveMorph(skin, 'blink_R', -1);
        for (const key of ['mouth_open', 'mouth_oh']) for (const part of [skin, mouth]) moveMorph(part, key);
        for (const [i, eye] of ['eye.L', 'eye.R'].entries()) {
          const joint = bones.find((b) => b.userData.name === eye)!;
          assert.ok(joint.getWorldPosition(p).distanceTo(pivots[i]) < 1e-5);
          const globe = scene.getObjectByName(shapes[i + 2].name) as SkinnedMesh;
          globe.getVertexPosition(0, p);
          joint.rotateY(0.3);
          scene.updateMatrixWorld(true);
          assert.ok(globe.getVertexPosition(0, q).distanceTo(p) > 0.00001);
        }
      }
      skin.skeleton.dispose();
      scene.traverse((o) => {
        if (o instanceof Mesh) o.geometry.dispose();
      });
    }
}
