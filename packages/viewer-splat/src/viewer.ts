import type { SplatCharacterManifest } from '@asset-studio/core';
import type { AnnotationContext, CameraState, ViewportHandle } from '@asset-studio/viewer-core';
import { mountSplatPreview } from './engine/preview.js';
import { mountBillboardPreview } from './engine/billboard-preview.js';
import { mountSplatAnnotator } from './engine/annotate.js';
import {
  BILLBOARD_CHARACTER_MEDIA_TYPE,
  CHARACTER_MEDIA_TYPE,
  fetchJson,
  isBillboardSplat,
} from './engine/source.js';

export interface SplatViewerOptions {
  /** URL to a `character.json` splat character manifest. */
  manifestUrl?: string;
  /** Direct URL to a standalone `.vsplat` file (used when no manifest is supplied). */
  splatUrl?: string;
  /** Optional variant key from `manifest.variants` to load instead of default body. */
  variant?: string;
  /** Initial clip ID (`rest` or a clip key from manifest). */
  clip?: string;
  /** Initial skeleton overlay visibility. */
  showBones?: boolean;
  /** Optional options panel host container (hidden slot created automatically if omitted). */
  optionsHost?: HTMLElement;
  /** Optional asset metadata forwarded to defect annotator tickets. */
  assetMeta?: { root?: string; id: string; title?: string };
  /** Callback invoked when the user submits a 3D defect repair ticket (no server required). */
  onDefectSubmit?: (ticket: Record<string, unknown>) => unknown | Promise<unknown>;
  /** Optional status/toast callback surfaced by the annotator. */
  onToast?: (message: string) => void;
  /** Optional legacy/server endpoint fallback if `onDefectSubmit` is not provided. */
  ticketsEndpoint?: string;
  onReady?: (info: { joints: number; clips: Array<{ id: string; label?: string }>; variants: string[] }) => void;
  onChange?: (playback: Record<string, unknown> | null) => void;
  onError?: (err: Error) => void;
}

export interface SplatViewerHandle extends ViewportHandle {
  setShowBones(enabled: boolean): void;
  getShowBones(): boolean;
  setVariant(variantKey: string | null): Promise<void>;
  openAnnotator(opts?: { onSaved?: (ticket?: Record<string, unknown>) => void; onClose?: () => void }): { dispose(): void } | null;
  restoreTicketView(ticket: Record<string, unknown>): Promise<void>;
  getPlayback(): Record<string, unknown> | null;
}

function resolveAbsUrl(rel: string, base: string): string {
  return new URL(rel, base).href;
}

function isBillboardManifest(manifest: SplatCharacterManifest | null | undefined): boolean {
  if (!manifest || typeof manifest !== 'object') return false;
  const m = manifest as unknown as Record<string, unknown>;
  if (m.kind === 'bbsplat' || m.schema === 'bbsplat-character/1') return true;
  if (typeof m.body === 'string' && /\.bbbin$/i.test(m.body)) return true;
  if (typeof m.atlas === 'string' && /\.(?:png|webp)$/i.test(m.atlas)) return true;
  if (m.variants && typeof m.variants === 'object') {
    for (const v of Object.values(m.variants as Record<string, unknown>)) {
      if (v && typeof v === 'object' && typeof (v as Record<string, unknown>).body === 'string' && /\.bbbin$/i.test(String((v as Record<string, unknown>).body))) {
        return true;
      }
    }
  }
  return false;
}

function buildSyntheticAssetFromManifest(
  manifest: SplatCharacterManifest,
  manifestAbsUrl: string,
): { artifacts: Array<{ uri: string; path: string; mediaType: string }> } {
  const mAny = manifest as unknown as Record<string, unknown>;
  const isBillboard = isBillboardManifest(manifest);
  const urls = new Set<string>([manifestAbsUrl]);
  const add = (rel: unknown) => {
    if (typeof rel === 'string' && rel.trim()) {
      urls.add(resolveAbsUrl(rel, manifestAbsUrl));
    }
  };
  add(manifest.body);
  add(mAny.atlas);
  add(manifest.rig);
  add(manifest.under);
  add(manifest.core);
  if (typeof manifest.normals === 'string') {
    add(manifest.normals);
  } else if (manifest.normals && typeof manifest.normals === 'object') {
    for (const [k, v] of Object.entries(manifest.normals as Record<string, unknown>)) {
      add(k);
      add(v);
    }
  }
  for (const v of Object.values(manifest.variants ?? {})) {
    if (typeof v === 'string') {
      add(v);
    } else if (v && typeof v === 'object') {
      const vo = v as unknown as Record<string, unknown>;
      add(vo.body);
      add(vo.atlas);
      add(vo.core);
    }
  }
  for (const v of Object.values((manifest.merged as Record<string, unknown>) ?? {})) {
    add(v);
  }
  for (const v of Object.values((manifest.palettes as Record<string, unknown>) ?? {})) {
    add(v);
  }
  for (const c of Object.values(manifest.clips ?? {})) {
    add(c?.file);
  }
  for (const l of Object.values(manifest.layers ?? {})) {
    add(l?.file);
    add(l?.body);
    const layerAny = l as unknown as { modes?: Record<string, string>; chain?: string };
    add(layerAny?.chain);
    for (const mp of Object.values(layerAny?.modes ?? {})) add(mp);
  }

  const manifestMediaType = isBillboard ? BILLBOARD_CHARACTER_MEDIA_TYPE : CHARACTER_MEDIA_TYPE;
  const artifacts = [...urls].map((u) => ({
    uri: u,
    path: u.split('/').pop() || 'asset',
    mediaType: u === manifestAbsUrl ? manifestMediaType : 'application/octet-stream',
  }));
  return { artifacts };
}

export function mountSplatViewer(container: HTMLElement, options: SplatViewerOptions): SplatViewerHandle {
  const stageHost = document.createElement('div');
  stageHost.style.position = 'relative';
  stageHost.style.width = '100%';
  stageHost.style.height = '100%';
  container.replaceChildren(stageHost);

  const panelHost = options.optionsHost ?? document.createElement('div');
  if (!options.optionsHost) {
    panelHost.className = 'sv-options-slot';
    stageHost.appendChild(panelHost);
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let inner: any = null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let annotator: any = null;
  let manifest: SplatCharacterManifest | null = null;
  let manifestAbsUrl = '';
  let showBones = Boolean(options.showBones);
  let readyNotified = false;
  let disposed = false;
  const camListeners = new Set<(state: CameraState) => void>();

  const currentCamera = (): CameraState => {
    const v = inner?.view?.();
    if (!v) {
      return { azimuthDeg: 0, pitchDeg: 8, distance: 3, target: [0, 1, 0], projection: 'perspective', fovDeg: 42 };
    }
    const dx = (v.cameraX ?? 0) - (v.targetX ?? 0);
    const dy = (v.cameraY ?? 1) - (v.targetY ?? 1);
    const dz = (v.cameraZ ?? 3) - (v.targetZ ?? 0);
    const dist = Math.max(0.05, Math.hypot(dx, dy, dz));
    return {
      azimuthDeg: (Math.atan2(dx, dz) * 180) / Math.PI,
      pitchDeg: (Math.asin(Math.max(-1, Math.min(1, dy / dist))) * 180) / Math.PI,
      distance: dist,
      target: [v.targetX ?? 0, v.targetY ?? 1, v.targetZ ?? 0],
      projection: 'perspective',
      fovDeg: 42,
    };
  };

  async function boot(variantKey: string | null = options.variant ?? null): Promise<void> {
    if (disposed) return;
    if (annotator) {
      annotator.dispose();
      annotator = null;
    }
    if (inner) {
      inner.dispose();
      inner = null;
    }
    readyNotified = false;

    try {
      let asset: { artifacts: Array<{ uri: string; path: string; mediaType: string }> };
      let member: { uri: string; path: string; mediaType: string };
      let variantNames: string[] = [];

      if (options.manifestUrl) {
        manifestAbsUrl = resolveAbsUrl(options.manifestUrl, globalThis.location?.href ?? 'http://localhost/');
        if (!manifest) {
          manifest = (await fetchJson(manifestAbsUrl)) as SplatCharacterManifest;
        }
        if (disposed) return;
        variantNames = Object.keys(manifest.variants ?? {});
        asset = buildSyntheticAssetFromManifest(manifest, manifestAbsUrl);
        let targetUri = manifestAbsUrl;
        if (variantKey && manifest.variants?.[variantKey]) {
          const v = manifest.variants[variantKey];
          const rel = typeof v === 'string' ? v : v.body;
          if (rel) targetUri = resolveAbsUrl(rel, manifestAbsUrl);
        }
        member = asset.artifacts.find((a) => a.uri === targetUri) ?? asset.artifacts[0];
      } else if (options.splatUrl) {
        const abs = resolveAbsUrl(options.splatUrl, globalThis.location?.href ?? 'http://localhost/');
        member = {
          uri: abs,
          path: abs.split('/').pop() || 'character.vsplat',
          mediaType: 'application/octet-stream',
        };
        asset = { artifacts: [member] };
        // If a sibling character.json manifest exists in the same folder and references this .vsplat/.bbbin,
        // load the full manifest so custom-rigged or hybrid splats open with their atlas, rig, clips & core.
        if (/\.(?:vsplat|bbbin)(?:[?#].*)?$/i.test(abs)) {
          let loadedManifest = false;
          for (const cand of ['character.json', abs.replace(/\.bbbin(?:[?#].*)?$/i, '.bbsplat.json').split('/').pop() || '']) {
            if (!cand || cand === member.path) continue;
            try {
              const sibUrl = resolveAbsUrl(cand, abs);
              const sibManifest = (await fetchJson(sibUrl)) as SplatCharacterManifest;
              if (disposed) return;
              const sibAsset = buildSyntheticAssetFromManifest(sibManifest, sibUrl);
              if (sibAsset.artifacts.some((a) => a.uri === abs)) {
                manifest = sibManifest;
                manifestAbsUrl = sibUrl;
                variantNames = Object.keys(sibManifest.variants ?? {});
                asset = sibAsset;
                member = sibAsset.artifacts.find((a) => a.uri === abs) ?? sibAsset.artifacts[0];
                loadedManifest = true;
                break;
              }
            } catch {
              // No sibling manifest — continue to fallback.
            }
          }
          // Standalone .bbbin with no manifest: advertise sibling atlas_rgba8.png / <stem>.png for loadBillboardSource.
          if (!loadedManifest && /\.bbbin(?:[?#].*)?$/i.test(abs)) {
            const stem = member.path.replace(/\.bbbin$/i, '');
            const atlasCands = [`${stem}_atlas.png`, `${stem}.png`, 'atlas_rgba8.png', 'atlas.png'];
            for (const ac of atlasCands) {
              const aUrl = resolveAbsUrl(ac, abs);
              try {
                const head = await fetch(aUrl, { method: 'HEAD' });
                if (head.ok) {
                  asset.artifacts.push({ uri: aUrl, path: ac, mediaType: 'image/png' });
                  break;
                }
              } catch {
                // ignore missing candidate
              }
            }
          }
        }
      } else {
        return;
      }

      const mountFn =
        isBillboardSplat(member) || isBillboardManifest(manifest)
          ? mountBillboardPreview
          : mountSplatPreview;

      inner = mountFn(stageHost, panelHost, {
        asset,
        member,
        url: (u: string) => u,
        link: options.clip ? { clip: options.clip } : {},
        onLink: () => {
          const st = currentCamera();
          for (const cb of camListeners) cb(st);
        },
        onChange: () => {
          const pb = inner?.playback?.();
          if (pb && !readyNotified) {
            readyNotified = true;
            inner?.setShowBones?.(showBones);
            options.onReady?.({
              joints: pb.joints ?? 0,
              clips: pb.clips ?? [],
              variants: variantNames,
            });
          }
          options.onChange?.(pb ?? null);
        },
      });
    } catch (err) {
      if (disposed) return;
      const error = err instanceof Error ? err : new Error(String(err));
      options.onError?.(error);
    }
  }

  void boot();

  return {
    fit() {
      inner?.handle?.({ action: 'fit-view' });
    },
    setCamera(next: Partial<CameraState>) {
      if (!inner?.restoreTicketView) return;
      const merged = { ...currentCamera(), ...next };
      const az = (merged.azimuthDeg * Math.PI) / 180;
      const pitch = (Math.max(-85, Math.min(85, merged.pitchDeg)) * Math.PI) / 180;
      const cp = Math.cos(pitch);
      const [tx, ty, tz] = merged.target;
      void inner.restoreTicketView({
        camera: {
          position: [
            tx + merged.distance * cp * Math.sin(az),
            ty + merged.distance * Math.sin(pitch),
            tz + merged.distance * cp * Math.cos(az),
          ],
          target: [tx, ty, tz],
        },
      });
    },
    getCamera: currentCamera,
    onCameraChange(cb) {
      camListeners.add(cb);
      return () => camListeners.delete(cb);
    },
    setClip(clipId) {
      inner?.handle?.({ action: 'model-playback', command: 'select', clip: clipId });
    },
    setPlaying(playing) {
      inner?.handle?.({ action: 'model-playback', command: playing ? 'play' : 'pause' });
    },
    getClips() {
      const pb = inner?.playback?.();
      return (pb?.clips ?? []).map((c: { id: string }) => c.id);
    },
    setShowBones(enabled) {
      showBones = enabled;
      inner?.setShowBones?.(enabled);
    },
    getShowBones() {
      return inner?.getShowBones?.() ?? showBones;
    },
    async setVariant(variantKey) {
      await boot(variantKey);
    },
    openAnnotator(opts = {}) {
      if (!inner) return null;
      if (!inner.getAnnotationContext?.()) {
        options.onToast?.('Splat viewer is still loading…');
        return null;
      }
      if (annotator) {
        annotator.dispose();
        annotator = null;
      }
      let keyListener: ((e: KeyboardEvent) => void) | null = null;
      const cleanupKey = () => {
        if (keyListener) {
          window.removeEventListener('keydown', keyListener);
          keyListener = null;
        }
      };
      const rawAnnotator = mountSplatAnnotator(stageHost, {
        ticketsEndpoint: options.ticketsEndpoint,
        showToast: options.onToast,
        submitTicket: options.onDefectSubmit
          ? async (payload: Record<string, unknown>) => {
              const res = await options.onDefectSubmit!(payload);
              return (res && typeof res === 'object' ? res : payload) as Record<string, unknown>;
            }
          : undefined,
        getContext: () => inner?.getAnnotationContext?.(),
        getAssetMeta: () => ({
          root: options.assetMeta?.root ?? 'asset-studio',
          id: options.assetMeta?.id ?? 'character',
          title: options.assetMeta?.title ?? options.assetMeta?.id ?? 'character',
        }),
        onClose: () => {
          cleanupKey();
          annotator?.dispose();
          annotator = null;
          opts.onClose?.();
        },
        onSaved: (ticket?: Record<string, unknown>) => {
          cleanupKey();
          annotator?.dispose();
          annotator = null;
          opts.onSaved?.(ticket);
        },
      });
      keyListener = (e: KeyboardEvent) => {
        const el = e.target as HTMLElement | null;
        const inField = el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable);
        if (inField && e.key !== 'Escape') return;
        rawAnnotator.handleKey?.(e);
      };
      window.addEventListener('keydown', keyListener);
      annotator = {
        dispose() {
          cleanupKey();
          rawAnnotator.dispose();
        },
      };
      return annotator;
    },
    async restoreTicketView(ticket: Record<string, unknown>) {
      await inner?.restoreTicketView?.(ticket);
    },
    getPlayback() {
      return inner?.playback?.() ?? null;
    },
    async captureFrame(mime = 'image/png') {
      const ctx = inner?.getAnnotationContext?.();
      const dataUrl: string | undefined = ctx?.capturePng?.();
      if (!dataUrl) return null;
      const res = await fetch(dataUrl);
      const blob = await res.blob();
      return mime === blob.type ? blob : blob;
    },
    getAnnotationContext(): AnnotationContext {
      const ctx = inner?.getAnnotationContext?.();
      return {
        assetKind: 'splat',
        viewportSize: [stageHost.clientWidth || 1, stageHost.clientHeight || 1],
        camera: currentCamera(),
        clip: ctx?.pose?.clip,
        extra: ctx ? { rawSplatContext: ctx } : undefined,
      };
    },
    dispose() {
      disposed = true;
      camListeners.clear();
      annotator?.dispose();
      annotator = null;
      inner?.dispose();
      inner = null;
    },
  };
}
