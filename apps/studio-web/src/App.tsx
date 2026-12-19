import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { arrayBufferToBase64, extractComfyMetadata } from '@asset-studio/core';
import type { CameraPresetName } from '@asset-studio/viewer-core';
import { mountReviewAnnotator } from '@asset-studio/viewer-media';
import type { AsMeshViewerElement, MeshShadingMode, MeshTextureFilter, ReviewPaintMode } from '@asset-studio/viewer-mesh';
import type { AsVdtmViewerElement } from '@asset-studio/viewer-vdtm';
import type { AsSplatViewerElement } from '@asset-studio/viewer-splat';
import {
  apiBase,
  apiJson,
  effectiveProjectId,
  findParahumanAssetDir,
  mediaUrl,
  type AnnotationItem,
  type AssetFile,
  type AssetRecord,
  type CatalogPayload,
  type ConceptApproval,
  type ConceptCandidate,
  type DiskReviewFlag,
  type DocListResponse,
  type IconAuditResult,
  type ImageGenLink,
  type ImageGenWorkflowListItem,
  type ProjectsResponse,
  type ReviewItem,
  type TaskCounts,
  type TaskDetail,
  type TaskListResponse,
  type TaskSummary,
  type WorktreeListResponse,
  type WorktreeStatus,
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
import {
  PluginInspectorSlot,
  PluginTabView,
  ensureProjectMeshLoaders,
  isBuiltinMeshPath,
  registerProjectPlugins,
} from './PluginTabView.js';
import { MotionStudioView } from './MotionStudioView.js';
import { ParahumanStudioView } from './ParahumanStudioView.js';
import { ParabotStudioView } from './ParabotStudioView.js';
import { ParacritterStudioView } from './ParacritterStudioView.js';
import { FeedReviewView } from './FeedReviewView.js';
import { ImageGenStudioView } from './ImageGenStudioView.js';
import { MeshThumb, recordMeshFile } from './MeshThumb.js';
import { StageSurfaceBar, type StageSurfaceTab } from './StageSurfaceBar.js';
import { loadStagePrefs, saveStagePrefs, type StagePrefs } from './stagePrefs.js';
import { TextFileView, isTextPreviewable } from './TextFileView.js';
import { DataEditorView } from './DataEditorView.js';
import { DocsView } from './DocsView.js';
import { CouncilsView } from './CouncilsView.js';
import { TasksView } from './TasksView.js';
import { ProjectHomeSection } from './ProjectHomeSection.js';
import { HubOverviewView } from './HubOverviewView.js';
import { HubSettingsView } from './HubSettingsView.js';
import { PlaytestView } from './PlaytestView.js';
import { applyStudioTheme } from './themes.js';
import type { DataCollectionConfig, LinkifierRule } from '@asset-studio/editor-data';
import type { FreshnessReport } from '@asset-studio/plugin-kit';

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

function categoryIcon(catId: string): string {
  switch (catId) {
    case 'vignettes': return '🎞';
    case 'prefabs': return '🏛';
    case 'attachments': return '⚔';
    case 'fx': return '✨';
    case 'sound-banks':
    case 'sounds': return '🎵';
    case 'puppets':
    case 'characters': return '🧍';
    case 'motions': return '🏃';
    case 'portraits': return '🖼';
    case 'concept-art':
    case 'concepts': return '🎨';
    case 'icons': return '✦';
    default: return '📦';
  }
}

function resolveAssetEditor(rec: AssetRecord): { tab: NavTab; itemId: string; label: string; category: string } | null {
  const ed =
    rec.editor ||
    (rec.category === 'vignettes'
      ? 'editor-vignette'
      : rec.category === 'prefabs'
        ? 'editor-prefab'
        : rec.category === 'attachments'
          ? 'editor-attachment'
          : rec.category === 'fx'
            ? 'editor-fx'
            : rec.category === 'sound-banks'
              ? 'editor-soundbank'
              : '');
  if (!ed) return null;
  const itemId = rec.editorItemId || rec.id.replace(new RegExp(`^${rec.category}/`), '');
  const labels: Record<string, string> = {
    'editor-vignette': 'Vignettes Editor',
    'editor-prefab': 'Prefab Studio',
    'editor-attachment': 'Socket Attachments',
    'editor-fx': 'FX Studio',
    'editor-soundbank': 'Sound Banks',
    'editor-mannequin': '3D Mannequin',
  };
  return {
    tab: ed as NavTab,
    itemId,
    label: labels[ed] || 'Editor',
    category: rec.category,
  };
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
  const [crewFrameNonce, setCrewFrameNonce] = useState<number>(0);
  const [compactGrid, setCompactGrid] = useState<boolean>(false);
  const [isNarrowViewport, setIsNarrowViewport] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth <= 900 : false,
  );
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(() => {
    if (typeof window === 'undefined') return true;
    if (window.innerWidth <= 1050) return false;
    try {
      const saved = window.sessionStorage.getItem('as_sidebar_open');
      if (saved === '0') return false;
      if (saved === '1') return true;
    } catch {
      // Ignore storage restrictions.
    }
    return true;
  });

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const mq = window.matchMedia('(max-width: 900px)');
    const onChange = () => {
      setIsNarrowViewport(mq.matches);
      if (mq.matches) {
        setSidebarOpen(false);
      }
    };
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  useEffect(() => {
    if (projectsMeta?.hubTheme) {
      applyStudioTheme(projectsMeta.hubTheme);
    }
  }, [projectsMeta?.hubTheme]);

  useEffect(() => {
    if (!isNarrowViewport || !sidebarOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSidebarOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isNarrowViewport, sidebarOpen]);

  const toggleSidebar = () => {
    setSidebarOpen((prev) => {
      const next = !prev;
      if (!isNarrowViewport) {
        try {
          window.sessionStorage.setItem('as_sidebar_open', next ? '1' : '0');
        } catch {
          // Ignore storage restrictions.
        }
      }
      return next;
    });
  };

  const navigateFromSidebar = (patch: Partial<RouteState>) => {
    navigate(patch);
    if (isNarrowViewport) setSidebarOpen(false);
  };
  const [parahumanEditDir, setParahumanEditDir] = useState<string>('');
  const [stagePrefs, setStagePrefs] = useState<StagePrefs>(() => loadStagePrefs());
  const [pixelated, setPixelated] = useState<boolean>(() => loadStagePrefs().image.pixelated);

  const updateStagePrefs = (updater: (prev: StagePrefs) => StagePrefs) => {
    setStagePrefs((prev) => {
      const next = updater(prev);
      saveStagePrefs(next);
      if (next.image.pixelated !== prev.image.pixelated) {
        setPixelated(next.image.pixelated);
      }
      return next;
    });
  };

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
  const [docsTotal, setDocsTotal] = useState<number>(0);
  const [councilSeedDoc, setCouncilSeedDoc] = useState<string>('');
  const [taskCounts, setTaskCounts] = useState<TaskCounts | null>(null);

  const showToast = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast((cur) => (cur === msg ? '' : cur)), 2600);
  };

  // Navigate helper that keeps browser Back/Forward history in sync
  const navigate = (patch: Partial<RouteState>, opts?: { replace?: boolean }) => {
    setRoute((prev) => {
      const next: RouteState = { ...prev, ...patch };
      if (patch.tab !== undefined && patch.tab !== prev.tab && patch.pluginView === undefined) {
        next.pluginView = '';
      }
      if (patch.tab !== undefined && patch.tab !== prev.tab && patch.dataRecord === undefined) {
        next.dataRecord = '';
      }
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

  const effectiveProject = effectiveProjectId(route.project, route.wt);
  const [worktreesInfo, setWorktreesInfo] = useState<WorktreeListResponse | null>(null);
  const [freshnessChecks, setFreshnessChecks] = useState<FreshnessReport[]>([]);
  const [freshnessDismissed, setFreshnessDismissed] = useState(false);
  const [wtDataMeta, setWtDataMeta] = useState<{
    collections: DataCollectionConfig[];
    linkifiers: LinkifierRule[];
  } | null>(null);
  const [wtArgsOpen, setWtArgsOpen] = useState<boolean>(false);
  const [wtBusy, setWtBusy] = useState<boolean>(false);

  const refreshWorktrees = async (mainProj: string) => {
    if (!mainProj) return;
    try {
      const res = await apiJson<WorktreeListResponse>(`${apiBase(mainProj)}/worktrees`);
      setWorktreesInfo(res);
    } catch {
      setWorktreesInfo(null);
    }
  };

  useEffect(() => {
    setWtArgsOpen(false);
    void refreshWorktrees(route.project);
  }, [route.project, route.wt]);

  const activeWorktree: WorktreeStatus | undefined = route.wt
    ? worktreesInfo?.worktrees.find((w) => w.id === route.wt)
    : undefined;

  const [loadedProject, setLoadedProject] = useState<string>('');
  const isPluginTab = route.tab.startsWith('plugin:') && !route.assetId;

  useEffect(() => {
    if (!effectiveProject) return;
    if (loadedProject && loadedProject !== effectiveProject) {
      setData(null);
      setLoadedProject('');
    }
    if (isPluginTab) return; // S6-5: lazy catalog — do not walk catalog while a plugin tab is active
    if (loadedProject === effectiveProject && data) return;
    setLoadedProject(effectiveProject);
    void reloadProject(effectiveProject);
  }, [effectiveProject, isPluginTab]);

  const reloadManifestForProject = async (pid: string) => {
    if (!pid) return;
    try {
      await apiJson(`${apiBase(pid)}/reload`, { method: 'POST' });
      const res = await apiJson<ProjectsResponse>('/api/v1/projects');
      setProjectsMeta(res);
      setLoadedProject('');
      if (!isPluginTab) {
        void reloadProject(pid);
      }
      showToast(`Reloaded ${pid} manifest`);
    } catch (e) {
      showToast(`Reload failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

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
  useEffect(() => {
    setFreshnessDismissed(false);
    if (!effectiveProject || !activeProjectSummary?.freshnessCount) {
      setFreshnessChecks([]);
      return;
    }
    let alive = true;
    void apiJson<{ checks?: FreshnessReport[] }>(`${apiBase(effectiveProject)}/freshness`)
      .then((res) => {
        if (alive) setFreshnessChecks(res.checks ?? []);
      })
      .catch(() => {
        if (alive) setFreshnessChecks([]);
      });
    return () => {
      alive = false;
    };
  }, [effectiveProject, activeProjectSummary?.freshnessCount]);
  useEffect(() => {
    if (!effectiveProject || !route.wt || route.wt === 'main') {
      setWtDataMeta(null);
      return;
    }
    let alive = true;
    void apiJson<{ collections?: DataCollectionConfig[]; linkifiers?: LinkifierRule[] }>(
      `${apiBase(effectiveProject)}/data/collections`,
    )
      .then((res) => {
        if (!alive) return;
        setWtDataMeta({
          collections: res.collections ?? [],
          linkifiers: res.linkifiers ?? [],
        });
      })
      .catch(() => {
        if (alive) setWtDataMeta(null);
      });
    return () => {
      alive = false;
    };
  }, [effectiveProject, route.wt, projectsMeta]);
  useEffect(() => {
    if (!projectsMeta || !effectiveProject) return;
    registerProjectPlugins(effectiveProject, activeProjectSummary?.plugins ?? []);
  }, [projectsMeta, effectiveProject, activeProjectSummary]);
  useEffect(() => {
    if (!effectiveProject || activeProjectSummary?.docsEnabled === false) {
      setDocsTotal(0);
      return;
    }
    let alive = true;
    void apiJson<DocListResponse>(`${apiBase(effectiveProject)}/docs`)
      .then((res) => {
        if (!alive) return;
        setDocsTotal(res.total);
      })
      .catch(() => {
        if (!alive) return;
        setDocsTotal(0);
      });
    return () => {
      alive = false;
    };
  }, [effectiveProject, activeProjectSummary?.docsEnabled]);
  useEffect(() => {
    if (!effectiveProject || !activeProjectSummary?.tasksEnabled) {
      setTaskCounts(null);
      return;
    }
    let alive = true;
    void apiJson<TaskListResponse>(`${apiBase(effectiveProject)}/tasks`)
      .then((res) => {
        if (!alive) return;
        setTaskCounts(res.counts);
      })
      .catch(() => {
        if (!alive) return;
        setTaskCounts(null);
      });
    return () => {
      alive = false;
    };
  }, [effectiveProject, activeProjectSummary?.tasksEnabled]);
  const openAnnCount = annotations.filter((a) => a.status === 'open').length;
  const openFlagCount = diskFlags.filter((f) => f.status !== 'resolved').length;
  const totalOpenQueue = openAnnCount + openFlagCount;
  const approvedCount = Object.values(reviews).filter((r) => r.rating === 'good' || r.status === 'approved').length;
  const needsFixCount = Object.values(reviews).filter((r) => r.rating === 'bad' || r.status === 'needs-fix').length;
  const staleCount = Object.values(reviews).filter((r) => r.stale).length;
  const samplingClass = pixelated ? 'sampling-nearest' : 'sampling-linear';

  const playtestEnabled = Boolean(activeProjectSummary?.playtestEnabled);
  const tabPlugins = (activeProjectSummary?.plugins ?? []).filter(
    (p) =>
      Boolean(p.uiModule || p.preset) &&
      !(playtestEnabled && p.id === 'rusty-tales') &&
      (!p.slots || p.slots.some((s) => s === 'tab' || s === 'sidebar-tab' || s === 'playtest' || s === 'page')),
  );
  // S-A2: Keep top bar uncluttered on multi-plugin projects (3+ plugins stay grouped in sidebar unless pinToTopBar: true).
  const topBarPlugins = tabPlugins.filter((p) => {
    if (p.pinToTopBar === true) return true;
    if (p.pinToTopBar === false) return false;
    if (p.slots?.includes('sidebar-tab') && !p.slots.includes('tab')) return false;
    return tabPlugins.length <= 2;
  });
  const groupedSidebarPlugins = useMemo(() => {
    const groups = new Map<string, typeof tabPlugins>();
    for (const p of tabPlugins) {
      const label = (p.group ?? '').trim() || 'Project Plugins';
      const bucket = groups.get(label) ?? [];
      bucket.push(p);
      groups.set(label, bucket);
    }
    return Array.from(groups.entries());
  }, [tabPlugins]);
  const projectDataCollections = wtDataMeta?.collections ?? activeProjectSummary?.dataCollections ?? [];
  const projectLinkifiers = wtDataMeta?.linkifiers ?? activeProjectSummary?.linkifiers ?? [];
  const groupedSidebarDataCollections = useMemo(() => {
    const groups = new Map<string, DataCollectionConfig[]>();
    for (const col of projectDataCollections) {
      const label = (col.group ?? '').trim() || 'Game Data';
      const bucket = groups.get(label) ?? [];
      bucket.push(col);
      groups.set(label, bucket);
    }
    return Array.from(groups.entries());
  }, [projectDataCollections]);
  const catalogIdSet = useMemo(() => new Set(records.map((r) => r.id)), [records]);
  const nonCatalogReviews = useMemo(
    () =>
      Object.values(reviews)
        .filter((r) => !catalogIdSet.has(r.assetId) && (r.note || r.rating || r.marked || r.status !== 'draft'))
        .sort((a, b) => (a.scope + '/' + a.assetId).localeCompare(b.scope + '/' + b.assetId)),
    [reviews, catalogIdSet],
  );
  const docsEnabled = activeProjectSummary?.docsEnabled !== false;
  const tasksEnabled = activeProjectSummary?.tasksEnabled !== false;
  const showHubTab = Boolean(projectsMeta?.hubMode || (projectsMeta?.projects.length ?? 0) > 1);
  const topTabs: Array<{ id: NavTab; label: string; badge?: number; badgeTone?: string }> = [
    ...(showHubTab ? [{ id: 'hub' as NavTab, label: '🌐 Hub', badge: projectsMeta?.projects.length }] : []),
    { id: 'overview', label: 'Overview' },
    ...(tasksEnabled ? [{ id: 'tasks' as NavTab, label: 'Tasks', badge: taskCounts?.open ? taskCounts.open : undefined }] : []),
    ...(activeProjectSummary?.crewBoard ? [{ id: 'crew-board' as NavTab, label: '💬 Board' }] : []),
    { id: 'feed', label: '📡 Feed' },
    { id: 'pipelines', label: 'Pipelines' },
    ...(playtestEnabled ? [{ id: 'playtest' as NavTab, label: '🎮 Playtest' }] : []),
    ...topBarPlugins.map((p) => ({
      id: `plugin:${p.id}` as NavTab,
      label: `${p.icon ? `${p.icon} ` : '🧩 '}${p.tabLabel || p.label}`,
    })),
  ];
  const liveStagePlugin = activeProjectSummary?.plugins?.find(
    (p) => p.slots?.includes('live-stage') || p.slots?.includes('fx-preview') || p.id === 'rusty-tales',
  );
  const liveStagePluginId = liveStagePlugin?.id ?? '';

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const base = 'Asset Studio';
    const projectLabel = activeProjectSummary?.shortTitle || activeProjectSummary?.title || route.project || '';
    const wtSuffix = activeWorktree?.branch
      ? ` [${activeWorktree.branch}]`
      : route.wt
        ? ` [${route.wt}]`
        : '';
    const projectTag = projectLabel ? `${projectLabel}${wtSuffix}` : '';
    if (route.tab === 'hub') {
      document.title = projectTag ? `Hub (${projectTag}) · ${base}` : `Hub · ${base}`;
      return;
    }
    if (route.tab === 'settings') {
      document.title = projectTag ? `Settings (${projectTag}) · ${base}` : `Settings · ${base}`;
      return;
    }
    if (route.tab === 'feed') {
      document.title = projectTag ? `Feed (${projectTag}) · ${base}` : `Feed · ${base}`;
      return;
    }
    if (!projectTag) {
      document.title = base;
      return;
    }
    let section = '';
    if (route.tab.startsWith('plugin:')) {
      const pid = route.tab.slice('plugin:'.length);
      const p = activeProjectSummary?.plugins?.find((item) => item.id === pid);
      section = p?.tabLabel || p?.label || pid;
    } else if (route.tab.startsWith('data:')) {
      const cid = route.tab.slice('data:'.length);
      const col = projectDataCollections.find((c) => c.id === cid);
      section = col?.label || cid || 'Data';
    } else {
      const tabNames: Record<string, string> = {
        overview: 'Overview',
        catalog: 'Assets',
        tasks: 'Tasks',
        'crew-board': 'Crew Board',
        docs: 'Docs',
        pipelines: 'Pipelines',
        playtest: 'Playtest',
        concepts: 'Concepts',
        reviews: 'Reviews',
        provenance: 'Provenance',
        'editor-style': 'Style',
        'editor-fx': 'FX Studio',
        'editor-prefab': 'Prefabs',
        'editor-attachment': 'Attachments',
        'editor-vignette': 'Vignettes',
        'editor-soundbank': 'Sound Banks',
        'editor-imggen': 'Image Gen',
        'editor-parahuman': 'Parahuman',
        'editor-parabot': 'Parabot',
        'editor-paracritter': 'Paracritter',
        'editor-motion': 'Motion',
        'editor-mannequin': 'Mannequin',
      };
      section = tabNames[route.tab] || '';
    }
    document.title = section
      ? `${projectTag} — ${section} · ${base}`
      : `${projectTag} · ${base}`;
  }, [
    activeProjectSummary,
    activeWorktree,
    projectDataCollections,
    route.project,
    route.tab,
    route.wt,
  ]);

  return (
    <div class="as-app">
      <header class="as-topbar">
        <div class="as-brand-group">
          <button
            type="button"
            class={`as-icon-btn as-sidebar-toggle ${sidebarOpen ? 'active' : ''}`}
            title={sidebarOpen ? 'Hide Categories & Editors Sidebar' : 'Show Categories & Editors Sidebar'}
            aria-label="Toggle Categories & Editors Sidebar"
            aria-expanded={sidebarOpen}
            onClick={toggleSidebar}
          >
            ☰
          </button>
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
            <div class="as-brand-sub">
              {activeWorktree ? activeWorktree.path : activeProjectSummary?.rootDir || 'Loading…'}
            </div>
          </div>
        </div>

        <nav class="as-tabs" role="tablist">
          {topTabs.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              class={`as-tab ${!selectedAsset && route.tab === t.id ? 'active' : ''}`}
              onClick={() => navigate({ tab: t.id, assetId: '', pluginView: '' })}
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
              class="as-select as-topbar-select as-project-select"
              value={route.project}
              title={activeProjectSummary?.title || route.project}
              onChange={(e) =>
                navigate({
                  project: (e.target as HTMLSelectElement).value,
                  wt: '',
                  tab: 'overview',
                  category: 'all',
                  assetId: '',
                  docPath: '',
                  taskId: undefined,
                  search: '',
                })
              }
              aria-label="Project Switcher"
            >
              {projectsMeta.projects.map((p) => (
                <option key={p.id} value={p.id} title={p.title}>
                  {p.shortTitle || p.title}
                </option>
              ))}
            </select>
          )}
          {worktreesInfo && (worktreesInfo.enabled || worktreesInfo.worktrees.length > 1) && (
            <div style="display:inline-flex;align-items:center;gap:4px;min-width:0">
              <select
                class="as-select as-topbar-select as-worktree-select"
                aria-label="Worktree Switcher"
                title={
                  activeWorktree
                    ? activeWorktree.isMain
                      ? `main${activeWorktree.branch ? ` (${activeWorktree.branch})` : ''}`
                      : `${activeWorktree.branch || activeWorktree.head || activeWorktree.id} [${activeWorktree.id}]`
                    : 'Switch between main checkout and git worktrees'
                }
                value={route.wt || 'main'}
                onChange={(e) => {
                  const val = (e.target as HTMLSelectElement).value;
                  navigate({ wt: val === 'main' ? '' : val, assetId: '' });
                }}
              >
                {worktreesInfo.worktrees.map((w) => (
                  <option key={w.id} value={w.isMain ? 'main' : w.id}>
                    {w.isMain
                      ? `main${w.branch ? ` (${w.branch})` : ''}`
                      : `${w.active ? '● ' : ''}${w.branch || w.head || w.id} [${w.id}]`}
                  </option>
                ))}
              </select>
              {activeWorktree && !activeWorktree.isMain && (
                <>
                  <span class="as-pill as-pill-muted" title="Worktree views read main's review store read-only">
                    RO
                  </span>
                  {(activeWorktree.resolvedArgs?.length ?? 0) > 0 && (
                    <button
                      type="button"
                      class={`as-btn as-btn-sm ${wtArgsOpen ? 'active' : ''}`}
                      title="Inspect or override constrained worktree service arguments"
                      onClick={() => setWtArgsOpen((v) => !v)}
                    >
                      ⚙
                    </button>
                  )}
                  {activeWorktree.active && (
                    <button
                      type="button"
                      class="as-btn as-btn-sm"
                      disabled={wtBusy}
                      title="Stop this worktree's sidecar service and return to main"
                      onClick={async () => {
                        setWtBusy(true);
                        try {
                          await apiJson(`${apiBase(route.project)}/worktrees/${encodeURIComponent(activeWorktree.id)}/stop`, {
                            method: 'POST',
                          });
                          showToast(`Stopped worktree ${activeWorktree.id}`);
                          navigate({ wt: '', assetId: '' });
                          await refreshWorktrees(route.project);
                        } catch (e) {
                          showToast(`Stop failed: ${e instanceof Error ? e.message : String(e)}`);
                        } finally {
                          setWtBusy(false);
                        }
                      }}
                    >
                      ■
                    </button>
                  )}
                </>
              )}
            </div>
          )}
          <button
            type="button"
            class={`as-icon-btn ${route.tab === 'settings' && !selectedAsset ? 'active' : ''}`}
            title="Hub Settings & Theme"
            aria-label="Hub Settings & Theme"
            onClick={() => navigate({ tab: 'settings', assetId: '' })}
          >
            ⚙
          </button>
          <button type="button" class="as-btn as-btn-primary" onClick={() => void reloadProject(effectiveProject)}>
            {loading ? '…' : '↻ Reload'}
          </button>
        </div>
      </header>

      {wtArgsOpen && activeWorktree && !activeWorktree.isMain && (activeWorktree.resolvedArgs?.length ?? 0) > 0 && (
        <div
          class="as-toolbar"
          style="padding:6px 14px;border-bottom:1px solid var(--border);background:var(--surface);flex-wrap:wrap;gap:10px"
        >
          <span class="as-pill as-pill-gold as-mono">wt: {activeWorktree.id}</span>
          {(activeWorktree.resolvedArgs ?? []).map((arg) => (
            <label key={arg.key} style="display:inline-flex;align-items:center;gap:6px;font-size:12px">
              <strong>{arg.label}:</strong>
              {arg.kind === 'choice' ? (
                <select
                  class="as-select"
                  disabled={wtBusy}
                  value={arg.value}
                  onChange={async (e) => {
                    const nextVal = (e.target as HTMLSelectElement).value;
                    setWtBusy(true);
                    try {
                      await apiJson(`${apiBase(route.project)}/worktrees/${encodeURIComponent(activeWorktree.id)}/configure`, {
                        method: 'POST',
                        body: JSON.stringify({ overrides: { ...(activeWorktree.overrides ?? {}), [arg.key]: nextVal } }),
                      });
                      await refreshWorktrees(route.project);
                      showToast(`Updated ${arg.label} -> ${nextVal}`);
                    } catch (err) {
                      showToast(`Configure failed: ${err instanceof Error ? err.message : String(err)}`);
                    } finally {
                      setWtBusy(false);
                    }
                  }}
                >
                  {(arg.choices ?? []).map((ch) => (
                    <option key={ch.id} value={ch.id}>
                      {ch.label || ch.id}
                    </option>
                  ))}
                </select>
              ) : (
                <select
                  class="as-select"
                  disabled={wtBusy}
                  value={arg.resolved}
                  onChange={async (e) => {
                    const nextPath = (e.target as HTMLSelectElement).value;
                    setWtBusy(true);
                    try {
                      await apiJson(`${apiBase(route.project)}/worktrees/${encodeURIComponent(activeWorktree.id)}/configure`, {
                        method: 'POST',
                        body: JSON.stringify({ overrides: { ...(activeWorktree.overrides ?? {}), [arg.key]: nextPath } }),
                      });
                      await refreshWorktrees(route.project);
                      showToast(`Updated ${arg.label}`);
                    } catch (err) {
                      showToast(`Configure failed: ${err instanceof Error ? err.message : String(err)}`);
                    } finally {
                      setWtBusy(false);
                    }
                  }}
                >
                  {(arg.candidates ?? []).map((c) => (
                    <option key={c.path} value={c.path}>
                      {c.label}
                    </option>
                  ))}
                  {arg.resolved && !(arg.candidates ?? []).some((c) => c.path === arg.resolved) && (
                    <option value={arg.resolved}>
                      {arg.resolved} ({arg.source})
                    </option>
                  )}
                </select>
              )}
              <span class={`as-pill ${arg.exists ? 'as-pill-ok' : 'as-pill-warn'} as-mono`} title={arg.resolved}>
                {arg.source || 'default'}
              </span>
            </label>
          ))}
        </div>
      )}

      <div class={`as-body ${sidebarOpen ? 'sidebar-open' : 'sidebar-collapsed'}`}>
        {isNarrowViewport && sidebarOpen && (
          <div class="as-sidebar-backdrop" onClick={() => setSidebarOpen(false)} aria-hidden="true" />
        )}
        <aside class={`as-sidebar ${sidebarOpen ? 'open' : 'collapsed'}`} aria-hidden={!sidebarOpen}>
          <div class="as-sidebar-drawer-head">
            <span>Navigation</span>
            <button type="button" class="as-icon-btn" title="Close sidebar" onClick={() => setSidebarOpen(false)}>
              ✕
            </button>
          </div>
          {(docsEnabled || tasksEnabled || showHubTab) && (
            <>
              <div class="as-nav-section">Project</div>
              {showHubTab && (
                <button
                  type="button"
                  class={`as-nav-item ${route.tab === 'hub' && !selectedAsset ? 'active' : ''}`}
                  onClick={() => navigateFromSidebar({ tab: 'hub', assetId: '' })}
                >
                  <span class="as-nav-left">
                    <span class="as-nav-thumb">🌐</span>
                    <span class="as-nav-label">Hub Overview</span>
                  </span>
                  <span class="as-badge">{projectsMeta?.projects.length ?? 0}</span>
                </button>
              )}
              <button
                type="button"
                class={`as-nav-item ${route.tab === 'overview' && !selectedAsset ? 'active' : ''}`}
                onClick={() => navigateFromSidebar({ tab: 'overview', assetId: '' })}
              >
                <span class="as-nav-left">
                  <span class="as-nav-thumb">🏠</span>
                  <span class="as-nav-label">Overview</span>
                </span>
              </button>
              {tasksEnabled && (
                <button
                  type="button"
                  class={`as-nav-item ${route.tab === 'tasks' && !selectedAsset ? 'active' : ''}`}
                  onClick={() => navigateFromSidebar({ tab: 'tasks', assetId: '' })}
                >
                  <span class="as-nav-left">
                    <span class="as-nav-thumb">☑</span>
                    <span class="as-nav-label">Tasks</span>
                  </span>
                  {(taskCounts?.open ?? 0) > 0 && <span class="as-badge">{taskCounts!.open}</span>}
                </button>
              )}
              {docsEnabled && (
                <button
                  type="button"
                  class={`as-nav-item ${route.tab === 'docs' && !selectedAsset ? 'active' : ''}`}
                  onClick={() => navigateFromSidebar({ tab: 'docs', assetId: '' })}
                >
                  <span class="as-nav-left">
                    <span class="as-nav-thumb">📄</span>
                    <span class="as-nav-label">Docs</span>
                  </span>
                  {docsTotal > 0 && <span class="as-badge">{docsTotal}</span>}
                </button>
              )}
              <button
                type="button"
                class={`as-nav-item ${route.tab === 'councils' && !selectedAsset ? 'active' : ''}`}
                onClick={() => navigateFromSidebar({ tab: 'councils', assetId: '' })}
              >
                <span class="as-nav-left">
                  <span class="as-nav-thumb">⚖</span>
                  <span class="as-nav-label">Councils</span>
                </span>
              </button>
            </>
          )}
          <div class="as-nav-section">Asset Categories</div>
          <button
            type="button"
            class={`as-nav-item ${route.tab === 'catalog' && route.category === 'all' && !selectedAsset ? 'active' : ''}`}
            onClick={() => navigateFromSidebar({ tab: 'catalog', category: 'all', assetId: '' })}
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
                onClick={() => navigateFromSidebar({ tab: 'catalog', category: cat.id, assetId: '' })}
              >
                <span class="as-nav-left">
                  <span class="as-nav-thumb">
                    {thumb ? <img src={thumb} alt="" class={samplingClass} loading="lazy" /> : categoryIcon(cat.id)}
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
              ['editor-imggen', '🪄', 'Image Gen'],
              ['editor-parahuman', '🧍', 'Parahuman'],
              ['editor-parabot', '🤖', 'Parabot'],
              ['editor-paracritter', '🐾', 'Paracritter'],
              ['editor-motion', '🏃', 'Motion & Rigging'],
            ] as const
          ).map(([id, icon, label]) => (
            <button
              key={id}
              type="button"
              class={`as-nav-item ${!selectedAsset && route.tab === id ? 'active' : ''}`}
              onClick={() => navigateFromSidebar({ tab: id, assetId: '' })}
            >
              <span class="as-nav-left">
                <span class="as-nav-thumb">{icon}</span>
                <span class="as-nav-label">{label}</span>
              </span>
            </button>
          ))}

          {groupedSidebarDataCollections.map(([groupTitle, groupCols]) => (
            <>
              <div key={`data-hdr-${groupTitle}`} class="as-nav-section">{groupTitle}</div>
              {groupCols.map((col) => {
                const tabId = `data:${col.id}` as NavTab;
                return (
                  <button
                    key={col.id}
                    type="button"
                    class={`as-nav-item ${!selectedAsset && route.tab === tabId ? 'active' : ''}`}
                    onClick={() => navigateFromSidebar({ tab: tabId, assetId: '', dataRecord: '' })}
                  >
                    <span class="as-nav-left">
                      <span class="as-nav-thumb">{col.icon || '📋'}</span>
                      <span class="as-nav-label">{col.label || col.id}</span>
                    </span>
                  </button>
                );
              })}
            </>
          ))}

          {groupedSidebarPlugins.map(([groupTitle, groupItems]) => (
            <>
              <div key={`hdr-${groupTitle}`} class="as-nav-section">{groupTitle}</div>
              {groupItems.map((p) => {
                const tabId = `plugin:${p.id}` as NavTab;
                return (
                  <button
                    key={p.id}
                    type="button"
                    class={`as-nav-item ${!selectedAsset && route.tab === tabId ? 'active' : ''}`}
                    onClick={() => navigateFromSidebar({ tab: tabId, assetId: '', pluginView: '' })}
                  >
                    <span class="as-nav-left">
                      <span class="as-nav-thumb">{p.icon || '🧩'}</span>
                      <span class="as-nav-label">{p.tabLabel || p.label}</span>
                    </span>
                  </button>
                );
              })}
            </>
          ))}
        </aside>

        <main class="as-main">
          {error && <div class="as-error">{error}</div>}
          {!freshnessDismissed && freshnessChecks.some((c) => c.stale) && (
            <div class="as-data-banner warn" style="justify-content:space-between">
              <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                {freshnessChecks
                  .filter((c) => c.stale)
                  .map((c) => (
                    <span key={c.id} style="display:inline-flex;align-items:center;gap:6px">
                      <strong>⚠ {c.label}</strong>
                      {!c.manifestFound ? (
                        <span class="as-pill as-pill-warn">export missing</span>
                      ) : (
                        <>
                          {c.watchedCommitsSince > 0 && (
                            <span class="as-pill as-pill-warn as-mono">{c.watchedCommitsSince} generator commits behind</span>
                          )}
                          {c.dirtyNow && (
                            <span class="as-pill as-pill-warn as-mono">{c.dirtyFiles?.length ?? 1} uncommitted</span>
                          )}
                          {c.configChanged && <span class="as-pill as-pill-warn">config changed</span>}
                          {c.exporterBuilt === false && <span class="as-pill as-pill-warn">exporter unbuilt</span>}
                        </>
                      )}
                      {c.generatorNote && <span class="as-muted">{c.generatorNote}</span>}
                    </span>
                  ))}
              </div>
              <button type="button" class="as-btn as-btn-sm" onClick={() => setFreshnessDismissed(true)}>
                Dismiss
              </button>
            </div>
          )}

          {selectedAsset ? (
            <AssetDetailView
              projectId={effectiveProject}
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
              stagePrefs={stagePrefs}
              mountTextureBases={activeProjectSummary?.mountTextureBases}
              categoryTextureBases={activeProjectSummary?.categoryTextureBases}
              dataCollections={projectDataCollections}
              linkifiers={projectLinkifiers}
              tasksEnabled={tasksEnabled}
              readOnlyTasks={Boolean(activeWorktree && !activeWorktree.isMain)}
              onOpenTask={(taskId) => navigate({ tab: 'tasks', taskId, assetId: '' })}
              inspectorPlugins={(activeProjectSummary?.plugins ?? []).filter((p) => p.slots?.includes('inspector'))}
              onPluginNavigate={(pluginId, path) => navigate({ tab: `plugin:${pluginId}` as NavTab, assetId: '', pluginView: path })}
              onOpenConcept={(subject) => navigate({ tab: 'concepts', conceptSubject: subject, assetId: '', pluginView: '' })}
              onOpenPipeline={(dir) => navigate({ tab: 'pipelines', pipelineDir: dir, assetId: '', pluginView: '' })}
              onOpenDataRecord={(colId, recId) =>
                navigate({ tab: `data:${colId}` as NavTab, dataRecord: recId ?? '', assetId: '', pluginView: '' })
              }
              onOpenParahumanEditor={(dir) => {
                setParahumanEditDir(dir);
                navigate({ tab: 'editor-parahuman', assetId: '', pluginView: '' });
              }}
              onOpenEditor={(editorTab, itemId) =>
                navigate({ tab: editorTab, editorItem: itemId ?? '', assetId: '', pluginView: '' })
              }
              onUpdateStagePrefs={updateStagePrefs}
              onBack={() => navigate({ tab: 'catalog', assetId: '' })}
              onSelectCategory={(cat) => navigate({ tab: 'catalog', category: cat, assetId: '' })}
              onSelectAsset={(id) => navigate({ assetId: id })}
              onUpdateReview={(patch) => void updateReview(selectedAsset, patch)}
              onGeneratePortraitStates={(base) => void generatePortraitStates(base)}
              onOpenWorkflow={(wf, wfv) => navigate({ tab: 'editor-imggen', igTab: 'workflows', wf, wfv, assetId: '' })}
              onAnnotated={() => void reloadProject(route.project)}
              onToast={showToast}
            />
          ) : route.tab === 'hub' ? (
            <HubOverviewView
              activeProjectId={route.project}
              onOpenSettings={() => navigate({ tab: 'settings', assetId: '' })}
              onJumpProject={(projectId, tab, extra) =>
                navigate({
                  project: projectId,
                  wt: '',
                  tab,
                  assetId: '',
                  docPath: extra?.docPath ?? '',
                  taskId: extra?.taskId,
                  search: '',
                })
              }
            />
          ) : route.tab === 'crew-board' ? (() => {
            const cb = activeProjectSummary?.crewBoard;
            const activeEmbed =
              (route.crewPath && route.crewPath.startsWith('/crew-board') ? route.crewPath : '') ||
              cb?.embedPath ||
              '/crew-board/';
            const activeExternal =
              activeEmbed === cb?.boardEmbedPath && cb?.boardExternalUrl
                ? cb.boardExternalUrl
                : activeEmbed === cb?.threadEmbedPath && cb?.threadExternalUrl
                  ? cb.threadExternalUrl
                  : cb?.externalUrl || 'https://board.dragonden.stream/';
            return (
              <section class="as-crew-board-view">
                <div class="as-crew-board-bar">
                  <div class="as-btn-row">
                    <strong>💬 Crew Board</strong>
                    {cb?.boardEmbedPath && (
                      <button
                        type="button"
                        class={`as-btn as-btn-sm ${activeEmbed === cb.boardEmbedPath ? 'as-btn-primary' : ''}`}
                        onClick={() => navigate({ tab: 'crew-board', crewPath: cb.boardEmbedPath, assetId: '' })}
                      >
                        Board: {cb.board}
                      </button>
                    )}
                    {cb?.threadEmbedPath && (
                      <button
                        type="button"
                        class={`as-btn as-btn-sm ${activeEmbed === cb.threadEmbedPath ? 'as-btn-primary' : ''}`}
                        onClick={() => navigate({ tab: 'crew-board', crewPath: cb.threadEmbedPath, assetId: '' })}
                      >
                        🧵 Thread
                      </button>
                    )}
                    {cb?.feedbackEmbedPath && cb.feedbackThread && cb.feedbackThread !== cb.thread && (
                      <button
                        type="button"
                        class={`as-btn as-btn-sm ${activeEmbed === cb.feedbackEmbedPath ? 'as-btn-primary' : ''}`}
                        onClick={() => navigate({ tab: 'crew-board', crewPath: cb.feedbackEmbedPath, assetId: '' })}
                      >
                        📝 Feedback
                      </button>
                    )}
                    <button
                      type="button"
                      class={`as-btn as-btn-sm ${activeEmbed === '/crew-board/' ? 'as-btn-primary' : ''}`}
                      onClick={() => navigate({ tab: 'crew-board', crewPath: '/crew-board/', assetId: '' })}
                    >
                      All Boards
                    </button>
                  </div>
                  <div class="as-btn-row">
                    <button
                      type="button"
                      class="as-btn as-btn-sm"
                      onClick={() => setCrewFrameNonce((n) => n + 1)}
                    >
                      ↻ Reload
                    </button>
                    <a
                      class="as-btn as-btn-sm"
                      href={activeExternal}
                      target="_blank"
                      rel="noreferrer"
                      style="text-decoration:none"
                    >
                      Open ↗
                    </a>
                  </div>
                </div>
                <iframe
                  key={`${activeEmbed}#${crewFrameNonce}`}
                  src={activeEmbed}
                  title="Crew Board"
                  class="as-crew-board-frame"
                />
              </section>
            );
          })() : route.tab === 'settings' ? (
            <HubSettingsView
              hubThemeDefault={projectsMeta?.hubTheme}
              onJumpProject={(projectId, tab = 'overview') =>
                navigate({
                  project: projectId,
                  wt: '',
                  tab,
                  assetId: '',
                  search: '',
                })
              }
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

              <ProjectHomeSection
                projectId={effectiveProject}
                linkifiers={projectLinkifiers}
                crewBoard={activeProjectSummary?.crewBoard}
                onOpenCrewBoard={(crewPath) =>
                  navigate({ tab: 'crew-board', crewPath: crewPath ?? '', assetId: '' })
                }
                onOpenTasks={(taskId) => navigate({ tab: 'tasks', taskId, assetId: '' })}
                onOpenDocs={(docPath) => navigate({ tab: 'docs', docPath: docPath ?? '', assetId: '' })}
                onOpenAsset={(assetId) => navigate({ assetId })}
                onToast={showToast}
              />

              <div class="as-stats-grid">
                <button
                  type="button"
                  class="as-stat-card as-stat-card-btn"
                  onClick={() => navigate({ tab: 'catalog', category: 'all', reviewFilter: 'all', assetId: '' })}
                >
                  <div class="as-stat-val">{records.length}</div>
                  <div class="as-stat-lbl">Cataloged Assets</div>
                </button>
                <button
                  type="button"
                  class="as-stat-card as-stat-card-btn"
                  onClick={() => navigate({ tab: 'catalog', category: 'all', reviewFilter: 'approved', assetId: '' })}
                >
                  <div class="as-stat-val" style="color:var(--teal)">{approvedCount}</div>
                  <div class="as-stat-lbl">Approved</div>
                </button>
                <button
                  type="button"
                  class="as-stat-card as-stat-card-btn"
                  onClick={() => navigate({ tab: 'catalog', category: 'all', reviewFilter: 'needs-fix', assetId: '' })}
                >
                  <div class="as-stat-val" style="color:var(--red)">{needsFixCount}</div>
                  <div class="as-stat-lbl">Needs Fix</div>
                </button>
                <button
                  type="button"
                  class="as-stat-card as-stat-card-btn"
                  onClick={() => navigate({ tab: 'catalog', category: 'all', reviewFilter: 'stale', assetId: '' })}
                >
                  <div class="as-stat-val" style="color:var(--amber)">{staleCount}</div>
                  <div class="as-stat-lbl">Needs Re-Review</div>
                </button>
                <button
                  type="button"
                  class="as-stat-card as-stat-card-btn"
                  onClick={() => navigate({ tab: 'reviews', assetId: '' })}
                >
                  <div class="as-stat-val" style="color:var(--gold)">{totalOpenQueue}</div>
                  <div class="as-stat-lbl">Open Review Flags</div>
                </button>
              </div>

              <div class="as-overview-tools-grid">
                <button
                  type="button"
                  class="as-overview-tool-card"
                  onClick={() => navigate({ tab: 'reviews', assetId: '' })}
                >
                  <div class="as-row-head">
                    <strong>🚩 Review Queue</strong>
                    <span class={`as-pill ${totalOpenQueue > 0 ? 'as-pill-warn' : 'as-pill-ok'}`}>
                      {totalOpenQueue > 0 ? `${totalOpenQueue} open` : 'Clear'}
                    </span>
                  </div>
                  <div class="as-muted" style="font-size:12px">
                    {openAnnCount} annotations · {openFlagCount} review flags · {needsFixCount} needs-fix
                  </div>
                </button>

                <button
                  type="button"
                  class="as-overview-tool-card"
                  onClick={() => navigate({ tab: 'concepts', assetId: '' })}
                >
                  <div class="as-row-head">
                    <strong>🖼 Concepts</strong>
                    <span class="as-pill as-pill-muted">{concepts.candidates.length} candidates</span>
                  </div>
                  <div class="as-muted" style="font-size:12px">
                    {concepts.approvals.length} approved views across concept subjects
                  </div>
                </button>

                <button
                  type="button"
                  class="as-overview-tool-card"
                  onClick={() => navigate({ tab: 'provenance', assetId: '' })}
                >
                  <div class="as-row-head">
                    <strong>🔍 Provenance &amp; Coverage</strong>
                    <span
                      class={`as-pill ${
                        (data?.catalog.provenance.danglingPaths.length ?? 0) > 0 ||
                        (data?.catalog.provenance.unprovenanced.length ?? 0) > 0
                          ? 'as-pill-warn'
                          : 'as-pill-ok'
                      }`}
                    >
                      {(data?.catalog.provenance.danglingPaths.length ?? 0) > 0
                        ? `${data!.catalog.provenance.danglingPaths.length} dangling`
                        : (data?.catalog.provenance.unprovenanced.length ?? 0) > 0
                          ? `${data!.catalog.provenance.unprovenanced.length} unprovenanced`
                          : 'Clean'}
                    </span>
                  </div>
                  <div class="as-muted" style="font-size:12px">
                    {data?.catalog.provenance.sourceFiles.length ?? 0} provenance manifests tracked
                  </div>
                </button>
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
                    onClick={() => updateStagePrefs((p) => ({ ...p, image: { ...p.image, pixelated: !pixelated } }))}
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
                    const meshFile = thumb ? undefined : recordMeshFile(rec);
                    const assetEd = resolveAssetEditor(rec);
                    return (
                      <div
                        key={rec.id}
                        class={`as-asset-card ${reviewCardClass(rev)}`}
                        onClick={() => {
                          if (assetEd) {
                            navigate({ tab: assetEd.tab, editorItem: assetEd.itemId, assetId: '' });
                          } else {
                            navigate({ tab: 'catalog', assetId: rec.id });
                          }
                        }}
                      >
                        <div class="as-card-stage">
                          <div class="as-stage-badges">
                            <span class="as-chip">{assetEd ? 'edit ↗' : rec.kind}</span>
                            <div style="display:flex;gap:4px">
                              {rec.runtimeFiles.length > 1 && <span class="as-chip">{rec.runtimeFiles.length}f</span>}
                              {rev?.stale && <span class="as-chip as-chip-warn">stale</span>}
                              {!rev?.stale && rev?.rating === 'good' && <span class="as-chip as-chip-ok">good</span>}
                              {!rev?.stale && rev?.rating === 'bad' && <span class="as-chip as-chip-err">fix</span>}
                            </div>
                          </div>
                          {thumb ? (
                            <img src={thumb} alt={rec.name} class={samplingClass} loading="lazy" />
                          ) : meshFile ? (
                            <MeshThumb
                              projectId={route.project}
                              file={meshFile}
                              textureBase={
                                activeProjectSummary?.categoryTextureBases?.[rec.category] ||
                                (meshFile.mount ? activeProjectSummary?.mountTextureBases?.[meshFile.mount] : undefined)
                              }
                              alt={rec.name}
                              fallback={
                                <div class="as-stage-glyph">
                                  {kindGlyph(rec.kind)}
                                  <span>{rec.kind}</span>
                                </div>
                              }
                            />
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
          ) : route.tab === 'tasks' ? (
            <TasksView
              projectId={effectiveProject}
              readOnly={Boolean(activeWorktree && !activeWorktree.isMain)}
              crewEnabled={Boolean(activeProjectSummary?.crewEnabled)}
              selectedTaskId={route.taskId}
              allRecords={records}
              reviews={reviews}
              linkifiers={projectLinkifiers}
              onSelectTask={(taskId) => navigate({ tab: 'tasks', taskId, assetId: '' })}
              onOpenAsset={(assetId) => navigate({ assetId })}
              onOpenDoc={(docPath) => navigate({ tab: 'docs', docPath, assetId: '' })}
              onOpenBatch={(batchId) => navigate({ tab: 'feed', batchId, assetId: '' })}
              onCountsChange={(counts) => {
                setTaskCounts(counts);
              }}
              onToast={showToast}
            />
          ) : route.tab === 'docs' ? (
            <DocsView
              projectId={effectiveProject}
              selectedDocPath={route.docPath ?? ''}
              allRecords={records}
              reviews={reviews}
              linkifiers={projectLinkifiers}
              onSelectDoc={(docPath) => navigate({ tab: 'docs', docPath, assetId: '' })}
              onOpenAsset={(assetId) => navigate({ assetId })}
              onOpenTask={tasksEnabled ? (taskId) => navigate({ tab: 'tasks', taskId, assetId: '' }) : undefined}
              onOpenImageGen={(wf) => navigate({ tab: 'editor-imggen', igTab: 'workflows', wf: wf ?? '', assetId: '' })}
              onRunCouncil={(docPath) => {
                setCouncilSeedDoc(docPath);
                navigate({ tab: 'councils', assetId: '' });
              }}
              onDocsCountChange={(total) => {
                setDocsTotal(total);
              }}
              onToast={showToast}
            />
          ) : route.tab === 'councils' ? (
            <CouncilsView
              projectId={effectiveProject}
              selectedCouncilId={route.councilId ?? ''}
              seedDocPath={councilSeedDoc}
              tasksEnabled={tasksEnabled}
              linkifiers={projectLinkifiers}
              onSelectCouncil={(councilId) => navigate({ tab: 'councils', councilId, assetId: '' })}
              onConsumeSeedDoc={() => setCouncilSeedDoc('')}
              onOpenDoc={(docPath) => navigate({ tab: 'docs', docPath, assetId: '' })}
              onOpenAsset={(assetId) => navigate({ assetId })}
              onOpenTask={tasksEnabled ? (taskId) => navigate({ tab: 'tasks', taskId, assetId: '' }) : undefined}
              onToast={showToast}
            />
          ) : route.tab === 'feed' ? (
            <FeedReviewView
              projectId={route.project}
              selectedBatchId={route.batchId}
              onSelectBatch={(batchId) => navigate({ tab: 'feed', batchId, assetId: '' })}
              onToast={showToast}
            />
          ) : route.tab === 'pipelines' ? (
            <PipelinesView
              projectId={route.project}
              initialDir={route.pipelineDir ?? ''}
              onSelectDir={(dir) => navigate({ pipelineDir: dir }, { replace: true })}
              onToast={showToast}
            />
          ) : route.tab === 'concepts' ? (
            <ConceptsView
              projectId={route.project}
              candidates={concepts.candidates}
              approvals={concepts.approvals}
              subjectFilter={route.conceptSubject ?? ''}
              onChangeSubject={(subject) => navigate({ conceptSubject: subject }, { replace: true })}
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
              {nonCatalogReviews.length > 0 && (
                <div class="as-panel">
                  <h3>Domain &amp; Plugin Reviews (Non-Catalog Subjects · {nonCatalogReviews.length})</h3>
                  <div class="as-list">
                    {nonCatalogReviews.map((rev) => {
                      const targetPlugin =
                        tabPlugins.find((p) => p.id === rev.scope) ||
                        (rev.scope === 'golden' ? tabPlugins.find((p) => p.id === 'world' || p.id === 'atlas') : undefined);
                      return (
                        <div key={`${rev.scope}/${rev.assetId}`} class="as-list-row">
                          <div>
                            <span class="as-pill as-pill-muted">{rev.scope}</span>{' '}
                            <strong class="as-mono">{rev.assetId}</strong>{' '}
                            {rev.rating === 'good' && <span class="as-pill as-pill-ok">good</span>}
                            {rev.rating === 'maybe' && <span class="as-pill as-pill-gold">maybe</span>}
                            {rev.rating === 'bad' && <span class="as-pill as-pill-err">fix</span>}
                            {rev.marked && <span class="as-pill as-pill-gold">★ marked</span>}
                            {rev.stale && <span class="as-pill as-pill-warn">stale</span>}
                            {rev.note && <span style="margin-left:6px">{rev.note}</span>}
                            <div class="as-muted as-mono" style="font-size:10.5px;margin-top:2px">
                              {rev.contentHash ? `rev ${rev.contentHash.slice(0, 12)}` : ''} {rev.updatedAt ? `· ${rev.updatedAt}` : ''}
                            </div>
                          </div>
                          {targetPlugin && (
                            <button
                              type="button"
                              class="as-btn as-btn-sm"
                              onClick={() => navigate({ tab: `plugin:${targetPlugin.id}` as NavTab, assetId: '', pluginView: '' })}
                            >
                              Open {targetPlugin.tabLabel || targetPlugin.label} →
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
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
            <div class="as-editor-context-wrap">
              <div class="as-editor-context-bar">
                <button type="button" class="as-btn as-btn-sm" onClick={() => navigate({ tab: 'catalog', category: 'sound-banks', assetId: '' })}>
                  ← Sound Banks
                </button>
                {route.editorItem && <span class="as-mono as-muted">{route.editorItem}</span>}
              </div>
              <SoundBankStudioView projectId={route.project} initialId={route.editorItem} onToast={showToast} />
            </div>
          ) : route.tab === 'editor-vignette' ? (
            <div class="as-editor-context-wrap">
              <div class="as-editor-context-bar">
                <button type="button" class="as-btn as-btn-sm" onClick={() => navigate({ tab: 'catalog', category: 'vignettes', assetId: '' })}>
                  ← Vignettes
                </button>
                {route.editorItem && <span class="as-mono as-muted">{route.editorItem}</span>}
              </div>
              <VignetteStudioView projectId={route.project} initialId={route.editorItem} onToast={showToast} />
            </div>
          ) : route.tab === 'editor-parahuman' ? (
            <ParahumanStudioView
              projectId={route.project}
              records={records}
              initialAssetDir={parahumanEditDir}
              onOpenAsset={(assetId) => navigate({ tab: 'catalog', assetId })}
              onToast={showToast}
            />
          ) : route.tab === 'editor-parabot' ? (
            <ParabotStudioView
              projectId={route.project}
              records={records}
              onOpenAsset={(assetId) => navigate({ tab: 'catalog', assetId })}
              onToast={showToast}
            />
          ) : route.tab === 'editor-paracritter' ? (
            <ParacritterStudioView
              projectId={route.project}
              records={records}
              onOpenAsset={(assetId) => navigate({ tab: 'catalog', assetId })}
              onToast={showToast}
            />
          ) : route.tab === 'editor-mannequin' ? (
            <div class="as-editor-context-wrap">
              <div class="as-editor-context-bar">
                <button type="button" class="as-btn as-btn-sm" onClick={() => navigate({ tab: 'catalog', assetId: '' })}>
                  ← Back to Assets
                </button>
                <span class="as-muted">3D Mannequin Editor</span>
              </div>
              <div class="as-editor-fill">
                <as-mannequin-editor></as-mannequin-editor>
              </div>
            </div>
          ) : route.tab === 'editor-motion' ? (
            <MotionStudioView projectId={route.project} records={records} onToast={showToast} />
          ) : route.tab === 'editor-imggen' ? (
            <ImageGenStudioView
              projectId={route.project}
              records={records}
              subTab={route.igTab ?? 'workflows'}
              selectedWorkflowId={route.wf ?? ''}
              selectedVersionNum={route.wfv}
              selectedTrainingId={route.tr ?? ''}
              onNavigateSub={(patch) => navigate({ tab: 'editor-imggen', assetId: '', ...patch })}
              onOpenAsset={(assetId) => navigate({ tab: 'catalog', assetId })}
              onOpenBatch={(batchId) => navigate({ tab: 'feed', batchId, assetId: '' })}
              onOpenDoc={(docPath) => navigate({ tab: 'docs', docPath, assetId: '' })}
              onToast={showToast}
            />
          ) : route.tab === 'editor-prefab' ? (
            <div class="as-editor-context-wrap">
              <div class="as-editor-context-bar">
                <button type="button" class="as-btn as-btn-sm" onClick={() => navigate({ tab: 'catalog', category: 'prefabs', assetId: '' })}>
                  ← Prefabs
                </button>
                {route.editorItem && <span class="as-mono as-muted">{route.editorItem}</span>}
              </div>
              <PrefabStudioView projectId={route.project} initialId={route.editorItem} onToast={showToast} />
            </div>
          ) : route.tab === 'editor-attachment' ? (
            <div class="as-editor-context-wrap">
              <div class="as-editor-context-bar">
                <button type="button" class="as-btn as-btn-sm" onClick={() => navigate({ tab: 'catalog', category: 'attachments', assetId: '' })}>
                  ← Socket Attachments
                </button>
                {route.editorItem && <span class="as-mono as-muted">{route.editorItem}</span>}
              </div>
              <AttachmentStudioView projectId={route.project} records={records} initialId={route.editorItem} onToast={showToast} />
            </div>
          ) : (route.tab === 'playtest' || (playtestEnabled && route.tab === 'plugin:rusty-tales')) && activeProjectSummary ? (
            <PlaytestView project={activeProjectSummary} onToast={showToast} />
          ) : route.tab.startsWith('plugin:') ? (
            <PluginTabView
              projectId={effectiveProject}
              plugin={activeProjectSummary?.plugins?.find((p) => `plugin:${p.id}` === route.tab)}
              pluginRoute={route.pluginView ?? ''}
              onPluginNavigate={(path, opts) => navigate({ pluginView: path }, opts)}
              onOpenPlugin={(pluginId, path, opts) =>
                navigate({ tab: `plugin:${pluginId}` as NavTab, assetId: '', pluginView: path ?? '' }, opts)
              }
              onOpenAsset={(assetId) => navigate({ tab: 'catalog', assetId, pluginView: '' })}
              onOpenConcept={(subject) => navigate({ tab: 'concepts', conceptSubject: subject, assetId: '', pluginView: '' })}
              onOpenPipeline={(dir) => navigate({ tab: 'pipelines', pipelineDir: dir, assetId: '', pluginView: '' })}
              onOpenDataRecord={(colId, recId) =>
                navigate({ tab: `data:${colId}` as NavTab, dataRecord: recId ?? '', assetId: '', pluginView: '' })
              }
              onReloadManifest={() => reloadManifestForProject(route.project)}
              onToast={showToast}
            />
          ) : route.tab.startsWith('data:') ? (
            <DataEditorView
              projectId={effectiveProject}
              collectionId={route.tab.slice('data:'.length)}
              selectedRecordId={route.dataRecord ?? ''}
              catalogRecords={records}
              linkifiers={projectLinkifiers}
              onSelectRecord={(recId, opts) => navigate({ dataRecord: recId }, opts)}
              onOpenAsset={(assetId) => navigate({ tab: 'catalog', assetId })}
              onOpenConcept={(subject) => navigate({ tab: 'concepts', conceptSubject: subject, assetId: '' })}
              onOpenPipeline={(dir) => navigate({ tab: 'pipelines', pipelineDir: dir, assetId: '' })}
              onOpenEditor={(editorId) => {
                const tabId = (editorId.startsWith('editor-') ? editorId : `editor-${editorId}`) as NavTab;
                navigate({ tab: tabId, assetId: '' });
              }}
              onOpenPlugin={(pluginId, path) =>
                navigate({ tab: `plugin:${pluginId}` as NavTab, pluginView: path ?? '', assetId: '' })
              }
              onOpenDataRecord={(colId, recId) =>
                navigate({ tab: `data:${colId}` as NavTab, dataRecord: recId ?? '', assetId: '' })
              }
              onToast={showToast}
            />
          ) : (
            <div class="as-editor-context-wrap">
              <div class="as-editor-context-bar">
                <button type="button" class="as-btn as-btn-sm" onClick={() => navigate({ tab: 'catalog', category: 'fx', assetId: '' })}>
                  ← Spell &amp; Combat FX
                </button>
                {route.editorItem && <span class="as-mono as-muted">{route.editorItem}</span>}
              </div>
              <FxStudioView projectId={route.project} liveStagePluginId={liveStagePluginId} initialId={route.editorItem} onToast={showToast} />
            </div>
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
  stagePrefs,
  mountTextureBases,
  categoryTextureBases,
  dataCollections,
  linkifiers,
  tasksEnabled,
  readOnlyTasks,
  onOpenTask,
  inspectorPlugins,
  onPluginNavigate,
  onOpenConcept,
  onOpenPipeline,
  onOpenDataRecord,
  onOpenParahumanEditor,
  onOpenEditor,
  onUpdateStagePrefs,
  onBack,
  onSelectCategory,
  onSelectAsset,
  onUpdateReview,
  onGeneratePortraitStates,
  onOpenWorkflow,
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
  stagePrefs: StagePrefs;
  mountTextureBases?: Record<string, string>;
  categoryTextureBases?: Record<string, string>;
  dataCollections?: DataCollectionConfig[];
  linkifiers?: LinkifierRule[];
  tasksEnabled?: boolean;
  readOnlyTasks?: boolean;
  onOpenTask?: (taskId: number) => void;
  inspectorPlugins: Array<{ id: string; label: string; uiModule?: string; slots?: string[] }>;
  onPluginNavigate: (pluginId: string, path: string) => void;
  onOpenConcept?: (subject: string) => void;
  onOpenPipeline?: (dir: string) => void;
  onOpenDataRecord?: (collectionId: string, recordId?: string) => void;
  onOpenParahumanEditor?: (dir: string) => void;
  onOpenEditor?: (editorTab: NavTab, itemId?: string) => void;
  onUpdateStagePrefs: (updater: (prev: StagePrefs) => StagePrefs) => void;
  onBack: () => void;
  onSelectCategory: (cat: string) => void;
  onSelectAsset: (id: string) => void;
  onUpdateReview: (patch: Partial<ReviewItem>) => void;
  onGeneratePortraitStates: (base: AssetRecord) => void;
  onOpenWorkflow: (wfId: string, version?: number) => void;
  onAnnotated: () => void;
  onToast: (msg: string) => void;
}) {
  const stageRef = useRef<HTMLDivElement>(null);
  const meshElRef = useRef<AsMeshViewerElement | null>(null);
  const vdtmElRef = useRef<AsVdtmViewerElement | null>(null);
  const splatElRef = useRef<AsSplatViewerElement | null>(null);
  const [note, setNote] = useState(review?.note ?? '');
  const [activeFile, setActiveFile] = useState<AssetFile | undefined>(record.primaryFile);
  const parahumanDir = useMemo(() => findParahumanAssetDir(record), [record]);
  const hasBaked3D =
    record.primaryFile?.kind === 'mesh' ||
    record.primaryFile?.kind === 'vdtm' ||
    record.primaryFile?.kind === 'splat';
  const isParahumanPrimary = Boolean(parahumanDir && !hasBaked3D);
  const [liveParahuman, setLiveParahuman] = useState(isParahumanPrimary);
  useEffect(() => {
    setLiveParahuman(isParahumanPrimary);
  }, [record.id, isParahumanPrimary]);
  const [pairedQuery, setPairedQuery] = useState('');
  const [pairedLimit, setPairedLimit] = useState(40);
  const [editOps, setEditOps] = useState<Array<{ id: string; type: string; enabled?: boolean; note?: string }>>([]);
  const [paintBusy, setPaintBusy] = useState(false);
  const [meshRev, setMeshRev] = useState(0);
  const [imggenLinks, setImggenLinks] = useState<ImageGenLink[]>([]);
  const [imggenWorkflows, setImggenWorkflows] = useState<ImageGenWorkflowListItem[]>([]);
  const [quickLinkWf, setQuickLinkWf] = useState('');
  const [assetTasks, setAssetTasks] = useState<TaskSummary[]>([]);
  const [creatingAssetTask, setCreatingAssetTask] = useState(false);

  const loadAssetTasks = useCallback(() => {
    if (!tasksEnabled) {
      setAssetTasks([]);
      return;
    }
    void apiJson<TaskListResponse>(
      `${apiBase(projectId)}/tasks?targetKind=asset&targetRef=${encodeURIComponent(record.id)}&includeClosed=1`,
    )
      .then((res) => setAssetTasks(res.tasks ?? []))
      .catch(() => setAssetTasks([]));
  }, [projectId, record.id, tasksEnabled]);

  useEffect(() => {
    loadAssetTasks();
  }, [loadAssetTasks]);

  const promoteToTask = async (title: string, description?: string) => {
    if (!tasksEnabled || readOnlyTasks || creatingAssetTask) return;
    setCreatingAssetTask(true);
    try {
      const created = await apiJson<TaskDetail>(`${apiBase(projectId)}/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title,
          description: description || undefined,
          status: 'planned',
          priority: 2,
          tags: [record.category],
          links: [{ targetKind: 'asset', targetRef: record.id, label: record.name }],
        }),
      });
      onToast(`Created task #${created.id}`);
      loadAssetTasks();
    } catch (e) {
      onToast(`Create task failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setCreatingAssetTask(false);
    }
  };

  // Live metadata emitted by the active 3D viewer's `as:ready` event
  const [viewerStatus, setViewerStatus] = useState<string>('');
  const [viewerClips, setViewerClips] = useState<Array<{ id: string; label: string }>>([]);
  const [viewerClip, setViewerClip] = useState<string>('');
  const [viewerVariants, setViewerVariants] = useState<string[]>([]);
  const [viewerVariant, setViewerVariant] = useState<string>('');

  const imageMode = stagePrefs.image.mode;
  const spriteFrameSize = stagePrefs.image.spriteFrameSize;
  const paintMode = stagePrefs.review.paintMode;
  const brushRadius = stagePrefs.review.brushRadius;
  const setImageMode = (mode: 'auto' | 'static') =>
    onUpdateStagePrefs((p) => ({ ...p, image: { ...p.image, mode } }));
  const setSpriteFrameSize = (sz: number) =>
    onUpdateStagePrefs((p) => ({ ...p, image: { ...p.image, spriteFrameSize: sz } }));
  const setPaintMode = (mode: ReviewPaintMode) =>
    onUpdateStagePrefs((p) => ({ ...p, review: { ...p.review, paintMode: mode } }));
  const setBrushRadius = (r: number) =>
    onUpdateStagePrefs((p) => ({ ...p, review: { ...p.review, brushRadius: r } }));

  useEffect(() => {
    setNote(review?.note ?? '');
    setActiveFile(record.primaryFile);
    setPairedQuery('');
    setPairedLimit(40);
    setMeshRev(0);
    setViewerStatus('');
    setViewerClips([]);
    setViewerClip('');
    setViewerVariants([]);
    setViewerVariant('');
  }, [record.id, review?.note]);

  useEffect(() => {
    let alive = true;
    const qs = new URLSearchParams({ assetId: record.id });
    if (record.primaryFile?.path) qs.set('path', record.primaryFile.path);
    if (record.primaryFile?.sha256) qs.set('sha256', record.primaryFile.sha256);
    Promise.all([
      apiJson<{ links: ImageGenLink[] }>(`${apiBase(projectId)}/imggen/links/by-asset?${qs.toString()}`).catch(() => ({ links: [] })),
      apiJson<{ workflows: ImageGenWorkflowListItem[] }>(`${apiBase(projectId)}/imggen/workflows`).catch(() => ({ workflows: [] })),
    ]).then(([lRes, wRes]) => {
      if (!alive) return;
      setImggenLinks(lRes.links ?? []);
      setImggenWorkflows(wRes.workflows ?? []);
      if ((wRes.workflows?.length ?? 0) > 0) {
        setQuickLinkWf((prev) => prev || wRes.workflows[0].id);
      }
    });
    return () => {
      alive = false;
    };
  }, [projectId, record.id, record.primaryFile?.path, record.primaryFile?.sha256]);

  const currentFile = activeFile ?? record.primaryFile;
  const currentUrl = currentFile ? mediaUrl(projectId, currentFile) : '';
  const currentKind = currentFile?.kind ?? record.kind;
  const meshDisplayUrl = currentUrl && meshRev > 0 ? `${currentUrl}${currentUrl.includes('?') ? '&' : '?'}v=${meshRev}` : currentUrl;

  useEffect(() => {
    meshElRef.current?.viewport?.setPaintMode(paintMode);
  }, [paintMode, currentKind, meshDisplayUrl]);

  useEffect(() => {
    meshElRef.current?.viewport?.setBrushRadius(brushRadius);
  }, [brushRadius, currentKind, meshDisplayUrl]);

  // Listen to `as:ready` / `as:error` from the mounted 3D viewer and re-apply persisted session prefs.
  useEffect(() => {
    setViewerStatus('');
    setViewerClips([]);
    setViewerClip('');
    setViewerVariants([]);
    setViewerVariant('');

    if (currentKind === 'mesh') {
      const el = meshElRef.current;
      if (!el) return;
      const onReady = (ev: Event) => {
        const info = (ev as CustomEvent<{ triangles?: number; vertices?: number; clips?: string[] }>).detail;
        if (info) {
          setViewerStatus(`${(info.triangles ?? 0).toLocaleString()} tris · ${(info.vertices ?? 0).toLocaleString()} verts`);
          const clips = (info.clips ?? []).map((c) => ({ id: c, label: c }));
          setViewerClips(clips);
          setViewerClip(clips[0]?.id ?? '');
        }
        const vp = el.viewport;
        if (vp) {
          vp.setWireframe(stagePrefs.mesh.wireframe);
          vp.setGrid(stagePrefs.mesh.grid);
          vp.setAutoRotate(stagePrefs.mesh.autoRotate);
          vp.setProjection(stagePrefs.mesh.ortho ? 'ortho' : 'perspective');
          vp.setTextureFilter(stagePrefs.mesh.textureFilter);
          vp.setShadingMode(stagePrefs.mesh.shading);
          vp.setPixelScale(stagePrefs.mesh.pixelScale);
          if (stagePrefs.mesh.cameraPreset) {
            vp.applyPreset(stagePrefs.mesh.cameraPreset as CameraPresetName);
          }
          vp.setPaintMode(stagePrefs.review.paintMode);
          vp.setBrushRadius(stagePrefs.review.brushRadius);
        }
      };
      const onErr = (ev: Event) => {
        const detail = (ev as CustomEvent<{ message?: string }>).detail;
        setViewerStatus(detail?.message ? `Error: ${detail.message}` : 'Error');
      };
      el.addEventListener('as:ready', onReady);
      el.addEventListener('as:error', onErr);
      return () => {
        el.removeEventListener('as:ready', onReady);
        el.removeEventListener('as:error', onErr);
      };
    }

    if (currentKind === 'vdtm') {
      const el = vdtmElRef.current;
      if (!el) return;
      const onReady = (ev: Event) => {
        const info = (ev as CustomEvent<{ name?: string; bones?: number; vramBytes?: number; clips?: string[] }>).detail;
        if (info) {
          const mb = ((info.vramBytes ?? 0) / (1024 * 1024)).toFixed(1);
          setViewerStatus(`${info.name ?? record.name} · ${info.bones ?? 0} bones · ${mb} MB`);
          const clips = (info.clips?.length ? ['rest', ...info.clips] : []).map((c) => ({ id: c, label: c }));
          setViewerClips(clips);
          setViewerClip(clips[0]?.id ?? '');
        }
        const vp = el.viewport;
        if (vp) {
          vp.setShowBones(stagePrefs.vdtm.bones);
          vp.setPixelTexels(stagePrefs.vdtm.pixel);
          vp.setAutoOrbit(stagePrefs.vdtm.autoOrbit);
          vp.setPlaying?.(stagePrefs.vdtm.playing);
          if (stagePrefs.vdtm.cameraPreset) {
            vp.applyPreset(stagePrefs.vdtm.cameraPreset as CameraPresetName);
          }
        }
      };
      const onErr = (ev: Event) => {
        const detail = (ev as CustomEvent<{ message?: string }>).detail;
        setViewerStatus(detail?.message ? `Error: ${detail.message}` : 'Error');
      };
      el.addEventListener('as:ready', onReady);
      el.addEventListener('as:error', onErr);
      return () => {
        el.removeEventListener('as:ready', onReady);
        el.removeEventListener('as:error', onErr);
      };
    }

    if (currentKind === 'splat') {
      const el = splatElRef.current;
      if (!el) return;
      const onReady = (ev: Event) => {
        const info = (ev as CustomEvent<{ joints?: number; clips?: Array<{ id: string; label?: string; name?: string }>; variants?: string[] }>).detail;
        if (info) {
          setViewerStatus(`${info.joints ?? 0} bones`);
          const seen = new Set<string>();
          const clips: Array<{ id: string; label: string }> = [];
          for (const c of info.clips ?? []) {
            if (seen.has(c.id)) continue;
            seen.add(c.id);
            clips.push({ id: c.id, label: c.label || c.name || c.id });
          }
          if (!seen.has('rest')) clips.push({ id: 'rest', label: 'Rest' });
          setViewerClips(clips);
          const pb = el.viewport?.getPlayback?.() as { clip?: string } | null;
          setViewerClip(pb?.clip || clips[0]?.id || 'rest');
          setViewerVariants(info.variants ?? []);
          setViewerVariant('');
        }
        const vp = el.viewport;
        if (vp) {
          vp.setShowBones(stagePrefs.splat.bones);
          vp.setPlaying?.(stagePrefs.splat.playing);
        }
      };
      const onErr = (ev: Event) => {
        const detail = (ev as CustomEvent<{ message?: string }>).detail;
        setViewerStatus(detail?.message ? `Error: ${detail.message}` : 'Error');
      };
      el.addEventListener('as:ready', onReady);
      el.addEventListener('as:error', onErr);
      return () => {
        el.removeEventListener('as:ready', onReady);
        el.removeEventListener('as:error', onErr);
      };
    }
  }, [currentKind, currentUrl, meshRev]);

  const [meshLoadersReady, setMeshLoadersReady] = useState<boolean>(
    () => currentKind !== 'mesh' || !currentUrl || isBuiltinMeshPath(currentUrl),
  );
  useEffect(() => {
    if (currentKind !== 'mesh' || !currentUrl || isBuiltinMeshPath(currentUrl)) {
      setMeshLoadersReady(true);
      return;
    }
    let alive = true;
    setMeshLoadersReady(false);
    void ensureProjectMeshLoaders(projectId, currentUrl).finally(() => {
      if (alive) setMeshLoadersReady(true);
    });
    return () => {
      alive = false;
    };
  }, [projectId, currentKind, currentUrl]);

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
  const isTileset = currentKind === 'image' && (record.category === 'walls' || record.category === 'tiles' || record.category === 'tilesets' || record.category === 'textures' || record.category === 'surfaces');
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
      const lower = f.path.toLowerCase();
      const base = (lower.split('/').pop() ?? '');
      if (f.path === record.primaryFile?.path) return 0;
      if (f.kind === 'vdtm' || f.kind === 'splat') return 1;
      if (
        ['texture.png', 'texture_base.png', 'orm.png', 'texture_proof.png'].includes(base) ||
        base.endsWith('_albedo.png') ||
        base.endsWith('_diffuse.png') ||
        base.endsWith('_normal.png') ||
        base.endsWith('_roughness.png')
      ) {
        return 2;
      }
      if (
        [
          'source.png',
          'source_rgba.png',
          'contact_sheet.png',
          'front.png',
          'generation.json',
          'parahuman.json',
          'meta.json',
          'pipeline.json',
          'cloth_drape.json',
          'texture_edits.json',
        ].includes(base) ||
        base.endsWith('_showcase.png')
      ) {
        return 3;
      }
      if (f.kind === 'mesh') {
        const isIntermediate =
          base.startsWith('cloth_collider') ||
          base.startsWith('proxy') ||
          base.startsWith('bare_base_body') ||
          base.includes('_pre_') ||
          base.startsWith('raw_');
        return isIntermediate ? 9 : 4;
      }
      if (base.includes('vdtm_color') || base.includes('vdtm_face') || base.includes('vdtm_fallback') || base.includes('sheet') || base.includes('proof')) return 5;
      if (base.includes('reference') || base.includes('label_overlay') || base.includes('frames')) return 6;
      if (
        /^f\d+\.png$/i.test(base) ||
        /^v_\d+\.png$/i.test(base) ||
        /^mask_/.test(base) ||
        lower.includes('/frames/') ||
        lower.includes('/bank/') ||
        lower.includes('/bank_nb3_clay/clay/') ||
        lower.includes('/bank_nb3_clay/views/')
      ) {
        return 50;
      }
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
                  {thumb ? (
                    <img src={thumb} alt="" class={samplingClass} loading="lazy" />
                  ) : recordMeshFile(sib) ? (
                    <MeshThumb
                      projectId={projectId}
                      file={recordMeshFile(sib)!}
                      textureBase={
                        categoryTextureBases?.[sib.category] ||
                        (recordMeshFile(sib)!.mount ? mountTextureBases?.[recordMeshFile(sib)!.mount] : undefined)
                      }
                      alt=""
                      fallback={kindGlyph(sib.kind)}
                    />
                  ) : (
                    kindGlyph(sib.kind)
                  )}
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
          {(() => {
            const CAMERA_PRESET_OPTIONS: Array<{ value: string; label: string }> = [
              { value: '', label: 'Camera: Auto' },
              { value: 'front', label: 'Front' },
              { value: 'three-quarter', label: '3/4' },
              { value: 'right', label: 'Right' },
              { value: 'left', label: 'Left' },
              { value: 'back', label: 'Back' },
              { value: 'side-view', label: 'Side (Ortho)' },
              { value: 'tactical', label: 'Tactical' },
              { value: 'overhead', label: 'Overhead' },
              { value: 'head', label: 'Head' },
              { value: 'upper-body', label: 'Upper Body' },
            ];

            const surfaceTabs: StageSurfaceTab[] = [];
            const parahumanTab: StageSurfaceTab | null = parahumanDir
              ? {
                  id: 'parahuman',
                  label: 'Parahuman',
                  content: (
                    <>
                      <button
                        type="button"
                        class={`as-btn as-btn-sm ${liveParahuman ? 'as-btn-primary active' : ''}`}
                        onClick={() => setLiveParahuman((v) => !v)}
                      >
                        {liveParahuman
                          ? hasBaked3D
                            ? 'Showing Live Sliders (Switch to Baked)'
                            : 'Showing Live 3D (View Concept / Files)'
                          : hasBaked3D
                            ? '🧍 Edit Live in Stage'
                            : '🧍 View Live 3D Parahuman'}
                      </button>
                      {onOpenParahumanEditor && (
                        <button
                          type="button"
                          class="as-btn as-btn-sm"
                          onClick={() => onOpenParahumanEditor(parahumanDir)}
                        >
                          Open in Parahuman Studio ↗
                        </button>
                      )}
                      <span class="as-muted" style="font-size:11px">
                        {parahumanDir}/parahuman.json
                      </span>
                    </>
                  ),
                }
              : null;

            if (parahumanTab && liveParahuman) {
              surfaceTabs.push(parahumanTab);
            }

            if (liveParahuman && parahumanDir) {
              // Live 3D Parahuman editor owns the stage; omit the hidden file's Render tab.
            } else if (currentKind === 'mesh' && currentUrl) {
              surfaceTabs.push({
                id: 'render',
                label: 'Render',
                content: (
                  <>
                    {viewerClips.length > 0 && (
                      <select
                        class="as-select"
                        value={viewerClip}
                        aria-label="Animation clip"
                        onChange={(e) => {
                          const c = (e.target as HTMLSelectElement).value;
                          setViewerClip(c);
                          meshElRef.current?.viewport?.setClip?.(c);
                        }}
                      >
                        {viewerClips.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.label}
                          </option>
                        ))}
                      </select>
                    )}
                    <button
                      type="button"
                      class="as-btn as-btn-sm"
                      onClick={() => meshElRef.current?.viewport?.fit()}
                    >
                      Fit
                    </button>
                    <button
                      type="button"
                      class={`as-btn as-btn-sm ${stagePrefs.mesh.wireframe ? 'active' : ''}`}
                      onClick={() => {
                        const next = !stagePrefs.mesh.wireframe;
                        onUpdateStagePrefs((p) => ({ ...p, mesh: { ...p.mesh, wireframe: next } }));
                        meshElRef.current?.viewport?.setWireframe(next);
                      }}
                    >
                      Wire
                    </button>
                    <button
                      type="button"
                      class={`as-btn as-btn-sm ${stagePrefs.mesh.textureFilter === 'nearest' ? 'active' : ''}`}
                      title="Toggle Nearest (crisp pixel texels, no mipmaps) vs Linear texture filtering"
                      onClick={() => {
                        const next: MeshTextureFilter = stagePrefs.mesh.textureFilter === 'nearest' ? 'linear' : 'nearest';
                        onUpdateStagePrefs((p) => ({ ...p, mesh: { ...p.mesh, textureFilter: next } }));
                        meshElRef.current?.viewport?.setTextureFilter(next);
                      }}
                    >
                      {stagePrefs.mesh.textureFilter === 'nearest' ? 'Tex: Nearest' : 'Tex: Linear'}
                    </button>
                    <select
                      class="as-select"
                      value={stagePrefs.mesh.shading}
                      aria-label="Mesh shading mode"
                      title="Lit PBR, Unlit raw albedo (zero lighting softness), or Flat faceted shading"
                      onChange={(e) => {
                        const mode = (e.target as HTMLSelectElement).value as MeshShadingMode;
                        onUpdateStagePrefs((p) => ({ ...p, mesh: { ...p.mesh, shading: mode } }));
                        meshElRef.current?.viewport?.setShadingMode(mode);
                      }}
                    >
                      <option value="lit">Lit PBR</option>
                      <option value="unlit">Unlit Albedo</option>
                      <option value="flat">Flat Shaded</option>
                    </select>
                    <select
                      class="as-select"
                      value={String(stagePrefs.mesh.pixelScale)}
                      aria-label="Render pixel scale"
                      title="Internal viewport resolution scale for retro pixel crunch preview"
                      onChange={(e) => {
                        const scale = Number((e.target as HTMLSelectElement).value) || 1;
                        onUpdateStagePrefs((p) => ({ ...p, mesh: { ...p.mesh, pixelScale: scale } }));
                        meshElRef.current?.viewport?.setPixelScale(scale);
                      }}
                    >
                      <option value="1">1x Res</option>
                      <option value="2">2x Pixel</option>
                      <option value="3">3x Pixel</option>
                      <option value="4">4x Pixel</option>
                    </select>
                    <button
                      type="button"
                      class={`as-btn as-btn-sm ${stagePrefs.mesh.ortho ? 'active' : ''}`}
                      onClick={() => {
                        const next = !stagePrefs.mesh.ortho;
                        onUpdateStagePrefs((p) => ({ ...p, mesh: { ...p.mesh, ortho: next } }));
                        meshElRef.current?.viewport?.setProjection(next ? 'ortho' : 'perspective');
                      }}
                    >
                      Ortho
                    </button>
                    <button
                      type="button"
                      class={`as-btn as-btn-sm ${stagePrefs.mesh.grid ? 'active' : ''}`}
                      onClick={() => {
                        const next = !stagePrefs.mesh.grid;
                        onUpdateStagePrefs((p) => ({ ...p, mesh: { ...p.mesh, grid: next } }));
                        meshElRef.current?.viewport?.setGrid(next);
                      }}
                    >
                      Grid
                    </button>
                    <button
                      type="button"
                      class={`as-btn as-btn-sm ${stagePrefs.mesh.autoRotate ? 'active' : ''}`}
                      onClick={() => {
                        const next = !stagePrefs.mesh.autoRotate;
                        onUpdateStagePrefs((p) => ({ ...p, mesh: { ...p.mesh, autoRotate: next } }));
                        meshElRef.current?.viewport?.setAutoRotate(next);
                      }}
                    >
                      Spin
                    </button>
                    <select
                      class="as-select"
                      value={stagePrefs.mesh.cameraPreset}
                      aria-label="Camera preset"
                      onChange={(e) => {
                        const preset = (e.target as HTMLSelectElement).value;
                        onUpdateStagePrefs((p) => ({ ...p, mesh: { ...p.mesh, cameraPreset: preset } }));
                        if (preset) {
                          meshElRef.current?.viewport?.applyPreset(preset as CameraPresetName);
                        } else {
                          meshElRef.current?.viewport?.fit();
                        }
                      }}
                    >
                      {CAMERA_PRESET_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                    {parahumanDir && (
                      <>
                        <button
                          type="button"
                          class={`as-btn as-btn-sm ${liveParahuman ? 'as-btn-primary active' : ''}`}
                          title="Switch stage between baked GLB and live interactive Parahuman sliders"
                          onClick={() => setLiveParahuman((v) => !v)}
                        >
                          {liveParahuman ? '🧊 Baked GLB' : '🧍 Live Parahuman'}
                        </button>
                        {onOpenParahumanEditor && (
                          <button
                            type="button"
                            class="as-btn as-btn-sm"
                            title="Open this character full-screen in Parahuman Studio"
                            onClick={() => onOpenParahumanEditor(parahumanDir)}
                          >
                            Full Studio ↗
                          </button>
                        )}
                      </>
                    )}
                  </>
                ),
              });
            } else if (currentKind === 'vdtm' && currentUrl) {
              surfaceTabs.push({
                id: 'render',
                label: 'Render',
                content: (
                  <>
                    {viewerClips.length > 0 && (
                      <select
                        class="as-select"
                        value={viewerClip}
                        aria-label="VDTM clip"
                        onChange={(e) => {
                          const c = (e.target as HTMLSelectElement).value;
                          setViewerClip(c);
                          vdtmElRef.current?.viewport?.setClip?.(c);
                        }}
                      >
                        {viewerClips.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.label}
                          </option>
                        ))}
                      </select>
                    )}
                    <button
                      type="button"
                      class={`as-btn as-btn-sm ${stagePrefs.vdtm.playing ? 'active' : ''}`}
                      onClick={() => {
                        const next = !stagePrefs.vdtm.playing;
                        onUpdateStagePrefs((p) => ({ ...p, vdtm: { ...p.vdtm, playing: next } }));
                        vdtmElRef.current?.viewport?.setPlaying?.(next);
                      }}
                    >
                      {stagePrefs.vdtm.playing ? 'Pause' : 'Play'}
                    </button>
                    <button
                      type="button"
                      class="as-btn as-btn-sm"
                      onClick={() => vdtmElRef.current?.viewport?.fit()}
                    >
                      Fit
                    </button>
                    <button
                      type="button"
                      class={`as-btn as-btn-sm ${stagePrefs.vdtm.bones ? 'active' : ''}`}
                      onClick={() => {
                        const next = !stagePrefs.vdtm.bones;
                        onUpdateStagePrefs((p) => ({ ...p, vdtm: { ...p.vdtm, bones: next } }));
                        vdtmElRef.current?.viewport?.setShowBones(next);
                      }}
                    >
                      Bones
                    </button>
                    <button
                      type="button"
                      class={`as-btn as-btn-sm ${stagePrefs.vdtm.pixel ? 'active' : ''}`}
                      onClick={() => {
                        const next = !stagePrefs.vdtm.pixel;
                        onUpdateStagePrefs((p) => ({ ...p, vdtm: { ...p.vdtm, pixel: next } }));
                        vdtmElRef.current?.viewport?.setPixelTexels(next);
                      }}
                    >
                      Pixel
                    </button>
                    <button
                      type="button"
                      class={`as-btn as-btn-sm ${stagePrefs.vdtm.autoOrbit ? 'active' : ''}`}
                      onClick={() => {
                        const next = !stagePrefs.vdtm.autoOrbit;
                        onUpdateStagePrefs((p) => ({ ...p, vdtm: { ...p.vdtm, autoOrbit: next } }));
                        vdtmElRef.current?.viewport?.setAutoOrbit(next);
                      }}
                    >
                      Orbit
                    </button>
                    <select
                      class="as-select"
                      value={stagePrefs.vdtm.cameraPreset}
                      aria-label="Camera preset"
                      onChange={(e) => {
                        const preset = (e.target as HTMLSelectElement).value;
                        onUpdateStagePrefs((p) => ({ ...p, vdtm: { ...p.vdtm, cameraPreset: preset } }));
                        if (preset) {
                          vdtmElRef.current?.viewport?.applyPreset(preset as CameraPresetName);
                        } else {
                          vdtmElRef.current?.viewport?.fit();
                        }
                      }}
                    >
                      {CAMERA_PRESET_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                    {parahumanDir && (
                      <>
                        <button
                          type="button"
                          class={`as-btn as-btn-sm ${liveParahuman ? 'as-btn-primary active' : ''}`}
                          title="Switch stage between baked GLB and live interactive Parahuman sliders"
                          onClick={() => setLiveParahuman((v) => !v)}
                        >
                          {liveParahuman ? '🧊 Baked GLB' : '🧍 Live Parahuman'}
                        </button>
                        {onOpenParahumanEditor && (
                          <button
                            type="button"
                            class="as-btn as-btn-sm"
                            title="Open this character full-screen in Parahuman Studio"
                            onClick={() => onOpenParahumanEditor(parahumanDir)}
                          >
                            Full Studio ↗
                          </button>
                        )}
                      </>
                    )}
                  </>
                ),
              });
            } else if (currentKind === 'splat' && currentUrl) {
              surfaceTabs.push({
                id: 'render',
                label: 'Render',
                content: (
                  <>
                    {viewerClips.length > 0 && (
                      <select
                        class="as-select"
                        value={viewerClip}
                        aria-label="Splat clip"
                        onChange={(e) => {
                          const c = (e.target as HTMLSelectElement).value;
                          setViewerClip(c);
                          splatElRef.current?.viewport?.setClip?.(c);
                        }}
                      >
                        {viewerClips.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.label}
                          </option>
                        ))}
                      </select>
                    )}
                    {viewerVariants.length > 0 && (
                      <select
                        class="as-select"
                        value={viewerVariant}
                        aria-label="Splat variant"
                        onChange={(e) => {
                          const v = (e.target as HTMLSelectElement).value;
                          setViewerVariant(v);
                          void splatElRef.current?.viewport?.setVariant(v || null);
                        }}
                      >
                        <option value="">Default</option>
                        {viewerVariants.map((v) => (
                          <option key={v} value={v}>
                            {v}
                          </option>
                        ))}
                      </select>
                    )}
                    <button
                      type="button"
                      class={`as-btn as-btn-sm ${stagePrefs.splat.playing ? 'active' : ''}`}
                      onClick={() => {
                        const next = !stagePrefs.splat.playing;
                        onUpdateStagePrefs((p) => ({ ...p, splat: { ...p.splat, playing: next } }));
                        splatElRef.current?.viewport?.setPlaying?.(next);
                      }}
                    >
                      {stagePrefs.splat.playing ? 'Pause' : 'Play'}
                    </button>
                    <button
                      type="button"
                      class="as-btn as-btn-sm"
                      onClick={() => splatElRef.current?.viewport?.fit()}
                    >
                      Fit
                    </button>
                    <button
                      type="button"
                      class={`as-btn as-btn-sm ${stagePrefs.splat.bones ? 'active' : ''}`}
                      onClick={() => {
                        const next = !stagePrefs.splat.bones;
                        onUpdateStagePrefs((p) => ({ ...p, splat: { ...p.splat, bones: next } }));
                        splatElRef.current?.viewport?.setShowBones(next);
                      }}
                    >
                      Bones
                    </button>
                  </>
                ),
              });
            } else if (currentKind === 'image' && currentUrl) {
              surfaceTabs.push({
                id: 'render',
                label: 'Render',
                content: (
                  <>
                    <button
                      type="button"
                      class={`as-btn as-btn-sm ${pixelated ? 'active' : ''}`}
                      onClick={() =>
                        onUpdateStagePrefs((p) => ({
                          ...p,
                          image: { ...p.image, pixelated: !pixelated },
                        }))
                      }
                    >
                      {pixelated ? 'Pixel (Nearest)' : 'Smooth (Linear)'}
                    </button>
                    {isSprite && (
                      <>
                        <span class="as-stage-surface-sep" />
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
                        <span class="as-stage-surface-sep" />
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
                  </>
                ),
              });
            }

            if (currentKind === 'mesh' && currentUrl) {
              surfaceTabs.push({
                id: 'review',
                label: 'Review',
                badge: editOps.length > 0 ? editOps.length : undefined,
                content: (
                  <>
                    <button
                      type="button"
                      class={`as-btn as-btn-sm ${paintMode === 'off' ? 'as-btn-primary' : ''}`}
                      onClick={() => setPaintMode('off')}
                      title="Normal orbit camera"
                    >
                      Orbit
                    </button>
                    <button
                      type="button"
                      class={`as-btn as-btn-sm ${paintMode === 'smooth' ? 'as-btn-primary' : ''}`}
                      style={paintMode === 'smooth' ? 'background:#2563eb;border-color:#3b82f6;color:#fff' : 'border-color:#2563eb'}
                      onClick={() => setPaintMode(paintMode === 'smooth' ? 'off' : 'smooth')}
                      title="Paint areas to smooth/blend (Blue channel)"
                    >
                      Smooth (Blue)
                    </button>
                    <button
                      type="button"
                      class={`as-btn as-btn-sm ${paintMode === 'fix' ? 'as-btn-primary' : ''}`}
                      style={paintMode === 'fix' ? 'background:#dc2626;border-color:#ef4444;color:#fff' : 'border-color:#dc2626'}
                      onClick={() => setPaintMode(paintMode === 'fix' ? 'off' : 'fix')}
                      title="Flag goofy spots for view-space fix/agent round (Red channel)"
                    >
                      Flag Fix (Red)
                    </button>
                    <button
                      type="button"
                      class={`as-btn as-btn-sm ${paintMode === 'protect' ? 'as-btn-primary' : ''}`}
                      style={paintMode === 'protect' ? 'background:#16a34a;border-color:#22c55e;color:#fff' : 'border-color:#16a34a'}
                      onClick={() => setPaintMode(paintMode === 'protect' ? 'off' : 'protect')}
                      title="Lock crisp details like eyes/lips from smoothing (Green channel)"
                    >
                      Protect (Green)
                    </button>
                    <button
                      type="button"
                      class={`as-btn as-btn-sm ${paintMode === 'erase' ? 'as-btn-primary' : ''}`}
                      onClick={() => setPaintMode(paintMode === 'erase' ? 'off' : 'erase')}
                    >
                      Erase
                    </button>
                    <label style="display:inline-flex;align-items:center;gap:4px;margin-left:2px">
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
                    <button type="button" class="as-btn as-btn-sm" onClick={() => meshElRef.current?.viewport?.undoPaintStroke()}>
                      Undo Stroke
                    </button>
                    <button type="button" class="as-btn as-btn-sm" onClick={() => meshElRef.current?.viewport?.clearPaintMask()}>
                      Clear
                    </button>
                    <span class="as-stage-surface-sep" />
                    <button type="button" class="as-btn as-btn-sm" disabled={paintBusy} onClick={() => void handleSaveReviewMask()}>
                      Save Mask
                    </button>
                    <button
                      type="button"
                      class="as-btn as-btn-sm as-btn-primary"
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
                      <button type="button" class="as-btn as-btn-sm" disabled={paintBusy} onClick={() => void handlePopEditOp()}>
                        Undo Edit
                      </button>
                    )}
                  </>
                ),
              });
            } else if (currentUrl && (currentKind === 'vdtm' || currentKind === 'splat' || currentKind === 'image' || currentKind === 'video')) {
              surfaceTabs.push({
                id: 'review',
                label: 'Review',
                badge: annotations.length > 0 ? annotations.length : undefined,
                content: (
                  <>
                    {currentKind === 'splat' && (
                      <button
                        type="button"
                        class="as-btn as-btn-sm"
                        onClick={() => splatElRef.current?.viewport?.openAnnotator?.()}
                      >
                        Mark 3D Defect
                      </button>
                    )}
                    <button type="button" class="as-btn as-btn-sm as-btn-primary" onClick={startAnnotate}>
                      + Mark Defect
                    </button>
                    <span class="as-muted" style="font-size:11px">
                      {annotations.length} open note{annotations.length === 1 ? '' : 's'} · press 1/2/3 to rate
                    </span>
                  </>
                ),
              });
            }

            if (parahumanTab && !liveParahuman) {
              surfaceTabs.push(parahumanTab);
            }

            return (
              <StageSurfaceBar
                tabs={surfaceTabs}
                activeTabId={stagePrefs.activeTab}
                onSelectTab={(id) => onUpdateStagePrefs((p) => ({ ...p, activeTab: id }))}
                status={viewerStatus}
              />
            );
          })()}

          <div class="as-stage-viewport">
            {liveParahuman && parahumanDir ? (
              <ParahumanStudioView
                projectId={projectId}
                records={allRecords}
                initialAssetDir={parahumanDir}
                inline
                onToast={onToast}
              />
            ) : currentKind === 'vdtm' && currentUrl ? (
              <as-vdtm-viewer
                ref={vdtmElRef as never}
                src={currentUrl}
                hide-toolbar="true"
                bones={stagePrefs.vdtm.bones ? 'true' : 'false'}
                pixel={stagePrefs.vdtm.pixel ? 'true' : 'false'}
                auto-orbit={stagePrefs.vdtm.autoOrbit ? 'true' : 'false'}
                camera-preset={stagePrefs.vdtm.cameraPreset || undefined}
              ></as-vdtm-viewer>
            ) : currentKind === 'splat' && currentUrl ? (
              <as-splat-viewer
                ref={splatElRef as never}
                manifest={currentUrl}
                title={record.name}
                hide-toolbar="true"
                bones={stagePrefs.splat.bones ? 'true' : 'false'}
              ></as-splat-viewer>
            ) : currentKind === 'mesh' && currentUrl ? (
              <as-mesh-viewer
                ref={meshElRef as never}
                src={meshLoadersReady ? meshDisplayUrl : undefined}
                texture-base={
                  categoryTextureBases?.[record.category] ||
                  (currentFile?.mount ? mountTextureBases?.[currentFile.mount] : undefined)
                }
                hide-toolbar="true"
                wireframe={stagePrefs.mesh.wireframe ? 'true' : 'false'}
                grid={stagePrefs.mesh.grid ? 'true' : 'false'}
                auto-rotate={stagePrefs.mesh.autoRotate ? 'true' : 'false'}
                projection={stagePrefs.mesh.ortho ? 'ortho' : 'perspective'}
                texture-filter={stagePrefs.mesh.textureFilter}
                shading={stagePrefs.mesh.shading}
                pixel-scale={String(stagePrefs.mesh.pixelScale)}
                camera-preset={stagePrefs.mesh.cameraPreset || undefined}
              ></as-mesh-viewer>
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
              <as-image-compare
                src={currentUrl}
                label={currentFile?.path ?? record.name}
                pixelated={pixelated ? 'true' : 'false'}
              ></as-image-compare>
            ) : currentKind === 'audio' && currentUrl ? (
              <as-audio-bank src={currentUrl} label={record.name}></as-audio-bank>
            ) : currentKind === 'video' && currentUrl ? (
              <as-video-player src={currentUrl} loop="true" label={record.name}></as-video-player>
            ) : currentUrl && currentFile && isTextPreviewable(currentFile.path, currentKind) ? (
              <TextFileView
                url={currentUrl}
                path={currentFile.path}
                bytes={currentFile.bytes}
                dataCollections={dataCollections}
                linkifiers={linkifiers}
                onOpenDataCollection={onOpenDataRecord ? (colId) => onOpenDataRecord(colId) : undefined}
                onToast={onToast}
              />
            ) : (
              <div class="as-stage-glyph">
                {kindGlyph(currentKind)}
                <span>{currentFile?.path ?? 'No interactive preview'}</span>
              </div>
            )}
          </div>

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
          {(() => {
            const ed = resolveAssetEditor(record);
            const showMannequin =
              record.kind === 'mesh' ||
              record.kind === 'vdtm' ||
              record.category === 'characters' ||
              record.category === 'puppets';
            const showSoundBank = record.kind === 'audio' || record.category === 'sounds';
            if (!onOpenEditor || (!ed && !showMannequin && !showSoundBank)) return null;
            return (
              <div class="as-btn-row" style="margin-bottom:10px">
                {ed && (
                  <button
                    type="button"
                    class="as-btn as-btn-sm as-btn-primary"
                    onClick={() => onOpenEditor(ed.tab, ed.itemId)}
                  >
                    Open in {ed.label} ↗
                  </button>
                )}
                {showMannequin && (
                  <button
                    type="button"
                    class="as-btn as-btn-sm"
                    onClick={() => onOpenEditor('editor-mannequin', record.id)}
                  >
                    🦴 Open in 3D Mannequin ↗
                  </button>
                )}
                {showSoundBank && (
                  <button
                    type="button"
                    class="as-btn as-btn-sm"
                    onClick={() => onOpenEditor('editor-soundbank')}
                  >
                    🎵 Open in Sound Banks ↗
                  </button>
                )}
              </div>
            );
          })()}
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

          <h3>Image Gen Provenance</h3>
          {imggenLinks.length > 0 ? (
            <div class="as-list">
              {imggenLinks.map((lnk) => (
                <div key={lnk.id} class="as-list-row" style="flex-direction:column;align-items:stretch;gap:4px;padding:7px 8px">
                  <div class="as-row-head">
                    <button
                      type="button"
                      class="as-crumb-btn as-mono"
                      style="font-size:11.5px;text-align:left"
                      onClick={() => onOpenWorkflow(lnk.workflowId, lnk.workflowVersion)}
                    >
                      🪄 {lnk.workflowName || lnk.workflowId} v{lnk.workflowVersion} ↗
                    </button>
                    {lnk.isOutdated && (
                      <span class="as-pill as-pill-warn" title={`Active workflow is now v${lnk.activeVersion}`}>
                        active: v{lnk.activeVersion}
                      </span>
                    )}
                  </div>
                  <div class="as-muted as-mono" style="font-size:10.5px">
                    seed: {lnk.seed || '—'} · {lnk.matchSource}
                  </div>
                </div>
              ))}
            </div>
          ) : imggenWorkflows.length > 0 ? (
            <div style="display:flex;gap:6px;align-items:center">
              <select
                class="as-select"
                style="flex:1;min-width:0"
                value={quickLinkWf}
                onChange={(e) => setQuickLinkWf((e.target as HTMLSelectElement).value)}
              >
                {imggenWorkflows.map((w) => (
                  <option key={w.id} value={w.id}>{w.name} (v{w.activeVersion})</option>
                ))}
              </select>
              <button
                type="button"
                class="as-btn as-btn-sm"
                onClick={async () => {
                  const wf = imggenWorkflows.find((w) => w.id === quickLinkWf);
                  if (!wf) return;
                  try {
                    const res = await apiJson<{ link: ImageGenLink }>(`${apiBase(projectId)}/imggen/links`, {
                      method: 'POST',
                      body: JSON.stringify({
                        workflowId: wf.id,
                        workflowVersion: wf.activeVersion,
                        targetKind: 'catalog_asset',
                        targetRef: record.id,
                        filePath: record.primaryFile?.path ?? record.thumbnailFile?.path ?? '',
                        sha256: record.primaryFile?.sha256 ?? '',
                        matchSource: 'manual',
                      }),
                    });
                    setImggenLinks((prev) => [{ ...res.link, workflowName: wf.name, activeVersion: wf.activeVersion }, ...prev]);
                    onToast(`Linked ${record.name} -> ${wf.id}@v${wf.activeVersion}`);
                  } catch (e) {
                    onToast(`Link failed: ${e instanceof Error ? e.message : String(e)}`);
                  }
                }}
              >
                Link
              </button>
            </div>
          ) : (
            <div class="as-muted" style="font-size:11.5px">
              Not linked to an Image Gen workflow.
            </div>
          )}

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
              const isParahumanFile = f.path === 'parahuman.json' || f.path.endsWith('/parahuman.json');
              const isSelected = liveParahuman ? isParahumanFile : currentFile?.path === f.path;
              const parts = f.path.split('/');
              const base = parts.pop() ?? f.path;
              const parent = parts.slice(-2).join('/');
              return (
                <button
                  key={f.path}
                  type="button"
                  class={`as-paired-row ${isSelected ? 'active' : ''}`}
                  title={f.path}
                  onClick={() => {
                    setActiveFile(f);
                    if (parahumanDir) {
                      setLiveParahuman(isParahumanFile);
                    }
                  }}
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

          {tasksEnabled && (
            <>
              <div class="as-row-head" style="margin-top:14px">
                <h3 style="margin:0">Tasks ({assetTasks.length})</h3>
                {!readOnlyTasks && (
                  <button
                    type="button"
                    class="as-btn as-btn-sm"
                    disabled={creatingAssetTask}
                    onClick={() =>
                      void promoteToTask(
                        `Update ${record.name}`,
                        review?.note ? `Review note: ${review.note}` : undefined,
                      )
                    }
                  >
                    + Create Task
                  </button>
                )}
              </div>
              {assetTasks.length > 0 && (
                <div class="as-list" style="margin-top:6px">
                  {assetTasks.map((t) => (
                    <button
                      key={t.id}
                      type="button"
                      class="as-task-mini-row"
                      onClick={() => onOpenTask?.(t.id)}
                    >
                      <span class="as-mono as-muted">#{t.id}</span>
                      <span class="as-pill as-pill-muted">{t.status}</span>
                      <span style="flex:1;text-align:left;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">
                        {t.title}
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </>
          )}

          {annotations.length > 0 && (
            <>
              <h3>Annotations ({annotations.length})</h3>
              <div class="as-list">
                {annotations.map((a) => (
                  <div key={a.id} class="as-list-row" style="padding:6px 8px;font-size:11.5px;gap:6px">
                    <span style="flex:1">
                      <strong>[{a.tag}]</strong> {a.note}
                    </span>
                    <span class="as-muted">{a.status}</span>
                    {tasksEnabled && !readOnlyTasks && a.status === 'open' && (
                      <button
                        type="button"
                        class="as-btn as-btn-sm"
                        title="Promote this annotation into a linked task"
                        onClick={() => void promoteToTask(`[${a.tag}] ${record.name}`, a.note)}
                      >
                        → Task
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </>
          )}
          {inspectorPlugins.map((plg) => (
            <PluginInspectorSlot
              key={plg.id}
              projectId={projectId}
              plugin={plg}
              asset={{
                id: record.id,
                name: record.name,
                category: record.category,
                kind: currentKind,
                path: currentFile?.path ?? record.primaryFile?.path ?? '',
                contentHash: record.contentHash,
              }}
              onPluginNavigate={onPluginNavigate}
              onOpenAsset={onSelectAsset}
              onOpenConcept={onOpenConcept}
              onOpenPipeline={onOpenPipeline}
              onOpenDataRecord={onOpenDataRecord}
              onToast={onToast}
            />
          ))}
        </aside>
      </div>
    </div>
  );
}

function ConceptsView({
  projectId,
  candidates,
  approvals,
  subjectFilter,
  onChangeSubject,
  onRefresh,
  onToast,
}: {
  projectId: string;
  candidates: ConceptCandidate[];
  approvals: ConceptApproval[];
  subjectFilter?: string;
  onChangeSubject?: (subject: string) => void;
  onRefresh: () => void;
  onToast: (msg: string) => void;
}) {
  const [subject, setSubject] = useState(subjectFilter || 'character');
  const [batch, setBatch] = useState('b1');
  const [prompt, setPrompt] = useState('');
  const [seed, setSeed] = useState('');
  const [fileBuf, setFileBuf] = useState<ArrayBuffer | null>(null);
  const [fileName, setFileName] = useState('');
  const [detectedWf, setDetectedWf] = useState<{ workflow: string; version: number; vars?: Record<string, unknown> } | null>(null);

  useEffect(() => {
    if (subjectFilter) setSubject(subjectFilter);
  }, [subjectFilter]);

  const distinctSubjects = useMemo(
    () => Array.from(new Set(candidates.map((c) => c.subject))).sort(),
    [candidates],
  );
  const visibleCandidates = useMemo(() => {
    const q = (subjectFilter ?? '').trim().toLowerCase();
    if (!q) return candidates;
    return candidates.filter((c) => c.subject.toLowerCase() === q);
  }, [candidates, subjectFilter]);

  const onFilePick = async (file: File | null) => {
    if (!file) return;
    const buf = await file.arrayBuffer();
    setFileBuf(buf);
    setFileName(file.name.replace(/\.[^.]+$/, ''));
    const meta = extractComfyMetadata(buf);
    if (meta.detected) {
      if (meta.prompt) setPrompt(meta.prompt);
      if (meta.seed) setSeed(meta.seed);
      if (meta.assetStudioTag) {
        setDetectedWf({
          workflow: meta.assetStudioTag.workflow,
          version: meta.assetStudioTag.version,
          vars: meta.assetStudioTag.vars,
        });
        onToast(`Detected workflow ${meta.assetStudioTag.workflow}@v${meta.assetStudioTag.version} + ComfyUI metadata!`);
      } else {
        setDetectedWf(null);
        onToast('Extracted ComfyUI prompt & seed from PNG!');
      }
    } else {
      setDetectedWf(null);
    }
  };

  const submit = async () => {
    if (!fileBuf) return;
    try {
      const saved = await apiJson<{ candidate?: ConceptCandidate }>(`${apiBase(projectId)}/concepts`, {
        method: 'POST',
        body: JSON.stringify({
          subject,
          batch,
          name: fileName || `cand_${Date.now()}`,
          ext: '.png',
          imageBase64: arrayBufferToBase64(fileBuf),
          details: {
            prompt,
            seed,
            ...(detectedWf ? { workflow: detectedWf.workflow, workflowVersion: detectedWf.version } : {}),
          },
        }),
      });
      if (detectedWf && saved.candidate) {
        await apiJson(`${apiBase(projectId)}/imggen/links`, {
          method: 'POST',
          body: JSON.stringify({
            workflowId: detectedWf.workflow,
            workflowVersion: detectedWf.version,
            targetKind: 'concept_candidate',
            targetRef: String(saved.candidate.id),
            filePath: saved.candidate.file,
            sha256: saved.candidate.sha256,
            seed,
            vars: detectedWf.vars,
            renderedPrompt: prompt,
            matchSource: 'png_tag',
          }),
        }).catch(() => {});
      }
      onToast(detectedWf ? `Concept saved & linked to ${detectedWf.workflow}@v${detectedWf.version}` : 'Concept candidate saved immutably');
      onRefresh();
    } catch (e) {
      onToast(`Error: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  return (
    <section class="as-page">
      <div class="as-row-head">
        <h2 style="margin:0">Immutable Concept Art &amp; 4-View Approvals</h2>
        <div class="as-toolbar-group">
          <select
            class="as-select"
            value={subjectFilter ?? ''}
            onChange={(e) => onChangeSubject?.((e.target as HTMLSelectElement).value)}
          >
            <option value="">All Subjects ({candidates.length})</option>
            {distinctSubjects.map((s) => (
              <option key={s} value={s}>
                {s} ({candidates.filter((c) => c.subject === s).length})
              </option>
            ))}
          </select>
          {subjectFilter && (
            <button type="button" class="as-btn as-btn-sm" onClick={() => onChangeSubject?.('')}>
              ✕ {subjectFilter}
            </button>
          )}
        </div>
      </div>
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

      {visibleCandidates.length === 0 && (
        <div class="as-muted" style="padding:12px 0">
          {subjectFilter ? `No concept candidates yet for subject "${subjectFilter}".` : 'No concept candidates yet.'}
        </div>
      )}

      <div class="as-gallery">
        {visibleCandidates.map((c) => {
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
                  Batch: {c.batch} · Seed: {String(c.details.seed ?? '—')} {approvedViews.length ? `· ✓ ${approvedViews.join(', ')}` : ''}
                </div>
              </div>
              <div class="as-card-foot">
                <div class="as-btn-row">
                  {(['front', 'left', 'right', 'back'] as const).map((view) => {
                    const isApproved = approvedViews.includes(view);
                    return (
                      <button
                        key={view}
                        type="button"
                        title={isApproved ? `Click to unapprove ${view}` : `Approve as ${view}`}
                        class={`as-btn as-btn-sm ${isApproved ? 'active' : ''}`}
                        onClick={async () => {
                          if (isApproved) {
                            await apiJson(`${apiBase(projectId)}/concepts/unapprove`, {
                              method: 'POST',
                              body: JSON.stringify({ subject: c.subject, view }),
                            });
                            onToast(`Unapproved ${c.subject} (${view})`);
                          } else {
                            await apiJson(`${apiBase(projectId)}/concepts/approve`, {
                              method: 'POST',
                              body: JSON.stringify({ subject: c.subject, view, candidateId: c.id }),
                            });
                            onToast(`Approved ${c.subject} (${view})`);
                          }
                          onRefresh();
                        }}
                      >
                        {isApproved ? `✓ ${view}` : view}
                      </button>
                    );
                  })}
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
