// Demo-only training wear. Keep the original atlas and the standalone
// skin export free of clothing and wardrobe assets.
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import type { ShoeOnFoot, DrapedGarmentResult } from '../../src/kernel/pattern-garments';
import { buildLastedShoes } from '../../src/kernel/lasted-shoes';
import { applyReduction, compact } from '../../src/kernel/reduction';
import { vertexNormals } from '../../src/cloth/geometry';
import { join } from 'node:path';
import {
  Box3,
  BufferAttribute,
  BufferGeometry,
  Color,
  Mesh,
  MeshStandardMaterial,
  SkinnedMesh,
  Texture,
  Vector3,
} from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import type { Body } from './character';
import { joint, smooth, smoothDelta, vector } from '../gnm-anatomy/geometry';
import { decodePng, toRgb } from '../../src/skin/png';

export interface Uniform {
  jersey: string;
  trim: string;
  pants: string;
  hair: string;
  tint: string;
  // Fitted box dimensions and centre relative to the eye line, in
  // identity-space millimetres. Long styles extend below the head joint.
  size: [number, number, number];
  center: [number, number, number];
}

async function hairpiece(root: string, style: Uniform, body: Body, eyes: Vector3[]) {
  const bytes = readFileSync(join(root, 'wardrobe/hair', style.hair + '-tintable.glb'));
  const loader = new GLTFLoader();
  loader.register(() => ({ name: 'hair-map', loadTexture: () => Promise.resolve(new Texture()) }));
  const { scene, parser } = await loader.parseAsync(Uint8Array.from(bytes).buffer, '');
  const source = scene.children[0] as Mesh;
  const geo = source.geometry.clone();
  const box = new Box3().setFromObject(source),
    size = box.getSize(new Vector3()),
    center = box.getCenter(new Vector3());
  const pivot = eyes[0].clone().lerp(eyes[1], 0.5).applyMatrix4(body.world.clone().invert());
  geo.translate(-center.x, -center.y, -center.z);
  geo.scale(style.size[0] / size.x, style.size[1] / size.y, style.size[2] / size.z);
  pivot.add(new Vector3(...style.center));
  geo.translate(pivot.x, pivot.y, pivot.z).applyMatrix4(body.world);
  const doc = parser.json,
    slot = doc.materials[0].pbrMetallicRoughness.baseColorTexture.index;
  const buffer = await parser.getDependency('bufferView', doc.images[doc.textures[slot].source].bufferView);
  const png = decodePng(new Uint8Array(buffer)),
    rgb = toRgb(png);
  const uv = geo.getAttribute('uv'),
    colors = new Float32Array(uv.count * 3);
  const base = new Color(style.tint);
  for (let i = 0; i < uv.count; i++) {
    const x = Math.max(0, Math.min(png.width - 1, Math.floor(uv.getX(i) * png.width)));
    const y = Math.max(0, Math.min(png.height - 1, Math.floor(uv.getY(i) * png.height)));
    const light = rgb[3 * (y * png.width + x)] / 170;
    base
      .clone()
      .multiplyScalar(light * light)
      .toArray(colors, 3 * i);
  }
  geo.setAttribute('color', new BufferAttribute(colors, 3));
  const hair = new Mesh(geo, new MeshStandardMaterial({ vertexColors: true, roughness: 0.84 }));
  hair.name = style.hair;
  return hair;
}

// Sample clothing boundaries in body space and rasterize them at atlas
// resolution. This avoids sawtooth cuts along mesh edges at the neck.
function jersey(body: Body, style: Uniform, image: Uint8Array, brows: number[][]) {
  const { pack } = body.frame,
    { uv, uvMap, tri, basePositions: p } = pack;
  const w = 2048,
    h = 1024;
  const rgb = execFileSync(
    'ffmpeg',
    ['-loglevel', 'error', '-i', 'pipe:0', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'],
    { input: image, maxBuffer: w * h * 3 + 1024 },
  );
  const hip = joint(pack, 'thigh_l').y,
    sh = joint(pack, 'upperarm_l');
  const dir = joint(pack, 'lowerarm_l').sub(sh);
  const sleeve = dir.length() * 0.55;
  dir.normalize();
  const waist = hip + 0.25 * (sh.y - hip);
  const hem = new Float32Array(pack.skinVerts);
  for (let i = 0; i < hem.length; i++) {
    const v = vector(p, i);
    v.x = Math.abs(v.x);
    const neck = sh.y + 0.032 - v.y + 0.068 * (v.x / 0.113) ** 2 - 0.48 * Math.max(0, v.z);
    const arm = sleeve - v.sub(sh).dot(dir);
    const r = pack.regions[i];
    hem[i] = r === 5 || r === 6 ? -0.1 : Math.min(neck, r === 3 || r === 4 ? arm : 0.2);
  }
  const palette = [style.jersey, style.trim, style.pants, '#23282e'].map((c) =>
    new Color(c).convertLinearToSRGB().multiplyScalar(255).toArray(),
  );
  const visited = new Uint8Array(w * h);
  const edge: number[] = [];
  for (let i = 0; i < tri.length; i += 3) {
    const a = tri[i],
      b = tri[i + 1],
      c = tri[i + 2];
    const A = uvMap[a],
      B = uvMap[b],
      C = uvMap[c];
    const x = uv[2 * a] * w - 0.5,
      y = (1 - uv[a * 2 + 1]) * h - 0.5;
    const dx = (uv[b * 2] - uv[a * 2]) * w,
      dy = (uv[a * 2 + 1] - uv[b * 2 + 1]) * h;
    const ex = (uv[c * 2] - uv[a * 2]) * w,
      ey = (uv[a * 2 + 1] - uv[c * 2 + 1]) * h;
    const area = dx * ey - dy * ex;
    if (Math.abs(area) < 1e-7) continue;
    for (let j = Math.max(0, Math.ceil(y + Math.min(0, dy, ey))); j <= Math.min(h - 1, y + Math.max(0, dy, ey)); j++)
      for (
        let k = Math.max(0, Math.ceil(x + Math.min(0, dx, ex)));
        k <= Math.min(w - 1, x + Math.max(0, dx, ex));
        k++
      ) {
        const u = ((k - x) * ey - (j - y) * ex) / area,
          v = ((j - y) * dx - (k - x) * dy) / area,
          t = 1 - u - v;
        if (Math.min(t, u, v) < -1e-5) continue;
        const px = j * w + k;
        visited[px] = 1;
        const d = hem[A] * t + hem[B] * u + hem[C] * v;
        if (d < 0) continue;
        const X = Math.abs(p[A * 3] * t + p[B * 3] * u + p[C * 3] * v);
        const Y = p[A * 3 + 1] * t + p[B * 3 + 1] * u + p[C * 3 + 1] * v;
        const stripe = Math.abs(Y - sh.y + 0.103 - 0.3 * X);
        const trim = d < 0.013 || Math.abs(d - 0.022) < 0.002 || stripe < 0.009 || Math.abs(stripe - 0.018) < 0.002;
        const col = palette[Y < waist - 0.047 ? 2 : Y < waist ? 3 : Y < waist + 0.008 || trim ? 1 : 0];
        const shade =
          (0.97 + 0.025 * Math.cos(j * 2.4) * Math.sin(k * 1.8)) *
          (Y > waist && stripe > 0.021 && Y > sh.y - 0.103 + 0.3 * X ? 0.65 : 1);
        for (let q = 0; q < 3; q++) rgb[3 * px + q] = col[q] * shade;
        edge.push(px);
      }
  }
  // Pad only unused texels, so mipmaps don't uncover the original skin.
  let begin = 0;
  for (let pass = 0; pass < 6; pass++) {
    const end = edge.length;
    for (let j = begin; j < end; j++) {
      const i = edge[j];
      for (const k of [i - 1, i + 1, i - w, i + w]) {
        if (visited[k] || k < 0 || k >= w * h) continue;
        visited[k] = 1;
        for (let q = 0; q < 3; q++) rgb[3 * k + q] = rgb[3 * i + q];
        edge.push(k);
      }
    }
    begin = end;
  }
  // The skin maps have no brow hair. Feather a soft textured brow
  // along each named arc on the same UVs as the edited skin.
  for (const ids of brows) {
    const arc = ids
      .map((i) => uvMap.indexOf(i))
      .sort((a, b) => Math.abs(uv[2 * a] - 0.25) - Math.abs(uv[2 * b] - 0.25));
    const strength = new Float32Array(w * h);
    arc.forEach((i, k) => {
      const x = uv[2 * i] * w,
        y = (1 - uv[2 * i + 1]) * h,
        t = k / (arc.length - 1);
      const radius = (7 + 3 * Math.sin(t * 3.14)) * (1 - 0.8 * smooth(0.53, 1, t));
      for (let v = Math.floor(y) - 14; v <= y + 14; v++)
        for (let u = Math.floor(x) - 13; u <= x + 13; u++) {
          const q = v * w + u;
          const fade = smooth(13, 3, Math.abs(u - x)) * smooth(radius + 3, radius * 0.62, Math.abs(y - v));
          strength[q] = Math.max(strength[q], fade * smooth(-0.04, 0.08, t) * smooth(1, 0.93, t));
        }
    });
    for (let i = 0; i < strength.length; i++)
      if (strength[i]) {
        const shade = 1 - strength[i] * (0.53 + 0.13 * Math.sin(i * 2.4));
        for (let q = 0; q < 3; q++) rgb[3 * i + q] *= shade;
      }
  }
  const map = execFileSync(
    'ffmpeg',
    [
      '-loglevel',
      'error',
      '-f',
      'rawvideo',
      '-s',
      '2048x1024',
      '-pix_fmt',
      'rgb24',
      '-i',
      'pipe:0',
      '-pix_fmt',
      'yuvj444p',
      '-q:v',
      '1',
      '-f',
      'mjpeg',
      'pipe:1',
    ],
    { input: rgb, maxBuffer: rgb.length },
  );
  return { map, hem };
}

/** A continuous upper from the same shoe last survives simplification across panel seams. */
export function shoeSurface(form: ShoeOnFoot, ids: Map<string, number>) {
  const [left, right] = form.forms;
  const count = left.points.length / 3;
  const positions = new Float32Array([...left.points, ...right.points]);
  const indices = new Uint32Array([...left.tris, ...right.tris.map((i) => i + count)]);
  return shoeGeometry(
    {
      positions,
      indices,
      normals: vertexNormals(positions, indices),
      shares: {
        names: [left.names, right.names],
        bones: Array.from({ length: positions.length / 3 }, (_, i) => (i < count ? 0 : 1)),
        shares: new Float32Array([...left.shares, ...right.shares]),
      },
    },
    ids,
    true,
  );
}

function shoeGeometry(
  s: Pick<DrapedGarmentResult, 'positions' | 'indices' | 'normals' | 'shares'>,
  ids: Map<string, number>,
  compactCorners = false,
) {
  const geo = new BufferGeometry();
  geo.setAttribute('position', new BufferAttribute(s.positions, 3));
  // A few corners at the toe and heel collapse at low detail. Give
  // them their neighbour's normal on the same face to avoid a hard glint.
  const normals = new BufferAttribute(s.normals, 3);
  for (let i = 0; i < s.indices.length; i++) {
    const v = s.indices[i];
    if (!normals.getX(v) && !normals.getY(v) && !normals.getZ(v))
      normals.copyAt(v, normals, s.indices[i % 3 === 2 ? i - 2 : i + 1]);
  }
  geo.setAttribute('normal', normals);
  geo.setIndex(new BufferAttribute(s.indices, 1));
  const { names, bones, shares } = s.shares!;
  const weights = new Float32Array(bones.length * 4),
    indices = new Uint16Array(weights.length);
  bones.forEach((b, i) =>
    names[b].forEach((name, k) => {
      indices[4 * i + k] = ids.get(name)!;
      weights[4 * i + k] = shares[3 * i + k];
    }),
  );
  geo.setAttribute('skinIndex', new BufferAttribute(indices, 4));
  geo.setAttribute('skinWeight', new BufferAttribute(weights, 4));

  return compactCorners ? applyReduction(geo, compact(s.indices)) : geo;
}

function boots(skin: SkinnedMesh, body: Body, triangles?: number) {
  const { pack } = body.frame;
  const at = (name: string) =>
    new Vector3().fromArray(body.surface.bones.find((b) => b.name === name)!.world, 12).toArray();
  const shoes = buildLastedShoes(
    {
      skinPositions: body.surface.points,
      topology: pack,
      landmarks: {
        ankleL: at('foot_l'),
        ankleR: at('foot_r'),
        kneeL: at('calf_l'),
        kneeR: at('calf_r'),
        toeL: at('ball_l'),
        toeR: at('ball_r'),
      },
    },
    { style: 'laced-boots', heel: 0.32, shaft: 1.45, quality: 'low' },
  );
  const ids = new Map(skin.skeleton.bones.map((b, i) => [b.name, i]));
  const form = shoes[0].shoe!;
  // Independent collapses along overlapping leather panels can leave
  // daylight through the boot. Switch to the same last's continuous
  // outer surface before reducing a small character.
  const simple = triangles !== undefined && triangles < 50000;
  for (const s of shoes) {
    if (simple && triangles < 12000 && (s.name.endsWith('laces') || s.name.endsWith('lining'))) continue;
    const surface = simple && s.name === 'garment.boots' ? shoeSurface(form, ids) : shoeGeometry(s, ids);
    const color = s.name.endsWith('laces') ? '#c8b595' : s.name.endsWith('sole') ? '#18181c' : '#53392d';
    const shoe = new SkinnedMesh(surface, new MeshStandardMaterial({ color, roughness: 0.75 }));
    shoe.name = s.name;
    skin.add(shoe);
    shoe.bind(skin.skeleton);
  }
  const p = body.surface.points,
    idx: number[] = [];
  const inside = (id: number) => form.hides(p[3 * id], p[3 * id + 1], p[3 * id + 2]);
  for (let i = 0; i < pack.tri.length; i += 3) {
    const a = pack.tri[i],
      b = pack.tri[i + 1],
      c = pack.tri[i + 2];
    if (!inside(pack.uvMap[a]) || !inside(pack.uvMap[b]) || !inside(pack.uvMap[c])) idx.push(a, b, c);
  }
  skin.geometry.setIndex(idx);
}

export async function uniform(
  root: string,
  style: Uniform,
  body: Body,
  eyes: Vector3[],
  maps: { colorBytes: Uint8Array },
  brows: number[][],
  triangles?: number,
) {
  const hair = await hairpiece(root, style, body, eyes);
  const { map, hem } = jersey(body, style, maps.colorBytes, brows);
  maps.colorBytes = map;
  return (skin: SkinnedMesh) => {
    const pack = body.frame.pack;
    // A small amount of ease across the close-fitting cloth.
    const pos = skin.geometry.getAttribute('position'),
      normal = skin.geometry.getAttribute('normal');
    const surface = body.surface.points.slice();
    // The neck and face have already been fitted to this particular body.
    for (const [i, id] of pack.uvMap.entries()) {
      surface[3 * id] = pos.getX(i);
      surface[3 * id + 1] = pos.getY(i);
      surface[3 * id + 2] = pos.getZ(i);
    }
    const relaxed = surface.slice();
    smoothDelta(relaxed, pack.skinTri, 14);
    const normals = vertexNormals(surface, Uint32Array.from(pack.skinTri));
    for (let i = 0; i < pack.skinVerts; i++) {
      const w = smooth(0.005, 0.055, hem[i]) * smooth(0.2, 0.32, surface[3 * i + 1]);
      for (let k = 3 * i; k < 3 * i + 3; k++)
        surface[k] += w * ((relaxed[k] - surface[k]) * 0.7 + normals[k] * 0.008);
    }
    const n = vertexNormals(surface, Uint32Array.from(pack.skinTri));
    for (const [i, id] of pack.uvMap.entries()) {
      if (hem[id] <= 0.005) continue;
      const k = 3 * id;
      pos.setXYZ(i, surface[k], surface[k + 1], surface[k + 2]);
      normal.setXYZ(i, n[k], n[k + 1], n[k + 2]);
    }
    boots(skin, body, triangles);
    skin.skeleton.getBoneByName('head')!.attach(hair);
  };
}
