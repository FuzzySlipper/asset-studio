import {
  CAMERA_PRESETS,
  GenerationGate,
  type AnnotationContext,
  type CameraPresetName,
  type CameraState,
  type ViewportHandle,
} from '@asset-studio/viewer-core';
import { VdtmViewport } from './engine/vdtm-viewport.js';
import { loadEngineVdtmBundle } from './engine-bundle.js';

export interface VdtmViewerOptions {
  /** URL to either a binary `.rvdtm` file or an `rvdtm-engine-v1` `.vdtm` JSON manifest. */
  src?: string;
  /** Optional modular head `.rvdtm` URL. */
  headSrc?: string;
  clip?: string;
  showBones?: boolean;
  pixelTexels?: boolean;
  autoOrbit?: boolean;
  cameraPreset?: CameraPresetName;
  onLoad?: (info: {
    name: string;
    format: 'rvdtm' | 'rvdtm-engine-v1';
    clips: string[];
    bones: number;
    vramBytes: number;
    hasFace: boolean;
  }) => void;
  onError?: (err: Error) => void;
}

export interface VdtmViewerHandle extends ViewportHandle {
  load(src: string): Promise<void>;
  loadHead(url: string | null): Promise<void>;
  loadProp(socketName: string, glbUrl: string | null, meta?: Record<string, unknown>): Promise<void>;
  setShowBones(enabled: boolean): void;
  setPixelTexels(pixelated: boolean): void;
  setAutoOrbit(enabled: boolean): void;
  applyPreset(preset: CameraPresetName): void;
  /** Direct access to underlying WebGL2 engine for advanced face/hand/debug controls. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly engine: any;
}

function isEngineVdtmUrl(url: string): boolean {
  const clean = url.split('?')[0].split('#')[0].toLowerCase();
  return clean.endsWith('.vdtm') || clean.endsWith('.vdtm.json');
}

export function mountVdtmViewer(container: HTMLElement, options: VdtmViewerOptions = {}): VdtmViewerHandle {
  const stage = document.createElement('div');
  stage.style.position = 'relative';
  stage.style.width = '100%';
  stage.style.height = '100%';
  const canvas = document.createElement('canvas');
  canvas.style.width = '100%';
  canvas.style.height = '100%';
  canvas.style.display = 'block';
  stage.appendChild(canvas);
  container.replaceChildren(stage);

  const camListeners = new Set<(state: CameraState) => void>();
  const gate = new GenerationGate();
  let disposed = false;
  let suppressEmit = false;
  let lastClips: string[] = [];

  const toCameraState = (cam: { az: number; pitch: number; target: [number, number, number]; ortho: number }): CameraState => ({
    azimuthDeg: cam.az,
    pitchDeg: cam.pitch,
    distance: Math.max(0.2, cam.ortho * 1.45),
    target: [cam.target[0], cam.target[1], cam.target[2]],
    projection: 'ortho',
    orthoHeight: cam.ortho,
  });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const viewport: any = new VdtmViewport(canvas, {
    onCameraChange: (cam: { az: number; pitch: number; target: [number, number, number]; ortho: number }) => {
      if (suppressEmit) return;
      const state = toCameraState(cam);
      for (const cb of camListeners) cb(state);
    },
  });

  viewport.overlay.showBones = Boolean(options.showBones);
  viewport.pixelTexels = Boolean(options.pixelTexels);
  viewport.anim.autoOrbit = Boolean(options.autoOrbit);

  const applyCamera = (next: Partial<CameraState>) => {
    suppressEmit = true;
    try {
      if (typeof next.azimuthDeg === 'number') viewport.camera.az = next.azimuthDeg;
      if (typeof next.pitchDeg === 'number') viewport.camera.pitch = Math.max(-85, Math.min(85, next.pitchDeg));
      if (next.target) viewport.camera.target = [next.target[0], next.target[1], next.target[2]];
      if (typeof next.orthoHeight === 'number' && next.orthoHeight > 0) {
        viewport.camera.ortho = next.orthoHeight;
      } else if (typeof next.distance === 'number' && next.distance > 0) {
        viewport.camera.ortho = next.distance / 1.45;
      }
    } finally {
      suppressEmit = false;
    }
  };

  const load = async (src: string): Promise<void> => {
    const token = gate.next();
    try {
      let parsed: Record<string, unknown>;
      let format: 'rvdtm' | 'rvdtm-engine-v1';

      if (isEngineVdtmUrl(src)) {
        format = 'rvdtm-engine-v1';
        parsed = await loadEngineVdtmBundle(src);
        if (!gate.isCurrent(token) || disposed) return;
        viewport.loadParsedBody(parsed);
      } else {
        format = 'rvdtm';
        parsed = await viewport.loadBodyUrl(src);
        if (!gate.isCurrent(token) || disposed) return;
      }

      if (options.clip) {
        viewport.anim.clip = options.clip;
      }
      if (options.cameraPreset) {
        const p = CAMERA_PRESETS[options.cameraPreset];
        if (p) applyCamera(p);
      }
      const hdr = (parsed.header ?? {}) as { name?: string; bone_names?: string[] };
      lastClips = Object.keys((parsed.clips as Record<string, unknown>) ?? {});
      options.onLoad?.({
        name: hdr.name || src.split('/').pop() || 'vdtm',
        format,
        clips: lastClips,
        bones: hdr.bone_names?.length ?? 14,
        vramBytes: Number(parsed.vramBytes ?? 0),
        hasFace: Boolean(parsed.face),
      });
    } catch (err) {
      if (!gate.isCurrent(token) || disposed) return;
      const error = err instanceof Error ? err : new Error(String(err));
      options.onError?.(error);
      throw error;
    }
  };

  if (options.src) {
    void load(options.src);
  }
  if (options.headSrc) {
    void viewport.loadHeadUrl(options.headSrc);
  }

  return {
    engine: viewport,
    load,
    async loadHead(url) {
      await viewport.loadHeadUrl(url);
    },
    async loadProp(socketName, glbUrl, meta) {
      if (!glbUrl) {
        viewport.clearProp?.(socketName);
        return;
      }
      await viewport.loadPropUrl(socketName, glbUrl, meta);
    },
    fit() {
      const h = viewport.body?.parsed?.header;
      if (!h) return;
      applyCamera({
        azimuthDeg: 0,
        pitchDeg: h.pitch_deg ?? 22,
        target: [...(h.target ?? [0, 0.86, 0])] as [number, number, number],
        orthoHeight: (h.ortho_scale ?? 2.0) * 1.15,
      });
    },
    setCamera: applyCamera,
    getCamera: () => toCameraState(viewport.camera),
    onCameraChange(cb) {
      camListeners.add(cb);
      return () => camListeners.delete(cb);
    },
    setClip(clipId) {
      viewport.anim.clip = clipId;
      viewport.anim.time = 0;
    },
    setPlaying(playing) {
      viewport.anim.playing = playing;
    },
    getClips: () => [...lastClips],
    setShowBones(enabled) {
      viewport.overlay.showBones = enabled;
    },
    setPixelTexels(pixelated) {
      viewport.setPixelTexels?.(pixelated);
      viewport.pixelTexels = pixelated;
    },
    setAutoOrbit(enabled) {
      viewport.anim.autoOrbit = enabled;
    },
    applyPreset(preset) {
      const p = CAMERA_PRESETS[preset];
      if (p) applyCamera(p);
    },
    async captureFrame(mime = 'image/png') {
      return new Promise((resolve) => canvas.toBlob((blob) => resolve(blob), mime));
    },
    getAnnotationContext(): AnnotationContext {
      return {
        assetKind: 'vdtm',
        viewportSize: [canvas.clientWidth || 1, canvas.clientHeight || 1],
        camera: toCameraState(viewport.camera),
        clip: viewport.anim.clip,
        timeSec: viewport.anim.time,
      };
    },
    dispose() {
      disposed = true;
      gate.invalidate();
      camListeners.clear();
      viewport.destroy();
    },
  };
}
