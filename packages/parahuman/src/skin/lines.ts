/**
 * Line sets: the drawn layer of a skin (muscle separations, bony landmarks, small highlights),
 * kept apart from the shading so a style can redraw it without touching the rules.
 *
 * A line set is an image in the mesh pack's UV layout where 128 means "leave the skin alone",
 * darker draws a line and lighter a highlight. Because every body shares that layout, one line set
 * fits every body. It is made once from art baked onto a body (`liftLineSet`) and stored as a
 * `.aspack` beside the other parahuman packs.
 */
import { unzlibSync, zlibSync } from 'fflate';
import { getBodyKernel, type SkinLayout } from '../kernel/body-kernel';
import type { HumanParams } from '../params';
import { skinAtlas, type SkinAtlas } from './atlas';
import { anatomyFields, smoothstep, type FieldScales } from './fields';

/** The line set a caller gets when it does not name one, looked up beside the other parahuman packs. */
export const DEFAULT_LINE_SET_FILE = 'skin-lines.aspack';
export const LINE_NEUTRAL = 128;
/** A line may darken to 0.55 of the skin and a highlight brighten to 1.30. */
export const LINE_RANGE: readonly [number, number] = [0.55, 1.3];

export interface SkinLineSet {
  name: string;
  size: number;
  /** RGB, `size * size * 3` bytes, 128 neutral. */
  data: Uint8Array;
  /** Where it came from: free-form notes written by `liftLineSet`. */
  source?: Record<string, unknown>;
}

// ───────────────────────────── storage ─────────────────────────────

export function encodeLineSet(set: SkinLineSet): Uint8Array {
  const header = new TextEncoder().encode(
    JSON.stringify({
      schema: 'aspack/1',
      rawBytes: set.data.length,
      chunks: { lines: { offset: 0, length: set.data.length } },
      meta: { kind: 'skin-lines', name: set.name, size: set.size, channels: 3, neutral: LINE_NEUTRAL, source: set.source ?? {} },
    }),
  );
  const payload = zlibSync(set.data, { level: 6 });
  const out = new Uint8Array(16 + header.length + payload.length);
  out.set([0x41, 0x53, 0x50, 0x4b, 1], 0);
  const dv = new DataView(out.buffer);
  dv.setUint32(8, header.length, true);
  dv.setUint32(12, payload.length, true);
  out.set(header, 16);
  out.set(payload, 16 + header.length);
  return out;
}

export function decodeLineSet(bytes: Uint8Array): SkinLineSet {
  if (bytes.length < 16 || bytes[0] !== 0x41 || bytes[1] !== 0x53 || bytes[2] !== 0x50 || bytes[3] !== 0x4b || bytes[4] !== 1) {
    throw new Error('Not an .aspack file');
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const headerLen = dv.getUint32(8, true);
  const payloadLen = dv.getUint32(12, true);
  const header = JSON.parse(new TextDecoder().decode(bytes.subarray(16, 16 + headerLen))) as {
    chunks: Record<string, { offset: number; length: number }>;
    meta: { kind?: string; name?: string; size?: number; source?: Record<string, unknown> };
  };
  if (header.meta.kind !== 'skin-lines') throw new Error(`This .aspack holds "${header.meta.kind ?? 'something else'}", not a skin line set`);
  const raw = unzlibSync(bytes.subarray(16 + headerLen, 16 + headerLen + payloadLen));
  const ref = header.chunks.lines;
  const size = Number(header.meta.size);
  if (!ref || ref.length !== size * size * 3) throw new Error('Skin line set is damaged: its image does not match its size');
  return { name: String(header.meta.name ?? 'lines'), size, data: raw.slice(ref.offset, ref.offset + ref.length), source: header.meta.source };
}

// ───────────────────────────── lifting from art ─────────────────────────────

/** Three box blurs: close to a Gaussian of the given sigma, in time that does not depend on it. */
function blur(src: Float32Array, size: number, sigma: number): Float32Array {
  const radius = Math.max(1, Math.round((Math.sqrt(4 * sigma * sigma + 1) - 1) / 2));
  let a = Float32Array.from(src);
  let b = new Float32Array(src.length);
  const win = 2 * radius + 1;
  for (let pass = 0; pass < 3; pass++) {
    for (let y = 0; y < size; y++) {
      const row = y * size;
      let sum = 0;
      for (let x = -radius; x <= radius; x++) sum += a[row + Math.min(size - 1, Math.max(0, x))];
      for (let x = 0; x < size; x++) {
        b[row + x] = sum / win;
        sum += a[row + Math.min(size - 1, x + radius + 1)] - a[row + Math.max(0, x - radius)];
      }
    }
    for (let x = 0; x < size; x++) {
      let sum = 0;
      for (let y = -radius; y <= radius; y++) sum += b[Math.min(size - 1, Math.max(0, y)) * size + x];
      for (let y = 0; y < size; y++) {
        a[y * size + x] = sum / win;
        sum += b[Math.min(size - 1, y + radius + 1) * size + x] - b[Math.max(0, y - radius) * size + x];
      }
    }
  }
  return a;
}

/**
 * For every skin texel, the UV of the same spot on the other side of the body. The base mesh is
 * exactly symmetric, so each triangle has a mirror triangle.
 */
function mirrorUvs(atlas: SkinAtlas, mesh: SkinLayout): Float32Array {
  const nv = mesh.skinVerts;
  const key = (x: number, y: number, z: number): string => `${Math.round(x * 2e4)},${Math.round(y * 2e4)},${Math.round(z * 2e4)}`;
  const byPosition = new Map<string, number>();
  for (let v = 0; v < nv; v++) byPosition.set(key(mesh.base[v * 3], mesh.base[v * 3 + 1], mesh.base[v * 3 + 2]), v);
  const mirror = new Int32Array(nv);
  for (let v = 0; v < nv; v++) mirror[v] = byPosition.get(key(-mesh.base[v * 3], mesh.base[v * 3 + 1], mesh.base[v * 3 + 2])) ?? -1;
  const nt = mesh.tri.length / 3;
  const triKey = (a: number, b: number, c: number): number => {
    const lo = Math.min(a, b, c);
    const hi = Math.max(a, b, c);
    return (lo * nv + (a + b + c - lo - hi)) * nv + hi;
  };
  const triByCorners = new Map<number, number>();
  for (let t = 0; t < nt; t++) {
    triByCorners.set(triKey(mesh.uvMap[mesh.tri[t * 3]], mesh.uvMap[mesh.tri[t * 3 + 1]], mesh.uvMap[mesh.tri[t * 3 + 2]]), t);
  }
  // For each triangle corner, the render vertex that plays the same part in the mirror triangle.
  const partner = new Int32Array(nt * 3).fill(-1);
  for (let t = 0; t < nt; t++) {
    const m = [0, 1, 2].map((k) => mirror[mesh.uvMap[mesh.tri[t * 3 + k]]]);
    if (m.some((v) => v < 0)) continue;
    const other = triByCorners.get(triKey(m[0], m[1], m[2]));
    if (other === undefined) continue;
    for (let k = 0; k < 3; k++) {
      for (let j = 0; j < 3; j++) {
        const rv = mesh.tri[other * 3 + j];
        if (mesh.uvMap[rv] === m[k]) partner[t * 3 + k] = rv;
      }
    }
  }
  const size = atlas.size;
  const out = new Float32Array(size * size * 2).fill(-1);
  for (let i = 0; i < size * size; i++) {
    const raw = atlas.tri[i];
    if (raw === -1) continue;
    const t = raw >= 0 ? raw : -2 - raw;
    const a = partner[t * 3];
    const b = partner[t * 3 + 1];
    const c = partner[t * 3 + 2];
    if (a < 0 || b < 0 || c < 0) continue;
    const w0 = atlas.w0[i];
    const w1 = atlas.w1[i];
    const w2 = 1 - w0 - w1;
    out[i * 2] = w0 * mesh.uv[a * 2] + w1 * mesh.uv[b * 2] + w2 * mesh.uv[c * 2];
    out[i * 2 + 1] = w0 * mesh.uv[a * 2 + 1] + w1 * mesh.uv[b * 2 + 1] + w2 * mesh.uv[c * 2 + 1];
  }
  return out;
}

export interface LiftOptions {
  name?: string;
  /** Blur radius that separates drawing from shading, in texels at 2048 (default 14). */
  sigma?: number;
  /**
   * Average each side of the body with the other (default false). It halves smears that are on one
   * side only, but the two sides of a drawing never line up exactly, so it also softens every line.
   */
  symmetric?: boolean;
  /** Occlusion below which the art is not trusted at all, and above which it is trusted fully (default [0.45, 0.65]). */
  hidden?: [number, number];
  /** Ignore deviations smaller than this share of the skin value (default 0.02): paint noise, not drawing. */
  floor?: number;
  /** The style's field scales, so the trust masks match the bodies the set will be used on. */
  scales: FieldScales;
}

/**
 * Separate an art texture's drawing from its shading: the art divided by a blurred copy of itself.
 * `art` is RGB in the mesh pack's UV layout (`size` x `size`), baked on the body `params` describes.
 * The head, cloth, hands and feet are left neutral: the art there is not skin drawing.
 */
export function liftLineSet(art: Uint8Array, size: number, params: HumanParams, options: LiftOptions): SkinLineSet {
  const mesh = getBodyKernel(params['frame.basis']).skinLayout();
  const atlas = skinAtlas(size, mesh);
  const { fields } = anatomyFields(params, { scales: options.scales });
  const n = size * size;
  const sigma = (options.sigma ?? 14) * (size / 2048);
  const floor = options.floor ?? 0.02;
  const hidden = options.hidden ?? [0.45, 0.65];

  const mask = new Float32Array(n);
  const trust = new Float32Array(n);
  const nippleSeed = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const raw = atlas.tri[i];
    if (raw === -1) continue;
    mask[i] = 1;
    const t = raw >= 0 ? raw : -2 - raw;
    const a = mesh.uvMap[mesh.tri[t * 3]];
    const b = mesh.uvMap[mesh.tri[t * 3 + 1]];
    const c = mesh.uvMap[mesh.tri[t * 3 + 2]];
    const w0 = atlas.w0[i];
    const w1 = atlas.w1[i];
    const w2 = 1 - w0 - w1;
    const at = (f: Float32Array): number => w0 * f[a] + w1 * f[b] + w2 * f[c];
    if (at(fields.nipple) > 0.05) nippleSeed[i] = 1;
    // Trust the art only where it is skin drawing an artist could see while painting a turnaround:
    // off the cloth, the head, and the nipples (painted procedurally from the mesh so art nipples
    // never double up with the procedural areola), short of the hands and feet, and out of places
    // a turnaround only shows edge-on (armpits, flank under the arm, inner thigh).
    trust[i] =
      (1 - smoothstep(-0.03, -0.012, at(fields.briefs))) *
      (1 - smoothstep(0.1, 0.4, at(fields.head))) *
      (1 - smoothstep(0.1, 0.5, at(fields.extremity))) *
      smoothstep(hidden[0], hidden[1], at(fields.ao));
  }
  const nippleHalo = blur(nippleSeed, size, 18 * (size / 2048));
  for (let i = 0; i < n; i++) {
    if (nippleHalo[i] > 0.01) trust[i] *= 1 - smoothstep(0.02, 0.14, nippleHalo[i]);
  }
  const trustSoft = blur(trust, size, 2 * (size / 2048));
  for (let i = 0; i < n; i++) trust[i] = Math.min(trust[i], trustSoft[i]);

  const weight = blur(mask, size, sigma);
  const ratio = new Float32Array(n * 3).fill(1);
  const channel = new Float32Array(n);
  for (let c = 0; c < 3; c++) {
    for (let i = 0; i < n; i++) channel[i] = (art[i * 3 + c] + 1) * mask[i];
    const low = blur(channel, size, sigma);
    for (let i = 0; i < n; i++) {
      if (mask[i] === 0) continue;
      const r = (art[i * 3 + c] + 1) / Math.max(low[i] / Math.max(weight[i], 1e-6), 1);
      ratio[i * 3 + c] = 1 + (Math.min(LINE_RANGE[1], Math.max(LINE_RANGE[0], r)) - 1) * trust[i];
    }
  }

  let lines = ratio;
  if (options.symmetric ?? false) {
    const muv = mirrorUvs(atlas, mesh);
    lines = Float32Array.from(ratio);
    const k = size - 1;
    for (let i = 0; i < n; i++) {
      if (mask[i] === 0 || muv[i * 2] < 0) continue;
      const fx = Math.min(k, Math.max(0, muv[i * 2] * k));
      const fy = Math.min(k, Math.max(0, muv[i * 2 + 1] * k));
      const ix = Math.min(k - 1, Math.floor(fx));
      const iy = Math.min(k - 1, Math.floor(fy));
      const tx = fx - ix;
      const ty = fy - iy;
      const p = (iy * size + ix) * 3;
      const q = p + size * 3;
      for (let c = 0; c < 3; c++) {
        const other = (ratio[p + c] * (1 - tx) + ratio[p + 3 + c] * tx) * (1 - ty) + (ratio[q + c] * (1 - tx) + ratio[q + 3 + c] * tx) * ty;
        lines[i * 3 + c] = 0.5 * (ratio[i * 3 + c] + other);
      }
    }
  }

  const data = new Uint8Array(n * 3).fill(LINE_NEUTRAL);
  let drawn = 0;
  for (let i = 0; i < n; i++) {
    if (mask[i] === 0) continue;
    // The floor is judged on the pixel's overall deviation, so a faint line keeps its colour.
    const dev = Math.abs((lines[i * 3] + lines[i * 3 + 1] + lines[i * 3 + 2]) / 3 - 1);
    const keep = smoothstep(floor * 0.5, floor * 1.5, dev);
    if (keep > 0.5) drawn++;
    for (let c = 0; c < 3; c++) {
      const v = 1 + (lines[i * 3 + c] - 1) * keep;
      data[i * 3 + c] = Math.min(255, Math.max(0, Math.round(v * LINE_NEUTRAL)));
    }
  }
  return {
    name: options.name ?? 'lines',
    size,
    data,
    source: {
      basis: mesh.layoutId ?? params['frame.basis'],
      sigma: options.sigma ?? 14,
      symmetric: options.symmetric ?? false,
      floor,
      hidden,
      drawnShare: Number((drawn / Math.max(1, atlas.covered)).toFixed(4)),
    },
  };
}
