import type { StudioPluginContext } from './studio.js';

export interface RouteHostHandle {
  pluginId: string;
  siblings: readonly string[];
  dispose: () => void;
}

type ViewListener = (view: string) => void;

const PAGE_MOUNT_MARK = '__asPluginKitMounted';

let currentCtx: StudioPluginContext | null = null;
let siblingIds: readonly string[] = [];
let currentView = '';
let initialLandingView: string | null = null;
const listeners = new Set<ViewListener>();

function normalizeView(v: string): string {
  const trimmed = (v ?? '').trim();
  if (!trimmed || trimmed === '/') return '';
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
}

function notify(): void {
  for (const cb of listeners) {
    try {
      cb(currentView);
    } catch {
      // ignore listener errors
    }
  }
}

/**
 * Attaches the Studio plugin context to the shared router, preserving both `p` and `wt`
 * query parameters in generated links and handling Back/Forward route updates cleanly.
 */
export function attachRouteHost(ctx: StudioPluginContext, siblings: readonly string[] = []): RouteHostHandle {
  currentCtx = ctx;
  siblingIds = siblings;
  currentView = normalizeView(ctx.route);

  // Distinguish initial page load (deep-link) from in-session tab switching
  if (typeof window !== 'undefined') {
    const win = window as unknown as Record<string, unknown>;
    if (!win[PAGE_MOUNT_MARK]) {
      win[PAGE_MOUNT_MARK] = true;
      initialLandingView = currentView;
    } else {
      initialLandingView = null;
    }
  }

  const unsub = ctx.onRouteChange((next) => {
    const norm = normalizeView(next);
    if (norm !== currentView) {
      currentView = norm;
      notify();
    }
  });

  return {
    pluginId: ctx.pluginId,
    siblings,
    dispose: () => {
      unsub();
      if (currentCtx === ctx) {
        currentCtx = null;
      }
    },
  };
}

/** Returns true only if the browser initially opened directly on `viewPath` (deep-link). */
export function openedOn(viewPath: string): boolean {
  return initialLandingView !== null && normalizeView(viewPath) === initialLandingView;
}

export function getCurrentView(): string {
  return currentView;
}

export function subscribeView(cb: ViewListener): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

export function showView(next: string, fromHost = false, replace = false): void {
  const norm = normalizeView(next);
  currentView = norm;
  if (!fromHost && currentCtx) {
    currentCtx.navigate(norm, { replace });
  }
  notify();
}

/** Updates `&view=` via replaceState without triggering subscribers (ideal for camera/selection settle). */
export function syncView(next: string): void {
  const norm = normalizeView(next);
  if (norm === currentView) return;
  currentView = norm;
  currentCtx?.navigate(norm, { replace: true });
}

export function openSibling(pluginId: string, path = '', replace = false): void {
  const norm = normalizeView(path);
  if (currentCtx && pluginId === currentCtx.pluginId) {
    showView(norm, false, replace);
    return;
  }
  currentCtx?.openPlugin(pluginId, norm, { replace });
}

/**
 * Builds a shareable Studio URL targeting `pluginId` + `path`, preserving both `p` (project)
 * and `wt` (worktree) query parameters from the current location.
 */
export function link(pluginId: string, path = '', baseSearch?: string): string {
  const srcSearch = baseSearch ?? (typeof window !== 'undefined' ? window.location.search : '');
  const cur = new URLSearchParams(srcSearch);
  const out = new URLSearchParams();
  const p = cur.get('p');
  const wt = cur.get('wt');
  if (p) out.set('p', p);
  if (wt && wt !== 'main') out.set('wt', wt);
  out.set('tab', `plugin:${pluginId}`);
  const norm = normalizeView(path);
  if (norm) out.set('view', norm);
  return `?${out.toString()}`;
}

export function targetOfHref(href: string): { pluginId: string; view: string } | null {
  try {
    const u = new URL(href, typeof window !== 'undefined' ? window.location.href : 'http://localhost/');
    const tab = u.searchParams.get('tab') ?? '';
    if (!tab.startsWith('plugin:')) return null;
    const pluginId = tab.slice('plugin:'.length);
    if (!pluginId) return null;
    return { pluginId, view: normalizeView(u.searchParams.get('view') ?? '') };
  } catch {
    return null;
  }
}

export function go(href: string, replace = false): boolean {
  const target = targetOfHref(href);
  if (!target) return false;
  if (currentCtx && (target.pluginId === currentCtx.pluginId || siblingIds.includes(target.pluginId))) {
    openSibling(target.pluginId, target.view, replace);
    return true;
  }
  return false;
}

/** Delegated click handler that intercepts internal plugin links while respecting Cmd/Ctrl/middle clicks. */
export function followPluginLink(event: MouseEvent): boolean {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
    return false;
  }
  const el = event.target as HTMLElement | null;
  const anchor = el?.closest?.('a[href]') as HTMLAnchorElement | null;
  if (!anchor || anchor.target || anchor.hasAttribute('download')) return false;
  const href = anchor.getAttribute('href');
  if (!href) return false;
  if (go(href)) {
    event.preventDefault();
    return true;
  }
  return false;
}
