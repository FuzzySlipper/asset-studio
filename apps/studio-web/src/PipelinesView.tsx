import { useEffect, useRef, useState } from 'preact/hooks';
import {
  apiBase,
  apiJson,
  type JobRecord,
  type PipelineAssetSummary,
  type PipelineManifest,
  type PipelineStageDef,
  type SplatToolSpec,
} from './api.js';

export function PipelinesView({
  projectId,
  onToast,
}: {
  projectId: string;
  onToast: (msg: string) => void;
}) {
  const [assets, setAssets] = useState<PipelineAssetSummary[]>([]);
  const [selectedDir, setSelectedDir] = useState<string>('');
  const [manifest, setManifest] = useState<PipelineManifest | null>(null);
  const [stages, setStages] = useState<PipelineStageDef[]>([]);
  const [splatTools, setSplatTools] = useState<SplatToolSpec[]>([]);
  const [splatFilter, setSplatFilter] = useState<'all' | 'normal' | 'optional' | 'check' | 'fix'>('all');

  const [jobs, setJobs] = useState<JobRecord[]>([]);
  const [activeJobId, setActiveJobId] = useState<string>('');
  const [jobLogs, setJobLogs] = useState<string[]>([]);
  const [jobProgress, setJobProgress] = useState<number>(0);
  const [jobStatus, setJobStatus] = useState<string>('');
  const esRef = useRef<EventSource | null>(null);

  const loadWorkspace = async () => {
    if (!projectId) return;
    const [ws, tools, jobRes] = await Promise.all([
      apiJson<{ assets: PipelineAssetSummary[] }>(`${apiBase(projectId)}/pipeline/workspace`),
      apiJson<{ tools: SplatToolSpec[] }>(`${apiBase(projectId)}/splat/catalog`),
      apiJson<{ jobs: JobRecord[] }>(`${apiBase(projectId)}/jobs`),
    ]);
    setAssets(ws.assets ?? []);
    setSplatTools(tools.tools ?? []);
    setJobs(jobRes.jobs ?? []);
    if (!selectedDir && ws.assets?.length) {
      setSelectedDir(ws.assets[0].dir);
    }
  };

  useEffect(() => {
    setSelectedDir('');
    void loadWorkspace();
  }, [projectId]);

  useEffect(() => {
    if (!projectId || !selectedDir) {
      setManifest(null);
      return;
    }
    void apiJson<{ manifest: PipelineManifest; stages: PipelineStageDef[] }>(
      `${apiBase(projectId)}/pipeline/manifest?dir=${encodeURIComponent(selectedDir)}`,
    )
      .then((res) => {
        setManifest(res.manifest);
        setStages(res.stages ?? []);
      })
      .catch(() => setManifest(null));
  }, [projectId, selectedDir]);

  useEffect(() => {
    esRef.current?.close();
    esRef.current = null;
    if (!projectId || !activeJobId) return;
    setJobLogs([]);
    setJobProgress(0);
    setJobStatus('connecting');

    const es = new EventSource(`${apiBase(projectId)}/jobs/${encodeURIComponent(activeJobId)}/events`);
    esRef.current = es;

    es.addEventListener('status', (e) => {
      const ev = JSON.parse((e as MessageEvent).data) as { status?: string };
      if (ev.status) setJobStatus(ev.status);
    });
    es.addEventListener('log', (e) => {
      const ev = JSON.parse((e as MessageEvent).data) as { line?: string };
      if (ev.line) setJobLogs((prev) => [...prev.slice(-400), ev.line!]);
    });
    es.addEventListener('progress', (e) => {
      const ev = JSON.parse((e as MessageEvent).data) as { progress?: number; line?: string };
      if (typeof ev.progress === 'number') setJobProgress(ev.progress);
      if (ev.line) setJobLogs((prev) => [...prev.slice(-400), ev.line!]);
    });
    es.addEventListener('done', (e) => {
      const ev = JSON.parse((e as MessageEvent).data) as { status?: string; error?: string };
      setJobStatus(ev.status ?? 'done');
      if (ev.status === 'done') setJobProgress(1);
      if (ev.error) setJobLogs((prev) => [...prev, `ERROR: ${ev.error}`]);
      es.close();
      void loadWorkspace();
    });
    es.onerror = () => {
      es.close();
    };
    return () => {
      es.close();
    };
  }, [projectId, activeJobId]);

  const runStage = async (stageId: string) => {
    if (!selectedDir) return;
    try {
      const rec = await apiJson<JobRecord>(`${apiBase(projectId)}/pipeline/run`, {
        method: 'POST',
        body: JSON.stringify({ dir: selectedDir, stageId }),
      });
      setJobs((prev) => [rec, ...prev]);
      setActiveJobId(rec.id);
      onToast(`Started stage ${stageId}`);
    } catch (e) {
      onToast(`Error: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const cancelJob = async (jobId: string) => {
    await apiJson(`${apiBase(projectId)}/jobs/${encodeURIComponent(jobId)}/cancel`, { method: 'POST' });
    onToast(`Cancel requested for ${jobId}`);
  };

  const visibleTools = splatTools.filter((t) => splatFilter === 'all' || t.kind === splatFilter);

  return (
    <section class="as-page">
      <div class="as-row-head">
        <h2>Pipelines, Lineage DAG &amp; Live SSE Jobs</h2>
        <button type="button" class="as-btn" onClick={() => void loadWorkspace()}>
          ↻ Rescan Workspace
        </button>
      </div>

      <div class="as-gallery compact">
        {assets.length === 0 ? (
          <div class="as-muted">No pipeline workspaces detected in this project yet.</div>
        ) : (
          assets.map((a) => (
            <div
              key={a.dir}
              class={`as-asset-card ${selectedDir === a.dir ? 'pin-marked' : ''} ${a.stale_count > 0 ? 'pin-stale' : ''}`}
              onClick={() => setSelectedDir(a.dir)}
            >
              <div class="as-card-stage">
                <div class="as-stage-badges">
                  <span class="as-chip as-chip-gold">{a.kind}</span>
                  {a.stale_count > 0 && <span class="as-chip as-chip-warn">{a.stale_count} stale</span>}
                </div>
                {a.thumbnail_path ? (
                  <img
                    src={`${apiBase(projectId)}/media/source/puppets/${a.thumbnail_path}`}
                    alt={a.name}
                    loading="lazy"
                    onError={(e) => {
                      (e.currentTarget as HTMLImageElement).style.display = 'none';
                    }}
                  />
                ) : (
                  <div class="as-stage-glyph">
                    🎭<span>{a.tracks.join('+')}</span>
                  </div>
                )}
              </div>
              <div class="as-card-body">
                <div class="as-card-title">{a.name}</div>
                <div class="as-card-meta">
                  done: {a.stage_counts?.done ?? 0} · {a.tracks.join(', ')}
                </div>
              </div>
            </div>
          ))
        )}
      </div>

      {manifest && (
        <div class="as-panel">
          <div class="as-row-head">
            <h3>
              Lineage DAG: {manifest.name} <span class="as-pill as-pill-gold">{manifest.kind}</span>
            </h3>
            <button
              type="button"
              class="as-btn as-btn-primary"
              onClick={async () => {
                await apiJson(`${apiBase(projectId)}/pipeline/adopt`, {
                  method: 'POST',
                  body: JSON.stringify({ dir: selectedDir }),
                });
                onToast('Adopted & refreshed pipeline.json');
                void loadWorkspace();
              }}
            >
              Adopt / Refresh Manifest
            </button>
          </div>
          <div class="as-stage-strip">
            {stages.map((s) => {
              const st = manifest.stages?.[s.id];
              const cls = `as-stage-pill st-${st?.status ?? 'pending'} ${st?.stale ? 'st-stale' : ''}`;
              return (
                <button
                  key={s.id}
                  type="button"
                  class={cls}
                  title={st?.stale ? `Stale: ${st.stale_why}` : s.summary}
                  onClick={() => void runStage(s.id)}
                >
                  <span>{s.label}</span>
                  <span class="as-muted as-mono">{st?.stale ? 'stale' : st?.status ?? 'pending'}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      <div class="as-panel">
        <div class="as-row-head">
          <h3>Live SSE Job Runner ({jobs.length})</h3>
          {activeJobId && jobStatus === 'running' && (
            <button type="button" class="as-btn" onClick={() => void cancelJob(activeJobId)}>
              Cancel Active Job
            </button>
          )}
        </div>
        {activeJobId && (
          <>
            <div class="as-muted as-mono">
              Job {activeJobId} · {jobStatus} ({Math.round(jobProgress * 100)}%)
            </div>
            <div class="as-progress-bar">
              <div class="as-progress-fill" style={`width:${Math.round(jobProgress * 100)}%`} />
            </div>
            <pre class="as-log-box">{jobLogs.join('\n') || 'Waiting for SSE events…'}</pre>
          </>
        )}
        <div class="as-list">
          {jobs.slice(0, 8).map((j) => (
            <div key={j.id} class="as-list-row" style="cursor:pointer" onClick={() => setActiveJobId(j.id)}>
              <div>
                <strong>{j.label}</strong> <span class="as-pill as-pill-muted">{j.status}</span>{' '}
                <span class="as-muted">
                  {j.assetId} · {j.host}
                </span>
              </div>
              <span class="as-muted as-mono">{j.id}</span>
            </div>
          ))}
        </div>
      </div>

      <div class="as-panel">
        <div class="as-row-head">
          <h3>Bound 3DGS Splat Catalog &amp; Repair Tools ({visibleTools.length})</h3>
          <div class="as-btn-row">
            {(['all', 'normal', 'optional', 'check', 'fix'] as const).map((k) => (
              <button
                key={k}
                type="button"
                class={`as-pill-btn ${splatFilter === k ? 'active' : ''}`}
                onClick={() => setSplatFilter(k)}
              >
                {k}
              </button>
            ))}
          </div>
        </div>
        <div class="as-list">
          {visibleTools.map((t) => (
            <div key={t.id} class="as-list-row">
              <div>
                <strong>{t.id}</strong> <span class="as-pill as-pill-gold">{t.kind}</span>{' '}
                <span class="as-muted">[{t.applies_to} · {t.host}]</span> — {t.summary}
              </div>
              <code class="as-muted">{t.script}</code>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
