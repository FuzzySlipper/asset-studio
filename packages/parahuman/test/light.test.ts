import { describe, expect, it } from 'vitest';
import { GlbReader, GlbWriter, type GltfMaterial } from '../src/light/gltf';
import { makeLightCopy, roleOf } from '../src/light/index';
import { decodePng, encodePng, type RasterImage } from '../src/skin/png';

type Point = [number, number, number];
interface Shape {
  pos: number[];
  nor: number[];
  uv: number[];
  tri: number[];
}

/** An upright barrel, closed or not, with its picture wrapped once round. */
function barrel(radius: (h: number) => number, y0: number, y1: number, rings: number, sides: number, x = 0): Shape {
  const s: Shape = { pos: [], nor: [], uv: [], tri: [] };
  for (let r = 0; r <= rings; r++) for (let k = 0; k <= sides; k++) {
    const h = r / rings, a = (2 * Math.PI * k) / sides, d = radius(h);
    s.pos.push(x + d * Math.sin(a), y0 + (y1 - y0) * h, d * Math.cos(a));
    s.nor.push(Math.sin(a), 0, Math.cos(a));
    s.uv.push(0.02 + (0.96 * k) / sides, 0.98 - 0.96 * h);
    if (r < rings && k < sides) {
      const i = r * (sides + 1) + k, j = i + sides + 1;
      s.tri.push(i, i + 1, j, i + 1, j + 1, j);
    }
  }
  return s;
}

const picture: RasterImage = { width: 64, height: 64, channels: 3, data: Uint8Array.from({ length: 64 * 64 * 3 }, (_, i) => (i % 3 === 0 ? 210 : 150)) };

/** Hips, neck and head; a skin from floor to crown, and a tunic with a hand's breadth of it showing above and below. */
function figure(options: { sparse?: boolean; magFilter?: number } = {}): { bytes: Uint8Array; points: Set<string> } {
  const out = new GlbWriter(), points = new Set<string>(), joints: Point[] = [[0, 0.9, 0], [0, 1.45, 0], [0, 1.55, 0]];
  const skin = barrel((h) => (h > 0.86 ? 0.1 * Math.sqrt(Math.max(0, 1 - ((h - 0.93) / 0.071) ** 2)) + 0.002 : 0.12), 0, 1.75, 120, 48), tunic = barrel(() => 0.14, 0.4, 1.35, 60, 60);
  const mesh = (s: Shape, material: number, shut = false) => {
    const n = s.pos.length / 3;
    for (let i = 0; i < n; i++) points.add([0, 1, 2].map((c) => Math.fround(s.pos[3 * i + c]).toFixed(5)).join());
    const bone = (y: number) => (y > 1.5 ? 2 : y > 1.4 ? 1 : 0);
    const move = Float32Array.from({ length: 3 * n }, (_, i) => (i % 3 === 1 && Math.abs(s.pos[i] - 1.63) < 0.02 && s.pos[i + 1] > 0.05 ? -0.01 : 0));
    const target = out.put(move, 'VEC3', { bounds: true });
    if (options.sparse && shut) {
      const ids = [...new Set([...move].flatMap((v, i) => (v ? [Math.floor(i / 3)] : [])))];
      const values = Float32Array.from(ids.flatMap((i) => [...move.subarray(3 * i, 3 * i + 3)]));
      out.accessors[target] = {
        componentType: 5126, count: n, type: 'VEC3',
        sparse: { count: ids.length, indices: { bufferView: out.bytes(new Uint8Array(Uint16Array.from(ids).buffer)), componentType: 5123 }, values: { bufferView: out.bytes(new Uint8Array(values.buffer)) } },
      } as (typeof out.accessors)[number];
    }
    return {
      primitives: [{
        attributes: {
          POSITION: out.put(Float32Array.from(s.pos), 'VEC3', { vertex: true, bounds: true }), NORMAL: out.put(Float32Array.from(s.nor), 'VEC3', { vertex: true }), TEXCOORD_0: out.put(Float32Array.from(s.uv), 'VEC2', { vertex: true }),
          JOINTS_0: out.put(Uint16Array.from({ length: 4 * n }, (_, i) => (i % 4 ? 0 : bone(s.pos[3 * (i / 4) + 1]))), 'VEC4', { vertex: true }), WEIGHTS_0: out.put(Float32Array.from({ length: 4 * n }, (_, i) => (i % 4 ? 0 : 1)), 'VEC4', { vertex: true }),
        },
        indices: out.put(Uint32Array.from(s.tri), 'SCALAR', { index: true }), material,
        ...(shut && { targets: [{ POSITION: target }] }),
      }],
      ...(shut && { weights: [0], extras: { targetNames: ['blink_L'] } }),
    };
  };
  const meshes = [mesh(skin, 0, true), mesh(tunic, 1)];
  const material = (name: string, more: Partial<GltfMaterial>): GltfMaterial => ({ name, doubleSided: true, ...more });
  const times = out.put(Float32Array.from([0, 1]), 'SCALAR', { bounds: true });
  const bytes = out.finish({
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0, 3, 4] }],
    nodes: [{ name: 'Hips', translation: joints[0], children: [1] }, { name: 'Neck', translation: [0, 0.55, 0], children: [2] }, { name: 'Head', translation: [0, 0.1, 0] }, { name: 'body', mesh: 0, skin: 0 }, { name: 'garment.tunic', mesh: 1, skin: 0 }],
    meshes, materials: [material('skin', { pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }), material('wool', { pbrMetallicRoughness: { baseColorFactor: [0.2, 0.4, 0.1, 1] } })],
    images: [{ name: 'skin', bufferView: out.bytes(encodePng(picture)), mimeType: 'image/png' }], textures: [{ source: 0, sampler: 0 }], samplers: [{ magFilter: options.magFilter ?? 9729 }],
    skins: [{ joints: [0, 1, 2], inverseBindMatrices: out.put(Float32Array.from(joints.flatMap(([x, y, z]) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -x, -y, -z, 1])), 'MAT4') }],
    animations: [{
      name: 'Nod', samplers: [{ input: times, output: out.put(Float32Array.from([0, 0, 0, 1, 0.1, 0, 0, 0.995]), 'VEC4') }, { input: times, output: out.put(Float32Array.from([0, 1]), 'SCALAR', { bounds: true }) }],
      channels: [{ sampler: 0, target: { node: 2, path: 'rotation' } }, { sampler: 1, target: { node: 3, path: 'weights' } }],
    }],
  });
  return { bytes, points };
}

const decode = (bytes: Uint8Array) => decodePng(bytes);

describe('a light copy', { timeout: 60_000 }, () => {
  it('keeps the skeleton, the clip and the moving face, and moves no point', async () => {
    const { bytes, points } = figure(), { glb, report } = await makeLightCopy(bytes, { triangles: 3000, decode });
    const read = new GlbReader(glb), { doc } = read;
    expect(report.triangles.before).toBe(2 * (120 * 48 + 60 * 60));
    expect(report.triangles.after).toBeLessThanOrEqual(3000);
    expect(report.triangles.after).toBeGreaterThan(1500);
    expect(doc.skins![0].joints.map((j) => doc.nodes[j].name)).toEqual(['Hips', 'Neck', 'Head']);
    expect(report).toMatchObject({ joints: 3, clips: ['Nod'], shapes: ['blink_L'] });

    const face = doc.nodes.findIndex((n) => n.mesh !== undefined && doc.meshes![n.mesh].primitives[0].targets);
    expect(doc.meshes![doc.nodes[face].mesh!].extras).toEqual({ targetNames: ['blink_L'] });
    const [turn, blink] = [doc.animations![0].channels.find((c) => c.target.path === 'rotation')!, doc.animations![0].channels.find((c) => c.target.path === 'weights')!];
    expect(doc.nodes[turn.target.node!].name).toBe('Head');
    expect(blink.target.node).toBe(face);

    for (const m of doc.meshes!) {
      const p = read.read(m.primitives[0].attributes.POSITION);
      for (let i = 0; i < p.length; i += 3) expect(points.has([p[i], p[i + 1], p[i + 2]].map((v) => v.toFixed(5)).join())).toBe(true);
    }
  });

  it.each([
    { keepCovered: undefined, retainsHiddenSkin: false },
    { keepCovered: ['garment.tunic'], retainsHiddenSkin: false },
    { keepCovered: ['body'], retainsHiddenSkin: true },
  ])('keeps covered points only on the named parts, keepCovered=$keepCovered', async ({ keepCovered, retainsHiddenSkin }) => {
    const { glb, report } = await makeLightCopy(figure().bytes, { triangles: 8000, decode, keepCovered }), read = new GlbReader(glb);
    let hidden = 0, bare = 0;
    for (const m of read.doc.meshes!) {
      const p = read.read(m.primitives[0].attributes.POSITION);
      for (let i = 0; i < p.length; i += 3) if (Math.hypot(p[i], p[i + 2]) < 0.13) {
        if (p[i + 1] > 0.6 && p[i + 1] < 1.1) hidden++;
        if (p[i + 1] < 0.3) bare++;
      }
    }
    expect(hidden > 0).toBe(retainsHiddenSkin);
    expect(bare).toBeGreaterThan(20);
    expect(report.triangles.after).toBeLessThanOrEqual(8000);
  });

  it('gathers paint and plain colours into one picture', async () => {
    const { glb, report } = await makeLightCopy(figure({ magFilter: 9728 }).bytes, { triangles: 3000, picture: 256, decode }), read = new GlbReader(glb), { doc } = read;
    expect(doc.materials).toHaveLength(1);
    expect(doc.images).toHaveLength(1);
    expect(doc.samplers![0].magFilter).toBe(9728);
    expect(report.picture).toBeLessThanOrEqual(256);
    const sheet = decodePng(read.chunk(doc.images![0].bufferView!)), found = { skin: 0, wool: 0 };
    for (const m of doc.meshes!) {
      const p = read.read(m.primitives[0].attributes.POSITION), uv = read.read(m.primitives[0].attributes.TEXCOORD_0);
      for (let i = 0; i < uv.length / 2; i++) {
        const at = sheet.channels * (Math.floor(uv[2 * i + 1] * sheet.height) * sheet.width + Math.floor(uv[2 * i] * sheet.width)), rgb = [...sheet.data.subarray(at, at + 3)];
        const wool = Math.hypot(p[3 * i], p[3 * i + 2]) > 0.13;
        // 0.2, 0.4 and 0.1 of light are 124, 170 and 89 in a picture.
        (wool ? [124, 170, 89] : [210, 150, 150]).forEach((v, c) => expect(Math.abs(rgb[c] - v)).toBeLessThan(4));
        found[wool ? 'wool' : 'skin']++;
      }
    }
    expect(found.skin).toBeGreaterThan(20);
    expect(found.wool).toBeGreaterThan(20);
  });

  it('reads shapes that are stored as a list of changes', async () => {
    const [whole, sparse] = await Promise.all([figure(), figure({ sparse: true })].map((f) => makeLightCopy(f.bytes, { triangles: 3000, decode })));
    expect(sparse.report).toEqual(whole.report);
  });

  it('says what is wrong with a request or a file', async () => {
    await expect(makeLightCopy(figure().bytes, { triangles: 10, decode })).rejects.toThrow('1,000');
    await expect(makeLightCopy(figure().bytes, { picture: 300, decode })).rejects.toThrow('2048');
    await expect(makeLightCopy(new Uint8Array(40), { decode })).rejects.toThrow();
  });

  it('knows parts by the names each body gives them', () => {
    const names = { Character: 'body', 'body.skin': 'body', eyeLeft_lod0_mesh: 'eye', 'sclera.L': 'eye', 'iris.R': 'eye', teeth_lod0_mesh: 'teeth', 'mouth.interior': 'teeth', 'hair.eyebrows': 'brow', 'hair.main': 'hair', 'garment.coat.lining': 'lining', 'garment.boots.laces': 'thread', 'garment.boots': 'cloth', bodice: 'cloth', eyelets: 'cloth' };
    for (const [name, role] of Object.entries(names)) expect(roleOf(name), name).toBe(role);
  });
});
