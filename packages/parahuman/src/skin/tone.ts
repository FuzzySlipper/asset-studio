/**
 * Tone matching: fit a style's colour ramp to the skin tone of a character's own art, so a body
 * painted by rule meets an art-transferred head without a seam at the neck.
 *
 * The drawing (weights, tone curve, lines) stays the style's. Only the ramp moves: a tint per
 * channel for the complexion and, when the art shows enough of the body to measure it, one gamma
 * for the contrast between lit and shaded skin.
 */
import { getBodyKernel } from '../kernel/body-kernel';
import type { HumanParams } from '../params';
import { skinAtlas } from './atlas';
import { anatomyFields, type AnatomyFields } from './fields';
import { paintSkin } from './paint';
import { retoneStyle, type Rgb, type SkinStyle } from './style';

export interface ToneMatch {
  /**
   * Where the tone was read. `body`: the art paints the body's skin, so complexion and contrast
   * both come from it. `face`: the body is dressed or unseen, so the complexion comes from the
   * face and the contrast stays the style's.
   */
  source: 'body' | 'face';
  /** `ramp' = 255 * (ramp / 255) ^ gamma * tint`, the tint per channel. */
  gamma: number;
  tint: Rgb;
  /** Texels the tone was read from, as a share of all skin texels. */
  sampleShare: number;
  /** Share of the body's skin texels that hold painted art rather than the bake's fill colour. */
  bodyPainted: number;
  /** Median art colour of the sample, and what the unmatched style painted on the same texels. */
  artMedian: Rgb;
  paintedMedian: Rgb;
}

export interface ToneMatchResult {
  style: SkinStyle;
  /** Null when the art does not show enough skin to measure; `reason` then says why and `style` is the input. */
  match: ToneMatch | null;
  reason?: string;
}

/** Gamma is held to this range: outside it the art sample is more likely wrong than the skin unusual. */
export const TONE_GAMMA_RANGE: readonly [number, number] = [0.6, 1.8];
/** The body counts as painted when at least this share of its skin texels is art, not fill. */
export const TONE_BODY_PAINTED = 0.6;

const BINS = 64;
/** How far (in red and green share of the colour) a texel may sit from the skin hue. Shaded skin is redder than lit skin, so it is generous. */
const REACH = 0.07;
const MIN_TEXELS = 800;

function quantiles(values: number[], at: number[]): number[] {
  const sorted = Float32Array.from(values).sort();
  return at.map((q) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))))]);
}

/**
 * The bake fills skin the art never reached (under clothes, behind hair) with the nearest painted
 * colour, which leaves runs of identical texels. Painted art, resampled onto a mesh, almost never
 * repeats a colour exactly along a line. So a texel is fill when it equals both neighbours along
 * any of the four lines through it.
 */
function fillMask(art: Uint8Array, size: number): Uint8Array {
  const fill = new Uint8Array(size * size);
  const same = (i: number, j: number): boolean => art[i * 3] === art[j * 3] && art[i * 3 + 1] === art[j * 3 + 1] && art[i * 3 + 2] === art[j * 3 + 2];
  for (let y = 1; y < size - 1; y++) {
    for (let x = 1; x < size - 1; x++) {
      const i = y * size + x;
      if (
        (same(i, i - 1) && same(i, i + 1)) ||
        (same(i, i - size) && same(i, i + size)) ||
        (same(i, i - size - 1) && same(i, i + size + 1)) ||
        (same(i, i - size + 1) && same(i, i + size - 1))
      ) {
        fill[i] = 1;
      }
    }
  }
  return fill;
}

/** The fullest cell of a hue histogram over the given texels: the art's skin hue, as (red share, green share). */
function dominantHue(art: Uint8Array, texels: number[]): [number, number] {
  const hist = new Float32Array(BINS * BINS);
  for (const i of texels) {
    const sum = art[i * 3] + art[i * 3 + 1] + art[i * 3 + 2];
    hist[Math.min(BINS - 1, Math.floor((art[i * 3 + 1] / sum) * BINS)) * BINS + Math.min(BINS - 1, Math.floor((art[i * 3] / sum) * BINS))]++;
  }
  let best = -1;
  let bestAt = 0;
  for (let y = 1; y < BINS - 1; y++) {
    for (let x = 1; x < BINS - 1; x++) {
      let sum = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) sum += hist[(y + dy) * BINS + x + dx];
      if (sum > best) {
        best = sum;
        bestAt = y * BINS + x;
      }
    }
  }
  return [((bestAt % BINS) + 0.5) / BINS, (Math.floor(bestAt / BINS) + 0.5) / BINS];
}

/**
 * Fit `style` to `art`, an RGB texture of the same body in the mesh pack's UV layout (`size` x
 * `size`), as baked: skin the art did not reach holds fill colour.
 */
export function matchStyleToArt(
  style: SkinStyle,
  params: HumanParams,
  art: Uint8Array,
  size: number,
  fields?: AnatomyFields,
): ToneMatchResult {
  const mesh = getBodyKernel(params['frame.basis']).skinLayout();
  const atlas = skinAtlas(size, mesh);
  const anatomy = fields ?? anatomyFields(params, { scales: style.fieldScales });
  const probe = paintSkin(params, { size, style, underwear: 'none', lines: null, fields: anatomy, seed: 1 }).rgb;
  const f = anatomy.fields;
  const fill = fillMask(art, size);

  // Sort the skin texels: body skin (where the style's own tone curve was measured: off the head,
  // clear of the briefs), the face, and whether each holds art.
  const painted: number[] = [];
  const body: number[] = [];
  const face: number[] = [];
  let strict = 0;
  let bodyAll = 0;
  for (let i = 0; i < size * size; i++) {
    const t = atlas.tri[i];
    if (t < 0) continue;
    strict++;
    const va = mesh.uvMap[mesh.tri[t * 3]];
    const vb = mesh.uvMap[mesh.tri[t * 3 + 1]];
    const vc = mesh.uvMap[mesh.tri[t * 3 + 2]];
    const w0 = atlas.w0[i];
    const w1 = atlas.w1[i];
    const w2 = 1 - w0 - w1;
    const at = (field: Float32Array): number => w0 * field[va] + w1 * field[vb] + w2 * field[vc];
    const isBody = at(f.head) < 0.2 && at(f.briefs) < -0.02;
    if (isBody) bodyAll++;
    if (fill[i] || art[i * 3] + art[i * 3 + 1] + art[i * 3 + 2] < 60) continue;
    painted.push(i);
    if (isBody) body.push(i);
    else if (at(f.face) > 0.5) face.push(i);
  }
  const bodyPainted = body.length / Math.max(1, bodyAll);
  const source: ToneMatch['source'] = bodyPainted >= TONE_BODY_PAINTED && body.length >= MIN_TEXELS ? 'body' : 'face';
  const pool = source === 'body' ? painted : face;
  if (pool.length < MIN_TEXELS) {
    return {
      style,
      match: null,
      reason: `the art paints ${(bodyPainted * 100).toFixed(0)}% of the body's skin and ${face.length} face texels: not enough to read a skin tone from`,
    };
  }
  const [hueR, hueG] = dominantHue(art, pool);
  const near = (i: number): boolean => {
    const sum = art[i * 3] + art[i * 3 + 1] + art[i * 3 + 2];
    return Math.hypot(art[i * 3] / sum - hueR, art[i * 3 + 1] / sum - hueG) <= REACH;
  };
  const sample = pool.filter(near);
  if (sample.length < MIN_TEXELS / 2) {
    return { style, match: null, reason: `only ${sample.length} texels of the art share one skin hue` };
  }

  const ln = (v: number): number => Math.log(Math.max(v, 1) / 255);
  const lum = (d: Uint8Array, i: number): number => 0.299 * d[i * 3] + 0.587 * d[i * 3 + 1] + 0.114 * d[i * 3 + 2];
  // Contrast: one gamma that carries the painted spread of lit and shaded body skin onto the art's.
  // Only the body can say: there the painted spread equals the reference art's by construction.
  let gamma = 1;
  if (source === 'body') {
    const texels = body.filter(near);
    const [aLo, aHi] = quantiles(texels.map((i) => lum(art, i)), [0.15, 0.85]);
    const [pLo, pHi] = quantiles(texels.map((i) => lum(probe, i)), [0.15, 0.85]);
    const spread = ln(pHi) - ln(pLo);
    if (spread > 1e-3) gamma = Math.min(TONE_GAMMA_RANGE[1], Math.max(TONE_GAMMA_RANGE[0], (ln(aHi) - ln(aLo)) / spread));
  }
  // Complexion: per channel, the tint that puts the painted median on the art's.
  const tint: Rgb = [1, 1, 1];
  const artMedian: Rgb = [0, 0, 0];
  const paintedMedian: Rgb = [0, 0, 0];
  for (let c = 0; c < 3; c++) {
    const [aMid] = quantiles(sample.map((i) => art[i * 3 + c]), [0.5]);
    const [pMid] = quantiles(sample.map((i) => probe[i * 3 + c]), [0.5]);
    tint[c] = Math.exp(ln(aMid) - gamma * ln(pMid));
    artMedian[c] = aMid;
    paintedMedian[c] = pMid;
  }
  return {
    style: retoneStyle(style, gamma, tint),
    match: {
      source,
      gamma: Number(gamma.toFixed(3)),
      tint: tint.map((x) => Number(x.toFixed(3))) as Rgb,
      sampleShare: Number((sample.length / Math.max(1, strict)).toFixed(4)),
      bodyPainted: Number(bodyPainted.toFixed(4)),
      artMedian,
      paintedMedian,
    },
  };
}
