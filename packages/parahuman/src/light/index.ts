/**
 * A light copy of a finished figure, for crowds: the same skeleton, clips and moving face on far fewer
 * triangles, with the paint of all its clothes gathered into one picture. No points move, so what is
 * left still bends exactly as it did. Runs in Node and the browser, with nothing but the GLB.
 */
import { encodePng, type RasterImage } from '../skin/png';
import { gather } from './atlas';
import { cleanFolds, leanLids, readFace } from './face';
import { poseMatrices, readFigure, regions, type Part } from './figure';
import { GlbReader, GlbWriter, type GltfAnimation, type GltfDocument, type GltfMaterial, type GltfNode, type GltfTextureInfo } from './gltf';
import { Near } from './near';
import { covered, FACING, pick, ROUND, seen, withMargin, withoutSpecks, type Look } from './seen';
import { thin, type PieceReport, type Thinned } from './thin';

export interface LightCopyOptions {
  /** About how many triangles the whole figure may have. Default 24,000. */
  triangles?: number;
  /** Greatest width of the shared picture. It comes out smaller when the paint fits. Default 2048. */
  picture?: number;
  /** Take painted shadow strokes off the lids and lips, which show once the face moves. Default true. */
  cleanFace?: boolean;
  /** Skip hidden-triangle removal on these named parts. They still share the normal triangle budget. */
  keepCovered?: readonly string[];
  /** Pictures already unpacked, by their number in the GLB. PNGs that are missing here are unpacked as needed. */
  pictures?: ReadonlyMap<number, RasterImage>;
  decode?: (bytes: Uint8Array, mimeType: string) => RasterImage;
  /** Packs the shared picture. Default PNG. */
  encode?: (picture: RasterImage) => { bytes: Uint8Array; mimeType: string };
}

export interface LightCopyReport {
  triangles: { before: number; after: number };
  /** Drawn parts, each a separate mesh with its own material. */
  parts: { before: number; after: number };
  picture: number;
  joints: number;
  clips: string[];
  /** The face's moving shapes, all kept. */
  shapes: string[];
  /** Pixels of dark paint taken off the lids and lips. */
  cleaned: number;
  pieces: PieceReport[];
  notes: string[];
}

export { roleOf } from './figure';
export type { PieceReport } from './thin';

const count = (tris: { tri: Uint32Array }[]) => tris.reduce((s, p) => s + p.tri.length / 3, 0);

/** Every pose to look at the figure in: at rest, then each clip in turn. */
function poses(glb: GlbReader, figure: Parameters<typeof poseMatrices>[1]): Look[] {
  const clips = glb.doc.animations ?? [], each = clips.length ? Math.min(4, Math.max(1, Math.ceil(8 / clips.length))) : 0;
  const moving = clips.slice(0, 8).flatMap((clip, c) => {
    const end = Math.max(0, ...clip.samplers.map((s) => glb.doc.accessors[s.input].max?.[0] ?? glb.read(s.input).at(-1) ?? 0));
    return Array.from({ length: each }, (_, i) => ({ c, t: ((i + 0.4) / each) * end }));
  });
  return [{ mats: poseMatrices(glb, figure), from: ROUND }, ...moving.map(({ c, t }, i) => ({ mats: poseMatrices(glb, figure, c, t), from: ROUND.filter((_, k) => k % 3 === i % 3) }))];
}

/** Keeps its own material: anything see-through, hair, and paint that cannot be moved into the shared picture. */
function keepsMaterial(part: Part): boolean {
  if (part.role === 'hair' || (part.material.alphaMode ?? 'OPAQUE') !== 'OPAQUE') return true;
  const texture = part.material.pbrMetallicRoughness?.baseColorTexture;
  if (!texture) return false;
  if (texture.extensions?.KHR_texture_transform) return true;
  if (part.col && part.tri.some((i) => part.col![4 * i] < 0.98 || part.col![4 * i + 1] < 0.98 || part.col![4 * i + 2] < 0.98)) return true;
  // A small tile repeated over a wide cloth would have to be painted out in full.
  let lo = Infinity, hi = -Infinity;
  for (const i of part.tri) for (const c of [0, 1]) {
    lo = Math.min(lo, part.uv[2 * i + c]);
    hi = Math.max(hi, part.uv[2 * i + c]);
  }
  return hi - lo > 1.5;
}

/** Brows that are painted on the skin as well do not need to be drawn twice: is the skin under them dark against the forehead? */
function browsArePainted(brow: Part, skin: Part, picture: RasterImage, scale: number): boolean {
  const mid = Float32Array.from({ length: brow.tri.length }, (_, i) => [0, 1, 2].reduce((s, k) => s + brow.pos[3 * brow.tri[3 * Math.floor(i / 3) + k] + (i % 3)] / 3, 0));
  const close = new Near(mid, 0.003 * scale), wide = new Near(mid, 0.016 * scale), under: number[] = [], above: number[] = [];
  const at = (t: number, k: readonly number[], c: number, data: Float32Array, n: number) => k.reduce((s, w, j) => s + w * data[n * skin.tri[t + j] + c], 0);
  const top = mid.reduce((s, v, i) => (i % 3 === 1 ? Math.max(s, v) : s), -Infinity);
  for (let t = 0; t < skin.tri.length; t += 3) {
    if (Math.abs(skin.pos[3 * skin.tri[t] + 1] - top) > 0.04 * scale) continue;
    for (const k of [[1 / 3, 1 / 3, 1 / 3], [0.6, 0.2, 0.2], [0.2, 0.6, 0.2], [0.2, 0.2, 0.6]]) {
      const p = [0, 1, 2].map((c) => at(t, k, c, skin.pos, 3)), [u, v] = [0, 1].map((c) => at(t, k, c, skin.uv, 2));
      const here = close.any(p[0], p[1], p[2]);
      if (!here && !(p[1] > top && wide.any(p[0], p[1], p[2]))) continue;
      const i = picture.channels * (Math.min(picture.height - 1, Math.max(0, Math.floor(v * picture.height))) * picture.width + Math.min(picture.width - 1, Math.max(0, Math.floor(u * picture.width))));
      (here ? under : above).push(picture.channels < 3 ? picture.data[i] : (picture.data[i] + picture.data[i + 1] + picture.data[i + 2]) / 3);
    }
  }
  const part = (list: number[], share: number) => list.sort((a, b) => a - b)[Math.floor(list.length * share)];
  return under.length > 8 && above.length > 8 && part(under, 0.25) < 0.72 * part(above, 0.5);
}

/** Every texture a material uses, wherever an extension put it. */
function textures(value: unknown, found: (info: GltfTextureInfo) => void, key = ''): void {
  if (!value || typeof value !== 'object') return;
  if (/texture$/i.test(key) && typeof (value as GltfTextureInfo).index === 'number') found(value as GltfTextureInfo);
  for (const [k, v] of Object.entries(value)) textures(v, found, k);
}

export async function makeLightCopy(bytes: Uint8Array, options: LightCopyOptions = {}): Promise<{ glb: Uint8Array; report: LightCopyReport }> {
  const budget = options.triangles ?? 24_000, largest = options.picture ?? 2048;
  if (!(budget >= 1000)) throw new Error('A figure needs at least 1,000 triangles.');
  if (![256, 512, 1024, 2048, 4096].includes(largest)) throw new Error('The picture must be 256, 512, 1024, 2048 or 4096 pixels wide.');
  const glb = new GlbReader(bytes), { doc } = glb, figure = readFigure(glb), notes: string[] = [];
  const before = count(figure.parts), skin = figure.parts.filter((p) => p.role === 'body').sort((a, b) => b.morphs.size - a.morphs.size || b.tri.length - a.tri.length)[0];

  const unpacked = new Map(options.pictures);
  const pictureOf = (part: Part): RasterImage | undefined => {
    const texture = part.material.pbrMetallicRoughness?.baseColorTexture;
    if (!texture) return undefined;
    const id = doc.textures![texture.index].source!, known = unpacked.get(id);
    if (known) return known;
    const image = doc.images![id], type = image.mimeType ?? 'image/png';
    if (image.bufferView === undefined) throw new Error('The figure keeps a picture in another file. Pack it into the GLB first.');
    if (!options.decode) throw new Error(`Cannot unpack picture ${id} (${type}).`);
    const picture = options.decode(glb.chunk(image.bufferView), type);
    unpacked.set(id, picture);
    return picture;
  };

  // Insides of cloth drawn on both sides, and thread, are lost at the distance this copy is for.
  let parts = figure.parts.filter((p) => p.role !== 'lining' && p.role !== 'thread');
  const skinPicture = skin && pictureOf(skin);
  if (skin && skinPicture) parts = parts.filter((p) => p.role !== 'brow' || !browsArePainted(p, skin, skinPicture, figure.scale));
  const s = figure.scale, looks = poses(glb, figure), whole = skin?.tri;
  const face = skin?.morphs.size ? readFace(skin, parts.filter((p) => p.role === 'eye'), s) : undefined;

  // What is never seen goes first: under the coat, down the boot, inside the mouth.
  const plainly = { spacing: 0.0028 * s, cell: 0.005 * s, slack: 0.0022 * s, facing: 0.5, spread: true };
  const still = seen(parts, looks.slice(0, 1), plainly), moving = looks.length > 1 ? seen(parts, looks.slice(1), plainly) : still;
  const under = covered(parts, 0.005 * s);
  const visible = parts.map((p, i) => {
    const open = (v: number, t: number) => (under[i][t] ? 0 : v), either = still[i].map((v, t) => open(v | moving[i][t], t));
    if (p.role === 'hair') return either;
    // Cloth that only breaks through another layer in mid-stride is a fault of the clip, so it has to show more to count.
    const rest = withoutSpecks(p, still[i].map(open), 3e-4 * s * s);
    return withoutSpecks(p, either, 1.5e-3 * s * s).map((v, t) => v | rest[t]);
  });
  if (face && skin) {
    const front = parts.filter((p) => p === skin || p.role === 'teeth' || p.role === 'eye'), { throat } = regions(figure);
    const shown = (names: string[]) => Object.fromEntries(names.map((n) => [n, 1]));
    const shapes = [...[...skin.morphs.keys()].filter((n) => /mouth|jaw/i.test(n)).map((n) => shown([n])), shown(face.blinks)];
    const more = seen(front, shapes.map((shape) => ({ mats: looks[0].mats, shapes: shape, from: FACING })), {
      spacing: 0.0016 * s, cell: 0.003 * s, slack: 0.0012 * s, facing: 0.15, spread: true,
      only: (p) => Uint8Array.from({ length: p.tri.length / 3 }, (_, t) => (p.pos[3 * p.tri[3 * t] + 1] > throat ? 1 : 0)),
    });
    front.forEach((p, i) => more[i].forEach((v, t) => (visible[parts.indexOf(p)][t] |= v)));
  }
  const hair = parts.filter((p) => p.role === 'hair'), strands = hair.length ? seen(hair, [looks[0]], { spacing: 0.0013 * s, cell: 0.0026 * s, slack: 0.0022 * s, facing: 0.12, spread: false }) : [];
  parts = parts.map((p, i) => {
    if (p.material.alphaMode === 'BLEND' || options.keepCovered?.includes(p.name)) return p;
    const reach = (p.role === 'body' || p.role === 'hair' || p.role === 'cloth' ? 0.01 : 0.004) * s, wide = withMargin(p, visible[i], reach), fine = strands[hair.indexOf(p)];
    return { ...p, whole: p.tri, tri: pick(p.tri, fine ? wide.map((v, t) => v & fine[t]) : wide) };
  }).filter((p) => p.tri.length);
  const body = parts.find((p) => p.node === skin?.node && p.role === 'body' && p.materialId === skin.materialId);

  const { pieces, report } = await thin(figure, parts, body && face ? { ...face } : undefined, budget);

  let cleaned = 0;
  if (body && face && skinPicture && options.cleanFace !== false && !keepsMaterial(body)) {
    const id = doc.textures![body.material.pbrMetallicRoughness!.baseColorTexture!.index].source!, done = cleanFolds(skinPicture, body, whole!, face, s);
    unpacked.set(id, done.image);
    cleaned = done.cleaned;
  }
  if (body && face) leanLids(body, face, s);

  // Everything opaque becomes one mesh, or two when the face moves; the rest keep their materials.
  const own = pieces.filter((p) => keepsMaterial(p.part)), painted = pieces.filter((p) => !own.includes(p));
  const dropped = new Set(painted.flatMap(({ part: { material: m } }) => [m.normalTexture && 'normal', m.pbrMetallicRoughness?.metallicRoughnessTexture && 'roughness'].filter((x): x is string => Boolean(x))));
  if (dropped.size) notes.push(`The ${[...dropped].join(' and ')} maps of parts moved into the shared picture were left out.`);
  const names = [...(body?.morphs.keys() ?? [])];
  for (const p of pieces) for (const n of p.part.morphs.keys()) if (!names.includes(n)) names.push(n);
  const moves = (p: Thinned) => p.part.morphs.size > 0 && (p.head || p.part !== body);

  const out = new GlbWriter(), meshes: GltfDocument['meshes'] = [], materials: GltfMaterial[] = [], drawn: { mesh: number; node: number; name: string; moving: boolean }[] = [];
  const emit = (name: string, node: number, group: { piece: Thinned; uv?: (corner: number) => [number, number] }[], material: number, full: boolean) => {
    const moving = group.some((g) => moves(g.piece)), data = { pos: [] as number[], nor: [] as number[], uv: [] as number[], joints: [] as number[], weights: [] as number[], col: [] as number[], tan: [] as number[] };
    const targets = moving ? names.map((): number[] => []) : [], index: number[] = [];
    const tan = full && group.every((g) => g.piece.part.tan), col = full && group.some((g) => g.piece.part.col);
    for (const { piece: { part, tri }, uv } of group) {
      const known = new Map<string, number>();
      tri.forEach((v, corner) => {
        const at = uv ? uv(corner) : [part.uv[2 * v], part.uv[2 * v + 1]], key = `${v},${at[0]},${at[1]}`;
        let id = known.get(key);
        if (id === undefined) {
          known.set(key, (id = data.pos.length / 3));
          data.pos.push(...part.pos.subarray(3 * v, 3 * v + 3));
          data.nor.push(...part.nor.subarray(3 * v, 3 * v + 3));
          data.uv.push(...at);
          data.joints.push(...part.joints.subarray(4 * v, 4 * v + 4));
          data.weights.push(...part.weights.subarray(4 * v, 4 * v + 4));
          if (col) data.col.push(...(part.col?.subarray(4 * v, 4 * v + 4) ?? [1, 1, 1, 1]));
          if (tan) data.tan.push(...part.tan!.subarray(4 * v, 4 * v + 4));
          targets.forEach((t, i) => t.push(...(part.morphs.get(names[i])?.subarray(3 * v, 3 * v + 3) ?? [0, 0, 0])));
        }
        index.push(id);
      });
    }
    const vec = (d: number[], type: string, bounds = false) => out.put(Float32Array.from(d), type, { vertex: true, bounds });
    meshes.push({
      name,
      primitives: [{
        attributes: {
          POSITION: vec(data.pos, 'VEC3', true), NORMAL: vec(data.nor, 'VEC3'), TEXCOORD_0: vec(data.uv, 'VEC2'),
          JOINTS_0: out.put(Uint16Array.from(data.joints), 'VEC4', { vertex: true }), WEIGHTS_0: vec(data.weights, 'VEC4'),
          ...(tan && { TANGENT: vec(data.tan, 'VEC4') }), ...(col && { COLOR_0: vec(data.col, 'VEC4') }),
        },
        indices: out.put(data.pos.length / 3 > 65535 ? Uint32Array.from(index) : Uint16Array.from(index), 'SCALAR', { index: true }),
        material,
        ...(moving && { targets: targets.map((t) => ({ POSITION: vec(t, 'VEC3', true) })) }),
      }],
      ...(moving && { weights: names.map(() => 0), extras: { targetNames: names } }),
    });
    drawn.push({ mesh: meshes.length - 1, node, name, moving });
  };

  const home = skin?.node ?? painted[0]?.part.node ?? 0, images: NonNullable<GltfDocument['images']> = [], usedTextures: NonNullable<GltfDocument['textures']> = [], samplers: Record<string, unknown>[] = [];
  let picture = 0;
  if (painted.length) {
    const atlas = gather(painted, pictureOf, largest), packed = (options.encode ?? ((p) => ({ bytes: encodePng(p), mimeType: 'image/png' })))(atlas.picture);
    picture = atlas.picture.width;
    const rough = painted.reduce((sum, p) => sum + (p.part.material.pbrMetallicRoughness?.roughnessFactor ?? 1) * p.tri.length, 0) / painted.reduce((sum, p) => sum + p.tri.length, 0);
    materials.push({ name: 'figure', doubleSided: true, pbrMetallicRoughness: { metallicFactor: 0, roughnessFactor: Math.round(rough * 100) / 100, baseColorTexture: { index: 0 } } });
    // Paint made of hard-edged pixels stays that way.
    const crisp = painted.some(({ part }) => {
      const t = part.role === 'body' ? part.material.pbrMetallicRoughness?.baseColorTexture : undefined, sampler = t && doc.textures![t.index].sampler;
      return sampler !== undefined && doc.samplers![sampler].magFilter === 9728;
    });
    samplers.push({ magFilter: crisp ? 9728 : 9729, minFilter: 9987, wrapS: 33071, wrapT: 33071 });
    images.push({ name: 'figure', bufferView: out.bytes(packed.bytes), mimeType: packed.mimeType });
    usedTextures.push({ source: 0, sampler: 0 });
    const group = (list: Thinned[]) => list.map((piece) => ({ piece, uv: (corner: number) => atlas.uv(painted.indexOf(piece), corner) }));
    const steady = painted.filter((p) => !moves(p)), mobile = painted.filter(moves);
    if (steady.length) emit('figure', home, group(steady), 0, false);
    if (mobile.length) emit('face', steady.length ? -1 : home, group(mobile), 0, false);
  }
  const kept = new Map<number, number>(), textureId = new Map<number, number>(), imageId = new Map<number, number>(), samplerId = new Map<number, number>();
  const again = (map: Map<number, number>, id: number, make: () => number) => {
    let to = map.get(id);
    if (to === undefined) map.set(id, (to = make()));
    return to;
  };
  for (const piece of own) {
    const material = again(kept, piece.part.materialId, () => {
      const m = structuredClone(piece.part.material);
      textures(m, (info) => {
        info.index = again(textureId, info.index, () => {
          const t = doc.textures![info.index];
          return usedTextures.push({
            ...(t.source !== undefined && { source: again(imageId, t.source, () => {
              const image = doc.images![t.source!];
              if (image.bufferView === undefined) throw new Error('The figure keeps a picture in another file. Pack it into the GLB first.');
              return images.push({ ...image, bufferView: out.bytes(glb.chunk(image.bufferView)) }) - 1;
            }) }),
            ...(t.sampler !== undefined && { sampler: again(samplerId, t.sampler, () => samplers.push(doc.samplers![t.sampler!]) - 1) }),
          }) - 1;
        });
      });
      return materials.push(m) - 1;
    });
    emit(piece.part.name, piece.part.node, [{ piece }], material, true);
  }

  // Nodes: the skeleton as it was, and only the meshes that are left.
  const animated = new Set((doc.animations ?? []).flatMap((a) => a.channels.filter((c) => c.target.path !== 'weights').map((c) => c.target.node!)));
  const nodes = doc.nodes.map((n): GltfNode => {
    const { mesh: _m, skin: _s, weights: _w, ...rest } = n;
    return rest;
  });
  const holds = new Set<number>(), extra: number[] = [];
  for (const d of drawn) {
    let at = d.node;
    if (at < 0 || holds.has(at)) {
      at = nodes.push({ name: d.name }) - 1;
      const up = figure.parents.get(home);
      if (up === undefined) extra.push(at);
      else nodes[up] = { ...nodes[up], children: [...(nodes[up].children ?? []), at] };
    }
    holds.add(at);
    Object.assign(nodes[at], { mesh: d.mesh, skin: 0 });
    d.node = at;
  }
  const joints = new Set(figure.joints), gone = new Set(doc.nodes.flatMap((n, i) => (n.mesh !== undefined && !holds.has(i) && !joints.has(i) && !animated.has(i) && !n.children?.length ? [i] : [])));
  const place = new Map<number, number>();
  nodes.forEach((_, i) => void (gone.has(i) || place.set(i, place.size)));
  const moved = (list?: number[]) => list?.filter((i) => place.has(i)).map((i) => place.get(i)!);
  const finalNodes = nodes.flatMap((n, i) => {
    if (gone.has(i)) return [];
    const children = moved(n.children);
    const { children: _c, ...rest } = n;
    return [{ ...rest, ...(children?.length && { children }) }];
  });

  const copies = new Map<number, number>();
  const copy = (id: number) => again(copies, id, () => out.put(glb.read(id), doc.accessors[id].type, { bounds: doc.accessors[id].type === 'SCALAR' }));
  const bodyShapes = skin ? [...skin.morphs.keys()] : [], reorder = names.length !== bodyShapes.length;
  const animations = (doc.animations ?? []).map((a): GltfAnimation => {
    const clip: GltfAnimation = { ...a, channels: [], samplers: [] };
    const add = (node: number, path: string, input: number, output: number, interpolation?: string) => {
      clip.channels.push({ sampler: clip.samplers.length, target: { node: place.get(node), path } });
      clip.samplers.push({ input, output, ...(interpolation && { interpolation }) });
    };
    for (const c of a.channels) {
      const sampler = a.samplers[c.sampler];
      if (c.target.path !== 'weights') {
        if (c.target.node !== undefined && place.has(c.target.node)) add(c.target.node, c.target.path, copy(sampler.input), copy(sampler.output), sampler.interpolation);
        continue;
      }
      if (c.target.node !== skin?.node) continue;   // the teeth follow the skin
      let output = copy(sampler.output);
      if (reorder) {
        const from = glb.read(sampler.output), rows = from.length / bodyShapes.length;
        output = out.put(Float32Array.from({ length: rows * names.length }, (_, i) => from[Math.floor(i / names.length) * bodyShapes.length + bodyShapes.indexOf(names[i % names.length])] ?? 0), 'SCALAR', { bounds: true });
      }
      for (const d of drawn) if (d.moving) add(d.node, 'weights', copy(sampler.input), output, sampler.interpolation);
    }
    return clip;
  });
  const binds = Float32Array.from(figure.inverseBind.flatMap((m) => m.elements)), base = doc.skins![0];
  const result = {
    asset: doc.asset, scene: doc.scene ?? 0, scenes: (doc.scenes ?? [{ nodes: doc.nodes.flatMap((_, i) => (figure.parents.has(i) ? [] : [i])) }]).map((sc) => ({ ...sc, nodes: moved([...(sc.nodes ?? []), ...extra]) })),
    nodes: finalNodes, meshes, materials, ...(images.length && { images, textures: usedTextures, samplers }),
    skins: [{ ...base, joints: moved(figure.joints)!, inverseBindMatrices: out.put(binds, 'MAT4'), ...(base.skeleton !== undefined && { skeleton: place.get(base.skeleton) }) }],
    ...(animations.length && { animations }),
  };
  const text = JSON.stringify(materials), extensions = (doc.extensionsUsed ?? []).filter((e) => text.includes(e)), required = (doc.extensionsRequired ?? []).filter((e) => extensions.includes(e));
  return {
    glb: out.finish({ ...result, ...(extensions.length && { extensionsUsed: extensions }), ...(required.length && { extensionsRequired: required }) }),
    report: {
      triangles: { before, after: count(pieces) }, parts: { before: figure.parts.length, after: meshes.length }, picture, joints: figure.joints.length,
      clips: animations.map((a) => a.name ?? ''), shapes: names, cleaned, pieces: report, notes,
    },
  };
}
