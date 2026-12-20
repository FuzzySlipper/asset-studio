/**
 * Concept-art & reference-photo auto-align engine for `@asset-studio/parahuman`.
 *
 * Pure TypeScript (works identically in browser zero-server editors and Node/CLI
 * across any registered `BodyKernel`: MPFB2, MetaHuman, or custom studio bases).
 *
 * Pipeline:
 *   1. Foreground silhouette extraction (alpha or border-flood background separation + hole recovery)
 *      with linear-time Felzenszwalb–Huttenlocher exact Euclidean Distance Transform (EDT)
 *      and horizontal scanline width/depth profile extraction.
 *   2. Fast 2D orthographic/perspective mesh projection with smooth pose nuisance alignment
 *      (`armDropDeg`, `legSpreadDeg`) so both T/A-pose turnarounds and relaxed standing
 *      concept art align cleanly without WebGL/headless-browser overhead.
 *   3. Three-stage coarse-to-fine coordinate pattern search (with optional pinned sliders &
 *      optional 2D body/face landmark targets):
 *        - Stage 1: Frame & macro proportions (`frame.*`, `body.gender/fat/muscle`, widths)
 *        - Stage 2: Torso, bust, limb girth & side profile (`body.*`)
 *        - Stage 3: High-res head & facial contour zoom (`head.*`)
 *   4. Diagnostic overlay RGBA renderer (`renderFitDiagnostic`) drawing reference backdrop,
 *      contours, and colored mm-gap markers (green `< 4 mm`, red outside, blue inside).
 */
import type { Vector3Tuple } from 'three';
import { getBodyKernel, resolveBasisId } from './kernel/body-kernel';
import type { BodyBasisId, MorphEvaluation } from './kernel/types';
import {
  DEFAULT_PARAMS,
  PARAM_BY_ID,
  clampParams,
  createDefaultParams,
  type HumanParams,
  type ParamId,
} from './params';
import type { RasterImage } from './skin/png';

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);
const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);
const smoothstep = (e0: number, e1: number, x: number): number => {
  const t = clamp01((x - e0) / (e1 - e0 || 1e-6));
  return t * t * (3 - 2 * t);
};

export type RefViewKind = 'front' | 'side' | 'back';

/** Normalized 2D landmark coordinate in image space (`u ∈ [0,1]` left->right, `v ∈ [0,1]` top->bottom). */
export interface RefLandmark2D {
  u: number;
  v: number;
  weight?: number;
}

export interface RefViewInput {
  kind: RefViewKind;
  image: RasterImage;
  /** For `side` views: which way the character faces (`auto` detects from nose & foot protrusion). */
  facing?: 'right' | 'left' | 'auto';
  /** Optional 2D landmarks keyed by canonical landmark id (e.g. `crown`, `eye.L`, `nose.tip`, `shoulder.L`, `hip.L`). */
  landmarks?: Partial<Record<string, RefLandmark2D>>;
  /** Optional explicit background tolerance (0..120 RGB distance) for opaque images. */
  bgTolerance?: number;
}

export interface RefFitOptions {
  /** Target body kernel id (`mpfb` or `metahuman`; defaults to `baseParams['frame.basis'] ?? 'mpfb'`). */
  basis?: BodyBasisId;
  /** Starting parameters (e.g. from a preset or existing recipe). */
  baseParams?: Partial<HumanParams>;
  /** Slider IDs locked during optimization (their values from `baseParams` / `pinnedValues` will not change). */
  pinned?: ReadonlyArray<ParamId>;
  /** Clothed / concept-art mode: increases anatomical prior regularization and tolerates hair/garment volume. */
  clothed?: boolean;
  /** Projection model (`ortho` default; `perspective` uses `fovDeg`). */
  projection?: 'ortho' | 'perspective';
  fovDeg?: number;
  /** Max optimization passes per stage (1 = fast interactive, 2 = balanced default, 3 = thorough). */
  quality?: 1 | 2 | 3;
  /** Whether to fit `head.*` sliders in Stage 3 (default true). */
  fitHead?: boolean;
  /** Optional progress callback for browser/CLI UX. */
  onProgress?: (stage: string, fraction: number) => void;
}

export interface ExtractedSilhouette {
  kind: RefViewKind;
  width: number;
  height: number;
  /** Binary foreground mask (`1` = fg, `0` = bg) at full source image resolution. */
  mask: Uint8Array;
  /** Tight foreground bounding box in source pixel coordinates `[x0, y0, x1, y1]` (inclusive). */
  bbox: [number, number, number, number];
  /** Torso-weighted horizontal center in source pixel coordinates. */
  centerX: number;
  /** Resolved facing direction for `side` views (`+1` = facing right/+X_img, `-1` = facing left/-X_img). */
  sideSign: 1 | -1;
  /** Coarse silhouette-derived structural ratios (normalized height `0=soles..1=crown`). */
  ratios: {
    widthAtShoulder: number;
    widthAtChest: number;
    widthAtWaist: number;
    widthAtHip: number;
    widthAtHead: number;
    neckYFrac: number;
    crotchYFrac: number;
    headHeightFrac: number;
    armPoseGuessDeg: number;
    legSpreadGuessDeg: number;
  };
}

export interface GapSample {
  /** Pixel position in the diagnostic panel grid. */
  x: number;
  y: number;
  /** Signed distance in mm (`>0` model outside ref, `<0` model inside ref, `|mm|<4` green). */
  gapMm: number;
}

export interface RefViewFitMetrics {
  kind: RefViewKind;
  iou: number;
  headIou: number;
  meanGapMm: number;
  p95GapMm: number;
  within4mmPct: number;
  sideSign: 1 | -1;
  samples: GapSample[];
}

export interface RefFitResult {
  basis: BodyBasisId;
  params: HumanParams;
  /** Only the sliders changed relative to `baseParams` (rounded cleanly). */
  deltaParams: Partial<HumanParams>;
  /** Fitted nuisance pose alignment used during projection (`armDropDeg` from horizontal T-pose). */
  fittedPose: {
    armDropDeg: number;
    armPitchDeg: number;
    legSpreadDeg: number;
    yOffsetM: number;
  };
  overallIou: number;
  meanGapMm: number;
  within4mmPct: number;
  views: RefViewFitMetrics[];
  evaluations: number;
  elapsedMs: number;
  /** Internal working grids retained so `renderFitDiagnostic` needs zero re-rasterization. */
  _diagnostics: DiagnosticPanelData[];
}

export interface DiagnosticPanelData {
  kind: RefViewKind;
  label: string;
  width: number;
  height: number;
  refImage: RasterImage;
  /** Crop region in `refImage` `[x0, y0, x1, y1]` mapped to this panel. */
  srcCrop: [number, number, number, number];
  refMask: Uint8Array;
  modelMask: Uint8Array;
  iou: number;
  meanGapMm: number;
  p95GapMm: number;
  within4mmPct: number;
  samples: GapSample[];
}

// ── 1. Linear-time 2D exact Euclidean Distance Transform (Felzenszwalb & Huttenlocher) ──

function edt1d(f: Float32Array, n: number, d: Float32Array, v: Int32Array, z: Float32Array): void {
  let k = 0;
  v[0] = 0;
  z[0] = -1e20;
  z[1] = 1e20;
  for (let q = 1; q < n; q++) {
    let s = ((f[q]! + q * q) - (f[v[k]!]! + v[k]! * v[k]!)) / (2 * q - 2 * v[k]!);
    while (s <= z[k]!) {
      k--;
      s = ((f[q]! + q * q) - (f[v[k]!]! + v[k]! * v[k]!)) / (2 * q - 2 * v[k]!);
    }
    k++;
    v[k] = q;
    z[k] = s;
    z[k + 1] = 1e20;
  }
  k = 0;
  for (let q = 0; q < n; q++) {
    while (z[k + 1]! < q) k++;
    const dq = q - v[k]!;
    d[q] = dq * dq + f[v[k]!]!;
  }
}

function computeEdt(mask: Uint8Array, w: number, h: number, targetVal: 0 | 1): Float32Array {
  const INF = 1e12;
  const grid = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) {
    grid[i] = mask[i] === targetVal ? 0 : INF;
  }
  const maxDim = Math.max(w, h);
  const f = new Float32Array(maxDim);
  const d = new Float32Array(maxDim);
  const v = new Int32Array(maxDim);
  const z = new Float32Array(maxDim + 1);

  // Columns
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) f[y] = grid[y * w + x]!;
    edt1d(f, h, d, v, z);
    for (let y = 0; y < h; y++) grid[y * w + x] = d[y]!;
  }
  // Rows
  for (let y = 0; y < h; y++) {
    const rowOff = y * w;
    for (let x = 0; x < w; x++) f[x] = grid[rowOff + x]!;
    edt1d(f, w, d, v, z);
    for (let x = 0; x < w; x++) grid[rowOff + x] = Math.sqrt(d[x]!);
  }
  return grid;
}

/**
 * Signed distance in pixels relative to the foreground contour:
 *   `0`   = directly on the reference foreground boundary (`distIn == 1`),
 *   `> 0` = outside foreground mask (`distOut`),
 *   `< 0` = strictly inside foreground mask (`-(distIn - 1)`).
 */
function computeSignedDistancePx(mask: Uint8Array, w: number, h: number): Float32Array {
  const distOut = computeEdt(mask, w, h, 1); // distance from bg pixel to nearest fg pixel (>= 1)
  const distIn = computeEdt(mask, w, h, 0);  // distance from fg pixel to nearest bg pixel (>= 1; 1 on boundary)
  const signed = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) {
    signed[i] = mask[i] ? -Math.max(0, distIn[i]! - 1) : distOut[i]!;
  }
  return signed;
}

// ── 2. Foreground Silhouette Extraction ──────────────────────────────────────────────

function readRgb(img: RasterImage, idx: number): [number, number, number, number] {
  const { channels, data } = img;
  if (channels === 4) {
    const o = idx * 4;
    return [data[o]!, data[o + 1]!, data[o + 2]!, data[o + 3]!];
  }
  if (channels === 3) {
    const o = idx * 3;
    return [data[o]!, data[o + 1]!, data[o + 2]!, 255];
  }
  const g = data[idx]!;
  return [g, g, g, 255];
}

function medianOf(arr: number[]): number {
  if (arr.length === 0) return 0;
  const s = arr.slice().sort((a, b) => a - b);
  return s[s.length >> 1]!;
}

/**
 * Extract a clean binary foreground mask + anatomical silhouette ratios from any PNG/RGBA image.
 * Supports both transparent cutouts and opaque concept sheets on studio/solid/gradient backdrops.
 */
export function extractForegroundMask(input: RefViewInput): ExtractedSilhouette {
  const { image, kind } = input;
  const { width: w, height: h, channels } = image;
  const n = w * h;
  const mask = new Uint8Array(n);

  // Check if border has meaningful alpha transparency
  let borderTransCount = 0;
  let borderTotal = 0;
  const borderR: number[] = [];
  const borderG: number[] = [];
  const borderB: number[] = [];

  const sampleBorder = (x: number, y: number) => {
    const [r, g, b, a] = readRgb(image, y * w + x);
    borderTotal++;
    if (a < 235) borderTransCount++;
    borderR.push(r);
    borderG.push(g);
    borderB.push(b);
  };
  const stepX = Math.max(1, Math.floor(w / 80));
  const stepY = Math.max(1, Math.floor(h / 80));
  for (let x = 0; x < w; x += stepX) {
    sampleBorder(x, 0);
    sampleBorder(x, h - 1);
  }
  for (let y = 0; y < h; y += stepY) {
    sampleBorder(0, y);
    sampleBorder(w - 1, y);
  }

  const useAlpha = channels === 4 && borderTransCount > borderTotal * 0.4;
  if (useAlpha) {
    for (let i = 0; i < n; i++) {
      mask[i] = image.data[i * 4 + 3]! >= 96 ? 1 : 0;
    }
  } else {
    // Opaque concept sheet / studio render: estimate median background color + border spread
    const bgR = medianOf(borderR);
    const bgG = medianOf(borderG);
    const bgB = medianOf(borderB);
    const dists = borderR.map((_, i) =>
      Math.hypot(borderR[i]! - bgR, borderG[i]! - bgG, borderB[i]! - bgB),
    );
    const spread = medianOf(dists);
    const tol = input.bgTolerance ?? clamp(26 + spread * 2.6, 22, 62);
    const innerHoleTol = Math.min(12, tol * 0.38);

    const isBg = new Uint8Array(n);
    const queue = new Int32Array(n);
    let qHead = 0;
    let qTail = 0;

    const trySeed = (x: number, y: number) => {
      const idx = y * w + x;
      if (isBg[idx]) return;
      const [r, g, b] = readRgb(image, idx);
      if (Math.hypot(r - bgR, g - bgG, b - bgB) <= tol * 1.15) {
        isBg[idx] = 1;
        queue[qTail++] = idx;
      }
    };
    for (let x = 0; x < w; x++) {
      trySeed(x, 0);
      trySeed(x, h - 1);
    }
    for (let y = 0; y < h; y++) {
      trySeed(0, y);
      trySeed(w - 1, y);
    }

    // 4-connected BFS flood fill from borders
    while (qHead < qTail) {
      const cur = queue[qHead++]!;
      const cx = cur % w;
      const cy = (cur - cx) / w;
      const [cr, cg, cb] = readRgb(image, cur);

      const visit = (nx: number, ny: number) => {
        const ni = ny * w + nx;
        if (isBg[ni]) return;
        const [nr, ng, nb] = readRgb(image, ni);
        const dBg = Math.hypot(nr - bgR, ng - bgG, nb - bgB);
        const dNbr = Math.hypot(nr - cr, ng - cg, nb - cb);
        if (dBg <= tol || (dBg <= tol * 1.45 && dNbr <= 10)) {
          isBg[ni] = 1;
          queue[qTail++] = ni;
        }
      };
      if (cx > 0) visit(cx - 1, cy);
      if (cx + 1 < w) visit(cx + 1, cy);
      if (cy > 0) visit(cx, cy - 1);
      if (cy + 1 < h) visit(cx, cy + 1);
    }

    // Also clear genuine enclosed background pockets (e.g. armpit / inner-leg gaps) while
    // ignoring tiny speckles like grey-blue eye glints (< 24 px connected area).
    const holeCand = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      if (isBg[i]) continue;
      const [r, g, b] = readRgb(image, i);
      if (Math.hypot(r - bgR, g - bgG, b - bgB) <= innerHoleTol) {
        holeCand[i] = 1;
      }
    }
    const holeVis = new Uint8Array(n);
    const minHolePx = Math.max(24, Math.floor(n * 0.00012));
    for (let i = 0; i < n; i++) {
      if (!holeCand[i] || holeVis[i]) continue;
      let hHead = 0;
      let hTail = 0;
      holeVis[i] = 1;
      queue[hTail++] = i;
      while (hHead < hTail) {
        const cur = queue[hHead++]!;
        const cx = cur % w;
        const cy = (cur - cx) / w;
        if (cx > 0 && holeCand[cur - 1] && !holeVis[cur - 1]) { holeVis[cur - 1] = 1; queue[hTail++] = cur - 1; }
        if (cx + 1 < w && holeCand[cur + 1] && !holeVis[cur + 1]) { holeVis[cur + 1] = 1; queue[hTail++] = cur + 1; }
        if (cy > 0 && holeCand[cur - w] && !holeVis[cur - w]) { holeVis[cur - w] = 1; queue[hTail++] = cur - w; }
        if (cy + 1 < h && holeCand[cur + w] && !holeVis[cur + w]) { holeVis[cur + w] = 1; queue[hTail++] = cur + w; }
      }
      if (hTail >= minHolePx) {
        for (let k = 0; k < hTail; k++) isBg[queue[k]!] = 1;
      }
    }
    for (let i = 0; i < n; i++) {
      mask[i] = isBg[i] ? 0 : 1;
    }
  }

  // Keep largest connected foreground component (plus any secondary component >= 8% of largest)
  const labels = new Int32Array(n);
  const compSizes: number[] = [0];
  const bfsQ = new Int32Array(n);
  let nextLabel = 0;
  let maxCompSize = 0;
  for (let i = 0; i < n; i++) {
    if (!mask[i] || labels[i]) continue;
    nextLabel++;
    let head = 0;
    let tail = 0;
    labels[i] = nextLabel;
    bfsQ[tail++] = i;
    while (head < tail) {
      const cur = bfsQ[head++]!;
      const cx = cur % w;
      const cy = (cur - cx) / w;
      if (cx > 0 && mask[cur - 1] && !labels[cur - 1]) {
        labels[cur - 1] = nextLabel;
        bfsQ[tail++] = cur - 1;
      }
      if (cx + 1 < w && mask[cur + 1] && !labels[cur + 1]) {
        labels[cur + 1] = nextLabel;
        bfsQ[tail++] = cur + 1;
      }
      if (cy > 0 && mask[cur - w] && !labels[cur - w]) {
        labels[cur - w] = nextLabel;
        bfsQ[tail++] = cur - w;
      }
      if (cy + 1 < h && mask[cur + w] && !labels[cur + w]) {
        labels[cur + w] = nextLabel;
        bfsQ[tail++] = cur + w;
      }
    }
    compSizes.push(tail);
    if (tail > maxCompSize) maxCompSize = tail;
  }
  const minKeep = Math.max(16, Math.floor(maxCompSize * 0.08));
  let x0 = w, y0 = h, x1 = 0, y1 = 0;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const l = labels[row + x]!;
      if (l > 0 && compSizes[l]! >= minKeep) {
        mask[row + x] = 1;
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      } else {
        mask[row + x] = 0;
      }
    }
  }
  if (x1 <= x0 || y1 <= y0) {
    throw new Error(`extractForegroundMask(${kind}): no foreground silhouette found in ${w}x${h} image`);
  }

  const fgH = Math.max(1, y1 - y0);
  // Compute torso-weighted horizontal center (middle 30%..80% of figure height)
  let sumX = 0;
  let sumN = 0;
  const rowSpanAt = (fracFromBottom: number): { left: number; right: number; width: number; spans: number } => {
    const y = clamp(Math.round(y1 - fracFromBottom * fgH), y0, y1);
    const row = y * w;
    let left = w;
    let right = -1;
    let spans = 0;
    let inSpan = false;
    for (let x = x0; x <= x1; x++) {
      const fg = mask[row + x]! === 1;
      if (fg) {
        if (x < left) left = x;
        if (x > right) right = x;
        if (!inSpan) {
          spans++;
          inSpan = true;
        }
      } else {
        inSpan = false;
      }
    }
    return { left, right, width: right >= left ? (right - left) / fgH : 0, spans };
  };

  for (let u = 0.35; u <= 0.85; u += 0.02) {
    const s = rowSpanAt(u);
    if (s.right >= s.left) {
      sumX += (s.left + s.right) * 0.5;
      sumN++;
    }
  }
  const centerX = sumN > 0 ? sumX / sumN : (x0 + x1) * 0.5;

  // Detect neck pinch (min width in u ∈ [0.78..0.89]) and crotch split (highest two-span row in [0.34..0.55])
  let neckYFrac = 0.83;
  let minNeckW = Infinity;
  for (let u = 0.78; u <= 0.89; u += 0.005) {
    const s = rowSpanAt(u);
    if (s.width > 0.02 && s.width < minNeckW) {
      minNeckW = s.width;
      neckYFrac = u;
    }
  }
  let crotchYFrac = 0.45;
  for (let u = 0.54; u >= 0.32; u -= 0.005) {
    const s = rowSpanAt(u);
    if (s.spans >= 2) {
      crotchYFrac = u;
      break;
    }
  }
  const widthAtHead = rowSpanAt(0.92).width;
  const widthAtShoulder = rowSpanAt(0.79).width;
  const widthAtChest = rowSpanAt(0.72).width;
  const widthAtWaist = rowSpanAt(0.60).width;
  const widthAtHip = rowSpanAt(0.51).width;
  const headHeightFrac = clamp(1 - neckYFrac - 0.02, 0.10, 0.22);

  // Guess arm abduction angle from silhouette aspect ratio at upper-body height
  let armPoseGuessDeg = 68; // relaxed standing concept art default
  if (kind !== 'side') {
    const wArmTop = Math.max(rowSpanAt(0.81).width, rowSpanAt(0.77).width);
    const wArmMid = Math.max(rowSpanAt(0.66).width, rowSpanAt(0.60).width);
    if (wArmTop > 0.72) {
      armPoseGuessDeg = 4; // T-pose
    } else if (wArmMid > 0.52) {
      armPoseGuessDeg = 44; // A-pose
    } else if (wArmMid > 0.42) {
      armPoseGuessDeg = 58;
    } else {
      armPoseGuessDeg = 72; // relaxed arms down
    }
  }

  // Detect side facing direction (+1 right, -1 left) from foot (toe) & face (nose) asymmetry
  let sideSign: 1 | -1 = 1;
  if (kind === 'side') {
    if (input.facing === 'right') sideSign = 1;
    else if (input.facing === 'left') sideSign = -1;
    else {
      const foot = rowSpanAt(0.03);
      const face = rowSpanAt(0.91);
      const footBias = (foot.right - centerX) - (centerX - foot.left);
      const faceBias = (face.right - centerX) - (centerX - face.left);
      sideSign = footBias * 1.4 + faceBias >= 0 ? 1 : -1;
    }
  }

  return {
    kind,
    width: w,
    height: h,
    mask,
    bbox: [x0, y0, x1, y1],
    centerX,
    sideSign,
    ratios: {
      widthAtShoulder,
      widthAtChest,
      widthAtWaist,
      widthAtHip,
      widthAtHead,
      neckYFrac,
      crotchYFrac,
      headHeightFrac,
      armPoseGuessDeg,
      legSpreadGuessDeg: 2,
    },
  };
}

// ── 3. Working Grid Preparation & Fast Triangle Silhouette Rasterizer ────────────────

interface WorkingView {
  kind: RefViewKind;
  sideSign: 1 | -1;
  refImage: RasterImage;
  srcCrop: [number, number, number, number];
  /** Full-body working bitmap (`w × h`). */
  w: number;
  h: number;
  refMask: Uint8Array;
  signedDistPx: Float32Array;
  /** Mapping from world meters `(x, y)` to working bitmap `(gx, gy)`:
   *  `gx = cx + (projX + xOffsetM) * pxPerM`, `gy = footY - (projY + yOffsetM) * pxPerM` */
  cx: number;
  footY: number;
  pxPerM: number;
  xOffsetM: number;
  facingMode: 'right' | 'left' | 'auto';
  /** Reference horizontal scanline intervals `[leftPx, rightPx]` per row (for smooth width/depth loss). */
  refRowLeft: Float32Array;
  refRowRight: Float32Array;
  /** Optional 2D landmarks converted to working bitmap pixel coords. */
  landmarksPx: Array<{ id: string; x: number; y: number; weight: number }>;
  /** Optional 2D facial landmarks converted to Stage 3 head-zoom bitmap pixel coords. */
  headLandmarksPx: Array<{ id: string; x: number; y: number; weight: number }>;
  /** Cropped high-res head bitmap (`hw × hh`) for Stage 3 face fitting. */
  headW: number;
  headH: number;
  headCrop: [number, number, number, number];
  headRefMask: Uint8Array;
  headSignedDistPx: Float32Array;
  headCx: number;
  headFootY: number;
  headPxPerM: number;
}

function resampleMask(
  src: Uint8Array,
  srcW: number,
  srcH: number,
  crop: [number, number, number, number],
  dstW: number,
  dstH: number,
): Uint8Array {
  const [x0, y0, x1, y1] = crop;
  const cw = Math.max(1, x1 - x0);
  const ch = Math.max(1, y1 - y0);
  const out = new Uint8Array(dstW * dstH);
  for (let dy = 0; dy < dstH; dy++) {
    const sy = Math.round(y0 + ((dy + 0.5) / dstH) * ch);
    if (sy < 0 || sy >= srcH) continue;
    const sRow = sy * srcW;
    const dRow = dy * dstW;
    for (let dx = 0; dx < dstW; dx++) {
      const sx = Math.round(x0 + ((dx + 0.5) / dstW) * cw);
      if (sx < 0 || sx >= srcW) continue;
      out[dRow + dx] = src[sRow + sx]!;
    }
  }
  return out;
}

function buildRowSpans(mask: Uint8Array, w: number, h: number): { left: Float32Array; right: Float32Array } {
  const left = new Float32Array(h).fill(-1);
  const right = new Float32Array(h).fill(-1);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let l = -1;
    let r = -1;
    for (let x = 0; x < w; x++) {
      if (mask[row + x]) {
        if (l < 0) l = x;
        r = x;
      }
    }
    left[y] = l;
    right[y] = r;
  }
  return { left, right };
}

function prepareWorkingView(
  input: RefViewInput,
  sil: ExtractedSilhouette,
  targetHeightM: number,
): WorkingView {
  const [bx0, by0, bx1, by1] = sil.bbox;
  const fgH = Math.max(1, by1 - by0);
  const fgW = Math.max(1, bx1 - bx0);
  // Frame with 10% vertical padding and horizontal span wide enough for T-pose or A-pose arms
  const padY = fgH * 0.08;
  const cropH = fgH + padY * 2;
  const cropW = Math.max(fgW * 1.25, cropH * 0.62);
  const cxSrc = sil.centerX;
  const crop: [number, number, number, number] = [
    cxSrc - cropW * 0.5,
    by0 - padY,
    cxSrc + cropW * 0.5,
    by1 + padY,
  ];

  const h = 256;
  const w = Math.max(96, Math.min(256, Math.round((cropW / cropH) * h)));
  const refMask = resampleMask(sil.mask, sil.width, sil.height, crop, w, h);
  const signedDistPx = computeSignedDistancePx(refMask, w, h);
  const { left: refRowLeft, right: refRowRight } = buildRowSpans(refMask, w, h);

  const scaleX = w / cropW;
  const scaleY = h / cropH;
  const cx = (cxSrc - crop[0]) * scaleX;
  const footY = (by1 - crop[1]) * scaleY;
  const pxPerM = (fgH * scaleY) / Math.max(0.5, targetHeightM);

  // Convert optional normalized landmarks into working bitmap coords
  const landmarksPx: Array<{ id: string; x: number; y: number; weight: number }> = [];
  if (input.landmarks) {
    for (const [id, lm] of Object.entries(input.landmarks)) {
      if (!lm || !Number.isFinite(lm.u) || !Number.isFinite(lm.v)) continue;
      const sx = lm.u * input.image.width;
      const sy = lm.v * input.image.height;
      landmarksPx.push({
        id,
        x: (sx - crop[0]) * scaleX,
        y: (sy - crop[1]) * scaleY,
        weight: lm.weight ?? 1,
      });
    }
  }

  // Prepare high-res head zoom crop (top 18.5% of figure height, square 160x160)
  const headBoxH = fgH * 0.185;
  const headY0 = by0 - headBoxH * 0.10;
  const headY1 = by0 + headBoxH * 1.05;
  const headSpan = headY1 - headY0;
  // Re-center head X on head pixels alone (in case body has asymmetric stance)
  let hSumX = 0;
  let hCnt = 0;
  const headScanY1 = Math.min(sil.height - 1, Math.round(by0 + fgH * 0.14));
  for (let y = Math.max(0, Math.round(by0)); y <= headScanY1; y++) {
    const row = y * sil.width;
    for (let x = bx0; x <= bx1; x++) {
      if (sil.mask[row + x]) {
        hSumX += x;
        hCnt++;
      }
    }
  }
  const headCenterSrcX = hCnt > 0 ? hSumX / hCnt : cxSrc;
  const headCrop: [number, number, number, number] = [
    headCenterSrcX - headSpan * 0.5,
    headY0,
    headCenterSrcX + headSpan * 0.5,
    headY1,
  ];
  const headW = 160;
  const headH = 160;
  const headRefMask = resampleMask(sil.mask, sil.width, sil.height, headCrop, headW, headH);
  const headSignedDistPx = computeSignedDistancePx(headRefMask, headW, headH);
  const headScale = headH / headSpan;
  const headCx = (headCenterSrcX - headCrop[0]) * headScale;
  const headFootY = (by1 - headCrop[1]) * headScale;
  const headPxPerM = (fgH * headScale) / Math.max(0.5, targetHeightM);

  const HEAD_LM_KEYS = new Set(['crown', 'head', 'head.center', 'eyeL', 'eyeR', 'eye.L', 'eye.R', 'noseTip', 'nose.tip', 'jaw']);
  const headLandmarksPx: Array<{ id: string; x: number; y: number; weight: number }> = [];
  if (input.landmarks) {
    for (const [id, lm] of Object.entries(input.landmarks)) {
      if (!HEAD_LM_KEYS.has(id) || !lm || !Number.isFinite(lm.u) || !Number.isFinite(lm.v)) continue;
      const sx = lm.u * input.image.width;
      const sy = lm.v * input.image.height;
      headLandmarksPx.push({
        id,
        x: (sx - headCrop[0]) * headScale,
        y: (sy - headCrop[1]) * headScale,
        weight: lm.weight ?? 1,
      });
    }
  }

  return {
    kind: input.kind,
    sideSign: sil.sideSign,
    facingMode: input.facing ?? 'auto',
    refImage: input.image,
    srcCrop: crop,
    w,
    h,
    refMask,
    signedDistPx,
    cx,
    footY,
    pxPerM,
    xOffsetM: 0,
    refRowLeft,
    refRowRight,
    landmarksPx,
    headLandmarksPx,
    headW,
    headH,
    headCrop,
    headRefMask,
    headSignedDistPx,
    headCx,
    headFootY,
    headPxPerM,
  };
}

/**
 * Lightweight smooth-blended pose transform for silhouette projection:
 * matches reference arm abduction (`armDropDeg` from T-pose horizontal) and stance width (`legSpreadDeg`)
 * in ~0.2 ms without rebuilding a Three.js SkinnedMesh.
 */
function applyFastPoseToPositions(
  srcPos: Float32Array,
  regions: Uint8Array,
  landmarks: Record<string, Vector3Tuple>,
  armDropDeg: number,
  legSpreadDeg: number,
  outPos: Float32Array,
  armPitchDeg = 0,
): void {
  const shL = landmarks.shoulderL ?? [0.16, 1.40, 0];
  const shR = landmarks.shoulderR ?? [-0.16, 1.40, 0];
  const elL = landmarks.elbowL ?? [0.32, 1.25, 0];
  const hiL = landmarks.hipL ?? [0.095, 0.90, 0];
  const hiR = landmarks.hipR ?? [-0.095, 0.90, 0];

  // Measure the base kernel's current rest arm drop angle (MPFB2 ≈ 0° T-pose, MetaHuman ≈ 54° A-pose)
  const restArmDeg = (Math.atan2(shL[1] - elL[1], Math.max(0.01, Math.abs(elL[0] - shL[0]))) * 180) / Math.PI;
  const dArmRad = ((armDropDeg - restArmDeg) * Math.PI) / 180;
  const dPitchRad = (armPitchDeg * Math.PI) / 180;
  const dLegRad = (legSpreadDeg * Math.PI) / 180;
  const doArm = Math.abs(dArmRad) > 1e-3 || Math.abs(dPitchRad) > 1e-3;
  const doLeg = Math.abs(dLegRad) > 1e-3;

  const shX = Math.max(0.11, Math.abs(shL[0]));
  const hipY = (hiL[1] + hiR[1]) * 0.5;
  const vertCount = srcPos.length / 3;

  if (!doArm && !doLeg) {
    outPos.set(srcPos);
    return;
  }

  for (let i = 0; i < vertCount; i++) {
    let x = srcPos[i * 3]!;
    let y = srcPos[i * 3 + 1]!;
    let z = srcPos[i * 3 + 2]!;
    const reg = regions[i]!;

    if (doArm && (reg === 3 || reg === 4 || reg === 5 || reg === 6 || reg === 0)) {
      const isLeft = reg === 3 || reg === 5 || (reg === 0 && x >= 0);
      const piv = isLeft ? shL : shR;
      const wArm =
        reg === 5 || reg === 6
          ? 1
          : smoothstep(shX * 0.92, shX * 1.26, Math.abs(x)) * smoothstep(hipY - 0.15, shL[1] - 0.12, y);
      if (wArm > 1e-4) {
        if (Math.abs(dArmRad) > 1e-3) {
          // Drop left arm (+X): rotate clockwise in XY plane (-angle); right arm (-X): counter-clockwise (+angle)
          const ang = (isLeft ? -1 : 1) * dArmRad * wArm;
          const c = Math.cos(ang);
          const s = Math.sin(ang);
          const dx = x - piv[0];
          const dy = y - piv[1];
          x = piv[0] + dx * c - dy * s;
          y = piv[1] + dx * s + dy * c;
        }
        if (Math.abs(dPitchRad) > 1e-3) {
          // Pitch arm forward/back in YZ plane around shoulder pivot so resting forward elbow/hand
          // flexion aligns cleanly in side-profile views instead of jutting in front of the thighs.
          const pang = dPitchRad * wArm;
          const cp = Math.cos(pang);
          const sp = Math.sin(pang);
          const dy = y - piv[1];
          const dz = z - piv[2];
          y = piv[1] + dy * cp - dz * sp;
          z = piv[2] + dy * sp + dz * cp;
        }
      }
    }

    if (doLeg && (reg === 7 || reg === 8 || reg === 9 || reg === 10)) {
      const isLeft = reg === 7 || reg === 9;
      const piv = isLeft ? hiL : hiR;
      const wLeg = reg === 9 || reg === 10 ? 1 : smoothstep(hipY + 0.02, hipY - 0.12, y);
      if (wLeg > 1e-4) {
        const ang = (isLeft ? 1 : -1) * dLegRad * wLeg;
        const c = Math.cos(ang);
        const s = Math.sin(ang);
        const dx = x - piv[0];
        const dy = y - piv[1];
        x = piv[0] + dx * c - dy * s;
        y = piv[1] + dx * s + dy * c;
      }
    }

    outPos[i * 3] = x;
    outPos[i * 3 + 1] = y;
    outPos[i * 3 + 2] = z;
  }
}

function rasterizeSilhouette(
  pos: Float32Array,
  tris: Uint16Array | Uint32Array,
  regions: Uint8Array,
  kind: RefViewKind,
  sideSign: 1 | -1,
  w: number,
  h: number,
  cx: number,
  footY: number,
  pxPerM: number,
  xOffsetM: number,
  yOffsetM: number,
  projection: 'ortho' | 'perspective',
  fovDeg: number,
  headOnly: boolean,
  outMask: Uint8Array,
): void {
  outMask.fill(0);
  const vertCount = pos.length / 3;
  const sx = new Float32Array(vertCount);
  const sy = new Float32Array(vertCount);

  const camDist = projection === 'perspective' ? 0.9 / Math.tan(((fovDeg * 0.5) * Math.PI) / 180) : 0;
  const midY = 0.88;

  for (let i = 0; i < vertCount; i++) {
    const x = pos[i * 3]!;
    const y = pos[i * 3 + 1]! + yOffsetM;
    const z = pos[i * 3 + 2]!;
    let u = 0;
    let depth = 0;
    if (kind === 'front') {
      u = x + xOffsetM;
      depth = z;
    } else if (kind === 'back') {
      u = -x + xOffsetM;
      depth = -z;
    } else {
      u = z * sideSign + xOffsetM;
      depth = x * sideSign;
    }
    const pScale = camDist > 0 ? camDist / Math.max(0.5, camDist - depth) : 1;
    sx[i] = cx + u * pxPerM * pScale;
    sy[i] = footY - (midY + (y - midY) * pScale) * pxPerM;
  }

  for (let t = 0; t < tris.length; t += 3) {
    const i0 = tris[t]!;
    const i1 = tris[t + 1]!;
    const i2 = tris[t + 2]!;
    if (headOnly) {
      const r0 = regions[i0]!;
      const r1 = regions[i1]!;
      const r2 = regions[i2]!;
      if (r0 !== 1 && r0 !== 2 && r1 !== 1 && r1 !== 2 && r2 !== 1 && r2 !== 2) continue;
    }
    const x0 = sx[i0]!, y0 = sy[i0]!;
    const x1 = sx[i1]!, y1 = sy[i1]!;
    const x2 = sx[i2]!, y2 = sy[i2]!;

    const minX = Math.max(0, Math.floor(Math.min(x0, x1, x2)));
    const maxX = Math.min(w - 1, Math.ceil(Math.max(x0, x1, x2)));
    const minY = Math.max(0, Math.floor(Math.min(y0, y1, y2)));
    const maxY = Math.min(h - 1, Math.ceil(Math.max(y0, y1, y2)));
    if (minX > maxX || minY > maxY) continue;

    // Fast 1-pixel stamp for sub-pixel triangles (common on 13k+ meshes)
    if (maxX - minX <= 1 && maxY - minY <= 1) {
      const px = clamp(Math.round((x0 + x1 + x2) / 3), 0, w - 1);
      const py = clamp(Math.round((y0 + y1 + y2) / 3), 0, h - 1);
      outMask[py * w + px] = 1;
      continue;
    }

    const denom = (y1 - y2) * (x0 - x2) + (x2 - x1) * (y0 - y2);
    if (Math.abs(denom) < 1e-6) continue;
    const inv = 1 / denom;

    for (let py = minY; py <= maxY; py++) {
      const cyP = py + 0.5;
      const row = py * w;
      for (let px = minX; px <= maxX; px++) {
        if (outMask[row + px]) continue;
        const cxP = px + 0.5;
        const a = ((y1 - y2) * (cxP - x2) + (x2 - x1) * (cyP - y2)) * inv;
        if (a < -0.02) continue;
        const b = ((y2 - y0) * (cxP - x2) + (x0 - x2) * (cyP - y2)) * inv;
        if (b < -0.02 || a + b > 1.02) continue;
        outMask[row + px] = 1;
      }
    }
  }

  // Tiny 1-px morphological bridge closes any single-pixel sub-tri pinhole inside the body
  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    for (let x = 1; x < w - 1; x++) {
      const o = row + x;
      if (outMask[o]) continue;
      if (outMask[o - 1] && outMask[o + 1] && outMask[o - w] && outMask[o + w]) {
        outMask[o] = 1;
      }
    }
  }
}

// ── 4. Loss Evaluation & Perimeter mm-Gap Sampling ──────────────────────────────────

function computeIouAndBoundaryLoss(
  modelMask: Uint8Array,
  refMask: Uint8Array,
  refSignedDistPx: Float32Array,
  w: number,
  h: number,
  pxPerM: number,
  clothed: boolean,
): { iou: number; boundaryLoss: number; meanGapMm: number; p95GapMm: number; within4mmPct: number; samples: GapSample[] } {
  let inter = 0;
  let union = 0;
  let distSumSq = 0;
  let bCount = 0;
  const gapsMm: number[] = [];
  const samples: GapSample[] = [];
  const pxToMm = 1000 / Math.max(1, pxPerM);

  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    for (let x = 1; x < w - 1; x++) {
      const o = row + x;
      const m = modelMask[o]!;
      const r = refMask[o]!;
      if (m & r) inter++;
      if (m | r) union++;
      if (m && (!modelMask[o - 1] || !modelMask[o + 1] || !modelMask[o - w] || !modelMask[o + w])) {
        const dPx = refSignedDistPx[o]!;
        const gapMm = dPx * pxToMm;
        // In clothed mode, model sitting slightly inside baggy clothes/hair (gapMm < 0) is penalized
        // half as harshly as poking outside the reference silhouette (gapMm > 0).
        const eff = clothed && gapMm < 0 ? gapMm * 0.6 : gapMm;
        distSumSq += eff * eff;
        bCount++;
        gapsMm.push(Math.abs(gapMm));
        samples.push({ x, y, gapMm });
      }
    }
  }
  const iou = union > 0 ? inter / union : 0;
  const rmsMm = bCount > 0 ? Math.sqrt(distSumSq / bCount) : 100;
  let meanGapMm = 0;
  let within4 = 0;
  for (let i = 0; i < gapsMm.length; i++) {
    const g = gapsMm[i]!;
    meanGapMm += g;
    if (g < 4.0) within4++;
  }
  meanGapMm = gapsMm.length > 0 ? meanGapMm / gapsMm.length : 100;
  const sortedGaps = gapsMm.slice().sort((a, b) => a - b);
  const p95GapMm = sortedGaps.length > 0 ? sortedGaps[Math.min(sortedGaps.length - 1, Math.floor(sortedGaps.length * 0.95))]! : 100;
  const within4mmPct = gapsMm.length > 0 ? (within4 / gapsMm.length) * 100 : 0;

  return {
    iou,
    boundaryLoss: rmsMm / 40, // normalized around ~40mm scale
    meanGapMm,
    p95GapMm,
    within4mmPct,
    samples,
  };
}

function poseLandmarkPoint(
  key: string,
  pt: Vector3Tuple,
  landmarks: Record<string, Vector3Tuple>,
  armDropDeg: number,
  armPitchDeg: number,
  legSpreadDeg: number,
): Vector3Tuple {
  let [x, y, z] = pt;
  const shL = landmarks.shoulderL ?? [0.16, 1.40, 0];
  const shR = landmarks.shoulderR ?? [-0.16, 1.40, 0];
  const elL = landmarks.elbowL ?? [0.32, 1.25, 0];
  const hiL = landmarks.hipL ?? [0.095, 0.90, 0];
  const hiR = landmarks.hipR ?? [-0.095, 0.90, 0];

  if (key === 'elbowL' || key === 'wristL' || key === 'elbowR' || key === 'wristR') {
    const isLeft = key.endsWith('L');
    const piv = isLeft ? shL : shR;
    const restArmDeg = (Math.atan2(shL[1] - elL[1], Math.max(0.01, Math.abs(elL[0] - shL[0]))) * 180) / Math.PI;
    const dArmRad = ((armDropDeg - restArmDeg) * Math.PI) / 180;
    const dPitchRad = (armPitchDeg * Math.PI) / 180;
    if (Math.abs(dArmRad) > 1e-3) {
      const ang = (isLeft ? -1 : 1) * dArmRad;
      const c = Math.cos(ang);
      const s = Math.sin(ang);
      const dx = x - piv[0];
      const dy = y - piv[1];
      x = piv[0] + dx * c - dy * s;
      y = piv[1] + dx * s + dy * c;
    }
    if (Math.abs(dPitchRad) > 1e-3) {
      const cp = Math.cos(dPitchRad);
      const sp = Math.sin(dPitchRad);
      const dy = y - piv[1];
      const dz = z - piv[2];
      y = piv[1] + dy * cp - dz * sp;
      z = piv[2] + dy * sp + dz * cp;
    }
  } else if (key === 'kneeL' || key === 'ankleL' || key === 'toeL' || key === 'kneeR' || key === 'ankleR' || key === 'toeR') {
    const isLeft = key.endsWith('L');
    const piv = isLeft ? hiL : hiR;
    const dLegRad = (legSpreadDeg * Math.PI) / 180;
    if (Math.abs(dLegRad) > 1e-3) {
      const ang = (isLeft ? 1 : -1) * dLegRad;
      const c = Math.cos(ang);
      const s = Math.sin(ang);
      const dx = x - piv[0];
      const dy = y - piv[1];
      x = piv[0] + dx * c - dy * s;
      y = piv[1] + dx * s + dy * c;
    }
  }
  return [x, y, z];
}

function projectLandmark2D(
  pt: Vector3Tuple,
  view: WorkingView,
  yOffsetM: number,
): [number, number] {
  const u =
    view.kind === 'front'
      ? pt[0] + view.xOffsetM
      : view.kind === 'back'
        ? -pt[0] + view.xOffsetM
        : pt[2] * view.sideSign + view.xOffsetM;
  return [view.cx + u * view.pxPerM, view.footY - (pt[1] + yOffsetM) * view.pxPerM];
}

function projectHeadLandmark2D(
  pt: Vector3Tuple,
  view: WorkingView,
  yOffsetM: number,
): [number, number] {
  const u =
    view.kind === 'front'
      ? pt[0] + view.xOffsetM
      : view.kind === 'back'
        ? -pt[0] + view.xOffsetM
        : pt[2] * view.sideSign + view.xOffsetM;
  return [view.headCx + u * view.headPxPerM, view.headFootY - (pt[1] + yOffsetM) * view.headPxPerM];
}

const LANDMARK_KEY_ALIASES: Record<string, string> = {
  'crown': 'crown',
  'head.center': 'head',
  'eye.L': 'eyeL',
  'eye.R': 'eyeR',
  'nose.tip': 'noseTip',
  'jaw': 'jaw',
  'neck': 'neck',
  'shoulder.L': 'shoulderL',
  'shoulder.R': 'shoulderR',
  'chest.front': 'chest',
  'pelvis': 'pelvis',
  'hip.L': 'hipL',
  'hip.R': 'hipR',
  'knee.L': 'kneeL',
  'knee.R': 'kneeR',
  'ankle.L': 'ankleL',
  'ankle.R': 'ankleR',
  'elbow.L': 'elbowL',
  'elbow.R': 'elbowR',
  'wrist.L': 'wristL',
  'wrist.R': 'wristR',
};

// ── 5. Three-Stage Coarse-to-Fine Optimizer ─────────────────────────────────────────

const STAGE1_FRAME_PARAMS: ParamId[] = [
  'frame.headSize',
  'frame.legLength',
  'frame.torsoLength',
  'body.gender',
  'body.fat',
  'body.muscle',
  'body.shoulderWidth',
  'body.hipWidth',
  'body.waistWidth',
  'body.chestWidth',
  'frame.neckLength',
  'frame.armLength',
];

const STAGE2_BODY_PARAMS: ParamId[] = [
  'body.chestDepth',
  'body.chestShape',
  'body.belly',
  'body.glutes',
  'body.hipDepth',
  'body.waistHeight',
  'body.hourglass',
  'body.shoulderSlope',
  'body.armGirth',
  'body.legGirth',
  'body.thighGirth',
  'body.calfGirth',
  'body.neckGirth',
  'body.neckWidth',
  'body.neckDepth',
];

const STAGE3_HEAD_PARAMS: ParamId[] = [
  'head.width',
  'head.height',
  'head.depth',
  'head.jawWidth',
  'head.chin',
  'head.cheekbones',
  'head.brow',
  'head.noseLength',
  'head.noseTip',
  'head.backDepth',
  'head.fullness',
  'head.doubleChin',
];

function paramBounds(id: ParamId): [number, number] {
  const def = PARAM_BY_ID.get(id);
  if (def && def.kind === 'range') return [def.min, def.max];
  return [0, 1];
}

/**
 * Automatically fit Parahuman `frame.*`, `body.*`, and `head.*` sliders to 1..3 reference views
 * (`front`, `side`, `back`), returning fitted params, per-view IoU / mm-gap metrics, and data
 * for `renderFitDiagnostic`.
 */
export function fitReferenceImages(
  viewsInput: ReadonlyArray<RefViewInput>,
  options: RefFitOptions = {},
): RefFitResult {
  if (viewsInput.length === 0) {
    throw new Error('fitReferenceImages requires at least one reference view (front, side, or back)');
  }
  const t0 = Date.now();
  const baseParams: HumanParams = clampParams({
    ...createDefaultParams(),
    ...(options.baseParams ?? {}),
  });
  const basis = resolveBasisId(options.basis ?? baseParams['frame.basis']);
  baseParams['frame.basis'] = basis;
  const kernel = getBodyKernel(basis);
  if (!kernel.isReady()) {
    throw new Error(`BodyKernel "${basis}" is not loaded/ready before calling fitReferenceImages`);
  }

  const pinned = new Set<ParamId>(options.pinned ?? []);
  const clothed = Boolean(options.clothed);
  const projection = options.projection ?? 'ortho';
  const fovDeg = options.fovDeg ?? 35;
  const quality = options.quality ?? 2;
  const fitHead = options.fitHead !== false;

  // Step 0: Extract silhouettes & prepare working views
  const silhouettes = viewsInput.map((v) => extractForegroundMask(v));
  const targetHeightM = baseParams['frame.height'];
  const workViews = viewsInput.map((v, idx) => prepareWorkingView(v, silhouettes[idx]!, targetHeightM));
  const hasSide = workViews.some((v) => v.kind === 'side');

  // Seed initial pose nuisance from front/back silhouette aspect
  const frontSil = silhouettes.find((s) => s.kind === 'front') ?? silhouettes[0]!;
  let armDropDeg = frontSil.ratios.armPoseGuessDeg;
  let armPitchDeg = 0;
  let legSpreadDeg = frontSil.ratios.legSpreadGuessDeg;
  let yOffsetM = 0;

  const cur: HumanParams = { ...baseParams };
  // Coarse analytic initialization from silhouette ratios (if not pinned)
  if (frontSil.kind !== 'side') {
    const r = frontSil.ratios;
    if (!pinned.has('frame.headSize')) {
      // Standard adult head-to-height ratio is ~0.132; scale smoothly within bounds
      const [lo, hi] = paramBounds('frame.headSize');
      cur['frame.headSize'] = clamp(r.headHeightFrac / 0.135, lo, hi);
    }
    if (!pinned.has('frame.legLength') && r.crotchYFrac > 0.34 && r.crotchYFrac < 0.54) {
      const [lo, hi] = paramBounds('frame.legLength');
      cur['frame.legLength'] = clamp(r.crotchYFrac / 0.455, lo, hi);
    }
  }

  // Reusable scratch buffers (zero GC churn inside inner loop)
  const sampleMorph = kernel.evaluateMorph(cur);
  const posedBuf = new Float32Array(sampleMorph.skinPositions.length);
  const viewMasks = workViews.map((v) => new Uint8Array(v.w * v.h));
  const headMasks = workViews.map((v) => new Uint8Array(v.headW * v.headH));

  let evaluations = 0;

  const evalBodyLoss = (
    params: HumanParams,
    armDeg: number,
    legDeg: number,
    yOff: number,
    pitchDeg = armPitchDeg,
  ): number => {
    evaluations++;
    const morph: MorphEvaluation = kernel.evaluateMorph(params);
    applyFastPoseToPositions(
      morph.skinPositions,
      morph.topology.regions,
      morph.landmarks,
      armDeg,
      legDeg,
      posedBuf,
      pitchDeg,
    );

    let totalLoss = 0;
    for (let vi = 0; vi < workViews.length; vi++) {
      const vw = workViews[vi]!;
      const mask = viewMasks[vi]!;
      rasterizeSilhouette(
        posedBuf,
        morph.topology.skinTri,
        morph.topology.regions,
        vw.kind,
        vw.sideSign,
        vw.w,
        vw.h,
        vw.cx,
        vw.footY,
        vw.pxPerM,
        vw.xOffsetM,
        yOff,
        projection,
        fovDeg,
        false,
        mask,
      );
      const stats = computeIouAndBoundaryLoss(
        mask,
        vw.refMask,
        vw.signedDistPx,
        vw.w,
        vw.h,
        vw.pxPerM,
        clothed,
      );

      // Scanline width/depth alignment across torso+legs (rows 15%..85% of height)
      let rowErr = 0;
      let rowCnt = 0;
      const yMin = Math.max(0, Math.round(vw.footY - targetHeightM * 0.88 * vw.pxPerM));
      const yMax = Math.min(vw.h - 1, Math.round(vw.footY - targetHeightM * 0.10 * vw.pxPerM));
      for (let y = yMin; y <= yMax; y += 3) {
        const rl = vw.refRowLeft[y]!;
        const rr = vw.refRowRight[y]!;
        if (rl < 0 || rr < rl) continue;
        const row = y * vw.w;
        let ml = -1;
        let mr = -1;
        for (let x = 0; x < vw.w; x++) {
          if (mask[row + x]) {
            if (ml < 0) ml = x;
            mr = x;
          }
        }
        if (ml < 0) continue;
        const dw = ((mr - ml) - (rr - rl)) / vw.pxPerM;
        // In clothed mode, soften penalty when model is narrower than baggy clothing
        const effW = clothed && dw < 0 ? dw * 0.55 : dw;
        rowErr += effW * effW;
        rowCnt++;
      }
      const scanlineLoss = rowCnt > 0 ? Math.sqrt(rowErr / rowCnt) * 2.5 : 0;

      // Optional 2D landmark reprojection error (using posed arm/leg landmarks!)
      let lmLoss = 0;
      if (vw.landmarksPx.length > 0) {
        let sum = 0;
        let wSum = 0;
        for (const lm of vw.landmarksPx) {
          const key = LANDMARK_KEY_ALIASES[lm.id] ?? lm.id;
          const pt = morph.landmarks[key];
          if (!pt) continue;
          const posedPt = poseLandmarkPoint(key, pt, morph.landmarks, armDeg, pitchDeg, legDeg);
          const [px, py] = projectLandmark2D(posedPt, vw, yOff);
          const dM = Math.hypot(px - lm.x, py - lm.y) / vw.pxPerM;
          sum += dM * dM * lm.weight;
          wSum += lm.weight;
        }
        if (wSum > 0) lmLoss = Math.sqrt(sum / wSum) * 6.0;
      }

      totalLoss += (1 - stats.iou) * 1.4 + stats.boundaryLoss * 0.55 + scanlineLoss * 0.45 + lmLoss;
    }

    // Gentle anatomical prior regularization (stronger in clothed concept-art mode to prevent
    // chasing puffy hair / wide cloaks / skirts to unrealistic extremes; tiny tie-breaker on clean turnarounds)
    const regWeight = clothed ? 0.032 : 0.0015;
    let reg = 0;
    for (const id of [...STAGE1_FRAME_PARAMS, ...STAGE2_BODY_PARAMS]) {
      const [lo, hi] = paramBounds(id);
      const span = Math.max(1e-3, hi - lo);
      const d = ((params[id] as number) - (baseParams[id] as number)) / span;
      reg += d * d;
    }
    return totalLoss / workViews.length + reg * regWeight;
  };

  const evalHeadLoss = (params: HumanParams, yOff: number): number => {
    evaluations++;
    const morph = kernel.evaluateMorph(params);
    let totalLoss = 0;
    for (let vi = 0; vi < workViews.length; vi++) {
      const vw = workViews[vi]!;
      const mask = headMasks[vi]!;
      rasterizeSilhouette(
        morph.skinPositions,
        morph.topology.skinTri,
        morph.topology.regions,
        vw.kind,
        vw.sideSign,
        vw.headW,
        vw.headH,
        vw.headCx,
        vw.headFootY,
        vw.headPxPerM,
        vw.xOffsetM,
        yOff,
        projection,
        fovDeg,
        false,
        mask,
      );
      const stats = computeIouAndBoundaryLoss(
        mask,
        vw.headRefMask,
        vw.headSignedDistPx,
        vw.headW,
        vw.headH,
        vw.headPxPerM,
        clothed,
      );
      // Optional 2D facial landmark reprojection error (MediaPipe eyes/nose/jaw/crown)
      let headLmLoss = 0;
      if (vw.headLandmarksPx.length > 0) {
        let sum = 0;
        let wSum = 0;
        for (const lm of vw.headLandmarksPx) {
          const key = LANDMARK_KEY_ALIASES[lm.id] ?? lm.id;
          const pt = morph.landmarks[key];
          if (!pt) continue;
          const [px, py] = projectHeadLandmark2D(pt, vw, yOff);
          const dM = Math.hypot(px - lm.x, py - lm.y) / vw.headPxPerM;
          sum += dM * dM * lm.weight;
          wSum += lm.weight;
        }
        if (wSum > 0) headLmLoss = Math.sqrt(sum / wSum) * 10.0;
      }
      totalLoss += (1 - stats.iou) * 1.2 + stats.boundaryLoss * 0.7 + headLmLoss;
    }
    const regWeight = clothed ? 0.036 : 0.002;
    let reg = 0;
    for (const id of STAGE3_HEAD_PARAMS) {
      const [lo, hi] = paramBounds(id);
      const span = Math.max(1e-3, hi - lo);
      const d = ((params[id] as number) - (baseParams[id] as number)) / span;
      reg += d * d;
    }
    return totalLoss / workViews.length + reg * regWeight;
  };

  // Helper: coordinate pattern search over a list of sliders
  const optimizeParams = (
    ids: ReadonlyArray<ParamId>,
    evalFn: (p: HumanParams) => number,
    stepFracs: ReadonlyArray<number>,
    initialLoss: number,
  ): number => {
    let bestLoss = initialLoss;
    for (const frac of stepFracs) {
      let improved = false;
      for (const id of ids) {
        if (pinned.has(id)) continue;
        // Skip purely depth/profile sliders when only front view is provided
        if (
          !hasSide &&
          (id === 'body.chestDepth' ||
            id === 'body.hipDepth' ||
            id === 'body.belly' ||
            id === 'body.glutes' ||
            id === 'body.neckDepth' ||
            id === 'head.depth' ||
            id === 'head.backDepth' ||
            id === 'head.noseLength' ||
            id === 'head.noseTip' ||
            id === 'head.brow')
        ) {
          continue;
        }
        const [lo, hi] = paramBounds(id);
        const step = (hi - lo) * frac;
        let bestVal = cur[id] as number;

        // Check +step and -step, and follow the improving direction up to 3 steps so large
        // slider jumps (e.g. gender 0.5 -> 1.0 or fat 0.25 -> 0.85) converge in one pass.
        let chosenDir = 0;
        for (const dir of [1, -1]) {
          const cand = clamp(bestVal + dir * step, lo, hi);
          if (Math.abs(cand - bestVal) < 1e-6) continue;
          (cur as unknown as Record<string, number>)[id] = cand;
          const loss = evalFn(cur);
          if (loss < bestLoss - 1e-5) {
            bestLoss = loss;
            bestVal = cand;
            chosenDir = dir;
            improved = true;
          }
        }
        if (chosenDir !== 0) {
          for (let rep = 0; rep < 2; rep++) {
            const cand = clamp(bestVal + chosenDir * step, lo, hi);
            if (Math.abs(cand - bestVal) < 1e-6) break;
            (cur as unknown as Record<string, number>)[id] = cand;
            const loss = evalFn(cur);
            if (loss < bestLoss - 1e-5) {
              bestLoss = loss;
              bestVal = cand;
            } else {
              break;
            }
          }
        }
        (cur as unknown as Record<string, number>)[id] = bestVal;
      }
      if (!improved && frac < 0.08) break;
    }
    return bestLoss;
  };

  // Optimize nuisance pose (armDropDeg, legSpreadDeg, subtle yOffsetM, and per-view xOffsetM)
  const optimizePose = (curLoss: number): number => {
    let best = curLoss;
    // Align per-view horizontal offset (crucial for side views where rig Z=0 != silhouette midpoint)
    for (const vw of workViews) {
      const lim = vw.kind === 'side' ? 0.14 : 0.04;
      const steps = vw.kind === 'side' ? [0.045, 0.018, 0.006] : [0.018, 0.006];
      for (const st of steps) {
        for (const dir of [1, -1]) {
          const orig = vw.xOffsetM;
          const cand = clamp(orig + dir * st, -lim, lim);
          vw.xOffsetM = cand;
          const l = evalBodyLoss(cur, armDropDeg, legSpreadDeg, yOffsetM);
          if (l < best - 1e-5) {
            best = l;
          } else {
            vw.xOffsetM = orig;
          }
        }
      }
    }
    for (const stepDeg of [14, 6, 2.5, 1.0]) {
      for (const dir of [1, -1]) {
        const cand = clamp(armDropDeg + dir * stepDeg, 0, 82);
        const l = evalBodyLoss(cur, cand, legSpreadDeg, yOffsetM, armPitchDeg);
        if (l < best - 1e-5) {
          best = l;
          armDropDeg = cand;
        }
      }
    }
    if (hasSide) {
      // Allow pulling resting forward-bent arms/hands back into alignment with side profile
      // (mildly regularized so arms never impersonate torso/belly depth on initial slim guess).
      const pitchPrior = (p: number) => 0.00018 * p * p;
      for (const stepPitch of [12, 5, 2.0]) {
        for (const dir of [1, -1]) {
          const cand = clamp(armPitchDeg + dir * stepPitch, -28, 12);
          const l = evalBodyLoss(cur, armDropDeg, legSpreadDeg, yOffsetM, cand) + pitchPrior(cand);
          if (l < best + pitchPrior(armPitchDeg) - 1e-5) {
            best = l - pitchPrior(cand);
            armPitchDeg = cand;
          }
        }
      }
    }
    for (const stepLeg of [5, 2, 0.75]) {
      for (const dir of [1, -1]) {
        const cand = clamp(legSpreadDeg + dir * stepLeg, -4, 14);
        const l = evalBodyLoss(cur, armDropDeg, cand, yOffsetM, armPitchDeg);
        if (l < best - 1e-5) {
          best = l;
          legSpreadDeg = cand;
        }
      }
    }
    if (clothed) {
      for (const stepY of [0.02, 0.008]) {
        for (const dir of [1, -1]) {
          const cand = clamp(yOffsetM + dir * stepY, -0.04, 0.04);
          const l = evalBodyLoss(cur, armDropDeg, legSpreadDeg, cand);
          if (l < best - 1e-5) {
            best = l;
            yOffsetM = cand;
          }
        }
      }
    }
    return best;
  };

  // Auto-resolve facing direction on `side` views by directly comparing +1 vs -1 loss (never flips!)
  for (const vw of workViews) {
    if (vw.kind !== 'side' || vw.facingMode !== 'auto') continue;
    vw.sideSign = 1;
    vw.xOffsetM = 0;
    const lRight = optimizePose(evalBodyLoss(cur, armDropDeg, legSpreadDeg, yOffsetM));
    const xRight = vw.xOffsetM;
    vw.sideSign = -1;
    vw.xOffsetM = 0;
    const lLeft = optimizePose(evalBodyLoss(cur, armDropDeg, legSpreadDeg, yOffsetM));
    if (lRight <= lLeft) {
      vw.sideSign = 1;
      vw.xOffsetM = xRight;
    }
  }

  // ── Execute 3-Stage Optimization ──
  options.onProgress?.('Aligning pose & frame proportions', 0.1);
  let bodyLoss = evalBodyLoss(cur, armDropDeg, legSpreadDeg, yOffsetM);
  bodyLoss = optimizePose(bodyLoss);

  const stage1Steps = quality === 1 ? [0.22, 0.09] : quality === 2 ? [0.24, 0.11, 0.045] : [0.26, 0.13, 0.06, 0.025];
  const stage2Steps = quality === 1 ? [0.20, 0.08] : quality === 2 ? [0.22, 0.10, 0.045] : [0.24, 0.12, 0.055, 0.025];
  const stage3Steps = quality === 1 ? [0.22, 0.09] : quality === 2 ? [0.24, 0.11, 0.05] : [0.25, 0.12, 0.05, 0.025];

  bodyLoss = optimizeParams(STAGE1_FRAME_PARAMS, (p) => evalBodyLoss(p, armDropDeg, legSpreadDeg, yOffsetM), stage1Steps, bodyLoss);
  options.onProgress?.('Refining torso, bust & limbs', 0.45);
  // Quick pose re-tweak after frame changes, then Stage 2 body sculpt, then coupled fine polish
  bodyLoss = optimizePose(bodyLoss);
  bodyLoss = optimizeParams(STAGE2_BODY_PARAMS, (p) => evalBodyLoss(p, armDropDeg, legSpreadDeg, yOffsetM), stage2Steps, bodyLoss);
  if (quality >= 2) {
    bodyLoss = optimizeParams(
      ['body.fat', 'body.muscle', 'body.gender', 'body.shoulderWidth', 'body.waistWidth', 'body.hipWidth', 'frame.legLength', 'frame.headSize'],
      (p) => evalBodyLoss(p, armDropDeg, legSpreadDeg, yOffsetM),
      [0.06, 0.025],
      bodyLoss,
    );
  }
  bodyLoss = optimizePose(bodyLoss);

  // Stage 3: High-res head & facial profile zoom
  if (fitHead) {
    options.onProgress?.('Fitting head & facial silhouette', 0.78);
    const initHeadLoss = evalHeadLoss(cur, yOffsetM);
    optimizeParams(STAGE3_HEAD_PARAMS, (p) => evalHeadLoss(p, yOffsetM), stage3Steps, initHeadLoss);
  }

  // Final pass: collect exact per-view metrics & diagnostic panel masks
  options.onProgress?.('Computing mm-gap diagnostics', 0.95);
  const finalParams = clampParams(cur);
  const finalMorph = kernel.evaluateMorph(finalParams);
  applyFastPoseToPositions(
    finalMorph.skinPositions,
    finalMorph.topology.regions,
    finalMorph.landmarks,
    armDropDeg,
    legSpreadDeg,
    posedBuf,
    armPitchDeg,
  );

  const viewMetrics: RefViewFitMetrics[] = [];
  const diagnostics: DiagnosticPanelData[] = [];
  let sumIou = 0;
  let sumGap = 0;
  let sumWithin4 = 0;

  for (let vi = 0; vi < workViews.length; vi++) {
    const vw = workViews[vi]!;
    const mask = new Uint8Array(vw.w * vw.h);
    rasterizeSilhouette(
      posedBuf,
      finalMorph.topology.skinTri,
      finalMorph.topology.regions,
      vw.kind,
      vw.sideSign,
      vw.w,
      vw.h,
      vw.cx,
      vw.footY,
      vw.pxPerM,
      vw.xOffsetM,
      yOffsetM,
      projection,
      fovDeg,
      false,
      mask,
    );
    const bodyStats = computeIouAndBoundaryLoss(
      mask,
      vw.refMask,
      vw.signedDistPx,
      vw.w,
      vw.h,
      vw.pxPerM,
      false, // report true unweighted mm-gap diagnostics
    );

    const hMask = new Uint8Array(vw.headW * vw.headH);
    rasterizeSilhouette(
      finalMorph.skinPositions,
      finalMorph.topology.skinTri,
      finalMorph.topology.regions,
      vw.kind,
      vw.sideSign,
      vw.headW,
      vw.headH,
      vw.headCx,
      vw.headFootY,
      vw.headPxPerM,
      vw.xOffsetM,
      yOffsetM,
      projection,
      fovDeg,
      false,
      hMask,
    );
    const headStats = computeIouAndBoundaryLoss(
      hMask,
      vw.headRefMask,
      vw.headSignedDistPx,
      vw.headW,
      vw.headH,
      vw.headPxPerM,
      false,
    );

    viewMetrics.push({
      kind: vw.kind,
      iou: Number(bodyStats.iou.toFixed(4)),
      headIou: Number(headStats.iou.toFixed(4)),
      meanGapMm: Number(bodyStats.meanGapMm.toFixed(2)),
      p95GapMm: Number(bodyStats.p95GapMm.toFixed(2)),
      within4mmPct: Number(bodyStats.within4mmPct.toFixed(1)),
      sideSign: vw.sideSign,
      samples: bodyStats.samples,
    });
    diagnostics.push({
      kind: vw.kind,
      label: vw.kind.toUpperCase(),
      width: vw.w,
      height: vw.h,
      refImage: vw.refImage,
      srcCrop: vw.srcCrop,
      refMask: vw.refMask,
      modelMask: mask,
      iou: bodyStats.iou,
      meanGapMm: bodyStats.meanGapMm,
      p95GapMm: bodyStats.p95GapMm,
      within4mmPct: bodyStats.within4mmPct,
      samples: bodyStats.samples,
    });
    // Also add head-zoom panel for the primary view
    if (vi === 0) {
      diagnostics.push({
        kind: vw.kind,
        label: `${vw.kind.toUpperCase()} HEAD`,
        width: vw.headW,
        height: vw.headH,
        refImage: vw.refImage,
        srcCrop: vw.headCrop,
        refMask: vw.headRefMask,
        modelMask: hMask,
        iou: headStats.iou,
        meanGapMm: headStats.meanGapMm,
        p95GapMm: headStats.p95GapMm,
        within4mmPct: headStats.within4mmPct,
        samples: headStats.samples,
      });
    }
    sumIou += bodyStats.iou;
    sumGap += bodyStats.meanGapMm;
    sumWithin4 += bodyStats.within4mmPct;
  }

  // Compute rounded deltaParams
  const deltaParams: Partial<HumanParams> = {};
  for (const id of [...STAGE1_FRAME_PARAMS, ...STAGE2_BODY_PARAMS, ...STAGE3_HEAD_PARAMS]) {
    const a = baseParams[id] as number;
    const b = finalParams[id] as number;
    if (Math.abs(b - a) >= 0.002) {
      (deltaParams as Record<string, number>)[id] = Number(b.toFixed(3));
      (finalParams as unknown as Record<string, number>)[id] = Number(b.toFixed(3));
    }
  }

  options.onProgress?.('Done', 1);

  return {
    basis,
    params: finalParams,
    deltaParams,
    fittedPose: {
      armDropDeg: Number(armDropDeg.toFixed(1)),
      armPitchDeg: Number(armPitchDeg.toFixed(1)),
      legSpreadDeg: Number(legSpreadDeg.toFixed(1)),
      yOffsetM: Number(yOffsetM.toFixed(4)),
    },
    overallIou: Number((sumIou / workViews.length).toFixed(4)),
    meanGapMm: Number((sumGap / workViews.length).toFixed(2)),
    within4mmPct: Number((sumWithin4 / workViews.length).toFixed(1)),
    views: viewMetrics,
    evaluations,
    elapsedMs: Date.now() - t0,
    _diagnostics: diagnostics,
  };
}

// ── 6. Visual Fit Diagnostic Overlay Renderer (Pure-TS RGBA) ────────────────────────

// Compact 3x5 pixel bitmap font for clean diagnostic panel headers (0-9, A-Z, %, ., <, -, :)
const FONT_3X5: Record<string, string> = {
  '0': '111101101101111', '1': '010110010010111', '2': '111001111100111', '3': '111001111001111',
  '4': '101101111001001', '5': '111100111001111', '6': '111100111101111', '7': '111001001001001',
  '8': '111101111101111', '9': '111101111001111', 'A': '010101111101101', 'B': '110101110101110',
  'C': '111100100100111', 'D': '110101101101110', 'E': '111100110100111', 'F': '111100110100100',
  'G': '111100101101111', 'H': '101101111101101', 'I': '111010010010111', 'K': '101101110101101',
  'L': '100100100100111', 'M': '101111101101101', 'N': '111101101101101', 'O': '111101101101111',
  'P': '111101111100100', 'R': '110101110101101', 'S': '111100111001111', 'T': '111010010010010',
  'U': '101101101101111', 'V': '101101101101010', 'W': '101101101111101', 'X': '101101010101101',
  'Y': '101101010010010', '.': '000000000000010', '%': '101001010100101', '<': '001010100010001',
  '-': '000000111000000', ':': '000010000010000', ' ': '000000000000000',
};

function drawText(
  img: RasterImage,
  text: string,
  ox: number,
  oy: number,
  scale: number,
  rgb: [number, number, number],
): void {
  const { width: w, height: h, data } = img;
  const upper = text.toUpperCase();
  let cx = ox;
  for (let i = 0; i < upper.length; i++) {
    const bits = FONT_3X5[upper[i]!] ?? FONT_3X5[' ']!;
    for (let gy = 0; gy < 5; gy++) {
      for (let gx = 0; gx < 3; gx++) {
        if (bits[gy * 3 + gx] !== '1') continue;
        for (let sy = 0; sy < scale; sy++) {
          const py = oy + gy * scale + sy;
          if (py < 0 || py >= h) continue;
          for (let sx = 0; sx < scale; sx++) {
            const px = cx + gx * scale + sx;
            if (px < 0 || px >= w) continue;
            const o = (py * w + px) * 4;
            data[o] = rgb[0];
            data[o + 1] = rgb[1];
            data[o + 2] = rgb[2];
            data[o + 3] = 255;
          }
        }
      }
    }
    cx += 4 * scale;
  }
}

function setPxBlend(
  data: Uint8Array,
  w: number,
  h: number,
  x: number,
  y: number,
  r: number,
  g: number,
  b: number,
  alpha: number,
): void {
  if (x < 0 || x >= w || y < 0 || y >= h) return;
  const o = (y * w + x) * 4;
  const inv = 1 - alpha;
  data[o] = Math.round(data[o]! * inv + r * alpha);
  data[o + 1] = Math.round(data[o + 1]! * inv + g * alpha);
  data[o + 2] = Math.round(data[o + 2]! * inv + b * alpha);
  data[o + 3] = 255;
}

function drawDisc(
  data: Uint8Array,
  w: number,
  h: number,
  cx: number,
  cy: number,
  radius: number,
  r: number,
  g: number,
  b: number,
): void {
  const r2 = radius * radius;
  for (let dy = -radius; dy <= radius; dy++) {
    for (let dx = -radius; dx <= radius; dx++) {
      if (dx * dx + dy * dy <= r2) {
        setPxBlend(data, w, h, cx + dx, cy + dy, r, g, b, 0.95);
      }
    }
  }
}

/**
 * Render a multi-panel diagnostic RGBA overlay image showing:
 *   - dimmed reference concept/photo backdrop,
 *   - target silhouette contour (subtle cyan),
 *   - fitted Parahuman outline (crisp white),
 *   - colored mm-gap error markers:
 *       green = `|gap| < 4 mm`,
 *       red   = model sticks outside reference (`>= +4 mm`),
 *       blue  = model sits inside reference (`<= -4 mm`),
 *   - header strip with view label, IoU %, mean gap (mm), and `< 4 mm` hit rate.
 */
export function renderFitDiagnostic(
  result: RefFitResult,
  panelHeight = 512,
): RasterImage {
  const panels = result._diagnostics;
  const headerH = 44;
  const footerH = 48;
  const pad = 10;

  const panelLayouts = panels.map((p) => {
    const pw = Math.max(220, Math.round((p.width / p.height) * panelHeight));
    return { p, pw };
  });
  const totalW =
    pad + panelLayouts.reduce((acc, item) => acc + item.pw + pad, 0);
  const totalH = headerH + panelHeight + footerH + pad;
  const data = new Uint8Array(totalW * totalH * 4);

  // Fill dark studio slate background
  for (let i = 0; i < totalW * totalH; i++) {
    data[i * 4] = 24;
    data[i * 4 + 1] = 28;
    data[i * 4 + 2] = 36;
    data[i * 4 + 3] = 255;
  }
  const out: RasterImage = { width: totalW, height: totalH, channels: 4, data };

  let curX = pad;
  for (const { p, pw } of panelLayouts) {
    const [cx0, cy0, cx1, cy1] = p.srcCrop;
    const cw = cx1 - cx0;
    const ch = cy1 - cy0;
    const sw = p.refImage.width;
    const sh = p.refImage.height;

    // Header bar
    const hdr1 = `${p.label}  IOU ${(p.iou * 100).toFixed(1)}%`;
    const hdr2 = `MEAN ${p.meanGapMm.toFixed(1)}MM  <4MM ${p.within4mmPct.toFixed(0)}%`;
    drawText(out, hdr1, curX + 4, 8, 2, [235, 240, 248]);
    drawText(out, hdr2, curX + 4, 24, 2, [155, 210, 175]);

    // Draw dimmed reference image + subtle mask tint
    for (let py = 0; py < panelHeight; py++) {
      const gy = Math.min(p.height - 1, Math.floor((py / panelHeight) * p.height));
      const sy = Math.round(cy0 + ((py + 0.5) / panelHeight) * ch);
      const outY = headerH + py;
      for (let px = 0; px < pw; px++) {
        const gx = Math.min(p.width - 1, Math.floor((px / pw) * p.width));
        const sx = Math.round(cx0 + ((px + 0.5) / pw) * cw);
        let r = 34;
        let g = 38;
        let b = 46;
        if (sx >= 0 && sx < sw && sy >= 0 && sy < sh) {
          const [sr, sg, sb, sa] = readRgb(p.refImage, sy * sw + sx);
          const a = sa / 255;
          r = Math.round((sr * a + 34 * (1 - a)) * 0.72);
          g = Math.round((sg * a + 38 * (1 - a)) * 0.72);
          b = Math.round((sb * a + 46 * (1 - a)) * 0.72);
        }
        const o = (outY * totalW + (curX + px)) * 4;
        data[o] = r;
        data[o + 1] = g;
        data[o + 2] = b;
        data[o + 3] = 255;

        const mIdx = gy * p.width + gx;
        // Subtle green tint on intersection, light cyan edge on reference contour
        const inRef = p.refMask[mIdx] === 1;
        const inMod = p.modelMask[mIdx] === 1;
        if (inRef && inMod) {
          setPxBlend(data, totalW, totalH, curX + px, outY, 70, 210, 140, 0.12);
        }
        if (
          inRef &&
          gx > 0 &&
          gx < p.width - 1 &&
          gy > 0 &&
          gy < p.height - 1 &&
          (!p.refMask[mIdx - 1] || !p.refMask[mIdx + 1] || !p.refMask[mIdx - p.width] || !p.refMask[mIdx + p.width])
        ) {
          setPxBlend(data, totalW, totalH, curX + px, outY, 90, 210, 240, 0.75);
        }
        if (
          inMod &&
          gx > 0 &&
          gx < p.width - 1 &&
          gy > 0 &&
          gy < p.height - 1 &&
          (!p.modelMask[mIdx - 1] || !p.modelMask[mIdx + 1] || !p.modelMask[mIdx - p.width] || !p.modelMask[mIdx + p.width])
        ) {
          setPxBlend(data, totalW, totalH, curX + px, outY, 250, 250, 240, 0.85);
        }
      }
    }

    // Plot colored mm-gap error markers sampled evenly around the fitted model perimeter
    const stride = Math.max(1, Math.floor(p.samples.length / 85));
    for (let i = 0; i < p.samples.length; i += stride) {
      const s = p.samples[i]!;
      const dx = curX + Math.round(((s.x + 0.5) / p.width) * pw);
      const dy = headerH + Math.round(((s.y + 0.5) / p.height) * panelHeight);
      const absGap = Math.abs(s.gapMm);
      if (absGap < 4.0) {
        drawDisc(data, totalW, totalH, dx, dy, 3, 55, 230, 115); // green: <4mm
      } else if (s.gapMm > 0) {
        drawDisc(data, totalW, totalH, dx, dy, 3, 245, 70, 75); // red: outside ref
      } else {
        drawDisc(data, totalW, totalH, dx, dy, 3, 75, 155, 250); // blue: inside ref
      }
    }

    curX += pw + pad;
  }

  // Bottom two-row legend + summary bar (never overlaps even on single-view narrow canvases)
  const legY = headerH + panelHeight + 8;
  drawDisc(data, totalW, totalH, pad + 6, legY + 5, 4, 55, 230, 115);
  drawText(out, '<4MM OK', pad + 16, legY, 2, [195, 245, 210]);
  drawDisc(data, totalW, totalH, pad + 105, legY + 5, 4, 245, 70, 75);
  drawText(out, 'OUTSIDE', pad + 115, legY, 2, [255, 180, 180]);
  drawDisc(data, totalW, totalH, pad + 205, legY + 5, 4, 75, 155, 250);
  drawText(out, 'INSIDE', pad + 215, legY, 2, [175, 210, 255]);
  drawText(
    out,
    `BASIS:${result.basis.toUpperCase()}  IOU:${(result.overallIou * 100).toFixed(1)}%  MEAN:${result.meanGapMm.toFixed(1)}MM  <4MM:${result.within4mmPct.toFixed(0)}%`,
    pad + 4,
    legY + 20,
    2,
    [220, 226, 236],
  );

  return out;
}

/**
 * Utility for synthetic ground-truth testing & self-verification:
 * renders an exact orthographic RGBA silhouette image from any `HumanParams` + `BodyKernel`.
 */
export function renderSyntheticReferenceView(
  paramsPatch: Partial<HumanParams>,
  kind: RefViewKind,
  opts: {
    width?: number;
    height?: number;
    armDropDeg?: number;
    legSpreadDeg?: number;
    sideSign?: 1 | -1;
    basis?: BodyBasisId;
  } = {},
): RasterImage {
  const params = clampParams({ ...DEFAULT_PARAMS, ...paramsPatch });
  const basis = resolveBasisId(opts.basis ?? params['frame.basis']);
  const kernel = getBodyKernel(basis);
  const morph = kernel.evaluateMorph(params);

  const w = opts.width ?? 256;
  const h = opts.height ?? 512;
  const armDrop = opts.armDropDeg ?? 65;
  const legSpread = opts.legSpreadDeg ?? 2;
  const sideSign = opts.sideSign ?? 1;

  const posed = new Float32Array(morph.skinPositions.length);
  applyFastPoseToPositions(
    morph.skinPositions,
    morph.topology.regions,
    morph.landmarks,
    armDrop,
    legSpread,
    posed,
  );

  const mask = new Uint8Array(w * h);
  const heightM = params['frame.height'];
  const pxPerM = (h * 0.84) / heightM;
  rasterizeSilhouette(
    posed,
    morph.topology.skinTri,
    morph.topology.regions,
    kind,
    sideSign,
    w,
    h,
    w * 0.5,
    h * 0.92,
    pxPerM,
    0,
    0,
    'ortho',
    35,
    false,
    mask,
  );

  const data = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    if (mask[i]) {
      data[i * 4] = 195;
      data[i * 4 + 1] = 175;
      data[i * 4 + 2] = 160;
      data[i * 4 + 3] = 255;
    } else {
      data[i * 4] = 122;
      data[i * 4 + 1] = 128;
      data[i * 4 + 2] = 138;
      data[i * 4 + 3] = 0;
    }
  }
  return { width: w, height: h, channels: 4, data };
}
