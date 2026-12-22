/**
 * First-person framing: what the player actually sees, measured from rendered area.
 *
 * A first-person weapon is composed like a sprite, not posed like a person. The weapon is the subject, drawn
 * larger than life and cropped by the frame edge; hands and sleeves are supporting material. Placing it where
 * a real person would hold it gives a small weapon behind a lot of arm. These checks draw the frame into a
 * small depth buffer and compare it with what shipped games show. `docs/motion/fps-authoring.md` explains the
 * reasoning; the reference boxes come from https://wiki.dragonden.stream/wiki/first-person-weapon-framing.
 *
 * They are guides, reported as warnings. A frame can pass all of them and still look wrong, which is what
 * `studio motion critique` is for.
 */
import type { Bone, Mesh, Object3D, SkinnedMesh } from 'three';
import { Vector3 } from 'three';
import { fpsCameraBasis, type FpsCameraConfig } from './fps.js';

export type FpsWeaponFamily = 'melee' | 'longarm' | 'pistol';
export type FpsFramingLayer = 'weapon' | 'handR' | 'handL' | 'arm';
/** Viewport fractions `[x0, y0, x1, y1]`, from the top left. */
export type ScreenBox = [number, number, number, number];

export interface FpsFramingReference {
  id: string;
  family: FpsWeaponFamily;
  box: ScreenBox;
  note: string;
}

/** Ready positions measured from shipped games. Nine setups from five games: examples to aim near, not law. */
export const FPS_FRAMING_REFERENCES: readonly FpsFramingReference[] = [
  { id: 'dusk-sword', family: 'melee', box: [0.75, 0, 0.94, 1], note: 'blade leaves the top edge, no hand' },
  { id: 'amid-evil-axe', family: 'melee', box: [0.61, 0, 1, 1], note: 'head runs off the top and right, no hand' },
  { id: 'vermintide-axe-right', family: 'melee', box: [0.74, 0.13, 1, 1], note: 'one of a pair, leaning in' },
  { id: 'cs2-rifle', family: 'longarm', box: [0.55, 0.52, 1, 1], note: 'receiver cropped, trigger hand hidden' },
  { id: 'doom-rifle', family: 'longarm', box: [0.55, 0.4, 1, 1], note: 'bulk of the gun lower right' },
  { id: 'dusk-shotgun', family: 'longarm', box: [0.44, 0.69, 0.58, 1], note: 'centred, barrel only' },
  { id: 'dusk-dual-right', family: 'pistol', box: [0.58, 0.58, 0.89, 1], note: 'one of a pair' },
];

/** Smallest ready-pose weapon box (fraction of the viewport) that still reads as the subject. */
const MIN_READY_BOX: Record<FpsWeaponFamily, number> = { melee: 0.2, longarm: 0.15, pistol: 0.07 };
/** The weapon should be at least this much of everything in the foreground. */
const MIN_WEAPON_SHARE_PCT = 50;
/** More visible trigger hand than this (percent of viewport) on a longarm means the gun sits too far forward. */
const MAX_TRIGGER_HAND_PCT = 1;
/** Less visible hand and wrist than this (percent of viewport) and a pistol looks held by nobody. */
const MIN_PISTOL_HAND_PCT = 0.2;
/** A melee weapon this close to vertical on screen reads as an inventory icon. */
const MIN_READY_LEAN_DEG = 10;
/**
 * A held gun whose barrel runs this close to the view direction points at the crosshair. Shots are raycasts from
 * the view's centre, so nothing needs that, and it turns the gun into a needle running to the middle of the frame.
 */
const MIN_HIP_OFF_AXIS_DEG = 7;
/** More visible support hand than this (percent of viewport) on a longarm and the hand competes with the gun. */
const MAX_SUPPORT_HAND_PCT = 2.5;
/** The strike may not shrink the weapon below this share of its ready size. */
const MIN_STRIKE_SIZE = 0.8;
/** A swing should carry the weapon across at least this much of the frame. */
const MIN_SWEEP = 0.45;
/** Longest share of a swing the point may sit near the crosshair. */
const MAX_PARKED = 0.3;
const PARKED_NDC = 0.22;
/** Least share of a cut its finish is held for, in view. The held follow-through sells the hit. */
const MIN_FINISH_HELD = 0.2;
/** How soon after the strike the finish must begin, in seconds, and how far the point may drift during it (NDC). */
const FINISH_BY_SEC = 0.1;
const FINISH_DRIFT_NDC = 0.35;
/** Least the held finish may show of the weapon, against the ready pose. Its point may be past the frame edge. */
const MIN_FINISH_SIZE = 0.5;

const GRID_W = 192;
const GRID_H = 108;
const LAYERS: readonly FpsFramingLayer[] = ['weapon', 'handR', 'handL', 'arm'];
const SKIP_MESH_RE = /(?:^__|grid|arrow|helper|floor|ground|ghost)/i;
const HEAD_BONE_RE = /(?:head|neck|jaw|eye|brow|lip|cheek|nose|ear|tongue|teeth|hair)/i;
const HAND_BONE_RE = /(?:hand|thumb|index|middle|ring|pinky|finger)/i;

export interface FpsFramingSnapshot {
  time?: number;
  /** Visible weapon bounds, or null when the weapon is out of view. */
  weaponBox: ScreenBox | null;
  /** Which frame edges cut the weapon off. */
  weaponEdges: Array<'left' | 'right' | 'top' | 'bottom'>;
  /** Percent of the viewport each layer visibly covers. */
  coveragePct: Record<FpsFramingLayer, number>;
  /** Percent of the visible foreground that is weapon. */
  weaponSharePct: number;
  /** Lean of the weapon's visible long axis from screen vertical, + toward screen right at the top. */
  weaponLeanDeg: number | null;
  /** Weapon tip in normalized device coordinates, when an aim frame is known. */
  tipNdc?: [number, number];
  /** Angle between the barrel and the view direction, when an aim frame is known. */
  barrelOffAxisDeg?: number;
  /** Something covers the middle of the frame. */
  centreCovered: boolean;
}

export interface FpsViewFraming {
  family: FpsWeaponFamily;
  ready: FpsFramingSnapshot;
  strike?: FpsFramingSnapshot;
  /** Weapon size at the strike relative to the ready pose (visible extent, 1 = same). */
  strikeSize?: number;
  /** Share of the frame width and height the weapon crosses during a swing. */
  sweep?: number;
  /** Share of the swing the weapon's point spends near the crosshair. */
  parkedOnCrosshair?: number;
  /** Share of the swing its finish is held for, with the weapon filling its share of the view. */
  finishHeld?: number;
  /** Closest shipped-game ready position. */
  nearestReference: { id: string; overlap: number; box: ScreenBox; note: string };
  notes: string[];
}

export function fpsWeaponFamily(recipe?: string | null): FpsWeaponFamily | undefined {
  if (!recipe) return undefined;
  if (/pistol/i.test(recipe)) return 'pistol';
  if (/rifle|longarm|shotgun/i.test(recipe)) return 'longarm';
  if (/sword|\baxe|dagger|staff|torch|fist/i.test(recipe)) return 'melee';
  return undefined;
}

function isUnder(obj: Object3D, ancestor?: Object3D): boolean {
  for (let cur: Object3D | null = obj; ancestor && cur; cur = cur.parent) if (cur === ancestor) return true;
  return false;
}

/** Layer index (into LAYERS) for a bone, or -1 for head parts, which the player never sees. */
function boneLayer(name: string): number {
  if (HAND_BONE_RE.test(name) && !/forearm|lowerarm/i.test(name)) {
    return /(?:left|_l$|\.l$|_l_)/i.test(name) ? 2 : 1;
  }
  return HEAD_BONE_RE.test(name) && !/shoulder|forearm|clavicle/i.test(name) ? -1 : 3;
}

/** Draws the posed scene into a small depth buffer and reports who covers what. */
export function measureFpsFraming(
  root: Object3D,
  eye: Vector3,
  config: FpsCameraConfig,
  options: { weaponObject?: Object3D; tip?: Vector3; barrel?: Vector3; time?: number } = {},
): FpsFramingSnapshot {
  root.updateMatrixWorld(true);
  const { forward, up, right } = fpsCameraBasis(config);
  const tanV = Math.tan((config.fovDeg * Math.PI) / 360);
  const tanH = tanV * config.aspect;
  const near = Math.max(0.005, config.nearM);
  const depth = new Float32Array(GRID_W * GRID_H).fill(Infinity);
  const layer = new Int8Array(GRID_W * GRID_H).fill(-1);
  const v = new Vector3();

  const toView = (p: Vector3, out: Float32Array, o: number) => {
    p.sub(eye);
    out[o] = p.dot(right) / tanH;
    out[o + 1] = p.dot(up) / tanV;
    out[o + 2] = p.dot(forward);
  };
  const poly: number[] = [];
  const drawTriangle = (view: Float32Array, ia: number, ib: number, ic: number, id: number) => {
    // Clip to the near plane, then fan.
    poly.length = 0;
    const tri = [ia, ib, ic];
    for (let k = 0; k < 3; k++) {
      const a = tri[k]! * 3;
      const b = tri[(k + 1) % 3]! * 3;
      const za = view[a + 2]!;
      const zb = view[b + 2]!;
      if (za >= near) poly.push(view[a]!, view[a + 1]!, za);
      if (za >= near !== zb >= near) {
        const t = (near - za) / (zb - za);
        poly.push(view[a]! + t * (view[b]! - view[a]!), view[a + 1]! + t * (view[b + 1]! - view[a + 1]!), near);
      }
    }
    const n = poly.length / 3;
    for (let k = 1; k + 1 < n; k++) {
      const sx = (i: number) => (poly[i * 3]! / poly[i * 3 + 2]! * 0.5 + 0.5) * GRID_W;
      const sy = (i: number) => (0.5 - (poly[i * 3 + 1]! / poly[i * 3 + 2]!) * 0.5) * GRID_H;
      const [x0, y0, x1, y1, x2, y2] = [sx(0), sy(0), sx(k), sy(k), sx(k + 1), sy(k + 1)];
      const [w0, w1, w2] = [1 / poly[2]!, 1 / poly[k * 3 + 2]!, 1 / poly[k * 3 + 5]!];
      const area = (x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0);
      if (Math.abs(area) < 1e-9) continue;
      const minX = Math.max(0, Math.floor(Math.min(x0, x1, x2)));
      const maxX = Math.min(GRID_W - 1, Math.ceil(Math.max(x0, x1, x2)));
      const minY = Math.max(0, Math.floor(Math.min(y0, y1, y2)));
      const maxY = Math.min(GRID_H - 1, Math.ceil(Math.max(y0, y1, y2)));
      for (let y = minY; y <= maxY; y++) {
        for (let x = minX; x <= maxX; x++) {
          const px = x + 0.5;
          const py = y + 0.5;
          const b1 = ((px - x0) * (y2 - y0) - (x2 - x0) * (py - y0)) / area;
          const b2 = ((x1 - x0) * (py - y0) - (px - x0) * (y1 - y0)) / area;
          if (b1 < 0 || b2 < 0 || b1 + b2 > 1) continue;
          const z = 1 / (w0 * (1 - b1 - b2) + w1 * b1 + w2 * b2);
          const c = y * GRID_W + x;
          if (z < depth[c]!) {
            depth[c] = z;
            layer[c] = id;
          }
        }
      }
    }
  };

  const visit = (obj: Object3D) => {
    if (!obj.visible) return;
    for (const child of obj.children) visit(child);
    const mesh = obj as Mesh;
    if (!mesh.isMesh || !mesh.geometry) return;
    const isWeapon = isUnder(mesh, options.weaponObject);
    if (!isWeapon && (SKIP_MESH_RE.test(mesh.name) || SKIP_MESH_RE.test(mesh.parent?.name ?? ''))) return;
    const pos = mesh.geometry.getAttribute('position');
    if (!pos) return;
    const skinned = (mesh as SkinnedMesh).isSkinnedMesh ? (mesh as SkinnedMesh) : null;
    skinned?.skeleton.update();
    let rigidLayer = isWeapon ? 0 : 3;
    if (!isWeapon && !skinned) {
      for (let p: Object3D | null = mesh; p; p = p.parent) {
        if (!(p as Bone).isBone) continue;
        rigidLayer = boneLayer(p.name);
        break;
      }
    }
    if (rigidLayer < 0) return;
    const boneLayers = skinned?.skeleton.bones.map((b) => boneLayer(b.name));
    const si = skinned ? mesh.geometry.getAttribute('skinIndex') : null;
    const sw = skinned ? mesh.geometry.getAttribute('skinWeight') : null;
    const view = new Float32Array(pos.count * 3);
    const vertLayer = new Int8Array(pos.count).fill(rigidLayer);
    for (let i = 0; i < pos.count; i++) {
      v.fromBufferAttribute(pos, i);
      if (skinned) skinned.applyBoneTransform(i, v);
      toView(v.applyMatrix4(mesh.matrixWorld), view, i * 3);
      if (!isWeapon && boneLayers && si && sw) {
        let best = -1;
        for (let k = 0; k < si.itemSize; k++) {
          const w = sw.getComponent(i, k);
          if (w > best) {
            best = w;
            vertLayer[i] = boneLayers[si.getComponent(i, k)] ?? 3;
          }
        }
      }
    }
    const index = mesh.geometry.getIndex();
    const count = index ? index.count : pos.count;
    for (let t = 0; t + 2 < count; t += 3) {
      const a = index ? index.getX(t) : t;
      const b = index ? index.getX(t + 1) : t + 1;
      const c = index ? index.getX(t + 2) : t + 2;
      if (vertLayer[a]! < 0 || vertLayer[b]! < 0 || vertLayer[c]! < 0) continue;
      drawTriangle(view, a, b, c, vertLayer[a]!);
    }
  };
  visit(root);

  const counts = [0, 0, 0, 0];
  let [x0, y0, x1, y1] = [GRID_W, GRID_H, -1, -1];
  let [mx, my] = [0, 0];
  for (let y = 0; y < GRID_H; y++) {
    for (let x = 0; x < GRID_W; x++) {
      const id = layer[y * GRID_W + x]!;
      if (id < 0) continue;
      counts[id]!++;
      if (id !== 0) continue;
      x0 = Math.min(x0, x);
      x1 = Math.max(x1, x);
      y0 = Math.min(y0, y);
      y1 = Math.max(y1, y);
      mx += x;
      my += y;
    }
  }
  const cells = GRID_W * GRID_H;
  const pct = (n: number) => Math.round((n / cells) * 1000) / 10;
  const r2 = (n: number) => Math.round(n * 100) / 100;
  const foreground = counts.reduce((a, b) => a + b, 0);

  let lean: number | null = null;
  if (counts[0]! > 20) {
    mx /= counts[0]!;
    my /= counts[0]!;
    let [sxx, sxy, syy] = [0, 0, 0];
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        if (layer[y * GRID_W + x] !== 0) continue;
        sxx += (x - mx) ** 2;
        sxy += (x - mx) * (my - y);
        syy += (y - my) ** 2;
      }
    }
    const axis = 0.5 * Math.atan2(2 * sxy, sxx - syy); // from screen right, counter-clockwise
    lean = 90 - (axis * 180) / Math.PI;
    lean = Math.round(lean > 90 ? lean - 180 : lean);
  }

  const edges: FpsFramingSnapshot['weaponEdges'] = [];
  if (counts[0]) {
    if (x0 === 0) edges.push('left');
    if (x1 === GRID_W - 1) edges.push('right');
    if (y0 === 0) edges.push('top');
    if (y1 === GRID_H - 1) edges.push('bottom');
  }
  let centreCovered = false;
  for (let y = GRID_H / 2 - 3; y < GRID_H / 2 + 3; y++) {
    for (let x = GRID_W / 2 - 3; x < GRID_W / 2 + 3; x++) centreCovered ||= layer[y * GRID_W + x]! >= 0;
  }
  let tipNdc: [number, number] | undefined;
  if (options.tip) {
    const t = new Float32Array(3);
    toView(options.tip.clone(), t, 0);
    if (t[2]! > near) tipNdc = [r2(t[0]! / t[2]!), r2(t[1]! / t[2]!)];
  }
  return {
    ...(options.time !== undefined ? { time: Math.round(options.time * 1000) / 1000 } : {}),
    weaponBox: counts[0]
      ? [r2(x0 / GRID_W), r2(y0 / GRID_H), r2((x1 + 1) / GRID_W), r2((y1 + 1) / GRID_H)]
      : null,
    weaponEdges: edges,
    coveragePct: Object.fromEntries(LAYERS.map((l, i) => [l, pct(counts[i]!)])) as Record<FpsFramingLayer, number>,
    weaponSharePct: foreground ? Math.round((counts[0]! / foreground) * 100) : 0,
    weaponLeanDeg: lean,
    ...(tipNdc ? { tipNdc } : {}),
    ...(options.barrel ? { barrelOffAxisDeg: Math.round((options.barrel.angleTo(forward) * 1800) / Math.PI) / 10 } : {}),
    centreCovered,
  };
}

const boxArea = (b: ScreenBox) => Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);

function overlap(a: ScreenBox, b: ScreenBox): number {
  const inter = boxArea([Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])]);
  const both = boxArea(a) + boxArea(b) - inter;
  return both > 0 ? inter / both : 0;
}

/**
 * Compares a clip's framing with first-person convention. `snaps` are in time order; `strikeTime` marks an
 * attack, and without it the clip is judged as a held pose. Aimed-down-sights clips are not judged: there the
 * weapon belongs in the middle. A thrust (`options.thrust`) travels into the frame instead of across it, so it
 * is not asked to sweep.
 */
export function judgeFpsFraming(
  snaps: FpsFramingSnapshot[],
  family: FpsWeaponFamily,
  strikeTime?: number,
  options: { thrust?: boolean } = {},
): FpsViewFraming | undefined {
  const ready = snaps[0];
  if (!ready) return undefined;
  const notes: string[] = [];
  const box = ready.weaponBox;
  const refs = FPS_FRAMING_REFERENCES.filter((r) => r.family === family);
  const nearest = refs
    .map((r) => ({ id: r.id, overlap: Math.round((box ? overlap(box, r.box) : 0) * 100) / 100, box: r.box, note: r.note }))
    .reduce((a, b) => (b.overlap > a.overlap ? b : a));
  const like = `compare ${nearest.id} at x ${nearest.box[0]}-${nearest.box[2]}, y ${nearest.box[1]}-${nearest.box[3]}`;

  if (!box) {
    notes.push('the weapon is out of view in the ready pose');
  } else {
    const area = boxArea(box);
    if (area < MIN_READY_BOX[family]) {
      notes.push(
        `the weapon spans only ${Math.round(area * 100)}% of the frame (${family} wants ${Math.round(MIN_READY_BOX[family] * 100)}% or more; ${like}). Raise socket.scale with \`motion grip --weapon-scale\` or bring it closer`,
      );
    }
    if (ready.weaponSharePct < MIN_WEAPON_SHARE_PCT) {
      const { arm, handL, handR } = ready.coveragePct;
      notes.push(
        `arms and hands outweigh the weapon (weapon is ${ready.weaponSharePct}% of the foreground; sleeves ${arm}%, hands ${Math.round((handL + handR) * 10) / 10}% of the frame). Pull the body back or down so the frame edge crops the arm`,
      );
    }
    if (!ready.weaponEdges.length && ready.coveragePct.handR + ready.coveragePct.handL + ready.coveragePct.arm < 0.2) {
      notes.push('the weapon floats: neither it nor a hand reaches a frame edge');
    }
    if (family === 'pistol' && ready.coveragePct.handR + ready.coveragePct.handL + ready.coveragePct.arm < MIN_PISTOL_HAND_PCT) {
      notes.push('no hand or wrist is in view, so the pistol reads as a small rifle floating by itself. Raise it until the knuckles meet the bottom edge');
    }
    if (ready.centreCovered) notes.push('the ready pose covers the middle of the frame');
    if (family === 'melee' && ready.weaponLeanDeg !== null && Math.abs(ready.weaponLeanDeg) < MIN_READY_LEAN_DEG) {
      notes.push(
        `the weapon stands ${Math.abs(ready.weaponLeanDeg)}° from vertical and reads like an icon. Lean it in 15-35° and turn it off the screen plane`,
      );
    }
    if (family === 'longarm' && ready.coveragePct.handR > MAX_TRIGGER_HAND_PCT) {
      notes.push(
        `the trigger hand is in view (${ready.coveragePct.handR}% of the frame). Shipped long guns crop it below the frame: bring the gun back and down until the receiver meets the lower right edge`,
      );
    }
  }

  if (family !== 'melee' && ready.barrelOffAxisDeg !== undefined && ready.barrelOffAxisDeg < MIN_HIP_OFF_AXIS_DEG) {
    notes.push(
      `the barrel points at the crosshair (${ready.barrelOffAxisDeg}° off the view direction). The shot is a raycast, so the gun only needs to point vaguely ahead: drop the muzzle 10-15° (aim ${family === 'pistol' ? '[-6, -10]' : '[3, -13]'}) so its side shows. Only aimed-down-sights clips line up with the centre`,
    );
  }
  if (box && family === 'longarm' && ready.coveragePct.handL > MAX_SUPPORT_HAND_PCT) {
    notes.push(
      `the support hand takes ${ready.coveragePct.handL}% of the frame. Tuck it under the gun and back toward the trigger guard until only fingers show at the bottom edge`,
    );
  }

  const summary: FpsViewFraming = { family, ready, nearestReference: nearest, notes };
  if (strikeTime === undefined || snaps.length < 3) return summary;

  const extent = (s: FpsFramingSnapshot) =>
    s.weaponBox ? Math.hypot(s.weaponBox[2] - s.weaponBox[0], s.weaponBox[3] - s.weaponBox[1]) : 0;
  const strike = snaps.reduce((a, b) =>
    Math.abs((b.time ?? 0) - strikeTime) < Math.abs((a.time ?? 0) - strikeTime) ? b : a,
  );
  summary.strike = strike;
  if (family !== 'melee') return summary;

  const readyExtent = extent(ready);
  if (readyExtent > 0) {
    // The fullest frame around the strike: a fast sweep may already be leaving the view on the exact mark.
    const around = snaps.filter((s) => Math.abs((s.time ?? 0) - strikeTime) <= 0.05);
    summary.strikeSize = Math.round((Math.max(...around.map(extent), extent(strike)) / readyExtent) * 100) / 100;
    if (summary.strikeSize < MIN_STRIKE_SIZE) {
      notes.push(
        `the weapon shrinks to ${Math.round(summary.strikeSize * 100)}% of its ready size at the strike. Swing it across the view instead of pushing it away toward the target`,
      );
    }
  }
  const tips = snaps.filter((s) => s.tipNdc);
  if (tips.length >= 3) {
    // Leaving the frame counts as reaching its edge.
    const clamp = (n: number) => Math.max(-1, Math.min(1, n));
    const xs = tips.map((s) => clamp(s.tipNdc![0]));
    const ys = tips.map((s) => clamp(s.tipNdc![1]));
    const span = (a: number[]) => (Math.max(...a) - Math.min(...a)) / 2;
    summary.sweep = Math.round(Math.max(span(xs), span(ys)) * 100) / 100;
    const parked = tips.filter((s) => Math.hypot(s.tipNdc![0], s.tipNdc![1]) < PARKED_NDC).length / tips.length;
    summary.parkedOnCrosshair = Math.round(parked * 100) / 100;
    if (summary.sweep < MIN_SWEEP && !options.thrust) {
      notes.push(
        `the swing crosses only ${Math.round(summary.sweep * 100)}% of the frame. The hit is a raycast, so the weapon does not need to reach the target: sweep it across the view`,
      );
    }
    const end = snaps[snaps.length - 1]!.time ?? 0;
    const point = (s: FpsFramingSnapshot) => (s.tipNdc ? [clamp(s.tipNdc[0]), clamp(s.tipNdc[1])] : undefined);
    let held = 0;
    snaps.forEach((from, i) => {
      const t0 = from.time ?? 0;
      if (t0 < strikeTime || t0 > strikeTime + FINISH_BY_SEC) return;
      let last = t0;
      for (const s of snaps.slice(i)) {
        const [a, b] = [point(from), point(s)];
        if (!a || !b || s.coveragePct.weapon < MIN_FINISH_SIZE * ready.coveragePct.weapon) break;
        if (Math.hypot(b[0]! - a[0]!, b[1]! - a[1]!) > FINISH_DRIFT_NDC) break;
        last = s.time ?? 0;
      }
      held = Math.max(held, last - t0);
    });
    summary.finishHeld = end > 0 ? Math.round((held / end) * 100) / 100 : 0;
    if (summary.finishHeld < MIN_FINISH_HELD && !options.thrust) {
      notes.push(
        `the finish is held in view for only ${Math.round(summary.finishHeld * 100)}% of the clip. Snap across in a frame or two, then hold the follow-through big in view: the hold sells the hit, a longer cut only looks slow`,
      );
    }
    if (parked > MAX_PARKED) {
      notes.push(
        `the weapon points at the crosshair for ${Math.round(parked * 100)}% of the clip. Pass through the middle quickly instead of holding there`,
      );
    }
  }
  return summary;
}
