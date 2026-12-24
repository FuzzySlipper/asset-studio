/** Compile a GNM identity into runtime geometry, expression and skin tables.
 * Keep the fitting model, simplifier and painter in Studio. Rust interpolates
 * the samples in logical vertex space before dressing and posing the character.
 */
import { Matrix4 } from 'three';
import { DEFAULT_PARAMS, PARAMS, type HumanParams } from '../src/params';
import { registerExternalBodyPack, unpackExternalBodyPack } from '../src/kernel/metahuman-kernel';
import { GNM_TRIANGLES, planGnmBody, reductionReady } from '../src/kernel/reduction';
import { buildMouthInteriorMesh, EXPRESSION_NAMES } from '../src/kernel/expressions';
import { anatomyFields, DEFAULT_SKIN_STYLE, faceLayerLookup, paintSkin } from '../src/skin/index';

export async function compileGnm(bytes: Uint8Array, params: Partial<HumanParams>) {
  await reductionReady;
  const kernel = registerExternalBodyPack(bytes);
  const raw = unpackExternalBodyPack(bytes);
  const base = { ...DEFAULT_PARAMS, ...params, 'frame.basis': raw.id };
  const body = kernel.evaluateMorph(base);
  const rig = kernel.fitSkeleton(body, base);
  const chunks: Record<string, Uint8Array> = {};
  function add(name: string, data: ArrayBufferView) {
    chunks[name] = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  add('base', body.skinPositions);
  add('regions', raw.regions);
  add('skinTri', Uint16Array.from(raw.skinTri));
  add('skinIdx8', rig.skinIdx8);
  add('skinW8', rig.skinW8);
  const high = kernel.buildSkinGeometry(body, rig, base, 'high');
  const names = kernel.attachExpressions(high, body);
  const nails = kernel.skinLayout().nails;
  for (const level of ['medium', 'low'] as const) {
    const plan = planGnmBody(body, raw.uvMap, raw.uv, raw.tri, GNM_TRIANGLES[level], nails);
    const vertices = plan?.source ?? Uint32Array.from(raw.uvMap, (_, i) => i);
    add(level + '.map', Uint16Array.from(vertices, i => raw.uvMap[i]));
    add(level + '.tri', Uint16Array.from(plan?.indices ?? raw.tri));
    add(level + '.uv', Float32Array.from({ length: vertices.length * 2 }, (_, i) => raw.uv[vertices[i >> 1] * 2 + i % 2]));
    for (const name of EXPRESSION_NAMES) {
      const posed = high.morphAttributes.position![names[name]].array;
      add(level + '.' + name, Int16Array.from({ length: vertices.length * 3 }, (_, i) => {
        const j = vertices[Math.floor(i / 3)] * 3 + i % 3;
        return Math.round((posed[j] - body.renderPositions[j]) * 100000);
      }));
    }
  }
  const mouth = buildMouthInteriorMesh(body, new Matrix4(), body.renderPositions);
  const anchors = (m: typeof body) => Float32Array.from([
    ...m.landmarks.crown, ...m.landmarks.jaw, ...m.landmarks.noseTip,
    ...m.eyeL.center, m.eyeL.radius, ...m.eyeR.center, m.eyeR.radius,
  ]);
  const reference = anchors(body);
  add('face', reference);
  const axes = [];
  // Store sparse offsets in units of 0.02 mm. Only touched vertices
  // participate when a recipe moves a control off its authored value.
  for (const def of PARAMS) {
    if (!('min' in def) || !/^(body|frame|head)\./.test(def.id) || def.id === 'frame.height') continue;
    const center = Number(base[def.id]);
    for (const end of [def.min, def.max]) {
      if (end === center) continue;
      const sample = kernel.evaluateMorph({ ...base, [def.id]: end });
      const ids: number[] = [], delta: number[] = [];
      for (let i = 0; i < body.skinPositions.length; i += 3) {
        const first = delta.length;
        for (let j = i; j < i + 3; j++) {
          delta.push(Math.round((sample.skinPositions[j] - body.skinPositions[j]) * 50000));
        }
        if (delta[first] || delta[first + 1] || delta[first + 2]) ids.push(i / 3);
        else delta.length = first;
      }
      if (!ids.length) continue;
      const key = 'axis' + axes.length;
      add(key + '.ids', Uint16Array.from(ids));
      add(key + '.delta', Int16Array.from(delta));
      add(key + '.face', anchors(sample).map((v, i) => v - reference[i]));
      axes.push({ id: def.id, center, end });
    }
  }
  const size = 512;
  const fields = anatomyFields(base, { scales: DEFAULT_SKIN_STYLE.fieldScales, aoDirections: 32, aoSize: 256 });
  for (const muscle of [0, 1]) {
    add('paint' + muscle, paintSkin({ ...base, 'body.fat': 0, 'body.muscle': muscle, 'body.heroicMuscle': 0 },
      { size, fields, seed: 1, underwear: 'briefs' }).rgb);
  }
  const face = faceLayerLookup(base, size)!;
  add('donor', Uint16Array.from(face.uv, v => Math.round((v + .5) * 65535 / size)));
  add('fade', Uint8Array.from(face.opacity, v => Math.round(v * 255)));
  const meta = {
    id: raw.id, height: base['frame.height'], bones: rig.bones, axes, size,
    tone: DEFAULT_SKIN_STYLE.ramp[Math.floor(DEFAULT_SKIN_STYLE.ramp.length * .6)],
    mouth: { center_world: mouth.position.toArray(), radius: mouth.scale.toArray() },
  };
  return { meta, chunks, base, body };
}
