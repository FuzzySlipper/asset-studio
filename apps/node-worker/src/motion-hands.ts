import fs from 'node:fs';
import path from 'node:path';
import { parseGlb } from '@asset-studio/core';
import { packGlbBinary } from '@asset-studio/parabot';
import {
  animateHandLayer,
  bindHandLayer,
  extractSkeletonFromGlbScene,
  loadGlbAsset,
  type HandKey,
  type HandTimeline,
  type FingerLocks,
} from '@asset-studio/motion';

type Timeline = Omit<HandTimeline, 'keys'> & { keys: (HandKey & { rig?: string })[] };
interface Layer {
  schema: 'hand-layer/1';
  fps?: number;
  left?: Timeline;
  right?: Timeline;
}

// Append only new rotation data. Keep original accessor bytes, interpolation,
// prop and camera channels, extras, skins, materials, and unrelated clips.
export async function bakeHandOverlay(params: Record<string, unknown>) {
  const file = String(params.layer),
    out = String(params.out);
  const spec: Layer = JSON.parse(fs.readFileSync(file, 'utf8'));
  const source = new Uint8Array(fs.readFileSync(String(params.inGlb))).buffer;
  const { json, bin } = parseGlb(source);
  const loaded = await loadGlbAsset(source);
  const rig = extractSkeletonFromGlbScene(loaded.scene, loaded.skeletons, loaded.animations);
  const index = json.animations?.findIndex((a) => a.name === params.clip) ?? -1;
  const original = json.animations?.[index];
  // A typo mustn't silently produce a successful copy with no animation.
  if (!original || !rig)
    throw new Error('motion hands: no matching clip or articulated skeleton for ' + params.clip);
  if (spec.schema !== 'hand-layer/1' || !(spec.left?.keys.length || spec.right?.keys.length))
    throw new Error('motion hands: expected hand-layer/1 with left.keys or right.keys');
  const variant = String(params.as ?? '');
  // Duplicate names would hide one of the clips in name-based players.
  if (variant && json.animations!.some((a) => a.name === variant))
    throw new Error('motion hands: clip already exists: ' + variant);
  const target = {
    ...original,
    name: variant || original.name,
    channels: [...original.channels],
    samplers: [...original.samplers],
  };
  const clip = loaded.animations[index].clone();
  const keys = [...(spec.left?.keys ?? []), ...(spec.right?.keys ?? [])];
  // Allow a new gesture to hold the final pose of a shorter base idle.
  if (variant) clip.duration = Math.max(clip.duration, ...keys.map((k) => k.time));
  // Bad clocks can otherwise be clamped onto the last frame, losing the action.
  if (keys.some((k) => !Number.isFinite(k.time) || k.time < 0 || k.time > clip.duration + 1e-5))
    throw new Error('motion hands: key times must be seconds within the clip. Use --as to extend a held pose.');
  const nodes = new Map(json.nodes!.map((n, i) => [n.name, i]));
  const chunks: Uint8Array[] = [bin];
  let length = bin.byteLength;
  function append(values: Float32Array, clock = false) {
    const bytes = new Uint8Array(values.buffer, values.byteOffset, values.byteLength);
    const bufferView = json.bufferViews!.push({ buffer: 0, byteOffset: length, byteLength: bytes.length }) - 1;
    chunks.push(bytes);
    length += bytes.length;
    return (
      json.accessors!.push({
        bufferView,
        componentType: 5126,
        ...(clock
          ? { type: 'SCALAR' as const, count: values.length, min: [values[0]], max: [values[values.length - 1]] }
          : { type: 'VEC4' as const, count: values.length / 4 }),
      }) - 1
    );
  }
  let tracks = 0;
  for (const side of ['L', 'R'] as const) {
    const timeline = side === 'L' ? spec.left : spec.right;
    if (!timeline?.keys.length) continue;
    const layer = bindHandLayer(rig.rootObject, rig.skeleton, side);
    const digits = layer.digits.filter((d) => !timeline.digits || timeline.digits.includes(d.finger));
    if (!digits.length) throw new Error('motion hands: no matching finger joints on ' + side);
    const keys = timeline.keys.map((key) => {
      if (!key.rig) return key;
      const data = JSON.parse(fs.readFileSync(path.resolve(path.dirname(file), key.rig), 'utf8'));
      const grip: FingerLocks = data.fingerQuaternions;
      // Don't relax a tool hand if the provided fit is for the other side.
      if (!digits.every((d) => grip?.[d.boneName]?.length === 4))
        throw new Error('motion hands: incomplete ' + side + ' grip in ' + key.rig);
      return { ...key, grip };
    });
    const result = animateHandLayer(clip, layer, { keys, digits: timeline.digits }, spec.fps);
    let input: number | undefined;
    for (const digit of digits) {
      const node = nodes.get(digit.boneName)!;
      const track = result.tracks.find((t) => t.name === digit.boneName + '.quaternion')!;
      // Invalid quaternions would poison interpolation of the entire action.
      if (node === undefined || !track.values.every(Number.isFinite))
        throw new Error('motion hands: cannot bake ' + digit.boneName);
      input ??= append(track.times, true);
      const sampler = target.samplers.push({ input, output: append(track.values), interpolation: 'LINEAR' }) - 1;
      const channel = target.channels.findIndex((c) => c.target.node === node && c.target.path === 'rotation');
      if (channel >= 0) target.channels[channel] = { ...target.channels[channel], sampler };
      else target.channels.push({ sampler, target: { node, path: 'rotation' } });
      tracks++;
    }
  }
  if (variant) json.animations!.push(target);
  else json.animations![index] = target;
  json.buffers![0].byteLength = length;
  const bytes = packGlbBinary(json, Buffer.concat(chunks));
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, new Uint8Array(bytes));
  return { out, clip: target.name, tracks, duration: clip.duration };
}
