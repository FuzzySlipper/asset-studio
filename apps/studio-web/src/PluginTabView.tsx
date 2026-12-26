import { useEffect, useRef, useState } from 'preact/hooks';
import { registerMeshLoader, type CustomMeshLoader } from '@asset-studio/viewer-mesh';
import {
  registerCollectionEditor,
  registerPropertyDrawer,
  type CollectionEditorHooks,
  type PropertyDrawer,
} from '@asset-studio/editor-data';
import { mountMotionWorkspace, type MotionWorkspaceConfig } from '@asset-studio/editors';
import { mountVoxelKitWorkspace } from '@asset-studio/editor-voxel-kit';
import { apiBase, apiJson, type PluginSummary } from './api.js';
import { RustyWebView } from './RustyWebView.js';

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
  /** Deep-link directly to a declared Data Collection (and optional record ID). */
  openDataRecord: (collectionId: string, recordId?: string) => void;
  /** Register a custom Three.js mesh loader (e.g. '.rstatmsh') for all <as-mesh-viewer> instances. */
  registerMeshLoader: (extensionOrKind: string, loader: CustomMeshLoader) => void;
  /** Register a Unity-style custom PropertyDrawer for `@asset-studio/editor-data`. */
  registerPropertyDrawer: (name: string, drawer: PropertyDrawer) => void;
  /** Register Unity-style CollectionEditor slot hooks for `@asset-studio/editor-data`. */
  registerCollectionEditor: (collectionId: string, hooks: CollectionEditorHooks) => void;
  /** Declarative `config` object from `asset-studio.json` (when provided on the plugin entry). */
  config?: Record<string, unknown>;
  /** Mount the built-in preconfigured Motion / FPS Studio workspace (character/weapon/animation jam bar + `<as-motion-editor>`). */
  mountMotionWorkspace: (container: HTMLElement, config?: MotionWorkspaceConfig) => () => void;
  /** Mount the built-in Voxel Kit & Relief Lab on the `config.files` of this plugin (needs `preset: "voxel-kit"`). */
  mountVoxelKitWorkspace: (container: HTMLElement) => () => void;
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
  /** Optional map of custom PropertyDrawers registered into `@asset-studio/editor-data`. */
  propertyDrawers?: Record<string, PropertyDrawer>;
  /** Optional map of custom CollectionEditorHooks keyed by collection ID. */
  collectionEditors?: Record<string, CollectionEditorHooks>;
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

const BUILTIN_MESH_EXTS = ['.glb', '.gltf', '.prop-mesh.json'];

/** Returns true for mesh extensions handled natively by `@asset-studio/viewer-mesh`. */
export function isBuiltinMeshPath(urlOrPath: string): boolean {
  const clean = urlOrPath.split('?')[0].split('#')[0].toLowerCase();
  return BUILTIN_MESH_EXTS.some((ext) => clean.endsWith(ext));
}

const pluginImportPromises = new Map<string, Promise<void>>();
const pendingPluginPreloads = new Set<Promise<void>>();
const projectPluginsMap = new Map<string, PluginSummary[]>();
const projectPluginsWaiters = new Map<string, Array<() => void>>();

function preloadPluginUrl(url: string): Promise<void> {
  if (!url) return Promise.resolve();
  const existing = pluginImportPromises.get(url);
  if (existing) return existing;
  const pending: Promise<void> = dynamicImport(url)
    .then((mod) => {
      registerPluginMeshLoaders(mod);
      registerPluginDataHooks(mod);
    })
    .catch(() => {
      pluginImportPromises.delete(url);
    })
    .finally(() => {
      pendingPluginPreloads.delete(pending);
    });
  pluginImportPromises.set(url, pending);
  pendingPluginPreloads.add(pending);
  return pending;
}

function shouldEagerPreload(plugin: PluginSummary): boolean {
  return plugin.preload === true || Boolean(plugin.slots?.includes('mesh-loader'));
}

/**
 * Resolves once every plugin module preload currently in flight has settled.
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

export function registerPluginDataHooks(mod: LoadedPluginModule): void {
  if (mod.propertyDrawers && typeof mod.propertyDrawers === 'object') {
    for (const [name, drawer] of Object.entries(mod.propertyDrawers)) {
      if (typeof drawer === 'function') {
        registerPropertyDrawer(name, drawer);
      }
    }
  }
  if (mod.collectionEditors && typeof mod.collectionEditors === 'object') {
    for (const [colId, hooks] of Object.entries(mod.collectionEditors)) {
      if (hooks && typeof hooks === 'object') {
        registerCollectionEditor(colId, hooks);
      }
    }
  }
}

/** Lazily loads a specific plugin's uiModule so its data editor hooks (drawers/collectionEditors) register. */
export async function ensureProjectDataEditorPlugin(projectId: string, pluginId?: string): Promise<void> {
  const pid = (pluginId ?? '').trim();
  if (!projectId || !pid) return;
  const plugins = projectPluginsMap.get(projectId) ?? [];
  const target = plugins.find((p) => p.id === pid);
  if (!target) return;
  const url = resolvePluginModuleUrl(projectId, target);
  if (url) await preloadPluginUrl(url);
}

/**
 * Registers the active project's plugin list without eagerly importing tab-only or
 * inspector `uiModule` bundles on page load. Only plugins that explicitly opt in
 * (`preload: true` or `"mesh-loader"` slot) are imported eagerly; all others are
 * loaded lazily when their tab/inspector opens or when a custom mesh format is rendered.
 */
export function registerProjectPlugins(projectId: string, plugins: PluginSummary[]): void {
  if (!projectId) return;
  projectPluginsMap.set(projectId, plugins);
  const waiters = projectPluginsWaiters.get(projectId);
  if (waiters) {
    projectPluginsWaiters.delete(projectId);
    for (const resolve of waiters) resolve();
  }
  for (const plugin of plugins) {
    if (!shouldEagerPreload(plugin)) continue;
    const url = resolvePluginModuleUrl(projectId, plugin);
    if (url) void preloadPluginUrl(url);
  }
}

/**
 * Ensures any project plugin `meshLoaders` needed for `urlOrPath` are imported and
 * registered before rendering. Built-in mesh formats (`.glb`, `.gltf`, `.prop-mesh.json`)
 * return immediately with zero plugin imports.
 */
export async function ensureProjectMeshLoaders(projectId: string, urlOrPath: string): Promise<void> {
  if (!projectId || !urlOrPath || isBuiltinMeshPath(urlOrPath)) return;
  if (!projectPluginsMap.has(projectId)) {
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const list = projectPluginsWaiters.get(projectId) ?? [];
      list.push(done);
      projectPluginsWaiters.set(projectId, list);
      setTimeout(done, 5000);
    });
  }
  const plugins = projectPluginsMap.get(projectId) ?? [];
  const withUI = plugins.filter((p) => Boolean(resolvePluginModuleUrl(projectId, p)));
  if (!withUI.length) return;
  const explicit = withUI.filter(shouldEagerPreload);
  const targets = explicit.length > 0 ? explicit : withUI;
  await Promise.all(targets.map((p) => preloadPluginUrl(resolvePluginModuleUrl(projectId, p))));
}

/** @deprecated Use `registerProjectPlugins` instead. */
export function preloadProjectPluginLoaders(projectId: string, plugins: PluginSummary[]): void {
  registerProjectPlugins(projectId, plugins);
}

export function PluginTabView(props: {
  projectId: string;
  plugin?: PluginSummary;
  pluginRoute: string;
  onPluginNavigate: (path: string, opts?: { replace?: boolean }) => void;
  onOpenPlugin: (pluginId: string, route?: string, opts?: { replace?: boolean }) => void;
  onOpenAsset: (assetId: string) => void;
  onOpenConcept?: (subject: string) => void;
  onOpenPipeline?: (dir: string) => void;
  onOpenDataRecord?: (collectionId: string, recordId?: string) => void;
  onReloadManifest: () => Promise<void>;
  onToast: (msg: string) => void;
}) {
  if (
    props.plugin &&
    !props.plugin.uiModule &&
    (props.plugin.preset ?? '').trim().toLowerCase() === 'rusty-web'
  ) {
    return <RustyWebView projectId={props.projectId} plugin={props.plugin} onToast={props.onToast} />;
  }
  return <PluginTabHost {...props} />;
}

function PluginTabHost({
  projectId,
  plugin,
  pluginRoute,
  onPluginNavigate,
  onOpenPlugin,
  onOpenAsset,
  onOpenConcept,
  onOpenPipeline,
  onOpenDataRecord,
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
  onOpenDataRecord?: (collectionId: string, recordId?: string) => void;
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
  const openDataRecordRef = useRef(onOpenDataRecord);
  openDataRecordRef.current = onOpenDataRecord;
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
    const presetKind = (plugin.preset ?? '').trim().toLowerCase();
    const isMotionPreset = presetKind === 'motion-fps' || presetKind === 'motion-workspace';

    const isPreset = isMotionPreset || presetKind === 'voxel-kit';

    if (!moduleUrl && !isPreset) {
      if (plugin.apiProxy) {
        // Server-rendered sidecar UI (e.g. novelist serve) — rendered via same-origin iframe below.
        setStatus('ready');
        setErrorMsg('');
        void refreshSidecarStatus();
        return;
      }
      setStatus('error');
      setErrorMsg(`Plugin "${plugin.id}" does not declare a uiModule, preset, or apiProxy.`);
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
      config: plugin.config,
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
      openDataRecord: (collectionId: string, recordId?: string) => openDataRecordRef.current?.(collectionId, recordId),
      registerMeshLoader: (ext: string, loader: CustomMeshLoader) => registerMeshLoader(ext, loader),
      registerPropertyDrawer: (name: string, drawer: PropertyDrawer) => registerPropertyDrawer(name, drawer),
      registerCollectionEditor: (colId: string, hooks: CollectionEditorHooks) => registerCollectionEditor(colId, hooks),
      mountMotionWorkspace: (target: HTMLElement, wsConfig?: MotionWorkspaceConfig) =>
        mountMotionWorkspace(
          target,
          {
            projectId,
            pluginId: plugin.id,
            apiBase: apiBase(projectId),
            toast: (msg: string) => toastRef.current(msg),
          },
          {
            ...((plugin.config as MotionWorkspaceConfig | undefined) ?? {}),
            ...(wsConfig ?? {}),
          },
        ),
      mountVoxelKitWorkspace: (target: HTMLElement) => mountVoxelKitWorkspace(target, ctx),
      toast: (msg: string) => toastRef.current(msg),
    };

    // Built-in declarative preset (`preset: "motion-fps" | "motion-workspace" | "voxel-kit"`) with zero custom JS
    if (!moduleUrl && isPreset) {
      try {
        cleanup = isMotionPreset
          ? ctx.mountMotionWorkspace(el, (plugin.config as MotionWorkspaceConfig | undefined) ?? {})
          : ctx.mountVoxelKitWorkspace(el);
        setStatus('ready');
        void refreshSidecarStatus();
      } catch (err) {
        setStatus('error');
        setErrorMsg(err instanceof Error ? err.message : String(err));
      }
      return () => {
        cancelled = true;
        routeListenersRef.current.clear();
        try {
          cleanup?.();
        } catch {
          // ignore cleanup error
        }
        el.innerHTML = '';
      };
    }

    const cacheBustUrl = retrySeq > 0 ? `${moduleUrl}${moduleUrl.includes('?') ? '&' : '?'}r=${retrySeq}` : moduleUrl;

    void dynamicImport(cacheBustUrl)
      .then(async (mod) => {
        if (cancelled) return;
        registerPluginMeshLoaders(mod);
        registerPluginDataHooks(mod);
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
  }, [projectId, plugin?.id, plugin?.uiModule, plugin?.preset, retrySeq]);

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
            {!plugin.uiModule && plugin.apiProxy && (
              <a
                class="as-btn as-btn-sm"
                href={`${apiBase(projectId)}/ext/${encodeURIComponent(plugin.id)}/`}
                target="_blank"
                rel="noreferrer"
                title="Open proxied sidecar UI in a new browser tab"
              >
                ↗ Open Tab
              </a>
            )}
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
      {plugin && !plugin.uiModule && !plugin.preset && plugin.apiProxy ? (
        <iframe
          key={`${projectId}:${plugin.id}:${retrySeq}`}
          class="as-plugin-iframe"
          src={`${apiBase(projectId)}/ext/${encodeURIComponent(plugin.id)}${
            pluginRoute ? (pluginRoute.startsWith('/') ? pluginRoute : `/${pluginRoute}`) : '/'
          }`}
          title={plugin.label || plugin.id}
        />
      ) : (
        <div
          ref={hostRef}
          style={`flex:1;min-height:0;display:${status === 'ready' ? 'flex' : 'none'};flex-direction:column`}
        />
      )}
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
  onOpenDataRecord,
  onToast,
}: {
  projectId: string;
  plugin: PluginSummary;
  asset: StudioPluginAssetInfo;
  onPluginNavigate: (pluginId: string, path: string) => void;
  onOpenAsset: (assetId: string) => void;
  onOpenConcept?: (subject: string) => void;
  onOpenPipeline?: (dir: string) => void;
  onOpenDataRecord?: (collectionId: string, recordId?: string) => void;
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
      openDataRecord: (collectionId: string, recordId?: string) => onOpenDataRecord?.(collectionId, recordId),
      registerMeshLoader: (ext: string, loader: CustomMeshLoader) => registerMeshLoader(ext, loader),
      registerPropertyDrawer: (name: string, drawer: PropertyDrawer) => registerPropertyDrawer(name, drawer),
      registerCollectionEditor: (colId: string, hooks: CollectionEditorHooks) => registerCollectionEditor(colId, hooks),
      config: plugin.config,
      mountMotionWorkspace: (target: HTMLElement, wsConfig?: MotionWorkspaceConfig) =>
        mountMotionWorkspace(
          target,
          { projectId, pluginId: plugin.id, apiBase: apiBase(projectId), toast: onToast },
          { ...((plugin.config as MotionWorkspaceConfig | undefined) ?? {}), ...(wsConfig ?? {}) },
        ),
      mountVoxelKitWorkspace: (target: HTMLElement) => mountVoxelKitWorkspace(target, ctx),
      toast: onToast,
      asset,
    };

    void dynamicImport(moduleUrl)
      .then(async (mod) => {
        if (cancelled) return;
        registerPluginMeshLoaders(mod);
        registerPluginDataHooks(mod);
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
