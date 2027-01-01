/**
 * Node-worker RPC handlers for `motion.finish` (Shared Clip Finisher) and `motion.merge`
 * (pack multiple finished skeleton clips into one runtime GLB).
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  auditGlbAnimation,
  buildExtendedMotionMarksEntry,
  buildMotionMarksDocument,
  BUILTIN_STATION_SPECS,
  convertCharacterSceneToUe5Core82,
  exportSkeletonOnlyClipsGlb,
  extractSkeletonFromGlbScene,
  finishHumanoidClip,
  isUe5DistalFirstTwistLayout,
  loadGlbAsset,
  normalizeBakeRigProfile,
  parseSocketDocument,
  rebaseClipOntoRest,
  resolveWeaponParts,
  validateStationSpec,
  type CanonicalUe5Profile,
  type FinishHumanoidClipOptions,
  type FinishHumanoidClipSummary,
  type FootContactInterval,
  type HandTargetPin,
  type MountedPropAuditSpec,
  type MotionBakeRigProfile,
  type MotionMarksClipEntry,
  type PropCarrySpec,
  type QuatTuple,
  type StationSpec,
  type TwoHandPropLock,
  type WeaponMetadataSpec,
  type WeaponRigSpec,
} from '@asset-studio/motion';
import type { AnimationClip, Object3D, Skeleton } from 'three';
import { Quaternion, Vector3 } from 'three';

function readArrayBuffer(filePath: string): { abs: string; buffer: ArrayBuffer } {
  const abs = path.resolve(filePath);
  const buf = fs.readFileSync(abs);
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  return { abs, buffer: ab };
}

function resolveWeaponRigPartInHandLocal(
  weaponRigDoc: Record<string, unknown> | undefined,
  partKey: string,
): [number, number, number] | undefined {
  if (!weaponRigDoc) return undefined;
  const sock = weaponRigDoc.socket as { position?: number[]; quaternion?: number[]; scale?: number | number[] } | undefined;
  if (!sock?.position || sock.position.length !== 3 || !sock.quaternion || sock.quaternion.length !== 4) return undefined;
  const parts = weaponRigDoc.parts as Record<string, { point?: number[] }> | undefined;
  const aim = weaponRigDoc.aim as { muzzle?: number[] } | undefined;
  const handle = weaponRigDoc.handle as { tipLocal?: number[] } | undefined;
  let propPt: number[] | undefined;
  const k = partKey.trim().toLowerCase();
  if (k === 'cuttingedge' || k === 'edge' || k === 'face' || k === 'head') {
    propPt = parts?.cuttingEdge?.point ?? parts?.tip?.point ?? handle?.tipLocal;
  } else if (k === 'tip' || k === 'muzzle') {
    propPt = parts?.tip?.point ?? aim?.muzzle ?? handle?.tipLocal;
  } else if (parts) {
    for (const [pk, pv] of Object.entries(parts)) {
      if (pk.toLowerCase() === k && Array.isArray(pv?.point) && pv.point.length === 3) {
        propPt = pv.point;
        break;
      }
    }
  }
  if (!propPt || propPt.length !== 3) return undefined;
  const sc = Array.isArray(sock.scale)
    ? new Vector3(sock.scale[0] ?? 1, sock.scale[1] ?? 1, sock.scale[2] ?? 1)
    : typeof sock.scale === 'number' && Number.isFinite(sock.scale)
      ? new Vector3(sock.scale, sock.scale, sock.scale)
      : new Vector3(1, 1, 1);
  const p = new Vector3(propPt[0] * sc.x, propPt[1] * sc.y, propPt[2] * sc.z);
  const q = new Quaternion(sock.quaternion[0], sock.quaternion[1], sock.quaternion[2], sock.quaternion[3]).normalize();
  p.applyQuaternion(q).add(new Vector3(sock.position[0], sock.position[1], sock.position[2]));
  return [p.x, p.y, p.z];
}

function resolveWeaponRigAxesInHandLocal(
  weaponRigDoc: Record<string, unknown> | undefined,
): { shaftInHand?: [number, number, number]; faceInHand?: [number, number, number] } {
  if (!weaponRigDoc) return {};
  const sock = weaponRigDoc.socket as { quaternion?: number[] } | undefined;
  if (!sock?.quaternion || sock.quaternion.length !== 4) return {};
  const q = new Quaternion(sock.quaternion[0], sock.quaternion[1], sock.quaternion[2], sock.quaternion[3]).normalize();
  const parts = resolveWeaponParts(weaponRigDoc as Partial<WeaponRigSpec>);
  const aim = weaponRigDoc.aim as { axis?: number[]; up?: number[] } | undefined;

  const shaftArr = parts.primaryGrip?.axis ?? aim?.axis ?? [0, 1, 0];
  const shaftV = new Vector3(shaftArr[0], shaftArr[1], shaftArr[2]).normalize();
  const faceRaw =
    parts.cuttingEdge?.dir ??
    parts.primaryGrip?.facing ??
    (aim?.up ? [-aim.up[0], -aim.up[1], -aim.up[2]] : [0, 0, 1]);
  const faceV = new Vector3(faceRaw[0], faceRaw[1], faceRaw[2]);
  faceV.addScaledVector(shaftV, -faceV.dot(shaftV));
  if (faceV.lengthSq() > 1e-6) faceV.normalize();

  const sH = shaftV.clone().applyQuaternion(q).normalize();
  const fH = faceV.lengthSq() > 1e-6 ? faceV.clone().applyQuaternion(q).normalize() : null;
  return {
    shaftInHand: [sH.x, sH.y, sH.z],
    ...(fH ? { faceInHand: [fH.x, fH.y, fH.z] } : {}),
  };
}

function parseDirectionToken(raw: string): [number, number, number] | undefined {
  const s = raw.trim().toLowerCase();
  switch (s) {
    case 'down':
    case '-y':
      return [0, -1, 0];
    case 'up':
    case '+y':
    case 'y':
      return [0, 1, 0];
    case 'forward':
    case 'fwd':
    case '+z':
    case 'z':
      return [0, 0, 1];
    case 'back':
    case '-z':
      return [0, 0, -1];
    case 'left':
    case '+x':
    case 'x':
      return [1, 0, 0];
    case 'right':
    case '-x':
      return [-1, 0, 0];
  }
  const nums = raw.split(',').map(Number);
  if (nums.length === 3 && nums.every(Number.isFinite)) {
    const v = new Vector3(nums[0], nums[1], nums[2]);
    if (v.lengthSq() > 1e-8) {
      v.normalize();
      return [v.x, v.y, v.z];
    }
  }
  return undefined;
}

function parseHandPinString(
  raw: string,
  weaponRigBySide?: { L?: Record<string, unknown>; R?: Record<string, unknown> },
): HandTargetPin {
  // Format: "R@0.58:0.04,0.90,0.54|tip=cuttingEdge|face=down|shaft=horiz|in=0.22|hold=0.04|out=0.24|w=1|ow=1|pw=1"
  const parts = raw.split('|').map((s) => s.trim()).filter(Boolean);
  const head = parts[0] ?? '';
  const m = /^([LRlr])@([0-9.]+):([-0-9.]+),([-0-9.]+),([-0-9.]+)$/.exec(head);
  if (!m) {
    throw new Error(
      `Invalid --hand-pin "${raw}" (expected R@0.58:x,y,z[|tip=tx,ty,tz|cuttingEdge][|face=down|nx,ny,nz][|shaft=horiz|to-target|ax,ay,az][|in=0.22][|hold=0.04][|out=0.24][|w=1][|ow=1][|pw=1])`,
    );
  }
  const side: 'L' | 'R' = m[1].toUpperCase() === 'L' ? 'L' : 'R';
  const weaponRigDoc = weaponRigBySide?.[side] ?? weaponRigBySide?.R ?? weaponRigBySide?.L;
  const pin: HandTargetPin = {
    side,
    timeSec: Number(m[2]),
    target: [Number(m[3]), Number(m[4]), Number(m[5])],
  };
  for (let i = 1; i < parts.length; i++) {
    const [k, v] = parts[i].split('=');
    if (!k || v === undefined) continue;
    const key = k.trim().toLowerCase();
    if (key === 'tip') {
      const nums = v.split(',').map(Number);
      if (nums.length === 3 && nums.every(Number.isFinite)) {
        pin.toolTipLocal = [nums[0], nums[1], nums[2]];
      } else {
        const resolved = resolveWeaponRigPartInHandLocal(weaponRigDoc, v);
        if (resolved) pin.toolTipLocal = resolved;
      }
    } else if (key === 'face' || key === 'edge') {
      const dir = parseDirectionToken(v);
      if (dir) pin.targetFaceWorld = dir;
    } else if (key === 'shaft' || key === 'aim') {
      const low = v.trim().toLowerCase();
      if (low === 'horiz' || low === 'horizontal' || low === 'level') {
        pin.targetShaftWorld = 'horiz';
      } else if (low === 'to-target' || low === 'target' || low === 'point') {
        pin.targetShaftWorld = 'to-target';
      } else {
        const dir = parseDirectionToken(v);
        if (dir) pin.targetShaftWorld = dir;
      }
    } else if (key === 'plane' || key === 'swing-plane') {
      const low = v.trim().toLowerCase();
      if (low === 'vertical' || low === 'vert' || low === 'sagittal') {
        pin.targetPlaneNormalWorld = 'vertical';
      } else {
        const dir = parseDirectionToken(v);
        if (dir) pin.targetPlaneNormalWorld = dir;
      }
    } else if (key === 'in') {
      pin.easeInSec = Number(v);
    } else if (key === 'hold') {
      pin.holdSec = Number(v);
    } else if (key === 'out') {
      pin.easeOutSec = Number(v);
    } else if (key === 'w' || key === 'weight') {
      pin.weight = Number(v);
    } else if (key === 'ow' || key === 'orient-weight') {
      pin.orientWeight = Number(v);
    } else if (key === 'pw' || key === 'pos-weight') {
      pin.positionWeight = Number(v);
    }
  }
  if (pin.targetFaceWorld || pin.targetShaftWorld || pin.targetPlaneNormalWorld) {
    const axes = resolveWeaponRigAxesInHandLocal(weaponRigDoc);
    if (axes.shaftInHand && !pin.toolShaftInHandLocal) pin.toolShaftInHandLocal = axes.shaftInHand;
    if (axes.faceInHand && !pin.toolFaceInHandLocal) pin.toolFaceInHandLocal = axes.faceInHand;
  }
  return pin;
}

function parseTwoHandLockString(raw: string): TwoHandPropLock {
  // Format: "R:0.72..1.80" or "R:0.72..1.80|ref=0.80|blend=0.14" or "0.72..1.80"
  const parts = raw.split('|').map((s) => s.trim()).filter(Boolean);
  const head = parts[0] ?? '';
  let primarySide: 'L' | 'R' = 'R';
  let spanStr = head;
  if (/^[LRlr]:/.test(head)) {
    primarySide = head[0].toUpperCase() === 'L' ? 'L' : 'R';
    spanStr = head.slice(2);
  }
  const range = spanStr.split('..').map((s) => s.trim());
  const lock: TwoHandPropLock = {
    primarySide,
    startSec: range[0] ? Number(range[0]) : 0,
    ...(range[1] ? { endSec: Number(range[1]) } : {}),
  };
  for (let i = 1; i < parts.length; i++) {
    const [k, v] = parts[i].split('=');
    if (!k || v === undefined) continue;
    const key = k.trim().toLowerCase();
    if (key === 'ref') lock.referenceTimeSec = Number(v);
    else if (key === 'blend') lock.blendSec = Number(v);
    else if (key === 'offset') {
      const nums = v.split(',').map(Number);
      if (nums.length === 3 && nums.every(Number.isFinite)) lock.offHandInPrimaryLocal = [nums[0], nums[1], nums[2]];
    }
  }
  return lock;
}

function parsePropCarryString(raw: string, station?: StationSpec): PropCarrySpec {
  // Format: "box:0.44,0.36,0.38@0,0.18,0.48|grab=0.78|lift=0.94..1.66|carry=0,0.92,0.34|pad=0.035|in=0.30"
  // Or omit "box:..." when `--station crate_2h` supplies the proxy box!
  const parts = raw.split('|').map((s) => s.trim()).filter(Boolean);
  const firstProxy = station?.proxies?.find((p) => p.shape === 'box');
  let boxSize: [number, number, number] = firstProxy
    ? [firstProxy.size[0], firstProxy.size[1], firstProxy.size[2]]
    : [0.44, 0.36, 0.38];
  let boxCenter: [number, number, number] = firstProxy
    ? [firstProxy.center[0], firstProxy.center[1], firstProxy.center[2]]
    : [0, 0.18, 0.50];
  let carryCenter: [number, number, number] = [0, 0.92, 0.34];
  let grabSec = 0.78;
  let liftStartSec: number | undefined;
  let liftEndSec: number | undefined;
  let approachSec: number | undefined;
  let sidePadM: number | undefined;
  let gripYOffsetM: number | undefined;
  let completeStand = true;
  let orientPalmsInward = true;

  for (const part of parts) {
    if (part.startsWith('box:')) {
      const rest = part.slice(4);
      const [szStr, atStr] = rest.split('@');
      if (szStr) {
        const sz = szStr.split(',').map(Number);
        if (sz.length === 3 && sz.every(Number.isFinite)) boxSize = [sz[0], sz[1], sz[2]];
      }
      if (atStr) {
        const at = atStr.split(',').map(Number);
        if (at.length === 3 && at.every(Number.isFinite)) boxCenter = [at[0], at[1], at[2]];
      }
      continue;
    }
    const [k, v] = part.split('=');
    if (!k || v === undefined) continue;
    const key = k.trim().toLowerCase();
    if (key === 'grab') grabSec = Number(v);
    else if (key === 'lift') {
      const [a, b] = v.split('..').map((s) => s.trim());
      if (a) liftStartSec = Number(a);
      if (b) liftEndSec = Number(b);
    } else if (key === 'carry') {
      const c = v.split(',').map(Number);
      if (c.length === 3 && c.every(Number.isFinite)) carryCenter = [c[0], c[1], c[2]];
    } else if (key === 'pad') sidePadM = Number(v);
    else if (key === 'in' || key === 'approach') approachSec = Number(v);
    else if (key === 'gy' || key === 'yoff') gripYOffsetM = Number(v);
    else if (key === 'stand') completeStand = v !== 'false' && v !== '0';
    else if (key === 'palms') orientPalmsInward = v !== 'false' && v !== '0';
  }

  return {
    boxSize,
    boxCenter,
    carryCenter,
    grabSec,
    ...(liftStartSec !== undefined ? { liftStartSec } : {}),
    ...(liftEndSec !== undefined ? { liftEndSec } : {}),
    ...(approachSec !== undefined ? { approachSec } : {}),
    ...(sidePadM !== undefined ? { sidePadM } : {}),
    ...(gripYOffsetM !== undefined ? { gripYOffsetM } : {}),
    completeStand,
    orientPalmsInward,
  };
}

export async function runMotionFinishRpc(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const inGlb = typeof params.inGlb === 'string' ? params.inGlb.trim() : '';
  const outPath = typeof params.out === 'string' ? params.out.trim() : '';
  if (!inGlb) throw new Error('motion.finish requires params.inGlb');
  if (!outPath) throw new Error('motion.finish requires params.out');

  const { abs: inAbs, buffer: inBuf } = readArrayBuffer(inGlb);
  const loaded = await loadGlbAsset(inBuf, { skipTextures: true });
  const extracted = extractSkeletonFromGlbScene(loaded.scene, loaded.skeletons, loaded.animations);
  if (!extracted) throw new Error(`motion.finish: ${inAbs} contains no articulated skeleton`);
  if (loaded.animations.length === 0) throw new Error(`motion.finish: ${inAbs} contains no animation clips`);

  const clipFilter = typeof params.clip === 'string' ? params.clip.trim() : '';
  const chosenClips: AnimationClip[] = clipFilter
    ? loaded.animations.filter((c) => c.name.toLowerCase() === clipFilter.toLowerCase())
    : loaded.animations;
  if (chosenClips.length === 0) {
    throw new Error(
      `motion.finish: clip "${clipFilter}" not found in ${inAbs} (available: ${loaded.animations.map((c) => c.name).join(', ')})`,
    );
  }

  const fps = typeof params.fps === 'number' && params.fps > 0 ? params.fps : 30;
  const rigProfile: MotionBakeRigProfile = normalizeBakeRigProfile(
    typeof params.rig === 'string' && params.rig.trim() ? params.rig.trim() : 'mpfb-123',
  );
  if (rigProfile === 'fp-view-68') {
    throw new Error('motion.finish works on full characters. Author first-person clips as motion-spec/1 and bake them with --rig fp-view-68');
  }
  const loop = params.loop === true;

  let refBuf: ArrayBuffer | undefined;
  let targetRoot: Object3D = loaded.scene;
  let targetSkeleton: Skeleton = extracted.skeleton;
  let referenceSkeleton: Skeleton | undefined;
  if (typeof params.referenceRig === 'string' && params.referenceRig.trim()) {
    const refLoaded = readArrayBuffer(params.referenceRig.trim());
    refBuf = refLoaded.buffer;
    const refAsset = await loadGlbAsset(refBuf, { skipTextures: true });
    const refSkel = extractSkeletonFromGlbScene(refAsset.scene, refAsset.skeletons, refAsset.animations);
    if (!refSkel) throw new Error(`motion.finish: --reference-rig ${refLoaded.abs} has no skeleton`);
    if (rigProfile === 'ue5-core-82' || rigProfile === 'ue5-fps-72') {
      const refMap = new Map(refSkel.skeleton.bones.map((b) => [b.name, b]));
      const refIsUe5 = refMap.has('spine_05') && refMap.has('neck_02') && isUe5DistalFirstTwistLayout(refMap);
      if (!refIsUe5) {
        const conv = convertCharacterSceneToUe5Core82(refAsset.scene, { profile: rigProfile as CanonicalUe5Profile });
        targetRoot = conv.root;
        targetSkeleton = conv.skeleton;
        referenceSkeleton = conv.skeleton;
        refBuf = undefined;
      } else {
        targetRoot = refAsset.scene;
        targetSkeleton = refSkel.skeleton;
        referenceSkeleton = refSkel.skeleton;
      }
    } else {
      targetRoot = refAsset.scene;
      targetSkeleton = refSkel.skeleton;
      referenceSkeleton = refSkel.skeleton;
    }
  }

  // Optional finger grip lock (`weapon-rig/1`): supports comma-separated paths or `fingerRigLPath`
  // so both right (e.g. hammer) and left (e.g. tongs) hands can be locked simultaneously.
  let fingerQuaternions: Record<string, QuatTuple> | undefined;
  const weaponRigBySide: { L?: Record<string, unknown>; R?: Record<string, unknown> } = {};
  const mountedPropAudits: MountedPropAuditSpec[] = [];
  const loadRigEntry = (rawPath: unknown, lockFingers: boolean, forcedSide?: 'L' | 'R') => {
    if (typeof rawPath !== 'string' || !rawPath.trim()) return;
    for (const fp of rawPath.split(',').map((s) => s.trim()).filter(Boolean)) {
      const doc = JSON.parse(fs.readFileSync(path.resolve(fp), 'utf8')) as Record<string, unknown>;
      const parsedWr = parseSocketDocument(doc);
      const side: 'L' | 'R' =
        forcedSide ?? (parsedWr?.side === 'L' || String(doc.side ?? '').toUpperCase() === 'L' ? 'L' : 'R');
      weaponRigBySide[side] = doc;
      if (!mountedPropAudits.some((p) => p.side === side)) {
        mountedPropAudits.push({ side, weaponRig: doc as Partial<WeaponRigSpec> | WeaponMetadataSpec });
      }
      if (lockFingers && parsedWr?.fingerQuaternions) {
        fingerQuaternions = {
          ...(fingerQuaternions ?? {}),
          ...(parsedWr.fingerQuaternions as Record<string, QuatTuple>),
        };
      }
    }
  };
  loadRigEntry(params.fingerRigPath, true);
  loadRigEntry(params.fingerRigLPath, true, 'L');
  loadRigEntry(params.weaponRigPath, false);
  loadRigEntry(params.weaponRigLPath, false, 'L');

  // Optional station spec
  let stationSpec: StationSpec | undefined;
  if (typeof params.stationPath === 'string' && params.stationPath.trim()) {
    const rawSt = params.stationPath.trim();
    if (BUILTIN_STATION_SPECS[rawSt]) {
      stationSpec = BUILTIN_STATION_SPECS[rawSt];
    } else {
      const parsedSt = validateStationSpec(JSON.parse(fs.readFileSync(path.resolve(rawSt), 'utf8')));
      if (!parsedSt.ok || !parsedSt.spec) {
        throw new Error(`motion.finish: invalid station spec ${rawSt}: ${parsedSt.errors.join('; ')}`);
      }
      stationSpec = parsedSt.spec;
    }
  }

  // Optional existing marks sidecar (auto-read if beside inGlb)
  let existingMarksDoc: { clips?: MotionMarksClipEntry[] } | undefined;
  const marksPath =
    typeof params.marksPath === 'string' && params.marksPath.trim()
      ? path.resolve(params.marksPath.trim())
      : inAbs.replace(/\.glb$/i, '.marks.json');
  if (fs.existsSync(marksPath)) {
    try {
      existingMarksDoc = JSON.parse(fs.readFileSync(marksPath, 'utf8')) as { clips?: MotionMarksClipEntry[] };
    } catch {
      existingMarksDoc = undefined;
    }
  }

  // Parse explicit hand pins & 2-hand lock
  const handPins: HandTargetPin[] = [];
  if (Array.isArray(params.handPins)) {
    for (const item of params.handPins) {
      if (typeof item === 'string' && item.trim()) handPins.push(parseHandPinString(item.trim(), weaponRigBySide));
      else if (item && typeof item === 'object') handPins.push(item as HandTargetPin);
    }
  }
  let twoHandLock: TwoHandPropLock | undefined;
  if (typeof params.twoHandLock === 'string' && params.twoHandLock.trim()) {
    twoHandLock = parseTwoHandLockString(params.twoHandLock.trim());
  } else if (params.twoHandLock && typeof params.twoHandLock === 'object') {
    twoHandLock = params.twoHandLock as TwoHandPropLock;
  }
  let propCarry: PropCarrySpec | undefined;
  if (typeof params.propCarry === 'string' && params.propCarry.trim()) {
    propCarry = parsePropCarryString(params.propCarry.trim(), stationSpec);
  } else if (params.propCarry && typeof params.propCarry === 'object') {
    propCarry = params.propCarry as PropCarrySpec;
  }
  let rootOffset: [number, number, number] | undefined;
  if (typeof params.rootOffset === 'string' && params.rootOffset.trim()) {
    const nums = params.rootOffset.trim().split(',').map(Number);
    if (nums.length === 3 && nums.every(Number.isFinite)) {
      rootOffset = [nums[0], nums[1], nums[2]];
    }
  } else if (Array.isArray(params.rootOffset) && params.rootOffset.length === 3) {
    const nums = params.rootOffset.map(Number);
    if (nums.every(Number.isFinite)) rootOffset = [nums[0], nums[1], nums[2]];
  }

  const beforeAudit = await auditGlbAnimation(inBuf, {
    targetRig: rigProfile,
    fps,
    loop,
    referenceGlbBuffer: refBuf,
    clipName: clipFilter || undefined,
  });

  const finishedClips: AnimationClip[] = [];
  const summaries: FinishHumanoidClipSummary[] = [];

  for (const clip of chosenClips) {
    const existingEntry = existingMarksDoc?.clips?.find(
      (c) => c.name.toLowerCase() === clip.name.toLowerCase() || c.id.toLowerCase() === clip.name.toLowerCase(),
    );
    const useExplicitContacts = params.useMarksContacts === true && existingEntry?.footContacts;
    const opts: FinishHumanoidClipOptions = {
      fps,
      clipName: typeof params.rename === 'string' && params.rename.trim() && chosenClips.length === 1 ? params.rename.trim() : clip.name,
      loop,
      loopBlendSec: typeof params.loopBlendSec === 'number' && params.loopBlendSec > 0 ? params.loopBlendSec : undefined,
      loopTravelMode:
        params.loopTravelMode === 'in_place' || params.loopTravelMode === 'locomotion' || params.loopTravelMode === 'auto'
          ? params.loopTravelMode
          : 'auto',
      hubIn: typeof params.hubIn === 'string' && params.hubIn.trim() ? params.hubIn.trim() : undefined,
      hubOut: typeof params.hubOut === 'string' && params.hubOut.trim() ? params.hubOut.trim() : undefined,
      hubBlendSec: typeof params.hubBlendSec === 'number' && params.hubBlendSec > 0 ? params.hubBlendSec : undefined,
      hubSnapFingers: params.hubSnapFingers === true,
      hubSnapLegs: params.hubSnapLegs === true,
      legStretch: typeof params.legStretch === 'number' && params.legStretch > 0 ? Math.min(0.999, params.legStretch) : undefined,
      pinFeet: params.pinFeet !== false,
      footContacts: useExplicitContacts
        ? (existingEntry!.footContacts as { left?: FootContactInterval[]; right?: FootContactInterval[] })
        : undefined,
      handPins: handPins.length > 0 ? handPins : undefined,
      twoHandLock,
      propCarry,
      rootOffset,
      fingerQuaternions,
      upperBodyOnly: params.upperBody === true ? true : undefined,
    };

    // A clip that was made on another body lies differently at rest, and would tip this one over.
    const own = referenceSkeleton ? rebaseClipOntoRest(clip, extracted.skeleton, targetSkeleton, fps) : clip;
    const res = finishHumanoidClip(targetRoot, targetSkeleton, own, opts);
    finishedClips.push(res.clip);
    summaries.push(res.summary);
  }

  const outGlb = await exportSkeletonOnlyClipsGlb(
    targetSkeleton,
    finishedClips.map((clip) => ({ clip })),
    {
      rig: rigProfile,
      fps,
      referenceSkeleton: referenceSkeleton ?? targetSkeleton,
      assetExtras: {
        sourceFile: path.basename(inAbs),
        finished: true,
        ...(loop ? { loop: true } : {}),
        ...(params.hubIn ? { hubIn: String(params.hubIn) } : {}),
        ...(params.hubOut ? { hubOut: String(params.hubOut) } : {}),
      },
    },
  );

  const outAbs = path.resolve(outPath);
  fs.mkdirSync(path.dirname(outAbs), { recursive: true });
  fs.writeFileSync(outAbs, Buffer.from(outGlb));

  const afterAudit = await auditGlbAnimation(outGlb, {
    targetRig: rigProfile,
    fps,
    loop,
    referenceGlbBuffer: refBuf,
    ...(mountedPropAudits.length > 0 ? { props: mountedPropAudits } : {}),
    ...(stationSpec ? { station: stationSpec } : {}),
  });

  let marksOut: string | undefined;
  if (params.writeMarks !== false) {
    const entries: MotionMarksClipEntry[] = finishedClips.map((clip, i) => {
      const existingEntry = existingMarksDoc?.clips?.find(
        (c) => c.name.toLowerCase() === clip.name.toLowerCase(),
      );
      const aClip = afterAudit.clips[i];
      const entry = buildExtendedMotionMarksEntry({
        id: existingEntry?.id ?? clip.name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, ''),
        name: clip.name,
        duration: clip.duration,
        station: stationSpec,
        humanoidAudit: aClip?.humanoid,
        streamFootContacts: aClip?.humanoid?.foot?.footContacts ?? existingEntry?.footContacts,
      });
      if (existingEntry?.marks) entry.marks = existingEntry.marks;
      if (existingEntry?.events) entry.events = existingEntry.events;
      const hubInVal = (summaries[i].hubInApplied as MotionMarksClipEntry['hubIn']) ?? existingEntry?.hubIn;
      const hubOutVal = (summaries[i].hubOutApplied as MotionMarksClipEntry['hubOut']) ?? existingEntry?.hubOut;
      if (hubInVal) entry.hubIn = hubInVal;
      if (hubOutVal) entry.hubOut = hubOutVal;
      return entry;
    });
    const doc = buildMotionMarksDocument(rigProfile, entries);
    marksOut = outAbs.replace(/\.glb$/i, '.marks.json');
    fs.writeFileSync(marksOut, JSON.stringify(doc, null, 2) + '\n', 'utf8');
  }

  return {
    ok: afterAudit.ok,
    inGlb: inAbs,
    out: outAbs,
    marksOut,
    rig: rigProfile,
    bytes: outGlb.byteLength,
    summaries,
    beforeAudit,
    afterAudit,
  };
}

/**
 * Merges multiple skeleton-only clip GLBs sharing a fitted target skeleton into a single multi-clip
 * pack GLB (ideal for feeding `studio motion critique --sequence` or exporting village animation packs).
 */
export async function runMotionMergeRpc(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const inputs = Array.isArray(params.inputs)
    ? params.inputs.map((x) => String(x).trim()).filter(Boolean)
    : [];
  const outPath = typeof params.out === 'string' ? params.out.trim() : '';
  if (inputs.length === 0) throw new Error('motion.merge requires one or more input GLBs');
  if (!outPath) throw new Error('motion.merge requires params.out');

  const fps = typeof params.fps === 'number' && params.fps > 0 ? params.fps : 30;
  const rigProfile: MotionBakeRigProfile = normalizeBakeRigProfile(
    typeof params.rig === 'string' && params.rig.trim() ? params.rig.trim() : 'ue5-core-82',
  );

  let targetSkeleton: Skeleton | undefined;
  let preservedFirstPersonExtras: Record<string, unknown> | undefined;
  if (typeof params.referenceRig === 'string' && params.referenceRig.trim()) {
    const refLoaded = readArrayBuffer(params.referenceRig.trim());
    const refAsset = await loadGlbAsset(refLoaded.buffer, { skipTextures: true });
    const refSkel = extractSkeletonFromGlbScene(refAsset.scene, refAsset.skeletons, refAsset.animations);
    if (!refSkel) throw new Error(`motion.merge: --reference-rig ${refLoaded.abs} has no skeleton`);
    targetSkeleton = refSkel.skeleton;
    const refEx = refAsset.asset?.extras as Record<string, unknown> | undefined;
    if (refEx?.firstPerson && typeof refEx.firstPerson === 'object') {
      preservedFirstPersonExtras = structuredClone(refEx.firstPerson as Record<string, unknown>);
    }
  }

  const allClips: Array<{ clip: AnimationClip }> = [];
  const seenNames = new Set<string>();
  const marksEntries: MotionMarksClipEntry[] = [];

  for (const inp of inputs) {
    // Allow optional "path.glb=ClipName" alias syntax
    const eqIdx = inp.lastIndexOf('=');
    const filePart = eqIdx > 0 && !fs.existsSync(inp) ? inp.slice(0, eqIdx) : inp;
    const renamePart = eqIdx > 0 && !fs.existsSync(inp) ? inp.slice(eqIdx + 1).trim() : '';

    const { abs, buffer } = readArrayBuffer(filePart);
    const loaded = await loadGlbAsset(buffer, { skipTextures: true });
    if (!targetSkeleton) {
      const ex = extractSkeletonFromGlbScene(loaded.scene, loaded.skeletons, loaded.animations);
      if (ex) targetSkeleton = ex.skeleton;
    }
    if (rigProfile === 'fp-view-68') {
      const inEx = loaded.asset?.extras as Record<string, unknown> | undefined;
      if (inEx?.firstPerson && typeof inEx.firstPerson === 'object') {
        const fpIn = inEx.firstPerson as Record<string, unknown>;
        preservedFirstPersonExtras = {
          ...(preservedFirstPersonExtras ?? {}),
          ...fpIn,
        };
      }
    }

    const sidecarPath = abs.replace(/\.glb$/i, '.marks.json');
    let sidecarClips: MotionMarksClipEntry[] = [];
    if (fs.existsSync(sidecarPath)) {
      try {
        const doc = JSON.parse(fs.readFileSync(sidecarPath, 'utf8')) as { clips?: MotionMarksClipEntry[] };
        if (Array.isArray(doc.clips)) sidecarClips = doc.clips;
      } catch {
        // ignore malformed sidecar
      }
    }

    for (let i = 0; i < loaded.animations.length; i++) {
      const c = loaded.animations[i].clone();
      if (renamePart && loaded.animations.length === 1) c.name = renamePart;
      let unique = c.name;
      let k = 2;
      while (seenNames.has(unique)) {
        unique = `${c.name}_${k++}`;
      }
      c.name = unique;
      seenNames.add(unique);
      allClips.push({ clip: c });

      const matchedMark = sidecarClips[i] ?? sidecarClips.find((m) => m.name === loaded.animations[i].name);
      if (matchedMark) {
        marksEntries.push({ ...matchedMark, name: unique });
      }
    }
  }

  if (!targetSkeleton) throw new Error('motion.merge: no skeleton found in reference rig or inputs');
  if (allClips.length === 0) throw new Error('motion.merge: no animation clips found in inputs');

  const outGlb = await exportSkeletonOnlyClipsGlb(targetSkeleton, allClips, {
    rig: rigProfile,
    fps,
    referenceSkeleton: targetSkeleton,
    assetExtras: {
      mergedCount: allClips.length,
      ...(rigProfile === 'fp-view-68' ? { contractVersion: 'first-person-v1' } : {}),
      ...(rigProfile === 'ue5-core-82' ? { contractVersion: 'humanoid-v2' } : {}),
      ...(preservedFirstPersonExtras ? { firstPerson: preservedFirstPersonExtras } : {}),
    },
  });

  const outAbs = path.resolve(outPath);
  fs.mkdirSync(path.dirname(outAbs), { recursive: true });
  fs.writeFileSync(outAbs, Buffer.from(outGlb));

  let marksOut: string | undefined;
  if (marksEntries.length > 0) {
    marksOut = outAbs.replace(/\.glb$/i, '.marks.json');
    fs.writeFileSync(marksOut, JSON.stringify(buildMotionMarksDocument(rigProfile, marksEntries), null, 2) + '\n', 'utf8');
  }

  return {
    ok: true,
    out: outAbs,
    marksOut,
    rig: rigProfile,
    bytes: outGlb.byteLength,
    clips: allClips.map((e) => ({ name: e.clip.name, duration: Math.round(e.clip.duration * 1000) / 1000 })),
  };
}
