import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { arrayBufferToBase64, extractComfyMetadata } from '@asset-studio/core';
import { mountReviewAnnotator } from '@asset-studio/viewer-media';
import {
  apiBase,
  apiJson,
  mediaUrl,
  type AnnotationItem,
  type AssetRecord,
  type CatalogPayload,
  type ConceptApproval,
  type ConceptCandidate,
  type ProjectsResponse,
  type ReviewItem,
} from './api.js';
import { PipelinesView } from './PipelinesView.js';

type NavTab =
  | 'overview'
  | 'catalog'
  | 'pipelines'
  | 'concepts'
  | 'reviews'
  | 'provenance'
  | 'editor-parahuman'
  | 'editor-mannequin'
  | 'editor-prefab'
  | 'editor-attachment'
  | 'editor-fx';

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

export function App() {
  const [projectsMeta, setProjectsMeta] = useState<ProjectsResponse | null>(null);
  const [projectId, setProjectId] = useState<string>('');
  const [tab, setTab] = useState<NavTab>('overview');
  const [activeCategory, setActiveCategory] = useState<string>('all');
  const [search, setSearch] = useState<string>('');
  const [onlyMarked, setOnlyMarked] = useState<boolean>(false);
  const [selectedAsset, setSelectedAsset] = useState<AssetRecord | null>(null);

  const [data, setData] = useState<CatalogPayload | null>(null);
  const [annotations, setAnnotations] = useState<AnnotationItem[]>([]);
  const [concepts, setConcepts] = useState<{ candidates: ConceptCandidate[]; approvals: ConceptApproval[] }>({
    candidates: [],
    approvals: [],
  });
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<string>('');

  const showToast = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast((cur) => (cur === msg ? '' : cur)), 2800);
  };

  useEffect(() => {
    void apiJson<ProjectsResponse>('/api/v1/projects')
      .then((res) => {
        setProjectsMeta(res);
        setProjectId(res.defaultProject);
      })
      .catch((e) => setError(String(e)));
  }, []);

  const reloadProject = async (pid: string) => {
    if (!pid) return;
    setError(null);
    try {
      const [cat, anns, conc] = await Promise.all([
        apiJson<CatalogPayload>(`${apiBase(pid)}/catalog`),
        apiJson<{ annotations: AnnotationItem[] }>(`${apiBase(pid)}/annotations`),
        apiJson<{ candidates: ConceptCandidate[]; approvals: ConceptApproval[] }>(`${apiBase(pid)}/concepts`),
      ]);
      setData(cat);
      setAnnotations(anns.annotations ?? []);
      setConcepts(conc);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  useEffect(() => {
    if (!projectId) return;
    setSelectedAsset(null);
    void reloadProject(projectId);
  }, [projectId]);

  const filteredRecords = useMemo(() => {
    const recs = data?.catalog.records ?? [];
    const q = search.trim().toLowerCase();
    return recs.filter((r) => {
      if (activeCategory !== 'all' && r.category !== activeCategory) return false;
      if (onlyMarked && !data?.reviews[r.id]?.marked) return false;
      if (q && !r.id.toLowerCase().includes(q) && !r.name.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [data, activeCategory, search, onlyMarked]);

  const updateReview = async (rec: AssetRecord, patch: Partial<ReviewItem>) => {
    const existing = data?.reviews[rec.id];
    try {
      const saved = await apiJson<ReviewItem>(`${apiBase(projectId)}/reviews`, {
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

  const activeProjectSummary = projectsMeta?.projects.find((p) => p.id === projectId);

  return (
    <div class="as-app">
      <header class="as-topbar">
        <div class="as-brand">Asset Studio</div>
        {projectsMeta && projectsMeta.projects.length > 1 ? (
          <select
            class="as-select"
            value={projectId}
            onChange={(e) => setProjectId((e.target as HTMLSelectElement).value)}
            aria-label="Project Switcher"
          >
            {projectsMeta.projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.title} ({p.id})
              </option>
            ))}
          </select>
        ) : (
          <span class="as-pill">{activeProjectSummary?.title || projectId || 'Loading…'}</span>
        )}
        <input
          class="as-search"
          type="search"
          placeholder="Search assets…"
          value={search}
          onInput={(e) => {
            setSearch((e.target as HTMLInputElement).value);
            if (tab !== 'catalog') setTab('catalog');
          }}
        />
        <button type="button" class="as-btn" onClick={() => void reloadProject(projectId)}>
          Refresh
        </button>
      </header>

      <div class="as-body">
        <nav class="as-sidebar">
          <div class="as-nav-section">Workspace</div>
          <button type="button" class={`as-nav-item ${tab === 'overview' ? 'active' : ''}`} onClick={() => { setTab('overview'); setSelectedAsset(null); }}>
            Overview
          </button>
          <button type="button" class={`as-nav-item ${tab === 'catalog' && activeCategory === 'all' ? 'active' : ''}`} onClick={() => { setTab('catalog'); setActiveCategory('all'); setSelectedAsset(null); }}>
            All Assets ({data?.catalog.records.length ?? 0})
          </button>
          {(data?.catalog.categories ?? []).map((cat) => (
            <button
              key={cat.id}
              type="button"
              class={`as-nav-item as-nav-sub ${tab === 'catalog' && activeCategory === cat.id ? 'active' : ''}`}
              onClick={() => {
                setTab('catalog');
                setActiveCategory(cat.id);
                setSelectedAsset(null);
              }}
            >
              <span>{cat.label}</span>
              <span class="as-badge">{cat.count}</span>
            </button>
          ))}

          <div class="as-nav-section">Curation & Pipelines</div>
          <button type="button" class={`as-nav-item ${tab === 'pipelines' ? 'active' : ''}`} onClick={() => { setTab('pipelines'); setSelectedAsset(null); }}>
            Pipelines & Live Jobs
          </button>
          <button type="button" class={`as-nav-item ${tab === 'concepts' ? 'active' : ''}`} onClick={() => { setTab('concepts'); setSelectedAsset(null); }}>
            Concepts ({concepts.candidates.length})
          </button>
          <button type="button" class={`as-nav-item ${tab === 'reviews' ? 'active' : ''}`} onClick={() => { setTab('reviews'); setSelectedAsset(null); }}>
            Review Queue ({annotations.filter((a) => a.status === 'open').length})
          </button>
          <button type="button" class={`as-nav-item ${tab === 'provenance' ? 'active' : ''}`} onClick={() => { setTab('provenance'); setSelectedAsset(null); }}>
            Provenance Audit
          </button>

          <div class="as-nav-section">Universal Editors</div>
          <button type="button" class={`as-nav-item ${tab === 'editor-parahuman' ? 'active' : ''}`} onClick={() => { setTab('editor-parahuman'); setSelectedAsset(null); }}>
            Parahuman (MPFB2)
          </button>
          <button type="button" class={`as-nav-item ${tab === 'editor-mannequin' ? 'active' : ''}`} onClick={() => { setTab('editor-mannequin'); setSelectedAsset(null); }}>
            3D Mannequin
          </button>
          <button type="button" class={`as-nav-item ${tab === 'editor-prefab' ? 'active' : ''}`} onClick={() => { setTab('editor-prefab'); setSelectedAsset(null); }}>
            Prefab Studio
          </button>
          <button type="button" class={`as-nav-item ${tab === 'editor-attachment' ? 'active' : ''}`} onClick={() => { setTab('editor-attachment'); setSelectedAsset(null); }}>
            Socket Attachments
          </button>
          <button type="button" class={`as-nav-item ${tab === 'editor-fx' ? 'active' : ''}`} onClick={() => { setTab('editor-fx'); setSelectedAsset(null); }}>
            FX Studio
          </button>
        </nav>

        <main class="as-main">
          {error && <div class="as-error">{error}</div>}

          {selectedAsset ? (
            <AssetDetailView
              projectId={projectId}
              record={selectedAsset}
              review={data?.reviews[selectedAsset.id]}
              annotations={annotations.filter((a) => a.assetId === selectedAsset.id)}
              onBack={() => setSelectedAsset(null)}
              onUpdateReview={(patch) => void updateReview(selectedAsset, patch)}
              onAnnotated={() => void reloadProject(projectId)}
              onToast={showToast}
            />
          ) : tab === 'overview' ? (
            <section class="as-page">
              <h2>{data?.catalog.title || 'Project Overview'}</h2>
              <div class="as-stats-grid">
                <div class="as-stat-card">
                  <div class="as-stat-val">{data?.catalog.records.length ?? 0}</div>
                  <div class="as-stat-lbl">Cataloged Assets</div>
                </div>
                <div class="as-stat-card">
                  <div class="as-stat-val">{Object.values(data?.reviews ?? {}).filter((r) => r.marked).length}</div>
                  <div class="as-stat-lbl">Marked Items</div>
                </div>
                <div class="as-stat-card">
                  <div class="as-stat-val">{annotations.filter((a) => a.status === 'open').length}</div>
                  <div class="as-stat-lbl">Open Annotations</div>
                </div>
                <div class="as-stat-card">
                  <div class="as-stat-val">{data?.catalog.provenance.danglingPaths.length ?? 0}</div>
                  <div class="as-stat-lbl">Dangling Provenance</div>
                </div>
              </div>
              <div class="as-cards">
                {(data?.catalog.categories ?? []).map((c) => (
                  <div
                    key={c.id}
                    class="as-card"
                    onClick={() => {
                      setActiveCategory(c.id);
                      setTab('catalog');
                    }}
                  >
                    <strong>{c.label}</strong>
                    <div class="as-muted">
                      {c.count} assets · {formatBytes(c.totalBytes)}
                    </div>
                  </div>
                ))}
              </div>
            </section>
          ) : tab === 'catalog' ? (
            <section class="as-page">
              <div class="as-row-head">
                <h2>{activeCategory === 'all' ? 'All Assets' : activeCategory}</h2>
                <label class="as-check">
                  <input type="checkbox" checked={onlyMarked} onChange={(e) => setOnlyMarked((e.target as HTMLInputElement).checked)} />
                  Marked only
                </label>
              </div>
              <div class="as-cards">
                {filteredRecords.slice(0, 120).map((rec) => {
                  const rev = data?.reviews[rec.id];
                  return (
                    <div key={rec.id} class="as-card" onClick={() => setSelectedAsset(rec)}>
                      <div class="as-card-top">
                        <span class="as-kind-chip">{rec.kind}</span>
                        {rev?.stale && <span class="as-stale-chip">Needs re-review</span>}
                        {rev?.rating && <span class={`as-rate-chip rate-${rev.rating}`}>{rev.rating}</span>}
                      </div>
                      <div class="as-card-title">{rec.name}</div>
                      <div class="as-muted">
                        {rec.id} · {formatBytes(rec.totalBytes)}
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          ) : tab === 'pipelines' ? (
            <PipelinesView projectId={projectId} onToast={showToast} />
          ) : tab === 'concepts' ? (
            <ConceptsView
              projectId={projectId}
              candidates={concepts.candidates}
              approvals={concepts.approvals}
              onRefresh={() => void reloadProject(projectId)}
              onToast={showToast}
            />
          ) : tab === 'reviews' ? (
            <section class="as-page">
              <div class="as-row-head">
                <h2>Unified Review Queue & Annotations</h2>
                <a class="as-btn" href={`${apiBase(projectId)}/reviews/ledger`} target="_blank" rel="noreferrer">
                  Export JSON Ledger
                </a>
              </div>
              <h3>Open Annotations ({annotations.filter((a) => a.status === 'open').length})</h3>
              <div class="as-list">
                {annotations.map((ann) => (
                  <div key={ann.id} class="as-list-row">
                    <div>
                      <strong>{ann.assetId}</strong> <span class="as-kind-chip">{ann.tag}</span> · {ann.note}
                    </div>
                    {ann.status === 'open' ? (
                      <button
                        type="button"
                        class="as-btn"
                        onClick={async () => {
                          await apiJson(`${apiBase(projectId)}/annotations/${encodeURIComponent(ann.id)}/resolve`, { method: 'POST' });
                          await reloadProject(projectId);
                        }}
                      >
                        Resolve
                      </button>
                    ) : (
                      <span class="as-muted">resolved</span>
                    )}
                  </div>
                ))}
              </div>
            </section>
          ) : tab === 'provenance' ? (
            <section class="as-page">
              <h2>Provenance & Coverage Audit</h2>
              <p class="as-muted">
                Source manifests: {data?.catalog.provenance.sourceFiles.length ?? 0} · Dangling paths:{' '}
                {data?.catalog.provenance.danglingPaths.length ?? 0} · Unclaimed runtime files:{' '}
                {data?.catalog.unclaimedFiles?.length ?? 0}
              </p>
              {(data?.catalog.provenance.danglingPaths ?? []).length > 0 && (
                <>
                  <h3>Dangling Paths</h3>
                  <ul>
                    {data!.catalog.provenance.danglingPaths.map((p) => (
                      <li key={p}>
                        <code>{p}</code>
                      </li>
                    ))}
                  </ul>
                </>
              )}
              {(data?.catalog.unclaimedFiles ?? []).length > 0 && (
                <>
                  <h3>Unclaimed Runtime Files</h3>
                  <ul>
                    {data!.catalog.unclaimedFiles!.map((p) => (
                      <li key={p}>
                        <code>{p}</code>
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </section>
          ) : tab === 'editor-parahuman' ? (
            <div class="as-editor-fill">
              <as-parahuman-editor packs-url="/parahuman-data/packs"></as-parahuman-editor>
            </div>
          ) : tab === 'editor-mannequin' ? (
            <div class="as-editor-fill">
              <as-mannequin-editor></as-mannequin-editor>
            </div>
          ) : tab === 'editor-prefab' ? (
            <div class="as-editor-fill">
              <as-prefab-editor></as-prefab-editor>
            </div>
          ) : tab === 'editor-attachment' ? (
            <div class="as-editor-fill">
              <as-attachment-editor></as-attachment-editor>
            </div>
          ) : (
            <div class="as-editor-fill">
              <as-fx-editor></as-fx-editor>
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
  record,
  review,
  annotations,
  onBack,
  onUpdateReview,
  onAnnotated,
  onToast,
}: {
  projectId: string;
  record: AssetRecord;
  review?: ReviewItem;
  annotations: AnnotationItem[];
  onBack: () => void;
  onUpdateReview: (patch: Partial<ReviewItem>) => void;
  onAnnotated: () => void;
  onToast: (msg: string) => void;
}) {
  const stageRef = useRef<HTMLDivElement>(null);
  const [note, setNote] = useState(review?.note ?? '');
  const primary = record.primaryFile;
  const primaryUrl = primary ? mediaUrl(projectId, primary) : '';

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
    <section class="as-page">
      <div class="as-row-head">
        <button type="button" class="as-btn" onClick={onBack}>
          ← Back
        </button>
        <h2>{record.name}</h2>
        <span class="as-kind-chip">{record.kind}</span>
        <span class="as-muted">SHA: {record.contentHash}</span>
        <span style="flex:1" />
        <button type="button" class="as-btn" onClick={startAnnotate}>
          Mark Defect / Note
        </button>
      </div>

      <div class="as-detail-grid">
        <div class="as-stage-box" ref={stageRef}>
          {record.kind === 'vdtm' && primaryUrl ? (
            <as-vdtm-viewer src={primaryUrl}></as-vdtm-viewer>
          ) : record.kind === 'splat' && primaryUrl ? (
            <as-splat-viewer manifest={primaryUrl} title={record.name}></as-splat-viewer>
          ) : record.kind === 'mesh' && primaryUrl ? (
            <as-mesh-viewer src={primaryUrl}></as-mesh-viewer>
          ) : record.kind === 'image' && primaryUrl ? (
            <as-image-compare src={primaryUrl} label={record.name}></as-image-compare>
          ) : record.kind === 'audio' && primaryUrl ? (
            <as-audio-bank src={primaryUrl} label={record.name}></as-audio-bank>
          ) : record.kind === 'video' && primaryUrl ? (
            <video src={primaryUrl} controls style="max-width:100%;max-height:100%" />
          ) : (
            <div class="as-muted">No preview available for {record.kind}</div>
          )}
        </div>

        <aside class="as-detail-side">
          <h3>Review</h3>
          {review?.stale && (
            <div class="as-stale-banner">
              Asset bytes changed — needs re-review (previous: {review.previousRating || 'none'})
            </div>
          )}
          <div class="as-btn-row">
            {(['good', 'maybe', 'bad'] as const).map((r) => (
              <button
                key={r}
                type="button"
                class={`as-btn ${review?.rating === r ? 'active' : ''}`}
                onClick={() => onUpdateReview({ rating: r, status: r === 'good' ? 'approved' : r === 'bad' ? 'needs-fix' : 'in-review' })}
              >
                {r}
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
            placeholder="Review note…"
          />
          <button type="button" class="as-btn active" onClick={() => onUpdateReview({ note })}>
            Save Note
          </button>

          <h3>Files ({record.runtimeFiles.length})</h3>
          <ul class="as-file-list">
            {record.runtimeFiles.map((f) => (
              <li key={f.path}>
                <code>{f.path}</code> <span class="as-muted">({formatBytes(f.bytes)})</span>
              </li>
            ))}
          </ul>

          {annotations.length > 0 && (
            <>
              <h3>Annotations ({annotations.length})</h3>
              <ul class="as-file-list">
                {annotations.map((a) => (
                  <li key={a.id}>
                    <strong>[{a.tag}]</strong> {a.note} <span class="as-muted">({a.status})</span>
                  </li>
                ))}
              </ul>
            </>
          )}
        </aside>
      </div>
    </section>
  );
}

function ConceptsView({
  projectId,
  candidates,
  approvals,
  onRefresh,
  onToast,
}: {
  projectId: string;
  candidates: ConceptCandidate[];
  approvals: ConceptApproval[];
  onRefresh: () => void;
  onToast: (msg: string) => void;
}) {
  const [subject, setSubject] = useState('character');
  const [batch, setBatch] = useState('b1');
  const [prompt, setPrompt] = useState('');
  const [seed, setSeed] = useState('');
  const [fileBuf, setFileBuf] = useState<ArrayBuffer | null>(null);
  const [fileName, setFileName] = useState('');

  const onFilePick = async (file: File | null) => {
    if (!file) return;
    const buf = await file.arrayBuffer();
    setFileBuf(buf);
    setFileName(file.name.replace(/\.[^.]+$/, ''));
    const meta = extractComfyMetadata(buf);
    if (meta.detected) {
      if (meta.prompt) setPrompt(meta.prompt);
      if (meta.seed) setSeed(meta.seed);
      onToast('Extracted ComfyUI prompt & seed from PNG!');
    }
  };

  const submit = async () => {
    if (!fileBuf) return;
    try {
      await apiJson(`${apiBase(projectId)}/concepts`, {
        method: 'POST',
        body: JSON.stringify({
          subject,
          batch,
          name: fileName || `cand_${Date.now()}`,
          ext: '.png',
          imageBase64: arrayBufferToBase64(fileBuf),
          details: { prompt, seed },
        }),
      });
      onToast('Concept candidate saved immutably');
      onRefresh();
    } catch (e) {
      onToast(`Error: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  return (
    <section class="as-page">
      <h2>Immutable Concept Art & 4-View Approvals</h2>
      <div class="as-concept-form">
        <input class="as-select" value={subject} onInput={(e) => setSubject((e.target as HTMLInputElement).value)} placeholder="Subject ID" />
        <input class="as-select" value={batch} onInput={(e) => setBatch((e.target as HTMLInputElement).value)} placeholder="Batch" />
        <input class="as-select" value={seed} onInput={(e) => setSeed((e.target as HTMLInputElement).value)} placeholder="Seed (auto from Comfy PNG)" />
        <input type="file" accept="image/png,image/webp" onChange={(e) => void onFilePick((e.target as HTMLInputElement).files?.[0] ?? null)} />
        <input class="as-select" style="grid-column:1/-1" value={prompt} onInput={(e) => setPrompt((e.target as HTMLInputElement).value)} placeholder="Prompt (auto-extracted from ComfyUI PNG tEXt/iTXt)" />
        <button type="button" class="as-btn active" onClick={() => void submit()}>
          Submit Immutable Candidate
        </button>
      </div>

      <div class="as-cards">
        {candidates.map((c) => {
          const approvedViews = approvals.filter((a) => a.candidateId === c.id).map((a) => a.view);
          return (
            <div key={c.id} class="as-card">
              <img class="as-concept-thumb" src={`${apiBase(projectId)}/concept-images/${c.file}`} alt={c.name} />
              <strong>
                {c.subject} / {c.name}
              </strong>
              <div class="as-muted">
                Seed: {String(c.details.seed ?? '—')} {approvedViews.length ? `· ✓ ${approvedViews.join(', ')}` : ''}
              </div>
              <div class="as-btn-row">
                {(['front', 'left', 'right', 'back'] as const).map((view) => (
                  <button
                    key={view}
                    type="button"
                    class={`as-btn ${approvedViews.includes(view) ? 'active' : ''}`}
                    onClick={async () => {
                      await apiJson(`${apiBase(projectId)}/concepts/approve`, {
                        method: 'POST',
                        body: JSON.stringify({ subject: c.subject, view, candidateId: c.id }),
                      });
                      onRefresh();
                    }}
                  >
                    {view}
                  </button>
                ))}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
