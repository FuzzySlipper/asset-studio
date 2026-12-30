import fs from 'node:fs';
import path from 'node:path';
import { parseGlb, type GltfAnimation } from '@asset-studio/core';
import { packGlbBinary } from '@asset-studio/parabot';
import { AnimationClip, PropertyBinding } from 'three';
import {
  auditHandIntents,
  extractSkeletonFromGlbScene,
  loadGlbAsset,
  stitchClipsSequence,
  validateMotionSequenceSpec,
  type HandIntentReport,
} from '@asset-studio/motion';

const fields = {
  position: 'translation',
  quaternion: 'rotation',
  scale: 'scale',
  morphTargetInfluences: 'weights',
} as const;

// Append sampler data to a copy of the original GLB. Keep meshes, bind
// matrices, images, materials, names and hierarchy byte-for-byte in place.
export function writeSequenceClips(source: ArrayBuffer, clips: AnimationClip[]) {
  const { json, bin } = parseGlb(source);
  const nodes = new Map<string, number>();
  for (const [i, node] of json.nodes!.entries())
    if (node.name) {
      const base = PropertyBinding.sanitizeNodeName(node.name);
      let name = base;
      for (let j = 1; nodes.has(name); j++) name = base + '_' + j;
      nodes.set(name, i);
    }
  const chunks = [bin];
  let length = bin.byteLength;
  function append(values: Float32Array, n: number, clock = false) {
    const bytes = new Uint8Array(values.buffer, values.byteOffset, values.byteLength);
    const view = json.bufferViews!.push({ buffer: 0, byteOffset: length, byteLength: bytes.length }) - 1;
    chunks.push(bytes);
    length += bytes.length;
    return (
      json.accessors!.push({
        bufferView: view,
        componentType: 5126,
        type: n === 4 ? 'VEC4' : n === 3 ? 'VEC3' : 'SCALAR',
        count: values.length / n,
        ...(clock ? { min: [values[0]], max: [values[values.length - 1]] } : {}),
      }) - 1
    );
  }
  json.animations = clips.map((clip) => {
    const out: GltfAnimation = { name: clip.name, channels: [], samplers: [] };
    const clocks = new Map<Float32Array, number>();
    for (const tr of clip.tracks) {
      const j = tr.name.lastIndexOf('.');
      const node = nodes.get(tr.name.slice(0, j)),
        field = fields[tr.name.slice(j + 1) as keyof typeof fields];
      // A skipped or non-finite channel can silently lose the prop or the
      // grasp that was verified on the source rig.
      if (node === undefined || !field || !tr.values.every(Number.isFinite))
        throw new Error('Cannot write sequence channel ' + tr.name);
      let input = clocks.get(tr.times);
      if (input === undefined) {
        input = append(tr.times, 1, true);
        clocks.set(tr.times, input);
      }
      const output = append(tr.values, field === 'weights' ? 1 : tr.getValueSize());
      const sampler = out.samplers.push({ input, output, interpolation: 'LINEAR' }) - 1;
      out.channels.push({ sampler, target: { node, path: field } });
    }
    return out;
  });
  json.buffers![0].byteLength = length;
  return packGlbBinary(json, Buffer.concat(chunks));
}

export async function bakeMotionSequence(params: Record<string, unknown>) {
  const file = String(params.sequence),
    out = String(params.out);
  const validation = validateMotionSequenceSpec(JSON.parse(fs.readFileSync(file, 'utf8')));
  if (!validation.spec) throw new Error(validation.errors.join(', '));
  const spec = validation.spec;
  const glb = params.inGlb
    ? String(params.inGlb)
    : spec.glb
      ? path.resolve(path.dirname(file), spec.glb)
      : undefined;
  // Applying channels to the wrong hierarchy can lose object attachments.
  if (!glb || spec.segments.some((s) => s.glb && path.resolve(path.dirname(file), s.glb) !== glb))
    throw new Error('motion sequence needs one source GLB. Set glb or pass --glb. Merge separate packs first.');
  // The output has only the finished action. Never replace its sources.
  if (path.resolve(out) === path.resolve(glb) || path.resolve(out) === path.resolve(file))
    throw new Error('motion sequence needs a separate output file to preserve the source actions');
  const source = new Uint8Array(fs.readFileSync(glb)).buffer;
  const asset = await loadGlbAsset(source);
  const rig = extractSkeletonFromGlbScene(asset.scene, asset.skeletons, asset.animations);
  const intents: HandIntentReport[] = [];
  const clip = stitchClipsSequence(
    new Map(asset.animations.map((c) => [c.name, c])),
    spec,
    rig ? { root: rig.rootObject, skeleton: rig.skeleton, onReport: (rows) => intents.push(...rows) } : undefined,
  );
  const data = writeSequenceClips(source, [clip]);
  const sampleHz = Math.max(120, 2 * (spec.fps ?? 30));
  const delivered = intents.length ? await loadGlbAsset(data) : undefined;
  const checked = delivered
    ? auditHandIntents(delivered.scene, delivered.animations[0], intents, sampleHz)
    : intents;
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, new Uint8Array(data));
  return {
    clip: clip.name,
    duration: clip.duration,
    tracks: clip.tracks.length,
    out,
    intents: checked,
    sampleHz,
    maxTargetErrorMm: Math.max(0, ...intents.map((i) => i.maxTargetErrorMm)),
  };
}
