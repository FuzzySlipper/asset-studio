import { addPreviewWear } from '../preview-wear';
import { addTailoredPieces, isCutCollar, shoes, sleeves } from '../cloth/tailor';
import {
  AnimationClip,
  BufferAttribute,
  BufferGeometry,
  DoubleSide,
  Euler,
  Group,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  Quaternion,
  QuaternionKeyframeTrack,
  SkinnedMesh,
  SphereGeometry,
  Vector3,
  type Bone,
} from 'three';
import type { Anatomy, LandmarkAnchor } from '../anatomy';
import { fineLocks, makeMaterials, makePalette, type HumanMaterials } from '../palette';
import { trousersAtBoots, wearsWaistcoat, type HumanParams, type LandmarkId } from '../params';
import { FINGERS, FINGER_SEGMENTS, SIDES, fingerBone, type BoneId, type FingerId, type Side } from '../rig/bones';
import { IDENTITY_BIND_MATRIX, type BuiltSkeleton } from '../rig/skeleton';
import type { HandCurlControl } from '../rig/hand-curl';
import type { Surfaces, SurfaceMode, HumanQuality } from '../surfaces';
import { buildWig, type WigSurface } from '../mesh/wig';
import type { CapturedOutfit, CapturedPart } from '../capture';
import { buildMannequinSurfaces } from '../mesh/mannequin';
import { getBodyKernel, type BodyKernel } from './body-kernel';
import { buildMpfbHair, buildSkullSampler, type HairMeshData, type MpfbHairBundle, type SkullSampler } from './hair';
import { isScalpHair, type HairLay, type HairStrips } from './scalp-hair';
import { buildMouthInteriorMesh } from './expressions';
import { BodyField } from './drape';
import { isLasted } from './lasted-shoes';
import { buildBodySurfaceIndex, shareSeamWeights, transferGarmentWeights } from './garments';
import type { DrapedGarmentResult, PatternBootStyle, PatternBottomStyle, PatternTunicStyle } from './pattern-garments';
import {
  drapeFullWardrobe,
  lastedShoes,
  hasDetailMorphOverrides,
  stripDetailMorphOverrides,
  transferWardrobeToMorph,
} from './wardrobe-patterns';
import {
  BONE_ID_TO_MPFB,
  applyTwistAndHelperSolve,
  getMpfbBoneModelRotation,
  resetLiveMpfbRig,
  setMpfbBoneModelRotation,
  type FittedMpfbSkeleton,
  type LiveMpfbRig,
} from './rig';
import type { BodyTopology, EditLine, MorphEvaluation } from './types';

const DEG = Math.PI / 180;

/** Patch a Three.js MeshStandardMaterial to accumulate 8-bone skinning (JOINTS_1 / WEIGHTS_1). */
export function enable8WeightSkinning(material: MeshStandardMaterial): void {
  material.customProgramCacheKey = () => 'mpfb-skin8-v1';
  material.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <skinning_pars_vertex>',
        `#include <skinning_pars_vertex>
        #ifdef USE_SKINNING
          attribute vec4 JOINTS_1;
          attribute vec4 WEIGHTS_1;
        #endif`,
      )
      .replace(
        '#include <skinbase_vertex>',
        `#include <skinbase_vertex>
        #ifdef USE_SKINNING
          mat4 boneMatX2 = getBoneMatrix( JOINTS_1.x );
          mat4 boneMatY2 = getBoneMatrix( JOINTS_1.y );
          mat4 boneMatZ2 = getBoneMatrix( JOINTS_1.z );
          mat4 boneMatW2 = getBoneMatrix( JOINTS_1.w );
        #endif`,
      )
      .replace(
        '#include <skinnormal_vertex>',
        `#ifdef USE_SKINNING
          mat4 skinMatrix = mat4( 0.0 );
          skinMatrix += skinWeight.x * boneMatX;
          skinMatrix += skinWeight.y * boneMatY;
          skinMatrix += skinWeight.z * boneMatZ;
          skinMatrix += skinWeight.w * boneMatW;
          skinMatrix += WEIGHTS_1.x * boneMatX2;
          skinMatrix += WEIGHTS_1.y * boneMatY2;
          skinMatrix += WEIGHTS_1.z * boneMatZ2;
          skinMatrix += WEIGHTS_1.w * boneMatW2;
          skinMatrix = bindMatrixInverse * skinMatrix * bindMatrix;
          objectNormal = vec4( skinMatrix * vec4( objectNormal, 0.0 ) ).xyz;
          #ifdef USE_TANGENT
            objectTangent = vec4( skinMatrix * vec4( objectTangent, 0.0 ) ).xyz;
          #endif
        #endif`,
      )
      .replace(
        '#include <skinning_vertex>',
        `#ifdef USE_SKINNING
          vec4 skinVertex = bindMatrix * vec4( transformed, 1.0 );
          vec4 skinned = vec4( 0.0 );
          skinned += boneMatX * skinVertex * skinWeight.x;
          skinned += boneMatY * skinVertex * skinWeight.y;
          skinned += boneMatZ * skinVertex * skinWeight.z;
          skinned += boneMatW * skinVertex * skinWeight.w;
          skinned += boneMatX2 * skinVertex * WEIGHTS_1.x;
          skinned += boneMatY2 * skinVertex * WEIGHTS_1.y;
          skinned += boneMatZ2 * skinVertex * WEIGHTS_1.z;
          skinned += boneMatW2 * skinVertex * WEIGHTS_1.w;
          transformed = ( bindMatrixInverse * skinned ).xyz;
        #endif`,
      );
  };
}

// Joint flexion in degrees, from knuckle to fingertip. Short proximal
// phalanges leave less room between the second knuckle and the palm.
// Interpolate by the measured link lengths relative to palm length.
const FIST = {
  index:  { long: [88, 100, 73], short: [80, 84, 62], sweep: 8, spread: 5.5 },
  middle: { long: [95, 107, 78], short: [83, 87, 64], sweep: 3, spread: 0 },
  ring:   { long: [92, 104, 75], short: [79, 82, 60], sweep: -3, spread: -4 },
  pinky:  { long: [92, 104, 75], short: [75, 78, 58], sweep: -7, spread: -6.5 },
} as const;

/** Shared Parahuman empty-hand curl, used by the live rig and exported clips. */
class MpfbHandCurlControl {
  private curl: number | null = 0;
  readonly side: Side;
  private rig: LiveMpfbRig;
  private fingerFlexAxes: Map<string, Vector3> = new Map();
  private shortLinkBlend = 0;
  private sweepAxis = new Vector3();
  private thumbFrame?: { wrist: Vector3; along: Vector3; across: Vector3; length: number };
  private adductAxis = new Vector3(0, 0, 1);
  private palmNormal = new Vector3(-1, 0, 0);
  private acrossAxis = new Vector3(0, 0, -1);

  constructor(side: Side, rig: LiveMpfbRig) {
    this.side = side;
    this.rig = rig;
    this.computeFlexAxes();
  }

  get value(): number | null {
    return this.curl;
  }

  get fistWeight(): number {
    return Math.max(0, Math.min(1, this.curl ?? 0));
  }

  private computeFlexAxes(): void {
    this.fingerFlexAxes.clear();
    this.thumbFrame = undefined;
    this.shortLinkBlend = 0;
    const s = this.side === 'L' ? 'l' : 'r';
    const handCol = this.rig.restWorldCol.get(`hand_${s}`);
    const idxCol = this.rig.restWorldCol.get(`index_01_${s}`);
    const pnkCol = this.rig.restWorldCol.get(`pinky_01_${s}`);
    if (!handCol || !idxCol || !pnkCol) return;
    const H = new Vector3(handCol[12], handCol[13], handCol[14]);
    const I = new Vector3(idxCol[12], idxCol[13], idxCol[14]);
    const K = new Vector3(pnkCol[12], pnkCol[13], pnkCol[14]);
    // Strictly (index-hand) x (pinky-hand): positive rotation about adductAxis always moves index/thumb toward pinky.
    this.adductAxis.crossVectors(I.clone().sub(H), K.clone().sub(H)).normalize();
    // Palm normal points inward toward the curled fingers
    const palm = this.adductAxis.clone();
    if (this.side === 'R') palm.negate();
    // Verify palm points roughly toward -X (L) / +X (R) or +Z (front)
    const inward = new Vector3(this.side === 'L' ? -1 : 1, -0.3, 0.4).normalize();
    if (palm.dot(inward) < 0) palm.negate();
    this.palmNormal.copy(palm);
    // Across axis points from index toward pinky, orthogonal to palm normal.
    this.acrossAxis.copy(K).sub(I);
    this.acrossAxis.addScaledVector(palm, -this.acrossAxis.dot(palm)).normalize();

    this.sweepAxis.crossVectors(palm, this.acrossAxis).normalize();
    const mid = this.rig.restWorldCol.get(`middle_01_${s}`);
    const pip = this.rig.restWorldCol.get(`middle_02_${s}`);
    if (mid && pip) {
      const M = new Vector3().fromArray(mid, 12);
      const length = M.distanceTo(H);
      if (length > 1e-5) {
        const link = M.distanceTo(new Vector3().fromArray(pip, 12));
        this.shortLinkBlend = Math.max(0, Math.min(1, (0.54 - link / length) / 0.14));
        // The row of knuckles slopes down to the pinky. A thumb aimed
        // along that slope falls below the folded fingers.
        const along = M.sub(H).normalize();
        const across = this.acrossAxis.clone().addScaledVector(along, -along.dot(this.acrossAxis)).normalize();
        this.thumbFrame = { wrist: H, along, across, length };
      }
    }

    for (const f of FINGERS) {
      for (let segIdx = 0; segIdx < 3; segIdx++) {
        const seg = FINGER_SEGMENTS[segIdx];
        const bName = `${f}_${seg}_${s}`;
        const curCol = this.rig.restWorldCol.get(bName);
        if (!curCol) continue;
        const nextName = segIdx < 2 ? `${f}_${FINGER_SEGMENTS[segIdx + 1]}_${s}` : null;
        const prevName = segIdx > 0 ? `${f}_${FINGER_SEGMENTS[segIdx - 1]}_${s}` : `hand_${s}`;
        const curP = new Vector3(curCol[12], curCol[13], curCol[14]);
        let along: Vector3;
        if (nextName && this.rig.restWorldCol.has(nextName)) {
          const nc = this.rig.restWorldCol.get(nextName)!;
          along = new Vector3(nc[12], nc[13], nc[14]).sub(curP).normalize();
        } else {
          const pc = this.rig.restWorldCol.get(prevName)!;
          along = curP.clone().sub(new Vector3(pc[12], pc[13], pc[14])).normalize();
        }
        // Flexion axis = along x palm (curls tip toward palm)
        const flexAxis = new Vector3().crossVectors(along, palm).normalize();
        if (f === 'thumb') {
          if (segIdx === 0) {
            // CMC: oppose into palm and sweep across toward index/middle fingers.
            const targetDir = this.acrossAxis.clone().multiplyScalar(0.65).addScaledVector(palm, 0.76).normalize();
            flexAxis.copy(along).cross(targetDir).normalize();
          } else if (segIdx === 1) {
            // MCP: flex across the curled index/middle fingers.
            const targetDir = this.acrossAxis.clone().multiplyScalar(0.75).addScaledVector(palm, 0.66).normalize();
            flexAxis.copy(along).cross(targetDir).normalize();
          } else {
            // IP: tuck the thumb tip cleanly inward onto the curled fingers.
            const targetDir = this.acrossAxis.clone().multiplyScalar(0.55).addScaledVector(palm, 0.83).normalize();
            flexAxis.copy(along).cross(targetDir).normalize();
          }
        }
        this.fingerFlexAxes.set(bName, flexAxis);
      }
    }
  }

  private curlModelQuat(finger: FingerId, seg: number, curl: number): Quaternion {
    const s = this.side === 'L' ? 'l' : 'r';
    const bName = `${finger}_${FINGER_SEGMENTS[seg]}_${s}`;
    const axis = this.fingerFlexAxes.get(bName);
    if (!axis) return new Quaternion();

    if (finger === 'thumb') {
      // The four fingers lead. Oppose the thumb over them late in the curl.
      const wrap = curl * curl * (0.65 + 0.35 * curl);
      const t1 = this.rig.restWorldCol.get(`thumb_01_${s}`);
      const t2 = this.rig.restWorldCol.get(`thumb_02_${s}`);
      const t3 = this.rig.restWorldCol.get(`thumb_03_${s}`);
      if (!t1 || !t2 || !t3 || !this.thumbFrame) return new Quaternion();
      const p1 = new Vector3(t1[12], t1[13], t1[14]);
      const p2 = new Vector3(t2[12], t2[13], t2[14]);
      const p3 = new Vector3(t3[12], t3[13], t3[14]);
      const d1 = p2.clone().sub(p1).normalize();
      const d2 = p3.clone().sub(p2).normalize();
      const { wrist, along, across, length } = this.thumbFrame;
      const target = (lateral: number, forward: number, depth: number) => wrist.clone()
        .addScaledVector(across, lateral * length)
        .addScaledVector(along, forward * length)
        .addScaledVector(this.palmNormal, depth * length);
      // A long thumb metacarpal starts closer to the wrist. Bring its
      // base further forward and around the radial edge of the index.
      const reach = Math.max(0, Math.min(1, (p1.distanceTo(p2) / length - 0.42) / 0.17));
      const g1 = target(-0.47 + 0.05 * reach, 0.61 + 0.06 * reach, 0.39 + 0.10 * reach).sub(p1).normalize();
      const q1Full = new Quaternion().setFromUnitVectors(d1, g1);
      // Roll the pad towards the index as the thumb swings across.
      const rollSign = this.side === 'L' ? 1 : -1;
      q1Full.premultiply(new Quaternion().setFromAxisAngle(g1, rollSign * 22 * DEG));
      const q1 = new Quaternion().slerpQuaternions(new Quaternion(), q1Full, wrap);
      if (seg === 0) return q1;

      // Solve the next link from the new base, respecting the measured bone length.
      const d2After1 = d2.clone().applyQuaternion(q1);
      // Clear the moving knuckles, then settle onto the folded fingers.
      const lift = 0.07 * reach * Math.sin(Math.PI * wrap);
      const g2 = target(-0.33 + 0.085 * reach, 0.83, 0.82 - 0.15 * reach + lift)
        .sub(p1).addScaledVector(g1, -p1.distanceTo(p2)).normalize();
      const q2DeltaFull = new Quaternion().setFromUnitVectors(d2After1, g2);
      const q2Delta = new Quaternion().slerpQuaternions(new Quaternion(), q2DeltaFull, wrap);
      if (seg === 1) return q1.clone().invert().multiply(q2Delta).multiply(q1);

      // Lay the distal thumb across the index finger. Cap the last bend
      // at 38° so the additive thumb control can supply its 14° of flexion.
      const q12 = q2Delta.clone().multiply(q1);
      const d3After12 = d2.clone().applyQuaternion(q12);
      const g3 = across.clone().addScaledVector(along, 0.61 - 0.18 * reach)
        .addScaledVector(this.palmNormal, -0.32 + 0.13 * reach).normalize();
      const q3DeltaRaw = new Quaternion().setFromUnitVectors(d3After12, g3);
      const maxIpRad = 38 * DEG;
      const rawIpRad = 2 * Math.acos(Math.min(1, Math.abs(q3DeltaRaw.w)));
      const q3DeltaFull =
        rawIpRad > maxIpRad && rawIpRad > 1e-6
          ? new Quaternion().slerpQuaternions(new Quaternion(), q3DeltaRaw, maxIpRad / rawIpRad)
          : q3DeltaRaw;
      const q3Delta = new Quaternion().slerpQuaternions(new Quaternion(), q3DeltaFull, wrap);
      return q12.clone().invert().multiply(q3Delta).multiply(q12);
    }

    const fit = FIST[finger];
    const closed = fit.long[seg] + this.shortLinkBlend * (fit.short[seg] - fit.long[seg]);
    const initial = [90, 102, 74][seg] * (finger === 'pinky' ? 0.90 : finger === 'ring' ? 0.98 : 1);
    const angle = curl * (initial + (closed - initial) * curl);
    const q = new Quaternion().setFromAxisAngle(axis, angle * DEG);
    if (seg === 0 && curl > 0) {
      // Once a finger points into the palm, adduction about the palm
      // normal mostly twists it. Sweep the bent digits together instead.
      const sweep = fit.sweep * this.shortLinkBlend * curl * curl;
      q.premultiply(new Quaternion().setFromAxisAngle(this.sweepAxis, sweep * DEG));
      q.premultiply(new Quaternion().setFromAxisAngle(this.adductAxis, fit.spread * curl * DEG));
    }
    return q;
  }

  private spreadModelQuat(finger: FingerId, seg: number, spreadSigned: number): Quaternion {
    // spreadSigned in [-1, 1]: -1 = fingers pressed together (relaxed at side), 0 = rest, +1 = splayed wide.
    if (seg !== 0 || Math.abs(spreadSigned) < 1e-5) return new Quaternion();
    const s = Math.max(-1, Math.min(1, spreadSigned));
    // Positive adductAxis rotation moves index/thumb toward pinky.
    const closeDeg: Record<FingerId, number> = {
      thumb: 26,
      index: 7.5,
      middle: 0,
      ring: -6.0,
      pinky: -12.5,
    };
    const openDeg: Record<FingerId, number> = {
      thumb: -14,
      index: -9.0,
      middle: 0,
      ring: 8.5,
      pinky: 15.0,
    };
    const deg = s < 0 ? closeDeg[finger] * -s : openDeg[finger] * s;
    const q = new Quaternion();
    if (deg !== 0) q.setFromAxisAngle(this.adductAxis, deg * DEG);
    if (finger === 'thumb' && s < 0) {
      // Keep the relaxed thumb hanging neatly beside the index finger with minimal palm tuck.
      const axis = this.fingerFlexAxes.get(`thumb_01_${this.side === 'L' ? 'l' : 'r'}`);
      if (axis) {
        q.multiply(new Quaternion().setFromAxisAngle(axis, 3 * -s * DEG));
      }
    }
    return q;
  }

  set(value: number, spread = 1): void {
    const c = Math.max(0, Math.min(1, value));
    const sp = Math.max(0, Math.min(1, spread));
    const spreadSigned = sp - 1; // legacy API: spread=1 -> neutral (0), spread=0 -> closed (-1)
    this.curl = c;
    const s = this.side === 'L' ? 'l' : 'r';
    for (const f of FINGERS) {
      for (let segIdx = 0; segIdx < 3; segIdx++) {
        const bName = `${f}_${FINGER_SEGMENTS[segIdx]}_${s}`;
        if (!this.fingerFlexAxes.has(bName)) continue;
        const qModel = this.curlModelQuat(f, segIdx, c);
        if (segIdx === 0 && Math.abs(spreadSigned) > 1e-4) {
          qModel.premultiply(this.spreadModelQuat(f, 0, spreadSigned));
        }
        setMpfbBoneModelRotation(this.rig, bName, qModel);
      }
    }
    this.rig.rootBone.updateMatrixWorld(true);
  }

  fitContacts(): void {
    this.computeFlexAxes();
  }

  toClip(): AnimationClip {
    const s = this.side === 'L' ? 'l' : 'r';
    // Sample the late opposition arc so linear clip playback tracks the live grip.
    const times = Array.from({ length: 21 }, (_, i) => i / 20);
    const tracks: QuaternionKeyframeTrack[] = [];
    for (const f of FINGERS) {
      for (let segIdx = 0; segIdx < 3; segIdx++) {
        const bName = `${f}_${FINGER_SEGMENTS[segIdx]}_${s}`;
        const lRest = this.rig.restLocalQuat.get(bName);
        const wRest = this.rig.restWorldQuat.get(bName);
        if (!this.fingerFlexAxes.has(bName) || !lRest || !wRest) continue;
        const vals: number[] = [];
        for (const t of times) {
          const qModel = this.curlModelQuat(f, segIdx, t);
          const qDeltaLocal = wRest.clone().invert().multiply(qModel).multiply(wRest);
          const qLocal = lRest.clone().multiply(qDeltaLocal);
          vals.push(qLocal.x, qLocal.y, qLocal.z, qLocal.w);
        }
        tracks.push(new QuaternionKeyframeTrack(`${bName}.quaternion`, times, vals));
      }
    }
    return new AnimationClip(`hand.close.${this.side}`, 1, tracks);
  }

  toSpreadClip(): AnimationClip {
    const s = this.side === 'L' ? 'l' : 'r';
    // t=0 -> spread=-1 (fingers together), t=0.5 -> spread=0 (rest), t=1 -> spread=+1 (splayed)
    const times = [0, 0.5, 1];
    const tracks: QuaternionKeyframeTrack[] = [];
    for (const f of FINGERS) {
      const bName = `${f}_${FINGER_SEGMENTS[0]}_${s}`;
      const lRest = this.rig.restLocalQuat.get(bName);
      const wRest = this.rig.restWorldQuat.get(bName);
      if (!this.fingerFlexAxes.has(bName) || !lRest || !wRest) continue;
      const vals: number[] = [];
      for (const t of times) {
        const spreadSigned = t * 2 - 1;
        const qModel = this.spreadModelQuat(f, 0, spreadSigned);
        const qDeltaLocal = wRest.clone().invert().multiply(qModel).multiply(wRest);
        const qLocal = lRest.clone().multiply(qDeltaLocal);
        vals.push(qLocal.x, qLocal.y, qLocal.z, qLocal.w);
      }
      tracks.push(new QuaternionKeyframeTrack(`${bName}.quaternion`, times, vals));
    }
    return new AnimationClip(`hand.spread.${this.side}`, 1, tracks);
  }

  /**
   * Additive clip for independent index-finger trigger control (`t=0` = -1 extended along guard,
   * `t=0.5` = 0 neutral, `t=1` = +1 squeezed onto trigger).
   */
  toTriggerClip(): AnimationClip {
    const s = this.side === 'L' ? 'l' : 'r';
    const times = [0, 0.5, 1];
    const extendDeg = [-75, -88, -60];
    const pullDeg = [32, 52, 42];
    const tracks: QuaternionKeyframeTrack[] = [];
    for (let segIdx = 0; segIdx < 3; segIdx++) {
      const bName = `index_${FINGER_SEGMENTS[segIdx]}_${s}`;
      const axis = this.fingerFlexAxes.get(bName);
      const lRest = this.rig.restLocalQuat.get(bName);
      const wRest = this.rig.restWorldQuat.get(bName);
      if (!axis || !lRest || !wRest) continue;
      const vals: number[] = [];
      for (const deg of [extendDeg[segIdx], 0, pullDeg[segIdx]]) {
        const qModel = new Quaternion().setFromAxisAngle(axis, deg * DEG);
        const qDeltaLocal = wRest.clone().invert().multiply(qModel).multiply(wRest);
        const qLocal = lRest.clone().multiply(qDeltaLocal);
        vals.push(qLocal.x, qLocal.y, qLocal.z, qLocal.w);
      }
      tracks.push(new QuaternionKeyframeTrack(`${bName}.quaternion`, times, vals));
    }
    return new AnimationClip(`hand.trigger.${this.side}`, 1, tracks);
  }

  /**
   * Additive clip for independent thumb opposition / pinch (`t=0` = -1 abducted open,
   * `t=0.5` = 0 neutral, `t=1` = +1 opposed/pinched across palm toward index).
   */
  toThumbOpposeClip(): AnimationClip {
    const s = this.side === 'L' ? 'l' : 'r';
    const times = [0, 0.5, 1];
    const openFlexDeg = [-18, -20, -14];
    const pinchFlexDeg = [20, 22, 14];
    const openAdductDeg = -28;
    const pinchAdductDeg = 28;
    const tracks: QuaternionKeyframeTrack[] = [];
    for (let segIdx = 0; segIdx < 3; segIdx++) {
      const bName = `thumb_${FINGER_SEGMENTS[segIdx]}_${s}`;
      const axis = this.fingerFlexAxes.get(bName);
      const lRest = this.rig.restLocalQuat.get(bName);
      const wRest = this.rig.restWorldQuat.get(bName);
      if (!axis || !lRest || !wRest) continue;
      const vals: number[] = [];
      const states: Array<[number, number]> = [
        [openFlexDeg[segIdx], segIdx === 0 ? openAdductDeg : 0],
        [0, 0],
        [pinchFlexDeg[segIdx], segIdx === 0 ? pinchAdductDeg : 0],
      ];
      for (const [flexDeg, adductDeg] of states) {
        const qModel = new Quaternion().setFromAxisAngle(axis, flexDeg * DEG);
        if (adductDeg !== 0) {
          qModel.premultiply(new Quaternion().setFromAxisAngle(this.adductAxis, adductDeg * DEG));
        }
        const qDeltaLocal = wRest.clone().invert().multiply(qModel).multiply(wRest);
        const qLocal = lRest.clone().multiply(qDeltaLocal);
        vals.push(qLocal.x, qLocal.y, qLocal.z, qLocal.w);
      }
      tracks.push(new QuaternionKeyframeTrack(`${bName}.quaternion`, times, vals));
    }
    return new AnimationClip(`hand.thumb.${this.side}`, 1, tracks);
  }
}

export interface MpfbBuildBundle {
  kernel: BodyKernel;
  morph: MorphEvaluation;
  fitted: FittedMpfbSkeleton;
  liveRig: LiveMpfbRig;
  skeleton: BuiltSkeleton;
  anatomy: Anatomy;
  surfaces: Surfaces;
  editLine: EditLine;
}

function buildAnatomyAdapter(params: HumanParams, morph: MorphEvaluation, liveRig: LiveMpfbRig): Anatomy {
  const joints = new Map<BoneId, Vector3>();
  const parents = new Map<BoneId, BoneId | null>();
  const mpfbToBoneId = new Map<string, BoneId>();
  for (const [bid, mName] of Object.entries(BONE_ID_TO_MPFB) as [BoneId, string][]) {
    mpfbToBoneId.set(mName, bid);
  }

  for (const [bid, mName] of Object.entries(BONE_ID_TO_MPFB) as [BoneId, string][]) {
    const col = liveRig.restWorldCol.get(mName);
    joints.set(bid, col ? new Vector3(col[12], col[13], col[14]) : new Vector3());
    // Walk up MPFB parent chain until we find a mapped BoneId (or null for root)
    const idx = liveRig.indexByName.get(mName);
    let parentBid: BoneId | null = null;
    if (idx !== undefined) {
      let p = liveRig.fitted.bones[idx].parent;
      while (p >= 0) {
        const pName = liveRig.fitted.bones[p].name;
        const found = mpfbToBoneId.get(pName);
        if (found) {
          parentBid = found;
          break;
        }
        p = liveRig.fitted.bones[p].parent;
      }
    }
    parents.set(bid, parentBid);
  }

  const lm = morph.landmarks;
  const landmarks = new Map<LandmarkId, LandmarkAnchor>();
  const addLm = (id: LandmarkId, bone: BoneId, worldPos: [number, number, number]) => {
    const bonePos = joints.get(bone) ?? new Vector3();
    const boneQuat = liveRig.restWorldQuat.get(BONE_ID_TO_MPFB[bone]) ?? new Quaternion();
    const offset = new Vector3(...worldPos).sub(bonePos).applyQuaternion(boneQuat.clone().invert());
    landmarks.set(id, { bone, offset });
  };
  addLm('crown', 'head', lm.crown);
  addLm('head.center', 'head', lm.head);
  addLm('head.L', 'head', [lm.head[0] + 0.08, lm.head[1] + 0.05, lm.head[2]]);
  addLm('head.R', 'head', [lm.head[0] - 0.08, lm.head[1] + 0.05, lm.head[2]]);
  addLm('jaw.L', 'head', [lm.jaw[0] + 0.05, lm.jaw[1] + 0.02, lm.jaw[2]]);
  addLm('jaw.R', 'head', [lm.jaw[0] - 0.05, lm.jaw[1] + 0.02, lm.jaw[2]]);
  addLm('eye.L', 'head', morph.eyeL.center);
  addLm('eye.R', 'head', morph.eyeR.center);
  addLm('nose.tip', 'head', [0, (morph.eyeL.center[1] + lm.jaw[1]) * 0.52, Math.max(morph.eyeL.center[2], morph.eyeR.center[2]) + 0.03]);
  addLm('neck', 'neck', lm.neck);
  addLm('shoulder.L', 'upperarm.L', lm.shoulderL);
  addLm('shoulder.R', 'upperarm.R', lm.shoulderR);
  const bodyRegions = morph.topology.regions;
  const skinP = morph.skinPositions;
  const sampleTorsoSlice = (targetY: number, fallbackZ: number, fallbackHalfX: number) => {
    let frontZ = -Infinity;
    let backZ = Infinity;
    let maxAbsX = 0;
    const nVerts = Math.min(bodyRegions.length, Math.floor(skinP.length / 3));
    for (let v = 0; v < nVerts; v++) {
      if (bodyRegions[v] !== 0) continue;
      const y = skinP[v * 3 + 1];
      if (Math.abs(y - targetY) > 0.025) continue;
      const x = skinP[v * 3];
      const z = skinP[v * 3 + 2];
      if (Math.abs(x) <= 0.065 && z > frontZ) frontZ = z;
      if (Math.abs(x) <= 0.08 && z < backZ) backZ = z;
      if (Math.abs(x) > maxAbsX) maxAbsX = Math.abs(x);
    }
    return {
      frontZ: Number.isFinite(frontZ) ? frontZ : fallbackZ,
      midZ: Number.isFinite(frontZ) && Number.isFinite(backZ) ? (frontZ + backZ) * 0.5 : fallbackZ - 0.10,
      halfX: maxAbsX > 0.06 ? maxAbsX : fallbackHalfX,
    };
  };
  const chestBoneY = joints.get('chest')?.y ?? lm.neck[1] - 0.14;
  const chestY =
    lm.breastL && lm.breastR
      ? (lm.breastL[1] + lm.breastR[1]) * 0.5
      : Math.max(lm.spine[1] + 0.10, chestBoneY - 0.06);
  const waistY =
    lm.spine[1] > lm.pelvis[1] + 0.05 && lm.spine[1] < chestY - 0.04
      ? lm.spine[1]
      : lm.pelvis[1] + (chestY - lm.pelvis[1]) * 0.58;
  const bellyY = lm.pelvis[1] + (waistY - lm.pelvis[1]) * 0.52;
  const chestSlice = sampleTorsoSlice(chestY, lm.spine[2] + 0.14, 0.15);
  const waistSlice = sampleTorsoSlice(waistY, lm.spine[2] + 0.12, 0.13);
  const bellySlice = sampleTorsoSlice(bellyY, lm.spine[2] + 0.13, 0.14);

  addLm('chest.front', 'chest', [0, chestY, chestSlice.frontZ]);
  addLm('waist.L', 'spine', [waistSlice.halfX, waistY, waistSlice.midZ]);
  addLm('waist.R', 'spine', [-waistSlice.halfX, waistY, waistSlice.midZ]);
  addLm('hip.L', 'hips', lm.hipL);
  addLm('hip.R', 'hips', lm.hipR);
  addLm('belly.front', 'spine', [0, bellyY, bellySlice.frontZ]);
  const mid = (a: [number, number, number], b: [number, number, number]): [number, number, number] => [
    (a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5, (a[2] + b[2]) * 0.5,
  ];
  addLm('bicep.L', 'upperarm.L', mid(lm.shoulderL, lm.elbowL));
  addLm('bicep.R', 'upperarm.R', mid(lm.shoulderR, lm.elbowR));
  addLm('forearm.L', 'forearm.L', mid(lm.elbowL, lm.wristL));
  addLm('forearm.R', 'forearm.R', mid(lm.elbowR, lm.wristR));
  addLm('wrist.L', 'hand.L', lm.wristL);
  addLm('wrist.R', 'hand.R', lm.wristR);
  addLm('hand.L', 'hand.L', lm.wristL);
  addLm('hand.R', 'hand.R', lm.wristR);
  addLm('thigh.L', 'thigh.L', mid(lm.hipL, lm.kneeL));
  addLm('thigh.R', 'thigh.R', mid(lm.hipR, lm.kneeR));
  addLm('knee.L', 'shin.L', lm.kneeL);
  addLm('knee.R', 'shin.R', lm.kneeR);
  addLm('calf.L', 'shin.L', mid(lm.kneeL, lm.ankleL));
  addLm('calf.R', 'shin.R', mid(lm.kneeR, lm.ankleR));
  addLm('ankle.L', 'foot.L', lm.ankleL);
  addLm('ankle.R', 'foot.R', lm.ankleR);
  addLm('heel.L', 'foot.L', [lm.ankleL[0], 0.02, lm.ankleL[2] - 0.04]);
  addLm('heel.R', 'foot.R', [lm.ankleR[0], 0.02, lm.ankleR[2] - 0.04]);
  addLm('toe.L', 'toe.L', lm.toeL);
  addLm('toe.R', 'toe.R', lm.toeR);

  const headPos = joints.get('head') ?? new Vector3(...lm.head);
  const crownY = lm.crown[1];
  const headH = Math.max(0.18, (crownY - lm.jaw[1]) * 1.1);
  const makeHandStub = (side: Side) => {
    const w = joints.get(`hand.${side}`) ?? new Vector3(...(side === 'L' ? lm.wristL : lm.wristR));
    const mid1 = joints.get(`middle.01.${side}`) ?? w.clone().add(new Vector3(side === 'L' ? 0.03 : -0.03, -0.07, 0.02));
    const dir = mid1.clone().sub(w).normalize();
    const palmNormal = new Vector3(side === 'L' ? -0.6 : 0.6, -0.3, 0.7).normalize();
    const widthAxis = new Vector3().crossVectors(dir, palmNormal).normalize();
    return {
      direction: dir,
      palmNormal,
      widthAxis,
      palmLength: Math.max(0.07, mid1.distanceTo(w)),
    };
  };
  const makeFootStub = (side: Side) => {
    const a = joints.get(`foot.${side}`) ?? new Vector3(...(side === 'L' ? lm.ankleL : lm.ankleR));
    const t = joints.get(`toe.${side}`) ?? new Vector3(...(side === 'L' ? lm.toeL : lm.toeR));
    return {
      ankle: a.clone(),
      heel: new Vector3(a.x, 0, a.z - 0.05),
      toeTip: new Vector3(t.x, 0, t.z + 0.05),
    };
  };
  const neckBaseY = lm.neck[1] - 0.04;
  const hipY = (lm.hipL[1] + lm.hipR[1]) * 0.5;
  const ankleY = ((joints.get('foot.L')?.y ?? lm.ankleL[1]) + (joints.get('foot.R')?.y ?? lm.ankleR[1])) * 0.5;
  const eyeWorldY = (morph.eyeL.center[1] + morph.eyeR.center[1]) * 0.5;
  const headHalfWidth = headH * 0.36;
  const headHalfDepth = headH * 0.44;
  const headCenter = new Vector3(0, eyeWorldY + headH * 0.06, headPos.z + headH * 0.03);
  const browY = eyeWorldY + headH * 0.11;
  let lazySkull: SkullSampler | null = null;
  const getSkull = () => (lazySkull ??= buildSkullSampler(morph));
  const sectionAt = (t: number) => {
    const sk = getSkull();
    const clampedT = Math.max(0, Math.min(1, t));
    // Map t=0 (crown) -> el = +pi/2, t=1 (chin) -> el = -0.44*pi
    const el = Math.PI * 0.5 - clampedT * Math.PI * 0.94;
    const y = sk.cy + Math.sin(el) * sk.radiusAt(0, el);
    return {
      y,
      centerZ: sk.cz,
      halfWidth: sk.headW,
      frontDepth: sk.headD,
      backDepth: sk.headD,
      exponent: 2,
      outline: (angle: number) => {
        const s = sk.surface(angle, el, 0);
        return { x: s.p[0], y: s.p[1] - y, z: s.p[2] - sk.cz };
      },
    };
  };
  // Return an Anatomy-compatible view carrying exact MPFB joints, landmarks, and head center
  return {
    params,
    height: morph.heightM,
    headUnit: headH,
    crownY,
    headBoneY: headPos.y,
    waistY,
    neckBaseY,
    hipY,
    ankleY,
    joints,
    parents,
    landmarks,
    hands: { L: makeHandStub('L'), R: makeHandStub('R') },
    feet: { L: makeFootStub('L'), R: makeFootStub('R') },
    head: {
      center: headCenter,
      boneOrigin: headPos.clone(),
      crownY,
      browY,
      halfWidth: headHalfWidth,
      halfDepth: headHalfDepth,
      width: headHalfWidth * 2,
      height: headH,
      depth: headHalfDepth * 2,
      jawWidth: headH * 0.5,
      chinLength: headH * 0.16,
      eyeY: morph.eyeL.center[1] - headPos.y,
      eyeX: Math.abs(morph.eyeL.center[0]),
      eyeZ: morph.eyeL.center[2] - headPos.z,
      eyeRadius: morph.eyeL.radius,
      noseY: morph.eyeL.center[1] - headPos.y - headH * 0.16,
      mouthY: morph.eyeL.center[1] - headPos.y - headH * 0.3,
      sectionAt,
      faceZAt: (_t: number, x: number) => {
        const sk = getSkull();
        return sk.cz + Math.sqrt(Math.max(0, sk.headD * sk.headD - x * x));
      },
    },
  } as unknown as Anatomy;
}

function buildMpfbBuiltSkeleton(liveRig: LiveMpfbRig): BuiltSkeleton {
  const bones = new Map<BoneId, Bone>();
  const boneIndex = new Map<BoneId, number>();
  const restPositions = new Map<BoneId, { x: number; y: number; z: number }>();

  for (const [bid, mName] of Object.entries(BONE_ID_TO_MPFB) as [BoneId, string][]) {
    const bone = liveRig.bonesByName.get(mName);
    const idx = liveRig.indexByName.get(mName);
    const col = liveRig.restWorldCol.get(mName);
    if (bone && idx !== undefined && col) {
      bones.set(bid, bone);
      boneIndex.set(bid, idx);
      restPositions.set(bid, { x: col[12], y: col[13], z: col[14] });
    }
  }

  const handControls = {
    L: new MpfbHandCurlControl('L', liveRig) as unknown as HandCurlControl,
    R: new MpfbHandCurlControl('R', liveRig) as unknown as HandCurlControl,
  };

  return {
    rootBone: liveRig.rootBone,
    bones,
    skeleton: liveRig.skeleton,
    boneIndex,
    restPositions,
    handControls,
    mpfbRig: liveRig,
  };
}

function buildMpfbEyes(
  morph: MorphEvaluation,
  liveRig: LiveMpfbRig,
  materials: HumanMaterials,
  quality: HumanQuality = 'medium',
): { group: Group; leftIris: Mesh; rightIris: Mesh } {
  const group = new Group();
  group.name = 'mpfb-eyes';
  const headCol = liveRig.restWorldCol.get('head')!;
  const headWorld = new Matrix4().fromArray(headCol);
  const headInv = headWorld.clone().invert();
  const seg = quality === 'low' ? { s: [12, 8], i: [10, 8], p: [8, 6] }
    : quality === 'high' ? { s: [28, 18], i: [20, 14], p: [16, 12] }
    : { s: [20, 14], i: [16, 12], p: [12, 10] };

  const makeEye = (side: 'L' | 'R', placement: { center: [number, number, number]; radius: number }) => {
    const eyeGroup = new Group();
    eyeGroup.name = `eye.${side}`;
    // Transform world eye center into head-bone local coordinates
    const localCenter = new Vector3(...placement.center).applyMatrix4(headInv);
    eyeGroup.position.copy(localCenter);
    // Orient eye forward (+Z world) inside head local frame
    const headQ = liveRig.restWorldQuat.get('head') ?? new Quaternion();
    eyeGroup.quaternion.copy(headQ).invert();

    const r = placement.radius * 0.96;
    const sclera = new Mesh(new SphereGeometry(r, seg.s[0], seg.s[1]), materials.sclera);
    sclera.name = `sclera.${side}`;
    eyeGroup.add(sclera);

    const iris = new Mesh(new SphereGeometry(r * 0.48, seg.i[0], seg.i[1]), materials.iris);
    iris.name = `iris.${side}`;
    iris.scale.set(1, 1, 0.38);
    iris.position.z = r * 0.88;
    eyeGroup.add(iris);

    const pupil = new Mesh(new SphereGeometry(r * 0.23, seg.p[0], seg.p[1]), materials.pupil);
    pupil.name = `pupil.${side}`;
    pupil.scale.set(1, 1, 0.38);
    pupil.position.z = r * 0.96;
    eyeGroup.add(pupil);
    group.add(eyeGroup);
    return iris;
  };

  const leftIris = makeEye('L', morph.eyeL);
  const rightIris = makeEye('R', morph.eyeR);
  return { group, leftIris, rightIris };
}

/**
 * Build bilateral curved ivory lower-canine tusks anchored directly to the morphed
 * lower-lip / jaw surface (in `head`-bone local space) so they track `head.underbite`,
 * `head.jawWidth`, `body.hunch`, and `frame.height` cleanly with zero skin-UV stretching.
 */
function buildHeadTusks(
  morph: MorphEvaluation,
  headInv: Matrix4,
  tuskScale: number,
  material: MeshStandardMaterial,
  quality: HumanQuality = 'medium',
): Mesh | null {
  const s = Math.max(0, Math.min(1, tuskScale));
  if (s <= 0.02) return null;

  const skinP = morph.skinPositions;
  const eyeY = (morph.eyeL.center[1] + morph.eyeR.center[1]) * 0.5;
  const eyeZ = (morph.eyeL.center[2] + morph.eyeR.center[2]) * 0.5;
  const eyeSpanX = Math.max(0.035, Math.abs(morph.eyeL.center[0] - morph.eyeR.center[0]));
  const jawY = morph.landmarks.jaw[1];
  const faceH = Math.max(0.075, eyeY - jawY);

  // Measure actual front lower-lip surface Z at canine height so tusks seat snugly into the lip
  // even under extreme `head.underbite` or `head.jawWidth` morphs.
  const mouthY = jawY + faceH * 0.39;
  const canineX = eyeSpanX * 0.34;
  let lipZ = eyeZ + faceH * 0.08;
  let maxFrontZ = -Infinity;
  const vc = skinP.length / 3;
  for (let i = 0; i < vc; i++) {
    const x = skinP[i * 3]!;
    const y = skinP[i * 3 + 1]!;
    const z = skinP[i * 3 + 2]!;
    if (Math.abs(y - mouthY) < faceH * 0.10 && Math.abs(Math.abs(x) - canineX) < eyeSpanX * 0.18 && z > eyeZ - 0.04) {
      if (z > maxFrontZ) maxFrontZ = z;
    }
  }
  if (Number.isFinite(maxFrontZ)) lipZ = maxFrontZ;

  const radialSegs = quality === 'low' ? 6 : 10;
  const lengthSegs = quality === 'low' ? 5 : 7;
  const tuskLen = faceH * (0.095 + 0.145 * s);
  const baseRad = faceH * (0.036 + 0.028 * s);

  const posArr: number[] = [];
  const uvArr: number[] = [];
  const idxArr: number[] = [];
  const tmp = new Vector3();

  for (const side of [-1, 1] as const) {
    const baseVert = posArr.length / 3;
    const rootX = side * canineX * 1.04;
    const rootY = mouthY - faceH * 0.055;
    const rootZ = lipZ - faceH * 0.058;

    for (let r = 0; r <= lengthSegs; r++) {
      const t = r / lengthSegs;
      // Beefy curved orc/troll tusk hugging snugly outside the upper lip
      const cx = rootX + side * tuskLen * (0.14 * t + 0.10 * Math.sin(t * Math.PI * 0.85));
      const cy = rootY + tuskLen * (0.82 * t * t + 0.34 * t);
      const cz = rootZ + tuskLen * (0.34 * Math.sin(t * Math.PI * 0.65) + 0.08 * t);

      // Approximate tangent along tusk spine
      const t2 = Math.min(1, t + 0.02);
      const t1 = Math.max(0, t - 0.02);
      const dt = Math.max(1e-4, t2 - t1);
      const tx = (side * tuskLen * (0.14 * t2 + 0.10 * Math.sin(t2 * Math.PI * 0.85)) - side * tuskLen * (0.14 * t1 + 0.10 * Math.sin(t1 * Math.PI * 0.85))) / dt;
      const ty = (tuskLen * (0.82 * t2 * t2 + 0.34 * t2) - tuskLen * (0.82 * t1 * t1 + 0.34 * t1)) / dt;
      const tz = (tuskLen * (0.34 * Math.sin(t2 * Math.PI * 0.65) + 0.08 * t2) - tuskLen * (0.34 * Math.sin(t1 * Math.PI * 0.65) + 0.08 * t1)) / dt;
      const tl = Math.hypot(tx, ty, tz) || 1;
      const ux = tx / tl, uy = ty / tl, uz = tz / tl;

      // Orthonormal cross-section basis
      let b1x = -uz, b1y = 0, b1z = ux;
      let b1l = Math.hypot(b1x, b1y, b1z);
      if (b1l < 1e-4) { b1x = 1; b1y = 0; b1z = 0; b1l = 1; }
      b1x /= b1l; b1y /= b1l; b1z /= b1l;
      const b2x = uy * b1z - uz * b1y;
      const b2y = uz * b1x - ux * b1z;
      const b2z = ux * b1y - uy * b1x;

      // Taper smoothly to a sharp point at t=1
      const rad = baseRad * Math.pow(Math.max(0.015, 1 - t), 0.78);
      for (let a = 0; a < radialSegs; a++) {
        const ang = (a / radialSegs) * Math.PI * 2;
        const ca = Math.cos(ang), sa = Math.sin(ang);
        const wx = cx + (b1x * ca + b2x * sa) * rad;
        const wy = cy + (b1y * ca + b2y * sa) * rad;
        const wz = cz + (b1z * ca + b2z * sa) * rad;
        tmp.set(wx, wy, wz).applyMatrix4(headInv);
        posArr.push(tmp.x, tmp.y, tmp.z);
        uvArr.push(a / radialSegs, t);
      }
    }

    for (let r = 0; r < lengthSegs; r++) {
      for (let a = 0; a < radialSegs; a++) {
        const aNext = (a + 1) % radialSegs;
        const v00 = baseVert + r * radialSegs + a;
        const v01 = baseVert + r * radialSegs + aNext;
        const v10 = baseVert + (r + 1) * radialSegs + a;
        const v11 = baseVert + (r + 1) * radialSegs + aNext;
        idxArr.push(v00, v01, v11, v00, v11, v10);
      }
    }
  }

  const geom = new BufferGeometry();
  geom.setAttribute('position', new BufferAttribute(new Float32Array(posArr), 3));
  geom.setAttribute('uv', new BufferAttribute(new Float32Array(uvArr), 2));
  geom.setIndex(idxArr);
  geom.computeVertexNormals();
  geom.computeBoundingBox();
  geom.computeBoundingSphere();

  const mesh = new Mesh(geom, material);
  mesh.name = 'head.tusks';
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  return mesh;
}

const cachedRegionTris = new Map<string, Uint32Array>();
function getRegionTriangles(topology: BodyTopology, allowed: readonly number[]): Uint32Array {
  const key = `${topology.basisId}:${topology.skinVerts}:${allowed.join(',')}`;
  const existing = cachedRegionTris.get(key);
  if (existing) return existing;
  const out: number[] = [];
  for (let t = 0; t < topology.skinTri.length; t += 3) {
    const a = topology.skinTri[t], b = topology.skinTri[t + 1], c = topology.skinTri[t + 2];
    if (allowed.includes(topology.regions[a]) && allowed.includes(topology.regions[b]) && allowed.includes(topology.regions[c])) {
      out.push(a, b, c);
    }
  }
  const arr = new Uint32Array(out);
  cachedRegionTris.set(key, arr);
  return arr;
}

function recomputeSmoothNormals(positions: Float32Array, indices: Uint32Array): Float32Array {
  const n = new Float32Array(positions.length);
  for (let t = 0; t < indices.length; t += 3) {
    const a = indices[t] * 3;
    const b = indices[t + 1] * 3;
    const c = indices[t + 2] * 3;
    const abx = positions[b] - positions[a];
    const aby = positions[b + 1] - positions[a + 1];
    const abz = positions[b + 2] - positions[a + 2];
    const acx = positions[c] - positions[a];
    const acy = positions[c + 1] - positions[a + 1];
    const acz = positions[c + 2] - positions[a + 2];
    const nx = aby * acz - abz * acy;
    const ny = abz * acx - abx * acz;
    const nz = abx * acy - aby * acx;
    n[a] += nx; n[a + 1] += ny; n[a + 2] += nz;
    n[b] += nx; n[b + 1] += ny; n[b + 2] += nz;
    n[c] += nx; n[c + 1] += ny; n[c + 2] += nz;
  }
  for (let i = 0; i < n.length; i += 3) {
    const l = Math.hypot(n[i], n[i + 1], n[i + 2]);
    if (l > 1e-8) {
      n[i] /= l;
      n[i + 1] /= l;
      n[i + 2] /= l;
    } else {
      n[i] = 0;
      n[i + 1] = 1;
      n[i + 2] = 0;
    }
  }
  return n;
}

const HORIZONTAL_BIAS_GARMENTS = new Set(['cloak', 'robe', 'skirt', 'kilt', 'loincloth', 'tabard', 'poncho', 'tunic']);

function applyGarmentResidual(
  garment: DrapedGarmentResult,
  residual: CapturedPart,
  ease: number,
  drapedField?: BodyField,
): { positions: Float32Array; normals: Float32Array } {
  const nv = garment.positions.length / 3;
  const positions = Float32Array.from(garment.positions);
  const srcNormals = garment.normals;
  const yDamp = HORIZONTAL_BIAS_GARMENTS.has(garment.kind) ? 0.15 : 1.0;
  const isFootwear = garment.kind === 'boots' || garment.kind === 'sneakers';
  let floorMinY = 0;
  if (isFootwear) {
    let minY = Infinity;
    for (let v = 0; v < nv; v++) {
      const y = garment.positions[v * 3 + 1];
      if (y < minY) minY = y;
    }
    floorMinY = Number.isFinite(minY) ? Math.max(0, minY) : 0;
  }
  let anyInward = false;
  for (let v = 0; v < nv; v++) {
    const cov = Math.max(0, Math.min(1, residual.cover[v] ?? 0));
    const h = residual.heights[v] ?? 0;
    if (cov <= 1e-4 || Math.abs(h) <= 1e-5) continue;
    const d = Math.max(-0.025, Math.min(0.26, h)) * cov;
    if (d < 0) anyInward = true;
    const o = v * 3;
    let nx = srcNormals[o];
    let ny = srcNormals[o + 1] * yDamp;
    let nz = srcNormals[o + 2];
    const len = Math.hypot(nx, ny, nz);
    if (len > 1e-6) {
      nx /= len;
      ny /= len;
      nz /= len;
    }
    positions[o] += nx * d;
    positions[o + 1] += ny * d;
    positions[o + 2] += nz * d;
    if (isFootwear && positions[o + 1] < floorMinY) {
      positions[o + 1] = floorMinY;
    }
  }
  if (anyInward && drapedField && garment.kind !== 'belt') {
    drapedField.pushOut(positions, Math.max(0.0025, ease * 0.5));
  }
  const normals = recomputeSmoothNormals(positions, garment.indices);
  return { positions, normals };
}

function buildCapturedSkinShellMesh(
  skinGeom: BufferGeometry,
  residual: CapturedPart,
  ease: number,
  liveRig: LiveMpfbRig,
  material: MeshStandardMaterial,
  settings: { castShadow: boolean; receiveShadow: boolean },
): SkinnedMesh | null {
  const posAttr = skinGeom.getAttribute('position') as BufferAttribute;
  const normAttr = skinGeom.getAttribute('normal') as BufferAttribute;
  const uvAttr = skinGeom.getAttribute('uv') as BufferAttribute | undefined;
  const idx0Attr = skinGeom.getAttribute('skinIndex') as BufferAttribute;
  const w0Attr = skinGeom.getAttribute('skinWeight') as BufferAttribute;
  const idx1Attr = skinGeom.getAttribute('JOINTS_1') as BufferAttribute | undefined;
  const w1Attr = skinGeom.getAttribute('WEIGHTS_1') as BufferAttribute | undefined;
  const index = skinGeom.getIndex();
  if (!posAttr || !normAttr || !index || posAttr.count !== residual.vertices) return null;

  const keptTris: number[] = [];
  const remap = new Int32Array(posAttr.count).fill(-1);
  const keptVerts: number[] = [];
  for (let t = 0; t < index.count; t += 3) {
    const a = index.getX(t);
    const b = index.getX(t + 1);
    const c = index.getX(t + 2);
    const ca = residual.cover[a] ?? -1;
    const cb = residual.cover[b] ?? -1;
    const cc = residual.cover[c] ?? -1;
    if ((ca + cb + cc) / 3 <= 0.05) continue;
    for (const v of [a, b, c]) {
      if (remap[v] < 0) {
        remap[v] = keptVerts.length;
        keptVerts.push(v);
      }
      keptTris.push(remap[v]);
    }
  }
  if (!keptTris.length) return null;

  const nv = keptVerts.length;
  const positions = new Float32Array(nv * 3);
  const uvs = new Float32Array(nv * 2);
  const sIdx0 = new Uint16Array(nv * 4);
  const sW0 = new Float32Array(nv * 4);
  const sIdx1 = new Uint16Array(nv * 4);
  const sW1 = new Float32Array(nv * 4);

  for (let i = 0; i < nv; i++) {
    const v = keptVerts[i];
    const cov = Math.max(0, Math.min(1, residual.cover[v] ?? 0));
    const rawH = Math.max(ease, residual.heights[v] ?? ease);
    const offset = cov > 0 ? Math.max(ease * 0.65, rawH * cov) : ease * 0.55;
    positions[i * 3] = posAttr.getX(v) + normAttr.getX(v) * offset;
    positions[i * 3 + 1] = posAttr.getY(v) + normAttr.getY(v) * offset;
    positions[i * 3 + 2] = posAttr.getZ(v) + normAttr.getZ(v) * offset;
    if (uvAttr) {
      uvs[i * 2] = uvAttr.getX(v);
      uvs[i * 2 + 1] = uvAttr.getY(v);
    }
    for (let k = 0; k < 4; k++) {
      sIdx0[i * 4 + k] = idx0Attr.getComponent(v, k);
      sW0[i * 4 + k] = w0Attr.getComponent(v, k);
      if (idx1Attr && w1Attr) {
        sIdx1[i * 4 + k] = idx1Attr.getComponent(v, k);
        sW1[i * 4 + k] = w1Attr.getComponent(v, k);
      }
    }
  }

  const triIndices = Uint32Array.from(keptTris);
  const normals = recomputeSmoothNormals(positions, triIndices);
  const geom = new BufferGeometry();
  geom.setAttribute('position', new BufferAttribute(positions, 3));
  geom.setAttribute('normal', new BufferAttribute(normals, 3));
  geom.setAttribute('uv', new BufferAttribute(uvs, 2));
  geom.setIndex(new BufferAttribute(triIndices, 1));
  geom.setAttribute('skinIndex', new BufferAttribute(sIdx0, 4));
  geom.setAttribute('skinWeight', new BufferAttribute(sW0, 4));
  geom.setAttribute('JOINTS_1', new BufferAttribute(sIdx1, 4));
  geom.setAttribute('WEIGHTS_1', new BufferAttribute(sW1, 4));
  geom.computeBoundingSphere();
  geom.computeBoundingBox();

  const sk = new SkinnedMesh(geom, material);
  sk.name = 'garment.captured';
  sk.userData.part = 'top';
  sk.userData.capturedResidual = true;
  sk.bind(liveRig.skeleton, IDENTITY_BIND_MATRIX);
  sk.frustumCulled = false;
  sk.castShadow = settings.castShadow;
  sk.receiveShadow = settings.receiveShadow;
  return sk;
}

const SHOE_PARTS: Record<string, 'sole' | 'lace' | 'thread' | 'fitting'> = { sole: 'sole', laces: 'lace', stitching: 'thread', buttons: 'fitting' };

function buildDrapedGarmentMesh(
  garment: DrapedGarmentResult,
  morph: MorphEvaluation,
  fitted: FittedMpfbSkeleton,
  liveRig: LiveMpfbRig,
  material: MeshStandardMaterial,
  settings: { castShadow: boolean; receiveShadow: boolean },
  residual?: { part: CapturedPart; ease: number; drapedField?: BodyField; outfitQuality?: HumanQuality; meshQuality?: HumanQuality },
): SkinnedMesh {
  const mesh = morph.topology;
  const nv = garment.positions.length / 3;
  let transferredIdx: Uint16Array;
  let transferredW: Float32Array;

  if (garment.weightMode === 'rigid' && garment.rigidBones && garment.rigidBones.length) {
    transferredIdx = new Uint16Array(nv * 4);
    transferredW = new Float32Array(nv * 4);
    const resolved: Array<{ bi: number; w: number }> = [];
    let wSum = 0;
    for (const rb of garment.rigidBones) {
      const bi = liveRig.indexByName.get(rb.bone);
      if (bi !== undefined && rb.weight > 0) {
        resolved.push({ bi, w: rb.weight });
        wSum += rb.weight;
      }
    }
    if (!resolved.length) resolved.push({ bi: 0, w: 1 }), (wSum = 1);
    for (let v = 0; v < nv; v++) {
      for (let k = 0; k < Math.min(4, resolved.length); k++) {
        transferredIdx[v * 4 + k] = resolved[k].bi;
        transferredW[v * 4 + k] = resolved[k].w / wSum;
      }
    }
  } else if (garment.weightMode === 'shares' && garment.shares) {
    const { names, bones, shares } = garment.shares, ids = names.map((group) => group.map((name) => liveRig.indexByName.get(name) ?? 0)), per = names[0].length;
    transferredIdx = new Uint16Array(nv * 4);
    transferredW = new Float32Array(nv * 4);
    for (let v = 0; v < nv; v++) for (let j = 0; j < per; j++) {
      const share = shares[v * per + j];
      if (share <= 0) continue;
      transferredIdx[v * 4 + j] = ids[bones[v]][j];
      transferredW[v * 4 + j] = share;
    }
  } else if (garment.weightMode === 'legSplit' && garment.legSide && garment.legSide.length === nv) {
    transferredIdx = new Uint16Array(nv * 4);
    transferredW = new Float32Array(nv * 4);
    const isBoots = garment.kind === 'boots' || garment.kind === 'sneakers';
    const buckets: { flag: number; tris: Uint32Array; smooth: number }[] = [
      { flag: 1, tris: getRegionTriangles(morph.topology, isBoots ? [7, 9] : [7, 0]), smooth: isBoots ? 4 : 5 },
      { flag: -1, tris: getRegionTriangles(morph.topology, isBoots ? [8, 10] : [8, 0]), smooth: isBoots ? 4 : 5 },
      { flag: 0, tris: getRegionTriangles(morph.topology, [0, 7, 8]), smooth: 6 },
    ];
    for (const bucket of buckets) {
      const verts: number[] = [];
      for (let v = 0; v < nv; v++) if (garment.legSide[v] === bucket.flag) verts.push(v);
      if (!verts.length) continue;
      const subP = new Float32Array(verts.length * 3);
      for (let i = 0; i < verts.length; i++) {
        const v = verts[i];
        subP[i * 3] = garment.positions[v * 3];
        subP[i * 3 + 1] = garment.positions[v * 3 + 1];
        subP[i * 3 + 2] = garment.positions[v * 3 + 2];
      }
      const subRes = transferGarmentWeights(
        { P: morph.skinPositions, T: bucket.tris, idx: fitted.skinIdx8, w: fitted.skinW8, k: 8 },
        subP,
        undefined,
        { smoothRounds: bucket.smooth },
      );
      for (let i = 0; i < verts.length; i++) {
        const v = verts[i];
        for (let k = 0; k < 4; k++) {
          transferredIdx[v * 4 + k] = subRes.idx[i * 4 + k];
          transferredW[v * 4 + k] = subRes.w[i * 4 + k];
        }
      }
    }
    // The legs are sewn to each other along the rise. Bound apart, the seam would open as soon as the figure is posed.
    shareSeamWeights(garment.positions, transferredIdx, transferredW);
  } else {
    // Cloaks, tabards, and belts skin strictly to torso/pelvis bones so tails/belts never split between legs;
    // Tops exclude hands (5,6), head (1,2), and feet (9,10) so wrist cuffs never bind to fingers and collars never bind to the jaw.
    const torsoOnly = garment.weightMode === 'torso' || garment.kind === 'cloak' || garment.kind === 'tabard' || garment.kind === 'belt';
    const upperBodyOnly = garment.weightMode === 'upperBody' || garment.kind === 'poncho';
    const isShoulderArmor = garment.kind === 'armor' && garment.name.includes('pauldron');
    const isTop =
      garment.kind === 'tunic' ||
      garment.kind === 'robe' ||
      garment.kind === 'shirt' ||
      garment.kind === 'longsleeve' ||
      garment.kind === 'tee' ||
      garment.kind === 'tank' ||
      garment.kind === 'jerkin';
    const isForearmOrElbowBone = (name: string) =>
      /^(lowerarm|hand|wrist|thumb|index|middle|ring|pinky|upperarm_twist_02|h_elbow|h_forearm)/i.test(name);
    const getPonchoUpperBodyTriangles = (): Uint32Array => {
      // Include torso (region 0) plus ONLY the deltoid / upper-bicep shoulder cap of arms (regions 3, 4).
      // Excluding elbow/forearm triangles prevents hanging front/back poncho panels from binding to
      // lowerarm/elbow bones and folding into the belly when arms drop or bend forward.
      const disallowArmBone = new Uint8Array(liveRig.skeleton.bones.length);
      for (let bi = 0; bi < liveRig.skeleton.bones.length; bi++) {
        if (isForearmOrElbowBone(liveRig.skeleton.bones[bi].name)) disallowArmBone[bi] = 1;
      }
      const vCount = mesh.regions.length;
      const vertAllowed = new Uint8Array(vCount);
      for (let v = 0; v < vCount; v++) {
        const reg = mesh.regions[v];
        if (reg === 0) {
          vertAllowed[v] = 1;
        } else if (reg === 3 || reg === 4) {
          let badW = 0;
          for (let k = 0; k < 8; k++) {
            const bi = fitted.skinIdx8[v * 8 + k];
            const w = fitted.skinW8[v * 8 + k];
            if (w > 0 && bi < disallowArmBone.length && disallowArmBone[bi]) badW += w;
          }
          if (badW < 0.15) vertAllowed[v] = 1;
        }
      }
      const out: number[] = [];
      for (let t = 0; t < mesh.skinTri.length; t += 3) {
        const a = mesh.skinTri[t], b = mesh.skinTri[t + 1], c = mesh.skinTri[t + 2];
        if (vertAllowed[a] && vertAllowed[b] && vertAllowed[c]) out.push(a, b, c);
      }
      return new Uint32Array(out);
    };
    const isSkirt = garment.kind === 'skirt' || garment.kind === 'kilt';
    const sleeve = garment.sleeveSide;
    let sourceTris = mesh.skinTri;
    if (torsoOnly) sourceTris = getRegionTriangles(mesh, [0]);
    else if (upperBodyOnly) sourceTris = getPonchoUpperBodyTriangles();
    else if (isShoulderArmor) sourceTris = getRegionTriangles(mesh, [0, garment.name.endsWith('.R') ? 4 : 3]);
    else if (isSkirt) sourceTris = getRegionTriangles(mesh, [0, 7, 8]);
    else if (isTop || garment.kind === 'coat') sourceTris = getRegionTriangles(mesh, [0, 3, 4, 7, 8]);
    // A loose cuff can lie closer to the ribs than to the elbow. Use the
    // pattern's arm assignment, then smooth across the sewn armhole as usual.
    const armSurface = (region: number) => {
      if (!sleeve) return undefined;
      const tris = getRegionTriangles(mesh, [region]);
      return tris.length ? buildBodySurfaceIndex(morph.skinPositions, tris) : undefined;
    };
    const leftArm = armSurface(3), rightArm = armSurface(4);
    const transferred = transferGarmentWeights(
      { P: morph.skinPositions, T: sourceTris, idx: fitted.skinIdx8, w: fitted.skinW8, k: 8 },
      garment.positions,
      garment.indices,
      {
        // Spread the transition between legs on a closed skirt. Trouser
        // legs are transferred separately above and must stay independent.
        smoothRounds: upperBodyOnly || isSkirt ? 18 : torsoOnly ? 10 : 6,
        surfaceForVertex: sleeve && ((i) => {
          if (sleeve[i] > 0) return leftArm;
          if (sleeve[i] < 0) return rightArm;
          return undefined;
        }),
      },
    );
    transferredIdx = transferred.idx;
    transferredW = transferred.w;
    if (upperBodyOnly) {
      // MPFB2 torso region 0 carries small thigh_l/thigh_r blend weights along the hip border, and
      // upper-arm border vertices can carry trace elbow/forearm weights. Scrub lower-limb and
      // forearm/hand weights so strides never split the hem and elbow bends never crease the front apron.
      const pelvisIdx = liveRig.skeleton.bones.findIndex((b) => b.name === 'pelvis');
      const spineIdx = liveRig.skeleton.bones.findIndex((b) => b.name === 'spine_02');
      const isLegBone = new Uint8Array(liveRig.skeleton.bones.length);
      const isForearmBone = new Uint8Array(liveRig.skeleton.bones.length);
      for (let bi = 0; bi < liveRig.skeleton.bones.length; bi++) {
        const bn = liveRig.skeleton.bones[bi].name;
        if (/^(thigh|calf|foot|ball|h_thigh|h_knee|h_hamstring|h_glute|h_groin)/i.test(bn)) {
          isLegBone[bi] = 1;
        } else if (/^(lowerarm|hand|wrist|thumb|index|middle|ring|pinky|h_elbow|h_forearm)/i.test(bn)) {
          isForearmBone[bi] = 1;
        }
      }
      for (let v = 0; v < nv; v++) {
        let legSum = 0;
        let armSum = 0;
        let keptSum = 0;
        for (let k = 0; k < 4; k++) {
          const idx = transferredIdx[v * 4 + k];
          const w = transferredW[v * 4 + k];
          if (w > 0 && idx < isLegBone.length && isLegBone[idx]) {
            legSum += w;
            transferredW[v * 4 + k] = 0;
          } else if (w > 0 && idx < isForearmBone.length && isForearmBone[idx]) {
            armSum += w;
            transferredW[v * 4 + k] = 0;
          } else {
            keptSum += w;
          }
        }
        if (legSum > 0 || armSum > 0) {
          if (keptSum > 1e-4) {
            const inv = 1 / keptSum;
            for (let k = 0; k < 4; k++) transferredW[v * 4 + k] *= inv;
          } else {
            const fallback = legSum >= armSum ? pelvisIdx : (spineIdx >= 0 ? spineIdx : pelvisIdx);
            if (fallback >= 0) {
              transferredIdx[v * 4] = fallback;
              transferredW[v * 4] = 1;
              transferredW[v * 4 + 1] = 0;
              transferredW[v * 4 + 2] = 0;
              transferredW[v * 4 + 3] = 0;
            }
          }
        }
      }
    }
  }

  const idx1 = new Uint16Array(nv * 4);
  const w1 = new Float32Array(nv * 4);

  let residualMismatch: { garment: string; residualVertices: number; meshVertices: number; outfitQuality?: HumanQuality; meshQuality?: HumanQuality } | null = null;
  if (residual && residual.part.vertices !== nv) {
    residualMismatch = {
      garment: garment.name,
      residualVertices: residual.part.vertices,
      meshVertices: nv,
      outfitQuality: residual.outfitQuality,
      meshQuality: residual.meshQuality,
    };
    const qNote =
      residual.outfitQuality && residual.meshQuality && residual.outfitQuality !== residual.meshQuality
        ? ` (outfit quality "${residual.outfitQuality}" != build quality "${residual.meshQuality}")`
        : '';
    console.warn(
      `[parahuman] Skipped captured cloth residual on ${garment.name}: residual has ${residual.part.vertices} vertices, ` +
      `mesh has ${nv} vertices${qNote}. Carve the outfit at the same quality and garment configuration.`,
    );
  }
  const displaced =
    residual && residual.part.vertices === nv
      ? applyGarmentResidual(garment, residual.part, residual.ease, residual.drapedField)
      : null;

  const geom = new BufferGeometry();
  geom.setAttribute('position', new BufferAttribute(displaced ? displaced.positions : Float32Array.from(garment.positions), 3));
  geom.setAttribute('normal', new BufferAttribute(displaced ? displaced.normals : Float32Array.from(garment.normals), 3));
  geom.setAttribute('uv', new BufferAttribute(Float32Array.from(garment.uvs), 2));
  if (garment.uvsV1 && garment.uvsV1.length === garment.uvs.length) {
    geom.setAttribute('uv_v1', new BufferAttribute(Float32Array.from(garment.uvsV1), 2));
  }
  geom.setIndex(new BufferAttribute(Uint32Array.from(garment.indices), 1));
  geom.setAttribute('skinIndex', new BufferAttribute(transferredIdx, 4));
  geom.setAttribute('skinWeight', new BufferAttribute(transferredW, 4));
  geom.setAttribute('JOINTS_1', new BufferAttribute(idx1, 4));
  geom.setAttribute('WEIGHTS_1', new BufferAttribute(w1, 4));
  geom.computeBoundingSphere();
  geom.computeBoundingBox();

  if (garment.sleeveSide?.length === nv) sleeves.set(geom, Float32Array.from(garment.sleeveSide, Math.abs));
  const sk = new SkinnedMesh(geom, material);
  sk.name = garment.name;
  if (garment.closure) sk.geometry.userData.closure = garment.closure;
  if (garment.shoe) shoes.set(geom, garment.shoe);
  sk.userData.part = garment.kind;
  sk.userData.garmentStats = garment.stats;
  if (displaced) sk.userData.capturedResidual = true;
  if (residualMismatch) sk.userData.outfitResidualMismatch = residualMismatch;
  sk.bind(liveRig.skeleton, IDENTITY_BIND_MATRIX);
  sk.frustumCulled = false;
  sk.castShadow = settings.castShadow;
  sk.receiveShadow = settings.receiveShadow;
  return sk;
}

/** What hair can come to lie on. */
const underHair = (meshes: Readonly<Record<string, Mesh>>): BufferGeometry[] =>
  Object.entries(meshes).filter(([name]) => name === 'body.skin' || /^(garment|armor)\.(?!hat|boots|sneakers)/.test(name)).map(([, m]) => m.geometry);

/** Lays long hair again over clothes that took a new shape. */
const layAgain = new WeakMap<Mesh, (meshes: Readonly<Record<string, Mesh>>, moved?: HairLay | null) => { parts: Map<string, BufferGeometry>; strips?: MpfbHairBundle['strips'] }>();
/** The strips to lay the hair of a figure with, over what it wears now. */
export const stripsOf = (meshes: Readonly<Record<string, Mesh>>): HairStrips | null => (meshes['hair.main'] && layAgain.get(meshes['hair.main'])?.(meshes).strips?.()) ?? null;
export function relayHair(meshes: Readonly<Record<string, Mesh>>, moved?: HairLay | null): Map<Mesh, BufferGeometry> {
  const fresh = meshes['hair.main'] && layAgain.get(meshes['hair.main'])?.(meshes, moved).parts;
  return new Map([...(fresh ?? [])].filter(([name]) => meshes[name]).map(([name, geo]) => [meshes[name], geo]));
}

function hairGeometry(part: HairMeshData, liveRig: LiveMpfbRig): BufferGeometry {
  const nv = part.positions.length / 3;
  const headIdx = liveRig.indexByName.get('head') ?? 0;
  const neckIdx = liveRig.indexByName.get('neck_01') ?? headIdx;
  const chestIdx = liveRig.indexByName.get('spine_03') ?? neckIdx;

  const idx0 = new Uint16Array(nv * 4);
  const w0 = new Float32Array(nv * 4);
  const idx1 = new Uint16Array(nv * 4);
  const w1 = new Float32Array(nv * 4);

  for (let v = 0; v < nv; v++) {
    const tb = part.torsoBlend[v];
    if (part.bones) {
      const { ids, shares } = part.bones;
      idx0.set(ids.subarray(v * 8, v * 8 + 4), v * 4);
      w0.set(shares.subarray(v * 8, v * 8 + 4), v * 4);
      idx1.set(ids.subarray(v * 8 + 4, v * 8 + 8), v * 4);
      w1.set(shares.subarray(v * 8 + 4, v * 8 + 8), v * 4);
    } else if (tb <= 1e-4) {
      idx0[v * 4] = headIdx;
      w0[v * 4] = 1;
    } else {
      const wChest = tb * tb;
      const wNeck = tb * (1 - tb) * 1.4;
      const wHead = Math.max(0.05, 1 - wChest - wNeck);
      const inv = 1 / (wHead + wNeck + wChest);
      idx0[v * 4] = headIdx;
      w0[v * 4] = wHead * inv;
      idx0[v * 4 + 1] = neckIdx;
      w0[v * 4 + 1] = wNeck * inv;
      idx0[v * 4 + 2] = chestIdx;
      w0[v * 4 + 2] = wChest * inv;
    }
  }

  const geom = new BufferGeometry();
  geom.setAttribute('position', new BufferAttribute(part.positions, 3));
  geom.setAttribute('normal', new BufferAttribute(part.normals, 3));
  geom.setAttribute('uv', new BufferAttribute(part.uvs, 2));
  if (part.tangents) geom.setAttribute('tangent', new BufferAttribute(part.tangents, 4));
  geom.setAttribute('color', new BufferAttribute(part.colors, part.colors.length / nv));
  geom.setIndex(new BufferAttribute(part.indices, 1));
  geom.setAttribute('skinIndex', new BufferAttribute(idx0, 4));
  geom.setAttribute('skinWeight', new BufferAttribute(w0, 4));
  geom.setAttribute('JOINTS_1', new BufferAttribute(idx1, 4));
  geom.setAttribute('WEIGHTS_1', new BufferAttribute(w1, 4));
  geom.computeBoundingSphere();
  geom.computeBoundingBox();
  return geom;
}

function buildHairSkinnedMesh(
  part: HairMeshData,
  liveRig: LiveMpfbRig,
  material: MeshStandardMaterial,
  settings: { castShadow: boolean; receiveShadow: boolean },
): SkinnedMesh {
  const sk = new SkinnedMesh(hairGeometry(part, liveRig), material);
  sk.name = part.name;
  sk.userData.part = 'hair';
  sk.bind(liveRig.skeleton, IDENTITY_BIND_MATRIX);
  sk.frustumCulled = false;
  sk.castShadow = settings.castShadow;
  sk.receiveShadow = settings.receiveShadow;
  return sk;
}

export function buildMpfbSurfaces(
  morph: MorphEvaluation,
  fitted: FittedMpfbSkeleton,
  liveRig: LiveMpfbRig,
  params: HumanParams,
  mode: SurfaceMode,
  settings: { textures: boolean; seed: number; castShadow: boolean; receiveShadow: boolean },
  anatomy: Anatomy,
  wig?: WigSurface,
  drapedGarments: DrapedGarmentResult[] = [],
  quality: HumanQuality = 'medium',
  drapedField?: BodyField,
  outfit?: CapturedOutfit,
  kernel?: BodyKernel,
): Surfaces {
  const activeKernel = kernel ?? getBodyKernel(params['frame.basis']);
  const blockout = mode === 'blockout';
  const palette = makePalette(params);
  const materials = makeMaterials(palette, settings.seed, settings.textures && !blockout);
  if (!blockout && activeKernel.resolveSkinMaps) {
    const customSkin = activeKernel.resolveSkinMaps(params, morph);
    if (customSkin) {
      if (customSkin.map !== undefined) materials.skin.map = customSkin.map;
      if (customSkin.normalMap !== undefined) materials.skin.normalMap = customSkin.normalMap;
      if (customSkin.roughnessMap !== undefined) materials.skin.roughnessMap = customSkin.roughnessMap;
      materials.skin.needsUpdate = true;
    }
  }
  for (const m of [materials.skin, materials.top, materials.waistcoat, materials.cloak, materials.armor, materials.bottom, materials.shoe, materials.accent, materials.button, materials.waistcoatButton, materials.velvet]) {
    m.vertexColors = false;
  }
  for (const m of [materials.top, materials.waistcoat, materials.cloak, materials.armor, materials.guard, materials.bottom, materials.shoe, materials.accent, materials.hair, materials.brow, materials.facialHair]) {
    m.side = DoubleSide;
  }
  if (blockout) {
    materials.skin.color.set('#c4b9ad');
    materials.sclera.color.set('#c6beb3');
    materials.iris.color.set('#6a645d');
    materials.pupil.color.set('#3f3c38');
    materials.top.color.set('#8c96a2');
    materials.waistcoat.color.set('#8b8171');
    materials.cloak.color.set('#7a5b58');
    materials.armor.color.set('#969ea8');
    materials.armor.metalness = 0.25;
    materials.guard.color.set('#737c74');
    materials.bottom.color.set('#6b7078');
    materials.shoe.color.set('#5a4e46');
    materials.accent.color.set('#967c56');
    for (const m of [
      materials.skin, materials.sclera, materials.iris, materials.pupil,
      materials.top, materials.waistcoat, materials.cloak, materials.armor, materials.guard, materials.bottom, materials.shoe, materials.accent,
    ]) {
      m.roughness = 0.86;
    }
  } else {
    materials.skin.roughness = 0.66;
    materials.hair.roughness = 0.56;
    materials.brow.roughness = 0.64;
    materials.facialHair.roughness = 0.64;
    if (params['style.facialHair'] === 'stubble') {
      materials.facialHair.color.copy(palette.stubbleTint);
      materials.facialHair.roughness = 0.78;
    }
    materials.top.roughness = 0.88;
    materials.cloak.roughness = 0.92;
    materials.armor.roughness = 0.32;
    materials.armor.metalness = 0.74;
    Object.assign(materials.guard, { composite: { roughness: 0.6 }, leather: { roughness: 0.5 }, metal: { roughness: 0.34, metalness: 0.74 } }[params['outfit.guardFinish'] ?? 'composite']);
    materials.bottom.roughness = 0.90;
    materials.shoe.roughness = isLasted(params['outfit.shoes']) ? 0.5 : 0.62;
    // Horn and jet on buttons, brass on eyelets.
    if (params['outfit.shoes'] === 'button-boots') Object.assign(materials.fitting, { roughness: 0.24, metalness: 0 }).color.set('#17120f');
    materials.accent.roughness = 0.56;
  }
  enable8WeightSkinning(materials.skin);
  enable8WeightSkinning(materials.hair);
  for (const m of [materials.locks, materials.scalp, materials.hat, materials.hatBand, materials.hatLining]) enable8WeightSkinning(m);
  if (isScalpHair(params['style.hairStyle']) && settings.textures && !blockout) fineLocks(materials.locks, settings.seed + 6);
  // Silk plush shines, wool felt does not.
  materials.hat.roughness = params['outfit.hat'] === 'top-hat' ? 0.55 : 0.92;
  enable8WeightSkinning(materials.brow);
  enable8WeightSkinning(materials.facialHair);
  enable8WeightSkinning(materials.top);
  enable8WeightSkinning(materials.cloak);
  enable8WeightSkinning(materials.armor);
  enable8WeightSkinning(materials.guard);
  enable8WeightSkinning(materials.bottom);
  enable8WeightSkinning(materials.shoe);
  enable8WeightSkinning(materials.accent);
  enable8WeightSkinning(materials.velvet);
  enable8WeightSkinning(materials.waistcoat);
  for (const [button, style] of [[materials.button, params['outfit.buttons']], [materials.waistcoatButton, params['outfit.waistcoatButtons']]] as const) {
    enable8WeightSkinning(button);
    if (style === 'brass') Object.assign(button, { metalness: 0.85, roughness: 0.34 });
    if (style === 'covered') button.roughness = 0.9;
  }

  const body = new Group();
  body.name = 'body';
  const headDetails = new Group();
  headDetails.name = 'head-details';

  const skinGeom = activeKernel.buildSkinGeometry(morph, fitted, params, quality);
  const exprDict = activeKernel.attachExpressions(skinGeom, morph);
  const skinMesh = new SkinnedMesh(skinGeom, materials.skin);
  skinMesh.name = 'body.skin';
  addPreviewWear(skinMesh, materials.skin, morph.landmarks);
  skinMesh.userData.part = 'skin';
  skinMesh.userData.kernel = morph.editLine.kernel;
  skinMesh.userData.basis = activeKernel.id;
  skinMesh.userData.quality = quality;
  skinMesh.updateMorphTargets();
  skinMesh.morphTargetDictionary = exprDict;
  skinMesh.bind(liveRig.skeleton, IDENTITY_BIND_MATRIX);
  skinMesh.frustumCulled = false;
  skinMesh.castShadow = settings.castShadow;
  skinMesh.receiveShadow = settings.receiveShadow;
  body.add(skinMesh);

  const eyes = buildMpfbEyes(morph, liveRig, materials, quality);
  headDetails.add(eyes.group);
  const headWorldMat = new Matrix4().fromArray(liveRig.restWorldCol.get('head')!);
  const headInvMat = headWorldMat.clone().invert();
  const mouthInterior = buildMouthInteriorMesh(morph, headInvMat, morph.skinPositions);
  headDetails.add(mouthInterior);

  const meshes: Record<string, Mesh> = { 'body.skin': skinMesh, 'mouth.interior': mouthInterior };
  const tusksMesh = buildHeadTusks(morph, headInvMat, params['head.tusks'] ?? 0, materials.ivory, quality);
  if (tusksMesh) {
    headDetails.add(tusksMesh);
    meshes['head.tusks'] = tusksMesh;
  }

  const materialFor = ({ kind, name }: DrapedGarmentResult): MeshStandardMaterial => {
    if (kind === 'armor') return materials.armor;
    if (kind === 'waistcoat' && wearsWaistcoat(params)) return materials.waistcoat;
    if (kind === 'cloak' || kind === 'tabard' || kind === 'poncho' || kind === 'coat' || kind === 'waistcoat' || kind === 'apron') return materials.cloak;
    if (
      kind === 'trousers' ||
      kind === 'breeches' ||
      kind === 'jeans' ||
      kind === 'shorts' ||
      kind === 'skirt' ||
      kind === 'kilt' ||
      kind === 'loincloth'
    ) return materials.bottom;
    if (kind === 'boots' || kind === 'sneakers') return SHOE_PARTS[name.split('.')[2]] ? materials[SHOE_PARTS[name.split('.')[2]]] : materials.shoe;
    if (kind === 'belt') return materials.accent;
    return materials.top;
  };

  for (const g of drapedGarments) {
    const resPart = outfit?.garmentResiduals?.[g.name];
    const gMesh = buildDrapedGarmentMesh(
      g,
      morph,
      fitted,
      liveRig,
      materialFor(g),
      settings,
      resPart ? { part: resPart, ease: outfit!.ease, drapedField, outfitQuality: outfit!.quality, meshQuality: quality } : undefined,
    );
    body.add(gMesh);
    meshes[g.name] = gMesh;
  }
  addTailoredPieces(meshes, params, materials);

  if (outfit?.garmentResiduals) {
    const builtNames = new Set(drapedGarments.map((g) => g.name));
    for (const [name, part] of Object.entries(outfit.garmentResiduals)) {
      if (name === 'body.skin' || builtNames.has(name)) continue;
      if (part.heights.some((h) => Math.abs(h) > 1e-4)) {
        console.warn(
          `[parahuman] Captured cloth residual for "${name}" (${part.vertices} vertices) has no matching garment mesh on this figure.`,
        );
      }
    }
  }

  const skinResidual = outfit?.garmentResiduals?.['body.skin'] ?? outfit?.parts?.['body.skin'];
  if (skinResidual && outfit) {
    const skinVertCount = (skinGeom.getAttribute('position') as BufferAttribute | undefined)?.count ?? 0;
    if (skinResidual.vertices !== skinVertCount) {
      const qNote = outfit.quality !== quality ? ` (outfit quality "${outfit.quality}" != build quality "${quality}")` : '';
      console.warn(
        `[parahuman] Skipped captured skin residual on body.skin: residual has ${skinResidual.vertices} vertices, ` +
        `mesh has ${skinVertCount} vertices${qNote}.`,
      );
      skinMesh.userData.outfitResidualMismatch = {
        garment: 'body.skin',
        residualVertices: skinResidual.vertices,
        meshVertices: skinVertCount,
        outfitQuality: outfit.quality,
        meshQuality: quality,
      };
    }
    const capturedShell = buildCapturedSkinShellMesh(
      skinGeom,
      skinResidual,
      outfit.ease,
      liveRig,
      materials.top,
      settings,
    );
    if (capturedShell) {
      body.add(capturedShell);
      meshes[capturedShell.name] = capturedShell;
    }
  }

  if (!blockout) {
    if (wig) {
      const hairGroup = new Group();
      hairGroup.name = 'hair';
      const headQ = liveRig.restWorldQuat.get('head');
      if (headQ) hairGroup.quaternion.copy(headQ).invert();
      const wigMesh = buildWig(anatomy, wig, materials.hair);
      hairGroup.add(wigMesh);
      headDetails.add(hairGroup);
      meshes.hair = wigMesh;
      // Still keep sculpted eyebrows and facial hair when wearing a custom wig.
      const browBundle = buildMpfbHair(morph, { ...params, 'style.hairStyle': 'bald' }, quality, drapedField);
      for (const part of browBundle.parts) {
        if (part.materialKind === 'hair') continue;
        const sk = buildHairSkinnedMesh(part, liveRig, materials[part.materialKind], settings);
        body.add(sk);
        meshes[part.name] = sk;
      }
    } else {
      const headBone = liveRig.indexByName.get('head') ?? 0;
      const grow = (over: Readonly<Record<string, Mesh>>, moved?: HairLay | null): MpfbHairBundle => buildMpfbHair(morph, params, quality, drapedField, { meshes: underHair(over), headBone, moved });
      const hairBundle = grow(meshes);
      for (const part of hairBundle.parts) {
        const sk = buildHairSkinnedMesh(part, liveRig, materials[part.materialKind], settings);
        body.add(sk);
        meshes[part.name] = sk;
        if (part.name === 'hair.main') {
          meshes.hair = sk;
          if (part.bones) layAgain.set(sk, (over, moved) => { const { parts, strips } = grow(over, moved); return { strips, parts: new Map(parts.filter((p) => p.bones).map((p) => [p.name, hairGeometry(p, liveRig)])) }; });
        }
      }
    }
  }

  for (const g of [body, headDetails]) {
    g.traverse((o) => {
      if (o instanceof Mesh) {
        o.castShadow = settings.castShadow;
        o.receiveShadow = settings.receiveShadow;
      }
    });
  }

  return {
    body,
    headDetails,
    face: {
      group: eyes.group,
      leftIris: eyes.leftIris,
      rightIris: eyes.rightIris,
    } as unknown as Surfaces['face'],
    meshes,
    materials,
    palette,
    seams: [],
  };
}

function resolveDrapedGarments(
  kernel: BodyKernel,
  morph: MorphEvaluation,
  params: HumanParams,
  quality: HumanQuality = 'medium',
  maxStep?: number,
  needsField = false,
): { garments: DrapedGarmentResult[]; field?: BodyField } {
  if (maxStep !== undefined && maxStep < 7) return { garments: [] };
  const top = params['outfit.top'];
  const topStyle: PatternTunicStyle | 'none' =
    top === 'tunic' ||
    top === 'robe' ||
    top === 'shirt' ||
    top === 'longsleeve' ||
    top === 'tee' ||
    top === 'tank' ||
    top === 'jerkin'
      ? top
      : 'none';
  const bottom = params['outfit.bottom'];
  const bottomStyle: PatternBottomStyle | 'none' =
    bottom === 'trousers' ||
    bottom === 'breeches' ||
    bottom === 'jeans' ||
    bottom === 'shorts' ||
    bottom === 'skirt' ||
    bottom === 'long-skirt' ||
    bottom === 'kilt' ||
    bottom === 'loincloth'
      ? bottom
      : 'none';
  const cloakStyle = params['outfit.cloak'] ?? 'none';
  const armorStyle = params['outfit.armor'] ?? 'none';
  const beltStyle = params['outfit.belt'] ?? 'none';
  const shoes = params['outfit.shoes'];
  const bootStyle: PatternBootStyle =
    shoes === 'riding-boots' || shoes === 'boots' || shoes === 'sneakers' || isLasted(shoes) ? shoes : 'none';

  const waistcoat = wearsWaistcoat(params);

  if (topStyle === 'none' && bottomStyle === 'none' && cloakStyle === 'none' && !waistcoat && armorStyle === 'none' && bootStyle === 'none') {
    return { garments: [] };
  }
  const mesh = morph.topology;
  const wardrobeReq = {
    bottomStyle,
    topStyle,
    cloakStyle,
    waistcoat,
    armorStyle,
    beltStyle,
    bootStyle,
    fit: params['outfit.fit'],
    fullness: params['outfit.fullness'],
    hemLength: params['outfit.hemLength'],
    sleeveLength: params['outfit.sleeveLength'],
    // A cut collar is sewn to a plain high neck.
    neckline: isCutCollar(params['outfit.neckline']) ? 'mandarin' : params['outfit.neckline'],
    neckDepth: params['outfit.neckDepth'] - (isCutCollar(params['outfit.neckline']) ? 0.018 : 0),
    neckWidth: params['outfit.neckWidth'],
    hemFlare: params['outfit.hemFlare'],
    bootHeight: params['outfit.bootHeight'],
    bootCuffHeight: params['outfit.bootCuffHeight'],
    bootFlare: params['outfit.bootFlare'],
    quality,
    runCoverage: quality !== 'low',
    bareCoat: (params['outfit.lapels'] ?? 'soft') !== 'soft',
    shoes: {
      toe: params['outfit.toeShape'], cap: params['outfit.toeCap'], heel: params['outfit.heelHeight'],
      cuff: params['outfit.bootCuff'] === 'turned' ? params['outfit.bootCuffHeight'] : 0, covered: trousersAtBoots(params) === 'over',
    },
  };

  let garments: DrapedGarmentResult[];
  let field: BodyField | undefined;
  if (kernel.id === 'mpfb' && hasDetailMorphOverrides(params)) {
    const baseMorph = kernel.evaluateMorph(stripDetailMorphOverrides(params), { maxStep });
    const baseBundle = drapeFullWardrobe(baseMorph, mesh.skinTri, wardrobeReq);
    garments = transferWardrobeToMorph(baseBundle, baseMorph, morph, mesh.skinTri, mesh.regions);
    if (isLasted(bootStyle)) garments = [...garments.filter((g) => g.kind !== 'boots'), ...lastedShoes(morph, wardrobeReq)];
    field = needsField ? new BodyField(morph.skinPositions, mesh.skinTri, 0.018, 0.14) : undefined;
  } else {
    const bundle = drapeFullWardrobe(morph, mesh.skinTri, wardrobeReq);
    garments = bundle.garments;
    field = bundle.field;
  }

  if (maxStep !== undefined) {
    const keep = Math.max(0, maxStep - 6);
    if (keep < garments.length) return { garments: garments.slice(0, keep), field };
  }
  return { garments, field };
}

function buildMpfbEditLine(
  morph: MorphEvaluation,
  fitted: FittedMpfbSkeleton,
  breastInf: number,
  drapedGarments: DrapedGarmentResult[],
): EditLine {
  const baseBounds = morph.editLine.steps[morph.editLine.steps.length - 1].bounds;
  const rigStep = {
    index: morph.editLine.steps.length,
    stage: 'rigFit' as const,
    label: `123-bone rig fit (121 game + breast_l/r, ${fitted.knucklesMoved.length} knuckles adjusted)`,
    params: {
      bones: fitted.bones.length,
      scale: Number(fitted.scale.toFixed(4)),
      breastInfluence: Number(breastInf.toFixed(3)),
    },
    targetsApplied: [],
    maxDisplacementMm: 0,
    bounds: baseBounds,
  };
  const garmentSteps = drapedGarments.map((g, i) => ({
    index: morph.editLine.steps.length + 1 + i,
    stage: 'garment' as const,
    label: `Pattern drape: ${g.kind} (${g.stats.verts}v, strain95 ${(g.stats.strain95 * 100).toFixed(1)}%, ${g.stats.drapeMs}ms)`,
    params: {
      garment: g.name,
      verts: g.stats.verts,
      tris: g.stats.tris,
      strain95Pct: Number((g.stats.strain95 * 100).toFixed(2)),
      insideVerts: g.stats.insideCount,
      selfCrossings: g.stats.selfCrossings,
      ...(g.stats.coverage
        ? {
            coveredShare: g.stats.coverage.coveredShare,
            meanClearanceMm: g.stats.coverage.meanClearanceMm,
            holes: g.stats.coverage.holeCount,
          }
        : {}),
    },
    targetsApplied: [],
    maxDisplacementMm: 0,
    bounds: baseBounds,
  }));

  const steps = [...morph.editLine.steps, rigStep, ...garmentSteps];
  return {
    kernel: morph.editLine.kernel,
    totalSteps: Math.max(7, steps.length),
    evaluatedSteps: steps.length,
    steps,
  };
}

function diagnosticBreastInfluence(params: HumanParams, fitted: FittedMpfbSkeleton): number {
  if (!fitted.bones.some((b) => b.kind === 'breast')) return 0;
  const fem = 1 - Math.min(1, Math.max(0, params['body.gender']));
  const bust = Math.min(1, Math.max(0, params['body.chestShape']));
  const femaleFactor = Math.max(fem, bust > 0.25 ? Math.min(1, (bust - 0.25) / 0.45) : 0);
  if (femaleFactor <= 0.05) return 0;
  return Math.min(1, femaleFactor * (0.25 + 0.75 * bust));
}

/** Full initial build of a parametric human using the `BodyKernel` selected by `params['frame.basis']`. */
export function buildMpfbHuman(
  params: HumanParams,
  mode: SurfaceMode,
  settings: { textures: boolean; seed: number; castShadow: boolean; receiveShadow: boolean },
  options: { maxStep?: number; wig?: WigSurface; outfit?: CapturedOutfit; quality?: HumanQuality; clothQuality?: HumanQuality; kernel?: BodyKernel } = {},
): MpfbBuildBundle {
  const quality: HumanQuality = options.quality ?? 'medium';
  const clothQuality: HumanQuality = options.clothQuality ?? quality;
  const kernel = options.kernel ?? getBodyKernel(params['frame.basis']);
  const morph = kernel.evaluateMorph(params, { maxStep: options.maxStep });
  const fitted = kernel.fitSkeleton(morph, params);
  const breastInf = diagnosticBreastInfluence(params, fitted);
  const liveRig = kernel.buildLiveRig(fitted, morph.heightM);
  const skeleton = buildMpfbBuiltSkeleton(liveRig);
  const anatomy = buildAnatomyAdapter(params, morph, liveRig);
  const isGuide = mode === 'mannequin' || mode === 'stick';
  const { garments: drapedGarments, field: drapedField } = isGuide
    ? { garments: [] as DrapedGarmentResult[], field: undefined }
    : resolveDrapedGarments(kernel, morph, params, clothQuality, options.maxStep, Boolean(options.outfit));
  const surfaces = isGuide
    ? buildMannequinSurfaces(anatomy, skeleton, quality, mode, settings, { morph, enableSkin8: enable8WeightSkinning })
    : buildMpfbSurfaces(morph, fitted, liveRig, params, mode, settings, anatomy, options.wig, drapedGarments, quality, drapedField, options.outfit, kernel);
  const editLine = buildMpfbEditLine(morph, fitted, breastInf, drapedGarments);

  return { kernel, morph, fitted, liveRig, skeleton, anatomy, surfaces, editLine };
}

/** Rebuild an existing human in-place on parameter change within the same `BodyKernel`, preserving pose. */
export function rebuildMpfbHuman(
  liveRig: LiveMpfbRig,
  existingSkeleton: BuiltSkeleton,
  params: HumanParams,
  mode: SurfaceMode,
  settings: { textures: boolean; seed: number; castShadow: boolean; receiveShadow: boolean },
  options: { maxStep?: number; wig?: WigSurface; outfit?: CapturedOutfit; quality?: HumanQuality; clothQuality?: HumanQuality } = {},
): Omit<MpfbBuildBundle, 'liveRig' | 'skeleton'> & { skeleton: BuiltSkeleton } {
  const quality: HumanQuality = options.quality ?? 'medium';
  const clothQuality: HumanQuality = options.clothQuality ?? quality;
  const kernel = getBodyKernel(params['frame.basis']);
  const morph = kernel.evaluateMorph(params, { maxStep: options.maxStep });
  const fitted = kernel.fitSkeleton(morph, params);
  const breastInf = diagnosticBreastInfluence(params, fitted);
  kernel.refitLiveRig(liveRig, fitted, morph.heightM);

  // Sync rest positions on the BuiltSkeleton view
  for (const [bid, mName] of Object.entries(BONE_ID_TO_MPFB) as [BoneId, string][]) {
    const col = liveRig.restWorldCol.get(mName);
    const rp = existingSkeleton.restPositions.get(bid);
    if (col && rp) {
      rp.x = col[12];
      rp.y = col[13];
      rp.z = col[14];
    }
  }
  for (const side of SIDES) {
    existingSkeleton.handControls[side].fitContacts(undefined as never, undefined as never);
  }

  const anatomy = buildAnatomyAdapter(params, morph, liveRig);
  const isGuide = mode === 'mannequin' || mode === 'stick';
  const { garments: drapedGarments, field: drapedField } = isGuide
    ? { garments: [] as DrapedGarmentResult[], field: undefined }
    : resolveDrapedGarments(kernel, morph, params, clothQuality, options.maxStep, Boolean(options.outfit));
  const surfaces = isGuide
    ? buildMannequinSurfaces(anatomy, existingSkeleton, quality, mode, settings, { morph, enableSkin8: enable8WeightSkinning })
    : buildMpfbSurfaces(morph, fitted, liveRig, params, mode, settings, anatomy, options.wig, drapedGarments, quality, drapedField, options.outfit, kernel);
  const editLine = buildMpfbEditLine(morph, fitted, breastInf, drapedGarments);

  return { kernel, morph, fitted, skeleton: existingSkeleton, anatomy, surfaces, editLine };
}

/** Apply Euler degrees in model-space to a public BoneId on the 123-bone MPFB rig. */
export function setMpfbPublicBoneEuler(liveRig: LiveMpfbRig, boneId: BoneId, eulerDeg: [number, number, number]): void {
  const mName = BONE_ID_TO_MPFB[boneId];
  if (!mName) return;
  const q = new Quaternion().setFromEuler(new Euler(eulerDeg[0] * DEG, eulerDeg[1] * DEG, eulerDeg[2] * DEG, 'XYZ'));
  setMpfbBoneModelRotation(liveRig, mName, q);
}

/** Read model-space Euler degrees for a public BoneId on the 123-bone MPFB rig. */
export function getMpfbPublicBoneEuler(liveRig: LiveMpfbRig, boneId: BoneId): [number, number, number] {
  const mName = BONE_ID_TO_MPFB[boneId];
  if (!mName) return [0, 0, 0];
  const q = getMpfbBoneModelRotation(liveRig, mName);
  const e = new Euler().setFromQuaternion(q, 'XYZ');
  const r = 180 / Math.PI;
  return [e.x * r, e.y * r, e.z * r];
}

const _skin8V = new Vector3();
const _skin8Out = new Vector3();
const _skin8Tmp = new Vector3();

/** Compute CPU-skinned vertex position using all 8 bone influences for accurate diagnostics & grounding. */
export function getSkinnedVertex8(mesh: SkinnedMesh, vertexIndex: number, target = new Vector3()): Vector3 {
  const geom = mesh.geometry;
  const pos = geom.getAttribute('position');
  const si0 = geom.getAttribute('skinIndex');
  const sw0 = geom.getAttribute('skinWeight');
  const si1 = geom.getAttribute('JOINTS_1');
  const sw1 = geom.getAttribute('WEIGHTS_1');
  _skin8V.set(pos.getX(vertexIndex), pos.getY(vertexIndex), pos.getZ(vertexIndex));
  _skin8V.applyMatrix4(mesh.bindMatrix);
  _skin8Out.set(0, 0, 0);
  const { bones, boneInverses } = mesh.skeleton;
  const accum = (bi: number, wt: number) => {
    if (wt <= 0) return;
    _skin8Tmp.copy(_skin8V).applyMatrix4(boneInverses[bi]).applyMatrix4(bones[bi].matrixWorld);
    _skin8Out.addScaledVector(_skin8Tmp, wt);
  };
  accum(si0.getX(vertexIndex), sw0.getX(vertexIndex));
  accum(si0.getY(vertexIndex), sw0.getY(vertexIndex));
  accum(si0.getZ(vertexIndex), sw0.getZ(vertexIndex));
  accum(si0.getW(vertexIndex), sw0.getW(vertexIndex));
  if (si1 && sw1) {
    accum(si1.getX(vertexIndex), sw1.getX(vertexIndex));
    accum(si1.getY(vertexIndex), sw1.getY(vertexIndex));
    accum(si1.getZ(vertexIndex), sw1.getZ(vertexIndex));
    accum(si1.getW(vertexIndex), sw1.getW(vertexIndex));
  }
  return target.copy(_skin8Out).applyMatrix4(mesh.bindMatrixInverse);
}

export { applyTwistAndHelperSolve, resetLiveMpfbRig, fingerBone };
