import { useCallback, useEffect, useMemo, useState } from 'preact/hooks';
import { apiJson, type HubOverviewResponse } from './api.js';
import type { NavTab } from './history.js';

export interface HubOverviewViewProps {
  activeProjectId: string;
  onJumpProject: (projectId: string, tab: NavTab, extra?: { taskId?: number; docPath?: string }) => void;
  onOpenSettings: () => void;
}

type HubTaskFilter = 'all' | 'blocked' | 'in_progress' | 'review' | 'planned';

function statusPillClass(s: string): string {
  switch (s) {
    case 'blocked': return 'as-pill-bad';
    case 'in_progress': return 'as-pill-gold';
    case 'review': return 'as-pill-violet';
    case 'planned': return 'as-pill-teal';
    default: return 'as-pill-muted';
  }
}

export function HubOverviewView({ activeProjectId, onJumpProject, onOpenSettings }: HubOverviewViewProps) {
  const [data, setData] = useState<HubOverviewResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [projQuery, setProjQuery] = useState('');
  const [onlyTasksEnabled, setOnlyTasksEnabled] = useState(false);
  const [taskFilter, setTaskFilter] = useState<HubTaskFilter>('all');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await apiJson<HubOverviewResponse>('/api/v1/hub/overview');
      setData(res);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const filteredProjects = useMemo(() => {
    const q = projQuery.trim().toLowerCase();
    return (data?.projects ?? []).filter((p) => {
      if (onlyTasksEnabled && !p.tasksEnabled) return false;
      if (!q) return true;
      const hay = `${p.id} ${p.title} ${p.meta?.description ?? ''} ${(p.meta?.tags ?? []).join(' ')} ${p.handoffSnippet ?? ''}`.toLowerCase();
      return hay.includes(q);
    });
  }, [data, projQuery, onlyTasksEnabled]);

  const filteredTasks = useMemo(() => {
    const list = data?.activeTasks ?? [];
    if (taskFilter === 'all') return list;
    return list.filter((it) => it.task.status === taskFilter);
  }, [data, taskFilter]);

  return (
    <section class="as-page">
      <div class="as-row-head">
        <div>
          <h2 style="margin:0">🌐 Hub Projects &amp; Active Work</h2>
          <div class="as-muted">Cross-project rollup of Studio-managed docs, handoffs, milestones, and active tasks.</div>
        </div>
        <div class="as-btn-row">
          <button type="button" class="as-btn as-btn-sm" onClick={onOpenSettings}>
            ⚙ Settings
          </button>
          <button type="button" class="as-btn as-btn-sm" disabled={loading} onClick={() => void load()}>
            {loading ? 'Refreshing…' : '↻ Refresh Hub'}
          </button>
        </div>
      </div>

      {error && <div class="as-error">{error}</div>}

      {data && (
        <>
          <div class="as-stats-grid">
            <div class="as-stat-card">
              <div class="as-stat-val">{data.totals.projects}</div>
              <div class="as-stat-lbl">Hub Projects</div>
            </div>
            <div class="as-stat-card">
              <div class="as-stat-val" style="color:var(--gold)">{data.totals.inProgress}</div>
              <div class="as-stat-lbl">In Progress</div>
            </div>
            <div class="as-stat-card">
              <div class="as-stat-val" style="color:var(--violet)">{data.totals.review}</div>
              <div class="as-stat-lbl">In Review</div>
            </div>
            <div class="as-stat-card">
              <div class="as-stat-val" style="color:var(--red)">{data.totals.blocked}</div>
              <div class="as-stat-lbl">Blocked</div>
            </div>
            <div class="as-stat-card">
              <div class="as-stat-val" style="color:var(--teal)">{data.totals.available}</div>
              <div class="as-stat-lbl">Available Next</div>
            </div>
            <div class="as-stat-card">
              <div class="as-stat-val">{data.totals.totalDocs}</div>
              <div class="as-stat-lbl">Markdown Docs</div>
            </div>
          </div>

          {/* Cross-Project Active Work */}
          {data.activeTasks.length > 0 && (
            <div class="as-style-card">
              <div class="as-row-head" style="margin-bottom:10px;flex-wrap:wrap;gap:8px">
                <strong>⚡ Active &amp; Next Work Across Projects ({filteredTasks.length})</strong>
                <div class="as-toolbar-group">
                  {(
                    [
                      ['all', 'All'],
                      ['blocked', 'Blocked'],
                      ['in_progress', 'In Progress'],
                      ['review', 'Review'],
                      ['planned', 'Available Next'],
                    ] as const
                  ).map(([val, lbl]) => (
                    <button
                      key={val}
                      type="button"
                      class={`as-btn as-btn-sm ${taskFilter === val ? 'active' : ''}`}
                      onClick={() => setTaskFilter(val)}
                    >
                      {lbl}
                    </button>
                  ))}
                </div>
              </div>
              <div class="as-hub-task-list">
                {filteredTasks.slice(0, 30).map((it) => (
                  <button
                    key={`${it.projectId}:${it.task.id}`}
                    type="button"
                    class="as-task-mini-row"
                    onClick={() => onJumpProject(it.projectId, 'tasks', { taskId: it.task.id })}
                  >
                    <span class="as-pill as-pill-gold">{it.projectTitle || it.projectId}</span>
                    <span class="as-mono as-muted">#{it.task.id}</span>
                    <span class={`as-task-prio ${it.task.priority <= 1 ? 'p1' : it.task.priority === 2 ? 'p2' : 'p3'}`}>
                      P{it.task.priority}
                    </span>
                    <span class={`as-pill ${statusPillClass(it.task.status)}`}>
                      {it.task.status.replace('_', ' ')}
                    </span>
                    <strong style="flex:1;text-align:left;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">
                      {it.task.title}
                    </strong>
                    {it.task.assignee && (
                      <span class={`as-task-assignee ${it.task.assigneeKind ? 'crew' : ''}`}>
                        {it.task.assigneeKind ? '🛰 ' : '@'}
                        {it.task.assignee}
                      </span>
                    )}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Projects Grid */}
          <div>
            <div class="as-row-head" style="margin-bottom:10px;flex-wrap:wrap;gap:8px">
              <h3 style="margin:0">Projects ({filteredProjects.length})</h3>
              <div class="as-toolbar-group">
                <input
                  type="search"
                  class="as-search"
                  placeholder="Filter projects…"
                  value={projQuery}
                  onInput={(e) => setProjQuery((e.target as HTMLInputElement).value)}
                />
                <label style="display:inline-flex;align-items:center;gap:5px;font-size:12px;color:var(--text-dim);cursor:pointer">
                  <input
                    type="checkbox"
                    checked={onlyTasksEnabled}
                    onChange={(e) => setOnlyTasksEnabled((e.target as HTMLInputElement).checked)}
                  />
                  Tasks enabled only
                </label>
              </div>
            </div>

            <div class="as-hub-project-grid">
              {filteredProjects.map((p) => {
                const topMs = p.milestones.find((m) => m.status === 'open') ?? p.milestones[0];
                const msPct = topMs && topMs.totalTasks > 0 ? Math.round((topMs.doneTasks / topMs.totalTasks) * 100) : 0;
                return (
                  <div key={p.id} class={`as-hub-project-card ${p.id === activeProjectId ? 'current' : ''}`}>
                    <div class="as-row-head">
                      <div style="min-width:0">
                        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                          <strong>{p.title || p.id}</strong>
                          {p.meta?.status && (
                            <span class={`as-pill ${p.meta.status === 'active' ? 'as-pill-ok' : 'as-pill-muted'}`}>
                              {p.meta.status}
                            </span>
                          )}
                        </div>
                        <div class="as-mono as-muted" style="font-size:11px;overflow:hidden;text-overflow:ellipsis">
                          {p.id}
                        </div>
                      </div>
                    </div>

                    {p.meta?.description && <div class="as-muted" style="font-size:12px">{p.meta.description}</div>}

                    {p.handoffSnippet && (
                      <div class="as-hub-handoff-snippet">
                        <span class="as-muted" style="font-size:10.5px">📌 Focus: </span>
                        {p.handoffSnippet}
                      </div>
                    )}

                    <div style="display:flex;flex-wrap:wrap;gap:5px;align-items:center">
                      {p.tasksEnabled ? (
                        <>
                          <span class="as-pill as-pill-teal">{p.taskCounts.available} avail</span>
                          <span class="as-pill as-pill-gold">{p.taskCounts.inProgress} active</span>
                          {p.taskCounts.review > 0 && <span class="as-pill as-pill-violet">{p.taskCounts.review} rev</span>}
                          {p.taskCounts.blocked > 0 && <span class="as-pill as-pill-bad">{p.taskCounts.blocked} blocked</span>}
                        </>
                      ) : (
                        <span class="as-pill as-pill-muted">tasks off</span>
                      )}
                      {p.docsEnabled && <span class="as-pill as-pill-muted">📄 {p.docsTotal} docs</span>}
                    </div>

                    {topMs && (
                      <div>
                        <div class="as-ms-chip-top" style="margin-bottom:4px">
                          <span style="font-size:11.5px">{topMs.title}</span>
                          <span class="as-mono as-muted" style="font-size:11px">
                            {topMs.doneTasks}/{topMs.totalTasks}
                          </span>
                        </div>
                        <div class="as-ms-bar">
                          <div class="as-ms-bar-fill" style={`width:${msPct}%`} />
                        </div>
                      </div>
                    )}

                    <div class="as-toolbar-group" style="margin-top:auto;padding-top:6px">
                      <button type="button" class="as-btn as-btn-sm as-btn-primary" onClick={() => onJumpProject(p.id, 'overview')}>
                        Overview
                      </button>
                      {p.tasksEnabled && (
                        <button type="button" class="as-btn as-btn-sm" onClick={() => onJumpProject(p.id, 'tasks')}>
                          Tasks
                        </button>
                      )}
                      {p.docsEnabled && (
                        <button type="button" class="as-btn as-btn-sm" onClick={() => onJumpProject(p.id, 'docs')}>
                          Docs
                        </button>
                      )}
                      <button type="button" class="as-btn as-btn-sm" onClick={() => onJumpProject(p.id, 'catalog')}>
                        Assets
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </>
      )}
    </section>
  );
}
