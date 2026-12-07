import { describe, expect, it } from 'vitest';
import {
  extractComfyMetadata,
  inspectGlb,
  isGlbBuffer,
  isRvdtmBuffer,
  parseGlb,
  parseRvdtmContainer,
  readGlbAccessorAsFloat32,
  readGlbIndices,
  resolveEngineVdtmBundle,
  RVDTM_MAGIC,
  type EngineVdtmManifest,
} from '../src/index.js';

function makePngWithTextChunk(type: 'tEXt' | 'iTXt', key: string, value: string): ArrayBuffer {
  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const enc = new TextEncoder();
  const keyBytes = enc.encode(key);
  const valBytes = enc.encode(value);
  let payload: Uint8Array;
  if (type === 'tEXt') {
    payload = new Uint8Array(keyBytes.length + 1 + valBytes.length);
    payload.set(keyBytes, 0);
    payload[keyBytes.length] = 0;
    payload.set(valBytes, keyBytes.length + 1);
  } else {
    // key \0 compFlag(0) compMethod(0) lang \0 transKey \0 text
    payload = new Uint8Array(keyBytes.length + 5 + valBytes.length);
    payload.set(keyBytes, 0);
    payload[keyBytes.length] = 0;
    payload[keyBytes.length + 1] = 0;
    payload[keyBytes.length + 2] = 0;
    payload[keyBytes.length + 3] = 0;
    payload[keyBytes.length + 4] = 0;
    payload.set(valBytes, keyBytes.length + 5);
  }

  const chunk = new Uint8Array(12 + payload.length);
  const dv = new DataView(chunk.buffer);
  dv.setUint32(0, payload.length, false);
  chunk.set(enc.encode(type), 4);
  chunk.set(payload, 8);

  const iend = new Uint8Array([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0, 0, 0, 0]);
  const out = new Uint8Array(sig.length + chunk.length + iend.length);
  out.set(sig, 0);
  out.set(chunk, sig.length);
  out.set(iend, sig.length + chunk.length);
  return out.buffer;
}

function makeMinimalGlb(): ArrayBuffer {
  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const indices = new Uint16Array([0, 1, 2]);
  const binLen = positions.byteLength + indices.byteLength + 2; // pad to 4 bytes
  const bin = new Uint8Array(binLen);
  bin.set(new Uint8Array(positions.buffer), 0);
  bin.set(new Uint8Array(indices.buffer), positions.byteLength);

  const doc = {
    asset: { version: '2.0', generator: 'asset-studio-test' },
    meshes: [
      {
        name: 'tri',
        primitives: [{ attributes: { POSITION: 0 }, indices: 1 }],
      },
    ],
    nodes: [{ name: 'root', mesh: 0 }, { name: 'pelvis' }],
    skins: [{ name: 'rig', joints: [1] }],
    animations: [{ name: 'idle', channels: [], samplers: [] }],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] },
      { bufferView: 1, componentType: 5123, count: 3, type: 'SCALAR' },
    ],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: positions.byteLength },
      { buffer: 0, byteOffset: positions.byteLength, byteLength: indices.byteLength },
    ],
    buffers: [{ byteLength: bin.byteLength }],
  };

  let jsonBytes = new TextEncoder().encode(JSON.stringify(doc));
  const jsonPad = (4 - (jsonBytes.length % 4)) % 4;
  if (jsonPad > 0) {
    const padded = new Uint8Array(jsonBytes.length + jsonPad);
    padded.set(jsonBytes);
    padded.fill(0x20, jsonBytes.length);
    jsonBytes = padded;
  }

  const totalLen = 12 + 8 + jsonBytes.length + 8 + bin.length;
  const out = new ArrayBuffer(totalLen);
  const dv = new DataView(out);
  const u8 = new Uint8Array(out);
  dv.setUint32(0, 0x46546c67, true);
  dv.setUint32(4, 2, true);
  dv.setUint32(8, totalLen, true);
  dv.setUint32(12, jsonBytes.length, true);
  dv.setUint32(16, 0x4e4f534a, true);
  u8.set(jsonBytes, 20);
  const binOff = 20 + jsonBytes.length;
  dv.setUint32(binOff, bin.length, true);
  dv.setUint32(binOff + 4, 0x004e4942, true);
  u8.set(bin, binOff + 8);
  return out;
}

describe('@asset-studio/core', () => {
  it('extracts ComfyUI prompt, negative prompt, seed, model, and LoRAs from PNG tEXt', () => {
    const graph = {
      '1': { class_type: 'UNETLoader', inputs: { unet_name: 'krea2_turbo.safetensors' } },
      '2': { class_type: 'LoraLoader', inputs: { lora_name: 'dark_fantasy.safetensors', strength_model: 0.75 } },
      '3': { class_type: 'CLIPTextEncode', inputs: { text: 'painted paladin full body' } },
      '4': { class_type: 'CLIPTextEncode', inputs: { text: 'blurry, lowres' } },
      '5': {
        class_type: 'KSampler',
        inputs: {
          positive: ['3', 0],
          negative: ['4', 0],
          seed: 424242,
          steps: 20,
          cfg: 4.5,
          sampler_name: 'euler',
          scheduler: 'simple',
        },
      },
    };
    const png = makePngWithTextChunk('tEXt', 'prompt', JSON.stringify(graph));
    const meta = extractComfyMetadata(png);
    expect(meta.detected).toBe(true);
    expect(meta.prompt).toBe('painted paladin full body');
    expect(meta.negativePrompt).toBe('blurry, lowres');
    expect(meta.seed).toBe('424242');
    expect(meta.model).toBe('krea2_turbo.safetensors');
    expect(meta.steps).toBe(20);
    expect(meta.cfg).toBe(4.5);
    expect(meta.loras).toEqual(['dark_fantasy.safetensors (0.75)']);
  });

  it('parses and inspects binary GLB files with zero external deps', () => {
    const buf = makeMinimalGlb();
    expect(isGlbBuffer(buf)).toBe(true);
    const parsed = parseGlb(buf);
    const pos = readGlbAccessorAsFloat32(parsed, 0);
    const idx = readGlbIndices(parsed, 1);
    expect(Array.from(pos)).toEqual([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    expect(Array.from(idx)).toEqual([0, 1, 2]);

    const summary = inspectGlb(buf);
    expect(summary.meshCount).toBe(1);
    expect(summary.vertexCount).toBe(3);
    expect(summary.triangleCount).toBe(1);
    expect(summary.jointNames).toEqual(['pelvis']);
    expect(summary.animationNames).toEqual(['idle']);
    expect(summary.boundsMax).toEqual([1, 1, 0]);
  });

  it('parses minimal binary .rvdtm v1 container', () => {
    const vtx = new Uint8Array(32 * 3);
    const idx = new Uint16Array([0, 1, 2]);
    const idxBytes = new Uint8Array(idx.buffer);
    const blob = new Uint8Array(vtx.length + idxBytes.length);
    blob.set(vtx, 0);
    blob.set(idxBytes, vtx.length);

    const header = {
      name: 'test_guard',
      vertex_count: 3,
      index_count: 3,
      tex_width: 64,
      tex_height: 64,
      depth_width: 64,
      depth_height: 64,
      bone_names: ['pelvis', 'spine1', 'spine2', 'head'],
      bone_parents: [-1, 0, 1, 2],
      vertices_chunk: { offset: 0, length: vtx.length },
      indices_chunk: { offset: vtx.length, length: idxBytes.length },
      views: [],
      view_color_chunks: [],
      view_depth_chunks: [],
    };
    const headerBytes = new TextEncoder().encode(JSON.stringify(header));
    const buf = new ArrayBuffer(16 + headerBytes.length + blob.length);
    const u8 = new Uint8Array(buf);
    const dv = new DataView(buf);
    u8.set(RVDTM_MAGIC, 0);
    dv.setUint32(8, headerBytes.length, true);
    dv.setUint32(12, blob.length, true);
    u8.set(headerBytes, 16);
    u8.set(blob, 16 + headerBytes.length);

    expect(isRvdtmBuffer(buf)).toBe(true);
    const parsed = parseRvdtmContainer(buf);
    expect(parsed.header.name).toBe('test_guard');
    expect(parsed.boneCount).toBe(4);
    expect(Array.from(parsed.indices)).toEqual([0, 1, 2]);
  });

  it('resolves rvdtm-engine-v1 bundle paths relative to manifest URL', () => {
    const manifest: EngineVdtmManifest = {
      format: 'rvdtm-engine-v1',
      mesh: 'bone_guard.vdtm.glb',
      color: 'bone_guard.vdtm_color.png',
      depth: 'bone_guard.vdtm_depth.png',
      fallback: 'bone_guard.vdtm_fallback.png',
      height_m: 1.67,
      views: 24,
      grid: [6, 4],
      yaw0_deg: 0,
      yaw_step_deg: -15,
      pitch_deg: 25,
      target: [0, 0.85, 0],
      ortho_scale: 2.02,
      uv_min: [0.26, 0.07],
      uv_max: [0.73, 0.99],
      z_min: -1.5,
      z_max: 1.5,
      bbox_min: [-0.4, 0, -0.2],
      bbox_max: [0.4, 1.67, 0.2],
      bbox_span: 1.67,
      wardrobe: { outfit: { plate: 'bone_guard_plate.vdtm' } },
    };
    const resolved = resolveEngineVdtmBundle(manifest, 'http://localhost:4173/api/asset/wizardry-art/puppets/bone_guard.vdtm');
    expect(resolved.meshUrl).toBe('http://localhost:4173/api/asset/wizardry-art/puppets/bone_guard.vdtm.glb');
    expect(resolved.wardrobe.outfit.plate).toBe('http://localhost:4173/api/asset/wizardry-art/puppets/bone_guard_plate.vdtm');
  });
});
