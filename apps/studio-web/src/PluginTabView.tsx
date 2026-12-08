import { useEffect, useRef, useState } from 'preact/hooks';
import { apiBase, type PluginSummary } from './api.js';

export interface StudioPluginContext {
  projectId: string;
  pluginId: string;
  label: string;
  apiBase: string;
  extBase: string;
  toast: (msg: string) => void;
}

type PluginMountFn = (
  container: HTMLElement,
  ctx: StudioPluginContext,
) => void | (() => void) | Promise<void | (() => void)>;

interface LoadedPluginModule {
  mount?: PluginMountFn;
  default?: PluginMountFn;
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

export function PluginTabView({
  projectId,
  plugin,
  onToast,
}: {
  projectId: string;
  plugin?: PluginSummary;
  onToast: (msg: string) => void;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [errorMsg, setErrorMsg] = useState<string>('');
  const [retrySeq, setRetrySeq] = useState<number>(0);

  const toastRef = useRef(onToast);
  toastRef.current = onToast;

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
      toast: (msg: string) => toastRef.current(msg),
    };

    const cacheBustUrl = retrySeq > 0 ? `${moduleUrl}${moduleUrl.includes('?') ? '&' : '?'}r=${retrySeq}` : moduleUrl;

    void dynamicImport(cacheBustUrl)
      .then(async (mod) => {
        if (cancelled) return;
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
      })
      .catch((err) => {
        if (cancelled) return;
        setStatus('error');
        setErrorMsg(err instanceof Error ? err.message : String(err));
      });

    return () => {
      cancelled = true;
      try {
        cleanup?.();
      } catch {
        // ignore plugin cleanup error
      }
      el.innerHTML = '';
    };
  }, [projectId, plugin?.id, plugin?.uiModule, retrySeq]);

  return (
    <div class="as-detail-shell">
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
            <div class="as-muted" style="font-size:12px">
              Make sure the project&apos;s plugin sidecar is running and serving{' '}
              <code>{plugin ? resolvePluginModuleUrl(projectId, plugin) : '(none)'}</code>.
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
