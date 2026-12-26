export type NavTab =
  | 'overview'
  | 'hub'
  | 'settings'
  | 'crew-board'
  | 'tasks'
  | 'docs'
  | 'councils'
  | 'catalog'
  | 'feed'
  | 'pipelines'
  | 'playtest'
  | 'concepts'
  | 'reviews'
  | 'provenance'
  | 'editor-parahuman'
  | 'editor-bodies'
  | 'editor-parabot'
  | 'editor-paracritter'
  | 'editor-mannequin'
  | 'editor-motion'
  | 'editor-prefab'
  | 'editor-attachment'
  | 'editor-fx'
  | 'editor-style'
  | 'editor-imggen'
  | 'editor-soundbank'
  | 'editor-vignette'
  | `plugin:${string}`
  | `data:${string}`;

const VALID_TABS = new Set<string>([
  'overview',
  'hub',
  'settings',
  'crew-board',
  'tasks',
  'docs',
  'councils',
  'catalog',
  'feed',
  'pipelines',
  'playtest',
  'concepts',
  'reviews',
  'provenance',
  'editor-parahuman',
  'editor-bodies',
  'editor-parabot',
  'editor-paracritter',
  'editor-mannequin',
  'editor-motion',
  'editor-prefab',
  'editor-attachment',
  'editor-fx',
  'editor-style',
  'editor-imggen',
  'editor-soundbank',
  'editor-vignette',
]);

export type ReviewFilter = 'all' | 'approved' | 'needs-fix' | 'unreviewed' | 'marked' | 'stale';
export type ImageGenSubTab = 'workflows' | 'runs' | 'training';

export interface RouteState {
  project: string;
  wt?: string;
  tab: NavTab;
  category: string;
  assetId: string;
  batchId: string;
  search: string;
  reviewFilter: ReviewFilter;
  pluginView?: string;
  dataRecord?: string;
  docPath?: string;
  councilId?: string;
  crewPath?: string;
  taskId?: number;
  editorItem?: string;
  conceptSubject?: string;
  pipelineDir?: string;
  igTab?: ImageGenSubTab;
  wf?: string;
  wfv?: number;
  tr?: string;
}

function readMergedSearchParams(): URLSearchParams {
  const merged = new URLSearchParams();
  const win = window as unknown as {
    __STUDIO_INITIAL_SEARCH__?: string;
    __ANTIGRAVITY_SIDECAR_SEARCH__?: string;
  };
  const sources = [
    typeof win.__STUDIO_INITIAL_SEARCH__ === 'string' ? win.__STUDIO_INITIAL_SEARCH__ : '',
    typeof win.__ANTIGRAVITY_SIDECAR_SEARCH__ === 'string' ? win.__ANTIGRAVITY_SIDECAR_SEARCH__ : '',
    window.location.search || '',
  ];
  for (const raw of sources) {
    if (!raw) continue;
    const p = new URLSearchParams(raw.startsWith('?') ? raw : `?${raw}`);
    for (const [k, v] of p.entries()) {
      if (k === 'token' || k === 'conversationId') continue;
      merged.set(k, v);
    }
  }
  return merged;
}

export function readRouteFromURL(fallbackProject = ''): RouteState {
  const params = readMergedSearchParams();
  const rawTab = params.get('tab') ?? (params.get('batch') ? 'feed' : 'overview');
  const tab: NavTab =
    VALID_TABS.has(rawTab) ||
    (rawTab.startsWith('plugin:') && rawTab.length > 'plugin:'.length) ||
    (rawTab.startsWith('data:') && rawTab.length > 'data:'.length)
      ? (rawTab as NavTab)
      : 'overview';
  const rawFilter = params.get('filter') ?? 'all';
  const validFilters: ReviewFilter[] = ['all', 'approved', 'needs-fix', 'unreviewed', 'marked', 'stale'];
  const reviewFilter: ReviewFilter = validFilters.includes(rawFilter as ReviewFilter)
    ? (rawFilter as ReviewFilter)
    : 'all';
  const rawIgTab = params.get('igTab') ?? '';
  const igTab: ImageGenSubTab | undefined =
    rawIgTab === 'workflows' || rawIgTab === 'runs' || rawIgTab === 'training' ? rawIgTab : undefined;
  const rawWfv = Number(params.get('wfv') ?? '');
  const rawTaskId = Number(params.get('task') ?? '');

  return {
    project: params.get('p') ?? fallbackProject,
    wt: params.get('wt') ?? '',
    tab,
    category: params.get('cat') ?? 'all',
    assetId: params.get('asset') ?? '',
    batchId: params.get('batch') ?? '',
    search: params.get('q') ?? '',
    reviewFilter,
    pluginView: params.get('view') ?? '',
    dataRecord: params.get('rec') ?? '',
    docPath: params.get('doc') ?? '',
    councilId: params.get('council') ?? '',
    crewPath: params.get('crew') ?? '',
    taskId: Number.isFinite(rawTaskId) && rawTaskId > 0 ? rawTaskId : undefined,
    editorItem: params.get('item') ?? '',
    conceptSubject: params.get('subject') ?? '',
    pipelineDir: params.get('dir') ?? '',
    igTab,
    wf: params.get('wf') ?? '',
    wfv: Number.isFinite(rawWfv) && rawWfv > 0 ? rawWfv : undefined,
    tr: params.get('tr') ?? '',
  };
}

export function buildRouteURL(state: RouteState): string {
  const params = new URLSearchParams();
  if (state.project) params.set('p', state.project);
  if (state.wt && state.wt !== 'main') params.set('wt', state.wt);
  if (state.tab && state.tab !== 'overview') params.set('tab', state.tab);
  if (state.category && state.category !== 'all') params.set('cat', state.category);
  if (state.assetId) params.set('asset', state.assetId);
  if (state.batchId) params.set('batch', state.batchId);
  if (state.search.trim()) params.set('q', state.search.trim());
  if (state.reviewFilter && state.reviewFilter !== 'all') params.set('filter', state.reviewFilter);
  if (state.tab.startsWith('plugin:') && state.pluginView) {
    params.set('view', state.pluginView);
  }
  if (state.tab.startsWith('data:') && state.dataRecord) {
    params.set('rec', state.dataRecord);
  }
  if (state.tab === 'docs' && state.docPath) {
    params.set('doc', state.docPath);
  }
  if (state.tab === 'councils' && state.councilId) {
    params.set('council', state.councilId);
  }
  if (state.tab === 'crew-board' && state.crewPath) {
    params.set('crew', state.crewPath);
  }
  if (state.tab === 'tasks' && state.taskId && state.taskId > 0) {
    params.set('task', String(state.taskId));
  }
  if (state.tab.startsWith('editor-') && state.editorItem) {
    params.set('item', state.editorItem);
  }
  if (state.tab === 'concepts' && state.conceptSubject) {
    params.set('subject', state.conceptSubject);
  }
  if (state.tab === 'pipelines' && state.pipelineDir) {
    params.set('dir', state.pipelineDir);
  }
  if (state.tab === 'editor-imggen') {
    if (state.igTab && state.igTab !== 'workflows') params.set('igTab', state.igTab);
    if (state.wf) params.set('wf', state.wf);
    if (state.wfv && state.wfv > 0) params.set('wfv', String(state.wfv));
    if (state.tr) params.set('tr', state.tr);
  }
  // Preserve Antigravity sidecar host query params if present.
  try {
    const cur = new URLSearchParams(window.location.search);
    for (const hostKey of ['token', 'conversationId']) {
      const val = cur.get(hostKey);
      if (val && !params.has(hostKey)) params.set(hostKey, val);
    }
  } catch {
    // Ignore restricted location access.
  }
  const qs = params.toString();
  return qs ? `${window.location.pathname}?${qs}` : window.location.pathname;
}

export function pushRoute(state: RouteState, replace = false): void {
  // Never mutate history inside sandboxed blob:/about:/data: frames (throws SecurityError).
  const proto = window.location.protocol;
  if (proto === 'blob:' || proto === 'about:' || proto === 'data:') return;
  const url = buildRouteURL(state);
  const current = window.location.pathname + window.location.search;
  if (url === current) return;
  try {
    if (replace) {
      window.history.replaceState(state, '', url);
    } else {
      window.history.pushState(state, '', url);
    }
  } catch {
    // Best-effort history sync; ignore SecurityError in embedded frames.
  }
}
