import { DoubleSide, Mesh, SkinnedMesh, Vector3 } from 'three';
import { studyParameters } from '../rig/portrait';
import { createHuman, getSkinnedVertex8, PORTRAIT_STANCE, type CapturedOutfit, type HumanModel, type HumanParams, type HumanQuality, type PoseSpec, type PortraitStance, type SurfaceMode, type WigSurface } from '../index';

export interface BodyRecipe {
  params: Partial<HumanParams>;
  hairCapture?: 'orbit';
  wig?: WigSurface;
  /** Symmetric pose offsets in degrees, positive away from the body. */
  stance: { arms: number; legs: number; profile?: 'portrait' } & Partial<PortraitStance>;
}

export interface Framing {
  target: [number, number, number];
  orthoScale: number;
  pitch: number;
  size: number;
  frames: number;
}

export function stancePose(stance: BodyRecipe['stance']): PoseSpec {
  const { arms, legs, profile, ...detail } = stance;
  if (profile === 'portrait') return { name: 'Portrait', portrait: { ...PORTRAIT_STANCE, arms, legs, ...detail } };
  return { rotations: {
    'upperarm.L': [0, 0, arms], 'upperarm.R': [0, 0, -arms],
    'thigh.L': [0, 0, legs], 'thigh.R': [0, 0, -legs],
    'foot.L': [0, 0, -legs], 'foot.R': [0, 0, legs],
  } };
}

export function buildSubject(recipe: BodyRecipe, quality: HumanQuality = 'low', surfaceMode: SurfaceMode = 'styled',
  outfit?: CapturedOutfit) {
  const params = studyParameters(recipe.params,recipe.stance);
  const h = createHuman({ params, quality, surfaceMode, wig: recipe.wig, textures: false, seed: 1, outfit });
  h.setPose(stancePose(recipe.stance));
  return h;
}

export interface Surface {
  points: Float32Array;
  faces: Uint32Array;
  normals: Float32Array;
  parts: { mesh: Mesh; start: number; count: number }[];
}

/** Snapshot the visible authored pose, including hair nodes and both hands.
 * Keep original mesh/vertex correspondence for projection back to the rig. */
export function snapshot(h: Pick<HumanModel, 'root'>, withNormals = true): Surface {
  h.root.updateMatrixWorld(true);
  const parts: Surface['parts'] = [];
  let vertices = 0, indices = 0;
  h.root.traverseVisible(object => {
    if (!(object instanceof Mesh)) return;
    const g = object.geometry, count = g.getAttribute('position').count;
    parts.push({ mesh: object, start: vertices, count });
    vertices += count; indices += g.index?.count ?? count;
  });
  const points = new Float32Array(vertices * 3), faces = new Uint32Array(indices);
  const normals = new Float32Array(withNormals ? points.length : 0);
  const p = new Vector3();
  let corner = 0;
  for (const { mesh, start, count } of parts) {
    const g = mesh.geometry;
    const useSkin8 = mesh instanceof SkinnedMesh && Boolean(g.getAttribute('JOINTS_1') && g.getAttribute('WEIGHTS_1'));
    if (mesh instanceof SkinnedMesh && !useSkin8) mesh.skeleton.update();
    for (let i = 0; i < count; i++) {
      if (useSkin8) getSkinnedVertex8(mesh, i, p);
      else mesh.getVertexPosition(i, p);
      p.applyMatrix4(mesh.matrixWorld).toArray(points, (start + i) * 3);
    }
    const index = g.index, length = index?.count ?? count;
    for (let i = 0; i < length; i++) faces[corner++] = start + (index ? index.getX(i) : i);
  }
  if (withNormals) {
    const a = new Vector3(), b = new Vector3(), c = new Vector3();
    for (let i = 0; i < faces.length; i += 3) {
      a.fromArray(points, faces[i] * 3);
      b.fromArray(points, faces[i + 1] * 3).sub(a);
      c.fromArray(points, faces[i + 2] * 3).sub(a);
      b.cross(c);
      for (let k = 0; k < 3; k++) {
        const j = faces[i + k] * 3;
        normals[j] += b.x; normals[j + 1] += b.y; normals[j + 2] += b.z;
      }
    }
    for (let j = 0; j < normals.length; j += 3) p.fromArray(normals, j).normalize().toArray(normals, j);
  }
  return { points, faces, normals, parts };
}

export function camera(f: Framing, yaw: number) {
  const a = yaw * Math.PI / 180, e = f.pitch * Math.PI / 180;
  const right = [Math.cos(a), 0, -Math.sin(a)];
  const up = [-Math.sin(a) * Math.sin(e), Math.cos(e), -Math.cos(a) * Math.sin(e)];
  const forward = [Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e)];
  return { azimuth_deg: yaw, elevation_deg: f.pitch, right, up, v_to_cam: forward, target: f.target,
    location: f.target.map((v, i) => v + 5 * forward[i]), ortho_scale: f.orthoScale };
}

export function project(surface: Surface, f: Framing, yaw: number, size: number) {
  const { right, up, v_to_cam: dir } = camera(f, yaw);
  const out = new Float32Array(surface.points.length), scale = size / f.orthoScale;
  for (let i = 0; i < out.length; i += 3) {
    const x = surface.points[i] - f.target[0], y = surface.points[i + 1] - f.target[1], z = surface.points[i + 2] - f.target[2];
    out[i] = size / 2 + scale * (x * right[0] + z * right[2]);
    out[i + 1] = size / 2 - scale * (x * up[0] + y * up[1] + z * up[2]);
    out[i + 2] = x * dir[0] + y * dir[1] + z * dir[2];
  }
  return out;
}

export const PART_ID = {
  body: 0,
  handL: 1,
  handR: 2,
  shoeL: 3,
  shoeR: 4,
  hair: 5,
  top: 6,
  bottom: 7,
  belt: 8,
  outerwear: 9,
  armor: 10,
} as const;

export type PartId = (typeof PART_ID)[keyof typeof PART_ID];

export interface Raster { mask: Uint8Array; depth: Float32Array; shade: Uint8Array; rgb?: Uint8ClampedArray; ids?: Uint8Array }

/** Semantic part ID used by region scoring, garment-boundary reports, and fitting.
 * Preserves legacy IDs 1..5 (hands, shoes, hair) and adds 6..10 for garments and armor. */
export function featureId(mesh: Mesh): PartId {
  const n = mesh.name.replace(/^(garment\.[a-z]+)\.lining$/, '$1');
  if (n === 'body.hand.L') return PART_ID.handL;
  if (n === 'body.hand.R') return PART_ID.handR;
  if (/^outfit\.(shoe|sole)\.L$/.test(n)) return PART_ID.shoeL;
  if (/^outfit\.(shoe|sole)\.R$/.test(n)) return PART_ID.shoeR;
  if (n === 'wig' || /^(hair|bang|ponytail)/.test(n)) return PART_ID.hair;
  if (/^garment\.(tunic|robe|shirt|longsleeve|tee|tank|jerkin|captured)$/.test(n) || /^outfit\.(top|sleeve)/.test(n)) {
    return PART_ID.top;
  }
  if (/^garment\.(trousers|breeches|jeans|shorts|skirt)$/.test(n) || /^outfit\.(pant|pelvis)/.test(n)) {
    return PART_ID.bottom;
  }
  if (n === 'garment.belt' || n === 'outfit.belt') return PART_ID.belt;
  if (/^garment\.(cloak|tabard)$/.test(n)) return PART_ID.outerwear;
  if (/^armor\./.test(n)) return PART_ID.armor;
  if (n === 'garment.boots' || n === 'garment.sneakers') return PART_ID.shoeL;
  return PART_ID.body;
}

const MPFB_HAND_L_RE = /^(hand_l|(?:index|middle|ring|pinky|thumb)_0[123]_l)$/;
const MPFB_HAND_R_RE = /^(hand_r|(?:index|middle|ring|pinky|thumb)_0[123]_r)$/;

function fillPartTags(tags: Uint8Array, part: Surface['parts'][number]): void {
  const mesh = part.mesh;
  const baseId = featureId(mesh);
  if (mesh.name === 'garment.boots' || mesh.name === 'garment.sneakers') {
    const pos = mesh.geometry.getAttribute('position');
    for (let i = 0; i < part.count; i++) {
      tags[part.start + i] = pos.getX(i) >= 0 ? PART_ID.shoeL : PART_ID.shoeR;
    }
    return;
  }
  if (mesh.name === 'body.skin' && mesh instanceof SkinnedMesh && mesh.userData.kernel === 'mpfb-morph-v1') {
    tags.fill(PART_ID.body, part.start, part.start + part.count);
    const bones = mesh.skeleton.bones;
    const handLBones = new Set<number>();
    const handRBones = new Set<number>();
    for (let b = 0; b < bones.length; b++) {
      if (MPFB_HAND_L_RE.test(bones[b].name)) handLBones.add(b);
      else if (MPFB_HAND_R_RE.test(bones[b].name)) handRBones.add(b);
    }
    const si = mesh.geometry.getAttribute('skinIndex');
    const sw = mesh.geometry.getAttribute('skinWeight');
    if (si && sw && (handLBones.size || handRBones.size)) {
      for (let i = 0; i < part.count; i++) {
        let wL = 0, wR = 0;
        for (let k = 0; k < 4; k++) {
          const idx = si.getComponent(i, k);
          const w = sw.getComponent(i, k);
          if (handLBones.has(idx)) wL += w;
          else if (handRBones.has(idx)) wR += w;
        }
        if (wL >= 0.45) tags[part.start + i] = PART_ID.handL;
        else if (wR >= 0.45) tags[part.start + i] = PART_ID.handR;
      }
    }
    return;
  }
  tags.fill(baseId, part.start, part.start + part.count);
}

/** Orthographic, outward-facing triangle rasterizer shared by fitting, guide
 * movies and texture visibility. Pixel centres and depth match Puppet Studio. */
export function raster(surface: Surface, f: Framing, yaw: number, size: number, shaded = false, vertexRgb?: Float32Array, featurePass = false): Raster {
  const screen = project(surface, f, yaw, size), ix = surface.faces;
  const mask = new Uint8Array(size * size), depth = new Float32Array(shaded || featurePass ? mask.length : 0).fill(-Infinity);
  const ids = featurePass ? new Uint8Array(mask.length) : undefined;
  const tags = featurePass ? new Uint8Array(screen.length/3) : undefined;
  if (tags) for (const part of surface.parts) fillPartTags(tags, part);
  // Track which vertices belong to DoubleSide materials (thin cloth garments like cloaks, robes, skirts, hems).
  const vertDoubleSide = new Uint8Array(screen.length / 3);
  for (const part of surface.parts) {
    const mat = part.mesh.material;
    const isDouble = Array.isArray(mat) ? mat.some((m) => m.side === DoubleSide) : mat?.side === DoubleSide;
    if (isDouble) vertDoubleSide.fill(1, part.start, part.start + part.count);
  }
  const shade = new Uint8Array(shaded ? mask.length : 0);
  const rgb = vertexRgb ? new Uint8ClampedArray(size * size * 3) : undefined;
  const light = new Float32Array(shaded ? screen.length / 3 : 0);
  if (shaded) {
    const { right, up, v_to_cam: view } = camera(f, yaw);
    const dir = view.map((v, k) => 0.76 * v + 0.48 * up[k] - 0.43 * right[k]);
    for (let v = 0; v < light.length; v++) {
      const k = v * 3, n = surface.normals;
      const dot = n[k] * dir[0] + n[k + 1] * dir[1] + n[k + 2] * dir[2];
      const ndl = vertDoubleSide[v] ? Math.abs(dot) : Math.max(0, dot);
      light[v] = 97 + 124 * ndl;
    }
  }
  for (let t = 0; t < ix.length; t += 3) {
    const a = ix[t] * 3, b = ix[t + 1] * 3, c = ix[t + 2] * 3;
    const ax = screen[a], ay = screen[a + 1], bx = screen[b], by = screen[b + 1], cx = screen[c], cy = screen[c + 1];
    const abx = bx - ax, aby = by - ay, acx = cx - ax, acy = cy - ay;
    const area = abx * acy - aby * acx;
    if (vertDoubleSide[ix[t]]) {
      if (Math.abs(area) <= 1e-6) continue;
    } else if (area >= -1e-6) {
      continue;
    }
    const x0 = Math.max(0, Math.ceil(Math.min(ax, bx, cx) - 0.5)), x1 = Math.min(size - 1, Math.floor(Math.max(ax, bx, cx) - 0.5));
    const y0 = Math.max(0, Math.ceil(Math.min(ay, by, cy) - 0.5)), y1 = Math.min(size - 1, Math.floor(Math.max(ay, by, cy) - 0.5));
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const dx = x + 0.5 - ax, dy = y + 0.5 - ay;
      const u = (dx * acy - dy * acx) / area, v = (abx * dy - aby * dx) / area;
      if (u < 0 || v < 0 || u + v > 1) continue;
      const i = y * size + x;
      mask[i] = 1;
      if (!shaded && !featurePass) continue;
      const w = 1 - u - v, z = w * screen[a + 2] + u * screen[b + 2] + v * screen[c + 2];
      if (z <= depth[i]) continue;
      depth[i] = z;
      if (ids && tags) ids[i] = tags[ix[t]];
      if (shaded) shade[i] = Math.round(w * light[ix[t]] + u * light[ix[t + 1]] + v * light[ix[t + 2]]);
      if (rgb && vertexRgb) for (let k = 0; k < 3; k++) rgb[i * 3 + k] = w * vertexRgb[a + k] + u * vertexRgb[b + k] + v * vertexRgb[c + k];
    }
  }
  return { mask, depth, shade, rgb, ids };
}
