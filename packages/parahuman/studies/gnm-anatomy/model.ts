import { attachment } from './bust-grid';
import { BufferAttribute, BufferGeometry, MeshStandardMaterial, Quaternion, SkinnedMesh, Vector3 } from 'three';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import type { ExternalBodyPack } from '../../src/kernel/external-body-kernel';
import { gunzipSync, strFromU8 } from 'fflate';
import {
  buildLiveMpfbRig,
  refitLiveMpfbRig,
  applyTwistAndHelperSolve,
  resetLiveMpfbRig,
  setMpfbBoneModelRotation,
} from '../../src/kernel/rig';
import { vertexNormals } from '../../src/cloth/geometry';
import { editable, joint, smooth, smoothDelta, preserveFolds } from './geometry';
import { bindBones, landmarks, sculpt } from './proportions';

import { arms, blank, channels, keys, shaping, type Recipe } from './recipes';
export { blank, channels, examples, type Recipe } from './recipes';

export interface FrameSource {
  pack: ExternalBodyPack;
  height: number;
  fields: Record<string, Int16Array>;
}

const arrays = { Float32Array, Uint8Array, Uint16Array, Uint32Array, Int16Array };
function inflate(encoded: string) {
  const binary = atob(encoded);
  const array = new Uint8Array(binary.length);
  for (let i = 0; i < array.length; i++) array[i] = binary.charCodeAt(i);
  return gunzipSync(array);
}

// Read only the selected frame's compressed blocks. Each decode gets fresh
// positions and joint transforms because restoring source stature mutates them.
export function embeddedSource(id: string, read: (name: string) => string): FrameSource {
  const json = strFromU8(inflate(read('frame-' + id)));
  return JSON.parse(json, (_, value) => {
    if (value?.arrayBlock === undefined) return value;
    const Type = arrays[value.type as keyof typeof arrays];
    return new Type(inflate(read('block-' + value.arrayBlock)).buffer);
  });
}

export function decode(data: FrameSource, id: string) {
  const { pack } = data;
  const fields: Record<string, Float32Array> = {};
  for (const [name, s] of Object.entries(data.fields)) {
    fields[name] = Float32Array.from(s, (v) => v * 0.00001);
  }

  // Contrast the outward response of each individual muscle with its
  // neighbourhood. Keep these extra ridges separate from the physical solve.
  const shoulder = Math.abs(joint(pack, 'upperarm_r').x);
  const normal = vertexNormals(pack.basePositions, Uint32Array.from(pack.skinTri));
  for (const c of keys(arms)) {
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
  // Preserve the central attachment lines when the left and right
  // pressure maps meet. Soft tissue can still fill in above them.
  for (const [key, width, strength] of [
    ['pecs', 0.052, 0.8],
    ['abs', 0.024, 0.35],
    ['erectors', 0.038, 0.5],
  ] as const) {
    const field = fields[key];
    for (let i = 0; i < field.length; i += 3) {
      const mask = 1 - strength * (1 - smooth(0, width, Math.abs(pack.basePositions[i])));
      for (let c = 0; c < 3; c++) field[i + c] *= mask;
    }
  }
  // NeDO runs in a common metre frame. Restore actual stature on both
  // the skin and its bind joints, leaving world rotations untouched.
  const height = data.height ?? 1.7,
    scale = height / 1.7;
  for (const bone of pack.bones) for (let j = 12; j < 15; j++) bone.world[j] *= scale;
  for (let i = 0; i < pack.basePositions.length; i++) pack.basePositions[i] *= scale;
  // Draw fitted training colors in the study only. Keep exports as plain skin.
  const hip = joint(pack, 'thigh_r').y,
    knee = joint(pack, 'calf_r').y,
    shoulderY = joint(pack, 'upperarm_r').y;
  const kit = Float32Array.from(pack.regions, (r, i) => {
    if (r !== 0 && r !== 7 && r !== 8) return -0.04;
    const y = pack.basePositions[i * 3 + 1];
    const short = Math.min(y - hip + 0.27 * (hip - knee), hip + 0.124 * (shoulderY - hip) - y);
    const top = Math.min(y - hip - 0.49 * (shoulderY - hip), hip + 0.945 * (shoulderY - hip) - y);
    return id.startsWith('f_') ? Math.max(short, top) : short;
  });
  return {
    pack,
    fields,
    height,
    scale,
    kit,
    chest: attachment(pack, scale).shape,
    anchors: landmarks(pack, scale, normal),
  };
}
export type Frame = ReturnType<typeof decode>;

// Precomputed displacements on the same welded skin. Do the interpolation
// before UV splitting, and never use the expanded surface to infer joint centres.
export function evaluate({ pack, fields, scale, chest, anchors }: Frame, r: Recipe) {
  const delta = new Float32Array(pack.basePositions.length);
  const add = (key: string, amount: number) => {
    if (!amount) return;
    const d = fields[key];
    for (let i = 0; i < d.length; i++) delta[i] += amount * d[i];
  };

  for (const c of keys(arms)) {
    add(c, r[c]);
    add(c + 'Relief', r[c] * r.relief * (1 - Math.max(r.cover, 0)));
  }
  if (r.cover > 0) smoothDelta(delta, pack.skinTri, Math.round(10 * r.cover));
  // At heroic sizes spread the concentrated loads into their neighbours
  // before adding the continuous arm layer. Neutral recipes stay identical.
  if (r.upperMass) {
    const broad = delta.slice();
    smoothDelta(broad, pack.skinTri, 28);
    for (let i = 0; i < delta.length; i++) delta[i] += r.upperMass * (broad[i] - delta[i]);
  }
  for (const c of channels) if (!(c in arms)) add(c, r[c]);
  for (const litres of [2, 4]) {
    const w = Math.max(0, 1 - Math.abs(litres - r.litres) / 2);
    const key = r.pattern + litres;
    if (r.gravity) {
      add(key + 'Soft', w * (1 - r.support));
      add(key + 'Wall', w * r.support);
    } else add(key, w);
  }
  let slip: Float32Array | undefined;
  let reference = pack.basePositions;
  let forward = 0,
    drop = 0;
  if (r.bust || r.bustLift) {
    // A legacy pack cannot reproduce this recipe. Skipping the missing
    // fields would export a different body under the same approved key.
    if (!fields.bustBaseLiftFirm)
      throw Error('Missing bust responses. Run studio parahuman bodies prepare on the Studio host to rebuild them.');
    const result = chest(fields, r);
    const motion = result.delta;
    slip = result.slip;
    reference = result.reference;
    for (let i = 0; i < delta.length; i += 3) {
      forward = Math.max(forward, motion[i + 2] * scale);
      drop = Math.max(drop, -motion[i + 1] * scale + (slip?.[i / 3] ?? 0));
      for (let k = 0; k < 3; k++) delta[i + k] += motion[i + k];
    }
  }
  const result = pack.basePositions.map((v, i) => {
    const region = pack.regions[Math.floor(i / 3)];
    return editable(region) ? v + scale * delta[i] : v;
  });
  sculpt(pack, anchors, result, r);
  // Deeper changes around the neck and chest can squeeze several adjacent
  // creases. Stop as soon as their projected areas are positive again.
  // The longest crease under a heavy, narrowly projected layer needs
  // more iterations to distribute the correction over neighboring faces.
  const passes = r.bust > 1 ? 32 : keys(shaping).some((key) => r[key] !== blank[key]) ? 18 : 6;
  preserveFolds({ ...pack, basePositions: reference }, result, passes);
  // A legitimate return under the lower fold can face downward and
  // back. Apply the tangential slide after repairing the inflated skin
  // so it isn't flattened against the original forward-facing normals.
  if (slip) for (let i = 0; i < slip.length; i++) result[i * 3 + 1] -= slip[i];
  return { reference, slip, forward, drop, points: result, bones: bindBones(pack, anchors, r) };
}
export type Surface = { points: Float32Array; bones: ExternalBodyPack['bones'] };
export const original = ({ pack }: Frame): Surface => ({ points: pack.basePositions, bones: pack.bones });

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
export function figure(frame: Frame, surface: Surface, preview = true) {
  const { pack: b } = frame;
  const len = b.skinVerts;
  const idx = new Uint16Array(len * 4),
    weights = new Float32Array(len * 4);
  for (let i = 0; i < len; i++) {
    let sum = 0;
    for (let k = 0; k < 4; k++) {
      idx[4 * i + k] = b.skinIdx8[8 * i + k];
      // Remove negative round-off in a few f_med_unw hand influences
      // before normalization. Strict glTF import rejects negative weights.
      weights[4 * i + k] = Math.max(0, b.skinW8[8 * i + k]);
      sum += weights[4 * i + k];
    }
    for (let k = 0; k < 4; k++) weights[4 * i + k] /= sum;
  }
  const specs = (bones: Surface['bones']) => bones.map((x) => ({ ...x, kind: x.kind ?? 'main' }));
  let bound = surface.bones;
  const rig = buildLiveMpfbRig(
    {
      dnaBehavior: b.dnaBehavior,
      bones: specs(bound),
      skinIdx8: b.skinIdx8,
      skinW8: b.skinW8,
      skinIdx4: idx,
      skinW4: weights,
      scale: 1,
      knucklesMoved: [],
      breastInfluence: 0,
    },
    frame.height,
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
  function update({ points: surface, bones }: Surface) {
    const refit = bound !== bones;
    if (refit) {
      refitLiveMpfbRig(rig, { ...rig.fitted, bones: specs(bones) }, frame.height, b.rigRules ?? null);
      bound = bones;
    }
    const normal = vertexNormals(surface, tri);
    for (let i = 0; i < b.renderVerts; i++) {
      const j = b.uvMap[i] * 3;
      pos.setXYZ(i, surface[j], surface[j + 1], surface[j + 2]);
      nor.setXYZ(i, normal[j], normal[j + 1], normal[j + 2]);
    }
    pos.needsUpdate = nor.needsUpdate = true;
    geo.computeBoundingSphere();
    return refit;
  }
  update(surface);
  const material = new MeshStandardMaterial({ color: 0xd9bb9e, roughness: 0.63 });
  const bands = { value: true };
  if (preview) {
    previewWeights(geo, material, frame);
    // Interpolate distance to the hem before shading to avoid a zigzag
    // boundary on sparse torso triangles. Heat maps replace these colors.
    geo.setAttribute(
      'kitDistance',
      new BufferAttribute(
        Float32Array.from(b.uvMap, (i) => frame.kit[i]),
        1,
      ),
    );
    const skinning = material.onBeforeCompile;
    material.onBeforeCompile = function (shader, renderer) {
      skinning.call(this, shader, renderer);
      shader.uniforms.previewBands = bands;
      shader.vertexShader =
        'attribute float kitDistance; varying float coverage;\n' +
        shader.vertexShader.replace('#include <begin_vertex>', '#include <begin_vertex>\ncoverage = kitDistance;');
      shader.fragmentShader =
        'uniform bool previewBands; varying float coverage;\n' +
        shader.fragmentShader.replace(
          '#include <color_fragment>',
          `
        #include <color_fragment>
        #ifndef USE_COLOR
          float w = max(0.00015, fwidth(coverage)*0.55);
          if (previewBands) diffuseColor.rgb = mix(diffuseColor.rgb,vec3(.121,.258,.323),smoothstep(-w,w,coverage));
        #endif
      `,
        );
    };
  }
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
      } else if (name === 'Step') {
        const lead = s === 'r';
        const across = new Vector3(1, 0, 0);
        setMpfbBoneModelRotation(rig, 'thigh_' + s, new Quaternion().setFromAxisAngle(across, lead ? -0.62 : 0.28));
        setMpfbBoneModelRotation(rig, 'calf_' + s, new Quaternion().setFromAxisAngle(across, lead ? 0.41 : 0.52));
        setMpfbBoneModelRotation(rig, upper, new Quaternion().setFromAxisAngle(across, lead ? 0.36 : -0.32));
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
  return { mesh, scale: frame.scale, bands, update, pose, dispose };
}

// Make a fresh rest-pose copy so orbiting and pose checks never change the export.
export async function exportSkin(frame: Frame, r: Recipe, surface: Surface = evaluate(frame, r)) {
  const fig = figure(frame, surface, false);
  try {
    fig.mesh.userData.attribution =
      (frame.pack.id === 'metahuman' ? 'MetaHuman. ' : 'Google GNM Body v4.0. ') +
      'Muscle fields adapted from human-muscle-rig © 2026 Robin Neubauer, adapted from BodyParts3D © The Database Center for Life Science, CC BY 4.0 https://creativecommons.org/licenses/by/4.0/ . https://github.com/robin38n/human-muscle-rig';
    const exporter = new GLTFExporter();
    const glb = await exporter.parseAsync(fig.mesh, { binary: true });
    return glb as ArrayBuffer;
  } finally {
    fig.dispose();
  }
}
