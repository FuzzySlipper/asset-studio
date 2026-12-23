/**
 * Live Canonical-UV Parahuman Face & Skin Layer Compositor.
 *
 * Composites procedural rule-based skin (`paintSkin` or flat `style.skinTone`) with
 * mix-and-match canonical MPFB2 UV face feature stamps (`eyes`, `brows`, `lips`,
 * `nose`, `complexion`) + tinted 3D eyeball `irises` live in the browser while every
 * Parahuman body, head, face, and collar slider stays 100% interactive.
 *
 * Zero-server invariant: when `facesUrl` is omitted, no network requests are made.
 */
import * as THREE from 'three';
import type { HumanModel, HumanParams } from '@asset-studio/parahuman';
import {
  DEFAULT_SKIN_STYLE,
  anatomyFields,
  faceLayerLookup,
  paintSkin,
  retoneStyle,
  type PaintedSkin,
} from '@asset-studio/parahuman/skin';

export const FACE_LAYER_SLOTS = ['eyes', 'brows', 'lips', 'nose', 'complexion', 'facial_hair', 'irises'] as const;
export type FaceLayerSlot = (typeof FACE_LAYER_SLOTS)[number];
export type SkinRenderMode = 'flat' | 'procedural' | 'amiga-pixel';

export interface FaceLayerEntry {
  id: string;
  slot: FaceLayerSlot;
  label: string;
  file: string;
  blendMode: 'shade-ratio' | 'tint-alpha' | 'lip-blend' | 'iris-tint' | 'overlay-rgba';
  defaultTint?: string;
  tags?: string[];
  source?: string;
  /** Resolved catalog base URL (set when merging base + product overlay catalogs). */
  sourceUrl?: string;
}

export interface FacesIndex {
  schema: string;
  layers: FaceLayerEntry[];
}

export interface FaceLayerSelection {
  skinMode: SkinRenderMode;
  eyes: string;
  brows: string;
  lips: string;
  nose: string;
  complexion: string;
  facialHair: string;
  irises: string;
  browColor: string;
  lipColor: string;
  complexionColor: string;
  facialHairColor: string;
  nearest: boolean;
  /** Optional quantized iris resolution in amiga-pixel mode (default 18; e.g. 9 for 256px uniform registers). */
  irisPx?: number;
}

export const DEFAULT_FACE_SELECTION: FaceLayerSelection = {
  skinMode: 'flat',
  eyes: '',
  brows: '',
  lips: '',
  nose: '',
  complexion: '',
  facialHair: '',
  irises: '',
  browColor: '',
  lipColor: '',
  complexionColor: '',
  facialHairColor: '',
  nearest: true,
};

export interface FaceCompositorState {
  index: FacesIndex | null;
  imageCache: Map<string, ImageData>;
  generation: number;
  compositeKey: string;
  skinCacheKey: string;
  skinCache: PaintedSkin | null;
  skinCanvas: HTMLCanvasElement | null;
  skinTexture: THREE.CanvasTexture | null;
  irisCanvas: HTMLCanvasElement | null;
  irisTexture: THREE.CanvasTexture | null;
  hiddenBrows: THREE.Object3D[];
}

export function createFaceCompositorState(): FaceCompositorState {
  return {
    index: null,
    imageCache: new Map(),
    generation: 0,
    compositeKey: '',
    skinCacheKey: '',
    skinCache: null,
    skinCanvas: null,
    skinTexture: null,
    irisCanvas: null,
    irisTexture: null,
    hiddenBrows: [],
  };
}

export async function loadFacesIndex(baseUrl: string): Promise<FacesIndex | null> {
  if (!baseUrl) return null;
  const clean = baseUrl.replace(/\/+$/, '');
  try {
    const res = await fetch(`${clean}/index.json`, { cache: 'no-cache' });
    if (!res.ok) return null;
    const data = (await res.json()) as FacesIndex;
    if (!data || !Array.isArray(data.layers)) return null;
    return {
      schema: data.schema || 'parahuman-faces-index/1',
      layers: data.layers.map((l) => ({ ...l, sourceUrl: l.sourceUrl ?? clean })),
    };
  } catch {
    return null;
  }
}

/**
 * Fetch and merge a base faces catalog with one or more product overlay URLs.
 * Later overlays override earlier entries with the same `slot/id`.
 */
export async function loadMergedFacesIndex(baseUrls: string[]): Promise<FacesIndex | null> {
  const merged = new Map<string, FaceLayerEntry>();
  let schema = 'parahuman-faces-index/1';
  let loadedAny = false;
  for (const rawUrl of baseUrls) {
    const url = rawUrl.trim();
    if (!url) continue;
    const idx = await loadFacesIndex(url);
    if (!idx) continue;
    loadedAny = true;
    if (idx.schema) schema = idx.schema;
    for (const layer of idx.layers) {
      merged.set(`${layer.slot}/${layer.id}`, layer);
    }
  }
  if (!loadedAny) return null;
  const layers = Array.from(merged.values()).sort((a, b) =>
    a.slot === b.slot ? a.id.localeCompare(b.id) : a.slot.localeCompare(b.slot),
  );
  return { schema, layers };
}

function parseHexRgb(hex: string, fallback: [number, number, number]): [number, number, number] {
  const s = (hex || '').trim().replace(/^#/, '');
  if (s.length === 6) {
    const r = parseInt(s.slice(0, 2), 16);
    const g = parseInt(s.slice(2, 4), 16);
    const b = parseInt(s.slice(4, 6), 16);
    if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) return [r, g, b];
  }
  return fallback;
}

async function loadImagePixels(url: string, targetSize: number, cache: Map<string, ImageData>, soften = false): Promise<ImageData | null> {
  const key = `${url}@${targetSize}${soften ? ":soft" : ""}`;
  const hit = cache.get(key);
  if (hit) return hit;
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.crossOrigin = 'anonymous';
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error(`Failed to load ${url}`));
      el.src = url;
    });
    const c = document.createElement('canvas');
    c.width = targetSize;
    c.height = targetSize;
    const ctx = c.getContext('2d');
    if (!ctx) return null;
    // Soften the complexion in premultiplied color, before UV transfer.
    // Fine features use their own unblurred layers.
    if (soften) ctx.filter = `blur(${2.5 * targetSize / 512}px)`;
    ctx.drawImage(img, 0, 0, targetSize, targetSize);
    const data = ctx.getImageData(0, 0, targetSize, targetSize);
    cache.set(key, data);
    return data;
  } catch {
    return null;
  }
}

function clampByte(v: number): number {
  return v <= 0 ? 0 : v >= 255 ? 255 : Math.round(v);
}

const BAYER_4X4 = [
  0, 8, 2, 10,
  12, 4, 14, 6,
  3, 11, 1, 9,
  15, 7, 13, 5,
];

function applyLayerPixels(
  dst: Uint8ClampedArray,
  layer: Uint8ClampedArray,
  entry: FaceLayerEntry,
  tintHex: string,
  lookup: ReturnType<typeof faceLayerLookup>,
): void {
  const { blendMode, slot } = entry;
  const complexion = slot === 'complexion';
  // The skin painter already supplies occlusion and form. A full second
  // shading pass doubles the shadows around the eyes, cheeks and nostrils.
  const strength = complexion ? 0.46 : slot === 'nose' ? 0.50
    : slot === 'eyes' && blendMode === 'shade-ratio' ? 0.68 : slot === 'lips' ? 0.82 : 1;
  const size = Math.sqrt(layer.length / 4);
  const tint = parseHexRgb(tintHex, [255, 255, 255]);
  const hasCustomTint = Boolean(tintHex && tintHex.toLowerCase() !== '#ffffff');
  const len = dst.length;
  for (let i = 0; i < len; i += 4) {
    const src = lookup ? 4 * lookup.pixel[i / 4] : i;
    if (src < 0) continue;
    let lr = layer[src], lg = layer[src + 1], lb = layer[src + 2], alpha = layer[src + 3];
    if (lookup) {
      // Bilinear in donor space, before the final Amiga quantization.
      // Weight color by coverage to avoid bleeding clear texels into lips.
      const x = lookup.uv[i / 2], y = lookup.uv[i / 2 + 1];
      const x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0;
      lr = lg = lb = alpha = 0;
      for (let dy = 0; dy <= 1; dy++) for (let dx = 0; dx <= 1; dx++) {
        const j = 4 * (Math.min(y0 + dy, size - 1) * size + Math.min(x0 + dx, size - 1));
        const w = (dx ? fx : 1 - fx) * (dy ? fy : 1 - fy) * layer[j + 3];
        alpha += w;
        lr += layer[j] * w;
        lg += layer[j + 1] * w;
        lb += layer[j + 2] * w;
      }
      if (!alpha) continue;
      lr /= alpha; lg /= alpha; lb /= alpha;
    }
    const la = strength * (alpha / 255) * (lookup?.opacity[i / 4] ?? 1);
    if (la <= 0.002) continue;
    if (complexion && blendMode === 'shade-ratio') {
      const grey = lr * 0.299 + lg * 0.587 + lb * 0.114;
      lr = grey + 0.64 * (lr - grey);
      lg = grey + 0.64 * (lg - grey);
      lb = grey + 0.64 * (lb - grey);
    }
    const inv = 1 - la;
    const br = dst[i], bg = dst[i + 1], bb = dst[i + 2];
    let sr = lr, sg = lg, sb = lb;
    if (blendMode === 'shade-ratio') {
      sr = clampByte((br * lr) / 128);
      sg = clampByte((bg * lg) / 128);
      sb = clampByte((bb * lb) / 128);
    } else if (blendMode === 'tint-alpha') {
      sr = clampByte((tint[0] * lr) / 255);
      sg = clampByte((tint[1] * lg) / 255);
      sb = clampByte((tint[2] * lb) / 255);
    } else if (blendMode === 'lip-blend' && hasCustomTint) {
      const luma = Math.min(1.45, Math.max(0.35, (0.299 * lr + 0.587 * lg + 0.114 * lb) / 145));
      sr = clampByte(tint[0] * luma);
      sg = clampByte(tint[1] * luma);
      sb = clampByte(tint[2] * luma);
    }
    dst[i] = clampByte(br * inv + sr * la);
    dst[i + 1] = clampByte(bg * inv + sg * la);
    dst[i + 2] = clampByte(bb * inv + sb * la);
  }
}

function quantizeBayerAmiga(dst: Uint8ClampedArray, size: number, levels = 16): void {
  const step = 255 / levels;
  for (let y = 0; y < size; y++) {
    const by = (y & 3) * 4;
    for (let x = 0; x < size; x++) {
      const b = (BAYER_4X4[by + (x & 3)] / 16 - 0.5) * step * 0.45;
      const i = (y * size + x) * 4;
      dst[i] = clampByte(Math.round((dst[i] + b) / step) * step);
      dst[i + 1] = clampByte(Math.round((dst[i + 1] + b) / step) * step);
      dst[i + 2] = clampByte(Math.round((dst[i + 2] + b) / step) * step);
    }
  }
}

export function hasActiveFaceLayers(sel: FaceLayerSelection): boolean {
  return (
    sel.skinMode !== 'flat' ||
    Boolean(sel.eyes || sel.brows || sel.lips || sel.nose || sel.complexion || sel.facialHair || sel.irises)
  );
}

/**
 * Composite and apply live canonical-UV skin + face layers + iris texture onto a live `HumanModel`.
 * Preserves 100% slider interactivity; caches `paintSkin` by body-shape/skinTone so cycling face parts is <15ms.
 */
export async function applyFaceLayersLive(
  human: HumanModel,
  params: HumanParams,
  sel: FaceLayerSelection,
  facesBaseUrl: string,
  state: FaceCompositorState,
): Promise<void> {
  const generation = ++state.generation;
  // Restore any previously hidden procedural eyebrows
  for (const obj of state.hiddenBrows) obj.visible = true;
  state.hiddenBrows = [];

  const skinMesh = human.meshes['body.skin'];
  const skinMat = skinMesh?.material as THREE.MeshStandardMaterial | undefined;

  // Locate 3D iris and sclera meshes
  const irisMeshes: THREE.Mesh[] = [];
  const scleraMeshes: THREE.Mesh[] = [];
  human.root.traverse((obj: THREE.Object3D) => {
    if (!(obj as THREE.Mesh).isMesh) return;
    if (obj.name === 'iris.L' || obj.name === 'iris.R') {
      irisMeshes.push(obj as THREE.Mesh);
    } else if (obj.name === 'sclera.L' || obj.name === 'sclera.R') {
      scleraMeshes.push(obj as THREE.Mesh);
    }
  });

  const applyScleraStyle = (warmMatte: boolean) => {
    for (const sm of scleraMeshes) {
      const mat = sm.material as THREE.MeshStandardMaterial;
      if (!mat) continue;
      if (mat.userData.__asOrigScleraHex === undefined) {
        mat.userData.__asOrigScleraHex = mat.color.getHex();
        mat.userData.__asOrigScleraRough = mat.roughness;
      }
      if (warmMatte) {
        mat.color.setHex(0xdad2c8); // (218, 210, 200) warm matte sclera matching amiga-pixel eyelids
        mat.roughness = 0.42;
      } else {
        mat.color.setHex(mat.userData.__asOrigScleraHex as number);
        mat.roughness = mat.userData.__asOrigScleraRough as number;
      }
      mat.needsUpdate = true;
    }
  };

  if (!hasActiveFaceLayers(sel)) {
    if (skinMat && skinMat.map === state.skinTexture && state.skinTexture) {
      skinMat.map = null;
      skinMat.color.set(params['style.skinTone'] ?? '#d6a485');
      skinMat.needsUpdate = true;
    }
    for (const im of irisMeshes) {
      const mat = im.material as THREE.MeshStandardMaterial;
      if (mat && mat.map === state.irisTexture && state.irisTexture) {
        mat.map = null;
        mat.color.set(params['style.eyeColor'] ?? '#4d78b0');
        mat.needsUpdate = true;
      }
    }
    applyScleraStyle(false);
    return;
  }

  applyScleraStyle(sel.skinMode === 'amiga-pixel');

  // A fitted identity can share every style and slider with another body.
  // Geometry and UV layout both matter to the painter and stamp registration.
  const paintKey = JSON.stringify(Object.entries(params).filter(([key]) =>
    /^(frame|head|body)\./.test(key) || key === 'style.skinTone'));
  const compositeKey = [
    paintKey,
    facesBaseUrl ? facesBaseUrl.replace(/\/+$/, '') : '',
    state.index ? 'idx' : 'noidx',
    sel.skinMode,
    sel.eyes,
    sel.brows,
    sel.lips,
    sel.nose,
    sel.complexion,
    sel.facialHair,
    sel.irises,
    sel.browColor,
    sel.lipColor,
    sel.complexionColor,
    sel.facialHairColor,
    sel.nearest ? '1' : '0',
    sel.irisPx ? String(sel.irisPx) : '',
    String(params['style.skinTone'] ?? ''),
    String(params['style.eyeColor'] ?? ''),
    String(params['style.hairColor'] ?? ''),
    Number(params['body.gender'] ?? 0).toFixed(2),
    Number(params['body.muscle'] ?? 0.5).toFixed(2),
    Number(params['body.fat'] ?? 0.3).toFixed(2),
    Number(params['body.stomachTone'] ?? 0.5).toFixed(2),
    String(params['body.archetype'] ?? 'neutral'),
  ].join('|');

  if (state.compositeKey === compositeKey && state.skinTexture && (!sel.irises || !state.index || state.irisTexture)) {
    if (skinMat) {
      skinMat.map = state.skinTexture;
      skinMat.color.setHex(0xffffff);
      skinMat.needsUpdate = true;
    }
    if (sel.brows) {
      human.root.traverse((obj: THREE.Object3D) => {
        if (obj.name === 'hair.eyebrows' || obj.name === 'eyebrows') {
          if (obj.visible) {
            obj.visible = false;
            state.hiddenBrows.push(obj);
          }
        }
      });
    }
    for (const im of irisMeshes) {
      const mat = im.material as THREE.MeshStandardMaterial;
      if (!mat) continue;
      if (sel.irises && state.irisTexture) {
        mat.map = state.irisTexture;
        mat.color.setHex(0xffffff);
        mat.needsUpdate = true;
      } else if (mat.map === state.irisTexture && state.irisTexture) {
        mat.map = null;
        mat.color.set(params['style.eyeColor'] ?? '#4d78b0');
        mat.needsUpdate = true;
      }
    }
    return;
  }

  const size = 512;
  if (!state.skinCanvas) {
    state.skinCanvas = document.createElement('canvas');
    state.skinCanvas.width = size;
    state.skinCanvas.height = size;
  }
  const ctx = state.skinCanvas.getContext('2d');
  if (!ctx) return;

  const imgData = ctx.createImageData(size, size);
  const dst = imgData.data;
  const skinRgb = parseHexRgb(String(params['style.skinTone'] ?? '#d6a485'), [214, 164, 133]);

  if (sel.skinMode === 'procedural' || sel.skinMode === 'amiga-pixel') {
    const cacheKey = paintKey;
    if (state.skinCacheKey !== cacheKey || !state.skinCache) {
      // Retone default skin style smoothly to match the user's chosen `style.skinTone`
      const midRamp = DEFAULT_SKIN_STYLE.ramp[Math.floor(DEFAULT_SKIN_STYLE.ramp.length * 0.6)] ?? [208, 158, 130];
      const tint: [number, number, number] = [
        Math.min(1.5, Math.max(0.35, skinRgb[0] / Math.max(midRamp[0], 1))),
        Math.min(1.5, Math.max(0.35, skinRgb[1] / Math.max(midRamp[1], 1))),
        Math.min(1.5, Math.max(0.35, skinRgb[2] / Math.max(midRamp[2], 1))),
      ];
      const styled = retoneStyle(DEFAULT_SKIN_STYLE, 1.0, tint);
      // Bound live AO work on dense external bodies. The offline painter
      // keeps its full sampling budget.
      const fields = human.basis === 'mpfb' ? undefined
        : anatomyFields(params, { scales: styled.fieldScales, aoDirections: 32, aoSize: 256 });
      state.skinCache = paintSkin(params, { size, seed: 1, style: styled, underwear: 'briefs', fields });
      state.skinCacheKey = cacheKey;
    }
    const srcRgb = state.skinCache.rgb;
    for (let p = 0, q = 0; p < dst.length; p += 4, q += 3) {
      dst[p] = srcRgb[q];
      dst[p + 1] = srcRgb[q + 1];
      dst[p + 2] = srcRgb[q + 2];
      dst[p + 3] = 255;
    }
  } else {
    for (let p = 0; p < dst.length; p += 4) {
      dst[p] = skinRgb[0];
      dst[p + 1] = skinRgb[1];
      dst[p + 2] = skinRgb[2];
      dst[p + 3] = 255;
    }
  }

  // Composite selected canonical MPFB2 UV face layers in order
  const cleanBase = facesBaseUrl ? facesBaseUrl.replace(/\/+$/, '') : '';
  const idx = state.index;
  if (idx && (cleanBase || idx.layers.some((l) => Boolean(l.sourceUrl)))) {
    const find = (slot: FaceLayerSlot, id: string) =>
      id ? idx.layers.find((e) => e.slot === slot && e.id === id) ?? null : null;

    const stack: Array<{ entry: FaceLayerEntry | null; tint: string }> = [
      { entry: find('complexion', sel.complexion), tint: sel.complexionColor },
      { entry: find('facial_hair', sel.facialHair), tint: sel.facialHairColor || sel.browColor || String(params['style.hairColor'] ?? '#5a3d28') },
      { entry: find('nose', sel.nose), tint: '#ffffff' },
      { entry: find('eyes', sel.eyes), tint: '#ffffff' },
      { entry: find('brows', sel.brows), tint: sel.browColor || String(params['style.hairColor'] ?? '#5a3d28') },
      { entry: find('lips', sel.lips), tint: sel.lipColor || '#ffffff' },
    ];
    const lookup = stack.some(item => item.entry) ? faceLayerLookup(params, size) : null;
    for (const item of stack) {
      if (!item.entry) continue;
      const layerBase = (item.entry.sourceUrl ?? cleanBase).replace(/\/+$/, '');
      if (!layerBase) continue;
      const pixels = await loadImagePixels(`${layerBase}/${item.entry.file}`, size, state.imageCache, item.entry.slot === 'complexion');
      if (generation !== state.generation) return;
      if (!pixels) continue;
      applyLayerPixels(dst, pixels.data, item.entry, item.tint || item.entry.defaultTint || '#ffffff', lookup);
    }
  }

  if (sel.skinMode === 'amiga-pixel') {
    quantizeBayerAmiga(dst, size, 16);
  }

  ctx.putImageData(imgData, 0, 0);

  if (!state.skinTexture) {
    state.skinTexture = new THREE.CanvasTexture(state.skinCanvas);
    state.skinTexture.colorSpace = THREE.SRGBColorSpace;
    state.skinTexture.flipY = false;
  }
  const filter = sel.nearest || sel.skinMode === 'amiga-pixel' ? THREE.NearestFilter : THREE.LinearFilter;
  state.skinTexture.magFilter = filter;
  state.skinTexture.minFilter = filter;
  state.skinTexture.generateMipmaps = filter === THREE.LinearFilter;
  state.skinTexture.needsUpdate = true;

  if (skinMat) {
    skinMat.map = state.skinTexture;
    skinMat.color.setHex(0xffffff);
    skinMat.needsUpdate = true;
  }

  // Hide 3D floating procedural eyebrows when a canonical painted brow layer is active
  if (sel.brows) {
    human.root.traverse((obj: THREE.Object3D) => {
      if (obj.name === 'hair.eyebrows' || obj.name === 'eyebrows') {
        if (obj.visible) {
          obj.visible = false;
          state.hiddenBrows.push(obj);
        }
      }
    });
  }

  // Apply tinted iris texture onto real 3D iris.L / iris.R meshes
  if (sel.irises && idx) {
    const irisEntry = idx.layers.find((e) => e.slot === 'irises' && e.id === sel.irises);
    const irisBase = (irisEntry?.sourceUrl ?? cleanBase).replace(/\/+$/, '');
    if (irisEntry && irisBase) {
      const irisPx = await loadImagePixels(`${irisBase}/${irisEntry.file}`, 128, state.imageCache);
      if (generation !== state.generation) return;
      if (irisPx) {
        if (!state.irisCanvas) {
          state.irisCanvas = document.createElement('canvas');
          state.irisCanvas.width = 128;
          state.irisCanvas.height = 128;
        }
        const ictx = state.irisCanvas.getContext('2d');
        if (ictx) {
          const outIris = ictx.createImageData(128, 128);
          const eyeRgb = parseHexRgb(String(params['style.eyeColor'] ?? '#4d78b0'), [77, 120, 176]);
          const src = irisPx.data;
          const od = outIris.data;
          for (let i = 0; i < src.length; i += 4) {
            const lum = (src[i] + src[i + 1] + src[i + 2]) / (3 * 255);
            if (lum > 0.92) {
              od[i] = 248; od[i + 1] = 250; od[i + 2] = 255; od[i + 3] = 255;
            } else {
              od[i] = clampByte((src[i] / 255) * eyeRgb[0] * 1.35);
              od[i + 1] = clampByte((src[i + 1] / 255) * eyeRgb[1] * 1.35);
              od[i + 2] = clampByte((src[i + 2] / 255) * eyeRgb[2] * 1.35);
              od[i + 3] = 255;
            }
          }
          if (sel.skinMode === 'amiga-pixel') {
            // Downsample iris to quantized nearest texels (default 18px for 512px faces; overrideable via sel.irisPx e.g. 9 for 256px registers)
            const rawQ = typeof sel.irisPx === 'number' && Number.isFinite(sel.irisPx) ? Math.round(sel.irisPx) : 18;
            const qSize = Math.max(4, Math.min(64, rawQ));
            const small = new Uint8ClampedArray(qSize * qSize * 4);
            for (let sy = 0; sy < qSize; sy++) {
              const y0 = Math.floor((sy * 128) / qSize);
              const y1 = Math.max(y0 + 1, Math.floor(((sy + 1) * 128) / qSize));
              for (let sx = 0; sx < qSize; sx++) {
                const x0 = Math.floor((sx * 128) / qSize);
                const x1 = Math.max(x0 + 1, Math.floor(((sx + 1) * 128) / qSize));
                let r = 0, g = 0, b = 0, cnt = 0;
                for (let y = y0; y < y1; y++) {
                  for (let x = x0; x < x1; x++) {
                    const idx4 = (y * 128 + x) * 4;
                    r += od[idx4]; g += od[idx4 + 1]; b += od[idx4 + 2]; cnt++;
                  }
                }
                const si = (sy * qSize + sx) * 4;
                small[si] = Math.round(r / cnt);
                small[si + 1] = Math.round(g / cnt);
                small[si + 2] = Math.round(b / cnt);
                small[si + 3] = 255;
              }
            }
            quantizeBayerAmiga(small, qSize, 16);
            for (let y = 0; y < 128; y++) {
              const sy = Math.min(qSize - 1, Math.floor((y * qSize) / 128));
              for (let x = 0; x < 128; x++) {
                const sx = Math.min(qSize - 1, Math.floor((x * qSize) / 128));
                const si = (sy * qSize + sx) * 4;
                const di = (y * 128 + x) * 4;
                od[di] = small[si]; od[di + 1] = small[si + 1]; od[di + 2] = small[si + 2]; od[di + 3] = 255;
              }
            }
          }
          ictx.putImageData(outIris, 0, 0);
          if (!state.irisTexture) {
            state.irisTexture = new THREE.CanvasTexture(state.irisCanvas);
            state.irisTexture.colorSpace = THREE.SRGBColorSpace;
            state.irisTexture.flipY = false;
          }
          state.irisTexture.magFilter = filter;
          state.irisTexture.minFilter = filter;
          state.irisTexture.generateMipmaps = filter === THREE.LinearFilter;
          state.irisTexture.needsUpdate = true;
          for (const im of irisMeshes) {
            const mat = im.material as THREE.MeshStandardMaterial;
            if (mat) {
              mat.map = state.irisTexture;
              mat.color.setHex(0xffffff);
              mat.needsUpdate = true;
            }
          }
        }
      }
    }
  } else {
    for (const im of irisMeshes) {
      const mat = im.material as THREE.MeshStandardMaterial;
      if (mat && mat.map === state.irisTexture && state.irisTexture) {
        mat.map = null;
        mat.color.set(params['style.eyeColor'] ?? '#4d78b0');
        mat.needsUpdate = true;
      }
    }
  }
  state.compositeKey = compositeKey;
}

export function disposeFaceCompositorState(state: FaceCompositorState): void {
  state.generation++;
  state.skinTexture?.dispose();
  state.irisTexture?.dispose();
  state.skinTexture = null;
  state.irisTexture = null;
  state.skinCanvas = null;
  state.irisCanvas = null;
  state.compositeKey = '';
  state.skinCache = null;
  state.imageCache.clear();
}
