import { useEffect, useRef, useState } from 'preact/hooks';
import { registerMeshLoader, type CustomMeshLoader } from '@asset-studio/viewer-mesh';
import { apiBase, apiJson, type PluginSummary } from './api.js';

export interface StudioPluginAssetInfo {
  id: string;
  name: string;
  category: string;
  kind: string;
  path: string;
  contentHash: string;
}

export interface StudioPluginContext {
  projectId: string;
  pluginId: string;
  label: string;
  apiBase: string;
  extBase: string;
  /** Initial sub-route from `&view=` (e.g. `"/cast/npc-019"`). */
  route: string;
  /** Updates `&view=` and pushes/replaces browser history without unmounting the plugin. */
  navigate: (path: string, opts?: { replace?: boolean }) => void;
  /** Subscribe to route changes (Back/Forward popstate or external navigation) without remounting. */
  onRouteChange: (cb: (path: string) => void) => () => void;
  /** Jump directly to Studio's native AssetDetailView for any catalog asset. */
  openAsset: (assetId: string) => void;
  /** Cross-plugin navigation: switch to another project plugin tab with an optional sub-route (`&view=`). */
  openPlugin: (pluginId: string, route?: string, opts?: { replace?: boolean }) => void;
  /** Deep-link directly to Studio's Concepts tab filtered to a subject. */
  openConcept: (subject: string) => void;
  /** Deep-link directly to Studio's Pipelines tab opened on a character/asset workspace dir. */
  openPipeline: (dir: string) => void;
  /** Register a custom Three.js mesh loader (e.g. '.rstatmsh') for all <as-mesh-viewer> instances. */
  registerMeshLoader: (extensionOrKind: string, loader: CustomMeshLoader) => void;
  toast: (msg: string) => void;
}

export interface StudioPluginInspectorContext extends StudioPluginContext {
  asset: StudioPluginAssetInfo;
}

type PluginMountFn = (
  container: HTMLElement,
  ctx: StudioPluginContext,
) => void | (() => void) | Promise<void | (() => void)>;

type PluginInspectorMountFn = (
  container: HTMLElement,
  ctx: StudioPluginInspectorContext,
) => void | (() => void) | Promise<void | (() => void)>;

interface LoadedPluginModule {
  mount?: PluginMountFn;
  default?: PluginMountFn;
  mountInspector?: PluginInspectorMountFn;
  /** Optional map of custom mesh loaders (e.g. `{ '.rstatmsh': loaderFn }`) registered globally into <as-mesh-viewer>. */
  meshLoaders?: Record<string, CustomMeshLoader>;
}

interface PluginSidecarStatus {
  id: string;
  label: string;
  service?: string;
  restartNote?: string;
  state: 'idle' | 'starting' | 'running' | 'crashed' | 'external' | 'ui-only';
  pid?: number;
  port?: number;
  restarts: number;
  lastError?: string;
  logPath?: string;
  logTail?: string;
}

// Keep native runtime dynamic import opaque to esbuild bundling.
const dynamicImport = new Function('u', 'return import(u)') as (url: string) => Promise<LoadedPluginModule>;

export function resolvePluginModuleUrl(projectId: string, plugin: PluginSummary): string {
  const raw = (plugin.uiModule ?? '').trim();
  if (!raw) return '';
  if (raw.startsWith('http://') || raw.startsWith('https://') || raw.startsWith('/')) {
    return raw;
  }
  return `${apiBase(projectId)}/ext/${encodeURIComponent(plugin.id)}/${raw.replace(/^\/+/, '')}`;
}

const preloadedPluginUrls = new Set<string>();
const pendingPluginPreloads = new Set<Promise<void>>();

/**
 * Resolves once every plugin module preload started so far has settled, so callers that
 * render meshes outside `<as-mesh-viewer>` (e.g. grid thumbnails) see plugin `meshLoaders`.
 */
export async function pluginLoadersReady(): Promise<void> {
  while (pendingPluginPreloads.size) {
    await Promise.all([...pendingPluginPreloads]);
  }
}

export function registerPluginMeshLoaders(mod: LoadedPluginModule): void {
  if (!mod.meshLoaders || typeof mod.meshLoaders !== 'object') return;
  for (const [ext, loader] of Object.entries(mod.meshLoaders)) {
    if (typeof loader === 'function') {
      registerMeshLoader(ext, loader);
    }
  }
}

/**
 * Eagerly imports project plugin UI modules that declare `uiModule` so any exported
 * `meshLoaders` (e.g. `.rstatmsh`) are registered in `<as-mesh-viewer>` even before
 * the user visits the plugin tab.
 */
export function preloadProjectPluginLoaders(projectId: string, plugins: PluginSummary[]): void {
  if (!projectId || !plugins?.length) return;
  for (const plugin of plugins) {
    const url = resolvePluginModuleUrl(projectId, plugin);
    if (!url || preloadedPluginUrls.has(url)) continue;
    preloadedPluginUrls.add(url);
    const pending: Promise<void> = dynamicImport(url)
      .then((mod) => registerPluginMeshLoaders(mod))
      .catch(() => {
        preloadedPluginUrls.delete(url);
      })
      .finally(() => {
        pendingPluginPreloads.delete(pending);
      });
    pendingPluginPreloads.add(pending);
  }
}

export function PluginTabView({
  projectId,
  plugin,
  pluginRoute,
  onPluginNavigate,
  onOpenPlugin,
  onOpenAsset,
  onOpenConcept,
  onOpenPipeline,
  onReloadManifest,
  onToast,
}: {
  projectId: string;
  plugin?: PluginSummary;
  pluginRoute: string;
  onPluginNavigate: (path: string, opts?: { replace?: boolean }) => void;
  onOpenPlugin: (pluginId: string, route?: string, opts?: { replace?: boolean }) => void;
  onOpenAsset: (assetId: string) => void;
  onOpenConcept?: (subject: string) => void;
  onOpenPipeline?: (dir: string) => void;
  onReloadManifest: () => Promise<void>;
  onToast: (msg: string) => void;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [errorMsg, setErrorMsg] = useState<string>('');
  const [retrySeq, setRetrySeq] = useState<number>(0);
  const [sidecarStatus, setSidecarStatus] = useState<PluginSidecarStatus | null>(null);
  const [busyAction, setBusyAction] = useState<string>('');

  const toastRef = useRef(onToast);
  toastRef.current = onToast;
  const navRef = useRef(onPluginNavigate);
  navRef.current = onPluginNavigate;
  const openAssetRef = useRef(onOpenAsset);
  openAssetRef.current = onOpenAsset;
  const openPluginRef = useRef(onOpenPlugin);
  openPluginRef.current = onOpenPlugin;
  const openConceptRef = useRef(onOpenConcept);
  openConceptRef.current = onOpenConcept;
  const openPipelineRef = useRef(onOpenPipeline);
  openPipelineRef.current = onOpenPipeline;
  const routeRef = useRef(pluginRoute);
  const routeListenersRef = useRef<Set<(path: string) => void>>(new Set());

  // Deliver route changes (e.g. browser Back/Forward) to mounted plugin without remounting it.
  useEffect(() => {
    if (routeRef.current === pluginRoute) return;
    routeRef.current = pluginRoute;
    for (const cb of routeListenersRef.current) {
      try {
        cb(pluginRoute);
      } catch {
        // ignore listener error
      }
    }
  }, [pluginRoute]);

  const refreshSidecarStatus = async () => {
    if (!projectId || !plugin) return;
    try {
      const res = await apiJson<{ plugins: PluginSidecarStatus[] }>(`${apiBase(projectId)}/plugins/status`);
      const found = (res.plugins ?? []).find((p) => p.id === plugin.id) ?? null;
      setSidecarStatus(found);
    } catch {
      // ignore status poll error
    }
  };

  useEffect(() => {
    void refreshSidecarStatus();
    const timer = window.setInterval(() => void refreshSidecarStatus(), 10000);
    return () => window.clearInterval(timer);
  }, [projectId, plugin?.id, retrySeq]);

  useEffect(() => {
    const el = hostRef.current;
    if (!el || !projectId || !plugin) {
      setStatus('error');
      setErrorMsg('Plugin is not configured for the active project.');
      return;
    }

    const moduleUrl = resolvePluginModuleUrl(projectId, plugin);
    if (!moduleUrl) {
      setStatus('error');
      setErrorMsg(`Plugin "${plugin.id}" does not declare a uiModule.`);
      return;
    }

    let cancelled = false;
    let cleanup: (() => void) | undefined;

    setStatus('loading');
    setErrorMsg('');
    el.innerHTML = '';

    const ctx: StudioPluginContext = {
      projectId,
      pluginId: plugin.id,
      label: plugin.label || plugin.id,
      apiBase: apiBase(projectId),
      extBase: `${apiBase(projectId)}/ext/${encodeURIComponent(plugin.id)}`,
      route: routeRef.current,
      navigate: (path: string, opts?: { replace?: boolean }) => {
        routeRef.current = path;
        navRef.current(path, opts);
      },
      onRouteChange: (cb: (path: string) => void) => {
        routeListenersRef.current.add(cb);
        return () => {
          routeListenersRef.current.delete(cb);
        };
      },
      openAsset: (assetId: string) => openAssetRef.current(assetId),
      openPlugin: (pluginId: string, route?: string, opts?: { replace?: boolean }) =>
        openPluginRef.current(pluginId, route, opts),
      openConcept: (subject: string) => openConceptRef.current?.(subject),
      openPipeline: (dir: string) => openPipelineRef.current?.(dir),
      registerMeshLoader: (ext: string, loader: CustomMeshLoader) => registerMeshLoader(ext, loader),
      toast: (msg: string) => toastRef.current(msg),
    };

    const cacheBustUrl = retrySeq > 0 ? `${moduleUrl}${moduleUrl.includes('?') ? '&' : '?'}r=${retrySeq}` : moduleUrl;

    void dynamicImport(cacheBustUrl)
      .then(async (mod) => {
        if (cancelled) return;
        registerPluginMeshLoaders(mod);
        const mount = mod.mount ?? mod.default;
        if (typeof mount !== 'function') {
          throw new Error(`Plugin module ${moduleUrl} must export a mount(container, ctx) function.`);
        }
        const maybeDispose = await mount(el, ctx);
        if (cancelled) {
          if (typeof maybeDispose === 'function') maybeDispose();
          return;
        }
        if (typeof maybeDispose === 'function') {
          cleanup = maybeDispose;
        }
        setStatus('ready');
        void refreshSidecarStatus();
      })
      .catch((err) => {
        if (cancelled) return;
        setStatus('error');
        setErrorMsg(err instanceof Error ? err.message : String(err));
        void refreshSidecarStatus();
      });

    return () => {
      cancelled = true;
      routeListenersRef.current.clear();
      try {
        cleanup?.();
      } catch {
        // ignore plugin cleanup error
      }
      el.innerHTML = '';
    };
  }, [projectId, plugin?.id, plugin?.uiModule, retrySeq]);

  const handleRestartSidecar = async () => {
    if (!plugin) return;
    setBusyAction('restart');
    try {
      const res = await apiJson<{ ok: boolean; plugin?: PluginSidecarStatus; error?: string }>(
        `${apiBase(projectId)}/plugins/${encodeURIComponent(plugin.id)}/restart`,
        { method: 'POST' },
      );
      if (res.plugin) setSidecarStatus(res.plugin);
      onToast(`Restarted ${plugin.label || plugin.id} sidecar`);
      setRetrySeq((n) => n + 1);
    } catch (e) {
      onToast(`Restart failed: ${e instanceof Error ? e.message : String(e)}`);
      void refreshSidecarStatus();
    } finally {
      setBusyAction('');
    }
  };

  const handleReloadManifest = async () => {
    setBusyAction('reload');
    try {
      await onReloadManifest();
      setRetrySeq((n) => n + 1);
    } finally {
      setBusyAction('');
    }
  };

  const stateTone =
    sidecarStatus?.state === 'running' || sidecarStatus?.state === 'external'
      ? 'as-pill-ok'
      : sidecarStatus?.state === 'crashed'
        ? 'as-pill-err'
        : 'as-pill-muted';

  return (
    <div class="as-detail-shell">
      {plugin && (
        <div class="as-toolbar" style="padding:5px 12px;min-height:0">
          <div class="as-toolbar-group">
            <strong>{plugin.label || plugin.id}</strong>
            {sidecarStatus && (
              <span
                class={`as-pill ${stateTone} as-mono`}
                title={[
                  sidecarStatus.service ? `Shared service: ${sidecarStatus.service}` : '',
                  sidecarStatus.logPath ? `Log: ${sidecarStatus.logPath}` : '',
                  sidecarStatus.restartNote || '',
                ]
                  .filter(Boolean)
                  .join(' · ') || undefined}
              >
                {sidecarStatus.service ? `${sidecarStatus.service}: ` : ''}
                {sidecarStatus.state}
                {sidecarStatus.pid ? ` · pid ${sidecarStatus.pid}` : ''}
                {sidecarStatus.restarts > 1 ? ` · ×${sidecarStatus.restarts}` : ''}
              </span>
            )}
            {pluginRoute && <span class="as-muted as-mono" style="font-size:11px">{pluginRoute}</span>}
          </div>
          <div class="as-toolbar-group">
            {sidecarStatus && sidecarStatus.state !== 'ui-only' && (
              <button
                type="button"
                class="as-btn as-btn-sm"
                disabled={busyAction !== ''}
                title={
                  sidecarStatus.restartNote
                    ? `Restart ${sidecarStatus.service ? `shared service "${sidecarStatus.service}"` : 'sidecar'} (${sidecarStatus.restartNote})`
                    : sidecarStatus.service
                      ? `Restart shared service "${sidecarStatus.service}" (interrupts in-flight runs across plugins using this service)`
                      : 'Restart plugin sidecar (interrupts in-flight runs)'
                }
                onClick={() => void handleRestartSidecar()}
              >
                {busyAction === 'restart'
                  ? 'Restarting…'
                  : sidecarStatus.service
                    ? `↻ Restart ${sidecarStatus.service}`
                    : '↻ Restart Sidecar'}
              </button>
            )}
            <button
              type="button"
              class="as-btn as-btn-sm"
              disabled={busyAction !== ''}
              onClick={() => void handleReloadManifest()}
              title="Reload project asset-studio.json and restart this project's sidecars without restarting the Hub"
            >
              {busyAction === 'reload' ? 'Reloading…' : '↻ Reload Project'}
            </button>
          </div>
        </div>
      )}

      {status === 'error' && (
        <section class="as-page">
          <div class="as-panel">
            <div class="as-row-head">
              <strong>Plugin Unavailable: {plugin?.label ?? 'Unknown Plugin'}</strong>
              <button type="button" class="as-btn as-btn-sm as-btn-primary" onClick={() => setRetrySeq((n) => n + 1)}>
                ↻ Retry
              </button>
            </div>
            <div class="as-muted as-mono" style="font-size:12px">{errorMsg}</div>
            {sidecarStatus?.lastError && (
              <div class="as-muted as-mono" style="font-size:12px;color:#f87171">
                Sidecar: {sidecarStatus.lastError}
              </div>
            )}
            {sidecarStatus?.logTail && (
              <pre
                class="as-mono"
                style="margin:8px 0 0;padding:8px;background:var(--bg);border:1px solid var(--border);border-radius:6px;font-size:11px;max-height:220px;overflow:auto;white-space:pre-wrap"
              >
                {sidecarStatus.logTail}
              </pre>
            )}
            <div class="as-muted" style="font-size:12px">
              Module URL: <code>{plugin ? resolvePluginModuleUrl(projectId, plugin) : '(none)'}</code>
              {sidecarStatus?.logPath ? (
                <>
                  {' · '}Log: <code>{sidecarStatus.logPath}</code>
                </>
              ) : null}
            </div>
          </div>
        </section>
      )}
      {status === 'loading' && (
        <div class="as-muted" style="padding:16px">
          Loading plugin {plugin?.label ?? ''}…
        </div>
      )}
      <div
        ref={hostRef}
        style={`flex:1;min-height:0;display:${status === 'ready' ? 'flex' : 'none'};flex-direction:column`}
      />
    </div>
  );
}

/**
 * S6-4: Mounts a project plugin's `mountInspector(container, ctx)` export inside AssetDetailView's
 * right-hand inspector sidebar whenever the plugin declares `"inspector"` in `slots`.
 */
export function PluginInspectorSlot({
  projectId,
  plugin,
  asset,
  onPluginNavigate,
  onOpenAsset,
  onOpenConcept,
  onOpenPipeline,
  onToast,
}: {
  projectId: string;
  plugin: PluginSummary;
  asset: StudioPluginAssetInfo;
  onPluginNavigate: (pluginId: string, path: string) => void;
  onOpenAsset: (assetId: string) => void;
  onOpenConcept?: (subject: string) => void;
  onOpenPipeline?: (dir: string) => void;
  onToast: (msg: string) => void;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const el = hostRef.current;
    if (!el || !projectId || !plugin.uiModule) return;
    const moduleUrl = resolvePluginModuleUrl(projectId, plugin);
    if (!moduleUrl) return;

    let cancelled = false;
    let cleanup: (() => void) | undefined;
    el.innerHTML = '';
    setVisible(false);

    const ctx: StudioPluginInspectorContext = {
      projectId,
      pluginId: plugin.id,
      label: plugin.label || plugin.id,
      apiBase: apiBase(projectId),
      extBase: `${apiBase(projectId)}/ext/${encodeURIComponent(plugin.id)}`,
      route: '',
      navigate: (path: string) => onPluginNavigate(plugin.id, path),
      onRouteChange: () => () => {},
      openAsset: onOpenAsset,
      openPlugin: (pluginId: string, route?: string) => onPluginNavigate(pluginId, route ?? ''),
      openConcept: (subject: string) => onOpenConcept?.(subject),
      openPipeline: (dir: string) => onOpenPipeline?.(dir),
      registerMeshLoader: (ext: string, loader: CustomMeshLoader) => registerMeshLoader(ext, loader),
      toast: onToast,
      asset,
    };

    void dynamicImport(moduleUrl)
      .then(async (mod) => {
        if (cancelled) return;
        registerPluginMeshLoaders(mod);
        if (typeof mod.mountInspector !== 'function') return;
        const maybeDispose = await mod.mountInspector(el, ctx);
        if (cancelled) {
          if (typeof maybeDispose === 'function') maybeDispose();
          return;
        }
        if (typeof maybeDispose === 'function') cleanup = maybeDispose;
        setVisible(true);
      })
      .catch(() => {
        // Optional inspector slot; fail silently if module unavailable
      });

    return () => {
      cancelled = true;
      try {
        cleanup?.();
      } catch {
        // ignore
      }
      el.innerHTML = '';
    };
  }, [projectId, plugin.id, plugin.uiModule, asset.id, asset.path, asset.contentHash]);

  return (
    <div style={visible ? 'display:flex;flex-direction:column;gap:6px' : 'display:none'}>
      <h3>{plugin.label || plugin.id}</h3>
      <div ref={hostRef} />
    </div>
  );
}
