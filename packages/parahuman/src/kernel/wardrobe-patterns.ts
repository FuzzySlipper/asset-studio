/**
 * Expanded Track 1 Parametric 2D Pattern Wardrobe for the MPFB morph kernel.
 *
 * Adds full mix-and-match RPG garment layers on the shared `drape.ts` +
 * `cover.ts` + `pattern-garments.ts` foundation:
 *  - `drapePatternTrousers`: 2D 4-panel tailored trousers & calf-length breeches
 *  - `drapePatternSkirt`:    2D flared A-line RPG skirt
 *  - `drapePatternTabard`:   2D open-sided heraldic surcoat / tabard
 *  - `buildPatternBelt`:     3D tailored waist belt (with buckle) or cloth sash
 *  - `buildPatternBoots`:    tailored leather riding boots with cuff & flare
 *  - `drapeFullWardrobe`:    LRU-cached multi-layer orchestrator sharing one BodyField
 */

import { clearInnerLayers, contactSurface, mergeSurfaces } from '../cloth/tailoring';
import { BodyField, Cloth } from './drape';
import { tailorsForm } from './tailors-form';
import { inspectGarmentCoverage, type GarmentCoverageReport } from './cover';
import { DEFAULT_PARAMS, type HumanParams } from '../params';
import {
  alongArc,
  appendFoldedCollarAndLapels,
  applyFlatRest,
  buildArmAxes,
  buildBeltRing,
  buildLegColumn,
  buildOpenFrontMesh,
  buildOpenFrontOutlines,
  buildSectionTable,
  buildTunicMesh,
  buildTunicOutline,
  cinchBeltRing,
  computeNormals,
  detectBodyLandmarks,
  drapePatternCloak,
  drapePatternTunic,
  fairClothSurface,
  flatStrain95,
  hull2,
  inflateHull,
  keepOffLegs,
  lattice,
  meshPanel,
  packTwoPanels,
  packTwoPanelsV2,
  perim,
  placeTunic,
  sectionAt,
  smoothCrumples,
  splitArcs,
  updateBeltBand,
  type ArcSplit,
  type BeltRing,
  type DrapedGarmentResult,
  type PatternBeltStyle,
  type PatternBootStyle,
  type PatternBottomStyle,
  type PatternCloakStyle,
  type PatternMesh2D,
  type PatternNecklineStyle,
  type PatternOutline,
  type PatternTunicStyle,
  type Pt2,
  type TunicSpec,
} from './pattern-garments';
import type { MorphEvaluation } from './types';
import type { HumanQuality } from '../surfaces';
import { buildLastedShoes, isLasted, type LastedShoeOptions } from './lasted-shoes';
import { buildPlateArmorKit, type ArmorKitStyle } from './track2-fitter';

// ── Shared MPFB region slice helpers ─────────────────────────────────────────

function regionHullAt(
  bodyP: Float32Array,
  regions: Uint8Array,
  allowed: readonly number[],
  y: number,
  halfBand = 0.022,
): Pt2[] | null {
  const pts: Pt2[] = [];
  for (let v = 0; v < regions.length; v++) {
    if (!allowed.includes(regions[v])) continue;
    if (Math.abs(bodyP[v * 3 + 1] - y) <= halfBand) {
      pts.push([bodyP[v * 3], bodyP[v * 3 + 2]]);
    }
  }
  if (pts.length < 6) return null;
  const h = hull2(pts);
  return h.length >= 3 ? h : null;
}

const clampRange = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));

function legSectionTable(
  bodyP: Float32Array,
  regions: Uint8Array,
  legRegion: number,
  yLo: number,
  yHi: number,
  step: number,
  clear: number,
  minHalfW: (y: number) => number,
): { rows: { y: number; a: ArcSplit; cx: number; cz: number }[]; yLo: number; step: number } {
  const ys: number[] = [];
  for (let y = yLo; y <= yHi + 1e-9; y += step) ys.push(y);
  const raw: ({ y: number; a: ArcSplit; cx: number; cz: number } | null)[] = [];
  for (const y of ys) {
    const h = regionHullAt(bodyP, regions, [legRegion], y, 0.024);
    if (!h) {
      raw.push(null);
      continue;
    }
    const inf = inflateHull(h, clear);
    let a = splitArcs(inf.pts, inf.cz);
    const need = minHalfW(y);
    const have = Math.min(a.fl[a.fl.length - 1], a.bl[a.bl.length - 1]);
    if (have < need) {
      const base = inf.pts;
      let f = 1;
      for (let it = 0; it < 24 && Math.min(a.fl[a.fl.length - 1], a.bl[a.bl.length - 1]) < need; it++) {
        f *= 1 + 0.45 * (need / Math.max(1e-6, Math.min(a.fl[a.fl.length - 1], a.bl[a.bl.length - 1])) - 1);
        const pts: Pt2[] = base.map((p) => [inf.cx + (p[0] - inf.cx) * Math.sqrt(f), inf.cz + (p[1] - inf.cz) * f]);
        a = splitArcs(pts, inf.cz);
      }
    }
    raw.push({ y, a, cx: inf.cx, cz: inf.cz });
  }
  for (let i = 0; i < raw.length; i++) {
    if (raw[i]) continue;
    for (let d = 1; d < raw.length; d++) {
      if (raw[i - d]) { raw[i] = raw[i - d]; break; }
      if (raw[i + d]) { raw[i] = raw[i + d]; break; }
    }
  }
  return { rows: raw.filter((r): r is NonNullable<typeof r> => r !== null), yLo, step };
}

function measureTorsoBounds(bodyP: Float32Array, regions: Uint8Array): { minY: number; maxY: number } | null {
  if (regions.length !== bodyP.length / 3) return null;
  let y0 = Infinity, y1 = -Infinity;
  for (let v = 0; v < regions.length; v++) {
    if (regions[v] !== 0) continue;
    const y = bodyP[v * 3 + 1];
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  }
  return Number.isFinite(y0) && Number.isFinite(y1) ? { minY: y0, maxY: y1 } : null;
}

// ── 1. 2D 4-Panel Tailored Trousers & Breeches ───────────────────────────────

export interface TrousersPatternOptions {
  style: 'trousers' | 'breeches' | 'jeans' | 'shorts';
  fit?: number;
  fullness?: number;
  edgeLength?: number;
  settleSecs?: number;
  field?: BodyField;
  runCoverage?: boolean;
}

/**
 * Draft and drape 2D 4-panel tailored trousers (or knee/calf RPG breeches).
 *
 * Pattern topology:
 *  - 4 flat panels: Left Front, Left Back, Right Front, Right Back
 *  - Above `crotchY`: closed pelvis tube joined on center front/back rise seam & hip outseams
 *  - Below `crotchY`: two independent leg tubes joined on inseams & outseams
 *  - Around `crotchY`: a fork, the curved extension that carries each panel between the legs
 *  - Packed into 4 flat columns in `[0, 1]^2`, squeezed a little only beside the fork
 */
export function drapePatternTrousers(
  morph: MorphEvaluation,
  bodyTris: Uint16Array | Uint32Array,
  opts: TrousersPatternOptions,
): DrapedGarmentResult {
  const t0 = performance.now();
  const bodyP = morph.skinPositions;
  const lm = morph.landmarks;
  const baseFit = Math.max(0, Math.min(1, opts.fit ?? 0.5));
  const fullness = Math.max(0, Math.min(1.5, opts.fullness ?? 0.5));
  const fullDelta = fullness - 0.5;
  const isJeans = opts.style === 'jeans';
  const isShorts = opts.style === 'shorts';
  const isBreeches = opts.style === 'breeches';
  const fit = isJeans ? Math.min(1, baseFit + 0.25) : baseFit;
  const h = opts.edgeLength ?? 0.025;

  const field = opts.field ?? new BodyField(bodyP, bodyTris, 0.018, 0.14);
  const L = detectBodyLandmarks(field, morph);
  const H = L.H;
  const regions = morph.topology.regions;

  const crotchY = L.crotchY;
  const bustY = (lm.breastL[1] + lm.breastR[1]) * 0.5;
  const waistY = Math.max(
    crotchY + 0.105 * H,
    Math.min(L.waistY, bustY - 0.068 * H),
  );
  const hipY = crotchY + 0.055 * H;
  const kneeY = (lm.kneeL[1] + lm.kneeR[1]) * 0.5;
  const ankleY = (lm.ankleL[1] + lm.ankleR[1]) * 0.5;
  const hemY = isShorts
    ? crotchY * 0.36 + kneeY * 0.64
    : isBreeches
      ? Math.max(ankleY + 0.08 * H, kneeY - 0.055 * H)
      : Math.max(L.ly + 0.052 * H, ankleY + 0.012 * H);

  const trunkGirth = (y: number): number => {
    const h2 = regionHullAt(bodyP, regions, [0, 7, 8], y, 0.022);
    if (h2) return perim(h2);
    const sec = sectionAt(field, y, 0.009, 0.14);
    return sec ? perim(sec.hull) : 0.55 * H;
  };

  const legGirth = (y: number): number => {
    const hL = regionHullAt(bodyP, regions, [7], y, 0.024);
    const hR = regionHullAt(bodyP, regions, [8], y, 0.024);
    const gL = hL ? perim(hL) : 0;
    const gR = hR ? perim(hR) : 0;
    return Math.max(gL, gR, 0.15 * H);
  };

  // Quarter-trunk ease above crotch, half-leg ease below crotch.
  // Independent garment fullness widens thigh/knee/hem room without loosening the waistband.
  // Keep hip & crotch taper tailored to the real pelvis/upper-thigh curve so excess circumference
  // doesn't slide down under gravity and pool into jodhpur-like side wings right under shirt hems.
  const hipFullMul = Math.max(0.90, 1 + 0.16 * fullDelta);
  const legFullMul = Math.max(0.84, 1 + 0.34 * fullDelta);
  const hemFullMul = isBreeches ? Math.max(0.86, 1 + 0.20 * fullDelta) : legFullMul;
  const waistEase = 1.06 - 0.03 * fit;
  const hipEase = (1.10 - 0.05 * fit) * hipFullMul;
  const thighEase = (1.10 - 0.06 * fit) * legFullMul;
  const kneeEase = (1.14 - 0.07 * fit) * legFullMul;
  const hemEase = (isBreeches || isShorts ? 1.14 - 0.06 * fit : isJeans ? 1.14 - 0.07 * fit : 1.18 - 0.07 * fit) * hemFullMul;

  const waistHalf = (trunkGirth(waistY) * waistEase) / 4;
  const hipHalf = Math.max((trunkGirth(hipY) * hipEase) / 4, waistHalf * 1.01);
  // At crotchY the 4-panel seam transitions from quarter-pelvis to half-leg: blend the outer-thigh
  // station smoothly from hipHalf rather than letting full inner-thigh circumference push outward
  // onto the outseam (which caused symmetrical riding-breeches wings below shirt hems).
  const rawUpperThighHalf = (legGirth(crotchY - 0.025 * H) * thighEase) / 2;
  const crotchHalf = Math.min(rawUpperThighHalf, hipHalf * (1.03 + 0.06 * Math.max(0, fullDelta)));
  // Room for the thighs goes on the inside, as in real trousers: from the hip down the center seam
  // curves out into a fork that passes between the legs. Without one the seat has to stretch from
  // front to back, which pulls the cloth tight and lets the body through at the seam.
  const hipGirth = trunkGirth(hipY);
  const fork = clampRange(rawUpperThighHalf - crotchHalf, 0.055 * hipGirth, 0.095 * hipGirth);
  // Jeans sit close. Other trousers have a low seat, which hangs clear of the body.
  const forkY = crotchY - (isJeans ? 0.009 + 0.006 * fullness : 0.02 + 0.01 * fullness) * H;
  /** How far a panel reaches past the center line at one height. */
  const reach = (y: number): number => {
    if (y >= hipY) return 0;
    if (y >= forkY) return fork * (1 - Math.sqrt(Math.max(0, 1 - ((hipY - y) / (hipY - forkY)) ** 2)));
    return fork * Math.max(0, (y - kneeY) / (forkY - kneeY)) ** 1.5;
  };
  const midThighY = crotchY * 0.52 + kneeY * 0.48;
  const rawMidThighHalf = (legGirth(midThighY) * thighEase) / 2 - reach(midThighY);
  const midThighHalf = Math.max(Math.min(rawMidThighHalf, crotchHalf), crotchHalf * 0.78);
  const kneeHalf = Math.max((legGirth(kneeY) * kneeEase) / 2, 0.108 * H);
  const hemHalf = isShorts
    ? Math.max((legGirth(hemY) * hemEase) / 2 - reach(hemY), midThighHalf * 0.90)
    : isBreeches
      ? Math.max((legGirth(hemY) * hemEase) / 2, 0.098 * H)
      : Math.max((legGirth(hemY) * hemEase) / 2, kneeHalf * (isJeans ? 0.80 : 0.86));

  const stations: [number, number][] = (
    isShorts
      ? [
          [waistY, waistHalf],
          [hipY, hipHalf],
          [crotchY, crotchHalf],
          [midThighY, midThighHalf],
          [hemY, hemHalf],
        ]
      : [
          [waistY, waistHalf],
          [hipY, hipHalf],
          [crotchY, crotchHalf],
          [midThighY, midThighHalf],
          [kneeY, kneeHalf],
          [hemY, hemHalf],
        ]
  ).filter((row, idx, arr) => idx === 0 || row[0] < arr[idx - 1][0] - 0.02) as [number, number][];
  if (stations[stations.length - 1][0] > hemY + 0.015) stations.push([hemY, hemHalf]);

  const W = (y: number): number => {
    if (y >= stations[0][0]) return stations[0][1];
    for (let k = 1; k < stations.length; k++) {
      if (y >= stations[k][0]) {
        const t = (y - stations[k][0]) / (stations[k - 1][0] - stations[k][0] || 1e-6);
        return stations[k][1] + t * (stations[k - 1][1] - stations[k][1]);
      }
    }
    return stations[stations.length - 1][1];
  };

  // Build single canonical half-panel boundary in (u >= -reach(y), y ∈ [hemY, waistY]):
  //   0..nHem-1:    hem      (0, hemY) -> (W(hemY), hemY)
  //   outseam:      (W(hemY), hemY) -> ... -> (W(waistY), waistY)
  //   waist:        (W(waistY), waistY) -> (0, waistY)
  //   rise:         (0, waistY) -> (-fork, forkY) [center seam: L-Front <-> R-Front, L-Back <-> R-Back]
  //   inseam:       (-fork, forkY) -> (.., hemY)  [leg inseam:  L-Front <-> L-Back,  R-Front <-> R-Back]
  const curve = Array.from({ length: 5 }, (_, k): Pt2 => {
    const a = ((k + 1) / 5) * (Math.PI / 2);
    return [-fork * (1 - Math.cos(a)), hipY - (hipY - forkY) * Math.sin(a)];
  });
  const inner = [0.25, 0.5, 0.75].map((f) => forkY + (kneeY - forkY) * f).filter((y) => y > hemY + 0.02);
  if (kneeY > hemY + 0.02) inner.push(kneeY);
  const rawSegs: { pts: Pt2[]; kind: 'hem' | 'outseam' | 'waist' | 'rise' | 'inseam' }[] = [
    { pts: [[-reach(hemY), hemY], [W(hemY), hemY]], kind: 'hem' },
    {
      pts: [
        [W(hemY), hemY],
        ...stations
          .slice()
          .reverse()
          .filter((s) => s[0] > hemY + 1e-4 && s[0] < waistY - 1e-4)
          .map((s) => [s[1], s[0]] as Pt2),
        [W(waistY), waistY],
      ],
      kind: 'outseam',
    },
    { pts: [[W(waistY), waistY], [0, waistY]], kind: 'waist' },
    { pts: [[0, waistY], [0, hipY], ...curve], kind: 'rise' },
    { pts: [[-fork, forkY], ...inner.map((y): Pt2 => [-reach(y), y]), [-reach(hemY), hemY]], kind: 'inseam' },
  ];

  const bPts: Pt2[] = [];
  const bKind: ('hem' | 'outseam' | 'waist' | 'rise' | 'inseam')[] = [];
  let crotchIdx = -1;
  let waistInnerIdx = -1;
  let hemInnerIdx = 0;

  for (const seg of rawSegs) {
    for (let p = 0; p < seg.pts.length - 1; p++) {
      const a = seg.pts[p], b = seg.pts[p + 1];
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      const steps = Math.max(1, Math.round(len / h));
      for (let s = 0; s < steps; s++) {
        const pt: Pt2 = [a[0] + ((b[0] - a[0]) * s) / steps, a[1] + ((b[1] - a[1]) * s) / steps];
        if (seg.kind === 'inseam' && p === 0 && s === 0) crotchIdx = bPts.length;
        if (seg.kind === 'rise' && p === 0 && s === 0) waistInnerIdx = bPts.length;
        bPts.push(pt);
        bKind.push(seg.kind);
      }
    }
  }
  const nb = bPts.length;

  // Vertex kinds along boundary:
  //  - crotchIdx: shared by ALL 4 panels (LF, LB, RF, RB)
  //  - outseam (excluding hem/waist corners? Including them!): LF==LB and RF==RB
  //  - inseam (excluding crotchIdx, including hemInnerIdx): LF==LB and RF==RB
  //  - rise (excluding crotchIdx, including waistInnerIdx): LF==RF and LB==RB
  //  - hem (strictly interior to hem): unique per panel
  //  - waist (strictly interior to waist): unique per panel
  const isOutseam = (i: number): boolean =>
    bKind[i] === 'outseam' || bKind[(i - 1 + nb) % nb] === 'outseam';
  const isInseam = (i: number): boolean =>
    i !== crotchIdx && (bKind[i] === 'inseam' || (i === hemInnerIdx));
  const isRise = (i: number): boolean =>
    i !== crotchIdx && (bKind[i] === 'rise' || i === waistInnerIdx);

  // Triangulate Front & Back canonical panels with equilateral Delaunay lattice
  const intF = lattice(bPts, h, 17);
  const intB = lattice(bPts, h, 29);
  const TF = meshPanel(bPts, intF, bPts);
  const TB = meshPanel(bPts, intB, bPts);
  const ensureCCW = (pts: Pt2[], tris: [number, number, number][]): [number, number, number][] =>
    tris.map(([a, b, c]) => {
      const cr = (pts[b][0] - pts[a][0]) * (pts[c][1] - pts[a][1]) - (pts[b][1] - pts[a][1]) * (pts[c][0] - pts[a][0]);
      return cr >= 0 ? [a, b, c] : [a, c, b];
    });
  const ptsF = bPts.concat(intF);
  const ptsB = bPts.concat(intB);
  const ccwF = ensureCCW(ptsF, TF);
  const ccwB = ensureCCW(ptsB, TB);

  // Build stitched 4-panel vertex table:
  // Panels: 0 = LF (leg +1, side +1), 1 = LB (leg +1, side -1), 2 = RF (leg -1, side +1), 3 = RB (leg -1, side -1)
  // Both legs share one set of flat coordinates, so a seam has the same length on either side of it.
  const uvArr: number[] = [];
  const pSideArr: number[] = []; // +1 front, -1 back, 0 front-back seam
  const pLegArr: number[] = [];  // +1 left, -1 right, 0 center rise/crotch
  const isWaistArr: number[] = [];

  const addVert = (u: number, y: number, side: number, leg: number, waistFlag: number): number => {
    const id = uvArr.length / 2;
    uvArr.push(u, y);
    pSideArr.push(side);
    pLegArr.push(leg);
    isWaistArr.push(waistFlag);
    return id;
  };

  // Map boundary vertex i for each panel [LF, LB, RF, RB]
  const bMap: [Int32Array, Int32Array, Int32Array, Int32Array] = [
    new Int32Array(nb),
    new Int32Array(nb),
    new Int32Array(nb),
    new Int32Array(nb),
  ];

  for (let i = 0; i < nb; i++) {
    const [u, y] = bPts[i];
    const wFlag = y >= waistY - 0.012 ? 1 : 0;
    if (i === crotchIdx) {
      const id = addVert(u, y, 0, 0, wFlag);
      bMap[0][i] = id; bMap[1][i] = id; bMap[2][i] = id; bMap[3][i] = id;
    } else if (isRise(i)) {
      // LF == RF (front center seam), LB == RB (back center seam)
      const idF = addVert(u, y, 1, 0, wFlag);
      const idB = addVert(u, y, -1, 0, wFlag);
      bMap[0][i] = idF; bMap[2][i] = idF;
      bMap[1][i] = idB; bMap[3][i] = idB;
    } else if (isOutseam(i) || isInseam(i)) {
      // LF == LB (left leg seam), RF == RB (right leg seam)
      const idL = addVert(u, y, 0, 1, wFlag);
      const idR = addVert(u, y, 0, -1, wFlag);
      bMap[0][i] = idL; bMap[1][i] = idL;
      bMap[2][i] = idR; bMap[3][i] = idR;
    } else {
      // Open waist or open hem interior vertex: unique per panel
      bMap[0][i] = addVert(u, y, 1, 1, wFlag);
      bMap[1][i] = addVert(u, y, -1, 1, wFlag);
      bMap[2][i] = addVert(u, y, 1, -1, wFlag);
      bMap[3][i] = addVert(u, y, -1, -1, wFlag);
    }
  }

  // Interior vertices for each of the 4 panels
  const intMap: [Int32Array, Int32Array, Int32Array, Int32Array] = [
    new Int32Array(intF.length),
    new Int32Array(intB.length),
    new Int32Array(intF.length),
    new Int32Array(intB.length),
  ];
  for (let i = 0; i < intF.length; i++) {
    intMap[0][i] = addVert(intF[i][0], intF[i][1], 1, 1, 0);
    intMap[2][i] = addVert(intF[i][0], intF[i][1], 1, -1, 0);
  }
  for (let i = 0; i < intB.length; i++) {
    intMap[1][i] = addVert(intB[i][0], intB[i][1], -1, 1, 0);
    intMap[3][i] = addVert(intB[i][0], intB[i][1], -1, -1, 0);
  }

  const nSim = uvArr.length / 2;
  const uvFlat = new Float64Array(uvArr);
  const simTris: number[] = [];
  const triPanel: number[] = [];

  const emitPanel = (panelIdx: number, tris: [number, number, number][], flip: boolean) => {
    const bm = bMap[panelIdx];
    const im = intMap[panelIdx];
    const mapV = (v: number) => (v < nb ? bm[v] : im[v - nb]);
    for (const [a, b, c] of tris) {
      const va = mapV(a), vb = mapV(b), vc = mapV(c);
      if (flip) simTris.push(va, vc, vb);
      else simTris.push(va, vb, vc);
      triPanel.push(panelIdx);
    }
  };
  // Outward winding: LF (leg+1, side+1) keep, LB (leg+1, side-1) flip, RF (leg-1, side+1) flip, RB (leg-1, side-1) keep
  emitPanel(0, ccwF, false);
  emitPanel(1, ccwB, true);
  emitPanel(2, ccwF, true);
  emitPanel(3, ccwB, false);

  const Tsim = new Uint32Array(simTris);

  // Build trunk section table (pelvis) & independent Left/Right leg section tables
  const trunkTab = buildSectionTable(field, crotchY - 0.03, waistY + 0.02, 0.010, W, 0.018, crotchY);
  const legTabL = legSectionTable(bodyP, regions, 7, hemY - 0.03, crotchY + 0.03, 0.010, 0.016, (y) => W(y) + reach(y));
  const legTabR = legSectionTable(bodyP, regions, 8, hemY - 0.03, crotchY + 0.03, 0.010, 0.016, (y) => W(y) + reach(y));

  const trunkRow = (y: number) =>
    trunkTab.rows[Math.max(0, Math.min(trunkTab.rows.length - 1, Math.round((y - trunkTab.yLo) / trunkTab.step)))];
  const legRow = (tab: typeof legTabL, y: number) =>
    tab.rows[Math.max(0, Math.min(tab.rows.length - 1, Math.round((y - tab.yLo) / tab.step)))];

  // Initial 3D placement: smooth blend across crotch transition band
  const P0 = new Float32Array(nSim * 3);
  const crotchCenterZ = trunkRow(crotchY).cz;
  const blendHalf = 0.024;

  for (let i = 0; i < nSim; i++) {
    const u = uvFlat[i * 2];
    const y = uvFlat[i * 2 + 1];
    const sd = pSideArr[i];
    const lg = pLegArr[i];
    const w = Math.max(1e-4, W(y));
    const frac = Math.max(0, Math.min(1, u / w)); // 0 = center line, 1 = outseam

    // Special exact placement for crotch cross-point
    if (lg === 0 && sd === 0) {
      P0[i * 3] = 0;
      P0[i * 3 + 1] = forkY;
      P0[i * 3 + 2] = crotchCenterZ;
      continue;
    }

    // Trunk coordinate (pelvis): left half maps frac [0..1] -> t [0.5..1.0], right half -> t [0.5..0.0]
    const rT = trunkRow(Math.max(crotchY, y));
    const tTrunk = lg >= 0 ? 0.5 + 0.5 * frac : 0.5 - 0.5 * frac;
    const arcT = sd >= 0 ? rT.a.front : rT.a.back;
    const cumT = sd >= 0 ? rT.a.fl : rT.a.bl;
    const pTrunk = [...alongArc(arcT, cumT, tTrunk)];
    if (u < 0 && y >= forkY - 1e-6) {
      // The fork runs back under the body, from the front or back of the hips to the middle.
      const under = Math.min(1, -u / fork);
      pTrunk[0] = lg * 0.7 * Math.max(0, u + reach(y));
      pTrunk[1] += (crotchCenterZ - pTrunk[1]) * under;
    }

    if (lg === 0 || y >= crotchY + blendHalf) {
      P0[i * 3] = pTrunk[0];
      P0[i * 3 + 1] = y;
      P0[i * 3 + 2] = pTrunk[1];
      continue;
    }

    // Leg coordinate: splitArcs runs from minX (t=0) to maxX (t=1).
    // For Left leg (x > 0), inner thigh is minX (t=0) and outer thigh is maxX (t=1) -> tLeg = frac.
    // For Right leg (x < 0), inner thigh is maxX (t=1) and outer thigh is minX (t=0) -> tLeg = 1 - frac.
    const rL = legRow(lg > 0 ? legTabL : legTabR, Math.min(crotchY, y));
    const across = clampRange((u + reach(y)) / Math.max(1e-4, w + reach(y)), 0, 1);
    const tLeg = lg > 0 ? across : 1 - across;
    const arcL = sd >= 0 ? rL.a.front : rL.a.back;
    const cumL = sd >= 0 ? rL.a.fl : rL.a.bl;
    const pLeg = alongArc(arcL, cumL, tLeg);

    if (y <= crotchY - blendHalf) {
      P0[i * 3] = pLeg[0];
      P0[i * 3 + 1] = y;
      P0[i * 3 + 2] = pLeg[1];
    } else {
      const a = (y - (crotchY - blendHalf)) / (2 * blendHalf);
      const s = a * a * (3 - 2 * a);
      P0[i * 3] = pLeg[0] + (pTrunk[0] - pLeg[0]) * s;
      P0[i * 3 + 1] = y;
      P0[i * 3 + 2] = pLeg[1] + (pTrunk[1] - pLeg[1]) * s;
    }
  }

  // Push any starting points cleanly outside body SDF before draping
  // Jeans show the body. Other trousers hang over a smooth form of it.
  const form = isJeans ? field : new BodyField(tailorsForm(bodyP, bodyTris, forkY, H), bodyTris, 0.018, 0.14);
  form.exactOut(P0, 0.012);

  const cloth = new Cloth(
    { P: P0, tris: Tsim },
    {
      bend: 0.55,
      gap: 0.006,
      friction: 0.48,
      damping: 0.14,
      iters: 4,
      selfRing: 1,
      selfTri: true,
    },
  );
  // Pin waistband ring so trousers stay cleanly anchored on the waist
  for (let i = 0; i < nSim; i++) {
    if (isWaistArr[i]) cloth.pin[i] = 1;
  }
  applyFlatRest(cloth, uvFlat, Tsim, nSim);
  cloth.setIsoBend(uvFlat, 0.017, 9.8);

  const s0 = new Float32Array(cloth.L.length);
  for (let e = 0; e < cloth.L.length; e++) {
    const a = cloth.E[e * 2], b = cloth.E[e * 2 + 1];
    const d0 = Math.hypot(P0[a * 3] - P0[b * 3], P0[a * 3 + 1] - P0[b * 3 + 1], P0[a * 3 + 2] - P0[b * 3 + 2]);
    s0[e] = Math.max(0.85, Math.min(1.4, d0 / (cloth.L[e] || 1e-6)));
  }

  const settleSecs = opts.settleSecs ?? 1.05;
  const frames = Math.round(settleSecs * 60);
  const substeps = 12;

  for (let f = 0; f < frames; f++) {
    const t = f / 60;
    const k = Math.min(1, t / 0.30);
    for (let e = 0; e < cloth.L.length; e++) cloth.size[e] = s0[e] + (1 - s0[e]) * k;
    for (let s = 0; s < substeps; s++) {
      cloth.step(1 / (60 * substeps), {
        gravity: [0, -9.8 * k, 0],
        sdf: form,
        floorY: 0.004,
        steps: 1,
        selfHit: t > 0.25 && s === substeps - 1,
      });
    }
  }

  const tipR = Math.max(0.036, h * 1.5);
  form.exactOut(cloth.x, 0.0075);
  for (let k = 0; k < 4 && form.tipsOut(cloth.x, 0.0085, tipR); k++) {
    form.exactOut(cloth.x, 0.0075);
  }
  const crossings = smoothCrumples(form, cloth.x, Tsim, 0.0075);
  if (form.tipsOut(cloth.x, 0.0085, tipR)) {
    form.exactOut(cloth.x, 0.0075);
  }

  // Pack 4 flat sewing panels [LF | LB | RF | RB] into [0, 1]^2. The fork is squeezed into the width the
  // rest of its row has, so the seams, the fly and any painted trousers stay where they were.
  let maxU = 0;
  for (let i = 0; i < nSim; i++) maxU = Math.max(maxU, uvFlat[i * 2]);
  const spanY = Math.max(1e-4, waistY - hemY);
  const pad = 0.012;
  const colW = (1 - 5 * pad) / 4;
  const scale = Math.min(colW / Math.max(1e-4, maxU), (1 - 2 * pad) / spanY);

  const vertMap = new Map<number, number>();
  const outP: number[] = [];
  const outU: number[] = [];
  const outSide: number[] = [];
  const outLeg: number[] = [];
  const outT = new Uint32Array(Tsim.length);

  for (let f = 0; f < Tsim.length / 3; f++) {
    const pIdx = triPanel[f]; // 0 LF, 1 LB, 2 RF, 3 RB
    const panelSide = pIdx === 0 || pIdx === 2 ? 1 : -1;
    const panelLeg = pIdx === 0 || pIdx === 1 ? 1 : -1;
    for (let k = 0; k < 3; k++) {
      const sv = Tsim[f * 3 + k];
      const key = pIdx * nSim + sv;
      let dv = vertMap.get(key);
      if (dv === undefined) {
        dv = outP.length / 3;
        vertMap.set(key, dv);
        outP.push(cloth.x[sv * 3], cloth.x[sv * 3 + 1], cloth.x[sv * 3 + 2]);
        const wide = W(uvFlat[sv * 2 + 1]), past = reach(uvFlat[sv * 2 + 1]);
        const uLocal = ((uvFlat[sv * 2] + past) * wide) / Math.max(1e-4, wide + past);
        const vLocal = uvFlat[sv * 2 + 1] - hemY;
        const uPack = pad + pIdx * (colW + pad) + uLocal * scale;
        const vPack = pad + vLocal * scale;
        outU.push(Math.max(0, Math.min(1, uPack)), Math.max(0, Math.min(1, vPack)));
        outSide.push(panelSide);
        // Isolate left/right leg skinning below crotch; pelvis blends smoothly
        outLeg.push(cloth.x[sv * 3 + 1] < crotchY + 0.025 ? panelLeg : 0);
      }
      outT[f * 3 + k] = dv;
    }
  }

  const P = new Float32Array(outP);
  const U = new Float32Array(outU);
  const normals = computeNormals(P, outT);
  const strain95 = flatStrain95(cloth.x, Tsim, uvFlat, nSim, null);
  const insideCount = field.insideCount(cloth.x, 0.001);

  let coverage: GarmentCoverageReport | undefined;
  if (opts.runCoverage !== false) {
    coverage = inspectGarmentCoverage({ P: bodyP, T: bodyTris }, { P, T: outT }, `garment.${opts.style}`);
  }

  return {
    name: `garment.${opts.style}`,
    kind: opts.style,
    positions: P,
    normals,
    uvs: U,
    indices: outT,
    panelSide: new Int8Array(outSide),
    legSide: new Int8Array(outLeg),
    weightMode: 'legSplit',
    uvScale: scale,
    beltBandY: [waistY - 0.020 * H, waistY + 0.020 * H],
    stats: {
      verts: P.length / 3,
      tris: outT.length / 3,
      drapeMs: Math.round(performance.now() - t0),
      strain95: Number(strain95.toFixed(4)),
      insideCount,
      selfCrossings: crossings,
      coverage,
    },
  };
}

// ── 2. 2D Flared A-Line RPG Skirt ────────────────────────────────────────────

export interface SkirtPatternOptions {
  fit?: number;
  fullness?: number;
  hemLength?: number;
  hemFlare?: number;
  /** When true, drapes a full ankle-length A-line skirt (1820–1865 dress / long RPG skirt) independent of `hemLength`. */
  long?: boolean;
  /** Optional style variant: standard `'skirt'`, `'long-skirt'`, warrior `'kilt'`, open-side `'loincloth'`, or open-front `'coat-tails'`. */
  variant?: 'skirt' | 'long-skirt' | 'kilt' | 'loincloth' | 'coat-tails';
  /** Optional explicit waist height (meters) so draped skirts/coat-tails can tuck smoothly inside a sculpted belt with zero sawtooth cutting. */
  waistY?: number;
  /** Optional front V-slit half-width at the hem (fraction of body height, default 0.068) for `'coat-tails'`. */
  frontSlitHem?: number;
  /** Optional front slit half-width at the waist (fraction of body height, default 0.012) for `'coat-tails'`. */
  frontSlitWaist?: number;
  edgeLength?: number;
  settleSecs?: number;
  field?: BodyField;
  runCoverage?: boolean;
}

export function drapePatternSkirt(
  morph: MorphEvaluation,
  bodyTris: Uint16Array | Uint32Array,
  opts: SkirtPatternOptions = {},
): DrapedGarmentResult {
  const t0 = performance.now();
  const bodyP = morph.skinPositions;
  const lm = morph.landmarks;
  const fit = Math.max(0, Math.min(1, opts.fit ?? 0.45));
  const fullness = Math.max(0, Math.min(1.5, opts.fullness ?? 0.5));
  const fullDelta = fullness - 0.5;
  const hemLength = Math.max(-0.22, Math.min(0.36, opts.hemLength ?? 0));
  const hemFlare = Math.max(-0.25, Math.min(0.65, opts.hemFlare ?? 0));
  const variant = opts.variant ?? (opts.long ? 'long-skirt' : 'skirt');
  const isLong = variant === 'long-skirt';
  const isKilt = variant === 'kilt';
  const isLoincloth = variant === 'loincloth';
  const isCoatTails = variant === 'coat-tails';
  const h = opts.edgeLength ?? (isLoincloth ? 0.020 : 0.026);

  const field = opts.field ?? new BodyField(bodyP, bodyTris, 0.018, 0.14);
  const L = detectBodyLandmarks(field, morph);
  const H = L.H;
  const regions = morph.topology.regions;

  const crotchY = L.crotchY;
  const bustY = (lm.breastL[1] + lm.breastR[1]) * 0.5;
  const waistY = opts.waistY !== undefined
    ? opts.waistY
    : Math.max(crotchY + 0.105 * H, Math.min(L.waistY, bustY - 0.068 * H));
  const hipY = crotchY + 0.055 * H;
  const kneeY = (lm.kneeL[1] + lm.kneeR[1]) * 0.5;
  const ankleY = (lm.ankleL[1] + lm.ankleR[1]) * 0.5;
  const baseHemY = isLong
    ? Math.max(L.ly + 0.068 * H, ankleY + 0.022 * H)
    : isCoatTails
      ? Math.max(L.ly + 0.125 * H, kneeY - 0.125 * H)
      : isKilt
        ? Math.max(L.ly + 0.18 * H, kneeY + 0.045 * H)
        : isLoincloth
          ? Math.max(kneeY + 0.03 * H, crotchY - 0.155 * H)
          : Math.max(L.ly + 0.13 * H, kneeY - 0.085 * H);
  const hemY = hemLength === 0
    ? baseHemY
    : Math.max(L.ly + 0.055 * H, Math.min(crotchY - 0.04 * H, baseHemY - hemLength));

  const trunkGirth = (y: number): number => {
    const h2 = regionHullAt(bodyP, regions, [0, 7, 8], y, 0.022);
    if (h2) return perim(h2);
    const sec = sectionAt(field, y, 0.009, 0.14);
    return sec ? perim(sec.hull) : 0.55 * H;
  };

  const baseWaistHalf = (trunkGirth(waistY) * (1.07 - 0.03 * fit)) / 4;
  // Keep hip ease tailored to the real pelvis (1.12 vs old 1.34) so fuller skirts drape down
  // smoothly from the hip curve instead of jutting out sideways into rigid pannier fins.
  const baseHipHalf = Math.max((trunkGirth(hipY) * (1.12 - 0.05 * fit)) / 4, baseWaistHalf * 1.06);
  // Long skirts (ankle-length wool/linen) use a balanced heavy A-line silhouette rather than a wide
  // rigid trapezoid; warrior kilts and tailored coat-tails hang sleeker over the thighs.
  const baseHemHalf = isLong
    ? Math.max(baseHipHalf * (1.42 - 0.10 * fit), baseWaistHalf * 1.44)
    : isCoatTails
      ? Math.max(baseHipHalf * (1.36 - 0.08 * fit), baseWaistHalf * 1.38)
      : isKilt
        ? Math.max(baseHipHalf * (1.20 - 0.06 * fit), baseWaistHalf * 1.18)
        : Math.max(baseHipHalf * (1.52 - 0.12 * fit), baseWaistHalf * 1.46);
  const skirtHipMul = Math.max(0.92, 1 + (isLong || isKilt || isCoatTails ? 0.08 : 0.12) * fullDelta);
  const skirtHemMul = Math.max(0.85, 1 + (isKilt ? 0.16 : (isLong || isCoatTails) ? 0.22 : 0.30) * fullDelta);
  const waistHalf = baseWaistHalf;
  const hipHalf = baseHipHalf * skirtHipMul * Math.max(0.90, 1 + 0.14 * hemFlare);
  const hemHalf = baseHemHalf * skirtHemMul * Math.max(0.75, 1 + hemFlare);

  let W: (y: number) => number;
  let outlinePts: Pt2[];
  let outlineSeam: boolean[];
  let outlineKinds: string[];

  if (isLoincloth) {
    // Classic fantasy loincloth: closed waist-hip wrap band stitched at both sides, stepping into
    // open-sided front & back tapered hanging apron panels between the thighs.
    const bandBotY = Math.max(hemY + 0.08 * H, crotchY + 0.018 * H);
    const bandMidY = 0.5 * (waistY + bandBotY);
    const bandMidHalf = 0.5 * (waistHalf + hipHalf);
    const apronTopHalf = hipHalf * Math.max(0.32, Math.min(0.56, 0.44 + 0.08 * fullDelta));
    const apronHemHalf = hipHalf * Math.max(0.20, Math.min(0.42, 0.27 + 0.08 * hemFlare));
    const apronMidY = 0.5 * (bandBotY + hemY);
    const apronMidHalf = 0.5 * (apronTopHalf + apronHemHalf);

    // Keep W(y) at full pelvic half-width below the band so placeTunic maps the narrow apron
    // cleanly along the center-front and center-back arcs (leaving outer hips & thighs bare!).
    W = (y: number): number => {
      if (y >= waistY) return waistHalf;
      if (y <= bandBotY) return hipHalf;
      const t = (waistY - y) / Math.max(1e-4, waistY - bandBotY);
      return waistHalf + (hipHalf - waistHalf) * t;
    };

    // Counter-clockwise outline starting at bottom-left of hanging apron:
    // apron bottom -> right apron edge -> right step-out -> right hip band (SEAM) ->
    // waist -> left hip band (SEAM) -> left step-in -> left apron edge
    outlinePts = [
      [-apronHemHalf, hemY],
      [0, hemY - 0.008 * H],
      [apronHemHalf, hemY],
      [apronMidHalf, apronMidY],
      [apronTopHalf, bandBotY - 0.006 * H],
      [hipHalf, bandBotY],
      [bandMidHalf, bandMidY],
      [waistHalf, waistY],
      [-waistHalf, waistY],
      [-bandMidHalf, bandMidY],
      [-hipHalf, bandBotY],
      [-apronTopHalf, bandBotY - 0.006 * H],
      [-apronMidHalf, apronMidY],
    ];
    outlineSeam = [
      false, false, // apron bottom hem (2)
      false, false, false, // right apron edge + step-out (3)
      true, true, // right waist-hip band side seam (2)
      false, // waist top (1)
      true, true, // left waist-hip band side seam (2)
      false, false, false, // left step-in + left apron edge (3)
    ];
    outlineKinds = [
      'hem', 'hem',
      'hem', 'hem', 'hem',
      'side', 'side',
      'waist',
      'side', 'side',
      'hem', 'hem', 'hem',
    ];
  } else {
    // Single C-infinity quadratic Bezier from waist (s=0) to hem (s=1) passing smoothly through
    // hipHalf without any slope discontinuity or hip corner kink (whether flared or narrowed).
    const hipFrac = Math.max(0.14, Math.min(0.42, (waistY - hipY) / Math.max(1e-4, waistY - hemY)));
    const rawCtrlHip =
      (hipHalf - (1 - hipFrac) * (1 - hipFrac) * waistHalf - hipFrac * hipFrac * hemHalf) /
      (2 * (1 - hipFrac) * hipFrac);
    const ctrlHip = Math.max(
      Math.min(waistHalf, hemHalf) * 0.98,
      Math.min(Math.max(waistHalf, hemHalf) * 1.02, rawCtrlHip),
    );
    const evalSideWidth = (s: number): number => {
      const om = 1 - s;
      return om * om * waistHalf + 2 * om * s * ctrlHip + s * s * hemHalf;
    };
    const nSideSteps = (isLong || isCoatTails) ? 6 : 4;
    const sides: [number, number][] = [];
    for (let i = 0; i <= nSideSteps; i++) {
      const s = i / nSideSteps;
      const y = waistY - s * (waistY - hemY);
      sides.push([y, evalSideWidth(s)]);
    }
    W = (y: number): number => {
      if (y >= sides[0][0]) return sides[0][1];
      for (let k = 1; k < sides.length; k++) {
        if (y >= sides[k][0]) {
          const t = (y - sides[k][0]) / (sides[k - 1][0] - sides[k][0] || 1e-6);
          return sides[k][1] + t * (sides[k - 1][1] - sides[k][1]);
        }
      }
      return sides[sides.length - 1][1];
    };

    // Gently curve the flat hem upward by ~1.8 cm toward the side seams (true A-line circular hem
    // drafting) so outer side corners hang level with the center instead of sticking out as bat-wings.
    const sideCornerLift = (isLong || isCoatTails) ? Math.min(0.026 * H, Math.max(0.008 * H, (hemHalf - hipHalf) * 0.18)) : 0.008 * H;
    const rightSideUp: Pt2[] = [];
    for (let i = sides.length - 1; i >= 0; i--) {
      const [sy, sw] = sides[i];
      rightSideUp.push([sw, i === sides.length - 1 ? sy + sideCornerLift : sy]);
    }
    const leftSideDown: Pt2[] = [];
    for (let i = 0; i < sides.length; i++) {
      const [sy, sw] = sides[i];
      leftSideDown.push([-sw, i === sides.length - 1 ? sy + sideCornerLift : sy]);
    }
    // Curved bottom hem from left outer corner -> center hem -> right outer corner
    outlinePts = [
      leftSideDown[leftSideDown.length - 1],
      [-hemHalf * 0.5, hemY + sideCornerLift * 0.25],
      [0, hemY],
      [hemHalf * 0.5, hemY + sideCornerLift * 0.25],
      ...rightSideUp,
      ...leftSideDown.slice(0, -1),
    ];
    outlineSeam = [
      false, false, false, false, // curved hem (4 segments)
      ...Array(rightSideUp.length - 1).fill(true), // right side seam
      false, // waist
      ...Array(leftSideDown.length - 1).fill(true), // left side seam
    ];
    outlineKinds = [
      'hem', 'hem', 'hem', 'hem',
      ...Array(rightSideUp.length - 1).fill('side'),
      'waist',
      ...Array(leftSideDown.length - 1).fill('side'),
    ];
  }
  let mesh: PatternMesh2D;
  if (isCoatTails) {
    const nSideSteps = 6;
    const gapWaist = Math.max(0.004 * H, (opts.frontSlitWaist ?? 0.012) * H);
    const gapHem = Math.max(gapWaist + 0.015 * H, (opts.frontSlitHem ?? 0.068) * H);
    const gapAt = (y: number): number => {
      const s = Math.max(0, Math.min(1, (waistY - y) / Math.max(1e-4, waistY - hemY)));
      const g = gapWaist + (gapHem - gapWaist) * Math.pow(s, 1.15);
      return Math.min(g, W(y) * 0.65);
    };
    const sideCornerLift = Math.min(0.026 * H, Math.max(0.008 * H, (hemHalf - hipHalf) * 0.18));
    const rightPts: Pt2[] = [];
    const leftPts: Pt2[] = [];
    const slitRDown: Pt2[] = [];
    const slitLUp: Pt2[] = [];
    for (let i = 0; i <= nSideSteps; i++) {
      const s = i / nSideSteps;
      const y = waistY - s * (waistY - hemY);
      const sw = W(y);
      const gy = gapAt(y);
      const sy = i === nSideSteps ? y + sideCornerLift : y;
      leftPts.push([-sw, sy]);
      rightPts.unshift([sw, sy]);
      slitRDown.push([gy, y]);
      slitLUp.unshift([-gy, y]);
    }
    const backOutline: PatternOutline = { outline: outlinePts, seam: outlineSeam, kinds: outlineKinds, W };
    // frontR (u > 0, CCW): hem slit -> hem outer -> right side seam UP -> waist -> slit edge DOWN
    const frontR: PatternOutline = {
      outline: [
        [slitRDown[slitRDown.length - 1][0], hemY],
        ...rightPts,
        ...slitRDown.slice(0, -1),
      ],
      seam: [
        false, // hem
        ...Array(rightPts.length - 1).fill(true), // right side seam UP
        false, // waist
        ...Array(slitRDown.length - 1).fill(false), // front slit DOWN
      ],
      kinds: [
        'hem',
        ...Array(rightPts.length - 1).fill('side'),
        'waist',
        ...Array(slitRDown.length - 1).fill('front'),
      ],
      W,
    };
    // frontL (u < 0, CCW): hem outer -> hem slit -> slit edge UP -> waist -> left side seam DOWN
    const frontL: PatternOutline = {
      outline: [
        leftPts[leftPts.length - 1],
        ...slitLUp,
        ...leftPts.slice(0, -1),
      ],
      seam: [
        false, // hem
        ...Array(slitLUp.length - 1).fill(false), // front slit UP
        false, // waist
        ...Array(leftPts.length - 1).fill(true), // left side seam DOWN
      ],
      kinds: [
        'hem',
        ...Array(slitLUp.length - 1).fill('front'),
        'waist',
        ...Array(leftPts.length - 1).fill('side'),
      ],
      W,
    };
    mesh = buildOpenFrontMesh(frontR, frontL, backOutline, h);
  } else {
    mesh = buildTunicMesh({ outline: outlinePts, seam: outlineSeam, kinds: outlineKinds, W }, h);
  }

  const tab = buildSectionTable(field, hemY - 0.04, waistY + 0.02, 0.011, W, 0.024, crotchY, 'radial');

  // Measure center-front vs center-back vertical surface arc length from waistY down to hemY
  // so prominent glutes and flared A-line skirts keep the hem horizontal all around without
  // lifting the center front when hemFlare increases.
  let frontArcLen = 0, backArcLen = 0;
  for (let r = 1; r < tab.rows.length; r++) {
    const prev = tab.rows[r - 1], curr = tab.rows[r];
    if (curr.y < hemY || prev.y > waistY) continue;
    const dy = curr.y - prev.y;
    const f0 = alongArc(prev.a.front, prev.a.fl, 0.5), f1 = alongArc(curr.a.front, curr.a.fl, 0.5);
    const b0 = alongArc(prev.a.back, prev.a.bl, 0.5), b1 = alongArc(curr.a.back, curr.a.bl, 0.5);
    frontArcLen += Math.hypot(dy, f1[1] - f0[1]);
    backArcLen += Math.hypot(dy, b1[1] - b0[1]);
  }
  const skirtLen = Math.max(1e-4, waistY - hemY);
  const coneExtra = Math.max(0, Math.min(0.018 * H, (Math.min(frontArcLen, backArcLen) - skirtLen) * (isLong ? 0.25 : 0.45)));
  const gluteExtra = Math.max(0, Math.min(0.068 * H, (backArcLen - frontArcLen) * 1.05));
  const frontExtra = coneExtra;
  const backExtra = Math.min(0.068 * H, coneExtra + gluteExtra);

  // Build flat rest UV with tailored center-front/back hem leveling (blended smoothly to 0 at side seams)
  const restUv = new Float64Array(mesh.uv);
  if (frontExtra > 0.002 || backExtra > 0.002) {
    for (let i = 0; i < mesh.n; i++) {
      const sd = mesh.side[i];
      const extra = sd === 1 ? frontExtra : sd === -1 ? backExtra : 0;
      if (extra <= 0.002) continue;
      const u = mesh.uv[i * 2], y = mesh.uv[i * 2 + 1];
      const hw = Math.max(1e-4, W(y));
      const centerW = Math.max(0, 1 - Math.abs(u) / hw);
      const dropFrac = Math.max(0, Math.min(1, (waistY - y) / skirtLen));
      restUv[i * 2 + 1] = y - extra * Math.pow(centerW, 0.85) * dropFrac;
    }
  }

  const P0 = placeTunic(mesh, { outline: outlinePts, seam: outlineSeam, kinds: outlineKinds, W }, tab, {
    top: [[waistHalf, waistY]],
    yRef: waistY + 0.01,
    lift: 0,
    field,
    clear: 0.016,
    ridgeZ: L.trunkMidChest[1],
    sleeve: null,
  });

  const cloth = new Cloth(
    { P: P0, tris: mesh.T },
    {
      bend: isLong ? 0.22 : 0.42,
      gap: 0.007,
      friction: 0.34,
      damping: 0.14,
      iters: 4,
      selfRing: 1,
      selfTri: true,
    },
  );
  for (let i = 0; i < mesh.n; i++) {
    if (mesh.uv[i * 2 + 1] >= waistY - 0.012) cloth.pin[i] = 1;
  }
  applyFlatRest(cloth, restUv, mesh.T, mesh.n);
  cloth.setIsoBend(restUv, isLong ? 0.006 : 0.012, 9.8);

  const s0 = new Float32Array(cloth.L.length);
  for (let e = 0; e < cloth.L.length; e++) {
    const a = cloth.E[e * 2], b = cloth.E[e * 2 + 1];
    const d0 = Math.hypot(P0[a * 3] - P0[b * 3], P0[a * 3 + 1] - P0[b * 3 + 1], P0[a * 3 + 2] - P0[b * 3 + 2]);
    s0[e] = Math.max(0.85, Math.min(1.4, d0 / (cloth.L[e] || 1e-6)));
  }

  const legs = buildLegColumn(field, hemY - 0.06, crotchY, 0.012, crotchY);
  const settleSecs = opts.settleSecs ?? (isLong ? 1.45 : 1.25);
  const frames = Math.round(settleSecs * 60);
  const substeps = 12;

  for (let f = 0; f < frames; f++) {
    const t = f / 60;
    const k = Math.min(1, t / 0.30);
    for (let e = 0; e < cloth.L.length; e++) cloth.size[e] = s0[e] + (1 - s0[e]) * k;
    for (let s = 0; s < substeps; s++) {
      cloth.step(1 / (60 * substeps), {
        gravity: [0, -9.8 * k, 0],
        sdf: field,
        floorY: 0.006,
        steps: 1,
        selfHit: t > 0.25 && s === substeps - 1,
      });
      keepOffLegs(cloth, legs, 0.009);
    }
  }

  const tipR = Math.max(0.038, h * 1.55);
  field.exactOut(cloth.x, 0.009);
  for (let k = 0; k < 5 && field.tipsOut(cloth.x, 0.010, tipR); k++) {
    field.exactOut(cloth.x, 0.009);
  }
  const crossings = smoothCrumples(field, cloth.x, mesh.T, 0.009);
  if (field.tipsOut(cloth.x, 0.010, tipR)) {
    field.exactOut(cloth.x, 0.009);
  }

  const packed = packTwoPanelsV2(cloth.x, mesh.T, restUv, mesh.side);
  const normals = computeNormals(packed.P, packed.T);
  const strain95 = flatStrain95(cloth.x, mesh.T, restUv, mesh.n, null);
  const insideCount = field.insideCount(cloth.x, 0.001);

  const outKind = isLoincloth ? 'loincloth' : isKilt ? 'kilt' : 'skirt';
  const outName = `garment.${outKind}`;

  let coverage: GarmentCoverageReport | undefined;
  if (opts.runCoverage !== false) {
    coverage = inspectGarmentCoverage({ P: bodyP, T: bodyTris }, { P: packed.P, T: packed.T }, outName);
  }

  return {
    name: outName,
    kind: outKind,
    positions: packed.P,
    normals,
    uvs: packed.U,
    uvsV1: packed.Uv1,
    indices: packed.T,
    panelSide: packed.panelSide,
    uvScale: packed.scale,
    beltBandY: [waistY - 0.020 * H, waistY + 0.020 * H],
    stats: {
      verts: packed.P.length / 3,
      tris: packed.T.length / 3,
      drapeMs: Math.round(performance.now() - t0),
      strain95: Number(strain95.toFixed(4)),
      insideCount,
      selfCrossings: crossings,
      coverage,
    },
  };
}

// ── 3. 2D Open-Sided Heraldic Tabard / Surcoat ───────────────────────────────

export interface TabardPatternOptions {
  fit?: number;
  hemLength?: number;
  neckDepth?: number;
  hemFlare?: number;
  belted?: boolean;
  edgeLength?: number;
  settleSecs?: number;
  field?: BodyField;
  underLayer?: { positions: Float32Array; thickness?: number };
  runCoverage?: boolean;
}

export function drapePatternTabard(
  morph: MorphEvaluation,
  bodyTris: Uint16Array | Uint32Array,
  opts: TabardPatternOptions = {},
): DrapedGarmentResult {
  const t0 = performance.now();
  const bodyP = morph.skinPositions;
  const lm = morph.landmarks;
  const fit = Math.max(0, Math.min(1, opts.fit ?? 0.45));
  const hemLength = Math.max(-0.22, Math.min(0.28, opts.hemLength ?? 0));
  const neckDepthDelta = Math.max(-0.035, Math.min(0.11, opts.neckDepth ?? 0));
  const hemFlare = Math.max(-0.25, Math.min(0.65, opts.hemFlare ?? 0));
  const belted = opts.belted ?? true;
  const h = opts.edgeLength ?? 0.026;

  const field = opts.field ?? new BodyField(bodyP, bodyTris, 0.018, 0.14);
  if (opts.underLayer && opts.underLayer.positions.length > 0) {
    field.addLayer(opts.underLayer.positions, opts.underLayer.thickness ?? 0.008, 0.055);
    field.smoothLayers(1);
  }

  const L = detectBodyLandmarks(field, morph);
  const H = L.H;
  const regions = morph.topology.regions;

  const crotchY = L.crotchY;
  const torsoBounds = measureTorsoBounds(bodyP, regions);
  const neckBaseY = Math.min(torsoBounds ? torsoBounds.maxY : L.neckY, lm.neck[1] - 0.014 * H);
  const shoulderY = (lm.shoulderL[1] + lm.shoulderR[1]) * 0.5;
  const armpitY = Math.max(crotchY + 0.24 * H, Math.min(L.armpitY, shoulderY - 0.055 * H));
  const waistY = Math.max(crotchY + 0.11 * H, Math.min(armpitY - 0.09 * H, L.waistY));
  const bustY = (lm.breastL[1] + lm.breastR[1]) * 0.5;
  const kneeY = (lm.kneeL[1] + lm.kneeR[1]) * 0.5;
  const baseHemY = Math.max(kneeY + 0.015 * H, crotchY - 0.17 * H);
  const hemY = hemLength === 0
    ? baseHemY
    : Math.max(L.ly + 0.08 * H, Math.min(waistY - 0.08 * H, baseHemY - hemLength));

  const neckOpenX = Math.max(0.058 * H, L.neckHalf + 0.028 * H);
  const shHalfX = Math.max(Math.abs(lm.shoulderL[0]), Math.abs(lm.shoulderR[0]), L.trunkHalfArmpit * 1.05);
  const shoulderEndX = Math.max(neckOpenX + 0.055 * H, Math.min(shHalfX * 0.86, L.trunkHalfArmpit * 0.96));

  const shoulderTopAt = (absX: number): number => {
    let topY = -Infinity;
    for (let v = 0; v < bodyP.length / 3; v++) {
      if (regions[v] !== 0 && regions[v] !== 3 && regions[v] !== 4) continue;
      const x = Math.abs(bodyP[v * 3]), y = bodyP[v * 3 + 1];
      if (Math.abs(x - absX) < 0.018 && y < neckBaseY + 0.015 * H && y > armpitY - 0.01 * H) {
        if (y > topY) topY = y;
      }
    }
    return Number.isFinite(topY) ? topY : shoulderY + 0.022 * H;
  };

  // Extra vertical allowance so tabard sits cleanly above under-shirt / tunic shoulders
  const shoulderAllowance = 0.022 * H;
  const shoulderInnerY = Math.min(neckBaseY + 0.014 * H, shoulderTopAt(neckOpenX) + shoulderAllowance);
  const shoulderOuterY = Math.min(shoulderInnerY, shoulderTopAt(shoulderEndX) + shoulderAllowance);

  const panelHalfChest = Math.max(shoulderEndX * 0.96, L.trunkHalfArmpit * (0.94 - 0.05 * fit));
  const panelHalfWaist = panelHalfChest * 0.92;
  const panelHalfHem = panelHalfChest * 1.08 * Math.max(0.75, 1 + hemFlare);
  const armholeY = Math.max(waistY + 0.06 * H, armpitY - 0.03 * H);

  const topPts: Pt2[] = [
    [neckOpenX, shoulderInnerY],
    [neckOpenX + (shoulderEndX - neckOpenX) * 0.5, shoulderInnerY * 0.55 + shoulderOuterY * 0.45],
    [shoulderEndX, shoulderOuterY],
  ];

  const tabardNeckDepth = neckDepthDelta === 0
    ? 0.072 * H
    : Math.max(0.032 * H, Math.min(Math.max(0.08 * H, (shoulderInnerY - waistY) * 0.80), 0.072 * H + 2 * neckDepthDelta));

  const spec: TunicSpec = {
    top: topPts,
    sides: [
      [armholeY, panelHalfChest],
      [waistY, panelHalfWaist],
      [hemY, panelHalfHem],
    ],
    hemY,
    armholeY,
    neckDepth: tabardNeckDepth,
    openSides: true,
  };

  const outline = buildTunicOutline(spec);
  const mesh = buildTunicMesh(outline, h);

  // Direct isometric flat-panel placement for open-sided tabard:
  // Keeps exact 2D panel width X = x (zero horizontal wrap tension) and clears
  // BOTH front chest/thighs (+Z) and back shoulders/glutes (-Z) on the composite SDF.
  const ridgeZ = L.trunkMidChest[1];
  const sBuf = [0, 0, 0, 0];
  const fBuf = [0, 0, 0, 0];
  const compDist = (px: number, py: number, pz: number): number => {
    if (!field.sample(px, py, pz, sBuf)) return Infinity;
    field.sample(px, py, pz, fBuf, field.F);
    return sBuf[0] - fBuf[0];
  };
  // Scan composite SDF (D - F) across the tabard's (x, y) footprint to find front & back envelope per y-row
  const nRows = 48;
  const zFrontRow = new Float32Array(nRows);
  const zBackRow = new Float32Array(nRows);
  const ySpan = Math.max(1e-4, shoulderInnerY - hemY);
  const zMinScan = Math.max(field.lo[2] + 0.004, ridgeZ - 0.42);
  const zMaxScan = Math.min(field.lo[2] + (field.nz - 1) * field.cs - 0.004, ridgeZ + 0.42);
  for (let r = 0; r < nRows; r++) {
    const y = hemY + (r / (nRows - 1)) * ySpan;
    const hw = outline.W(Math.min(y, armholeY));
    let zf = ridgeZ + 0.05;
    let zb = ridgeZ - 0.05;
    for (let sx = -4; sx <= 4; sx++) {
      const x = (sx / 4) * hw;
      for (let z = zMaxScan; z >= ridgeZ - 0.05; z -= 0.008) {
        if (compDist(x, y, z) <= 0.014) {
          if (z > zf) zf = z;
          break;
        }
      }
      for (let z = zMinScan; z <= ridgeZ + 0.05; z += 0.008) {
        if (compDist(x, y, z) <= 0.014) {
          if (z < zb) zb = z;
          break;
        }
      }
    }
    zFrontRow[r] = zf;
    zBackRow[r] = zb;
  }
  // Keep hanging front/back panels non-reentrant below chest/glutes/tunic-hem peaks so initial
  // placement never tucks sharply underneath an under-tunic hem overhang.
  for (let r = nRows - 2; r >= 0; r--) {
    zFrontRow[r] = Math.max(zFrontRow[r], zFrontRow[r + 1] - 0.002);
    zBackRow[r] = Math.min(zBackRow[r], zBackRow[r + 1] + 0.002);
  }
  const topYAt = (absX: number): number => {
    if (absX <= topPts[0][0]) return topPts[0][1];
    for (let k = 1; k < topPts.length; k++) {
      if (absX <= topPts[k][0]) {
        const t = (absX - topPts[k - 1][0]) / (topPts[k][0] - topPts[k - 1][0] || 1e-6);
        return topPts[k - 1][1] + t * (topPts[k][1] - topPts[k - 1][1]);
      }
    }
    return topPts[topPts.length - 1][1];
  };

  const P0 = new Float32Array(mesh.n * 3);
  const shoulderBlendH = 0.08 * H;
  for (let i = 0; i < mesh.n; i++) {
    const x = mesh.uv[i * 2];
    const y = mesh.uv[i * 2 + 1];
    const sd = mesh.side[i];
    const ri = Math.max(0, Math.min(nRows - 1, Math.round(((y - hemY) / ySpan) * (nRows - 1))));
    const ty = topYAt(Math.abs(x));
    const drop = Math.max(0, ty - y);
    const s = Math.min(1, drop / shoulderBlendH);
    const sm = s * s * (3 - 2 * s);
    let Z = ridgeZ;
    let Y = y;
    if (sd > 0) {
      Z = ridgeZ + (zFrontRow[ri] + 0.016 - ridgeZ) * sm;
    } else if (sd < 0) {
      Z = ridgeZ + (zBackRow[ri] - 0.016 - ridgeZ) * sm;
    } else {
      Y = y + 0.010 * H;
    }
    // Guarantee initial clearance outside composite SDF (D - F)
    if (sd !== 0) {
      for (let k = 0; k < 40 && compDist(x, Y, Z) < 0.012; k++) {
        Z += sd * 0.005;
      }
    }
    P0[i * 3] = x;
    P0[i * 3 + 1] = Y;
    P0[i * 3 + 2] = Z;
  }

  // Measure center-front vs center-back vertical surface arc length in P0 so the back panel's
  // longer path over shoulder blades + under-tunic/glutes doesn't pull the back hem 12+ cm higher
  // than the front hem (keeps exported canonical `mesh.uv` 100% invariant).
  let frontArcLen = 0, backArcLen = 0;
  for (let r = 1; r < nRows; r++) {
    const dy = ySpan / (nRows - 1);
    frontArcLen += Math.hypot(dy, zFrontRow[r] - zFrontRow[r - 1]);
    backArcLen += Math.hypot(dy, zBackRow[r] - zBackRow[r - 1]);
  }
  // Include shoulder-crest horizontal excursion from ridgeZ to front vs back row at top
  const frontTopZ = Math.abs(zFrontRow[nRows - 1] + 0.016 - ridgeZ);
  const backTopZ = Math.abs(zBackRow[nRows - 1] - 0.016 - ridgeZ);
  const backArcExtra = Math.max(0, Math.min(0.065 * H, (backArcLen + backTopZ) - (frontArcLen + frontTopZ)));
  const restUv = new Float64Array(mesh.uv);
  if (backArcExtra > 0.005) {
    for (let i = 0; i < mesh.n; i++) {
      if (mesh.side[i] >= 0) continue;
      const py = mesh.uv[i * 2 + 1];
      const dropFrac = Math.max(0, Math.min(1, (shoulderInnerY - py) / ySpan));
      restUv[i * 2 + 1] = py - backArcExtra * dropFrac;
    }
  }

  const cloth = new Cloth(
    { P: P0, tris: mesh.T },
    {
      bend: 0.55,
      gap: 0.007,
      friction: 0.45,
      damping: 0.16,
      iters: 4,
      selfRing: 1,
      selfTri: true,
    },
  );
  // Pin the shoulder seam vertices lightly? Actually letting them settle naturally with high friction works great,
  // just anchor the very top neckline-shoulder ridge vertices so open-sided panels never slide asymmetrically!
  for (let i = 0; i < mesh.n; i++) {
    if (mesh.side[i] === 0 && mesh.kind[i] === 'shoulder') cloth.pin[i] = 1;
  }
  applyFlatRest(cloth, restUv, mesh.T, mesh.n);
  cloth.setIsoBend(restUv, 0.020, 9.8);

  const beltCenterY = Math.max(crotchY + 0.08 * H, Math.min(waistY, bustY - 0.068 * H));
  const beltBandY: [number, number] | null = belted ? [beltCenterY - 0.020 * H, beltCenterY + 0.020 * H] : null;
  // Build a composite-SDF belt ring (union of bare body + under-layer F contour strictly within
  // the tabard's torso width so sleeves/arms are never included) so waist cinching seats the
  // tabard cleanly OUTSIDE any under-tunic/shirt instead of pulling it into the tunic's collision
  // zone (which previously fought collideField's upward lumbar/glute gradient and reeled the
  // entire lower back panel up onto a horizontal shelf at the waist).
  const buildTabardBeltRing = (y0: number, y1: number): BeltRing => {
    const baseRing = buildBeltRing(field, y0, y1);
    const rows: (Pt2[] | null)[] = [];
    const xMax = Math.min(panelHalfWaist * 1.05, L.trunkHalfArmpit * 0.92);
    for (let r = 0; r < baseRing.rows.length; r++) {
      const y = baseRing.y0 + r * 0.006;
      const pts: Pt2[] = baseRing.rows[r] ? baseRing.rows[r]!.slice() : [];
      for (let x = -xMax; x <= xMax + 1e-6; x += 0.012) {
        for (let z = zMaxScan; z >= ridgeZ - 0.05; z -= 0.008) {
          if (compDist(x, y, z) <= 0.006) {
            pts.push([x, z]);
            break;
          }
        }
        for (let z = zMinScan; z <= ridgeZ + 0.05; z += 0.008) {
          if (compDist(x, y, z) <= 0.006) {
            pts.push([x, z]);
            break;
          }
        }
      }
      rows.push(pts.length >= 3 ? hull2(pts) : baseRing.rows[r]);
    }
    return { y0: baseRing.y0, band: [y0, y1], rows, cachedBy: -1, cached: [] };
  };
  // Snapshot belt-eligible vertices ONCE right before cinching begins (after initial shoulder
  // drape settles) so both front and back waist rows are captured accurately without ever
  // letting lower-skirt or hem vertices ratchet into the belt band.
  let beltEligible: Uint8Array | null = null;
  const captureBeltEligible = (b: BeltRing): Uint8Array => {
    const mask = new Uint8Array(mesh.n);
    const padY = 0.018 * H;
    for (let i = 0; i < mesh.n; i++) {
      if (mesh.side[i] === 0) continue;
      const py = cloth.x[i * 3 + 1];
      if (py >= b.band[0] - padY && py <= b.band[1] + padY) mask[i] = 1;
    }
    return mask;
  };
  const updateTabardBeltBand = (b: BeltRing): Uint8Array => {
    const band = updateBeltBand(cloth, b.band[0], b.band[1], beltEligible);
    // Keep vertical edges un-slacked so an open-sided tabard panel can gather horizontally under
    // the belt without telescoping/folding vertically into a shelf.
    if (cloth.slack) {
      for (let e = 0; e < cloth.L.length; e++) {
        if (!cloth.slack[e]) continue;
        const a = cloth.E[e * 2], c = cloth.E[e * 2 + 1];
        const du = Math.abs(mesh.uv[a * 2] - mesh.uv[c * 2]);
        const dv = Math.abs(mesh.uv[a * 2 + 1] - mesh.uv[c * 2 + 1]);
        if (dv >= du * 0.75) cloth.slack[e] = 0;
      }
    }
    return band;
  };
  const belt = beltBandY ? buildTabardBeltRing(beltBandY[0], beltBandY[1]) : null;
  let inBand: Uint8Array | null = null;
  const legs = buildLegColumn(field, hemY - 0.06, belt ? belt.band[0] : crotchY, 0.012, crotchY);

  const settleSecs = opts.settleSecs ?? 1.0;
  const frames = Math.round(settleSecs * 60);
  const substeps = 12;

  for (let f = 0; f < frames; f++) {
    const t = f / 60;
    const k = Math.min(1, t / 0.25);
    if (belt && t > 0.20) {
      if (!beltEligible) {
        beltEligible = captureBeltEligible(belt);
        inBand = updateTabardBeltBand(belt);
      } else if (f % 6 === 0) {
        inBand = updateTabardBeltBand(belt);
      }
    }
    // Since `belt` already encloses the composite under-layer (D - F), cinch smoothly down to
    // a clean outer clearance outside the under-tunic/shirt waist.
    const beltClear = Math.max(0.008, 0.048 * (1 - Math.max(0, t - 0.20) / 0.50));
    for (let s = 0; s < substeps; s++) {
      if (belt && inBand && t > 0.20) {
        cinchBeltRing(cloth, belt, beltClear, 0.008, beltEligible);
        for (let i = 0; i < cloth.n; i++) {
          if (inBand[i]) {
            cloth.v[i * 3] *= 0.72;
            cloth.v[i * 3 + 1] *= 0.90;
            cloth.v[i * 3 + 2] *= 0.72;
          }
        }
      }
      cloth.step(1 / (60 * substeps), {
        gravity: [0, -9.8 * k, 0],
        sdf: field,
        floorY: 0.008,
        steps: 1,
        selfHit: t > 0.25 && s === substeps - 1,
      });
      keepOffLegs(cloth, legs, 0.014);
    }
  }

  // Push outside BOTH composite SDF (shirt + trousers under-layers) AND bare body
  const tipR = Math.max(0.040, h * 1.55);
  field.pushOut(cloth.x, 0.011);
  field.exactOut(cloth.x, 0.011);
  for (let k = 0; k < 4 && field.tipsOut(cloth.x, 0.011, tipR); k++) {
    field.pushOut(cloth.x, 0.011);
    field.exactOut(cloth.x, 0.011);
  }
  const crossings = smoothCrumples(field, cloth.x, mesh.T, 0.011);
  field.pushOut(cloth.x, 0.011);

  const packed = packTwoPanelsV2(cloth.x, mesh.T, mesh.uv, mesh.side);
  const normals = computeNormals(packed.P, packed.T);
  const strain95 = flatStrain95(cloth.x, mesh.T, mesh.uv, mesh.n, inBand);
  const insideCount = field.insideCount(cloth.x, 0.001);

  let coverage: GarmentCoverageReport | undefined;
  if (opts.runCoverage !== false) {
    coverage = inspectGarmentCoverage({ P: bodyP, T: bodyTris }, { P: packed.P, T: packed.T }, 'garment.tabard');
  }

  return {
    name: 'garment.tabard',
    kind: 'tabard',
    positions: packed.P,
    normals,
    uvs: packed.U,
    uvsV1: packed.Uv1,
    indices: packed.T,
    panelSide: packed.panelSide,
    weightMode: 'torso',
    uvScale: packed.scale,
    beltBandY,
    stats: {
      verts: packed.P.length / 3,
      tris: packed.T.length / 3,
      drapeMs: Math.round(performance.now() - t0),
      strain95: Number(strain95.toFixed(4)),
      insideCount,
      selfCrossings: crossings,
      coverage,
    },
  };
}

// ── Track 1 Garment: Shoulder-Draping Poncho / Serape / Winter Shawl ─────────

export interface PonchoPatternOptions {
  /** Overall garment ease (-0.25 .. +0.35): widens shoulder/arm overhang and lower hem fullness. */
  fullness?: number;
  /** Hem length offset in metres (-0.22 = waist-length winter shawl, 0 = mid-thigh poncho, +0.22 = long rain cape). */
  hemLength?: number;
  /** Neckline style (`crew`, `v-neck`, `scoop`, `high`, `folded`). */
  neckline?: PatternNecklineStyle;
  /** Neckline depth delta in metres. */
  neckDepth?: number;
  /** Hem flare delta (-0.20 .. +0.45). */
  hemFlare?: number;
  /** Target triangle edge length in metres (default 0.025). */
  edgeLength?: number;
  /** Drape settle time in seconds (default 1.0). */
  settleSecs?: number;
  /** Shared BodyField (already stacked with inner shirt/trousers/belt). */
  field?: BodyField;
  /** Optional under-layer garment to stack onto the BodyField when no shared field is supplied. */
  underLayer?: { positions: Float32Array; thickness?: number };
  /** Run coverage inspection (default true). */
  runCoverage?: boolean;
}

/**
 * 2D sewing-pattern shoulder-draping poncho / serape / winter shawl (`outfit.cloak: 'poncho'`).
 *
 * Built as a continuous front/back blanket joined seamlessly across BOTH shoulders and upper arms
 * (`~90–110 cm` flat width) with an open central neckline (`crew`/`v-neck`/`scoop`/`high`/`folded`)
 * and open outer sides that curve smoothly from mid-bicep/elbow down to a sweeping front/back hem
 * so forearms & hands emerge cleanly in A-pose and walk cycles with zero clipping.
 *
 * Uses `packTwoPanelsV2` (front on left half, back on right half, exact 1.00× aspect ratio) so
 * woven serape stripes and plaid wool shawl textures stay straight and distortion-free, and skins
 * smoothly across torso + upper arms (`weightMode: 'upperBody'`, regions `[0, 3, 4]`).
 */
export function drapePatternPoncho(
  morph: MorphEvaluation,
  bodyTris: Uint16Array | Uint32Array,
  opts: PonchoPatternOptions = {},
): DrapedGarmentResult {
  const t0 = performance.now();
  const bodyP = morph.skinPositions;
  const lm = morph.landmarks;
  const fullness = opts.fullness ?? 0.5;
  const fullnessDelta = fullness - 0.5;
  const hemLength = opts.hemLength ?? 0;
  const neckline: PatternNecklineStyle = opts.neckline ?? 'v-neck';
  const neckDepthDelta = opts.neckDepth ?? 0;
  const hemFlare = opts.hemFlare ?? 0;
  const h = opts.edgeLength ?? 0.025;

  const field = opts.field ?? new BodyField(bodyP, bodyTris, 0.018, 0.14);
  if (opts.underLayer && opts.underLayer.positions.length > 0) {
    field.addLayer(opts.underLayer.positions, opts.underLayer.thickness ?? 0.008, 0.055);
    field.smoothLayers(1);
  }

  const L = detectBodyLandmarks(field, morph);
  const H = L.H;
  const regions = morph.topology.regions;

  const crotchY = L.crotchY;
  const torsoBounds = measureTorsoBounds(bodyP, regions);
  const neckBaseY = Math.min(torsoBounds ? torsoBounds.maxY : L.neckY, lm.neck[1] - 0.012 * H);
  const shoulderY = (lm.shoulderL[1] + lm.shoulderR[1]) * 0.5;
  const armpitY = Math.max(crotchY + 0.24 * H, Math.min(L.armpitY, shoulderY - 0.055 * H));
  const waistY = Math.max(crotchY + 0.11 * H, Math.min(armpitY - 0.09 * H, L.waistY));
  const kneeY = (lm.kneeL[1] + lm.kneeR[1]) * 0.5;

  // Front/back hem length: waist-length winter shawl (hemLength < 0) <-> knee-length rain poncho (hemLength > 0)
  const baseHemY = Math.max(kneeY + 0.03 * H, crotchY - 0.13 * H);
  const hemY = hemLength === 0
    ? baseHemY
    : Math.max(kneeY - 0.04 * H, Math.min(waistY + 0.01 * H, baseHemY - hemLength));

  const neckOpenX = Math.max(0.056 * H, L.neckHalf + 0.024 * H);
  const shHalfX = Math.max(Math.abs(lm.shoulderL[0]), Math.abs(lm.shoulderR[0]), L.trunkHalfArmpit * 1.06);
  const elbowHalfX = Math.max(Math.abs(lm.elbowL[0]), Math.abs(lm.elbowR[0]), shHalfX + 0.15 * H);

  // Outer shoulder/arm drape reach (cascades smoothly over both deltoids & upper arms to mid-bicep/elbow)
  // Default fullness=0.50 -> ~90-100cm flat blanket width; fullness 0..1.5 smoothly spans trim shawl -> wide poncho!
  const armHalfX = Math.max(
    shHalfX + 0.075 * H,
    Math.min(elbowHalfX + 0.025 * H, shHalfX + (0.125 + 0.075 * fullnessDelta) * H),
  );

  // Measure actual upper surface (topY) and centerline Z (ridgeZ) across torso + upper arms (regions 0, 3, 4)
  const sBuf = [0, 0, 0, 0];
  const fBuf = [0, 0, 0, 0];
  const compDist = (px: number, py: number, pz: number): number => {
    if (!field.sample(px, py, pz, sBuf)) return Infinity;
    field.sample(px, py, pz, fBuf, field.F);
    return sBuf[0] - fBuf[0];
  };

  const upperProfileAt = (absX: number): { topY: number; botY: number; midZ: number } => {
    let topY = -Infinity;
    let botY = Infinity;
    let zSum = 0;
    let zCount = 0;
    for (let v = 0; v < bodyP.length / 3; v++) {
      const reg = regions[v];
      if (reg !== 0 && reg !== 3 && reg !== 4) continue;
      const x = Math.abs(bodyP[v * 3]);
      const y = bodyP[v * 3 + 1];
      if (Math.abs(x - absX) < 0.022 && y < neckBaseY + 0.018 * H && y > waistY - 0.04 * H) {
        if (y > topY) topY = y;
        if (y < botY) botY = y;
        if (y > armpitY - 0.08 * H) {
          zSum += bodyP[v * 3 + 2];
          zCount++;
        }
      }
    }
    const fallbackTop = shoulderY + 0.02 * H - Math.max(0, absX - shHalfX) * 0.72;
    const tY = Number.isFinite(topY) ? topY : fallbackTop;
    const bY = Number.isFinite(botY) ? botY : tY - 0.08 * H;
    const mZ = zCount > 0 ? zSum / zCount : L.trunkMidChest[1];
    return { topY: tY, botY: bY, midZ: mZ };
  };

  // Sample 7 smooth control knots along the top shoulder-to-upper-arm ridge from neckOpenX -> armHalfX.
  // Follow the actual composite (body + under-shirt) top surface across the shoulder and upper arm so
  // wider ponchos round smoothly over the deltoid like heavy wool instead of jutting out into boxy corners.
  const ridgeAllowance = 0.024 * H;
  const nRidgeKnots = 7;
  const topPts: Pt2[] = [];
  const ridgeZKnots: number[] = [];
  const compTopYAt = (absX: number, midZ: number, fallbackY: number): number => {
    const yHi = Math.min(field.lo[1] + (field.ny - 1) * field.cs - 0.005, neckBaseY + 0.03 * H);
    const yLo = Math.max(field.lo[1] + 0.005, waistY);
    for (let y = yHi; y >= yLo; y -= 0.006) {
      if (compDist(absX, y, midZ) <= 0.014 || compDist(-absX, y, midZ) <= 0.014) {
        return y;
      }
    }
    return fallbackY;
  };
  let prevTopY = Math.min(lm.neck[1] - 0.002 * H, Math.max(neckBaseY + 0.018 * H, upperProfileAt(neckOpenX).topY + 0.020 * H));
  for (let k = 0; k < nRidgeKnots; k++) {
    const frac = k / (nRidgeKnots - 1);
    const rx = neckOpenX + (armHalfX - neckOpenX) * frac;
    const prof = upperProfileAt(rx);
    const surfTop = compTopYAt(rx, prof.midZ, prof.topY);
    // Natural trapezius-to-deltoid wool slope: hug the composite shirt surface closely (12mm clearance)
    // instead of inflating a boxy flat plateau over the acromion, and round softly past the deltoid cap.
    const smoothSlope = prevTopY - (k > 0 ? (0.008 + 0.014 * frac) * H : 0);
    const cornerRound = frac > 0.55 ? Math.pow((frac - 0.55) / 0.45, 1.6) * 0.022 * H : 0;
    let ty = Math.min(smoothSlope, Math.max(surfTop + 0.012, prof.topY + 0.014 * H * (1 - 0.35 * frac)) - cornerRound);
    // Never dip below the actual composite shirt+arm top surface (prevents sleeve poke-through)
    ty = Math.max(ty, surfTop + 0.010);
    if (k === 0) ty = prevTopY;
    prevTopY = ty;
    topPts.push([rx, ty]);
    ridgeZKnots.push(prof.midZ);
  }
  const shoulderInnerY = topPts[0][1];
  const outerArmTopY = topPts[topPts.length - 1][1];
  const outerArmProf = upperProfileAt(armHalfX);

  // Outer arm-curtain bottom Y: covers upper arm/bicep cleanly while curving gently inward at the
  // outer lower edge so lowering arms from A-pose to relaxed rest produces zero elbow wing flick!
  const minCurtainDrop = 0.082 * H;
  const rawSideHemY = Math.min(
    outerArmTopY - minCurtainDrop,
    outerArmProf.botY - (0.024 + 0.025 * Math.max(-0.5, fullnessDelta)) * H,
  );
  const sideHemY = Math.max(hemY + 0.04 * H, Math.min(outerArmTopY - minCurtainDrop, rawSideHemY));
  const outerHemX = armHalfX * 0.90;
  const torsoHemHalf = Math.min(
    outerHemX * 0.92,
    Math.max(shHalfX * 0.98, L.trunkHalfArmpit * (1.26 + 0.20 * fullnessDelta + 0.22 * hemFlare)),
  );
  // Subtle woven-blanket center drop (creates iconic poncho / folded shawl V-drape silhouette)
  const centerDip = Math.min(0.032 * H, Math.max(0.012 * H, (shoulderInnerY - hemY) * 0.055));

  // Front & back neckline depths
  const baseFrontNeck =
    neckline === 'v-neck' || neckline === 'slit'
      ? 0.092 * H
      : neckline === 'scoop'
        ? 0.082 * H
        : neckline === 'mandarin'
          ? 0.036 * H
          : neckline === 'folded'
            ? 0.048 * H
            : 0.058 * H;
  const frontNeckDepth = Math.max(
    0.028 * H,
    Math.min((shoulderInnerY - waistY) * 0.62, baseFrontNeck + 2 * neckDepthDelta),
  );
  const backNeckDepth = 0.022 * H;

  // Helpers for smooth interpolation along top ridge
  const interpRidge = (absX: number): { y: number; z: number } => {
    if (absX <= topPts[0][0]) return { y: topPts[0][1], z: ridgeZKnots[0] };
    for (let k = 1; k < topPts.length; k++) {
      if (absX <= topPts[k][0]) {
        const t = (absX - topPts[k - 1][0]) / (topPts[k][0] - topPts[k - 1][0] || 1e-6);
        return {
          y: topPts[k - 1][1] + t * (topPts[k][1] - topPts[k - 1][1]),
          z: ridgeZKnots[k - 1] + t * (ridgeZKnots[k] - ridgeZKnots[k - 1]),
        };
      }
    }
    return { y: topPts[topPts.length - 1][1], z: ridgeZKnots[ridgeZKnots.length - 1] };
  };

  // Resample a polyline with uniform spacing ~h (keeping endpoints exact)
  const resamplePoly = (pts: Pt2[], step: number): Pt2[] => {
    const out: Pt2[] = [pts[0]];
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1], b = pts[i];
      const d = Math.hypot(b[0] - a[0], b[1] - a[1]);
      const segs = Math.max(1, Math.round(d / step));
      for (let s = 1; s <= segs; s++) {
        const t = s / segs;
        out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
      }
    }
    return out;
  };

  // Build shared right & left shoulder-arm ridges (side = 0)
  const ridgeRight = resamplePoly(topPts, h);
  const ridgeLeft: Pt2[] = ridgeRight.map(([x, y]): Pt2 => [-x, y]).reverse(); // -armHalfX -> -neckOpenX

  // Build outer side curtains + curved poncho bottom hem (open sides — separate for front and back panels!)
  const makeSideAndHemChain = (): Pt2[] => {
    const chain: Pt2[] = [];
    // Right outer edge curves gently inward from (+armHalfX, outerArmTopY) to (+outerHemX, sideHemY)
    const sidePtsR: Pt2[] = [
      [armHalfX, outerArmTopY],
      [armHalfX * 0.97, outerArmTopY * 0.55 + sideHemY * 0.45],
      [outerHemX, sideHemY],
    ];
    const sideR = resamplePoly(sidePtsR, h);
    for (let i = 1; i < sideR.length; i++) chain.push(sideR[i]);

    // Smooth curved poncho/shawl bottom hem from (+outerHemX, sideHemY) across center (0, hemY - centerDip) to (-outerHemX, sideHemY)
    const nHemSamples = Math.max(24, Math.round((outerHemX * 2.3) / h));
    for (let i = 1; i <= nHemSamples; i++) {
      const u = 1 - (i / nHemSamples) * 2; // +1 -> -1
      const ax = Math.abs(u);
      const px = u * outerHemX;
      let py: number;
      const torsoFrac = torsoHemHalf / outerHemX;
      if (ax <= torsoFrac) {
        // Gentle shawl/poncho center curve across chest/back
        const s = ax / Math.max(1e-4, torsoFrac);
        py = (hemY - centerDip) + centerDip * (s * s);
      } else {
        // Smooth S-curve sweeping up from torso hem to outer upper-arm drape corner
        const s = (ax - torsoFrac) / Math.max(1e-4, 1 - torsoFrac);
        const sm = s * s * (3 - 2 * s);
        py = hemY + (sideHemY - hemY) * sm;
      }
      chain.push([px, py]);
    }

    // Left outer edge curves up from (-outerHemX, sideHemY) to (-armHalfX, outerArmTopY)
    const sidePtsL: Pt2[] = [
      [-outerHemX, sideHemY],
      [-armHalfX * 0.97, outerArmTopY * 0.55 + sideHemY * 0.45],
      [-armHalfX, outerArmTopY],
    ];
    const sideL = resamplePoly(sidePtsL, h);
    for (let i = 1; i < sideL.length - 1; i++) chain.push(sideL[i]);
    return chain;
  };

  const makeNeckChain = (depth: number, isV: boolean): Pt2[] => {
    const nNeck = Math.max(8, Math.round((neckOpenX * 2.4) / h));
    const out: Pt2[] = [];
    for (let i = 1; i < nNeck; i++) {
      const u = (i / nNeck) * 2 - 1; // -1 -> +1
      const ax = Math.abs(u);
      const x = u * neckOpenX;
      const y = isV
        ? shoulderInnerY - depth * (1 - ax)
        : shoulderInnerY - depth * Math.sqrt(Math.max(0, 1 - ax * ax));
      out.push([x, y]);
    }
    return out;
  };

  // Assemble front and back panel meshes sharing ONLY the top shoulder-arm ridge vertices!
  const uvArr: number[] = [];
  const sideArr: number[] = [];
  const kindArr: Array<'shoulder' | 'body'> = [];

  // Shared ridge vertices first: right ridge (0..R-1) and left ridge (R..R+L-1)
  const ridgeRightIds: number[] = [];
  for (const pt of ridgeRight) {
    ridgeRightIds.push(uvArr.length / 2);
    uvArr.push(pt[0], pt[1]);
    sideArr.push(0);
    kindArr.push('shoulder');
  }
  const ridgeLeftIds: number[] = [];
  for (const pt of ridgeLeft) {
    ridgeLeftIds.push(uvArr.length / 2);
    uvArr.push(pt[0], pt[1]);
    sideArr.push(0);
    kindArr.push('shoulder');
  }

  const trisList: number[] = [];

  const buildHalfPanel = (panelSide: 1 | -1, neckDepth: number, isVNeck: boolean) => {
    const sideHemPts = makeSideAndHemChain();
    const neckPts = makeNeckChain(neckDepth, isVNeck);

    // Closed CCW boundary in 2D (x, y):
    // ridgeRight (neck -> +arm) -> sideHem (+arm -> bottom -> -arm) -> ridgeLeft (-arm -> -neck) -> neck (-neck -> +neck)
    const boundaryPts: Pt2[] = [];
    const boundaryGlobalIds: number[] = [];

    for (let i = 0; i < ridgeRight.length; i++) {
      boundaryPts.push(ridgeRight[i]);
      boundaryGlobalIds.push(ridgeRightIds[i]);
    }
    for (const pt of sideHemPts) {
      const gid = uvArr.length / 2;
      uvArr.push(pt[0], pt[1]);
      sideArr.push(panelSide);
      kindArr.push('body');
      boundaryPts.push(pt);
      boundaryGlobalIds.push(gid);
    }
    for (let i = 0; i < ridgeLeft.length; i++) {
      boundaryPts.push(ridgeLeft[i]);
      boundaryGlobalIds.push(ridgeLeftIds[i]);
    }
    for (const pt of neckPts) {
      const gid = uvArr.length / 2;
      uvArr.push(pt[0], pt[1]);
      sideArr.push(panelSide);
      kindArr.push('body');
      boundaryPts.push(pt);
      boundaryGlobalIds.push(gid);
    }

    const interior = lattice(boundaryPts, h, panelSide > 0 ? 41 : 53);
    const localGlobalIds = boundaryGlobalIds.slice();
    for (const pt of interior) {
      const gid = uvArr.length / 2;
      uvArr.push(pt[0], pt[1]);
      sideArr.push(panelSide);
      kindArr.push('body');
      localGlobalIds.push(gid);
    }

    const localPts = boundaryPts.concat(interior);
    const panelTris = meshPanel(boundaryPts, interior, boundaryPts);
    for (const [a, b, c] of panelTris) {
      const ax = localPts[a][0], ay = localPts[a][1];
      const bx = localPts[b][0], by = localPts[b][1];
      const cx = localPts[c][0], cy = localPts[c][1];
      const cross2 = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
      // Front (+1) faces +Z (CCW in x,y => cross2 > 0); Back (-1) faces -Z (CW => cross2 < 0)
      const wantCCW = panelSide > 0;
      const ga = localGlobalIds[a], gb = localGlobalIds[b], gc = localGlobalIds[c];
      if ((cross2 > 0) === wantCCW) {
        trisList.push(ga, gb, gc);
      } else {
        trisList.push(ga, gc, gb);
      }
    }
  };

  buildHalfPanel(1, frontNeckDepth, neckline === 'v-neck' || neckline === 'slit');
  buildHalfPanel(-1, backNeckDepth, false);

  const meshN = uvArr.length / 2;
  const meshUv = new Float64Array(uvArr);
  const meshSide = new Int8Array(sideArr);
  const meshT = new Uint32Array(trisList);

  // 2D (x, y) composite SDF envelope scan across [-armHalfX, +armHalfX] x [hemY - centerDip, shoulderInnerY]
  const nCols = 29;
  const nRows = 36;
  const yMinEnv = hemY - centerDip;
  const ySpan = Math.max(1e-4, shoulderInnerY - yMinEnv);
  const zMinScan = Math.max(field.lo[2] + 0.004, L.trunkMidChest[1] - 0.42);
  const zMaxScan = Math.min(field.lo[2] + (field.nz - 1) * field.cs - 0.004, L.trunkMidChest[1] + 0.42);

  const zFront = new Float32Array(nCols * nRows);
  const zBack = new Float32Array(nCols * nRows);

  for (let c = 0; c < nCols; c++) {
    const x = -armHalfX + (c / (nCols - 1)) * (2 * armHalfX);
    const rz = interpRidge(Math.abs(x)).z;
    for (let r = 0; r < nRows; r++) {
      const y = yMinEnv + (r / (nRows - 1)) * ySpan;
      let zf = rz + 0.04;
      let zb = rz - 0.04;
      for (let z = zMaxScan; z >= rz - 0.04; z -= 0.008) {
        if (compDist(x, y, z) <= 0.014) {
          zf = z;
          break;
        }
      }
      for (let z = zMinScan; z <= rz + 0.04; z += 0.008) {
        if (compDist(x, y, z) <= 0.014) {
          zb = z;
          break;
        }
      }
      zFront[c * nRows + r] = zf;
      zBack[c * nRows + r] = zb;
    }
    // Monotonic downward cascade: ensure front/back curtains never pinch inward below bust/shirt-belly
    // AND keep upper rows gently clearing any lower billowing shirt belly so long ponchos never buckle horizontally!
    for (let r = nRows - 2; r >= 0; r--) {
      zFront[c * nRows + r] = Math.max(zFront[c * nRows + r], zFront[c * nRows + r + 1] - 0.002);
      zBack[c * nRows + r] = Math.min(zBack[c * nRows + r], zBack[c * nRows + r + 1] + 0.002);
    }
    // Also propagate excessive lower-belly/shirt-hem protrusion gently upward over 6 rows so cloth slopes smoothly over billowing shirts
    for (let r = 1; r < nRows - 4; r++) {
      zFront[c * nRows + r] = Math.max(zFront[c * nRows + r], zFront[c * nRows + r - 1] - 0.006);
      zBack[c * nRows + r] = Math.min(zBack[c * nRows + r], zBack[c * nRows + r - 1] + 0.006);
    }
  }
  // Light horizontal smoothing across columns so chest -> deltoid -> upper arm flows cleanly
  for (let pass = 0; pass < 2; pass++) {
    const nf = new Float32Array(zFront);
    const nb = new Float32Array(zBack);
    for (let c = 1; c < nCols - 1; c++) {
      for (let r = 0; r < nRows; r++) {
        const i = c * nRows + r;
        nf[i] = Math.max(zFront[i], 0.25 * zFront[i - nRows] + 0.5 * zFront[i] + 0.25 * zFront[i + nRows]);
        nb[i] = Math.min(zBack[i], 0.25 * zBack[i - nRows] + 0.5 * zBack[i] + 0.25 * zBack[i + nRows]);
      }
    }
    zFront.set(nf);
    zBack.set(nb);
  }

  const sampleEnv = (arr: Float32Array, x: number, y: number): number => {
    const fc = Math.max(0, Math.min(nCols - 1, ((x + armHalfX) / (2 * armHalfX)) * (nCols - 1)));
    const fr = Math.max(0, Math.min(nRows - 1, ((y - yMinEnv) / ySpan) * (nRows - 1)));
    const c0 = Math.floor(fc), c1 = Math.min(nCols - 1, c0 + 1);
    const r0 = Math.floor(fr), r1 = Math.min(nRows - 1, r0 + 1);
    const tc = fc - c0, tr = fr - r0;
    const v00 = arr[c0 * nRows + r0], v10 = arr[c1 * nRows + r0];
    const v01 = arr[c0 * nRows + r1], v11 = arr[c1 * nRows + r1];
    return (v00 * (1 - tc) + v10 * tc) * (1 - tr) + (v01 * (1 - tc) + v11 * tc) * tr;
  };

  // Place initial 3D blanket mesh P0 cleanly over shoulders, upper arms, chest, and back
  const P0 = new Float32Array(meshN * 3);
  const shoulderBlendH = 0.075 * H;
  for (let i = 0; i < meshN; i++) {
    const x = meshUv[i * 2];
    const y = meshUv[i * 2 + 1];
    const sd = meshSide[i];
    const ridge = interpRidge(Math.abs(x));
    const drop = Math.max(0, ridge.y - y);
    const s = Math.min(1, drop / shoulderBlendH);
    const sm = s * s * (3 - 2 * s);
    let Y = y;
    let Z = ridge.z;
    if (sd > 0) {
      const zf = sampleEnv(zFront, x, y) + 0.017;
      Z = ridge.z + (zf - ridge.z) * sm;
      for (let k = 0; k < 40 && compDist(x, Y, Z) < 0.013; k++) Z += 0.005;
    } else if (sd < 0) {
      const zb = sampleEnv(zBack, x, y) - 0.017;
      Z = ridge.z + (zb - ridge.z) * sm;
      for (let k = 0; k < 40 && compDist(x, Y, Z) < 0.013; k++) Z -= 0.005;
    } else {
      Y = y + 0.008 * H;
      for (let k = 0; k < 40 && compDist(x, Y, Z) < 0.016; k++) Y += 0.004;
    }
    P0[i * 3] = x;
    P0[i * 3 + 1] = Y;
    P0[i * 3 + 2] = Z;
  }

  // Compensate center-back vertical arc length over shoulder blades so back hem hangs level with front hem
  const midCol = Math.floor(nCols / 2);
  let frontArcLen = 0, backArcLen = 0;
  for (let r = 1; r < nRows; r++) {
    const dy = ySpan / (nRows - 1);
    frontArcLen += Math.hypot(dy, zFront[midCol * nRows + r] - zFront[midCol * nRows + r - 1]);
    backArcLen += Math.hypot(dy, zBack[midCol * nRows + r] - zBack[midCol * nRows + r - 1]);
  }
  const backArcExtra = Math.max(0, Math.min(0.055 * H, backArcLen - frontArcLen));
  const restUv = new Float64Array(meshUv);
  if (backArcExtra > 0.004) {
    for (let i = 0; i < meshN; i++) {
      if (meshSide[i] >= 0) continue;
      const py = meshUv[i * 2 + 1];
      const dropFrac = Math.max(0, Math.min(1, (shoulderInnerY - py) / ySpan));
      restUv[i * 2 + 1] = py - backArcExtra * dropFrac;
    }
  }

  const cloth = new Cloth(
    { P: P0, tris: meshT },
    {
      bend: 0.62,
      gap: 0.008,
      friction: 0.48,
      damping: 0.17,
      iters: 4,
      selfRing: 1,
      selfTri: true,
    },
  );
  // Pin ONLY the inner collar / trapezius rim so the entire deltoid & outer shoulder-arm capelet
  // drapes softly under gravity into a rounded heavy-wool shoulder curve (never boxy shoulder pads).
  const pinMaxX = neckOpenX + (shHalfX - neckOpenX) * 0.38;
  for (let i = 0; i < meshN; i++) {
    if (meshSide[i] === 0 && kindArr[i] === 'shoulder' && Math.abs(meshUv[i * 2]) <= pinMaxX) {
      cloth.pin[i] = 1;
    }
  }
  applyFlatRest(cloth, restUv, meshT, meshN);
  cloth.setIsoBend(restUv, 0.022, 9.8);

  const legs = buildLegColumn(field, yMinEnv - 0.06, crotchY + 0.04, 0.014, crotchY);
  const settleSecs = opts.settleSecs ?? 1.0;
  const frames = Math.round(settleSecs * 60);
  const substeps = 12;

  for (let f = 0; f < frames; f++) {
    const t = f / 60;
    const k = Math.min(1, t / 0.25);
    for (let s = 0; s < substeps; s++) {
      cloth.step(1 / (60 * substeps), {
        gravity: [0, -9.8 * k, 0],
        sdf: field,
        floorY: 0.008,
        steps: 1,
        selfHit: t > 0.25 && s === substeps - 1,
      });
      keepOffLegs(cloth, legs, 0.015);
    }
  }

  // Final clearance over composite SDF (body + inner shirt/sleeves + trousers/skirt + belt)
  const tipR = Math.max(0.042, h * 1.6);
  field.pushOut(cloth.x, 0.016);
  field.exactOut(cloth.x, 0.016);
  for (let k = 0; k < 4 && field.tipsOut(cloth.x, 0.016, tipR); k++) {
    field.pushOut(cloth.x, 0.016);
    field.exactOut(cloth.x, 0.016);
  }
  const crossings = smoothCrumples(field, cloth.x, meshT, 0.016);
  fairClothSurface(field, cloth.x, meshT, cloth.pin, 2, 0.28, 0.016);
  field.pushOut(cloth.x, 0.016);
  field.exactOut(cloth.x, 0.016);

  const packed = packTwoPanelsV2(cloth.x, meshT, meshUv, meshSide);
  const normals = computeNormals(packed.P, packed.T);
  const strain95 = flatStrain95(cloth.x, meshT, meshUv, meshN, null);
  const insideCount = field.insideCount(cloth.x, 0.001);

  let coverage: GarmentCoverageReport | undefined;
  if (opts.runCoverage !== false) {
    coverage = inspectGarmentCoverage({ P: bodyP, T: bodyTris }, { P: packed.P, T: packed.T }, 'garment.poncho');
  }

  return {
    name: 'garment.poncho',
    kind: 'poncho',
    positions: packed.P,
    normals,
    uvs: packed.U,
    uvsV1: packed.Uv1,
    indices: packed.T,
    panelSide: packed.panelSide,
    weightMode: 'upperBody',
    uvScale: packed.scale,
    beltBandY: null,
    stats: {
      verts: packed.P.length / 3,
      tris: packed.T.length / 3,
      drapeMs: Math.round(performance.now() - t0),
      strain95: Number(strain95.toFixed(4)),
      insideCount,
      selfCrossings: crossings,
      coverage,
    },
  };
}

// ── Track 1 Garment: Open-Front Coat / Frock Coat / Waistcoat ────────────────

/**
 * Average the two halves of an open front garment. The body is the same on both sides, so what
 * differs is chance crumpling. A soft collar hides that at the neck, a cut one follows it.
 */
function matchHalves(x: Float32Array, mesh: { n: number; T: ArrayLike<number>; uv: ArrayLike<number>; side: ArrayLike<number> }): void {
  const { T, uv, side } = mesh, cell = 0.03;
  const grid = new Map<string, number[]>();
  for (let f = 0; f < T.length; f += 3) {
    const v = [T[f], T[f + 1], T[f + 2]], s = v.map((i) => side[i]).find((q) => q) ?? 1;
    const u = v.map((i) => uv[i * 2]), w = v.map((i) => uv[i * 2 + 1]);
    for (let gy = Math.floor(Math.min(...w) / cell); gy <= Math.floor(Math.max(...w) / cell); gy++) {
      for (let gx = Math.floor(Math.min(...u) / cell); gx <= Math.floor(Math.max(...u) / cell); gx++) {
        const key = `${s}:${gx}:${gy}`;
        (grid.get(key) ?? grid.set(key, []).get(key)!).push(f);
      }
    }
  }
  const from = x.slice();
  for (let i = 0; i < mesh.n; i++) {
    const u = -uv[i * 2], w = uv[i * 2 + 1];
    let near = Infinity, at: [number, number, number] | null = null;
    for (const f of grid.get(`${side[i] || 1}:${Math.floor(u / cell)}:${Math.floor(w / cell)}`) ?? []) {
      const [a, b, c] = [T[f], T[f + 1], T[f + 2]];
      const x1 = uv[b * 2] - uv[a * 2], y1 = uv[b * 2 + 1] - uv[a * 2 + 1], x2 = uv[c * 2] - uv[a * 2], y2 = uv[c * 2 + 1] - uv[a * 2 + 1];
      const det = x1 * y2 - y1 * x2;
      if (Math.abs(det) < 1e-12) continue;
      const dx = u - uv[a * 2], dy = w - uv[a * 2 + 1];
      const p = (dx * y2 - dy * x2) / det, q = (x1 * dy - y1 * dx) / det, out = Math.max(0, -Math.min(p, q, 1 - p - q));
      if (out >= near) continue;
      near = out;
      at = [0, 1, 2].map((d) => (1 - p - q) * from[a * 3 + d] + p * from[b * 3 + d] + q * from[c * 3 + d]) as [number, number, number];
    }
    if (!at || near > 0.6) continue;
    x[i * 3] = 0.5 * (from[i * 3] - at[0]);
    x[i * 3 + 1] = 0.5 * (from[i * 3 + 1] + at[1]);
    x[i * 3 + 2] = 0.5 * (from[i * 3 + 2] + at[2]);
  }
}

export interface OpenCoatPatternOptions {
  /** 'coat' = sleeved frock coat / duster / open jacket with folded collar & lapels; 'waistcoat' = sleeveless open vest. */
  style: 'coat' | 'waistcoat';
  fit?: number;
  fullness?: number;
  hemLength?: number;
  sleeveLength?: number;
  neckDepth?: number;
  hemFlare?: number;
  edgeLength?: number;
  settleSecs?: number;
  field?: BodyField;
  underLayer?: { positions: Float32Array; thickness?: number };
  /** Shirt already stacked into the shared field by drapeFullWardrobe. */
  shirt?: Float32Array;
  /** Garments beneath that the finished drape has to clear point by point. */
  under?: readonly Pick<DrapedGarmentResult, 'positions' | 'indices'>[];
  /** Leave out the soft collar and lapels, for a coat that gets them cut as separate pieces. */
  bare?: boolean;
  /** Draft the fronts to meet edge to edge, for a waistcoat that is worn buttoned. */
  closed?: boolean;
  runCoverage?: boolean;
}

/**
 * Draft and drape a genuine open-front outer coat (`coat`) or sleeveless waistcoat (`waistcoat`)
 * stacked cleanly over any under-shirt/tunic via `BodyField.addLayer`, with separate left/right
 * front panels revealing the inner garment and 3D folded collar + turned-back lapels on coats.
 */
export function drapePatternOpenCoat(
  morph: MorphEvaluation,
  bodyTris: Uint16Array | Uint32Array,
  opts: OpenCoatPatternOptions,
): DrapedGarmentResult {
  const t0 = performance.now();
  const bodyP = morph.skinPositions;
  const lm = morph.landmarks;
  const isCoat = opts.style === 'coat';
  const fit = Math.max(0, Math.min(1, opts.fit ?? 0.52));
  const fullness = Math.max(0, Math.min(1.5, opts.fullness ?? 0.5));
  const fullDelta = fullness - 0.5;
  const hemLength = Math.max(-0.22, Math.min(0.36, opts.hemLength ?? 0));
  const sleeveLength = Math.max(0.2, Math.min(1.35, opts.sleeveLength ?? 1.0));
  const neckDepthDelta = Math.max(-0.035, Math.min(0.14, opts.neckDepth ?? 0));
  const hemFlare = Math.max(-0.25, Math.min(0.65, opts.hemFlare ?? (isCoat ? 0.14 : 0.02)));
  const h = opts.edgeLength ?? 0.026;

  const field = opts.field ?? new BodyField(bodyP, bodyTris, 0.018, 0.14);
  if (opts.underLayer) {
    field.addLayer(opts.underLayer.positions, opts.underLayer.thickness ?? (isCoat ? 0.013 : 0.010), isCoat ? 0.024 : 0.020);
    field.smoothLayers(0.65);
  }

  const L = detectBodyLandmarks(field, morph);
  const H = L.H;
  const regions = morph.topology.regions;
  const hasRegions = regions.length === bodyP.length / 3;

  const crotchY = L.crotchY;
  const torsoBounds = measureTorsoBounds(bodyP, regions);
  const neckBaseY = Math.min(torsoBounds ? torsoBounds.maxY : L.neckY, lm.neck[1] - 0.014 * H);
  const shoulderY = (lm.shoulderL[1] + lm.shoulderR[1]) * 0.5;
  const armpitY = Math.max(crotchY + 0.24 * H, Math.min(L.armpitY, shoulderY - 0.055 * H));
  const waistY = Math.max(crotchY + 0.11 * H, Math.min(armpitY - 0.09 * H, L.waistY));
  const hipY = crotchY + 0.055 * H;
  const chestY = armpitY - 0.035 * H;
  const bustY = (lm.breastL[1] + lm.breastR[1]) * 0.5;
  const kneeY = (lm.kneeL[1] + lm.kneeR[1]) * 0.5;

  // Frock coats / greatcoats default to true knee-length (~kneeY - 0.045*H), responding across the full hemLength range
  // (short hip jacket at -0.22 -> knee-length frock coat at -0.06..0.0 -> mid-calf greatcoat at +0.20..+0.36).
  const baseHemY = isCoat
    ? Math.max(L.ly + 0.14 * H, kneeY - 0.045 * H)
    : Math.max(crotchY - 0.025 * H, waistY - 0.13 * H);
  const hemY = hemLength === 0
    ? baseHemY
    : Math.max(L.ly + 0.08 * H, Math.min(waistY - 0.04 * H, baseHemY - hemLength));

  const trunkGirthAt = (y: number): number => {
    const sec = sectionAt(field, y, 0.011, 0.14);
    if (sec) return perim(sec.hull);
    return 0.58 * H;
  };
  const chestG = Math.max(trunkGirthAt(chestY), trunkGirthAt(bustY));
  const waistG = trunkGirthAt(waistY);
  const hipG = trunkGirthAt(hipY);

  // Outer-layer ease clears shirt/tunic underneath cleanly without ballooning
  // The stacked field already contains the shirt, belt and their clearance.
  // On a deep fitted torso a second circumference allowance produced an
  // oversized panel that the contact solver could only fold, never remove.
  const fitted = morph.topology.layoutId === 'gnm';
  const easeBonus = fitted ? 0.94 : isCoat ? 1.11 : 1.07;
  // Fronts that meet must reach all the way round, at the distance the cloth keeps from what is beneath.
  const reach = opts.closed ? 0.028 : 0;
  const chestHalf = Math.max(((chestG * (1.26 - 0.06 * fit)) / 4) * easeBonus + reach, L.trunkHalfArmpit * (fitted ? 1.05 : 1.22));
  const waistHalf = Math.max(((waistG * (1.24 - 0.08 * fit)) / 4) * easeBonus + reach, chestHalf * (fitted ? 0.82 : 0.90));
  const hipHalf = Math.max(((hipG * (1.28 - 0.06 * fit)) / 4) * easeBonus + 0.5 * reach, waistHalf * 1.04) * Math.max(0.85, 1 + 0.35 * hemFlare);
  const hemHalf = Math.max(hipHalf * (isCoat ? 1.12 : 1.02), chestHalf * 1.02) * Math.max(0.78, 1 + hemFlare);

  // A cut collar stands against the neck, so its coat is cut closer there than one with a soft flap.
  const neckOpenX = opts.bare && isCoat ? Math.max(0.05 * H, L.neckHalf + 0.017 * H) : Math.max(0.058 * H, L.neckHalf + 0.028 * H);
  const shHalfX = Math.max(Math.abs(lm.shoulderL[0]), Math.abs(lm.shoulderR[0]), L.trunkHalfArmpit * 1.06);
  const sleeveStart = isCoat
    ? Math.max(shHalfX * 1.02, chestHalf * 1.02)
    : Math.max(neckOpenX + 0.036 * H, Math.min(shHalfX * 0.84, chestHalf * 0.93));

  const shoulderTopAt = (absX: number): number => {
    let topY = -Infinity;
    for (let v = 0; v < bodyP.length / 3; v++) {
      if (hasRegions && regions[v] !== 0 && regions[v] !== 3 && regions[v] !== 4) continue;
      const x = Math.abs(bodyP[v * 3]), y = bodyP[v * 3 + 1];
      if (Math.abs(x - absX) < 0.018 && y < neckBaseY + 0.015 * H && y > armpitY - 0.01 * H) {
        if (y > topY) topY = y;
      }
    }
    return Number.isFinite(topY) ? topY : shoulderY + 0.022 * H;
  };
  const shoulderAllowance = (isCoat ? 0.013 : 0.010) * H;
  const shoulderInnerY = Math.min(neckBaseY + 0.011 * H, shoulderTopAt(neckOpenX) + shoulderAllowance);
  const shoulderOuterY = Math.min(shoulderInnerY, shoulderTopAt(Math.min(shHalfX, sleeveStart * 0.96)) + shoulderAllowance);

  // Tailored full sleeves for `coat`: align along forearm axis and taper cleanly from upper arm to wrist cuff
  // (just slightly wider than the inner shirt sleeve instead of hanging as oversized bell/kimono sleeves).
  const shL = lm.shoulderL, elL = lm.elbowL, wrL = lm.wristL;
  const axLen = Math.hypot(elL[0] - shL[0], elL[1] - shL[1], elL[2] - shL[2]) || 0.18 * H;
  const faLen = Math.hypot(wrL[0] - elL[0], wrL[1] - elL[1], wrL[2] - elL[2]) || 0.15 * H;
  const wantsExtendedForearm = isCoat && sleeveLength >= 0.75;
  const arms = buildArmAxes(morph, L, chestHalf, wantsExtendedForearm);
  const elbowDistL = arms[1].elbowDist ?? axLen;
  const wristSleeveLen = Math.max(axLen * 1.55, elbowDistL + faLen * 0.88 - (sleeveStart - chestHalf));
  const sleeveLen = !isCoat
    ? 0
    : sleeveLength <= 1
      ? Math.max(axLen * 0.35, wristSleeveLen * sleeveLength)
      : Math.min(wristSleeveLen * 1.04, wristSleeveLen * (1 + (sleeveLength - 1) * 0.12));
  // Measure BOTH upper-arm and wrist radii so coat sleeves clear the inner shirt at the bicep while tapering crisply at the cuff.
  let maxArmR = 0.044 * H;
  let maxWristR = 0.032 * H;
  if (isCoat) {
    const ux = (elL[0] - shL[0]) / axLen, uy = (elL[1] - shL[1]) / axLen, uz = (elL[2] - shL[2]) / axLen;
    const fux = (wrL[0] - elL[0]) / faLen, fuy = (wrL[1] - elL[1]) / faLen, fuz = (wrL[2] - elL[2]) / faLen;
    for (let v = 0; v < bodyP.length / 3; v++) {
      if (hasRegions && regions[v] !== 3) continue;
      const vx = bodyP[v * 3] - shL[0], vy = bodyP[v * 3 + 1] - shL[1], vz = bodyP[v * 3 + 2] - shL[2];
      const proj = vx * ux + vy * uy + vz * uz;
      if (proj >= 0.10 * axLen && proj <= 0.72 * axLen) {
        const r = Math.hypot(vx - proj * ux, vy - proj * uy, vz - proj * uz);
        if (r < 0.092 * H && r > maxArmR) maxArmR = r;
      }
      const fvx = bodyP[v * 3] - elL[0], fvy = bodyP[v * 3 + 1] - elL[1], fvz = bodyP[v * 3 + 2] - elL[2];
      const fproj = fvx * fux + fvy * fuy + fvz * fuz;
      if (fproj >= 0.62 * faLen && fproj <= 0.96 * faLen) {
        const r = Math.hypot(fvx - fproj * fux, fvy - fproj * fuy, fvz - fproj * fuz);
        if (r < 0.068 * H && r > maxWristR) maxWristR = r;
      }
    }
  }
  const armHalfCirc = Math.PI * Math.max(0.038 * H, Math.min(0.082 * H, maxArmR));
  const wristHalfCirc = Math.PI * Math.max(0.026 * H, Math.min(0.056 * H, maxWristR));
  const sleeveTipX = sleeveStart + sleeveLen;
  const coatSleeveCap = (0.106 + 0.044 * Math.max(0, fullDelta)) * H;
  const cuffHalfW = Math.min(
    coatSleeveCap,
    Math.max(0.064 * H, wristHalfCirc * (1.42 - 0.10 * fit), armHalfCirc * 0.72) * (1 + 0.12 * fullDelta),
  );

  const topPts: Pt2[] = isCoat
    ? [
        [neckOpenX, shoulderInnerY],
        [neckOpenX + (sleeveStart - neckOpenX) * 0.5, shoulderInnerY * 0.55 + shoulderOuterY * 0.45],
        [sleeveStart, shoulderOuterY],
        [sleeveStart + sleeveLen * 0.5, shoulderOuterY - 0.008],
        [sleeveTipX, shoulderOuterY - 0.016],
      ]
    : [
        [neckOpenX, shoulderInnerY],
        [neckOpenX + (sleeveStart - neckOpenX) * 0.5, shoulderInnerY * 0.55 + shoulderOuterY * 0.45],
        [sleeveStart, shoulderOuterY],
      ];

  // Keep upper-armhole clearance generous over the inner shirt while tapering straight down to the tailored wrist cuff
  const armholeY = isCoat
    ? Math.max(
        waistY + 0.048 * H,
        Math.min(armpitY - 0.038 * H, shoulderOuterY - Math.max(cuffHalfW * 1.32, armHalfCirc * 1.22)),
      )
    : Math.max(waistY + 0.055 * H, armpitY - 0.023 * H);

  const sides: [number, number][] = [
    [armholeY, chestHalf],
    [waistY, waistHalf],
    [hipY, hipHalf],
    [hemY, hemHalf],
  ].filter((row, idx, arr) => idx === 0 || row[0] < arr[idx - 1][0] - 0.025) as [number, number][];
  if (sides[sides.length - 1][0] > hemY + 0.02) sides.push([hemY, hemHalf]);

  const lapelDepth = Math.max(0.075 * H, Math.min((shoulderInnerY - waistY) * 0.82, (isCoat ? 0.165 : opts.closed ? 0.125 : 0.145) * H + neckDepthDelta));
  const spec: TunicSpec = {
    top: topPts,
    sides,
    hemY,
    armholeY,
    neckDepth: lapelDepth,
    neckline: isCoat ? 'folded' : 'v-neck',
    sleeve: isCoat ? { width: cuffHalfW } : undefined,
  };

  // Front opening gap profile: closely tailored fronts framing the inner shirt/collar cleanly
  const lapelBreakY = Math.max(hemY + 0.06, shoulderInnerY - lapelDepth);
  const frontGapAt = (y: number): number => {
    const tDown = Math.max(0, Math.min(1, (lapelBreakY - y) / Math.max(0.08, lapelBreakY - hemY)));
    if (isCoat) {
      return (0.014 + 0.032 * tDown) * H;
    }
    // The last button is left undone, so the points of the hem part.
    if (opts.closed) return (0.0015 + 0.02 * Math.max(0, (tDown - 0.78) / 0.22) ** 1.5) * H;
    return (0.008 + 0.016 * tDown) * H;
  };

  const { frontR, frontL, back } = buildOpenFrontOutlines(spec, frontGapAt, opts.closed ? 0.002 : undefined);
  const mesh = buildOpenFrontMesh(frontR, frontL, back, h);
  const yRef = Math.min(armholeY, armpitY - 0.04 * H);
  const tab = buildSectionTable(field, hemY - 0.04, yRef + 0.02, 0.011, back.W, 0.028, crotchY);
  const sleeveInfo = spec.sleeve
    ? {
        half: chestHalf,
        side: new Int8Array(mesh.n),
        armholeY: spec.armholeY,
        tip: topPts[topPts.length - 1][0],
        underY: topPts[topPts.length - 1][1] - spec.sleeve.width,
        arms,
      }
    : null;

  const P0 = placeTunic(mesh, back, tab, {
    top: topPts,
    yRef,
    lift: 0.014 * H,
    field,
    clear: isCoat ? 0.024 : 0.020,
    ridgeZ: L.trunkMidChest[1],
    sleeve: sleeveInfo,
  });

  // The front edges to button up, each with the point across from it. They stay apart by a hair, or the two would weld.
  const pairs: [number, number][] = [];
  if (opts.closed) {
    const edge = (side: number) => Array.from({ length: mesh.n }, (_, i) => i).filter((i) => {
      const y = mesh.uv[i * 2 + 1];
      return mesh.kind[i] === 'front-open' && Math.sign(mesh.uv[i * 2]) === side && y <= lapelBreakY + 1e-4 && y > lapelBreakY + 0.8 * (hemY - lapelBreakY);
    });
    const others = edge(-1);
    for (const a of edge(1)) pairs.push([a, others.reduce((b, c) => (Math.abs(mesh.uv[c * 2 + 1] - mesh.uv[a * 2 + 1]) < Math.abs(mesh.uv[b * 2 + 1] - mesh.uv[a * 2 + 1]) ? c : b))]);
  }
  const cloth = new Cloth(
    { P: P0, tris: mesh.T, ...(pairs.length ? { ties: Uint32Array.from(pairs.flat()) } : {}) },
    {
      bend: 0.65,
      gap: 0.009,
      friction: opts.closed ? 0.3 : 0.62,
      damping: 0.20,
      iters: 4,
      selfRing: 1,
      selfTri: true,
    },
  );
  applyFlatRest(cloth, mesh.uv, mesh.T, mesh.n);
  cloth.setIsoBend(mesh.uv, isCoat ? 0.024 : 0.020, 9.8);

  // Anchor only the center-back nape vertices so shoulders drape naturally onto the body/shirt without floating
  for (let i = 0; i < mesh.n; i++) {
    if (mesh.side[i] === -1 && mesh.kind[i] === 'neck' && Math.abs(mesh.uv[i * 2]) <= neckOpenX * 0.65) {
      cloth.pin[i] = 1;
    }
  }

  const s0 = new Float32Array(cloth.L.length);
  for (let e = 0; e < cloth.L.length; e++) {
    const a = cloth.E[e * 2], b = cloth.E[e * 2 + 1];
    const placedL = Math.hypot(P0[a * 3] - P0[b * 3], P0[a * 3 + 1] - P0[b * 3 + 1], P0[a * 3 + 2] - P0[b * 3 + 2]);
    s0[e] = Math.max(0.85, Math.min(1.45, placedL / (cloth.L[e] || 1e-6)));
  }

  const buttonUp = (x: Float32Array, much: number): void => {
    for (const [a, b] of pairs) {
      const to = [0.0025, 0.5 * (x[a * 3 + 1] + x[b * 3 + 1]), 0.5 * (x[a * 3 + 2] + x[b * 3 + 2])];
      for (let d = 0; d < 3; d++) {
        x[a * 3 + d] += (to[d] - x[a * 3 + d]) * much;
        x[b * 3 + d] += ((d ? to[d] : -to[d]) - x[b * 3 + d]) * much;
      }
    }
  };

  const legs = buildLegColumn(field, hemY - 0.08, yRef - 0.1, 0.012, crotchY);
  const settleSecs = opts.settleSecs ?? (isCoat ? 1.10 : 0.95);
  const frames = Math.round(settleSecs * 60);
  const substeps = 12;

  for (let f = 0; f < frames; f++) {
    const t = f / 60;
    const k = Math.min(1, t / 0.35);
    for (let e = 0; e < cloth.L.length; e++) cloth.size[e] = s0[e] + (1 - s0[e]) * k;
    for (let s = 0; s < substeps; s++) {
      cloth.step(1 / (60 * substeps), {
        gravity: [0, -9.8 * k, 0],
        sdf: field,
        floorY: 0.008,
        steps: 1,
        selfHit: t > 0.25 && s === substeps - 1,
      });
      keepOffLegs(cloth, legs, 0.014);
      buttonUp(cloth.x, 1);
    }
    if (f < 6) {
      for (let i = 0; i < cloth.v.length; i++) cloth.v[i] *= 0.25;
    }
  }

  const tipR = Math.max(0.040, h * 1.55);
  const finalClear = isCoat ? 0.0145 : 0.012;
  field.pushOut(cloth.x, finalClear);
  field.exactOut(cloth.x, finalClear);
  for (let k = 0; k < 4 && field.tipsOut(cloth.x, finalClear, tipR); k++) {
    field.pushOut(cloth.x, finalClear);
    field.exactOut(cloth.x, finalClear);
  }
  const crossings = smoothCrumples(field, cloth.x, mesh.T, finalClear);
  fairClothSurface(field, cloth.x, mesh.T, cloth.pin, 2, 0.30, finalClear - 0.001);
  field.pushOut(cloth.x, finalClear);
  if (opts.bare) {
    matchHalves(cloth.x, mesh);
    field.pushOut(cloth.x, finalClear);
    buttonUp(cloth.x, 1);
  }

  // The body-distance field can put the two shoulder seams on opposite
  // sides of its crest. Measure the actual shirt, keeping the collar and
  // open front free, and feather the missing clearance down each panel.
  const shirt = opts.shirt ?? opts.underLayer?.positions;
  if (shirt) {
    const crest = (points: Float32Array, x: number) => {
      let high = -Infinity;
      for (let j = 0; j < points.length; j += 3) {
        if (Math.abs(points[j] - x) < h) high = Math.max(high, points[j + 1]);
      }
      return high;
    };
    const lifts = new Float32Array(cloth.n);
    for (const sign of [-1, 1]) {
      for (let x = neckOpenX; x < shHalfX + h; x += h) {
        const outerY = crest(cloth.x, sign * x);
        const innerY = crest(shirt, sign * x);
        if (!Number.isFinite(outerY) || innerY < shoulderY) continue;
        const gap = Math.min(0.025 * H, innerY + finalClear - outerY);
        if (gap <= 0) continue;
        for (let i = 0; i < cloth.n; i++) {
          const dx = (sign * cloth.x[3 * i] - x) / (2 * h);
          const dy = (cloth.x[3 * i + 1] - outerY) / (0.075 * H);
          lifts[i] = Math.max(lifts[i], gap * Math.exp(-dx * dx - dy * dy));
        }
      }
    }
    for (let i = 0; i < cloth.n; i++) cloth.x[3 * i + 1] += lifts[i];
  }
  // The field rounds off what is beneath, so a waistcoat at the shoulder blades could still come through.
  if (opts.under) clearInnerLayers(cloth.x, mesh.T, mergeSurfaces(opts.under.map((g) => contactSurface(g.positions, g.indices))), 0.005, true);

  let packed = packTwoPanelsV2(cloth.x, mesh.T, mesh.uv, mesh.side, {
    sleeveStart: isCoat ? sleeveStart : 0,
    sleeveMinY: armholeY - 0.015,
    sleeveSide: sleeveInfo?.side,
  });
  if (isCoat && !opts.bare) {
    packed = appendFoldedCollarAndLapels(packed, field, [0, neckBaseY, L.trunkMidChest[1]], H, {
      neckMinY: shoulderInnerY - 0.045 * H,
      neckMaxY: neckBaseY + 0.045 * H,
      collarStand: 0.011 * H,
      collarWidth: 0.042 * H,
      foldDownRatio: 0.90,
      addLapels: true,
      coatPattern: mesh,
      lapelMinY: lapelBreakY - 0.015 * H,
      lapelWidth: 0.044 * H,
    });
  }
  const normals = computeNormals(packed.P, packed.T);
  const strain95 = flatStrain95(cloth.x, mesh.T, mesh.uv, mesh.n, null);
  const insideCount = field.insideCount(cloth.x, 0.001);

  let coverage: GarmentCoverageReport | undefined;
  if (opts.runCoverage !== false) {
    coverage = inspectGarmentCoverage({ P: bodyP, T: bodyTris }, { P: packed.P, T: packed.T }, `garment.${opts.style}`);
  }

  return {
    name: `garment.${opts.style}`,
    kind: opts.style,
    positions: packed.P,
    // A sleeveless vest must not follow the biceps up when the wearer waves.
    weightMode: isCoat ? 'all' : 'torso',
    sleeveSide: packed.sleeveSide,
    normals,
    uvs: packed.U,
    uvsV1: packed.Uv1,
    indices: packed.T,
    panelSide: packed.panelSide,
    uvScale: packed.scale,
    ...(pairs.length ? { closure: pairs } : {}),
    beltBandY: null,
    stats: {
      verts: packed.P.length / 3,
      tris: packed.T.length / 3,
      drapeMs: Math.round(performance.now() - t0),
      strain95: Number(strain95.toFixed(4)),
      insideCount,
      selfCrossings: crossings,
      coverage,
    },
  };
}

// ── Track 1 Garment: Work Apron (Chest Bib + Skirt + Neck/Waist Ties) ────────

export interface ApronPatternOptions {
  fit?: number;
  hemLength?: number;
  hemFlare?: number;
  edgeLength?: number;
  settleSecs?: number;
  field?: BodyField;
  underLayer?: { positions: Float32Array; thickness?: number };
  runCoverage?: boolean;
}

/**
 * Draft and drape a front work apron (chest bib + waist-to-knee skirt + stitched neck halter
 * loop and waist back-tie band) stacked cleanly over shirts/trousers via `BodyField.addLayer`.
 */
export function drapePatternApron(
  morph: MorphEvaluation,
  bodyTris: Uint16Array | Uint32Array,
  opts: ApronPatternOptions = {},
): DrapedGarmentResult {
  const t0 = performance.now();
  const bodyP = morph.skinPositions;
  const lm = morph.landmarks;
  const hemLength = Math.max(-0.22, Math.min(0.28, opts.hemLength ?? 0));
  const hemFlare = Math.max(-0.25, Math.min(0.65, opts.hemFlare ?? 0.06));
  const h = opts.edgeLength ?? 0.026;

  const field = opts.field ?? new BodyField(bodyP, bodyTris, 0.018, 0.14);
  if (opts.underLayer) {
    field.addLayer(opts.underLayer.positions, opts.underLayer.thickness ?? 0.010, 0.020);
    field.smoothLayers(0.65);
  }

  const L = detectBodyLandmarks(field, morph);
  const H = L.H;
  const regions = morph.topology.regions;
  const torsoBounds = measureTorsoBounds(bodyP, regions);
  const neckBaseY = Math.min(torsoBounds ? torsoBounds.maxY : L.neckY, lm.neck[1] - 0.014 * H);
  const shoulderY = (lm.shoulderL[1] + lm.shoulderR[1]) * 0.5;
  const armpitY = Math.max(L.crotchY + 0.24 * H, Math.min(L.armpitY, shoulderY - 0.055 * H));
  const waistY = Math.max(L.crotchY + 0.11 * H, Math.min(armpitY - 0.09 * H, L.waistY));
  const bustY = (lm.breastL[1] + lm.breastR[1]) * 0.5;
  const kneeY = (lm.kneeL[1] + lm.kneeR[1]) * 0.5;

  const bibTopY = Math.min(neckBaseY - 0.042 * H, Math.max(bustY + 0.055 * H, armpitY - 0.015 * H));
  const baseHemY = Math.max(kneeY + 0.020 * H, L.crotchY - 0.15 * H);
  const hemY = hemLength === 0
    ? baseHemY
    : Math.max(L.ly + 0.08 * H, Math.min(waistY - 0.08 * H, baseHemY - hemLength));

  const waistSec = sectionAt(field, waistY, 0.010, 0.14);
  const waistHalfX = waistSec ? Math.max(0.115 * H, (perim(waistSec.hull) / 4) * 1.05) : L.trunkHalfArmpit * 0.94;
  const bibHalfTop = Math.min(waistHalfX * 0.72, L.trunkHalfArmpit * 0.62);
  const bibHalfBot = Math.min(waistHalfX * 0.82, L.trunkHalfArmpit * 0.70);
  const skirtHalfTop = waistHalfX * 1.04;
  const skirtHalfHem = skirtHalfTop * (1.06 * Math.max(0.80, 1 + hemFlare));

  // Build 2D apron front panel polygon (CCW)
  const rawPts: Pt2[] = [
    [-skirtHalfHem, hemY],
    [skirtHalfHem, hemY],
    [skirtHalfTop, waistY],
    [bibHalfBot, waistY + 0.025 * H],
    [bibHalfTop, bibTopY],
    [-bibHalfTop, bibTopY],
    [-bibHalfBot, waistY + 0.025 * H],
    [-skirtHalfTop, waistY],
  ];
  const boundary: Pt2[] = [];
  for (let i = 0; i < rawPts.length; i++) {
    const a = rawPts[i], b = rawPts[(i + 1) % rawPts.length];
    const dist = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const steps = Math.max(1, Math.round(dist / h));
    for (let s = 0; s < steps; s++) {
      boundary.push([a[0] + ((b[0] - a[0]) * s) / steps, a[1] + ((b[1] - a[1]) * s) / steps]);
    }
  }
  const interior = lattice(boundary, h, 17);
  const tris2D = meshPanel(boundary, interior, boundary);
  const all2D: Pt2[] = [...boundary, ...interior];
  const nVerts = all2D.length;

  // Composite SDF front envelope scan (same non-reentrant strategy as drapePatternTabard)
  const ridgeZ = L.trunkMidChest[1];
  const sBuf = [0, 0, 0, 0];
  const fBuf = [0, 0, 0, 0];
  const compDist = (px: number, py: number, pz: number): number => {
    if (!field.sample(px, py, pz, sBuf)) return Infinity;
    field.sample(px, py, pz, fBuf, field.F);
    return sBuf[0] - fBuf[0];
  };
  const nRows = 44;
  const zFrontRow = new Float32Array(nRows);
  const ySpan = Math.max(1e-4, bibTopY - hemY);
  const zMaxScan = Math.min(field.lo[2] + (field.nz - 1) * field.cs - 0.004, ridgeZ + 0.42);
  for (let r = 0; r < nRows; r++) {
    const y = hemY + (r / (nRows - 1)) * ySpan;
    const hw = y >= waistY ? bibHalfBot : skirtHalfTop;
    let zf = ridgeZ + 0.06;
    for (let sx = -4; sx <= 4; sx++) {
      const x = (sx / 4) * hw;
      for (let z = zMaxScan; z >= ridgeZ - 0.04; z -= 0.008) {
        if (compDist(x, y, z) <= 0.015) {
          if (z > zf) zf = z;
          break;
        }
      }
    }
    zFrontRow[r] = zf;
  }
  for (let r = nRows - 2; r >= 0; r--) {
    zFrontRow[r] = Math.max(zFrontRow[r], zFrontRow[r + 1] - 0.002);
  }

  // Place apron smoothly curved around the front half of the torso/hips
  // The flat half-width is a quarter circumference. At the waist ties
  // it must follow the body arc or the pinned corners hold the belt out.
  const waistHull = waistSec && inflateHull(waistSec.hull, 0.024);
  const tieArc = waistHull && splitArcs(waistHull.pts, waistHull.cz);
  const P0 = new Float32Array(nVerts * 3);
  const uvFlat = new Float64Array(nVerts * 2);
  const sideArr = new Int8Array(nVerts);
  for (let i = 0; i < nVerts; i++) {
    const u = all2D[i][0];
    const y = all2D[i][1];
    uvFlat[i * 2] = u;
    uvFlat[i * 2 + 1] = y;
    sideArr[i] = 1;
    const rf = Math.max(0, Math.min(nRows - 1, ((y - hemY) / ySpan) * (nRows - 1)));
    const r0 = Math.floor(rf), r1 = Math.min(nRows - 1, r0 + 1), rt = rf - r0;
    const zFront = zFrontRow[r0] * (1 - rt) + zFrontRow[r1] * rt + 0.012;
    const wRef = Math.max(0.08, y >= waistY ? skirtHalfTop : skirtHalfHem);
    const theta = (u / wRef) * 0.92; // wrap ~53 deg around each hip side
    const rx = Math.max(0.09, waistHalfX * 1.06);
    const rz = Math.max(0.08, zFront - ridgeZ);
    const px = Math.sin(theta) * rx * (Math.abs(u) / Math.max(Math.abs(Math.sin(theta) * rx), 1e-4) * 0.32 + 0.68);
    const pz = ridgeZ + Math.cos(theta) * rz;
    P0[i * 3] = Math.abs(u) < 1e-5 ? 0 : Math.sign(u) * Math.min(Math.abs(u), Math.abs(px));
    P0[i * 3 + 1] = y;
    P0[i * 3 + 2] = pz;
    if (tieArc) {
      const d = Math.abs(y - waistY) / H;
      const t = Math.max(0, Math.min(1, (0.10 - d) / 0.08));
      const weight = t * t * (3 - 2 * t);
      const [x, z] = alongArc(tieArc.front, tieArc.fl, 0.5 + 0.47 * u / skirtHalfTop);
      P0[i * 3] += (x - P0[i * 3]) * weight;
      P0[i * 3 + 2] += (z - pz) * weight;
    }
  }

  const T = new Uint32Array(tris2D.length * 3);
  for (let k = 0; k < tris2D.length; k++) {
    T[k * 3] = tris2D[k][0];
    T[k * 3 + 1] = tris2D[k][1];
    T[k * 3 + 2] = tris2D[k][2];
  }

  const cloth = new Cloth(
    { P: P0, tris: T },
    {
      bend: 0.55,
      gap: 0.008,
      friction: 0.45,
      damping: 0.20,
      iters: 4,
      selfRing: 1,
      selfTri: false,
    },
  );
  applyFlatRest(cloth, uvFlat, T, nVerts);
  cloth.setIsoBend(uvFlat, 0.018, 9.8);

  // Pin bib upper corners + waist-tie anchor edges so apron hangs cleanly from neck & waist ties
  for (let i = 0; i < nVerts; i++) {
    const u = all2D[i][0], y = all2D[i][1];
    if (y >= bibTopY - h * 0.9 && Math.abs(u) >= bibHalfTop - h * 1.4) {
      cloth.pin[i] = 1;
    }
    if (Math.abs(y - waistY) <= h * 0.95 && Math.abs(u) >= skirtHalfTop - h * 1.5) {
      cloth.pin[i] = 1;
    }
  }

  const legs = buildLegColumn(field, hemY - 0.08, waistY - 0.06, 0.012, L.crotchY);
  const frames = Math.round((opts.settleSecs ?? 0.90) * 60);
  const substeps = 10;
  for (let f = 0; f < frames; f++) {
    const k = Math.min(1, f / 20);
    for (let s = 0; s < substeps; s++) {
      cloth.step(1 / (60 * substeps), {
        gravity: [0, -9.8 * k, 0],
        sdf: field,
        floorY: 0.008,
        steps: 1,
        selfHit: false,
      });
      keepOffLegs(cloth, legs, 0.014);
    }
  }

  field.pushOut(cloth.x, 0.011);
  field.exactOut(cloth.x, 0.011);
  const crossings = smoothCrumples(field, cloth.x, T, 0.011);
  fairClothSurface(field, cloth.x, T, cloth.pin, 2, 0.25, 0.010);

  // Build canonical front UVs in left half [0.02..0.48] and place straps in right half [0.54..0.96]
  let uMin = Infinity, uMax = -Infinity, vMin = Infinity, vMax = -Infinity;
  for (let i = 0; i < nVerts; i++) {
    uMin = Math.min(uMin, uvFlat[i * 2]);
    uMax = Math.max(uMax, uvFlat[i * 2]);
    vMin = Math.min(vMin, uvFlat[i * 2 + 1]);
    vMax = Math.max(vMax, uvFlat[i * 2 + 1]);
  }
  const span = Math.max(uMax - uMin, vMax - vMin, 1e-4);
  const scale = 0.44 / span;
  const apronP: number[] = Array.from(cloth.x);
  const apronU: number[] = [];
  const apronSide: number[] = [];
  for (let i = 0; i < nVerts; i++) {
    apronU.push(0.03 + (uvFlat[i * 2] - uMin) * scale, 0.04 + (uvFlat[i * 2 + 1] - vMin) * scale);
    apronSide.push(1);
  }
  const apronT: number[] = Array.from(T);

  // Append stitched ribbon straps: (1) waist back-tie band around waistY, (2) neck halter loop
  const addRibbon = (pts: [number, number, number][], halfW: number, uvX0: number, uvX1: number) => {
    const base = apronP.length / 3;
    for (let k = 0; k < pts.length; k++) {
      const p = pts[k];
      const prev = pts[Math.max(0, k - 1)];
      const next = pts[Math.min(pts.length - 1, k + 1)];
      const tx = next[0] - prev[0], ty = next[1] - prev[1], tz = next[2] - prev[2];
      // Ribbon normal points roughly radially outward from body centerline
      let nx = p[0], ny = 0, nz = p[2] - ridgeZ;
      const nl = Math.hypot(nx, ny, nz) || 1;
      nx /= nl; nz /= nl;
      // Binormal = tangent x normal
      let bx = ty * nz - tz * ny;
      let by = tz * nx - tx * nz;
      let bz = tx * ny - ty * nx;
      const bl = Math.hypot(bx, by, bz) || 1;
      bx /= bl; by /= bl; bz /= bl;
      const tv = k / Math.max(1, pts.length - 1);
      apronP.push(p[0] - bx * halfW, p[1] - by * halfW, p[2] - bz * halfW);
      apronU.push(uvX0, 0.08 + 0.84 * tv);
      apronSide.push(-1);
      apronP.push(p[0] + bx * halfW, p[1] + by * halfW, p[2] + bz * halfW);
      apronU.push(uvX1, 0.08 + 0.84 * tv);
      apronSide.push(-1);
    }
    for (let k = 0; k < pts.length - 1; k++) {
      const a0 = base + k * 2, a1 = a0 + 1, b0 = a0 + 2, b1 = a0 + 3;
      apronT.push(a0, b0, a1, a1, b0, b1);
    }
  };

  // 1. Waist tie band wrapping snugly from right hip edge around the lower back (-Z) to left hip edge.
  // Ray-march strictly onto the composite SDF (body + under-shirt/skirt) at ~4 mm clearance so the
  // back tie hugs the lumbar back cleanly (especially in Low LOD) instead of floating 3–4 cm behind.
  const waistCenterZ =
    waistSec && waistSec.hull.length > 0
      ? waistSec.hull.reduce((sum, pt) => sum + pt[1], 0) / waistSec.hull.length
      : ridgeZ;
  let rightAnchor: [number, number, number] = [waistHalfX, waistY, waistCenterZ];
  let leftAnchor: [number, number, number] = [-waistHalfX, waistY, waistCenterZ];
  let bestR = -Infinity, bestL = Infinity;
  for (let i = 0; i < nVerts; i++) {
    const py = cloth.x[i * 3 + 1];
    if (Math.abs(py - waistY) > h * 1.2) continue;
    const px = cloth.x[i * 3], pz = cloth.x[i * 3 + 2];
    if (px > bestR) { bestR = px; rightAnchor = [px, py, pz]; }
    if (px < bestL) { bestL = px; leftAnchor = [px, py, pz]; }
  }
  const angStart = Math.atan2(rightAnchor[2] - waistCenterZ, rightAnchor[0]); // near 0 (+X side)
  const rawEnd = Math.atan2(leftAnchor[2] - waistCenterZ, leftAnchor[0]);     // near +/-PI (-X side)
  const angEnd = rawEnd > 0 ? rawEnd - Math.PI * 2 : rawEnd;                  // sweep negatively through -PI/2 (back -Z)
  const nWaistSegs = 24;
  // Cap ray-march strictly inside torso waist radius so hanging sleeves/forearms at waistY are never hit
  const rScanMax = Math.min(0.20 * (H / 1.68), Math.max(Math.abs(rightAnchor[0]), Math.abs(leftAnchor[0]), waistHalfX) * 1.12);
  const waistRadii = new Float64Array(nWaistSegs + 1);
  const waistAngles = new Float64Array(nWaistSegs + 1);
  for (let k = 0; k <= nWaistSegs; k++) {
    const t = k / nWaistSegs;
    const ang = angStart + (angEnd - angStart) * t;
    waistAngles[k] = ang;
    if (k === 0) {
      waistRadii[k] = Math.hypot(rightAnchor[0], rightAnchor[2] - waistCenterZ);
      continue;
    }
    if (k === nWaistSegs) {
      waistRadii[k] = Math.hypot(leftAnchor[0], leftAnchor[2] - waistCenterZ);
      continue;
    }
    const dx = Math.cos(ang), dz = Math.sin(ang);
    // Ray-march inward from torso envelope to hug the actual composite surface (body + under-shirt/skirt)
    let rBest = 0.05;
    let hit = false;
    for (let r = rScanMax; r >= 0.035; r -= 0.002) {
      if (compDist(dx * r, waistY, waistCenterZ + dz * r) <= 0.003) {
        rBest = Math.min(rScanMax, r + 0.004);
        hit = true;
        break;
      }
    }
    if (!hit) rBest = Math.min(rScanMax, waistHalfX * 0.65);
    waistRadii[k] = rBest;
  }
  // Smooth the waist tie band gently along the back arc while clamping strictly outside the composite surface
  for (let pass = 0; pass < 2; pass++) {
    const nextR = Float64Array.from(waistRadii);
    for (let k = 1; k < nWaistSegs; k++) {
      const avg = 0.25 * waistRadii[k - 1] + 0.5 * waistRadii[k] + 0.25 * waistRadii[k + 1];
      const dx = Math.cos(waistAngles[k]), dz = Math.sin(waistAngles[k]);
      nextR[k] = compDist(dx * avg, waistY, waistCenterZ + dz * avg) >= 0.0025 ? avg : Math.max(avg, waistRadii[k]);
    }
    waistRadii.set(nextR);
  }
  const waistRingPts: [number, number, number][] = [];
  for (let k = 0; k <= nWaistSegs; k++) {
    if (k === 0) waistRingPts.push(rightAnchor);
    else if (k === nWaistSegs) waistRingPts.push(leftAnchor);
    else {
      const dx = Math.cos(waistAngles[k]), dz = Math.sin(waistAngles[k]);
      waistRingPts.push([dx * waistRadii[k], waistY, waistCenterZ + dz * waistRadii[k]]);
    }
  }
  addRibbon(waistRingPts, 0.013 * H, 0.56, 0.68);

  // 2. Neck halter loop arching cleanly from draped bib top-right around the nape to draped bib top-left
  let bibRight: [number, number, number] = [bibHalfTop, bibTopY, zFrontRow[nRows - 1] + 0.010];
  let bibLeft: [number, number, number] = [-bibHalfTop, bibTopY, zFrontRow[nRows - 1] + 0.010];
  let bestBibR = -Infinity, bestBibL = Infinity;
  for (let i = 0; i < nVerts; i++) {
    if (all2D[i][1] < bibTopY - h * 1.1) continue;
    const px = cloth.x[i * 3], py = cloth.x[i * 3 + 1], pz = cloth.x[i * 3 + 2];
    if (px > bestBibR) { bestBibR = px; bibRight = [px, py, pz]; }
    if (px < bestBibL) { bestBibL = px; bibLeft = [px, py, pz]; }
  }
  const neckLoopPts: [number, number, number][] = [];
  const nNeckSegs = 20;
  const neckR = Math.max(0.056 * H, L.neckHalf + 0.014 * H);
  for (let k = 0; k <= nNeckSegs; k++) {
    const t = k / nNeckSegs;
    let px: number, py: number, pz: number;
    if (t < 0.30) {
      const u = t / 0.30;
      px = bibRight[0] * (1 - u) + neckR * u;
      py = bibRight[1] * (1 - u) + (neckBaseY + 0.008 * H) * u;
      pz = bibRight[2] * (1 - u) + (ridgeZ + 0.008 * H) * u;
    } else if (t <= 0.70) {
      const u = (t - 0.30) / 0.40;
      const ang = -u * Math.PI; // right neck -> back nape (-Z) -> left neck
      px = Math.cos(ang) * neckR;
      py = neckBaseY + 0.010 * H + Math.sin(u * Math.PI) * 0.006 * H;
      pz = ridgeZ + Math.sin(ang) * neckR * 0.92;
    } else {
      const u = (t - 0.70) / 0.30;
      px = -neckR * (1 - u) + bibLeft[0] * u;
      py = (neckBaseY + 0.008 * H) * (1 - u) + bibLeft[1] * u;
      pz = (ridgeZ + 0.008 * H) * (1 - u) + bibLeft[2] * u;
    }
    // Gently pull front/side neck strap points inward toward chest/clavicle so the halter never floats forward
    if (k > 0 && k < nNeckSegs && pz > ridgeZ) {
      for (let step = 0; step < 10 && compDist(px, py, pz) > 0.007; step++) {
        pz -= 0.003;
      }
    }
    neckLoopPts.push([px, py, pz]);
  }
  addRibbon(neckLoopPts, 0.010 * H, 0.74, 0.84);

  const outP = new Float32Array(apronP);
  // Push newly added strap vertices cleanly outside BodyField (tight 5mm clearance so straps hug shirt/back)
  const strapSlice = outP.subarray(nVerts * 3);
  field.pushOut(strapSlice, 0.0055);
  field.exactOut(strapSlice, 0.005);

  const outU = new Float32Array(apronU);
  const outSide = new Int8Array(apronSide);
  const outT = new Uint32Array(apronT);
  const normals = computeNormals(outP, outT);
  const strain95 = flatStrain95(cloth.x, T, uvFlat, nVerts, null);
  const insideCount = field.insideCount(cloth.x, 0.001);

  let coverage: GarmentCoverageReport | undefined;
  if (opts.runCoverage !== false) {
    coverage = inspectGarmentCoverage({ P: bodyP, T: bodyTris }, { P: outP, T: outT }, 'garment.apron');
  }

  return {
    name: 'garment.apron',
    kind: 'apron',
    positions: outP,
    normals,
    uvs: outU,
    indices: outT,
    panelSide: outSide,
    weightMode: 'torso',
    uvScale: scale,
    beltBandY: [waistY - 0.018 * H, waistY + 0.018 * H],
    stats: {
      verts: outP.length / 3,
      tris: outT.length / 3,
      drapeMs: Math.round(performance.now() - t0),
      strain95: Number(strain95.toFixed(4)),
      insideCount,
      selfCrossings: crossings,
      coverage,
    },
  };
}

// ── 4. Visible Tailored Waist Belt / Cloth Sash ──────────────────────────────

function hullRayRadius(hull: Pt2[], cx: number, cz: number, dx: number, dz: number): number {
  let bestR = 0.04;
  for (let e = 0; e < hull.length; e++) {
    const a = hull[e], b = hull[(e + 1) % hull.length];
    const ex = b[0] - a[0], ez = b[1] - a[1];
    const det = dx * (-ez) - dz * (-ex);
    if (Math.abs(det) < 1e-10) continue;
    const rx = a[0] - cx, rz = a[1] - cz;
    const t = (rx * (-ez) - rz * (-ex)) / det;
    const s = (dx * rz - dz * rx) / det;
    if (t > 0 && s >= -1e-4 && s <= 1 + 1e-4 && t > bestR) bestR = t;
  }
  return bestR;
}

export function buildPatternBelt(
  morph: MorphEvaluation,
  field: BodyField,
  style: 'cinched' | 'sash',
  beltBandY: [number, number] | null,
  worn: readonly Pick<DrapedGarmentResult, 'positions' | 'indices'>[] = [],
  quality: HumanQuality = 'medium',
): DrapedGarmentResult {
  const t0 = performance.now();
  const L = detectBodyLandmarks(field, morph);
  const H = L.H;
  const lm = morph.landmarks;
  const regions = morph.topology.regions;
  const bodyP = morph.skinPositions;
  const bustY = (lm.breastL[1] + lm.breastR[1]) * 0.5;
  const centerY = beltBandY
    ? (beltBandY[0] + beltBandY[1]) * 0.5
    : Math.max(L.crotchY + 0.08 * H, Math.min(L.waistY, bustY - 0.068 * H));

  const isSash = style === 'sash';
  const bandHalfH = (isSash ? 0.019 : 0.013) * H;
  // A strap lies flat: together with its clearance it stays inside the gap kept between clothes, so a coat hangs
  // over it as if it were not there.
  const thick = isSash ? 0.003 : 0.0028;
  const clearance = quality === 'low' ? 0.0025 : 0.0015;

  const nSeg = quality === 'low' ? 32 : quality === 'high' ? 72 : 52;
  const nRings = 5; // bottom inner, bottom outer, mid outer, top outer, top inner (contoured beveled strip)
  const ringProfile: [number, number][] = [
    [-bandHalfH, 0.0],
    [-bandHalfH * 0.82, thick * 0.85],
    [0, thick],
    [bandHalfH * 0.82, thick * 0.85],
    [bandHalfH, 0.0],
  ];

  // Cut through the body and the clothes at the height of each ring. Points near that height are not enough: on a
  // flared hem they sit centimeters further out than the cloth under the belt, which left it standing off like a hoop.
  let torsoMaxX = 0;
  for (let v = 0; v < regions.length; v++) {
    if (regions[v] === 0 && Math.abs(bodyP[v * 3 + 1] - centerY) < bandHalfH + 0.02) torsoMaxX = Math.max(torsoMaxX, Math.abs(bodyP[v * 3]));
  }
  const xGate = (torsoMaxX || 0.09 * H) + 0.055;
  const onTrunk = (v: number) => regions[v] === 0 || regions[v] === 7 || regions[v] === 8;
  const trunk: number[] = [], bodyTris = morph.topology.skinTri;
  for (let f = 0; f < bodyTris.length; f += 3) if (onTrunk(bodyTris[f]) && onTrunk(bodyTris[f + 1]) && onTrunk(bodyTris[f + 2])) trunk.push(bodyTris[f], bodyTris[f + 1], bodyTris[f + 2]);
  const layers = [{ positions: bodyP, indices: Uint32Array.from(trunk) }, ...worn];
  const sliceAtY = (yRing: number): { cx: number; cz: number; radii: Float32Array } => {
    const pts: Pt2[] = [];
    for (const { positions: p, indices: t } of layers) {
      for (let f = 0; f < t.length; f += 3) {
        for (let k = 0; k < 3; k++) {
          const a = t[f + k] * 3, b = t[f + ((k + 1) % 3)] * 3, da = p[a + 1] - yRing, db = p[b + 1] - yRing;
          if (da * db > 0 || da === db) continue;
          const at = da / (da - db), x = p[a] + (p[b] - p[a]) * at;
          if (Math.abs(x) <= xGate) pts.push([x, p[a + 2] + (p[b + 2] - p[a + 2]) * at]);
        }
      }
    }
    // Pulled tight, a strap bridges the hollows.
    const hull = hull2(pts.length >= 3 ? pts : [[-0.12, -0.09], [0.12, -0.09], [0, 0.12]]);
    const xs = hull.map((q) => q[0]), zs = hull.map((q) => q[1]);
    const cx = (Math.min(...xs) + Math.max(...xs)) / 2, cz = (Math.min(...zs) + Math.max(...zs)) / 2;
    const radii = Float32Array.from({ length: nSeg }, (_, i) => {
      const ang = (i / nSeg) * Math.PI * 2;
      return hullRayRadius(hull, cx, cz, Math.sin(ang), Math.cos(ang)) + clearance;
    });
    return { cx, cz, radii };
  };

  const ringSlices = ringProfile.map(([dy]) => sliceAtY(centerY + dy));
  const midSlice = ringSlices[2];
  const cx = midSlice.cx, cz = midSlice.cz;

  const pos: number[] = [];
  const uv: number[] = [];
  const tris: number[] = [];

  for (let r = 0; r < nRings; r++) {
    const [dy, dr] = ringProfile[r];
    const sl = ringSlices[r];
    const vCoord = r / (nRings - 1);
    for (let i = 0; i <= nSeg; i++) {
      const idx = i % nSeg;
      const ang = (idx / nSeg) * Math.PI * 2;
      const rad = sl.radii[idx] + dr;
      pos.push(sl.cx + Math.sin(ang) * rad, centerY + dy, sl.cz + Math.cos(ang) * rad);
      uv.push(i / nSeg, 0.05 + vCoord * 0.70);
    }
  }

  const stride = nSeg + 1;
  for (let r = 0; r < nRings - 1; r++) {
    for (let i = 0; i < nSeg; i++) {
      const a = r * stride + i;
      const b = a + 1;
      const c = (r + 1) * stride + i;
      const d = c + 1;
      tris.push(a, b, d, a, d, c);
    }
  }

  // Add a crisp beveled front buckle plate for leather belts ('cinched')
  if (!isSash) {
    const frontR = Math.max(...ringSlices.map((sl) => sl.cz + sl.radii[0])) - cz + thick;
    const bw = 0.022 * H;
    const bh = bandHalfH * 1.24;
    const bd = 0.003;
    const z0 = cz + frontR - 0.002;
    const z1 = cz + frontR + bd;
    const base = pos.length / 3;
    const boxVerts: [number, number, number, number, number][] = [
      [cx - bw, centerY - bh, z0, 0.1, 0.80],
      [cx + bw, centerY - bh, z0, 0.3, 0.80],
      [cx + bw, centerY + bh, z0, 0.3, 0.96],
      [cx - bw, centerY + bh, z0, 0.1, 0.96],
      [cx - bw * 0.86, centerY - bh * 0.86, z1, 0.12, 0.82],
      [cx + bw * 0.86, centerY - bh * 0.86, z1, 0.28, 0.82],
      [cx + bw * 0.86, centerY + bh * 0.86, z1, 0.28, 0.94],
      [cx - bw * 0.86, centerY + bh * 0.86, z1, 0.12, 0.94],
    ];
    for (const [x, y, z, u, v] of boxVerts) { pos.push(x, y, z); uv.push(u, v); }
    const q = (a: number, b: number, c: number, d: number) => {
      tris.push(base + a, base + b, base + c, base + a, base + c, base + d);
    };
    q(4, 5, 6, 7); // front face
    q(0, 1, 5, 4); // bottom bevel
    q(3, 7, 6, 2); // top bevel
    q(0, 4, 7, 3); // left bevel
    q(1, 2, 6, 5); // right bevel
  }

  const P = new Float32Array(pos);
  const T = new Uint32Array(tris);
  const U = new Float32Array(uv);
  const normals = computeNormals(P, T);

  return {
    name: 'garment.belt',
    kind: 'belt',
    positions: P,
    normals,
    uvs: U,
    indices: T,
    panelSide: new Int8Array(P.length / 3),
    weightMode: 'torso',
    uvScale: 1,
    beltBandY: [centerY - bandHalfH, centerY + bandHalfH],
    stats: {
      verts: P.length / 3,
      tris: T.length / 3,
      drapeMs: Math.round(performance.now() - t0),
      strain95: 0,
      insideCount: 0,
      selfCrossings: 0,
    },
  };
}

// ── 5. Tailored RPG Leather Riding Boots ─────────────────────────────────────

export interface BootPatternOptions {
  style?: 'riding-boots' | 'boots' | 'sneakers';
  bootHeight?: number;
  bootCuffHeight?: number;
  bootFlare?: number;
  quality?: HumanQuality;
  /** Optional under-layer trouser/breeches positions so boots clear tucked cloth. */
  underLayer?: Float32Array;
}

function sampleRingFromHull(hull: Pt2[], cx: number, cz: number, nSeg: number, inflate: number): Pt2[] {
  const rawR = new Float32Array(nSeg);
  for (let i = 0; i < nSeg; i++) {
    const ang = (i / nSeg) * Math.PI * 2;
    rawR[i] = hullRayRadius(hull, cx, cz, Math.sin(ang), Math.cos(ang)) + inflate;
  }
  // Smooth angularly while NEVER shrinking inward below rawR (prevents shin/toe poke-through)
  const smR = new Float32Array(rawR);
  for (let pass = 0; pass < 2; pass++) {
    const tmp = new Float32Array(smR);
    for (let i = 0; i < nSeg; i++) {
      const p = tmp[(i - 1 + nSeg) % nSeg], c = tmp[i], n = tmp[(i + 1) % nSeg];
      smR[i] = Math.max(rawR[i], 0.22 * p + 0.56 * c + 0.22 * n);
    }
  }
  const out: Pt2[] = [];
  for (let i = 0; i < nSeg; i++) {
    const ang = (i / nSeg) * Math.PI * 2;
    out.push([cx + Math.sin(ang) * smR[i], cz + Math.cos(ang) * smR[i]]);
  }
  return out;
}

export function buildPatternBoots(
  morph: MorphEvaluation,
  opts: BootPatternOptions = {},
): DrapedGarmentResult {
  const t0 = performance.now();
  const bodyP = morph.skinPositions;
  const lm = morph.landmarks;
  const regions = morph.topology.regions;
  const H = morph.heightM;

  const style = opts.style ?? 'riding-boots';
  const isSneakers = style === 'sneakers';
  const isStandardBoots = style === 'boots';
  const bootHeight = Math.max(0.55, Math.min(1.22, opts.bootHeight ?? 1.0));
  const cuffFrac = isSneakers || isStandardBoots ? 0 : Math.max(0, Math.min(0.38, opts.bootCuffHeight ?? 0.18));
  const flare = isSneakers
    ? 0
    : isStandardBoots
      ? Math.max(0, Math.min(0.35, (opts.bootFlare ?? 0.20) * 0.35))
      : Math.max(0, Math.min(1.25, opts.bootFlare ?? 0.20));
  // Matches legacy curve exactly at default flare = 0.20 while giving wide medieval cuff headroom up to 1.25.
  const flareTop = flare * 0.032 + Math.max(0, flare - 0.20) * 0.018;

  const pos: number[] = [];
  const uv: number[] = [];
  const tris: number[] = [];
  const legSideArr: number[] = [];

  const nSeg = opts.quality === 'low' ? 20 : opts.quality === 'high' ? 44 : 32;

  for (const side of [1, -1] as const) {
    const legReg = side > 0 ? 7 : 8;
    const footReg = side > 0 ? 9 : 10;
    const ankle = side > 0 ? lm.ankleL : lm.ankleR;
    const knee = side > 0 ? lm.kneeL : lm.kneeR;

    // Gather BOTH leg AND foot vertices (regions 7+9 for L, 8+10 for R) + any tucked trousers/breeches
    let minY = Infinity;
    const legVerts: [number, number, number][] = [];
    for (let v = 0; v < regions.length; v++) {
      const r = regions[v];
      if (r !== legReg && r !== footReg) continue;
      const x = bodyP[v * 3], y = bodyP[v * 3 + 1], z = bodyP[v * 3 + 2];
      if (y < minY) minY = y;
      legVerts.push([x, y, z]);
    }
    const underVerts: [number, number, number][] = [];
    if (opts.underLayer) {
      for (let i = 0; i < opts.underLayer.length; i += 3) {
        const x = opts.underLayer[i], y = opts.underLayer[i + 1], z = opts.underLayer[i + 2];
        if (side * x > 0.005 && y < knee[1]) underVerts.push([x, y, z]);
      }
    }

    const soleY = Math.max(0.0005, minY);
    const ankleY = ankle[1];
    const shaftSpan = isSneakers
      ? Math.max(0.010, 0.012 * H)
      : isStandardBoots
        ? Math.max(0.075, (knee[1] - ankleY) * Math.min(0.54, 0.40 * bootHeight))
        : Math.max(0.10, (knee[1] - ankleY) * Math.min(0.88, 0.68 * bootHeight));
    const shaftTopY = isSneakers ? ankleY - 0.004 * H + shaftSpan : ankleY + shaftSpan;
    const cuffLen = shaftSpan * cuffFrac;

    const sliceHullAt = (y: number, halfBand: number, includeUnder: boolean): { hull: Pt2[]; cx: number; cz: number } => {
      const pts: Pt2[] = [];
      for (const [vx, vy, vz] of legVerts) {
        if (Math.abs(vy - y) <= halfBand) pts.push([vx, vz]);
      }
      if (includeUnder) {
        for (const [vx, vy, vz] of underVerts) {
          if (Math.abs(vy - y) <= halfBand) pts.push([vx, vz]);
        }
      }
      if (pts.length < 4) {
        for (const [vx, vy, vz] of legVerts) {
          if (Math.abs(vy - y) <= halfBand * 3) pts.push([vx, vz]);
        }
      }
      const h2 = hull2(pts.length >= 3 ? pts : [[ankle[0] - 0.04, ankle[2] - 0.04], [ankle[0] + 0.04, ankle[2] - 0.04], [ankle[0], ankle[2] + 0.08]]);
      let sx = 0, sz = 0;
      for (const p of h2) { sx += p[0]; sz += p[1]; }
      return { hull: h2, cx: sx / h2.length, cz: sz / h2.length };
    };

    // Build unified footprint hull covering sole, heel, and full toe box (y <= ankleY * 0.72)
    const footPts: Pt2[] = [];
    for (const [vx, vy, vz] of legVerts) {
      if (vy <= Math.max(soleY + 0.068, ankleY * 0.72)) footPts.push([vx, vz]);
    }
    const footHull = hull2(footPts.length >= 3 ? footPts : [[ankle[0] - 0.04, ankle[2] - 0.04], [ankle[0] + 0.04, ankle[2] - 0.04], [ankle[0], ankle[2] + 0.14]]);
    let fCx = 0, fCz = 0;
    for (const p of footHull) { fCx += p[0]; fCz += p[1]; }
    fCx /= footHull.length; fCz /= footHull.length;

    // Vertical station rings from sole bottom up through toe box, instep, ankle, shaft & folded cuff
    const rings: { y: number; pts: Pt2[]; v: number }[] = [];

    // 1. Sole base + welt + toe box (grounded at soleY >= 0.0005; snug toe clearance prevents painted-foot overshoot)
    rings.push({ y: soleY, pts: sampleRingFromHull(footHull, fCx, fCz, nSeg, 0.005), v: 0.02 });
    rings.push({ y: soleY + 0.014, pts: sampleRingFromHull(footHull, fCx, fCz, nSeg, 0.0065), v: 0.06 });
    rings.push({ y: soleY + 0.038, pts: sampleRingFromHull(footHull, fCx, fCz, nSeg, 0.0065), v: 0.12 });

    // Instep transition from top of toe box up to ankle (encloses entire foot dorsum cleanly)
    const vampTopY = Math.min(ankleY - 0.015, soleY + 0.048);
    for (let k = 1; k <= 3; k++) {
      const f = k / 3;
      const y = vampTopY + f * (ankleY - vampTopY);
      // Include all foot/ankle vertices near or slightly below y so dorsum never pokes through
      const sl = sliceHullAt(y, 0.024, k >= 2);
      const rFoot = sampleRingFromHull(footHull, fCx, fCz, nSeg, 0.009);
      const rAnk = sampleRingFromHull(sl.hull, sl.cx, sl.cz, nSeg, 0.011);
      const w = f * f * (3 - 2 * f);
      const blend: Pt2[] = rFoot.map((p, idx) => [
        p[0] + (rAnk[idx][0] - p[0]) * w,
        p[1] + (rAnk[idx][1] - p[1]) * w,
      ]);
      rings.push({ y, pts: blend, v: 0.14 + f * 0.16 });
    }

    // 2. Boot shaft from ankleY up to shaftTopY (clears both shin and tucked trousers/breeches!)
    const nShaft = isSneakers ? 2 : 6;
    const shaftStartY = isSneakers ? ankleY - 0.004 * H : ankleY;
    for (let k = 1; k <= nShaft; k++) {
      const f = k / nShaft;
      const y = shaftStartY + f * shaftSpan;
      const sl = sliceHullAt(y, 0.024, !isSneakers);
      const flareExtra = f * f * flareTop;
      rings.push({
        y,
        pts: sampleRingFromHull(sl.hull, sl.cx, sl.cz, nSeg, (isSneakers ? 0.010 : 0.012) + flareExtra),
        v: 0.30 + f * 0.50,
      });
    }

    // 3. Turned-down folded leather cuff (if bootCuffHeight > 0.02)
    if (cuffLen > 0.012) {
      const topSl = sliceHullAt(shaftTopY, 0.020, true);
      const cuffMidY = shaftTopY - cuffLen * 0.5;
      const cuffBotY = shaftTopY - cuffLen;
      const midSl = sliceHullAt(cuffMidY, 0.020, true);
      const botSl = sliceHullAt(cuffBotY, 0.020, true);
      const overhangBoost = Math.max(0, flare - 0.20) * 0.24;
      // Fold lip over the top and flare gracefully downward
      rings.push({
        y: shaftTopY + 0.004,
        pts: sampleRingFromHull(topSl.hull, topSl.cx, topSl.cz, nSeg, 0.014 + flareTop),
        v: 0.84,
      });
      rings.push({
        y: cuffMidY,
        pts: sampleRingFromHull(midSl.hull, midSl.cx, midSl.cz, nSeg, 0.017 + flareTop * (1.15 + overhangBoost * 0.7)),
        v: 0.91,
      });
      rings.push({
        y: cuffBotY,
        pts: sampleRingFromHull(botSl.hull, botSl.cx, botSl.cz, nSeg, 0.019 + flareTop * (1.30 + overhangBoost)),
        v: 0.98,
      });
    } else {
      // Clean rolled inner rim at shaft top
      const topSl = sliceHullAt(shaftTopY, 0.020, true);
      rings.push({
        y: shaftTopY - 0.006,
        pts: sampleRingFromHull(topSl.hull, topSl.cx, topSl.cz, nSeg, 0.004),
        v: 0.96,
      });
    }

    const baseV = pos.length / 3;
    const uOffset = side > 0 ? 0.02 : 0.52;
    const uSpan = 0.46;

    for (const ring of rings) {
      for (let i = 0; i <= nSeg; i++) {
        const pt = ring.pts[i % nSeg];
        pos.push(pt[0], ring.y, pt[1]);
        uv.push(uOffset + (i / nSeg) * uSpan, ring.v);
        legSideArr.push(side);
      }
    }

    const stride = nSeg + 1;
    for (let r = 0; r < rings.length - 1; r++) {
      // Turned-down folded leather cuffs step downward (dy < 0), so flip quad winding to keep normals facing OUTWARD.
      const flipOutward = cuffLen > 0.012 && rings[r + 1].y < rings[r].y;
      for (let i = 0; i < nSeg; i++) {
        const a = baseV + r * stride + i;
        const b = a + 1;
        const c = baseV + (r + 1) * stride + i;
        const d = c + 1;
        if (flipOutward) tris.push(a, d, b, a, c, d);
        else tris.push(a, b, d, a, d, c);
      }
    }

    // Close sole bottom cleanly with a center cap vertex
    const soleCenterIdx = pos.length / 3;
    pos.push(fCx, soleY, fCz);
    uv.push(uOffset + uSpan * 0.5, 0.01);
    legSideArr.push(side);
    for (let i = 0; i < nSeg; i++) {
      tris.push(soleCenterIdx, baseV + i + 1, baseV + i);
    }
  }

  const P = new Float32Array(pos);
  const T = new Uint32Array(tris);
  const U = new Float32Array(uv);
  const normals = computeNormals(P, T);

  return {
    name: isSneakers ? 'garment.sneakers' : 'garment.boots',
    kind: isSneakers ? 'sneakers' : 'boots',
    positions: P,
    normals,
    uvs: U,
    indices: T,
    panelSide: new Int8Array(P.length / 3),
    legSide: new Int8Array(legSideArr),
    weightMode: 'legSplit',
    uvScale: 1 / Math.max(0.5, H),
    beltBandY: null,
    stats: {
      verts: P.length / 3,
      tris: T.length / 3,
      drapeMs: Math.round(performance.now() - t0),
      strain95: 0,
      insideCount: 0,
      selfCrossings: 0,
    },
  };
}

// ── 6. Unified Cached Multi-Layer Wardrobe Orchestrator ──────────────────────

export interface FullWardrobeRequest {
  bottomStyle: PatternBottomStyle | 'none';
  topStyle: PatternTunicStyle | 'none';
  cloakStyle: PatternCloakStyle | 'none';
  /** Wear a buttoned waistcoat between the top and the outerwear. */
  waistcoat?: boolean;
  armorStyle?: ArmorKitStyle;
  beltStyle: PatternBeltStyle;
  bootStyle: PatternBootStyle;
  fit: number;
  fullness?: number;
  hemLength?: number;
  sleeveLength?: number;
  neckline?: PatternNecklineStyle;
  neckDepth?: number;
  neckWidth?: number;
  hemFlare?: number;
  bootHeight: number;
  bootCuffHeight: number;
  bootFlare: number;
  quality?: HumanQuality;
  runCoverage?: boolean;
  /** Cut the coat without its soft collar and lapels. */
  bareCoat?: boolean;
  /** How lasted shoes are made. */
  shoes?: Pick<LastedShoeOptions, 'toe' | 'cap' | 'heel' | 'cuff' | 'covered'>;
}

/** Shoes made on a last. They are measured on the foot itself, so a changed body gets a new pair. */
export function lastedShoes(morph: MorphEvaluation, req: FullWardrobeRequest): DrapedGarmentResult[] {
  return isLasted(req.bootStyle) ? buildLastedShoes(morph, { ...req.shoes, style: req.bootStyle, shaft: req.bootHeight, flare: req.bootFlare, quality: req.quality }) : [];
}

export interface FullWardrobeBundle {
  garments: DrapedGarmentResult[];
  /** Stacked BodyField (body + cloth + armor layers), reused by 1D draped hair. */
  field?: BodyField;
  totalMs: number;
}

const WARDROBE_CACHE_MAX = 16;
const wardrobeCache = new Map<string, FullWardrobeBundle>();

function bodySig(skinPositions: Float32Array): string {
  const n = skinPositions.length;
  let h = 2166136261;
  // Hash every skin vertex at 0.1 mm precision: a localized sculpt or a breast
  // placement target can move a few hundred vertices that a strided sample misses,
  // and a stale drape would then be served for a changed body.
  for (let i = 0; i < n; i += 3) {
    const qx = Math.round(skinPositions[i] * 10000);
    const qy = Math.round(skinPositions[i + 1] * 10000);
    const qz = Math.round(skinPositions[i + 2] * 10000);
    h = Math.imul(h ^ qx, 16777619);
    h = Math.imul(h ^ qy, 16777619);
    h = Math.imul(h ^ qz, 16777619);
  }
  return (h >>> 0).toString(16);
}

/**
 * Non-destructive clearance pass between draped trousers/breeches and an overlapping top
 * (shirt / tunic / robe / jerkin). Pulls protruding trouser creases smoothly inside the top's
 * radial envelope while clamping trousers strictly outside bare skin, then nudges any remaining
 * tight-hip top vertices outside the trousers so zero dark trouser triangles poke through hems
 * (without cutting holes near the hem, keeping low/first-person camera angles solid).
 */
function tuckBottomUnderTop(
  bottom: DrapedGarmentResult,
  top: DrapedGarmentResult,
  field: BodyField,
): void {
  const topP = top.positions;
  const topT = top.indices;
  const botP = bottom.positions;
  const botT = bottom.indices;
  const nTopV = topP.length / 3;
  const nBotV = botP.length / 3;
  if (nTopV === 0 || nBotV === 0) return;

  // Measure torso vertical bounds & Z center of the top (ignoring extended arm sleeves |x| > 0.28)
  let topMinY = Infinity;
  let topMaxY = -Infinity;
  let botMaxY = -Infinity;
  let zSum = 0;
  let zCnt = 0;
  for (let i = 0; i < nTopV; i++) {
    const x = topP[i * 3], y = topP[i * 3 + 1], z = topP[i * 3 + 2];
    if (Math.abs(x) <= 0.28) {
      if (y < topMinY) topMinY = y;
      if (y > topMaxY) topMaxY = y;
      zSum += z;
      zCnt++;
    }
  }
  for (let i = 0; i < nBotV; i++) {
    const y = botP[i * 3 + 1];
    if (y > botMaxY) botMaxY = y;
  }
  if (!Number.isFinite(topMinY) || botMaxY <= topMinY + 0.005) return;
  const cz = zCnt > 0 ? zSum / zCnt : 0;

  // Build dense radial envelope of the top over the overlap height band [topMinY, overlapMaxY]
  const overlapMaxY = Math.min(topMaxY, botMaxY + 0.04);
  const bandH = Math.max(0.02, overlapMaxY - topMinY);
  const nY = Math.max(12, Math.min(48, Math.ceil(bandH / 0.012)));
  const nA = 48;
  const topMinR = new Float32Array(nY * nA).fill(Infinity);

  const splatTop = (x: number, y: number, z: number) => {
    if (y < topMinY - 0.01 || y > overlapMaxY + 0.01 || Math.abs(x) > 0.30) return;
    const yi = Math.max(0, Math.min(nY - 1, Math.floor(((y - topMinY) / bandH) * nY)));
    let ang = Math.atan2(z - cz, x);
    if (ang < 0) ang += Math.PI * 2;
    const ai = Math.floor((ang / (Math.PI * 2)) * nA) % nA;
    const r = Math.hypot(x, z - cz);
    const idx = yi * nA + ai;
    if (r < topMinR[idx]) topMinR[idx] = r;
  };

  for (let t = 0; t < topT.length; t += 3) {
    const a = topT[t] * 3, b = topT[t + 1] * 3, c = topT[t + 2] * 3;
    const ax = topP[a], ay = topP[a + 1], az = topP[a + 2];
    const bx = topP[b], by = topP[b + 1], bz = topP[b + 2];
    const cx = topP[c], cy = topP[c + 1], cz0 = topP[c + 2];
    splatTop(ax, ay, az);
    splatTop(bx, by, bz);
    splatTop(cx, cy, cz0);
    splatTop((ax + bx) * 0.5, (ay + by) * 0.5, (az + bz) * 0.5);
    splatTop((bx + cx) * 0.5, (by + cy) * 0.5, (bz + cz0) * 0.5);
    splatTop((cx + ax) * 0.5, (cy + ay) * 0.5, (cz0 + az) * 0.5);
    splatTop((ax + bx + cx) / 3, (ay + by + cy) / 3, (az + bz + cz0) / 3);
  }

  // Fill sparse empty bins via 2-pass neighbor average (azimuth + vertical)
  for (let pass = 0; pass < 2; pass++) {
    const copy = Float32Array.from(topMinR);
    for (let yi = 0; yi < nY; yi++) {
      for (let ai = 0; ai < nA; ai++) {
        const idx = yi * nA + ai;
        if (Number.isFinite(copy[idx])) continue;
        let sum = 0, cnt = 0;
        for (const [dy, da] of [[0, -1], [0, 1], [-1, 0], [1, 0]]) {
          const ny = yi + dy;
          if (ny < 0 || ny >= nY) continue;
          const na = (ai + da + nA) % nA;
          const v = copy[ny * nA + na];
          if (Number.isFinite(v)) { sum += v; cnt++; }
        }
        if (cnt > 0) topMinR[idx] = sum / cnt;
      }
    }
  }

  const sampleMinR = (grid: Float32Array, y: number, ang: number, maxMode: boolean): number => {
    const yf = Math.max(0, Math.min(nY - 1, ((y - topMinY) / bandH) * (nY - 1)));
    const y0 = Math.floor(yf), y1 = Math.min(nY - 1, y0 + 1), ty = yf - y0;
    const af = (((ang % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2)) / (Math.PI * 2) * nA;
    const a0 = Math.floor(af) % nA, a1 = (a0 + 1) % nA, ta = af - Math.floor(af);
    const v00 = grid[y0 * nA + a0], v10 = grid[y0 * nA + a1];
    const v01 = grid[y1 * nA + a0], v11 = grid[y1 * nA + a1];
    if (!Number.isFinite(v00) || !Number.isFinite(v10) || !Number.isFinite(v01) || !Number.isFinite(v11)) {
      const finite = [v00, v10, v01, v11].filter(Number.isFinite);
      if (finite.length === 0) return maxMode ? -Infinity : Infinity;
      return maxMode ? Math.max(...finite) : Math.min(...finite);
    }
    const r0 = v00 + (v10 - v00) * ta;
    const r1 = v01 + (v11 - v01) * ta;
    return r0 + (r1 - r0) * ty;
  };

  // 1. Smoothly inset protruding trouser vertices covered by the top (feathered over 2.2 cm below hem)
  let movedBot = false;
  const gap = 0.0065;
  const featherLo = topMinY - 0.024;
  const featherHi = topMinY - 0.002;
  for (let i = 0; i < nBotV; i++) {
    const x = botP[i * 3], y = botP[i * 3 + 1], z = botP[i * 3 + 2];
    if (y < featherLo || y > overlapMaxY) continue;
    const dz = z - cz;
    const r = Math.hypot(x, dz);
    if (r < 1e-4) continue;
    const rTop = sampleMinR(topMinR, Math.max(topMinY, y), Math.atan2(dz, x), false);
    if (!Number.isFinite(rTop)) continue;
    const rTarget = rTop - gap;
    if (r > rTarget) {
      const t = y >= featherHi ? 1 : Math.max(0, Math.min(1, (y - featherLo) / (featherHi - featherLo)));
      const feather = t * t * (3 - 2 * t);
      const rNew = Math.max(0.02, r + (rTarget - r) * feather);
      const scale = rNew / r;
      botP[i * 3] = x * scale;
      botP[i * 3 + 2] = cz + dz * scale;
      movedBot = true;
    }
  }

  if (movedBot) {
    // Clamp trousers strictly outside bare skin so inset never causes skin poke-through
    field.exactOut(botP, 0.0028);
    bottom.normals = computeNormals(botP, botT);
  }

  // 2. Build outer radial envelope of post-inset trousers and gently nudge any remaining tight-hip
  // top vertices outside it (handles bony hip crests where trousers are already right against bare skin)
  const botMaxR = new Float32Array(nY * nA).fill(-Infinity);
  const splatBot = (x: number, y: number, z: number) => {
    if (y < topMinY - 0.015 || y > overlapMaxY + 0.01) return;
    const yi = Math.max(0, Math.min(nY - 1, Math.floor(((y - topMinY) / bandH) * nY)));
    let ang = Math.atan2(z - cz, x);
    if (ang < 0) ang += Math.PI * 2;
    const ai = Math.floor((ang / (Math.PI * 2)) * nA) % nA;
    const r = Math.hypot(x, z - cz);
    const idx = yi * nA + ai;
    if (r > botMaxR[idx]) botMaxR[idx] = r;
  };
  for (let t = 0; t < botT.length; t += 3) {
    const a = botT[t] * 3, b = botT[t + 1] * 3, c = botT[t + 2] * 3;
    const ax = botP[a], ay = botP[a + 1], az = botP[a + 2];
    const bx = botP[b], by = botP[b + 1], bz = botP[b + 2];
    const cx = botP[c], cy = botP[c + 1], cz0 = botP[c + 2];
    splatBot(ax, ay, az);
    splatBot(bx, by, bz);
    splatBot(cx, cy, cz0);
    splatBot((ax + bx) * 0.5, (ay + by) * 0.5, (az + bz) * 0.5);
    splatBot((bx + cx) * 0.5, (by + cy) * 0.5, (bz + cz0) * 0.5);
    splatBot((cx + ax) * 0.5, (cy + ay) * 0.5, (cz0 + az) * 0.5);
  }

  let movedTop = false;
  const topClear = 0.0055;
  for (let i = 0; i < nTopV; i++) {
    const x = topP[i * 3], y = topP[i * 3 + 1], z = topP[i * 3 + 2];
    if (y < topMinY - 0.005 || y > overlapMaxY || Math.abs(x) > 0.30) continue;
    const dz = z - cz;
    const r = Math.hypot(x, dz);
    if (r < 1e-4) continue;
    const rBot = sampleMinR(botMaxR, y, Math.atan2(dz, x), true);
    if (!Number.isFinite(rBot)) continue;
    const needR = rBot + topClear;
    if (r < needR) {
      const scale = needR / r;
      topP[i * 3] = x * scale;
      topP[i * 3 + 2] = cz + dz * scale;
      movedTop = true;
    }
  }
  if (movedTop) {
    top.normals = computeNormals(topP, topT);
  }
}

/**
 * Drape a complete multi-layer Track 1 RPG outfit on one shared `BodyField`:
 *   1. Bottom (trousers / breeches / skirt) -> stacked onto BodyField
 *   2. Top (tunic / robe / shirt / jerkin)  -> stacked onto BodyField
 *   3. Outerwear (short/long cloak / tabard)-> stacked onto BodyField
 *   4. Visible Waist Belt / Sash            -> wrapped around outer torso layer
 *   5. Riding Boots                         -> fitted over feet & tucked bottoms
 */
export function drapeFullWardrobe(
  morph: MorphEvaluation,
  bodyTris: Uint16Array | Uint32Array,
  req: FullWardrobeRequest,
): FullWardrobeBundle {
  const armorStyle: ArmorKitStyle = req.armorStyle ?? 'none';
  if (
    req.bottomStyle === 'none' &&
    req.topStyle === 'none' &&
    req.cloakStyle === 'none' &&
    !req.waistcoat &&
    armorStyle === 'none' &&
    req.bootStyle === 'none'
  ) {
    return { garments: [], totalMs: 0 };
  }

  const quality: HumanQuality = req.quality ?? 'medium';
  const clothEdge = quality === 'low' ? 0.033 : quality === 'high' ? 0.0195 : 0.025;
  const cloakEdge = quality === 'low' ? 0.045 : quality === 'high' ? 0.027 : 0.035;

  const fullness = req.fullness ?? 0.5;
  const hemLength = req.hemLength ?? 0;
  const sleeveLength = req.sleeveLength ?? 1;
  const neckline: PatternNecklineStyle = req.neckline ?? 'crew';
  const neckDepth = req.neckDepth ?? 0;
  const neckWidth = req.neckWidth ?? 0;
  const hemFlare = req.hemFlare ?? 0;
  const key = [
    bodySig(morph.skinPositions),
    quality,
    req.bottomStyle,
    req.topStyle,
    req.cloakStyle,
    armorStyle,
    req.beltStyle,
    req.bootStyle,
    req.fit.toFixed(2),
    fullness.toFixed(2),
    hemLength.toFixed(3),
    sleeveLength.toFixed(2),
    neckline,
    neckDepth.toFixed(3),
    neckWidth.toFixed(3),
    hemFlare.toFixed(2),
    req.bootHeight.toFixed(2),
    req.bootCuffHeight.toFixed(2),
    req.bootFlare.toFixed(2),
    req.runCoverage === false ? '0' : '1',
    req.bareCoat ? 'bare' : '',
    req.waistcoat ? 'waistcoat' : '',
    isLasted(req.bootStyle) ? JSON.stringify(req.shoes ?? {}) : '',
  ].join('|');

  const cached = wardrobeCache.get(key);
  if (cached) {
    wardrobeCache.delete(key);
    wardrobeCache.set(key, cached);
    return cached;
  }

  const t0 = performance.now();
  const field = new BodyField(morph.skinPositions, bodyTris, 0.018, 0.14);
  const garments: DrapedGarmentResult[] = [];
  const belted = req.beltStyle !== 'none';

  let bottomResult: DrapedGarmentResult | null = null;
  let topResult: DrapedGarmentResult | null = null;
  let waistcoatResult: DrapedGarmentResult | null = null;
  let outerResult: DrapedGarmentResult | null = null;

  // Layer 1: Bottom (trousers / breeches / jeans / shorts / skirt)
  if (
    req.bottomStyle === 'trousers' ||
    req.bottomStyle === 'breeches' ||
    req.bottomStyle === 'jeans' ||
    req.bottomStyle === 'shorts'
  ) {
    bottomResult = drapePatternTrousers(morph, bodyTris, {
      style: req.bottomStyle,
      fit: req.fit,
      fullness,
      edgeLength: clothEdge,
      field,
      runCoverage: req.runCoverage,
    });
    garments.push(bottomResult);
    field.addLayer(bottomResult.positions, 0.008, 0.018);
    field.smoothLayers(0.55);
  } else if (
    req.bottomStyle === 'skirt' ||
    req.bottomStyle === 'long-skirt' ||
    req.bottomStyle === 'kilt' ||
    req.bottomStyle === 'loincloth'
  ) {
    bottomResult = drapePatternSkirt(morph, bodyTris, {
      fit: req.fit,
      fullness,
      hemLength,
      hemFlare,
      long: req.bottomStyle === 'long-skirt',
      variant: req.bottomStyle,
      edgeLength: clothEdge,
      field,
      runCoverage: req.runCoverage,
    });
    garments.push(bottomResult);
    field.addLayer(bottomResult.positions, 0.008, 0.018);
    field.smoothLayers(0.55);
  }

  // Layer 2: Top (tunic / robe / shirt / jerkin)
  // When paired with a skirt or a longer outer layer (waistcoat / coat / tabard / poncho), keep
  // waist-bodice tops (jerkin/tank/tee/shirt/longsleeve) tucked cleanly at the hip/waist so
  // positive hemLength, hemFlare, and fullness>0.5 drive the skirt/trousers/outerwear without
  // pushing the inner shirt below the outer coat hem or billowing it inside a tailored coat.
  if (req.topStyle !== 'none') {
    const overSkirt =
      req.bottomStyle === 'skirt' ||
      req.bottomStyle === 'long-skirt' ||
      req.bottomStyle === 'kilt' ||
      req.bottomStyle === 'loincloth';
    const isWaistBodice =
      req.topStyle === 'jerkin' ||
      req.topStyle === 'tank' ||
      req.topStyle === 'tee' ||
      req.topStyle === 'shirt' ||
      req.topStyle === 'longsleeve';
    const underLongOuter =
      req.waistcoat ||
      req.cloakStyle === 'waistcoat' ||
      req.cloakStyle === 'coat' ||
      req.cloakStyle === 'tabard' ||
      req.cloakStyle === 'poncho';
    const isWaistBodiceOverSkirt = overSkirt && isWaistBodice;
    const isWaistBodiceUnderOuter = underLongOuter && isWaistBodice;
    const topFullness =
      isWaistBodiceOverSkirt || isWaistBodiceUnderOuter ? Math.min(fullness, 0.5) : fullness;
    const topHemLength = isWaistBodiceOverSkirt
      ? 0
      : isWaistBodiceUnderOuter
        ? Math.min(hemLength, 0)
        : hemLength;
    const topHemFlare = isWaistBodiceOverSkirt
      ? 0
      : isWaistBodiceUnderOuter
        ? Math.min(hemFlare, 0)
        : hemFlare;
    topResult = drapePatternTunic(morph, bodyTris, {
      style: req.topStyle,
      fit: req.fit,
      fullness: topFullness,
      hemLength: topHemLength,
      // The shared length slider drives the outer coat. Keep a short
      // shirt cuff clear of the elbow underneath a full-length sleeve.
      // An explicit longsleeve still keeps its wrist-length cuff.
      sleeveLength: morph.topology.layoutId === 'gnm' && req.cloakStyle === 'coat' && req.topStyle === 'shirt'
        ? Math.min(0.42, sleeveLength) : sleeveLength,
      neckline,
      neckDepth,
      neckWidth,
      hemFlare: topHemFlare,
      edgeLength: clothEdge,
      belted,
      overSkirt,
      skirtTopY: isWaistBodiceOverSkirt && bottomResult
        ? bottomResult.positions.reduce((y, v, i) => (i % 3 === 1 ? Math.max(y, v) : y), -Infinity) : undefined,
      underWaistcoat: req.waistcoat,
      underCoat: req.cloakStyle === 'coat',
      field,
      runCoverage: req.runCoverage,
    });
    garments.push(topResult);
    // Non-destructive clearance pass: if trousers/breeches/jeans/shorts sit under an overlapping
    // top (shirt/tunic/robe/jerkin), smoothly inset any trouser fold that pokes within 5.5 mm of
    // the outer top surface while clamping strictly outside bare skin (zero hole cutting, so low
    // and first-person camera angles still see intact trousers under the hem).
    if (
      bottomResult &&
      (req.bottomStyle === 'trousers' ||
        req.bottomStyle === 'breeches' ||
        req.bottomStyle === 'jeans' ||
        req.bottomStyle === 'shorts')
    ) {
      tuckBottomUnderTop(bottomResult, topResult, field);
    }
    const hasLayeredOuter =
      req.cloakStyle === 'tabard' ||
      req.cloakStyle === 'poncho' ||
      req.cloakStyle === 'coat' ||
      req.cloakStyle === 'waistcoat' ||
      req.cloakStyle === 'apron';
    // Retain the same shoulder and sleeve clearance as drapePatternOpenCoat
    // uses for a supplied shirt, even when the shirt is part of this outfit.
    const vest = req.waistcoat || req.cloakStyle === 'waistcoat';
    const coat = req.cloakStyle === 'coat' && !vest;
    field.addLayer(topResult.positions, coat ? 0.013 : vest ? 0.010 : hasLayeredOuter ? 0.008 : 0.006,
      coat ? 0.024 : vest ? 0.020 : 0.018);
    field.smoothLayers(0.65);
  }

  // Layer 2b: Waistcoat worn under the outerwear. The shared length, flare and neck sliders shape the coat.
  if (req.waistcoat) {
    waistcoatResult = drapePatternOpenCoat(morph, bodyTris, {
      style: 'waistcoat',
      bare: true,
      closed: true,
      shirt: topResult?.positions,
      fit: req.fit,
      edgeLength: clothEdge,
      field,
      runCoverage: req.runCoverage,
    });
    garments.push(waistcoatResult);
    field.addLayer(waistcoatResult.positions, req.cloakStyle === 'coat' ? 0.013 : 0.008, req.cloakStyle === 'coat' ? 0.024 : 0.018);
    field.smoothLayers(0.65);
  }

  // Layer 3a: Open-sided heraldic tabard, sleeveless waistcoat, or work apron (sit cleanly over top/bottom)
  if (req.cloakStyle === 'tabard') {
    outerResult = drapePatternTabard(morph, bodyTris, {
      fit: req.fit,
      hemLength,
      neckDepth,
      hemFlare,
      edgeLength: clothEdge,
      belted,
      field,
      runCoverage: req.runCoverage,
    });
    garments.push(outerResult);
    field.addLayer(outerResult.positions, 0.006, 0.018);
    field.smoothLayers(0.65);
  } else if (req.cloakStyle === 'waistcoat') {
    outerResult = drapePatternOpenCoat(morph, bodyTris, {
      style: 'waistcoat',
      bare: req.bareCoat,
      shirt: topResult?.positions,
      fit: req.fit,
      fullness,
      hemLength,
      neckDepth,
      hemFlare,
      edgeLength: clothEdge,
      field,
      runCoverage: req.runCoverage,
    });
    garments.push(outerResult);
    field.addLayer(outerResult.positions, 0.006, 0.018);
    field.smoothLayers(0.65);
  } else if (req.cloakStyle === 'apron') {
    outerResult = drapePatternApron(morph, bodyTris, {
      fit: req.fit,
      hemLength,
      hemFlare,
      edgeLength: clothEdge,
      field,
      runCoverage: req.runCoverage,
    });
    garments.push(outerResult);
    field.addLayer(outerResult.positions, 0.006, 0.018);
    field.smoothLayers(0.65);
  }

  // Layer 4: Footwear (riding-boots / boots / sneakers — clears tucked trousers/breeches/jeans)
  if (req.bootStyle !== 'none') {
    const bootUnder =
      req.bootStyle !== 'sneakers' &&
      bottomResult &&
      bottomResult.kind !== 'skirt' &&
      bottomResult.kind !== 'kilt' &&
      bottomResult.kind !== 'loincloth' &&
      bottomResult.kind !== 'shorts'
        ? bottomResult.positions
        : undefined;
    const [bootsResult, ...fixed] = isLasted(req.bootStyle) ? lastedShoes(morph, req) : [buildPatternBoots(morph, {
      style: req.bootStyle,
      bootHeight: req.bootHeight,
      bootCuffHeight: req.bootCuffHeight,
      bootFlare: req.bootFlare,
      quality,
      underLayer: bootUnder,
    })];
    garments.push(bootsResult, ...fixed);
    // The tails of a long coat are cut around the dressed leg. Without
    // the boot layer the hem can settle inside a flared riding cuff.
    if (req.cloakStyle === 'coat' && req.bootStyle !== 'sneakers' && req.bootStyle !== 'low-shoes') {
      field.addLayer(bootsResult.positions, 0.006, 0.018);
      field.smoothLayers(0.65);
    }
  }

  // Layer 5: Track 2 Rigid Plate Armor (seated via seatSolid over body + cloth + boots)
  let armorPieces: DrapedGarmentResult[] = [];
  if (armorStyle !== 'none') {
    armorPieces = buildPlateArmorKit(morph, bodyTris, armorStyle, {
      field,
      underGarments: garments,
      quality,
      runCoverage: req.runCoverage,
    });
    for (const piece of armorPieces) {
      garments.push(piece);
      if (piece.name === 'armor.cuirass' || piece.name.startsWith('armor.pauldron')) {
        field.addLayer(piece.positions, 0.007, 0.018);
      }
    }
    if (armorPieces.length) field.smoothLayers(0.65);
  }

  // Layer 6: Visible Tailored Waist Belt / Cloth Sash (wraps strictly around torso-layer cloth + cuirass fauld)
  if (belted && (topResult || bottomResult || outerResult?.kind === 'tabard' || armorStyle === 'plate')) {
    const beltBand = outerResult?.beltBandY ?? topResult?.beltBandY ?? bottomResult?.beltBandY ?? null;
    const torsoClothLayers: DrapedGarmentResult[] = [];
    if (bottomResult) torsoClothLayers.push(bottomResult);
    if (topResult) torsoClothLayers.push(topResult);
    if (outerResult?.kind === 'tabard') torsoClothLayers.push(outerResult);
    for (const p of armorPieces) if (p.name === 'armor.cuirass') torsoClothLayers.push(p);
    const beltResult = buildPatternBelt(
      morph,
      field,
      req.beltStyle === 'sash' ? 'sash' : 'cinched',
      beltBand,
      torsoClothLayers,
      quality,
    );
    garments.push(beltResult);
    // Stack the 3D waist belt onto BodyField so Layer 7 outer garments (poncho, cloak, coat) clear the belt buckle cleanly
    field.addLayer(beltResult.positions, 0.010, 0.020);
    field.smoothLayers(0.65);
  }

  // Layer 7: Draped Cloak / Short Cape / Shoulder-Draping Poncho / Open-Front Frock Coat (flows cleanly outside belted shirt, trousers & armor)
  if (req.cloakStyle === 'short' || req.cloakStyle === 'long') {
    outerResult = drapePatternCloak(morph, bodyTris, {
      style: req.cloakStyle,
      edgeLength: cloakEdge,
      field,
      runCoverage: req.runCoverage,
    });
    garments.push(outerResult);
    // Stack cloak onto BodyField so 1D draped long hair & ponytails flow cleanly outside the cape
    field.addLayer(outerResult.positions, 0.008, 0.018);
    field.smoothLayers(0.65);
  } else if (req.cloakStyle === 'poncho') {
    outerResult = drapePatternPoncho(morph, bodyTris, {
      fullness,
      hemLength,
      neckline: req.neckline,
      neckDepth,
      hemFlare,
      edgeLength: clothEdge,
      field,
      runCoverage: req.runCoverage,
    });
    garments.push(outerResult);
    field.addLayer(outerResult.positions, 0.008, 0.018);
    field.smoothLayers(0.65);
  } else if (req.cloakStyle === 'coat') {
    outerResult = drapePatternOpenCoat(morph, bodyTris, {
      style: 'coat',
      bare: req.bareCoat,
      shirt: (waistcoatResult ?? topResult)?.positions,
      under: waistcoatResult ? [topResult, waistcoatResult].filter((g) => g !== null) : undefined,
      fit: req.fit,
      fullness,
      hemLength,
      sleeveLength,
      neckDepth,
      hemFlare,
      edgeLength: clothEdge,
      field,
      runCoverage: req.runCoverage,
    });
    garments.push(outerResult);
    field.addLayer(outerResult.positions, 0.008, 0.018);
    field.smoothLayers(0.65);
  }

  const bundle: FullWardrobeBundle = {
    garments,
    field,
    totalMs: Math.round(performance.now() - t0),
  };

  wardrobeCache.set(key, bundle);
  if (wardrobeCache.size > WARDROBE_CACHE_MAX) {
    const oldest = wardrobeCache.keys().next().value;
    if (oldest !== undefined) wardrobeCache.delete(oldest);
  }
  return bundle;
}

// ── Smooth canonical MPFB skin-cage transfer for fine body-detail morph handles ──

/**
 * Fine body/frame detail morph handles that deform draped garments continuously via
 * region-aware Gaussian skin-delta transfer from the macro-draped base body rather than
 * re-running a fresh XPBD drop from scratch. Keeps garment topology invariant and guarantees
 * smooth, strictly monotonic silhouette response across small steps (e.g. chestDepth ±0.001).
 */
const DETAIL_TRANSFER_KEYS: readonly (keyof HumanParams)[] = [
  'body.shoulderWidth',
  'body.shoulderSlope',
  'body.chestWidth',
  'body.chestDepth',
  'body.waistWidth',
  'body.hipWidth',
  'body.hipDepth',
  'body.belly',
  'body.glutes',
  'body.neckGirth',
  'body.armGirth',
  'body.legGirth',
  'frame.torsoLength',
  'frame.legLength',
  'frame.armLength',
  'frame.headSize',
  'frame.neckLength',
  'frame.upperTorsoLength',
  'frame.lowerTorsoLength',
  'frame.pelvisHeight',
  'frame.upperArmLength',
  'frame.forearmLength',
  'frame.thighLength',
  'frame.shinLength',
  'body.waistHeight',
  'body.neckWidth',
  'body.neckDepth',
  'body.nape',
  'body.wristGirth',
  'body.thighGirth',
  'body.kneeGirth',
  'body.calfGirth',
  'body.ankleGirth',
  'body.legValgus',
  'body.handSize',
  'body.fingerLength',
  'body.fingerGirth',
  'body.handClaws',
  'body.hunch',
  'body.bruteBulk',
  'body.emaciated',
  'body.footSize',
  'body.footWidth',
  'body.footLength',
  'head.backDepth',
  'head.fullness',
  'head.maturity',
  'head.doubleChin',
  'head.shapeRound',
  'head.shapeOval',
  'head.shapeSquare',
  'head.shapeRectangular',
  'head.shapeTriangular',
  'head.shapeInvertedTriangular',
  'head.shapeDiamond',
  'head.width',
  'head.height',
  'head.depth',
  'head.jawWidth',
  'head.chin',
  'head.brow',
  'head.noseLength',
  'head.noseWidth',
  'head.mouthWidth',
  'head.eyeSize',
  'head.eyeSpacing',
  'head.earSize',
];

export function hasDetailMorphOverrides(params: HumanParams): boolean {
  for (const k of DETAIL_TRANSFER_KEYS) {
    const cur = params[k];
    const def = DEFAULT_PARAMS[k];
    if (typeof cur === 'number' && typeof def === 'number' && Math.abs(cur - def) > 1e-6) {
      return true;
    }
  }
  return false;
}

export function stripDetailMorphOverrides(params: HumanParams): HumanParams {
  const out = { ...params };
  for (const k of DETAIL_TRANSFER_KEYS) {
    (out as Record<string, unknown>)[k] = DEFAULT_PARAMS[k];
  }
  return out;
}

interface SkinCageBinding {
  k: number;
  indices: Uint16Array;
  weights: Float32Array;
}

const cageBindingCache = new WeakMap<DrapedGarmentResult, SkinCageBinding>();

function allowedSkinRegionsForGarment(kind: DrapedGarmentResult['kind']): readonly number[] {
  switch (kind) {
    case 'cloak':
    case 'tabard':
    case 'belt':
      return [0];
    case 'poncho':
      return [0, 3, 4];
    case 'apron':
      return [0, 7, 8];
    case 'coat':
    case 'waistcoat':
    case 'tunic':
    case 'robe':
    case 'shirt':
    case 'longsleeve':
    case 'tee':
    case 'tank':
    case 'jerkin':
    case 'armor':
      return [0, 3, 4, 7, 8];
    case 'trousers':
    case 'breeches':
    case 'jeans':
    case 'shorts':
    case 'skirt':
    case 'kilt':
    case 'loincloth':
      return [0, 7, 8];
    case 'boots':
    case 'sneakers':
      return [7, 8, 9, 10];
    default:
      return [0, 3, 4, 7, 8];
  }
}

function bindGarmentToSkinCage(
  garment: DrapedGarmentResult,
  baseSkinP: Float32Array,
  regions: Uint8Array,
): SkinCageBinding {
  const cached = cageBindingCache.get(garment);
  if (cached) return cached;

  const allowed = new Set<number>(allowedSkinRegionsForGarment(garment.kind));
  const skinVerts: number[] = [];
  const totalSkin = baseSkinP.length / 3;
  const hasRegions = regions.length === totalSkin;
  for (let v = 0; v < totalSkin; v++) {
    if (!hasRegions || allowed.has(regions[v])) skinVerts.push(v);
  }

  // Build spatial hash over allowed skin vertices for fast K-NN lookup
  const cs = 0.06;
  const grid = new Map<string, number[]>();
  const key = (ix: number, iy: number, iz: number) => `${ix},${iy},${iz}`;
  for (const sv of skinVerts) {
    const ix = Math.floor(baseSkinP[sv * 3] / cs);
    const iy = Math.floor(baseSkinP[sv * 3 + 1] / cs);
    const iz = Math.floor(baseSkinP[sv * 3 + 2] / cs);
    const kk = key(ix, iy, iz);
    let bucket = grid.get(kk);
    if (!bucket) grid.set(kk, (bucket = []));
    bucket.push(sv);
  }

  const K = 12;
  const nv = garment.positions.length / 3;
  const indices = new Uint16Array(nv * K);
  const weights = new Float32Array(nv * K);
  const topIdx = new Int32Array(K);
  const topD2 = new Float64Array(K);
  const gP = garment.positions;

  for (let v = 0; v < nv; v++) {
    const px = gP[v * 3];
    const py = gP[v * 3 + 1];
    const pz = gP[v * 3 + 2];
    const cx = Math.floor(px / cs);
    const cy = Math.floor(py / cs);
    const cz = Math.floor(pz / cs);

    topD2.fill(Infinity);
    topIdx.fill(0);
    let found = 0;

    const consider = (sv: number) => {
      const dx = baseSkinP[sv * 3] - px;
      const dy = baseSkinP[sv * 3 + 1] - py;
      const dz = baseSkinP[sv * 3 + 2] - pz;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 >= topD2[K - 1]) return;
      let pos = K - 1;
      while (pos > 0 && d2 < topD2[pos - 1]) {
        topD2[pos] = topD2[pos - 1];
        topIdx[pos] = topIdx[pos - 1];
        pos--;
      }
      topD2[pos] = d2;
      topIdx[pos] = sv;
      if (found < K) found++;
    };

    // Expand grid shell until at least K skin vertices are found (or fall back to full scan for distant hems)
    for (let rad = 1; rad <= 5; rad++) {
      for (let ix = cx - rad; ix <= cx + rad; ix++) {
        for (let iy = cy - rad; iy <= cy + rad; iy++) {
          for (let iz = cz - rad; iz <= cz + rad; iz++) {
            if (
              rad > 1 &&
              Math.abs(ix - cx) < rad &&
              Math.abs(iy - cy) < rad &&
              Math.abs(iz - cz) < rad
            ) {
              continue;
            }
            const bucket = grid.get(key(ix, iy, iz));
            if (!bucket) continue;
            for (let b = 0; b < bucket.length; b++) consider(bucket[b]);
          }
        }
      }
      if (found >= K && topD2[K - 1] <= (rad * cs) * (rad * cs)) break;
    }
    if (found < K) {
      for (let s = 0; s < skinVerts.length; s++) consider(skinVerts[s]);
    }

    const d0 = Math.sqrt(Math.max(0, topD2[0]));
    const sigma = Math.max(0.032, 1.35 * d0 + 0.018);
    const inv2s2 = 0.5 / (sigma * sigma);
    let wSum = 0;
    for (let j = 0; j < K; j++) {
      const w = Math.exp(-topD2[j] * inv2s2);
      indices[v * K + j] = topIdx[j];
      weights[v * K + j] = w;
      wSum += w;
    }
    if (wSum > 1e-12) {
      const inv = 1 / wSum;
      for (let j = 0; j < K; j++) weights[v * K + j] *= inv;
    } else {
      weights[v * K] = 1;
    }
  }

  const binding: SkinCageBinding = { k: K, indices, weights };
  cageBindingCache.set(garment, binding);
  return binding;
}

/**
 * Smoothly transfer a macro-draped wardrobe bundle onto a target body morph sharing
 * the canonical MPFB skin topology. Preserves exact garment vertex/triangle counts and
 * guarantees C-infinity continuous response to fine body-detail handles (`chestDepth`,
 * `belly`, `glutes`, `waistWidth`, `hipWidth`, etc.).
 */
export function transferWardrobeToMorph(
  baseBundle: FullWardrobeBundle,
  baseMorph: MorphEvaluation,
  targetMorph: MorphEvaluation,
  skinTri: Uint16Array | Uint32Array,
  regions: Uint8Array,
): DrapedGarmentResult[] {
  const baseSkin = baseMorph.skinPositions;
  const targetSkin = targetMorph.skinPositions;
  const skinDelta = new Float32Array(baseSkin.length);
  for (let i = 0; i < baseSkin.length; i++) skinDelta[i] = targetSkin[i] - baseSkin[i];
  const skinTriU32 = skinTri instanceof Uint32Array ? skinTri : Uint32Array.from(skinTri);
  const targetSkinNormals = computeNormals(targetSkin, skinTriU32);

  return baseBundle.garments.map((g) => {
    const binding = bindGarmentToSkinCage(g, baseSkin, regions);
    const { k: K, indices, weights } = binding;
    const nv = g.positions.length / 3;
    const outPos = new Float32Array(g.positions.length);
    const isFootwear = g.kind === 'boots' || g.kind === 'sneakers';
    const checkSkinClear = !isFootwear && g.kind !== 'belt' && g.kind !== 'cloak';
    const halfNv = g.kind === 'armor' ? Math.floor(nv / 2) : nv;

    for (let v = 0; v < nv; v++) {
      let dx = 0, dy = 0, dz = 0;
      const baseOff = v * K;
      for (let j = 0; j < K; j++) {
        const si = indices[baseOff + j] * 3;
        const wt = weights[baseOff + j];
        dx += skinDelta[si] * wt;
        dy += skinDelta[si + 1] * wt;
        dz += skinDelta[si + 2] * wt;
      }
      let px = g.positions[v * 3] + dx;
      let py = g.positions[v * 3 + 1] + dy;
      let pz = g.positions[v * 3 + 2] + dz;

      if (checkSkinClear) {
        // Solidified armor shells pack outer verts [0..halfNv) and inner verts [halfNv..nv);
        // keep distinct clearances so inner shell never collapses onto outer shell and z-fights.
        const minClear = g.kind === 'armor' ? (v < halfNv ? 0.0058 : 0.0022) : 0.0055;
        const s0 = indices[baseOff] * 3;
        const rx = px - targetSkin[s0];
        const ry = py - targetSkin[s0 + 1];
        const rz = pz - targetSkin[s0 + 2];
        if (rx * rx + ry * ry + rz * rz < 0.028 * 0.028) {
          const nx = targetSkinNormals[s0];
          const ny = targetSkinNormals[s0 + 1];
          const nz = targetSkinNormals[s0 + 2];
          const sd = rx * nx + ry * ny + rz * nz;
          if (sd < minClear) {
            const push = minClear - sd;
            px += nx * push;
            py += ny * push;
            pz += nz * push;
          }
        }
      }
      if (isFootwear && py < 0) py = 0;

      outPos[v * 3] = px;
      outPos[v * 3 + 1] = py;
      outPos[v * 3 + 2] = pz;
    }

    const outNormals = computeNormals(outPos, g.indices);
    return {
      ...g,
      positions: outPos,
      normals: outNormals,
    };
  });
}
