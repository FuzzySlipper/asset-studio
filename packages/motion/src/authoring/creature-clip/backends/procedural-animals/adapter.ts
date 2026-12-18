/**
 * Strictly siloed adapter bridging `threejs-procedural-animals` (`QuadrupedMotion`) to the
 * backend-agnostic `CreatureClipGenerator` interface and `#11905` canonical `quad-v1` slots.
 *
 * Silo invariant: NO internal joint names (`scapTopL`, `mcpL`, etc.) or `QuadrupedMotion` types
 * escape this directory. All output clips use pure `#11905` canonical bone names and standard
 * hierarchical glTF local TRS tracks.
 */
import {
  AnimationClip,
  Bone,
  Matrix4,
  Quaternion,
  QuaternionKeyframeTrack,
  Skeleton,
  Vector3,
  VectorKeyframeTrack,
  type Object3D,
} from 'three';
import {
  resolveRigProfile,
  type FootStyleId,
  type ResolvedLegIk,
} from '../../../rig-registry.js';
import {
  buildConformantCreatureRig,
  buildParacritterManifest,
  ensureClipQuatContinuity,
  inferCreatureFootStyle,
  measureCreatureSupportMetrics,
} from '../../support.js';
import type {
  CanonicalBoneSpec,
  CreatureBakedClipInfo,
  CreatureClipBakeResult,
  CreatureClipEntrySpec,
  CreatureClipGenerator,
  CreatureClipSpec,
  CreatureClipValidation,
  CreatureGenerateOptions,
  CreatureGeneratorDescriptor,
  CreatureRigTarget,
} from '../../types.js';
import { writeFrame } from './common.js';
import { createQuadrupedMotion } from './quadruped.js';
import {
  getProceduralSpeciesTable,
  listProceduralSpeciesTables,
  PROCEDURAL_QUADRUPED_SPECIES_IDS,
  type ProceduralBoneDef,
  type ProceduralSpeciesTable,
} from './species-tables.js';

/** Internal bone name -> `#11905` canonical `quad-v1` bone name (static non-tail bones). */
const INT_TO_CANON_BONE: Record<string, string> = {
  pelvis: 'pelvis',
  spine1: 'spine_01',
  spine2: 'spine_02',
  spine3: 'spine_03',
  chest: 'chest',
  neck1: 'neck_01',
  neck2: 'neck_02',
  head: 'head',
  jaw: 'jaw',
  earL: 'ear_01_l',
  earR: 'ear_01_r',
  scapulaL: 'front_scapula_l',
  humerusL: 'front_upperarm_l',
  radiusL: 'front_forearm_l',
  metacarpusL: 'front_metacarpus_l',
  fpawL: 'front_paw_l',
  fhoofL: 'front_hoof_l',
  scapulaR: 'front_scapula_r',
  humerusR: 'front_upperarm_r',
  radiusR: 'front_forearm_r',
  metacarpusR: 'front_metacarpus_r',
  fpawR: 'front_paw_r',
  fhoofR: 'front_hoof_r',
  femurL: 'hind_thigh_l',
  tibiaL: 'hind_shin_l',
  metatarsusL: 'hind_metatarsus_l',
  hpawL: 'hind_paw_l',
  hhoofL: 'hind_hoof_l',
  femurR: 'hind_thigh_r',
  tibiaR: 'hind_shin_r',
  metatarsusR: 'hind_metatarsus_r',
  hpawR: 'hind_paw_r',
  hhoofR: 'hind_hoof_r',
};

const CANON_TO_INT_BONE: Record<string, string> = Object.fromEntries(
  Object.entries(INT_TO_CANON_BONE).map(([k, v]) => [v, k]),
);

const BREATHING_SCALE_BONES = new Set(['spine_02', 'spine_03', 'chest']);

const SUPPORTED_ACTIONS: readonly string[] = [
  'rest',
  'idle',
  'walk',
  'trot',
  'canter',
  'gallop',
  'run',
  'amble',
  'bound',
  'halfbound',
  'shuffle',
  'sprint',
  'jump',
  'sit',
  'lie',
  'sleep',
  'eat',
  'graze',
  'drink',
  'attack',
  'bite',
  'kick',
  'rear',
  'hit',
  'hurt',
  'death',
  'die',
];

const LOCOMOTION_KINDS = new Set([
  'walk',
  'trot',
  'canter',
  'gallop',
  'run',
  'amble',
  'bound',
  'halfbound',
  'shuffle',
  'sprint',
]);

function intBoneToCanon(name: string): string | null {
  if (INT_TO_CANON_BONE[name]) return INT_TO_CANON_BONE[name];
  const tm = name.match(/^tail(\d+)$/);
  if (tm) return `tail_${String(parseInt(tm[1], 10) + 1).padStart(2, '0')}`;
  return null;
}

function canonBoneToInt(name: string): string | null {
  if (CANON_TO_INT_BONE[name]) return CANON_TO_INT_BONE[name];
  const tm = name.match(/^tail_(\d{2})$/);
  if (tm) return `tail${parseInt(tm[1], 10) - 1}`;
  return null;
}

function deepClone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

function buildBindMatrix(head: [number, number, number], tail: [number, number, number]): Matrix4 {
  const m = new Matrix4();
  const h = new Vector3(head[0], head[1], head[2]);
  const d = new Vector3(tail[0] - head[0], tail[1] - head[1], tail[2] - head[2]);
  if (d.lengthSq() < 1e-8) d.set(0, 1, 0);
  writeFrame(m, h, d, new Vector3(1, 0, 0));
  return m;
}

/**
 * Synthesizes a conformant `#11905` `quad-v1` skeleton from a species table's researched joints,
 * grounded cleanly at `y = 0` and longitudinally recentered to `originZMidM = 0`.
 */
function buildCanonicalSkeletonFromSpecies(
  sp: ProceduralSpeciesTable,
  sizeScale: number,
  footStyle: FootStyleId,
): {
  root: Object3D;
  skeleton: Skeleton;
  bonesByName: Map<string, Bone>;
  offsetApplied: [number, number, number];
} {
  const profile = resolveRigProfile('quad-v1');
  const s = sizeScale > 1e-3 ? sizeScale : 1;
  const pt = (key: string): [number, number, number] | null => {
    const v = sp.joints[key];
    return v ? [v[0] * s, v[1] * s, v[2] * s] : null;
  };
  const reqPt = (key: string, fallback: [number, number, number]): [number, number, number] =>
    pt(key) ?? fallback;

  const specs: CanonicalBoneSpec[] = [];
  const added = new Set<string>();
  const add = (
    name: string,
    parent: string | null,
    head: [number, number, number],
    tail: [number, number, number],
  ) => {
    if (added.has(name)) return;
    added.add(name);
    specs.push({ name, parent, head, tail });
  };

  const lum = reqPt('lumbosacral', [0, 0.65 * s, -0.21 * s]);
  const lumMid = reqPt('lumbarMid', [0, 0.65 * s, -0.1 * s]);
  const thx = reqPt('thoraxRear', [0, 0.65 * s, 0.03 * s]);
  const chMid = reqPt('chestMid', [0, 0.64 * s, 0.21 * s]);
  const nBase = reqPt('neckBase', [0, 0.62 * s, 0.4 * s]);
  const nMid = reqPt('neckMid', [0, 0.69 * s, 0.45 * s]);
  const occ = reqPt('occiput', [0, 0.77 * s, 0.5 * s]);
  const nose = reqPt('nose', [0, 0.74 * s, 0.77 * s]);

  add('root', null, [0, 0, 0], [0, 0.1 * s, 0]);
  // Align pelvis & spine_01 pivots identically to QuadrupedMotion (`lumbosacral`) while keeping
  // pelvis oriented forward (+Z) per creature-v1 rest conventions.
  add('pelvis', 'root', lum, lumMid);
  add('spine_01', 'pelvis', lum, lumMid);
  add('spine_02', 'spine_01', lumMid, thx);
  add('spine_03', 'spine_02', thx, chMid);
  add('chest', 'spine_03', chMid, nBase);
  add('neck_01', 'chest', nBase, nMid);
  add('neck_02', 'neck_01', nMid, occ);
  add('head', 'neck_02', occ, nose);
  add('head_tip', 'head', nose, [nose[0], nose[1], nose[2] + 0.03 * s]);

  const jawH = pt('jawHinge');
  const jawT = pt('jawTip');
  if (jawH && jawT) {
    add('jaw', 'head', jawH, jawT);
    add('jaw_tip', 'jaw', jawT, [jawT[0], jawT[1], jawT[2] + 0.02 * s]);
  }

  for (const [S, side] of [
    ['L', 'l'],
    ['R', 'r'],
  ] as const) {
    const eb = pt(`earBase${S}`);
    const et = pt(`earTip${S}`);
    if (eb && et) {
      add(`ear_01_${side}`, 'head', eb, et);
      add(`ear_tip_${side}`, `ear_01_${side}`, et, [et[0], et[1] + 0.02 * s, et[2]]);
    }

    // Forelimb
    const scap = pt(`scapTop${S}`);
    const sh = pt(`shoulder${S}`);
    const el = pt(`elbow${S}`);
    const wr = pt(`wrist${S}`);
    const mcp = pt(`mcp${S}`);
    const fcoffin = pt(`fcoffin${S}`);
    const ftoe = pt(`ftoe${S}`);
    if (scap && sh && el && wr && mcp && ftoe) {
      add(`front_scapula_${side}`, 'chest', scap, sh);
      add(`front_upperarm_${side}`, `front_scapula_${side}`, sh, el);
      add(`front_forearm_${side}`, `front_upperarm_${side}`, el, wr);
      add(`front_metacarpus_${side}`, `front_forearm_${side}`, wr, mcp);
      if (fcoffin) {
        add(`front_paw_${side}`, `front_metacarpus_${side}`, mcp, fcoffin);
        add(`front_hoof_${side}`, `front_paw_${side}`, fcoffin, ftoe);
        add(`front_toe_tip_${side}`, `front_hoof_${side}`, ftoe, [ftoe[0], ftoe[1], ftoe[2] + 0.03 * s]);
      } else {
        add(`front_paw_${side}`, `front_metacarpus_${side}`, mcp, ftoe);
        add(`front_toe_tip_${side}`, `front_paw_${side}`, ftoe, [ftoe[0], ftoe[1], ftoe[2] + 0.03 * s]);
      }
    }

    // Hindlimb
    const hip = pt(`hip${S}`);
    const kn = pt(`knee${S}`);
    const hk = pt(`hock${S}`);
    const mtp = pt(`mtp${S}`);
    const hcoffin = pt(`hcoffin${S}`);
    const htoe = pt(`htoe${S}`);
    if (hip && kn && hk && mtp && htoe) {
      add(`hind_thigh_${side}`, 'pelvis', hip, kn);
      add(`hind_shin_${side}`, `hind_thigh_${side}`, kn, hk);
      add(`hind_metatarsus_${side}`, `hind_shin_${side}`, hk, mtp);
      if (hcoffin) {
        add(`hind_paw_${side}`, `hind_metatarsus_${side}`, mtp, hcoffin);
        add(`hind_hoof_${side}`, `hind_paw_${side}`, hcoffin, htoe);
        add(`hind_toe_tip_${side}`, `hind_hoof_${side}`, htoe, [htoe[0], htoe[1], htoe[2] + 0.03 * s]);
      } else {
        add(`hind_paw_${side}`, `hind_metatarsus_${side}`, mtp, htoe);
        add(`hind_toe_tip_${side}`, `hind_paw_${side}`, htoe, [htoe[0], htoe[1], htoe[2] + 0.03 * s]);
      }
    }
  }

  // Tail chain (0-based tail0..tailN -> 1-based tail_01..tail_NN + tail_tip)
  let tailCount = 0;
  while (sp.joints[`tail${tailCount}`] && sp.joints[`tail${tailCount + 1}`]) {
    tailCount++;
  }
  let prevTail = 'pelvis';
  for (let i = 0; i < tailCount; i++) {
    const a = pt(`tail${i}`)!;
    const b = pt(`tail${i + 1}`)!;
    const bn = `tail_${String(i + 1).padStart(2, '0')}`;
    add(bn, prevTail, a, b);
    prevTail = bn;
  }
  if (tailCount > 0) {
    const tip = pt(`tail${tailCount}`)!;
    add('tail_tip', prevTail, tip, [tip[0], tip[1], tip[2] - 0.03 * s]);
  }

  // Three.js procedural-animals species tables already stand grounded on y = 0 with researched
  // paw/hoof pad thickness (4–16 mm). Preserve that exact pad clearance so QuadrupedMotion's
  // ground(0) terrain clearance produces 0.0 mm ground penetration on breakover push-off.
  return buildConformantCreatureRig(profile, specs, {
    name: `Paracritter_${sp.id}_quad-v1`,
    groundFeet: false,
    recenterOriginZ: true,
    footStyle,
  });
}

/**
 * Extracts internal `{ joints, bones }` directly from an external conformant `#11905` `quad-v1`
 * target skeleton so `QuadrupedMotion` solves exact IK against the user's actual rig proportions.
 */
function extractInternalRigFromCanonical(
  targetBones: readonly Bone[],
  sp: ProceduralSpeciesTable,
): {
  joints: Record<string, [number, number, number]>;
  bones: ProceduralBoneDef[];
  shiftY: number;
  shiftZ: number;
} {
  const byName = new Map(targetBones.map((b) => [b.name, b]));
  const wp = (name: string): [number, number, number] | null => {
    const b = byName.get(name);
    if (!b) return null;
    const v = b.getWorldPosition(new Vector3());
    return [v.x, v.y, v.z];
  };

  // Determine vertical & longitudinal reference relative to the species table
  const refPelvisY = sp.joints.lumbosacral?.[1] ?? 0.65;
  const curPelvis = wp('pelvis');
  const scaleEst = curPelvis && refPelvisY > 1e-4 ? Math.max(0.05, curPelvis[1] / refPelvisY) : 1;

  // Compute rest foot clearance of species table (e.g. wolf 16 mm pad thickness) vs target (0 mm)
  const spFootY = Math.min(sp.joints.ftoeL?.[1] ?? 0, sp.joints.htoeL?.[1] ?? 0);
  const tgtFootY = Math.min(
    wp('front_toe_tip_l')?.[1] ?? wp('front_paw_l')?.[1] ?? 0,
    wp('hind_toe_tip_l')?.[1] ?? wp('hind_paw_l')?.[1] ?? 0,
  );
  // Lift internal simulation joints by spFootY - tgtFootY so QuadrupedMotion's ground(0) aligns with target y=0
  const simLiftY = Math.max(0, spFootY * scaleEst - tgtFootY);

  const lift = (p: [number, number, number]): [number, number, number] => [p[0], p[1] + simLiftY, p[2]];
  const addOff = (a: [number, number, number], dx: number, dy: number, dz: number): [number, number, number] => [
    a[0] + dx,
    a[1] + dy,
    a[2] + dz,
  ];
  const lerp3 = (a: [number, number, number], b: [number, number, number], t: number): [number, number, number] => [
    a[0] + (b[0] - a[0]) * t,
    a[1] + (b[1] - a[1]) * t,
    a[2] + (b[2] - a[2]) * t,
  ];

  // Collect spine, neck, and tail chains from canonical bones
  const spineBones = targetBones
    .filter((b) => /^spine_\d{2}$/.test(b.name))
    .sort((a, b) => a.name.localeCompare(b.name));
  const neckBones = targetBones
    .filter((b) => /^neck_\d{2}$/.test(b.name))
    .sort((a, b) => a.name.localeCompare(b.name));
  const tailBones = targetBones
    .filter((b) => /^tail_\d{2}$/.test(b.name))
    .sort((a, b) => a.name.localeCompare(b.name));

  const pelvisP = lift(wp('pelvis') ?? [0, 0.65 * scaleEst, -0.2 * scaleEst]);
  const chestP = lift(wp('chest') ?? addOff(pelvisP, 0, 0, 0.42 * scaleEst));
  const headP = lift(wp('head') ?? addOff(chestP, 0, 0.14 * scaleEst, 0.28 * scaleEst));
  const noseP = lift(wp('head_tip') ?? addOff(headP, 0, -0.02 * scaleEst, 0.22 * scaleEst));

  const neck0P = neckBones.length > 0 ? lift(wp(neckBones[0].name)!) : lerp3(chestP, headP, 0.4);
  const neck1P =
    neckBones.length > 1
      ? lift(wp(neckBones[Math.floor(neckBones.length / 2)].name)!)
      : lerp3(neck0P, headP, 0.5);

  const s1P = spineBones.length >= 2 ? lift(wp(spineBones[1].name)!) : lerp3(pelvisP, chestP, 0.33);
  const s2P =
    spineBones.length >= 3 ? lift(wp(spineBones[2].name)!) : lerp3(pelvisP, chestP, 0.66);
  const tailBaseP = tailBones.length > 0 ? lift(wp(tailBones[0].name)!) : addOff(pelvisP, 0, -0.01 * scaleEst, -0.1 * scaleEst);

  const J: Record<string, [number, number, number]> = {
    lumbosacral: pelvisP,
    tailBase: tailBaseP,
    lumbarMid: s1P,
    thoraxRear: s2P,
    chestMid: chestP,
    neckBase: neck0P,
    neckMid: neck1P,
    occiput: headP,
    nose: noseP,
  };

  const jawP = wp('jaw');
  const jawTipP = wp('jaw_tip');
  if (jawP) {
    J.jawHinge = lift(jawP);
    J.jawTip = lift(jawTipP ?? addOff(jawP, 0, -0.02 * scaleEst, 0.14 * scaleEst));
  }

  for (const [S, side] of [
    ['L', 'l'],
    ['R', 'r'],
  ] as const) {
    const sign = S === 'L' ? 1 : -1;
    const earP = wp(`ear_01_${side}`);
    if (earP) {
      J[`earBase${S}`] = lift(earP);
      J[`earTip${S}`] = lift(wp(`ear_tip_${side}`) ?? addOff(earP, sign * 0.03 * scaleEst, 0.08 * scaleEst, 0));
    }

    const sh = lift(wp(`front_upperarm_${side}`) ?? addOff(chestP, sign * 0.08 * scaleEst, -0.12 * scaleEst, 0.15 * scaleEst));
    const scap = lift(wp(`front_scapula_${side}`) ?? addOff(sh, -sign * 0.03 * scaleEst, 0.16 * scaleEst, -0.1 * scaleEst));
    const el = lift(wp(`front_forearm_${side}`) ?? addOff(sh, 0, -0.18 * scaleEst, -0.1 * scaleEst));
    const wr = lift(wp(`front_metacarpus_${side}`) ?? addOff(el, 0, -0.2 * scaleEst, 0.01 * scaleEst));
    const mcp = lift(wp(`front_paw_${side}`) ?? addOff(wr, 0, -0.09 * scaleEst, 0.01 * scaleEst));
    const fhoof = wp(`front_hoof_${side}`);
    const ftoe = lift(wp(`front_toe_tip_${side}`) ?? addOff(mcp, 0, -0.02 * scaleEst, 0.05 * scaleEst));
    J[`scapTop${S}`] = scap;
    J[`shoulder${S}`] = sh;
    J[`elbow${S}`] = el;
    J[`wrist${S}`] = wr;
    J[`mcp${S}`] = mcp;
    if (fhoof) J[`fcoffin${S}`] = lift(fhoof);
    J[`ftoe${S}`] = ftoe;

    const hip = lift(wp(`hind_thigh_${side}`) ?? addOff(pelvisP, sign * 0.07 * scaleEst, -0.09 * scaleEst, -0.05 * scaleEst));
    const kn = lift(wp(`hind_shin_${side}`) ?? addOff(hip, sign * 0.01 * scaleEst, -0.2 * scaleEst, 0.08 * scaleEst));
    const hk = lift(wp(`hind_metatarsus_${side}`) ?? addOff(kn, -sign * 0.01 * scaleEst, -0.2 * scaleEst, -0.14 * scaleEst));
    const mtp = lift(wp(`hind_paw_${side}`) ?? addOff(hk, 0, -0.1 * scaleEst, 0.01 * scaleEst));
    const hhoof = wp(`hind_hoof_${side}`);
    const htoe = lift(wp(`hind_toe_tip_${side}`) ?? addOff(mtp, 0, -0.02 * scaleEst, 0.05 * scaleEst));
    J[`hip${S}`] = hip;
    J[`knee${S}`] = kn;
    J[`hock${S}`] = hk;
    J[`mtp${S}`] = mtp;
    if (hhoof) J[`hcoffin${S}`] = lift(hhoof);
    J[`htoe${S}`] = htoe;
  }

  // Tail chain
  const nTail = tailBones.length;
  if (nTail > 0) {
    for (let i = 0; i < nTail; i++) {
      J[`tail${i}`] = lift(wp(tailBones[i].name)!);
    }
    const lastT = J[`tail${nTail - 1}`];
    const prevT = nTail > 1 ? J[`tail${nTail - 2}`] : pelvisP;
    const tipP = wp('tail_tip');
    J[`tail${nTail}`] = tipP
      ? lift(tipP)
      : addOff(lastT, lastT[0] - prevT[0], lastT[1] - prevT[1], lastT[2] - prevT[2]);
  }

  // Build matching internal bone definition list
  const bones: ProceduralBoneDef[] = [
    { name: 'pelvis', parent: null, headJ: 'lumbosacral', tailJ: 'tailBase' },
    { name: 'spine1', parent: 'pelvis', headJ: 'lumbosacral', tailJ: 'lumbarMid' },
    { name: 'spine2', parent: 'spine1', headJ: 'lumbarMid', tailJ: 'thoraxRear' },
    { name: 'spine3', parent: 'spine2', headJ: 'thoraxRear', tailJ: 'chestMid' },
    { name: 'chest', parent: 'spine3', headJ: 'chestMid', tailJ: 'neckBase' },
    { name: 'neck1', parent: 'chest', headJ: 'neckBase', tailJ: 'neckMid' },
    { name: 'neck2', parent: 'neck1', headJ: 'neckMid', tailJ: 'occiput' },
    { name: 'head', parent: 'neck2', headJ: 'occiput', tailJ: 'nose' },
  ];
  if (J.jawHinge && J.jawTip) {
    bones.push({ name: 'jaw', parent: 'head', headJ: 'jawHinge', tailJ: 'jawTip' });
  }
  for (const S of ['L', 'R'] as const) {
    if (J[`earBase${S}`] && J[`earTip${S}`]) {
      bones.push({ name: `ear${S}`, parent: 'head', headJ: `earBase${S}`, tailJ: `earTip${S}` });
    }
    bones.push(
      { name: `scapula${S}`, parent: 'chest', headJ: `scapTop${S}`, tailJ: `shoulder${S}` },
      { name: `humerus${S}`, parent: `scapula${S}`, headJ: `shoulder${S}`, tailJ: `elbow${S}` },
      { name: `radius${S}`, parent: `humerus${S}`, headJ: `elbow${S}`, tailJ: `wrist${S}` },
      { name: `metacarpus${S}`, parent: `radius${S}`, headJ: `wrist${S}`, tailJ: `mcp${S}` },
    );
    if (J[`fcoffin${S}`]) {
      bones.push(
        { name: `fpaw${S}`, parent: `metacarpus${S}`, headJ: `mcp${S}`, tailJ: `fcoffin${S}` },
        { name: `fhoof${S}`, parent: `fpaw${S}`, headJ: `fcoffin${S}`, tailJ: `ftoe${S}` },
      );
    } else {
      bones.push({ name: `fpaw${S}`, parent: `metacarpus${S}`, headJ: `mcp${S}`, tailJ: `ftoe${S}` });
    }

    bones.push(
      { name: `femur${S}`, parent: 'pelvis', headJ: `hip${S}`, tailJ: `knee${S}` },
      { name: `tibia${S}`, parent: `femur${S}`, headJ: `knee${S}`, tailJ: `hock${S}` },
      { name: `metatarsus${S}`, parent: `tibia${S}`, headJ: `hock${S}`, tailJ: `mtp${S}` },
    );
    if (J[`hcoffin${S}`]) {
      bones.push(
        { name: `hpaw${S}`, parent: `metatarsus${S}`, headJ: `mtp${S}`, tailJ: `hcoffin${S}` },
        { name: `hhoof${S}`, parent: `hpaw${S}`, headJ: `hcoffin${S}`, tailJ: `htoe${S}` },
      );
    } else {
      bones.push({ name: `hpaw${S}`, parent: `metatarsus${S}`, headJ: `mtp${S}`, tailJ: `htoe${S}` });
    }
  }
  for (let i = 0; i < nTail; i++) {
    bones.push({
      name: `tail${i}`,
      parent: i === 0 ? 'pelvis' : `tail${i - 1}`,
      headJ: `tail${i}`,
      tailJ: `tail${i + 1}`,
    });
  }

  return { joints: J, bones, shiftY: -simLiftY, shiftZ: 0 };
}

interface ActionPlan {
  mode: 'rest' | 'idle' | 'gait' | 'posture' | 'oneshot';
  gaitName?: string;
  actionName?: string;
  actionOptions?: Record<string, unknown>;
  defaultSeconds: number;
  defaultLoops: boolean;
  defaultPlantsFeet: boolean;
}

function resolveActionPlan(kind: string, sp: ProceduralSpeciesTable, entry: CreatureClipEntrySpec): ActionPlan {
  const k = kind.trim().toLowerCase();
  const availGaits = new Set(sp.motion.gaits.map((g) => g.name.toLowerCase()));

  if (k === 'rest') {
    return { mode: 'rest', defaultSeconds: 1.0, defaultLoops: false, defaultPlantsFeet: true };
  }
  if (k === 'idle') {
    return { mode: 'idle', defaultSeconds: 4.0, defaultLoops: true, defaultPlantsFeet: true };
  }
  if (LOCOMOTION_KINDS.has(k) || availGaits.has(k)) {
    let gaitName = k;
    if (gaitName === 'run') {
      gaitName = availGaits.has('gallop')
        ? 'gallop'
        : availGaits.has('bound')
          ? 'bound'
          : availGaits.has('trot')
            ? 'trot'
            : sp.motion.gaits[sp.motion.gaits.length - 1].name;
    } else if (!availGaits.has(gaitName)) {
      // Fallback for species with custom gait sets (e.g. rabbit uses shuffle/halfbound/bound, bear uses amble)
      if (gaitName === 'walk' && availGaits.has('shuffle')) gaitName = 'shuffle';
      else if (gaitName === 'trot' && availGaits.has('amble')) gaitName = 'amble';
      else if (gaitName === 'trot' && availGaits.has('halfbound')) gaitName = 'halfbound';
      else if ((gaitName === 'canter' || gaitName === 'gallop') && availGaits.has('bound')) gaitName = 'bound';
      else gaitName = sp.motion.gaits[0].name;
    }
    return {
      mode: 'gait',
      gaitName,
      defaultSeconds: 1.0,
      defaultLoops: true,
      defaultPlantsFeet: true,
    };
  }

  const opts = { ...(entry.options ?? {}) };
  if (k === 'sit') {
    return { mode: 'posture', actionName: 'sit', actionOptions: opts, defaultSeconds: 1.5, defaultLoops: false, defaultPlantsFeet: false };
  }
  if (k === 'lie') {
    return { mode: 'posture', actionName: 'lie', actionOptions: opts, defaultSeconds: 2.0, defaultLoops: false, defaultPlantsFeet: false };
  }
  if (k === 'sleep') {
    return { mode: 'posture', actionName: 'sleep', actionOptions: opts, defaultSeconds: 3.4, defaultLoops: false, defaultPlantsFeet: false };
  }
  if (k === 'death' || k === 'die') {
    return { mode: 'posture', actionName: 'death', actionOptions: opts, defaultSeconds: 2.0, defaultLoops: false, defaultPlantsFeet: false };
  }
  if (k === 'graze' || k === 'eat') {
    return {
      mode: 'oneshot',
      actionName: 'eat',
      actionOptions: { style: k === 'graze' ? 'graze' : undefined, ...opts },
      defaultSeconds: 3.0,
      defaultLoops: entry.loops ?? true,
      defaultPlantsFeet: true,
    };
  }
  if (k === 'drink') {
    return {
      mode: 'oneshot',
      actionName: 'drink',
      actionOptions: opts,
      defaultSeconds: 3.0,
      defaultLoops: entry.loops ?? true,
      defaultPlantsFeet: true,
    };
  }
  if (k === 'attack' || k === 'bite' || k === 'kick' || k === 'rear') {
    const style =
      k === 'bite'
        ? 'bite-lunge'
        : k === 'kick' || k === 'rear'
          ? 'kick'
          : undefined;
    const kick = k === 'rear' ? 'rear' : undefined;
    return {
      mode: 'oneshot',
      actionName: 'attack',
      actionOptions: { ...(style ? { style } : {}), ...(kick ? { kick } : {}), ...opts },
      defaultSeconds: k === 'rear' ? 1.8 : 1.1,
      defaultLoops: false,
      defaultPlantsFeet: k === 'bite',
    };
  }
  if (k === 'jump') {
    return { mode: 'oneshot', actionName: 'jump', actionOptions: opts, defaultSeconds: 1.35, defaultLoops: false, defaultPlantsFeet: false };
  }
  if (k === 'hit' || k === 'hurt') {
    return { mode: 'oneshot', actionName: 'hit', actionOptions: opts, defaultSeconds: 0.85, defaultLoops: false, defaultPlantsFeet: false };
  }

  return { mode: 'idle', defaultSeconds: 3.0, defaultLoops: true, defaultPlantsFeet: true };
}

function resolveGaitTargetSpeed(sp: ProceduralSpeciesTable, gaitName: string, sizeScale: number, explicit?: number): number {
  const sq = Math.sqrt(Math.max(0.05, sizeScale));
  if (explicit !== undefined && explicit > 0) return explicit;
  const gear = sp.motion.gears?.[gaitName];
  if (gear && gear > 0) return gear * sq;
  const matching = sp.motion.gaits.filter((g) => g.name.toLowerCase() === gaitName.toLowerCase());
  if (matching.length > 0) {
    const mid = matching[Math.floor(matching.length / 2)];
    return Math.max(0.35 * sq, mid.v > 0.05 ? mid.v * sq : (matching[matching.length - 1].v || 1.0) * 0.7 * sq);
  }
  return 1.2 * sq;
}

/**
 * Samples a single clip from a fresh `QuadrupedMotion` instance and converts unparented world
 * matrices into hierarchical `#11905` local TRS keyframes on `targetSkeleton`.
 */
function sampleProceduralClip(params: {
  sp: ProceduralSpeciesTable;
  entry: CreatureClipEntrySpec;
  targetRoot: Object3D;
  targetSkeleton: Skeleton;
  internalRig: {
    joints: Record<string, [number, number, number]>;
    bones: ProceduralBoneDef[];
    shiftY: number;
    shiftZ: number;
  };
  resolvedIkLegs: readonly ResolvedLegIk[];
  footStyle: FootStyleId;
  sizeScale: number;
  fps: number;
  seed: number;
  stripBreathingScale: boolean;
}): CreatureBakedClipInfo {
  const {
    sp,
    entry,
    targetRoot,
    targetSkeleton,
    internalRig,
    sizeScale,
    fps,
    seed,
    stripBreathingScale,
  } = params;

  const kind = entry.kind ?? entry.id;
  const plan = resolveActionPlan(kind, sp, entry);
  const loops = entry.loops ?? plan.defaultLoops;
  const plantsFeet = entry.plantsFeet ?? plan.defaultPlantsFeet;

  const targetBones = targetSkeleton.bones;
  const dstByName = new Map(targetBones.map((b) => [b.name, b]));

  // Snapshot pristine rest transforms on target skeleton
  targetRoot.updateMatrixWorld(true);
  const dstRestLocalP = new Map<string, Vector3>();
  const dstRestLocalQ = new Map<string, Quaternion>();
  const dstRestWorldQ = new Map<string, Quaternion>();
  const dstRestWorldP = new Map<string, Vector3>();
  for (const b of targetBones) {
    dstRestLocalP.set(b.name, b.position.clone());
    dstRestLocalQ.set(b.name, b.quaternion.clone());
    dstRestWorldQ.set(b.name, b.getWorldQuaternion(new Quaternion()).normalize());
    dstRestWorldP.set(b.name, b.getWorldPosition(new Vector3()));
  }

  const restoreTargetRest = () => {
    for (const b of targetBones) {
      b.position.copy(dstRestLocalP.get(b.name)!);
      b.quaternion.copy(dstRestLocalQ.get(b.name)!);
      b.scale.set(1, 1, 1);
    }
    targetRoot.updateMatrixWorld(true);
  };

  // Handle static `rest` clip directly without stepping physics
  if (plan.mode === 'rest') {
    const dur = entry.seconds && entry.seconds > 0 ? entry.seconds : 1.0;
    const times = new Float32Array([0, dur]);
    const tracks: Array<QuaternionKeyframeTrack | VectorKeyframeTrack> = [];
    for (const b of targetBones) {
      if (b.name === 'root' || b.name.endsWith('_tip')) continue;
      const q = dstRestLocalQ.get(b.name)!;
      tracks.push(new QuaternionKeyframeTrack(`${b.name}.quaternion`, times, new Float32Array([q.x, q.y, q.z, q.w, q.x, q.y, q.z, q.w])));
      if (b.name === 'pelvis') {
        const p = dstRestLocalP.get(b.name)!;
        tracks.push(new VectorKeyframeTrack(`${b.name}.position`, times, new Float32Array([p.x, p.y, p.z, p.x, p.y, p.z])));
      }
    }
    return {
      id: entry.id,
      kind,
      clip: ensureClipQuatContinuity(new AnimationClip(entry.id, dur, tracks)),
      seconds: dur,
      fps,
      frameCount: 2,
      loops: false,
      plantsFeet: true,
      speed: 0,
      breathingScaleStripped: stripBreathingScale,
    };
  }

  // Instantiate flat unparented internal skeleton expected by QuadrupedMotion
  const intBones: Bone[] = [];
  const intBind: Matrix4[] = [];
  const intInverses: Matrix4[] = [];
  const intBindQ = new Map<string, Quaternion>();
  const intBoneByName = new Map<string, Bone>();

  for (const bd of internalRig.bones) {
    const head = internalRig.joints[bd.headJ] ?? [0, 0, 0];
    const tail = internalRig.joints[bd.tailJ] ?? [head[0], head[1] + 0.05, head[2]];
    const mBind = buildBindMatrix(head, tail);
    const b = new Bone();
    b.name = bd.name;
    b.matrixAutoUpdate = false;
    b.matrixWorldAutoUpdate = false;
    b.matrixWorld.copy(mBind);
    intBones.push(b);
    intBind.push(mBind);
    intInverses.push(mBind.clone().invert());
    intBindQ.set(bd.name, new Quaternion().setFromRotationMatrix(mBind).normalize());
    intBoneByName.set(bd.name, b);
  }

  // Clone species motion config with deterministic zero-variance strides for clean periodic cycles
  const motionCfg = deepClone(sp.motion);
  motionCfg.stride = { ...(motionCfg.stride ?? {}), vary: 0 };

  // Compute exact refHeight scale factor for QuadrupedMotion
  const refScapY = sp.joints.scapTopL?.[1] ?? 0.65;
  const curScapY = internalRig.joints.scapTopL?.[1] ?? refScapY;
  const effSize = refScapY > 1e-4 ? curScapY / refScapY : sizeScale;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const engine: any = createQuadrupedMotion({
    species: { motion: motionCfg },
    data: {
      joints: internalRig.joints,
      refJoints: sp.joints,
      bones: internalRig.bones,
      params: { size: effSize },
      seed,
    },
    skeleton: {
      bones: intBones,
      bind: intBind,
      inverses: intInverses,
    },
    ground: () => 0,
    position: new Vector3(0, 0, 0),
    heading: 0,
  });

  const subDt = 1 / 120;
  let duration = entry.seconds && entry.seconds > 0 ? entry.seconds : plan.defaultSeconds;
  let simDuration = duration;
  let measuredSpeed = 0;

  // Warm up engine to deterministic starting state
  if (plan.mode === 'gait' && plan.gaitName) {
    const reqSpeed = resolveGaitTargetSpeed(sp, plan.gaitName, effSize, entry.speed ?? entry.gait?.speed);
    engine.input.gait = plan.gaitName;
    engine.input.speed = reqSpeed;
    engine.input.heading = 0;

    // Warm up for at least 3.0 s so speed, gait blend, body springs, and tail springs reach exact limit cycle
    const warmSteps = Math.round(3.0 / subDt);
    for (let i = 0; i < warmSteps; i++) {
      engine.update(subDt);
    }
    // Advance until phase wraps across 0 so frame 0 begins cleanly at phase = 0
    let prevPhase: number = engine.phase;
    for (let i = 0; i < 480; i++) {
      engine.update(subDt);
      if (engine.phase < prevPhase) break;
      prevPhase = engine.phase;
    }

    const freq = Math.max(0.2, Number(engine.state?.stats?.freq) || 1.0);
    const naturalCycle = 1 / freq;
    if (entry.seconds && entry.seconds > 0) {
      duration = entry.seconds;
      // For looping gaits with an explicit non-native duration, always sample an exact integer
      // number of complete natural cycles (`K * naturalCycle`) and time-scale onto `duration`,
      // scaling the manifest slide-free speed by `simDuration / duration` so feet remain 100%
      // grounded, periodic, and slide-free without loop-closure warp!
      if (loops) {
        const wholeCycles = Math.max(1, Math.round(duration / naturalCycle));
        simDuration = wholeCycles * naturalCycle;
      } else {
        simDuration = duration;
      }
    } else {
      duration = naturalCycle;
      simDuration = naturalCycle;
    }
    measuredSpeed = Number(engine.state?.speed) || reqSpeed;
  } else if (plan.mode === 'idle') {
    engine.input.speed = 0;
    // Short settle; disable random idle foot re-steps so stationary idle feet stay planted with 0% slide
    for (let i = 0; i < Math.round(0.5 / subDt); i++) {
      engine.update(subDt);
    }
    if (engine.actionsLayer?.idle) {
      engine.actionsLayer.idle.stepT = 9999;
    }
  } else if (plan.mode === 'posture' && plan.actionName) {
    engine.input.speed = 0;
    for (let i = 0; i < Math.round(0.25 / subDt); i++) engine.update(subDt);
    engine.play(plan.actionName, plan.actionOptions ?? {});
  } else if (plan.mode === 'oneshot' && plan.actionName) {
    engine.input.speed = 0;
    for (let i = 0; i < Math.round(0.25 / subDt); i++) engine.update(subDt);
    const opts = { ...(plan.actionOptions ?? {}) };
    if (loops && (plan.actionName === 'eat' || plan.actionName === 'drink')) {
      opts.loop = true;
    }
    engine.play(plan.actionName, opts);
    if (loops && (plan.actionName === 'eat' || plan.actionName === 'drink')) {
      // Warm up into lowered grazing/drinking posture so the loop is steady-state
      for (let i = 0; i < Math.round(1.1 / subDt); i++) engine.update(subDt);
    }
  }

  const frameCount = Math.max(2, Math.round(duration * fps) + 1);
  const dtOut = duration / (frameCount - 1);
  const dtSim = simDuration / (frameCount - 1);
  const times = new Float32Array(frameCount);

  const startOriginX = Number(engine.pos?.x) || 0;
  const startOriginZ = Number(engine.pos?.z) || 0;

  // Frame storage in canonical local space
  const qFrames: Array<Map<string, Quaternion>> = [];
  const pFrames: Array<Map<string, Vector3>> = [];
  const sFrames: Array<Map<string, Vector3>> = [];

  // Topological parent-before-child ordering so exact hierarchical local TRS decomposition
  // `M_local[c] = inv(M_world[parent]) * M_world[c]` always sees updated parent world matrices.
  const boneSet = new Set(targetBones);
  const orderedBones: Bone[] = [];
  const visited = new Set<Bone>();
  const visitBone = (b: Bone) => {
    if (visited.has(b)) return;
    if (b.parent && boneSet.has(b.parent as Bone)) visitBone(b.parent as Bone);
    visited.add(b);
    orderedBones.push(b);
  };
  for (const b of targetBones) visitBone(b);

  const tmpPos = new Vector3();
  const tmpQuat = new Quaternion();
  const tmpScale = new Vector3();
  const invParMat = new Matrix4();
  const parWorldQ = new Quaternion();
  const intDeltaWorldQ = new Map<string, Quaternion>();
  const intWorldPos = new Map<string, Vector3>();
  const intWorldScale = new Map<string, Vector3>();

  let speedAccum = 0;
  let speedSamples = 0;

  const advanceTo = (deltaSec: number) => {
    if (deltaSec <= 1e-7) return;
    const steps = Math.max(1, Math.ceil(deltaSec / subDt));
    const h = deltaSec / steps;
    for (let s = 0; s < steps; s++) {
      if (plan.mode === 'idle' && engine.actionsLayer?.idle) {
        engine.actionsLayer.idle.stepT = 9999;
      }
      engine.update(h);
    }
  };

  for (let f = 0; f < frameCount; f++) {
    times[f] = f * dtOut;
    if (f > 0) advanceTo(dtSim);

    if (plan.mode === 'gait') {
      speedAccum += Number(engine.state?.speed) || 0;
      speedSamples++;
    }

    // Strip world XZ travel for steady-state locomotion gaits (in-place clip + manifest speed);
    // for non-locomotion actions keep startOrigin anchored so body transitions settle naturally.
    const stripX = plan.mode === 'gait' ? (Number(engine.pos?.x) || 0) : startOriginX;
    const stripZ = plan.mode === 'gait' ? (Number(engine.pos?.z) || 0) : startOriginZ;

    intDeltaWorldQ.clear();
    intWorldPos.clear();
    intWorldScale.clear();

    for (const ib of intBones) {
      const canon = intBoneToCanon(ib.name);
      if (!canon) continue;
      ib.matrixWorld.decompose(tmpPos, tmpQuat, tmpScale);
      tmpQuat.normalize();
      const bindQ = intBindQ.get(ib.name)!;
      const worldDelta = tmpQuat.clone().multiply(bindQ.clone().invert()).normalize();
      intDeltaWorldQ.set(canon, worldDelta);
      intWorldPos.set(
        canon,
        new Vector3(
          tmpPos.x - stripX,
          tmpPos.y + internalRig.shiftY,
          tmpPos.z - stripZ + internalRig.shiftZ,
        ),
      );
      intWorldScale.set(canon, tmpScale.clone());
    }

    // Convert QuadrupedMotion's unparented world Matrix4s directly into exact hierarchical
    // canonical glTF local TRS via `M_local[c] = inv(M_world[parent]) * M_world[c]` in
    // topological parent-before-child order, preserving 0.0 mm world foot contacts, carpal lock,
    // sliding scapulae, and lumbar compression without destructive re-IK.
    const qMap = new Map<string, Quaternion>();
    const pMap = new Map<string, Vector3>();
    const sMap = new Map<string, Vector3>();

    targetRoot.updateMatrixWorld(true);

    for (const db of orderedBones) {
      const restQ = dstRestLocalQ.get(db.name)!;
      const restP = dstRestLocalP.get(db.name)!;
      const restWQ = dstRestWorldQ.get(db.name)!;
      const parentBone = db.parent && (db.parent as Bone).isBone ? (db.parent as Bone) : null;

      if (db.name === 'root') {
        db.position.copy(restP);
        db.quaternion.copy(restQ);
        db.scale.set(1, 1, 1);
        db.updateMatrix();
        db.updateMatrixWorld(false);
        qMap.set(db.name, restQ.clone());
        pMap.set(db.name, restP.clone());
        continue;
      }

      const wDelta = intDeltaWorldQ.get(db.name);
      const wPos = intWorldPos.get(db.name);

      if (wDelta && wPos) {
        const wantWorldQ = wDelta.clone().multiply(restWQ).normalize();
        if (parentBone) {
          invParMat.copy(parentBone.matrixWorld).invert();
          db.position.copy(wPos).applyMatrix4(invParMat);
          parentBone.getWorldQuaternion(parWorldQ).normalize();
          db.quaternion.copy(parWorldQ.invert()).multiply(wantWorldQ).normalize();
        } else {
          db.position.copy(wPos);
          db.quaternion.copy(wantWorldQ);
        }
      } else {
        // Unmapped leaf/tip bones (`head_tip`, `front_toe_tip_*`, `tail_tip`, etc.) ride rigidly on parent
        db.position.copy(restP);
        db.quaternion.copy(restQ);
      }

      // Apply optional breathing/compression scale on torso bones when caller sets `stripBreathingScale: false`
      const sc = intWorldScale.get(db.name);
      if (!stripBreathingScale && sc && BREATHING_SCALE_BONES.has(db.name)) {
        db.scale.copy(sc);
        sMap.set(db.name, sc.clone());
      } else {
        db.scale.set(1, 1, 1);
      }

      db.updateMatrix();
      if (db.parent) {
        db.matrixWorld.multiplyMatrices(db.parent.matrixWorld, db.matrix);
      } else {
        db.matrixWorld.copy(db.matrix);
      }

      qMap.set(db.name, db.quaternion.clone().normalize());
      pMap.set(db.name, db.position.clone());
    }

    qFrames.push(qMap);
    pFrames.push(pMap);
    sFrames.push(sMap);
  }

  restoreTargetRest();

  // Seamless periodic loop closure for looping clips:
  // - Gait cycles: distribute any tiny spring residual linearly across the full cycle so frame N-1 === frame 0
  // - Idle / looping graze/drink: smooth cosine cross-fade over final 18% of frames back into frame 0
  if (loops && frameCount >= 4) {
    if (plan.mode === 'gait') {
      for (const db of targetBones) {
        if (db.name === 'root') continue;
        const q0 = qFrames[0].get(db.name)!;
        const qEnd = qFrames[frameCount - 1].get(db.name)!;
        const qCorr = q0.clone().multiply(qEnd.clone().invert()).normalize();
        if (qCorr.w < 0) qCorr.set(-qCorr.x, -qCorr.y, -qCorr.z, -qCorr.w);
        const idQ = new Quaternion();
        const stepQ = new Quaternion();
        const p0 = pFrames[0].get(db.name)!;
        const pEnd = pFrames[frameCount - 1].get(db.name)!;
        const pCorr = p0.clone().sub(pEnd);
        for (let f = 1; f < frameCount; f++) {
          const u = f / (frameCount - 1);
          stepQ.copy(idQ).slerp(qCorr, u).normalize();
          qFrames[f].set(db.name, stepQ.clone().multiply(qFrames[f].get(db.name)!).normalize());
          if (pCorr.lengthSq() > 1e-10) {
            pFrames[f].set(db.name, pFrames[f].get(db.name)!.clone().addScaledVector(pCorr, u));
          }
        }
        qFrames[frameCount - 1].set(db.name, q0.clone());
        pFrames[frameCount - 1].set(db.name, p0.clone());
      }
    } else {
      const blendFrames = Math.max(2, Math.floor(frameCount * 0.18));
      const startBlend = frameCount - 1 - blendFrames;
      for (let f = startBlend; f < frameCount; f++) {
        const u = (f - startBlend) / blendFrames;
        const w = u * u * (3 - 2 * u);
        for (const db of targetBones) {
          if (db.name === 'root') continue;
          const q0 = qFrames[0].get(db.name)!;
          const qCur = qFrames[f].get(db.name)!.clone();
          if (qCur.dot(q0) < 0) qCur.set(-qCur.x, -qCur.y, -qCur.z, -qCur.w);
          qFrames[f].set(db.name, qCur.slerp(q0, w).normalize());
          const p0 = pFrames[0].get(db.name)!;
          pFrames[f].set(db.name, pFrames[f].get(db.name)!.clone().lerp(p0, w));
        }
      }
    }
  }

  // Emit hierarchical glTF KeyframeTracks
  const tracks: Array<QuaternionKeyframeTrack | VectorKeyframeTrack> = [];
  for (const db of targetBones) {
    if (db.name === 'root' || db.name.endsWith('_tip')) continue;

    const qVals = new Float32Array(frameCount * 4);
    for (let f = 0; f < frameCount; f++) {
      const q = qFrames[f].get(db.name) ?? dstRestLocalQ.get(db.name)!;
      qVals[f * 4] = q.x;
      qVals[f * 4 + 1] = q.y;
      qVals[f * 4 + 2] = q.z;
      qVals[f * 4 + 3] = q.w;
    }
    tracks.push(new QuaternionKeyframeTrack(`${db.name}.quaternion`, times, qVals));

    // Emit position track on pelvis and any bone whose exact hierarchical local position deviates
    // > 0.5 mm from rest (e.g. sliding scapulae, lumbar spine_03 compression when scale is stripped).
    let emitPos = db.name === 'pelvis';
    if (!emitPos) {
      const restP = dstRestLocalP.get(db.name)!;
      for (let f = 0; f < frameCount; f++) {
        if ((pFrames[f].get(db.name)?.distanceTo(restP) ?? 0) > 0.0005) {
          emitPos = true;
          break;
        }
      }
    }
    if (emitPos) {
      const pVals = new Float32Array(frameCount * 3);
      for (let f = 0; f < frameCount; f++) {
        const p = pFrames[f].get(db.name) ?? dstRestLocalP.get(db.name)!;
        pVals[f * 3] = p.x;
        pVals[f * 3 + 1] = p.y;
        pVals[f * 3 + 2] = p.z;
      }
      tracks.push(new VectorKeyframeTrack(`${db.name}.position`, times, pVals));
    }

    // Optional breathing/compression scale tracks when caller sets `stripBreathingScale: false`
    if (!stripBreathingScale && BREATHING_SCALE_BONES.has(db.name)) {
      const sVals = new Float32Array(frameCount * 3);
      for (let f = 0; f < frameCount; f++) {
        const sc = sFrames[f].get(db.name);
        sVals[f * 3] = sc ? sc.x : 1;
        sVals[f * 3 + 1] = sc ? sc.y : 1;
        sVals[f * 3 + 2] = sc ? sc.z : 1;
      }
      tracks.push(new VectorKeyframeTrack(`${db.name}.scale`, times, sVals));
    }
  }

  const rawSimSpeed = plan.mode === 'gait' ? (speedSamples > 0 ? speedAccum / speedSamples : measuredSpeed) : 0;
  // Preserve exact stride-distance / clip-duration consistency when a looping gait was resampled onto explicit `seconds`
  const timeScale = duration > 1e-6 ? simDuration / duration : 1;
  const finalSpeed = plan.mode === 'gait' ? rawSimSpeed * timeScale : 0;

  return {
    id: entry.id,
    kind,
    clip: ensureClipQuatContinuity(new AnimationClip(entry.id, duration, tracks)),
    seconds: duration,
    fps,
    frameCount,
    loops,
    plantsFeet,
    speed: Math.round(finalSpeed * 1000) / 1000,
    breathingScaleStripped: stripBreathingScale,
  };
}

export function createProceduralAnimalsBackend(): CreatureClipGenerator {
  return {
    id: 'procedural-animals',
    label: 'Procedural Animals Quadruped Kinematics (MIT)',
    description:
      'Siloed quadruped kinematics backend adapted from majidmanzarpour/threejs-procedural-animals (MIT, commit c95ae49): 16 researched mammal species tables, Froude scaling, sliding-scapula foreleg IK, pantograph 3-segment hind IK, unguligrade carpal lock & fetlock sink, spring-chain tail, and 10+ gaits/actions.',
    supportedFamilies: ['quad-v1'],

    describe(): CreatureGeneratorDescriptor {
      return {
        id: 'procedural-animals',
        label: 'Procedural Animals Quadruped Kinematics (MIT)',
        description:
          'Siloed quadruped kinematics backend (Froude dynamic similarity, sliding scapula, pantograph hind IK, unguligrade fetlock sink, spring tail, 16 species).',
        attribution:
          'Adapted from majidmanzarpour/threejs-procedural-animals (MIT License, commit c95ae49346aa8e140a924376cec6cf0073d99512)',
        supportedFamilies: ['quad-v1'],
        speciesPresets: listProceduralSpeciesTables().map((sp) => ({
          id: sp.id,
          family: 'quad-v1',
          footStyle: sp.footStyle,
          posture: 'parasagittal',
          description: `${sp.name}${sp.latin ? ` (${sp.latin})` : ''} — ${sp.footStyle}`,
        })),
        supportedActions: SUPPORTED_ACTIONS,
      };
    },

    validate(spec: CreatureClipSpec, target?: CreatureRigTarget): CreatureClipValidation {
      const errors: string[] = [];
      const warnings: string[] = [];
      const sp = getProceduralSpeciesTable(spec.species);
      if (!sp) {
        errors.push(
          `Unknown procedural-animals species "${spec.species}" (available: ${PROCEDURAL_QUADRUPED_SPECIES_IDS.join(', ')})`,
        );
      }
      if (target?.skeleton) {
        const names = new Set(target.skeleton.bones.map((b) => b.name));
        for (const req of ['pelvis', 'chest', 'head']) {
          if (!names.has(req)) {
            errors.push(`External target skeleton is missing required quad-v1 bone "${req}"`);
          }
        }
      }
      for (const c of spec.clips) {
        const kind = (c.kind ?? c.id).trim().toLowerCase();
        if (!SUPPORTED_ACTIONS.includes(kind)) {
          warnings.push(`Clip "${c.id}" kind "${kind}" is not a built-in procedural-animals action; falling back to idle`);
        }
      }
      return { ok: errors.length === 0, errors, warnings };
    },

    generate(
      spec: CreatureClipSpec,
      target?: CreatureRigTarget,
      options?: CreatureGenerateOptions,
    ): CreatureClipBakeResult {
      const sp = getProceduralSpeciesTable(spec.species);
      if (!sp) {
        throw new Error(
          `Unknown procedural-animals species "${spec.species}" (available: ${PROCEDURAL_QUADRUPED_SPECIES_IDS.join(', ')})`,
        );
      }
      const profile = resolveRigProfile('quad-v1');
      const sizeScale = spec.sizeScale && spec.sizeScale > 0 ? spec.sizeScale : 1.0;
      const fps = options?.fps ?? spec.fps ?? 30;
      const stripBreathingScale = options?.stripBreathingScale ?? spec.stripBreathingScale ?? true;
      const seed = spec.seed ?? 1;
      const warnings: string[] = [];

      let targetRoot: Object3D;
      let targetSkeleton: Skeleton;
      let footStyle: FootStyleId;
      let internalRig: {
        joints: Record<string, [number, number, number]>;
        bones: ProceduralBoneDef[];
        shiftY: number;
        shiftZ: number;
      };

      if (target?.root && target?.skeleton) {
        targetRoot = target.root;
        targetSkeleton = target.skeleton;
        targetRoot.updateMatrixWorld(true);
        footStyle = inferCreatureFootStyle(profile, targetSkeleton.bones, target.footStyle ?? spec.footStyle);
        internalRig = extractInternalRigFromCanonical(targetSkeleton.bones, sp);
      } else {
        footStyle = target?.footStyle ?? spec.footStyle ?? sp.footStyle;
        const built = buildCanonicalSkeletonFromSpecies(sp, sizeScale, footStyle);
        targetRoot = built.root;
        targetSkeleton = built.skeleton;

        // Scale species internal joints identically to the built canonical skeleton
        const scaledJoints: Record<string, [number, number, number]> = {};
        for (const [k, v] of Object.entries(sp.joints)) {
          scaledJoints[k] = [v[0] * sizeScale, v[1] * sizeScale, v[2] * sizeScale];
        }
        internalRig = {
          joints: scaledJoints,
          bones: sp.bones,
          shiftY: built.offsetApplied[1],
          shiftZ: built.offsetApplied[2],
        };
      }

      const support = measureCreatureSupportMetrics(profile, targetSkeleton.bones, footStyle);
      const clips: CreatureBakedClipInfo[] = [];

      for (const entry of spec.clips) {
        clips.push(
          sampleProceduralClip({
            sp,
            entry,
            targetRoot,
            targetSkeleton,
            internalRig,
            resolvedIkLegs: support.resolvedIkLegs,
            footStyle,
            sizeScale,
            fps,
            seed,
            stripBreathingScale,
          }),
        );
      }

      targetRoot.updateMatrixWorld(true);
      targetSkeleton.calculateInverses();

      const manifest = buildParacritterManifest({
        family: 'quad-v1',
        species: sp.id,
        backend: 'procedural-animals',
        footStyle,
        posture: spec.posture ?? 'parasagittal',
        bones: targetSkeleton.bones,
        support,
        clips,
      });

      return {
        backend: 'procedural-animals',
        family: 'quad-v1',
        species: sp.id,
        footStyle,
        targetRoot,
        targetSkeleton,
        support,
        clips,
        manifest,
        warnings,
      };
    },
  };
}
