/**
 * Pure-TypeScript BVH parser for Kimodo (`SOMA-77`), `SOMA-30`, `SMPL-X`, and Mixamo `.bvh`
 * motion clips. Produces a clean Three.js `Group` + `Skeleton` + `AnimationClip` normalized
 * to Y-up metres with quaternion hemisphere continuity.
 */
import {
  AnimationClip,
  Bone,
  Group,
  Quaternion,
  QuaternionKeyframeTrack,
  Skeleton,
  Vector3,
  VectorKeyframeTrack,
  type KeyframeTrack,
} from 'three';

const DEG2RAD = Math.PI / 180;

export type DetectedBvhSkeletonKind = 'soma-77' | 'soma-30' | 'smplx-22' | 'mixamo' | 'generic';

export interface ParsedBvhJoint {
  name: string;
  parentIndex: number;
  offset: [number, number, number];
  channels: string[];
  channelStart: number;
  isEndSite: boolean;
}

export interface ParsedBvhMotion {
  root: Group;
  skeleton: Skeleton;
  clip: AnimationClip;
  fps: number;
  frameCount: number;
  unitScale: number;
  skeletonKind: DetectedBvhSkeletonKind;
  joints: ParsedBvhJoint[];
}

export interface ParseBvhOptions {
  /** Override clip name (default `'BVH_Clip'`). */
  clipName?: string;
  /** Explicit unit scale multiplier (default: auto-detects `0.01` when Hips world Y > 10 cm). */
  unitScale?: number;
}

function detectBvhSkeletonKind(names: readonly string[]): DetectedBvhSkeletonKind {
  const set = new Set(names);
  if (set.has('LeftShin') && set.has('Spine1') && set.has('Chest')) {
    if (set.has('LeftHandIndex4') || set.has('LeftHandThumb3')) return 'soma-77';
    return 'soma-30';
  }
  if (set.has('left_hip') && set.has('left_knee') && set.has('pelvis')) return 'smplx-22';
  if (
    set.has('LeftUpLeg') ||
    set.has('mixamorig:LeftUpLeg') ||
    set.has('mixamorigLeftUpLeg')
  ) {
    return 'mixamo';
  }
  return 'generic';
}

const AXIS_X = new Vector3(1, 0, 0);
const AXIS_Y = new Vector3(0, 1, 0);
const AXIS_Z = new Vector3(0, 0, 1);

/**
 * Parses an ASCII `.bvh` text payload into a Three.js `Group`, `Skeleton`, and `AnimationClip`.
 */
export function parseBvhToClip(bvhText: string, options: ParseBvhOptions = {}): ParsedBvhMotion {
  const lines = bvhText.split(/\r?\n/);
  const joints: ParsedBvhJoint[] = [];
  const stack: number[] = [];
  let totalChannels = 0;
  let motionLineIdx = -1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    if (line === 'MOTION') {
      motionLineIdx = i;
      break;
    }

    const tokens = line.split(/\s+/);
    const head = tokens[0];
    if (head === 'ROOT' || head === 'JOINT') {
      const name = tokens.slice(1).join(' ') || `Joint_${joints.length}`;
      const parentIndex = stack.length > 0 ? stack[stack.length - 1] : -1;
      const idx = joints.length;
      joints.push({
        name,
        parentIndex,
        offset: [0, 0, 0],
        channels: [],
        channelStart: totalChannels,
        isEndSite: false,
      });
      stack.push(idx);
    } else if (head === 'End' && tokens[1] === 'Site') {
      const parentIndex = stack.length > 0 ? stack[stack.length - 1] : -1;
      const parentName = parentIndex >= 0 ? joints[parentIndex].name : 'Root';
      const idx = joints.length;
      joints.push({
        name: `${parentName}_End`,
        parentIndex,
        offset: [0, 0, 0],
        channels: [],
        channelStart: totalChannels,
        isEndSite: true,
      });
      stack.push(idx);
    } else if (head === 'OFFSET' && stack.length > 0 && tokens.length >= 4) {
      const cur = joints[stack[stack.length - 1]];
      cur.offset = [Number(tokens[1]) || 0, Number(tokens[2]) || 0, Number(tokens[3]) || 0];
    } else if (head === 'CHANNELS' && stack.length > 0 && tokens.length >= 2) {
      const count = Math.max(0, parseInt(tokens[1], 10) || 0);
      const cur = joints[stack[stack.length - 1]];
      cur.channelStart = totalChannels;
      cur.channels = tokens.slice(2, 2 + count);
      totalChannels += count;
    } else if (head === '}') {
      stack.pop();
    }
  }

  if (joints.length === 0) {
    throw new Error('parseBvhToClip: no joints found in BVH HIERARCHY');
  }

  // Parse MOTION section
  let declaredFrames = 0;
  let frameTime = 1 / 30;
  const frameRows: number[][] = [];
  if (motionLineIdx >= 0) {
    for (let i = motionLineIdx + 1; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      if (/^Frames:/i.test(line)) {
        declaredFrames = Math.max(0, parseInt(line.replace(/^Frames:\s*/i, ''), 10) || 0);
      } else if (/^Frame\s+Time:/i.test(line)) {
        const ft = parseFloat(line.replace(/^Frame\s+Time:\s*/i, ''));
        if (Number.isFinite(ft) && ft > 0) frameTime = ft;
      } else {
        const vals = line.split(/\s+/).map(Number);
        if (vals.length >= totalChannels && vals.every(Number.isFinite)) {
          frameRows.push(vals);
        }
      }
    }
  }
  const frameCount = declaredFrames > 0 ? Math.min(declaredFrames, frameRows.length) : frameRows.length;
  const fps = frameTime > 1e-6 ? Math.round((1 / frameTime) * 1000) / 1000 : 30;

  // Estimate rest Hips world Y to auto-detect centimetre vs metre units
  const worldRestY = new Array<number>(joints.length).fill(0);
  let hipsWorldY = 0;
  let maxRestY = 0;
  for (let i = 0; i < joints.length; i++) {
    const p = joints[i].parentIndex;
    worldRestY[i] = (p >= 0 ? worldRestY[p] : 0) + joints[i].offset[1];
    if (/^(?:Hips|pelvis|mixamorig:?Hips)$/i.test(joints[i].name)) {
      hipsWorldY = Math.abs(worldRestY[i]);
    }
    if (Math.abs(worldRestY[i]) > maxRestY) maxRestY = Math.abs(worldRestY[i]);
  }
  const unitScale =
    options.unitScale && options.unitScale > 0
      ? options.unitScale
      : hipsWorldY > 10 || maxRestY > 20
        ? 0.01
        : 1.0;

  // Build Three.js bone hierarchy
  const root = new Group();
  root.name = 'BVHRoot';
  const bones: Bone[] = [];
  for (let i = 0; i < joints.length; i++) {
    const j = joints[i];
    const b = new Bone();
    b.name = j.name;
    b.position.set(j.offset[0] * unitScale, j.offset[1] * unitScale, j.offset[2] * unitScale);
    b.quaternion.identity();
    b.scale.set(1, 1, 1);
    if (j.parentIndex >= 0) {
      bones[j.parentIndex].add(b);
    } else {
      root.add(b);
    }
    bones.push(b);
  }
  root.updateMatrixWorld(true);
  const skeleton = new Skeleton(bones);
  skeleton.calculateInverses();

  // Build AnimationClip tracks
  const times = Array.from({ length: Math.max(1, frameCount) }, (_, f) => f * frameTime);
  const duration = frameCount > 1 ? (frameCount - 1) * frameTime : 0;
  const tracks: KeyframeTrack[] = [];

  const qAccum = new Quaternion();
  const qStep = new Quaternion();
  const prevQ = new Quaternion();

  for (let jIdx = 0; jIdx < joints.length; jIdx++) {
    const j = joints[jIdx];
    if (j.channels.length === 0 || frameCount === 0) continue;

    const posIdx = { x: -1, y: -1, z: -1 };
    const rotOrder: Array<{ axis: 'x' | 'y' | 'z'; offset: number }> = [];
    for (let c = 0; c < j.channels.length; c++) {
      const ch = j.channels[c].toLowerCase();
      if (ch === 'xposition') posIdx.x = j.channelStart + c;
      else if (ch === 'yposition') posIdx.y = j.channelStart + c;
      else if (ch === 'zposition') posIdx.z = j.channelStart + c;
      else if (ch === 'xrotation') rotOrder.push({ axis: 'x', offset: j.channelStart + c });
      else if (ch === 'yrotation') rotOrder.push({ axis: 'y', offset: j.channelStart + c });
      else if (ch === 'zrotation') rotOrder.push({ axis: 'z', offset: j.channelStart + c });
    }

    const hasPos = posIdx.x >= 0 || posIdx.y >= 0 || posIdx.z >= 0;
    if (hasPos) {
      const pVals: number[] = new Array(frameCount * 3);
      for (let f = 0; f < frameCount; f++) {
        const row = frameRows[f];
        // BVH position channels represent absolute local coordinates relative to parent (including rest offset if Root/Hips)
        const px = posIdx.x >= 0 ? row[posIdx.x] * unitScale : j.offset[0] * unitScale;
        const py = posIdx.y >= 0 ? row[posIdx.y] * unitScale : j.offset[1] * unitScale;
        const pz = posIdx.z >= 0 ? row[posIdx.z] * unitScale : j.offset[2] * unitScale;
        pVals[f * 3] = px;
        pVals[f * 3 + 1] = py;
        pVals[f * 3 + 2] = pz;
      }
      tracks.push(new VectorKeyframeTrack(`${j.name}.position`, times, pVals));
    }

    if (rotOrder.length > 0) {
      const qVals: number[] = new Array(frameCount * 4);
      for (let f = 0; f < frameCount; f++) {
        const row = frameRows[f];
        qAccum.identity();
        // Intrinsic BVH order: post-multiply left-to-right (e.g. Zrotation Yrotation Xrotation => Rz * Ry * Rx)
        for (const r of rotOrder) {
          const rad = (row[r.offset] || 0) * DEG2RAD;
          if (r.axis === 'x') qStep.setFromAxisAngle(AXIS_X, rad);
          else if (r.axis === 'y') qStep.setFromAxisAngle(AXIS_Y, rad);
          else qStep.setFromAxisAngle(AXIS_Z, rad);
          qAccum.multiply(qStep);
        }
        qAccum.normalize();
        if (f > 0 && prevQ.dot(qAccum) < 0) {
          qAccum.set(-qAccum.x, -qAccum.y, -qAccum.z, -qAccum.w);
        }
        prevQ.copy(qAccum);
        qVals[f * 4] = qAccum.x;
        qVals[f * 4 + 1] = qAccum.y;
        qVals[f * 4 + 2] = qAccum.z;
        qVals[f * 4 + 3] = qAccum.w;
      }
      tracks.push(new QuaternionKeyframeTrack(`${j.name}.quaternion`, times, qVals));
    }
  }

  const clip = new AnimationClip(options.clipName ?? 'BVH_Clip', duration, tracks);
  const skeletonKind = detectBvhSkeletonKind(joints.map((j) => j.name));

  return {
    root,
    skeleton,
    clip,
    fps,
    frameCount,
    unitScale,
    skeletonKind,
    joints,
  };
}
