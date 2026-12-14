import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { LinkifierRule } from '@asset-studio/editor-data';
import {
  apiBase,
  apiJson,
  type DocDetail,
  type DocListResponse,
  type DocSummary,
  type FrontmatterPatch,
} from './api.js';
import { MarkdownView } from './MarkdownView.js';

export interface DocsViewProps {
  projectId: string;
  selectedDocPath: string;
  linkifiers?: LinkifierRule[];
  onSelectDoc: (path: string) => void;
  onOpenAsset: (assetId: string) => void;
  onOpenTask?: (taskId: number) => void;
  onDocsCountChange?: (total: number, pinned: DocSummary[]) => void;
  onToast: (msg: string) => void;
}

type BrowseGroup = 'folders' | 'types' | 'tags';
type ViewMode = 'preview' | 'split' | 'edit';

const DOC_TYPES = ['note', 'spec', 'design', 'adr', 'art-direction', 'lore', 'reference', 'playbook'];
const DOC_STATUSES = ['active', 'draft', 'superseded', 'archived'];

function statusPillClass(status: string): string {
  switch (status) {
    case 'active':
      return 'as-pill-ok';
    case 'draft':
      return 'as-pill-warn';
    case 'superseded':
    case 'archived':
      return 'as-pill-muted';
    default:
      return 'as-pill-muted';
  }
}

function stripFrontmatterClient(raw: string): string {
  const norm = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  if (!norm.startsWith('---\n')) return norm;
  const lines = norm.split('\n');
  for (let i = 1; i < lines.length; i++) {
    const t = lines[i].trim();
    if (t === '---' || t === '...') {
      return lines.slice(i + 1).join('\n').replace(/^\n/, '');
    }
  }
  return norm;
}

export function DocsView({
  projectId,
  selectedDocPath,
  linkifiers = [],
  onSelectDoc,
  onOpenAsset,
  onOpenTask,
  onDocsCountChange,
  onToast,
}: DocsViewProps) {
  const [listData, setListData] = useState<DocListResponse | null>(null);
  const [loadingList, setLoadingList] = useState(false);
  const [listError, setListError] = useState('');

  const [query, setQuery] = useState('');
  const [browseGroup, setBrowseGroup] = useState<BrowseGroup>('folders');
  const [filterType, setFilterType] = useState('all');
  const [filterStatus, setFilterStatus] = useState('all');
  const [filterTag, setFilterTag] = useState('');
  const [filterFolder, setFilterFolder] = useState('');
  const [pinnedOnly, setPinnedOnly] = useState(false);

  const [detail, setDetail] = useState<DocDetail | null>(null);
  const [loadingDoc, setLoadingDoc] = useState(false);
  const [docError, setDocError] = useState('');

  const [viewMode, setViewMode] = useState<ViewMode>('preview');
  const [draftRaw, setDraftRaw] = useState('');
  const [saving, setSaving] = useState(false);
  const [conflictMsg, setConflictMsg] = useState('');
  const [showOutline, setShowOutline] = useState(true);

  // Frontmatter inline editing helpers
  const [tagInput, setTagInput] = useState('');
  const [editingSummary, setEditingSummary] = useState(false);
  const [summaryDraft, setSummaryDraft] = useState('');

  // Create doc modal
  const [createOpen, setCreateOpen] = useState(false);
  const [newTemplate, setNewTemplate] = useState('spec');
  const [newPath, setNewPath] = useState('docs/specs/new-doc.md');
  const [newTitle, setNewTitle] = useState('');
  const [newTags, setNewTags] = useState('');
  const [newSummary, setNewSummary] = useState('');
  const [newPinned, setNewPinned] = useState(false);
  const [creating, setCreating] = useState(false);

  const editorRef = useRef<HTMLTextAreaElement | null>(null);

  const isDirty = detail !== null && draftRaw !== detail.raw;

  const fetchList = useCallback(
    async (refresh = false) => {
      if (!projectId) return;
      setLoadingList(true);
      setListError('');
      try {
        const params = new URLSearchParams();
        if (query.trim()) params.set('q', query.trim());
        if (filterType !== 'all') params.set('type', filterType);
        if (filterStatus !== 'all') params.set('status', filterStatus);
        if (filterTag) params.set('tag', filterTag);
        if (filterFolder) params.set('folder', filterFolder);
        if (pinnedOnly) params.set('pinned', '1');
        if (refresh) params.set('refresh', '1');
        const qs = params.toString();
        const res = await apiJson<DocListResponse>(`${apiBase(projectId)}/docs${qs ? `?${qs}` : ''}`);
        setListData(res);
        if (!query.trim() && filterType === 'all' && filterStatus === 'all' && !filterTag && !filterFolder && !pinnedOnly) {
          onDocsCountChange?.(
            res.total,
            res.docs.filter((d) => d.pinned),
          );
        }
        // Auto-select first doc if none selected yet
        if (!selectedDocPath && res.docs.length > 0) {
          onSelectDoc(res.docs[0].path);
        }
      } catch (e) {
        setListError(e instanceof Error ? e.message : String(e));
      } finally {
        setLoadingList(false);
      }
    },
    [projectId, query, filterType, filterStatus, filterTag, filterFolder, pinnedOnly, selectedDocPath, onSelectDoc, onDocsCountChange],
  );

  useEffect(() => {
    const t = setTimeout(() => {
      void fetchList(false);
    }, query ? 140 : 0);
    return () => clearTimeout(t);
  }, [fetchList, query]);

  const fetchDoc = useCallback(
    async (docPath: string) => {
      if (!projectId || !docPath) {
        setDetail(null);
        setDraftRaw('');
        return;
      }
      setLoadingDoc(true);
      setDocError('');
      setConflictMsg('');
      try {
        const d = await apiJson<DocDetail>(`${apiBase(projectId)}/docs/get?path=${encodeURIComponent(docPath)}`);
        setDetail(d);
        setDraftRaw(d.raw);
        setSummaryDraft(d.summary ?? '');
        setEditingSummary(false);
        if (!d.writable && viewMode !== 'preview') {
          setViewMode('preview');
        }
      } catch (e) {
        setDocError(e instanceof Error ? e.message : String(e));
        setDetail(null);
      } finally {
        setLoadingDoc(false);
      }
    },
    [projectId, viewMode],
  );

  useEffect(() => {
    void fetchDoc(selectedDocPath);
  }, [selectedDocPath, projectId]);

  const handleSave = useCallback(
    async (force = false) => {
      if (!detail || !detail.writable || saving) return;
      setSaving(true);
      setConflictMsg('');
      try {
        const updated = await apiJson<DocDetail>(`${apiBase(projectId)}/docs/save`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            path: detail.path,
            raw: draftRaw,
            expectedSha256: force ? '' : detail.sha256,
          }),
        });
        setDetail(updated);
        setDraftRaw(updated.raw);
        onToast(`Saved ${updated.path}`);
        void fetchList(false);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (msg.includes('409') || msg.toLowerCase().includes('modified on disk')) {
          setConflictMsg('This file was modified on disk since you opened it.');
        } else {
          onToast(`Save failed: ${msg}`);
        }
      } finally {
        setSaving(false);
      }
    },
    [detail, draftRaw, projectId, saving, fetchList, onToast],
  );

  // Cmd/Ctrl+S shortcut in edit/split mode
  useEffect(() => {
    if (viewMode === 'preview') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        if (isDirty) void handleSave(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [viewMode, isDirty, handleSave]);

  const handlePatchMeta = useCallback(
    async (patch: FrontmatterPatch) => {
      if (!detail || !detail.writable) return;
      if (isDirty) {
        onToast('Save or discard your markdown edits before changing frontmatter.');
        return;
      }
      try {
        const updated = await apiJson<DocDetail>(`${apiBase(projectId)}/docs/meta`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            path: detail.path,
            expectedSha256: detail.sha256,
            patch,
          }),
        });
        setDetail(updated);
        setDraftRaw(updated.raw);
        setSummaryDraft(updated.summary ?? '');
        onToast('Updated frontmatter');
        void fetchList(false);
      } catch (e) {
        onToast(`Frontmatter update failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    },
    [detail, isDirty, projectId, fetchList, onToast],
  );

  const handleCreateDoc = async (e: Event) => {
    e.preventDefault();
    if (!newPath.trim() || creating) return;
    setCreating(true);
    try {
      const tags = newTags
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean);
      const created = await apiJson<DocDetail>(`${apiBase(projectId)}/docs/create`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          path: newPath.trim(),
          title: newTitle.trim() || undefined,
          template: newTemplate,
          tags,
          summary: newSummary.trim() || undefined,
          pinned: newPinned,
        }),
      });
      setCreateOpen(false);
      setNewTitle('');
      setNewTags('');
      setNewSummary('');
      setNewPinned(false);
      onSelectDoc(created.path);
      setDetail(created);
      setDraftRaw(created.raw);
      setViewMode('split');
      onToast(`Created ${created.path}`);
      void fetchList(true);
    } catch (err) {
      onToast(`Create failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setCreating(false);
    }
  };

  const resolveMediaUrl = useCallback(
    (ref: string) => {
      const doc = detail?.path ?? selectedDocPath;
      return `${apiBase(projectId)}/docs/asset?doc=${encodeURIComponent(doc)}&ref=${encodeURIComponent(ref)}`;
    },
    [projectId, detail?.path, selectedDocPath],
  );

  const handleOpenDocLink = useCallback(
    (target: string) => {
      const docsList = listData?.docs ?? [];
      const lower = target.toLowerCase().replace(/^\/+/, '');
      const exact =
        docsList.find((d) => d.path.toLowerCase() === lower) ??
        docsList.find((d) => d.path.toLowerCase() === `${lower}.md`) ??
        docsList.find((d) => d.slug.toLowerCase() === lower) ??
        docsList.find((d) => d.path.toLowerCase().endsWith(`/${lower}.md`) || d.path.toLowerCase().endsWith(`/${lower}`));
      const nextPath = exact ? exact.path : target.endsWith('.md') ? target : `${target}.md`;
      if (isDirty && !window.confirm('Discard unsaved changes to this document?')) return;
      onSelectDoc(nextPath);
    },
    [listData, isDirty, onSelectDoc],
  );

  const handleSwitchDoc = (path: string) => {
    if (path === selectedDocPath) return;
    if (isDirty && !window.confirm('Discard unsaved changes to this document?')) return;
    onSelectDoc(path);
  };

  const previewBody = useMemo(() => {
    if (!detail) return '';
    return isDirty ? stripFrontmatterClient(draftRaw) : detail.body;
  }, [detail, isDirty, draftRaw]);

  const groupedDocs = useMemo(() => {
    const docs = listData?.docs ?? [];
    const map = new Map<string, DocSummary[]>();
    for (const d of docs) {
      if (browseGroup === 'folders') {
        const key = d.folder || '(root)';
        const arr = map.get(key) ?? [];
        arr.push(d);
        map.set(key, arr);
      } else if (browseGroup === 'types') {
        const key = d.type || 'note';
        const arr = map.get(key) ?? [];
        arr.push(d);
        map.set(key, arr);
      } else {
        const tags = d.tags && d.tags.length > 0 ? d.tags : ['(untagged)'];
        for (const t of tags) {
          const arr = map.get(t) ?? [];
          arr.push(d);
          map.set(t, arr);
        }
      }
    }
    return Array.from(map.entries()).sort((a, b) => a[0].localeCompare(b[0]));
  }, [listData, browseGroup]);

  const openCreateModal = () => {
    const tpl = (listData?.templates ?? []).find((t) => t.id === newTemplate);
    const dir = tpl?.defaultDir || 'docs';
    setNewPath(`${dir}/untitled.md`);
    setCreateOpen(true);
  };

  const handleTemplateChange = (tplId: string) => {
    setNewTemplate(tplId);
    const tpl = (listData?.templates ?? []).find((t) => t.id === tplId);
    const dir = tpl?.defaultDir || 'docs';
    const currentFile = newPath.split('/').pop() || 'untitled.md';
    setNewPath(`${dir}/${currentFile}`);
  };

  const addTag = () => {
    const clean = tagInput.trim().toLowerCase();
    if (!clean || !detail) return;
    const current = detail.tags ?? [];
    if (!current.includes(clean)) {
      void handlePatchMeta({ tags: [...current, clean] });
    }
    setTagInput('');
  };

  const removeTag = (tag: string) => {
    if (!detail) return;
    const next = (detail.tags ?? []).filter((t) => t !== tag);
    void handlePatchMeta({ tags: next });
  };

  const clearFilters = () => {
    setQuery('');
    setFilterType('all');
    setFilterStatus('all');
    setFilterTag('');
    setFilterFolder('');
    setPinnedOnly(false);
  };

  const hasFilters = Boolean(query.trim() || filterType !== 'all' || filterStatus !== 'all' || filterTag || filterFolder || pinnedOnly);

  return (
    <div class="as-docs-shell">
      {/* Left pane: search, grouping, filters, and doc list */}
      <aside class="as-docs-sidebar">
        <div class="as-docs-sidebar-head">
          <div class="as-row-head" style="margin-bottom:8px">
            <strong>Docs ({listData?.total ?? 0})</strong>
            <div class="as-toolbar-group">
              <button type="button" class="as-btn as-btn-sm" title="Refresh docs index" onClick={() => void fetchList(true)}>
                ↻
              </button>
              {listData?.writable && (
                <button type="button" class="as-btn as-btn-sm as-btn-primary" onClick={openCreateModal}>
                  + New
                </button>
              )}
            </div>
          </div>

          <input
            type="search"
            class="as-search"
            style="width:100%;margin-bottom:8px"
            placeholder="Search docs, tags, headings…"
            value={query}
            onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
          />

          <div class="as-docs-seg">
            {(['folders', 'types', 'tags'] as const).map((g) => (
              <button
                key={g}
                type="button"
                class={`as-btn as-btn-sm ${browseGroup === g ? 'active' : ''}`}
                onClick={() => setBrowseGroup(g)}
              >
                {g === 'folders' ? 'Folders' : g === 'types' ? 'Types' : 'Tags'}
              </button>
            ))}
          </div>

          <div class="as-docs-filters">
            <select
              class="as-select"
              style="flex:1;min-width:0;font-size:11.5px;padding:3px 6px"
              value={filterStatus}
              onChange={(e) => setFilterStatus((e.target as HTMLSelectElement).value)}
              aria-label="Filter by status"
            >
              <option value="all">All statuses</option>
              {DOC_STATUSES.map((s) => (
                <option key={s} value={s}>{s}</option>
              ))}
            </select>
            <button
              type="button"
              class={`as-btn as-btn-sm ${pinnedOnly ? 'active' : ''}`}
              title="Only pinned docs"
              onClick={() => setPinnedOnly((v) => !v)}
            >
              ★
            </button>
            {hasFilters && (
              <button type="button" class="as-btn as-btn-sm" title="Clear filters" onClick={clearFilters}>
                ✕
              </button>
            )}
          </div>

          {(filterTag || filterType !== 'all' || filterFolder) && (
            <div class="as-docs-active-chips">
              {filterType !== 'all' && (
                <button type="button" class="as-pill as-pill-gold" onClick={() => setFilterType('all')}>
                  type:{filterType} ×
                </button>
              )}
              {filterTag && (
                <button type="button" class="as-pill as-pill-teal" onClick={() => setFilterTag('')}>
                  #{filterTag} ×
                </button>
              )}
              {filterFolder && (
                <button type="button" class="as-pill as-pill-muted" onClick={() => setFilterFolder('')}>
                  {filterFolder} ×
                </button>
              )}
            </div>
          )}
        </div>

        <div class="as-docs-list">
          {listError && <div class="as-error" style="margin:8px">{listError}</div>}
          {loadingList && !listData ? (
            <div class="as-muted" style="padding:14px">Scanning markdown docs…</div>
          ) : (listData?.docs.length ?? 0) === 0 ? (
            <div class="as-muted" style="padding:14px">
              {hasFilters ? 'No docs match the current filters.' : 'No Markdown docs found yet.'}
            </div>
          ) : (
            groupedDocs.map(([groupName, docs]) => (
              <div key={groupName} class="as-docs-group">
                <div class="as-docs-group-hdr">
                  <span>{groupName}</span>
                  <span class="as-badge">{docs.length}</span>
                </div>
                {docs.map((d) => (
                  <button
                    key={`${groupName}:${d.path}`}
                    type="button"
                    class={`as-docs-item ${selectedDocPath === d.path ? 'active' : ''}`}
                    onClick={() => handleSwitchDoc(d.path)}
                  >
                    <div class="as-docs-item-title">
                      {d.pinned && <span class="as-docs-pin" title="Pinned">★</span>}
                      <span>{d.title}</span>
                    </div>
                    <div class="as-docs-item-meta">
                      <span class="as-mono">{d.path}</span>
                    </div>
                    <div class="as-docs-item-badges">
                      <span class="as-pill as-pill-muted">{d.type}</span>
                      {d.status !== 'active' && (
                        <span class={`as-pill ${statusPillClass(d.status)}`}>{d.status}</span>
                      )}
                      {(d.tags ?? []).slice(0, 3).map((t) => (
                        <span key={t} class="as-docs-tag-mini">#{t}</span>
                      ))}
                    </div>
                    {d.snippet && <div class="as-docs-snippet">{d.snippet}</div>}
                  </button>
                ))}
              </div>
            ))
          )}
        </div>
      </aside>

      {/* Main pane: viewer / split editor / frontmatter */}
      <section class="as-docs-main">
        {loadingDoc && !detail ? (
          <div class="as-muted" style="padding:24px">Loading document…</div>
        ) : docError ? (
          <div class="as-error" style="margin:18px">{docError}</div>
        ) : !detail ? (
          <div class="as-docs-empty">
            <h3>Select or create a Markdown doc</h3>
            <p class="as-muted">
              Browse project specs, ADRs, art-direction guides, and notes with YAML frontmatter, tags, backlinks, and live image previews.
            </p>
            {listData?.writable && (
              <button type="button" class="as-btn as-btn-primary" onClick={openCreateModal}>
                + Create First Doc
              </button>
            )}
          </div>
        ) : (
          <>
            <div class="as-docs-topbar">
              <div class="as-docs-breadcrumb">
                <span class="as-mono">{detail.path}</span>
                <span class="as-muted">· {detail.wordCount} words</span>
                {isDirty && <span class="as-pill as-pill-warn">Unsaved</span>}
              </div>
              <div class="as-toolbar-group">
                {detail.writable && (
                  <div class="as-docs-mode-group">
                    {(['preview', 'split', 'edit'] as const).map((m) => (
                      <button
                        key={m}
                        type="button"
                        class={`as-btn as-btn-sm ${viewMode === m ? 'active' : ''}`}
                        onClick={() => setViewMode(m)}
                      >
                        {m === 'preview' ? 'Preview' : m === 'split' ? 'Split' : 'Edit'}
                      </button>
                    ))}
                  </div>
                )}
                {detail.writable && isDirty && (
                  <>
                    <button type="button" class="as-btn as-btn-sm" onClick={() => setDraftRaw(detail.raw)}>
                      Discard
                    </button>
                    <button
                      type="button"
                      class="as-btn as-btn-sm as-btn-primary"
                      disabled={saving}
                      onClick={() => void handleSave(false)}
                    >
                      {saving ? 'Saving…' : 'Save (⌘S)'}
                    </button>
                  </>
                )}
                <button
                  type="button"
                  class={`as-btn as-btn-sm ${showOutline ? 'active' : ''}`}
                  onClick={() => setShowOutline((v) => !v)}
                  title="Toggle Outline & Backlinks"
                >
                  Outline
                </button>
              </div>
            </div>

            {conflictMsg && (
              <div class="as-data-banner warn" style="justify-content:space-between;margin:8px 14px 0">
                <span>⚠ {conflictMsg}</span>
                <div class="as-toolbar-group">
                  <button type="button" class="as-btn as-btn-sm" onClick={() => void fetchDoc(detail.path)}>
                    Reload Disk Version
                  </button>
                  <button type="button" class="as-btn as-btn-sm as-btn-primary" onClick={() => void handleSave(true)}>
                    Overwrite Disk
                  </button>
                </div>
              </div>
            )}

            {/* Frontmatter bar */}
            <div class="as-docs-fm-bar">
              <div class="as-docs-fm-row">
                {detail.writable ? (
                  <>
                    <label class="as-docs-fm-field">
                      <span>Type</span>
                      <select
                        class="as-select as-docs-fm-select"
                        value={detail.type}
                        onChange={(e) => void handlePatchMeta({ type: (e.target as HTMLSelectElement).value })}
                      >
                        {!DOC_TYPES.includes(detail.type) && <option value={detail.type}>{detail.type}</option>}
                        {DOC_TYPES.map((t) => (
                          <option key={t} value={t}>{t}</option>
                        ))}
                      </select>
                    </label>
                    <label class="as-docs-fm-field">
                      <span>Status</span>
                      <select
                        class="as-select as-docs-fm-select"
                        value={detail.status}
                        onChange={(e) => void handlePatchMeta({ status: (e.target as HTMLSelectElement).value })}
                      >
                        {DOC_STATUSES.map((s) => (
                          <option key={s} value={s}>{s}</option>
                        ))}
                      </select>
                    </label>
                    <button
                      type="button"
                      class={`as-btn as-btn-sm ${detail.pinned ? 'active' : ''}`}
                      title="Pin to Project Overview"
                      onClick={() => void handlePatchMeta({ pinned: !detail.pinned })}
                    >
                      {detail.pinned ? '★ Pinned' : '☆ Pin'}
                    </button>
                  </>
                ) : (
                  <>
                    <span class="as-pill as-pill-muted">{detail.type}</span>
                    <span class={`as-pill ${statusPillClass(detail.status)}`}>{detail.status}</span>
                    {detail.pinned && <span class="as-pill as-pill-gold">★ Pinned</span>}
                  </>
                )}

                <div class="as-docs-tags-row">
                  {(detail.tags ?? []).map((t) => (
                    <span key={t} class="as-docs-tag-chip">
                      <button
                        type="button"
                        class="as-docs-tag-btn"
                        title={`Filter by #${t}`}
                        onClick={() => setFilterTag(t)}
                      >
                        #{t}
                      </button>
                      {detail.writable && (
                        <button type="button" class="as-docs-tag-x" title="Remove tag" onClick={() => removeTag(t)}>
                          ×
                        </button>
                      )}
                    </span>
                  ))}
                  {detail.writable && (
                    <input
                      type="text"
                      class="as-docs-tag-input"
                      placeholder="+ tag"
                      value={tagInput}
                      onInput={(e) => setTagInput((e.target as HTMLInputElement).value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ',') {
                          e.preventDefault();
                          addTag();
                        }
                      }}
                    />
                  )}
                </div>
              </div>

              {(detail.summary || detail.writable) && (
                <div class="as-docs-summary-row">
                  {editingSummary ? (
                    <div class="as-docs-summary-edit">
                      <input
                        type="text"
                        class="as-search"
                        style="flex:1"
                        placeholder="One-line document summary…"
                        value={summaryDraft}
                        onInput={(e) => setSummaryDraft((e.target as HTMLInputElement).value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            void handlePatchMeta({ summary: summaryDraft });
                            setEditingSummary(false);
                          } else if (e.key === 'Escape') {
                            setSummaryDraft(detail.summary ?? '');
                            setEditingSummary(false);
                          }
                        }}
                      />
                      <button
                        type="button"
                        class="as-btn as-btn-sm as-btn-primary"
                        onClick={() => {
                          void handlePatchMeta({ summary: summaryDraft });
                          setEditingSummary(false);
                        }}
                      >
                        Save
                      </button>
                      <button
                        type="button"
                        class="as-btn as-btn-sm"
                        onClick={() => {
                          setSummaryDraft(detail.summary ?? '');
                          setEditingSummary(false);
                        }}
                      >
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <div class="as-docs-summary-display">
                      <span class="as-muted">{detail.summary || (detail.writable ? 'Add a one-line summary…' : '')}</span>
                      {detail.writable && (
                        <button
                          type="button"
                          class="as-docs-inline-edit-btn"
                          onClick={() => {
                            setSummaryDraft(detail.frontmatter.summary ?? detail.summary ?? '');
                            setEditingSummary(true);
                          }}
                        >
                          Edit summary
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )}

              {(detail.assets?.length ?? 0) > 0 && (
                <div class="as-docs-assets-row">
                  <span class="as-muted" style="font-size:11px">Linked assets:</span>
                  {detail.assets!.map((a) => (
                    <button key={a} type="button" class="as-md-ref-pill as-md-ref-asset" onClick={() => onOpenAsset(a)}>
                      asset:{a}
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* Document Workspace Body */}
            <div class="as-docs-workspace">
              <div class={`as-docs-content as-docs-mode-${viewMode}`}>
                {(viewMode === 'edit' || viewMode === 'split') && (
                  <div class="as-docs-editor-pane">
                    <textarea
                      ref={editorRef}
                      class="as-docs-textarea"
                      spellcheck={false}
                      value={draftRaw}
                      onInput={(e) => setDraftRaw((e.target as HTMLTextAreaElement).value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Tab') {
                          e.preventDefault();
                          const ta = e.target as HTMLTextAreaElement;
                          const start = ta.selectionStart;
                          const end = ta.selectionEnd;
                          const next = draftRaw.slice(0, start) + '  ' + draftRaw.slice(end);
                          setDraftRaw(next);
                          requestAnimationFrame(() => {
                            ta.selectionStart = ta.selectionEnd = start + 2;
                          });
                        }
                      }}
                    />
                  </div>
                )}
                {(viewMode === 'preview' || viewMode === 'split') && (
                  <div class="as-docs-preview-pane">
                    <MarkdownView
                      markdown={previewBody}
                      docPath={detail.path}
                      resolveMediaUrl={resolveMediaUrl}
                      linkifiers={linkifiers}
                      onOpenDoc={handleOpenDocLink}
                      onOpenAsset={onOpenAsset}
                      onOpenTask={onOpenTask}
                    />
                  </div>
                )}
              </div>

              {showOutline && (
                <aside class="as-docs-outline">
                  <div class="as-docs-outline-section">
                    <div class="as-docs-outline-hdr">Outline</div>
                    {(detail.headings?.length ?? 0) === 0 ? (
                      <div class="as-muted" style="font-size:11.5px">No headings</div>
                    ) : (
                      <nav class="as-docs-toc">
                        {detail.headings!.map((h) => (
                          <a
                            key={h.slug}
                            href={`#md-h-${h.slug}`}
                            class={`as-docs-toc-item level-${h.level}`}
                            onClick={(e) => {
                              e.preventDefault();
                              document.getElementById(`md-h-${h.slug}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                            }}
                          >
                            {h.text}
                          </a>
                        ))}
                      </nav>
                    )}
                  </div>

                  <div class="as-docs-outline-section">
                    <div class="as-docs-outline-hdr">Backlinks ({detail.backlinks?.length ?? 0})</div>
                    {(detail.backlinks?.length ?? 0) === 0 ? (
                      <div class="as-muted" style="font-size:11.5px">No docs link here yet</div>
                    ) : (
                      <div class="as-docs-backlinks">
                        {detail.backlinks!.map((b) => (
                          <button
                            key={b.path}
                            type="button"
                            class="as-docs-backlink-item"
                            onClick={() => handleSwitchDoc(b.path)}
                          >
                            <strong>{b.title}</strong>
                            <span class="as-mono as-muted">{b.path}</span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>

                  {(detail.links ?? []).some((l) => l.kind === 'asset') && (
                    <div class="as-docs-outline-section">
                      <div class="as-docs-outline-hdr">Asset Refs</div>
                      <div class="as-docs-backlinks">
                        {(detail.links ?? [])
                          .filter((l) => l.kind === 'asset')
                          .map((l) => (
                            <button
                              key={l.target}
                              type="button"
                              class="as-docs-backlink-item"
                              onClick={() => onOpenAsset(l.target)}
                            >
                              <span class="as-mono">{l.target}</span>
                            </button>
                          ))}
                      </div>
                    </div>
                  )}
                </aside>
              )}
            </div>
          </>
        )}
      </section>

      {/* Create New Doc Modal */}
      {createOpen && (
        <div class="as-modal-backdrop" onClick={() => setCreateOpen(false)}>
          <form class="as-modal as-docs-modal" onClick={(e) => e.stopPropagation()} onSubmit={handleCreateDoc}>
            <div class="as-row-head" style="margin-bottom:12px">
              <h3 style="margin:0">New Markdown Document</h3>
              <button type="button" class="as-icon-btn" onClick={() => setCreateOpen(false)}>✕</button>
            </div>

            <label class="as-docs-form-field">
              <span>Template</span>
              <select
                class="as-select"
                value={newTemplate}
                onChange={(e) => handleTemplateChange((e.target as HTMLSelectElement).value)}
              >
                {(listData?.templates ?? []).map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.label} — {t.description}
                  </option>
                ))}
              </select>
            </label>

            <label class="as-docs-form-field">
              <span>File Path (project-relative .md)</span>
              <input
                type="text"
                class="as-search"
                required
                value={newPath}
                onInput={(e) => setNewPath((e.target as HTMLInputElement).value)}
                placeholder="docs/specs/my-feature.md"
              />
            </label>

            <label class="as-docs-form-field">
              <span>Title</span>
              <input
                type="text"
                class="as-search"
                value={newTitle}
                onInput={(e) => setNewTitle((e.target as HTMLInputElement).value)}
                placeholder="Leave blank to infer from filename"
              />
            </label>

            <label class="as-docs-form-field">
              <span>Tags (comma-separated)</span>
              <input
                type="text"
                class="as-search"
                value={newTags}
                onInput={(e) => setNewTags((e.target as HTMLInputElement).value)}
                placeholder="art, act-1, lighting"
              />
            </label>

            <label class="as-docs-form-field">
              <span>Summary</span>
              <input
                type="text"
                class="as-search"
                value={newSummary}
                onInput={(e) => setNewSummary((e.target as HTMLInputElement).value)}
                placeholder="Optional one-line summary"
              />
            </label>

            <label style="display:flex;align-items:center;gap:8px;margin:8px 0 14px;cursor:pointer">
              <input
                type="checkbox"
                checked={newPinned}
                onChange={(e) => setNewPinned((e.target as HTMLInputElement).checked)}
              />
              <span>Pin to Project Overview</span>
            </label>

            <div class="as-toolbar-group" style="justify-content:flex-end">
              <button type="button" class="as-btn" onClick={() => setCreateOpen(false)}>
                Cancel
              </button>
              <button type="submit" class="as-btn as-btn-primary" disabled={creating || !newPath.trim()}>
                {creating ? 'Creating…' : 'Create Document'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
