import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  buildFieldDescriptors,
  getCollectionEditor,
  getPropertyDrawer,
  setValueAtPath,
  subscribeDataEditorRegistry,
  tokenizeWithLinkifiers,
  type DataCollectionConfig,
  type DataCollectionInfo,
  type DataEditorContext,
  type DataFieldHint,
  type DataListItem,
  type DataRecordDetail,
  type DataValidationIssue,
  type FieldDescriptor,
  type LinkifierRule,
  type PropertyDrawer,
} from '@asset-studio/editor-data';
import { apiBase, apiJson, mediaUrl, type AssetRecord } from './api.js';
import { ensureProjectDataEditorPlugin } from './PluginTabView.js';

export function LinkifiedText({ text, rules }: { text: string; rules?: LinkifierRule[] }) {
  const tokens = useMemo(() => tokenizeWithLinkifiers(text, rules ?? []), [text, rules]);
  return (
    <>
      {tokens.map((tok, i) =>
        tok.kind === 'link' && tok.href ? (
          <a
            key={i}
            href={tok.href}
            target={tok.href.startsWith('http') ? '_blank' : undefined}
            rel={tok.href.startsWith('http') ? 'noreferrer' : undefined}
            class="as-data-link"
            title={tok.title || tok.href}
          >
            {tok.text}
          </a>
        ) : (
          <span key={i}>{tok.text}</span>
        ),
      )}
    </>
  );
}

interface GitStatusResponse {
  isGitRepo: boolean;
  isWorktree: boolean;
  worktreeId?: string;
  branch?: string;
  dirtyCount: number;
  files: Array<{ status: string; path: string }>;
}

interface RecordsListResponse {
  collectionId: string;
  total: number;
  offset: number;
  limit: number;
  items: DataListItem[];
  facets?: Record<string, string[]>;
  docHeader?: Record<string, string>;
  settings?: Record<string, unknown>;
  jsonc?: boolean;
  raw?: string;
  storageMode?: 'array' | 'map' | 'glob' | 'plugin';
  readOnly?: boolean;
  readOnlyReason?: string;
  mainReadOnlyGuard?: boolean;
  saveWarning?: string;
  generatedBy?: string;
  wiki?: string[];
}

function CustomSlotHost({
  render,
  depsKey,
}: {
  render: (el: HTMLElement) => void | (() => void) | Promise<void | (() => void)>;
  depsKey: string;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    let cancelled = false;
    let cleanup: (() => void) | undefined;
    el.innerHTML = '';
    Promise.resolve(render(el))
      .then((maybe) => {
        if (cancelled) {
          if (typeof maybe === 'function') maybe();
          return;
        }
        if (typeof maybe === 'function') cleanup = maybe;
      })
      .catch(() => {
        // ignore plugin slot errors
      });
    return () => {
      cancelled = true;
      try {
        cleanup?.();
      } catch {
        // ignore cleanup error
      }
      el.innerHTML = '';
    };
  }, [depsKey]);
  return <div ref={hostRef} class="as-data-slot-host" />;
}

function CustomDrawerField({
  drawer,
  path,
  value,
  record,
  hint,
  readOnly,
  onChange,
  ctx,
}: {
  drawer: PropertyDrawer;
  path: string;
  value: unknown;
  record: unknown;
  hint?: DataFieldHint;
  readOnly: boolean;
  onChange: (nextVal: unknown) => void;
  ctx: DataEditorContext;
}) {
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const ctxRef = useRef(ctx);
  ctxRef.current = ctx;
  const depsKey = `${ctx.collectionId}:${ctx.recordId}:${path}:${readOnly}:${JSON.stringify(value ?? null)}`;
  return (
    <CustomSlotHost
      depsKey={depsKey}
      render={(el) =>
        drawer(el, {
          path,
          value,
          record,
          hint,
          readOnly,
          onChange: (v) => onChangeRef.current(v),
          ctx: ctxRef.current,
        })
      }
    />
  );
}

const VIRTUAL_ROW_HEIGHT = 50;
const VIRTUAL_OVERSCAN = 10;

export function DataEditorView({
  projectId,
  collectionId,
  selectedRecordId,
  catalogRecords,
  linkifiers,
  onSelectRecord,
  onOpenAsset,
  onOpenConcept,
  onOpenPipeline,
  onOpenEditor,
  onOpenPlugin,
  onOpenDataRecord,
  onToast,
}: {
  projectId: string;
  collectionId: string;
  selectedRecordId: string;
  catalogRecords: AssetRecord[];
  linkifiers: LinkifierRule[];
  onSelectRecord: (recId: string, opts?: { replace?: boolean }) => void;
  onOpenAsset: (assetId: string) => void;
  onOpenConcept: (subject: string) => void;
  onOpenPipeline: (dir: string) => void;
  onOpenEditor: (editorId: string) => void;
  onOpenPlugin: (pluginId: string, route?: string) => void;
  onOpenDataRecord: (collectionId: string, recordId?: string) => void;
  onToast: (msg: string) => void;
}) {
  const [collections, setCollections] = useState<DataCollectionInfo[]>([]);
  const [listData, setListData] = useState<RecordsListResponse | null>(null);
  const [listLoading, setListLoading] = useState(false);
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [facetFilters, setFacetFilters] = useState<Record<string, string>>({});
  const [pageOffset, setPageOffset] = useState(0);
  const [subMode, setSubMode] = useState<'records' | 'settings'>('records');
  const [viewMode, setViewMode] = useState<'inspector' | 'raw'>('inspector');
  const [allowMainEdit, setAllowMainEdit] = useState(false);

  const [detail, setDetail] = useState<DataRecordDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [draftRecord, setDraftRecord] = useState<unknown>(null);
  const [draftRaw, setDraftRaw] = useState<string>('');
  const [draftDirty, setDraftDirty] = useState(false);

  const [settingsDraft, setSettingsDraft] = useState<Record<string, unknown> | null>(null);
  const [settingsDirty, setSettingsDirty] = useState(false);

  const [saving, setSaving] = useState(false);
  const [validating, setValidating] = useState(false);
  const [valErrors, setValErrors] = useState<DataValidationIssue[]>([]);
  const [valWarnings, setValWarnings] = useState<DataValidationIssue[]>([]);
  const [confirmSaveWarning, setConfirmSaveWarning] = useState(false);

  const [createOpen, setCreateOpen] = useState(false);
  const [createId, setCreateId] = useState('');
  const [createTitle, setCreateTitle] = useState('');

  const [gitStatus, setGitStatus] = useState<GitStatusResponse | null>(null);
  const [gitPopoverOpen, setGitPopoverOpen] = useState(false);
  const [gitCommitMsg, setGitCommitMsg] = useState('');
  const [gitSelectedPaths, setGitSelectedPaths] = useState<Record<string, boolean>>({});
  const [gitBusy, setGitBusy] = useState(false);

  const [registryTick, setRegistryTick] = useState(0);
  const [refTargetIds, setRefTargetIds] = useState<Record<string, DataListItem[]>>({});

  // Virtual scroll state for left pane
  const listViewportRef = useRef<HTMLDivElement | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(600);

  useEffect(() => subscribeDataEditorRegistry(() => setRegistryTick((n) => n + 1)), []);

  useEffect(() => {
    const t = setTimeout(() => {
      setDebouncedSearch(search);
      setPageOffset(0);
    }, 180);
    return () => clearTimeout(t);
  }, [search]);

  useEffect(() => {
    setSubMode('records');
    setSearch('');
    setDebouncedSearch('');
    setFacetFilters({});
    setPageOffset(0);
    setValErrors([]);
    setValWarnings([]);
    setConfirmSaveWarning(false);
    setDraftDirty(false);
    setSettingsDirty(false);
    setDetail(null);
  }, [projectId, collectionId]);

  const activeCol = useMemo(
    () => collections.find((c) => c.id === collectionId) ?? null,
    [collections, collectionId],
  );

  // Lazily import editorPlugin (if declared) so PropertyDrawers and CollectionEditors register
  useEffect(() => {
    const pluginId = activeCol?.editorPlugin || activeCol?.source.plugin;
    if (!projectId || !pluginId) return;
    void ensureProjectDataEditorPlugin(projectId, pluginId).then(() => setRegistryTick((n) => n + 1));
  }, [projectId, activeCol?.editorPlugin, activeCol?.source.plugin]);

  const authHeaders = useMemo<Record<string, string>>(() => {
    const h: Record<string, string> = {};
    if (allowMainEdit) h['X-Studio-Allow-Main-Edit'] = 'true';
    return h;
  }, [allowMainEdit]);

  const loadCollections = async () => {
    if (!projectId) return;
    try {
      const qs = allowMainEdit ? '?allowMainEdit=1' : '';
      const res = await apiJson<{ collections: DataCollectionInfo[] }>(`${apiBase(projectId)}/data/collections${qs}`);
      setCollections(res.collections ?? []);
    } catch {
      setCollections([]);
    }
  };

  const loadGitStatus = async () => {
    if (!projectId) return;
    try {
      const res = await apiJson<GitStatusResponse>(`${apiBase(projectId)}/data/git-status`);
      setGitStatus(res);
      setGitSelectedPaths((prev) => {
        const next: Record<string, boolean> = {};
        for (const f of res.files ?? []) {
          next[f.path] = prev[f.path] ?? true;
        }
        return next;
      });
    } catch {
      setGitStatus(null);
    }
  };

  const loadList = async () => {
    if (!projectId || !collectionId) return;
    setListLoading(true);
    try {
      const params = new URLSearchParams();
      if (debouncedSearch.trim()) params.set('q', debouncedSearch.trim());
      for (const [colName, val] of Object.entries(facetFilters)) {
        if (val) params.set(`f.${colName}`, val);
      }
      params.set('offset', String(pageOffset));
      params.set('limit', '500');
      if (allowMainEdit) params.set('allowMainEdit', '1');
      const res = await apiJson<RecordsListResponse>(
        `${apiBase(projectId)}/data/collections/${encodeURIComponent(collectionId)}/records?${params.toString()}`,
      );
      setListData(res);
      if (res.settings && !settingsDirty) {
        setSettingsDraft(res.settings);
      }
      if (!selectedRecordId && res.items?.length && !res.jsonc) {
        onSelectRecord(res.items[0].id, { replace: true });
      }
    } catch (e) {
      onToast(`Failed to load ${collectionId}: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setListLoading(false);
    }
  };

  const loadRecord = async (recId: string) => {
    if (!projectId || !collectionId || !recId) {
      setDetail(null);
      setDraftRecord(null);
      setDraftRaw('');
      setDraftDirty(false);
      return;
    }
    setDetailLoading(true);
    setValErrors([]);
    setValWarnings([]);
    setConfirmSaveWarning(false);
    try {
      const qs = allowMainEdit ? '?allowMainEdit=1' : '';
      const res = await apiJson<DataRecordDetail>(
        `${apiBase(projectId)}/data/collections/${encodeURIComponent(collectionId)}/records/${encodeURIComponent(recId)}${qs}`,
      );
      setDetail(res);
      setDraftRecord(res.record);
      setDraftRaw(res.raw ?? JSON.stringify(res.record, null, 2));
      setDraftDirty(false);
    } catch (e) {
      setDetail(null);
      onToast(`Failed to load record ${recId}: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setDetailLoading(false);
    }
  };

  useEffect(() => {
    void loadCollections();
    void loadGitStatus();
  }, [projectId, allowMainEdit]);

  const facetKey = JSON.stringify(facetFilters);
  useEffect(() => {
    void loadList();
  }, [projectId, collectionId, debouncedSearch, facetKey, pageOffset, allowMainEdit]);

  useEffect(() => {
    if (subMode === 'records') {
      void loadRecord(selectedRecordId);
    }
  }, [projectId, collectionId, selectedRecordId, subMode, allowMainEdit]);

  // Preload recordRef target collection IDs for autocomplete pickers
  useEffect(() => {
    if (!projectId || !activeCol?.fields?.length) return;
    const targets = Array.from(
      new Set(
        activeCol.fields
          .filter((f) => f.widget === 'recordRef' && f.target)
          .map((f) => f.target!),
      ),
    );
    for (const targetCol of targets) {
      if (refTargetIds[targetCol]) continue;
      void apiJson<{ items?: DataListItem[] }>(
        `${apiBase(projectId)}/data/collections/${encodeURIComponent(targetCol)}/records?limit=500`,
      )
        .then((res) => {
          setRefTargetIds((prev) => ({ ...prev, [targetCol]: res.items ?? [] }));
        })
        .catch(() => undefined);
    }
  }, [projectId, activeCol?.id]);

  // Measure virtualized list container height
  useEffect(() => {
    const el = listViewportRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    setViewportHeight(el.clientHeight || 600);
    const ro = new ResizeObserver(() => setViewportHeight(el.clientHeight || 600));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const isReadOnly = Boolean(detail?.readOnly ?? listData?.readOnly ?? !activeCol?.effectiveWritable);
  const readOnlyReason = detail?.readOnlyReason || listData?.readOnlyReason || activeCol?.readOnlyReason || '';
  const mainGuard = Boolean(detail?.mainReadOnlyGuard ?? listData?.mainReadOnlyGuard ?? activeCol?.mainReadOnlyGuard);
  const saveWarning = listData?.saveWarning || activeCol?.saveWarning || '';
  const docHeader = detail?.docHeader ?? listData?.docHeader ?? activeCol?.docHeader;
  const isJSONC = Boolean(detail?.jsonc ?? listData?.jsonc ?? activeCol?.jsonc);
  const hasSettings = Boolean(activeCol?.hasSettings || (listData?.settings && Object.keys(listData.settings).length > 0));

  const collectionHooks = useMemo(
    () => (collectionId ? getCollectionEditor(collectionId) : undefined),
    [collectionId, registryTick],
  );

  const editorCtx: DataEditorContext = useMemo(
    () => ({
      projectId,
      collectionId,
      recordId: selectedRecordId,
      apiBase: apiBase(projectId),
      readOnly: isReadOnly,
      openAsset: onOpenAsset,
      openConcept: onOpenConcept,
      openPipeline: onOpenPipeline,
      openEditor: onOpenEditor,
      openPlugin: onOpenPlugin,
      openDataRecord: onOpenDataRecord,
      runAction: async (action: string, payload?: unknown) => {
        const res = await apiJson<unknown>(
          `${apiBase(projectId)}/data/collections/${encodeURIComponent(collectionId)}/actions/${encodeURIComponent(action)}`,
          {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify(payload ?? { recordId: selectedRecordId }),
          },
        );
        await loadGitStatus();
        return res;
      },
      reload: async () => {
        await loadList();
        if (selectedRecordId) await loadRecord(selectedRecordId);
        await loadGitStatus();
      },
      toast: onToast,
    }),
    [projectId, collectionId, selectedRecordId, isReadOnly, authHeaders],
  );

  const handleFieldChange = (path: string, nextVal: unknown) => {
    if (isReadOnly) return;
    if (!draftRecord || typeof draftRecord !== 'object' || Array.isArray(draftRecord)) return;
    const next = setValueAtPath(draftRecord as Record<string, unknown>, path, nextVal);
    setDraftRecord(next);
    setDraftRaw(JSON.stringify(next, null, 2));
    setDraftDirty(true);
    setConfirmSaveWarning(false);
  };

  const handleValidate = async () => {
    if (!projectId || !collectionId || !selectedRecordId) return;
    setValidating(true);
    setValErrors([]);
    setValWarnings([]);
    try {
      const payload = viewMode === 'raw' ? { id: selectedRecordId, raw: draftRaw } : { id: selectedRecordId, record: draftRecord };
      const res = await apiJson<{ ok: boolean; errors?: DataValidationIssue[]; warnings?: DataValidationIssue[] }>(
        `${apiBase(projectId)}/data/collections/${encodeURIComponent(collectionId)}/validate`,
        { method: 'POST', body: JSON.stringify(payload) },
      );
      setValErrors(res.errors ?? []);
      setValWarnings(res.warnings ?? []);
      onToast(res.ok ? 'Validation passed' : `Validation reported ${(res.errors ?? []).length} error(s)`);
    } catch (e) {
      onToast(`Validate failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setValidating(false);
    }
  };

  const handleSaveRecord = async (bypassWarning = false) => {
    if (isReadOnly || !selectedRecordId) return;
    if (saveWarning && !bypassWarning && !confirmSaveWarning) {
      setConfirmSaveWarning(true);
      return;
    }
    setSaving(true);
    setValErrors([]);
    setValWarnings([]);
    try {
      const payload = viewMode === 'raw' ? { id: selectedRecordId, raw: draftRaw } : { id: selectedRecordId, record: draftRecord };
      const resp = await fetch(
        `${apiBase(projectId)}/data/collections/${encodeURIComponent(collectionId)}/records/${encodeURIComponent(selectedRecordId)}`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', ...authHeaders },
          body: JSON.stringify(payload),
        },
      );
      const data = await resp.json().catch(() => ({}));
      if (resp.status === 422) {
        setValErrors(data.errors ?? [{ message: data.error || 'Validation failed' }]);
        setValWarnings(data.warnings ?? []);
        onToast('Save blocked by validator errors');
        return;
      }
      if (!resp.ok) {
        throw new Error(data.error || `HTTP ${resp.status}`);
      }
      setValWarnings(data.warnings ?? []);
      setDraftRecord(data.record ?? draftRecord);
      setDraftRaw(data.raw ?? JSON.stringify(data.record ?? draftRecord, null, 2));
      setDraftDirty(false);
      setConfirmSaveWarning(false);
      await loadList();
      await loadGitStatus();
      onToast(
        (data.warnings?.length ?? 0) > 0
          ? `Saved ${selectedRecordId} (${data.warnings.length} warning${data.warnings.length === 1 ? '' : 's'})`
          : `Saved ${selectedRecordId}`,
      );
    } catch (e) {
      onToast(`Save failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setSaving(false);
    }
  };

  const handleSaveSettings = async (bypassWarning = false) => {
    if (isReadOnly || !settingsDraft) return;
    if (saveWarning && !bypassWarning && !confirmSaveWarning) {
      setConfirmSaveWarning(true);
      return;
    }
    setSaving(true);
    setValErrors([]);
    setValWarnings([]);
    try {
      const resp = await fetch(
        `${apiBase(projectId)}/data/collections/${encodeURIComponent(collectionId)}/settings`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', ...authHeaders },
          body: JSON.stringify({ settings: settingsDraft }),
        },
      );
      const data = await resp.json().catch(() => ({}));
      if (resp.status === 422) {
        setValErrors(data.errors ?? [{ message: data.error || 'Validation failed' }]);
        setValWarnings(data.warnings ?? []);
        onToast('Settings save blocked by validator errors');
        return;
      }
      if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
      setSettingsDraft(data.settings ?? settingsDraft);
      setSettingsDirty(false);
      setConfirmSaveWarning(false);
      setValWarnings(data.warnings ?? []);
      await loadGitStatus();
      onToast('Saved collection settings');
    } catch (e) {
      onToast(`Settings save failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setSaving(false);
    }
  };

  const handleCreateRecord = async () => {
    const id = createId.trim();
    if (!id) {
      onToast('Enter a record ID');
      return;
    }
    setSaving(true);
    try {
      const idField = activeCol?.idField || 'id';
      const titleField = activeCol?.titleField || 'name';
      const rec: Record<string, unknown> = { [idField]: id };
      if (createTitle.trim() && titleField !== idField) {
        rec[titleField] = createTitle.trim();
      }
      await apiJson(`${apiBase(projectId)}/data/collections/${encodeURIComponent(collectionId)}/records`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ id, record: rec }),
      });
      setCreateOpen(false);
      setCreateId('');
      setCreateTitle('');
      await loadList();
      onSelectRecord(id);
      await loadGitStatus();
      onToast(`Created ${id}`);
    } catch (e) {
      onToast(`Create failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteRecord = async () => {
    if (!selectedRecordId || isReadOnly) return;
    if (!window.confirm(`Delete record "${selectedRecordId}" from ${activeCol?.label || collectionId}?`)) return;
    setSaving(true);
    try {
      await apiJson(
        `${apiBase(projectId)}/data/collections/${encodeURIComponent(collectionId)}/records/${encodeURIComponent(selectedRecordId)}`,
        { method: 'DELETE', headers: authHeaders },
      );
      setDraftDirty(false);
      onSelectRecord('', { replace: true });
      await loadList();
      await loadGitStatus();
      onToast(`Deleted ${selectedRecordId}`);
    } catch (e) {
      onToast(`Delete failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setSaving(false);
    }
  };

  const handleGitCommit = async () => {
    const paths = Object.entries(gitSelectedPaths)
      .filter(([, checked]) => checked)
      .map(([p]) => p);
    if (!paths.length) {
      onToast('Select at least one modified file');
      return;
    }
    if (!gitCommitMsg.trim()) {
      onToast('Enter a commit message');
      return;
    }
    setGitBusy(true);
    try {
      const res = await apiJson<{ ok: boolean; commit?: string }>(`${apiBase(projectId)}/data/git-commit`, {
        method: 'POST',
        body: JSON.stringify({ message: gitCommitMsg.trim(), paths }),
      });
      setGitCommitMsg('');
      setGitPopoverOpen(false);
      await loadGitStatus();
      onToast(`Committed ${paths.length} file(s) (${res.commit || 'ok'})`);
    } catch (e) {
      onToast(`Commit failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setGitBusy(false);
    }
  };

  const handleGitRevert = async () => {
    const paths = Object.entries(gitSelectedPaths)
      .filter(([, checked]) => checked)
      .map(([p]) => p);
    if (!paths.length) {
      onToast('Select at least one modified file');
      return;
    }
    if (!window.confirm(`Discard local edits in ${paths.length} file(s)?`)) return;
    setGitBusy(true);
    try {
      await apiJson(`${apiBase(projectId)}/data/git-revert`, {
        method: 'POST',
        body: JSON.stringify({ paths }),
      });
      setGitPopoverOpen(false);
      await loadGitStatus();
      await loadList();
      if (selectedRecordId) await loadRecord(selectedRecordId);
      onToast(`Reverted ${paths.length} file(s)`);
    } catch (e) {
      onToast(`Revert failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setGitBusy(false);
    }
  };

  const items = listData?.items ?? [];
  const totalItems = listData?.total ?? items.length;
  const startIdx = Math.max(0, Math.floor(scrollTop / VIRTUAL_ROW_HEIGHT) - VIRTUAL_OVERSCAN);
  const visibleCount = Math.ceil(viewportHeight / VIRTUAL_ROW_HEIGHT) + VIRTUAL_OVERSCAN * 2;
  const endIdx = Math.min(items.length, startIdx + visibleCount);
  const visibleItems = items.slice(startIdx, endIdx);

  const descriptors = useMemo(() => {
    if (!draftRecord || typeof draftRecord !== 'object' || Array.isArray(draftRecord)) return [];
    return buildFieldDescriptors(
      draftRecord as Record<string, unknown>,
      activeCol?.fields ?? [],
      detail?.fieldOrigins,
    );
  }, [draftRecord, activeCol?.fields, detail?.fieldOrigins]);

  return (
    <div class="as-data-shell">
      {/* Top Collection Header */}
      <div class="as-data-topbar">
        <div class="as-data-topbar-left">
          <strong style="font-size:14px">
            {activeCol?.icon ? `${activeCol.icon} ` : '📋 '}
            {activeCol?.label || collectionId}
          </strong>
          <span class="as-pill as-pill-muted as-mono">{totalItems >= 0 ? `${totalItems} records` : 'plugin'}</span>
          {activeCol?.storageMode && <span class="as-pill as-pill-muted">{activeCol.storageMode}</span>}
          {isJSONC && <span class="as-pill as-pill-warn">JSONC · Raw only</span>}
          {activeCol?.generatedBy && (
            <span class="as-pill as-pill-muted" title={`Generated by ${activeCol.generatedBy}`}>
              ⚙ {activeCol.generatedBy}
            </span>
          )}
          {(listData?.wiki ?? activeCol?.wiki ?? []).map((w) => {
            const directHref =
              w.startsWith('http://') || w.startsWith('https://') || w.startsWith('/') ? w : undefined;
            const tokens = directHref ? [] : tokenizeWithLinkifiers(w, linkifiers);
            const firstLink = directHref ?? tokens.find((t) => t.kind === 'link' && t.href)?.href;
            return firstLink ? (
              <a
                key={w}
                href={firstLink}
                target={firstLink.startsWith('http') ? '_blank' : undefined}
                rel={firstLink.startsWith('http') ? 'noreferrer' : undefined}
                class="as-pill as-pill-gold as-wiki-pill"
                title={`Open wiki: ${w}`}
              >
                📖 {w} ↗
              </a>
            ) : (
              <span key={w} class="as-pill as-pill-gold" title={`den-wiki: ${w}`}>
                📖 <LinkifiedText text={w} rules={linkifiers} />
              </span>
            );
          })}
        </div>

        <div class="as-data-topbar-right">
          {hasSettings && (
            <div class="as-btn-row">
              <button
                type="button"
                class={`as-btn as-btn-sm ${subMode === 'records' ? 'active' : ''}`}
                onClick={() => setSubMode('records')}
              >
                Records
              </button>
              <button
                type="button"
                class={`as-btn as-btn-sm ${subMode === 'settings' ? 'active' : ''}`}
                onClick={() => setSubMode('settings')}
              >
                Settings
              </button>
            </div>
          )}
          {gitStatus?.isGitRepo && (
            <button
              type="button"
              class={`as-btn as-btn-sm ${gitStatus.dirtyCount > 0 ? 'as-btn-primary' : ''}`}
              onClick={() => setGitPopoverOpen((v) => !v)}
              title={`Git checkout: ${gitStatus.branch || 'HEAD'} (${gitStatus.dirtyCount} modified)`}
            >
              {gitStatus.dirtyCount > 0 ? `● ${gitStatus.dirtyCount} edited` : `✓ ${gitStatus.branch || 'clean'}`}
            </button>
          )}
          <button
            type="button"
            class="as-btn as-btn-sm"
            onClick={() => {
              void loadList();
              if (selectedRecordId) void loadRecord(selectedRecordId);
              void loadGitStatus();
            }}
          >
            ↻ Refresh
          </button>
        </div>
      </div>

      {/* Worktree-first write guard banner */}
      {mainGuard && activeCol?.writable && !isJSONC && (
        <div class={`as-data-banner ${allowMainEdit ? 'warn' : 'info'}`}>
          <span>
            {allowMainEdit
              ? 'Editing shared main checkout directly — commit or revert changes before fast-forwarding.'
              : 'Viewing shared main checkout (read-only by default to keep Hub fast-forwards clean). Switch to a worktree (&wt=) to edit.'}
          </span>
          <button
            type="button"
            class="as-btn as-btn-sm"
            onClick={() => setAllowMainEdit((v) => !v)}
          >
            {allowMainEdit ? 'Lock main checkout' : 'Unlock main edit'}
          </button>
        </div>
      )}

      {/* Doc Header ($comment / about / purpose) with Linkifiers */}
      {docHeader && Object.keys(docHeader).length > 0 && (
        <div class="as-data-doc-header">
          {Object.entries(docHeader).map(([k, v]) => (
            <div key={k} class="as-data-doc-line">
              <span class="as-data-doc-key">{k}</span>
              <span>
                <LinkifiedText text={v} rules={linkifiers} />
              </span>
            </div>
          ))}
        </div>
      )}

      {/* Main Split Workspace */}
      {isJSONC ? (
        <div class="as-data-jsonc-body">
          <div class="as-muted" style="margin-bottom:8px;font-size:12px">
            JSONC comments (`//` or `/*`) detected in <code>{activeCol?.source.path}</code> — displayed read-only to preserve comments.
          </div>
          <pre class="as-text-pre">{listData?.raw ?? detail?.raw ?? ''}</pre>
        </div>
      ) : subMode === 'settings' ? (
        <div class="as-data-settings-pane">
          <div class="as-data-inspector-head">
            <div>
              <strong>Collection Settings</strong>{' '}
              <span class="as-muted as-mono" style="font-size:11px">
                {(activeCol?.source.settingsKeys ?? []).join(', ')}
              </span>
            </div>
            <div class="as-btn-row">
              {!isReadOnly && (
                <>
                  <button
                    type="button"
                    class="as-btn as-btn-sm"
                    disabled={!settingsDirty || saving}
                    onClick={() => {
                      setSettingsDraft(listData?.settings ?? null);
                      setSettingsDirty(false);
                    }}
                  >
                    Revert
                  </button>
                  <button
                    type="button"
                    class="as-btn as-btn-sm as-btn-primary"
                    disabled={!settingsDirty || saving}
                    onClick={() => void handleSaveSettings()}
                  >
                    {saving ? 'Saving…' : 'Save Settings'}
                  </button>
                </>
              )}
            </div>
          </div>
          {confirmSaveWarning && saveWarning && (
            <div class="as-data-banner warn">
              <span>⚠ {saveWarning}</span>
              <div class="as-btn-row">
                <button type="button" class="as-btn as-btn-sm as-btn-primary" onClick={() => void handleSaveSettings(true)}>
                  Confirm Save
                </button>
                <button type="button" class="as-btn as-btn-sm" onClick={() => setConfirmSaveWarning(false)}>
                  Cancel
                </button>
              </div>
            </div>
          )}
          <ValidationBanner errors={valErrors} warnings={valWarnings} />
          {settingsDraft && (
            <div class="as-data-fields">
              {buildFieldDescriptors(settingsDraft, activeCol?.fields ?? []).map((desc) => (
                <FieldEditorRow
                  key={desc.path}
                  descriptor={desc}
                  value={settingsDraft[desc.key]}
                  record={settingsDraft}
                  readOnly={isReadOnly || desc.readOnly}
                  catalogRecords={catalogRecords}
                  refTargetIds={refTargetIds}
                  projectId={projectId}
                  linkifiers={linkifiers}
                  ctx={editorCtx}
                  onChange={(nextVal) => {
                    setSettingsDraft((prev) => (prev ? { ...prev, [desc.key]: nextVal } : prev));
                    setSettingsDirty(true);
                  }}
                />
              ))}
            </div>
          )}
        </div>
      ) : (
        <div class="as-data-body">
          {/* Left Virtualized / Paged Record List */}
          <aside class="as-data-list-pane">
            <div class="as-data-list-controls">
              <input
                type="search"
                class="as-search"
                style="width:100%;flex:1"
                placeholder={`Filter ${activeCol?.label || 'records'}…`}
                value={search}
                onInput={(e) => setSearch((e.target as HTMLInputElement).value)}
              />
              {!isReadOnly && (activeCol?.source.kind === 'pack' || activeCol?.source.kind === 'plugin') && (
                <button
                  type="button"
                  class="as-btn as-btn-sm as-btn-primary"
                  onClick={() => setCreateOpen((v) => !v)}
                  title="Add a new record"
                >
                  + New
                </button>
              )}
            </div>

            {listData?.facets && Object.keys(listData.facets).length > 0 && (
              <div class="as-data-facets">
                {Object.entries(listData.facets).map(([colName, vals]) => (
                  <select
                    key={colName}
                    class="as-select as-data-facet-select"
                    aria-label={`Filter by ${colName}`}
                    value={facetFilters[colName] ?? ''}
                    onChange={(e) => {
                      const v = (e.target as HTMLSelectElement).value;
                      setFacetFilters((prev) => {
                        const next = { ...prev };
                        if (v) next[colName] = v;
                        else delete next[colName];
                        return next;
                      });
                      setPageOffset(0);
                    }}
                  >
                    <option value="">All {colName}</option>
                    {vals.map((v) => (
                      <option key={v} value={v}>
                        {v}
                      </option>
                    ))}
                  </select>
                ))}
                {Object.keys(facetFilters).length > 0 && (
                  <button
                    type="button"
                    class="as-btn as-btn-sm"
                    onClick={() => {
                      setFacetFilters({});
                      setPageOffset(0);
                    }}
                  >
                    Clear
                  </button>
                )}
              </div>
            )}

            {createOpen && (
              <div class="as-data-create-box">
                <input
                  type="text"
                  class="as-search"
                  style="width:100%"
                  placeholder="Record ID (e.g. barn_owl)"
                  value={createId}
                  onInput={(e) => setCreateId((e.target as HTMLInputElement).value)}
                />
                <input
                  type="text"
                  class="as-search"
                  style="width:100%"
                  placeholder="Display name (optional)"
                  value={createTitle}
                  onInput={(e) => setCreateTitle((e.target as HTMLInputElement).value)}
                />
                <div class="as-btn-row">
                  <button type="button" class="as-btn as-btn-sm as-btn-primary" disabled={saving} onClick={() => void handleCreateRecord()}>
                    Create
                  </button>
                  <button type="button" class="as-btn as-btn-sm" onClick={() => setCreateOpen(false)}>
                    Cancel
                  </button>
                </div>
              </div>
            )}

            <div
              ref={listViewportRef}
              class="as-data-virtual-list"
              onScroll={(e) => setScrollTop((e.currentTarget as HTMLDivElement).scrollTop)}
            >
              {listLoading && items.length === 0 ? (
                <div class="as-muted" style="padding:14px;font-size:12px">
                  Loading records…
                </div>
              ) : items.length === 0 ? (
                <div class="as-muted" style="padding:14px;font-size:12px">
                  No matching records.
                </div>
              ) : (
                <div style={`position:relative;height:${items.length * VIRTUAL_ROW_HEIGHT}px`}>
                  {visibleItems.map((it, idx) => {
                    const rowIndex = startIdx + idx;
                    const summaryVals = it.summary ? Object.values(it.summary).filter((v) => v !== null && v !== undefined && v !== '') : [];
                    return (
                      <button
                        key={it.id}
                        type="button"
                        class={`as-data-row ${it.id === selectedRecordId ? 'active' : ''}`}
                        style={`position:absolute;top:${rowIndex * VIRTUAL_ROW_HEIGHT}px;left:0;right:0;height:${VIRTUAL_ROW_HEIGHT}px`}
                        onClick={() => onSelectRecord(it.id)}
                      >
                        <div class="as-data-row-top">
                          <span class="as-data-row-title">{it.title || it.id}</span>
                          {it.pack && <span class="as-pill as-pill-muted" style="font-size:9.5px;padding:0 5px">{it.pack}</span>}
                        </div>
                        <div class="as-data-row-sub as-mono">
                          {it.id}
                          {summaryVals.length > 0 ? ` · ${summaryVals.slice(0, 3).map(String).join(' · ')}` : ''}
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {totalItems > (listData?.limit ?? 500) && (
              <div class="as-data-pager">
                <button
                  type="button"
                  class="as-btn as-btn-sm"
                  disabled={pageOffset === 0}
                  onClick={() => setPageOffset(Math.max(0, pageOffset - (listData?.limit ?? 500)))}
                >
                  ← Prev
                </button>
                <span class="as-muted as-mono" style="font-size:11px">
                  {pageOffset + 1}–{Math.min(totalItems, pageOffset + items.length)} / {totalItems}
                </span>
                <button
                  type="button"
                  class="as-btn as-btn-sm"
                  disabled={pageOffset + items.length >= totalItems}
                  onClick={() => setPageOffset(pageOffset + (listData?.limit ?? 500))}
                >
                  Next →
                </button>
              </div>
            )}
          </aside>

          {/* Right Unity-Style Record Inspector */}
          <section class="as-data-inspector-pane">
            {detailLoading && !detail ? (
              <div class="as-muted" style="padding:24px">
                Loading record…
              </div>
            ) : !detail ? (
              <div class="as-muted" style="padding:24px">
                Select a record on the left to inspect or edit.
              </div>
            ) : (
              <>
                <div class="as-data-inspector-head">
                  <div style="min-width:0;display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                    <strong style="font-size:15px">{detail.title || detail.id}</strong>
                    <span class="as-pill as-pill-muted as-mono">{detail.id}</span>
                    {detail.pack && <span class="as-pill as-pill-gold">{detail.pack}</span>}
                    {(detail.layerOverrides ?? []).map((lo) => (
                      <span key={lo} class="as-pill as-pill-warn" title="Overridden by scenario/layer pack">
                        ↪ {lo}
                      </span>
                    ))}
                    {isReadOnly && (
                      <span class="as-pill as-pill-muted" title={readOnlyReason || 'Read-only'}>
                        🔒 Read-only
                      </span>
                    )}
                    {draftDirty && <span class="as-pill as-pill-warn">● Unsaved</span>}
                  </div>

                  <div class="as-btn-row" style="flex-shrink:0">
                    <button
                      type="button"
                      class={`as-btn as-btn-sm ${viewMode === 'inspector' ? 'active' : ''}`}
                      onClick={() => setViewMode('inspector')}
                    >
                      Inspector
                    </button>
                    <button
                      type="button"
                      class={`as-btn as-btn-sm ${viewMode === 'raw' ? 'active' : ''}`}
                      onClick={() => setViewMode('raw')}
                    >
                      Raw JSON
                    </button>
                    {activeCol?.validate && (
                      <button type="button" class="as-btn as-btn-sm" disabled={validating} onClick={() => void handleValidate()}>
                        {validating ? 'Validating…' : '✓ Validate'}
                      </button>
                    )}
                    {!isReadOnly && (
                      <>
                        <button
                          type="button"
                          class="as-btn as-btn-sm"
                          disabled={!draftDirty || saving}
                          onClick={() => {
                            setDraftRecord(detail.record);
                            setDraftRaw(detail.raw ?? JSON.stringify(detail.record, null, 2));
                            setDraftDirty(false);
                            setValErrors([]);
                            setValWarnings([]);
                            setConfirmSaveWarning(false);
                          }}
                        >
                          Revert
                        </button>
                        <button
                          type="button"
                          class="as-btn as-btn-sm as-btn-primary"
                          disabled={!draftDirty || saving}
                          onClick={() => void handleSaveRecord()}
                        >
                          {saving ? 'Saving…' : 'Save'}
                        </button>
                        {(activeCol?.source.kind === 'pack' || activeCol?.source.kind === 'plugin') && (
                          <button type="button" class="as-btn as-btn-sm" disabled={saving} onClick={() => void handleDeleteRecord()}>
                            Delete
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </div>

                {/* Custom Plugin Header Strip & Actions (e.g. Dagger People concept/pipeline/splat strip) */}
                {collectionHooks?.renderHeaderStrip && (
                  <CustomSlotHost
                    depsKey={`strip:${projectId}:${collectionId}:${detail.id}:${registryTick}`}
                    render={(el) => collectionHooks.renderHeaderStrip!(el, detail, editorCtx)}
                  />
                )}
                {collectionHooks?.renderHeaderActions && (
                  <CustomSlotHost
                    depsKey={`actions:${projectId}:${collectionId}:${detail.id}:${registryTick}`}
                    render={(el) => collectionHooks.renderHeaderActions!(el, detail, editorCtx)}
                  />
                )}

                {confirmSaveWarning && saveWarning && (
                  <div class="as-data-banner warn">
                    <span>⚠ {saveWarning}</span>
                    <div class="as-btn-row">
                      <button type="button" class="as-btn as-btn-sm as-btn-primary" onClick={() => void handleSaveRecord(true)}>
                        Confirm Save
                      </button>
                      <button type="button" class="as-btn as-btn-sm" onClick={() => setConfirmSaveWarning(false)}>
                        Cancel
                      </button>
                    </div>
                  </div>
                )}

                <ValidationBanner errors={valErrors} warnings={valWarnings} />

                {/* Inspector vs Raw JSON Body */}
                <div class="as-data-inspector-scroll">
                  {viewMode === 'raw' ? (
                    <textarea
                      class="as-textarea as-mono as-data-raw-editor"
                      readOnly={isReadOnly}
                      value={draftRaw}
                      onInput={(e) => {
                        setDraftRaw((e.target as HTMLTextAreaElement).value);
                        setDraftDirty(true);
                      }}
                    />
                  ) : Array.isArray(draftRecord) ? (
                    <RecordArrayInspector
                      items={draftRecord}
                      hints={activeCol?.fields ?? []}
                      readOnly={isReadOnly}
                      catalogRecords={catalogRecords}
                      refTargetIds={refTargetIds}
                      projectId={projectId}
                      linkifiers={linkifiers}
                      ctx={editorCtx}
                      onChange={(nextArr) => {
                        setDraftRecord(nextArr);
                        setDraftRaw(JSON.stringify(nextArr, null, 2));
                        setDraftDirty(true);
                        setConfirmSaveWarning(false);
                      }}
                    />
                  ) : draftRecord && typeof draftRecord === 'object' ? (
                    <div class="as-data-fields">
                      {descriptors.map((desc) => (
                        <FieldEditorRow
                          key={desc.path}
                          descriptor={desc}
                          value={(draftRecord as Record<string, unknown>)[desc.key]}
                          record={draftRecord}
                          readOnly={isReadOnly || desc.readOnly}
                          catalogRecords={catalogRecords}
                          refTargetIds={refTargetIds}
                          projectId={projectId}
                          linkifiers={linkifiers}
                          ctx={editorCtx}
                          onChange={(nextVal) => handleFieldChange(desc.path, nextVal)}
                        />
                      ))}
                    </div>
                  ) : (
                    <pre class="as-text-pre">{draftRaw}</pre>
                  )}

                  {/* Computed Reverse References ("Used by") — strictly computed, never persisted */}
                  {(detail.usedBy?.length ?? 0) > 0 && (
                    <div class="as-data-usedby">
                      <h4>Used by ({detail.usedBy!.length})</h4>
                      <div class="as-data-usedby-list">
                        {detail.usedBy!.map((ref, i) => (
                          <button
                            key={`${ref.collectionId}:${ref.recordId}:${ref.field}:${i}`}
                            type="button"
                            class="as-btn as-btn-sm"
                            onClick={() => onOpenDataRecord(ref.collectionId, ref.recordId)}
                          >
                            <span>{ref.collectionLabel || ref.collectionId}</span>
                            <span class="as-mono">{ref.recordTitle || ref.recordId}</span>
                            <span class="as-muted as-mono" style="font-size:10px">
                              .{ref.field}
                            </span>
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Custom Plugin Extra Sections */}
                  {collectionHooks?.renderExtraSections && (
                    <CustomSlotHost
                      depsKey={`extra:${projectId}:${collectionId}:${detail.id}:${registryTick}`}
                      render={(el) => collectionHooks.renderExtraSections!(el, detail, editorCtx)}
                    />
                  )}
                </div>
              </>
            )}
          </section>
        </div>
      )}

      {/* Git Dirty Files Commit / Revert Popover */}
      {gitPopoverOpen && gitStatus?.isGitRepo && (
        <div class="as-note-popover-bg" role="dialog" aria-modal="true" onClick={() => setGitPopoverOpen(false)}>
          <div class="as-note-popover" style="width:min(560px,92vw)" onClick={(e) => e.stopPropagation()}>
            <div class="as-note-popover-head">
              <div>
                <strong>Checkout Status ({gitStatus.branch || 'HEAD'})</strong>{' '}
                <span class="as-pill as-pill-muted">{gitStatus.isWorktree ? `worktree ${gitStatus.worktreeId}` : 'main checkout'}</span>
              </div>
              <button type="button" class="as-btn as-btn-sm" onClick={() => setGitPopoverOpen(false)}>
                ✕ Close
              </button>
            </div>
            <div class="as-note-popover-body" style="display:flex;flex-direction:column;gap:10px">
              {gitStatus.files.length === 0 ? (
                <div class="as-muted">Working tree is clean.</div>
              ) : (
                <>
                  <div style="display:flex;flex-direction:column;gap:4px;max-height:220px;overflow-y:auto">
                    {gitStatus.files.map((f) => (
                      <label key={f.path} style="display:flex;align-items:center;gap:8px;font-size:12px">
                        <input
                          type="checkbox"
                          checked={Boolean(gitSelectedPaths[f.path])}
                          onChange={(e) =>
                            setGitSelectedPaths((prev) => ({
                              ...prev,
                              [f.path]: (e.target as HTMLInputElement).checked,
                            }))
                          }
                        />
                        <span class="as-pill as-pill-muted as-mono" style="font-size:10px">
                          {f.status}
                        </span>
                        <span class="as-mono">{f.path}</span>
                      </label>
                    ))}
                  </div>
                  <input
                    type="text"
                    class="as-search"
                    style="width:100%"
                    placeholder="Commit message (e.g. data: tune wolf movement speed)"
                    value={gitCommitMsg}
                    onInput={(e) => setGitCommitMsg((e.target as HTMLInputElement).value)}
                  />
                  <div class="as-btn-row">
                    <button
                      type="button"
                      class="as-btn as-btn-primary"
                      disabled={gitBusy || !gitCommitMsg.trim()}
                      onClick={() => void handleGitCommit()}
                    >
                      {gitBusy ? 'Working…' : 'Commit Selected'}
                    </button>
                    <button type="button" class="as-btn" disabled={gitBusy} onClick={() => void handleGitRevert()}>
                      Revert Selected
                    </button>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function ValidationBanner({
  errors,
  warnings,
}: {
  errors: DataValidationIssue[];
  warnings: DataValidationIssue[];
}) {
  if (!errors.length && !warnings.length) return null;
  return (
    <div class="as-data-validation">
      {errors.map((e, i) => (
        <div key={`e-${i}`} class="as-data-val-row err">
          <strong>Error</strong>
          {e.path && <code class="as-mono">{e.path}</code>}
          <span>{e.message}</span>
        </div>
      ))}
      {warnings.map((w, i) => (
        <div key={`w-${i}`} class="as-data-val-row warn">
          <strong>Warn</strong>
          {w.path && <code class="as-mono">{w.path}</code>}
          <span>{w.message}</span>
        </div>
      ))}
    </div>
  );
}

function FieldEditorRow({
  descriptor,
  value,
  record,
  readOnly,
  catalogRecords,
  refTargetIds,
  projectId,
  linkifiers,
  ctx,
  onChange,
}: {
  descriptor: FieldDescriptor;
  value: unknown;
  record: unknown;
  readOnly: boolean;
  catalogRecords: AssetRecord[];
  refTargetIds: Record<string, DataListItem[]>;
  projectId: string;
  linkifiers: LinkifierRule[];
  ctx: DataEditorContext;
  onChange: (nextVal: unknown) => void;
}) {
  const [expanded, setExpanded] = useState(descriptor.widget !== 'object' && descriptor.widget !== 'array');
  const [tagDraft, setTagDraft] = useState('');
  const hint = descriptor.hint;

  const customDrawer = descriptor.widget === 'drawer' && hint?.drawer ? getPropertyDrawer(hint.drawer) : undefined;

  const matchingAssets = useMemo(() => {
    if (descriptor.widget !== 'assetRef') return [];
    const cat = hint?.category;
    return cat ? catalogRecords.filter((r) => r.category === cat) : catalogRecords;
  }, [descriptor.widget, hint?.category, catalogRecords]);

  const linkedAsset = useMemo(() => {
    if (descriptor.widget !== 'assetRef' || typeof value !== 'string' || !value) return undefined;
    return matchingAssets.find((r) => r.id === value || r.name === value || r.primaryFile?.path === value);
  }, [descriptor.widget, value, matchingAssets]);

  const renderControl = () => {
    if (customDrawer) {
      return (
        <CustomDrawerField
          drawer={customDrawer}
          path={descriptor.path}
          value={value}
          record={record}
          hint={hint}
          readOnly={readOnly}
          onChange={onChange}
          ctx={ctx}
        />
      );
    }

    switch (descriptor.widget) {
      case 'boolean':
        return (
          <label class="as-data-bool">
            <input
              type="checkbox"
              disabled={readOnly}
              checked={Boolean(value)}
              onChange={(e) => onChange((e.target as HTMLInputElement).checked)}
            />
            <span>{Boolean(value) ? 'true' : 'false'}</span>
          </label>
        );

      case 'number':
      case 'slider':
        return (
          <div class="as-data-num-wrap">
            {descriptor.widget === 'slider' && hint?.min !== undefined && hint?.max !== undefined && (
              <input
                type="range"
                min={hint.min}
                max={hint.max}
                step={hint.step ?? 'any'}
                disabled={readOnly}
                value={typeof value === 'number' ? value : 0}
                onInput={(e) => onChange(Number((e.target as HTMLInputElement).value))}
              />
            )}
            <input
              type="number"
              class="as-data-input as-mono"
              step={hint?.step ?? 'any'}
              min={hint?.min}
              max={hint?.max}
              readOnly={readOnly}
              value={typeof value === 'number' ? String(value) : ''}
              onInput={(e) => {
                const n = Number((e.target as HTMLInputElement).value);
                if (Number.isFinite(n)) onChange(n);
              }}
            />
            {descriptor.unit && <span class="as-data-unit">{descriptor.unit}</span>}
          </div>
        );

      case 'select':
        return (
          <select
            class="as-select"
            disabled={readOnly}
            value={typeof value === 'string' ? value : ''}
            onChange={(e) => onChange((e.target as HTMLSelectElement).value)}
          >
            <option value="">—</option>
            {(hint?.options ?? []).map((opt) => (
              <option key={opt} value={opt}>
                {opt}
              </option>
            ))}
          </select>
        );

      case 'color':
        return (
          <div class="as-data-num-wrap">
            <input
              type="color"
              disabled={readOnly}
              value={typeof value === 'string' && /^#[0-9a-fA-F]{6}$/.test(value) ? value : '#888888'}
              onInput={(e) => onChange((e.target as HTMLInputElement).value)}
            />
            <input
              type="text"
              class="as-data-input as-mono"
              readOnly={readOnly}
              value={typeof value === 'string' ? value : ''}
              onInput={(e) => onChange((e.target as HTMLInputElement).value)}
            />
          </div>
        );

      case 'multiline':
        return (
          <textarea
            class="as-textarea"
            rows={3}
            readOnly={readOnly}
            value={typeof value === 'string' ? value : ''}
            onInput={(e) => onChange((e.target as HTMLTextAreaElement).value)}
          />
        );

      case 'tags': {
        const list = Array.isArray(value) ? value.map(String) : [];
        return (
          <div class="as-data-tags">
            <div class="as-data-tag-chips">
              {list.map((tag, i) => (
                <span key={`${tag}-${i}`} class="as-pill as-pill-muted">
                  {tag}
                  {!readOnly && (
                    <button
                      type="button"
                      class="as-data-tag-x"
                      onClick={() => onChange(list.filter((_, idx) => idx !== i))}
                    >
                      ×
                    </button>
                  )}
                </span>
              ))}
            </div>
            {!readOnly && (
              <div class="as-data-num-wrap">
                <input
                  type="text"
                  class="as-data-input"
                  placeholder="Add tag…"
                  value={tagDraft}
                  onInput={(e) => setTagDraft((e.target as HTMLInputElement).value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && tagDraft.trim()) {
                      e.preventDefault();
                      onChange([...list, tagDraft.trim()]);
                      setTagDraft('');
                    }
                  }}
                />
                <button
                  type="button"
                  class="as-btn as-btn-sm"
                  onClick={() => {
                    if (!tagDraft.trim()) return;
                    onChange([...list, tagDraft.trim()]);
                    setTagDraft('');
                  }}
                >
                  +
                </button>
              </div>
            )}
          </div>
        );
      }

      case 'assetRef': {
        const strVal = typeof value === 'string' ? value : '';
        const listId = `as-asset-ref-${descriptor.path.replace(/[^a-z0-9]/gi, '_')}`;
        return (
          <div class="as-data-ref-wrap">
            {linkedAsset?.primaryFile?.kind === 'image' && (
              <img
                src={mediaUrl(projectId, linkedAsset.primaryFile)}
                alt={linkedAsset.name}
                class="as-data-ref-thumb"
              />
            )}
            <input
              type="text"
              class="as-data-input as-mono"
              list={listId}
              readOnly={readOnly}
              value={strVal}
              placeholder={hint?.category ? `Pick ${hint.category} asset…` : 'Asset ID…'}
              onInput={(e) => onChange((e.target as HTMLInputElement).value)}
            />
            <datalist id={listId}>
              {matchingAssets.slice(0, 300).map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </datalist>
            {(linkedAsset || strVal) && (
              <button
                type="button"
                class="as-btn as-btn-sm"
                onClick={() => ctx.openAsset(linkedAsset?.id || strVal)}
              >
                Asset ↗
              </button>
            )}
          </div>
        );
      }

      case 'conceptRef': {
        const strVal = typeof value === 'string' ? value : '';
        return (
          <div class="as-data-ref-wrap">
            <input
              type="text"
              class="as-data-input as-mono"
              readOnly={readOnly}
              value={strVal}
              placeholder="Concept subject…"
              onInput={(e) => onChange((e.target as HTMLInputElement).value)}
            />
            {strVal && (
              <button type="button" class="as-btn as-btn-sm" onClick={() => ctx.openConcept(strVal)}>
                Concepts ↗
              </button>
            )}
          </div>
        );
      }

      case 'pipelineRef': {
        const strVal = typeof value === 'string' ? value : '';
        return (
          <div class="as-data-ref-wrap">
            <input
              type="text"
              class="as-data-input as-mono"
              readOnly={readOnly}
              value={strVal}
              placeholder="Pipeline workspace dir…"
              onInput={(e) => onChange((e.target as HTMLInputElement).value)}
            />
            {strVal && (
              <button type="button" class="as-btn as-btn-sm" onClick={() => ctx.openPipeline(strVal)}>
                Pipeline ↗
              </button>
            )}
          </div>
        );
      }

      case 'editorRef': {
        const strVal = typeof value === 'string' ? value : '';
        const targetEditor = hint?.target || strVal;
        return (
          <div class="as-data-ref-wrap">
            <input
              type="text"
              class="as-data-input as-mono"
              readOnly={readOnly}
              value={strVal}
              onInput={(e) => onChange((e.target as HTMLInputElement).value)}
            />
            {targetEditor && (
              <button type="button" class="as-btn as-btn-sm" onClick={() => ctx.openEditor(targetEditor)}>
                Open {targetEditor} ↗
              </button>
            )}
          </div>
        );
      }

      case 'recordRef': {
        const strVal = typeof value === 'string' ? value : '';
        const targetCol = hint?.target || '';
        const candidates = targetCol ? refTargetIds[targetCol] ?? [] : [];
        const listId = `as-rec-ref-${targetCol}-${descriptor.path.replace(/[^a-z0-9]/gi, '_')}`;
        return (
          <div class="as-data-ref-wrap">
            <input
              type="text"
              class="as-data-input as-mono"
              list={listId}
              readOnly={readOnly}
              value={strVal}
              placeholder={targetCol ? `${targetCol} record ID…` : 'Record ID…'}
              onInput={(e) => onChange((e.target as HTMLInputElement).value)}
            />
            <datalist id={listId}>
              {candidates.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.title}
                </option>
              ))}
            </datalist>
            {targetCol && strVal && (
              <button type="button" class="as-btn as-btn-sm" onClick={() => ctx.openDataRecord(targetCol, strVal)}>
                {targetCol} ↗
              </button>
            )}
          </div>
        );
      }

      case 'pluginRef': {
        const strVal = typeof value === 'string' ? value : '';
        const pluginId = hint?.target || '';
        const route = `${hint?.routePrefix ?? ''}${strVal}`;
        return (
          <div class="as-data-ref-wrap">
            <input
              type="text"
              class="as-data-input as-mono"
              readOnly={readOnly}
              value={strVal}
              onInput={(e) => onChange((e.target as HTMLInputElement).value)}
            />
            {pluginId && (
              <button type="button" class="as-btn as-btn-sm" onClick={() => ctx.openPlugin(pluginId, route)}>
                {pluginId} ↗
              </button>
            )}
          </div>
        );
      }

      case 'object': {
        const objVal = value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
        const childDescs = buildFieldDescriptors(objVal, [], undefined, descriptor.path);
        return (
          <div class="as-data-nested">
            <button type="button" class="as-btn as-btn-sm" onClick={() => setExpanded((v) => !v)}>
              {expanded ? '▾' : '▸'} {Object.keys(objVal).length} fields
            </button>
            {expanded && (
              <div class="as-data-nested-body">
                {childDescs.map((cd) => (
                  <FieldEditorRow
                    key={cd.path}
                    descriptor={cd}
                    value={objVal[cd.key]}
                    record={record}
                    readOnly={readOnly || cd.readOnly}
                    catalogRecords={catalogRecords}
                    refTargetIds={refTargetIds}
                    projectId={projectId}
                    linkifiers={linkifiers}
                    ctx={ctx}
                    onChange={(nextChild) => onChange({ ...objVal, [cd.key]: nextChild })}
                  />
                ))}
              </div>
            )}
          </div>
        );
      }

      case 'array': {
        const arrVal = Array.isArray(value) ? value : [];
        return (
          <div class="as-data-nested">
            <div class="as-btn-row">
              <button type="button" class="as-btn as-btn-sm" onClick={() => setExpanded((v) => !v)}>
                {expanded ? '▾' : '▸'} {arrVal.length} items
              </button>
              {!readOnly && (
                <button
                  type="button"
                  class="as-btn as-btn-sm"
                  onClick={() => {
                    const sample = arrVal.length > 0 ? arrVal[arrVal.length - 1] : '';
                    const blank =
                      typeof sample === 'number'
                        ? 0
                        : typeof sample === 'boolean'
                          ? false
                          : sample && typeof sample === 'object'
                            ? {}
                            : '';
                    onChange([...arrVal, blank]);
                    setExpanded(true);
                  }}
                >
                  + Add
                </button>
              )}
            </div>
            {expanded && (
              <div class="as-data-nested-body">
                {arrVal.map((item, idx) => (
                  <div key={idx} class="as-data-arr-item">
                    <span class="as-muted as-mono" style="font-size:10px;min-width:22px">
                      [{idx}]
                    </span>
                    <div style="flex:1;min-width:0">
                      {item !== null && typeof item === 'object' ? (
                        <textarea
                          class="as-textarea as-mono"
                          rows={3}
                          readOnly={readOnly}
                          value={JSON.stringify(item, null, 2)}
                          onChange={(e) => {
                            try {
                              const parsed = JSON.parse((e.target as HTMLTextAreaElement).value);
                              const next = [...arrVal];
                              next[idx] = parsed;
                              onChange(next);
                            } catch {
                              // keep editing until valid JSON
                            }
                          }}
                        />
                      ) : (
                        <input
                          type={typeof item === 'number' ? 'number' : 'text'}
                          class="as-data-input"
                          readOnly={readOnly}
                          value={item === null || item === undefined ? '' : String(item)}
                          onInput={(e) => {
                            const raw = (e.target as HTMLInputElement).value;
                            const next = [...arrVal];
                            next[idx] = typeof item === 'number' ? Number(raw) : raw;
                            onChange(next);
                          }}
                        />
                      )}
                    </div>
                    {!readOnly && (
                      <button
                        type="button"
                        class="as-btn as-btn-sm"
                        title="Remove item"
                        onClick={() => onChange(arrVal.filter((_, i) => i !== idx))}
                      >
                        ×
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        );
      }

      default:
        return (
          <div style="display:flex;flex-direction:column;gap:4px">
            <input
              type="text"
              class="as-data-input"
              readOnly={readOnly}
              value={value === null || value === undefined ? '' : typeof value === 'string' ? value : JSON.stringify(value)}
              onInput={(e) => onChange((e.target as HTMLInputElement).value)}
            />
            {readOnly && typeof value === 'string' && linkifiers.length > 0 && /(#\d+|DEC-\d+|CNT-\d+)/.test(value) && (
              <div class="as-muted" style="font-size:11px">
                <LinkifiedText text={value} rules={linkifiers} />
              </div>
            )}
          </div>
        );
    }
  };

  return (
    <div class="as-data-field-row">
      <div class="as-data-field-label">
        <span>{descriptor.label}</span>
        <span class="as-data-field-meta">
          {descriptor.origin && (
            <span class="as-pill as-pill-muted" style="font-size:9.5px;padding:0 5px" title={`Inherited / resolved from ${descriptor.origin}`}>
              {descriptor.origin}
            </span>
          )}
          {hint?.help && (
            <span class="as-muted" style="font-size:10.5px" title={hint.help}>
              ⓘ
            </span>
          )}
        </span>
      </div>
      <div class="as-data-field-control">{renderControl()}</div>
    </div>
  );
}

/**
 * Editable inspector for array-valued map records (e.g. `{"people": {"inn": [...]}}`),
 * rendering each object element as a collapsible Unity-style field card with add/reorder/remove.
 */
function RecordArrayInspector({
  items,
  hints,
  readOnly,
  catalogRecords,
  refTargetIds,
  projectId,
  linkifiers,
  ctx,
  onChange,
}: {
  items: unknown[];
  hints: DataFieldHint[];
  readOnly: boolean;
  catalogRecords: AssetRecord[];
  refTargetIds: Record<string, DataListItem[]>;
  projectId: string;
  linkifiers: LinkifierRule[];
  ctx: DataEditorContext;
  onChange: (next: unknown[]) => void;
}) {
  const [collapsed, setCollapsed] = useState<Record<number, boolean>>({});

  const addEntry = () => {
    const sample = items.length > 0 ? items[items.length - 1] : null;
    let blank: unknown = '';
    if (sample && typeof sample === 'object' && !Array.isArray(sample)) {
      const obj: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(sample as Record<string, unknown>)) {
        obj[k] = typeof v === 'number' ? 0 : typeof v === 'boolean' ? false : Array.isArray(v) ? [] : '';
      }
      blank = obj;
    } else if (typeof sample === 'number') {
      blank = 0;
    } else if (typeof sample === 'boolean') {
      blank = false;
    } else if (sample === null) {
      blank = {};
    }
    onChange([...items, blank]);
  };

  const moveItem = (idx: number, delta: number) => {
    const nextIdx = idx + delta;
    if (nextIdx < 0 || nextIdx >= items.length) return;
    const copy = [...items];
    const [el] = copy.splice(idx, 1);
    copy.splice(nextIdx, 0, el);
    onChange(copy);
  };

  return (
    <div class="as-data-arr-root">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px">
        <span class="as-muted as-mono" style="font-size:11.5px">
          {items.length} item{items.length === 1 ? '' : 's'}
        </span>
        {!readOnly && (
          <button type="button" class="as-btn as-btn-sm as-btn-primary" onClick={addEntry}>
            + Add Item
          </button>
        )}
      </div>

      {items.length === 0 ? (
        <div class="as-muted" style="font-size:12px;padding:8px 0">
          Empty array.
        </div>
      ) : (
        items.map((item, idx) => {
          const isObj = item !== null && typeof item === 'object' && !Array.isArray(item);
          const obj = isObj ? (item as Record<string, unknown>) : null;
          const summaryTitle = obj
            ? String(obj.name ?? obj.title ?? obj.id ?? obj.role ?? obj.kind ?? `Item ${idx + 1}`)
            : `Item ${idx + 1}`;
          const isClosed = Boolean(collapsed[idx]);
          return (
            <div key={idx} class="as-data-arr-card">
              <div class="as-data-arr-card-head">
                <button
                  type="button"
                  class="as-json-tree-toggle"
                  onClick={() => setCollapsed((prev) => ({ ...prev, [idx]: !prev[idx] }))}
                >
                  <span>{isClosed ? '▸' : '▾'}</span>
                  <span class="as-muted as-mono" style="font-size:10.5px">
                    [{idx}]
                  </span>
                  <strong>{summaryTitle}</strong>
                </button>
                {!readOnly && (
                  <div class="as-btn-row">
                    <button
                      type="button"
                      class="as-btn as-btn-sm"
                      disabled={idx === 0}
                      title="Move up"
                      onClick={() => moveItem(idx, -1)}
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      class="as-btn as-btn-sm"
                      disabled={idx === items.length - 1}
                      title="Move down"
                      onClick={() => moveItem(idx, 1)}
                    >
                      ↓
                    </button>
                    <button
                      type="button"
                      class="as-btn as-btn-sm"
                      title="Remove item"
                      onClick={() => onChange(items.filter((_, i) => i !== idx))}
                    >
                      ×
                    </button>
                  </div>
                )}
              </div>
              {!isClosed && (
                <div class="as-data-arr-card-body">
                  {obj ? (
                    <div class="as-data-fields">
                      {buildFieldDescriptors(obj, hints).map((desc) => (
                        <FieldEditorRow
                          key={desc.path}
                          descriptor={desc}
                          value={obj[desc.key]}
                          record={obj}
                          readOnly={readOnly || desc.readOnly}
                          catalogRecords={catalogRecords}
                          refTargetIds={refTargetIds}
                          projectId={projectId}
                          linkifiers={linkifiers}
                          ctx={ctx}
                          onChange={(nextVal) => {
                            const nextItem = setValueAtPath(obj, desc.path, nextVal);
                            const nextArr = [...items];
                            nextArr[idx] = nextItem;
                            onChange(nextArr);
                          }}
                        />
                      ))}
                    </div>
                  ) : (
                    <input
                      type={typeof item === 'number' ? 'number' : 'text'}
                      class="as-data-input"
                      readOnly={readOnly}
                      value={item === null || item === undefined ? '' : String(item)}
                      onInput={(e) => {
                        const raw = (e.target as HTMLInputElement).value;
                        const nextArr = [...items];
                        nextArr[idx] = typeof item === 'number' ? Number(raw) : raw;
                        onChange(nextArr);
                      }}
                    />
                  )}
                </div>
              )}
            </div>
          );
        })
      )}
    </div>
  );
}
