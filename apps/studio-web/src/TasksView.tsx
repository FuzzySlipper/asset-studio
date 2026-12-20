import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { LinkifierRule } from '@asset-studio/editor-data';
import {
  apiBase,
  apiJson,
  mediaUrl,
  type AssetRecord,
  type CrewStatusResponse,
  type MilestoneSummary,
  type ReviewItem,
  type ReviewVerdict,
  type TaskCounts,
  type TaskDetail,
  type TaskLinkKind,
  type TaskListResponse,
  type TaskStatus,
  type TaskSummary,
} from './api.js';
import { MarkdownView } from './MarkdownView.js';

export interface TasksViewProps {
  projectId: string;
  readOnly?: boolean;
  crewEnabled?: boolean;
  selectedTaskId?: number;
  allRecords: AssetRecord[];
  reviews: Record<string, ReviewItem>;
  linkifiers?: LinkifierRule[];
  onSelectTask: (taskId?: number) => void;
  onOpenAsset: (assetId: string) => void;
  onOpenDoc: (docPath: string) => void;
  onOpenBatch: (batchId: string) => void;
  onCountsChange?: (counts: TaskCounts, milestones: MilestoneSummary[]) => void;
  onToast: (msg: string) => void;
}

const BOARD_COLUMNS: Array<{ status: TaskStatus; label: string; dot: string }> = [
  { status: 'backlog', label: 'Backlog', dot: 'var(--text-muted)' },
  { status: 'planned', label: 'Planned', dot: 'var(--blue)' },
  { status: 'in_progress', label: 'In Progress', dot: 'var(--gold)' },
  { status: 'review', label: 'Review', dot: 'var(--violet)' },
  { status: 'blocked', label: 'Blocked', dot: 'var(--red)' },
  { status: 'done', label: 'Done', dot: 'var(--teal)' },
];

const ALL_STATUSES: TaskStatus[] = ['backlog', 'planned', 'in_progress', 'review', 'blocked', 'done', 'cancelled'];

function statusLabel(s: TaskStatus): string {
  switch (s) {
    case 'backlog': return 'Backlog';
    case 'planned': return 'Planned';
    case 'in_progress': return 'In Progress';
    case 'review': return 'Review';
    case 'blocked': return 'Blocked';
    case 'done': return 'Done';
    case 'cancelled': return 'Cancelled';
  }
}

function statusPillClass(s: TaskStatus): string {
  switch (s) {
    case 'done': return 'as-pill-ok';
    case 'in_progress': return 'as-pill-gold';
    case 'review': return 'as-pill-violet';
    case 'blocked': return 'as-pill-bad';
    case 'planned': return 'as-pill-teal';
    default: return 'as-pill-muted';
  }
}

function priorityClass(p: number): string {
  if (p <= 1) return 'p1';
  if (p === 2) return 'p2';
  if (p === 3) return 'p3';
  return 'p4';
}

function assetThumbUrl(projectId: string, rec?: AssetRecord): string {
  if (!rec) return '';
  const f = rec.thumbnailFile ?? (rec.primaryFile?.kind === 'image' ? rec.primaryFile : undefined);
  return f ? mediaUrl(projectId, f) : '';
}

function toggleMarkdownCheckboxLine(md: string, lineIndex: number, checked: boolean): string {
  const lines = md.replace(/\r\n/g, '\n').split('\n');
  if (lineIndex < 0 || lineIndex >= lines.length) return md;
  lines[lineIndex] = lines[lineIndex].replace(/^(\s*[-*+]\s+)\[[ xX]\]/, `$1[${checked ? 'x' : ' '}]`);
  return lines.join('\n');
}

function formatEventLine(ev: { kind: string; actor?: string; payload?: Record<string, unknown> }): string {
  const p = ev.payload ?? {};
  switch (ev.kind) {
    case 'created':
      return `created task (${String(p.status ?? 'planned')}, P${String(p.priority ?? 3)})`;
    case 'status_changed':
      return `status ${String(p.from ?? '')} → ${String(p.to ?? '')}${p.blockerNote ? ` — "${String(p.blockerNote)}"` : ''}`;
    case 'assigned':
      return p.assignee ? `assigned to ${String(p.assignee)}` : 'unassigned';
    case 'dep_added':
      return `added dependency #${String(p.dependsOn ?? '')}`;
    case 'dep_removed':
      return `removed dependency #${String(p.dependsOn ?? '')}`;
    case 'linked':
      return `linked ${String(p.targetKind ?? '')}:${String(p.targetRef ?? '')}`;
    case 'unlinked':
      return 'removed a link';
    case 'review_requested':
      return `requested review${p.reviewer ? ` from ${String(p.reviewer)}` : ''}${p.summary ? ` — "${String(p.summary)}"` : ''}`;
    case 'review_submitted':
      return `submitted review: ${String(p.verdict ?? '')}${p.summary ? ` — "${String(p.summary)}"` : ''}`;
    case 'unblocked':
      return `unblocked (dependency #${String(p.unblockedBy ?? '')} finished)`;
    case 'comment':
      return String(p.body ?? '');
    case 'crew_nudge':
      return `nudged ${String(p.to ?? '')} (${String(p.policy ?? '')})${p.note ? ` — "${String(p.note)}"` : ''}`;
    default:
      return ev.kind;
  }
}

function isMilestoneDone(m: MilestoneSummary): boolean {
  if (m.status === 'done' || m.status === 'archived') return true;
  return m.totalTasks > 0 && m.doneTasks >= m.totalTasks;
}

export function TasksView({
  projectId,
  readOnly = false,
  crewEnabled = false,
  selectedTaskId,
  allRecords,
  reviews,
  linkifiers = [],
  onSelectTask,
  onOpenAsset,
  onOpenDoc,
  onOpenBatch,
  onCountsChange,
  onToast,
}: TasksViewProps) {
  const [listData, setListData] = useState<TaskListResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const [viewMode, setViewMode] = useState<'board' | 'list'>('board');
  const [query, setQuery] = useState('');
  const [availableOnly, setAvailableOnly] = useState(false);
  const [filterMilestone, setFilterMilestone] = useState<string>('');
  const [filterPriority, setFilterPriority] = useState<string>('');
  const [filterTag, setFilterTag] = useState<string>('');
  const [filterAssignee, setFilterAssignee] = useState<string>('');
  const [includeClosed, setIncludeClosed] = useState(false);

  const [detail, setDetail] = useState<TaskDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);

  // Detail drawer editing state
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');
  const [editingDesc, setEditingDesc] = useState(false);
  const [descDraft, setDescDraft] = useState('');
  const [assigneeDraft, setAssigneeDraft] = useState('');
  const [blockerDraft, setBlockerDraft] = useState('');
  const [tagDraft, setTagDraft] = useState('');
  const [subtaskTitle, setSubtaskTitle] = useState('');
  const [depInput, setDepInput] = useState('');
  const [linkKind, setLinkKind] = useState<TaskLinkKind>('asset');
  const [linkRef, setLinkRef] = useState('');
  const [linkLabel, setLinkLabel] = useState('');
  const [commentText, setCommentText] = useState('');

  // Optional review panel state
  const [revReqOpen, setRevReqOpen] = useState(false);
  const [revReqReviewer, setRevReqReviewer] = useState('');
  const [revReqBatch, setRevReqBatch] = useState('');
  const [revReqSummary, setRevReqSummary] = useState('');
  const [revSubVerdict, setRevSubVerdict] = useState<ReviewVerdict>('approved');
  const [revSubNote, setRevSubNote] = useState('');
  const [revSubReviewer, setRevSubReviewer] = useState('');

  // Phase 4 Crew integration state
  const [crewStatus, setCrewStatus] = useState<CrewStatusResponse | null>(null);
  const [nudgeOpen, setNudgeOpen] = useState(false);
  const [nudgeTo, setNudgeTo] = useState('');
  const [nudgePolicy, setNudgePolicy] = useState<'next_turn' | 'no_wake'>('next_turn');
  const [nudgeNote, setNudgeNote] = useState('');
  const [nudging, setNudging] = useState(false);

  // Modals
  const [createOpen, setCreateOpen] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [newDesc, setNewDesc] = useState('');
  const [newStatus, setNewStatus] = useState<TaskStatus>('planned');
  const [newPriority, setNewPriority] = useState(3);
  const [newAssignee, setNewAssignee] = useState('');
  const [newTags, setNewTags] = useState('');
  const [newMilestone, setNewMilestone] = useState('');
  const [creating, setCreating] = useState(false);

  const [msOpen, setMsOpen] = useState(false);
  const [msTitle, setMsTitle] = useState('');
  const [msDesc, setMsDesc] = useState('');
  const [msDue, setMsDue] = useState('');

  const recordMap = useMemo(() => {
    const m = new Map<string, AssetRecord>();
    for (const r of allRecords) m.set(r.id, r);
    return m;
  }, [allRecords]);

  const onCountsChangeRef = useRef(onCountsChange);
  onCountsChangeRef.current = onCountsChange;
  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;

  const fetchTasks = useCallback(async () => {
    if (!projectId) return;
    setLoading(true);
    setError('');
    try {
      const params = new URLSearchParams();
      if (query.trim()) params.set('q', query.trim());
      if (availableOnly) params.set('available', '1');
      if (filterMilestone) params.set('milestone', filterMilestone);
      if (filterPriority) params.set('priority', filterPriority);
      if (filterTag) params.set('tag', filterTag);
      if (filterAssignee) params.set('assignee', filterAssignee);
      if (includeClosed) params.set('includeClosed', '1');
      const qs = params.toString();
      const res = await apiJson<TaskListResponse>(`${apiBase(projectId)}/tasks${qs ? `?${qs}` : ''}`);
      setListData(res);
      onCountsChangeRef.current?.(res.counts, res.milestones);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [projectId, query, availableOnly, filterMilestone, filterPriority, filterTag, filterAssignee, includeClosed]);

  useEffect(() => {
    const t = setTimeout(() => {
      void fetchTasks();
    }, query ? 140 : 0);
    return () => clearTimeout(t);
  }, [fetchTasks, query]);

  const fetchDetail = useCallback(
    async (taskId?: number) => {
      if (!projectId || !taskId) {
        setDetail(null);
        return;
      }
      setLoadingDetail(true);
      try {
        const d = await apiJson<TaskDetail>(`${apiBase(projectId)}/tasks/${taskId}`);
        setDetail(d);
        setTitleDraft(d.title);
        setDescDraft(d.description ?? '');
        setAssigneeDraft(d.assignee ?? '');
        setBlockerDraft(d.blockerNote ?? '');
        setEditingTitle(false);
        setEditingDesc(false);
      } catch (e) {
        onToastRef.current(`Failed to load task #${taskId}: ${e instanceof Error ? e.message : String(e)}`);
        setDetail(null);
      } finally {
        setLoadingDetail(false);
      }
    },
    [projectId],
  );

  useEffect(() => {
    void fetchDetail(selectedTaskId);
    setNudgeOpen(false);
  }, [selectedTaskId, fetchDetail]);

  useEffect(() => {
    if (!projectId || !crewEnabled) {
      setCrewStatus(null);
      return;
    }
    let alive = true;
    void apiJson<CrewStatusResponse>(`${apiBase(projectId)}/crew/status`)
      .then((res) => {
        if (!alive) return;
        setCrewStatus(res);
        if (res.defaultPolicy) setNudgePolicy(res.defaultPolicy);
      })
      .catch(() => {
        if (alive) setCrewStatus(null);
      });
    return () => {
      alive = false;
    };
  }, [projectId, crewEnabled]);

  const fetchTasksRef = useRef(fetchTasks);
  fetchTasksRef.current = fetchTasks;
  const fetchDetailRef = useRef(fetchDetail);
  fetchDetailRef.current = fetchDetail;
  const selectedTaskIdRef = useRef(selectedTaskId);
  selectedTaskIdRef.current = selectedTaskId;

  // Live SSE sync (only reconnect when project or enabled state changes)
  useEffect(() => {
    if (!projectId || listData?.enabled === false) return;
    const es = new EventSource(`${apiBase(projectId)}/tasks/events`);
    const onTaskEv = () => {
      void fetchTasksRef.current();
      const curId = selectedTaskIdRef.current;
      if (curId) void fetchDetailRef.current(curId);
    };
    es.addEventListener('task', onTaskEv);
    return () => {
      es.removeEventListener('task', onTaskEv);
      es.close();
    };
  }, [projectId, listData?.enabled]);

  const allTags = useMemo(() => {
    const s = new Set<string>();
    for (const t of listData?.tasks ?? []) {
      for (const tg of t.tags ?? []) s.add(tg);
    }
    return Array.from(s).sort();
  }, [listData]);

  const allAssignees = useMemo(() => {
    const s = new Set<string>();
    for (const t of listData?.tasks ?? []) {
      if (t.assignee) s.add(t.assignee);
    }
    return Array.from(s).sort();
  }, [listData]);

  const patchTask = useCallback(
    async (taskId: number, patch: Record<string, unknown>, msg?: string) => {
      if (readOnly) return;
      try {
        const updated = await apiJson<TaskDetail>(`${apiBase(projectId)}/tasks/${taskId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(patch),
        });
        if (selectedTaskId === taskId) {
          setDetail(updated);
          setTitleDraft(updated.title);
          setDescDraft(updated.description ?? '');
          setAssigneeDraft(updated.assignee ?? '');
          setBlockerDraft(updated.blockerNote ?? '');
        }
        if (msg) onToast(msg);
        void fetchTasks();
      } catch (e) {
        onToast(`Update failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    },
    [projectId, readOnly, selectedTaskId, fetchTasks, onToast],
  );

  const handleCreateTask = async (e: Event) => {
    e.preventDefault();
    if (!newTitle.trim() || creating || readOnly) return;
    setCreating(true);
    try {
      const created = await apiJson<TaskDetail>(`${apiBase(projectId)}/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: newTitle.trim(),
          description: newDesc.trim() || undefined,
          status: newStatus,
          priority: newPriority,
          assignee: newAssignee.trim() || undefined,
          tags: newTags
            .split(',')
            .map((t) => t.trim())
            .filter(Boolean),
          milestoneId: newMilestone ? Number(newMilestone) : undefined,
        }),
      });
      setCreateOpen(false);
      setNewTitle('');
      setNewDesc('');
      setNewTags('');
      onToast(`Created task #${created.id}`);
      onSelectTask(created.id);
      void fetchTasks();
    } catch (err) {
      onToast(`Create failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setCreating(false);
    }
  };

  const handleCreateMilestone = async (e: Event) => {
    e.preventDefault();
    if (!msTitle.trim() || readOnly) return;
    try {
      await apiJson(`${apiBase(projectId)}/milestones`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: msTitle.trim(),
          description: msDesc.trim() || undefined,
          dueDate: msDue.trim() || undefined,
        }),
      });
      setMsOpen(false);
      setMsTitle('');
      setMsDesc('');
      setMsDue('');
      onToast('Created milestone');
      void fetchTasks();
    } catch (err) {
      onToast(`Milestone failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handlePickNext = async () => {
    try {
      const params = new URLSearchParams();
      if (filterMilestone) params.set('milestone', filterMilestone);
      if (filterTag) params.set('tag', filterTag);
      if (filterAssignee) params.set('assignee', filterAssignee);
      const qs = params.toString();
      const res = await apiJson<{ task: TaskDetail | null }>(`${apiBase(projectId)}/tasks/next${qs ? `?${qs}` : ''}`);
      if (!res.task) {
        onToast('No available planned tasks right now.');
        return;
      }
      onSelectTask(res.task.id);
    } catch (e) {
      onToast(`Next task failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const handleAddSubtask = async () => {
    if (!detail || !subtaskTitle.trim() || readOnly) return;
    try {
      await apiJson<TaskDetail>(`${apiBase(projectId)}/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: subtaskTitle.trim(),
          parentId: detail.id,
          milestoneId: detail.milestoneId,
          priority: detail.priority,
        }),
      });
      setSubtaskTitle('');
      void fetchDetail(detail.id);
      void fetchTasks();
    } catch (e) {
      onToast(`Add subtask failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const handleAddDep = async () => {
    if (!detail || !depInput.trim() || readOnly) return;
    const depId = Number(depInput.trim().replace(/^#/, ''));
    if (!Number.isFinite(depId) || depId <= 0) {
      onToast('Enter a numeric task ID (e.g. 12)');
      return;
    }
    try {
      const updated = await apiJson<TaskDetail>(`${apiBase(projectId)}/tasks/${detail.id}/deps`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dependsOn: depId }),
      });
      setDetail(updated);
      setDepInput('');
      void fetchTasks();
    } catch (e) {
      onToast(`Add dependency failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const handleRemoveDep = async (depId: number) => {
    if (!detail || readOnly) return;
    try {
      const updated = await apiJson<TaskDetail>(`${apiBase(projectId)}/tasks/${detail.id}/deps/${depId}`, {
        method: 'DELETE',
      });
      setDetail(updated);
      void fetchTasks();
    } catch (e) {
      onToast(`Remove dependency failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const handleAddLink = async () => {
    if (!detail || !linkRef.trim() || readOnly) return;
    try {
      const updated = await apiJson<TaskDetail>(`${apiBase(projectId)}/tasks/${detail.id}/links`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetKind: linkKind, targetRef: linkRef.trim(), label: linkLabel.trim() || undefined }),
      });
      setDetail(updated);
      setLinkRef('');
      setLinkLabel('');
      void fetchTasks();
    } catch (e) {
      onToast(`Add link failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const handleRemoveLink = async (linkId: number) => {
    if (!detail || readOnly) return;
    try {
      const updated = await apiJson<TaskDetail>(`${apiBase(projectId)}/tasks/${detail.id}/links/${linkId}`, {
        method: 'DELETE',
      });
      setDetail(updated);
      void fetchTasks();
    } catch (e) {
      onToast(`Remove link failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const handleAddComment = async () => {
    if (!detail || !commentText.trim() || readOnly) return;
    try {
      await apiJson(`${apiBase(projectId)}/tasks/${detail.id}/comments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ body: commentText.trim() }),
      });
      setCommentText('');
      void fetchDetail(detail.id);
    } catch (e) {
      onToast(`Comment failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const handleRequestReview = async (e: Event) => {
    e.preventDefault();
    if (!detail || readOnly) return;
    try {
      const updated = await apiJson<TaskDetail>(`${apiBase(projectId)}/tasks/${detail.id}/review/request`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          reviewer: revReqReviewer.trim() || undefined,
          batchId: revReqBatch.trim() || undefined,
          summary: revReqSummary.trim() || undefined,
        }),
      });
      setDetail(updated);
      setRevReqOpen(false);
      setRevReqSummary('');
      setRevReqBatch('');
      onToast(`Task #${detail.id} moved to Review`);
      void fetchTasks();
    } catch (err) {
      onToast(`Request review failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleSubmitReview = async (complete: boolean) => {
    if (!detail || readOnly) return;
    try {
      const updated = await apiJson<TaskDetail>(`${apiBase(projectId)}/tasks/${detail.id}/review/submit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          verdict: revSubVerdict,
          reviewer: revSubReviewer.trim() || undefined,
          summary: revSubNote.trim() || undefined,
          complete,
        }),
      });
      setDetail(updated);
      setRevSubNote('');
      onToast(`Submitted review (${revSubVerdict})`);
      void fetchTasks();
    } catch (err) {
      onToast(`Submit review failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleSendNudge = async (e: Event) => {
    e.preventDefault();
    if (!detail || !nudgeTo.trim() || nudging || readOnly) return;
    setNudging(true);
    try {
      const res = await apiJson<{ task?: TaskDetail }>(`${apiBase(projectId)}/tasks/${detail.id}/nudge`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          to: nudgeTo.trim(),
          policy: nudgePolicy,
          note: nudgeNote.trim() || undefined,
          actor: 'studio-web',
        }),
      });
      if (res.task) setDetail(res.task);
      setNudgeOpen(false);
      setNudgeNote('');
      onToast(`Nudged ${nudgeTo.trim()} (${nudgePolicy})`);
    } catch (err) {
      onToast(`Nudge failed: ${err instanceof Error ? err.message : String(err)}`);
      void fetchDetail(detail.id);
    } finally {
      setNudging(false);
    }
  };

  const handleDeleteTask = async () => {
    if (!detail || readOnly) return;
    if (!window.confirm(`Delete task #${detail.id} ("${detail.title}")?`)) return;
    try {
      await apiJson(`${apiBase(projectId)}/tasks/${detail.id}`, { method: 'DELETE' });
      onToast(`Deleted task #${detail.id}`);
      onSelectTask(undefined);
      setDetail(null);
      void fetchTasks();
    } catch (e) {
      onToast(`Delete failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const tasks = listData?.tasks ?? [];
  const milestones = listData?.milestones ?? [];
  const visibleMilestones = useMemo(
    () => (includeClosed ? milestones : milestones.filter((m) => !isMilestoneDone(m))),
    [milestones, includeClosed],
  );
  const counts = listData?.counts;

  useEffect(() => {
    if (!includeClosed && filterMilestone) {
      const selected = milestones.find((m) => String(m.id) === filterMilestone);
      if (selected && isMilestoneDone(selected)) {
        setFilterMilestone('');
      }
    }
  }, [includeClosed, filterMilestone, milestones]);

  const boardColumns = useMemo(() => {
    const map = new Map<TaskStatus, TaskSummary[]>();
    for (const c of BOARD_COLUMNS) map.set(c.status, []);
    for (const t of tasks) {
      const bucket = map.get(t.status);
      if (bucket) bucket.push(t);
    }
    return map;
  }, [tasks]);

  if (listData && !listData.enabled) {
    return (
      <section class="as-page">
        <div class="as-panel" style="max-width:600px">
          <h3 style="margin-top:0">Tasks are disabled for this project</h3>
          <p class="as-muted">
            Studio tasks are enabled by default, and this project opted out via <code>asset-studio.json</code> (for example, when using an external tracker like Den). Remove the opt-out or set <code>enabled: true</code> to re-enable:
          </p>
          <pre class="as-md-code-block" style="padding:12px">{`"projectManagement": {\n  "tasks": { "enabled": true }\n}`}</pre>
        </div>
      </section>
    );
  }

  return (
    <div class="as-tasks-shell">
      <div class="as-tasks-main">
        {/* Top toolbar */}
        <div class="as-tasks-toolbar">
          <div class="as-toolbar-group" style="flex-wrap:wrap">
            <div class="as-docs-mode-group">
              <button
                type="button"
                class={`as-btn as-btn-sm ${viewMode === 'board' ? 'active' : ''}`}
                onClick={() => setViewMode('board')}
              >
                Board
              </button>
              <button
                type="button"
                class={`as-btn as-btn-sm ${viewMode === 'list' ? 'active' : ''}`}
                onClick={() => setViewMode('list')}
              >
                List
              </button>
            </div>

            <input
              type="search"
              class="as-search"
              style="width:200px"
              placeholder="Search #id, title, tag…"
              value={query}
              onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
            />

            <button
              type="button"
              class={`as-btn as-btn-sm ${availableOnly ? 'active' : ''}`}
              title="Only show planned tasks with no unfinished dependencies"
              onClick={() => setAvailableOnly((v) => !v)}
            >
              ⚡ Available ({counts?.available ?? 0})
            </button>

            <select
              class="as-select"
              style="font-size:12px;padding:4px 8px"
              value={filterPriority}
              onChange={(e) => setFilterPriority((e.target as HTMLSelectElement).value)}
            >
              <option value="">All priorities</option>
              <option value="1">P1 Critical</option>
              <option value="2">P2 High</option>
              <option value="3">P3 Normal</option>
              <option value="4">P4 Low</option>
              <option value="5">P5 Icebox</option>
            </select>

            {allTags.length > 0 && (
              <select
                class="as-select"
                style="font-size:12px;padding:4px 8px"
                value={filterTag}
                onChange={(e) => setFilterTag((e.target as HTMLSelectElement).value)}
              >
                <option value="">All tags</option>
                {allTags.map((tg) => (
                  <option key={tg} value={tg}>#{tg}</option>
                ))}
              </select>
            )}

            {allAssignees.length > 0 && (
              <select
                class="as-select"
                style="font-size:12px;padding:4px 8px"
                value={filterAssignee}
                onChange={(e) => setFilterAssignee((e.target as HTMLSelectElement).value)}
              >
                <option value="">All assignees</option>
                {allAssignees.map((a) => (
                  <option key={a} value={a}>{a}</option>
                ))}
              </select>
            )}

            <label style="display:inline-flex;align-items:center;gap:5px;font-size:12px;color:var(--text-dim);cursor:pointer">
              <input
                type="checkbox"
                checked={includeClosed}
                onChange={(e) => setIncludeClosed((e.target as HTMLInputElement).checked)}
              />
              Done
            </label>
          </div>

          <div class="as-toolbar-group">
            {crewEnabled && (
              <span
                class={`as-pill ${crewStatus?.available ? 'as-pill-teal' : 'as-pill-muted'}`}
                title={
                  crewStatus?.available
                    ? `Crew messaging active${crewStatus.scope ? ` (scope: ${crewStatus.scope})` : ''} · ${crewStatus.seats?.length ?? 0} seats`
                    : 'Crew integration enabled in config (crew-agy CLI not detected on PATH)'
                }
              >
                🛰 Crew{crewStatus?.scope ? `: ${crewStatus.scope}` : ''}
              </span>
            )}
            <button type="button" class="as-btn as-btn-sm" onClick={() => void handlePickNext()} title="Jump to highest-priority unblocked planned task">
              Next →
            </button>
            {!readOnly && (
              <>
                <button type="button" class="as-btn as-btn-sm" onClick={() => setMsOpen(true)}>
                  + Milestone
                </button>
                <button type="button" class="as-btn as-btn-sm as-btn-primary" onClick={() => setCreateOpen(true)}>
                  + New Task
                </button>
              </>
            )}
          </div>
        </div>

        {/* Milestones Strip */}
        {visibleMilestones.length > 0 && (
          <div class="as-tasks-milestones">
            <button
              type="button"
              class={`as-ms-chip ${filterMilestone === '' ? 'active' : ''}`}
              onClick={() => setFilterMilestone('')}
            >
              <span>All Milestones</span>
              <span class="as-badge">{includeClosed ? (counts?.total ?? 0) : (counts?.open ?? 0)}</span>
            </button>
            {visibleMilestones.map((m) => {
              const pct = m.totalTasks > 0 ? Math.round((m.doneTasks / m.totalTasks) * 100) : 0;
              return (
                <button
                  key={m.id}
                  type="button"
                  class={`as-ms-chip ${filterMilestone === String(m.id) ? 'active' : ''}`}
                  onClick={() => setFilterMilestone((cur) => (cur === String(m.id) ? '' : String(m.id)))}
                >
                  <div class="as-ms-chip-top">
                    <strong>{m.title}</strong>
                    <span class="as-mono as-muted" style="font-size:11px">
                      {m.doneTasks}/{m.totalTasks}
                    </span>
                  </div>
                  <div class="as-ms-bar">
                    <div class="as-ms-bar-fill" style={`width:${pct}%`} />
                  </div>
                </button>
              );
            })}
          </div>
        )}

        {error && <div class="as-error" style="margin:10px 14px">{error}</div>}

        {/* Main Content: Board or List */}
        {loading && !listData ? (
          <div class="as-muted" style="padding:24px">Loading tasks…</div>
        ) : viewMode === 'board' ? (
          <div class="as-tasks-board">
            {BOARD_COLUMNS.filter((c) => includeClosed || c.status !== 'done').map((col) => {
              const colTasks = boardColumns.get(col.status) ?? [];
              return (
                <div key={col.status} class="as-tasks-col">
                  <div class="as-tasks-col-hdr">
                    <span style="display:inline-flex;align-items:center;gap:6px">
                      <span class="as-tasks-dot" style={`background:${col.dot}`} />
                      <strong>{col.label}</strong>
                    </span>
                    <span class="as-badge">{colTasks.length}</span>
                  </div>
                  <div class="as-tasks-col-body">
                    {colTasks.map((t) => {
                      const assetLinks = (t.links ?? []).filter((l) => l.targetKind === 'asset');
                      return (
                        <div
                          key={t.id}
                          class={`as-task-card ${selectedTaskId === t.id ? 'active' : ''}`}
                          onClick={() => onSelectTask(t.id)}
                        >
                          <div class="as-task-card-top">
                            <span class="as-mono as-muted">#{t.id}</span>
                            <span class={`as-task-prio ${priorityClass(t.priority)}`}>P{t.priority}</span>
                            {t.unfinishedDependencyCount > 0 && (
                              <span class="as-pill as-pill-warn" title={`Waiting on ${t.unfinishedDependencyCount} dependencies`}>
                                ⏳ {t.unfinishedDependencyCount}
                              </span>
                            )}
                            {t.pendingReviewCount > 0 && (
                              <span class="as-pill as-pill-violet" title="Pending review">
                                👁
                              </span>
                            )}
                          </div>
                          <div class="as-task-card-title">{t.title}</div>

                          {assetLinks.length > 0 && (
                            <div class="as-task-thumbs">
                              {assetLinks.slice(0, 4).map((l) => {
                                const rec = recordMap.get(l.targetRef);
                                const thumb = assetThumbUrl(projectId, rec);
                                const rev = reviews[l.targetRef];
                                return (
                                  <span
                                    key={l.id}
                                    class={`as-task-thumb-chip ${rev?.rating === 'good' || rev?.status === 'approved' ? 'ok' : rev?.rating === 'bad' || rev?.status === 'needs-fix' ? 'bad' : ''}`}
                                    title={`${l.targetRef}${rev?.status ? ` (${rev.status})` : ''}`}
                                  >
                                    {thumb ? <img src={thumb} alt="" loading="lazy" /> : '📦'}
                                  </span>
                                );
                              })}
                              {assetLinks.length > 4 && <span class="as-muted as-mono">+{assetLinks.length - 4}</span>}
                            </div>
                          )}

                          <div class="as-task-card-foot">
                            <div class="as-task-card-tags">
                              {t.assignee && (
                                <span class={`as-task-assignee ${t.assigneeKind ? 'crew' : ''}`}>
                                  {t.assigneeKind ? '🛰 ' : '@'}
                                  {t.assignee}
                                </span>
                              )}
                              {t.subtaskCount > 0 && (
                                <span class="as-mono as-muted" style="font-size:11px">
                                  ☑ {t.doneSubtaskCount}/{t.subtaskCount}
                                </span>
                              )}
                              {(t.tags ?? []).slice(0, 2).map((tg) => (
                                <span key={tg} class="as-docs-tag-mini">#{tg}</span>
                              ))}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                    {!readOnly && (
                      <button
                        type="button"
                        class="as-task-col-add"
                        onClick={() => {
                          setNewStatus(col.status);
                          setCreateOpen(true);
                        }}
                      >
                        + Add
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <div class="as-tasks-list-wrap">
            {tasks.length === 0 ? (
              <div class="as-muted" style="padding:24px">No tasks match the current filters.</div>
            ) : (
              <table class="as-tasks-table">
                <thead>
                  <tr>
                    <th style="width:60px">ID</th>
                    <th style="width:46px">Prio</th>
                    <th style="width:120px">Status</th>
                    <th>Title</th>
                    <th style="width:140px">Assignee</th>
                    <th style="width:150px">Tags</th>
                    <th style="width:90px">Links</th>
                  </tr>
                </thead>
                <tbody>
                  {tasks.map((t) => (
                    <tr
                      key={t.id}
                      class={selectedTaskId === t.id ? 'active' : ''}
                      onClick={() => onSelectTask(t.id)}
                    >
                      <td class="as-mono as-muted">#{t.id}</td>
                      <td>
                        <span class={`as-task-prio ${priorityClass(t.priority)}`}>P{t.priority}</span>
                      </td>
                      <td onClick={(e) => e.stopPropagation()}>
                        {readOnly ? (
                          <span class={`as-pill ${statusPillClass(t.status)}`}>{statusLabel(t.status)}</span>
                        ) : (
                          <select
                            class="as-select"
                            style="font-size:11.5px;padding:2px 6px"
                            value={t.status}
                            onChange={(e) =>
                              void patchTask(t.id, { status: (e.target as HTMLSelectElement).value })
                            }
                          >
                            {ALL_STATUSES.map((s) => (
                              <option key={s} value={s}>{statusLabel(s)}</option>
                            ))}
                          </select>
                        )}
                      </td>
                      <td>
                        <div style="display:flex;align-items:center;gap:6px">
                          <strong>{t.title}</strong>
                          {t.unfinishedDependencyCount > 0 && (
                            <span class="as-pill as-pill-warn">⏳ {t.unfinishedDependencyCount}</span>
                          )}
                          {t.subtaskCount > 0 && (
                            <span class="as-mono as-muted" style="font-size:11px">
                              ({t.doneSubtaskCount}/{t.subtaskCount})
                            </span>
                          )}
                        </div>
                      </td>
                      <td>
                        {t.assignee && (
                          <span class={`as-task-assignee ${t.assigneeKind ? 'crew' : ''}`}>
                            {t.assigneeKind ? '🛰 ' : '@'}
                            {t.assignee}
                          </span>
                        )}
                      </td>
                      <td>
                        {(t.tags ?? []).map((tg) => (
                          <span key={tg} class="as-docs-tag-mini" style="margin-right:5px">#{tg}</span>
                        ))}
                      </td>
                      <td class="as-mono as-muted">{t.links?.length ?? 0}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        )}
      </div>

      {/* Slide-over Task Detail Drawer */}
      {selectedTaskId && (
        <aside class="as-task-drawer">
          {loadingDetail && !detail ? (
            <div class="as-muted" style="padding:20px">Loading task #{selectedTaskId}…</div>
          ) : !detail ? (
            <div class="as-muted" style="padding:20px">Task #{selectedTaskId} not found.</div>
          ) : (
            <>
              <div class="as-task-drawer-head">
                <div style="display:flex;align-items:center;gap:8px">
                  <span class="as-mono as-pill as-pill-muted">#{detail.id}</span>
                  <span class={`as-pill ${statusPillClass(detail.status)}`}>{statusLabel(detail.status)}</span>
                  {detail.availability === 'waiting_on_dependencies' && (
                    <span class="as-pill as-pill-warn">Waiting on deps</span>
                  )}
                </div>
                <div class="as-toolbar-group">
                  {crewEnabled && !readOnly && (
                    <button
                      type="button"
                      class={`as-btn as-btn-sm ${nudgeOpen ? 'active' : ''}`}
                      title="Send a Crew nudge about this task"
                      onClick={() => {
                        if (!nudgeOpen) {
                          const defaultAddr =
                            detail.reviews?.find((r) => r.verdict === 'pending')?.reviewer || detail.assignee || '';
                          setNudgeTo(defaultAddr);
                        }
                        setNudgeOpen((v) => !v);
                      }}
                    >
                      🛰 Nudge
                    </button>
                  )}
                  {!readOnly && (
                    <button type="button" class="as-btn as-btn-sm" title="Delete task" onClick={() => void handleDeleteTask()}>
                      🗑
                    </button>
                  )}
                  <button type="button" class="as-icon-btn" title="Close drawer" onClick={() => onSelectTask(undefined)}>
                    ✕
                  </button>
                </div>
              </div>

              <div class="as-task-drawer-body">
                {/* Optional inline manual Crew Nudge box */}
                {nudgeOpen && crewEnabled && !readOnly && (
                  <form class="as-task-review-box" style="margin-bottom:12px" onSubmit={handleSendNudge}>
                    <div style="font-size:11.5px;color:var(--teal);font-weight:600">🛰 Send Crew Nudge</div>
                    <div style="display:flex;gap:6px">
                      <input
                        type="text"
                        class="as-search"
                        style="flex:2;font-size:12px"
                        list="as-crew-seats-datalist"
                        required
                        placeholder="scope.seat or s/<hex>"
                        value={nudgeTo}
                        onInput={(e) => setNudgeTo((e.target as HTMLInputElement).value)}
                      />
                      <select
                        class="as-select"
                        style="flex:1;font-size:12px"
                        value={nudgePolicy}
                        onChange={(e) => setNudgePolicy((e.target as HTMLSelectElement).value as 'next_turn' | 'no_wake')}
                      >
                        <option value="next_turn">next_turn</option>
                        <option value="no_wake">no_wake</option>
                      </select>
                    </div>
                    <input
                      type="text"
                      class="as-search"
                      placeholder="Optional note…"
                      value={nudgeNote}
                      onInput={(e) => setNudgeNote((e.target as HTMLInputElement).value)}
                    />
                    <div class="as-toolbar-group">
                      <button type="submit" class="as-btn as-btn-sm as-btn-primary" disabled={nudging || !nudgeTo.trim()}>
                        {nudging ? 'Sending…' : 'Send Nudge'}
                      </button>
                      <button type="button" class="as-btn as-btn-sm" onClick={() => setNudgeOpen(false)}>
                        Cancel
                      </button>
                    </div>
                  </form>
                )}

                {/* Title */}
                {editingTitle && !readOnly ? (
                  <div style="display:flex;gap:6px;margin-bottom:10px">
                    <input
                      type="text"
                      class="as-search"
                      style="flex:1"
                      value={titleDraft}
                      onInput={(e) => setTitleDraft((e.target as HTMLInputElement).value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          void patchTask(detail.id, { title: titleDraft }, 'Updated title');
                          setEditingTitle(false);
                        } else if (e.key === 'Escape') {
                          setTitleDraft(detail.title);
                          setEditingTitle(false);
                        }
                      }}
                    />
                    <button
                      type="button"
                      class="as-btn as-btn-sm as-btn-primary"
                      onClick={() => {
                        void patchTask(detail.id, { title: titleDraft }, 'Updated title');
                        setEditingTitle(false);
                      }}
                    >
                      Save
                    </button>
                  </div>
                ) : (
                  <h3
                    class="as-task-drawer-title"
                    onClick={() => {
                      if (!readOnly) setEditingTitle(true);
                    }}
                    title={readOnly ? undefined : 'Click to edit title'}
                  >
                    {detail.title}
                  </h3>
                )}

                {/* Metadata Grid */}
                <div class="as-task-meta-grid">
                  <label class="as-task-meta-field">
                    <span>Status</span>
                    <select
                      class="as-select"
                      disabled={readOnly}
                      value={detail.status}
                      onChange={(e) =>
                        void patchTask(detail.id, { status: (e.target as HTMLSelectElement).value })
                      }
                    >
                      {ALL_STATUSES.map((s) => (
                        <option key={s} value={s}>{statusLabel(s)}</option>
                      ))}
                    </select>
                  </label>

                  <label class="as-task-meta-field">
                    <span>Priority</span>
                    <select
                      class="as-select"
                      disabled={readOnly}
                      value={String(detail.priority)}
                      onChange={(e) =>
                        void patchTask(detail.id, { priority: Number((e.target as HTMLSelectElement).value) })
                      }
                    >
                      <option value="1">P1 — Critical</option>
                      <option value="2">P2 — High</option>
                      <option value="3">P3 — Normal</option>
                      <option value="4">P4 — Low</option>
                      <option value="5">P5 — Icebox</option>
                    </select>
                  </label>

                  <label class="as-task-meta-field">
                    <span>
                      Assignee{' '}
                      {detail.assigneeKind && (
                        <span class="as-pill as-pill-teal" style="font-size:10px;padding:0 5px">
                          crew {detail.assigneeKind}
                        </span>
                      )}
                    </span>
                    <input
                      type="text"
                      class="as-search"
                      disabled={readOnly}
                      list={crewEnabled ? 'as-crew-seats-datalist' : undefined}
                      placeholder="patch or scope.seat"
                      value={assigneeDraft}
                      onInput={(e) => setAssigneeDraft((e.target as HTMLInputElement).value)}
                      onBlur={() => {
                        if (assigneeDraft.trim() !== (detail.assignee ?? '')) {
                          void patchTask(detail.id, { assignee: assigneeDraft.trim() });
                        }
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          void patchTask(detail.id, { assignee: assigneeDraft.trim() });
                        }
                      }}
                    />
                  </label>

                  <label class="as-task-meta-field">
                    <span>Milestone</span>
                    <select
                      class="as-select"
                      disabled={readOnly}
                      value={detail.milestoneId ? String(detail.milestoneId) : ''}
                      onChange={(e) => {
                        const v = (e.target as HTMLSelectElement).value;
                        void patchTask(detail.id, v ? { milestoneId: Number(v) } : { clearMilestone: true });
                      }}
                    >
                      <option value="">None</option>
                      {milestones.map((m) => (
                        <option key={m.id} value={String(m.id)}>{m.title}</option>
                      ))}
                    </select>
                  </label>
                </div>

                {(detail.status === 'blocked' || detail.blockerNote) && (
                  <label class="as-task-meta-field" style="margin-top:8px">
                    <span style="color:var(--red)">Blocker Note</span>
                    <input
                      type="text"
                      class="as-search"
                      disabled={readOnly}
                      placeholder="What is blocking this task?"
                      value={blockerDraft}
                      onInput={(e) => setBlockerDraft((e.target as HTMLInputElement).value)}
                      onBlur={() => {
                        if (blockerDraft.trim() !== (detail.blockerNote ?? '')) {
                          void patchTask(detail.id, { blockerNote: blockerDraft.trim() });
                        }
                      }}
                    />
                  </label>
                )}

                {/* Tags */}
                <div class="as-docs-tags-row" style="margin:10px 0">
                  {(detail.tags ?? []).map((tg) => (
                    <span key={tg} class="as-docs-tag-chip">
                      <span class="as-docs-tag-btn">#{tg}</span>
                      {!readOnly && (
                        <button
                          type="button"
                          class="as-docs-tag-x"
                          onClick={() =>
                            void patchTask(detail.id, { tags: (detail.tags ?? []).filter((x) => x !== tg) })
                          }
                        >
                          ×
                        </button>
                      )}
                    </span>
                  ))}
                  {!readOnly && (
                    <input
                      type="text"
                      class="as-docs-tag-input"
                      placeholder="+ tag"
                      value={tagDraft}
                      onInput={(e) => setTagDraft((e.target as HTMLInputElement).value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ',') {
                          e.preventDefault();
                          const clean = tagDraft.trim().toLowerCase();
                          if (clean && !(detail.tags ?? []).includes(clean)) {
                            void patchTask(detail.id, { tags: [...(detail.tags ?? []), clean] });
                          }
                          setTagDraft('');
                        }
                      }}
                    />
                  )}
                </div>

                {/* Description */}
                <div class="as-task-section">
                  <div class="as-row-head" style="margin-bottom:6px">
                    <strong>Description</strong>
                    {!readOnly && (
                      <button
                        type="button"
                        class="as-btn as-btn-sm"
                        onClick={() => {
                          if (editingDesc) {
                            void patchTask(detail.id, { description: descDraft }, 'Saved description');
                            setEditingDesc(false);
                          } else {
                            setDescDraft(detail.description ?? '');
                            setEditingDesc(true);
                          }
                        }}
                      >
                        {editingDesc ? 'Save' : 'Edit'}
                      </button>
                    )}
                  </div>
                  {editingDesc ? (
                    <textarea
                      class="as-task-desc-input"
                      rows={6}
                      value={descDraft}
                      onInput={(e) => setDescDraft((e.target as HTMLTextAreaElement).value)}
                      placeholder="Markdown notes, checklists (`- [ ]`), #task refs, doc:path, asset:id…"
                    />
                  ) : detail.description ? (
                    <div class="as-task-desc-preview">
                      <MarkdownView
                        markdown={detail.description}
                        linkifiers={linkifiers}
                        onOpenAsset={onOpenAsset}
                        onOpenDoc={onOpenDoc}
                        onOpenTask={(tid) => onSelectTask(tid)}
                        onToggleCheckbox={
                          readOnly
                            ? undefined
                            : (lineIdx, checked) => {
                                const next = toggleMarkdownCheckboxLine(detail.description ?? '', lineIdx, checked);
                                void patchTask(detail.id, { description: next });
                              }
                        }
                      />
                    </div>
                  ) : (
                    <div class="as-muted" style="font-size:12px">No description yet.</div>
                  )}
                </div>

                {/* Studio Links */}
                <div class="as-task-section">
                  <div class="as-row-head" style="margin-bottom:6px">
                    <strong>Studio Links ({detail.links?.length ?? 0})</strong>
                  </div>
                  <div class="as-task-links-list">
                    {(detail.links ?? []).map((l) => {
                      const rec = l.targetKind === 'asset' ? recordMap.get(l.targetRef) : undefined;
                      const thumb = assetThumbUrl(projectId, rec);
                      const rev = l.targetKind === 'asset' ? reviews[l.targetRef] : undefined;
                      return (
                        <div key={l.id} class="as-task-link-row">
                          <button
                            type="button"
                            class="as-task-link-main"
                            onClick={() => {
                              if (l.targetKind === 'asset') onOpenAsset(l.targetRef);
                              else if (l.targetKind === 'doc') onOpenDoc(l.targetRef);
                              else if (l.targetKind === 'batch') onOpenBatch(l.targetRef);
                              else if (l.targetKind === 'url') window.open(l.targetRef, '_blank', 'noreferrer');
                            }}
                          >
                            {l.targetKind === 'asset' && (
                              <span class="as-task-link-thumb">
                                {thumb ? <img src={thumb} alt="" loading="lazy" /> : '📦'}
                              </span>
                            )}
                            <div style="min-width:0;text-align:left">
                              <div class="as-mono" style="font-size:11.5px;overflow:hidden;text-overflow:ellipsis">
                                <span class="as-muted">{l.targetKind}:</span>
                                {l.targetRef}
                              </div>
                              {rev && (
                                <span
                                  class={`as-pill ${
                                    rev.stale
                                      ? 'as-pill-warn'
                                      : rev.rating === 'good' || rev.status === 'approved'
                                        ? 'as-pill-ok'
                                        : rev.rating === 'bad' || rev.status === 'needs-fix'
                                          ? 'as-pill-bad'
                                          : 'as-pill-muted'
                                  }`}
                                  style="font-size:10px"
                                >
                                  {rev.stale ? 'stale' : rev.rating || rev.status}
                                </span>
                              )}
                            </div>
                          </button>
                          {!readOnly && (
                            <button
                              type="button"
                              class="as-icon-btn"
                              title="Remove link"
                              onClick={() => void handleRemoveLink(l.id)}
                            >
                              ×
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                  {!readOnly && (
                    <div class="as-task-inline-add">
                      <select
                        class="as-select"
                        style="width:90px;font-size:11.5px;padding:3px 6px"
                        value={linkKind}
                        onChange={(e) => setLinkKind((e.target as HTMLSelectElement).value as TaskLinkKind)}
                      >
                        <option value="asset">asset</option>
                        <option value="doc">doc</option>
                        <option value="batch">batch</option>
                        <option value="concept">concept</option>
                        <option value="workflow">workflow</option>
                        <option value="data">data</option>
                        <option value="url">url</option>
                      </select>
                      <input
                        type="text"
                        class="as-search"
                        style="flex:1;min-width:0;font-size:12px"
                        list={linkKind === 'asset' ? 'as-task-asset-datalist' : undefined}
                        placeholder={linkKind === 'asset' ? 'category/asset-id' : linkKind === 'doc' ? 'docs/spec.md' : 'reference'}
                        value={linkRef}
                        onInput={(e) => setLinkRef((e.target as HTMLInputElement).value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') void handleAddLink();
                        }}
                      />
                      <button type="button" class="as-btn as-btn-sm" onClick={() => void handleAddLink()}>
                        Link
                      </button>
                      <datalist id="as-task-asset-datalist">
                        {allRecords.slice(0, 400).map((r) => (
                          <option key={r.id} value={r.id} />
                        ))}
                      </datalist>
                    </div>
                  )}
                </div>

                {/* Subtasks & Dependencies */}
                <div class="as-task-section">
                  <div class="as-row-head" style="margin-bottom:6px">
                    <strong>Subtasks ({detail.subtasks?.length ?? 0})</strong>
                  </div>
                  {(detail.subtasks ?? []).map((st) => (
                    <button key={st.id} type="button" class="as-task-mini-row" onClick={() => onSelectTask(st.id)}>
                      <span class="as-mono as-muted">#{st.id}</span>
                      <span class={`as-pill ${statusPillClass(st.status)}`}>{statusLabel(st.status)}</span>
                      <span style="flex:1;text-align:left">{st.title}</span>
                    </button>
                  ))}
                  {!readOnly && (
                    <div class="as-task-inline-add">
                      <input
                        type="text"
                        class="as-search"
                        style="flex:1;font-size:12px"
                        placeholder="+ Add subtask…"
                        value={subtaskTitle}
                        onInput={(e) => setSubtaskTitle((e.target as HTMLInputElement).value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') void handleAddSubtask();
                        }}
                      />
                      <button type="button" class="as-btn as-btn-sm" onClick={() => void handleAddSubtask()}>
                        Add
                      </button>
                    </div>
                  )}
                </div>

                <div class="as-task-section">
                  <div class="as-row-head" style="margin-bottom:6px">
                    <strong>Dependencies ({detail.dependencies?.length ?? 0})</strong>
                  </div>
                  {(detail.dependencies ?? []).map((dep) => (
                    <div key={dep.taskId} class="as-task-dep-row">
                      <button type="button" class="as-task-mini-row" style="flex:1" onClick={() => onSelectTask(dep.taskId)}>
                        <span class="as-mono as-muted">#{dep.taskId}</span>
                        <span class={`as-pill ${statusPillClass(dep.status)}`}>{statusLabel(dep.status)}</span>
                        <span style="flex:1;text-align:left">{dep.title}</span>
                      </button>
                      {!readOnly && (
                        <button type="button" class="as-icon-btn" onClick={() => void handleRemoveDep(dep.taskId)}>
                          ×
                        </button>
                      )}
                    </div>
                  ))}
                  {(detail.dependents?.length ?? 0) > 0 && (
                    <div style="margin-top:6px">
                      <div class="as-muted" style="font-size:11px;margin-bottom:4px">Blocks:</div>
                      {detail.dependents!.map((dep) => (
                        <button key={dep.taskId} type="button" class="as-task-mini-row" onClick={() => onSelectTask(dep.taskId)}>
                          <span class="as-mono as-muted">#{dep.taskId}</span>
                          <span style="flex:1;text-align:left">{dep.title}</span>
                        </button>
                      ))}
                    </div>
                  )}
                  {!readOnly && (
                    <div class="as-task-inline-add">
                      <input
                        type="text"
                        class="as-search"
                        style="flex:1;font-size:12px"
                        placeholder="Depends on task #id…"
                        value={depInput}
                        onInput={(e) => setDepInput((e.target as HTMLInputElement).value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') void handleAddDep();
                        }}
                      />
                      <button type="button" class="as-btn as-btn-sm" onClick={() => void handleAddDep()}>
                        Add Dep
                      </button>
                    </div>
                  )}
                </div>

                {/* Optional Review Panel */}
                <div class="as-task-section">
                  <div class="as-row-head" style="margin-bottom:6px">
                    <strong>Reviews ({detail.reviews?.length ?? 0})</strong>
                    {!readOnly && (
                      <button type="button" class="as-btn as-btn-sm" onClick={() => setRevReqOpen((v) => !v)}>
                        {revReqOpen ? 'Cancel' : 'Request Review'}
                      </button>
                    )}
                  </div>

                  {revReqOpen && !readOnly && (
                    <form class="as-task-review-box" onSubmit={handleRequestReview}>
                      <input
                        type="text"
                        class="as-search"
                        list={crewEnabled ? 'as-crew-seats-datalist' : undefined}
                        placeholder="Reviewer (name or crew seat, e.g. game.critic)"
                        value={revReqReviewer}
                        onInput={(e) => setRevReqReviewer((e.target as HTMLInputElement).value)}
                      />
                      <input
                        type="text"
                        class="as-search"
                        placeholder="Optional Studio ReviewBatch ID"
                        value={revReqBatch}
                        onInput={(e) => setRevReqBatch((e.target as HTMLInputElement).value)}
                      />
                      <input
                        type="text"
                        class="as-search"
                        placeholder="What should the reviewer look at?"
                        value={revReqSummary}
                        onInput={(e) => setRevReqSummary((e.target as HTMLInputElement).value)}
                      />
                      <button type="submit" class="as-btn as-btn-sm as-btn-primary">
                        Move to Review &amp; Request
                      </button>
                    </form>
                  )}

                  {(detail.reviews ?? []).map((rv) => (
                    <div key={rv.id} class="as-task-review-item">
                      <div class="as-row-head">
                        <span
                          class={`as-pill ${
                            rv.verdict === 'approved'
                              ? 'as-pill-ok'
                              : rv.verdict === 'changes_requested'
                                ? 'as-pill-bad'
                                : rv.verdict === 'pending'
                                  ? 'as-pill-violet'
                                  : 'as-pill-muted'
                          }`}
                        >
                          {rv.verdict}
                        </span>
                        <span class="as-muted as-mono" style="font-size:11px">
                          {rv.reviewer || 'unassigned'}
                        </span>
                      </div>
                      {rv.summary && <div style="font-size:12px;margin-top:4px">{rv.summary}</div>}
                      {rv.batchId && (
                        <button
                          type="button"
                          class="as-md-ref-pill as-md-ref-doc"
                          style="margin-top:4px"
                          onClick={() => onOpenBatch(rv.batchId!)}
                        >
                          batch:{rv.batchId}
                        </button>
                      )}
                    </div>
                  ))}

                  {!readOnly && (detail.status === 'review' || (detail.pendingReviewCount ?? 0) > 0) && (
                    <div class="as-task-review-box" style="margin-top:8px">
                      <div style="font-size:11.5px;color:var(--text-dim);font-weight:600">Submit Verdict</div>
                      <div style="display:flex;gap:6px">
                        <select
                          class="as-select"
                          style="flex:1;font-size:12px"
                          value={revSubVerdict}
                          onChange={(e) => setRevSubVerdict((e.target as HTMLSelectElement).value as ReviewVerdict)}
                        >
                          <option value="approved">Approved</option>
                          <option value="changes_requested">Changes Requested</option>
                          <option value="comment">Comment Only</option>
                        </select>
                        <input
                          type="text"
                          class="as-search"
                          style="flex:1;font-size:12px"
                          placeholder="Reviewer (optional)"
                          value={revSubReviewer}
                          onInput={(e) => setRevSubReviewer((e.target as HTMLInputElement).value)}
                        />
                      </div>
                      <input
                        type="text"
                        class="as-search"
                        placeholder="Review notes…"
                        value={revSubNote}
                        onInput={(e) => setRevSubNote((e.target as HTMLInputElement).value)}
                      />
                      <div class="as-toolbar-group">
                        {revSubVerdict === 'approved' && (
                          <button type="button" class="as-btn as-btn-sm as-btn-primary" onClick={() => void handleSubmitReview(true)}>
                            Approve &amp; Done
                          </button>
                        )}
                        <button type="button" class="as-btn as-btn-sm" onClick={() => void handleSubmitReview(false)}>
                          Record Verdict
                        </button>
                      </div>
                    </div>
                  )}
                </div>

                {/* Crew Nudges Log */}
                {(detail.deliveries?.length ?? 0) > 0 && (
                  <div class="as-task-section">
                    <div class="as-row-head" style="margin-bottom:6px">
                      <strong>🛰 Crew Nudges ({detail.deliveries!.length})</strong>
                    </div>
                    <div class="as-task-events">
                      {detail.deliveries!.slice(0, 12).map((d) => (
                        <div
                          key={`${d.eventId}:${d.targetAddress}`}
                          class="as-task-event"
                          title={d.error || undefined}
                        >
                          <div class="as-row-head" style="gap:6px">
                            <span class="as-mono" style="font-size:11.5px">
                              → {d.targetAddress}
                            </span>
                            <div style="display:flex;gap:4px;align-items:center">
                              <span class="as-pill as-pill-muted" style="font-size:10px">{d.policy}</span>
                              <span
                                class={`as-pill ${
                                  d.status === 'sent'
                                    ? 'as-pill-ok'
                                    : d.status === 'failed'
                                      ? 'as-pill-bad'
                                      : 'as-pill-muted'
                                }`}
                                style="font-size:10px"
                              >
                                {d.status}
                              </span>
                            </div>
                          </div>
                          <div class="as-muted as-mono" style="font-size:10.5px;margin-top:2px">
                            {d.eventKind || 'event'} · {new Date(d.sentAt).toLocaleString()}
                            {d.error ? ` · ${d.error}` : ''}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* Activity & Comments */}
                <div class="as-task-section">
                  <div class="as-row-head" style="margin-bottom:6px">
                    <strong>Activity ({detail.events?.length ?? 0})</strong>
                  </div>
                  {!readOnly && (
                    <div class="as-task-inline-add" style="margin-bottom:8px">
                      <input
                        type="text"
                        class="as-search"
                        style="flex:1;font-size:12px"
                        placeholder="Add a note or comment…"
                        value={commentText}
                        onInput={(e) => setCommentText((e.target as HTMLInputElement).value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') void handleAddComment();
                        }}
                      />
                      <button type="button" class="as-btn as-btn-sm" onClick={() => void handleAddComment()}>
                        Post
                      </button>
                    </div>
                  )}
                  <div class="as-task-events">
                    {(detail.events ?? []).slice(0, 25).map((ev) => (
                      <div key={ev.id} class={`as-task-event ${ev.kind === 'comment' ? 'comment' : ''}`}>
                        <span class="as-mono as-muted" style="font-size:10.5px">
                          {ev.actor ? `${ev.actor} · ` : ''}
                          {new Date(ev.createdAt).toLocaleString()}
                        </span>
                        <div>{formatEventLine(ev)}</div>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            </>
          )}
        </aside>
      )}

      {/* New Task Modal */}
      {createOpen && (
        <div class="as-modal-backdrop" onClick={() => setCreateOpen(false)}>
          <form class="as-modal" onClick={(e) => e.stopPropagation()} onSubmit={handleCreateTask}>
            <div class="as-row-head" style="margin-bottom:12px">
              <h3 style="margin:0">New Task</h3>
              <button type="button" class="as-icon-btn" onClick={() => setCreateOpen(false)}>✕</button>
            </div>
            <label class="as-docs-form-field">
              <span>Title</span>
              <input
                type="text"
                class="as-search"
                required
                value={newTitle}
                onInput={(e) => setNewTitle((e.target as HTMLInputElement).value)}
                placeholder="e.g. Paint Act 1 Tavern Props"
              />
            </label>
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
              <label class="as-docs-form-field">
                <span>Status</span>
                <select class="as-select" value={newStatus} onChange={(e) => setNewStatus((e.target as HTMLSelectElement).value as TaskStatus)}>
                  {ALL_STATUSES.map((s) => (
                    <option key={s} value={s}>{statusLabel(s)}</option>
                  ))}
                </select>
              </label>
              <label class="as-docs-form-field">
                <span>Priority</span>
                <select class="as-select" value={String(newPriority)} onChange={(e) => setNewPriority(Number((e.target as HTMLSelectElement).value))}>
                  <option value="1">P1 — Critical</option>
                  <option value="2">P2 — High</option>
                  <option value="3">P3 — Normal</option>
                  <option value="4">P4 — Low</option>
                  <option value="5">P5 — Icebox</option>
                </select>
              </label>
            </div>
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
              <label class="as-docs-form-field">
                <span>Assignee (name or crew seat)</span>
                <input
                  type="text"
                  class="as-search"
                  list={crewEnabled ? 'as-crew-seats-datalist' : undefined}
                  value={newAssignee}
                  onInput={(e) => setNewAssignee((e.target as HTMLInputElement).value)}
                  placeholder="patch or game.artist"
                />
              </label>
              <label class="as-docs-form-field">
                <span>Milestone</span>
                <select class="as-select" value={newMilestone} onChange={(e) => setNewMilestone((e.target as HTMLSelectElement).value)}>
                  <option value="">None</option>
                  {milestones.map((m) => (
                    <option key={m.id} value={String(m.id)}>{m.title}</option>
                  ))}
                </select>
              </label>
            </div>
            <label class="as-docs-form-field">
              <span>Tags (comma-separated)</span>
              <input
                type="text"
                class="as-search"
                value={newTags}
                onInput={(e) => setNewTags((e.target as HTMLInputElement).value)}
                placeholder="art, rigging, act-1"
              />
            </label>
            <label class="as-docs-form-field">
              <span>Description (Markdown)</span>
              <textarea
                class="as-task-desc-input"
                rows={4}
                value={newDesc}
                onInput={(e) => setNewDesc((e.target as HTMLTextAreaElement).value)}
                placeholder="Notes, checklist items (`- [ ]`), asset:id or doc:path links…"
              />
            </label>
            <div class="as-toolbar-group" style="justify-content:flex-end;margin-top:12px">
              <button type="button" class="as-btn" onClick={() => setCreateOpen(false)}>Cancel</button>
              <button type="submit" class="as-btn as-btn-primary" disabled={creating || !newTitle.trim()}>
                {creating ? 'Creating…' : 'Create Task'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* New Milestone Modal */}
      {msOpen && (
        <div class="as-modal-backdrop" onClick={() => setMsOpen(false)}>
          <form class="as-modal" onClick={(e) => e.stopPropagation()} onSubmit={handleCreateMilestone}>
            <div class="as-row-head" style="margin-bottom:12px">
              <h3 style="margin:0">New Milestone</h3>
              <button type="button" class="as-icon-btn" onClick={() => setMsOpen(false)}>✕</button>
            </div>
            <label class="as-docs-form-field">
              <span>Title</span>
              <input
                type="text"
                class="as-search"
                required
                value={msTitle}
                onInput={(e) => setMsTitle((e.target as HTMLInputElement).value)}
                placeholder="e.g. Vertical Slice"
              />
            </label>
            <label class="as-docs-form-field">
              <span>Description</span>
              <input
                type="text"
                class="as-search"
                value={msDesc}
                onInput={(e) => setMsDesc((e.target as HTMLInputElement).value)}
                placeholder="Goal summary"
              />
            </label>
            <label class="as-docs-form-field">
              <span>Target Date (optional)</span>
              <input
                type="text"
                class="as-search"
                value={msDue}
                onInput={(e) => setMsDue((e.target as HTMLInputElement).value)}
                placeholder="2027-01-15"
              />
            </label>
            <div class="as-toolbar-group" style="justify-content:flex-end;margin-top:12px">
              <button type="button" class="as-btn" onClick={() => setMsOpen(false)}>Cancel</button>
              <button type="submit" class="as-btn as-btn-primary" disabled={!msTitle.trim()}>
                Create Milestone
              </button>
            </div>
          </form>
        </div>
      )}
      {/* Shared Crew Seat Autocomplete Datalist */}
      {crewEnabled && (crewStatus?.seats?.length ?? 0) > 0 && (
        <datalist id="as-crew-seats-datalist">
          {crewStatus!.seats.map((s) => (
            <option key={s.address} value={s.address}>
              {s.state ? `${s.address} (${s.state})` : s.address}
            </option>
          ))}
        </datalist>
      )}
    </div>
  );
}
