/**
 * Automated held-prop & tool orientation, clearance, and station-contact auditor.
 *
 * Catches the most common tool/weapon animation bugs that pure skeleton audits miss:
 *   1. `prop-strike-face-misaligned` — hammer/axe/sword hitting with its flat side cheek or
 *      backwards peen/spine instead of its striking face / cutting edge (reports exact roll &
 *      pitch error degrees plus suggested CLI fix).
 *   2. `prop-swing-edge-alignment`   — melee blade/head slapping sideways through high-speed swings.
 *   3. `prop-shaft-pitch-at-impact`  — handle pitched steeply nose-up/down at anvil/bench contact
 *      instead of clean horizontal strike alignment.
 *   4. `prop-handle-station-clip`    — handle tail/butt or knuckles plunging through solid station
 *      blockout geometry (anvil body, stump, workbench).
 *   5. `prop-self-clearance`         — tool head grazing or clipping the character's head/face
 *      during backswing windups.
 *   6. `prop-target-miss` / `prop-hold-misaligned` — striking tool hovering above/away from the
 *      workpiece at impact, or holding tool (tongs/torch) pointing sideways away from target.
 *
 * Pure TypeScript, zero-server embedding invariant compliant.
 */
import {
  AnimationClip,
  AnimationMixer,
  type Bone,
  LoopOnce,
  type Object3D,
  Quaternion,
  Vector3,
} from 'three';
import type { AuditIssue } from './audit-glb.js';
import type { StationSpec } from './foundry-schemas.js';
type StationProxyDef = NonNullable<StationSpec['proxies']>[number];
import {
  parseSocketDocument,
  resolveWeaponParts,
  type WeaponMetadataSpec,
  type WeaponRigSpec,
} from './weapon-rig.js';

const RAD = 180 / Math.PI;

export type PropAuditRole = 'auto' | 'strike' | 'hold' | 'aim';

export interface MountedPropAuditSpec {
  /** Hand side (`'R'` or `'L'`; defaults to `weaponRig.side ?? 'R'`). */
  side?: 'L' | 'R';
  /** Optional display label / preset id (`'hammer'`, `'tongs'`, `'axe'`, `'sword'`, etc.). */
  id?: string;
  /** Semantic role for threshold selection (`'auto'` infers from id/recipe/parts). */
  role?: PropAuditRole;
  /** Canonical `weapon-rig/1` (or `grip.json` socket doc) for the mounted prop. */
  weaponRig: Partial<WeaponRigSpec> | WeaponMetadataSpec;
  /** Optional explicit impact/strike timestamps in seconds (auto-detected if omitted for `'strike'`). */
  impactTimesSec?: number[];
  /** Desired world normal for the striking face / cutting edge at impact (default `[0, -1, 0]` for horizontal stations). */
  expectedStrikeFaceNormal?: [number, number, number];
  /** Max allowed handle pitch from horizontal at impact in degrees (default 25° warn / 40° error). */
  maxImpactShaftPitchDeg?: number;
  /** Target world point the prop acts on (defaults to station `workpiece` top center or `workSurface.center`). */
  targetPoint?: [number, number, number];
}

export interface PropImpactSample {
  timeSec: number;
  faceAngleDeg: number;
  rollErrorDeg: number;
  shaftPitchDeg: number;
  sideCheekLeading: boolean;
  backwardsLeading: boolean;
  targetDistMm: number | null;
  facePos: [number, number, number];
  faceNormal: [number, number, number];
  shaftDir: [number, number, number];
}

export interface MountedPropAuditResult {
  id: string;
  side: 'L' | 'R';
  role: 'strike' | 'hold' | 'aim';
  handBone: string;
  /** Impact samples inspected (for `'strike'` props). */
  impacts: PropImpactSample[];
  /** Worst striking-face error across impact beats (degrees). */
  worstFaceAngleDeg: number | null;
  /** Signed roll correction around shaft (degrees) at worst impact. */
  suggestedRollDeg: number | null;
  /** Worst handle pitch from horizontal across impacts (degrees). */
  worstImpactShaftPitchDeg: number | null;
  /** Worst edge-vs-velocity misalignment during fast swings (>1.5 m/s), degrees. */
  worstSwingEdgeAngleDeg: number | null;
  worstSwingEdgeTimeSec: number | null;
  /** Worst penetration of handle segment or hand into solid station blockouts, mm. */
  maxStationClipMm: number;
  worstStationClipProxy?: string;
  worstStationClipTimeSec?: number;
  /** Minimum clearance from tool head/tip to character `head` bone across clip, cm. */
  minHeadClearanceCm: number | null;
  worstHeadClearanceTimeSec: number | null;
  /** For `'hold'`/`'aim'` props: median aim angle toward target point (deg) and median tip distance (mm). */
  holdAimAngleDeg: number | null;
  holdTargetDistMm: number | null;
  /** Suggested CLI orientation hint when an orientation problem is detected. */
  suggestedFix?: string;
}

export interface PropAuditOptions {
  fps?: number;
  station?: StationSpec | null;
  /** Treat severe orientation / clipping defects as errors even outside strict mode (default true). */
  strict?: boolean;
}

export interface PropAuditReport {
  ok: boolean;
  props: MountedPropAuditResult[];
  issues: AuditIssue[];
}

function r1(n: number): number {
  return Math.round(n * 10) / 10;
}
function r3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function findBoneByPatterns(root: Object3D, patterns: RegExp[]): Bone | null {
  let found: Bone | null = null;
  let fallback: Bone | null = null;
  for (const pat of patterns) {
    root.traverse((o) => {
      if (!pat.test(o.name)) return;
      if ((o as { isBone?: boolean }).isBone) {
        if (!found) found = o as Bone;
      } else if (!fallback) {
        fallback = o as Bone;
      }
    });
    if (found) return found;
  }
  return fallback;
}

function inferPropRole(spec: MountedPropAuditSpec): 'strike' | 'hold' | 'aim' {
  if (spec.role && spec.role !== 'auto') return spec.role;
  const idLow = `${spec.id ?? ''} ${(spec.weaponRig as WeaponRigSpec).id ?? ''}`.toLowerCase();
  const recipe = String((spec.weaponRig as WeaponRigSpec).recipe ?? '').toLowerCase();
  if (/tong|torch|lantern|shield|mug|cup|bucket|crate|basket|book/.test(idLow) || recipe === 'torch') {
    return 'hold';
  }
  if (
    /rifle|pistol|gun|bow|crossbow|shotgun/.test(idLow) ||
    recipe === 'pistol' ||
    recipe === 'pistol-fire' ||
    recipe === 'rifle' ||
    recipe === 'longarm'
  ) {
    return 'aim';
  }
  return 'strike';
}

function resolveStationTargetPoint(station?: StationSpec | null): Vector3 | null {
  if (!station) return null;
  const wp = station.proxies?.find((p) => /workpiece|billet|ingot|target/i.test(p.id));
  if (wp) {
    return new Vector3(wp.center[0], wp.center[1] + wp.size[1] * 0.5, wp.center[2]);
  }
  if (station.workSurface) {
    return new Vector3(
      station.workSurface.center[0],
      station.workSurface.center[1] + station.workSurface.size[1] * 0.5,
      station.workSurface.center[2],
    );
  }
  return null;
}

/** Signed depth (>0 means inside solid proxy) of point `p` inside an axis-aligned box or vertical cylinder proxy. */
function proxyPenetrationDepthM(p: Vector3, proxy: StationProxyDef): number {
  const cx = proxy.center[0];
  const cy = proxy.center[1];
  const cz = proxy.center[2];
  const hx = proxy.size[0] * 0.5;
  const hy = proxy.size[1] * 0.5;
  const hz = proxy.size[2] * 0.5;
  const dy = hy - Math.abs(p.y - cy);
  if (dy <= 0) return 0;
  if (proxy.shape === 'cylinder') {
    const rad = Math.max(hx, hz);
    const dr = rad - Math.hypot(p.x - cx, p.z - cz);
    if (dr <= 0) return 0;
    return Math.min(dy, dr);
  }
  const dx = hx - Math.abs(p.x - cx);
  const dz = hz - Math.abs(p.z - cz);
  if (dx <= 0 || dz <= 0) return 0;
  return Math.min(dx, dy, dz);
}

/** Max penetration depth of segment `a -> b` against a solid station proxy (sampled at 7 interior points). */
function segmentProxyPenetrationM(a: Vector3, b: Vector3, proxy: StationProxyDef): number {
  let maxPen = 0;
  const tmp = new Vector3();
  for (let i = 0; i <= 6; i++) {
    tmp.lerpVectors(a, b, i / 6);
    const pen = proxyPenetrationDepthM(tmp, proxy);
    if (pen > maxPen) maxPen = pen;
  }
  return maxPen;
}

/** Signed roll angle (deg) around unit `shaft` needed to rotate `curFace` (perp to shaft) onto `desiredNormal` projected perp to shaft. */
function computeRollErrorDeg(shaft: Vector3, curFace: Vector3, desiredNormal: Vector3): number {
  const f = curFace.clone().addScaledVector(shaft, -curFace.dot(shaft));
  const d = desiredNormal.clone().addScaledVector(shaft, -desiredNormal.dot(shaft));
  if (f.lengthSq() < 1e-6 || d.lengthSq() < 1e-6) return 0;
  f.normalize();
  d.normalize();
  const cos = Math.max(-1, Math.min(1, f.dot(d)));
  const cross = new Vector3().crossVectors(f, d);
  const sin = cross.dot(shaft);
  return Math.atan2(sin, cos) * RAD;
}

function median(vals: number[]): number {
  if (vals.length === 0) return 0;
  const sorted = [...vals].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : 0.5 * (sorted[mid - 1] + sorted[mid]);
}

/**
 * Audits one or more mounted props (`weapon-rig/1`) played on `root` with `clip`, returning
 * structured per-prop orientation/clearance diagnostics and typed `AuditIssue` entries.
 */
export function auditMountedProps(
  root: Object3D,
  clip: AnimationClip,
  propSpecs: readonly MountedPropAuditSpec[],
  options: PropAuditOptions = {},
): PropAuditReport {
  const fps = Math.max(10, Math.min(120, options.fps ?? 30));
  const duration = Math.max(0, clip.duration);
  const frameCount = Math.max(2, Math.round(duration * fps) + 1);
  const dt = frameCount > 1 ? duration / (frameCount - 1) : 1 / fps;
  const station = options.station ?? null;
  const strict = options.strict !== false;
  const solidProxies = (station?.proxies ?? []).filter((p) => !/workpiece|billet|ingot|target/i.test(p.id));
  const defaultTarget = resolveStationTargetPoint(station);

  // Snapshot scene transforms so auditing leaves `root` untouched
  const saved = new Map<Object3D, { p: Vector3; q: Quaternion; s: Vector3 }>();
  root.traverse((o) => {
    saved.set(o, { p: o.position.clone(), q: o.quaternion.clone(), s: o.scale.clone() });
  });

  const headBone = findBoneByPatterns(root, [/^head$/i, /^mixamorig:?Head$/i]);

  interface ResolvedProp {
    spec: MountedPropAuditSpec;
    id: string;
    side: 'L' | 'R';
    role: 'strike' | 'hold' | 'aim';
    handBone: Bone;
    socketQ: Quaternion;
    socketP: Vector3;
    aimLocal: Vector3;
    faceLocal: Vector3;
    facePtInHand: Vector3;
    tipInHand: Vector3;
    pommelInHand: Vector3;
    targetPt: Vector3 | null;
    expectedNormal: Vector3;
  }

  const resolved: ResolvedProp[] = [];
  const issues: AuditIssue[] = [];

  for (const spec of propSpecs) {
    const parsed = parseSocketDocument(spec.weaponRig);
    const side: 'L' | 'R' = spec.side ?? parsed?.side ?? ((spec.weaponRig as WeaponRigSpec).side ?? 'R');
    const id = spec.id || (spec.weaponRig as WeaponRigSpec).id || `prop_${side.toLowerCase()}`;
    const role = inferPropRole(spec);
    const handPatterns =
      side === 'L'
        ? [/^hand_l$/i, /^mixamorig:?LeftHand$/i, /^left_hand$/i, /^left_wrist$/i]
        : [/^hand_r$/i, /^mixamorig:?RightHand$/i, /^right_hand$/i, /^right_wrist$/i];
    const handBone = findBoneByPatterns(root, handPatterns);
    if (!handBone) {
      issues.push({
        severity: 'warn',
        code: 'prop-hand-bone-missing',
        clip: clip.name,
        joint: side === 'L' ? 'hand_l' : 'hand_r',
        message: `Prop "${id}" (${side} hand): hand bone not found in skeleton`,
      });
      continue;
    }

    const parts = resolveWeaponParts(spec.weaponRig);
    const sock = parsed?.socket ?? (spec.weaponRig as WeaponRigSpec).socket;
    const socketP = sock ? new Vector3(...sock.position) : new Vector3(0, 0.06, 0);
    const socketQ = sock ? new Quaternion(...sock.quaternion).normalize() : new Quaternion();

    const aimArr = parts.primaryGrip?.axis ?? spec.weaponRig.aim?.axis ?? [0, 1, 0];
    const aimLocal = new Vector3(...aimArr).normalize();
    const rawFaceArr =
      parts.cuttingEdge?.dir ??
      parts.primaryGrip?.facing ??
      (spec.weaponRig.aim?.up ? [-spec.weaponRig.aim.up[0], -spec.weaponRig.aim.up[1], -spec.weaponRig.aim.up[2]] : [0, 0, 1]);
    const faceLocal = new Vector3(...rawFaceArr);
    faceLocal.addScaledVector(aimLocal, -faceLocal.dot(aimLocal));
    if (faceLocal.lengthSq() < 1e-6) {
      faceLocal.set(0, 0, 1);
      faceLocal.addScaledVector(aimLocal, -faceLocal.dot(aimLocal));
    }
    faceLocal.normalize();

    const toHand = (pt: readonly [number, number, number]): Vector3 =>
      new Vector3(pt[0], pt[1], pt[2]).applyQuaternion(socketQ).add(socketP);

    const tipArr = parts.tip?.point ?? spec.weaponRig.aim?.muzzle ?? [0, 0.35, 0];
    const facePtArr = parts.cuttingEdge?.point ?? tipArr;
    const pommelArr = parts.pommel?.point ?? [0, -0.05, 0];

    const targetPt = spec.targetPoint
      ? new Vector3(...spec.targetPoint)
      : defaultTarget
        ? defaultTarget.clone()
        : null;
    const expectedNormal = spec.expectedStrikeFaceNormal
      ? new Vector3(...spec.expectedStrikeFaceNormal).normalize()
      : new Vector3(0, -1, 0);

    resolved.push({
      spec,
      id,
      side,
      role,
      handBone,
      socketQ,
      socketP,
      aimLocal,
      faceLocal,
      facePtInHand: toHand(facePtArr),
      tipInHand: toHand(tipArr),
      pommelInHand: toHand(pommelArr),
      targetPt,
      expectedNormal,
    });
  }

  // Sample clip trajectories for every resolved prop
  interface FrameSample {
    t: number;
    handW: Vector3;
    pommelW: Vector3;
    facePtW: Vector3;
    tipW: Vector3;
    aimW: Vector3;
    faceW: Vector3;
    sideW: Vector3;
    headW: Vector3 | null;
  }

  const trajectories: FrameSample[][] = resolved.map(() => []);
  const mixer = new AnimationMixer(root);
  const action = mixer.clipAction(clip);
  action.setLoop(LoopOnce, 1);
  action.clampWhenFinished = true;
  action.play();

  const qHandW = new Quaternion();
  const qPropW = new Quaternion();
  for (let f = 0; f < frameCount; f++) {
    const t = frameCount > 1 ? (f / (frameCount - 1)) * duration : 0;
    mixer.setTime(t);
    root.updateMatrixWorld(true);
    const headW = headBone ? headBone.getWorldPosition(new Vector3()) : null;

    for (let pi = 0; pi < resolved.length; pi++) {
      const rp = resolved[pi];
      rp.handBone.getWorldQuaternion(qHandW).normalize();
      qPropW.copy(qHandW).multiply(rp.socketQ).normalize();

      const handW = rp.handBone.getWorldPosition(new Vector3());
      const pommelW = rp.pommelInHand.clone().applyMatrix4(rp.handBone.matrixWorld);
      const facePtW = rp.facePtInHand.clone().applyMatrix4(rp.handBone.matrixWorld);
      const tipW = rp.tipInHand.clone().applyMatrix4(rp.handBone.matrixWorld);
      const aimW = rp.aimLocal.clone().applyQuaternion(qPropW).normalize();
      const faceW = rp.faceLocal.clone().applyQuaternion(qPropW).normalize();
      const sideW = new Vector3().crossVectors(aimW, faceW).normalize();

      trajectories[pi].push({ t, handW, pommelW, facePtW, tipW, aimW, faceW, sideW, headW });
    }
  }
  mixer.stopAllAction();

  // Restore scene transforms
  for (const [o, st] of saved.entries()) {
    o.position.copy(st.p);
    o.quaternion.copy(st.q);
    o.scale.copy(st.s);
  }
  root.updateMatrixWorld(true);

  const propResults: MountedPropAuditResult[] = [];

  for (let pi = 0; pi < resolved.length; pi++) {
    const rp = resolved[pi];
    const frames = trajectories[pi];
    const jointLabel = `${rp.handBone.name}:${rp.id}`;

    // 1. Self-clearance against character head bone
    let minHeadClearM = Infinity;
    let worstHeadT: number | null = null;
    for (const fr of frames) {
      if (!fr.headW) continue;
      const d = Math.min(fr.facePtW.distanceTo(fr.headW), fr.tipW.distanceTo(fr.headW));
      if (d < minHeadClearM) {
        minHeadClearM = d;
        worstHeadT = fr.t;
      }
    }
    const minHeadClearanceCm = Number.isFinite(minHeadClearM) ? r1(minHeadClearM * 100) : null;
    if (minHeadClearanceCm !== null && minHeadClearanceCm < 18) {
      issues.push({
        severity: minHeadClearanceCm < 12 && strict ? 'error' : 'warn',
        code: 'prop-self-clearance',
        clip: clip.name,
        joint: jointLabel,
        message: `Prop "${rp.id}" head/tip passes within ${minHeadClearanceCm} cm of character head at t=${r3(worstHeadT ?? 0)}s (risk of temple/ear clipping; widen backswing arc)`,
      });
    }

    // 2. Station blockout collision (handle butt, hand, AND forward shaft/reins vs solid proxies like anvil_body / stump / bench)
    let maxClipM = 0;
    let worstClipProxy: string | undefined;
    let worstClipT: number | undefined;
    if (solidProxies.length > 0) {
      const shaftEnd = new Vector3();
      for (const fr of frames) {
        // Test shaft up to 85% of tip (stops short of tip/jaws so touching the top workpiece doesn't false-fire,
        // while catching tongs reins or hammer shafts slicing through the side/corner of the anvil!)
        shaftEnd.lerpVectors(fr.handW, fr.tipW, 0.85);
        for (const proxy of solidProxies) {
          const handlePen = segmentProxyPenetrationM(fr.pommelW, fr.handW, proxy);
          const shaftPen = segmentProxyPenetrationM(fr.handW, shaftEnd, proxy);
          const handPen = proxyPenetrationDepthM(fr.handW, proxy);
          const pen = Math.max(handlePen, shaftPen, handPen);
          if (pen > maxClipM) {
            maxClipM = pen;
            worstClipProxy = proxy.id;
            worstClipT = fr.t;
          }
        }
      }
    }
    const maxStationClipMm = r1(maxClipM * 1000);
    if (maxStationClipMm > 4) {
      issues.push({
        severity: maxStationClipMm > 12 && strict ? 'error' : 'warn',
        code: 'prop-handle-station-clip',
        clip: clip.name,
        joint: jointLabel,
        message: `Prop "${rp.id}" handle/hand penetrates station proxy "${worstClipProxy}" by ${maxStationClipMm} mm at t=${r3(worstClipT ?? 0)}s (grip lower on haft or raise wrist above surface)`,
      });
    }

    // 3. Fast-swing edge alignment (for striking melee tools):
    //    - On downward/impact-approaching strokes (`vel · expectedNormal > 0.8 m/s`), the striking
    //      face must lead forward (`ang <= 50°` warn / `75°` error) so backwards peen/spine strikes fail.
    //    - On rebound/recovery backswings (`vel · expectedNormal <= 0.8 m/s`), check in-plane alignment
    //      `min(ang, 180° - ang)` (`<= 45°` warn / `60°` error) so lifting a hammer vertically up does
    //      not false-fire while sideways cheek slapping is still caught!
    let worstSwingAngle: number | null = null;
    let worstSwingT: number | null = null;
    let worstSwingIsError = false;
    if (rp.role === 'strike' && frames.length >= 3) {
      for (let i = 1; i < frames.length - 1; i++) {
        const vel = frames[i + 1].facePtW.clone().sub(frames[i - 1].facePtW).divideScalar(2 * dt);
        const speed = vel.length();
        if (speed < 1.5) continue;
        // Project velocity perpendicular to shaft so pure thrust doesn't false-fire
        const velPerp = vel.clone().addScaledVector(frames[i].aimW, -vel.dot(frames[i].aimW));
        if (velPerp.length() < 1.0) continue;
        velPerp.normalize();
        const dot = Math.max(-1, Math.min(1, frames[i].faceW.dot(velPerp)));
        const signedAng = Math.acos(dot) * RAD;
        const approachingTarget = vel.dot(rp.expectedNormal) > 0.8;
        const effectiveAng = approachingTarget ? signedAng : Math.min(signedAng, 180 - signedAng);
        const errLimit = approachingTarget ? 75 : 60;
        const warnLimit = approachingTarget ? 50 : 45;
        if (effectiveAng > warnLimit && (worstSwingAngle === null || effectiveAng > worstSwingAngle)) {
          worstSwingAngle = effectiveAng;
          worstSwingT = frames[i].t;
          worstSwingIsError = effectiveAng > errLimit;
        }
      }
      if (worstSwingAngle !== null) {
        issues.push({
          severity: worstSwingIsError && strict ? 'error' : 'warn',
          code: 'prop-swing-edge-alignment',
          clip: clip.name,
          joint: jointLabel,
          message: `Prop "${rp.id}" swings sideways/backwards during fast stroke (${r1(worstSwingAngle)}° off swing plane at t=${r3(worstSwingT ?? 0)}s)`,
        });
      }
    }

    // 4. Impact-frame striking face orientation, handle pitch, and target contact (for `'strike'`)
    const impacts: PropImpactSample[] = [];
    let worstFaceAngleDeg: number | null = null;
    let suggestedRollDeg: number | null = null;
    let worstImpactShaftPitchDeg: number | null = null;
    let worstTargetDistMm: number | null = null;
    let suggestedFix: string | undefined;

    if (rp.role === 'strike') {
      const impactIndices: number[] = [];
      if (rp.spec.impactTimesSec && rp.spec.impactTimesSec.length > 0) {
        for (const it of rp.spec.impactTimesSec) {
          const idx = Math.max(0, Math.min(frames.length - 1, Math.round(it / Math.max(dt, 1e-4))));
          impactIndices.push(idx);
        }
      } else {
        // Auto-detect downward strike valleys on facePtW.y
        const ys = frames.map((fr) => fr.facePtW.y);
        const yMin = Math.min(...ys);
        const yMax = Math.max(...ys);
        if (yMax - yMin >= 0.12) {
          const lowThresh = yMin + (yMax - yMin) * 0.30;
          const minSep = Math.max(3, Math.round(0.22 * fps));
          for (let i = 1; i < frames.length - 1; i++) {
            if (ys[i] <= lowThresh && ys[i] <= ys[i - 1] && ys[i] <= ys[i + 1]) {
              const prev = impactIndices[impactIndices.length - 1];
              if (prev === undefined || i - prev >= minSep) {
                impactIndices.push(i);
              } else if (ys[i] < ys[prev]) {
                impactIndices[impactIndices.length - 1] = i;
              }
            }
          }
        }
      }

      const maxPitchWarn = rp.spec.maxImpactShaftPitchDeg ?? 25;
      const maxPitchErr = Math.max(40, maxPitchWarn + 15);
      let worstImpact: PropImpactSample | null = null;

      for (const idx of impactIndices) {
        const fr = frames[idx];
        const faceDot = Math.max(-1, Math.min(1, fr.faceW.dot(rp.expectedNormal)));
        const sideDot = Math.abs(fr.sideW.dot(rp.expectedNormal));
        const faceAngleDeg = Math.acos(faceDot) * RAD;
        const rollErr = computeRollErrorDeg(fr.aimW, fr.faceW, rp.expectedNormal);
        const shaftPitchDeg = Math.asin(Math.max(-1, Math.min(1, fr.aimW.y))) * RAD;
        const sideCheekLeading = sideDot > Math.max(0, faceDot) + 0.05;
        const backwardsLeading = faceDot < -0.25;
        const targetDistMm = rp.targetPt ? r1(fr.facePtW.distanceTo(rp.targetPt) * 1000) : null;

        const sample: PropImpactSample = {
          timeSec: r3(fr.t),
          faceAngleDeg: r1(faceAngleDeg),
          rollErrorDeg: r1(rollErr),
          shaftPitchDeg: r1(shaftPitchDeg),
          sideCheekLeading,
          backwardsLeading,
          targetDistMm,
          facePos: [r3(fr.facePtW.x), r3(fr.facePtW.y), r3(fr.facePtW.z)],
          faceNormal: [r3(fr.faceW.x), r3(fr.faceW.y), r3(fr.faceW.z)],
          shaftDir: [r3(fr.aimW.x), r3(fr.aimW.y), r3(fr.aimW.z)],
        };
        impacts.push(sample);

        if (worstFaceAngleDeg === null || sample.faceAngleDeg > worstFaceAngleDeg) {
          worstFaceAngleDeg = sample.faceAngleDeg;
          suggestedRollDeg = sample.rollErrorDeg;
          worstImpact = sample;
        }
        if (worstImpactShaftPitchDeg === null || Math.abs(sample.shaftPitchDeg) > Math.abs(worstImpactShaftPitchDeg)) {
          worstImpactShaftPitchDeg = sample.shaftPitchDeg;
        }
        if (targetDistMm !== null && (worstTargetDistMm === null || targetDistMm > worstTargetDistMm)) {
          worstTargetDistMm = targetDistMm;
        }
      }

      if (worstImpact && worstFaceAngleDeg !== null && worstFaceAngleDeg > 20) {
        const modeLabel = worstImpact.backwardsLeading
          ? 'backwards (peen/spine leading)'
          : worstImpact.sideCheekLeading
            ? 'side-cheek leading'
            : 'tilted/glancing';
        const fixHint = `--hand-pin "${rp.side}@${worstImpact.timeSec}:${rp.targetPt ? rp.targetPt.toArray().map(r3).join(',') : worstImpact.facePos.join(',')}|tip=cuttingEdge|face=${rp.expectedNormal.toArray().map(r3).join(',')}|shaft=horiz"`;
        suggestedFix = fixHint;
        issues.push({
          severity: (worstFaceAngleDeg > 35 || worstImpact.sideCheekLeading || worstImpact.backwardsLeading) && strict ? 'error' : 'warn',
          code: 'prop-strike-face-misaligned',
          clip: clip.name,
          joint: jointLabel,
          message: `Prop "${rp.id}" striking face is ${worstFaceAngleDeg}° off target normal at t=${worstImpact.timeSec}s (${modeLabel}; roll error ${worstImpact.rollErrorDeg}°, shaft pitch ${worstImpact.shaftPitchDeg}°) — orient with ${fixHint}`,
        });
      }

      if (worstImpactShaftPitchDeg !== null && Math.abs(worstImpactShaftPitchDeg) > maxPitchWarn) {
        issues.push({
          severity: Math.abs(worstImpactShaftPitchDeg) > maxPitchErr && strict ? 'error' : 'warn',
          code: 'prop-shaft-pitch-at-impact',
          clip: clip.name,
          joint: jointLabel,
          message: `Prop "${rp.id}" shaft pitch is ${worstImpactShaftPitchDeg}° from horizontal at impact (expected within ±${maxPitchWarn}° for level strike; add |shaft=horiz to --hand-pin)`,
        });
      }

      if (worstTargetDistMm !== null && worstTargetDistMm > 55) {
        issues.push({
          severity: worstTargetDistMm > 95 && strict ? 'error' : 'warn',
          code: 'prop-target-miss',
          clip: clip.name,
          joint: jointLabel,
          message: `Prop "${rp.id}" striking face misses target workpiece by ${worstTargetDistMm} mm at impact`,
        });
      }
    }

    // 5. Holding/pointing tool alignment (e.g. forging tongs aimed at anvil workpiece)
    let holdAimAngleDeg: number | null = null;
    let holdTargetDistMm: number | null = null;
    if ((rp.role === 'hold' || rp.role === 'aim') && rp.targetPt) {
      const aimAngles: number[] = [];
      const tipDists: number[] = [];
      for (const fr of frames) {
        const toTarget = rp.targetPt.clone().sub(fr.handW);
        if (toTarget.lengthSq() > 1e-6) {
          toTarget.normalize();
          const dot = Math.max(-1, Math.min(1, fr.aimW.dot(toTarget)));
          aimAngles.push(Math.acos(dot) * RAD);
        }
        tipDists.push(fr.tipW.distanceTo(rp.targetPt) * 1000);
      }
      holdAimAngleDeg = r1(median(aimAngles));
      holdTargetDistMm = r1(median(tipDists));

      if (holdAimAngleDeg > 25) {
        const fixHint = `--hand-pin "${rp.side}@0:${rp.targetPt.toArray().map(r3).join(',')}|tip=tip|shaft=to-target|hold=${r3(duration + 0.2)}"`;
        suggestedFix = fixHint;
        issues.push({
          severity: holdAimAngleDeg > 45 && strict ? 'error' : 'warn',
          code: 'prop-hold-misaligned',
          clip: clip.name,
          joint: jointLabel,
          message: `Prop "${rp.id}" points ${holdAimAngleDeg}° away from target workpiece (median tip distance ${holdTargetDistMm} mm) — aim with ${fixHint}`,
        });
      } else if (holdTargetDistMm > 85) {
        issues.push({
          severity: holdTargetDistMm > 140 && strict ? 'error' : 'warn',
          code: 'prop-target-miss',
          clip: clip.name,
          joint: jointLabel,
          message: `Prop "${rp.id}" tip sits ${holdTargetDistMm} mm from target workpiece`,
        });
      }
    }

    propResults.push({
      id: rp.id,
      side: rp.side,
      role: rp.role,
      handBone: rp.handBone.name,
      impacts,
      worstFaceAngleDeg,
      suggestedRollDeg,
      worstImpactShaftPitchDeg,
      worstSwingEdgeAngleDeg: worstSwingAngle !== null ? r1(worstSwingAngle) : null,
      worstSwingEdgeTimeSec: worstSwingT !== null ? r3(worstSwingT) : null,
      maxStationClipMm,
      worstStationClipProxy: worstClipProxy,
      worstStationClipTimeSec: worstClipT !== undefined ? r3(worstClipT) : undefined,
      minHeadClearanceCm,
      worstHeadClearanceTimeSec: worstHeadT !== null ? r3(worstHeadT) : null,
      holdAimAngleDeg,
      holdTargetDistMm,
      ...(suggestedFix ? { suggestedFix } : {}),
    });
  }

  return {
    ok: !issues.some((i) => i.severity === 'error'),
    props: propResults,
    issues,
  };
}
