export type NavTab =
  | 'overview'
  | 'catalog'
  | 'feed'
  | 'pipelines'
  | 'concepts'
  | 'reviews'
  | 'provenance'
  | 'editor-parahuman'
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
  'catalog',
  'feed',
  'pipelines',
  'concepts',
  'reviews',
  'provenance',
  'editor-parahuman',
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
  conceptSubject?: string;
  pipelineDir?: string;
  igTab?: ImageGenSubTab;
  wf?: string;
  wfv?: number;
  tr?: string;
}

export function readRouteFromURL(fallbackProject = ''): RouteState {
  const params = new URLSearchParams(window.location.search);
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
  const qs = params.toString();
  return qs ? `${window.location.pathname}?${qs}` : window.location.pathname;
}

export function pushRoute(state: RouteState, replace = false): void {
  const url = buildRouteURL(state);
  const current = window.location.pathname + window.location.search;
  if (url === current) return;
  if (replace) {
    window.history.replaceState(state, '', url);
  } else {
    window.history.pushState(state, '', url);
  }
}
