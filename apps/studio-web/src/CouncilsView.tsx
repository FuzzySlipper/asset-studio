import { useCallback, useEffect, useState } from 'preact/hooks';
import type { LinkifierRule } from '@asset-studio/editor-data';
import {
  apiBase,
  apiJson,
  type ConceptIndexEntry,
  type CouncilActionItem,
  type CouncilDetail,
  type CouncilJob,
  type CouncilListResponse,
  type CouncilSummary,
  type DocListResponse,
  type DocSummary,
  type TaskSummary,
} from './api.js';
import { MarkdownView } from './MarkdownView.js';

export interface CouncilsViewProps {
  projectId: string;
  selectedCouncilId: string;
  seedDocPath?: string;
  tasksEnabled?: boolean;
  linkifiers?: LinkifierRule[];
  onSelectCouncil: (id: string) => void;
  onConsumeSeedDoc?: () => void;
  onOpenDoc: (docPath: string) => void;
  onOpenAsset: (assetId: string) => void;
  onOpenTask?: (taskId: number) => void;
  onToast: (msg: string) => void;
}

export function CouncilsView({
  projectId,
  selectedCouncilId,
  seedDocPath,
  tasksEnabled = true,
  linkifiers = [],
  onSelectCouncil,
  onConsumeSeedDoc,
  onOpenDoc,
  onOpenAsset,
  onOpenTask,
  onToast,
}: CouncilsViewProps) {
  const [listData, setListData] = useState<CouncilListResponse | null>(null);
  const [loadingList, setLoadingList] = useState(false);
  const [listErr, setListErr] = useState('');

  const [selectedBook, setSelectedBook] = useState('');
  const [detail, setDetail] = useState<CouncilDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [detailErr, setDetailErr] = useState('');
  const [viewPane, setViewPane] = useState<'transcript' | 'brief'>('transcript');

  // Project docs/concepts for file picker + MarkdownView tooltips
  const [projectDocs, setProjectDocs] = useState<DocSummary[]>([]);
  const [concepts, setConcepts] = useState<ConceptIndexEntry[]>([]);

  // Promoted task mapping: actionItemIndex -> created TaskSummary
  const [promotedTasks, setPromotedTasks] = useState<Record<string, TaskSummary>>({});
  const [promotingKey, setPromotingKey] = useState('');
  const [customTitle, setCustomTitle] = useState('');
  const [customDesc, setCustomDesc] = useState('');

  // Launch council modal
  const [launchOpen, setLaunchOpen] = useState(false);
  const [launchBook, setLaunchBook] = useState('');
  const [launchTopic, setLaunchTopic] = useState('');
  const [launchRounds, setLaunchRounds] = useState(2);
  const [launchFiles, setLaunchFiles] = useState<string[]>([]);
  const [launchPages, setLaunchPages] = useState('');
  const [launchScene, setLaunchScene] = useState('');
  const [launching, setLaunching] = useState(false);

  const fetchList = useCallback(async () => {
    if (!projectId) return;
    setLoadingList(true);
    setListErr('');
    try {
      const res = await apiJson<CouncilListResponse>(`${apiBase(projectId)}/councils`);
      setListData(res);
      if (!selectedCouncilId && res.councils.length > 0) {
        setSelectedBook(res.councils[0].book ?? '');
        onSelectCouncil(res.councils[0].id);
      }
    } catch (e) {
      setListErr(e instanceof Error ? e.message : String(e));
    } finally {
      setLoadingList(false);
    }
  }, [projectId, selectedCouncilId, onSelectCouncil]);

  useEffect(() => {
    void fetchList();
  }, [fetchList]);

  useEffect(() => {
    if (!projectId) return;
    apiJson<DocListResponse>(`${apiBase(projectId)}/docs`)
      .then((res) => {
        setProjectDocs(res.docs ?? []);
        setConcepts(res.concepts ?? []);
      })
      .catch(() => {
        setProjectDocs([]);
        setConcepts([]);
      });
  }, [projectId]);

  // Auto-poll every 5s while any council job is running
  const hasRunningJobs = (listData?.jobs ?? []).some((j) => j.status === 'running');
  useEffect(() => {
    if (!hasRunningJobs) return;
    const t = window.setInterval(() => {
      void fetchList();
    }, 5000);
    return () => window.clearInterval(t);
  }, [hasRunningJobs, fetchList]);

  // If navigated here from DocsView's "⚖ Council" button, pre-seed the launch modal
  useEffect(() => {
    if (!seedDocPath) return;
    setLaunchFiles([seedDocPath]);
    setLaunchTopic(`Review & critique ${seedDocPath}`);
    setLaunchOpen(true);
    onConsumeSeedDoc?.();
  }, [seedDocPath, onConsumeSeedDoc]);

  const fetchDetail = useCallback(
    async (id: string, book: string) => {
      if (!projectId || !id) {
        setDetail(null);
        return;
      }
      setLoadingDetail(true);
      setDetailErr('');
      try {
        const qs = book ? `?book=${encodeURIComponent(book)}` : '';
        const res = await apiJson<CouncilDetail>(`${apiBase(projectId)}/councils/${encodeURIComponent(id)}${qs}`);
        setDetail(res);
      } catch (e) {
        setDetailErr(e instanceof Error ? e.message : String(e));
        setDetail(null);
      } finally {
        setLoadingDetail(false);
      }
    },
    [projectId],
  );

  useEffect(() => {
    if (!selectedCouncilId) {
      setDetail(null);
      return;
    }
    const found = (listData?.councils ?? []).find((c) => c.id === selectedCouncilId);
    const bk = found?.book ?? selectedBook;
    void fetchDetail(selectedCouncilId, bk);
  }, [selectedCouncilId, selectedBook, listData?.councils, fetchDetail]);

  const handleSelectSummary = (c: CouncilSummary) => {
    setSelectedBook(c.book ?? '');
    setViewPane('transcript');
    onSelectCouncil(c.id);
  };

  const toggleLaunchFile = (path: string) => {
    setLaunchFiles((prev) => (prev.includes(path) ? prev.filter((p) => p !== path) : [...prev, path]));
  };

  const handleLaunchCouncil = async (e: Event) => {
    e.preventDefault();
    if (!launchTopic.trim() || launching) return;
    setLaunching(true);
    try {
      const pages = launchPages
        .split(',')
        .map((p) => p.trim())
        .filter(Boolean);
      const res = await apiJson<{ job: CouncilJob }>(`${apiBase(projectId)}/councils/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          book: launchBook || undefined,
          topic: launchTopic.trim(),
          rounds: launchRounds,
          files: launchFiles,
          pages: pages.length > 0 ? pages : undefined,
          scene: launchScene.trim() || undefined,
        }),
      });
      setLaunchOpen(false);
      setLaunchTopic('');
      setLaunchFiles([]);
      setLaunchPages('');
      setLaunchScene('');
      onToast(`Council started (${res.job.id}) — running blind Round 1 → Shepherd`);
      void fetchList();
    } catch (err) {
      onToast(`Council launch failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLaunching(false);
    }
  };

  const handlePromoteTask = async (key: string, title: string, description?: string) => {
    if (!detail || !tasksEnabled || !title.trim()) return;
    setPromotingKey(key);
    try {
      const res = await apiJson<{ task: TaskSummary }>(
        `${apiBase(projectId)}/councils/${encodeURIComponent(detail.id)}/promote-task`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: title.trim(),
            description: description?.trim() || undefined,
            book: detail.book || undefined,
            files: detail.config.files,
            pages: detail.config.pages,
          }),
        },
      );
      setPromotedTasks((prev) => ({ ...prev, [key]: res.task }));
      onToast(`Created task #${res.task.id}: ${res.task.title}`);
    } catch (err) {
      onToast(`Create task failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setPromotingKey('');
    }
  };

  const handlePromoteCustom = async (e: Event) => {
    e.preventDefault();
    if (!customTitle.trim()) return;
    await handlePromoteTask(`custom:${Date.now()}`, customTitle, customDesc);
    setCustomTitle('');
    setCustomDesc('');
  };

  return (
    <div class="as-docs-shell">
      {/* Left sidebar: running jobs + council list */}
      <aside class="as-docs-sidebar">
        <div class="as-docs-sidebar-head">
          <div class="as-row-head" style="margin-bottom:8px">
            <strong>Councils ({listData?.councils.length ?? 0})</strong>
            <div class="as-toolbar-group">
              <button type="button" class="as-btn as-btn-sm" title="Refresh councils" onClick={() => void fetchList()}>
                ↻
              </button>
              <button
                type="button"
                class="as-btn as-btn-sm as-btn-primary"
                disabled={listData !== null && !listData.novelistAvailable}
                title={
                  listData && !listData.novelistAvailable
                    ? 'novelist binary not found on PATH'
                    : 'Launch a blind multi-provider council on project Wiki/Docs'
                }
                onClick={() => setLaunchOpen(true)}
              >
                + Run Council
              </button>
            </div>
          </div>

          <div style="display:flex;flex-wrap:wrap;gap:5px;font-size:11px">
            <span class={`as-pill ${listData?.novelistAvailable ? 'as-pill-ok' : 'as-pill-warn'}`}>
              {listData?.novelistAvailable ? 'novelist CLI ready' : 'novelist CLI missing'}
            </span>
            {listData?.sidecarConfigured && (
              <span class="as-pill as-pill-teal">
                sidecar: {listData.books?.length ?? 0} book(s)
              </span>
            )}
          </div>
        </div>

        <div class="as-docs-list">
          {listErr && <div class="as-error" style="margin:8px">{listErr}</div>}

          {/* Active & recent background jobs */}
          {(listData?.jobs?.length ?? 0) > 0 && (
            <div class="as-docs-group">
              <div class="as-docs-group-hdr">
                <span>Recent Runs</span>
                <span class="as-badge">{listData!.jobs.length}</span>
              </div>
              {listData!.jobs.map((j) => (
                <div key={j.id} class="as-councils-job-card">
                  <div class="as-row-head" style="margin-bottom:3px">
                    <strong style="font-size:12px">{j.topic}</strong>
                    <span
                      class={`as-pill ${
                        j.status === 'running' ? 'as-pill-warn' : j.status === 'completed' ? 'as-pill-ok' : 'as-pill-err'
                      }`}
                    >
                      {j.status === 'running' ? '● running' : j.status}
                    </span>
                  </div>
                  <div class="as-muted as-mono" style="font-size:10.5px">
                    {j.rounds} round(s) · {j.source === 'book' ? `book:${j.book}` : 'project docs'}
                  </div>
                  {j.error && <div class="as-error" style="margin-top:4px;font-size:11px">{j.error}</div>}
                  {j.status === 'completed' && j.councilId && (
                    <button
                      type="button"
                      class="as-btn as-btn-sm"
                      style="margin-top:5px"
                      onClick={() => {
                        setSelectedBook(j.book ?? '');
                        onSelectCouncil(j.councilId!);
                      }}
                    >
                      Open Transcript →
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}

          {loadingList && !listData ? (
            <div class="as-muted" style="padding:14px">Loading councils…</div>
          ) : (listData?.councils.length ?? 0) === 0 ? (
            <div class="as-muted" style="padding:14px">
              No council transcripts yet. Launch one over any Studio Wiki/Doc files or canon pages to get a blind
              multi-provider critique and Shepherd edit plan.
            </div>
          ) : (
            <div class="as-docs-group">
              <div class="as-docs-group-hdr">
                <span>Archive</span>
                <span class="as-badge">{listData!.councils.length}</span>
              </div>
              {listData!.councils.map((c) => (
                <button
                  key={`${c.source ?? 'local'}:${c.book ?? ''}:${c.id}`}
                  type="button"
                  class={`as-docs-item ${selectedCouncilId === c.id ? 'active' : ''}`}
                  onClick={() => handleSelectSummary(c)}
                >
                  <div class="as-docs-item-title">
                    <span>{c.config.topic || c.id}</span>
                  </div>
                  <div class="as-docs-item-meta">
                    <span class="as-mono">{c.id}</span>
                  </div>
                  <div class="as-docs-item-badges">
                    <span class={`as-pill ${c.source === 'book' ? 'as-pill-teal' : 'as-pill-muted'}`}>
                      {c.source === 'book' && c.book ? `book:${c.book}` : 'studio-docs'}
                    </span>
                    {c.config.rounds ? <span class="as-pill as-pill-muted">{c.config.rounds}r</span> : null}
                    {(c.config.files?.length ?? 0) > 0 && (
                      <span class="as-docs-tag-mini">{c.config.files!.length} file(s)</span>
                    )}
                    {(c.config.pages?.length ?? 0) > 0 && (
                      <span class="as-docs-tag-mini">{c.config.pages!.length} page(s)</span>
                    )}
                  </div>
                </button>
              ))}
            </div>
          )}
        </div>
      </aside>

      {/* Main pane: transcript / brief viewer + Shepherd action items rail */}
      <section class="as-docs-main">
        {loadingDetail && !detail ? (
          <div class="as-muted" style="padding:24px">Loading council transcript…</div>
        ) : detailErr ? (
          <div class="as-error" style="margin:18px">{detailErr}</div>
        ) : !detail ? (
          <div class="as-docs-empty">
            <h3>Design &amp; Editorial Councils</h3>
            <p class="as-muted">
              Run blind Round 1 → cross-critique Round 2 → Shepherd synthesis across multiple models on any project
              Wiki pages, art-direction specs, or novel scenes, then turn Shepherd action items into Studio tasks with
              one click.
            </p>
            {listData?.novelistAvailable && (
              <button type="button" class="as-btn as-btn-primary" onClick={() => setLaunchOpen(true)}>
                + Run First Council
              </button>
            )}
          </div>
        ) : (
          <>
            <div class="as-docs-topbar">
              <div class="as-docs-breadcrumb">
                <strong>{detail.config.topic || detail.id}</strong>
                <span class="as-pill as-pill-muted as-mono">{detail.id}</span>
                {detail.book && <span class="as-pill as-pill-teal">book:{detail.book}</span>}
                {detail.config.rounds ? <span class="as-muted">· {detail.config.rounds} rounds</span> : null}
              </div>
              <div class="as-toolbar-group">
                <div class="as-docs-mode-group">
                  <button
                    type="button"
                    class={`as-btn as-btn-sm ${viewPane === 'transcript' ? 'active' : ''}`}
                    onClick={() => setViewPane('transcript')}
                  >
                    Transcript
                  </button>
                  <button
                    type="button"
                    class={`as-btn as-btn-sm ${viewPane === 'brief' ? 'active' : ''}`}
                    onClick={() => setViewPane('brief')}
                  >
                    Brief
                  </button>
                </div>
              </div>
            </div>

            {/* Source files / pages bar */}
            {((detail.config.files?.length ?? 0) > 0 || (detail.config.pages?.length ?? 0) > 0) && (
              <div class="as-docs-fm-bar">
                <div class="as-docs-fm-row">
                  <span class="as-muted" style="font-size:11px">Inputs:</span>
                  {(detail.config.files ?? []).map((f) => (
                    <button key={f} type="button" class="as-md-ref-pill as-md-ref-doc" onClick={() => onOpenDoc(f)}>
                      {f}
                    </button>
                  ))}
                  {(detail.config.pages ?? []).map((p) => (
                    <button key={p} type="button" class="as-md-ref-pill as-md-ref-doc" onClick={() => onOpenDoc(p)}>
                      concept:{p}
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div class="as-docs-workspace">
              <div class="as-docs-content as-docs-mode-preview">
                <div class="as-docs-preview-pane">
                  {viewPane === 'transcript' ? (
                    detail.transcript ? (
                      <MarkdownView
                        markdown={detail.transcript}
                        concepts={concepts}
                        linkifiers={linkifiers}
                        onOpenDoc={onOpenDoc}
                        onOpenAsset={onOpenAsset}
                        onOpenTask={onOpenTask}
                      />
                    ) : (
                      <div class="as-muted">No transcript recorded for this council yet.</div>
                    )
                  ) : detail.brief ? (
                    <MarkdownView
                      markdown={detail.brief}
                      concepts={concepts}
                      linkifiers={linkifiers}
                      onOpenDoc={onOpenDoc}
                      onOpenAsset={onOpenAsset}
                      onOpenTask={onOpenTask}
                    />
                  ) : (
                    <div class="as-muted">No brief saved for this council.</div>
                  )}
                </div>
              </div>

              {/* Right Rail: Shepherd Action Items → Studio Tasks */}
              <aside class="as-docs-outline" style="width:290px">
                <div class="as-docs-outline-section">
                  <div class="as-docs-outline-hdr">
                    Shepherd Action Items ({detail.actionItems?.length ?? 0})
                  </div>
                  {(detail.actionItems?.length ?? 0) === 0 ? (
                    <div class="as-muted" style="font-size:11.5px">
                      No bulleted action items detected under a Shepherd Decision heading. You can still promote a
                      custom task below.
                    </div>
                  ) : (
                    <div class="as-docs-backlinks">
                      {detail.actionItems!.map((item: CouncilActionItem) => {
                        const key = `${detail.id}:${item.index}`;
                        const created = promotedTasks[key];
                        return (
                          <div key={key} class="as-wiki-mention-card">
                            <div style="font-weight:600;font-size:12px;margin-bottom:3px">{item.title}</div>
                            {item.description && (
                              <div class="as-wiki-mention-snippet" style="margin-bottom:6px">
                                {item.description}
                              </div>
                            )}
                            <div class="as-row-head">
                              <span class="as-muted" style="font-size:10.5px">
                                {item.section || 'Shepherd'}
                              </span>
                              {created ? (
                                <button
                                  type="button"
                                  class="as-md-ref-pill as-md-ref-task"
                                  onClick={() => onOpenTask?.(created.id)}
                                >
                                  ✓ Task #{created.id}
                                </button>
                              ) : tasksEnabled ? (
                                <button
                                  type="button"
                                  class="as-btn as-btn-sm as-btn-primary"
                                  disabled={promotingKey === key}
                                  onClick={() => void handlePromoteTask(key, item.title, item.description)}
                                >
                                  {promotingKey === key ? '…' : '+ Create Task'}
                                </button>
                              ) : null}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

                {tasksEnabled && (
                  <div class="as-docs-outline-section">
                    <div class="as-docs-outline-hdr">Promote Custom Task</div>
                    <form onSubmit={handlePromoteCustom} style="display:flex;flex-direction:column;gap:6px">
                      <input
                        type="text"
                        class="as-search"
                        placeholder="Task title from council…"
                        value={customTitle}
                        onInput={(e) => setCustomTitle((e.target as HTMLInputElement).value)}
                      />
                      <textarea
                        class="as-search"
                        rows={2}
                        style="resize:vertical;font-family:inherit"
                        placeholder="Optional context / notes"
                        value={customDesc}
                        onInput={(e) => setCustomDesc((e.target as HTMLTextAreaElement).value)}
                      />
                      <button
                        type="submit"
                        class="as-btn as-btn-sm as-btn-primary"
                        disabled={!customTitle.trim() || promotingKey !== ''}
                      >
                        + Create Linked Task
                      </button>
                    </form>
                  </div>
                )}
              </aside>
            </div>
          </>
        )}
      </section>

      {/* Launch Council Modal */}
      {launchOpen && (
        <div class="as-modal-backdrop" onClick={() => setLaunchOpen(false)}>
          <form class="as-modal as-docs-modal" onClick={(e) => e.stopPropagation()} onSubmit={handleLaunchCouncil}>
            <div class="as-row-head" style="margin-bottom:12px">
              <h3 style="margin:0">Run Multi-Provider Design Council</h3>
              <button type="button" class="as-icon-btn" onClick={() => setLaunchOpen(false)}>
                ✕
              </button>
            </div>

            <label class="as-docs-form-field">
              <span>Topic / Question for the Council</span>
              <input
                type="text"
                class="as-search"
                required
                value={launchTopic}
                onInput={(e) => setLaunchTopic((e.target as HTMLInputElement).value)}
                placeholder="e.g. Critique Smoke Ranger silhouette and VDTM lighting tradeoffs"
              />
            </label>

            <div style="display:grid;grid-template-columns:1fr 110px;gap:8px">
              <label class="as-docs-form-field">
                <span>Scope / Book</span>
                <select
                  class="as-select"
                  value={launchBook}
                  onChange={(e) => setLaunchBook((e.target as HTMLSelectElement).value)}
                >
                  <option value="">Project-local Studio Docs / Wiki</option>
                  {(listData?.books ?? []).map((b) => (
                    <option key={b.name} value={b.name}>
                      Novelist book: {b.title || b.name}
                    </option>
                  ))}
                </select>
              </label>

              <label class="as-docs-form-field">
                <span>Rounds (1–3)</span>
                <select
                  class="as-select"
                  value={String(launchRounds)}
                  onChange={(e) => setLaunchRounds(Number((e.target as HTMLSelectElement).value))}
                >
                  <option value="1">1 (Blind only)</option>
                  <option value="2">2 (Blind + Cross)</option>
                  <option value="3">3 (Deep)</option>
                </select>
              </label>
            </div>

            {launchBook && (
              <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
                <label class="as-docs-form-field">
                  <span>Canon Pages (comma-separated IDs)</span>
                  <input
                    type="text"
                    class="as-search"
                    value={launchPages}
                    onInput={(e) => setLaunchPages((e.target as HTMLInputElement).value)}
                    placeholder="mara, bond-store"
                  />
                </label>
                <label class="as-docs-form-field">
                  <span>Scene ID (optional)</span>
                  <input
                    type="text"
                    class="as-search"
                    value={launchScene}
                    onInput={(e) => setLaunchScene((e.target as HTMLInputElement).value)}
                    placeholder="s01"
                  />
                </label>
              </div>
            )}

            <div class="as-docs-form-field">
              <span>Include Project Wiki / Doc Files ({launchFiles.length} selected)</span>
              <div class="as-councils-file-picker">
                {projectDocs.length === 0 ? (
                  <div class="as-muted" style="font-size:12px">No project docs discovered.</div>
                ) : (
                  projectDocs.map((d) => (
                    <label key={d.path} class="as-councils-file-row">
                      <input
                        type="checkbox"
                        checked={launchFiles.includes(d.path)}
                        onChange={() => toggleLaunchFile(d.path)}
                      />
                      <span style="font-weight:500">{d.title}</span>
                      <span class="as-mono as-muted" style="font-size:11px;margin-left:auto">
                        {d.path}
                      </span>
                    </label>
                  ))
                )}
              </div>
            </div>

            <div class="as-toolbar-group" style="justify-content:flex-end;margin-top:12px">
              <button type="button" class="as-btn" onClick={() => setLaunchOpen(false)}>
                Cancel
              </button>
              <button type="submit" class="as-btn as-btn-primary" disabled={launching || !launchTopic.trim()}>
                {launching ? 'Starting…' : 'Launch Council'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
