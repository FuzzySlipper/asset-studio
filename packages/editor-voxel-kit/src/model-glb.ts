/** A model as a binary glTF 2.0: one mesh with a material for each surface, on a skin with its clips where it moves. */
import { DEFAULT_TEXELS, bakeModel, type PixelPicture } from './bake.js';
import type { SurfaceSetSpec } from './model.js';
import { clipsOf, restOf, rigOf, type Rig } from './motions.js';
import { texelsOf } from './picture-cut.js';
import { encodeRgbPng, encodeRgbaPng, joined } from './png.js';
import { linearHex } from './tones.js';
import {
  buildFoliageCards,
  buildGroundSkirt,
  dilatePictureRgb,
  extractAnchorClumps,
  pruneFloatingVoxels,
  resolveFoliageClumps,
  shadeWoodVertices,
  type FoliageLayerSpec,
  type GroundSkirtSpec,
  type ResolvedClump,
  type WoodExportSpec,
} from './tree-foliage.js';
import { resolveSlopes } from './slopes.js';
import { boundsOf, type ModelBody } from './voxel-model.js';

export interface GlbOptions {
  /** With a skin, for `media: "model"` figures; a static mesh without. */
  rigged?: boolean;
  /** Pixels across a cube; 4, or as many as its pictures have to show up to 16, where it is not said. */
  texels?: number;
  /** What the model's pictures show, by their names. */
  images?: Readonly<Record<string, PixelPicture>>;
  /** Optional wood shading / floating-voxel pruning overrides (merged over body.wood). */
  wood?: WoodExportSpec;
  /** Optional pixel-art foliage-card canopy layer (merged over body.foliage). */
  foliage?: FoliageLayerSpec;
  /** Decoded pixel-art foliage atlas PNG matching foliage.atlas. */
  foliageAtlas?: PixelPicture;
  /** Optional organic ground skirt spec (merged over body.groundSkirt). */
  groundSkirt?: GroundSkirtSpec;
  /** Optional custom RGBA texture PNG for ground skirt. */
  groundSkirtTexture?: PixelPicture;
  /** When true (e.g. `build-tree`), fill missing wood shading/pruning fields with tree defaults without overriding authored body.wood. */
  treeMode?: boolean;
}

export interface ModelGlb {
  bytes: Uint8Array<ArrayBuffer>;
  rigged: boolean;
  triangles: number;
  vertices: number;
  primitives: number;
  materials: string[];
  joints: string[];
  clips: { name: string; seconds: number }[];
  atlas: [number, number];
  /** East, south and up, in metres. */
  size: [number, number, number];
  /** Count of disconnected floating voxels pruned when prune_floating was enabled. */
  prunedVoxels?: number;
  /** Count of foliage leaf-spray cards generated in Primitive 1. */
  foliageCards?: number;
  /** Count of cubes resolved to 45° slope or corner shapes. */
  slopedCubes?: number;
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

  const foliageSpec: FoliageLayerSpec | undefined = body.foliage || options.foliage ? { ...body.foliage, ...options.foliage } as FoliageLayerSpec : undefined;
  const skirtSpec: GroundSkirtSpec | undefined = body.groundSkirt || options.groundSkirt ? { ...body.groundSkirt, ...options.groundSkirt } : undefined;
  const defaultWood: WoodExportSpec | undefined = options.treeMode
    ? { prune_floating: true, outward_normal_blend: 0.55, root_heel_ao: 0.68, under_canopy_ao: 0.62 }
    : foliageSpec
      ? { prune_floating: true }
      : undefined;
  const woodSpec: WoodExportSpec | undefined =
    defaultWood || body.wood || options.wood
      ? {
          ...defaultWood,
          ...body.wood,
          ...options.wood,
        }
      : undefined;

  let workBody = body;
  let extractedClumps: ResolvedClump[] = [];
  if (foliageSpec?.anchor_marks?.length) {
    const res = extractAnchorClumps(workBody, foliageSpec.anchor_marks);
    workBody = res.body;
    extractedClumps = res.clumps;
  }
  let prunedVoxels = 0;
  if (woodSpec?.prune_floating) {
    const res = pruneFloatingVoxels(workBody);
    workBody = res.body;
    prunedVoxels = res.pruned;
  }
  if (!workBody.grid.cells.some(Boolean)) throw new Error(`"${body.id}" has no cubes left after pruning`);

  const clumps = foliageSpec ? resolveFoliageClumps(workBody, foliageSpec, extractedClumps) : [];
  const useWoodShading = Boolean(
    woodSpec &&
      ((woodSpec.outward_normal_blend ?? 0) > 0 ||
        woodSpec.root_heel_ao !== undefined ||
        woodSpec.under_canopy_ao !== undefined ||
        foliageSpec !== undefined),
  );

  const rig: Rig | null = options.rigged ? rigOf(workBody) : null;
  const resolvedShapes = resolveSlopes(workBody);
  const slopedCubes = resolvedShapes ? resolvedShapes.reduce((sum, s) => sum + (s !== 0 ? 1 : 0), 0) : 0;
  const baked = bakeModel(workBody, set, pictures, {
    texels: options.texels ?? texelsFor(workBody, options.images),
    jointOf: rig?.jointOf,
    images: options.images,
    // Keep exposed faces unmerged (or capped at 2) when wood outward normals / per-vertex AO shading are active
    // so curved trunk shading and canopy AO stay smooth across micro-voxels.
    maxRun: useWoodShading ? 2 : undefined,
  });
  const binary = new Binary();
  const count = baked.positions.length / 3;
  let woodNormals = baked.normals;
  let woodColors: Float32Array | null = null;
  if (useWoodShading && woodSpec) {
    const shaded = shadeWoodVertices(baked.positions, baked.normals, workBody, woodSpec, clumps);
    woodNormals = shaded.normals;
    woodColors = shaded.colors;
  }
  const attributes: Record<string, number> = {
    POSITION: binary.accessor(baked.positions, 'VEC3', { target: ARRAY_BUFFER, bounds: true }),
    NORMAL: binary.accessor(woodNormals, 'VEC3', { target: ARRAY_BUFFER }),
    TEXCOORD_0: binary.accessor(baked.uvs, 'VEC2', { target: ARRAY_BUFFER }),
  };
  if (woodColors) {
    attributes.COLOR_0 = binary.accessor(woodColors, 'VEC4', { target: ARRAY_BUFFER });
  }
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
  const primitives: Record<string, unknown>[] = baked.groups.map(({ indices }, material) => ({
    attributes,
    indices: binary.accessor(count > 65535 ? indices : Uint16Array.from(indices), 'SCALAR', { target: ELEMENT_ARRAY_BUFFER, bounds: true }),
    material,
  }));
  const materials = baked.groups.map(({ surface }) => materialOf(surface, set));
  const materialNames = baked.groups.map(({ surface }) => surface);
  const { width, height, rgb } = baked.atlas;
  const image = binary.view(await encodeRgbPng(width, height, rgb));
  const imagesArr: object[] = [{ name: `${body.id}_cubes`, mimeType: 'image/png', bufferView: image }];
  const texturesArr: object[] = [{ sampler: 0, source: 0 }];

  let totalVertices = count;
  let totalTriangles = baked.groups.reduce((sum, { indices }) => sum + indices.length / 3, 0);
  let foliageCards = 0;

  // Track full mesh bounds across all primitives (wood + foliage cards + ground skirt).
  const minPos: [number, number, number] = [Infinity, Infinity, Infinity];
  const maxPos: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  const expandBounds = (pos: Float32Array) => {
    for (let i = 0; i < pos.length; i += 3) {
      for (let k = 0; k < 3; k += 1) {
        if (pos[i + k] < minPos[k]) minPos[k] = pos[i + k];
        if (pos[i + k] > maxPos[k]) maxPos[k] = pos[i + k];
      }
    }
  };
  expandBounds(baked.positions);

  // Primitive 1: cascading or domed pixel-art leaf-spray foliage cards (strictly matte alpha-masked).
  if (foliageSpec && clumps.length > 0) {
    const rawAtlas = options.foliageAtlas;
    if (!rawAtlas) {
      throw new Error(`"${body.id}": foliage atlas "${foliageSpec.atlas}" was not provided`);
    }
    const atlasPic = foliageSpec.dilate_rgb === false ? rawAtlas : dilatePictureRgb(rawAtlas, 128);
    const cards = buildFoliageCards(clumps, foliageSpec, atlasPic.width, atlasPic.height);
    if (cards.indices.length > 0) {
      const fVerts = cards.positions.length / 3;
      const fAttrs: Record<string, number> = {
        POSITION: binary.accessor(cards.positions, 'VEC3', { target: ARRAY_BUFFER, bounds: true }),
        NORMAL: binary.accessor(cards.normals, 'VEC3', { target: ARRAY_BUFFER }),
        TEXCOORD_0: binary.accessor(cards.uvs, 'VEC2', { target: ARRAY_BUFFER }),
        COLOR_0: binary.accessor(cards.colors, 'VEC4', { target: ARRAY_BUFFER }),
      };
      if (rig) {
        const joints = rig.joints.length > 256 ? new Uint16Array(fVerts * 4) : new Uint8Array(fVerts * 4);
        const weights = new Float32Array(fVerts * 4);
        for (let v = 0; v < fVerts; v += 1) weights[v * 4] = 1;
        fAttrs.JOINTS_0 = binary.accessor(joints, 'VEC4', { target: ARRAY_BUFFER });
        fAttrs.WEIGHTS_0 = binary.accessor(weights, 'VEC4', { target: ARRAY_BUFFER });
      }
      const fImgIdx = imagesArr.length;
      const fTexIdx = texturesArr.length;
      const fMatIdx = materials.length;
      const fImgView = binary.view(await encodeRgbaPng(atlasPic.width, atlasPic.height, atlasPic.data));
      imagesArr.push({ name: `${body.id}_foliage`, mimeType: 'image/png', bufferView: fImgView });
      texturesArr.push({ sampler: 0, source: fImgIdx });
      materials.push({
        strong: false,
        material: {
          name: 'foliage',
          alphaMode: 'MASK',
          alphaCutoff: foliageSpec.alpha_cutoff ?? 0.5,
          doubleSided: true,
          pbrMetallicRoughness: {
            baseColorTexture: { index: fTexIdx },
            roughnessFactor: 1.0,
            metallicFactor: 0.0,
          },
        },
      });
      materialNames.push('foliage');
      primitives.push({
        attributes: fAttrs,
        indices: binary.accessor(fVerts > 65535 ? cards.indices : Uint16Array.from(cards.indices), 'SCALAR', { target: ELEMENT_ARRAY_BUFFER, bounds: true }),
        material: fMatIdx,
      });
      totalVertices += fVerts;
      totalTriangles += cards.indices.length / 3;
      foliageCards = cards.cardCount ?? 0;
      expandBounds(cards.positions);
    }
  }

  // Optional Primitive 2: organic radial root-shadow / wildflower-tuft ground skirt.
  if (skirtSpec && skirtSpec.enabled !== false) {
    const { mesh: skirtMesh, texture: skirtTex } = buildGroundSkirt(skirtSpec, options.groundSkirtTexture);
    const sVerts = skirtMesh.positions.length / 3;
    const sAttrs: Record<string, number> = {
      POSITION: binary.accessor(skirtMesh.positions, 'VEC3', { target: ARRAY_BUFFER, bounds: true }),
      NORMAL: binary.accessor(skirtMesh.normals, 'VEC3', { target: ARRAY_BUFFER }),
      TEXCOORD_0: binary.accessor(skirtMesh.uvs, 'VEC2', { target: ARRAY_BUFFER }),
      COLOR_0: binary.accessor(skirtMesh.colors, 'VEC4', { target: ARRAY_BUFFER }),
    };
    if (rig) {
      const joints = rig.joints.length > 256 ? new Uint16Array(sVerts * 4) : new Uint8Array(sVerts * 4);
      const weights = new Float32Array(sVerts * 4);
      for (let v = 0; v < sVerts; v += 1) weights[v * 4] = 1;
      sAttrs.JOINTS_0 = binary.accessor(joints, 'VEC4', { target: ARRAY_BUFFER });
      sAttrs.WEIGHTS_0 = binary.accessor(weights, 'VEC4', { target: ARRAY_BUFFER });
    }
    const sImgIdx = imagesArr.length;
    const sTexIdx = texturesArr.length;
    const sMatIdx = materials.length;
    const sImgView = binary.view(await encodeRgbaPng(skirtTex.width, skirtTex.height, skirtTex.data));
    imagesArr.push({ name: `${body.id}_ground_skirt`, mimeType: 'image/png', bufferView: sImgView });
    texturesArr.push({ sampler: 0, source: sImgIdx });
    materials.push({
      strong: false,
      material: {
        name: 'ground_skirt',
        alphaMode: 'MASK',
        alphaCutoff: 0.5,
        doubleSided: true,
        pbrMetallicRoughness: {
          baseColorTexture: { index: sTexIdx },
          roughnessFactor: 1.0,
          metallicFactor: 0.0,
        },
      },
    });
    materialNames.push('ground_skirt');
    primitives.push({
      attributes: sAttrs,
      indices: binary.accessor(Uint16Array.from(skirtMesh.indices), 'SCALAR', { target: ELEMENT_ARRAY_BUFFER, bounds: true }),
      material: sMatIdx,
    });
    totalVertices += sVerts;
    totalTriangles += skirtMesh.indices.length / 3;
    expandBounds(skirtMesh.positions);
  }

  const document: Record<string, unknown> = {
    asset: { version: '2.0', generator: 'Asset Studio voxel lab' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ name: body.id, mesh: 0 }],
    meshes: [{ name: body.id, primitives }],
    materials: materials.map(({ material }) => material),
    samplers: [{ magFilter: NEAREST, minFilter: NEAREST, wrapS: CLAMP_TO_EDGE, wrapT: CLAMP_TO_EDGE }],
    textures: texturesArr,
    images: imagesArr,
  };
  if (materials.some(({ strong }) => strong)) document.extensionsUsed = ['KHR_materials_emissive_strength'];
  const clips = rig ? clipsOf(workBody, rig).filter((clip) => clip.tracks.length) : [];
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
  const bounds = boundsOf(workBody.grid)!;
  const woodEdges = [0, 1, 2].map((axis) => (bounds.to[axis] - bounds.from[axis]) * workBody.cube);
  const size: [number, number, number] =
    foliageCards > 0 || (skirtSpec && skirtSpec.enabled !== false)
      ? [maxPos[0] - minPos[0], maxPos[2] - minPos[2], maxPos[1] - minPos[1]]
      : [woodEdges[0], woodEdges[2], woodEdges[1]];
  return {
    bytes,
    rigged: Boolean(rig),
    triangles: totalTriangles,
    vertices: totalVertices,
    primitives: primitives.length,
    materials: materialNames,
    joints: rig?.joints.map(({ name }) => name) ?? [],
    clips: clips.map(({ name, seconds }) => ({ name, seconds })),
    atlas: [width, height],
    size,
    ...(prunedVoxels > 0 ? { prunedVoxels } : {}),
    ...(foliageCards > 0 ? { foliageCards } : {}),
    ...(slopedCubes > 0 ? { slopedCubes } : {}),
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
