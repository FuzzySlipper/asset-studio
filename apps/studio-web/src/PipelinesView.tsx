import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { ParahumanStudioView } from './ParahumanStudioView.js';
import {
  apiBase,
  apiJson,
  type JobRecord,
  type PipelineArtifact,
  type PipelineAssetSummary,
  type PipelineManifest,
  type PipelineStageDef,
  type PipelineStageState,
  type SplatToolSpec,
} from './api.js';

function fmtBytes(n?: number): string {
  const b = Number(n ?? 0);
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / (1024 * 1024)).toFixed(2)} MB`;
}

function fmtSecs(s?: number): string {
  if (!s) return '—';
  return s < 60 ? `${s.toFixed(1)}s` : `${(s / 60).toFixed(1)}m`;
}

function stageStatusClass(st?: PipelineStageState): string {
  if (!st) return 'st-pending';
  if (st.status === 'running') return 'st-running';
  if (st.status === 'failed') return 'st-failed';
  if (st.stale || st.status === 'warn' || st.gate === 'warn') return 'st-stale';
  if (st.status === 'done') return 'st-done';
  return 'st-pending';
}

function stageHeadlineMetric(id: string, st?: PipelineStageState): string {
  if (!st) return 'pending';
  if (st.error) return st.error.slice(0, 42);
  if (st.stale) return `STALE: ${st.stale_why || 'upstream changed'}`;
  const m = st.metrics ?? {};
  if (id === 'concept') return String(st.args?.style || (st.outputs?.length ? 'prompt ready' : 'pending'));
  if (id === 'reference') return st.outputs?.length ? `${st.outputs.length} imgs` : 'pending';
  if (id === 'sprite-poses' && m.pose_sheets != null) return `${m.pose_sheets} pose sheet${Number(m.pose_sheets) === 1 ? '' : 's'}`;
  if (id === 'sprite-align' && m.frame_count != null) return `${m.frame_count} frames`;
  if (id === 'sprite-export' && m.cell_w != null && m.cell_h != null) return `${m.frame_count ?? '?'} · ${m.cell_w}×${m.cell_h}`;
  if (id === 'vdtm-pack' && m.walk_stretch_pct != null) return `walk ${m.walk_stretch_pct}%`;
  if (id === 'splat-bake' && m.heldout_psnr != null) return `${Number(m.heldout_psnr).toFixed(2)} dB`;
  if (st.outputs?.length) return `${st.outputs.length} file${st.outputs.length === 1 ? '' : 's'}`;
  return st.status || 'pending';
}

function stripAssetPrefix(assetDir: string, thumbPath: string): string {
  const prefix = assetDir.replace(/\/+$/, '') + '/';
  return thumbPath.startsWith(prefix) ? thumbPath.slice(prefix.length) : thumbPath;
}

interface ReadyDoc {
  written?: string;
  ready?: Array<{ id: string; name?: string; runtime_body?: string; folder?: string; engine_glb?: string }>;
  not_ready?: Array<{ id: string; reason?: string }>;
}

interface CharacterStageDoc {
  state?: string;
  note?: string;
  approved_by?: string;
  review?: {
    batch?: { id?: string; url?: string };
    marks?: Array<{ title?: string; mark?: string; note?: string }>;
  };
}

interface CharacterStageAsset {
  path: string;
  name: string;
  kind: 'image' | 'video' | 'model';
  source: 'item' | 'output' | 'folder';
}

interface CharacterManifestDoc {
  id?: string;
  name?: string;
  recipe?: string;
  stages?: Record<string, CharacterStageDoc>;
}

interface SpritePoseDoc {
  id: string;
  label?: string;
  layout?: string;
  frames_per_view?: number;
  height_ratio?: number;
  fps?: number;
  loop?: boolean;
  prompt?: string;
  parent_pose?: string;
  provider?: string;
  model?: string;
  interaction_id?: string;
  source_path?: string;
}

interface SpriteSpecDoc {
  schema?: string;
  id?: string;
  name?: string;
  world_height_m?: number;
  views?: string[];
  ortho_3d_ready?: boolean;
  concept_ref?: string;
  imggen_run?: string;
  style_prompt?: string;
  default_provider?: string;
  default_model?: string;
  poses?: SpritePoseDoc[];
}

export function PipelinesView({
  projectId,
  initialDir,
  onSelectDir,
  onToast,
}: {
  projectId: string;
  initialDir?: string;
  onSelectDir?: (dir: string) => void;
  onToast: (msg: string) => void;
}) {
  const [assets, setAssets] = useState<PipelineAssetSummary[]>([]);
  const [readyDoc, setReadyDoc] = useState<ReadyDoc | null>(null);
  const [charDoc, setCharDoc] = useState<CharacterManifestDoc | null>(null);
  const [spriteDoc, setSpriteDoc] = useState<SpriteSpecDoc | null>(null);
  const [stageAssets, setStageAssets] = useState<Record<string, CharacterStageAsset[]>>({});
  const [stageReviewNote, setStageReviewNote] = useState<string>('');
  const [filterTrack, setFilterTrack] = useState<'all' | 'parahuman' | 'sprite' | 'vdtm' | 'splat' | 'ready' | 'not-ready'>('all');
  const [search, setSearch] = useState<string>('');
  const [selectedDir, setSelectedDir] = useState<string>(initialDir ?? '');
  const [manifest, setManifest] = useState<PipelineManifest | null>(null);
  const [stages, setStages] = useState<PipelineStageDef[]>([]);
  const [selectedStageId, setSelectedStageId] = useState<string>('');
  const [useParahuman, setUseParahuman] = useState<boolean>(false);

  // New character-sprite creation drawer
  const [showNewSprite, setShowNewSprite] = useState<boolean>(false);
  const [newSpriteDir, setNewSpriteDir] = useState<string>('');
  const [newSpriteName, setNewSpriteName] = useState<string>('');
  const [newSpriteHeight, setNewSpriteHeight] = useState<string>('1.75');
  const [newSpritePoses, setNewSpritePoses] = useState<string>('stand_ready:2x2,walk:4x4,crouch_aim:2x2:0.68');
  const [newSpriteStyle, setNewSpriteStyle] = useState<string>('');
  const [newSpriteConcept, setNewSpriteConcept] = useState<string>('');
  const [newSpritePrompt, setNewSpritePrompt] = useState<string>('');
  const [creatingSprite, setCreatingSprite] = useState<boolean>(false);

  // Concept inline editor fields
  const [editPrompt, setEditPrompt] = useState<string>('');
  const [editNegPrompt, setEditNegPrompt] = useState<string>('');
  const [editStyle, setEditStyle] = useState<string>('');
  const [editRig, setEditRig] = useState<string>('');
  const [editSeed, setEditSeed] = useState<string>('');

  // Artifact JSON & lightbox previews
  const [jsonPreviews, setJsonPreviews] = useState<Record<string, string>>({});
  const [lightbox, setLightbox] = useState<{ url: string; label: string; kind?: 'image' | 'video' } | null>(null);

  // Splat tools + Live SSE jobs
  const [splatTools, setSplatTools] = useState<SplatToolSpec[]>([]);
  const [splatFilter, setSplatFilter] = useState<'normal' | 'optional' | 'check' | 'fix' | 'legacy'>('normal');
  const [jobs, setJobs] = useState<JobRecord[]>([]);
  const [activeJobId, setActiveJobId] = useState<string>('');
  const [showLog, setShowLog] = useState<boolean>(false);
  const [jobLogs, setJobLogs] = useState<string[]>([]);
  const [jobProgress, setJobProgress] = useState<number>(0);
  const [jobStatus, setJobStatus] = useState<string>('');
  const esRef = useRef<EventSource | null>(null);

  const fileUrl = (dir: string, relPath: string, sha?: string) => {
    const base = `${apiBase(projectId)}/pipeline/file?dir=${encodeURIComponent(dir)}&path=${encodeURIComponent(relPath)}`;
    return sha ? `${base}&h=${encodeURIComponent(sha)}` : base;
  };

  const loadWorkspace = async () => {
    if (!projectId) return;
    const [ws, tools, jobRes] = await Promise.all([
      apiJson<{ assets: PipelineAssetSummary[]; ready?: ReadyDoc | null }>(`${apiBase(projectId)}/pipeline/workspace`),
      apiJson<{ tools: SplatToolSpec[] }>(`${apiBase(projectId)}/splat/catalog`),
      apiJson<{ jobs: JobRecord[] }>(`${apiBase(projectId)}/jobs`),
    ]);
    const list = ws.assets ?? [];
    setAssets(list);
    setReadyDoc(ws.ready ?? null);
    setSplatTools(tools.tools ?? []);
    setJobs(jobRes.jobs ?? []);
    const matchDir = (want?: string) => {
      if (!want) return '';
      const hit = list.find((a) => a.dir === want || a.id === want || a.dir.endsWith('/' + want));
      return hit?.dir ?? '';
    };
    const preferred = matchDir(initialDir) || matchDir(selectedDir) || list[0]?.dir || '';
    if (preferred && preferred !== selectedDir) {
      setSelectedDir(preferred);
    }
  };

  useEffect(() => {
    setSelectedDir(initialDir ?? '');
    setManifest(null);
    setCharDoc(null);
    setSpriteDoc(null);
    setStageAssets({});
    void loadWorkspace();
  }, [projectId]);

  useEffect(() => {
    if (!initialDir || assets.length === 0) return;
    const hit = assets.find((a) => a.dir === initialDir || a.id === initialDir || a.dir.endsWith('/' + initialDir));
    if (hit && hit.dir !== selectedDir) {
      setSelectedDir(hit.dir);
    }
  }, [initialDir, assets]);

  const loadManifest = async (dir: string) => {
    if (!projectId || !dir) return;
    try {
      const res = await apiJson<{
        manifest: PipelineManifest;
        stages: PipelineStageDef[];
        character?: CharacterManifestDoc | null;
        stageAssets?: Record<string, CharacterStageAsset[]> | null;
        sprite?: SpriteSpecDoc | null;
      }>(
        `${apiBase(projectId)}/pipeline/manifest?dir=${encodeURIComponent(dir)}`,
      );
      setManifest(res.manifest);
      setCharDoc(res.character ?? null);
      setSpriteDoc(res.sprite ?? null);
      setStageAssets(res.stageAssets ?? {});
      const isParahumanTrack =
        Boolean(res.manifest.tracks?.includes('parahuman')) ||
        res.manifest.kind === 'character-parahuman';
      if (isParahumanTrack) {
        setUseParahuman(true);
      }
      const stgs = res.stages ?? [];
      setStages(stgs);
      setEditPrompt(res.manifest.concept?.prompt ?? '');
      setEditNegPrompt(res.manifest.concept?.negative_prompt ?? '');
      setEditStyle(res.manifest.concept?.style ?? '');
      setEditRig(res.manifest.concept?.rig ?? '');
      setEditSeed(res.manifest.concept?.seed != null ? String(res.manifest.concept.seed) : '');
      setSelectedStageId((prev) => {
        if (prev && stgs.some((s) => s.id === prev)) return prev;
        const flagged = stgs.find((s) => res.manifest.stages?.[s.id]?.stale || res.manifest.stages?.[s.id]?.status === 'failed');
        const lastDone = [...stgs].reverse().find((s) => res.manifest.stages?.[s.id]?.status === 'done');
        return (flagged ?? lastDone ?? stgs[0])?.id ?? '';
      });
    } catch {
      setManifest(null);
    }
  };

  useEffect(() => {
    setJsonPreviews({});
    if (selectedDir) void loadManifest(selectedDir);
  }, [projectId, selectedDir]);

  // Live SSE EventSource stream for active job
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
      if (selectedDir) void loadManifest(selectedDir);
    });
    es.onerror = () => es.close();
    return () => es.close();
  }, [projectId, activeJobId]);

  const readyIdSet = useMemo(() => new Set((readyDoc?.ready ?? []).map((r) => r.id)), [readyDoc]);

  const filteredAssets = useMemo(() => {
    const q = search.trim().toLowerCase();
    return assets.filter((a) => {
      if (filterTrack === 'ready' && !readyIdSet.has(a.id)) return false;
      if (filterTrack === 'not-ready' && readyIdSet.has(a.id)) return false;
      if (filterTrack === 'parahuman' && !a.tracks.includes('parahuman') && a.kind !== 'character-parahuman') return false;
      if (filterTrack === 'sprite' && !a.tracks.includes('sprite') && a.kind !== 'character-sprite') return false;
      if (filterTrack === 'vdtm' && !a.tracks.includes('vdtm')) return false;
      if (filterTrack === 'splat' && !a.tracks.includes('splat')) return false;
      if (q && !a.id.toLowerCase().includes(q) && !a.name.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [assets, filterTrack, search, readyIdSet]);

  const submitStageReview = async (stageKey: string, state: string) => {
    if (!selectedDir) return;
    try {
      const res = await apiJson<{ ok: boolean; character?: CharacterManifestDoc }>(
        `${apiBase(projectId)}/pipeline/stage-review`,
        {
          method: 'POST',
          body: JSON.stringify({ dir: selectedDir, stage: stageKey, state, note: stageReviewNote }),
        },
      );
      if (res.character) setCharDoc(res.character);
      setStageReviewNote('');
      onToast(`Marked ${selectedDir} ${stageKey} -> ${state}`);
    } catch (e) {
      onToast(`Stage review failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const selIdx = stages.findIndex((s) => s.id === selectedStageId);
  const selDef = selIdx >= 0 ? stages[selIdx] : null;
  const selState = selDef && manifest ? manifest.stages?.[selDef.id] : undefined;

  const runStage = async (stageId: string, args?: Record<string, unknown>) => {
    if (!selectedDir) return;
    try {
      const rec = await apiJson<JobRecord>(`${apiBase(projectId)}/pipeline/run`, {
        method: 'POST',
        body: JSON.stringify({ dir: selectedDir, stageId, ...(args ? { args } : {}) }),
      });
      setJobs((prev) => [rec, ...prev]);
      setActiveJobId(rec.id);
      setShowLog(true);
      onToast(`Started stage ${stageId}`);
    } catch (e) {
      onToast(`Error: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const createSpriteWorkspace = async () => {
    const dir = newSpriteDir.trim();
    if (!dir) {
      onToast('Enter a workspace directory (e.g. sprites/guard_01)');
      return;
    }
    setCreatingSprite(true);
    try {
      const heightVal = Number(newSpriteHeight);
      const res = await apiJson<{ ok: boolean; dir: string; manifest: PipelineManifest }>(
        `${apiBase(projectId)}/pipeline/init`,
        {
          method: 'POST',
          body: JSON.stringify({
            dir,
            kind: 'character-sprite',
            name: newSpriteName.trim(),
            height_m: Number.isFinite(heightVal) && heightVal > 0 ? heightVal : 1.75,
            poses: newSpritePoses.trim(),
            style: newSpriteStyle.trim(),
            concept: newSpriteConcept.trim(),
            prompt: newSpritePrompt.trim(),
            ortho_3d_ready: true,
          }),
        },
      );
      setShowNewSprite(false);
      setNewSpriteDir('');
      setNewSpriteName('');
      setNewSpriteConcept('');
      setNewSpritePrompt('');
      onToast(`Initialized character-sprite workspace ${res.dir}`);
      await loadWorkspace();
      setSelectedDir(res.dir);
      onSelectDir?.(res.dir);
      await loadManifest(res.dir);
    } catch (e) {
      onToast(`Create sprite failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setCreatingSprite(false);
    }
  };

  const saveConcept = async () => {
    if (!selectedDir) return;
    try {
      const seedVal = editSeed.trim() === '' ? null : Number(editSeed);
      const res = await apiJson<{ manifest: PipelineManifest }>(`${apiBase(projectId)}/pipeline/concept`, {
        method: 'POST',
        body: JSON.stringify({
          dir: selectedDir,
          prompt: editPrompt,
          negative_prompt: editNegPrompt,
          style: editStyle,
          rig: editRig,
          seed: seedVal,
        }),
      });
      setManifest(res.manifest);
      onToast('Saved concept provenance to pipeline.json');
    } catch (e) {
      onToast(`Save concept failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const toggleJsonPreview = async (art: PipelineArtifact) => {
    const url = fileUrl(selectedDir, art.path, art.sha256);
    if (jsonPreviews[art.path] !== undefined) {
      setJsonPreviews((prev) => {
        const next = { ...prev };
        delete next[art.path];
        return next;
      });
      return;
    }
    try {
      const txt = await fetch(url).then((r) => r.text());
      setJsonPreviews((prev) => ({ ...prev, [art.path]: txt.slice(0, 12000) }));
    } catch {
      onToast('Could not read file');
    }
  };

  // Find key artifacts across manifest for inline stage editors
  const findFirstArtifact = (stageIds: string[], predicate: (a: PipelineArtifact) => boolean): PipelineArtifact | undefined => {
    for (const sid of stageIds) {
      for (const a of manifest?.stages?.[sid]?.outputs ?? []) {
        if (a.exists && predicate(a)) return a;
      }
    }
    return undefined;
  };

  const proxyGlbArt = findFirstArtifact(['proxy-mesh', 'parahuman-proxy', 'rig'], (a) => /\.glb$/i.test(a.path));
  const vdtmArt = findFirstArtifact(['vdtm-export', 'vdtm-pack'], (a) => /\.(rvdtm|vdtm)$/i.test(a.path));
  const splatArt = findFirstArtifact(['splat-export', 'splat-bake'], (a) => a.kind === 'splat');
  const spriteContactArt = findFirstArtifact(['sprite-align'], (a) => a.kind === 'contact_sheet' || /contact_sheet\.png$/i.test(a.path));
  const spriteVideoArt = findFirstArtifact(['sprite-align'], (a) => a.kind === 'video' || /preview\.mp4$/i.test(a.path));
  const spriteAtlasArt = findFirstArtifact(['sprite-export'], (a) => a.kind === 'image' || /_atlas\.png$/i.test(a.path));
  const spriteMetaArt = findFirstArtifact(['sprite-export'], (a) => a.kind === 'json' || /_sprite\.json$/i.test(a.path));

  const isSplatAsset = manifest?.tracks?.includes('splat') || manifest?.kind?.includes('splat');
  const visibleSplatTools = splatTools.filter((t) => t.kind === splatFilter);

  return (
    <div class="as-detail-shell">
      <div class="as-toolbar">
        <div class="as-toolbar-group">
          <strong>Pipeline Lineage &amp; Stage Editors</strong>
          <span class="as-pill as-pill-gold">{assets.length} workspaces</span>
          {readyDoc && (
            <span class="as-pill as-pill-ok" title={`ready.json written ${readyDoc.written ?? ''}`}>
              ✓ {readyDoc.ready?.length ?? 0} ready
            </span>
          )}
          {(['all', 'parahuman', 'sprite', 'vdtm', 'splat', ...(readyDoc ? (['ready', 'not-ready'] as const) : [])] as const).map((t) => (
            <button key={t} type="button" class={`as-pill-btn ${filterTrack === t ? 'active' : ''}`} onClick={() => setFilterTrack(t)}>
              {t.toUpperCase()}
            </button>
          ))}
        </div>
        <div class="as-toolbar-group">
          <input
            class="as-search"
            type="search"
            placeholder="Filter characters…"
            value={search}
            onInput={(e) => setSearch((e.target as HTMLInputElement).value)}
          />
          <button
            type="button"
            class={`as-btn as-btn-sm ${showNewSprite ? 'as-btn-primary' : ''}`}
            onClick={() => setShowNewSprite((v) => !v)}
          >
            + New Sprite
          </button>
          <button type="button" class="as-btn as-btn-sm" onClick={() => void loadWorkspace()}>
            ↻ Rescan
          </button>
        </div>
      </div>

      {showNewSprite && (
        <div class="as-panel" style="margin:8px 12px 0;background:var(--surface-2)">
          <div class="as-row-head" style="margin-bottom:8px">
            <strong>New Directional Character Sprite Workspace (concept → Nano3 poses → align → runtime atlas)</strong>
            <button type="button" class="as-btn as-btn-sm" onClick={() => setShowNewSprite(false)}>Close</button>
          </div>
          <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:8px;margin-bottom:8px">
            <input
              class="as-select"
              value={newSpriteDir}
              onInput={(e) => setNewSpriteDir((e.target as HTMLInputElement).value)}
              placeholder="Workspace dir (e.g. sprites/guard_01)"
            />
            <input
              class="as-select"
              value={newSpriteName}
              onInput={(e) => setNewSpriteName((e.target as HTMLInputElement).value)}
              placeholder="Display name (e.g. City Guard)"
            />
            <input
              class="as-select"
              value={newSpriteHeight}
              onInput={(e) => setNewSpriteHeight((e.target as HTMLInputElement).value)}
              placeholder="World height meters (1.75)"
            />
            <input
              class="as-select"
              value={newSpriteStyle}
              onInput={(e) => setNewSpriteStyle((e.target as HTMLInputElement).value)}
              placeholder="Style ID (optional)"
            />
            <input
              class="as-select"
              value={newSpriteConcept}
              onInput={(e) => setNewSpriteConcept((e.target as HTMLInputElement).value)}
              placeholder="Concept PNG path (optional)"
            />
            <input
              class="as-select"
              value={newSpritePoses}
              onInput={(e) => setNewSpritePoses((e.target as HTMLInputElement).value)}
              placeholder="Poses CSV (stand_ready:2x2,walk:4x4)"
            />
          </div>
          <div style="display:flex;gap:8px;align-items:center">
            <input
              class="as-select"
              style="flex:1"
              value={newSpritePrompt}
              onInput={(e) => setNewSpritePrompt((e.target as HTMLInputElement).value)}
              placeholder="Character & style prompt (used for Nano3 orthographic pose generation)…"
            />
            <button
              type="button"
              class="as-btn as-btn-sm as-btn-primary"
              disabled={creatingSprite}
              onClick={() => void createSpriteWorkspace()}
            >
              {creatingSprite ? 'Creating…' : 'Create Sprite Workspace'}
            </button>
          </div>
        </div>
      )}

      <div class="as-pipeline-split">
        {/* LEFT SIDEBAR: CHARACTER LIST */}
        <aside class="as-filmstrip">
          {filteredAssets.length === 0 ? (
            <div class="as-muted" style="padding:10px">No pipeline workspaces detected in this project.</div>
          ) : (
            filteredAssets.map((a) => {
              const done = a.stage_counts?.done ?? 0;
              const total = Object.values(a.stage_counts ?? {}).reduce((acc, x) => acc + Number(x || 0), 0) || 1;
              const pct = Math.round((done / total) * 100);
              const relThumb = a.thumbnail_path ? stripAssetPrefix(a.dir, a.thumbnail_path) : '';
              return (
                <button
                  key={a.dir}
                  type="button"
                  class={`as-film-item ${selectedDir === a.dir ? 'active' : ''}`}
                  onClick={() => {
                    setSelectedDir(a.dir);
                    onSelectDir?.(a.dir);
                  }}
                >
                  <span class="as-film-thumb">
                    {relThumb ? (
                      <img src={fileUrl(a.dir, relThumb)} alt={a.name} loading="lazy" />
                    ) : (
                      '🎭'
                    )}
                  </span>
                  <span style="min-width:0;flex:1">
                    <div class="as-film-name">
                      {readyIdSet.has(a.id) ? '✓ ' : ''}
                      {a.name}
                    </div>
                    <div class="as-muted as-mono" style="font-size:10px">
                      {a.kind.replace('character-', '')}
                      {a.stale_count > 0 ? ` · ⚠${a.stale_count}` : ` · ${done}/${total}`}
                    </div>
                    <div class="as-progress-bar" style="margin-top:3px;height:4px">
                      <div class="as-progress-fill" style={`width:${pct}%`} />
                    </div>
                  </span>
                </button>
              );
            })
          )}
        </aside>

        {/* MAIN PIPELINE CANVAS */}
        <div class="as-pipeline-main">
          {!manifest ? (
            <div class="as-muted" style="padding:28px">
              Select a character or asset workspace on the left to inspect its 13-stage lineage, inline editors, artifacts, and live jobs.
            </div>
          ) : (
            <>
              {/* Character Provenance Header */}
              <div class="as-panel">
                <div class="as-row-head">
                  <div>
                    <h2 style="margin:0">
                      {manifest.name || manifest.id}{' '}
                      <span class="as-muted as-mono" style="font-size:12px">({manifest.id})</span>
                    </h2>
                    <div class="as-btn-row" style="margin-top:6px">
                      <span class="as-pill as-pill-gold">{manifest.kind}</span>
                      {readyIdSet.has(manifest.id) && <span class="as-pill as-pill-ok">✓ Ready for game</span>}
                      {charDoc?.recipe && <span class="as-pill as-pill-muted">recipe: {charDoc.recipe}</span>}
                      {manifest.concept?.rig && <span class="as-pill as-pill-muted">rig: {manifest.concept.rig}</span>}
                      {manifest.concept?.style && <span class="as-pill as-pill-muted">style: {manifest.concept.style}</span>}
                      {manifest.concept?.seed != null && <span class="as-pill as-pill-muted">seed: {manifest.concept.seed}</span>}
                      {manifest.concept?.cloth?.length ? (
                        <span class="as-pill as-pill-muted">cloth: {manifest.concept.cloth.join(', ')}</span>
                      ) : null}
                    </div>
                  </div>
                  <div class="as-btn-row">
                    <button
                      type="button"
                      class={`as-btn as-btn-sm ${useParahuman ? 'active' : ''}`}
                      onClick={() => setUseParahuman((v) => !v)}
                      title="Use MPFB2 Parahuman editor inside Mannequin & Proxy Mesh stages"
                    >
                      Parahuman (MPFB2): {useParahuman ? 'ON' : 'OFF'}
                    </button>
                    <button
                      type="button"
                      class="as-btn as-btn-sm as-btn-primary"
                      onClick={async () => {
                        await apiJson(`${apiBase(projectId)}/pipeline/adopt`, {
                          method: 'POST',
                          body: JSON.stringify({ dir: selectedDir }),
                        });
                        onToast('Rescanned disk & updated pipeline.json');
                        await loadManifest(selectedDir);
                        await loadWorkspace();
                      }}
                    >
                      ↻ Rescan / Adopt
                    </button>
                  </div>
                </div>
                {manifest.concept?.prompt && (
                  <div class="as-prompt-box">
                    <span class="as-prompt-lbl">PROMPT</span>
                    <span>{manifest.concept.prompt}</span>
                  </div>
                )}
              </div>

              {/* S6-8: Character Workspace Stage State & Inline Stage Review (character.json) */}
              {charDoc?.stages && Object.keys(charDoc.stages).length > 0 && (
                <div class="as-panel">
                  <div class="as-row-head" style="margin-bottom:8px">
                    <strong>Character Stage Gates &amp; Review ({Object.keys(charDoc.stages).length} stages)</strong>
                    <input
                      class="as-select"
                      style="width:260px"
                      value={stageReviewNote}
                      onInput={(e) => setStageReviewNote((e.target as HTMLInputElement).value)}
                      placeholder="Optional stage review note…"
                    />
                  </div>
                  <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:8px">
                    {Object.entries(charDoc.stages)
                      .sort(([a], [b]) => a.localeCompare(b))
                      .map(([stKey, stVal]) => {
                        const stName = stVal?.state || 'pending';
                        const assetsForStage = stageAssets[stKey] ?? [];
                        const mediaItems = assetsForStage.filter((a) => a.kind === 'image' || a.kind === 'video');
                        const modelItems = assetsForStage.filter((a) => a.kind === 'model');
                        const tone =
                          stName === 'approved' || stName === 'done'
                            ? 'as-pill-ok'
                            : stName === 'rejected'
                              ? 'as-pill-err'
                              : stName === 'needs-Patch'
                                ? 'as-pill-gold'
                                : 'as-pill-muted';
                        return (
                          <div
                            key={stKey}
                            style="padding:8px;border:1px solid var(--border);border-radius:6px;background:var(--bg);display:flex;flex-direction:column;gap:6px"
                          >
                            <div class="as-row-head">
                              <strong class="as-mono" style="font-size:11.5px">{stKey}</strong>
                              <span class={`as-pill ${tone}`}>{stName}</span>
                            </div>
                            {stVal?.note && (
                              <div class="as-muted" style="font-size:11px;line-height:1.35">
                                {stVal.note.slice(0, 120)}
                              </div>
                            )}
                            {mediaItems.length > 0 && (
                              <div style="display:flex;gap:5px;overflow-x:auto;padding:2px 0">
                                {mediaItems.map((m) => {
                                  const url = fileUrl(selectedDir, m.path);
                                  return m.kind === 'image' ? (
                                    <button
                                      key={m.path}
                                      type="button"
                                      title={`${m.name} (${m.path})`}
                                      onClick={() => setLightbox({ url, label: `${stKey} · ${m.name}`, kind: 'image' })}
                                      style="flex:0 0 auto;width:58px;height:58px;padding:0;border:1px solid var(--border);border-radius:4px;overflow:hidden;background:var(--surface);cursor:pointer;position:relative"
                                    >
                                      <img
                                        src={url}
                                        alt={m.name}
                                        loading="lazy"
                                        style="width:100%;height:100%;object-fit:cover;display:block"
                                      />
                                    </button>
                                  ) : (
                                    <button
                                      key={m.path}
                                      type="button"
                                      title={`${m.name} (${m.path})`}
                                      onClick={() => setLightbox({ url, label: `${stKey} · ${m.name}`, kind: 'video' })}
                                      style="flex:0 0 auto;width:72px;height:58px;padding:0;border:1px solid var(--border);border-radius:4px;overflow:hidden;background:#0b0c10;cursor:pointer;position:relative"
                                    >
                                      <video
                                        src={url}
                                        muted
                                        playsInline
                                        preload="metadata"
                                        style="width:100%;height:100%;object-fit:cover;display:block;pointer-events:none"
                                      />
                                      <span
                                        style="position:absolute;inset:auto 3px 3px auto;background:rgba(0,0,0,0.72);color:#fff;font-size:10px;line-height:1;padding:2px 4px;border-radius:3px"
                                      >
                                        ▶
                                      </span>
                                    </button>
                                  );
                                })}
                              </div>
                            )}
                            {modelItems.length > 0 && (
                              <div style="display:flex;flex-wrap:wrap;gap:4px">
                                {modelItems.map((m) => (
                                  <a
                                    key={m.path}
                                    href={fileUrl(selectedDir, m.path)}
                                    target="_blank"
                                    rel="noreferrer"
                                    title={m.path}
                                    class="as-chip"
                                    style="text-decoration:none;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap"
                                  >
                                    📦 {m.name}
                                  </a>
                                ))}
                              </div>
                            )}
                            <div class="as-btn-row" style="margin-top:auto">
                              <button
                                type="button"
                                class="as-btn as-btn-sm"
                                onClick={() => void submitStageReview(stKey, 'approved')}
                              >
                                ✓ Approve
                              </button>
                              <button
                                type="button"
                                class="as-btn as-btn-sm"
                                onClick={() => void submitStageReview(stKey, 'rejected')}
                              >
                                ! Reject
                              </button>
                              {stVal?.review?.batch?.url && (
                                <a
                                  class="as-btn as-btn-sm"
                                  href={stVal.review.batch.url}
                                  target="_blank"
                                  rel="noreferrer"
                                >
                                  Batch ↗
                                </a>
                              )}
                            </div>
                          </div>
                        );
                      })}
                  </div>
                </div>
              )}

              {/* Horizontal 13-Stage Pipeline Strip with Arrows */}
              <div class="as-lin-strip-wrap">
                <div class="as-lin-strip">
                  {stages.map((s, i) => {
                    const st = manifest.stages?.[s.id];
                    const cls = stageStatusClass(st);
                    return (
                      <div key={s.id} style="display:inline-flex;align-items:center;gap:6px">
                        {i > 0 && <span class="as-lin-arrow">→</span>}
                        <button
                          type="button"
                          class={`as-lin-node ${cls} ${selectedStageId === s.id ? 'selected' : ''}`}
                          onClick={() => setSelectedStageId(s.id)}
                        >
                          <div class="as-lin-node-top">
                            <span>{s.label}</span>
                            {s.track !== 'shared' && <span class="as-chip">{s.track}</span>}
                          </div>
                          <div class="as-lin-node-mid">
                            <span class={`as-pill ${cls === 'st-done' ? 'as-pill-ok' : cls === 'st-failed' ? 'as-pill-err' : cls === 'st-stale' ? 'as-pill-warn' : 'as-pill-muted'}`}>
                              {st?.stale ? 'stale' : st?.status || 'pending'}
                            </span>
                            {st?.gate && <span class={`as-pill ${st.gate === 'pass' ? 'as-pill-ok' : 'as-pill-warn'}`}>{st.gate}</span>}
                          </div>
                          <div class="as-muted as-mono" style="font-size:10.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">
                            {stageHeadlineMetric(s.id, st)}
                          </div>
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* Selected Stage Detail & Inline Editor */}
              {selDef && (
                <div class="as-panel">
                  <div class="as-row-head">
                    <div>
                      <h3 style="margin:0">
                        {selDef.label}{' '}
                        <span class={`as-pill ${stageStatusClass(selState) === 'st-done' ? 'as-pill-ok' : stageStatusClass(selState) === 'st-stale' ? 'as-pill-warn' : 'as-pill-muted'}`}>
                          {selState?.stale ? 'stale' : selState?.status ?? 'pending'}
                        </span>
                      </h3>
                      <div class="as-muted">{selDef.summary}</div>
                    </div>
                    <div class="as-btn-row">
                      <button
                        type="button"
                        class="as-btn as-btn-sm"
                        disabled={selIdx <= 0}
                        onClick={() => selIdx > 0 && setSelectedStageId(stages[selIdx - 1].id)}
                      >
                        ← Prev
                      </button>
                      <button
                        type="button"
                        class="as-btn as-btn-sm"
                        disabled={selIdx < 0 || selIdx >= stages.length - 1}
                        onClick={() => selIdx < stages.length - 1 && setSelectedStageId(stages[selIdx + 1].id)}
                      >
                        Next →
                      </button>
                      <button type="button" class="as-btn as-btn-sm as-btn-primary" onClick={() => void runStage(selDef.id)}>
                        ▶ Run Stage
                      </button>
                      <button type="button" class="as-btn as-btn-sm" onClick={() => setShowLog((v) => !v)}>
                        {showLog ? 'Hide Log' : 'Live Log'}
                      </button>
                    </div>
                  </div>

                  {selState?.stale && <div class="as-stale-banner">Stale: {selState.stale_why}</div>}
                  {selState?.error && <div class="as-error" style="margin:0">Error: {selState.error}</div>}

                  <div class="as-cmd-bar">
                    <span class="as-muted as-mono">CLI</span>
                    <code style="font-size:11.5px">
                      {selState?.command?.length
                        ? selState.command.join(' ')
                        : `studio pipeline status ${manifest.id} # stage: ${selDef.id}`}
                    </code>
                    <span class="as-muted as-mono" style="margin-left:auto">
                      {selState?.host ? `${selState.host} · ` : ''}
                      {selState?.duration_s ? `${fmtSecs(selState.duration_s)} · ` : ''}
                      {selState?.input_hash ? `in#${selState.input_hash.slice(0, 8)}` : ''}
                    </span>
                  </div>

                  {showLog && (
                    <div>
                      {activeJobId && (
                        <div class="as-row-head" style="margin-bottom:6px">
                          <span class="as-muted as-mono">
                            Job {activeJobId} · {jobStatus} ({Math.round(jobProgress * 100)}%)
                          </span>
                          {jobStatus === 'running' && (
                            <button
                              type="button"
                              class="as-btn as-btn-sm"
                              onClick={async () => {
                                await apiJson(`${apiBase(projectId)}/jobs/${encodeURIComponent(activeJobId)}/cancel`, { method: 'POST' });
                                onToast('Cancel requested');
                              }}
                            >
                              Stop Job
                            </button>
                          )}
                        </div>
                      )}
                      <pre class="as-log-box">{jobLogs.join('\n') || '(no live log output yet — run a stage to stream via SSE)'}</pre>
                    </div>
                  )}

                  {/* === INLINE STAGE EDITORS === */}

                  {selDef.id === 'concept' && (
                    <div class="as-stage-editor-box">
                      <div class="as-row-head">
                        <strong>Concept &amp; Provenance Editor</strong>
                        <button type="button" class="as-btn as-btn-sm as-btn-primary" onClick={() => void saveConcept()}>
                          Save Concept
                        </button>
                      </div>
                      <textarea
                        class="as-textarea"
                        rows={3}
                        value={editPrompt}
                        onInput={(e) => setEditPrompt((e.target as HTMLTextAreaElement).value)}
                        placeholder="Character concept prompt…"
                      />
                      <div class="as-concept-form" style="padding:0;border:none;background:transparent">
                        <input class="as-select" value={editStyle} onInput={(e) => setEditStyle((e.target as HTMLInputElement).value)} placeholder="Style ID" />
                        <input class="as-select" value={editRig} onInput={(e) => setEditRig((e.target as HTMLInputElement).value)} placeholder="Rig kind (humanoid/quadruped)" />
                        <input class="as-select" value={editSeed} onInput={(e) => setEditSeed((e.target as HTMLInputElement).value)} placeholder="Seed" />
                        <input class="as-select" value={editNegPrompt} onInput={(e) => setEditNegPrompt((e.target as HTMLInputElement).value)} placeholder="Negative prompt" />
                      </div>
                    </div>
                  )}

                  {selDef.id === 'parahuman-params' && selectedDir && (
                    <div class="as-stage-editor-box">
                      <div class="as-row-head">
                        <strong>Live MPFB2 Parahuman Recipe &amp; Wardrobe Editor</strong>
                        <span class="as-muted as-mono" style="font-size:11px">{selectedDir}/parahuman.json</span>
                      </div>
                      <div class="as-inline-editor-frame" style="height:620px">
                        <ParahumanStudioView
                          projectId={projectId}
                          records={[]}
                          initialAssetDir={selectedDir}
                          inline
                          onToast={onToast}
                        />
                      </div>
                    </div>
                  )}

                  {selDef.id === 'mannequin' && (
                    <div class="as-stage-editor-box">
                      <div class="as-row-head">
                        <strong>{useParahuman ? 'MPFB2 Parahuman Pose & Body Guide' : 'Interactive 3D Mannequin & Framing Editor'}</strong>
                        <button type="button" class="as-btn as-btn-sm" onClick={() => setUseParahuman((v) => !v)}>
                          Switch to {useParahuman ? 'Stick Mannequin' : 'MPFB2 Parahuman'}
                        </button>
                      </div>
                      <div class="as-inline-editor-frame">
                        {useParahuman ? (
                          <ParahumanStudioView
                            projectId={projectId}
                            records={[]}
                            initialAssetDir={selectedDir}
                            inline
                            onToast={onToast}
                          />
                        ) : (
                          <as-mannequin-editor></as-mannequin-editor>
                        )}
                      </div>
                    </div>
                  )}

                  {(selDef.id === 'proxy-mesh' || selDef.id === 'parahuman-proxy') && (
                    <div class="as-stage-editor-box">
                      <div class="as-row-head">
                        <strong>{useParahuman ? 'MPFB2 Styled Proxy Mesh & Sliders' : '3D Proxy Mesh Inspector'}</strong>
                        <button type="button" class="as-btn as-btn-sm" onClick={() => setUseParahuman((v) => !v)}>
                          {useParahuman ? 'Inspect Saved proxy.glb' : 'Edit in MPFB2 Parahuman'}
                        </button>
                      </div>
                      <div class="as-inline-editor-frame" style={useParahuman ? 'height:620px' : undefined}>
                        {useParahuman ? (
                          <ParahumanStudioView
                            projectId={projectId}
                            records={[]}
                            initialAssetDir={selectedDir}
                            inline
                            onToast={onToast}
                          />
                        ) : proxyGlbArt ? (
                          <as-mesh-viewer src={fileUrl(selectedDir, proxyGlbArt.path, proxyGlbArt.sha256)}></as-mesh-viewer>
                        ) : (
                          <div class="as-muted" style="padding:24px">No proxy.glb produced yet — switch to MPFB2 Parahuman or run proxy-mesh stage.</div>
                        )}
                      </div>
                    </div>
                  )}

                  {selDef.id === 'rig' && proxyGlbArt && (
                    <div class="as-stage-editor-box">
                      <strong>3D Rig &amp; Skeleton Check ({proxyGlbArt.path})</strong>
                      <div class="as-inline-editor-frame">
                        <as-mesh-viewer src={fileUrl(selectedDir, proxyGlbArt.path, proxyGlbArt.sha256)}></as-mesh-viewer>
                      </div>
                    </div>
                  )}

                  {(selDef.id === 'vdtm-pack' || selDef.id === 'vdtm-export') && vdtmArt && (
                    <div class="as-stage-editor-box">
                      <strong>Live Bone-Local VDTM 3D Orbit Viewer ({vdtmArt.path})</strong>
                      <div class="as-inline-editor-frame">
                        <as-vdtm-viewer src={fileUrl(selectedDir, vdtmArt.path, vdtmArt.sha256)}></as-vdtm-viewer>
                      </div>
                    </div>
                  )}

                  {(selDef.id === 'splat-bake' || selDef.id === 'splat-export') && splatArt && (
                    <div class="as-stage-editor-box">
                      <strong>Bound 3DGS Splat Viewer ({splatArt.path})</strong>
                      <div class="as-inline-editor-frame">
                        <as-splat-viewer manifest={fileUrl(selectedDir, splatArt.path, splatArt.sha256)} title={manifest.name}></as-splat-viewer>
                      </div>
                    </div>
                  )}

                  {selDef.id === 'sprite-poses' && spriteDoc && (
                    <div class="as-stage-editor-box">
                      <div class="as-row-head">
                        <div>
                          <strong>Directional Pose &amp; Loop Sheets ({spriteDoc.poses?.length ?? 0} poses)</strong>
                          <div class="as-muted as-mono" style="font-size:11px">
                            height {spriteDoc.world_height_m ?? 1.75}m · views {(spriteDoc.views ?? ['front', 'right', 'back', 'left']).join(' / ')}
                            {spriteDoc.ortho_3d_ready ? ' · 3D-ready ortho' : ''}
                          </div>
                        </div>
                        <div class="as-btn-row">
                          <button
                            type="button"
                            class="as-btn as-btn-sm"
                            onClick={() => void runStage('sprite-poses', { provider: 'adopt' })}
                          >
                            Adopt Existing PNGs
                          </button>
                          <button
                            type="button"
                            class="as-btn as-btn-sm as-btn-primary"
                            onClick={() => void runStage('sprite-poses')}
                          >
                            ▶ Generate Missing (Nano3)
                          </button>
                        </div>
                      </div>
                      <div class="as-list">
                        {(spriteDoc.poses ?? []).map((p) => {
                          const sheetArt = (selState?.outputs ?? []).find((a) => a.path === p.source_path && a.exists);
                          return (
                            <div key={p.id} class="as-list-row">
                              <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                                <strong>{p.id}</strong>
                                <span class="as-pill as-pill-gold">{p.layout || '2x2'}</span>
                                <span class="as-pill as-pill-muted">h×{(p.height_ratio ?? 1).toFixed(2)}</span>
                                {p.parent_pose && <span class="as-muted as-mono" style="font-size:11px">↳ chains from {p.parent_pose}</span>}
                                {p.interaction_id && (
                                  <span class="as-muted as-mono" style="font-size:10.5px" title={p.interaction_id}>
                                    id:{p.interaction_id.slice(0, 10)}
                                  </span>
                                )}
                                <span class={`as-pill ${sheetArt ? 'as-pill-ok' : 'as-pill-muted'}`}>
                                  {sheetArt ? 'ready' : 'pending'}
                                </span>
                              </div>
                              <div class="as-btn-row">
                                {sheetArt && (
                                  <button
                                    type="button"
                                    class="as-btn as-btn-sm"
                                    onClick={() => setLightbox({ url: fileUrl(selectedDir, sheetArt.path, sheetArt.sha256), label: `Pose: ${p.id}`, kind: 'image' })}
                                  >
                                    Inspect
                                  </button>
                                )}
                                <button
                                  type="button"
                                  class="as-btn as-btn-sm"
                                  onClick={() => void runStage('sprite-poses', { pose: p.id, force: true })}
                                >
                                  ↻ Gen
                                </button>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {selDef.id === 'sprite-align' && (spriteContactArt || spriteVideoArt) && (
                    <div class="as-stage-editor-box">
                      <div class="as-row-head">
                        <strong>Aligned Contact Sheet &amp; Stepped 4-Cardinal Review Loop</strong>
                        <span class="as-muted as-mono" style="font-size:11px">shared world-meter height &amp; floor baseline y=0</span>
                      </div>
                      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:10px;align-items:start">
                        {spriteContactArt && (
                          <div
                            style="border:1px solid var(--border);border-radius:6px;overflow:hidden;background:var(--bg);cursor:pointer"
                            onClick={() => setLightbox({ url: fileUrl(selectedDir, spriteContactArt.path, spriteContactArt.sha256), label: spriteContactArt.label, kind: 'image' })}
                          >
                            <img
                              src={fileUrl(selectedDir, spriteContactArt.path, spriteContactArt.sha256)}
                              alt="Aligned Sprite Contact Sheet"
                              style="width:100%;height:auto;display:block;image-rendering:pixelated"
                            />
                          </div>
                        )}
                        {spriteVideoArt && (
                          <div style="border:1px solid var(--border);border-radius:6px;overflow:hidden;background:#0b0c10">
                            <video
                              src={fileUrl(selectedDir, spriteVideoArt.path, spriteVideoArt.sha256)}
                              controls
                              muted
                              loop
                              playsInline
                              style="width:100%;height:auto;display:block"
                            />
                          </div>
                        )}
                      </div>
                    </div>
                  )}

                  {selDef.id === 'sprite-export' && (spriteAtlasArt || spriteMetaArt) && (
                    <div class="as-stage-editor-box">
                      <div class="as-row-head">
                        <div>
                          <strong>Packed Runtime Directional Sprite Atlas</strong>
                          <div class="as-muted as-mono" style="font-size:11px">
                            figure_kind: directional_stills · frame = pose * views + view · pivot [0.5, 1.0]
                          </div>
                        </div>
                        {spriteMetaArt && (
                          <button type="button" class="as-btn as-btn-sm" onClick={() => void toggleJsonPreview(spriteMetaArt)}>
                            {jsonPreviews[spriteMetaArt.path] ? 'Hide Sprite JSON' : 'Inspect Sprite JSON'}
                          </button>
                        )}
                      </div>
                      {spriteAtlasArt && (
                        <div
                          style="border:1px solid var(--border);border-radius:6px;overflow:hidden;background:repeating-conic-gradient(#1f2430 0% 25%, #161a24 0% 50%) 50% / 16px 16px;cursor:pointer;padding:8px"
                          onClick={() => setLightbox({ url: fileUrl(selectedDir, spriteAtlasArt.path, spriteAtlasArt.sha256), label: spriteAtlasArt.label, kind: 'image' })}
                        >
                          <img
                            src={fileUrl(selectedDir, spriteAtlasArt.path, spriteAtlasArt.sha256)}
                            alt="Packed Runtime Sprite Atlas"
                            style="max-width:100%;max-height:420px;margin:0 auto;display:block;image-rendering:pixelated"
                          />
                        </div>
                      )}
                      {spriteMetaArt && jsonPreviews[spriteMetaArt.path] && (
                        <pre class="as-log-box" style="max-height:260px">{jsonPreviews[spriteMetaArt.path]}</pre>
                      )}
                    </div>
                  )}

                  {/* Arguments & Metrics */}
                  <div class="as-meta-cols">
                    <div class="as-panel" style="background:var(--surface-2)">
                      <h4 style="margin:0;font-size:11.5px;color:var(--text-muted)">ARGUMENTS / CONFIG</h4>
                      {Object.keys(selState?.args ?? {}).length > 0 ? (
                        <div class="as-kv-grid">
                          {Object.entries(selState!.args!).map(([k, v]) => (
                            <div key={k} class="as-kv">
                              <span class="as-muted">{k}</span>
                              <code class="as-mono">{typeof v === 'object' ? JSON.stringify(v) : String(v)}</code>
                            </div>
                          ))}
                        </div>
                      ) : (
                        <span class="as-muted">Default stage parameters</span>
                      )}
                    </div>
                    <div class="as-panel" style="background:var(--surface-2)">
                      <h4 style="margin:0;font-size:11.5px;color:var(--text-muted)">QUALITY &amp; STAGE METRICS</h4>
                      {Object.keys(selState?.metrics ?? {}).length > 0 ? (
                        <div class="as-kv-grid">
                          {Object.entries(selState!.metrics!).map(([k, v]) => (
                            <div key={k} class="as-kv">
                              <span class="as-muted">{k}</span>
                              <code class="as-mono">{typeof v === 'object' ? JSON.stringify(v) : String(v)}</code>
                            </div>
                          ))}
                        </div>
                      ) : (
                        <span class="as-muted">No metrics recorded yet</span>
                      )}
                    </div>
                  </div>

                  {/* Produced Artifacts Grid */}
                  <div>
                    <h4 style="margin:4px 0 8px;font-size:12px;color:var(--text-dim)">
                      Produced Artifacts ({selState?.outputs?.length ?? 0})
                    </h4>
                    {(selState?.outputs?.length ?? 0) === 0 ? (
                      <div class="as-muted">No output artifacts recorded yet for this stage.</div>
                    ) : (
                      <div class="as-gallery compact">
                        {selState!.outputs!.map((art) => {
                          const url = fileUrl(selectedDir, art.path, art.sha256);
                          const isVisual = art.kind === 'image' || art.kind === 'contact_sheet';
                          const isTextual = art.kind === 'json' || art.kind === 'report' || art.kind === 'text';
                          return (
                            <div key={art.path} class="as-asset-card" style={jsonPreviews[art.path] ? 'grid-column:1/-1' : undefined}>
                              {isVisual ? (
                                <div class="as-card-stage" onClick={() => setLightbox({ url, label: art.label })}>
                                  <div class="as-stage-badges">
                                    <span class="as-chip">{art.kind}</span>
                                    <span class="as-chip">{fmtBytes(art.bytes)}</span>
                                  </div>
                                  <img src={url} alt={art.label} loading="lazy" />
                                </div>
                              ) : art.kind === 'video' ? (
                                <div class="as-card-stage">
                                  <video src={url} controls muted loop playsInline style="max-width:100%;max-height:100%" />
                                </div>
                              ) : null}
                              <div class="as-card-body">
                                <div class="as-card-title">{art.label}</div>
                                <div class="as-card-meta">{art.path}</div>
                                {jsonPreviews[art.path] && (
                                  <pre class="as-log-box" style="margin-top:6px;max-height:220px">{jsonPreviews[art.path]}</pre>
                                )}
                              </div>
                              <div class="as-card-foot">
                                <span class="as-muted as-mono">{fmtBytes(art.bytes)}</span>
                                <div class="as-btn-row">
                                  {isTextual && (
                                    <button type="button" class="as-btn as-btn-sm" onClick={() => void toggleJsonPreview(art)}>
                                      {jsonPreviews[art.path] ? 'Hide' : 'Inspect'}
                                    </button>
                                  )}
                                  <a class="as-btn as-btn-sm" href={url} target="_blank" rel="noreferrer">Raw</a>
                                </div>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  {/* Run History */}
                  {(selState?.history?.length ?? 0) > 0 && (
                    <div>
                      <h4 style="margin:4px 0 8px;font-size:12px;color:var(--text-dim)">Run History</h4>
                      <div class="as-list">
                        {[...selState!.history!].reverse().map((h) => (
                          <div key={h.run_id} class="as-list-row">
                            <span>
                              <span class="as-pill as-pill-muted">{h.status}</span>{' '}
                              <code class="as-mono">{h.run_id}</code> · {fmtSecs(h.duration_s)} · {h.host || 'local'}
                            </span>
                            <code class="as-muted">{(h.command ?? []).join(' ')}</code>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* Canonical Selective Hybrid Splat Toolbox (shown for splat/hybrid assets or via toggle) */}
              {(isSplatAsset || jobs.length > 0) && (
                <div class="as-panel">
                  <div class="as-row-head">
                    <div>
                      <h3 style="margin:0;font-size:13px">Selective Hybrid Splat Pipeline (Canonical Green Path)</h3>
                      <div class="as-muted" style="font-size:11px;margin-top:2px">
                        <strong>Animated:</strong> A-pose → 4-view NB3 clay → Meshy 50K (+Walk/Run) → 44-view L2 paint (#30343b RGBA cutout + 2K face gate) → Colab T4 2K+3K Hybrid → 125-bone Parahuman rig ·{' '}
                        <strong>Static/Props:</strong> in-pose w/ props → 5-bone Idle + 12s blinks ·{' '}
                        <strong>Polish:</strong> Mark Defect pins → 2s local surface patch
                      </div>
                    </div>
                    <div class="as-btn-row">
                      {(['normal', 'optional', 'check', 'fix', 'legacy'] as const).map((k) => (
                        <button
                          key={k}
                          type="button"
                          class={`as-pill-btn ${splatFilter === k ? 'active' : ''}`}
                          onClick={() => setSplatFilter(k)}
                        >
                          {k === 'normal' ? 'green path' : k} ({splatTools.filter((t) => t.kind === k).length})
                        </button>
                      ))}
                    </div>
                  </div>
                  <div class="as-list">
                    {visibleSplatTools.map((t) => (
                      <div key={t.id} class="as-list-row">
                        <div>
                          <strong>{t.id}</strong>{' '}
                          {t.kind === 'normal' && <span class="as-pill" style="background:rgba(46,160,67,0.18);color:#56d364;border-color:rgba(46,160,67,0.45)">green path</span>}{' '}
                          {t.kind === 'legacy' && <span class="as-pill as-pill-muted">legacy</span>}{' '}
                          <span class="as-pill as-pill-gold">{t.applies_to}</span>{' '}
                          <span class="as-muted">[{t.host}]</span> — {t.summary}
                        </div>
                        <button
                          type="button"
                          class="as-btn as-btn-sm"
                          onClick={async () => {
                            const res = await apiJson<JobRecord & { native?: boolean }>(`${apiBase(projectId)}/splat/run`, {
                              method: 'POST',
                              body: JSON.stringify({ dir: selectedDir, toolId: t.id }),
                            });
                            if (res.id) {
                              setActiveJobId(res.id);
                              setShowLog(true);
                              onToast(`Started splat tool ${t.id}`);
                            } else {
                              onToast(`Tool ${t.id} inspected natively`);
                            }
                          }}
                        >
                          Run
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {lightbox && (
        <div class="as-lightbox" onClick={() => setLightbox(null)}>
          <div class="as-lightbox-inner" onClick={(e) => e.stopPropagation()}>
            <div class="as-row-head">
              <strong>{lightbox.label}</strong>
              <button type="button" class="as-btn as-btn-sm" onClick={() => setLightbox(null)}>Close</button>
            </div>
            {lightbox.kind === 'video' ? (
              <video
                src={lightbox.url}
                controls
                autoPlay
                loop
                style="max-width:88vw;max-height:80vh;border-radius:6px;background:#000"
              />
            ) : (
              <img src={lightbox.url} alt={lightbox.label} />
            )}
          </div>
        </div>
      )}
    </div>
  );
}
