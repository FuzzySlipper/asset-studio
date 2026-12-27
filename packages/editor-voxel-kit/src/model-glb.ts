/** A model as a binary glTF 2.0: one mesh with a material for each surface, on a skin with its clips where it moves. */
import { DEFAULT_TEXELS, bakeModel, type PixelPicture } from './bake.js';
import type { SurfaceSetSpec } from './model.js';
import { clipsOf, restOf, rigOf, type Rig } from './motions.js';
import { texelsOf } from './picture-cut.js';
import { encodeRgbPng, joined } from './png.js';
import { linearHex } from './tones.js';
import { boundsOf, type ModelBody } from './voxel-model.js';

export interface GlbOptions {
  /** With a skin, for `media: "model"` figures; a static mesh without. */
  rigged?: boolean;
  /** Pixels across a cube; 4, or as many as its pictures have to show up to 16, where it is not said. */
  texels?: number;
  /** What the model's pictures show, by their names. */
  images?: Readonly<Record<string, PixelPicture>>;
}

export interface ModelGlb {
  bytes: Uint8Array<ArrayBuffer>;
  rigged: boolean;
  triangles: number;
  vertices: number;
  materials: string[];
  joints: string[];
  clips: { name: string; seconds: number }[];
  atlas: [number, number];
  /** East, south and up, in metres. */
  size: [number, number, number];
}

const FLOAT = 5126;
const [ARRAY_BUFFER, ELEMENT_ARRAY_BUFFER] = [34962, 34963];
const NEAREST = 9728;
const CLAMP_TO_EDGE = 33071;

class Binary {
  readonly views: object[] = [];
  readonly accessors: object[] = [];
  private readonly parts: Uint8Array[] = [];
  length = 0;

  view(data: ArrayBufferView, target?: number): number {
    const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    this.views.push({ buffer: 0, byteOffset: this.length, byteLength: bytes.length, ...(target ? { target } : {}) });
    const padding = (4 - (bytes.length % 4)) % 4;
    this.parts.push(bytes, new Uint8Array(padding));
    this.length += bytes.length + padding;
    return this.views.length - 1;
  }

  accessor(data: Float32Array | Uint8Array | Uint16Array | Uint32Array, type: 'SCALAR' | 'VEC2' | 'VEC3' | 'VEC4' | 'MAT4', options: { target?: number; bounds?: boolean } = {}): number {
    const wide = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 }[type];
    const componentType = data instanceof Float32Array ? FLOAT : data instanceof Uint8Array ? 5121 : data instanceof Uint16Array ? 5123 : 5125;
    const edge = (of: (a: number, b: number) => number, from: number) =>
      Array.from({ length: wide }, (_, part) => {
        let most = from;
        for (let at = part; at < data.length; at += wide) most = of(most, data[at]);
        return most;
      });
    this.accessors.push({
      bufferView: this.view(data, options.target),
      componentType,
      count: data.length / wide,
      type,
      ...(options.bounds ? { min: edge(Math.min, Infinity), max: edge(Math.max, -Infinity) } : {}),
    });
    return this.accessors.length - 1;
  }

  bytes(): Uint8Array {
    return joined(this.parts);
  }
}

function materialOf(name: string, set: SurfaceSetSpec | null): { material: object; strong: boolean } {
  const spec = set?.surfaces[name];
  const material: Record<string, unknown> = {
    name,
    pbrMetallicRoughness: { baseColorTexture: { index: 0 }, metallicFactor: spec?.metalness ?? 0, roughnessFactor: spec?.roughness ?? 0.9 },
  };
  if (spec?.glow === undefined && spec?.glow_picture !== true) return { material, strong: false };
  let glow = linearHex(spec.glow, '#ffffff').map((part) => part * (spec.glow_strength ?? 1));
  if (spec.glow_picture) {
    // The picture has the surface's colour in it already, which what glows does not take.
    const tint = linearHex(spec.color, '#ffffff');
    glow = glow.map((part, at) => part / Math.max(tint[at], 0.02));
    material.emissiveTexture = { index: 0 };
  }
  const strength = Math.max(1, ...glow);
  material.emissiveFactor = glow.map((part) => part / strength);
  if (strength > 1) material.extensions = { KHR_materials_emissive_strength: { emissiveStrength: strength } };
  return { material, strong: strength > 1 };
}

function texelsFor(body: ModelBody, images: GlbOptions['images'] = {}): number {
  const wanted = Object.entries(body.pictures ?? {}).map(([name, spec]) => (images[name] ? Math.ceil(texelsOf(body, spec, images[name]) - 0.01) : 0));
  return Math.min(16, Math.max(DEFAULT_TEXELS, ...wanted));
}

/** `pictures` are those of the set's textures, by id; a surface without its picture is one colour. */
export async function modelGlb(body: ModelBody, set: SurfaceSetSpec | null, pictures: Readonly<Record<string, PixelPicture>>, options: GlbOptions = {}): Promise<ModelGlb> {
  if (!body.grid.cells.some(Boolean)) throw new Error(`"${body.id}" has no cubes`);
  const rig: Rig | null = options.rigged ? rigOf(body) : null;
  const baked = bakeModel(body, set, pictures, { texels: options.texels ?? texelsFor(body, options.images), jointOf: rig?.jointOf, images: options.images });
  const binary = new Binary();
  const count = baked.positions.length / 3;
  const attributes: Record<string, number> = {
    POSITION: binary.accessor(baked.positions, 'VEC3', { target: ARRAY_BUFFER, bounds: true }),
    NORMAL: binary.accessor(baked.normals, 'VEC3', { target: ARRAY_BUFFER }),
    TEXCOORD_0: binary.accessor(baked.uvs, 'VEC2', { target: ARRAY_BUFFER }),
  };
  if (rig) {
    const joints = rig.joints.length > 256 ? new Uint16Array(count * 4) : new Uint8Array(count * 4);
    const weights = new Float32Array(count * 4);
    baked.joints.forEach((joint, vertex) => {
      joints[vertex * 4] = joint;
      weights[vertex * 4] = 1;
    });
    attributes.JOINTS_0 = binary.accessor(joints, 'VEC4', { target: ARRAY_BUFFER });
    attributes.WEIGHTS_0 = binary.accessor(weights, 'VEC4', { target: ARRAY_BUFFER });
  }
  const primitives = baked.groups.map(({ indices }, material) => ({
    attributes,
    indices: binary.accessor(count > 65535 ? indices : Uint16Array.from(indices), 'SCALAR', { target: ELEMENT_ARRAY_BUFFER, bounds: true }),
    material,
  }));
  const materials = baked.groups.map(({ surface }) => materialOf(surface, set));
  const { width, height, rgb } = baked.atlas;
  const image = binary.view(await encodeRgbPng(width, height, rgb));

  const document: Record<string, unknown> = {
    asset: { version: '2.0', generator: 'Asset Studio voxel lab' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ name: body.id, mesh: 0 }],
    meshes: [{ name: body.id, primitives }],
    materials: materials.map(({ material }) => material),
    samplers: [{ magFilter: NEAREST, minFilter: NEAREST, wrapS: CLAMP_TO_EDGE, wrapT: CLAMP_TO_EDGE }],
    textures: [{ sampler: 0, source: 0 }],
    images: [{ name: `${body.id}_cubes`, mimeType: 'image/png', bufferView: image }],
  };
  if (materials.some(({ strong }) => strong)) document.extensionsUsed = ['KHR_materials_emissive_strength'];
  const clips = rig ? clipsOf(body, rig).filter((clip) => clip.tracks.length) : [];
  if (rig) {
    document.nodes = [
      ...rig.joints.map(({ name }, joint) => {
        const children = rig.joints.flatMap(({ parent }, at) => (parent === joint ? [at] : []));
        const rest = restOf(rig, joint);
        return { name, ...(rest.some(Boolean) ? { translation: rest } : {}), ...(children.length ? { children } : {}) };
      }),
      { name: `${body.id}_mesh`, mesh: 0, skin: 0 },
    ];
    document.scenes = [{ nodes: [0, rig.joints.length] }];
    const inverse = new Float32Array(rig.joints.length * 16);
    rig.joints.forEach(({ at }, joint) => inverse.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -at[0], -at[1], -at[2], 1], joint * 16));
    document.skins = [{ name: `${body.id}_rig`, joints: rig.joints.map((_, at) => at), skeleton: 0, inverseBindMatrices: binary.accessor(inverse, 'MAT4') }];
    if (clips.length) {
      document.animations = clips.map(({ name, tracks }) => {
        const inputs = new Map<string, number>();
        const samplers = tracks.map(({ path, times, values }) => {
          const key = times.join();
          if (!inputs.has(key)) inputs.set(key, binary.accessor(Float32Array.from(times), 'SCALAR', { bounds: true }));
          return { input: inputs.get(key), interpolation: 'LINEAR', output: binary.accessor(Float32Array.from(values), path === 'rotation' ? 'VEC4' : 'VEC3') };
        });
        return { name, samplers, channels: tracks.map(({ joint, path }, sampler) => ({ sampler, target: { node: joint, path } })) };
      });
    }
  }
  document.accessors = binary.accessors;
  document.bufferViews = binary.views;
  document.buffers = [{ byteLength: binary.length }];

  const text = new TextEncoder().encode(JSON.stringify(document));
  const json = joined([text, new Uint8Array((4 - (text.length % 4)) % 4).fill(0x20)]);
  const header = (words: number[]) => {
    const view = new DataView(new ArrayBuffer(words.length * 4));
    words.forEach((word, at) => view.setUint32(at * 4, word, true));
    return new Uint8Array(view.buffer);
  };
  const bytes = joined([
    header([0x46546c67, 2, 12 + 8 + json.length + 8 + binary.length]),
    header([json.length, 0x4e4f534a]),
    json,
    header([binary.length, 0x004e4942]),
    binary.bytes(),
  ]);
  const bounds = boundsOf(body.grid)!;
  const edges = [0, 1, 2].map((axis) => (bounds.to[axis] - bounds.from[axis]) * body.cube);
  return {
    bytes,
    rigged: Boolean(rig),
    triangles: baked.groups.reduce((sum, { indices }) => sum + indices.length / 3, 0),
    vertices: count,
    materials: baked.groups.map(({ surface }) => surface),
    joints: rig?.joints.map(({ name }) => name) ?? [],
    clips: clips.map(({ name, seconds }) => ({ name, seconds })),
    atlas: [width, height],
    size: [edges[0], edges[2], edges[1]],
  };
}

/** The definition a Rusty Tales module would have for it, with `file` where the module keeps it. */
export function assetEntry(id: string, glb: ModelGlb, file = `meshes/props/${id}.glb`): object {
  if (!glb.rigged) return { type: 'asset', id: `${id}_model`, media: 'mesh', file };
  const names = new Set(glb.clips.map(({ name }) => name));
  const as = (action: string, clip: string, loop = false) => (names.has(clip) ? { [action]: { clip, loop } } : {});
  const others = [...names].filter((name) => !['idle', 'pain', 'death'].includes(name));
  const clips = {
    ...as('idle', 'idle', true),
    ...as('pain', 'pain'),
    ...as('hit', 'pain'),
    ...as('death', 'death'),
    ...as('die', 'death'),
    ...Object.assign({}, ...others.map((name) => as(name, name))),
  };
  return {
    type: 'asset',
    id: `${id}_model`,
    media: 'model',
    file,
    figure: { kind: 'rigged_glb', height: Math.round(glb.size[2] * 1e4) / 1e4, facing: 0, ...(names.size ? { clips } : {}) },
  };
}
