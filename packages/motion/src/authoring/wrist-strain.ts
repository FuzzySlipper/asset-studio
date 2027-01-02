/**
 * How hard a wrist works, and for how long.
 *
 * A wrist bends easily toward the palm, less easily toward the back of the hand, and hardly at all sideways. People turn
 * the whole forearm to keep out of the last two. An animation may pass through a strained wrist, but a hand that stays
 * in one looks wrong even when the grip is perfect. Nothing here stops a pose: it says which ones to change, and which
 * way the forearm would have to run instead.
 */
import { AnimationMixer, Matrix4, PerspectiveCamera, Quaternion, Vector3, type AnimationClip, type Bone, type Object3D, type Skeleton } from 'three';

const DEG = 180 / Math.PI;

/** A hand's bend against its forearm, in degrees. Zero is straight on. */
export interface WristBend {
  /** Toward the palm; negative toward the back of the hand. */
  flexion: number;
  /** Toward the little finger; negative toward the thumb. */
  ulnar: number;
}

/** `easy` can be held. `tense` can be held for a moment. `painful` may only be passed through. */
export type WristLevel = 'easy' | 'tense' | 'painful';

/** Where each way of bending starts to be tense and to be painful, in degrees. In between two ways they add up. */
export const WRIST_COMFORT = {
  tense: { palm: 45, back: 30, thumb: 12, little: 20 },
  painful: { palm: 70, back: 50, thumb: 22, little: 32 },
} as const;

/** Seconds a wrist may stay without it being a pose: in anything past easy, and in what is painful. */
export const WRIST_PASSING_SEC = { tense: 0.5, painful: 0.25 } as const;
/** How far inside the easy range a suggested forearm goes. */
const EASED_TO = 0.85;

const share = (b: WristBend, limit: { palm: number; back: number; thumb: number; little: number }) =>
  Math.hypot(b.flexion / (b.flexion >= 0 ? limit.palm : limit.back), b.ulnar / (b.ulnar >= 0 ? limit.little : limit.thumb));

/** 0 is straight, up to 1 easy, up to 2 tense, painful beyond that. */
export function wristStrain(bend: WristBend): number {
  const tense = share(bend, WRIST_COMFORT.tense);
  if (tense <= 1) return tense;
  return 1 + (tense - 1) / (tense / share(bend, WRIST_COMFORT.painful) - 1);
}

export function wristLevel(strain: number): WristLevel {
  return strain <= 1 ? 'easy' : strain <= 2 ? 'tense' : 'painful';
}

/** "52° back, 24° to the thumb" */
export function describeWristBend({ flexion, ulnar }: WristBend): string {
  const parts = [
    ...(Math.abs(flexion) >= 5 ? [`${Math.abs(flexion).toFixed(0)}° ${flexion > 0 ? 'to the palm' : 'back'}`] : []),
    ...(Math.abs(ulnar) >= 5 ? [`${Math.abs(ulnar).toFixed(0)}° to the ${ulnar > 0 ? 'little finger' : 'thumb'}`] : []),
  ];
  return parts.join(', ') || 'straight';
}

/** A hand's own axes, from its joints in any one space: x across the palm to the viewer's right, y to the fingers, z out of its back. */
export function handFrame(side: 'l' | 'r', at: (joint: 'hand' | 'index_01' | 'middle_01' | 'pinky_01') => Vector3): Quaternion {
  const y = at('middle_01').clone().sub(at('hand')).normalize();
  const x = side === 'l' ? at('index_01').clone().sub(at('pinky_01')) : at('pinky_01').clone().sub(at('index_01'));
  x.addScaledVector(y, -x.dot(y)).normalize();
  return new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(x, y, new Vector3().crossVectors(x, y)));
}

/** The bend of a hand, given its `handFrame` and the way its forearm runs, elbow to wrist. */
export function wristBendOf(side: 'l' | 'r', frame: Quaternion, forearm: Vector3): WristBend {
  const v = forearm.clone().normalize().applyQuaternion(frame.clone().invert());
  const out = side === 'l' ? -1 : 1;
  return { flexion: Math.atan2(v.z, v.y) * DEG, ulnar: -Math.asin(Math.min(1, Math.max(-1, v.x * out))) * DEG };
}

/** The way a forearm runs, elbow to wrist, for a hand to be bent like that. */
export function forearmForBend(side: 'l' | 'r', frame: Quaternion, { flexion, ulnar }: WristBend): Vector3 {
  const [f, u, out] = [flexion / DEG, ulnar / DEG, side === 'l' ? -1 : 1];
  return new Vector3(-Math.sin(u) * out, Math.cos(u) * Math.cos(f), Math.cos(u) * Math.sin(f)).applyQuaternion(frame);
}

/** Where an elbow hangs from a hand held out in front: outside it, below it and behind it. Right, up and ahead, for the right arm. */
const ELBOW_HANGS = new Vector3(0.45, -0.6, -0.66).normalize();
/** How far from there an elbow goes before it sticks up into the air. */
const ELBOW_ROAMS = 45 / DEG;
/** An elbow closer than this to the line of sight fills the view with sleeve. In metres, as is how far it stays below the eye. */
const ELBOW_CLEARS = 0.24;
const ELBOW_BELOW_EYE = 0.06;
/** A player's right shoulder from the eye, as right, up and ahead, and how far an elbow gets from it. */
const SHOULDER = new Vector3(0.19, -0.22, 0);
const UPPER_ARM = 0.38;

/** The player's view, in the space the hands are in. */
export interface ElbowView {
  eye: Vector3;
  right: Vector3;
  up: Vector3;
  forward: Vector3;
}

/** Every way from hand to elbow worth trying, as seen from the eye: a spiral over the whole of the cone an elbow roams. */
const ELBOW_WAYS = (() => {
  const a = new Vector3().crossVectors(ELBOW_HANGS, new Vector3(0, 1, 0)).normalize();
  const b = new Vector3().crossVectors(ELBOW_HANGS, a);
  const count = 420;
  return Array.from({ length: count }, (_, i) => {
    const tilt = Math.acos(1 - ((i + 0.5) / count) * (1 - Math.cos(ELBOW_ROAMS)));
    const turn = i * Math.PI * (3 - Math.sqrt(5));
    return ELBOW_HANGS.clone().multiplyScalar(Math.cos(tilt)).addScaledVector(a, Math.sin(tilt) * Math.cos(turn)).addScaledVector(b, Math.sin(tilt) * Math.sin(turn));
  });
})();

/** A hand as a `WristProbe` reads it. */
export interface WristPose {
  bend: WristBend;
  at: Vector3;
  frame: Quaternion;
  /** How long the forearm is. */
  forearm: number;
}

/**
 * Where a player would put the elbow to ease a wrist: as near to where it is as leaves the wrist easy, or where the wrist is
 * easiest when nothing does. Never up in the air or in front of the eye. `way` runs from hand to elbow, seen as right, up
 * and ahead. `strain` is what is left on the wrist then.
 */
export function easedForearm(side: 'l' | 'r', hand: WristPose, view: ElbowView): { way: Vector3; strain: number } {
  const from = hand.at.clone().sub(view.eye);
  const seen = (v: Vector3) => new Vector3(v.dot(view.right), v.dot(view.up), v.dot(view.forward));
  const [at, now] = [seen(from), seen(forearmForBend(side, hand.frame, hand.bend).negate())];
  const shoulder = SHOULDER.clone().setX(side === 'l' ? -SHOULDER.x : SHOULDER.x);
  const best = { way: new Vector3(), strain: 0 };
  let least = Infinity;
  for (const w of ELBOW_WAYS) {
    const way = new Vector3(side === 'l' ? -w.x : w.x, w.y, w.z);
    const elbow = way.clone().multiplyScalar(hand.forearm).add(at);
    const crowds = Math.max(0, ELBOW_CLEARS - Math.hypot(elbow.x, elbow.y)) + Math.max(0, elbow.y + ELBOW_BELOW_EYE) + Math.max(0, elbow.distanceTo(shoulder) - UPPER_ARM);
    const runs = new Vector3().addScaledVector(view.right, -way.x).addScaledVector(view.up, -way.y).addScaledVector(view.forward, -way.z);
    const strain = wristStrain(wristBendOf(side, hand.frame, runs));
    const cost = crowds * 100 + Math.max(0, strain - EASED_TO) * 10 + way.angleTo(now);
    if (cost < least) [least, best.way, best.strain] = [cost, way, strain];
  }
  return best;
}

/**
 * For a wrist no elbow can ease: how far the hand itself has to turn round what it holds, in degrees toward the palm
 * (negative toward its back), for an elbow to manage the rest. Null when an elbow alone will do, or nothing helps.
 */
export function handTurnToEase(side: 'l' | 'r', hand: WristPose, view: ElbowView): number | null {
  if (easedForearm(side, hand, view).strain <= 1) return null;
  const across = new Vector3(1, 0, 0).applyQuaternion(hand.frame);
  for (let by = 10; by <= 90; by += 10) {
    for (const turn of [by, -by]) {
      const frame = new Quaternion().setFromAxisAngle(across, -turn / DEG).multiply(hand.frame);
      if (easedForearm(side, { ...hand, frame }, view).strain <= 1) return turn;
    }
  }
  return null;
}

/** What would ease a wrist. */
export interface WristEase {
  /** The way from hand to elbow, seen as right, up and ahead: a key's `forearm`. */
  forearm: [number, number, number];
  /** What is left on the wrist with that forearm. */
  strain: number;
  /** When that is still too much: `handTurnToEase`, null when not even that helps. */
  handTurn?: number | null;
  /** All of it in words. */
  says: string;
}

export function wristEase(side: 'l' | 'r', hand: WristPose, view: ElbowView): WristEase {
  const { way, strain } = easedForearm(side, hand, view);
  const forearm = way.toArray().map((n) => Math.round(n * 1000) / 1000) as [number, number, number];
  const out = { forearm, strain: Math.round(strain * 100) / 100 };
  if (strain <= 1) return { ...out, says: `eased by forearm [${forearm.join(', ')}]` };
  const handTurn = handTurnToEase(side, hand, view);
  const says =
    handTurn === null
      ? 'no elbow eases it, and no turn round the handle: aim the weapon another way or move the hand'
      : `no elbow eases it: turn the hand ${Math.abs(handTurn)}° toward its ${handTurn > 0 ? 'palm' : 'back'} round the handle, or the weapon with it`;
  return { ...out, handTurn, says };
}

/** The view of a rig whose root is the eye: it looks down +Z with the viewer's right on -X. */
const EYE_ROOT_VIEW: ElbowView = { eye: new Vector3(), right: new Vector3(-1, 0, 0), up: new Vector3(0, 1, 0), forward: new Vector3(0, 0, 1) };

/** Reads the wrists of a skeleton with UE5 hand joints, such as `ue5-core-82` and `fp-view-68`. */
export class WristProbe {
  private readonly hands = new Map<'l' | 'r', { hand: Bone; fore: Bone; frame: Quaternion }>();

  constructor(private readonly root: Object3D, skeleton: Skeleton) {
    const index = new Map(skeleton.bones.map((b, i) => [b.name, i]));
    for (const side of ['r', 'l'] as const) {
      const ids = ['lowerarm', 'hand', 'index_01', 'middle_01', 'pinky_01'].map((n) => index.get(`${n}_${side}`));
      if (ids.some((i) => i === undefined)) continue;
      const rest = (joint: string) => skeleton.boneInverses[index.get(`${joint}_${side}`)!].clone().invert();
      const turn = new Quaternion();
      rest('hand').decompose(new Vector3(), turn, new Vector3());
      const frame = turn.invert().multiply(handFrame(side, (j) => new Vector3().setFromMatrixPosition(rest(j))));
      this.hands.set(side, { hand: skeleton.bones[ids[1]!], fore: skeleton.bones[ids[0]!], frame });
    }
  }

  public get sides(): Array<'l' | 'r'> {
    return [...this.hands.keys()];
  }

  /** The wrist as the skeleton is posed now, in the model's space. World matrices must be up to date. */
  public read(side: 'l' | 'r'): WristPose {
    const { hand, fore, frame } = this.hands.get(side)!;
    const into = this.root.matrixWorld.clone().invert();
    const [at, turn] = [new Vector3(), new Quaternion()];
    into.clone().multiply(hand.matrixWorld).decompose(at, turn, new Vector3());
    const elbow = new Vector3().setFromMatrixPosition(into.multiply(fore.matrixWorld));
    const now = turn.multiply(frame);
    return { bend: wristBendOf(side, now, at.clone().sub(elbow)), at, frame: now, forearm: at.distanceTo(elbow) };
  }
}

export interface WristSample {
  t: number;
  bend: WristBend;
  strain: number;
  /** False when the wrist is outside the picture. */
  seen: boolean;
}

export interface WristSpell {
  from: number;
  to: number;
  level: 'tense' | 'painful';
  /** It lasts too long to be passed through, or the clip is never out of it. */
  held: boolean;
  worst: WristSample;
  /** False when the wrist is outside the picture all the while. */
  seen: boolean;
}

/** The stretches of a clip in which a wrist is strained. */
export function wristSpells(samples: readonly WristSample[]): WristSpell[] {
  const strained = (s: WristSample, over: number) => s.strain > over;
  const runs = (over: number) => {
    const out: WristSample[][] = [];
    samples.forEach((s, i) => {
      if (!strained(s, over)) return;
      if (i && strained(samples[i - 1], over)) out[out.length - 1].push(s);
      else out.push([s]);
    });
    return out;
  };
  const lasts = (run: WristSample[]) => run[run.length - 1].t - run[0].t;
  const painful = runs(2);
  return runs(1).map((run) => {
    const [from, to] = [run[0].t, run[run.length - 1].t];
    const worst = run.reduce((a, s) => (s.strain > a.strain ? s : a));
    const always = run.length === samples.length;
    const hurts = painful.filter((p) => p[0].t >= from && p[0].t <= to && (lasts(p) > WRIST_PASSING_SEC.painful || p.length === samples.length));
    return { from, to, level: worst.strain > 2 ? 'painful' : 'tense', held: always || hurts.length > 0 || to - from > WRIST_PASSING_SEC.tense, worst, seen: run.some((s) => s.seen) };
  });
}

export interface WristReport {
  clip: string;
  side: 'L' | 'R';
  /** `painful` and `tense` stay strained, in the picture or not. `passing` is only ever passed through. */
  verdict: 'easy' | 'passing' | 'tense' | 'painful';
  spells: Array<Omit<WristSpell, 'worst'> & { at: number; bend: WristBend; strain: number; says: string; eased?: WristEase }>;
}

/** Plays a clip and reports both wrists. `camera` is the game's, for a rig whose root is the eye: it tells which wrists the player sees. */
export function checkWrists(root: Object3D, skeleton: Skeleton, clip: AnimationClip, options: { fps?: number; camera?: { fovDeg: number; aspect: number } } = {}): WristReport[] {
  const probe = new WristProbe(root, skeleton);
  const names = new Set(skeleton.bones.map((b) => b.name));
  const view = options.camera && new PerspectiveCamera(options.camera.fovDeg, options.camera.aspect, 0.01, 100);
  const sees = (at: Vector3) => {
    if (!view) return true;
    // The rig looks down +Z with the viewer's right on -X, three's camera down -Z.
    if (at.z <= 0) return false;
    const p = new Vector3(-at.x, at.y, -at.z).applyMatrix4(view.projectionMatrix);
    return Math.abs(p.x) <= 1 && Math.abs(p.y) <= 1;
  };
  const rest = skeleton.bones.map((b) => ({ b, p: b.position.clone(), q: b.quaternion.clone() }));
  const mixer = new AnimationMixer(root);
  const action = mixer.clipAction(new (clip.constructor as typeof AnimationClip)(clip.name, clip.duration, clip.tracks.filter((t) => names.has(t.name.slice(0, t.name.lastIndexOf('.')))))).play();
  const pose = (t: number) => {
    action.time = Math.min(t, clip.duration);
    mixer.update(0);
    root.updateMatrixWorld(true);
  };
  const frames = Math.max(1, Math.round(clip.duration * (options.fps ?? 60)));
  const samples = new Map(probe.sides.map((s) => [s, [] as WristSample[]]));
  for (let i = 0; i <= frames; i++) {
    const t = (clip.duration * i) / frames;
    pose(t);
    for (const [side, list] of samples) {
      const { bend, at } = probe.read(side);
      list.push({ t, bend, strain: wristStrain(bend), seen: sees(at) });
    }
  }
  const round = (n: number, by: number) => Math.round(n * by) / by;
  const out = [...samples].map(([side, list]): WristReport => {
    const spells = wristSpells(list).map(({ worst, ...s }) => {
      pose(worst.t);
      return {
        ...s,
        from: round(s.from, 1000),
        to: round(s.to, 1000),
        at: round(worst.t, 1000),
        bend: { flexion: round(worst.bend.flexion, 10), ulnar: round(worst.bend.ulnar, 10) },
        strain: round(worst.strain, 100),
        says: describeWristBend(worst.bend),
        ...(view ? { eased: wristEase(side, probe.read(side), EYE_ROOT_VIEW) } : {}),
      };
    });
    const held = spells.filter((s) => s.held);
    const verdict = held.some((s) => s.level === 'painful') ? 'painful' : held.length ? 'tense' : spells.length ? 'passing' : 'easy';
    return { clip: clip.name, side: side === 'l' ? 'L' : 'R', verdict, spells };
  });
  mixer.stopAllAction();
  for (const { b, p, q } of rest) b.position.copy(p), b.quaternion.copy(q);
  root.updateMatrixWorld(true);
  return out;
}
