import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { LinkifierRule } from '@asset-studio/editor-data';
import {
  apiBase,
  apiJson,
  mediaUrl,
  type AssetRecord,
  type DocDetail,
  type DocInboundRelation,
  type DocLintReport,
  type DocListResponse,
  type DocRelation,
  type DocSummary,
  type FrontmatterPatch,
  type ReviewItem,
} from './api.js';
import { MarkdownView } from './MarkdownView.js';

export interface DocsViewProps {
  projectId: string;
  selectedDocPath: string;
  allRecords?: AssetRecord[];
  reviews?: Record<string, ReviewItem>;
  linkifiers?: LinkifierRule[];
  onSelectDoc: (path: string) => void;
  onOpenAsset: (assetId: string) => void;
  onOpenTask?: (taskId: number) => void;
  onOpenImageGen?: (workflowId?: string) => void;
  onRunCouncil?: (docPath: string) => void;
  onDocsCountChange?: (total: number, pinned: DocSummary[]) => void;
  onToast: (msg: string) => void;
}

type BrowseGroup = 'topics' | 'folders' | 'types' | 'tags';
type ViewMode = 'preview' | 'split' | 'edit';

const DEFAULT_DOC_TYPES = [
  'concept',
  'entity',
  'note',
  'spec',
  'design',
  'adr',
  'art-direction',
  'lore',
  'reference',
  'playbook',
];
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

function relationLabel(kind: DocRelation['kind'] | DocInboundRelation['kind'], inbound: boolean): string {
  switch (kind) {
    case 'related':
      return 'Related';
    case 'contradicts':
      return 'Contradicts';
    case 'pov':
      return inbound ? 'POV of' : 'POV';
    case 'place':
      return inbound ? 'Setting for' : 'Place';
    case 'present':
      return inbound ? 'Appears in' : 'Present';
    case 'starts_at':
      return inbound ? 'Starts here' : 'Starts at';
    case 'parent':
      return inbound ? 'Child' : 'Parent';
    case 'links_to':
    default:
      return inbound ? 'Referenced by' : 'Links to';
  }
}

function assetThumbUrl(projectId: string, rec?: AssetRecord): string {
  if (!rec) return '';
  const f = rec.thumbnailFile ?? (rec.primaryFile?.kind === 'image' ? rec.primaryFile : undefined);
  return f ? mediaUrl(projectId, f) : '';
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
  allRecords = [],
  reviews = {},
  linkifiers = [],
  onSelectDoc,
  onOpenAsset,
  onOpenTask,
  onOpenImageGen,
  onRunCouncil,
  onDocsCountChange,
  onToast,
}: DocsViewProps) {
  const [listData, setListData] = useState<DocListResponse | null>(null);
  const [loadingList, setLoadingList] = useState(false);
  const [listError, setListError] = useState('');

  const [query, setQuery] = useState('');
  const [browseGroup, setBrowseGroup] = useState<BrowseGroup>('folders');
  const userPickedGroupRef = useRef(false);
  const [filterType, setFilterType] = useState('all');
  const [filterStatus, setFilterStatus] = useState('all');
  const [filterTopic, setFilterTopic] = useState('');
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

  // Wiki lint drawer
  const [lintOpen, setLintOpen] = useState(false);
  const [lintReport, setLintReport] = useState<DocLintReport | null>(null);
  const [loadingLint, setLoadingLint] = useState(false);
  const [linkingMentionKey, setLinkingMentionKey] = useState('');

  // Frontmatter inline editing helpers
  const [tagInput, setTagInput] = useState('');
  const [aliasInput, setAliasInput] = useState('');
  const [editingSummary, setEditingSummary] = useState(false);
  const [summaryDraft, setSummaryDraft] = useState('');

  // Create doc modal
  const [createOpen, setCreateOpen] = useState(false);
  const [newTemplate, setNewTemplate] = useState('concept');
  const [newPath, setNewPath] = useState('wiki/concepts/untitled.md');
  const [newTitle, setNewTitle] = useState('');
  const [newTopic, setNewTopic] = useState('');
  const [newAliases, setNewAliases] = useState('');
  const [newTags, setNewTags] = useState('');
  const [newSummary, setNewSummary] = useState('');
  const [newPinned, setNewPinned] = useState(false);
  const [creating, setCreating] = useState(false);

  const editorRef = useRef<HTMLTextAreaElement | null>(null);

  const isDirty = detail !== null && draftRaw !== detail.raw;

  const recordMap = useMemo(() => {
    const m = new Map<string, AssetRecord>();
    for (const r of allRecords) m.set(r.id, r);
    return m;
  }, [allRecords]);

  useEffect(() => {
    userPickedGroupRef.current = false;
    setLintOpen(false);
    setLintReport(null);
  }, [projectId]);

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
        if (filterTopic) params.set('topic', filterTopic);
        if (filterTag) params.set('tag', filterTag);
        if (filterFolder) params.set('folder', filterFolder);
        if (pinnedOnly) params.set('pinned', '1');
        if (refresh) params.set('refresh', '1');
        const qs = params.toString();
        const res = await apiJson<DocListResponse>(`${apiBase(projectId)}/docs${qs ? `?${qs}` : ''}`);
        setListData(res);
        if (!userPickedGroupRef.current && (res.taxonomy?.topics?.length ?? 0) > 0) {
          setBrowseGroup('topics');
        }
        if (
          !query.trim() &&
          filterType === 'all' &&
          filterStatus === 'all' &&
          !filterTopic &&
          !filterTag &&
          !filterFolder &&
          !pinnedOnly
        ) {
          onDocsCountChange?.(
            res.total,
            res.docs.filter((d) => d.pinned),
          );
        }
        if (!selectedDocPath && res.docs.length > 0) {
          onSelectDoc(res.docs[0].path);
        }
      } catch (e) {
        setListError(e instanceof Error ? e.message : String(e));
      } finally {
        setLoadingList(false);
      }
    },
    [
      projectId,
      query,
      filterType,
      filterStatus,
      filterTopic,
      filterTag,
      filterFolder,
      pinnedOnly,
      selectedDocPath,
      onSelectDoc,
      onDocsCountChange,
    ],
  );

  useEffect(() => {
    const t = setTimeout(() => {
      void fetchList(false);
    }, query ? 140 : 0);
    return () => clearTimeout(t);
  }, [fetchList, query]);

  const fetchLint = useCallback(async () => {
    if (!projectId) return;
    setLoadingLint(true);
    try {
      const rep = await apiJson<DocLintReport>(`${apiBase(projectId)}/docs/lint`);
      setLintReport(rep);
    } catch (e) {
      onToast(`Lint check failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setLoadingLint(false);
    }
  }, [projectId, onToast]);

  const toggleLint = () => {
    setLintOpen((prev) => {
      const next = !prev;
      if (next) void fetchLint();
      return next;
    });
  };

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
        if (lintOpen) void fetchLint();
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
    [detail, draftRaw, projectId, saving, fetchList, fetchLint, lintOpen, onToast],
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
        if (lintOpen) void fetchLint();
      } catch (e) {
        onToast(`Frontmatter update failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    },
    [detail, isDirty, projectId, fetchList, fetchLint, lintOpen, onToast],
  );

  const handleLinkMention = async (sourcePath: string, matchedTerm: string) => {
    if (!detail || !detail.writable) return;
    const key = `${sourcePath}::${matchedTerm}`;
    setLinkingMentionKey(key);
    try {
      const updated = await apiJson<DocDetail>(`${apiBase(projectId)}/docs/link-mention`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sourcePath,
          target: detail.id || detail.path,
          matchedTerm,
        }),
      });
      setDetail(updated);
      setDraftRaw(updated.raw);
      onToast(`Linked "${matchedTerm}" in ${sourcePath}`);
      void fetchList(false);
      if (lintOpen) void fetchLint();
    } catch (e) {
      onToast(`Link mention failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setLinkingMentionKey('');
    }
  };

  const handleCreateDoc = async (e: Event) => {
    e.preventDefault();
    if (!newPath.trim() || creating) return;
    setCreating(true);
    try {
      const tags = newTags
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean);
      const aliases = newAliases
        .split(',')
        .map((a) => a.trim())
        .filter(Boolean);
      const created = await apiJson<DocDetail>(`${apiBase(projectId)}/docs/create`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          path: newPath.trim(),
          title: newTitle.trim() || undefined,
          topic: newTopic.trim() || undefined,
          aliases: aliases.length > 0 ? aliases : undefined,
          template: newTemplate,
          tags,
          summary: newSummary.trim() || undefined,
          pinned: newPinned,
        }),
      });
      setCreateOpen(false);
      setNewTitle('');
      setNewTopic('');
      setNewAliases('');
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
      const lower = target
        .trim()
        .replace(/^(concept|doc):/i, '')
        .split('#')[0]
        .toLowerCase()
        .replace(/^\/+/, '');
      const concepts = listData?.concepts ?? [];
      const matchedConcept =
        concepts.find((c) => c.path.toLowerCase() === lower || c.path.toLowerCase() === `${lower}.md`) ??
        concepts.find((c) => c.id.toLowerCase() === lower) ??
        concepts.find((c) => c.title.trim().toLowerCase() === lower) ??
        concepts.find((c) => (c.aliases ?? []).some((a) => a.trim().toLowerCase() === lower));
      const docsList = listData?.docs ?? [];
      const exactDoc =
        matchedConcept ??
        docsList.find((d) => d.path.toLowerCase() === lower || d.path.toLowerCase() === `${lower}.md`) ??
        docsList.find((d) => d.slug.toLowerCase() === lower) ??
        docsList.find((d) => d.path.toLowerCase().endsWith(`/${lower}.md`) || d.path.toLowerCase().endsWith(`/${lower}`));
      const nextPath = exactDoc ? exactDoc.path : target;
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

  const taxonomy = detail?.taxonomy ?? listData?.taxonomy;

  const hasTopics = useMemo(() => {
    return Boolean((taxonomy?.topics?.length ?? 0) > 0 || (listData?.facets.topics?.length ?? 0) > 0);
  }, [taxonomy, listData]);

  const topicTreeOrder = useMemo(() => {
    const topics = taxonomy?.topics ?? [];
    const byName = new Map<string, { name: string; description?: string; parent?: string; overview?: string }>();
    const children = new Map<string, string[]>();
    for (const t of topics) {
      if (!t.name || byName.has(t.name)) continue;
      byName.set(t.name, t);
    }
    const roots: string[] = [];
    for (const t of topics) {
      if (!t.name) continue;
      if (t.parent && t.parent !== t.name && byName.has(t.parent)) {
        const arr = children.get(t.parent) ?? [];
        arr.push(t.name);
        children.set(t.parent, arr);
      } else {
        roots.push(t.name);
      }
    }
    const ordered: Array<{ name: string; depth: number; description?: string; parent?: string; overview?: string; descendants: string[] }> = [];
    const visited = new Set<string>();
    const collectDescendants = (name: string, seen = new Set<string>()): string[] => {
      const out: string[] = [name];
      seen.add(name);
      for (const ch of children.get(name) ?? []) {
        if (!seen.has(ch)) {
          out.push(...collectDescendants(ch, seen));
        }
      }
      return out;
    };
    const walk = (name: string, depth: number) => {
      if (visited.has(name)) return;
      visited.add(name);
      const meta = byName.get(name)!;
      ordered.push({ ...meta, depth, descendants: collectDescendants(name) });
      for (const ch of children.get(name) ?? []) {
        walk(ch, depth + 1);
      }
    };
    for (const r of roots) walk(r, 0);
    for (const t of topics) {
      if (t.name && !visited.has(t.name)) walk(t.name, 0);
    }
    return ordered;
  }, [taxonomy]);

  const topicInfoMap = useMemo(() => {
    const m = new Map<string, { description?: string; parent?: string; overview?: string; depth: number; descendants: string[] }>();
    for (const t of topicTreeOrder) {
      m.set(t.name, {
        description: t.description,
        parent: t.parent,
        overview: t.overview,
        depth: t.depth,
        descendants: t.descendants,
      });
    }
    return m;
  }, [topicTreeOrder]);

  const availableTypes = useMemo(() => {
    const out: Array<{ name: string; description?: string }> = [];
    const seen = new Set<string>();
    for (const t of taxonomy?.types ?? []) {
      if (!seen.has(t.name)) {
        seen.add(t.name);
        out.push({ name: t.name, description: t.description });
      }
    }
    for (const t of DEFAULT_DOC_TYPES) {
      if (!seen.has(t)) {
        seen.add(t);
        out.push({ name: t });
      }
    }
    if (detail?.type && !seen.has(detail.type)) {
      out.unshift({ name: detail.type });
    }
    return out;
  }, [taxonomy, detail?.type]);

  const suggestedTags = useMemo(() => {
    const set = new Set<string>();
    for (const t of taxonomy?.tags ?? []) set.add(t.name);
    for (const f of listData?.facets.tags ?? []) set.add(f.value);
    return Array.from(set).sort();
  }, [taxonomy, listData]);

  const groupedDocs = useMemo(() => {
    const docs = listData?.docs ?? [];
    const map = new Map<string, DocSummary[]>();
    if (browseGroup === 'topics') {
      for (const t of topicTreeOrder) {
        if (!map.has(t.name)) map.set(t.name, []);
      }
    }
    for (const d of docs) {
      if (browseGroup === 'topics') {
        const key = d.topic || '(unassigned)';
        const arr = map.get(key) ?? [];
        arr.push(d);
        map.set(key, arr);
      } else if (browseGroup === 'folders') {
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
    if (browseGroup === 'topics') {
      const rank = new Map<string, number>();
      topicTreeOrder.forEach((t, idx) => rank.set(t.name, idx));
      return Array.from(map.entries())
        .filter(([, arr]) => arr.length > 0 || !filterTopic)
        .sort((a, b) => {
          if (a[0].startsWith('(') && !b[0].startsWith('(')) return 1;
          if (!a[0].startsWith('(') && b[0].startsWith('(')) return -1;
          const ra = rank.get(a[0]);
          const rb = rank.get(b[0]);
          if (ra !== undefined && rb !== undefined) return ra - rb;
          if (ra !== undefined) return -1;
          if (rb !== undefined) return 1;
          return a[0].localeCompare(b[0]);
        });
    }
    return Array.from(map.entries())
      .filter(([, arr]) => arr.length > 0)
      .sort((a, b) => {
        if (a[0].startsWith('(') && !b[0].startsWith('(')) return 1;
        if (!a[0].startsWith('(') && b[0].startsWith('(')) return -1;
        return a[0].localeCompare(b[0]);
      });
  }, [listData, browseGroup, topicTreeOrder, filterTopic]);

  const topicSubtreeCounts = useMemo(() => {
    const direct = new Map<string, number>();
    for (const d of listData?.docs ?? []) {
      if (d.topic) direct.set(d.topic, (direct.get(d.topic) ?? 0) + 1);
    }
    const sub = new Map<string, number>();
    for (const t of topicTreeOrder) {
      let total = 0;
      for (const name of t.descendants) {
        total += direct.get(name) ?? 0;
      }
      sub.set(t.name, total);
    }
    return sub;
  }, [listData, topicTreeOrder]);

  const groupedInbound = useMemo(() => {
    const map = new Map<DocInboundRelation['kind'], DocInboundRelation[]>();
    for (const inb of detail?.inbound ?? []) {
      const arr = map.get(inb.kind) ?? [];
      arr.push(inb);
      map.set(inb.kind, arr);
    }
    return Array.from(map.entries());
  }, [detail?.inbound]);

  const conceptAssets = useMemo(() => {
    const ids: string[] = [];
    const seen = new Set<string>();
    const add = (id: string) => {
      const c = id.trim();
      if (!c || seen.has(c)) return;
      seen.add(c);
      ids.push(c);
    };
    for (const a of detail?.assets ?? []) add(a);
    for (const l of detail?.links ?? []) {
      if (l.kind === 'asset') add(l.target);
    }
    return ids;
  }, [detail]);

  const structuredRelations = useMemo(() => {
    return (detail?.relations ?? []).filter((r) => r.kind !== 'links_to');
  }, [detail?.relations]);

  const showInfobox = useMemo(() => {
    if (!detail) return false;
    return Boolean(
      detail.frontmatter?.id ||
        detail.path.startsWith('wiki/') ||
        detail.topic ||
        (detail.aliases?.length ?? 0) > 0 ||
        structuredRelations.length > 0 ||
        conceptAssets.length > 0 ||
        (detail.generatedImages?.length ?? 0) > 0,
    );
  }, [detail, structuredRelations, conceptAssets]);

  const openCreateModal = () => {
    const templates = listData?.templates ?? [];
    const defaultTpl =
      templates.find((t) => t.id === newTemplate) ??
      templates.find((t) => t.id === 'concept') ??
      templates[0];
    if (defaultTpl) {
      setNewTemplate(defaultTpl.id);
      setNewPath(`${defaultTpl.defaultDir || 'docs'}/untitled.md`);
    } else {
      setNewPath('wiki/concepts/untitled.md');
    }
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

  const addAlias = () => {
    const clean = aliasInput.trim();
    if (!clean || !detail) return;
    const current = detail.aliases ?? [];
    if (!current.some((a) => a.toLowerCase() === clean.toLowerCase())) {
      void handlePatchMeta({ aliases: [...current, clean] });
    }
    setAliasInput('');
  };

  const removeAlias = (alias: string) => {
    if (!detail) return;
    const next = (detail.aliases ?? []).filter((a) => a !== alias);
    void handlePatchMeta({ aliases: next });
  };

  const clearFilters = () => {
    setQuery('');
    setFilterType('all');
    setFilterStatus('all');
    setFilterTopic('');
    setFilterTag('');
    setFilterFolder('');
    setPinnedOnly(false);
  };

  const hasFilters = Boolean(
    query.trim() || filterType !== 'all' || filterStatus !== 'all' || filterTopic || filterTag || filterFolder || pinnedOnly,
  );

  const browseTabs: BrowseGroup[] = hasTopics ? ['topics', 'folders', 'types', 'tags'] : ['folders', 'types', 'tags'];
  const lintCount = lintReport?.totalIssues ?? listData?.lintCount ?? 0;

  return (
    <div class="as-docs-shell">
      {/* Left pane: search, grouping, filters, and doc/wiki list */}
      <aside class="as-docs-sidebar">
        <div class="as-docs-sidebar-head">
          <div class="as-row-head" style="margin-bottom:8px">
            <strong>{taxonomy ? 'Wiki & Docs' : 'Docs'} ({listData?.total ?? 0})</strong>
            <div class="as-toolbar-group">
              <button
                type="button"
                class={`as-btn as-btn-sm ${lintOpen ? 'active' : ''}`}
                title="Wiki health check (broken links, duplicate IDs/aliases, orphans)"
                onClick={toggleLint}
              >
                {lintCount > 0 ? `⚠ ${lintCount}` : '✓'}
              </button>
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
            placeholder="Search pages, aliases, tags, headings…"
            value={query}
            onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
          />

          <div class="as-docs-seg">
            {browseTabs.map((g) => (
              <button
                key={g}
                type="button"
                class={`as-btn as-btn-sm ${browseGroup === g ? 'active' : ''}`}
                onClick={() => {
                  userPickedGroupRef.current = true;
                  setBrowseGroup(g);
                }}
              >
                {g === 'topics' ? 'Topics' : g === 'folders' ? 'Folders' : g === 'types' ? 'Types' : 'Tags'}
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
                <option key={s} value={s}>
                  {s}
                </option>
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

          {(filterTopic || filterTag || filterType !== 'all' || filterFolder) && (
            <div class="as-docs-active-chips">
              {filterTopic && (
                <button type="button" class="as-pill as-pill-gold" onClick={() => setFilterTopic('')}>
                  topic:{filterTopic} ×
                </button>
              )}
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
              {hasFilters ? 'No docs match the current filters.' : 'No Markdown docs or wiki pages found yet.'}
            </div>
          ) : (
            groupedDocs.map(([groupName, docs]) => {
              const topicMeta = browseGroup === 'topics' ? topicInfoMap.get(groupName) : undefined;
              const topicDepth = topicMeta?.depth ?? 0;
              const subtreeCount = browseGroup === 'topics' ? (topicSubtreeCounts.get(groupName) ?? docs.length) : docs.length;
              const canFilterTopic = browseGroup === 'topics' && !groupName.startsWith('(');
              return (
                <div
                  key={groupName}
                  class="as-docs-group"
                  style={topicDepth > 0 ? `padding-left:${Math.min(topicDepth, 4) * 12}px` : undefined}
                >
                  <div class="as-docs-group-hdr">
                    {canFilterTopic ? (
                      <button
                        type="button"
                        class="as-docs-inline-edit-btn"
                        style="padding:0;font:inherit;color:inherit;text-align:left"
                        title={`Filter by topic "${groupName}" (includes subtopics)`}
                        onClick={() => setFilterTopic(filterTopic === groupName ? '' : groupName)}
                      >
                        {topicDepth > 0 ? '↳ ' : ''}
                        {groupName}
                      </button>
                    ) : (
                      <span>{groupName}</span>
                    )}
                    <div class="as-toolbar-group" style="gap:4px">
                      {topicMeta?.overview && (
                        <button
                          type="button"
                          class="as-docs-inline-edit-btn"
                          title={`Open ${groupName} overview (${topicMeta.overview})`}
                          onClick={() => handleSwitchDoc(topicMeta.overview!)}
                        >
                          Overview
                        </button>
                      )}
                      <span
                        class="as-badge"
                        title={
                          subtreeCount !== docs.length
                            ? `${docs.length} direct, ${subtreeCount} including subtopics`
                            : `${docs.length} page(s)`
                        }
                      >
                        {subtreeCount !== docs.length ? `${docs.length}/${subtreeCount}` : docs.length}
                      </span>
                    </div>
                  </div>
                  {topicMeta?.description && <div class="as-wiki-topic-desc">{topicMeta.description}</div>}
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
                        {d.status !== 'active' && <span class={`as-pill ${statusPillClass(d.status)}`}>{d.status}</span>}
                        {(d.aliases?.length ?? 0) > 0 && (
                          <span class="as-docs-tag-mini" title={`Aliases: ${d.aliases!.join(', ')}`}>
                            aka:{d.aliases!.length}
                          </span>
                        )}
                        {(d.tags ?? []).slice(0, 3).map((t) => (
                          <span key={t} class="as-docs-tag-mini">
                            #{t}
                          </span>
                        ))}
                      </div>
                      {d.snippet && <div class="as-docs-snippet">{d.snippet}</div>}
                    </button>
                  ))}
                </div>
              );
            })
          )}
        </div>
      </aside>

      {/* Main pane: viewer / split editor / frontmatter / infobox */}
      <section class="as-docs-main">
        {/* Advisory Wiki Health Panel */}
        {lintOpen && (
          <div class="as-wiki-lint-panel">
            <div class="as-row-head" style="margin-bottom:6px">
              <strong>
                Wiki Health (Advisory)
                {lintReport ? ` — ${lintReport.warnings} warning(s), ${lintReport.infos} info(s)` : ''}
              </strong>
              <div class="as-toolbar-group">
                <button type="button" class="as-btn as-btn-sm" onClick={() => void fetchLint()} disabled={loadingLint}>
                  {loadingLint ? 'Checking…' : 'Re-check'}
                </button>
                <button type="button" class="as-btn as-btn-sm" onClick={() => setLintOpen(false)}>
                  Close
                </button>
              </div>
            </div>
            {loadingLint && !lintReport ? (
              <div class="as-muted" style="font-size:12px">Running wiki health checks…</div>
            ) : !lintReport || lintReport.issues.length === 0 ? (
              <div class="as-muted" style="font-size:12px">
                ✓ Clean! No broken wikilinks, duplicate IDs/aliases, taxonomy mismatches, or orphan wiki pages found.
              </div>
            ) : (
              <div class="as-wiki-lint-list">
                {lintReport.issues.map((iss, idx) => (
                  <button
                    key={`${iss.kind}-${iss.path}-${idx}`}
                    type="button"
                    class="as-wiki-lint-row"
                    onClick={() => handleSwitchDoc(iss.path)}
                  >
                    <span class={`as-pill ${iss.severity === 'warning' ? 'as-pill-warn' : 'as-pill-muted'}`}>
                      {iss.kind.replace(/_/g, ' ')}
                    </span>
                    <span class="as-mono" style="font-size:11.5px;color:var(--gold)">
                      {iss.path}
                    </span>
                    <span style="font-size:12px;flex:1;text-align:left">{iss.message}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {loadingDoc && !detail ? (
          <div class="as-muted" style="padding:24px">Loading document…</div>
        ) : docError ? (
          <div class="as-error" style="margin:18px">{docError}</div>
        ) : !detail ? (
          <div class="as-docs-empty">
            <h3>Select or create a Wiki page or Doc</h3>
            <p class="as-muted">
              Organize canonical concepts, lore, specs, ADRs, and art-direction guides with YAML frontmatter, aliases,
              typed relationships, visual asset galleries, and unlinked-mention detection.
            </p>
            {listData?.writable && (
              <button type="button" class="as-btn as-btn-primary" onClick={openCreateModal}>
                + Create First Page
              </button>
            )}
          </div>
        ) : (
          <>
            <div class="as-docs-topbar">
              <div class="as-docs-breadcrumb">
                <span class="as-mono">{detail.path}</span>
                {detail.id && (
                  <span class="as-pill as-pill-muted" title="Canonical concept ID">
                    id:{detail.id}
                  </span>
                )}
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
                {onRunCouncil && (
                  <button
                    type="button"
                    class="as-btn as-btn-sm"
                    title="Send this page to a blind multi-provider Design Council"
                    onClick={() => onRunCouncil(detail.path)}
                  >
                    ⚖ Council
                  </button>
                )}
                <button
                  type="button"
                  class={`as-btn as-btn-sm ${showOutline ? 'active' : ''}`}
                  onClick={() => setShowOutline((v) => !v)}
                  title="Toggle Outline, Relationships & Unlinked Mentions"
                >
                  Context
                  {(detail.unlinkedMentions?.length ?? 0) > 0 && (
                    <span class="as-badge" style="margin-left:4px">
                      {detail.unlinkedMentions!.length}
                    </span>
                  )}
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
                        {availableTypes.map((t) => (
                          <option key={t.name} value={t.name} title={t.description}>
                            {t.name}
                          </option>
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
                          <option key={s} value={s}>
                            {s}
                          </option>
                        ))}
                      </select>
                    </label>
                    {(taxonomy?.topics?.length ?? 0) > 0 ? (
                      <label class="as-docs-fm-field">
                        <span>Topic</span>
                        <select
                          class="as-select as-docs-fm-select"
                          value={detail.topic ?? ''}
                          onChange={(e) => void handlePatchMeta({ topic: (e.target as HTMLSelectElement).value })}
                        >
                          <option value="">(none)</option>
                          {detail.topic && !taxonomy!.topics.some((t) => t.name === detail.topic) && (
                            <option value={detail.topic}>{detail.topic}</option>
                          )}
                          {topicTreeOrder.map((t) => (
                            <option key={t.name} value={t.name}>
                              {t.depth > 0 ? `${'  '.repeat(t.depth)}↳ ` : ''}
                              {t.name}
                            </option>
                          ))}
                        </select>
                      </label>
                    ) : null}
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
                    {detail.topic && (
                      <button type="button" class="as-pill as-pill-gold" onClick={() => setFilterTopic(detail.topic!)}>
                        topic:{detail.topic}
                      </button>
                    )}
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
                    <>
                      <input
                        type="text"
                        list="as-wiki-tag-suggestions"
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
                      <datalist id="as-wiki-tag-suggestions">
                        {suggestedTags.map((t) => (
                          <option key={t} value={t} />
                        ))}
                      </datalist>
                    </>
                  )}
                </div>

                {/* Aliases inline editor */}
                {((detail.aliases?.length ?? 0) > 0 || detail.writable) && (
                  <div class="as-docs-tags-row">
                    {(detail.aliases ?? []).map((a) => (
                      <span key={a} class="as-docs-tag-chip as-wiki-alias-chip" title="Canonical alias (matches wikilinks & mentions)">
                        <span class="as-docs-tag-btn">aka: {a}</span>
                        {detail.writable && (
                          <button type="button" class="as-docs-tag-x" title="Remove alias" onClick={() => removeAlias(a)}>
                            ×
                          </button>
                        )}
                      </span>
                    ))}
                    {detail.writable && (
                      <input
                        type="text"
                        class="as-docs-tag-input"
                        style="width:88px"
                        placeholder="+ alias"
                        value={aliasInput}
                        onInput={(e) => setAliasInput((e.target as HTMLInputElement).value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ',') {
                            e.preventDefault();
                            addAlias();
                          }
                        }}
                      />
                    )}
                  </div>
                )}
              </div>

              {(detail.summary || detail.writable) && (
                <div class="as-docs-summary-row">
                  {editingSummary ? (
                    <div class="as-docs-summary-edit">
                      <input
                        type="text"
                        class="as-search"
                        style="flex:1"
                        placeholder="One-line canonical summary…"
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
                    {/* Canonical Concept Infobox */}
                    {showInfobox && (
                      <div class="as-wiki-infobox">
                        <div class="as-wiki-infobox-head">
                          <div class="as-wiki-infobox-title-row">
                            <span class="as-pill as-pill-gold">{detail.type}</span>
                            {detail.id && <code class="as-md-code-inline">concept:{detail.id}</code>}
                            {detail.topic && (
                              <button
                                type="button"
                                class="as-pill as-pill-teal"
                                style="cursor:pointer;border:none"
                                onClick={() => setFilterTopic(detail.topic!)}
                                title={`Filter wiki by topic "${detail.topic}"`}
                              >
                                {detail.topic}
                              </button>
                            )}
                          </div>
                          {detail.frontmatter.updated && (
                            <span class="as-muted" style="font-size:11px">
                              Updated {detail.frontmatter.updated}
                            </span>
                          )}
                        </div>

                        {(detail.aliases?.length ?? 0) > 0 && (
                          <div class="as-wiki-infobox-row">
                            <span class="as-wiki-infobox-label">Aliases</span>
                            <div class="as-wiki-infobox-vals">
                              {detail.aliases!.map((a) => (
                                <span key={a} class="as-pill as-pill-muted">
                                  {a}
                                </span>
                              ))}
                            </div>
                          </div>
                        )}

                        {structuredRelations.length > 0 && (
                          <div class="as-wiki-infobox-row">
                            <span class="as-wiki-infobox-label">Relations</span>
                            <div class="as-wiki-infobox-vals">
                              {structuredRelations.map((r, idx) => (
                                <button
                                  key={`${r.kind}-${r.raw}-${idx}`}
                                  type="button"
                                  class={`as-md-ref-pill ${
                                    !r.resolved
                                      ? 'as-md-ref-broken'
                                      : r.kind === 'contradicts'
                                        ? 'as-wiki-rel-contra'
                                        : 'as-md-ref-doc'
                                  }`}
                                  title={
                                    r.resolved
                                      ? `${relationLabel(r.kind, false)} → ${r.targetPath}`
                                      : `Unresolved ${r.kind}: ${r.raw}`
                                  }
                                  onClick={() => handleOpenDocLink(r.targetPath || r.raw)}
                                >
                                  <span class="as-wiki-rel-kind">{relationLabel(r.kind, false)}</span>{' '}
                                  {r.targetTitle || r.raw}
                                </button>
                              ))}
                            </div>
                          </div>
                        )}

                        {conceptAssets.length > 0 && (
                          <div class="as-wiki-infobox-gallery-wrap">
                            <div class="as-wiki-infobox-label" style="margin-bottom:6px">
                              Visual References ({conceptAssets.length})
                            </div>
                            <div class="as-wiki-asset-gallery">
                              {conceptAssets.map((assetId) => {
                                const rec = recordMap.get(assetId);
                                const thumb = assetThumbUrl(projectId, rec);
                                const rev = reviews[assetId];
                                return (
                                  <button
                                    key={assetId}
                                    type="button"
                                    class="as-wiki-asset-card"
                                    onClick={() => onOpenAsset(assetId)}
                                    title={`Open asset ${assetId}`}
                                  >
                                    <div class="as-wiki-asset-thumb">
                                      {thumb ? (
                                        <img src={thumb} alt={rec?.name || assetId} loading="lazy" />
                                      ) : (
                                        <span class="as-muted" style="font-size:11px">
                                          {rec?.kind || 'asset'}
                                        </span>
                                      )}
                                    </div>
                                    <div class="as-wiki-asset-meta">
                                      <span class="as-wiki-asset-name">{rec?.name || assetId}</span>
                                      {rev?.status && (
                                        <span class={`as-pill ${rev.status === 'approved' ? 'as-pill-ok' : 'as-pill-warn'}`}>
                                          {rev.status}
                                        </span>
                                      )}
                                    </div>
                                  </button>
                                );
                              })}
                            </div>
                          </div>
                        )}

                        {(detail.generatedImages?.length ?? 0) > 0 && (
                          <div class="as-wiki-infobox-gallery-wrap">
                            <div class="as-row-head" style="margin-bottom:6px">
                              <span class="as-wiki-infobox-label" style="padding-top:0">
                                Generated Art ({detail.generatedImages!.length})
                              </span>
                              {detail.generatedImages!.some((g) => g.conceptStale) && (
                                <span
                                  class="as-pill as-pill-warn"
                                  title="One or more generated images were created before this canonical page was edited"
                                >
                                  ⚠ Stale renders
                                </span>
                              )}
                            </div>
                            <div class="as-wiki-asset-gallery">
                              {detail.generatedImages!.map((img) => (
                                <button
                                  key={img.id}
                                  type="button"
                                  class={`as-wiki-asset-card ${img.conceptStale ? 'as-wiki-rel-unresolved' : ''}`}
                                  title={
                                    img.conceptStale
                                      ? `Stale: canonical concept changed since ${img.workflowId}@v${img.workflowVersion} generated this image`
                                      : `${img.workflowName || img.workflowId}@v${img.workflowVersion} (${img.targetRef})`
                                  }
                                  onClick={() => {
                                    if (img.targetKind === 'catalog_asset') {
                                      onOpenAsset(img.targetRef);
                                    } else {
                                      onOpenImageGen?.(img.workflowId);
                                    }
                                  }}
                                >
                                  <div class="as-wiki-asset-thumb">
                                    {img.imageUrl ? (
                                      <img src={img.imageUrl} alt={img.targetRef} loading="lazy" />
                                    ) : (
                                      <span class="as-muted" style="font-size:11px">
                                        {img.workflowId}
                                      </span>
                                    )}
                                  </div>
                                  <div class="as-wiki-asset-meta">
                                    <span class="as-wiki-asset-name as-mono">
                                      {img.workflowId}@v{img.workflowVersion}
                                    </span>
                                    {img.conceptStale && <span class="as-pill as-pill-warn">⚠ Stale</span>}
                                  </div>
                                </button>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>
                    )}

                    <MarkdownView
                      markdown={previewBody}
                      docPath={detail.path}
                      concepts={listData?.concepts}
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

                  {/* Outbound Relations */}
                  {(detail.relations?.length ?? 0) > 0 && (
                    <div class="as-docs-outline-section">
                      <div class="as-docs-outline-hdr">Outbound ({detail.relations!.length})</div>
                      <div class="as-docs-backlinks">
                        {detail.relations!.map((r, idx) => (
                          <button
                            key={`${r.kind}-${r.raw}-${idx}`}
                            type="button"
                            class={`as-docs-backlink-item ${!r.resolved ? 'as-wiki-rel-unresolved' : ''}`}
                            onClick={() => handleOpenDocLink(r.targetPath || r.raw)}
                          >
                            <div style="display:flex;align-items:center;justify-content:space-between;gap:4px">
                              <strong>{r.targetTitle || r.raw}</strong>
                              <span
                                class={`as-pill ${
                                  !r.resolved
                                    ? 'as-pill-warn'
                                    : r.kind === 'contradicts'
                                      ? 'as-pill-warn'
                                      : 'as-pill-muted'
                                }`}
                              >
                                {relationLabel(r.kind, false)}
                              </span>
                            </div>
                            <span class="as-mono as-muted">
                              {r.resolved ? r.targetPath : `unresolved: ${r.raw}`}
                            </span>
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Inbound Relations grouped by kind */}
                  <div class="as-docs-outline-section">
                    <div class="as-docs-outline-hdr">
                      Inbound ({detail.inbound?.length ?? detail.backlinks?.length ?? 0})
                    </div>
                    {groupedInbound.length === 0 ? (
                      <div class="as-muted" style="font-size:11.5px">No pages reference this yet</div>
                    ) : (
                      <div class="as-docs-backlinks">
                        {groupedInbound.map(([kind, items]) => (
                          <div key={kind} class="as-wiki-rel-group">
                            <div class="as-wiki-rel-group-hdr">
                              {relationLabel(kind, true)} ({items.length})
                            </div>
                            {items.map((b) => (
                              <button
                                key={`${kind}:${b.sourcePath}`}
                                type="button"
                                class="as-docs-backlink-item"
                                onClick={() => handleSwitchDoc(b.sourcePath)}
                              >
                                <strong>{b.sourceTitle}</strong>
                                <span class="as-mono as-muted">{b.sourcePath}</span>
                              </button>
                            ))}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Unlinked Mentions */}
                  {(detail.unlinkedMentions?.length ?? 0) > 0 && (
                    <div class="as-docs-outline-section">
                      <div class="as-docs-outline-hdr">
                        Unlinked Mentions ({detail.unlinkedMentions!.length})
                      </div>
                      <div class="as-docs-backlinks">
                        {detail.unlinkedMentions!.map((m) => {
                          const key = `${m.sourcePath}::${m.matchedTerm}`;
                          return (
                            <div key={key} class="as-wiki-mention-card">
                              <div class="as-row-head" style="margin-bottom:4px">
                                <button
                                  type="button"
                                  class="as-docs-inline-edit-btn"
                                  style="font-weight:600;color:var(--text);padding:0"
                                  onClick={() => handleSwitchDoc(m.sourcePath)}
                                >
                                  {m.sourceTitle}
                                </button>
                                {detail.writable && (
                                  <button
                                    type="button"
                                    class="as-btn as-btn-sm as-btn-primary"
                                    disabled={linkingMentionKey === key}
                                    onClick={() => void handleLinkMention(m.sourcePath, m.matchedTerm)}
                                    title={`Convert "${m.matchedTerm}" to a wikilink in ${m.sourcePath}`}
                                  >
                                    {linkingMentionKey === key ? '…' : 'Link'}
                                  </button>
                                )}
                              </div>
                              <div class="as-wiki-mention-snippet">{m.snippet}</div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {/* Linked Tasks */}
                  {(detail.linkedTasks?.length ?? 0) > 0 && onOpenTask && (
                    <div class="as-docs-outline-section">
                      <div class="as-docs-outline-hdr">Linked Tasks ({detail.linkedTasks!.length})</div>
                      <div class="as-docs-backlinks">
                        {detail.linkedTasks!.map((t) => (
                          <button
                            key={t.id}
                            type="button"
                            class="as-docs-backlink-item"
                            onClick={() => onOpenTask(t.id)}
                          >
                            <div style="display:flex;align-items:center;justify-content:space-between;gap:4px">
                              <strong>#{t.id} {t.title}</strong>
                              <span class="as-pill as-pill-muted">{t.status.replace('_', ' ')}</span>
                            </div>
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

      {/* Create New Doc / Wiki Page Modal */}
      {createOpen && (
        <div class="as-modal-backdrop" onClick={() => setCreateOpen(false)}>
          <form class="as-modal as-docs-modal" onClick={(e) => e.stopPropagation()} onSubmit={handleCreateDoc}>
            <div class="as-row-head" style="margin-bottom:12px">
              <h3 style="margin:0">New Wiki Page / Document</h3>
              <button type="button" class="as-icon-btn" onClick={() => setCreateOpen(false)}>
                ✕
              </button>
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
                placeholder="wiki/concepts/my-concept.md"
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

            {(taxonomy?.topics?.length ?? 0) > 0 ? (
              <label class="as-docs-form-field">
                <span>Topic</span>
                <select
                  class="as-select"
                  value={newTopic}
                  onChange={(e) => setNewTopic((e.target as HTMLSelectElement).value)}
                >
                  <option value="">(none)</option>
                  {taxonomy!.topics.map((t) => (
                    <option key={t.name} value={t.name}>
                      {t.name}
                      {t.description ? ` — ${t.description}` : ''}
                    </option>
                  ))}
                </select>
              </label>
            ) : (
              <label class="as-docs-form-field">
                <span>Topic (optional)</span>
                <input
                  type="text"
                  class="as-search"
                  value={newTopic}
                  onInput={(e) => setNewTopic((e.target as HTMLInputElement).value)}
                  placeholder="world, cast, systems…"
                />
              </label>
            )}

            <label class="as-docs-form-field">
              <span>Aliases (comma-separated, optional)</span>
              <input
                type="text"
                class="as-search"
                value={newAliases}
                onInput={(e) => setNewAliases((e.target as HTMLInputElement).value)}
                placeholder="Alternative names that resolve wikilinks & mentions"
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
                placeholder="Optional one-line canonical summary"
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
                {creating ? 'Creating…' : 'Create Page'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
