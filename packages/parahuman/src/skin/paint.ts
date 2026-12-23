/**
 * The rules: how anatomy fields, a character's sliders, a seed and a style become a skin texture.
 *
 * The result is laid out in the mesh pack's UVs (see `atlas.ts`). Faces are painted as plain skin:
 * a face is a likeness, and that stays with art transfer. `head` says where the head is so a
 * caller can blend art over it.
 */
import { getBodyKernel } from '../kernel/body-kernel';
import type { HumanParams } from '../params';
import { skinAtlas } from './atlas';
import { anatomyFields, FIELD_NAMES, smoothstep, type AnatomyFields, type FieldName } from './fields';
import { LINE_NEUTRAL, type SkinLineSet } from './lines';
import { fbm, valueNoise } from './noise';
import { DEFAULT_SKIN_STYLE, MUSCLE_FEATURES, muscleDefinition, SHADE_FEATURES, type Rgb, type SkinStyle } from './style';

export type Underwear = 'none' | 'briefs' | 'briefs+top';

export interface PaintSkinOptions {
  /** Texture edge in texels (default 2048). */
  size?: number;
  /** Variety inside the rules: value drift, blush strength, moles, how the line set sits. */
  seed?: number;
  style?: SkinStyle;
  underwear?: Underwear;
  /** The drawn layer. Without one the skin is the shaded base only. */
  lines?: SkinLineSet | null;
  /** Fields computed earlier for the same params, to paint several variants without recomputing. */
  fields?: AnatomyFields;
}

export interface PaintedSkin {
  size: number;
  /** sRGB, `size * size * 3` bytes, rows top to bottom, gutters filled. */
  rgb: Uint8Array;
  /** 0..255 per texel: how much this texel belongs to the head. */
  head: Uint8Array;
  report: {
    style: string;
    seed: number;
    definition: number;
    muscleScale: number;
    lines: string | null;
    coveredTexels: number;
    fieldsMs: number;
    paintMs: number;
  };
}

const now = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());

/** Shade for every vertex: the style's weighted sum of fields, before tone mapping. */
export function vertexShade(fields: AnatomyFields, style: SkinStyle, muscleScale: number): Float32Array {
  const shade = new Float32Array(fields.nv);
  for (const [name, sign] of SHADE_FEATURES) {
    const w = sign * (style.weights[name] ?? 0) * (MUSCLE_FEATURES.has(name) ? muscleScale : 1);
    if (w === 0) continue;
    const f = fields.fields[name];
    for (let v = 0; v < fields.nv; v++) shade[v] += w * f[v];
  }
  return shade;
}

export function muscleScaleFor(params: Partial<HumanParams>, style: SkinStyle): number {
  return Math.min(style.muscleMax ?? 1.4, (style.muscleGain * muscleDefinition(params)) / Math.max(style.reference.definition, 1e-6));
}

/** Paint the skin of the body `params` describes. About three seconds at 2048, most of it the fields. */
export function paintSkin(params: HumanParams, options: PaintSkinOptions = {}): PaintedSkin {
  const size = options.size ?? 2048;
  const seed = options.seed ?? 1;
  const style = options.style ?? DEFAULT_SKIN_STYLE;
  const underwear = options.underwear ?? 'briefs';
  // Historic line sets were drawn on HM08. Never stamp their anatomy into
  // an unrelated island (for example GNM's face) on a different UV layout.
  const mesh = getBodyKernel(params['frame.basis']).skinLayout();
  const basis = mesh.layoutId ?? params['frame.basis'];
  const lineSet = (options.lines?.source?.basis ?? 'mpfb') === basis ? options.lines ?? null : null;
  const atlas = skinAtlas(size, mesh);

  const t0 = now();
  const anatomy = options.fields ?? anatomyFields(params, { scales: style.fieldScales });
  const t1 = now();
  const nv = anatomy.nv;
  const f = anatomy.fields;
  const definition = muscleDefinition(params);
  const muscleScale = muscleScaleFor(params, style);

  // Everything that varies slowly is worked out per vertex and interpolated across each triangle.
  const C_SHADE = FIELD_NAMES.length;
  const C_MOTTLE = C_SHADE + 1;
  const C_UNEVEN = C_SHADE + 2;
  const C_BLUSH_N = C_SHADE + 3;
  const C_DENSITY = C_SHADE + 4;
  const C_WARP_U = C_SHADE + 5;
  const C_WARP_V = C_SHADE + 6;
  const C_POS = C_SHADE + 7;
  const C_NAIL = C_POS + 3;
  const C = C_NAIL + (mesh.nails ? 1 : 0);
  const ch = (name: FieldName): number => FIELD_NAMES.indexOf(name);
  const V = new Float32Array(nv * C);
  const shadeV = vertexShade(anatomy, style, muscleScale);
  for (let v = 0; v < nv; v++) {
    const o = v * C;
    for (let k = 0; k < FIELD_NAMES.length; k++) V[o + k] = f[FIELD_NAMES[k]][v];
    // Noise lives on the base body, so a seed puts its marks on the same skin whatever the build.
    const x = mesh.base[v * 3];
    const y = mesh.base[v * 3 + 1];
    const z = mesh.base[v * 3 + 2];
    V[o + C_SHADE] = shadeV[v];
    V[o + C_MOTTLE] = fbm(x, y, z, 9, seed, 3);
    V[o + C_UNEVEN] = fbm(x, y, z, 6, seed + 211, 2);
    V[o + C_BLUSH_N] = fbm(x, y, z, 5, seed + 101, 2);
    V[o + C_DENSITY] = fbm(x, y, z, 3, seed + 55, 2);
    V[o + C_WARP_U] = fbm(x, y, z, 14, seed + 301, 2);
    V[o + C_WARP_V] = fbm(x, y, z, 14, seed + 302, 2);
    V[o + C_POS] = x;
    V[o + C_POS + 1] = y;
    V[o + C_POS + 2] = z;
    if (mesh.nails) V[o + C_NAIL] = mesh.nails[v];
  }
  const I = {
    ao: ch('ao'),
    light: ch('light'),
    cut: ch('cut'),
    mlight: ch('mlight'),
    nipple: ch('nipple'),
    blush: ch('blush'),
    head: ch('head'),
    briefs: ch('briefs'),
    waistband: ch('waistband'),
    top: ch('top'),
  };

  // Tone curve: shade -> position on the ramp, as a lookup table over the reference body's range.
  const edges = style.shadeEdges;
  const e0 = edges[0];
  const span = edges[edges.length - 1] - e0;
  const LUT = 2048;
  const tone = new Float32Array(LUT + 1);
  for (let i = 0, j = 0; i <= LUT; i++) {
    const s = e0 + (span * i) / LUT;
    while (j < edges.length - 2 && edges[j + 1] < s) j++;
    const width = edges[j + 1] - edges[j];
    tone[i] = (j + (width > 0 ? Math.min(1, Math.max(0, (s - edges[j]) / width)) : 1)) / (edges.length - 1);
  }
  const ramp = style.ramp;
  const rampAt = (q: number, out: Rgb): void => {
    const x = Math.min(1, Math.max(0, q)) * (ramp.length - 1);
    const i = Math.min(ramp.length - 2, Math.floor(x));
    const t = x - i;
    out[0] = ramp[i][0] * (1 - t) + ramp[i + 1][0] * t;
    out[1] = ramp[i][1] * (1 - t) + ramp[i + 1][1] * t;
    out[2] = ramp[i][2] * (1 - t) + ramp[i + 1][2] * t;
  };
  const areolaRgb: Rgb = [0, 0, 0];
  rampAt(0.12, areolaRgb);
  const moleRgb: Rgb = [0, 0, 0];
  rampAt(0.03, moleRgb);

  const lineRel = Math.min(1.5, Math.max(0.3, definition / Math.max(style.reference.definition, 1e-6)));
  const lineScale = lineSet ? (lineSet.size - 1) / (size - 1) : 1;
  const lineWarp = lineSet ? style.lineWarpPx * (lineSet.size / 2048) : 0;
  const lk = lineSet ? lineSet.size - 1 : 0;

  const rgb = new Uint8Array(size * size * 3);
  const head = new Uint8Array(size * size);
  const s = new Float32Array(C);
  const col: Rgb = [0, 0, 0];
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = y * size + x;
      const raw = atlas.tri[i];
      if (raw === -1) continue;
      const t = (raw >= 0 ? raw : -2 - raw) * 3;
      const a = mesh.uvMap[mesh.tri[t]] * C;
      const b = mesh.uvMap[mesh.tri[t + 1]] * C;
      const c = mesh.uvMap[mesh.tri[t + 2]] * C;
      const w0 = atlas.w0[i];
      const w1 = atlas.w1[i];
      const w2 = 1 - w0 - w1;
      for (let k = 0; k < C; k++) s[k] = w0 * V[a + k] + w1 * V[b + k] + w2 * V[c + k];

      const shade = s[C_SHADE] + style.mottle * span * s[C_MOTTLE];
      const q = tone[Math.min(LUT, Math.max(0, Math.round(((shade - e0) / span) * LUT)))];
      rampAt(q, col);

      if (lineSet) {
        // The drawn layer: as strong as this body is defined (never quite gone, bony landmarks
        // stay), stronger where this body has muscle form, and uneven from character to character.
        const local = Math.min(1.3, Math.max(0.4, 0.55 + 0.45 * Math.min(muscleScale, 1.5) * (Math.abs(s[I.mlight]) + s[I.cut])));
        const uneven = 0.8 + 0.4 * (0.5 + 0.5 * s[C_UNEVEN]);
        const k = style.lineGain * lineRel * local * uneven * (1 - smoothstep(0.04, 0.25, s[I.nipple]));
        const fx = Math.min(lk, Math.max(0, x * lineScale + lineWarp * s[C_WARP_U]));
        const fy = Math.min(lk, Math.max(0, y * lineScale + lineWarp * s[C_WARP_V]));
        const ix = Math.min(lk - 1, Math.floor(fx));
        const iy = Math.min(lk - 1, Math.floor(fy));
        const tx = fx - ix;
        const ty = fy - iy;
        const p = (iy * lineSet.size + ix) * 3;
        const r = p + lineSet.size * 3;
        const d = lineSet.data;
        for (let cc = 0; cc < 3; cc++) {
          const v = (d[p + cc] * (1 - tx) + d[p + 3 + cc] * tx) * (1 - ty) + (d[r + cc] * (1 - tx) + d[r + 3 + cc] * tx) * ty;
          if (v !== LINE_NEUTRAL) col[cc] *= Math.pow(v / LINE_NEUTRAL, k);
        }
      }

      // Blush: knees, elbows, knuckles, feet, shoulders. Its strength varies over the body with the seed.
      const blush = s[I.blush] * style.blushStrength * (0.75 + 0.5 * (0.5 + 0.5 * s[C_BLUSH_N]));
      // Areola: softly darken and warm the shaded pectoral skin where the nipple slider acts.
      const areola = 0.58 * smoothstep(0.06, 0.45, s[I.nipple]);
      // Moles: a handful of seeded dots, and a fine grain so flat areas are not plastic.
      const px = s[C_POS];
      const py = s[C_POS + 1];
      const pz = s[C_POS + 2];
      const mole =
        s[I.head] < 0.5
          ? 0.5 * smoothstep(0.972 - 0.012 * (0.5 + 0.5 * s[C_DENSITY]), 0.985, valueNoise(px, py, pz, 260, seed + 7))
          : 0;
      const grain = 1 + 0.012 * valueNoise(px, py, pz, 900, seed + 3);
      const nail = mesh.nails ? smoothstep(.26, .68, s[C_NAIL]) : 0;
      const areolaTint = [0.92, 0.72, 0.68];
      for (let cc = 0; cc < 3; cc++) {
        let v = col[cc] * (1 - blush + style.blushRgb[cc] * blush);
        const tintedAreola = v * areolaTint[cc] * 0.72 + areolaRgb[cc] * areolaTint[cc] * 0.28;
        v = v * (1 - areola) + tintedAreola * areola;
        v = v * (1 - mole) + moleRgb[cc] * mole;
        if (nail) v += ((cc === 0 ? 235 : 188) - v) * nail * .32;
        col[cc] = v * grain;
      }

      if (underwear !== 'none') {
        // Cloth is shaded by the large forms only, so the anatomy underneath does not print through.
        const cq = Math.min(1, Math.max(0, 0.5 + 0.9 * (s[I.light] - 0.5) + 0.5 * (s[I.ao] - 0.85)));
        const wb = s[I.waistband];
        for (let piece = 0; piece < (underwear === 'briefs+top' ? 2 : 1); piece++) {
          const inside = piece === 0 ? s[I.briefs] : s[I.top];
          if (inside < -0.012) continue;
          const band = piece === 0 ? smoothstep(0, 0.002, wb) * (1 - smoothstep(0.022, 0.024, wb)) : 0;
          const stitch = piece === 0 ? smoothstep(0.0225, 0.0235, wb) * (1 - smoothstep(0.0245, 0.0255, wb)) : 0;
          const cloth = smoothstep(-0.0015, 0.0015, inside);
          const seam = Math.min(1, cloth * (1 - smoothstep(0.003, 0.006, inside)) + stitch);
          const fabric = (0.78 + 0.36 * cq) * (1 + 0.1 * band) * (1 - 0.22 * seam);
          const contact = 1 - 0.14 * (1 - cloth) * smoothstep(-0.012, 0, inside);
          for (let cc = 0; cc < 3; cc++) col[cc] = col[cc] * contact * (1 - cloth) + style.briefsRgb[cc] * fabric * cloth;
        }
      }

      rgb[i * 3] = Math.min(255, Math.max(0, Math.round(col[0])));
      rgb[i * 3 + 1] = Math.min(255, Math.max(0, Math.round(col[1])));
      rgb[i * 3 + 2] = Math.min(255, Math.max(0, Math.round(col[2])));
      head[i] = Math.min(255, Math.max(0, Math.round(s[I.head] * 255)));
    }
  }
  fillGutters(atlas.tri, size, rgb, head, 16);
  const t2 = now();
  return {
    size,
    rgb,
    head,
    report: {
      style: style.name,
      seed,
      definition: Number(definition.toFixed(4)),
      muscleScale: Number(muscleScale.toFixed(4)),
      lines: lineSet ? lineSet.name : null,
      coveredTexels: atlas.covered,
      fieldsMs: Math.round(t1 - t0),
      paintMs: Math.round(t2 - t1),
    },
  };
}

/** Spread painted texels `rounds` texels into the empty space around them, so mip-maps and seams never show the fill colour. */
function fillGutters(tri: Int32Array, size: number, rgb: Uint8Array, head: Uint8Array, rounds: number): void {
  const filled = new Uint8Array(size * size);
  let frontier: number[] = [];
  for (let i = 0; i < filled.length; i++) {
    if (tri[i] !== -1) filled[i] = 1;
  }
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = y * size + x;
      if (!filled[i]) continue;
      if ((x > 0 && !filled[i - 1]) || (x < size - 1 && !filled[i + 1]) || (y > 0 && !filled[i - size]) || (y < size - 1 && !filled[i + size])) {
        frontier.push(i);
      }
    }
  }
  for (let round = 0; round < rounds && frontier.length; round++) {
    const next: number[] = [];
    for (const i of frontier) {
      const x = i % size;
      const y = (i - x) / size;
      for (const [dx, dy] of [[-1, 0], [1, 0], [0, -1], [0, 1]] as const) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= size || ny >= size) continue;
        const j = ny * size + nx;
        if (filled[j]) continue;
        filled[j] = 1;
        rgb[j * 3] = rgb[i * 3];
        rgb[j * 3 + 1] = rgb[i * 3 + 1];
        rgb[j * 3 + 2] = rgb[i * 3 + 2];
        head[j] = head[i];
        next.push(j);
      }
    }
    frontier = next;
  }
}

/**
 * Measure a style's tone curve and field scales on its reference body. Run once when a style's
 * weights or reference change; the result is stored in the style file.
 */
export function measureStyle(style: SkinStyle, referenceParams: HumanParams, size = 1024): Pick<SkinStyle, 'fieldScales' | 'shadeEdges'> & { definition: number } {
  const mesh = getBodyKernel(referenceParams['frame.basis']).skinLayout();
  const atlas = skinAtlas(size, mesh);
  const anatomy = anatomyFields(referenceParams);
  const definition = muscleDefinition(referenceParams);
  const shadeV = vertexShade(anatomy, { ...style, fieldScales: anatomy.scales }, style.muscleGain);
  const f = anatomy.fields;
  // Texels of bare body skin: off the head and clear of the briefs.
  const shades: number[] = [];
  for (let i = 0; i < size * size; i++) {
    const raw = atlas.tri[i];
    if (raw < 0) continue;
    const a = mesh.uvMap[mesh.tri[raw * 3]];
    const b = mesh.uvMap[mesh.tri[raw * 3 + 1]];
    const c = mesh.uvMap[mesh.tri[raw * 3 + 2]];
    const w0 = atlas.w0[i];
    const w1 = atlas.w1[i];
    const w2 = 1 - w0 - w1;
    if (w0 * f.head[a] + w1 * f.head[b] + w2 * f.head[c] >= 0.2) continue;
    if (w0 * f.briefs[a] + w1 * f.briefs[b] + w2 * f.briefs[c] >= -0.02) continue;
    shades.push(w0 * shadeV[a] + w1 * shadeV[b] + w2 * shadeV[c]);
  }
  const sorted = Float64Array.from(shades).sort();
  const bins = style.ramp.length;
  const shadeEdges: number[] = [];
  for (let k = 0; k < bins; k++) {
    const pos = (k / (bins - 1)) * (sorted.length - 1);
    const lo = Math.floor(pos);
    const t = pos - lo;
    shadeEdges.push(Number((sorted[lo] * (1 - t) + sorted[Math.min(sorted.length - 1, lo + 1)] * t).toFixed(6)));
  }
  const fieldScales = Object.fromEntries(Object.entries(anatomy.scales).map(([k, v]) => [k, Number(v.toPrecision(5))])) as SkinStyle['fieldScales'];
  return { fieldScales, shadeEdges, definition: Number(definition.toFixed(4)) };
}
