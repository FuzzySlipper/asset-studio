import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { arrayBufferToBase64, extractComfyMetadata } from '@asset-studio/core';
import { mountReviewAnnotator } from '@asset-studio/viewer-media';
import type { AsMeshViewerElement, ReviewPaintMode } from '@asset-studio/viewer-mesh';
import {
  apiBase,
  apiJson,
  mediaUrl,
  type AnnotationItem,
  type AssetFile,
  type AssetRecord,
  type CatalogPayload,
  type ConceptApproval,
  type ConceptCandidate,
  type DiskReviewFlag,
  type IconAuditResult,
  type ProjectsResponse,
  type ReviewItem,
} from './api.js';
import {
  pushRoute,
  readRouteFromURL,
  type NavTab,
  type ReviewFilter,
  type RouteState,
} from './history.js';
import { PipelinesView } from './PipelinesView.js';
import { FxStudioView } from './FxStudioView.js';
import { PrefabStudioView } from './PrefabStudioView.js';
import { AttachmentStudioView } from './AttachmentStudioView.js';
import { StyleStudioView } from './StyleStudioView.js';
import { SoundBankStudioView } from './SoundBankStudioView.js';
import { VignetteStudioView } from './VignetteStudioView.js';
import { PluginTabView } from './PluginTabView.js';
import { MotionStudioView } from './MotionStudioView.js';
import { FeedReviewView } from './FeedReviewView.js';

const PORTRAIT_STATES = ['base', 'hurt', 'critical', 'dead', 'guarding', 'poisoned'] as const;
type PortraitState = (typeof PORTRAIT_STATES)[number];

function parsePortraitName(name: string): { stem: string; state: PortraitState } {
  const clean = name.replace(/\.[^.]+$/, '');
  const m = clean.match(/^(.+)_(hurt|critical|dead|guarding|poisoned)$/i);
  if (m) {
    return { stem: m[1], state: m[2].toLowerCase() as PortraitState };
  }
  return { stem: clean, state: 'base' };
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function kindGlyph(kind: string): string {
  switch (kind) {
    case 'vdtm': return '🎭';
    case 'splat': return '✦';
    case 'mesh': return '🧊';
    case 'audio': return '🔊';
    case 'video': return '🎬';
    case 'font': return 'Aa';
    case 'definition': return '⚙';
    case 'image': return '🖼';
    default: return '📦';
  }
}

function recordThumbUrl(projectId: string, rec: AssetRecord): string {
  const f = rec.thumbnailFile ?? (rec.primaryFile?.kind === 'image' ? rec.primaryFile : undefined);
  return f ? mediaUrl(projectId, f) : '';
}

function reviewCardClass(rev?: ReviewItem): string {
  if (!rev) return '';
  const cls: string[] = [];
  if (rev.stale) cls.push('pin-stale');
  else if (rev.rating === 'good' || rev.status === 'approved') cls.push('pin-approved');
  else if (rev.rating === 'bad' || rev.status === 'needs-fix') cls.push('pin-needs-fix');
  if (rev.marked) cls.push('pin-marked');
  return cls.join(' ');
}

export function App() {
  const [projectsMeta, setProjectsMeta] = useState<ProjectsResponse | null>(null);
  const [route, setRoute] = useState<RouteState>(() => readRouteFromURL());
  const [compactGrid, setCompactGrid] = useState<boolean>(false);
  const [pixelated, setPixelated] = useState<boolean>(false);

  const [data, setData] = useState<CatalogPayload | null>(null);
  const [annotations, setAnnotations] = useState<AnnotationItem[]>([]);
  const [diskFlags, setDiskFlags] = useState<DiskReviewFlag[]>([]);
  const [iconAudits, setIconAudits] = useState<Record<string, IconAuditResult>>({});
  const [auditingIcons, setAuditingIcons] = useState<boolean>(false);
  const [concepts, setConcepts] = useState<{ candidates: ConceptCandidate[]; approvals: ConceptApproval[] }>({
    candidates: [],
    approvals: [],
  });
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<string>('');
  const [loading, setLoading] = useState<boolean>(false);

  const showToast = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast((cur) => (cur === msg ? '' : cur)), 2600);
  };

  // Navigate helper that keeps browser Back/Forward history in sync
  const navigate = (patch: Partial<RouteState>, opts?: { replace?: boolean }) => {
    setRoute((prev) => {
      const next: RouteState = { ...prev, ...patch };
      pushRoute(next, opts?.replace ?? false);
      return next;
    });
  };

  // Listen to browser Back / Forward buttons
  useEffect(() => {
    const onPopState = () => {
      setRoute(readRouteFromURL(projectsMeta?.defaultProject ?? ''));
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [projectsMeta?.defaultProject]);

  // Initial projects load + normalize URL with default project if omitted
  useEffect(() => {
    void apiJson<ProjectsResponse>('/api/v1/projects')
      .then((res) => {
        setProjectsMeta(res);
        setRoute((prev) => {
          const valid = res.projects.some((p) => p.id === prev.project);
          const pid = valid ? prev.project : res.defaultProject;
          const next = { ...prev, project: pid };
          pushRoute(next, true);
          return next;
        });
      })
      .catch((e) => setError(String(e)));
  }, []);

  const reloadProject = async (pid: string) => {
    if (!pid) return;
    setLoading(true);
    setError(null);
    try {
      const [cat, anns, conc, flagsRes] = await Promise.all([
        apiJson<CatalogPayload>(`${apiBase(pid)}/catalog`),
        apiJson<{ annotations: AnnotationItem[] }>(`${apiBase(pid)}/annotations`),
        apiJson<{ candidates: ConceptCandidate[]; approvals: ConceptApproval[] }>(`${apiBase(pid)}/concepts`),
        apiJson<{ flags: DiskReviewFlag[] }>(`${apiBase(pid)}/review-flags`).catch(() => ({ flags: [] })),
      ]);
      setData(cat);
      setAnnotations(anns.annotations ?? []);
      setDiskFlags(flagsRes.flags ?? []);
      setConcepts(conc);
      setIconAudits({});
      if (cat.styleDoc?.sampling === 'nearest') {
        setPixelated(true);
      } else if (cat.styleDoc?.sampling === 'linear') {
        setPixelated(false);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  };

  const loadIconAudits = async (pid: string) => {
    if (!pid) return;
    setAuditingIcons(true);
    try {
      const res = await apiJson<{ results: IconAuditResult[] }>(`${apiBase(pid)}/icons/audit`);
      const map: Record<string, IconAuditResult> = {};
      for (const r of res.results ?? []) map[r.path] = r;
      setIconAudits(map);
    } catch (e) {
      showToast(`Icon audit failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setAuditingIcons(false);
    }
  };

  useEffect(() => {
    if (!route.project) return;
    void reloadProject(route.project);
  }, [route.project]);

  const records = data?.catalog.records ?? [];
  const reviews = data?.reviews ?? {};

  // Precompute first thumbnails per category for sidebar icons and Overview mosaics
  const categoryThumbs = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const r of records) {
      const url = recordThumbUrl(route.project, r);
      if (!url) continue;
      const arr = map.get(r.category) ?? [];
      if (arr.length < 4) {
        arr.push(url);
        map.set(r.category, arr);
      }
    }
    return map;
  }, [records, route.project]);

  const filteredRecords = useMemo(() => {
    const q = route.search.trim().toLowerCase();
    return records.filter((r) => {
      if (route.category !== 'all' && r.category !== route.category) return false;
      const rev = reviews[r.id];
      switch (route.reviewFilter) {
        case 'approved':
          if (rev?.rating !== 'good' && rev?.status !== 'approved') return false;
          break;
        case 'needs-fix':
          if (rev?.rating !== 'bad' && rev?.status !== 'needs-fix') return false;
          break;
        case 'unreviewed':
          if (rev?.rating) return false;
          break;
        case 'marked':
          if (!rev?.marked) return false;
          break;
        case 'stale':
          if (!rev?.stale) return false;
          break;
      }
      if (q && !r.id.toLowerCase().includes(q) && !r.name.toLowerCase().includes(q) && !r.kind.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [records, reviews, route.category, route.reviewFilter, route.search]);

  const selectedAsset = useMemo(
    () => (route.assetId ? records.find((r) => r.id === route.assetId) ?? null : null),
    [records, route.assetId],
  );

  useEffect(() => {
    if (!route.project) return;
    const isIcons = route.category === 'icons' || selectedAsset?.category === 'icons';
    if (isIcons && Object.keys(iconAudits).length === 0 && !auditingIcons) {
      void loadIconAudits(route.project);
    }
  }, [route.project, route.category, selectedAsset?.category]);

  const portraitGroups = useMemo(() => {
    const map = new Map<string, Partial<Record<PortraitState, AssetRecord>>>();
    for (const r of records) {
      if (r.category !== 'portraits') continue;
      const { stem, state } = parsePortraitName(r.name);
      const entry = map.get(stem) ?? {};
      entry[state] = r;
      map.set(stem, entry);
    }
    return Array.from(map.entries()).sort((a, b) => a[0].localeCompare(b[0]));
  }, [records]);

  const generatePortraitStates = async (baseRecord: AssetRecord) => {
    if (!baseRecord.primaryFile) return;
    try {
      const res = await apiJson<{ written?: string[] }>(`${apiBase(route.project)}/portraits/states`, {
        method: 'POST',
        body: JSON.stringify({ path: baseRecord.primaryFile.path }),
      });
      showToast(`Generated ${res.written?.length ?? 0} portrait state variants`);
      await reloadProject(route.project);
    } catch (e) {
      showToast(`Portrait state generation failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const siblingRecords = useMemo(() => {
    if (!selectedAsset) return [];
    const list = filteredRecords.some((r) => r.id === selectedAsset.id)
      ? filteredRecords
      : records.filter((r) => r.category === selectedAsset.category);
    return list;
  }, [selectedAsset, filteredRecords, records]);

  // Keyboard navigation in detail view: Esc -> back to gallery, Left/Right -> prev/next asset, 1/2/3 -> Good/Maybe/Bad
  useEffect(() => {
    if (!selectedAsset) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const el = e.target as HTMLElement | null;
      const tag = el?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el?.isContentEditable) return;
      if (e.key === 'Escape') {
        navigate({ assetId: '' });
      } else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        const idx = siblingRecords.findIndex((r) => r.id === selectedAsset.id);
        if (idx < 0) return;
        const nextIdx = e.key === 'ArrowRight' ? idx + 1 : idx - 1;
        if (nextIdx >= 0 && nextIdx < siblingRecords.length) {
          e.preventDefault();
          navigate({ assetId: siblingRecords[nextIdx].id });
        }
      } else if (e.key === '1' || e.key === '2' || e.key === '3') {
        e.preventDefault();
        const targetRating = e.key === '1' ? 'good' : e.key === '2' ? 'maybe' : 'bad';
        const targetStatus = targetRating === 'good' ? 'approved' : targetRating === 'bad' ? 'needs-fix' : 'in-review';
        void updateReview(selectedAsset, { rating: targetRating, status: targetStatus });
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selectedAsset, siblingRecords, reviews]);

  const updateReview = async (rec: AssetRecord, patch: Partial<ReviewItem>) => {
    const existing = reviews[rec.id];
    try {
      const saved = await apiJson<ReviewItem>(`${apiBase(route.project)}/reviews`, {
        method: 'PUT',
        body: JSON.stringify({
          scope: rec.category,
          assetId: rec.id,
          status: patch.status ?? existing?.status ?? 'in-review',
          rating: patch.rating !== undefined ? patch.rating : existing?.rating,
          marked: patch.marked !== undefined ? patch.marked : existing?.marked,
          note: patch.note !== undefined ? patch.note : existing?.note,
          contentHash: rec.contentHash,
          expectedHash: rec.contentHash,
        }),
      });
      setData((prev) => (prev ? { ...prev, reviews: { ...prev.reviews, [rec.id]: saved } } : prev));
      showToast(`Saved review for ${rec.name}`);
    } catch (e) {
      showToast(`Error: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const activeProjectSummary = projectsMeta?.projects.find((p) => p.id === route.project);
  const openAnnCount = annotations.filter((a) => a.status === 'open').length;
  const openFlagCount = diskFlags.filter((f) => f.status !== 'resolved').length;
  const totalOpenQueue = openAnnCount + openFlagCount;
  const approvedCount = Object.values(reviews).filter((r) => r.rating === 'good' || r.status === 'approved').length;
  const needsFixCount = Object.values(reviews).filter((r) => r.rating === 'bad' || r.status === 'needs-fix').length;
  const staleCount = Object.values(reviews).filter((r) => r.stale).length;
  const samplingClass = pixelated ? 'sampling-nearest' : 'sampling-linear';

  const tabPlugins = (activeProjectSummary?.plugins ?? []).filter(
    (p) => Boolean(p.uiModule) && (!p.slots || p.slots.some((s) => s === 'tab' || s === 'playtest' || s === 'page')),
  );
  const topTabs: Array<{ id: NavTab; label: string; badge?: number; badgeTone?: string }> = [
    { id: 'overview', label: 'Overview' },
    { id: 'catalog', label: 'Assets', badge: records.length },
    { id: 'feed', label: '📡 Feed' },
    { id: 'pipelines', label: 'Pipelines' },
    ...tabPlugins.map((p) => ({
      id: `plugin:${p.id}` as NavTab,
      label: `${p.icon ? `${p.icon} ` : '🧩 '}${p.tabLabel || p.label}`,
    })),
    { id: 'concepts', label: 'Concepts', badge: concepts.candidates.length },
    { id: 'reviews', label: 'Review Queue', badge: totalOpenQueue, badgeTone: totalOpenQueue > 0 ? 'as-badge-warn' : 'as-badge-ok' },
    { id: 'provenance', label: 'Provenance' },
  ];
  const liveStagePlugin = activeProjectSummary?.plugins?.find(
    (p) => p.slots?.includes('live-stage') || p.slots?.includes('fx-preview') || p.id === 'rusty-tales',
  );
  const liveStagePluginId = liveStagePlugin?.id ?? '';

  return (
    <div class="as-app">
      <header class="as-topbar">
        <div class="as-brand-group">
          <div class="as-nav-arrows">
            <button type="button" class="as-icon-btn" title="Back (Browser History)" onClick={() => window.history.back()}>
              ‹
            </button>
            <button type="button" class="as-icon-btn" title="Forward (Browser History)" onClick={() => window.history.forward()}>
              ›
            </button>
          </div>
          <button
            type="button"
            class="as-brand-mark"
            title="Asset Studio Home"
            onClick={() => navigate({ tab: 'overview', category: 'all', assetId: '' })}
          >
            AS
          </button>
          <div class="as-brand-meta">
            <div class="as-brand-title-row">
              <h1 class="as-brand-title">{activeProjectSummary?.title || 'Asset Studio'}</h1>
              {projectsMeta?.hubMode && <span class="as-pill as-pill-gold">Hub</span>}
            </div>
            <div class="as-brand-sub">{activeProjectSummary?.rootDir || 'Loading…'}</div>
          </div>
        </div>

        <nav class="as-tabs" role="tablist">
          {topTabs.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              class={`as-tab ${!selectedAsset && route.tab === t.id ? 'active' : ''}`}
              onClick={() => navigate({ tab: t.id, assetId: '' })}
            >
              <span>{t.label}</span>
              {t.badge !== undefined && <span class={`as-badge ${t.badgeTone ?? ''}`}>{t.badge}</span>}
            </button>
          ))}
        </nav>

        <div class="as-topbar-actions">
          <input
            class="as-search"
            type="search"
            placeholder="Search assets…"
            value={route.search}
            onInput={(e) => {
              const q = (e.target as HTMLInputElement).value;
              navigate({ search: q, tab: q ? 'catalog' : route.tab, assetId: '' }, { replace: true });
            }}
          />
          {projectsMeta && projectsMeta.projects.length > 1 && (
            <select
              class="as-select"
              value={route.project}
              onChange={(e) =>
                navigate({
                  project: (e.target as HTMLSelectElement).value,
                  tab: 'overview',
                  category: 'all',
                  assetId: '',
                  search: '',
                })
              }
              aria-label="Project Switcher"
            >
              {projectsMeta.projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.title}
                </option>
              ))}
            </select>
          )}
          <button type="button" class="as-btn as-btn-primary" onClick={() => void reloadProject(route.project)}>
            {loading ? '…' : '↻ Reload'}
          </button>
        </div>
      </header>

      <div class="as-body">
        <aside class="as-sidebar">
          <div class="as-nav-section">Asset Categories</div>
          <button
            type="button"
            class={`as-nav-item ${route.tab === 'catalog' && route.category === 'all' && !selectedAsset ? 'active' : ''}`}
            onClick={() => navigate({ tab: 'catalog', category: 'all', assetId: '' })}
          >
            <span class="as-nav-left">
              <span class="as-nav-thumb">🗂</span>
              <span class="as-nav-label">All Assets</span>
            </span>
            <span class="as-badge">{records.length}</span>
          </button>

          {(data?.catalog.categories ?? []).map((cat) => {
            const thumb = categoryThumbs.get(cat.id)?.[0];
            return (
              <button
                key={cat.id}
                type="button"
                class={`as-nav-item ${route.tab === 'catalog' && route.category === cat.id && !selectedAsset ? 'active' : ''}`}
                onClick={() => navigate({ tab: 'catalog', category: cat.id, assetId: '' })}
              >
                <span class="as-nav-left">
                  <span class="as-nav-thumb">
                    {thumb ? <img src={thumb} alt="" class={samplingClass} loading="lazy" /> : '📦'}
                  </span>
                  <span class="as-nav-label">{cat.label}</span>
                </span>
                <span class="as-badge">{cat.count}</span>
              </button>
            );
          })}

          <div class="as-nav-section">Universal Editors</div>
          {(
            [
              ['editor-style', '🎨', 'Style & Drift'],
              ['editor-parahuman', '🧍', 'Parahuman (MPFB2)'],
              ['editor-mannequin', '🦴', '3D Mannequin'],
              ['editor-motion', '🏃', 'Motion & Rigging'],
              ['editor-prefab', '🏛', 'Prefab Studio'],
              ['editor-attachment', '⚔', 'Socket Attachments'],
              ['editor-fx', '✨', 'FX Studio'],
              ['editor-soundbank', '🎵', 'Sound Banks'],
              ['editor-vignette', '🎞', 'Vignettes'],
            ] as const
          ).map(([id, icon, label]) => (
            <button
              key={id}
              type="button"
              class={`as-nav-item ${!selectedAsset && route.tab === id ? 'active' : ''}`}
              onClick={() => navigate({ tab: id, assetId: '' })}
            >
              <span class="as-nav-left">
                <span class="as-nav-thumb">{icon}</span>
                <span class="as-nav-label">{label}</span>
              </span>
            </button>
          ))}

          {tabPlugins.length > 0 && (
            <>
              <div class="as-nav-section">Project Plugins</div>
              {tabPlugins.map((p) => {
                const tabId = `plugin:${p.id}` as NavTab;
                return (
                  <button
                    key={p.id}
                    type="button"
                    class={`as-nav-item ${!selectedAsset && route.tab === tabId ? 'active' : ''}`}
                    onClick={() => navigate({ tab: tabId, assetId: '' })}
                  >
                    <span class="as-nav-left">
                      <span class="as-nav-thumb">{p.icon || '🧩'}</span>
                      <span class="as-nav-label">{p.tabLabel || p.label}</span>
                    </span>
                  </button>
                );
              })}
            </>
          )}
        </aside>

        <main class="as-main">
          {error && <div class="as-error">{error}</div>}

          {selectedAsset ? (
            <AssetDetailView
              projectId={route.project}
              projectTitle={activeProjectSummary?.title || route.project}
              record={selectedAsset}
              allRecords={records}
              siblings={siblingRecords}
              review={reviews[selectedAsset.id]}
              allReviews={reviews}
              annotations={annotations.filter((a) => a.assetId === selectedAsset.id)}
              iconAudit={selectedAsset.primaryFile ? iconAudits[selectedAsset.primaryFile.path] : undefined}
              samplingClass={samplingClass}
              pixelated={pixelated}
              onBack={() => navigate({ tab: 'catalog', assetId: '' })}
              onSelectCategory={(cat) => navigate({ tab: 'catalog', category: cat, assetId: '' })}
              onSelectAsset={(id) => navigate({ assetId: id })}
              onUpdateReview={(patch) => void updateReview(selectedAsset, patch)}
              onGeneratePortraitStates={(base) => void generatePortraitStates(base)}
              onAnnotated={() => void reloadProject(route.project)}
              onToast={showToast}
            />
          ) : route.tab === 'overview' ? (
            <section class="as-page">
              <div class="as-row-head">
                <div>
                  <h2 style="margin:0">{data?.catalog.title || 'Project Overview'}</h2>
                  {data?.styleDoc?.description && <div class="as-muted">{data.styleDoc.description}</div>}
                </div>
                <button
                  type="button"
                  class="as-btn as-btn-primary"
                  onClick={() => navigate({ tab: 'catalog', category: 'all', assetId: '' })}
                >
                  Browse All {records.length} Assets →
                </button>
              </div>

              <div class="as-stats-grid">
                <div class="as-stat-card">
                  <div class="as-stat-val">{records.length}</div>
                  <div class="as-stat-lbl">Cataloged Assets</div>
                </div>
                <div class="as-stat-card">
                  <div class="as-stat-val" style="color:var(--teal)">{approvedCount}</div>
                  <div class="as-stat-lbl">Approved</div>
                </div>
                <div class="as-stat-card">
                  <div class="as-stat-val" style="color:var(--red)">{needsFixCount}</div>
                  <div class="as-stat-lbl">Needs Fix</div>
                </div>
                <div class="as-stat-card">
                  <div class="as-stat-val" style="color:var(--amber)">{staleCount}</div>
                  <div class="as-stat-lbl">Needs Re-Review</div>
                </div>
                <div class="as-stat-card">
                  <div class="as-stat-val" style="color:var(--gold)">{totalOpenQueue}</div>
                  <div class="as-stat-lbl">Open Review Flags</div>
                </div>
              </div>

              {data?.styleDoc && (
                <div class="as-style-card">
                  <div class="as-row-head">
                    <strong>Style Profile: {data.styleDoc.title || data.styleDoc.id}</strong>
                    <div class="as-toolbar-group">
                      {data.styleDoc.sampling && <span class="as-pill as-pill-muted">sampling: {data.styleDoc.sampling}</span>}
                      {data.styleDoc.lighting?.mood && <span class="as-pill as-pill-gold">{data.styleDoc.lighting.mood}</span>}
                      <button type="button" class="as-btn as-btn-sm" onClick={() => navigate({ tab: 'editor-style', assetId: '' })}>
                        Edit Style &amp; Audit Drift →
                      </button>
                    </div>
                  </div>
                  {data.styleDoc.palette?.colors && (
                    <div class="as-swatches">
                      {Object.entries(data.styleDoc.palette.colors).map(([name, hex]) => (
                        <span key={name} class="as-swatch">
                          <span class="as-swatch-dot" style={`background:${hex}`} />
                          <span>{name}</span>
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              )}

              <div>
                <h3 style="margin:0 0 10px">Categories</h3>
                <div class="as-cat-grid">
                  {(data?.catalog.categories ?? []).map((c) => {
                    const thumbs = categoryThumbs.get(c.id) ?? [];
                    return (
                      <div
                        key={c.id}
                        class="as-cat-card"
                        onClick={() => navigate({ tab: 'catalog', category: c.id, assetId: '' })}
                      >
                        <div class={`as-cat-mosaic ${thumbs.length <= 1 ? 'single' : ''}`}>
                          {thumbs.length > 0 ? (
                            thumbs.map((url, idx) => (
                              <div key={idx} class="as-cat-mosaic-cell">
                                <img src={url} alt="" class={samplingClass} loading="lazy" />
                              </div>
                            ))
                          ) : (
                            <div class="as-cat-mosaic-cell">
                              <span style="font-size:28px;opacity:0.5">📦</span>
                            </div>
                          )}
                        </div>
                        <div class="as-cat-card-body">
                          <div>
                            <strong>{c.label}</strong>
                            <div class="as-muted as-mono">{formatBytes(c.totalBytes)}</div>
                          </div>
                          <span class="as-pill as-pill-gold">{c.count}</span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            </section>
          ) : route.tab === 'catalog' ? (
            <>
              <div class="as-toolbar">
                <div class="as-toolbar-group">
                  <button
                    type="button"
                    class={`as-pill-btn ${route.category === 'all' ? 'active' : ''}`}
                    onClick={() => navigate({ category: 'all' })}
                  >
                    All ({records.length})
                  </button>
                  {(data?.catalog.categories ?? []).map((cat) => (
                    <button
                      key={cat.id}
                      type="button"
                      class={`as-pill-btn ${route.category === cat.id ? 'active' : ''}`}
                      onClick={() => navigate({ category: cat.id })}
                    >
                      {cat.label} ({cat.count})
                    </button>
                  ))}
                </div>
                <div class="as-toolbar-group">
                  <select
                    class="as-select"
                    value={route.reviewFilter}
                    onChange={(e) => navigate({ reviewFilter: (e.target as HTMLSelectElement).value as ReviewFilter })}
                    aria-label="Review status filter"
                  >
                    <option value="all">All Statuses</option>
                    <option value="unreviewed">Unreviewed</option>
                    <option value="approved">Approved</option>
                    <option value="needs-fix">Needs Fix</option>
                    <option value="marked">Marked ★</option>
                    <option value="stale">Stale (Re-review)</option>
                  </select>
                  <button
                    type="button"
                    class={`as-btn as-btn-sm ${pixelated ? 'active' : ''}`}
                    onClick={() => setPixelated((v) => !v)}
                    title="Toggle crisp pixel-art rendering"
                  >
                    {pixelated ? 'Pixel Crisp' : 'Smooth'}
                  </button>
                  <button
                    type="button"
                    class={`as-btn as-btn-sm ${compactGrid ? 'active' : ''}`}
                    onClick={() => setCompactGrid((v) => !v)}
                  >
                    {compactGrid ? 'Compact' : 'Comfort'}
                  </button>
                </div>
              </div>

              <section class="as-page">
                <div class="as-muted as-mono">
                  Showing {filteredRecords.length} of {records.length} assets
                  {route.search ? ` matching "${route.search}"` : ''}
                </div>

                {route.category === 'icons' && (
                  <div class="as-panel">
                    <div class="as-row-head">
                      <div>
                        <strong>24px–48px Icon Readability Audit</strong>{' '}
                        {Object.keys(iconAudits).length > 0 && (
                          <span class="as-pill as-pill-ok">
                            {Object.values(iconAudits).filter((r) => r.pass).length} / {Object.values(iconAudits).length} passing
                          </span>
                        )}
                      </div>
                      <button type="button" class="as-btn as-btn-sm" disabled={auditingIcons} onClick={() => void loadIconAudits(route.project)}>
                        {auditingIcons ? 'Auditing…' : '↻ Re-run Readability Audit'}
                      </button>
                    </div>
                    {Object.values(iconAudits).some((r) => !r.pass) && (
                      <div class="as-list">
                        {Object.values(iconAudits)
                          .filter((r) => !r.pass)
                          .map((r) => (
                            <div key={r.path} class="as-list-row" style="padding:5px 10px;font-size:11.5px">
                              <span class="as-mono">{r.path}</span>
                              <span class="as-pill as-pill-warn">{(r.warnings ?? []).join(' · ')}</span>
                            </div>
                          ))}
                      </div>
                    )}
                  </div>
                )}

                {route.category === 'portraits' && portraitGroups.length > 0 && (
                  <div class="as-portrait-strip-panel">
                    <div class="as-row-head">
                      <strong>Dynamic Portrait State Strips ({portraitGroups.length} characters)</strong>
                      <span class="as-muted">Click any state to inspect, or generate missing reactive states</span>
                    </div>
                    {portraitGroups.map(([stem, stateMap]) => {
                      const baseRec = stateMap.base;
                      const missingCount = PORTRAIT_STATES.filter((st) => !stateMap[st]).length;
                      return (
                        <div key={stem} class="as-panel" style="padding:10px">
                          <div class="as-row-head">
                            <strong>{stem}</strong>
                            {baseRec && missingCount > 0 && (
                              <button
                                type="button"
                                class="as-btn as-btn-sm as-btn-primary"
                                onClick={() => void generatePortraitStates(baseRec)}
                              >
                                + Generate {missingCount} Missing State{missingCount === 1 ? '' : 's'}
                              </button>
                            )}
                          </div>
                          <div class="as-portrait-strip">
                            {PORTRAIT_STATES.map((st) => {
                              const rec = stateMap[st];
                              const thumb = rec ? recordThumbUrl(route.project, rec) : '';
                              return (
                                <button
                                  key={st}
                                  type="button"
                                  class={`as-portrait-cell ${rec ? '' : 'missing'}`}
                                  disabled={!rec}
                                  onClick={() => rec && navigate({ tab: 'catalog', assetId: rec.id })}
                                >
                                  {thumb ? (
                                    <img src={thumb} alt={`${stem} ${st}`} class={samplingClass} loading="lazy" />
                                  ) : (
                                    <div class="as-portrait-placeholder">missing</div>
                                  )}
                                  <span class="as-mono" style="font-size:11px">{st}</span>
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}

                <div class={`as-gallery ${compactGrid ? 'compact' : ''}`}>
                  {filteredRecords.slice(0, 240).map((rec) => {
                    const rev = reviews[rec.id];
                    const thumb = recordThumbUrl(route.project, rec);
                    return (
                      <div
                        key={rec.id}
                        class={`as-asset-card ${reviewCardClass(rev)}`}
                        onClick={() => navigate({ tab: 'catalog', assetId: rec.id })}
                      >
                        <div class="as-card-stage">
                          <div class="as-stage-badges">
                            <span class="as-chip">{rec.kind}</span>
                            <div style="display:flex;gap:4px">
                              {rec.runtimeFiles.length > 1 && <span class="as-chip">{rec.runtimeFiles.length}f</span>}
                              {rev?.stale && <span class="as-chip as-chip-warn">stale</span>}
                              {!rev?.stale && rev?.rating === 'good' && <span class="as-chip as-chip-ok">good</span>}
                              {!rev?.stale && rev?.rating === 'bad' && <span class="as-chip as-chip-err">fix</span>}
                            </div>
                          </div>
                          {thumb ? (
                            <img src={thumb} alt={rec.name} class={samplingClass} loading="lazy" />
                          ) : (
                            <div class="as-stage-glyph">
                              {kindGlyph(rec.kind)}
                              <span>{rec.kind}</span>
                            </div>
                          )}
                        </div>

                        <div class="as-card-body">
                          <div class="as-card-title" title={rec.name}>
                            {rec.name}
                          </div>
                          <div class="as-card-meta">
                            {rec.category} · {formatBytes(rec.totalBytes)}
                          </div>
                          {rev?.note && <div class="as-card-note">“{rev.note}”</div>}
                        </div>

                        <div class="as-card-foot" onClick={(e) => e.stopPropagation()}>
                          <div class="as-qpin-group">
                            <button
                              type="button"
                              class={`as-qpin ${rev?.rating === 'good' ? 'on-good' : ''}`}
                              title="Approve (Good)"
                              onClick={() => void updateReview(rec, { rating: 'good', status: 'approved' })}
                            >
                              ✓
                            </button>
                            <button
                              type="button"
                              class={`as-qpin ${rev?.rating === 'maybe' ? 'on-maybe' : ''}`}
                              title="Maybe / Question"
                              onClick={() => void updateReview(rec, { rating: 'maybe', status: 'in-review' })}
                            >
                              ?
                            </button>
                            <button
                              type="button"
                              class={`as-qpin ${rev?.rating === 'bad' ? 'on-bad' : ''}`}
                              title="Needs Fix"
                              onClick={() => void updateReview(rec, { rating: 'bad', status: 'needs-fix' })}
                            >
                              !
                            </button>
                            <button
                              type="button"
                              class={`as-qpin ${rev?.marked ? 'on-mark' : ''}`}
                              title="Toggle Mark"
                              onClick={() => void updateReview(rec, { marked: !rev?.marked })}
                            >
                              ★
                            </button>
                          </div>
                          <span class="as-muted as-mono">{rec.contentHash.slice(0, 7)}</span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            </>
          ) : route.tab === 'feed' ? (
            <FeedReviewView
              projectId={route.project}
              selectedBatchId={route.batchId}
              onSelectBatch={(batchId) => navigate({ tab: 'feed', batchId, assetId: '' })}
              onToast={showToast}
            />
          ) : route.tab === 'pipelines' ? (
            <PipelinesView projectId={route.project} onToast={showToast} />
          ) : route.tab === 'concepts' ? (
            <ConceptsView
              projectId={route.project}
              candidates={concepts.candidates}
              approvals={concepts.approvals}
              onRefresh={() => void reloadProject(route.project)}
              onToast={showToast}
            />
          ) : route.tab === 'reviews' ? (
            <section class="as-page">
              <div class="as-row-head">
                <h2>Unified Review Queue &amp; Annotations</h2>
                <div class="as-toolbar-group">
                  {activeProjectSummary?.externalCms?.baseUrl && (
                    <a
                      class="as-btn as-btn-sm"
                      href={activeProjectSummary.externalCms.baseUrl}
                      target="_blank"
                      rel="noreferrer"
                    >
                      Open {activeProjectSummary.externalCms.label || 'External CMS'} (Authoritative) ↗
                    </a>
                  )}
                  <button type="button" class="as-btn as-btn-sm" onClick={() => navigate({ tab: 'feed', assetId: '' })}>
                    📡 Open Hub Media Feed
                  </button>
                  <a class="as-btn as-btn-primary" href={`${apiBase(route.project)}/reviews/ledger`} target="_blank" rel="noreferrer">
                    Export JSON Ledger
                  </a>
                </div>
              </div>
              <div class="as-panel">
                <h3>Human-to-Agent Disk Flags (`review-flags.json` · {openFlagCount} open / {diskFlags.length} total)</h3>
                <div class="as-list">
                  {diskFlags.length === 0 ? (
                    <div class="as-muted">No source/**/review-flags.json files found in this project.</div>
                  ) : (
                    diskFlags.map((fl) => (
                      <div key={fl.id} class="as-list-row">
                        <div>
                          <span class="as-pill as-pill-muted">{fl.kind}</span>{' '}
                          <strong>{fl.assetId}</strong>{' '}
                          {fl.tag && <span class="as-pill as-pill-gold">{fl.tag}</span>}{' '}
                          <span>{fl.note}</span>
                          <div class="as-muted as-mono" style="font-size:10.5px;margin-top:2px">
                            {fl.sourceFile} {fl.author ? `· ${fl.author}` : ''} {fl.createdAt ? `· ${fl.createdAt}` : ''}
                          </div>
                        </div>
                        {fl.status !== 'resolved' ? (
                          <button
                            type="button"
                            class="as-btn as-btn-sm"
                            onClick={async () => {
                              try {
                                await apiJson(`${apiBase(route.project)}/review-flags/resolve`, {
                                  method: 'POST',
                                  body: JSON.stringify({ sourceFile: fl.sourceFile, id: fl.id }),
                                });
                                showToast(`Resolved flag ${fl.id}`);
                                await reloadProject(route.project);
                              } catch (e) {
                                showToast(`Resolve failed: ${e instanceof Error ? e.message : String(e)}`);
                              }
                            }}
                          >
                            Resolve
                          </button>
                        ) : (
                          <span class="as-pill as-pill-ok">resolved</span>
                        )}
                      </div>
                    ))
                  )}
                </div>
              </div>
              <div class="as-panel">
                <h3>Open Studio Annotations ({openAnnCount})</h3>
                <div class="as-list">
                  {annotations.length === 0 ? (
                    <div class="as-muted">No annotations recorded yet.</div>
                  ) : (
                    annotations.map((ann) => (
                      <div key={ann.id} class="as-list-row">
                        <div>
                          <button
                            type="button"
                            class="as-crumb-btn"
                            onClick={() => navigate({ tab: 'catalog', assetId: ann.assetId })}
                          >
                            {ann.assetId}
                          </button>{' '}
                          <span class="as-pill as-pill-gold">{ann.tag}</span> · {ann.note}
                        </div>
                        {ann.status === 'open' ? (
                          <button
                            type="button"
                            class="as-btn as-btn-sm"
                            onClick={async () => {
                              await apiJson(`${apiBase(route.project)}/annotations/${encodeURIComponent(ann.id)}/resolve`, {
                                method: 'POST',
                              });
                              await reloadProject(route.project);
                            }}
                          >
                            Resolve
                          </button>
                        ) : (
                          <span class="as-pill as-pill-ok">resolved</span>
                        )}
                      </div>
                    ))
                  )}
                </div>
              </div>
            </section>
          ) : route.tab === 'provenance' ? (
            <section class="as-page">
              <h2>Provenance &amp; Coverage Audit</h2>
              <div class="as-stats-grid">
                <div class="as-stat-card">
                  <div class="as-stat-val">{data?.catalog.provenance.sourceFiles.length ?? 0}</div>
                  <div class="as-stat-lbl">Source Manifests</div>
                </div>
                <div class="as-stat-card">
                  <div class="as-stat-val">{data?.catalog.provenance.danglingPaths.length ?? 0}</div>
                  <div class="as-stat-lbl">Dangling Paths</div>
                </div>
                <div class="as-stat-card">
                  <div class="as-stat-val">{data?.catalog.unclaimedFiles?.length ?? 0}</div>
                  <div class="as-stat-lbl">Unclaimed Files</div>
                </div>
              </div>
              {(data?.catalog.provenance.danglingPaths ?? []).length > 0 && (
                <div class="as-panel">
                  <h3>Dangling Paths</h3>
                  <div class="as-list">
                    {data!.catalog.provenance.danglingPaths.map((p) => (
                      <div key={p} class="as-list-row">
                        <code>{p}</code>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </section>
          ) : route.tab === 'editor-style' ? (
            <StyleStudioView projectId={route.project} onToast={showToast} />
          ) : route.tab === 'editor-soundbank' ? (
            <SoundBankStudioView projectId={route.project} onToast={showToast} />
          ) : route.tab === 'editor-vignette' ? (
            <VignetteStudioView projectId={route.project} onToast={showToast} />
          ) : route.tab === 'editor-parahuman' ? (
            <div class="as-editor-fill">
              <as-parahuman-editor packs-url="/parahuman-data/packs"></as-parahuman-editor>
            </div>
          ) : route.tab === 'editor-mannequin' ? (
            <div class="as-editor-fill">
              <as-mannequin-editor></as-mannequin-editor>
            </div>
          ) : route.tab === 'editor-motion' ? (
            <MotionStudioView projectId={route.project} records={records} onToast={showToast} />
          ) : route.tab === 'editor-prefab' ? (
            <PrefabStudioView projectId={route.project} onToast={showToast} />
          ) : route.tab === 'editor-attachment' ? (
            <AttachmentStudioView projectId={route.project} records={records} onToast={showToast} />
          ) : route.tab.startsWith('plugin:') ? (
            <PluginTabView
              projectId={route.project}
              plugin={activeProjectSummary?.plugins?.find((p) => `plugin:${p.id}` === route.tab)}
              onToast={showToast}
            />
          ) : (
            <FxStudioView projectId={route.project} liveStagePluginId={liveStagePluginId} onToast={showToast} />
          )}
        </main>
      </div>

      {toast && <div class="as-toast">{toast}</div>}
    </div>
  );
}

function AssetDetailView({
  projectId,
  projectTitle,
  record,
  allRecords,
  siblings,
  review,
  allReviews,
  annotations,
  iconAudit,
  samplingClass,
  pixelated,
  onBack,
  onSelectCategory,
  onSelectAsset,
  onUpdateReview,
  onGeneratePortraitStates,
  onAnnotated,
  onToast,
}: {
  projectId: string;
  projectTitle: string;
  record: AssetRecord;
  allRecords: AssetRecord[];
  siblings: AssetRecord[];
  review?: ReviewItem;
  allReviews: Record<string, ReviewItem>;
  annotations: AnnotationItem[];
  iconAudit?: IconAuditResult;
  samplingClass: string;
  pixelated: boolean;
  onBack: () => void;
  onSelectCategory: (cat: string) => void;
  onSelectAsset: (id: string) => void;
  onUpdateReview: (patch: Partial<ReviewItem>) => void;
  onGeneratePortraitStates: (base: AssetRecord) => void;
  onAnnotated: () => void;
  onToast: (msg: string) => void;
}) {
  const stageRef = useRef<HTMLDivElement>(null);
  const meshElRef = useRef<AsMeshViewerElement | null>(null);
  const [note, setNote] = useState(review?.note ?? '');
  const [activeFile, setActiveFile] = useState<AssetFile | undefined>(record.primaryFile);
  const [pairedQuery, setPairedQuery] = useState('');
  const [pairedLimit, setPairedLimit] = useState(40);
  const [imageMode, setImageMode] = useState<'auto' | 'static'>('auto');
  const [spriteFrameSize, setSpriteFrameSize] = useState<number>(64);
  const [paintMode, setPaintMode] = useState<ReviewPaintMode>('off');
  const [brushRadius, setBrushRadius] = useState<number>(18);
  const [editOps, setEditOps] = useState<Array<{ id: string; type: string; enabled?: boolean; note?: string }>>([]);
  const [paintBusy, setPaintBusy] = useState(false);
  const [meshRev, setMeshRev] = useState(0);

  useEffect(() => {
    setNote(review?.note ?? '');
    setActiveFile(record.primaryFile);
    setPairedQuery('');
    setPairedLimit(40);
    setImageMode('auto');
    setPaintMode('off');
    setMeshRev(0);
  }, [record.id, review?.note]);

  const currentFile = activeFile ?? record.primaryFile;
  const currentUrl = currentFile ? mediaUrl(projectId, currentFile) : '';
  const currentKind = currentFile?.kind ?? record.kind;
  const meshDisplayUrl = currentUrl && meshRev > 0 ? `${currentUrl}${currentUrl.includes('?') ? '&' : '?'}v=${meshRev}` : currentUrl;

  useEffect(() => {
    meshElRef.current?.viewport?.setPaintMode(paintMode);
  }, [paintMode]);

  useEffect(() => {
    meshElRef.current?.viewport?.setBrushRadius(brushRadius);
  }, [brushRadius]);

  useEffect(() => {
    if (currentKind !== 'mesh') return;
    let alive = true;
    apiJson<{ hasMask?: boolean; maskDataUrl?: string; ops?: Array<{ id: string; type: string; enabled?: boolean; note?: string }> }>(
      `${apiBase(projectId)}/texture/review?asset=${encodeURIComponent(record.id)}`,
    )
      .then((res) => {
        if (!alive) return;
        setEditOps(Array.isArray(res.ops) ? res.ops : []);
        if (res.hasMask && res.maskDataUrl) {
          void meshElRef.current?.viewport?.loadPaintMask(res.maskDataUrl);
        }
      })
      .catch(() => {
        if (alive) setEditOps([]);
      });
    return () => {
      alive = false;
    };
  }, [projectId, record.id, currentKind, currentUrl]);

  const handleSaveReviewMask = async () => {
    const vp = meshElRef.current?.viewport;
    const maskDataUrl = vp?.exportPaintMaskPng();
    if (!maskDataUrl) {
      onToast('Paint a mark on the 3D model first');
      return;
    }
    setPaintBusy(true);
    try {
      await apiJson(`${apiBase(projectId)}/texture/review`, {
        method: 'POST',
        body: JSON.stringify({
          asset: record.id,
          glb: currentFile?.path ?? '',
          maskDataUrl,
          note,
          marks: vp?.getPaintMarks() ?? [],
        }),
      });
      onToast('Saved review_mask.png + camera marks');
    } catch (e) {
      onToast(`Save failed: ${String(e)}`);
    } finally {
      setPaintBusy(false);
    }
  };

  const handleApplyReviewSmooth = async () => {
    const vp = meshElRef.current?.viewport;
    if (!vp?.hasPaintChannel('smooth')) {
      onToast('Paint Smooth (Blue) strokes first — Red marks stay untouched');
      return;
    }
    const maskDataUrl = vp.exportPaintMaskPng();
    if (!maskDataUrl) {
      onToast('Brush Smooth (Blue) areas first');
      return;
    }
    setPaintBusy(true);
    try {
      const res = await apiJson<{ ok: boolean; edits?: { total?: number } }>(`${apiBase(projectId)}/texture/apply-smooth`, {
        method: 'POST',
        body: JSON.stringify({
          asset: record.id,
          glb: currentFile?.path ?? '',
          maskDataUrl,
          note: note || 'Orbit review smooth',
          marks: vp.getPaintMarks(),
          strength: 0.85,
          radius: 6.0,
        }),
      });
      // Consume ONLY Blue smooth strokes; preserve Red (Fix) and Green (Protect) marks on screen & disk
      vp.clearPaintChannel('smooth');
      const remainingMask = vp.exportPaintMaskPng();
      if (remainingMask) {
        await apiJson(`${apiBase(projectId)}/texture/review`, {
          method: 'POST',
          body: JSON.stringify({
            asset: record.id,
            glb: currentFile?.path ?? '',
            maskDataUrl: remainingMask,
            note,
            marks: vp.getPaintMarks(),
          }),
        }).catch(() => undefined);
      }
      setMeshRev((r) => r + 1);
      const rev = await apiJson<{ ops?: Array<{ id: string; type: string; enabled?: boolean; note?: string }> }>(
        `${apiBase(projectId)}/texture/review?asset=${encodeURIComponent(record.id)}`,
      ).catch(() => ({ ops: [] }));
      setEditOps(rev.ops ?? []);
      onToast(`Applied Blue smooth & kept Red/Green marks (${res.edits?.total ?? rev.ops?.length ?? 1} ops)`);
    } catch (e) {
      onToast(`Apply smooth failed: ${String(e)}`);
    } finally {
      setPaintBusy(false);
    }
  };

  const handlePopEditOp = async () => {
    setPaintBusy(true);
    try {
      await apiJson(`${apiBase(projectId)}/texture/edits`, {
        method: 'POST',
        body: JSON.stringify({ asset: record.id, glb: currentFile?.path ?? '', action: 'pop' }),
      });
      setMeshRev((r) => r + 1);
      const rev = await apiJson<{ ops?: Array<{ id: string; type: string; enabled?: boolean; note?: string }> }>(
        `${apiBase(projectId)}/texture/review?asset=${encodeURIComponent(record.id)}`,
      ).catch(() => ({ ops: [] }));
      setEditOps(rev.ops ?? []);
      onToast('Undid last texture edit op');
    } catch (e) {
      onToast(`Undo edit failed: ${String(e)}`);
    } finally {
      setPaintBusy(false);
    }
  };

  const isSprite = currentKind === 'image' && record.category === 'sprites';
  const isTileset = currentKind === 'image' && (record.category === 'walls' || record.category === 'tiles' || record.category === 'tilesets');
  const isIcon = currentKind === 'image' && record.category === 'icons';
  const isPortrait = record.category === 'portraits';

  const portraitStrip = useMemo(() => {
    if (!isPortrait) return null;
    const { stem } = parsePortraitName(record.name);
    const states: Partial<Record<PortraitState, AssetRecord>> = {};
    for (const r of allRecords) {
      if (r.category !== 'portraits') continue;
      const parsed = parsePortraitName(r.name);
      if (parsed.stem === stem) states[parsed.state] = r;
    }
    return { stem, states };
  }, [isPortrait, record.name, allRecords]);

  const idx = siblings.findIndex((r) => r.id === record.id);
  const prevAsset = idx > 0 ? siblings[idx - 1] : null;
  const nextAsset = idx >= 0 && idx + 1 < siblings.length ? siblings[idx + 1] : null;

  const sortedPairedFiles = useMemo(() => {
    const score = (f: AssetFile): number => {
      const base = (f.path.split('/').pop() ?? '').toLowerCase();
      if (f.path === record.primaryFile?.path) return 0;
      if (f.kind === 'vdtm' || f.kind === 'splat') return 1;
      if (f.kind === 'mesh') return 2;
      if (['source.png', 'source_rgba.png', 'front.png', 'mannequin.png', 'mannequin_depth.png', 'generation.json', 'pipeline.json'].includes(base)) return 3;
      if (base.includes('vdtm_color') || base.includes('vdtm_face') || base.includes('vdtm_fallback') || base.includes('sheet')) return 4;
      if (base.includes('reference') || base.includes('label_overlay') || base.includes('frames')) return 5;
      if (/^f\d+\.png$/i.test(base) || f.path.includes('/frames/') || f.path.includes('/bank/')) return 50;
      return 15;
    };
    const all = [...record.runtimeFiles, ...(record.authoringFiles ?? [])];
    const dedup = new Map<string, AssetFile>();
    for (const f of all) dedup.set(f.path, f);
    return Array.from(dedup.values()).sort((a, b) => score(a) - score(b) || a.path.localeCompare(b.path));
  }, [record]);

  const filteredPairedFiles = useMemo(() => {
    const q = pairedQuery.trim().toLowerCase();
    if (!q) return sortedPairedFiles;
    return sortedPairedFiles.filter((f) => f.path.toLowerCase().includes(q) || f.kind.toLowerCase().includes(q));
  }, [sortedPairedFiles, pairedQuery]);

  const startAnnotate = () => {
    if (!stageRef.current) return;
    mountReviewAnnotator(stageRef.current, {
      assetId: record.id,
      onSubmit: async (ann) => {
        await apiJson(`${apiBase(projectId)}/annotations`, {
          method: 'POST',
          body: JSON.stringify(ann),
        });
        onToast('Annotation saved');
        onAnnotated();
      },
    });
  };

  return (
    <div class="as-detail-shell">
      <div class="as-toolbar">
        <div class="as-toolbar-group">
          <button type="button" class="as-btn as-btn-sm" onClick={onBack}>
            ← Gallery
          </button>
          <div class="as-breadcrumbs">
            <button type="button" class="as-crumb-btn" onClick={() => onSelectCategory('all')}>
              {projectTitle}
            </button>
            <span>/</span>
            <button type="button" class="as-crumb-btn" onClick={() => onSelectCategory(record.category)}>
              {record.category}
            </button>
            <span>/</span>
            <span class="as-crumb-current">{record.name}</span>
          </div>
          <span class="as-pill as-pill-gold">{currentKind}</span>
          <span class="as-pill as-pill-muted">{record.contentHash.slice(0, 10)}</span>
        </div>

        <div class="as-toolbar-group">
          {isSprite && (
            <>
              <button
                type="button"
                class={`as-btn as-btn-sm ${imageMode === 'auto' ? 'active' : ''}`}
                onClick={() => setImageMode('auto')}
              >
                Animated Sprite
              </button>
              <button
                type="button"
                class={`as-btn as-btn-sm ${imageMode === 'static' ? 'active' : ''}`}
                onClick={() => setImageMode('static')}
              >
                Static Sheet
              </button>
              {imageMode === 'auto' && (
                <select
                  class="as-select"
                  value={spriteFrameSize}
                  onChange={(e) => setSpriteFrameSize(Number((e.target as HTMLSelectElement).value))}
                  aria-label="Sprite frame size"
                >
                  {[16, 32, 48, 64, 96, 128, 256].map((sz) => (
                    <option key={sz} value={sz}>
                      {sz}×{sz} px
                    </option>
                  ))}
                </select>
              )}
            </>
          )}
          {isTileset && (
            <>
              <button
                type="button"
                class={`as-btn as-btn-sm ${imageMode === 'auto' ? 'active' : ''}`}
                onClick={() => setImageMode('auto')}
              >
                Seamless Tileset
              </button>
              <button
                type="button"
                class={`as-btn as-btn-sm ${imageMode === 'static' ? 'active' : ''}`}
                onClick={() => setImageMode('static')}
              >
                Static Image
              </button>
            </>
          )}
          <button
            type="button"
            class="as-btn as-btn-sm"
            disabled={!prevAsset}
            onClick={() => prevAsset && onSelectAsset(prevAsset.id)}
          >
            ← Prev
          </button>
          <span class="as-muted as-mono">
            {idx >= 0 ? `${idx + 1} / ${siblings.length}` : ''}
          </span>
          <button
            type="button"
            class="as-btn as-btn-sm"
            disabled={!nextAsset}
            onClick={() => nextAsset && onSelectAsset(nextAsset.id)}
          >
            Next →
          </button>
          <button type="button" class="as-btn as-btn-primary as-btn-sm" onClick={startAnnotate}>
            + Mark Defect
          </button>
        </div>
      </div>

      <div class="as-detail-body">
        <aside class="as-filmstrip">
          {siblings.map((sib) => {
            const thumb = recordThumbUrl(projectId, sib);
            const srev = allReviews[sib.id];
            return (
              <button
                key={sib.id}
                type="button"
                class={`as-film-item ${sib.id === record.id ? 'active' : ''}`}
                onClick={() => onSelectAsset(sib.id)}
              >
                <span class="as-film-thumb">
                  {thumb ? <img src={thumb} alt="" class={samplingClass} loading="lazy" /> : kindGlyph(sib.kind)}
                </span>
                <span style="min-width:0;flex:1">
                  <div class="as-film-name">{sib.name}</div>
                  <div class="as-muted as-mono" style="font-size:10px">
                    {srev?.stale ? '⚠ stale' : srev?.rating || sib.kind}
                  </div>
                </span>
              </button>
            );
          })}
        </aside>

        <div class="as-stage-wrap" ref={stageRef}>
          <div class="as-stage-viewport">
            {currentKind === 'vdtm' && currentUrl ? (
              <as-vdtm-viewer src={currentUrl}></as-vdtm-viewer>
            ) : currentKind === 'splat' && currentUrl ? (
              <as-splat-viewer manifest={currentUrl} title={record.name}></as-splat-viewer>
            ) : currentKind === 'mesh' && currentUrl ? (
              <as-mesh-viewer ref={meshElRef as never} src={meshDisplayUrl}></as-mesh-viewer>
            ) : currentKind === 'font' && currentUrl ? (
              <FontSpecimenView url={currentUrl} name={record.name} />
            ) : isSprite && imageMode === 'auto' && currentUrl ? (
              <as-sprite-player
                key={`${currentUrl}-${spriteFrameSize}`}
                src={currentUrl}
                frame-width={spriteFrameSize}
                frame-height={spriteFrameSize}
                pixelated={pixelated ? 'true' : 'false'}
              ></as-sprite-player>
            ) : isTileset && imageMode === 'auto' && currentUrl ? (
              <as-tileset-tester
                key={currentUrl}
                src={currentUrl}
                mode="wall-2x2"
                pixelated={pixelated ? 'true' : 'false'}
              ></as-tileset-tester>
            ) : currentKind === 'image' && currentUrl ? (
              <as-image-compare src={currentUrl} label={currentFile?.path ?? record.name}></as-image-compare>
            ) : currentKind === 'audio' && currentUrl ? (
              <as-audio-bank src={currentUrl} label={record.name}></as-audio-bank>
            ) : currentKind === 'video' && currentUrl ? (
              <video src={currentUrl} controls style="max-width:100%;max-height:100%" />
            ) : (
              <div class="as-stage-glyph">
                {kindGlyph(currentKind)}
                <span>{currentFile?.path ?? 'No interactive preview'}</span>
              </div>
            )}
          </div>

          {currentKind === 'mesh' && currentUrl && (
            <div
              class="as-toolbar-group"
              style="padding:6px 10px;border-top:1px solid var(--as-border,#2a3140);background:var(--as-surface,#161a22);display:flex;flex-wrap:wrap;gap:6px;align-items:center;font-size:11px"
            >
              <strong style="margin-right:2px">3D Review Paint</strong>
              <button
                type="button"
                class={`as-btn ${paintMode === 'off' ? 'as-btn-primary' : ''}`}
                onClick={() => setPaintMode('off')}
                title="Normal orbit camera"
              >
                Orbit
              </button>
              <button
                type="button"
                class={`as-btn ${paintMode === 'smooth' ? 'as-btn-primary' : ''}`}
                style={paintMode === 'smooth' ? 'background:#2563eb;border-color:#3b82f6;color:#fff' : 'border-color:#2563eb'}
                onClick={() => setPaintMode(paintMode === 'smooth' ? 'off' : 'smooth')}
                title="Paint areas to smooth/blend (Blue channel)"
              >
                Smooth (Blue)
              </button>
              <button
                type="button"
                class={`as-btn ${paintMode === 'fix' ? 'as-btn-primary' : ''}`}
                style={paintMode === 'fix' ? 'background:#dc2626;border-color:#ef4444;color:#fff' : 'border-color:#dc2626'}
                onClick={() => setPaintMode(paintMode === 'fix' ? 'off' : 'fix')}
                title="Flag goofy spots for view-space fix/agent round (Red channel)"
              >
                Flag Fix (Red)
              </button>
              <button
                type="button"
                class={`as-btn ${paintMode === 'protect' ? 'as-btn-primary' : ''}`}
                style={paintMode === 'protect' ? 'background:#16a34a;border-color:#22c55e;color:#fff' : 'border-color:#16a34a'}
                onClick={() => setPaintMode(paintMode === 'protect' ? 'off' : 'protect')}
                title="Lock crisp details like eyes/lips from smoothing (Green channel)"
              >
                Protect (Green)
              </button>
              <button
                type="button"
                class={`as-btn ${paintMode === 'erase' ? 'as-btn-primary' : ''}`}
                onClick={() => setPaintMode(paintMode === 'erase' ? 'off' : 'erase')}
              >
                Erase
              </button>
              <label style="display:inline-flex;align-items:center;gap:4px;margin-left:4px">
                Size
                <input
                  type="range"
                  min={4}
                  max={56}
                  value={brushRadius}
                  onInput={(e) => setBrushRadius(Number((e.target as HTMLInputElement).value))}
                  style="width:72px"
                />
              </label>
              <button type="button" class="as-btn" onClick={() => meshElRef.current?.viewport?.undoPaintStroke()}>
                Undo Stroke
              </button>
              <button type="button" class="as-btn" onClick={() => meshElRef.current?.viewport?.clearPaintMask()}>
                Clear
              </button>
              <span style="flex:1" />
              <button type="button" class="as-btn" disabled={paintBusy} onClick={() => void handleSaveReviewMask()}>
                Save Mask
              </button>
              <button
                type="button"
                class="as-btn as-btn-primary"
                disabled={paintBusy}
                onClick={() => void handleApplyReviewSmooth()}
                title="Apply harmonic smooth inside Blue strokes (respecting Green protect) and append to replayable texture_edits.json"
              >
                {paintBusy ? 'Applying…' : 'Apply Smooth'}
              </button>
              <span class="as-pill" title="Non-destructive ops in orbit/vdtm/texture_edits.json">
                Edit line: {editOps.length}
              </span>
              {editOps.length > 0 && (
                <button type="button" class="as-btn" disabled={paintBusy} onClick={() => void handlePopEditOp()}>
                  Undo Edit
                </button>
              )}
            </div>
          )}

          {isIcon && currentUrl && (
            <div class="as-icon-strip-wrap">
              <div class="as-row-head">
                <strong style="font-size:12px">24px–48px Display Readability Strip</strong>
                {iconAudit && (
                  <div class="as-toolbar-group" style="font-size:11px">
                    <span class={`as-pill ${iconAudit.pass ? 'as-pill-ok' : 'as-pill-warn'}`}>
                      {iconAudit.pass ? 'PASS' : 'WARN'}
                    </span>
                    <span class="as-mono as-muted">
                      fill {(iconAudit.fillRatio * 100).toFixed(0)}% · margin {iconAudit.minMarginPx48.toFixed(1)}px · dark {iconAudit.contrastDark.toFixed(1)} · light {iconAudit.contrastLight.toFixed(1)} · edge {iconAudit.edgeSharpness.toFixed(2)}
                    </span>
                  </div>
                )}
              </div>
              {iconAudit && (iconAudit.warnings?.length ?? 0) > 0 && (
                <div class="as-stale-banner">{iconAudit.warnings!.join(' · ')}</div>
              )}
              <div class="as-icon-strip">
                {(['dark', 'light'] as const).map((bg) => (
                  <div key={bg} class={`as-icon-backdrop ${bg}`}>
                    {[24, 32, 48, 96].map((sz) => (
                      <div key={sz} class="as-icon-size-cell">
                        <img
                          src={currentUrl}
                          alt={`${sz}px`}
                          class={samplingClass}
                          style={`width:${sz}px;height:${sz}px;object-fit:contain`}
                        />
                        <span>{sz}px</span>
                      </div>
                    ))}
                  </div>
                ))}
              </div>
            </div>
          )}

          {portraitStrip && (
            <div class="as-icon-strip-wrap">
              <div class="as-row-head">
                <strong style="font-size:12px">Reactive Portrait States ({portraitStrip.stem})</strong>
                {portraitStrip.states.base && (
                  <button
                    type="button"
                    class="as-btn as-btn-sm as-btn-primary"
                    onClick={() => onGeneratePortraitStates(portraitStrip.states.base!)}
                  >
                    ↻ Generate Missing States
                  </button>
                )}
              </div>
              <div class="as-portrait-strip">
                {PORTRAIT_STATES.map((st) => {
                  const rec = portraitStrip.states[st];
                  const thumb = rec ? recordThumbUrl(projectId, rec) : '';
                  return (
                    <button
                      key={st}
                      type="button"
                      class={`as-portrait-cell ${rec ? '' : 'missing'} ${rec?.id === record.id ? 'active' : ''}`}
                      disabled={!rec}
                      onClick={() => rec && onSelectAsset(rec.id)}
                    >
                      {thumb ? (
                        <img src={thumb} alt={st} class={samplingClass} style="width:56px;height:56px" />
                      ) : (
                        <div class="as-portrait-placeholder" style="width:56px;height:56px">—</div>
                      )}
                      <span class="as-mono" style="font-size:10px">{st}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        <aside class="as-inspector">
          <h3>Review Status</h3>
          {review?.stale && (
            <div class="as-stale-banner">
              Asset bytes changed — needs re-review (was: {review.previousRating || 'unrated'})
            </div>
          )}
          <div class="as-btn-row">
            {(['good', 'maybe', 'bad'] as const).map((r) => (
              <button
                key={r}
                type="button"
                class={`as-btn ${review?.rating === r ? 'active' : ''}`}
                onClick={() =>
                  onUpdateReview({
                    rating: r,
                    status: r === 'good' ? 'approved' : r === 'bad' ? 'needs-fix' : 'in-review',
                  })
                }
              >
                {r === 'good' ? '✓ Good' : r === 'maybe' ? '? Maybe' : '! Fix'}
              </button>
            ))}
            <button
              type="button"
              class={`as-btn ${review?.marked ? 'active' : ''}`}
              onClick={() => onUpdateReview({ marked: !review?.marked })}
            >
              {review?.marked ? '★ Marked' : '☆ Mark'}
            </button>
          </div>
          <textarea
            class="as-textarea"
            rows={3}
            value={note}
            onInput={(e) => setNote((e.target as HTMLTextAreaElement).value)}
            placeholder="Review notes or fix instructions…"
          />
          <button type="button" class="as-btn as-btn-primary" onClick={() => onUpdateReview({ note })}>
            Save Note
          </button>

          <h3>Paired Files ({sortedPairedFiles.length})</h3>
          {sortedPairedFiles.length > 12 && (
            <input
              class="as-search"
              style="width:100%"
              type="search"
              placeholder={`Filter ${sortedPairedFiles.length} files…`}
              value={pairedQuery}
              onInput={(e) => {
                setPairedQuery((e.target as HTMLInputElement).value);
                setPairedLimit(40);
              }}
            />
          )}
          <div class="as-paired-list">
            {filteredPairedFiles.slice(0, pairedLimit).map((f) => {
              const url = mediaUrl(projectId, f);
              const isSelected = currentFile?.path === f.path;
              const parts = f.path.split('/');
              const base = parts.pop() ?? f.path;
              const parent = parts.slice(-2).join('/');
              return (
                <button
                  key={f.path}
                  type="button"
                  class={`as-paired-row ${isSelected ? 'active' : ''}`}
                  title={f.path}
                  onClick={() => setActiveFile(f)}
                >
                  <div class="as-paired-thumb">
                    {f.kind === 'image' ? (
                      <img src={url} alt={base} class={samplingClass} loading="lazy" />
                    ) : (
                      <span>{kindGlyph(f.kind)}</span>
                    )}
                  </div>
                  <div class="as-paired-info">
                    <div class="as-paired-name">{base}</div>
                    <div class="as-paired-sub">
                      {parent ? `${parent} · ` : ''}
                      {formatBytes(f.bytes)}
                    </div>
                  </div>
                </button>
              );
            })}
            {filteredPairedFiles.length > pairedLimit && (
              <button
                type="button"
                class="as-btn as-btn-sm"
                onClick={() => setPairedLimit((n) => n + 60)}
              >
                Show more ({filteredPairedFiles.length - pairedLimit} remaining)
              </button>
            )}
          </div>

          {annotations.length > 0 && (
            <>
              <h3>Annotations ({annotations.length})</h3>
              <div class="as-list">
                {annotations.map((a) => (
                  <div key={a.id} class="as-list-row" style="padding:6px 8px;font-size:11.5px">
                    <span>
                      <strong>[{a.tag}]</strong> {a.note}
                    </span>
                    <span class="as-muted">{a.status}</span>
                  </div>
                ))}
              </div>
            </>
          )}
        </aside>
      </div>
    </div>
  );
}

function ConceptsView({
  projectId,
  candidates,
  approvals,
  onRefresh,
  onToast,
}: {
  projectId: string;
  candidates: ConceptCandidate[];
  approvals: ConceptApproval[];
  onRefresh: () => void;
  onToast: (msg: string) => void;
}) {
  const [subject, setSubject] = useState('character');
  const [batch, setBatch] = useState('b1');
  const [prompt, setPrompt] = useState('');
  const [seed, setSeed] = useState('');
  const [fileBuf, setFileBuf] = useState<ArrayBuffer | null>(null);
  const [fileName, setFileName] = useState('');

  const onFilePick = async (file: File | null) => {
    if (!file) return;
    const buf = await file.arrayBuffer();
    setFileBuf(buf);
    setFileName(file.name.replace(/\.[^.]+$/, ''));
    const meta = extractComfyMetadata(buf);
    if (meta.detected) {
      if (meta.prompt) setPrompt(meta.prompt);
      if (meta.seed) setSeed(meta.seed);
      onToast('Extracted ComfyUI prompt & seed from PNG!');
    }
  };

  const submit = async () => {
    if (!fileBuf) return;
    try {
      await apiJson(`${apiBase(projectId)}/concepts`, {
        method: 'POST',
        body: JSON.stringify({
          subject,
          batch,
          name: fileName || `cand_${Date.now()}`,
          ext: '.png',
          imageBase64: arrayBufferToBase64(fileBuf),
          details: { prompt, seed },
        }),
      });
      onToast('Concept candidate saved immutably');
      onRefresh();
    } catch (e) {
      onToast(`Error: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  return (
    <section class="as-page">
      <h2>Immutable Concept Art &amp; 4-View Approvals</h2>
      <div class="as-concept-form">
        <input class="as-select" value={subject} onInput={(e) => setSubject((e.target as HTMLInputElement).value)} placeholder="Subject ID" />
        <input class="as-select" value={batch} onInput={(e) => setBatch((e.target as HTMLInputElement).value)} placeholder="Batch" />
        <input class="as-select" value={seed} onInput={(e) => setSeed((e.target as HTMLInputElement).value)} placeholder="Seed (auto from Comfy PNG)" />
        <input type="file" accept="image/png,image/webp" onChange={(e) => void onFilePick((e.target as HTMLInputElement).files?.[0] ?? null)} />
        <input class="as-select" style="grid-column:1/-1" value={prompt} onInput={(e) => setPrompt((e.target as HTMLInputElement).value)} placeholder="Prompt (auto-extracted from ComfyUI PNG tEXt/iTXt)" />
        <button type="button" class="as-btn as-btn-primary" onClick={() => void submit()}>
          Submit Immutable Candidate
        </button>
      </div>

      <div class="as-gallery">
        {candidates.map((c) => {
          const approvedViews = approvals.filter((a) => a.candidateId === c.id).map((a) => a.view);
          return (
            <div key={c.id} class={`as-asset-card ${approvedViews.length > 0 ? 'pin-approved' : ''}`}>
              <div class="as-card-stage">
                <img src={`${apiBase(projectId)}/concept-images/${c.file}`} alt={c.name} loading="lazy" />
              </div>
              <div class="as-card-body">
                <div class="as-card-title">
                  {c.subject} / {c.name}
                </div>
                <div class="as-card-meta">
                  Seed: {String(c.details.seed ?? '—')} {approvedViews.length ? `· ✓ ${approvedViews.join(', ')}` : ''}
                </div>
              </div>
              <div class="as-card-foot">
                <div class="as-btn-row">
                  {(['front', 'left', 'right', 'back'] as const).map((view) => (
                    <button
                      key={view}
                      type="button"
                      class={`as-btn as-btn-sm ${approvedViews.includes(view) ? 'active' : ''}`}
                      onClick={async () => {
                        await apiJson(`${apiBase(projectId)}/concepts/approve`, {
                          method: 'POST',
                          body: JSON.stringify({ subject: c.subject, view, candidateId: c.id }),
                        });
                        onRefresh();
                      }}
                    >
                      {view}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}

function FontSpecimenView({ url, name }: { url: string; name: string }) {
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [family, setFamily] = useState<string>('sans-serif');
  const [sample, setSample] = useState<string>('The catacomb wardens awaken beneath the golden seal. 0123456789');
  const [sizePx, setSizePx] = useState<number>(28);

  useEffect(() => {
    let cancelled = false;
    const fam = `ASFont_${name.replace(/[^a-zA-Z0-9]/g, '_')}_${Date.now()}`;
    setStatus('loading');
    const face = new FontFace(fam, `url("${url}")`);
    face
      .load()
      .then((loaded) => {
        if (cancelled) return;
        document.fonts.add(loaded);
        setFamily(`"${fam}", serif`);
        setStatus('ready');
      })
      .catch(() => {
        if (!cancelled) setStatus('error');
      });
    return () => {
      cancelled = true;
    };
  }, [url, name]);

  return (
    <div class="as-font-specimen">
      <div class="as-row-head">
        <div>
          <strong style="font-size:15px">Font Specimen: {name}</strong>{' '}
          <span class={`as-pill ${status === 'ready' ? 'as-pill-ok' : status === 'error' ? 'as-pill-err' : 'as-pill-muted'}`}>
            {status}
          </span>
        </div>
        <div class="as-toolbar-group">
          <label class="as-muted" style="font-size:11.5px">
            Size: {sizePx}px{' '}
            <input
              type="range"
              min={12}
              max={64}
              value={sizePx}
              onInput={(e) => setSizePx(Number((e.target as HTMLInputElement).value))}
            />
          </label>
        </div>
      </div>

      <input
        class="as-select"
        style="width:100%"
        value={sample}
        onInput={(e) => setSample((e.target as HTMLInputElement).value)}
        placeholder="Type custom specimen text…"
      />

      <div class="as-font-card">
        <div class="as-muted as-mono" style="font-size:10.5px">CUSTOM PREVIEW ({sizePx}px)</div>
        <div style={`font-family:${family};font-size:${sizePx}px;line-height:1.25`}>{sample}</div>
      </div>

      <div class="as-font-card">
        <div class="as-muted as-mono" style="font-size:10.5px">HEADINGS &amp; BODY</div>
        <div style={`font-family:${family};font-size:40px;line-height:1.15;color:var(--gold)`}>
          Chapter IV: Crypt of the Pale Crown
        </div>
        <div style={`font-family:${family};font-size:24px;line-height:1.25`}>
          Party Status · Equipment &amp; Arcane Grimoire
        </div>
        <div style={`font-family:${family};font-size:16px;line-height:1.5;color:var(--text-dim)`}>
          A narrow torchlit stair descends into the flooded ossuary. Iron grates rattle in the dark as distant footsteps echo across damp flagstones.
        </div>
      </div>

      <div class="as-font-card">
        <div class="as-muted as-mono" style="font-size:10.5px">COMBAT NUMBERS &amp; HUD</div>
        <div class="as-font-combat" style={`font-family:${family}`}>
          <span style="font-size:34px;color:#f5c542">128 CRIT!</span>
          <span style="font-size:28px;color:#e55d5d">-42 DMG</span>
          <span style="font-size:28px;color:#3dc4ab">+85 HP</span>
          <span style="font-size:22px;color:#c9b8f5">MP 64 / 80</span>
          <span style="font-size:20px;color:#d6d0c4">LV. 14 · AC 18 · GOLD 2,450</span>
        </div>
        <div style={`font-family:${family};font-size:14px;letter-spacing:0.04em;color:var(--text-dim)`}>
          ABCDEFGHIJKLMNOPQRSTUVWXYZ · abcdefghijklmnopqrstuvwxyz · 0123456789 !?.,:;-+/%()[]
        </div>
      </div>
    </div>
  );
}
