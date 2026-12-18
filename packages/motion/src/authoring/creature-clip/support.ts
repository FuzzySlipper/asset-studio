/**
 * Shared support-height derivation, conformant skeleton builder, contract 2-bone IK solver,
 * manifest builder, and direct zero-retarget GLB exporter for authored Paracritter clips.
 */
import {
  AnimationClip,
  Bone,
  Group,
  Matrix4,
  Quaternion,
  QuaternionKeyframeTrack,
  Skeleton,
  Vector3,
  type Object3D,
} from 'three';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import {
  measureCreatureBodyScaleM,
} from '../creature-audit.js';
import { patchGlbExtras } from '../fps-rig.js';
import {
  isKnownProfileBone,
  resolveLegRuntimeIk,
  resolveRigProfile,
  type CreatureFamilyId,
  type FootStyleId,
  type ResolvedLegIk,
  type RigProfileDefinition,
} from '../rig-registry.js';
import {
  PARACRITTER_MANIFEST_SCHEMA,
  type CanonicalBoneSpec,
  type CreatureBakedClipInfo,
  type CreatureManifestClipEntry,
  type CreaturePostureMode,
  type CreatureSupportMetrics,
  type ParacritterManifest,
} from './types.js';

const r4 = (n: number) => {
  const v = Math.round(n * 10000) / 10000;
  return Object.is(v, -0) ? 0 : v;
};
const r3 = (n: number) => {
  const v = Math.round(n * 1000) / 1000;
  return Object.is(v, -0) ? 0 : v;
};

/**
 * Contract bone local frame (`+Y` along bone head->tail, `+X` closest to world `+X`, `+Z = X x Y`).
 * Identical to `creature-v1` and `creature-retarget.ts` so authored clips have zero rest divergence.
 */
export function buildContractBoneWorldQuat(head: Vector3, tail: Vector3): Quaternion {
  const yAxis = tail.clone().sub(head);
  if (yAxis.lengthSq() < 1e-8) yAxis.set(0, 1, 0);
  else yAxis.normalize();

  const refX = Math.abs(yAxis.x) < 0.92 ? new Vector3(1, 0, 0) : new Vector3(0, 0, 1);
  const xAxis = refX.clone().addScaledVector(yAxis, -refX.dot(yAxis));
  if (xAxis.lengthSq() < 1e-8) xAxis.set(1, 0, 0);
  else xAxis.normalize();

  const zAxis = new Vector3().crossVectors(xAxis, yAxis).normalize();
  xAxis.crossVectors(yAxis, zAxis).normalize();

  const m = new Matrix4().makeBasis(xAxis, yAxis, zAxis);
  return new Quaternion().setFromRotationMatrix(m).normalize();
}

/**
 * Infers foot style (`unguligrade` | `plantigrade` | `digitigrade` | `graviportal`) from a
 * rest-pose creature skeleton when not explicitly provided.
 */
export function inferCreatureFootStyle(
  profile: RigProfileDefinition,
  bones: readonly Bone[],
  override?: FootStyleId,
): FootStyleId {
  if (override) return override;
  const byName = new Map(bones.map((b) => [b.name, b]));
  if (
    byName.has('front_hoof_l') ||
    byName.has('front_hoof_r') ||
    byName.has('hind_hoof_l') ||
    byName.has('hind_hoof_r')
  ) {
    return 'unguligrade';
  }
  const fMeta = byName.get('front_metacarpus_l');
  const fPaw = byName.get('front_paw_l');
  const hMeta = byName.get('hind_metatarsus_l');
  const hPaw = byName.get('hind_paw_l');
  if (fMeta && fPaw && hMeta && hPaw) {
    const p0 = new Vector3();
    const p1 = new Vector3();
    fMeta.getWorldPosition(p0);
    fPaw.getWorldPosition(p1);
    const fLen = p0.distanceTo(p1);
    const fSlope = fLen > 1e-4 ? Math.abs(p0.y - p1.y) / fLen : 1;
    hMeta.getWorldPosition(p0);
    hPaw.getWorldPosition(p1);
    const hLen = p0.distanceTo(p1);
    const hSlope = hLen > 1e-4 ? Math.abs(p0.y - p1.y) / hLen : 1;
    if (fSlope < 0.4 && hSlope < 0.4 && p0.y < 0.16) {
      return 'plantigrade';
    }
  }
  return profile.supportedFootStyles?.[0] ?? 'digitigrade';
}

/**
 * Derives creature support metrics strictly from rest-pose support reference bones (`pelvis`, `chest`)
 * above mean rest feet — never from a tail-inclusive bounding box (per `image-to-3dlab` / `#11907`).
 */
export function measureCreatureSupportMetrics(
  profile: RigProfileDefinition,
  bones: readonly Bone[],
  footStyleOverride?: FootStyleId,
): CreatureSupportMetrics {
  const boneByName = new Map<string, Bone>();
  for (const b of bones) boneByName.set(b.name, b);
  const presentSet = new Set(boneByName.keys());
  const footStyle = inferCreatureFootStyle(profile, bones, footStyleOverride);

  const resolvedIkLegs: ResolvedLegIk[] = [];
  const restContactByLeg: Record<string, [number, number, number]> = {};
  const footYs: number[] = [];
  const foreZs: number[] = [];
  const hindZs: number[] = [];
  const radialZs: number[] = [];
  const pTmp = new Vector3();

  for (const leg of profile.ikLegs) {
    const presentChain = leg.bones.filter((bn) => boneByName.has(bn));
    if (leg.kind === 'radial' && presentChain.length < 2) continue;
    const ik = resolveLegRuntimeIk(leg, footStyle, presentSet);
    if (!ik) continue;
    resolvedIkLegs.push(ik);
    const contactBone =
      boneByName.get(leg.leaf) ?? boneByName.get(ik.groundContactBone) ?? boneByName.get(ik.chain[2]);
    if (contactBone) {
      contactBone.getWorldPosition(pTmp);
      restContactByLeg[ik.legId] = [r4(pTmp.x), r4(pTmp.y), r4(pTmp.z)];
      footYs.push(pTmp.y);
      if (leg.kind === 'fore') foreZs.push(pTmp.z);
      else if (leg.kind === 'hind') hindZs.push(pTmp.z);
      else radialZs.push(pTmp.z);
    }
  }

  const meanOf = (vals: number[]): number | null =>
    vals.length > 0 ? vals.reduce((a, b) => a + b, 0) / vals.length : null;

  const meanFootY = meanOf(footYs) ?? 0;

  // Support height: strictly mean Y of `profile.supportReferenceBones` (pelvis/chest) minus mean foot Y.
  // Never uses tail or full-skeleton bounding boxes!
  const supportYs: number[] = [];
  const refNames =
    profile.supportReferenceBones && profile.supportReferenceBones.length > 0
      ? profile.supportReferenceBones
      : [profile.primaryRoot];
  for (const rn of refNames) {
    const b = boneByName.get(rn);
    if (b) {
      b.getWorldPosition(pTmp);
      supportYs.push(pTmp.y);
    }
  }
  const meanSupportY = meanOf(supportYs) ?? meanFootY;
  const supportHeightMetres = r4(Math.max(0, meanSupportY - meanFootY));

  const meanLegLengthMetres = measureCreatureBodyScaleM(profile, bones);

  let foreMetres: number | null = null;
  let hindMetres: number | null = null;
  let originZMidMetres: number | null = null;

  if (profile.contactLayout === 'fore_hind') {
    foreMetres = meanOf(foreZs);
    hindMetres = meanOf(hindZs);
    if (foreMetres !== null && hindMetres !== null) {
      originZMidMetres = 0.5 * (foreMetres + hindMetres);
    }
  } else if (profile.contactLayout === 'bipedal_hind') {
    hindMetres = meanOf(hindZs);
    foreMetres = hindMetres;
    originZMidMetres = hindMetres;
  } else if (profile.contactLayout === 'radial' && radialZs.length > 0) {
    foreMetres = Math.max(...radialZs);
    hindMetres = Math.min(...radialZs);
    originZMidMetres = 0.5 * (foreMetres + hindMetres);
  } else {
    const anchor = boneByName.get(profile.primaryRoot);
    if (anchor) {
      anchor.getWorldPosition(pTmp);
      originZMidMetres = pTmp.z;
    }
  }

  return {
    supportHeightMetres,
    meanLegLengthMetres,
    foreMetres: foreMetres !== null ? r4(foreMetres) : null,
    hindMetres: hindMetres !== null ? r4(hindMetres) : null,
    originZMidMetres: originZMidMetres !== null ? r4(originZMidMetres) : null,
    meanFootYMetres: r4(meanFootY),
    restContactByLeg,
    resolvedIkLegs,
  };
}

/**
 * Instantiates a conformant `#11905` Three.js `Group` + `Skeleton` from canonical bone head/tail
 * specs in metres (`+Z` forward, `+Y` up, `+X` left), optionally grounding feet to `y = 0` and
 * recentering longitudinal foot/support midpoint to `z = 0` (`origin-z-offset <= 5 mm`).
 */
export function buildConformantCreatureRig(
  profile: RigProfileDefinition,
  specs: readonly CanonicalBoneSpec[],
  options: {
    name?: string;
    groundFeet?: boolean;
    recenterOriginZ?: boolean;
    footStyle?: FootStyleId;
  } = {},
): {
  root: Group;
  skeleton: Skeleton;
  bonesByName: Map<string, Bone>;
  offsetApplied: [number, number, number];
} {
  const groundFeet = options.groundFeet ?? profile.contactLayout !== 'none';
  const recenterOriginZ = options.recenterOriginZ ?? true;

  // Determine grounding Y shift and longitudinal origin Z shift before instantiating hierarchy
  const headByName = new Map<string, Vector3>();
  for (const sp of specs) {
    headByName.set(sp.name, new Vector3(sp.head[0], sp.head[1], sp.head[2]));
  }

  let shiftY = 0;
  if (groundFeet) {
    let minFootY = Infinity;
    for (const leg of profile.ikLegs) {
      for (const candidate of [leg.leaf, leg.bones[leg.bones.length - 1], leg.bones[leg.bones.length - 2]]) {
        if (!candidate) continue;
        const p = headByName.get(candidate);
        if (p && p.y < minFootY) minFootY = p.y;
      }
    }
    if (Number.isFinite(minFootY) && Math.abs(minFootY) > 1e-5) {
      shiftY = -minFootY;
    }
  }

  let shiftZ = 0;
  if (recenterOriginZ) {
    const foreZs: number[] = [];
    const hindZs: number[] = [];
    const radialZs: number[] = [];
    const presentSet = new Set(headByName.keys());
    const footStyle = options.footStyle ?? profile.supportedFootStyles?.[0] ?? 'digitigrade';

    for (const leg of profile.ikLegs) {
      const presentChain = leg.bones.filter((bn) => presentSet.has(bn));
      if (leg.kind === 'radial' && presentChain.length < 2) continue;
      const ik = resolveLegRuntimeIk(leg, footStyle, presentSet);
      if (!ik) continue;
      const contactPos =
        headByName.get(leg.leaf) ?? headByName.get(ik.groundContactBone) ?? headByName.get(ik.chain[2]);
      if (!contactPos) continue;
      if (leg.kind === 'fore') foreZs.push(contactPos.z);
      else if (leg.kind === 'hind') hindZs.push(contactPos.z);
      else radialZs.push(contactPos.z);
    }

    const mean = (arr: number[]) => arr.reduce((a, b) => a + b, 0) / arr.length;
    if (profile.contactLayout === 'fore_hind' && foreZs.length > 0 && hindZs.length > 0) {
      shiftZ = -0.5 * (mean(foreZs) + mean(hindZs));
    } else if (profile.contactLayout === 'bipedal_hind' && hindZs.length > 0) {
      shiftZ = -mean(hindZs);
    } else if (profile.contactLayout === 'radial' && radialZs.length > 0) {
      shiftZ = -0.5 * (Math.max(...radialZs) + Math.min(...radialZs));
    } else if (profile.contactLayout === 'none') {
      // For serpent-v1 / flyer-v1, center mid(body) or chest/pelvis anchor at Z = 0
      const bodyPts: Array<{ idx: number; p: Vector3 }> = [];
      for (const [bn, p] of headByName.entries()) {
        const m = bn.match(/^body_(\d{2})$/);
        if (m) bodyPts.push({ idx: parseInt(m[1], 10), p });
      }
      bodyPts.sort((a, b) => a.idx - b.idx);
      const anchor =
        bodyPts.length > 0
          ? bodyPts[Math.floor((bodyPts.length - 1) / 2)].p
          : headByName.get(profile.torsoAnchor) ?? headByName.get(profile.primaryRoot);
      if (anchor) shiftZ = -anchor.z;
    }
  }

  const root = new Group();
  root.name = options.name ?? `Paracritter_${profile.id}`;

  const worldPosByName = new Map<string, Vector3>();
  const worldQuatByName = new Map<string, Quaternion>();
  for (const sp of specs) {
    if (sp.name === 'root') {
      worldPosByName.set('root', new Vector3(0, 0, 0));
      worldQuatByName.set('root', new Quaternion());
      continue;
    }
    const h = new Vector3(sp.head[0], sp.head[1] + shiftY, sp.head[2] + shiftZ);
    const t = new Vector3(sp.tail[0], sp.tail[1] + shiftY, sp.tail[2] + shiftZ);
    worldPosByName.set(sp.name, h);
    worldQuatByName.set(sp.name, buildContractBoneWorldQuat(h, t));
  }

  const bonesByName = new Map<string, Bone>();
  const bones: Bone[] = [];
  for (const sp of specs) {
    const b = new Bone();
    b.name = sp.name;
    const wpCur = worldPosByName.get(sp.name)!;
    const wqCur = worldQuatByName.get(sp.name)!;
    if (sp.parent && bonesByName.has(sp.parent)) {
      const pPos = worldPosByName.get(sp.parent)!;
      const pQuat = worldQuatByName.get(sp.parent)!;
      const invP = pQuat.clone().invert();
      b.position.copy(wpCur).sub(pPos).applyQuaternion(invP);
      b.quaternion.copy(invP).multiply(wqCur).normalize();
      bonesByName.get(sp.parent)!.add(b);
    } else {
      b.position.copy(wpCur);
      b.quaternion.copy(wqCur);
      root.add(b);
    }
    bonesByName.set(sp.name, b);
    bones.push(b);
  }

  root.updateMatrixWorld(true);
  const skeleton = new Skeleton(bones);
  skeleton.calculateInverses();

  return {
    root,
    skeleton,
    bonesByName,
    offsetApplied: [0, r4(shiftY), r4(shiftZ)],
  };
}

/**
 * Analytic 2-bone IK solver targeting `#11905` contract `runtimeIk` chains (`[rootBone, midBone, endBone]`)
 * with exact contract `poleDirection`, preserving `endBone`'s desired world orientation (or current world
 * orientation if omitted) and supporting optional intermediate bones (e.g. arachnid `patella`).
 */
export function solveContractTwoBoneLegIk(
  rootBone: Bone,
  midBone: Bone,
  endBone: Bone,
  desiredEndWorld: Vector3,
  poleWorld: Vector3,
  options: {
    proximalParent?: Bone;
    desiredEndWorldQ?: Quaternion;
  } = {},
): void {
  rootBone.parent?.updateMatrixWorld(true);
  const targetEndQ = options.desiredEndWorldQ?.clone() ?? endBone.getWorldQuaternion(new Quaternion());

  const p0 = new Vector3();
  const p1 = new Vector3();
  const p2 = new Vector3();
  rootBone.getWorldPosition(p0);
  midBone.getWorldPosition(p1);
  endBone.getWorldPosition(p2);

  const l1 = p0.distanceTo(p1);
  const l2 = p1.distanceTo(p2);
  if (l1 < 1e-4 || l2 < 1e-4) return;

  const maxReach = 0.994 * (l1 + l2);
  const comfortReach = 0.97 * (l1 + l2);

  if (options.proximalParent && p0.distanceTo(desiredEndWorld) > comfortReach) {
    const pp = new Vector3();
    for (let iter = 0; iter < 2; iter++) {
      if (p0.distanceTo(desiredEndWorld) <= comfortReach) break;
      options.proximalParent.getWorldPosition(pp);
      const curDir = p2.clone().sub(pp);
      const wantDir = desiredEndWorld.clone().sub(pp);
      if (curDir.lengthSq() <= 1e-6 || wantDir.lengthSq() <= 1e-6) break;
      curDir.normalize();
      wantDir.normalize();
      const fullDelta = new Quaternion().setFromUnitVectors(curDir, wantDir);
      const ang = 2 * Math.acos(Math.min(1, Math.abs(fullDelta.w)));
      const maxStep = 0.45;
      const frac = ang > maxStep ? maxStep / ang : 0.85;
      const nudge = new Quaternion().slerp(fullDelta, frac);
      const pwq = options.proximalParent.getWorldQuaternion(new Quaternion());
      const parQ = options.proximalParent.parent
        ? options.proximalParent.parent.getWorldQuaternion(new Quaternion())
        : new Quaternion();
      options.proximalParent.quaternion.copy(parQ.invert()).multiply(nudge).multiply(pwq).normalize();
      options.proximalParent.updateMatrixWorld(true);
      rootBone.getWorldPosition(p0);
      midBone.getWorldPosition(p1);
      endBone.getWorldPosition(p2);
    }
  }

  const D = desiredEndWorld.clone().sub(p0);
  const minReach = Math.max(1e-3, Math.abs(l1 - l2) + 0.015 * (l1 + l2));
  const dist = Math.max(minReach, Math.min(maxReach, D.length()));
  const dir = D.lengthSq() > 1e-8 ? D.clone().normalize() : new Vector3(0, -1, 0);

  const cosA = Math.max(-1, Math.min(1, (l1 * l1 + dist * dist - l2 * l2) / (2 * l1 * dist)));
  const sinA = Math.sqrt(Math.max(0, 1 - cosA * cosA));

  const perp = poleWorld.clone().addScaledVector(dir, -poleWorld.dot(dir));
  if (perp.lengthSq() < 1e-6) {
    perp.copy(p1).sub(p0).addScaledVector(dir, -p1.clone().sub(p0).dot(dir));
  }
  if (perp.lengthSq() < 1e-6) perp.set(0, 0, 1);
  perp.normalize();

  const p1New = p0.clone().addScaledVector(dir, l1 * cosA).addScaledVector(perp, l1 * sinA);
  const p2New = p0.clone().addScaledVector(dir, dist);

  const curU = p1.clone().sub(p0).normalize();
  const newU = p1New.clone().sub(p0).normalize();
  const dq0 = new Quaternion().setFromUnitVectors(curU, newU);
  const rWorldQ = rootBone.getWorldQuaternion(new Quaternion());
  const rParentQ = rootBone.parent ? rootBone.parent.getWorldQuaternion(new Quaternion()) : new Quaternion();
  rootBone.quaternion.copy(rParentQ.invert()).multiply(dq0).multiply(rWorldQ).normalize();
  rootBone.updateMatrixWorld(true);

  midBone.getWorldPosition(p1);
  endBone.getWorldPosition(p2);
  const curL = p2.clone().sub(p1);
  const newL = p2New.clone().sub(p1);
  if (curL.lengthSq() > 1e-8 && newL.lengthSq() > 1e-8) {
    const dq1 = new Quaternion().setFromUnitVectors(curL.normalize(), newL.normalize());
    const mWorldQ = midBone.getWorldQuaternion(new Quaternion());
    const mParentQ = midBone.parent ? midBone.parent.getWorldQuaternion(new Quaternion()) : new Quaternion();
    midBone.quaternion.copy(mParentQ.invert()).multiply(dq1).multiply(mWorldQ).normalize();
    midBone.updateMatrixWorld(true);
  }

  // Keep endBone at desired world orientation (using actual parent so intermediate joints stay consistent)
  const eParentQ = endBone.parent ? endBone.parent.getWorldQuaternion(new Quaternion()) : new Quaternion();
  endBone.quaternion.copy(eParentQ.invert()).multiply(targetEndQ).normalize();
  endBone.updateMatrixWorld(true);
}

/**
 * Ensures shortest-path quaternion sign continuity across all `QuaternionKeyframeTrack`s in a clip.
 */
export function ensureClipQuatContinuity(clip: AnimationClip): AnimationClip {
  const tracks = clip.tracks.map((tr) => {
    if (!(tr instanceof QuaternionKeyframeTrack)) return tr.clone();
    const out = tr.clone();
    const vals = out.values;
    for (let i = 4; i < vals.length; i += 4) {
      const dot =
        vals[i - 4] * vals[i] +
        vals[i - 3] * vals[i + 1] +
        vals[i - 2] * vals[i + 2] +
        vals[i - 1] * vals[i + 3];
      if (dot < 0) {
        vals[i] = -vals[i];
        vals[i + 1] = -vals[i + 1];
        vals[i + 2] = -vals[i + 2];
        vals[i + 3] = -vals[i + 3];
      }
    }
    return out;
  });
  return new AnimationClip(clip.name, clip.duration, tracks);
}

/**
 * Builds a conformant `paracritter-manifest/1` object matching the authoritative
 * `packages/paracritter-data/schemas/creature-manifest.schema.json` contract across all 7 families.
 */
export function buildParacritterManifest(params: {
  family: CreatureFamilyId;
  species: string;
  backend: string;
  footStyle: FootStyleId;
  posture: CreaturePostureMode;
  bones: readonly Bone[];
  support: CreatureSupportMetrics;
  clips: readonly CreatureBakedClipInfo[];
}): ParacritterManifest {
  const profile = resolveRigProfile(params.family);
  const presentSet = new Set(params.bones.map((b) => b.name));

  // Declared chain counts — emit EVERY chain declared by the family contract (including 0-count
  // chains like `tail: 0` on arachnid-v1 or `spine: 0` on flyer-v1) so family `allOf` schema rules pass.
  const chains: Record<string, number> = {};
  for (const [cid, cspec] of Object.entries(profile.declaredChains)) {
    const suffix = cspec.side ? `_${cspec.side}` : '';
    const re = new RegExp(`^${cspec.stem}_(\\d{2})${suffix}$`);
    let count = 0;
    for (const bn of presentSet) {
      if (re.test(bn)) count++;
    }
    chains[cid] = count;
  }

  // Optional joints present
  const optionalJoints: string[] = [];
  for (const bn of presentSet) {
    if (!profile.requiredJoints.includes(bn) && isKnownProfileBone(profile, bn)) {
      optionalJoints.push(bn);
    }
  }
  optionalJoints.sort();

  const clipMap: Record<string, CreatureManifestClipEntry> = {};
  for (const c of params.clips) {
    if (Object.prototype.hasOwnProperty.call(clipMap, c.id)) {
      throw new Error(`buildParacritterManifest: duplicate clip id "${c.id}"`);
    }
    const entry: CreatureManifestClipEntry = {
      seconds: Math.max(0.001, r3(c.seconds)),
      loops: c.loops,
      plantsFeet: c.plantsFeet,
      gait: c.kind,
      backend: params.backend,
    };
    if (c.speed > 1e-4) {
      entry.speed = r3(c.speed);
    }
    clipMap[c.id] = entry;
  }

  // Contract restPose (required on all conformant manifests)
  const hasWings = presentSet.has('wing_upper_l') || presentSet.has('wing_upper_r');
  const wingState: 'none' | 'spread' | 'semi_folded' | 'folded' =
    params.family === 'flyer-v1' ? 'spread' : hasWings ? 'folded' : 'none';
  const restPose: ParacritterManifest['restPose'] = {
    grounded: params.family !== 'flyer-v1',
    facing: '+Z',
    jawState: 'closed',
    wingState,
  };

  // Family-accurate footStyle (`none` for absent girdles)
  const hasFore = params.support.resolvedIkLegs.some((ik) => ik.kind === 'fore');
  const hasHind = params.support.resolvedIkLegs.some((ik) => ik.kind === 'hind');
  const defaultPosture: CreaturePostureMode =
    params.family === 'avian-v1'
      ? 'bipedal'
      : params.family === 'flyer-v1'
        ? 'aerial'
        : params.family === 'serpent-v1'
          ? 'serpentine'
          : params.family === 'arachnid-v1' || params.family === 'polypod-v1'
            ? 'radial'
            : 'parasagittal';

  // Authoritative contract body metrics: numeric 0 (never null) for legless/aerial hindMetres/foreMetres
  const body: ParacritterManifest['body'] = {
    hindMetres: params.support.hindMetres ?? 0,
    foreMetres: params.support.foreMetres ?? 0,
    ...(params.support.supportHeightMetres > 0
      ? { supportHeightMetres: params.support.supportHeightMetres }
      : {}),
    ...(params.support.meanLegLengthMetres > 0
      ? { meanLegLengthMetres: params.support.meanLegLengthMetres }
      : {}),
    ...(params.support.originZMidMetres !== null
      ? { originZMidMetres: params.support.originZMidMetres }
      : {}),
  };

  // Dual bakerChain + runtimeIk per leg matching creature-manifest.schema.json
  const legDefById = new Map(profile.ikLegs.map((l) => [l.id, l]));
  const ikLegs: ParacritterManifest['ikLegs'] = params.support.resolvedIkLegs.map((ik) => {
    const legDef = legDefById.get(ik.legId);
    const rawBaker = legDef ? [...legDef.bones, legDef.leaf] : [...ik.chain];
    const presentBaker = rawBaker.filter((bn, i) => presentSet.has(bn) && rawBaker.indexOf(bn) === i);
    const bakerChain = presentBaker.length >= 2 ? presentBaker : [...ik.chain];
    return {
      id: ik.legId,
      side: ik.side,
      kind: ik.kind,
      footStyle: ik.kind === 'radial' ? 'radial' : params.footStyle,
      bakerChain,
      runtimeIk: {
        chain: [...ik.chain] as [string, string, string],
        bendJoint: ik.bendJoint,
        poleDirection: [...ik.poleDirection] as [number, number, number],
      },
      restContactMetres: params.support.restContactByLeg[ik.legId] ?? [0, 0, 0],
    };
  });

  return {
    schema: PARACRITTER_MANIFEST_SCHEMA,
    contractVersion: 'creature-v1',
    species: params.species,
    family: params.family,
    rigProfile: params.family,
    backend: params.backend,
    conformance: 'conformant',
    axes: { up: '+Y', forward: '+Z', left: '+X', units: 'meters' },
    restPose,
    footStyle: {
      front: hasFore ? params.footStyle : 'none',
      hind: hasHind ? params.footStyle : 'none',
      posture: params.posture ?? defaultPosture,
    },
    body,
    chains,
    optionalJoints,
    legs: ikLegs.map((leg) => [...leg.runtimeIk.chain] as [string, string, string]),
    ikLegs,
    clips: clipMap,
    provenance: {
      generator: params.backend,
    },
  };
}

function ensureFileReaderForNode(): void {
  if (typeof globalThis.FileReader !== 'undefined') return;
  class NodeBlobFileReader {
    result: ArrayBuffer | string | null = null;
    onloadend: (() => void) | null = null;
    onload: (() => void) | null = null;
    onerror: ((err: unknown) => void) | null = null;
    readAsArrayBuffer(blob: Blob) {
      blob
        .arrayBuffer()
        .then((buf) => {
          this.result = buf;
          this.onload?.();
          this.onloadend?.();
        })
        .catch((err) => {
          this.onerror?.(err);
        });
    }
    readAsDataURL(blob: Blob) {
      blob
        .arrayBuffer()
        .then((buf) => {
          const base64 = Buffer.from(buf).toString('base64');
          this.result = `data:${blob.type || 'application/octet-stream'};base64,${base64}`;
          this.onload?.();
          this.onloadend?.();
        })
        .catch((err) => {
          this.onerror?.(err);
        });
    }
  }
  (globalThis as unknown as { FileReader: unknown }).FileReader = NodeBlobFileReader;
}

/**
 * Exports authored conformant `creature-v1` clips directly to binary GLB with synthesized
 * `skins[0]` + `inverseBindMatrices` and zero retargeting roundtrip (B2 clips target `#11905`
 * canonical slots natively).
 */
export async function exportAuthoredCreatureClipsGlb(
  targetRoot: Object3D,
  targetSkeleton: Skeleton,
  clips: readonly CreatureBakedClipInfo[],
  options: {
    family: CreatureFamilyId;
    species: string;
    backend: string;
    manifest?: ParacritterManifest;
    assetExtras?: Record<string, unknown>;
  },
): Promise<ArrayBuffer> {
  ensureFileReaderForNode();
  targetRoot.updateMatrixWorld(true);

  const skinBones = targetSkeleton.bones;
  const skinJointNames = skinBones.map((b) => b.name);
  const skinIbm = new Float32Array(skinBones.length * 16);
  const invMat = new Matrix4();
  for (let i = 0; i < skinBones.length; i++) {
    invMat.copy(skinBones[i].matrixWorld).invert();
    skinIbm.set(invMat.elements, i * 16);
  }

  const exportClips = clips.map((c) => ensureClipQuatContinuity(c.clip));

  const rawGlb = await new Promise<ArrayBuffer>((resolve, reject) => {
    const exporter = new GLTFExporter();
    exporter.parse(
      targetRoot,
      (result) => {
        if (result instanceof ArrayBuffer) resolve(result);
        else reject(new Error('Authored creature GLB export returned JSON; binary expected'));
      },
      (error) => reject(error instanceof Error ? error : new Error(String(error))),
      { binary: true, animations: exportClips },
    );
  });

  const animationExtras = clips.map((c) => ({
    paracritter: {
      clipId: c.id,
      kind: c.kind,
      seconds: r3(c.seconds),
      loops: c.loops,
      plantsFeet: c.plantsFeet,
      speed: c.speed > 1e-4 ? r3(c.speed) : undefined,
      backend: options.backend,
    },
  }));

  return patchGlbExtras(rawGlb, {
    synthesizeSkin:
      skinJointNames.length > 0
        ? {
            name: options.family,
            jointNames: skinJointNames,
            skeletonRootName: skinJointNames[0],
            inverseBindMatrices: skinIbm,
          }
        : undefined,
    assetExtras: {
      rigProfile: options.family,
      contractVersion: 'creature-v1',
      species: options.species,
      clipAuthoringBackend: options.backend,
      boneCount: skinBones.length,
      skeletonOnly: true,
      ...(options.manifest ? { paracritterManifest: options.manifest } : {}),
      ...(options.assetExtras ?? {}),
    },
    animationExtras,
  });
}
