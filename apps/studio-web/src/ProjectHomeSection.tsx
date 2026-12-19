import { useCallback, useEffect, useState } from 'preact/hooks';
import type { LinkifierRule } from '@asset-studio/editor-data';
import {
  apiBase,
  apiJson,
  type CrewBoardLinkInfo,
  type ProjectHandoff,
  type ProjectPMOverview,
  type TaskSummary,
} from './api.js';
import { MarkdownView } from './MarkdownView.js';

export interface ProjectHomeSectionProps {
  projectId: string;
  linkifiers?: LinkifierRule[];
  crewBoard?: CrewBoardLinkInfo | null;
  onOpenCrewBoard?: (embedPath?: string) => void;
  onOpenTasks: (taskId?: number) => void;
  onOpenDocs: (docPath?: string) => void;
  onOpenAsset: (assetId: string) => void;
  onToast: (msg: string) => void;
}

const HANDOFF_TEMPLATE = `## Current Focus
- 

## Open Questions
- 

## Next Session
- `;

function toggleCheckboxLine(md: string, lineIndex: number, checked: boolean): string {
  const lines = md.replace(/\r\n/g, '\n').split('\n');
  if (lineIndex < 0 || lineIndex >= lines.length) return md;
  lines[lineIndex] = lines[lineIndex].replace(/^(\s*[-*+]\s+)\[[ xX]\]/, `$1[${checked ? 'x' : ' '}]`);
  return lines.join('\n');
}

function taskStatusBadge(status: string): string {
  switch (status) {
    case 'blocked': return 'as-pill-bad';
    case 'in_progress': return 'as-pill-gold';
    case 'review': return 'as-pill-violet';
    case 'planned': return 'as-pill-teal';
    default: return 'as-pill-muted';
  }
}

export function ProjectHomeSection({
  projectId,
  linkifiers = [],
  crewBoard,
  onOpenCrewBoard,
  onOpenTasks,
  onOpenDocs,
  onOpenAsset,
  onToast,
}: ProjectHomeSectionProps) {
  const [overview, setOverview] = useState<ProjectPMOverview | null>(null);
  const [editingHandoff, setEditingHandoff] = useState(false);
  const [handoffDraft, setHandoffDraft] = useState('');
  const [savingHandoff, setSavingHandoff] = useState(false);

  const load = useCallback(async () => {
    if (!projectId) return;
    try {
      const res = await apiJson<ProjectPMOverview>(`${apiBase(projectId)}/pm-overview`);
      setOverview(res);
      setHandoffDraft(res.handoff?.content ?? '');
    } catch {
      setOverview(null);
    }
  }, [projectId]);

  useEffect(() => {
    setEditingHandoff(false);
    void load();
  }, [load]);

  const saveHandoff = useCallback(
    async (content: string) => {
      if (!projectId || savingHandoff) return;
      setSavingHandoff(true);
      try {
        const saved = await apiJson<ProjectHandoff>(`${apiBase(projectId)}/handoff`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ content, updatedBy: 'studio-web' }),
        });
        setOverview((prev) => (prev ? { ...prev, handoff: saved } : prev));
        setHandoffDraft(saved.content);
        setEditingHandoff(false);
        onToast('Saved project handoff');
      } catch (e) {
        onToast(`Save handoff failed: ${e instanceof Error ? e.message : String(e)}`);
      } finally {
        setSavingHandoff(false);
      }
    },
    [projectId, savingHandoff, onToast],
  );

  useEffect(() => {
    if (!editingHandoff) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void saveHandoff(handoffDraft);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [editingHandoff, handoffDraft, saveHandoff]);

  const startTask = async (task: TaskSummary) => {
    try {
      await apiJson(`${apiBase(projectId)}/tasks/${task.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'in_progress' }),
      });
      onToast(`Started #${task.id}: ${task.title}`);
      void load();
    } catch (e) {
      onToast(`Update failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  if (!overview) return null;

  const activeFocusTasks = [...overview.blocked, ...overview.inProgress, ...overview.inReview];
  const hasMeta = Boolean(
    overview.meta?.description ||
      overview.meta?.status ||
      (overview.meta?.tags?.length ?? 0) > 0 ||
      overview.meta?.repoUrl ||
      overview.meta?.externalDenUrl,
  );

  return (
    <div class="as-home-stack">
      {/* Project Charter Metadata */}
      {hasMeta && (
        <div class="as-style-card">
          <div class="as-row-head">
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
              {overview.meta?.status && (
                <span class={`as-pill ${overview.meta.status === 'active' ? 'as-pill-ok' : 'as-pill-muted'}`}>
                  {overview.meta.status}
                </span>
              )}
              {overview.meta?.description && <span>{overview.meta.description}</span>}
              {(overview.meta?.tags ?? []).map((tg) => (
                <span key={tg} class="as-docs-tag-mini">#{tg}</span>
              ))}
            </div>
            <div class="as-toolbar-group">
              {overview.meta?.repoUrl && (
                <a class="as-btn as-btn-sm" href={overview.meta.repoUrl} target="_blank" rel="noreferrer" style="text-decoration:none">
                  Repo ↗
                </a>
              )}
              {overview.meta?.externalDenUrl && (
                <a class="as-btn as-btn-sm" href={overview.meta.externalDenUrl} target="_blank" rel="noreferrer" style="text-decoration:none">
                  Den ↗
                </a>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Linked Crew Board / Thread */}
      {crewBoard && (crewBoard.board || crewBoard.thread || crewBoard.feedbackThread) && (
        <div class="as-style-card">
          <div class="as-row-head" style="gap:10px;flex-wrap:wrap">
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
              <strong>💬 Crew Board</strong>
              {crewBoard.board && <span class="as-pill as-pill-gold">{crewBoard.board}</span>}
              {crewBoard.thread && <span class="as-pill as-pill-muted as-mono">{crewBoard.thread}</span>}
              {crewBoard.feedbackThread && crewBoard.feedbackThread !== crewBoard.thread && (
                <span class="as-pill as-pill-teal as-mono">feedback: {crewBoard.feedbackThread}</span>
              )}
            </div>
            <div class="as-btn-row">
              {crewBoard.boardEmbedPath && onOpenCrewBoard && (
                <button
                  type="button"
                  class="as-btn as-btn-sm as-btn-primary"
                  onClick={() => onOpenCrewBoard(crewBoard.boardEmbedPath)}
                >
                  💬 Open Board
                </button>
              )}
              {crewBoard.threadEmbedPath && onOpenCrewBoard && (
                <button
                  type="button"
                  class={`as-btn as-btn-sm ${!crewBoard.boardEmbedPath ? 'as-btn-primary' : ''}`}
                  onClick={() => onOpenCrewBoard(crewBoard.threadEmbedPath)}
                >
                  🧵 Open Thread
                </button>
              )}
              {crewBoard.feedbackEmbedPath &&
                crewBoard.feedbackThread &&
                crewBoard.feedbackThread !== crewBoard.thread &&
                onOpenCrewBoard && (
                  <button
                    type="button"
                    class="as-btn as-btn-sm"
                    onClick={() => onOpenCrewBoard(crewBoard.feedbackEmbedPath)}
                  >
                    📝 Feedback Thread
                  </button>
                )}
              {crewBoard.externalUrl && (
                <a
                  class="as-btn as-btn-sm"
                  href={crewBoard.externalUrl}
                  target="_blank"
                  rel="noreferrer"
                  style="text-decoration:none"
                >
                  Open ↗
                </a>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Project Handoff / Focus Scratchpad */}
      <div class="as-style-card">
        <div class="as-row-head" style="margin-bottom:8px">
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
            <strong>📌 Current Focus &amp; Handoff</strong>
            {overview.handoff.updatedAt && (
              <span class="as-muted as-mono" style="font-size:11px">
                updated {new Date(overview.handoff.updatedAt).toLocaleString()}
                {overview.handoff.updatedBy ? ` · ${overview.handoff.updatedBy}` : ''}
              </span>
            )}
          </div>
          <div class="as-toolbar-group">
            {overview.handoffWritable && !editingHandoff && (
              <button
                type="button"
                class="as-btn as-btn-sm"
                onClick={() => {
                  setHandoffDraft(overview.handoff.content || HANDOFF_TEMPLATE);
                  setEditingHandoff(true);
                }}
              >
                {overview.handoff.content ? 'Edit Handoff' : '+ Write Handoff'}
              </button>
            )}
            {editingHandoff && (
              <>
                <button
                  type="button"
                  class="as-btn as-btn-sm"
                  onClick={() => {
                    setHandoffDraft(overview.handoff.content ?? '');
                    setEditingHandoff(false);
                  }}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  class="as-btn as-btn-sm as-btn-primary"
                  disabled={savingHandoff}
                  onClick={() => void saveHandoff(handoffDraft)}
                >
                  {savingHandoff ? 'Saving…' : 'Save (⌘S)'}
                </button>
              </>
            )}
          </div>
        </div>

        {editingHandoff ? (
          <textarea
            class="as-task-desc-input"
            rows={7}
            value={handoffDraft}
            onInput={(e) => setHandoffDraft((e.target as HTMLTextAreaElement).value)}
            placeholder="Markdown notes: current focus, open questions, #task refs, doc:path links, next session steps…"
          />
        ) : overview.handoff.content?.trim() ? (
          <div class="as-home-handoff-body">
            <MarkdownView
              markdown={overview.handoff.content}
              linkifiers={linkifiers}
              onOpenAsset={onOpenAsset}
              onOpenDoc={(p) => onOpenDocs(p)}
              onOpenTask={overview.tasksEnabled ? (tid) => onOpenTasks(tid) : undefined}
              onToggleCheckbox={
                overview.handoffWritable
                  ? (lineIdx, checked) => {
                      const next = toggleCheckboxLine(overview.handoff.content, lineIdx, checked);
                      void saveHandoff(next);
                    }
                  : undefined
              }
            />
          </div>
        ) : (
          <div class="as-muted" style="font-size:12.5px">
            No handoff note yet. Pin your current focus, open questions, and next-session steps here (or via{' '}
            <code>studio handoff set</code>).
          </div>
        )}
      </div>

      {/* Active Work Snapshot (when tasks opted in) */}
      {overview.tasksEnabled && (
        <div class="as-style-card">
          <div class="as-row-head" style="margin-bottom:10px">
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
              <strong>☑ Active Work</strong>
              <span class="as-pill as-pill-teal">{overview.taskCounts.available} available</span>
              <span class="as-pill as-pill-gold">{overview.taskCounts.inProgress} in progress</span>
              {overview.taskCounts.review > 0 && <span class="as-pill as-pill-violet">{overview.taskCounts.review} review</span>}
              {overview.taskCounts.blocked > 0 && <span class="as-pill as-pill-bad">{overview.taskCounts.blocked} blocked</span>}
            </div>
            <button type="button" class="as-btn as-btn-sm as-btn-primary" onClick={() => onOpenTasks()}>
              Open Tasks Board →
            </button>
          </div>

          <div class="as-home-work-grid">
            <div class="as-home-work-col">
              <div class="as-docs-outline-hdr">In Focus ({activeFocusTasks.length})</div>
              {activeFocusTasks.length === 0 ? (
                <div class="as-muted" style="font-size:12px">Nothing currently in progress, review, or blocked.</div>
              ) : (
                activeFocusTasks.slice(0, 6).map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    class="as-task-mini-row"
                    onClick={() => onOpenTasks(t.id)}
                  >
                    <span class="as-mono as-muted">#{t.id}</span>
                    <span class={`as-pill ${taskStatusBadge(t.status)}`}>{t.status.replace('_', ' ')}</span>
                    <span style="flex:1;text-align:left;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">
                      {t.title}
                    </span>
                    {t.assignee && <span class="as-task-assignee">{t.assignee}</span>}
                  </button>
                ))
              )}
            </div>

            <div class="as-home-work-col">
              <div class="as-docs-outline-hdr">Next Available ({overview.nextAvailable.length})</div>
              {overview.nextAvailable.length === 0 ? (
                <div class="as-muted" style="font-size:12px">No unblocked planned tasks in the queue.</div>
              ) : (
                overview.nextAvailable.slice(0, 5).map((t) => (
                  <div key={t.id} class="as-task-dep-row">
                    <button
                      type="button"
                      class="as-task-mini-row"
                      style="flex:1;min-width:0"
                      onClick={() => onOpenTasks(t.id)}
                    >
                      <span class="as-mono as-muted">#{t.id}</span>
                      <span class={`as-task-prio ${t.priority <= 1 ? 'p1' : t.priority === 2 ? 'p2' : 'p3'}`}>
                        P{t.priority}
                      </span>
                      <span style="flex:1;text-align:left;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">
                        {t.title}
                      </span>
                    </button>
                    {overview.handoffWritable && (
                      <button
                        type="button"
                        class="as-btn as-btn-sm"
                        title="Move to In Progress"
                        onClick={() => void startTask(t)}
                      >
                        Start
                      </button>
                    )}
                  </div>
                ))
              )}
            </div>
          </div>

          {overview.milestones.length > 0 && (
            <div style="margin-top:12px">
              <div class="as-docs-outline-hdr">Milestones</div>
              <div class="as-docs-pinned-grid">
                {overview.milestones.map((m) => {
                  const pct = m.totalTasks > 0 ? Math.round((m.doneTasks / m.totalTasks) * 100) : 0;
                  return (
                    <button
                      key={m.id}
                      type="button"
                      class="as-docs-pinned-card"
                      onClick={() => onOpenTasks()}
                    >
                      <div class="as-docs-pinned-title">
                        <span>{m.title}</span>
                        <span class="as-mono as-muted" style="font-size:11px">
                          {m.doneTasks}/{m.totalTasks} ({pct}%)
                        </span>
                      </div>
                      <div class="as-ms-bar">
                        <div class="as-ms-bar-fill" style={`width:${pct}%`} />
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Pinned & Recent Docs */}
      {overview.docsEnabled && overview.docsTotal > 0 && (
        <div class="as-style-card">
          <div class="as-row-head" style="margin-bottom:8px">
            <strong>📄 Project Docs ({overview.docsTotal})</strong>
            <button type="button" class="as-btn as-btn-sm" onClick={() => onOpenDocs()}>
              Browse All Docs →
            </button>
          </div>
          {overview.pinnedDocs.length > 0 && (
            <div class="as-docs-pinned-grid" style="margin-bottom:10px">
              {overview.pinnedDocs.map((d) => (
                <button
                  key={d.path}
                  type="button"
                  class="as-docs-pinned-card"
                  onClick={() => onOpenDocs(d.path)}
                >
                  <div class="as-docs-pinned-title">
                    <span>★ {d.title}</span>
                    <span class="as-pill as-pill-muted">{d.type}</span>
                  </div>
                  {d.summary && <div class="as-muted as-docs-pinned-sum">{d.summary}</div>}
                  <div class="as-mono as-muted" style="font-size:11px">{d.path}</div>
                </button>
              ))}
            </div>
          )}
          {overview.recentDocs.length > 0 && (
            <div>
              <div class="as-docs-outline-hdr">Recently Updated</div>
              <div class="as-home-recent-docs">
                {overview.recentDocs.slice(0, 5).map((d) => (
                  <button
                    key={d.path}
                    type="button"
                    class="as-task-mini-row"
                    onClick={() => onOpenDocs(d.path)}
                  >
                    <span class="as-pill as-pill-muted">{d.type}</span>
                    <strong style="white-space:nowrap">{d.title}</strong>
                    <span class="as-mono as-muted" style="flex:1;text-align:left;overflow:hidden;text-overflow:ellipsis">
                      {d.path}
                    </span>
                    <span class="as-mono as-muted" style="font-size:11px">
                      {new Date(d.updatedAt).toLocaleDateString()}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
