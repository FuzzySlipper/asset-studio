import { BufferAttribute, BufferGeometry, MeshStandardMaterial, Quaternion, SkinnedMesh, Vector3 } from 'three';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import { unpackExternalBodyPack, unpackExternalBodyLod } from '../../src/kernel/metahuman-kernel';
import {
  buildLiveMpfbRig,
  applyTwistAndHelperSolve,
  resetLiveMpfbRig,
  setMpfbBoneModelRotation,
} from '../../src/kernel/rig';
import { vertexNormals } from '../../src/cloth/geometry';
import { joint, smooth, smoothDelta } from './geometry';
import type { Packet } from './bake';

export const channels = ['deltoid', 'biceps', 'brachialis', 'triceps', 'forearm', 'cover'] as const;
export type Recipe = Record<(typeof channels)[number], number> & {
  relief: number;
  pattern: string;
  litres: number;
  support: number;
  gravity: boolean;
};
export const blank: Recipe = {
  deltoid: 0,
  biceps: 0,
  brachialis: 0,
  triceps: 0,
  forearm: 0,
  cover: 0,
  relief: 0,
  pattern: 'front',
  litres: 0,
  support: 0,
  gravity: true,
};
export const examples: Record<string, Recipe> = {
  Power: {
    ...blank,
    relief: 0.9,
    deltoid: 1.15,
    biceps: 1.1,
    brachialis: 1,
    triceps: 1,
    forearm: 0.85,
    litres: 2.5,
    support: 0.8,
  },
  Wiry: { ...blank, relief: 1, deltoid: 0.45, biceps: 0.3, triceps: 0.1, brachialis: 0.6, forearm: 0.4, cover: -0.2 },
  Heavy: {
    ...blank,
    relief: 0.35,
    deltoid: 0.8,
    biceps: 0.65,
    triceps: 1,
    forearm: 0.8,
    cover: 0.9,
    litres: 4,
    pattern: 'lower',
  },
  Barrel: { ...blank, deltoid: 0.2, triceps: 0.25, cover: 0.2, litres: 4, support: 1 },
  Flanks: { ...blank, litres: 4, pattern: 'flanks', cover: 0.4 },
};

export function bytes(encoded: string) {
  const binary = atob(encoded);
  const array = new Uint8Array(binary.length);
  for (let i = 0; i < array.length; i++) array[i] = binary.charCodeAt(i);
  return array;
}
export function decode(data: Packet) {
  const pack = unpackExternalBodyPack(bytes(data.pack));
  if (data.high) Object.assign(pack, unpackExternalBodyLod(bytes(data.high)).mesh);
  const fields: Record<string, Float32Array> = {};
  for (const [name, s] of Object.entries(data.fields)) {
    fields[name] = Float32Array.from(new Int16Array(bytes(s).buffer), (v) => v * 0.00001);
  }

  // Contrast the outward response of each individual muscle with its
  // neighbourhood. Keep these extra ridges separate from the physical solve.
  const shoulder = Math.abs(joint(pack, 'upperarm_r').x);
  const normal = vertexNormals(pack.basePositions, Uint32Array.from(pack.skinTri));
  for (const c of channels) {
    if (c === 'cover') continue;
    const d = fields[c],
      expanded = new Float32Array(d.length);
    for (let i = 0; i < d.length; i += 3) {
      const push = Math.max(0, d[i] * normal[i] + d[i + 1] * normal[i + 1] + d[i + 2] * normal[i + 2]);
      const depth = (push * push) / (c === 'brachialis' ? 0.003 : 0.009);
      for (let j = i; j < i + 3; j++) expanded[j] = depth * normal[j];
    }
    smoothDelta(expanded, pack.skinTri, 6);
    const wide = expanded.slice();
    smoothDelta(wide, pack.skinTri, 32);
    fields[c + 'Relief'] = expanded.map(
      (v, i) => (1.5 * v - 0.68 * wide[i]) * smooth(0, 0.06, Math.abs(pack.basePositions[i - (i % 3)]) - shoulder),
    );
  }
  return { pack, fields };
}
export type Frame = ReturnType<typeof decode>;

// Precomputed displacements on the same welded skin. Do the interpolation
// before UV splitting, and never use the expanded surface to infer joint centres.
export function evaluate({ pack, fields }: Frame, r: Recipe) {
  const delta = new Float32Array(pack.basePositions.length);
  const add = (key: string, amount: number) => {
    if (!amount) return;
    const d = fields[key];
    for (let i = 0; i < d.length; i++) delta[i] += amount * d[i];
  };

  for (const c of channels)
    if (c !== 'cover') {
      add(c, r[c]);
      add(c + 'Relief', r[c] * r.relief * (1 - Math.max(r.cover, 0)));
    }
  if (r.cover > 0) smoothDelta(delta, pack.skinTri, Math.round(10 * r.cover));
  add('cover', r.cover);
  for (const litres of [2, 4]) {
    const w = Math.max(0, 1 - Math.abs(litres - r.litres) / 2);
    const key = r.pattern + litres;
    if (r.gravity) {
      add(key + 'Soft', w * (1 - r.support));
      add(key + 'Wall', w * r.support);
    } else add(key, w);
  }
  return pack.basePositions.map((v, i) => {
    const region = pack.regions[Math.floor(i / 3)];
    return region === 0 || region === 3 || region === 4 ? v + delta[i] : v;
  });
}

// LOD0 DNA can use twelve influences. The study preview evaluates all three
// sets, while the portable rest GLB uses its own normalized four-weight mesh.
function previewWeights(geometry: BufferGeometry, material: MeshStandardMaterial, frame: Frame) {
  const { skinIdx12, skinW12, uvMap } = frame.pack;
  if (!skinIdx12 || !skinW12) return;
  const declarations: string[] = [],
    terms: string[] = [];
  for (let set = 0; set < 3; set++) {
    const ids = new Uint16Array(uvMap.length * 4),
      weights = new Float32Array(ids.length);
    for (let i = 0; i < ids.length; i++) {
      const index = 12 * uvMap[i >> 2] + 4 * set + (i % 4);
      ids[i] = skinIdx12[index];
      weights[i] = skinW12[index];
    }
    const idx = set ? 'dnaIndex' + set : 'skinIndex',
      w = 'dnaWeight' + set;
    if (set) {
      geometry.setAttribute(idx, new BufferAttribute(ids, 4));
      declarations.push('attribute vec4 ' + idx + ';');
    }
    geometry.setAttribute(w, new BufferAttribute(weights, 4));
    declarations.push('attribute vec4 ' + w + ';');
    for (const c of 'xyzw') terms.push(w + '.' + c + ' * getBoneMatrix(' + idx + '.' + c + ')');
  }
  material.onBeforeCompile = (shader) => {
    shader.vertexShader =
      declarations.join('\n') +
      '\n' +
      shader.vertexShader
        .replace(
          '#include <skinbase_vertex>',
          'mat4 dnaSkin = bindMatrixInverse * (' + terms.join(' + ') + ') * bindMatrix;',
        )
        .replace('#include <skinnormal_vertex>', 'objectNormal = mat3(dnaSkin) * objectNormal;')
        .replace('#include <skinning_vertex>', 'transformed = (dnaSkin * vec4(transformed,1.0)).xyz;');
  };
}
export function figure(frame: Frame, points: Float32Array, preview = true) {
  const { pack: b } = frame;
  const len = b.skinVerts;
  const idx = new Uint16Array(len * 4),
    weights = new Float32Array(len * 4);
  for (let i = 0; i < len; i++) {
    let sum = 0;
    for (let k = 0; k < 4; k++) {
      idx[4 * i + k] = b.skinIdx8[8 * i + k];
      weights[4 * i + k] = b.skinW8[8 * i + k];
      sum += weights[4 * i + k];
    }
    for (let k = 0; k < 4; k++) weights[4 * i + k] /= sum;
  }
  const rig = buildLiveMpfbRig(
    {
      dnaBehavior: b.dnaBehavior,
      bones: b.bones.map((x) => ({ ...x, kind: x.kind ?? 'main' })),
      skinIdx8: b.skinIdx8,
      skinW8: b.skinW8,
      skinIdx4: idx,
      skinW4: weights,
      scale: 1,
      knucklesMoved: [],
      breastInfluence: 0,
    },
    1.7,
    b.rigRules ?? null,
  );
  const geo = new BufferGeometry();
  geo.setIndex(new BufferAttribute(b.tri, 1));
  geo.setAttribute('uv', new BufferAttribute(b.uv, 2));
  const pos = new BufferAttribute(new Float32Array(b.renderVerts * 3), 3);
  const nor = new BufferAttribute(new Float32Array(b.renderVerts * 3), 3);
  geo.setAttribute('position', pos);
  geo.setAttribute('normal', nor);
  const offset = (i: number) => b.uvMap[Math.floor(i / 4)] * 4 + (i % 4);
  geo.setAttribute(
    'skinIndex',
    new BufferAttribute(
      Uint16Array.from({ length: b.renderVerts * 4 }, (_, i) => idx[offset(i)]),
      4,
    ),
  );
  geo.setAttribute(
    'skinWeight',
    new BufferAttribute(
      Float32Array.from({ length: b.renderVerts * 4 }, (_, i) => weights[offset(i)]),
      4,
    ),
  );
  const tri = Uint32Array.from(b.skinTri);
  function update(surface: Float32Array) {
    const normal = vertexNormals(surface, tri);
    for (let i = 0; i < b.renderVerts; i++) {
      const j = b.uvMap[i] * 3;
      pos.setXYZ(i, surface[j], surface[j + 1], surface[j + 2]);
      nor.setXYZ(i, normal[j], normal[j + 1], normal[j + 2]);
    }
    pos.needsUpdate = nor.needsUpdate = true;
    geo.computeBoundingSphere();
  }
  update(points);
  const material = new MeshStandardMaterial({ color: 0xd9bb9e, roughness: 0.63 });
  if (preview) previewWeights(geo, material, frame);
  const mesh = new SkinnedMesh(geo, material);
  mesh.name = b.id === 'metahuman' ? 'MetaHuman skin' : 'GNM skin';
  mesh.add(rig.rootBone);
  mesh.bind(rig.skeleton);
  mesh.frustumCulled = false;
  function pose(name: string, corrections = true) {
    resetLiveMpfbRig(rig);
    if (name === 'Rest') return;
    for (const s of ['r', 'l']) {
      const sign = s === 'r' ? -1 : 1;
      const upper = 'upperarm_' + s,
        lower = 'lowerarm_' + s;
      const dir = joint(b, lower).sub(joint(b, upper)).normalize();
      const fore = joint(b, 'hand_' + s)
        .sub(joint(b, lower))
        .normalize();
      const turn = (v: Vector3, w: Vector3) => new Quaternion().setFromUnitVectors(v, w.normalize());
      if (name === 'Curl') {
        const q = turn(dir, new Vector3(sign * 0.45, -0.9, 0.18));
        setMpfbBoneModelRotation(rig, upper, q);
        setMpfbBoneModelRotation(
          rig,
          lower,
          turn(fore, new Vector3(-sign * 0.15, 0.42, 0.9).applyQuaternion(q.invert())),
        );
      } else if (name === 'Raise') {
        const lift = new Quaternion().setFromAxisAngle(new Vector3(0, 0, 1), sign * 0.23);
        setMpfbBoneModelRotation(rig, 'clavicle_' + s, lift);
        setMpfbBoneModelRotation(rig, upper, turn(dir, new Vector3(sign, 0.35, 0.18).applyQuaternion(lift.invert())));
      } else if (name === 'Twist') {
        setMpfbBoneModelRotation(rig, upper, new Quaternion().setFromAxisAngle(dir, sign * 0.57));
        setMpfbBoneModelRotation(rig, lower, new Quaternion().setFromAxisAngle(fore, sign * 0.79));
      }
    }
    if (corrections) applyTwistAndHelperSolve(rig);
    mesh.updateMatrixWorld(true);
  }
  function dispose() {
    geo.dispose();
    material.dispose();
    rig.skeleton.dispose();
  }
  return { mesh, update, pose, dispose };
}

// Make a fresh rest-pose copy so orbiting and pose checks never change the export.
export async function exportSkin(frame: Frame, r: Recipe) {
  const fig = figure(frame, evaluate(frame, r), false);
  try {
    fig.mesh.userData.attribution =
      (frame.pack.id === 'metahuman' ? 'MetaHuman. ' : 'Google GNM Body v4.0. ') +
      'Arm fields adapted from human-muscle-rig © 2026 Robin Neubauer, adapted from BodyParts3D © The Database Center for Life Science, CC BY 4.0 https://creativecommons.org/licenses/by/4.0/ . https://github.com/robin38n/human-muscle-rig';
    const exporter = new GLTFExporter();
    const glb = await exporter.parseAsync(fig.mesh, { binary: true });
    return glb as ArrayBuffer;
  } finally {
    fig.dispose();
  }
}
