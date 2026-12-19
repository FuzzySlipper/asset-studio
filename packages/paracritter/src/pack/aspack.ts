/**
 * Thin `.aspack` (v1 / provisional v2) binary reader/writer for `@asset-studio/paracritter`.
 *
 * One-time copied & adapted from Parahuman's `.aspack` container parser (zero cross-dependency
 * on `@asset-studio/parahuman`), keeping the on-disk format intentionally thin and provisional
 * while carrying `#11904`'s optional `packIntegrity` freshness block (`inputSha256`,
 * `contractVersion`, `builderVersion`) so stale packs fail loudly instead of silently binding
 * outdated channels.
 */
import { unzlibSync, zlibSync } from 'fflate';
import {
  AnimationClip,
  BooleanKeyframeTrack,
  ColorKeyframeTrack,
  Interpolant,
  KeyframeTrack,
  NumberKeyframeTrack,
  Quaternion,
  QuaternionKeyframeTrack,
  StringKeyframeTrack,
  VectorKeyframeTrack,
  type AnimationBlendMode,
  type InterpolationModes,
  type Vector3Tuple,
} from 'three';
import { createSpeciesKernel } from '../kernel/create-species-kernel.js';
import { registerSpeciesKernel, type SpeciesKernel } from '../kernel/species-kernel.js';
import { decodePngToRgba } from '../export.js';
import type {
  CritterAnchorSpec,
  CritterBoneSpec,
  CritterConformanceLevel,
  CritterEyePlacement,
  CritterManifest,
  CritterRenderPipeline,
  CritterSkinStrategy,
  CritterSliderBinding,
  CritterSparseTarget,
  CritterTextureSamplerMode,
  SpeciesBasePaintData,
  SpeciesClipMetadata,
  SpeciesCoatSurfaceCapabilities,
  SpeciesFootStyleInfo,
  SpeciesPack,
  SpeciesPackIntegrity,
  SpeciesPackProvenance,
  SpeciesPaintConventions,
  SpeciesRestPoseInfo,
  SpeciesVarietyConfig,
} from '../kernel/types.js';

export const SPECIES_PACK_FORMAT = 'paracritter-species-pack/1' as const;

export interface AspackChunkRef {
  offset: number;
  length: number;
}

export interface ParsedAspack {
  version: number;
  meta: Record<string, unknown>;
  chunks: Record<string, AspackChunkRef>;
  raw: Uint8Array;
}

/** Parse a binary `.aspack` v1 or v2 buffer (`ASPK` magic + JSON header + zlib payload). */
export function parseAspack(bytes: Uint8Array): ParsedAspack {
  if (
    bytes.byteLength < 16 ||
    bytes[0] !== 0x41 || // 'A'
    bytes[1] !== 0x53 || // 'S'
    bytes[2] !== 0x50 || // 'P'
    bytes[3] !== 0x4b || // 'K'
    (bytes[4] !== 1 && bytes[4] !== 2)
  ) {
    throw new Error('Invalid .aspack v1/v2 header');
  }
  const version = bytes[4];
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const headerLen = dv.getUint32(8, true);
  const payloadLen = dv.getUint32(12, true);
  if (16 + headerLen + payloadLen > bytes.byteLength) {
    throw new Error('Truncated .aspack file');
  }
  const header = JSON.parse(
    new TextDecoder().decode(bytes.subarray(16, 16 + headerLen)),
  ) as {
    chunks: Record<string, AspackChunkRef>;
    meta: Record<string, unknown>;
  };
  const compressed = bytes.subarray(16 + headerLen, 16 + headerLen + payloadLen);
  const raw = unzlibSync(compressed);
  return { version, meta: header.meta ?? {}, chunks: header.chunks ?? {}, raw };
}

/** Encode arbitrary typed chunks + metadata into a binary `.aspack` buffer. */
export function encodeAspack(
  meta: Record<string, unknown>,
  namedChunks: ReadonlyArray<{ key: string; data: ArrayBufferView }>,
  version: 1 | 2 = 2,
): Uint8Array {
  let totalRaw = 0;
  const alignedRefs: Array<{ key: string; offset: number; length: number; bytes: Uint8Array }> = [];
  for (const ch of namedChunks) {
    // 4-byte align each chunk for clean typed-array views
    if (totalRaw % 4 !== 0) totalRaw += 4 - (totalRaw % 4);
    const bytes = new Uint8Array(ch.data.buffer, ch.data.byteOffset, ch.data.byteLength);
    alignedRefs.push({ key: ch.key, offset: totalRaw, length: bytes.byteLength, bytes });
    totalRaw += bytes.byteLength;
  }

  const raw = new Uint8Array(totalRaw);
  const chunks: Record<string, AspackChunkRef> = {};
  for (const ref of alignedRefs) {
    raw.set(ref.bytes, ref.offset);
    chunks[ref.key] = { offset: ref.offset, length: ref.length };
  }

  const headerBytes = new TextEncoder().encode(JSON.stringify({ meta, chunks }));
  const payload = zlibSync(raw, { level: 6 });

  const out = new Uint8Array(16 + headerBytes.byteLength + payload.byteLength);
  out[0] = 0x41; // 'A'
  out[1] = 0x53; // 'S'
  out[2] = 0x50; // 'P'
  out[3] = 0x4b; // 'K'
  out[4] = version;
  const dv = new DataView(out.buffer);
  dv.setUint32(8, headerBytes.byteLength, true);
  dv.setUint32(12, payload.byteLength, true);
  out.set(headerBytes, 16);
  out.set(payload, 16 + headerBytes.byteLength);
  return out;
}

function readTypedChunk<T extends ArrayBufferView>(
  raw: Uint8Array,
  chunks: Record<string, AspackChunkRef>,
  key: string,
  Ctor: new (buffer: ArrayBuffer, byteOffset: number, length: number) => T,
  bytesPerElem: number,
): T {
  const ref = chunks[key];
  if (!ref) throw new Error(`SpeciesPack .aspack missing chunk "${key}"`);
  const slice = raw.slice(ref.offset, ref.offset + ref.length);
  return new Ctor(slice.buffer, 0, Math.floor(slice.byteLength / bytesPerElem));
}

type SerializedTrackKind = 'quaternion' | 'vector' | 'number' | 'color' | 'boolean' | 'string';

interface SerializedClipTrackMeta {
  name: string;
  kind: SerializedTrackKind;
  interpolation?: number;
  /** True when the track carries glTF 2.0 `CUBICSPLINE` `[inTangent, value, outTangent]` layout. */
  cubicSpline?: boolean;
  timeOffset: number;
  timeCount: number;
  valueOffset?: number;
  valueCount?: number;
  rawValues?: Array<boolean | string>;
}

interface SerializedClipMeta {
  name: string;
  duration: number;
  blendMode?: number;
  userData?: Record<string, unknown>;
  tracks: SerializedClipTrackMeta[];
}

interface SerializedSpeciesPackMeta {
  format: string;
  id: string;
  label: string;
  description?: string;
  family: string;
  rigProfile?: string;
  conformance?: CritterConformanceLevel;
  skinStrategy?: CritterSkinStrategy;
  renderPipeline?: CritterRenderPipeline;
  footStyle?: SpeciesFootStyleInfo;
  restPose?: Partial<SpeciesRestPoseInfo>;
  skinVerts: number;
  renderVerts: number;
  /** Explicit per-chunk element byte width (2 = Uint16Array, 4 = Uint32Array) so 32-bit index arrays on small meshes round-trip losslessly. */
  chunkWidths?: {
    uvMap?: 2 | 4;
    tri?: 2 | 4;
    skinTri?: 2 | 4;
  };
  eyeL?: CritterEyePlacement | null;
  eyeR?: CritterEyePlacement | null;
  landmarks?: Record<string, Vector3Tuple>;
  anchors?: Record<string, CritterAnchorSpec>;
  bones: CritterBoneSpec[];
  sliderBindings?: CritterSliderBinding[];
  targets?: Array<{ name: string; offset: number; count: number }>;
  clips?: SerializedClipMeta[];
  clipMeta?: Record<string, SpeciesClipMetadata>;
  provenance?: SpeciesPackProvenance;
  packIntegrity?: SpeciesPackIntegrity;
  boneMap?: Record<string, string>;
  facingOffsetDeg?: number;
  manifestOverrides?: Partial<CritterManifest>;
  paint?: SpeciesPaintConventions;
  variety?: Partial<SpeciesVarietyConfig>;
  coatSurface?: Partial<SpeciesCoatSurfaceCapabilities>;
  disabledTackSlots?: string[];
  basePaint?: { width: number; height: number; sampler?: CritterTextureSamplerMode };
  hidden?: boolean;
}

const _cubicSplineQuat = new Quaternion();

/**
 * glTF 2.0 CUBICSPLINE Hermite interpolant matching Three.js `GLTFLoader`'s
 * `GLTFCubicSplineInterpolant` for `[inTangent, value, outTangent]` track value layouts.
 */
class AspackCubicSplineInterpolant extends Interpolant {
  copySampleValue_(index: number): Float32Array {
    const result = this.resultBuffer as Float32Array;
    const values = this.sampleValues;
    const valueSize = this.valueSize;
    const offset = index * valueSize * 3 + valueSize;
    for (let i = 0; i !== valueSize; i++) {
      result[i] = values[offset + i];
    }
    return result;
  }

  interpolate_(i1: number, t0: number, t: number, t1: number): Float32Array {
    const result = this.resultBuffer as Float32Array;
    const values = this.sampleValues;
    const stride = this.valueSize;
    const stride2 = stride * 2;
    const stride3 = stride * 3;
    const td = t1 - t0;
    const p = (t - t0) / td;
    const pp = p * p;
    const ppp = pp * p;
    const offset1 = i1 * stride3;
    const offset0 = offset1 - stride3;
    const s2 = -2 * ppp + 3 * pp;
    const s3 = ppp - pp;
    const s0 = 1 - s2;
    const s1 = s3 - pp + p;
    for (let i = 0; i !== stride; i++) {
      const p0 = values[offset0 + i + stride];
      const m0 = values[offset0 + i + stride2] * td;
      const p1 = values[offset1 + i + stride];
      const m1 = values[offset1 + i] * td;
      result[i] = s0 * p0 + s1 * m0 + s2 * p1 + s3 * m1;
    }
    return result;
  }
}

class AspackCubicSplineQuaternionInterpolant extends AspackCubicSplineInterpolant {
  override interpolate_(i1: number, t0: number, t: number, t1: number): Float32Array {
    const result = super.interpolate_(i1, t0, t, t1);
    _cubicSplineQuat.fromArray(result).normalize().toArray(result);
    return result;
  }
}

type CubicSplineInterpolantFactory = ((this: KeyframeTrack, result?: Float32Array) => Interpolant) & {
  isInterpolantFactoryMethodGLTFCubicSpline?: boolean;
};

interface KeyframeTrackWithInterpolant extends KeyframeTrack {
  createInterpolant?: CubicSplineInterpolantFactory;
}

function attachGltfCubicSplineInterpolant(track: KeyframeTrack): void {
  const factory: CubicSplineInterpolantFactory = function (this: KeyframeTrack, result?: Float32Array) {
    const Ctor =
      this instanceof QuaternionKeyframeTrack
        ? AspackCubicSplineQuaternionInterpolant
        : AspackCubicSplineInterpolant;
    return new Ctor(this.times, this.values, this.getValueSize() / 3, result);
  };
  factory.isInterpolantFactoryMethodGLTFCubicSpline = true;
  (track as KeyframeTrackWithInterpolant).createInterpolant = factory;
}

function isGltfCubicSplineTrack(track: KeyframeTrack): boolean {
  const fn = (track as KeyframeTrackWithInterpolant).createInterpolant;
  return Boolean(fn?.isInterpolantFactoryMethodGLTFCubicSpline);
}

function classifyTrackKind(track: KeyframeTrack): SerializedTrackKind {
  if (track instanceof QuaternionKeyframeTrack || track.ValueTypeName === 'quaternion') return 'quaternion';
  if (track instanceof VectorKeyframeTrack || track.ValueTypeName === 'vector') return 'vector';
  if (track instanceof ColorKeyframeTrack || track.ValueTypeName === 'color') return 'color';
  if (track instanceof BooleanKeyframeTrack || track.ValueTypeName === 'bool') return 'boolean';
  if (track instanceof StringKeyframeTrack || track.ValueTypeName === 'string') return 'string';
  return 'number';
}

function cloneJsonObjectSafe(val: unknown): Record<string, unknown> | undefined {
  if (!val || typeof val !== 'object' || Object.keys(val as Record<string, unknown>).length === 0) {
    return undefined;
  }
  try {
    return JSON.parse(JSON.stringify(val)) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/** Pack an in-memory `SpeciesPack` into a provisional binary `.aspack` buffer. */
export function packSpeciesPack(pack: SpeciesPack): Uint8Array {
  const chunks: Array<{ key: string; data: ArrayBufferView }> = [
    { key: 'basePositions', data: pack.basePositions },
    { key: 'uvMap', data: pack.uvMap },
    { key: 'uv', data: pack.uv },
    { key: 'tri', data: pack.tri },
    { key: 'skinTri', data: pack.skinTri },
    { key: 'regions', data: pack.regions },
  ];
  if (pack.skinIdx4 && pack.skinW4) {
    chunks.push({ key: 'skinIdx4', data: pack.skinIdx4 });
    chunks.push({ key: 'skinW4', data: pack.skinW4 });
  }
  if (pack.skinIdx8 && pack.skinW8) {
    chunks.push({ key: 'skinIdx8', data: pack.skinIdx8 });
    chunks.push({ key: 'skinW8', data: pack.skinW8 });
  }

  const targetMeta: Array<{ name: string; offset: number; count: number }> = [];
  if (pack.targets && pack.targets.size > 0) {
    let total = 0;
    for (const t of pack.targets.values()) total += t.indices.length;
    const allIdx = new Uint32Array(total);
    const allDelta = new Float32Array(total * 3);
    let offset = 0;
    for (const [name, t] of pack.targets.entries()) {
      allIdx.set(t.indices, offset);
      allDelta.set(t.deltas, offset * 3);
      targetMeta.push({ name, offset, count: t.indices.length });
      offset += t.indices.length;
    }
    chunks.push({ key: 'targetIdx', data: allIdx });
    chunks.push({ key: 'targetDelta', data: allDelta });
  }

  // Serialize bundled AnimationClips (binary Float32Array chunks for times & numeric values)
  const serializedClips: SerializedClipMeta[] = [];
  if (pack.clips && pack.clips.length > 0) {
    let totalTimes = 0;
    let totalValues = 0;
    for (const clip of pack.clips) {
      for (const tr of clip.tracks) {
        totalTimes += tr.times.length;
        const kind = classifyTrackKind(tr);
        if (kind !== 'boolean' && kind !== 'string') {
          totalValues += tr.values.length;
        }
      }
    }
    const allTimes = new Float32Array(totalTimes);
    const allValues = new Float32Array(totalValues);
    let tOff = 0;
    let vOff = 0;
    for (const clip of pack.clips) {
      const tracksMeta: SerializedClipTrackMeta[] = [];
      for (const tr of clip.tracks) {
        const kind = classifyTrackKind(tr);
        const tCount = tr.times.length;
        allTimes.set(tr.times as ArrayLike<number>, tOff);
        const cubicSpline = isGltfCubicSplineTrack(tr);
        const interp = !cubicSpline && typeof tr.getInterpolation === 'function' ? tr.getInterpolation() : undefined;
        if (kind === 'boolean' || kind === 'string') {
          tracksMeta.push({
            name: tr.name,
            kind,
            ...(interp !== undefined ? { interpolation: interp } : {}),
            timeOffset: tOff,
            timeCount: tCount,
            rawValues: Array.from(tr.values as unknown as ArrayLike<boolean | string>),
          });
        } else {
          const vCount = tr.values.length;
          allValues.set(tr.values as ArrayLike<number>, vOff);
          tracksMeta.push({
            name: tr.name,
            kind,
            ...(interp !== undefined ? { interpolation: interp } : {}),
            ...(cubicSpline ? { cubicSpline: true } : {}),
            timeOffset: tOff,
            timeCount: tCount,
            valueOffset: vOff,
            valueCount: vCount,
          });
          vOff += vCount;
        }
        tOff += tCount;
      }
      const userData = cloneJsonObjectSafe(clip.userData);
      serializedClips.push({
        name: clip.name,
        duration: clip.duration,
        blendMode: clip.blendMode,
        ...(userData ? { userData } : {}),
        tracks: tracksMeta,
      });
    }
    if (allTimes.length > 0) chunks.push({ key: 'clipTimes', data: allTimes });
    if (allValues.length > 0) chunks.push({ key: 'clipValues', data: allValues });
  }
  if (pack.basePaint && pack.basePaint.width > 0 && pack.basePaint.height > 0 && pack.basePaint.rgba.byteLength >= pack.basePaint.width * pack.basePaint.height * 4) {
    chunks.push({ key: 'basePaintRgba', data: pack.basePaint.rgba });
  }

  const meta: SerializedSpeciesPackMeta = {
    format: SPECIES_PACK_FORMAT,
    id: pack.id,
    label: pack.label,
    description: pack.description,
    family: pack.family,
    rigProfile: pack.rigProfile,
    conformance: pack.conformance,
    skinStrategy: pack.skinStrategy,
    renderPipeline: pack.renderPipeline,
    footStyle: pack.footStyle,
    restPose: pack.restPose,
    skinVerts: pack.skinVerts,
    renderVerts: pack.renderVerts,
    chunkWidths: {
      uvMap: pack.uvMap.BYTES_PER_ELEMENT === 4 ? 4 : 2,
      tri: pack.tri.BYTES_PER_ELEMENT === 4 ? 4 : 2,
      skinTri: pack.skinTri.BYTES_PER_ELEMENT === 4 ? 4 : 2,
    },
    eyeL: pack.eyeL,
    eyeR: pack.eyeR,
    landmarks: pack.landmarks,
    anchors: pack.anchors,
    bones: [...pack.bones],
    sliderBindings: pack.sliderBindings ? [...pack.sliderBindings] : undefined,
    targets: targetMeta.length > 0 ? targetMeta : undefined,
    clips: serializedClips.length > 0 ? serializedClips : undefined,
    clipMeta: pack.clipMeta,
    provenance: pack.provenance,
    packIntegrity: pack.packIntegrity,
    boneMap: pack.boneMap,
    facingOffsetDeg: pack.facingOffsetDeg,
    manifestOverrides: pack.manifestOverrides,
    paint: pack.paint,
    variety: pack.variety,
    coatSurface: pack.coatSurface,
    ...(pack.disabledTackSlots ? { disabledTackSlots: [...pack.disabledTackSlots] } : {}),
    ...(pack.basePaint
      ? {
          basePaint: {
            width: pack.basePaint.width,
            height: pack.basePaint.height,
            ...(pack.basePaint.sampler ? { sampler: pack.basePaint.sampler } : {}),
          },
        }
      : {}),
    ...(pack.hidden ? { hidden: true } : {}),
  };

  return encodeAspack(meta as unknown as Record<string, unknown>, chunks, 2);
}

export interface UnpackSpeciesPackOptions {
  /**
   * Optional expected live `inputSha256` digest. When provided, unpack fails loudly if the
   * `.aspack` header's `packIntegrity.inputSha256` is missing or differs (preventing silent stale packs).
   */
  expectedInputSha256?: string;
}

/** Decode a binary `paracritter-species-pack/1` `.aspack` buffer into an in-memory `SpeciesPack`. */
export function unpackSpeciesPack(
  bytes: Uint8Array,
  options: UnpackSpeciesPackOptions = {},
): SpeciesPack {
  const parsed = parseAspack(bytes);
  const meta = parsed.meta as unknown as SerializedSpeciesPackMeta;
  if (meta.format !== SPECIES_PACK_FORMAT) {
    throw new Error(
      `Unsupported SpeciesPack format "${String(meta.format)}" (expected "${SPECIES_PACK_FORMAT}")`,
    );
  }
  if (options.expectedInputSha256) {
    const actual = meta.packIntegrity?.inputSha256;
    if (!actual || actual !== options.expectedInputSha256) {
      throw new Error(
        `Stale SpeciesPack for "${meta.id}" (pack inputSha256=${actual ?? '(missing)'}, expected=${options.expectedInputSha256}). Rebuild the species pack before loading.`,
      );
    }
  }

  const { raw, chunks } = parsed;
  const basePositions = readTypedChunk(raw, chunks, 'basePositions', Float32Array, 4);
  const uv = readTypedChunk(raw, chunks, 'uv', Float32Array, 4);
  const regions = readTypedChunk(raw, chunks, 'regions', Uint8Array, 1);

  const readIndexChunk = (
    key: 'uvMap' | 'tri' | 'skinTri',
    legacyUseU32: boolean,
  ): Uint16Array | Uint32Array => {
    const recorded = meta.chunkWidths?.[key];
    const useU32 = recorded ? recorded === 4 : legacyUseU32;
    return useU32
      ? readTypedChunk(raw, chunks, key, Uint32Array, 4)
      : readTypedChunk(raw, chunks, key, Uint16Array, 2);
  };

  const uvMapRef = chunks.uvMap;
  const uvMap = readIndexChunk('uvMap', Boolean(uvMapRef && uvMapRef.length === meta.renderVerts * 4));
  const legacyUseU32Tri = meta.renderVerts > 65535 || meta.skinVerts > 65535;
  const tri = readIndexChunk('tri', legacyUseU32Tri);
  const skinTri = readIndexChunk('skinTri', legacyUseU32Tri);

  const skinIdx4 = chunks.skinIdx4 ? readTypedChunk(raw, chunks, 'skinIdx4', Uint16Array, 2) : undefined;
  const skinW4 = chunks.skinW4 ? readTypedChunk(raw, chunks, 'skinW4', Float32Array, 4) : undefined;
  const skinIdx8 = chunks.skinIdx8 ? readTypedChunk(raw, chunks, 'skinIdx8', Uint16Array, 2) : undefined;
  const skinW8 = chunks.skinW8 ? readTypedChunk(raw, chunks, 'skinW8', Float32Array, 4) : undefined;

  let targets: Map<string, CritterSparseTarget> | undefined;
  if (Array.isArray(meta.targets) && meta.targets.length > 0 && chunks.targetIdx && chunks.targetDelta) {
    const allIdx = readTypedChunk(raw, chunks, 'targetIdx', Uint32Array, 4);
    const allDelta = readTypedChunk(raw, chunks, 'targetDelta', Float32Array, 4);
    targets = new Map();
    for (const entry of meta.targets) {
      targets.set(entry.name, {
        indices: allIdx.subarray(entry.offset, entry.offset + entry.count),
        deltas: allDelta.subarray(entry.offset * 3, (entry.offset + entry.count) * 3),
      });
    }
  }

  let clips: AnimationClip[] | undefined;
  if (Array.isArray(meta.clips) && meta.clips.length > 0) {
    const allTimes = chunks.clipTimes
      ? readTypedChunk(raw, chunks, 'clipTimes', Float32Array, 4)
      : new Float32Array(0);
    const allValues = chunks.clipValues
      ? readTypedChunk(raw, chunks, 'clipValues', Float32Array, 4)
      : new Float32Array(0);
    clips = meta.clips.map((cMeta) => {
      const tracks: KeyframeTrack[] = cMeta.tracks.map((tMeta) => {
        const times = Float32Array.from(
          allTimes.subarray(tMeta.timeOffset, tMeta.timeOffset + tMeta.timeCount),
        );
        const interp = tMeta.interpolation as InterpolationModes | undefined;
        if (tMeta.kind === 'boolean') {
          return new BooleanKeyframeTrack(tMeta.name, times, (tMeta.rawValues ?? []).map(Boolean));
        }
        if (tMeta.kind === 'string') {
          return new StringKeyframeTrack(tMeta.name, times, (tMeta.rawValues ?? []).map(String));
        }
        const vOff = tMeta.valueOffset ?? 0;
        const vCount = tMeta.valueCount ?? 0;
        const vals = Float32Array.from(allValues.subarray(vOff, vOff + vCount));
        let track: KeyframeTrack;
        switch (tMeta.kind) {
          case 'quaternion':
            track = new QuaternionKeyframeTrack(tMeta.name, times, vals, interp);
            break;
          case 'vector':
            track = new VectorKeyframeTrack(tMeta.name, times, vals, interp);
            break;
          case 'color':
            track = new ColorKeyframeTrack(tMeta.name, times, vals, interp);
            break;
          default:
            track = new NumberKeyframeTrack(tMeta.name, times, vals, interp);
            break;
        }
        if (tMeta.cubicSpline) {
          attachGltfCubicSplineInterpolant(track);
        }
        return track;
      });
      const clip = new AnimationClip(
        cMeta.name,
        cMeta.duration,
        tracks,
        cMeta.blendMode as AnimationBlendMode | undefined,
      );
      if (cMeta.userData && typeof cMeta.userData === 'object') {
        clip.userData = { ...cMeta.userData };
      }
      return clip;
    });
  }

  let basePaint: SpeciesBasePaintData | undefined;
  if (meta.basePaint && parsed.chunks.basePaintRgba) {
    const ref = parsed.chunks.basePaintRgba;
    const rgba = new Uint8Array(ref.length);
    rgba.set(parsed.raw.subarray(ref.offset, ref.offset + ref.length));
    basePaint = {
      width: meta.basePaint.width,
      height: meta.basePaint.height,
      rgba,
      ...(meta.basePaint.sampler ? { sampler: meta.basePaint.sampler } : {}),
    };
  }

  return {
    id: meta.id,
    label: meta.label,
    description: meta.description,
    family: meta.family,
    rigProfile: meta.rigProfile,
    conformance: meta.conformance,
    skinStrategy: meta.skinStrategy,
    renderPipeline: meta.renderPipeline,
    footStyle: meta.footStyle,
    restPose: meta.restPose,
    skinVerts: meta.skinVerts,
    renderVerts: meta.renderVerts,
    basePositions,
    uvMap,
    uv,
    tri,
    skinTri,
    regions,
    bones: meta.bones,
    skinIdx4,
    skinW4,
    skinIdx8,
    skinW8,
    eyeL: meta.eyeL,
    eyeR: meta.eyeR,
    landmarks: meta.landmarks,
    anchors: meta.anchors,
    targets,
    sliderBindings: meta.sliderBindings,
    ...(clips ? { clips } : {}),
    ...(meta.clipMeta ? { clipMeta: meta.clipMeta } : {}),
    provenance: meta.provenance,
    packIntegrity: meta.packIntegrity,
    boneMap: meta.boneMap,
    facingOffsetDeg: meta.facingOffsetDeg,
    manifestOverrides: meta.manifestOverrides,
    paint: meta.paint,
    variety: meta.variety,
    coatSurface: meta.coatSurface,
    ...(meta.disabledTackSlots ? { disabledTackSlots: meta.disabledTackSlots } : {}),
    ...(basePaint ? { basePaint } : {}),
    ...(meta.hidden ? { hidden: true } : {}),
  };
}

export const SPECIES_PACK_INDEX_SCHEMA = 'paracritter-pack-index/1' as const;

export interface SpeciesPackIndexEntry {
  id: string;
  label?: string;
  family?: string;
  conformance?: CritterConformanceLevel;
  /** Relative path to `.aspack` inside the pack directory. */
  file: string;
  /** Optional relative path to an RGBA8 base coat paint PNG (e.g. Stage 3 baked paint). */
  paintFile?: string;
  /** Optional sampler override (`'nearest'` | `'linear'`). */
  sampler?: CritterTextureSamplerMode;
}

export interface SpeciesPackIndex {
  schema: typeof SPECIES_PACK_INDEX_SCHEMA;
  packs: SpeciesPackIndexEntry[];
}

/**
 * Register a static zero-server bundle of pre-loaded `.aspack` buffers or `SpeciesPack` objects.
 */
export function registerSpeciesPackBundle(
  entries: ReadonlyArray<Uint8Array | SpeciesPack>,
  options?: UnpackSpeciesPackOptions,
): SpeciesKernel[] {
  const registered: SpeciesKernel[] = [];
  for (const entry of entries) {
    if (entry instanceof Uint8Array) {
      registered.push(registerSpeciesPack(entry, options));
    } else {
      const kernel = createSpeciesKernel(entry);
      registerSpeciesKernel(kernel);
      registered.push(kernel);
    }
  }
  return registered;
}

export interface InitSpeciesPacksFromIndexOptions extends UnpackSpeciesPackOptions {
  /** Optional species ID to load first so an editor can render immediately while remaining packs stream in. */
  priorityId?: string;
  /** Bounded parallel fetch concurrency (default 6). */
  concurrency?: number;
  /** Optional progressive callback invoked as each species kernel registers. */
  onPackLoaded?: (kernel: SpeciesKernel, loadedCount: number, totalCount: number) => void;
}

/**
 * Fetch `<baseUrl>/index.json` (`paracritter-pack-index/1`), load every listed `.aspack`
 * (and optional `paintFile` PNG), and register each `SpeciesKernel` globally.
 * Loads the priority/first entry first and fetches remaining packs with bounded concurrency.
 * Returns an empty array on 404 so editors work cleanly with zero server.
 */
export async function initSpeciesPacksFromIndexUrl(
  baseUrl: string,
  options?: InitSpeciesPacksFromIndexOptions,
): Promise<SpeciesKernel[]> {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const indexUrl = `${cleanBase}/index.json`;
  const res = await fetch(indexUrl);
  if (res.status === 404) return [];
  if (!res.ok) {
    throw new Error(`Failed to fetch Paracritter pack index ${indexUrl}: HTTP ${res.status}`);
  }
  const index = (await res.json()) as Partial<SpeciesPackIndex>;
  const rawEntries = Array.isArray(index.packs) ? index.packs.filter((e) => Boolean(e?.file)) : [];
  if (rawEntries.length === 0) return [];

  // Reorder so requested priority species (if listed) loads first for instant first-frame display
  const orderedEntries = [...rawEntries];
  if (options?.priorityId) {
    const idx = orderedEntries.findIndex((e) => e.id === options.priorityId);
    if (idx > 0) {
      const [first] = orderedEntries.splice(idx, 1);
      orderedEntries.unshift(first);
    }
  }

  const totalCount = orderedEntries.length;
  const loaded: SpeciesKernel[] = [];

  const loadEntry = async (entry: SpeciesPackIndexEntry): Promise<SpeciesKernel | null> => {
    const packUrl = `${cleanBase}/${entry.file.replace(/^\/+/, '')}`;
    const packRes = await fetch(packUrl);
    if (!packRes.ok) {
      if (packRes.status === 404) return null;
      throw new Error(`Failed to fetch SpeciesPack ${packUrl}: HTTP ${packRes.status}`);
    }
    const bytes = new Uint8Array(await packRes.arrayBuffer());
    const pack = unpackSpeciesPack(bytes, options);
    if (entry.paintFile && !pack.basePaint) {
      const paintUrl = `${cleanBase}/${entry.paintFile.replace(/^\/+/, '')}`;
      try {
        const paintRes = await fetch(paintUrl);
        if (paintRes.ok) {
          const decoded = decodePngToRgba(new Uint8Array(await paintRes.arrayBuffer()));
          pack.basePaint = {
            ...decoded,
            ...(entry.sampler ? { sampler: entry.sampler } : {}),
          };
        }
      } catch {
        // Optional paint overlay missing/corrupt; continue with pack geometry/paint defaults
      }
    }
    const kernel = createSpeciesKernel(pack);
    registerSpeciesKernel(kernel);
    loaded.push(kernel);
    options?.onPackLoaded?.(kernel, loaded.length, totalCount);
    return kernel;
  };

  // Load the first (priority) pack immediately so editors can render the initial creature right away
  try {
    await loadEntry(orderedEntries[0]);
  } catch {
    // Continue loading remaining packs even if the first entry fails
  }

  // Load remaining packs with bounded concurrency
  const remaining = orderedEntries.slice(1);
  if (remaining.length > 0) {
    const concurrency = Math.max(1, Math.min(12, Math.round(options?.concurrency ?? 6)));
    let cursor = 0;
    const workers = Array.from({ length: Math.min(concurrency, remaining.length) }, async () => {
      while (cursor < remaining.length) {
        const nextEntry = remaining[cursor++];
        try {
          await loadEntry(nextEntry);
        } catch {
          // Skip broken/transient pack without blocking the rest of the catalog
        }
      }
    });
    await Promise.all(workers);
  }

  return loaded;
}

/** Decode a binary `.aspack` buffer, construct its `SpeciesKernel`, and register it globally. */
export function registerSpeciesPack(
  bytes: Uint8Array,
  options?: UnpackSpeciesPackOptions,
): SpeciesKernel {
  const pack = unpackSpeciesPack(bytes, options);
  const kernel = createSpeciesKernel(pack);
  registerSpeciesKernel(kernel);
  return kernel;
}

/**
 * Fetch and register a `SpeciesPack` `.aspack` over HTTP (browser/studio).
 * Returns `null` on HTTP 404 so editors can probe optional packs safely.
 */
export async function initSpeciesPackFromUrl(
  url: string,
  options?: UnpackSpeciesPackOptions,
): Promise<SpeciesKernel | null> {
  const res = await fetch(url);
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new Error(`Failed to fetch SpeciesPack ${url}: HTTP ${res.status}`);
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  return registerSpeciesPack(bytes, options);
}
