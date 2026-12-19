import type { Vector3Tuple } from 'three';
import type { HumanParams } from '../params';
import { MPFB_BROW_LEFT_VERTS, MPFB_BROW_RIGHT_VERTS } from './body-kernel';
import { ensureBuiltinArchetypes } from './archetypes';
import {
  loadMpfbDetailTargets,
  loadMpfbMacroTargets,
  loadMpfbMesh,
  type EyeAnchorSpec,
  type UnpackedTargetBank,
} from './pack-reader';
import { applySculptLayers, ensureBuiltinSculptLayers, headScaleMask, headScalePivotVerts } from './sculpt';
import {
  MPFB_SKIN_VERTS,
  bustFeminineWeight,
  type ArchetypeDelta,
  type BoundsSummary,
  type EditLineStep,
  type EyePlacement,
  type MorphEvaluation,
  type TargetWeight,
} from './types';

const clamp01 = (v: number): number => Math.min(1, Math.max(0, v));
const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

const archetypeRegistry = new Map<string, ArchetypeDelta>();

export function registerArchetype(delta: ArchetypeDelta): void {
  archetypeRegistry.set(delta.id, delta);
}

export function listArchetypes(): readonly ArchetypeDelta[] {
  return [...archetypeRegistry.values()];
}

export function getArchetype(id: string): ArchetypeDelta | undefined {
  return archetypeRegistry.get(id);
}

function measureBounds(P: Float64Array | Float32Array): BoundsSummary {
  let x0 = Infinity, y0 = Infinity, z0 = Infinity;
  let x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
  for (let i = 0; i < MPFB_SKIN_VERTS; i++) {
    const x = P[i * 3], y = P[i * 3 + 1], z = P[i * 3 + 2];
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
    if (z < z0) z0 = z;
    if (z > z1) z1 = z;
  }
  const r = (v: number) => Number(v.toFixed(4));
  return {
    min: [r(x0), r(y0), r(z0)],
    max: [r(x1), r(y1), r(z1)],
    heightM: r(y1 - y0),
    widthM: r(x1 - x0),
    depthM: r(z1 - z0),
  };
}

function maxDiffMm(prev: Float64Array, cur: Float64Array): number {
  let max2 = 0;
  for (let i = 0; i < prev.length; i += 3) {
    const dx = cur[i] - prev[i];
    const dy = cur[i + 1] - prev[i + 1];
    const dz = cur[i + 2] - prev[i + 2];
    const d2 = dx * dx + dy * dy + dz * dz;
    if (d2 > max2) max2 = d2;
  }
  return Number((Math.sqrt(max2) * 1000).toFixed(2));
}

function applyBankTarget(P: Float64Array, bank: UnpackedTargetBank, id: string, weight: number): boolean {
  if (Math.abs(weight) < 1e-6) return false;
  const slice = bank.targets.get(id);
  if (!slice) return false;
  const f = weight * bank.unit;
  const { idx, d } = bank;
  for (let j = 0; j < slice.count; j++) {
    const off = slice.offset + j;
    const vi = idx[off] * 3;
    const di = off * 3;
    P[vi] += f * d[di];
    P[vi + 1] += f * d[di + 1];
    P[vi + 2] += f * d[di + 2];
  }
  return true;
}

interface MacroParts {
  gender: [string, number][];
  age: [string, number][];
  muscle: [string, number][];
  weight: [string, number][];
  height: [string, number][];
  proportions: [string, number][];
}

function splitMacroParts(
  gender: number,
  age: number,
  muscle: number,
  weight: number,
  heightRatio: number,
  proportions: number,
): MacroParts {
  const g = clamp01(gender);
  const a = Math.max(0.1875, clamp01(age));
  const m = clamp01(muscle);
  const w = clamp01(weight);
  const h = clamp01(heightRatio);
  const pr = clamp01(proportions);

  return {
    gender: [
      ['female', 1 - g],
      ['male', g],
    ],
    age:
      a < 0.5
        ? [
            ['child', 1 - (a - 0.1875) / 0.3125],
            ['young', (a - 0.1875) / 0.3125],
          ]
        : [
            ['young', 1 - (a - 0.5) / 0.5],
            ['old', (a - 0.5) / 0.5],
          ],
    muscle:
      m < 0.5
        ? [
            ['minmuscle', 1 - 2 * m],
            ['averagemuscle', 2 * m],
          ]
        : [
            ['averagemuscle', 2 - 2 * m],
            ['maxmuscle', 2 * m - 1],
          ],
    weight:
      w < 0.5
        ? [
            ['minweight', 1 - 2 * w],
            ['averageweight', 2 * w],
          ]
        : [
            ['averageweight', 2 - 2 * w],
            ['maxweight', 2 * w - 1],
          ],
    height: [
      ['minheight', Math.max(0, 1 - 2 * h)],
      ['maxheight', Math.max(0, 2 * h - 1)],
    ],
    proportions: [
      ['uncommonproportions', Math.max(0, 1 - 2 * pr)],
      ['idealproportions', Math.max(0, 2 * pr - 1)],
    ],
  };
}

function buildMacroStack(parts: MacroParts): TargetWeight[] {
  const out: TargetWeight[] = [];
  for (const [g, gw] of parts.gender) {
    for (const [a, aw] of parts.age) {
      if (gw * aw > 1e-6) out.push({ id: `race-${g}-${a}`, weight: gw * aw });
      for (const [m, mw] of parts.muscle) {
        for (const [w, ww] of parts.weight) {
          const b = gw * aw * mw * ww;
          if (b <= 1e-6) continue;
          out.push({ id: `universal-${g}-${a}-${m}-${w}`, weight: b });
          for (const [h, hw] of parts.height) {
            if (b * hw > 1e-6) out.push({ id: `height-${g}-${a}-${m}-${w}-${h}`, weight: b * hw });
          }
          for (const [pr, pw] of parts.proportions) {
            if (b * pw > 1e-6) out.push({ id: `proportions-${g}-${a}-${m}-${w}-${pr}`, weight: b * pw });
          }
        }
      }
    }
  }
  return out;
}

function buildBreastStack(parts: MacroParts, cupValue: number, firmnessValue: number, femaleWeight: number): TargetWeight[] {
  if (femaleWeight <= 1e-4) return [];
  const cup = clamp01(cupValue);
  const firm = clamp01(firmnessValue);
  const cupParts: [string, number][] =
    cup < 0.5
      ? [
          ['mincup', 1 - 2 * cup],
          ['averagecup', 2 * cup],
        ]
      : [
          ['averagecup', 2 - 2 * cup],
          ['maxcup', 2 * cup - 1],
        ];
  const firmParts: [string, number][] =
    firm < 0.5
      ? [
          ['minfirmness', 1 - 2 * firm],
          ['averagefirmness', 2 * firm],
        ]
      : [
          ['averagefirmness', 2 - 2 * firm],
          ['maxfirmness', 2 * firm - 1],
        ];

  // Adult/elder age weights normalized onto young/old (no child breast targets)
  const youngW = parts.age.find(([a]) => a === 'young')?.[1] ?? 0;
  const oldW = parts.age.find(([a]) => a === 'old')?.[1] ?? 0;
  const adultTotal = youngW + oldW;
  if (adultTotal <= 1e-4) return [];
  const adultAges: [string, number][] = [
    ['young', youngW],
    ['old', oldW],
  ];

  const out: TargetWeight[] = [];
  for (const [a, aw] of adultAges) {
    if (aw <= 1e-6) continue;
    for (const [m, mw] of parts.muscle) {
      for (const [w, ww] of parts.weight) {
        for (const [c, cw] of cupParts) {
          for (const [f, fw] of firmParts) {
            if (c === 'averagecup' && f === 'averagefirmness') continue;
            const wt = femaleWeight * aw * mw * ww * cw * fw;
            if (wt > 1e-6) out.push({ id: `breast-${a}-${m}-${w}-${c}-${f}`, weight: wt });
          }
        }
      }
    }
  }
  return out;
}

function pushBipolar(out: TargetWeight[], decrId: string, incrId: string, signed: number): void {
  const s = clamp(signed, -1.25, 1.25);
  if (s < -1e-4) out.push({ id: decrId, weight: -s });
  else if (s > 1e-4) out.push({ id: incrId, weight: s });
}

type HeadShapeParam =
  | 'head.shapeRound'
  | 'head.shapeOval'
  | 'head.shapeSquare'
  | 'head.shapeRectangular'
  | 'head.shapeTriangular'
  | 'head.shapeInvertedTriangular'
  | 'head.shapeDiamond';

const HEAD_SHAPE_TARGETS: ReadonlyArray<readonly [HeadShapeParam, string]> = [
  ['head.shapeRound', 'head.shape.round'],
  ['head.shapeOval', 'head.shape.oval'],
  ['head.shapeSquare', 'head.shape.square'],
  ['head.shapeRectangular', 'head.shape.rectangular'],
  ['head.shapeTriangular', 'head.shape.triangular'],
  ['head.shapeInvertedTriangular', 'head.shape.invertedTriangular'],
  ['head.shapeDiamond', 'head.shape.diamond'],
];

/** Sliders that run 0..1 with the base mesh at 50%. */
type CentredParam =
  | 'body.waistHeight' | 'body.nape' | 'body.legValgus' | 'body.armFat' | 'body.legFat'
  | 'body.pectorals' | 'body.lats' | 'body.deltoids' | 'body.upperArmMuscle' | 'body.forearmMuscle'
  | 'body.thighMuscle' | 'body.calfMuscle' | 'body.stomachTone'
  | 'head.fullness' | 'head.maturity' | 'head.doubleChin';

function buildDetailStack(params: HumanParams): TargetWeight[] {
  const out: TargetWeight[] = [];
  const heroic = clamp01(params['body.heroicMuscle']);
  const hourglass = clamp01(params['body.hourglass']);
  const centred = (id: CentredParam): number => (clamp01(params[id]) - 0.5) * 2;

  // Body & heroic sculpt drivers
  pushBipolar(out, 'torso.shoulderWidth.decr', 'torso.shoulderWidth.incr', (params['body.shoulderWidth'] - 1) / 0.18 + heroic * 0.45);
  pushBipolar(out, 'torso.chestWidth.decr', 'torso.chestWidth.incr', (params['body.chestWidth'] - 1) / 0.15 + heroic * 0.30);
  pushBipolar(out, 'torso.chestDepth.decr', 'torso.chestDepth.incr', (params['body.chestDepth'] - 1) / 0.15 + heroic * 0.25);
  // Muscle by region: each slider is centred on the base, and heroic musculature adds on top.
  pushBipolar(out, 'torso.pectorals.decr', 'torso.pectorals.incr', centred('body.pectorals') + heroic * 0.65);
  pushBipolar(out, 'torso.lats.decr', 'torso.lats.incr', centred('body.lats') + heroic * 0.60);
  if (heroic > 1e-4) out.push({ id: 'torso.vShape.incr', weight: heroic * 0.55 });
  pushBipolar(out, 'arm.deltoid.decr', 'arm.deltoid.incr', centred('body.deltoids') + heroic * 0.70);
  pushBipolar(out, 'arm.upperMuscle.decr', 'arm.upperMuscle.incr', centred('body.upperArmMuscle') + heroic * 0.55);
  pushBipolar(out, 'arm.lowerMuscle.decr', 'arm.lowerMuscle.incr', centred('body.forearmMuscle') + heroic * 0.40);
  pushBipolar(out, 'leg.upperMuscle.decr', 'leg.upperMuscle.incr', centred('body.thighMuscle') + heroic * 0.45);
  pushBipolar(out, 'leg.lowerMuscle.decr', 'leg.lowerMuscle.incr', centred('body.calfMuscle'));
  pushBipolar(
    out,
    'torso.stomachTone.decr',
    'torso.stomachTone.incr',
    centred('body.stomachTone') + heroic * 0.60 + hourglass * 0.30,
  );
  pushBipolar(out, 'torso.waistWidth.decr', 'torso.waistWidth.incr', (params['body.waistWidth'] - 1) / 0.18 - hourglass * 0.45 - heroic * 0.15);
  pushBipolar(out, 'torso.hipWidth.decr', 'torso.hipWidth.incr', (params['body.hipWidth'] - 1) / 0.18 + hourglass * 0.38);
  pushBipolar(out, 'torso.hipDepth.decr', 'torso.hipDepth.incr', (params['body.hipDepth'] - 1) / 0.15);
  if (hourglass > 1e-4) {
    out.push({ id: 'torso.hipCirc.incr', weight: hourglass * 0.25 });
    out.push({ id: 'torso.glutes.incr', weight: hourglass * 0.35 });
  }
  pushBipolar(out, 'torso.belly.decr', 'torso.belly.incr', params['body.belly'] * 0.85);
  pushBipolar(out, 'torso.glutes.decr', 'torso.glutes.incr', (params['body.glutes'] - 0.35) * 1.1);
  pushBipolar(out, 'neck.girth.decr', 'neck.girth.incr', (params['body.neckGirth'] - 1) / 0.18 + heroic * 0.35);
  pushBipolar(out, 'arm.girth.decr', 'arm.girth.incr', (params['body.armGirth'] - 1) / 0.18);
  pushBipolar(out, 'leg.girth.decr', 'leg.girth.incr', (params['body.legGirth'] - 1) / 0.18);
  pushBipolar(out, 'torso.length.decr', 'torso.length.incr', (params['frame.torsoLength'] - 1) / 0.1);
  pushBipolar(out, 'arm.length.decr', 'arm.length.incr', (params['frame.armLength'] - 1) / 0.12);
  pushBipolar(out, 'leg.length.decr', 'leg.length.incr', (params['frame.legLength'] - 1) / 0.12);

  // Proportions by segment
  pushBipolar(out, 'neck.length.decr', 'neck.length.incr', (params['frame.neckLength'] - 1) / 0.15);
  pushBipolar(out, 'torso.upperLength.decr', 'torso.upperLength.incr', (params['frame.upperTorsoLength'] - 1) / 0.1);
  pushBipolar(out, 'torso.lowerLength.decr', 'torso.lowerLength.incr', (params['frame.lowerTorsoLength'] - 1) / 0.1);
  pushBipolar(out, 'torso.pelvisHeight.decr', 'torso.pelvisHeight.incr', (params['frame.pelvisHeight'] - 1) / 0.1);
  pushBipolar(out, 'arm.upperLength.decr', 'arm.upperLength.incr', (params['frame.upperArmLength'] - 1) / 0.12);
  pushBipolar(out, 'arm.lowerLength.decr', 'arm.lowerLength.incr', (params['frame.forearmLength'] - 1) / 0.12);
  pushBipolar(out, 'leg.upperLength.decr', 'leg.upperLength.incr', (params['frame.thighLength'] - 1) / 0.12);
  pushBipolar(out, 'leg.lowerLength.decr', 'leg.lowerLength.incr', (params['frame.shinLength'] - 1) / 0.12);
  pushBipolar(out, 'torso.waistHeight.down', 'torso.waistHeight.up', centred('body.waistHeight'));

  // Neck, limb segments, hands and feet
  pushBipolar(out, 'neck.width.decr', 'neck.width.incr', (params['body.neckWidth'] - 1) / 0.15);
  pushBipolar(out, 'neck.depth.decr', 'neck.depth.incr', (params['body.neckDepth'] - 1) / 0.15);
  pushBipolar(out, 'neck.nape.decr', 'neck.nape.incr', centred('body.nape'));
  pushBipolar(out, 'arm.wristGirth.decr', 'arm.wristGirth.incr', (params['body.wristGirth'] - 1) / 0.15);
  pushBipolar(out, 'leg.thighGirth.decr', 'leg.thighGirth.incr', (params['body.thighGirth'] - 1) / 0.15);
  pushBipolar(out, 'leg.kneeGirth.decr', 'leg.kneeGirth.incr', (params['body.kneeGirth'] - 1) / 0.15);
  pushBipolar(out, 'leg.calfGirth.decr', 'leg.calfGirth.incr', (params['body.calfGirth'] - 1) / 0.15);
  pushBipolar(out, 'leg.ankleGirth.decr', 'leg.ankleGirth.incr', (params['body.ankleGirth'] - 1) / 0.15);
  pushBipolar(out, 'leg.valgus.decr', 'leg.valgus.incr', centred('body.legValgus'));
  const armFat = centred('body.armFat');
  pushBipolar(out, 'arm.upperFat.decr', 'arm.upperFat.incr', armFat);
  pushBipolar(out, 'arm.lowerFat.decr', 'arm.lowerFat.incr', armFat);
  const legFat = centred('body.legFat');
  pushBipolar(out, 'leg.upperFat.decr', 'leg.upperFat.incr', legFat);
  pushBipolar(out, 'leg.lowerFat.decr', 'leg.lowerFat.incr', legFat);
  // Hand and foot size reach past the authored range (to the 1.25 cap) at the slider ends.
  pushBipolar(out, 'hand.scale.decr', 'hand.scale.incr', (params['body.handSize'] - 1) / 0.12);
  pushBipolar(out, 'hand.fingerLength.decr', 'hand.fingerLength.incr', (params['body.fingerLength'] - 1) / 0.15);
  pushBipolar(out, 'hand.fingerGirth.decr', 'hand.fingerGirth.incr', (params['body.fingerGirth'] - 1) / 0.15);
  if (params['body.handClaws'] > 1e-4) {
    out.push({ id: 'hand.claws', weight: clamp01(params['body.handClaws']) });
  }
  if (params['body.hunch'] > 1e-4) {
    out.push({ id: 'body.hunch', weight: clamp01(params['body.hunch']) });
  }
  if (params['body.bruteBulk'] > 1e-4) {
    out.push({ id: 'body.bruteBulk', weight: clamp01(params['body.bruteBulk']) });
  }
  if (params['body.emaciated'] > 1e-4) {
    out.push({ id: 'body.emaciated', weight: clamp01(params['body.emaciated']) });
  }
  pushBipolar(out, 'foot.scale.decr', 'foot.scale.incr', (params['body.footSize'] - 1) / 0.12);
  pushBipolar(out, 'foot.width.decr', 'foot.width.incr', (params['body.footWidth'] - 1) / 0.15);
  pushBipolar(out, 'foot.length.decr', 'foot.length.incr', (params['body.footLength'] - 1) / 0.15);

  // Extra rounded fullness for heroic feminine bust (> 0.55) without conical tipping
  const bust = clamp01(params['body.chestShape']);
  const fem = 1 - clamp01(params['body.gender']);
  if (fem > 0.1 && bust > 0.55) {
    const extra = ((bust - 0.55) / 0.45) * fem;
    out.push({ id: 'breast.volumeVert.up', weight: extra * 0.45 });
  }

  // Bust placement and apex shape share the breast stack's feminine weighting,
  // so a masculine chest is not dragged around by the placement controls.
  const femaleWeight = bustFeminineWeight(params);
  if (femaleWeight > 1e-4) {
    const bipolar = (value: number): number => (clamp01(value) - 0.5) * 2 * femaleWeight;
    pushBipolar(out, 'breast.lift.down', 'breast.lift.up', bipolar(params['body.bustLift']));
    pushBipolar(out, 'breast.dist.decr', 'breast.dist.incr', bipolar(params['body.bustSpacing']));
    pushBipolar(out, 'breast.point.decr', 'breast.point.incr', bipolar(params['body.bustPoint']));
    pushBipolar(out, 'breast.volumeVert.down', 'breast.volumeVert.up', bipolar(params['body.bustVertical']));
  }

  // Nipple projection above 50% uses official CC0 MPFB2 nipple-point-incr target
  const nipProj = clamp01(params['body.nippleProjection'] ?? 0.5);
  if (nipProj > 0.501) {
    out.push({ id: 'breast.nipplePoint.incr', weight: (nipProj - 0.5) / 0.5 });
  }

  // Head & Face
  pushBipolar(out, 'head.width.decr', 'head.width.incr', (params['head.width'] - 1) / 0.14);
  pushBipolar(out, 'head.height.decr', 'head.height.incr', (params['head.height'] - 1) / 0.14);
  pushBipolar(out, 'head.depth.decr', 'head.depth.incr', (params['head.depth'] - 1) / 0.14);
  pushBipolar(out, 'head.jawWidth.decr', 'head.jawWidth.incr', (params['head.jawWidth'] - 1) / 0.18);
  if (params['head.underbite'] > 1e-4) {
    out.push({ id: 'head.underbite', weight: clamp01(params['head.underbite']) });
  }
  pushBipolar(out, 'head.chin.decr', 'head.chin.incr', (params['head.chin'] - 1) / 0.2);
  pushBipolar(out, 'head.cheekbones.decr', 'head.cheekbones.incr', (params['head.cheekbones'] - 0.45) * 1.4);
  pushBipolar(out, 'head.brow.decr', 'head.brow.incr', (params['head.brow'] - 0.4) * 1.4);
  pushBipolar(out, 'head.noseWidth.decr', 'head.noseWidth.incr', (params['head.noseWidth'] - 1) / 0.25);
  pushBipolar(out, 'head.noseLength.decr', 'head.noseLength.incr', (params['head.noseLength'] - 1) / 0.2);
  pushBipolar(out, 'head.noseTip.down', 'head.noseTip.up', (params['head.noseTip'] - 0.5) * 2);
  pushBipolar(out, 'head.eyeSize.decr', 'head.eyeSize.incr', (params['head.eyeSize'] - 1) / 0.22);
  pushBipolar(out, 'head.eyeSpacing.in', 'head.eyeSpacing.out', (params['head.eyeSpacing'] - 1) / 0.14);
  // The slider is in degrees over ±10; its full travel maps onto the corner target's ±1.
  pushBipolar(out, 'head.eyeTilt.down', 'head.eyeTilt.up', params['head.eyeTilt'] / 10);
  pushBipolar(out, 'head.mouthWidth.decr', 'head.mouthWidth.incr', (params['head.mouthWidth'] - 1) / 0.18);
  pushBipolar(out, 'head.lipThickness.decr', 'head.lipThickness.incr', (params['head.lipThickness'] - 1) / 0.35);
  pushBipolar(out, 'head.earSize.decr', 'head.earSize.incr', (params['head.earSize'] - 1) / 0.25);
  if (params['head.earPointed'] > 1e-4) {
    out.push({ id: 'head.earPointed', weight: clamp01(params['head.earPointed']) });
  }
  pushBipolar(out, 'head.backDepth.decr', 'head.backDepth.incr', (params['head.backDepth'] - 1) / 0.1);
  pushBipolar(out, 'head.fat.decr', 'head.fat.incr', centred('head.fullness'));
  pushBipolar(out, 'head.age.decr', 'head.age.incr', centred('head.maturity'));
  pushBipolar(out, 'neck.doubleChin.decr', 'neck.doubleChin.incr', centred('head.doubleChin'));
  for (const [param, target] of HEAD_SHAPE_TARGETS) {
    const weight = clamp01(params[param]);
    if (weight > 1e-4) out.push({ id: target, weight });
  }

  return out;
}

function solveLinear6(A: Float64Array, b: Float64Array): Float64Array | null {
  const M = new Float64Array(36);
  const rhs = new Float64Array(6);
  M.set(A);
  rhs.set(b);
  for (let col = 0; col < 6; col++) {
    let piv = col;
    let best = Math.abs(M[col * 6 + col]);
    for (let r = col + 1; r < 6; r++) {
      const v = Math.abs(M[r * 6 + col]);
      if (v > best) {
        best = v;
        piv = r;
      }
    }
    if (best < 1e-14) return null;
    if (piv !== col) {
      for (let k = col; k < 6; k++) {
        const tmp = M[col * 6 + k];
        M[col * 6 + k] = M[piv * 6 + k];
        M[piv * 6 + k] = tmp;
      }
      const tr = rhs[col];
      rhs[col] = rhs[piv];
      rhs[piv] = tr;
    }
    const diag = M[col * 6 + col];
    for (let r = col + 1; r < 6; r++) {
      const f = M[r * 6 + col] / diag;
      if (f === 0) continue;
      for (let k = col; k < 6; k++) M[r * 6 + k] -= f * M[col * 6 + k];
      rhs[r] -= f * rhs[col];
    }
  }
  const x = new Float64Array(6);
  for (let r = 5; r >= 0; r--) {
    let s = rhs[r];
    for (let k = r + 1; k < 6; k++) s -= M[r * 6 + k] * x[k];
    x[r] = s / M[r * 6 + r];
  }
  return x;
}

interface NippleSideRings {
  nip: number[];
  ring1: number[];
  ring2: number[];
  ring3: number[];
  collarTris: number[];
  patchNeighbors: Map<number, number[]>;
}

let cachedNippleRings: [NippleSideRings, NippleSideRings] | null = null;

function getNippleSideRings(skinTri: Uint16Array): [NippleSideRings, NippleSideRings] {
  if (cachedNippleRings) return cachedNippleRings;
  const nq = skinTri.length / 6;
  const adj = new Map<number, Set<number>>();
  const addE = (u: number, v: number) => {
    let su = adj.get(u);
    if (!su) { su = new Set(); adj.set(u, su); }
    su.add(v);
    let sv = adj.get(v);
    if (!sv) { sv = new Set(); adj.set(v, sv); }
    sv.add(u);
  };
  for (let q = 0; q < nq; q++) {
    const t = q * 6;
    const a = skinTri[t], b = skinTri[t + 1], c = skinTri[t + 2], d = skinTri[t + 5];
    addE(a, b); addE(b, c); addE(c, d); addE(d, a);
  }
  const buildSide = (startIdx: number): NippleSideRings => {
    const nip = Array.from({ length: 16 }, (_, i) => startIdx + i);
    const seen = new Set(nip);
    const expand = (frontier: number[]) => {
      const next: number[] = [];
      for (const u of frontier) {
        for (const v of adj.get(u) ?? []) {
          if (!seen.has(v)) {
            seen.add(v);
            next.push(v);
          }
        }
      }
      return next;
    };
    const ring1 = expand(nip);
    const ring2 = expand(ring1);
    const ring3 = expand(ring2);
    const r2Set = new Set(ring2);
    const collarTris: number[] = [];
    for (let t = 0; t < skinTri.length; t += 3) {
      if (r2Set.has(skinTri[t]) || r2Set.has(skinTri[t + 1]) || r2Set.has(skinTri[t + 2])) {
        collarTris.push(t);
      }
    }
    const patchNeighbors = new Map<number, number[]>();
    for (const v of [...nip, ...ring1]) {
      patchNeighbors.set(v, [...(adj.get(v) ?? [])]);
    }
    return { nip, ring1, ring2, ring3, collarTris, patchNeighbors };
  };
  cachedNippleRings = [buildSide(1778), buildSide(8450)];
  return cachedNippleRings;
}

/**
 * Smooth the bust apex across each 16-vert nipple + inner areola collar onto a
 * least-squares quadratic breast dome fitted to the surrounding smooth collar
 * (`ring2` + `ring3`). Works cleanly across flat pectoral chests and large
 * heroic busts with zero poking and zero concave dimpling.
 */
function applyNippleDomeSmooth(P: Float64Array, skinTri: Uint16Array, flat: number): void {
  const sides = getNippleSideRings(skinTri);
  for (const side of sides) {
    // 1. Center & outward normal from ring2 collar triangles
    let ox = 0, oy = 0, oz = 0;
    for (const v of side.ring2) {
      ox += P[v * 3]; oy += P[v * 3 + 1]; oz += P[v * 3 + 2];
    }
    ox /= side.ring2.length; oy /= side.ring2.length; oz /= side.ring2.length;

    let nx = 0, ny = 0, nz = 0;
    for (const t of side.collarTris) {
      const a = skinTri[t] * 3, b = skinTri[t + 1] * 3, c = skinTri[t + 2] * 3;
      const ux = P[b] - P[a], uy = P[b + 1] - P[a + 1], uz = P[b + 2] - P[a + 2];
      const vx = P[c] - P[a], vy = P[c + 1] - P[a + 1], vz = P[c + 2] - P[a + 2];
      nx += uy * vz - uz * vy;
      ny += uz * vx - ux * vz;
      nz += ux * vy - uy * vx;
    }
    const nLen = Math.hypot(nx, ny, nz) || 1;
    nx /= nLen; ny /= nLen; nz /= nLen;

    // 2. Orthonormal tangent basis (T1, T2, N)
    let t1x = 1 - nx * nx, t1y = -nx * ny, t1z = -nx * nz;
    const t1Len = Math.hypot(t1x, t1y, t1z);
    if (t1Len < 1e-6) { t1x = 0; t1y = 1; t1z = 0; }
    else { t1x /= t1Len; t1y /= t1Len; t1z /= t1Len; }
    const t2x = ny * t1z - nz * t1y;
    const t2y = nz * t1x - nx * t1z;
    const t2z = nx * t1y - ny * t1x;

    // 3. Weighted least-squares quadratic dome fit h(u, v) = c0 + c1*u + c2*v + c3*u^2 + c4*u*v + c5*v^2
    const A = new Float64Array(36);
    const rhs = new Float64Array(6);
    const basis = new Float64Array(6);
    const addSample = (vIdx: number, wt: number) => {
      const dx = P[vIdx * 3] - ox;
      const dy = P[vIdx * 3 + 1] - oy;
      const dz = P[vIdx * 3 + 2] - oz;
      const u = dx * t1x + dy * t1y + dz * t1z;
      const v = dx * t2x + dy * t2y + dz * t2z;
      const h = dx * nx + dy * ny + dz * nz;
      basis[0] = 1; basis[1] = u; basis[2] = v;
      basis[3] = u * u; basis[4] = u * v; basis[5] = v * v;
      for (let r = 0; r < 6; r++) {
        rhs[r] += wt * basis[r] * h;
        for (let c = 0; c < 6; c++) A[r * 6 + c] += wt * basis[r] * basis[c];
      }
    };
    for (const v of side.ring2) addSample(v, 3.0);
    for (const v of side.ring3) addSample(v, 1.0);
    for (let k = 0; k < 6; k++) A[k * 6 + k] += 1e-9;

    const coeff = solveLinear6(A, rhs);
    if (!coeff) continue;

    const evalDome = (u: number, v: number) =>
      coeff[0] + coeff[1] * u + coeff[2] * v + coeff[3] * u * u + coeff[4] * u * v + coeff[5] * v * v;

    // 4. Compute the 100% smooth dome target for nip (w=1.0) & ring1 (w=0.85), then blend linearly by `flat`
    const patchVerts = [...side.nip, ...side.ring1];
    const origPos = new Float64Array(patchVerts.length * 3);
    for (let i = 0; i < patchVerts.length; i++) {
      const vIdx = patchVerts[i];
      origPos[i * 3] = P[vIdx * 3];
      origPos[i * 3 + 1] = P[vIdx * 3 + 1];
      origPos[i * 3 + 2] = P[vIdx * 3 + 2];
    }

    const projectToDome = (verts: number[], wGroup: number) => {
      for (const vIdx of verts) {
        const dx = P[vIdx * 3] - ox;
        const dy = P[vIdx * 3 + 1] - oy;
        const dz = P[vIdx * 3 + 2] - oz;
        const u = dx * t1x + dy * t1y + dz * t1z;
        const v = dx * t2x + dy * t2y + dz * t2z;
        const hAct = dx * nx + dy * ny + dz * nz;
        const dh = wGroup * (evalDome(u, v) - hAct);
        P[vIdx * 3] += dh * nx;
        P[vIdx * 3 + 1] += dh * ny;
        P[vIdx * 3 + 2] += dh * nz;
      }
    };
    projectToDome(side.nip, 1.0);
    projectToDome(side.ring1, 0.85);

    // 5. Gentle tangential relaxation on the 100% dome inner cap (keeps quads evenly spaced on large busts)
    for (let pass = 0; pass < 2; pass++) {
      const nextU = new Float64Array(side.nip.length);
      const nextV = new Float64Array(side.nip.length);
      for (let i = 0; i < side.nip.length; i++) {
        const vIdx = side.nip[i];
        const nbs = side.patchNeighbors.get(vIdx)!;
        let ax = 0, ay = 0, az = 0;
        for (const nb of nbs) {
          ax += P[nb * 3]; ay += P[nb * 3 + 1]; az += P[nb * 3 + 2];
        }
        ax /= nbs.length; ay /= nbs.length; az /= nbs.length;
        const x = P[vIdx * 3] + 0.25 * (ax - P[vIdx * 3]);
        const y = P[vIdx * 3 + 1] + 0.25 * (ay - P[vIdx * 3 + 1]);
        const z = P[vIdx * 3 + 2] + 0.25 * (az - P[vIdx * 3 + 2]);
        const dx = x - ox, dy = y - oy, dz = z - oz;
        nextU[i] = dx * t1x + dy * t1y + dz * t1z;
        nextV[i] = dx * t2x + dy * t2y + dz * t2z;
      }
      for (let i = 0; i < side.nip.length; i++) {
        const vIdx = side.nip[i];
        const u = nextU[i], v = nextV[i];
        const hDom = evalDome(u, v);
        P[vIdx * 3] = ox + u * t1x + v * t2x + hDom * nx;
        P[vIdx * 3 + 1] = oy + u * t1y + v * t2y + hDom * ny;
        P[vIdx * 3 + 2] = oz + u * t1z + v * t2z + hDom * nz;
      }
    }

    // 6. Linear blend between original anatomy (flat=0) and smooth dome (flat=1)
    if (flat < 1) {
      for (let i = 0; i < patchVerts.length; i++) {
        const vIdx = patchVerts[i];
        P[vIdx * 3] = origPos[i * 3] + flat * (P[vIdx * 3] - origPos[i * 3]);
        P[vIdx * 3 + 1] = origPos[i * 3 + 1] + flat * (P[vIdx * 3 + 1] - origPos[i * 3 + 1]);
        P[vIdx * 3 + 2] = origPos[i * 3 + 2] + flat * (P[vIdx * 3 + 2] - origPos[i * 3 + 2]);
      }
    }
  }
}

function computeWeldedNormals(P: Float32Array, skinTri: Uint16Array): Float32Array {
  const N = new Float32Array(P.length);
  for (let t = 0; t < skinTri.length; t += 3) {
    const a = skinTri[t] * 3, b = skinTri[t + 1] * 3, c = skinTri[t + 2] * 3;
    const ax = P[a], ay = P[a + 1], az = P[a + 2];
    const ux = P[b] - ax, uy = P[b + 1] - ay, uz = P[b + 2] - az;
    const vx = P[c] - ax, vy = P[c + 1] - ay, vz = P[c + 2] - az;
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    N[a] += nx; N[a + 1] += ny; N[a + 2] += nz;
    N[b] += nx; N[b + 1] += ny; N[b + 2] += nz;
    N[c] += nx; N[c + 1] += ny; N[c + 2] += nz;
  }
  for (let i = 0; i < N.length; i += 3) {
    const len = Math.hypot(N[i], N[i + 1], N[i + 2]) || 1;
    N[i] /= len; N[i + 1] /= len; N[i + 2] /= len;
  }
  return N;
}

function centroidOfSkin(P: Float32Array, indices: number[]): Vector3Tuple {
  let x = 0, y = 0, z = 0;
  for (const i of indices) {
    x += P[i * 3];
    y += P[i * 3 + 1];
    z += P[i * 3 + 2];
  }
  const n = Math.max(1, indices.length);
  return [x / n, y / n, z / n];
}

function computeEyePlacement(
  P: Float32Array,
  baseP: Float32Array,
  spec: EyeAnchorSpec,
): EyePlacement {
  const curC = centroidOfSkin(P, spec.anchors);
  const baseC = centroidOfSkin(baseP, spec.anchors);
  // Measure local socket scale ratio around the anchor ring
  let rCur = 0, rBase = 0;
  for (const i of spec.anchors) {
    rCur += Math.hypot(P[i * 3] - curC[0], P[i * 3 + 1] - curC[1], P[i * 3 + 2] - curC[2]);
    rBase += Math.hypot(baseP[i * 3] - baseC[0], baseP[i * 3 + 1] - baseC[1], baseP[i * 3 + 2] - baseC[2]);
  }
  const scale = rBase > 1e-6 ? clamp(rCur / rBase, 0.75, 1.35) : 1;
  return {
    center: [
      curC[0] + spec.offset[0] * scale,
      curC[1] + spec.offset[1] * scale,
      curC[2] + spec.offset[2] * scale,
    ],
    radius: spec.radius * scale,
  };
}

export interface EvaluateMorphOptions {
  /** Stop evaluation after this Edit Line step index (0..5). Useful for step-through debugging. */
  maxStep?: number;
  /** Optional custom archetype id + weight overriding params. */
  archetypeId?: string;
  archetypeWeight?: number;
}

/**
 * Evaluate the MPFB2 parametric morph Edit Line in pure TypeScript.
 * Deterministic, side-effect free, and step-auditable from step 0 (base) to step 5 (proportions).
 */
export function evaluateMpfbMorph(params: HumanParams, options: EvaluateMorphOptions = {}): MorphEvaluation {
  ensureBuiltinArchetypes();
  ensureBuiltinSculptLayers();
  const mesh = loadMpfbMesh();
  const macroBank = loadMpfbMacroTargets();
  const detailBank = loadMpfbDetailTargets();
  const maxStep = options.maxStep ?? 5;

  const P = Float64Array.from(mesh.base);
  const prev = new Float64Array(P.length);
  const steps: EditLineStep[] = [];

  // Step 0: Base mesh
  steps.push({
    index: 0,
    stage: 'base',
    label: 'MPFB2 13,380-vert CC0 base mesh',
    params: { skinVerts: mesh.skinVerts, renderVerts: mesh.renderVerts, triangles: mesh.triangles },
    targetsApplied: [],
    maxDisplacementMm: 0,
    bounds: measureBounds(P),
  });

  // Step 1: Optional shared-topology archetype delta
  if (maxStep >= 1) {
    prev.set(P);
    const archId = options.archetypeId ?? params['body.archetype'];
    const archWeight = clamp(options.archetypeWeight ?? (archId && archId !== 'neutral' ? 1 : 0), 0, 1.5);
    const arch = archId && archId !== 'neutral' ? archetypeRegistry.get(archId) : undefined;
    const applied: TargetWeight[] = [];
    if (arch && archWeight > 1e-5) {
      for (let j = 0; j < arch.indices.length; j++) {
        const vi = arch.indices[j] * 3;
        const dj = j * 3;
        P[vi] += archWeight * arch.deltas[dj];
        P[vi + 1] += archWeight * arch.deltas[dj + 1];
        P[vi + 2] += archWeight * arch.deltas[dj + 2];
      }
      applied.push({ id: `archetype:${arch.id}`, weight: Number(archWeight.toFixed(4)) });
    }
    steps.push({
      index: 1,
      stage: 'archetype',
      label: arch ? `Archetype: ${arch.label}` : 'Archetype: neutral',
      params: { archetype: archId ?? 'neutral', weight: Number(archWeight.toFixed(3)) },
      targetsApplied: applied,
      maxDisplacementMm: maxDiffMm(prev, P),
      bounds: measureBounds(P),
    });
  }

  // Compute macro interpolation parts once
  const gender = clamp01(params['body.gender']);
  const age = clamp01(params['body.age']);
  const muscle = clamp01(params['body.muscle']);
  const weight = clamp01(params['body.fat']);
  const heightNorm = clamp01((params['frame.height'] - 1.45) / (2.05 - 1.45));
  const proportions = clamp01(params['body.proportions']);
  const macroParts = splitMacroParts(gender, age, muscle, weight, heightNorm, proportions);

  // Step 2: Convex macrodetails grid (+ idealproportions)
  if (maxStep >= 2) {
    prev.set(P);
    const stack = buildMacroStack(macroParts);
    const applied: TargetWeight[] = [];
    for (const tw of stack) {
      if (applyBankTarget(P, macroBank, tw.id, tw.weight)) {
        applied.push({ id: tw.id, weight: Number(tw.weight.toFixed(4)) });
      }
    }
    steps.push({
      index: 2,
      stage: 'macro',
      label: 'MakeHuman convex macro grid + proportions',
      params: {
        gender: Number(gender.toFixed(3)),
        age: Number(age.toFixed(3)),
        muscle: Number(muscle.toFixed(3)),
        weight: Number(weight.toFixed(3)),
        heightNorm: Number(heightNorm.toFixed(3)),
        proportions: Number(proportions.toFixed(3)),
      },
      targetsApplied: applied,
      maxDisplacementMm: maxDiffMm(prev, P),
      bounds: measureBounds(P),
    });
  }

  // Step 3: Macro-conditioned breast cup x firmness grid
  if (maxStep >= 3) {
    prev.set(P);
    const bust = clamp01(params['body.chestShape']);
    const archId = options.archetypeId ?? params['body.archetype'];
    // Natural gravity curve on heroic-dancer vs lifted high firmness on fae/rogue/hourglass
    const baseFirm = archId === 'heroic-dancer' ? 0.30 : archId === 'heroic-fae' || archId === 'agile-rogue' ? 0.90 : 0.55;
    const firmness = clamp01(baseFirm + params['body.hourglass'] * 0.25);
    // Female weight: full on female builds, softly allowed when chestShape is explicitly raised
    const femaleWeight = bustFeminineWeight(params);
    const stack = buildBreastStack(macroParts, bust, firmness, femaleWeight);
    const applied: TargetWeight[] = [];
    for (const tw of stack) {
      if (applyBankTarget(P, detailBank, tw.id, tw.weight)) {
        applied.push({ id: tw.id, weight: Number(tw.weight.toFixed(4)) });
      }
    }
    steps.push({
      index: 3,
      stage: 'bust',
      label: 'Macro-conditioned breast cup & firmness',
      params: {
        cup: Number(bust.toFixed(3)),
        firmness: Number(firmness.toFixed(3)),
        femaleWeight: Number(femaleWeight.toFixed(3)),
      },
      targetsApplied: applied,
      maxDisplacementMm: maxDiffMm(prev, P),
      bounds: measureBounds(P),
    });
  }

  // Step 4: Curated anatomical & facial detail morphs
  if (maxStep >= 4) {
    prev.set(P);
    const stack = buildDetailStack(params);
    const applied: TargetWeight[] = [];
    for (const tw of stack) {
      if (applyBankTarget(P, detailBank, tw.id, tw.weight)) {
        applied.push({ id: tw.id, weight: Number(tw.weight.toFixed(4)) });
      }
    }
    const nipProj = clamp01(params['body.nippleProjection'] ?? 0.5);
    if (nipProj < 0.499) {
      const flat = (0.5 - nipProj) / 0.5;
      applyNippleDomeSmooth(P, mesh.skinTri, flat);
      applied.push({ id: 'breast.nippleDomeSmooth', weight: Number(flat.toFixed(4)) });
    }
    // Localized sculpt layers run last so they can blend what the targets left sharp.
    applied.push(...applySculptLayers(P, params));
    steps.push({
      index: 4,
      stage: 'details',
      label: 'Curated anatomical & facial detail morphs',
      params: {
        heroicMuscle: Number(params['body.heroicMuscle'].toFixed(3)),
        hourglass: Number(params['body.hourglass'].toFixed(3)),
        nippleProjection: Number(nipProj.toFixed(3)),
        detailCount: applied.length,
      },
      targetsApplied: applied,
      maxDisplacementMm: maxDiffMm(prev, P),
      bounds: measureBounds(P),
    });
  }

  // Step 5: Exact stature scaling, head size scaling, and floor grounding (Y >= 0)
  let heightM: number;
  if (maxStep >= 5) {
    prev.set(P);
    // Optional smooth head size scale around the top of the neck
    const headScale = clamp(params['frame.headSize'], 0.84, 1.18);
    if (Math.abs(headScale - 1) > 1e-4) {
      const pivotRing = headScalePivotVerts();
      const neckIdx = pivotRing.length ? pivotRing : mesh.landmarks.neck;
      let nx = 0, ny = 0, nz = 0;
      for (const i of neckIdx) {
        nx += P[i * 3]; ny += P[i * 3 + 1]; nz += P[i * 3 + 2];
      }
      nx /= neckIdx.length; ny /= neckIdx.length; nz /= neckIdx.length;
      // Full scale on the skull and face, easing to none where the neck meets the
      // torso, so the collar ring stays put and the neck absorbs the change.
      const headWeight = headScaleMask();
      for (let i = 0; i < MPFB_SKIN_VERTS; i++) {
        const w = headWeight[i];
        if (w > 0) {
          const s = 1 + (headScale - 1) * w;
          P[i * 3] = nx + (P[i * 3] - nx) * s;
          P[i * 3 + 1] = ny + (P[i * 3 + 1] - ny) * s;
          P[i * 3 + 2] = nz + (P[i * 3 + 2] - nz) * s;
        }
      }
    }

    // Ground to Y=0, center X/Z, and match requested frame.height
    let y0 = Infinity, y1 = -Infinity, cx = 0, cz = 0;
    for (let i = 0; i < MPFB_SKIN_VERTS; i++) {
      const y = P[i * 3 + 1];
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      cx += P[i * 3];
      cz += P[i * 3 + 2];
    }
    cx /= MPFB_SKIN_VERTS;
    cz /= MPFB_SKIN_VERTS;
    const rawH = Math.max(0.1, y1 - y0);
    const scale = params['frame.height'] / rawH;
    for (let i = 0; i < MPFB_SKIN_VERTS; i++) {
      P[i * 3] = (P[i * 3] - cx) * scale;
      P[i * 3 + 1] = (P[i * 3 + 1] - y0) * scale;
      P[i * 3 + 2] = (P[i * 3 + 2] - cz) * scale;
    }
    heightM = params['frame.height'];
    steps.push({
      index: 5,
      stage: 'proportions',
      label: 'Stature, head scale & floor grounding',
      params: {
        targetHeightM: Number(params['frame.height'].toFixed(4)),
        scaleFactor: Number(scale.toFixed(4)),
        headSize: Number(headScale.toFixed(3)),
      },
      targetsApplied: [],
      maxDisplacementMm: maxDiffMm(prev, P),
      bounds: measureBounds(P),
    });
  } else {
    // Still ground to Y=0 and center X/Z for clean inspection of intermediate steps
    let y0 = Infinity, y1 = -Infinity, cx = 0, cz = 0;
    for (let i = 0; i < MPFB_SKIN_VERTS; i++) {
      const y = P[i * 3 + 1];
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      cx += P[i * 3];
      cz += P[i * 3 + 2];
    }
    cx /= MPFB_SKIN_VERTS;
    cz /= MPFB_SKIN_VERTS;
    for (let i = 0; i < MPFB_SKIN_VERTS; i++) {
      P[i * 3] -= cx;
      P[i * 3 + 1] -= y0;
      P[i * 3 + 2] -= cz;
    }
    heightM = y1 - y0;
  }

  const skinPositions = Float32Array.from(P);
  const skinNormals = computeWeldedNormals(skinPositions, mesh.skinTri);

  // Expand to UV-split render buffers (welded normals copied across UV seams!)
  const renderPositions = new Float32Array(mesh.renderVerts * 3);
  const renderNormals = new Float32Array(mesh.renderVerts * 3);
  const { uvMap } = mesh;
  for (let r = 0; r < mesh.renderVerts; r++) {
    const s = uvMap[r] * 3;
    const o = r * 3;
    renderPositions[o] = skinPositions[s];
    renderPositions[o + 1] = skinPositions[s + 1];
    renderPositions[o + 2] = skinPositions[s + 2];
    renderNormals[o] = skinNormals[s];
    renderNormals[o + 1] = skinNormals[s + 1];
    renderNormals[o + 2] = skinNormals[s + 2];
  }

  const landmarks: Record<string, Vector3Tuple> = {};
  for (const [k, indices] of Object.entries(mesh.landmarks)) {
    landmarks[k] = centroidOfSkin(skinPositions, indices);
  }

  return {
    topology: {
      basisId: 'mpfb',
      skinVerts: mesh.skinVerts,
      renderVerts: mesh.renderVerts,
      skinTri: mesh.skinTri,
      regions: mesh.regions,
      browVerts: {
        left: MPFB_BROW_LEFT_VERTS,
        right: MPFB_BROW_RIGHT_VERTS,
      },
    },
    skinPositions,
    skinNormals,
    renderPositions,
    renderNormals,
    heightM,
    eyeL: computeEyePlacement(skinPositions, mesh.base, mesh.eyeL),
    eyeR: computeEyePlacement(skinPositions, mesh.base, mesh.eyeR),
    landmarks,
    editLine: {
      kernel: 'mpfb-morph-v1',
      totalSteps: 6,
      evaluatedSteps: steps.length,
      steps,
    },
  };
}
