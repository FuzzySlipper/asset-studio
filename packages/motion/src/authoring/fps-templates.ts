/**
 * Reusable, socket-adaptive FPS Animation Starter Pack & Procedural Feel Helpers.
 *
 * Every template is built on `motion-pose/1` shared ready anchors + 6-DOF camera-space `weaponIk`
 * layers + expressive FPS timing curves (`snapOut`, `backOut`, `whipIn`, `anticipation`, `spring`),
 * so the same starter specs adapt cleanly to any character height, skeleton (`parahuman`, `mixamo-22`),
 * and weapon socket / `weapon-rig/1` with zero hand-angle retuning.
 *
 * The ready anchors compose the frame around the weapon: low and right, close, trigger hand and sleeve cropped
 * by the edge. They are not where a person would hold it. See "What makes a first-person view work" in
 * `docs/motion/fps-authoring.md` before moving them.
 */
import {
  MOTION_POSE_SCHEMA,
  MOTION_SPEC_SCHEMA,
  type Ease,
  type MotionCameraImpulse,
  type MotionPoseSpec,
  type MotionSpec,
  type WeaponIkKey,
} from './spec.js';
import { buildEdgeLeadingSwingKeys, swingStrikeTime } from './fps.js';
import type { Side } from './types.js';

/**
 * Where a gun held at the hip points, `[yaw, pitch]` in degrees from the view direction. Not at the crosshair: the
 * shot is a raycast, and a barrel that runs to the centre of the view shows its end instead of its side.
 */
export const FPS_LONGARM_READY_AIM: readonly [number, number] = [3, -13];
export const FPS_PISTOL_READY_AIM: readonly [number, number] = [-6, -10];

export type FpsStarterArchetype = 'rifle' | 'shotgun' | 'pistol' | 'melee';

export type FpsStarterTemplateId =
  | 'fps_rifle_idle'
  | 'fps_rifle_walk'
  | 'fps_rifle_fire'
  | 'fps_rifle_reload'
  | 'fps_rifle_equip'
  | 'fps_shotgun_idle'
  | 'fps_shotgun_fire'
  | 'fps_pistol_idle'
  | 'fps_pistol_fire'
  | 'fps_pistol_reload'
  | 'fps_melee_idle'
  | 'fps_melee_slash'
  | 'fps_melee_slash_lr'
  | 'fps_melee_overhead'
  | 'fps_melee_guard'
  | 'fps_melee_guard_jolt'
  | 'fps_melee_open'
  | 'fps_throw';

export interface FpsStarterTemplateMeta {
  id: FpsStarterTemplateId;
  name: string;
  archetype: FpsStarterArchetype;
  anchorId: string;
  duration: number;
  loop: boolean;
  description: string;
}

export interface Figure8WeaponSwayOptions {
  /** Clip duration in seconds. */
  duration: number;
  /** Number of horizontal figure-8 cycles over `duration` (vertical runs at `2 * cycles` for classic ∞ path). */
  cycles?: number;
  /** Horizontal camera-space sway amplitude in degrees (default `0.55`). */
  ampRightDeg?: number;
  /** Vertical camera-space sway amplitude in degrees (default `0.45`). */
  ampUpDeg?: number;
  /** Forward/back reach breathing amplitude in metres (default `0.004`). */
  ampReachM?: number;
  /** Weapon roll sway amplitude in degrees (default `0.6`). */
  ampRollDeg?: number;
  /** Subtle muzzle yaw/pitch drift amplitude `[yawDeg, pitchDeg]` (default `[0.25, 0.2]`). */
  ampAimDeg?: [number, number];
  /** Number of sampled keys across the loop (default `12`; endpoint matches `t = 0` exactly). */
  samples?: number;
}

/**
 * Generates loop-exact Lissajous figure-8 additive `weaponIk` keys (`t=0` matches `t=duration`
 * identically so idle breathing and walk-bob cycles never pop at the seam).
 */
export function buildFigure8WeaponSwayKeys(opts: Figure8WeaponSwayOptions): WeaponIkKey[] {
  const dur = Math.max(0.2, opts.duration);
  const cycles = Math.max(1, Math.round(opts.cycles ?? 1));
  const ampR = opts.ampRightDeg ?? 0.55;
  const ampU = opts.ampUpDeg ?? 0.45;
  const ampZ = opts.ampReachM ?? 0.004;
  const ampRoll = opts.ampRollDeg ?? 0.6;
  const [ampYaw, ampPitch] = opts.ampAimDeg ?? [0.25, 0.2];
  const samples = Math.max(8, Math.round(opts.samples ?? 12));

  const r3 = (n: number) => Math.round(n * 1000) / 1000;
  const r4 = (n: number) => Math.round(n * 10000) / 10000;
  const keys: WeaponIkKey[] = [];

  for (let i = 0; i <= samples; i++) {
    const frac = i / samples;
    const t = i === samples ? dur : r4(frac * dur);
    const phase = i === samples ? 0 : frac * cycles * Math.PI * 2;
    const s1 = Math.sin(phase);
    const s2 = Math.sin(phase * 2);
    const c1 = Math.cos(phase) - 1; // 0 at phase=0 -> clean zero-start seam
    keys.push({
      t,
      pos: [r3(ampR * s1), r3(ampU * s2), r4(ampZ * c1)],
      aim: [r3(ampYaw * s1), r3(ampPitch * s2)],
      rollDeg: r3(ampRoll * s1),
      ease: 'inOut',
    });
  }
  return keys;
}

export interface RecoilWeaponKickOptions {
  /** Total clip duration in seconds (default `0.42`). */
  duration?: number;
  /** Time of peak recoil impulse in seconds (default `0.045`). */
  peakSec?: number;
  /** Time when weapon settles back through ready (default `0.20`). */
  recoverSec?: number;
  /** Backward kick toward shoulder in metres (positive = kick back, default `0.055`). */
  kickBackM?: number;
  /** Upward camera-bearing kick in degrees (default `2.6`). */
  kickUpDeg?: number;
  /** Optional slight horizontal camera-bearing kick in degrees (default `0.4`). */
  kickRightDeg?: number;
  /** Upward muzzle flip angle in degrees (default `6.5`). */
  muzzleRiseDeg?: number;
  /** Optional slight horizontal muzzle yaw kick in degrees (default `-0.6`). */
  muzzleYawDeg?: number;
  /** Roll twist at recoil peak in degrees (default `-2.8`). */
  rollDeg?: number;
  /** Counter-dip overshoot fraction on settle (default `0.10`). */
  settleDipFrac?: number;
  /** Ease from `t=0` into peak (default `'snapOut'`). */
  kickEase?: Ease;
  /** Ease from peak into recovery (default `'backOut'`). */
  settleEase?: Ease;
}

/**
 * Generates punchy additive `weaponIk` keys for firearm recoil: explosive `snapOut` impulse into
 * shoulder + muzzle flip, energetic `backOut` settle with subtle counter-dip, and clean zero return.
 */
export function buildRecoilWeaponKickKeys(opts: RecoilWeaponKickOptions = {}): WeaponIkKey[] {
  const duration = Math.max(0.18, opts.duration ?? 0.42);
  const peakSec = Math.max(0.02, Math.min(duration * 0.4, opts.peakSec ?? 0.045));
  const recoverSec = Math.max(peakSec + 0.05, Math.min(duration * 0.85, opts.recoverSec ?? 0.2));
  const kickBack = Math.abs(opts.kickBackM ?? 0.055);
  const kickUp = opts.kickUpDeg ?? 2.6;
  const kickRight = opts.kickRightDeg ?? 0.4;
  const rise = opts.muzzleRiseDeg ?? 6.5;
  const yaw = opts.muzzleYawDeg ?? -0.6;
  const roll = opts.rollDeg ?? -2.8;
  const dip = Math.max(0, Math.min(0.3, opts.settleDipFrac ?? 0.1));
  const r3 = (n: number) => Math.round(n * 1000) / 1000;
  const r4 = (n: number) => Math.round(n * 10000) / 10000;

  return [
    { t: 0, pos: [0, 0, 0], aim: [0, 0], rollDeg: 0, ease: opts.kickEase ?? 'snapOut' },
    {
      t: r4(peakSec),
      pos: [r3(kickRight), r3(kickUp), r4(-kickBack)],
      aim: [r3(yaw), r3(rise)],
      rollDeg: r3(roll),
      ease: opts.settleEase ?? 'backOut',
    },
    {
      t: r4(recoverSec),
      pos: [r3(-kickRight * dip), r3(-kickUp * dip), r4(kickBack * dip * 0.5)],
      aim: [0, r3(-rise * dip)],
      rollDeg: r3(-roll * dip * 0.6),
      ease: 'out',
    },
    { t: r4(duration), pos: [0, 0, 0], aim: [0, 0], rollDeg: 0 },
  ];
}

// ---- Shared Ready Anchor Poses (`motion-pose/1`) -----------------------------------------------

export const FPS_STARTER_ANCHORS: Record<FpsStarterArchetype, { id: string; pose: MotionPoseSpec }> = {
  rifle: {
    id: 'fps_rifle_ready',
    pose: {
      schema: MOTION_POSE_SCHEMA,
      rig: 'parahuman-mpfb-123-v1',
      name: 'FPS_Rifle_Ready',
      stance: 'relaxed',
      values: {
        'spine.twist': -30,
        'head.turn': 30,
        'spine.bend': 6,
        'head.nod': -6,
        'L.shoulder.reach': 25,
        'R.hand.curl': 0.9,
        'R.hand.trigger': 0.22,
        'R.hand.thumb': 0.72,
        'L.hand.curl': 0.62,
        'L.hand.thumb': 0.46,
      },
      weaponIk: {
        R: {
          pos: [48, -38, 0.32],
          aim: [...FPS_LONGARM_READY_AIM],
          rollDeg: 0,
          elbowDrop: 0.55,
          lockOffHand: true,
        },
      },
    },
  },
  shotgun: {
    id: 'fps_shotgun_ready',
    pose: {
      schema: MOTION_POSE_SCHEMA,
      rig: 'parahuman-mpfb-123-v1',
      name: 'FPS_Shotgun_Ready',
      stance: 'relaxed',
      values: {
        'spine.twist': -32,
        'head.turn': 32,
        'spine.bend': 7,
        'head.nod': -7,
        'L.shoulder.reach': 25,
        'R.hand.curl': 0.92,
        'R.hand.trigger': 0.2,
        'R.hand.thumb': 0.75,
        'L.hand.curl': 0.60,
        'L.hand.thumb': 0.44,
      },
      weaponIk: {
        R: {
          pos: [48, -38, 0.32],
          aim: [...FPS_LONGARM_READY_AIM],
          rollDeg: 0,
          elbowDrop: 0.58,
          lockOffHand: true,
        },
      },
    },
  },
  pistol: {
    id: 'fps_pistol_ready',
    pose: {
      schema: MOTION_POSE_SCHEMA,
      rig: 'parahuman-mpfb-123-v1',
      name: 'FPS_Pistol_Ready',
      stance: 'relaxed',
      values: {
        'spine.bend': 4,
        'head.nod': -4,
        'R.hand.curl': 0.92,
        'R.hand.trigger': 0.2,
        'R.hand.thumb': 0.75,
        'L.hand.curl': 0.8,
        'L.hand.thumb': 0.65,
      },
      weaponIk: {
        R: {
          pos: [32, -30, 0.36],
          aim: [...FPS_PISTOL_READY_AIM],
          rollDeg: 0,
          elbowDrop: 0.55,
        },
      },
    },
  },
  melee: {
    id: 'fps_melee_ready',
    pose: {
      schema: MOTION_POSE_SCHEMA,
      rig: 'parahuman-mpfb-123-v1',
      name: 'FPS_Melee_Ready',
      stance: 'relaxed',
      values: {
        'spine.twist': -12,
        'head.turn': 12,
        'R.hand.curl': 0.96,
        'R.hand.thumb': 0.85,
        'L.hand.curl': 0.65,
        'L.hand.thumb': 0.45,
      },
      weaponIk: {
        R: {
          pos: [37, -29, 0.4],
          aim: [-6, 62],
          rollDeg: 0,
          leadWith: 'cuttingEdge',
          edgeDir: [-0.8, 0, 0.6],
          elbowDrop: 1,
        },
      },
    },
  },
};

export const FPS_STARTER_TEMPLATES: readonly FpsStarterTemplateMeta[] = [
  {
    id: 'fps_rifle_idle',
    name: 'FPS_Rifle_Idle',
    archetype: 'rifle',
    anchorId: 'fps_rifle_ready',
    duration: 2.4,
    loop: true,
    description: 'Rifle/carbine idle, pointing loosely ahead, low and right, with loop-exact figure-8 breathing sway.',
  },
  {
    id: 'fps_rifle_walk',
    name: 'FPS_Rifle_Walk',
    archetype: 'rifle',
    anchorId: 'fps_rifle_ready',
    duration: 0.9,
    loop: true,
    description: 'Two-step figure-8 locomotion weapon bob synced with subtle roll sway.',
  },
  {
    id: 'fps_rifle_fire',
    name: 'FPS_Rifle_Fire',
    archetype: 'rifle',
    anchorId: 'fps_rifle_ready',
    duration: 0.42,
    loop: false,
    description: 'Punchy snapOut recoil impulse, trigger squeeze, backOut settle, and synced camera kick.',
  },
  {
    id: 'fps_rifle_reload',
    name: 'FPS_Rifle_Reload',
    archetype: 'rifle',
    anchorId: 'fps_rifle_ready',
    duration: 1.85,
    loop: false,
    description: 'Cant-left tactical reload: mag drop, fresh mag insert, bolt slap, and spring return to the ready pose.',
  },
  {
    id: 'fps_rifle_equip',
    name: 'FPS_Rifle_Equip',
    archetype: 'rifle',
    anchorId: 'fps_rifle_ready',
    duration: 0.55,
    loop: false,
    description: 'Snappy low-carry raise into the ready pose with backOut settle.',
  },
  {
    id: 'fps_shotgun_idle',
    name: 'FPS_Shotgun_Idle',
    archetype: 'shotgun',
    anchorId: 'fps_shotgun_ready',
    duration: 2.6,
    loop: true,
    description: 'Heavy longarm ready idle with calm figure-8 breathing sway.',
  },
  {
    id: 'fps_shotgun_fire',
    name: 'FPS_Shotgun_Fire',
    archetype: 'shotgun',
    anchorId: 'fps_shotgun_ready',
    duration: 0.85,
    loop: false,
    description: 'Heavy shotgun blast kick, dramatic muzzle rise, pump-rack settle impulse, and synced camera punch.',
  },
  {
    id: 'fps_pistol_idle',
    name: 'FPS_Pistol_Idle',
    archetype: 'pistol',
    anchorId: 'fps_pistol_ready',
    duration: 2.2,
    loop: true,
    description: 'Compact pistol ready idle, pointing loosely ahead, with light breathing drift.',
  },
  {
    id: 'fps_pistol_fire',
    name: 'FPS_Pistol_Fire',
    archetype: 'pistol',
    anchorId: 'fps_pistol_ready',
    duration: 0.32,
    loop: false,
    description: 'Crisp pistol wrist flip recoil with rapid backOut sight re-acquisition.',
  },
  {
    id: 'fps_pistol_reload',
    name: 'FPS_Pistol_Reload',
    archetype: 'pistol',
    anchorId: 'fps_pistol_ready',
    duration: 1.45,
    loop: false,
    description: 'Side-cant pistol reload with mag eject, insert, slide rack, and snappy return to aim.',
  },
  {
    id: 'fps_melee_idle',
    name: 'FPS_Melee_Idle',
    archetype: 'melee',
    anchorId: 'fps_melee_ready',
    duration: 2.2,
    loop: true,
    description: 'Melee ready idle with calm loop-exact figure-8 breathing sway.',
  },
  {
    id: 'fps_melee_slash',
    name: 'FPS_Melee_Slash',
    archetype: 'melee',
    anchorId: 'fps_melee_ready',
    duration: 0.65,
    loop: false,
    description: 'Clear wind-up -> diagonal right-to-left cut that snaps across in two frames -> finish held big in view -> return.',
  },
  {
    id: 'fps_melee_slash_lr',
    name: 'FPS_Melee_Slash_LR',
    archetype: 'melee',
    anchorId: 'fps_melee_ready',
    duration: 0.65,
    loop: false,
    description: 'Backhand left-to-right upward-diagonal cut with edge-leading follow-through and clean return.',
  },
  {
    id: 'fps_melee_overhead',
    name: 'FPS_Melee_Overhead',
    archetype: 'melee',
    anchorId: 'fps_melee_ready',
    duration: 0.72,
    loop: false,
    description: 'High overhead cleave -> heavy downward chop -> held low finish -> steady return to ready.',
  },
  {
    id: 'fps_melee_guard',
    name: 'FPS_Melee_Guard',
    archetype: 'melee',
    anchorId: 'fps_melee_ready',
    duration: 2.0,
    loop: true,
    description: 'Raised cross-view defensive melee guard loop with subtle breathing poise.',
  },
  {
    id: 'fps_melee_guard_jolt',
    name: 'FPS_Melee_Guard_Jolt',
    archetype: 'melee',
    anchorId: 'fps_melee_ready',
    duration: 0.45,
    loop: false,
    description: 'Blocked hit impact jolt from melee guard: snappy inward recoil, camera kick, and spring settle back to guard.',
  },
  {
    id: 'fps_melee_open',
    name: 'FPS_Melee_Open',
    archetype: 'melee',
    anchorId: 'fps_melee_ready',
    duration: 0.58,
    loop: false,
    description: 'Brisk forward interact / door-open / shove reach with open-hand release and return to melee ready.',
  },
  {
    id: 'fps_throw',
    name: 'FPS_Throw',
    archetype: 'melee',
    anchorId: 'fps_melee_ready',
    duration: 0.72,
    loop: false,
    description: 'Overhand pull-back anticipation -> snapOut forward release -> relaxed settle.',
  },
];

export interface BuildFpsStarterTemplateOptions {
  /** When true, embeds the anchor values/weaponIk inline instead of referencing `./<anchor>.pose.json` (useful in browser editors). */
  inlineAnchor?: boolean;
  /** Primary weapon hand (`'R'` default). */
  side?: Side;
  /** Optional FPS sample rate (default `30`). */
  fps?: number;
}

function mirrorPosForSide(pos: [number, number, number], side: Side): [number, number, number] {
  return side === 'L' ? [-pos[0], pos[1], pos[2]] : pos;
}

function mirrorKeysForSide(keys: WeaponIkKey[], side: Side): WeaponIkKey[] {
  if (side === 'R') return keys;
  return keys.map((k) => ({
    ...k,
    pos: k.pos ? mirrorPosForSide(k.pos, side) : undefined,
    aim: Array.isArray(k.aim)
      ? k.aim.length === 3
        ? [-k.aim[0], k.aim[1], -k.aim[2]]
        : [-k.aim[0], k.aim[1]]
      : k.aim,
    rollDeg: k.rollDeg !== undefined ? -k.rollDeg : undefined,
    ...(k.edgeDir ? { edgeDir: [-k.edgeDir[0], k.edgeDir[1], k.edgeDir[2]] as [number, number, number] } : {}),
  }));
}

function resolveAnchorForSpec(
  archetype: FpsStarterArchetype,
  inlineAnchor: boolean,
  side: Side,
): MotionSpec['anchor'] {
  const entry = FPS_STARTER_ANCHORS[archetype];
  if (!inlineAnchor && side === 'R') {
    return `./${entry.id}.pose.json`;
  }
  const basePose = entry.pose;
  const rIk = basePose.weaponIk?.R;
  const weaponIk: NonNullable<MotionPoseSpec['weaponIk']> = {};
  if (rIk) {
    weaponIk[side] = {
      ...rIk,
      pos: rIk.pos ? mirrorPosForSide(rIk.pos, side) : undefined,
      ...(side === 'L' && Array.isArray(rIk.aim) ? { aim: [-rIk.aim[0], rIk.aim[1]] as [number, number] } : {}),
      ...(side === 'L' && Array.isArray(rIk.edgeDir)
        ? { edgeDir: [-rIk.edgeDir[0], rIk.edgeDir[1], rIk.edgeDir[2]] as [number, number, number] }
        : {}),
      rollDeg: rIk.rollDeg !== undefined ? (side === 'L' ? -rIk.rollDeg : rIk.rollDeg) : undefined,
    };
  }
  const values: Record<string, number> = {};
  for (const [k, v] of Object.entries(basePose.values ?? {})) {
    if (side === 'L') {
      if (k === 'spine.twist' || k === 'head.turn' || k === 'spine.lean' || k === 'head.tilt') {
        values[k] = -v;
      } else if (k.startsWith('R.')) {
        values[`L.${k.slice(2)}`] = v;
      } else if (k.startsWith('L.')) {
        values[`R.${k.slice(2)}`] = v;
      } else {
        values[k] = v;
      }
    } else {
      values[k] = v;
    }
  }
  return {
    values,
    weaponIk,
  };
}

/**
 * Builds a complete, ready-to-validate/bake `motion-spec/1` document for any built-in FPS starter template.
 */
export function buildFpsStarterTemplate(
  id: FpsStarterTemplateId,
  options: BuildFpsStarterTemplateOptions = {},
): MotionSpec {
  const side: Side = options.side ?? 'R';
  const fps = options.fps ?? 30;
  const inline = options.inlineAnchor === true;
  const meta = FPS_STARTER_TEMPLATES.find((m) => m.id === id);
  if (!meta) {
    throw new Error(`Unknown FPS starter template "${id}"`);
  }
  const anchor = resolveAnchorForSpec(meta.archetype, inline, side);
  const trig = `${side}.hand.trigger`;
  const offSide: Side = side === 'R' ? 'L' : 'R';

  const readyIk = FPS_STARTER_ANCHORS.melee.pose.weaponIk!.R!;
  const meleeReady = {
    pos: readyIk.pos as [number, number, number],
    aim: readyIk.aim as [number, number],
  };

  switch (id) {
    case 'fps_rifle_idle':
      return {
        schema: MOTION_SPEC_SCHEMA,
        rig: 'parahuman-mpfb-123-v1',
        id: meta.id,
        name: meta.name,
        description: meta.description,
        fps,
        duration: meta.duration,
        loop: true,
        stance: 'relaxed',
        anchor,
        marks: { start: 0, end: meta.duration },
        layers: [
          {
            weaponIk: side,
            mode: 'add',
            label: 'Breath Sway (Figure-8)',
            keys: mirrorKeysForSide(
              buildFigure8WeaponSwayKeys({
                duration: meta.duration,
                cycles: 1,
                ampRightDeg: 0.45,
                ampUpDeg: 0.4,
                ampReachM: 0.004,
                ampRollDeg: 0.55,
                ampAimDeg: [0.22, 0.18],
                samples: 12,
              }),
              side,
            ),
          },
        ],
      };

    case 'fps_rifle_walk':
      return {
        schema: MOTION_SPEC_SCHEMA,
        rig: 'parahuman-mpfb-123-v1',
        id: meta.id,
        name: meta.name,
        description: meta.description,
        fps,
        duration: meta.duration,
        loop: true,
        stance: 'relaxed',
        anchor,
        marks: { start: 0, end: meta.duration },
        events: [
          { time: 0.225, name: 'StepLeft' },
          { time: 0.675, name: 'StepRight' },
        ],
        layers: [
          {
            weaponIk: side,
            mode: 'add',
            label: 'Walk Bob (Figure-8)',
            keys: mirrorKeysForSide(
              buildFigure8WeaponSwayKeys({
                duration: meta.duration,
                cycles: 1,
                ampRightDeg: 1.5,
                ampUpDeg: 1.35,
                ampReachM: 0.01,
                ampRollDeg: 1.8,
                ampAimDeg: [0.65, 0.55],
                samples: 12,
              }),
              side,
            ),
          },
        ],
      };

    case 'fps_rifle_fire':
      return {
        schema: MOTION_SPEC_SCHEMA,
        rig: 'parahuman-mpfb-123-v1',
        id: meta.id,
        name: meta.name,
        description: meta.description,
        fps,
        duration: meta.duration,
        loop: false,
        stance: 'relaxed',
        anchor,
        marks: { start: 0, strike: 0.045, recover: 0.2, end: meta.duration },
        events: [
          { time: 0.045, name: 'Fire' },
          { time: 0.06, name: 'BrassEject' },
          { time: 0.2, name: 'Reset' },
        ],
        cameraImpulses: [{ time: 0.045, pitchDeg: 1.8, yawDeg: -0.25, rollDeg: -0.6, fovKickDeg: 0.9, decaySec: 0.16 }],
        layers: [
          {
            weaponIk: side,
            mode: 'add',
            label: 'Rifle Recoil Kick',
            keys: mirrorKeysForSide(
              buildRecoilWeaponKickKeys({
                duration: meta.duration,
                peakSec: 0.045,
                recoverSec: 0.2,
                kickBackM: 0.055,
                kickUpDeg: 2.6,
                kickRightDeg: 0.4,
                muzzleRiseDeg: 6.0,
                muzzleYawDeg: -0.5,
                rollDeg: -2.6,
              }),
              side,
            ),
          },
          {
            track: trig,
            mode: 'set',
            ease: 'snapOut',
            label: 'Trigger Pull',
            keys: [
              [0, 0.22],
              [0.04, 0.95],
              [0.14, 0.22],
              [meta.duration, 0.22],
            ],
          },
        ],
      };

    case 'fps_rifle_reload':
      return {
        schema: MOTION_SPEC_SCHEMA,
        rig: 'parahuman-mpfb-123-v1',
        id: meta.id,
        name: meta.name,
        description: meta.description,
        fps,
        duration: meta.duration,
        loop: false,
        stance: 'relaxed',
        anchor,
        marks: { start: 0, strike: 1.05, recover: 1.5, end: meta.duration },
        events: [
          { time: 0.42, name: 'MagOut' },
          { time: 1.05, name: 'MagIn' },
          { time: 1.38, name: 'BoltSlap' },
          { time: 1.75, name: 'ReloadComplete' },
        ],
        cameraImpulses: [
          { time: 1.05, pitchDeg: 0.8, rollDeg: -1.1, decaySec: 0.12 },
          { time: 1.38, pitchDeg: -0.6, rollDeg: 0.9, decaySec: 0.14 },
        ],
        layers: [
          {
            weaponIk: side,
            mode: 'add',
            label: 'Reload Cant & Seat',
            keys: mirrorKeysForSide(
              [
                { t: 0.0, pos: [0, 0, 0], aim: [0, 0], rollDeg: 0, lockOffHand: true, ease: 'inOut' },
                { t: 0.26, pos: [-2.0, -1.5, 0.02], aim: [-8, 12], rollDeg: -26, lockOffHand: false, ease: 'out' },
                { t: 0.44, pos: [-2.2, -3.0, 0.03], aim: [-10, 10], rollDeg: -30, lockOffHand: false, ease: 'inOut' },
                { t: 0.96, pos: [-1.8, -1.8, 0.02], aim: [-9, 13], rollDeg: -25, lockOffHand: false, ease: 'snapOut' },
                { t: 1.08, pos: [-1.5, -0.8, 0.01], aim: [-8, 16], rollDeg: -22, lockOffHand: true, ease: 'backOut' },
                { t: 1.38, pos: [-1.0, -1.5, 0.0], aim: [-4, 6], rollDeg: -12, lockOffHand: true, ease: 'spring' },
                { t: 1.85, pos: [0, 0, 0], aim: [0, 0], rollDeg: 0, lockOffHand: true },
              ],
              side,
            ),
          },
          {
            track: `${offSide}.arm.raise`,
            mode: 'set',
            label: 'Off-Hand Mag Swap Dip',
            keys: [
              [0.0, 48, 'inOut'],
              [0.32, 34, 'out'],
              [0.68, 14, 'inOut'],
              [1.04, 48, 'snapOut'],
              [1.85, 48],
            ],
          },
        ],
      };

    case 'fps_rifle_equip':
      return {
        schema: MOTION_SPEC_SCHEMA,
        rig: 'parahuman-mpfb-123-v1',
        id: meta.id,
        name: meta.name,
        description: meta.description,
        fps,
        duration: meta.duration,
        loop: false,
        stance: 'relaxed',
        anchor,
        marks: { start: 0, strike: 0.36, recover: 0.48, end: meta.duration },
        events: [{ time: 0.36, name: 'EquipReady' }],
        layers: [
          {
            weaponIk: side,
            mode: 'add',
            label: 'Equip Raise',
            keys: mirrorKeysForSide(
              [
                { t: 0.0, pos: [6, -24, -0.10], aim: [10, -28], rollDeg: 18, ease: 'snapOut' },
                { t: 0.34, pos: [-0.8, 1.4, 0.01], aim: [-0.5, 1.8], rollDeg: -2, ease: 'backOut' },
                { t: meta.duration, pos: [0, 0, 0], aim: [0, 0], rollDeg: 0 },
              ],
              side,
            ),
          },
        ],
      };

    case 'fps_shotgun_idle':
      return {
        schema: MOTION_SPEC_SCHEMA,
        rig: 'parahuman-mpfb-123-v1',
        id: meta.id,
        name: meta.name,
        description: meta.description,
        fps,
        duration: meta.duration,
        loop: true,
        stance: 'relaxed',
        anchor,
        marks: { start: 0, end: meta.duration },
        layers: [
          {
            weaponIk: side,
            mode: 'add',
            label: 'Heavy Breath Sway',
            keys: mirrorKeysForSide(
              buildFigure8WeaponSwayKeys({
                duration: meta.duration,
                cycles: 1,
                ampRightDeg: 0.4,
                ampUpDeg: 0.45,
                ampReachM: 0.004,
                ampRollDeg: 0.5,
                ampAimDeg: [0.2, 0.2],
                samples: 12,
              }),
              side,
            ),
          },
        ],
      };

    case 'fps_shotgun_fire':
      return {
        schema: MOTION_SPEC_SCHEMA,
        rig: 'parahuman-mpfb-123-v1',
        id: meta.id,
        name: meta.name,
        description: meta.description,
        fps,
        duration: meta.duration,
        loop: false,
        stance: 'relaxed',
        anchor,
        marks: { start: 0, strike: 0.055, recover: 0.58, end: meta.duration },
        events: [
          { time: 0.055, name: 'Fire' },
          { time: 0.38, name: 'PumpBack' },
          { time: 0.54, name: 'PumpForward' },
          { time: 0.72, name: 'Reset' },
        ],
        cameraImpulses: [
          { time: 0.055, pitchDeg: 3.8, yawDeg: -0.5, rollDeg: -1.4, fovKickDeg: 1.8, decaySec: 0.22 },
          { time: 0.54, pitchDeg: -0.7, rollDeg: 0.8, decaySec: 0.14 },
        ],
        layers: [
          {
            weaponIk: side,
            mode: 'add',
            offHandPart: 'pump',
            label: 'Shotgun Blast & Pump Cycle',
            keys: mirrorKeysForSide(
              [
                { t: 0.0, pos: [0, 0, 0], aim: [0, 0], rollDeg: 0, partPhases: { pump: 0 }, ease: 'snapOut' },
                { t: 0.055, pos: [0.8, 4.2, -0.085], aim: [-1.0, 11.5], rollDeg: -5.0, partPhases: { pump: 0 }, ease: 'backOut' },
                { t: 0.26, pos: [0.2, 1.2, -0.02], aim: [0, 3.0], rollDeg: -3.5, partPhases: { pump: 0 }, ease: 'inOut' },
                { t: 0.38, pos: [-1.0, -0.6, -0.04], aim: [-2.0, 6.5], rollDeg: -10.0, partPhases: { pump: 1.0 }, ease: 'snapOut' },
                { t: 0.54, pos: [0.4, 0.8, 0.015], aim: [0.5, -1.2], rollDeg: 2.0, partPhases: { pump: 0 }, ease: 'backOut' },
                { t: meta.duration, pos: [0, 0, 0], aim: [0, 0], rollDeg: 0, partPhases: { pump: 0 } },
              ],
              side,
            ),
          },
          {
            track: trig,
            mode: 'set',
            ease: 'snapOut',
            label: 'Trigger Pull',
            keys: [
              [0, 0.2],
              [0.045, 0.98],
              [0.18, 0.2],
              [meta.duration, 0.2],
            ],
          },
        ],
      };

    case 'fps_pistol_idle':
      return {
        schema: MOTION_SPEC_SCHEMA,
        rig: 'parahuman-mpfb-123-v1',
        id: meta.id,
        name: meta.name,
        description: meta.description,
        fps,
        duration: meta.duration,
        loop: true,
        stance: 'relaxed',
        anchor,
        marks: { start: 0, end: meta.duration },
        layers: [
          {
            weaponIk: side,
            mode: 'add',
            label: 'Pistol Breath Sway',
            keys: mirrorKeysForSide(
              buildFigure8WeaponSwayKeys({
                duration: meta.duration,
                cycles: 1,
                ampRightDeg: 0.5,
                ampUpDeg: 0.45,
                ampReachM: 0.004,
                ampRollDeg: 0.7,
                ampAimDeg: [0.25, 0.22],
                samples: 12,
              }),
              side,
            ),
          },
        ],
      };

    case 'fps_pistol_fire':
      return {
        schema: MOTION_SPEC_SCHEMA,
        rig: 'parahuman-mpfb-123-v1',
        id: meta.id,
        name: meta.name,
        description: meta.description,
        fps,
        duration: meta.duration,
        loop: false,
        stance: 'relaxed',
        anchor,
        marks: { start: 0, strike: 0.038, recover: 0.16, end: meta.duration },
        events: [
          { time: 0.038, name: 'Fire' },
          { time: 0.05, name: 'BrassEject' },
        ],
        cameraImpulses: [{ time: 0.038, pitchDeg: 1.4, yawDeg: -0.2, rollDeg: -0.5, fovKickDeg: 0.6, decaySec: 0.12 }],
        layers: [
          {
            weaponIk: side,
            mode: 'add',
            label: 'Pistol Flip Recoil',
            keys: mirrorKeysForSide(
              buildRecoilWeaponKickKeys({
                duration: meta.duration,
                peakSec: 0.038,
                recoverSec: 0.16,
                kickBackM: 0.042,
                kickUpDeg: 2.8,
                kickRightDeg: 0.3,
                muzzleRiseDeg: 9.5,
                muzzleYawDeg: -0.4,
                rollDeg: -2.2,
              }),
              side,
            ),
          },
          {
            track: trig,
            mode: 'set',
            ease: 'snapOut',
            label: 'Trigger Squeeze',
            keys: [
              [0, 0.2],
              [0.035, 0.96],
              [0.12, 0.2],
              [meta.duration, 0.2],
            ],
          },
        ],
      };

    case 'fps_pistol_reload':
      return {
        schema: MOTION_SPEC_SCHEMA,
        rig: 'parahuman-mpfb-123-v1',
        id: meta.id,
        name: meta.name,
        description: meta.description,
        fps,
        duration: meta.duration,
        loop: false,
        stance: 'relaxed',
        anchor,
        marks: { start: 0, strike: 0.85, recover: 1.18, end: meta.duration },
        events: [
          { time: 0.32, name: 'MagOut' },
          { time: 0.85, name: 'MagIn' },
          { time: 1.12, name: 'SlideRelease' },
        ],
        cameraImpulses: [{ time: 0.85, pitchDeg: 0.7, rollDeg: -0.9, decaySec: 0.12 }],
        layers: [
          {
            weaponIk: side,
            mode: 'add',
            label: 'Pistol Mag Swap',
            keys: mirrorKeysForSide(
              [
                { t: 0.0, pos: [0, 0, 0], aim: [0, 0], rollDeg: 0, ease: 'inOut' },
                { t: 0.24, pos: [-3.5, -2.5, -0.05], aim: [-10, 14], rollDeg: -28, ease: 'out' },
                { t: 0.36, pos: [-4.0, -5.0, -0.06], aim: [-12, 10], rollDeg: -32, ease: 'inOut' },
                { t: 0.82, pos: [-3.0, -2.0, -0.05], aim: [-10, 14], rollDeg: -26, ease: 'snapOut' },
                { t: 0.92, pos: [-2.4, 0.2, -0.04], aim: [-8, 18], rollDeg: -22, ease: 'backOut' },
                { t: 1.14, pos: [-1.0, -1.2, -0.02], aim: [-3, 5], rollDeg: -8, ease: 'spring' },
                { t: meta.duration, pos: [0, 0, 0], aim: [0, 0], rollDeg: 0 },
              ],
              side,
            ),
          },
        ],
      };

    case 'fps_melee_idle':
      return {
        schema: MOTION_SPEC_SCHEMA,
        rig: 'parahuman-mpfb-123-v1',
        id: meta.id,
        name: meta.name,
        description: meta.description,
        fps,
        duration: meta.duration,
        loop: true,
        stance: 'relaxed',
        anchor,
        marks: { start: 0, end: meta.duration },
        layers: [
          {
            weaponIk: side,
            mode: 'add',
            label: 'Melee Ready Breathing Sway',
            keys: mirrorKeysForSide(
              buildFigure8WeaponSwayKeys({
                duration: meta.duration,
                cycles: 1,
                ampRightDeg: 0.55,
                ampUpDeg: 0.5,
                ampReachM: 0.004,
                ampRollDeg: 0.65,
                ampAimDeg: [0.3, 0.25],
              }),
              side,
            ),
          },
        ],
      };

    case 'fps_melee_slash': {
      const strike = swingStrikeTime(meta.duration);
      return {
        schema: MOTION_SPEC_SCHEMA,
        rig: 'parahuman-mpfb-123-v1',
        id: meta.id,
        name: meta.name,
        description: meta.description,
        fps: Math.max(60, fps),
        duration: meta.duration,
        loop: false,
        stance: 'relaxed',
        anchor,
        marks: { start: 0, strike, recover: meta.duration * 0.64, end: meta.duration },
        events: [
          { time: strike / 2, name: 'SwingStart' },
          { time: strike, name: 'Hit' },
          { time: meta.duration * 0.64, name: 'Recover' },
        ],
        cameraImpulses: [{ time: strike, pitchDeg: -1.4, yawDeg: -2.2, rollDeg: 2.5, fovKickDeg: 1.5, decaySec: 0.18 }],
        layers: [
          {
            weaponIk: side,
            curve: 'eased',
            label: 'Cock, Snap, Hold',
            keys: mirrorKeysForSide(
              buildEdgeLeadingSwingKeys({
                pattern: 'diagonal-rl',
                duration: meta.duration,
                readyPos: meleeReady.pos,
                readyAim: meleeReady.aim,
              }),
              side,
            ),
          },
        ],
      };
    }

    case 'fps_melee_slash_lr': {
      const strike = swingStrikeTime(meta.duration);
      return {
        schema: MOTION_SPEC_SCHEMA,
        rig: 'parahuman-mpfb-123-v1',
        id: meta.id,
        name: meta.name,
        description: meta.description,
        fps: Math.max(60, fps),
        duration: meta.duration,
        loop: false,
        stance: 'relaxed',
        anchor,
        marks: { start: 0, strike, recover: meta.duration * 0.64, end: meta.duration },
        events: [
          { time: strike / 2, name: 'SwingStart' },
          { time: strike, name: 'Hit' },
          { time: meta.duration * 0.64, name: 'Recover' },
        ],
        cameraImpulses: [{ time: strike, pitchDeg: -1.1, yawDeg: 2.2, rollDeg: -2.4, fovKickDeg: 1.4, decaySec: 0.18 }],
        layers: [
          {
            weaponIk: side,
            curve: 'eased',
            label: 'Backhand Cut LR',
            keys: mirrorKeysForSide(
              buildEdgeLeadingSwingKeys({
                pattern: 'slash-lr',
                duration: meta.duration,
                readyPos: meleeReady.pos,
                readyAim: meleeReady.aim,
              }),
              side,
            ),
          },
        ],
      };
    }

    case 'fps_melee_overhead': {
      const strike = swingStrikeTime(meta.duration);
      return {
        schema: MOTION_SPEC_SCHEMA,
        rig: 'parahuman-mpfb-123-v1',
        id: meta.id,
        name: meta.name,
        description: meta.description,
        fps: Math.max(60, fps),
        duration: meta.duration,
        loop: false,
        stance: 'relaxed',
        anchor,
        marks: { start: 0, strike, recover: meta.duration * 0.64, end: meta.duration },
        events: [
          { time: strike / 2, name: 'SwingStart' },
          { time: strike, name: 'Hit' },
          { time: meta.duration * 0.64, name: 'Recover' },
        ],
        cameraImpulses: [{ time: strike, pitchDeg: -2.2, yawDeg: -0.4, rollDeg: 1.2, fovKickDeg: 1.8, decaySec: 0.2 }],
        layers: [
          {
            weaponIk: side,
            curve: 'eased',
            label: 'Overhead Cleave',
            keys: mirrorKeysForSide(
              buildEdgeLeadingSwingKeys({
                pattern: 'overhead',
                duration: meta.duration,
                readyPos: meleeReady.pos,
                readyAim: meleeReady.aim,
              }),
              side,
            ),
          },
        ],
      };
    }

    case 'fps_melee_guard': {
      const guardEdge: [number, number, number] = [-0.25, 0.4, 0.88];
      return {
        schema: MOTION_SPEC_SCHEMA,
        rig: 'parahuman-mpfb-123-v1',
        id: meta.id,
        name: meta.name,
        description: meta.description,
        fps,
        duration: meta.duration,
        loop: true,
        stance: 'relaxed',
        anchor,
        marks: { start: 0, end: meta.duration },
        layers: [
          {
            weaponIk: side,
            curve: 'eased',
            label: 'Melee Defensive Guard Loop',
            keys: mirrorKeysForSide(
              [
                { t: 0.0, pos: [14, -18, 0.35], aim: [-44, 34], leadWith: 'cuttingEdge', edgeDir: guardEdge, elbowDrop: 0.75, ease: 'inOut' },
                { t: 0.5, pos: [14.5, -17.3, 0.354], aim: [-43.5, 34.5], leadWith: 'cuttingEdge', edgeDir: guardEdge, elbowDrop: 0.75, ease: 'inOut' },
                { t: 1.0, pos: [14, -18, 0.35], aim: [-44, 34], leadWith: 'cuttingEdge', edgeDir: guardEdge, elbowDrop: 0.75, ease: 'inOut' },
                { t: 1.5, pos: [13.5, -18.6, 0.347], aim: [-44.5, 33.5], leadWith: 'cuttingEdge', edgeDir: guardEdge, elbowDrop: 0.75, ease: 'inOut' },
                { t: meta.duration, pos: [14, -18, 0.35], aim: [-44, 34], leadWith: 'cuttingEdge', edgeDir: guardEdge, elbowDrop: 0.75 },
              ],
              side,
            ),
          },
        ],
      };
    }

    case 'fps_melee_guard_jolt': {
      const guardEdge: [number, number, number] = [-0.25, 0.4, 0.88];
      return {
        schema: MOTION_SPEC_SCHEMA,
        rig: 'parahuman-mpfb-123-v1',
        id: meta.id,
        name: meta.name,
        description: meta.description,
        fps: Math.max(60, fps),
        duration: meta.duration,
        loop: false,
        stance: 'relaxed',
        anchor,
        marks: { start: 0, strike: 0.06, recover: 0.24, end: meta.duration },
        events: [
          { time: 0.04, name: 'GuardImpact' },
          { time: 0.24, name: 'Recover' },
        ],
        cameraImpulses: [{ time: 0.04, pitchDeg: 1.6, yawDeg: -1.1, rollDeg: -2.2, fovKickDeg: -1.2, decaySec: 0.14 }],
        layers: [
          {
            weaponIk: side,
            curve: 'eased',
            label: 'Guard Block Impact Jolt',
            keys: mirrorKeysForSide(
              [
                { t: 0.0, pos: [14, -18, 0.35], aim: [-44, 34], leadWith: 'cuttingEdge', edgeDir: guardEdge, elbowDrop: 0.75, ease: 'snapOut' },
                { t: 0.06, pos: [18, -21, 0.29], aim: [-54, 42], rollDeg: -10, leadWith: 'cuttingEdge', edgeDir: guardEdge, elbowDrop: 0.75, ease: 'backOut' },
                { t: 0.22, pos: [13.2, -17.4, 0.36], aim: [-42, 32], rollDeg: 2, leadWith: 'cuttingEdge', edgeDir: guardEdge, elbowDrop: 0.75, ease: 'out' },
                { t: meta.duration, pos: [14, -18, 0.35], aim: [-44, 34], rollDeg: 0, leadWith: 'cuttingEdge', edgeDir: guardEdge, elbowDrop: 0.75 },
              ],
              side,
            ),
          },
        ],
      };
    }

    case 'fps_melee_open': {
      return {
        schema: MOTION_SPEC_SCHEMA,
        rig: 'parahuman-mpfb-123-v1',
        id: meta.id,
        name: meta.name,
        description: meta.description,
        fps: Math.max(60, fps),
        duration: meta.duration,
        loop: false,
        stance: 'relaxed',
        anchor,
        marks: { start: 0, strike: 0.24, recover: 0.42, end: meta.duration },
        events: [
          { time: 0.24, name: 'Interact' },
          { time: 0.42, name: 'Recover' },
        ],
        cameraImpulses: [{ time: 0.24, pitchDeg: -0.6, yawDeg: -0.4, decaySec: 0.12 }],
        layers: [
          {
            weaponIk: side,
            curve: 'flow',
            label: 'Forward Open / Interact Reach',
            keys: mirrorKeysForSide(
              [
                { t: 0.0, ...meleeReady, rollDeg: 0 },
                { t: 0.14, pos: [28, -22, 0.38], aim: [-6, 40], rollDeg: -6 },
                { t: 0.24, pos: [18, -18, 0.5], aim: [-4, 24], rollDeg: -12, speed: 1.3 },
                { t: 0.36, pos: [22, -22, 0.46], aim: [-5, 34], rollDeg: -8 },
                { t: meta.duration, ...meleeReady, rollDeg: 0 },
              ],
              side,
            ),
          },
          {
            track: `${side}.hand.curl`,
            mode: 'set',
            ease: 'inOut',
            label: 'Open Hand Reach',
            keys: [
              [0.0, 0.96],
              [0.14, 0.45],
              [0.24, 0.14],
              [0.4, 0.55],
              [meta.duration, 0.96],
            ],
          },
        ],
      };
    }

    case 'fps_throw':
      return {
        schema: MOTION_SPEC_SCHEMA,
        rig: 'parahuman-mpfb-123-v1',
        id: meta.id,
        name: meta.name,
        description: meta.description,
        fps: Math.max(60, fps),
        duration: meta.duration,
        loop: false,
        stance: 'relaxed',
        anchor,
        marks: { start: 0, strike: 0.3, recover: 0.5, end: meta.duration },
        events: [
          { time: 0.18, name: 'WindupPeak' },
          { time: 0.3, name: 'Release' },
        ],
        cameraImpulses: [{ time: 0.3, pitchDeg: -1.0, yawDeg: -0.6, fovKickDeg: 1.0, decaySec: 0.16 }],
        layers: [
          {
            weaponIk: side,
            curve: 'flow',
            label: 'Overhand Throw',
            keys: mirrorKeysForSide(
              [
                { t: 0.0, ...meleeReady, rollDeg: 0 },
                { t: 0.2, pos: [36, 0, 0.3], aim: [22, 70], rollDeg: 22 },
                { t: 0.3, pos: [18, -12, 0.55], aim: [0, 14], rollDeg: -24, speed: 1.6 },
                { t: 0.44, pos: [14, -34, 0.48], aim: [-4, -2], rollDeg: -30 },
                { t: meta.duration, ...meleeReady, rollDeg: 0 },
              ],
              side,
            ),
          },
          {
            track: `${side}.hand.curl`,
            mode: 'set',
            ease: 'snapOut',
            label: 'Release Open Hand',
            keys: [
              [0.0, 0.96],
              [0.27, 0.96],
              [0.31, 0.08],
              [0.52, 0.6],
              [meta.duration, 0.96],
            ],
          },
        ],
      };
  }
}

/**
 * Builds the full set of `.pose.json` anchor files and `.motion.json` specs for an archetype
 * (`'rifle' | 'shotgun' | 'pistol' | 'melee' | 'all'`), ready to write into a project directory.
 */
export function buildFpsStarterPack(
  archetype: FpsStarterArchetype | 'all' = 'all',
  options: BuildFpsStarterTemplateOptions = {},
): {
  anchors: Array<{ filename: string; id: string; pose: MotionPoseSpec }>;
  specs: Array<{ filename: string; id: FpsStarterTemplateId; spec: MotionSpec }>;
} {
  const archetypes: FpsStarterArchetype[] =
    archetype === 'all' ? ['rifle', 'shotgun', 'pistol', 'melee'] : [archetype];
  const anchors = archetypes.map((a) => {
    const entry = FPS_STARTER_ANCHORS[a];
    return {
      filename: `${entry.id}.pose.json`,
      id: entry.id,
      pose: structuredClone(entry.pose),
    };
  });
  const specs = FPS_STARTER_TEMPLATES.filter((m) => archetypes.includes(m.archetype)).map((m) => ({
    filename: `${m.id}.motion.json`,
    id: m.id,
    spec: buildFpsStarterTemplate(m.id, options),
  }));
  return { anchors, specs };
}
