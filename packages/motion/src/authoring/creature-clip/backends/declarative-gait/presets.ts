/**
 * Declarative species presets & canonical reference skeleton definitions across all 7 `#11905`
 * creature families, carrying over clean gait figures from `rusty-wandering` (`families.py`,
 * `species.json`) and `rusty-dagger` (`horse.py`) with zero sibling-repo path dependencies.
 */
import type { CreatureFamilyId, FootStyleId } from '../../../rig-registry.js';
import type {
  CanonicalBoneSpec,
  CreatureGaitParams,
  CreaturePostureMode,
} from '../../types.js';

export interface DeclarativeClipPreset {
  seconds: number;
  loops: boolean;
  plantsFeet: boolean;
  gait?: CreatureGaitParams;
}

export interface DeclarativeSpeciesPreset {
  id: string;
  label: string;
  family: CreatureFamilyId;
  footStyle: FootStyleId;
  posture: CreaturePostureMode;
  /** Optional style tag driving family body-motion profile (`ungulate` | `plantigrade` | `saurian` | `bird` | `strider` | `tripod` | `polypod` | `serpent` | `flyer` | `arachnid`). */
  archetype:
    | 'ungulate'
    | 'digitigrade'
    | 'plantigrade'
    | 'saurian'
    | 'bird'
    | 'strider'
    | 'tripod'
    | 'polypod'
    | 'serpent'
    | 'flyer'
    | 'arachnid';
  /** Build canonical `#11905` rest skeleton specs (metres, `+Z` forward, `+Y` up, `+X` left). */
  buildBones: (scale: number) => CanonicalBoneSpec[];
  /** Default clip/gait tables for this species. */
  clips: Record<string, DeclarativeClipPreset>;
}

const LAT_WALK: Record<string, number> = { hl: 0.0, fl: 0.25, hr: 0.5, fr: 0.75 };
const TROT_PHASES: Record<string, number> = { hl: 0.0, fr: 0.02, hr: 0.5, fl: 0.52 };
const GALLOP_PHASES: Record<string, number> = { hl: 0.0, hr: 0.1, fl: 0.5, fr: 0.6 };
const BOUND_PHASES: Record<string, number> = { hl: 0.0, fl: 0.18, hr: 0.5, fr: 0.68 };
const DIAG_SAURIAN: Record<string, number> = { hl: 0.0, fr: 0.05, hr: 0.5, fl: 0.55 };
const BIPED_PHASES: Record<string, number> = { hl: 0.0, hr: 0.5 };
const TRIPOD_PHASES: Record<string, number> = { hl: 0.0, hr: 1 / 3, hc: 2 / 3 };
const POLY6_PHASES: Record<string, number> = {
  leg_01_l: 0.0,
  leg_02_r: 0.0,
  leg_03_l: 0.0,
  leg_01_r: 0.5,
  leg_02_l: 0.5,
  leg_03_r: 0.5,
};
const ARACHNID8_PHASES: Record<string, number> = {
  leg_01_l: 0.0,
  leg_02_r: 0.0,
  leg_03_l: 0.0,
  leg_04_r: 0.0,
  leg_01_r: 0.5,
  leg_02_l: 0.5,
  leg_03_r: 0.5,
  leg_04_l: 0.5,
};

const sc = (p: [number, number, number], s: number): [number, number, number] => [p[0] * s, p[1] * s, p[2] * s];

function buildQuadrupedSkeleton(
  s: number,
  cfg: {
    pelvisY: number;
    pelvisZ: number;
    chestY: number;
    chestZ: number;
    neckMid: [number, number, number];
    head: [number, number, number];
    nose: [number, number, number];
    jaw: [number, number, number];
    jawTip: [number, number, number];
    foreX: number;
    hindX: number;
    foreZ: number;
    hindZ: number;
    hooved: boolean;
    plantigrade?: boolean;
    sprawling?: boolean;
    tailSegs: number;
    tailLen: number;
    tailDrop?: number;
  },
): CanonicalBoneSpec[] {
  const specs: CanonicalBoneSpec[] = [];
  const add = (name: string, parent: string | null, h: [number, number, number], t: [number, number, number]) => {
    specs.push({ name, parent, head: sc(h, s), tail: sc(t, s) });
  };

  const pZ = cfg.pelvisZ;
  const cZ = cfg.chestZ;
  const pY = cfg.pelvisY;
  const cY = cfg.chestY;
  const s1: [number, number, number] = [0, pY + (cY - pY) * 0.25, pZ + (cZ - pZ) * 0.25];
  const s2: [number, number, number] = [0, pY + (cY - pY) * 0.55, pZ + (cZ - pZ) * 0.55];
  const s3: [number, number, number] = [0, pY + (cY - pY) * 0.8, pZ + (cZ - pZ) * 0.8];
  const ch: [number, number, number] = [0, cY, cZ];
  const n1: [number, number, number] = [0, cY + (cfg.neckMid[1] - cY) * 0.45, cZ + (cfg.neckMid[2] - cZ) * 0.45];

  add('root', null, [0, 0, 0], [0, 0.1, 0]);
  add('pelvis', 'root', [0, pY, pZ], s1);
  add('spine_01', 'pelvis', s1, s2);
  add('spine_02', 'spine_01', s2, s3);
  add('spine_03', 'spine_02', s3, ch);
  add('chest', 'spine_03', ch, n1);
  add('neck_01', 'chest', n1, cfg.neckMid);
  add('neck_02', 'neck_01', cfg.neckMid, cfg.head);
  add('head', 'neck_02', cfg.head, cfg.nose);
  add('head_tip', 'head', cfg.nose, [cfg.nose[0], cfg.nose[1], cfg.nose[2] + 0.04]);
  add('jaw', 'head', cfg.jaw, cfg.jawTip);
  add('jaw_tip', 'jaw', cfg.jawTip, [cfg.jawTip[0], cfg.jawTip[1], cfg.jawTip[2] + 0.03]);

  // Tail chain
  let prevTail = 'pelvis';
  const segL = cfg.tailLen / Math.max(1, cfg.tailSegs);
  const drop = cfg.tailDrop ?? 0.35;
  let tx = 0;
  let ty = pY - 0.02;
  let tz = pZ - 0.08;
  for (let i = 0; i < cfg.tailSegs; i++) {
    const ny = Math.max(0.08, ty - segL * drop * (0.5 + 0.5 * (i / cfg.tailSegs)));
    const nz = tz - segL * Math.sqrt(Math.max(0.25, 1 - drop * drop));
    const bn = `tail_${String(i + 1).padStart(2, '0')}`;
    add(bn, prevTail, [tx, ty, tz], [tx, ny, nz]);
    prevTail = bn;
    ty = ny;
    tz = nz;
  }
  add('tail_tip', prevTail, [tx, ty, tz], [tx, ty, tz - 0.04]);

  // Limbs (L = +X, R = -X)
  for (const [side, sx] of [
    ['l', 1],
    ['r', -1],
  ] as const) {
    if (cfg.sprawling) {
      const fx = sx * cfg.foreX;
      const hx = sx * cfg.hindX;
      add(`front_upperarm_${side}`, 'chest', [fx * 0.55, cY * 0.88, cfg.foreZ - 0.02], [fx * 1.1, cY * 0.52, cfg.foreZ + 0.02]);
      add(`front_forearm_${side}`, `front_upperarm_${side}`, [fx * 1.1, cY * 0.52, cfg.foreZ + 0.02], [fx * 1.2, cY * 0.14, cfg.foreZ + 0.04]);
      add(`front_metacarpus_${side}`, `front_forearm_${side}`, [fx * 1.2, cY * 0.14, cfg.foreZ + 0.04], [fx * 1.22, 0.02, cfg.foreZ + 0.07]);
      add(`front_paw_${side}`, `front_metacarpus_${side}`, [fx * 1.22, 0.02, cfg.foreZ + 0.07], [fx * 1.22, 0.0, cfg.foreZ + 0.13]);
      add(`front_toe_tip_${side}`, `front_paw_${side}`, [fx * 1.22, 0.0, cfg.foreZ + 0.13], [fx * 1.22, 0.0, cfg.foreZ + 0.16]);

      add(`hind_thigh_${side}`, 'pelvis', [hx * 0.55, pY * 0.88, cfg.hindZ], [hx * 1.1, pY * 0.52, cfg.hindZ + 0.02]);
      add(`hind_shin_${side}`, `hind_thigh_${side}`, [hx * 1.1, pY * 0.52, cfg.hindZ + 0.02], [hx * 1.2, pY * 0.14, cfg.hindZ - 0.02]);
      add(`hind_metatarsus_${side}`, `hind_shin_${side}`, [hx * 1.2, pY * 0.14, cfg.hindZ - 0.02], [hx * 1.22, 0.02, cfg.hindZ + 0.02]);
      add(`hind_paw_${side}`, `hind_metatarsus_${side}`, [hx * 1.22, 0.02, cfg.hindZ + 0.02], [hx * 1.22, 0.0, cfg.hindZ + 0.09]);
      add(`hind_toe_tip_${side}`, `hind_paw_${side}`, [hx * 1.22, 0.0, cfg.hindZ + 0.09], [hx * 1.22, 0.0, cfg.hindZ + 0.12]);
      continue;
    }

    const fx = sx * cfg.foreX;
    const hx = sx * cfg.hindX;
    // Foreleg (carpus bends slightly forward +Z)
    const scapP: [number, number, number] = [fx * 0.72, cY * 1.05, cfg.foreZ - 0.08];
    const shP: [number, number, number] = [fx * 0.96, cY * 0.82, cfg.foreZ + 0.05];
    const elP: [number, number, number] = [fx * 0.98, cY * 0.58, cfg.foreZ - 0.07];
    const wrP: [number, number, number] = [fx * 0.98, cfg.plantigrade ? cY * 0.14 : cY * 0.27, cfg.foreZ + 0.015];
    const mcpP: [number, number, number] = [fx * 0.98, cfg.hooved ? 0.09 : cfg.plantigrade ? 0.02 : 0.035, cfg.foreZ + (cfg.plantigrade ? 0.07 : 0.0)];
    const ftoeP: [number, number, number] = [fx * 0.98, 0.0, cfg.foreZ + (cfg.hooved ? 0.05 : 0.08)];

    add(`front_scapula_${side}`, 'chest', scapP, shP);
    add(`front_upperarm_${side}`, `front_scapula_${side}`, shP, elP);
    add(`front_forearm_${side}`, `front_upperarm_${side}`, elP, wrP);
    add(`front_metacarpus_${side}`, `front_forearm_${side}`, wrP, mcpP);
    if (cfg.hooved) {
      const fhof: [number, number, number] = [fx * 0.98, 0.025, cfg.foreZ + 0.025];
      add(`front_paw_${side}`, `front_metacarpus_${side}`, mcpP, fhof);
      add(`front_hoof_${side}`, `front_paw_${side}`, fhof, ftoeP);
      add(`front_toe_tip_${side}`, `front_hoof_${side}`, ftoeP, [ftoeP[0], 0.0, ftoeP[2] + 0.03]);
    } else {
      add(`front_paw_${side}`, `front_metacarpus_${side}`, mcpP, ftoeP);
      add(`front_toe_tip_${side}`, `front_paw_${side}`, ftoeP, [ftoeP[0], 0.0, ftoeP[2] + 0.03]);
    }

    // Hindleg (hock bends backward -Z)
    const hipP: [number, number, number] = [hx * 0.9, pY * 0.92, cfg.hindZ + 0.03];
    const knP: [number, number, number] = [hx * 1.0, pY * 0.62, cfg.hindZ + 0.14];
    const hkP: [number, number, number] = [hx * 0.98, cfg.plantigrade ? pY * 0.14 : pY * 0.30, cfg.hindZ - 0.06];
    const mtpP: [number, number, number] = [hx * 0.98, cfg.hooved ? 0.09 : cfg.plantigrade ? 0.02 : 0.035, cfg.hindZ + (cfg.plantigrade ? 0.04 : -0.01)];
    const htoeP: [number, number, number] = [hx * 0.98, 0.0, cfg.hindZ + (cfg.hooved ? 0.05 : 0.08)];

    add(`hind_thigh_${side}`, 'pelvis', hipP, knP);
    add(`hind_shin_${side}`, `hind_thigh_${side}`, knP, hkP);
    add(`hind_metatarsus_${side}`, `hind_shin_${side}`, hkP, mtpP);
    if (cfg.hooved) {
      const hhof: [number, number, number] = [hx * 0.98, 0.025, cfg.hindZ + 0.02];
      add(`hind_paw_${side}`, `hind_metatarsus_${side}`, mtpP, hhof);
      add(`hind_hoof_${side}`, `hind_paw_${side}`, hhof, htoeP);
      add(`hind_toe_tip_${side}`, `hind_hoof_${side}`, htoeP, [htoeP[0], 0.0, htoeP[2] + 0.03]);
    } else {
      add(`hind_paw_${side}`, `hind_metatarsus_${side}`, mtpP, htoeP);
      add(`hind_toe_tip_${side}`, `hind_paw_${side}`, htoeP, [htoeP[0], 0.0, htoeP[2] + 0.03]);
    }
  }

  return specs;
}

function buildAvianSkeleton(s: number, withArms: boolean): CanonicalBoneSpec[] {
  const specs: CanonicalBoneSpec[] = [];
  const add = (name: string, parent: string | null, h: [number, number, number], t: [number, number, number]) => {
    specs.push({ name, parent, head: sc(h, s), tail: sc(t, s) });
  };
  add('root', null, [0, 0, 0], [0, 0.1, 0]);
  add('pelvis', 'root', [0, 1.18, -0.06], [0, 1.24, 0.10]);
  add('spine_01', 'pelvis', [0, 1.24, 0.10], [0, 1.32, 0.24]);
  add('chest', 'spine_01', [0, 1.32, 0.24], [0, 1.44, 0.34]);
  add('neck_01', 'chest', [0, 1.44, 0.34], [0, 1.62, 0.38]);
  add('neck_02', 'neck_01', [0, 1.62, 0.38], [0, 1.80, 0.34]);
  add('neck_03', 'neck_02', [0, 1.80, 0.34], [0, 1.92, 0.44]);
  add('head', 'neck_03', [0, 1.92, 0.44], [0, 1.88, 0.72]);
  add('head_tip', 'head', [0, 1.88, 0.72], [0, 1.88, 0.76]);
  add('jaw', 'head', [0, 1.87, 0.48], [0, 1.82, 0.68]);
  add('jaw_tip', 'jaw', [0, 1.82, 0.68], [0, 1.82, 0.71]);
  add('tail_01', 'pelvis', [0, 1.16, -0.18], [0, 1.12, -0.45]);
  add('tail_tip', 'tail_01', [0, 1.12, -0.45], [0, 1.10, -0.50]);

  for (const [side, sx] of [
    ['l', 1],
    ['r', -1],
  ] as const) {
    // Digitigrade bipedal hind leg (deep avian Z-crouch: hock bends backward -Z with ample stride reach)
    add(`hind_thigh_${side}`, 'pelvis', [sx * 0.16, 1.12, -0.02], [sx * 0.18, 0.82, 0.24]);
    add(`hind_shin_${side}`, `hind_thigh_${side}`, [sx * 0.18, 0.82, 0.24], [sx * 0.17, 0.44, -0.18]);
    add(`hind_metatarsus_${side}`, `hind_shin_${side}`, [sx * 0.17, 0.44, -0.18], [sx * 0.17, 0.03, 0.04]);
    add(`hind_paw_${side}`, `hind_metatarsus_${side}`, [sx * 0.17, 0.03, 0.04], [sx * 0.17, 0.0, 0.19]);
    add(`hind_toe_tip_${side}`, `hind_paw_${side}`, [sx * 0.17, 0.0, 0.19], [sx * 0.17, 0.0, 0.23]);

    if (withArms) {
      add(`front_upperarm_${side}`, 'chest', [sx * 0.18, 1.30, 0.24], [sx * 0.22, 1.00, 0.30]);
      add(`front_forearm_${side}`, `front_upperarm_${side}`, [sx * 0.22, 1.00, 0.30], [sx * 0.20, 0.74, 0.44]);
      add(`front_paw_${side}`, `front_forearm_${side}`, [sx * 0.20, 0.74, 0.44], [sx * 0.20, 0.64, 0.50]);
    } else {
      add(`wing_upper_${side}`, 'chest', [sx * 0.18, 1.32, 0.20], [sx * 0.30, 1.24, 0.02]);
      add(`wing_fore_${side}`, `wing_upper_${side}`, [sx * 0.30, 1.24, 0.02], [sx * 0.32, 1.22, 0.16]);
      add(`wing_hand_${side}`, `wing_fore_${side}`, [sx * 0.32, 1.22, 0.16], [sx * 0.28, 1.18, 0.04]);
    }
  }
  return specs;
}

function buildTripodSkeleton(s: number): CanonicalBoneSpec[] {
  const specs: CanonicalBoneSpec[] = [];
  const add = (name: string, parent: string | null, h: [number, number, number], t: [number, number, number]) => {
    specs.push({ name, parent, head: sc(h, s), tail: sc(t, s) });
  };
  add('root', null, [0, 0, 0], [0, 0.1, 0]);
  add('pelvis', 'root', [0, 0.92, -0.22], [0, 0.94, 0.04]);
  add('spine_01', 'pelvis', [0, 0.94, 0.04], [0, 0.96, 0.24]);
  add('chest', 'spine_01', [0, 0.96, 0.24], [0, 0.98, 0.40]);
  add('neck_01', 'chest', [0, 0.98, 0.40], [0, 1.02, 0.56]);
  add('head', 'neck_01', [0, 1.02, 0.56], [0, 0.98, 0.78]);
  add('head_tip', 'head', [0, 0.98, 0.78], [0, 0.98, 0.82]);

  for (const [side, sx] of [
    ['l', 1],
    ['r', -1],
  ] as const) {
    add(`front_upperarm_${side}`, 'chest', [sx * 0.20, 0.88, 0.32], [sx * 0.24, 0.60, 0.24]);
    add(`front_forearm_${side}`, `front_upperarm_${side}`, [sx * 0.24, 0.60, 0.24], [sx * 0.24, 0.30, 0.36]);
    add(`front_metacarpus_${side}`, `front_forearm_${side}`, [sx * 0.24, 0.30, 0.36], [sx * 0.24, 0.03, 0.32]);
    add(`front_paw_${side}`, `front_metacarpus_${side}`, [sx * 0.24, 0.03, 0.32], [sx * 0.24, 0.0, 0.40]);
    add(`front_toe_tip_${side}`, `front_paw_${side}`, [sx * 0.24, 0.0, 0.40], [sx * 0.24, 0.0, 0.44]);
  }
  // Centerline hind leg (`_c` suffix per tripod-v1 contract)
  add('hind_thigh_c', 'pelvis', [0, 0.88, -0.24], [0, 0.60, -0.14]);
  add('hind_shin_c', 'hind_thigh_c', [0, 0.60, -0.14], [0, 0.30, -0.36]);
  add('hind_metatarsus_c', 'hind_shin_c', [0, 0.30, -0.36], [0, 0.03, -0.32]);
  add('hind_paw_c', 'hind_metatarsus_c', [0, 0.03, -0.32], [0, 0.0, -0.24]);
  add('hind_toe_tip_c', 'hind_paw_c', [0, 0.0, -0.24], [0, 0.0, -0.20]);
  return specs;
}

function buildPolypodSkeleton(s: number, pairs = 3): CanonicalBoneSpec[] {
  const specs: CanonicalBoneSpec[] = [];
  const add = (name: string, parent: string | null, h: [number, number, number], t: [number, number, number]) => {
    specs.push({ name, parent, head: sc(h, s), tail: sc(t, s) });
  };
  add('root', null, [0, 0, 0], [0, 0.1, 0]);
  add('pelvis', 'root', [0, 0.48, -0.28], [0, 0.50, 0.0]);
  add('spine_01', 'pelvis', [0, 0.50, 0.0], [0, 0.52, 0.28]);
  add('chest', 'spine_01', [0, 0.52, 0.28], [0, 0.54, 0.44]);
  add('neck_01', 'chest', [0, 0.54, 0.44], [0, 0.56, 0.56]);
  add('head', 'neck_01', [0, 0.56, 0.56], [0, 0.52, 0.72]);
  add('head_tip', 'head', [0, 0.52, 0.72], [0, 0.52, 0.76]);

  const zPositions = pairs === 2 ? [0.24, -0.24] : [0.26, 0.0, -0.26];
  const parents = pairs === 2 ? ['chest', 'pelvis'] : ['chest', 'spine_01', 'pelvis'];
  for (let p = 0; p < zPositions.length; p++) {
    const pz = zPositions[p];
    const pid = String(p + 1).padStart(2, '0');
    for (const [side, sx] of [
      ['l', 1],
      ['r', -1],
    ] as const) {
      add(`leg_${pid}_thigh_${side}`, parents[p], [sx * 0.14, 0.44, pz], [sx * 0.24, 0.24, pz + 0.08]);
      add(`leg_${pid}_shin_${side}`, `leg_${pid}_thigh_${side}`, [sx * 0.24, 0.24, pz + 0.08], [sx * 0.24, 0.03, pz]);
      add(`leg_${pid}_paw_${side}`, `leg_${pid}_shin_${side}`, [sx * 0.24, 0.03, pz], [sx * 0.24, 0.0, pz + 0.06]);
      add(`leg_${pid}_tip_${side}`, `leg_${pid}_paw_${side}`, [sx * 0.24, 0.0, pz + 0.06], [sx * 0.24, 0.0, pz + 0.09]);
    }
  }
  return specs;
}

function buildSerpentSkeleton(s: number, segments = 12): CanonicalBoneSpec[] {
  const specs: CanonicalBoneSpec[] = [];
  const add = (name: string, parent: string | null, h: [number, number, number], t: [number, number, number]) => {
    specs.push({ name, parent, head: sc(h, s), tail: sc(t, s) });
  };
  const segLen = 0.14;
  const startZ = ((segments - 1) * segLen) / 2;
  add('root', null, [0, 0, 0], [0, 0.1, 0]);
  let prev = 'root';
  for (let i = 0; i < segments; i++) {
    const z0 = startZ - i * segLen;
    const z1 = z0 - segLen;
    const bn = `body_${String(i + 1).padStart(2, '0')}`;
    add(bn, prev, [0, 0.04, z0], [0, 0.04, z1]);
    prev = bn;
  }
  const endZ = startZ - segments * segLen;
  add('tail_tip', prev, [0, 0.04, endZ], [0, 0.04, endZ - 0.05]);
  add('head', 'body_01', [0, 0.05, startZ], [0, 0.04, startZ + 0.14]);
  add('head_tip', 'head', [0, 0.04, startZ + 0.14], [0, 0.04, startZ + 0.18]);
  add('jaw', 'head', [0, 0.035, startZ + 0.02], [0, 0.03, startZ + 0.13]);
  add('jaw_tip', 'jaw', [0, 0.03, startZ + 0.13], [0, 0.03, startZ + 0.16]);
  return specs;
}

function buildFlyerSkeleton(s: number): CanonicalBoneSpec[] {
  const specs: CanonicalBoneSpec[] = [];
  const add = (name: string, parent: string | null, h: [number, number, number], t: [number, number, number]) => {
    specs.push({ name, parent, head: sc(h, s), tail: sc(t, s) });
  };
  add('root', null, [0, 0, 0], [0, 0.1, 0]);
  add('pelvis', 'root', [0, 0.80, -0.14], [0, 0.82, 0.08]);
  add('chest', 'pelvis', [0, 0.82, 0.08], [0, 0.84, 0.24]);
  add('neck_01', 'chest', [0, 0.84, 0.24], [0, 0.86, 0.36]);
  add('head', 'neck_01', [0, 0.86, 0.36], [0, 0.85, 0.52]);
  add('head_tip', 'head', [0, 0.85, 0.52], [0, 0.85, 0.56]);
  add('tail_01', 'pelvis', [0, 0.80, -0.18], [0, 0.78, -0.46]);
  add('tail_tip', 'tail_01', [0, 0.78, -0.46], [0, 0.78, -0.52]);

  for (const [side, sx] of [
    ['l', 1],
    ['r', -1],
  ] as const) {
    add(`wing_upper_${side}`, 'chest', [sx * 0.08, 0.84, 0.14], [sx * 0.34, 0.86, 0.10]);
    add(`wing_fore_${side}`, `wing_upper_${side}`, [sx * 0.34, 0.86, 0.10], [sx * 0.64, 0.85, 0.14]);
    add(`wing_hand_${side}`, `wing_fore_${side}`, [sx * 0.64, 0.85, 0.14], [sx * 0.94, 0.83, 0.06]);
    add(`wing_tip_${side}`, `wing_hand_${side}`, [sx * 0.94, 0.83, 0.06], [sx * 0.98, 0.83, 0.04]);
  }
  return specs;
}

function buildArachnidSkeleton(s: number): CanonicalBoneSpec[] {
  const specs: CanonicalBoneSpec[] = [];
  const add = (name: string, parent: string | null, h: [number, number, number], t: [number, number, number]) => {
    specs.push({ name, parent, head: sc(h, s), tail: sc(t, s) });
  };
  add('root', null, [0, 0, 0], [0, 0.1, 0]);
  add('pelvis', 'root', [0, 0.24, 0.0], [0, 0.24, 0.14]);
  add('head', 'pelvis', [0, 0.24, 0.14], [0, 0.22, 0.26]);
  add('head_tip', 'head', [0, 0.22, 0.26], [0, 0.22, 0.29]);
  add('abdomen_01', 'pelvis', [0, 0.25, -0.06], [0, 0.27, -0.34]);
  add('abdomen_tip', 'abdomen_01', [0, 0.27, -0.34], [0, 0.27, -0.38]);

  const zBases = [0.10, 0.04, -0.02, -0.08];
  const zTips = [0.34, 0.12, -0.12, -0.34];
  for (let p = 0; p < 4; p++) {
    const pid = String(p + 1).padStart(2, '0');
    const zb = zBases[p];
    const zt = zTips[p];
    const zm = 0.5 * (zb + zt);
    for (const [side, sx] of [
      ['l', 1],
      ['r', -1],
    ] as const) {
      add(`leg_${pid}_coxa_${side}`, 'pelvis', [sx * 0.07, 0.22, zb], [sx * 0.12, 0.24, zb + (zt - zb) * 0.15]);
      add(`leg_${pid}_femur_${side}`, `leg_${pid}_coxa_${side}`, [sx * 0.12, 0.24, zb + (zt - zb) * 0.15], [sx * 0.28, 0.38, zm]);
      add(`leg_${pid}_tibia_${side}`, `leg_${pid}_femur_${side}`, [sx * 0.28, 0.38, zm], [sx * 0.42, 0.16, zm + (zt - zb) * 0.25]);
      add(`leg_${pid}_tarsus_${side}`, `leg_${pid}_tibia_${side}`, [sx * 0.42, 0.16, zm + (zt - zb) * 0.25], [sx * 0.48, 0.0, zt]);
      add(`leg_${pid}_tip_${side}`, `leg_${pid}_tarsus_${side}`, [sx * 0.48, 0.0, zt], [sx * 0.48, 0.0, zt + 0.03]);
    }
  }
  return specs;
}

export const DECLARATIVE_SPECIES_PRESETS: Record<string, DeclarativeSpeciesPreset> = {
  // Carried over verbatim from `rusty-wandering/authoring/assets/creatures/hipparion/species.json`
  hipparion: {
    id: 'hipparion',
    label: 'Hipparion / Three-Toed Horse (rusty-wandering ungulate)',
    family: 'quad-v1',
    footStyle: 'unguligrade',
    posture: 'parasagittal',
    archetype: 'ungulate',
    buildBones: (s) =>
      buildQuadrupedSkeleton(s, {
        pelvisY: 1.18,
        pelvisZ: -0.58,
        chestY: 1.16,
        chestZ: 0.52,
        neckMid: [0, 1.46, 0.84],
        head: [0, 1.66, 1.06],
        nose: [0, 1.44, 1.38],
        jaw: [0, 1.56, 1.08],
        jawTip: [0, 1.38, 1.32],
        foreX: 0.16,
        hindX: 0.16,
        foreZ: 0.56,
        hindZ: -0.56,
        hooved: true,
        tailSegs: 4,
        tailLen: 0.62,
        tailDrop: 0.72,
      }),
    clips: {
      rest: { seconds: 1.0, loops: false, plantsFeet: true },
      idle: { seconds: 3.2, loops: true, plantsFeet: true },
      walk: {
        seconds: 1.2,
        loops: true,
        plantsFeet: true,
        gait: {
          stride: 1.92,
          duty: 0.62,
          phases: LAT_WALK,
          lift: { hind: 0.1, fore: 0.14 },
          bob: 0.02,
          swayDeg: 2.0,
          nodDeg: 4.0,
          spineFlexDeg: 0.8,
          toePitchDeg: 35,
          topSegmentShare: 0.55,
        },
      },
      trot: {
        seconds: 0.72,
        loops: true,
        plantsFeet: true,
        gait: {
          stride: 2.6,
          duty: 0.5,
          phases: TROT_PHASES,
          lift: { hind: 0.15, fore: 0.19 },
          bob: 0.035,
          swayDeg: 1.6,
          nodDeg: 3.5,
          spineFlexDeg: 1.6,
          toePitchDeg: 35,
          topSegmentShare: 0.55,
        },
      },
      run: {
        seconds: 0.5,
        loops: true,
        plantsFeet: true,
        gait: {
          stride: 4.5,
          duty: 0.26,
          phases: GALLOP_PHASES,
          lift: { hind: 0.22, fore: 0.28 },
          bob: 0.06,
          swayDeg: 1.5,
          nodDeg: 6.0,
          spineFlexDeg: 7.0,
          tailLiftDeg: -14.0,
          toePitchDeg: 35,
          topSegmentShare: 0.55,
        },
      },
      graze: { seconds: 3.4, loops: true, plantsFeet: true },
      alert: { seconds: 1.8, loops: true, plantsFeet: true },
      die: { seconds: 2.0, loops: false, plantsFeet: false },
    },
  },

  // Carried over from `rusty-dagger/authoring/tools/mounts/horse.py` GAITS table
  horse: {
    id: 'horse',
    label: 'Horse (rusty-dagger mount GAITS + IK)',
    family: 'quad-v1',
    footStyle: 'unguligrade',
    posture: 'parasagittal',
    archetype: 'ungulate',
    buildBones: (s) =>
      buildQuadrupedSkeleton(s, {
        pelvisY: 1.24,
        pelvisZ: -0.62,
        chestY: 1.22,
        chestZ: 0.58,
        neckMid: [0, 1.54, 0.90],
        head: [0, 1.76, 1.12],
        nose: [0, 1.50, 1.44],
        jaw: [0, 1.66, 1.14],
        jawTip: [0, 1.44, 1.38],
        foreX: 0.16,
        hindX: 0.16,
        foreZ: 0.62,
        hindZ: -0.62,
        hooved: true,
        tailSegs: 4,
        tailLen: 0.7,
        tailDrop: 0.78,
      }),
    clips: {
      rest: { seconds: 1.0, loops: false, plantsFeet: true },
      idle: { seconds: 3.0, loops: true, plantsFeet: true },
      walk: {
        seconds: 1.1,
        loops: true,
        plantsFeet: true,
        gait: {
          stride: 1.76,
          duty: 0.64,
          phases: LAT_WALK,
          lift: { hind: 0.1, fore: 0.13 },
          bob: 0.012,
          swayDeg: 1.8,
          nodDeg: 3.5,
          spineFlexDeg: 0.8,
          toePitchDeg: 35,
          topSegmentShare: 0.55,
        },
      },
      trot: {
        seconds: 0.72,
        loops: true,
        plantsFeet: true,
        gait: {
          stride: 2.52,
          duty: 0.5,
          phases: TROT_PHASES,
          lift: { hind: 0.16, fore: 0.2 },
          bob: 0.03,
          swayDeg: 1.5,
          nodDeg: 4.0,
          spineFlexDeg: 1.8,
          toePitchDeg: 35,
          topSegmentShare: 0.55,
        },
      },
      gallop: {
        seconds: 0.56,
        loops: true,
        plantsFeet: true,
        gait: {
          stride: 4.1,
          duty: 0.34,
          phases: { hl: 0.0, hr: 0.13, fl: 0.46, fr: 0.6 },
          lift: { hind: 0.24, fore: 0.28 },
          bob: 0.05,
          swayDeg: 1.4,
          nodDeg: 5.5,
          spineFlexDeg: 6.5,
          tailLiftDeg: -14.0,
          toePitchDeg: 35,
          topSegmentShare: 0.55,
        },
      },
      graze: { seconds: 3.5, loops: true, plantsFeet: true },
      rear: { seconds: 1.6, loops: false, plantsFeet: false },
      kick: { seconds: 1.0, loops: false, plantsFeet: false },
    },
  },

  wolf: {
    id: 'wolf',
    label: 'Wolf (digitigrade quadruped)',
    family: 'quad-v1',
    footStyle: 'digitigrade',
    posture: 'parasagittal',
    archetype: 'digitigrade',
    buildBones: (s) =>
      buildQuadrupedSkeleton(s, {
        pelvisY: 0.64,
        pelvisZ: -0.32,
        chestY: 0.64,
        chestZ: 0.28,
        neckMid: [0, 0.72, 0.46],
        head: [0, 0.78, 0.58],
        nose: [0, 0.74, 0.80],
        jaw: [0, 0.73, 0.60],
        jawTip: [0, 0.70, 0.78],
        foreX: 0.09,
        hindX: 0.09,
        foreZ: 0.32,
        hindZ: -0.32,
        hooved: false,
        tailSegs: 5,
        tailLen: 0.44,
        tailDrop: 0.55,
      }),
    clips: {
      rest: { seconds: 1.0, loops: false, plantsFeet: true },
      idle: { seconds: 3.6, loops: true, plantsFeet: true },
      walk: {
        seconds: 0.95,
        loops: true,
        plantsFeet: true,
        gait: {
          stride: 0.96,
          duty: 0.64,
          phases: LAT_WALK,
          lift: { hind: 0.06, fore: 0.075 },
          bob: 0.014,
          swayDeg: 2.2,
          nodDeg: 2.5,
          spineFlexDeg: 1.0,
          toePitchDeg: 25,
          topSegmentShare: 0.55,
        },
      },
      trot: {
        seconds: 0.52,
        loops: true,
        plantsFeet: true,
        gait: {
          stride: 1.32,
          duty: 0.46,
          phases: TROT_PHASES,
          lift: { hind: 0.09, fore: 0.11 },
          bob: 0.022,
          swayDeg: 1.5,
          nodDeg: 2.8,
          spineFlexDeg: 2.2,
          toePitchDeg: 28,
          topSegmentShare: 0.55,
        },
      },
      run: {
        seconds: 0.38,
        loops: true,
        plantsFeet: true,
        gait: {
          stride: 2.2,
          duty: 0.28,
          phases: GALLOP_PHASES,
          lift: { hind: 0.14, fore: 0.17 },
          bob: 0.04,
          swayDeg: 1.5,
          nodDeg: 4.0,
          spineFlexDeg: 8.0,
          toePitchDeg: 32,
          topSegmentShare: 0.55,
        },
      },
      sit: { seconds: 1.5, loops: false, plantsFeet: false },
      bite: { seconds: 0.85, loops: false, plantsFeet: true },
      die: { seconds: 1.8, loops: false, plantsFeet: false },
    },
  },

  sloth: {
    id: 'sloth',
    label: 'Giant Ground Sloth (rusty-wandering plantigrade)',
    family: 'quad-v1',
    footStyle: 'plantigrade',
    posture: 'parasagittal',
    archetype: 'plantigrade',
    buildBones: (s) =>
      buildQuadrupedSkeleton(s, {
        pelvisY: 0.92,
        pelvisZ: -0.50,
        chestY: 0.96,
        chestZ: 0.44,
        neckMid: [0, 1.08, 0.64],
        head: [0, 1.16, 0.80],
        nose: [0, 1.12, 1.02],
        jaw: [0, 1.10, 0.82],
        jawTip: [0, 1.06, 0.98],
        foreX: 0.24,
        hindX: 0.24,
        foreZ: 0.48,
        hindZ: -0.48,
        hooved: false,
        plantigrade: true,
        tailSegs: 4,
        tailLen: 0.65,
        tailDrop: 0.35,
      }),
    clips: {
      rest: { seconds: 1.0, loops: false, plantsFeet: true },
      idle: { seconds: 4.0, loops: true, plantsFeet: true },
      walk: {
        seconds: 2.0,
        loops: true,
        plantsFeet: true,
        gait: {
          stride: 1.5,
          duty: 0.72,
          phases: LAT_WALK,
          lift: { hind: 0.16, fore: 0.22 },
          bob: 0.04,
          swayDeg: 3.0,
          nodDeg: 2.5,
          spineFlexDeg: 1.0,
          toePitchDeg: 25,
          topSegmentShare: 0.55,
        },
      },
      run: {
        seconds: 1.0,
        loops: true,
        plantsFeet: true,
        gait: {
          stride: 2.1,
          duty: 0.5,
          phases: BOUND_PHASES,
          lift: { hind: 0.24, fore: 0.3 },
          bob: 0.08,
          swayDeg: 4.0,
          nodDeg: 3.5,
          spineFlexDeg: 4.0,
          toePitchDeg: 25,
          topSegmentShare: 0.55,
        },
      },
    },
  },

  'salt-monitor': {
    id: 'salt-monitor',
    label: 'Salt Monitor (rusty-wandering sprawling saurian)',
    family: 'quad-v1',
    footStyle: 'plantigrade',
    posture: 'sprawling',
    archetype: 'saurian',
    buildBones: (s) =>
      buildQuadrupedSkeleton(s, {
        pelvisY: 0.28,
        pelvisZ: -0.34,
        chestY: 0.30,
        chestZ: 0.30,
        neckMid: [0, 0.34, 0.46],
        head: [0, 0.36, 0.60],
        nose: [0, 0.34, 0.80],
        jaw: [0, 0.32, 0.62],
        jawTip: [0, 0.30, 0.78],
        foreX: 0.20,
        hindX: 0.20,
        foreZ: 0.32,
        hindZ: -0.32,
        hooved: false,
        sprawling: true,
        tailSegs: 6,
        tailLen: 0.85,
        tailDrop: 0.2,
      }),
    clips: {
      rest: { seconds: 1.0, loops: false, plantsFeet: true },
      idle: { seconds: 3.2, loops: true, plantsFeet: true },
      walk: {
        seconds: 1.4,
        loops: true,
        plantsFeet: true,
        gait: {
          stride: 0.42,
          duty: 0.65,
          phases: DIAG_SAURIAN,
          lift: { hind: 0.055, fore: 0.055 },
          bob: 0.01,
          swayDeg: 2.0,
          bendDeg: 6.0,
          headSwingFactor: 0.5,
          swingOutMetres: 0.04,
          tailWagDeg: 7.0,
          toePitchDeg: 15,
          topSegmentShare: 0.5,
        },
      },
      run: {
        seconds: 0.65,
        loops: true,
        plantsFeet: true,
        gait: {
          stride: 0.58,
          duty: 0.45,
          phases: { hl: 0.0, fr: 0.02, hr: 0.5, fl: 0.52 },
          lift: { hind: 0.075, fore: 0.075 },
          bob: 0.018,
          swayDeg: 2.5,
          bendDeg: 8.0,
          headSwingFactor: 0.6,
          swingOutMetres: 0.05,
          tailWagDeg: 9.0,
          toePitchDeg: 15,
          topSegmentShare: 0.5,
        },
      },
    },
  },

  'axe-beak': {
    id: 'axe-beak',
    label: 'Axe-Beak (rusty-wandering bipedal avian-v1)',
    family: 'avian-v1',
    footStyle: 'digitigrade',
    posture: 'parasagittal',
    archetype: 'bird',
    buildBones: (s) => buildAvianSkeleton(s, false),
    clips: {
      rest: { seconds: 1.0, loops: false, plantsFeet: true },
      idle: { seconds: 3.4, loops: true, plantsFeet: true },
      walk: {
        seconds: 1.8,
        loops: true,
        plantsFeet: true,
        gait: {
          stride: 1.85,
          duty: 0.62,
          phases: BIPED_PHASES,
          lift: 0.26,
          bob: 0.07,
          swayDeg: 3.0,
          swingMetres: 0.10,
          nodDeg: 5.0,
          spineFlexDeg: 0.8,
          toePitchDeg: 30,
          topSegmentShare: 0.55,
        },
      },
      run: {
        seconds: 0.8,
        loops: true,
        plantsFeet: true,
        gait: {
          stride: 3.6,
          duty: 0.38,
          phases: BIPED_PHASES,
          lift: 0.38,
          bob: 0.12,
          swayDeg: 3.0,
          swingMetres: 0.09,
          nodDeg: 7.0,
          spineFlexDeg: 3.0,
          tailLiftDeg: -6.0,
          toePitchDeg: 35,
          topSegmentShare: 0.55,
        },
      },
      peck: { seconds: 1.1, loops: false, plantsFeet: true },
    },
  },

  collector: {
    id: 'collector',
    label: 'Collector Strider (rusty-wandering strider avian-v1)',
    family: 'avian-v1',
    footStyle: 'digitigrade',
    posture: 'parasagittal',
    archetype: 'strider',
    buildBones: (s) => buildAvianSkeleton(s, true),
    clips: {
      rest: { seconds: 1.0, loops: false, plantsFeet: true },
      idle: { seconds: 3.2, loops: true, plantsFeet: true },
      walk: {
        seconds: 1.3,
        loops: true,
        plantsFeet: true,
        gait: {
          stride: 1.2,
          duty: 0.62,
          phases: BIPED_PHASES,
          lift: 0.18,
          bob: 0.04,
          swayDeg: 2.5,
          swingMetres: 0.05,
          nodDeg: 3.0,
          spineFlexDeg: 0.6,
          armSwingDeg: 14.0,
          toePitchDeg: 30,
          topSegmentShare: 0.55,
        },
      },
      run: {
        seconds: 0.72,
        loops: true,
        plantsFeet: true,
        gait: {
          stride: 2.6,
          duty: 0.36,
          phases: BIPED_PHASES,
          lift: 0.28,
          bob: 0.08,
          swayDeg: 3.0,
          swingMetres: 0.06,
          nodDeg: 4.0,
          spineFlexDeg: 1.5,
          armSwingDeg: 26.0,
          toePitchDeg: 30,
          topSegmentShare: 0.55,
        },
      },
    },
  },

  'channel-sifter': {
    id: 'channel-sifter',
    label: 'Channel Sifter (rusty-wandering 3-legged tripod-v1)',
    family: 'tripod-v1',
    footStyle: 'digitigrade',
    posture: 'parasagittal',
    archetype: 'tripod',
    buildBones: (s) => buildTripodSkeleton(s),
    clips: {
      rest: { seconds: 1.0, loops: false, plantsFeet: true },
      idle: { seconds: 3.2, loops: true, plantsFeet: true },
      walk: {
        seconds: 1.5,
        loops: true,
        plantsFeet: true,
        gait: {
          stride: 0.96,
          duty: 0.7,
          phases: TRIPOD_PHASES,
          lift: 0.12,
          bob: 0.03,
          swayDeg: 2.0,
          nodDeg: 2.0,
          toePitchDeg: 25,
          topSegmentShare: 0.55,
        },
      },
      run: {
        seconds: 0.8,
        loops: true,
        plantsFeet: true,
        gait: {
          stride: 1.65,
          duty: 0.5,
          phases: TRIPOD_PHASES,
          lift: 0.18,
          bob: 0.05,
          swayDeg: 2.0,
          nodDeg: 2.0,
          toePitchDeg: 25,
          topSegmentShare: 0.55,
        },
      },
    },
  },

  'brood-bearer': {
    id: 'brood-bearer',
    label: 'Brood Bearer (rusty-wandering 6-legged polypod-v1)',
    family: 'polypod-v1',
    footStyle: 'digitigrade',
    posture: 'parasagittal',
    archetype: 'polypod',
    buildBones: (s) => buildPolypodSkeleton(s, 3),
    clips: {
      rest: { seconds: 1.0, loops: false, plantsFeet: true },
      idle: { seconds: 3.2, loops: true, plantsFeet: true },
      walk: {
        seconds: 1.6,
        loops: true,
        plantsFeet: true,
        gait: {
          stride: 0.35,
          duty: 0.62,
          phases: POLY6_PHASES,
          lift: 0.07,
          bob: 0.015,
          swayDeg: 1.5,
          toePitchDeg: 15,
          topSegmentShare: 0.45,
        },
      },
      run: {
        seconds: 1.0,
        loops: true,
        plantsFeet: true,
        gait: {
          stride: 0.52,
          duty: 0.55,
          phases: POLY6_PHASES,
          lift: 0.09,
          bob: 0.02,
          swayDeg: 2.0,
          toePitchDeg: 15,
          topSegmentShare: 0.45,
        },
      },
    },
  },

  'root-adder': {
    id: 'root-adder',
    label: 'Root Adder (rusty-wandering serpent-v1)',
    family: 'serpent-v1',
    footStyle: 'plantigrade',
    posture: 'sprawling',
    archetype: 'serpent',
    buildBones: (s) => buildSerpentSkeleton(s, 12),
    clips: {
      rest: { seconds: 1.0, loops: false, plantsFeet: false },
      idle: { seconds: 3.0, loops: true, plantsFeet: false, gait: { bendDeg: 5.0, waveSegments: 10 } },
      slither: { seconds: 1.4, loops: true, plantsFeet: false, gait: { stride: 0.7, bendDeg: 18.0, waveSegments: 8 } },
      hang: { seconds: 2.4, loops: true, plantsFeet: false, gait: { bendDeg: 8.0, waveSegments: 10 } },
      drop: { seconds: 1.2, loops: false, plantsFeet: false },
      strike: { seconds: 0.8, loops: false, plantsFeet: false },
    },
  },

  streamer: {
    id: 'streamer',
    label: 'Streamer Flyer (rusty-wandering flyer-v1)',
    family: 'flyer-v1',
    footStyle: 'digitigrade',
    posture: 'parasagittal',
    archetype: 'flyer',
    buildBones: (s) => buildFlyerSkeleton(s),
    clips: {
      rest: { seconds: 1.0, loops: false, plantsFeet: false },
      hover: { seconds: 1.0, loops: true, plantsFeet: false, gait: { wingStrokeDeg: 22.0, bob: 0.03 } },
      flap: { seconds: 0.85, loops: true, plantsFeet: false, gait: { stride: 2.6, wingStrokeDeg: 26.0, bob: 0.045 } },
      glide: { seconds: 2.0, loops: true, plantsFeet: false, gait: { stride: 5.0, wingStrokeDeg: 4.0, bob: 0.015 } },
    },
  },

  'orb-weaver': {
    id: 'orb-weaver',
    label: 'Orb Weaver (8-legged arachnid-v1)',
    family: 'arachnid-v1',
    footStyle: 'digitigrade',
    posture: 'sprawling',
    archetype: 'arachnid',
    buildBones: (s) => buildArachnidSkeleton(s),
    clips: {
      rest: { seconds: 1.0, loops: false, plantsFeet: true },
      idle: { seconds: 3.0, loops: true, plantsFeet: true },
      walk: {
        seconds: 1.1,
        loops: true,
        plantsFeet: true,
        gait: {
          stride: 0.24,
          duty: 0.62,
          phases: ARACHNID8_PHASES,
          lift: 0.055,
          bob: 0.012,
          swayDeg: 1.5,
          toePitchDeg: 10,
          topSegmentShare: 0.3,
        },
      },
      run: {
        seconds: 0.55,
        loops: true,
        plantsFeet: true,
        gait: {
          stride: 0.36,
          duty: 0.5,
          phases: ARACHNID8_PHASES,
          lift: 0.075,
          bob: 0.02,
          swayDeg: 2.0,
          toePitchDeg: 12,
          topSegmentShare: 0.3,
        },
      },
      threat: { seconds: 1.2, loops: false, plantsFeet: true },
    },
  },
};

export function getDeclarativePreset(speciesId: string, family?: CreatureFamilyId): DeclarativeSpeciesPreset | undefined {
  const key = speciesId.trim().toLowerCase();
  if (DECLARATIVE_SPECIES_PRESETS[key]) return DECLARATIVE_SPECIES_PRESETS[key];
  if (family) {
    return Object.values(DECLARATIVE_SPECIES_PRESETS).find((p) => p.family === family);
  }
  return undefined;
}
