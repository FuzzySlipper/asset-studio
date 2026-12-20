import { arrayBufferToBase64, extractComfyMetadata } from '@asset-studio/core';
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  apiBase,
  apiJson,
  type ConceptApproval,
  type ConceptCandidate,
  type ImageGenLink,
} from './api.js';

const APPROVAL_VIEWS = ['front', 'left', 'right', 'back'] as const;

const CURATED_DETAIL_KEYS = new Set([
  'prompt',
  'negativePrompt',
  'negative_prompt',
  'brief',
  'notes',
  'model',
  'seed',
  'sampler',
  'scheduler',
  'steps',
  'cfg',
  'denoise',
  'size',
  'view',
  'pose_mode',
  'pipeline',
  'source',
  'workflow',
  'workflowVersion',
  'loras',
  'sprite',
  'sprite_masked',
  'portrait',
  'portrait_ref',
  'front_candidate',
  'inputs',
  'graph',
]);

function readString(obj: Record<string, unknown>, ...keys: string[]): string {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'string' && v.trim()) return v;
    if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  }
  return '';
}

function formatScalar(v: unknown): string {
  if (v === null || v === undefined) return '—';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

function formatTimestamp(iso: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function copyToClipboard(text: string, label: string, onToast: (msg: string) => void) {
  if (!text) return;
  if (navigator.clipboard?.writeText) {
    navigator.clipboard
      .writeText(text)
      .then(() => onToast(`Copied ${label}`))
      .catch(() => onToast(`Could not copy ${label}`));
    return;
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
    onToast(`Copied ${label}`);
  } catch {
    onToast(`Could not copy ${label}`);
  }
}

export function ConceptsView({
  projectId,
  candidates,
  approvals,
  subjectFilter,
  onChangeSubject,
  onOpenWorkflow,
  onRefresh,
  onToast,
}: {
  projectId: string;
  candidates: ConceptCandidate[];
  approvals: ConceptApproval[];
  subjectFilter?: string;
  onChangeSubject?: (subject: string) => void;
  onOpenWorkflow?: (wfId: string, version?: number) => void;
  onRefresh: () => void;
  onToast: (msg: string) => void;
}) {
  const [subject, setSubject] = useState(subjectFilter || 'character');
  const [batch, setBatch] = useState('b1');
  const [prompt, setPrompt] = useState('');
  const [seed, setSeed] = useState('');
  const [fileBuf, setFileBuf] = useState<ArrayBuffer | null>(null);
  const [fileName, setFileName] = useState('');
  const [detectedWf, setDetectedWf] = useState<{
    workflow: string;
    version: number;
    vars?: Record<string, unknown>;
  } | null>(null);

  // Lightbox / detail inspector state
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [zoomFull, setZoomFull] = useState(false);
  const [pixelated, setPixelated] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(true);
  const [imgDims, setImgDims] = useState<{ id: number; w: number; h: number } | null>(null);
  const [linkedImggen, setLinkedImggen] = useState<ImageGenLink[]>([]);
  const [imggenLoading, setImggenLoading] = useState(false);

  useEffect(() => {
    if (subjectFilter) setSubject(subjectFilter);
  }, [subjectFilter]);

  const distinctSubjects = useMemo(
    () => Array.from(new Set(candidates.map((c) => c.subject))).sort(),
    [candidates],
  );

  const visibleCandidates = useMemo(() => {
    const q = (subjectFilter ?? '').trim().toLowerCase();
    if (!q) return candidates;
    return candidates.filter((c) => c.subject.toLowerCase() === q);
  }, [candidates, subjectFilter]);

  const approvalsByCandidate = useMemo(() => {
    const map = new Map<number, string[]>();
    for (const a of approvals) {
      const list = map.get(a.candidateId) ?? [];
      list.push(a.view);
      map.set(a.candidateId, list);
    }
    return map;
  }, [approvals]);

  const selectedIndex = useMemo(() => {
    if (selectedId === null) return -1;
    return visibleCandidates.findIndex((c) => c.id === selectedId);
  }, [visibleCandidates, selectedId]);

  const selectedCandidate = useMemo(() => {
    if (selectedId === null) return null;
    if (selectedIndex >= 0) return visibleCandidates[selectedIndex];
    return candidates.find((c) => c.id === selectedId) ?? null;
  }, [selectedId, selectedIndex, visibleCandidates, candidates]);

  const stepSelection = useCallback(
    (delta: number) => {
      if (visibleCandidates.length <= 1 || selectedIndex < 0) return;
      const nextIdx = (selectedIndex + delta + visibleCandidates.length) % visibleCandidates.length;
      setSelectedId(visibleCandidates[nextIdx].id);
      setZoomFull(false);
    },
    [visibleCandidates, selectedIndex],
  );

  // Fetch linked ImageGen provenance when selected candidate changes
  useEffect(() => {
    if (!selectedCandidate) {
      setLinkedImggen([]);
      return;
    }
    let alive = true;
    setImggenLoading(true);
    const qs = new URLSearchParams();
    if (selectedCandidate.sha256) qs.set('sha256', selectedCandidate.sha256);
    if (selectedCandidate.file) qs.set('path', selectedCandidate.file);
    apiJson<{ links?: ImageGenLink[] }>(`${apiBase(projectId)}/imggen/links/by-asset?${qs.toString()}`)
      .then((res) => {
        if (alive) setLinkedImggen(res.links ?? []);
      })
      .catch(() => {
        if (alive) setLinkedImggen([]);
      })
      .finally(() => {
        if (alive) setImggenLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [projectId, selectedCandidate?.id, selectedCandidate?.sha256, selectedCandidate?.file]);

  // Keyboard shortcuts while lightbox is open
  useEffect(() => {
    if (selectedId === null) return;
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isEditing =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);
      if (e.key === 'Escape') {
        e.preventDefault();
        setSelectedId(null);
        return;
      }
      if (isEditing) return;
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        stepSelection(-1);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        stepSelection(1);
      } else if (e.key === 'z' || e.key === 'Z') {
        e.preventDefault();
        setZoomFull((z) => !z);
      } else if (e.key === 'i' || e.key === 'I') {
        e.preventDefault();
        setDetailsOpen((d) => !d);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selectedId, stepSelection]);

  const toggleViewApproval = async (c: ConceptCandidate, view: string, isApproved: boolean) => {
    try {
      if (isApproved) {
        await apiJson(`${apiBase(projectId)}/concepts/unapprove`, {
          method: 'POST',
          body: JSON.stringify({ subject: c.subject, view }),
        });
        onToast(`Unapproved ${c.subject} (${view})`);
      } else {
        await apiJson(`${apiBase(projectId)}/concepts/approve`, {
          method: 'POST',
          body: JSON.stringify({ subject: c.subject, view, candidateId: c.id }),
        });
        onToast(`Approved ${c.subject} (${view})`);
      }
      onRefresh();
    } catch (e) {
      onToast(`Error: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const onFilePick = async (file: File | null) => {
    if (!file) return;
    const buf = await file.arrayBuffer();
    setFileBuf(buf);
    setFileName(file.name.replace(/\.[^.]+$/, ''));
    const meta = extractComfyMetadata(buf);
    if (meta.detected) {
      if (meta.prompt) setPrompt(meta.prompt);
      if (meta.seed) setSeed(meta.seed);
      if (meta.assetStudioTag) {
        setDetectedWf({
          workflow: meta.assetStudioTag.workflow,
          version: meta.assetStudioTag.version,
          vars: meta.assetStudioTag.vars,
        });
        onToast(`Detected workflow ${meta.assetStudioTag.workflow}@v${meta.assetStudioTag.version} + ComfyUI metadata!`);
      } else {
        setDetectedWf(null);
        onToast('Extracted ComfyUI prompt & seed from PNG!');
      }
    } else {
      setDetectedWf(null);
    }
  };

  const submit = async () => {
    if (!fileBuf) return;
    try {
      const saved = await apiJson<{ candidate?: ConceptCandidate }>(`${apiBase(projectId)}/concepts`, {
        method: 'POST',
        body: JSON.stringify({
          subject,
          batch,
          name: fileName || `cand_${Date.now()}`,
          ext: '.png',
          imageBase64: arrayBufferToBase64(fileBuf),
          details: {
            prompt,
            seed,
            ...(detectedWf ? { workflow: detectedWf.workflow, workflowVersion: detectedWf.version } : {}),
          },
        }),
      });
      if (detectedWf && saved.candidate) {
        await apiJson(`${apiBase(projectId)}/imggen/links`, {
          method: 'POST',
          body: JSON.stringify({
            workflowId: detectedWf.workflow,
            workflowVersion: detectedWf.version,
            targetKind: 'concept_candidate',
            targetRef: String(saved.candidate.id),
            filePath: saved.candidate.file,
            sha256: saved.candidate.sha256,
            seed,
            vars: detectedWf.vars,
            renderedPrompt: prompt,
            matchSource: 'png_tag',
          }),
        }).catch(() => {});
      }
      onToast(
        detectedWf
          ? `Concept saved & linked to ${detectedWf.workflow}@v${detectedWf.version}`
          : 'Concept candidate saved immutably',
      );
      onRefresh();
    } catch (e) {
      onToast(`Error: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const openCandidate = (c: ConceptCandidate) => {
    setZoomFull(false);
    setSelectedId(c.id);
  };

  return (
    <section class="as-page">
      <div class="as-row-head">
        <h2 style="margin:0">Immutable Concept Art &amp; 4-View Approvals</h2>
        <div class="as-toolbar-group">
          <select
            class="as-select"
            value={subjectFilter ?? ''}
            onChange={(e) => onChangeSubject?.((e.target as HTMLSelectElement).value)}
          >
            <option value="">All Subjects ({candidates.length})</option>
            {distinctSubjects.map((s) => (
              <option key={s} value={s}>
                {s} ({candidates.filter((c) => c.subject === s).length})
              </option>
            ))}
          </select>
          {subjectFilter && (
            <button type="button" class="as-btn as-btn-sm" onClick={() => onChangeSubject?.('')}>
              ✕ {subjectFilter}
            </button>
          )}
        </div>
      </div>

      <div class="as-concept-form">
        <input
          class="as-select"
          value={subject}
          onInput={(e) => setSubject((e.target as HTMLInputElement).value)}
          placeholder="Subject ID"
        />
        <input
          class="as-select"
          value={batch}
          onInput={(e) => setBatch((e.target as HTMLInputElement).value)}
          placeholder="Batch"
        />
        <input
          class="as-select"
          value={seed}
          onInput={(e) => setSeed((e.target as HTMLInputElement).value)}
          placeholder="Seed (auto from Comfy PNG)"
        />
        <input
          type="file"
          accept="image/png,image/webp"
          onChange={(e) => void onFilePick((e.target as HTMLInputElement).files?.[0] ?? null)}
        />
        <input
          class="as-select"
          style="grid-column:1/-1"
          value={prompt}
          onInput={(e) => setPrompt((e.target as HTMLInputElement).value)}
          placeholder="Prompt (auto-extracted from ComfyUI PNG tEXt/iTXt)"
        />
        <button type="button" class="as-btn as-btn-primary" onClick={() => void submit()}>
          Submit Immutable Candidate
        </button>
      </div>

      {visibleCandidates.length === 0 && (
        <div class="as-muted" style="padding:12px 0">
          {subjectFilter ? `No concept candidates yet for subject "${subjectFilter}".` : 'No concept candidates yet.'}
        </div>
      )}

      <div class="as-gallery">
        {visibleCandidates.map((c) => {
          const approvedViews = approvalsByCandidate.get(c.id) ?? [];
          const details = c.details ?? {};
          const promptText = readString(details, 'prompt');
          const modelText = readString(details, 'model');
          const seedText = readString(details, 'seed');
          const imgUrl = `${apiBase(projectId)}/concept-images/${c.file}`;
          return (
            <div key={c.id} class={`as-asset-card as-concept-card ${approvedViews.length > 0 ? 'pin-approved' : ''}`}>
              <button
                type="button"
                class="as-card-stage as-concept-stage-btn"
                onClick={() => openCandidate(c)}
                title="Click to inspect full image, prompt, and generation details"
              >
                <img src={imgUrl} alt={c.name} loading="lazy" />
                {approvedViews.length > 0 && (
                  <div class="as-concept-stage-approved">
                    {approvedViews.map((v) => (
                      <span key={v} class="as-pill as-pill-ok">
                        ✓ {v}
                      </span>
                    ))}
                  </div>
                )}
                <span class="as-concept-zoom-hint">⤢ Inspect</span>
              </button>
              <div
                class="as-card-body as-concept-card-body"
                onClick={() => openCandidate(c)}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    openCandidate(c);
                  }
                }}
              >
                <div class="as-card-title" title={`${c.subject} / ${c.name}`}>
                  {c.subject} / {c.name}
                </div>
                <div class="as-card-meta">
                  Batch: {c.batch} · Seed: {seedText || '—'}
                </div>
                {modelText && (
                  <div class="as-concept-card-model" title={modelText}>
                    {modelText}
                  </div>
                )}
                {promptText && (
                  <div class="as-concept-card-prompt" title={promptText}>
                    {promptText}
                  </div>
                )}
              </div>
              <div class="as-card-foot">
                <div class="as-btn-row">
                  {APPROVAL_VIEWS.map((view) => {
                    const isApproved = approvedViews.includes(view);
                    return (
                      <button
                        key={view}
                        type="button"
                        title={isApproved ? `Click to unapprove ${view}` : `Approve as ${view}`}
                        class={`as-btn as-btn-sm ${isApproved ? 'active' : ''}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          void toggleViewApproval(c, view, isApproved);
                        }}
                      >
                        {isApproved ? `✓ ${view}` : view}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          );
        })}
      </div>

      {selectedCandidate && (
        <ConceptLightbox
          projectId={projectId}
          candidate={selectedCandidate}
          candidates={visibleCandidates}
          selectedIndex={selectedIndex}
          approvedViews={approvalsByCandidate.get(selectedCandidate.id) ?? []}
          approvalsByCandidate={approvalsByCandidate}
          zoomFull={zoomFull}
          pixelated={pixelated}
          detailsOpen={detailsOpen}
          imgDims={imgDims && imgDims.id === selectedCandidate.id ? imgDims : null}
          linkedImggen={linkedImggen}
          imggenLoading={imggenLoading}
          onClose={() => setSelectedId(null)}
          onSelectCandidate={(id) => {
            setZoomFull(false);
            setSelectedId(id);
          }}
          onStep={stepSelection}
          onToggleZoom={() => setZoomFull((z) => !z)}
          onTogglePixel={() => setPixelated((p) => !p)}
          onToggleDetails={() => setDetailsOpen((d) => !d)}
          onImgLoad={(w, h) => setImgDims({ id: selectedCandidate.id, w, h })}
          onToggleApproval={(view, isApproved) => void toggleViewApproval(selectedCandidate, view, isApproved)}
          onOpenWorkflow={onOpenWorkflow}
          onToast={onToast}
        />
      )}
    </section>
  );
}

function ConceptLightbox({
  projectId,
  candidate,
  candidates,
  selectedIndex,
  approvedViews,
  approvalsByCandidate,
  zoomFull,
  pixelated,
  detailsOpen,
  imgDims,
  linkedImggen,
  imggenLoading,
  onClose,
  onSelectCandidate,
  onStep,
  onToggleZoom,
  onTogglePixel,
  onToggleDetails,
  onImgLoad,
  onToggleApproval,
  onOpenWorkflow,
  onToast,
}: {
  projectId: string;
  candidate: ConceptCandidate;
  candidates: ConceptCandidate[];
  selectedIndex: number;
  approvedViews: string[];
  approvalsByCandidate: Map<number, string[]>;
  zoomFull: boolean;
  pixelated: boolean;
  detailsOpen: boolean;
  imgDims: { w: number; h: number } | null;
  linkedImggen: ImageGenLink[];
  imggenLoading: boolean;
  onClose: () => void;
  onSelectCandidate: (id: number) => void;
  onStep: (delta: number) => void;
  onToggleZoom: () => void;
  onTogglePixel: () => void;
  onToggleDetails: () => void;
  onImgLoad: (w: number, h: number) => void;
  onToggleApproval: (view: string, isApproved: boolean) => void;
  onOpenWorkflow?: (wfId: string, version?: number) => void;
  onToast: (msg: string) => void;
}) {
  const details = candidate.details ?? {};
  const imgUrl = `${apiBase(projectId)}/concept-images/${candidate.file}`;
  const multi = candidates.length > 1 && selectedIndex >= 0;
  const imgRef = useRef<HTMLImageElement | null>(null);

  useEffect(() => {
    const img = imgRef.current;
    if (img && img.complete && img.naturalWidth && img.naturalHeight) {
      onImgLoad(img.naturalWidth, img.naturalHeight);
    }
  }, [candidate.id, imgUrl]);

  const promptText = readString(details, 'prompt');
  const negativePromptText = readString(details, 'negativePrompt', 'negative_prompt');
  const negativeMatchesPrompt =
    Boolean(negativePromptText) && negativePromptText.trim() === promptText.trim();
  const briefText = readString(details, 'brief');
  const notesText = readString(details, 'notes');
  const modelText = readString(details, 'model');
  const seedText = readString(details, 'seed');
  const workflowText = readString(details, 'workflow');
  const workflowVersion = readString(details, 'workflowVersion');

  const loras = useMemo(() => {
    const raw = details.loras;
    if (!Array.isArray(raw)) return [];
    return raw.map((item) => formatScalar(item)).filter(Boolean);
  }, [details.loras]);

  const paramEntries = useMemo(() => {
    const rows: Array<{ label: string; value: string; mono?: boolean; copyable?: boolean }> = [];
    const add = (label: string, key: string, mono = true, copyable = false) => {
      const val = readString(details, key);
      if (val) rows.push({ label, value: val, mono, copyable });
    };
    if (seedText) rows.push({ label: 'Seed', value: seedText, mono: true, copyable: true });
    add('View', 'view');
    add('Size', 'size');
    if (imgDims) rows.push({ label: 'Resolution', value: `${imgDims.w} × ${imgDims.h}`, mono: true });
    add('Steps', 'steps');
    add('CFG', 'cfg');
    add('Denoise', 'denoise');
    add('Sampler', 'sampler');
    add('Scheduler', 'scheduler');
    add('Pose Mode', 'pose_mode');
    add('Source', 'source');
    add('Pipeline', 'pipeline', true, true);
    if (workflowText) {
      rows.push({
        label: 'Workflow',
        value: workflowVersion ? `${workflowText}@v${workflowVersion}` : workflowText,
        mono: true,
      });
    }
    return rows;
  }, [details, seedText, imgDims, workflowText, workflowVersion]);

  const referenceEntries = useMemo(() => {
    const keys: Array<[string, string]> = [
      ['Sprite', 'sprite'],
      ['Masked Sprite', 'sprite_masked'],
      ['Portrait', 'portrait'],
      ['Portrait Ref', 'portrait_ref'],
      ['Front Candidate', 'front_candidate'],
      ['Inputs', 'inputs'],
    ];
    return keys
      .map(([label, key]) => ({ label, value: readString(details, key) }))
      .filter((r) => Boolean(r.value));
  }, [details]);

  const extraEntries = useMemo(() => {
    return Object.entries(details)
      .filter(([k, v]) => !CURATED_DETAIL_KEYS.has(k) && v !== undefined && v !== null && v !== '')
      .sort(([a], [b]) => a.localeCompare(b));
  }, [details]);

  const graphValue = details.graph;
  const graphNodeCount =
    graphValue && typeof graphValue === 'object' && !Array.isArray(graphValue)
      ? Object.keys(graphValue as Record<string, unknown>).length
      : null;

  return (
    <div
      class="as-concept-lb"
      role="dialog"
      aria-modal="true"
      aria-label={`${candidate.subject} / ${candidate.name}`}
      onClick={onClose}
    >
      <div class="as-concept-lb-bar" onClick={(e) => e.stopPropagation()}>
        <div class="as-concept-lb-title">
          <strong>
            {candidate.subject} / {candidate.name}
          </strong>
          <span class="as-pill as-pill-muted as-mono">#{candidate.id}</span>
          <span class="as-pill as-pill-muted">{candidate.batch}</span>
          {approvedViews.map((v) => (
            <span key={v} class="as-pill as-pill-ok">
              ✓ {v}
            </span>
          ))}
          {imgDims && (
            <span class="as-muted as-mono">
              {imgDims.w}×{imgDims.h}
            </span>
          )}
          {multi && (
            <span class="as-muted as-mono">
              {selectedIndex + 1} / {candidates.length}
            </span>
          )}
        </div>
        <div class="as-btn-row">
          <button
            type="button"
            class={`as-btn as-btn-sm ${zoomFull ? 'active' : ''}`}
            title="Toggle fit vs 1:1 native resolution (Z)"
            onClick={onToggleZoom}
          >
            {zoomFull ? '1:1' : 'Fit'}
          </button>
          <button
            type="button"
            class={`as-btn as-btn-sm ${pixelated ? 'active' : ''}`}
            title="Toggle crisp pixel rendering"
            onClick={onTogglePixel}
          >
            Pixel
          </button>
          <button
            type="button"
            class={`as-btn as-btn-sm ${detailsOpen ? 'active' : ''}`}
            title="Toggle prompt & details panel (I)"
            onClick={onToggleDetails}
          >
            {detailsOpen ? 'Hide Details' : 'Show Details'}
          </button>
          <a
            class="as-btn as-btn-sm"
            href={imgUrl}
            target="_blank"
            rel="noreferrer"
            title="Open raw image in new tab"
          >
            Open ↗
          </a>
          <button type="button" class="as-btn as-btn-sm" onClick={onClose} title="Close (Esc)">
            ✕ Close
          </button>
        </div>
      </div>

      <div class={`as-concept-lb-body ${detailsOpen ? '' : 'panel-hidden'}`} onClick={(e) => e.stopPropagation()}>
        <div class="as-concept-lb-media-col">
          <div class={`as-concept-lb-stage ${zoomFull ? 'zoom-full' : ''}`} onClick={onClose}>
            {multi && (
              <button
                type="button"
                class="as-ig-lightbox-nav prev"
                aria-label="Previous candidate"
                title="Previous (←)"
                onClick={(e) => {
                  e.stopPropagation();
                  onStep(-1);
                }}
              >
                ‹
              </button>
            )}
            <img
              ref={imgRef}
              key={candidate.id}
              src={imgUrl}
              alt={`${candidate.subject} / ${candidate.name}`}
              class={`as-concept-lb-img ${zoomFull ? 'zoom-full' : ''} ${pixelated ? 'pixelated' : ''}`}
              title={zoomFull ? 'Click to fit in viewport (Z)' : 'Click to view 1:1 full resolution (Z)'}
              onLoad={(e) => {
                const img = e.currentTarget as HTMLImageElement;
                if (img.naturalWidth && img.naturalHeight) {
                  onImgLoad(img.naturalWidth, img.naturalHeight);
                }
              }}
              onClick={(e) => {
                e.stopPropagation();
                onToggleZoom();
              }}
            />
            {multi && (
              <button
                type="button"
                class="as-ig-lightbox-nav next"
                aria-label="Next candidate"
                title="Next (→)"
                onClick={(e) => {
                  e.stopPropagation();
                  onStep(1);
                }}
              >
                ›
              </button>
            )}
          </div>

          {multi && (
            <div class="as-concept-lb-strip" aria-label="Concept candidates">
              {candidates.map((item) => {
                const isActive = item.id === candidate.id;
                const itemViews = approvalsByCandidate.get(item.id) ?? [];
                return (
                  <button
                    key={item.id}
                    type="button"
                    class={`as-concept-lb-thumb ${isActive ? 'active' : ''} ${itemViews.length > 0 ? 'approved' : ''}`}
                    title={`${item.subject} / ${item.name}${itemViews.length ? ` (✓ ${itemViews.join(', ')})` : ''}`}
                    onClick={() => onSelectCandidate(item.id)}
                  >
                    <img src={`${apiBase(projectId)}/concept-images/${item.file}`} alt={item.name} loading="lazy" />
                    {itemViews.length > 0 && <span class="as-concept-lb-thumb-badge">✓</span>}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {detailsOpen && (
          <aside class="as-concept-lb-panel" aria-label="Concept details and prompt">
            {/* Approvals */}
            <div class="as-concept-sec">
              <div class="as-concept-sec-head">
                <h4>View Approvals</h4>
                <span class="as-muted" style="font-size:11px">
                  {approvedViews.length > 0 ? `Approved: ${approvedViews.join(', ')}` : 'Unapproved'}
                </span>
              </div>
              <div class="as-btn-row">
                {APPROVAL_VIEWS.map((view) => {
                  const isApproved = approvedViews.includes(view);
                  return (
                    <button
                      key={view}
                      type="button"
                      class={`as-btn as-btn-sm ${isApproved ? 'active' : ''}`}
                      title={isApproved ? `Click to unapprove ${view}` : `Approve as ${view}`}
                      onClick={() => onToggleApproval(view, isApproved)}
                    >
                      {isApproved ? `✓ ${view}` : view}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Prompt */}
            <div class="as-concept-sec">
              <div class="as-concept-sec-head">
                <h4>Prompt</h4>
                {promptText && (
                  <button
                    type="button"
                    class="as-btn as-btn-sm"
                    onClick={() => copyToClipboard(promptText, 'prompt', onToast)}
                  >
                    Copy
                  </button>
                )}
              </div>
              {promptText ? (
                <pre class="as-concept-prompt-box">{promptText}</pre>
              ) : (
                <div class="as-muted" style="font-size:12px">
                  No prompt recorded.
                </div>
              )}
            </div>

            {/* Negative Prompt */}
            {negativePromptText && (
              <div class="as-concept-sec">
                <div class="as-concept-sec-head">
                  <h4>Negative Prompt</h4>
                  {!negativeMatchesPrompt && (
                    <button
                      type="button"
                      class="as-btn as-btn-sm"
                      onClick={() => copyToClipboard(negativePromptText, 'negative prompt', onToast)}
                    >
                      Copy
                    </button>
                  )}
                </div>
                {negativeMatchesPrompt ? (
                  <details class="as-concept-collapsible">
                    <summary class="as-muted">Identical to positive prompt (expand to view)</summary>
                    <pre class="as-concept-prompt-box as-concept-prompt-muted">{negativePromptText}</pre>
                  </details>
                ) : (
                  <pre class="as-concept-prompt-box as-concept-prompt-muted">{negativePromptText}</pre>
                )}
              </div>
            )}

            {/* Brief */}
            {briefText && briefText.trim() !== promptText.trim() && (
              <div class="as-concept-sec">
                <div class="as-concept-sec-head">
                  <h4>Subject Brief</h4>
                  <button
                    type="button"
                    class="as-btn as-btn-sm"
                    onClick={() => copyToClipboard(briefText, 'brief', onToast)}
                  >
                    Copy
                  </button>
                </div>
                <pre class="as-concept-prompt-box">{briefText}</pre>
              </div>
            )}

            {/* Notes */}
            {notesText && (
              <div class="as-concept-sec">
                <div class="as-concept-sec-head">
                  <h4>Notes</h4>
                </div>
                <div class="as-concept-note-text">{notesText}</div>
              </div>
            )}

            {/* Model */}
            {modelText && (
              <div class="as-concept-sec">
                <div class="as-concept-sec-head">
                  <h4>Model</h4>
                  <button
                    type="button"
                    class="as-btn as-btn-sm"
                    onClick={() => copyToClipboard(modelText, 'model', onToast)}
                  >
                    Copy
                  </button>
                </div>
                <div class="as-concept-model-val as-mono">{modelText}</div>
              </div>
            )}

            {/* Generation Parameters */}
            {paramEntries.length > 0 && (
              <div class="as-concept-sec">
                <div class="as-concept-sec-head">
                  <h4>Generation Details</h4>
                </div>
                <div class="as-concept-kv-grid">
                  {paramEntries.map((entry) => (
                    <div key={entry.label} class="as-concept-kv-item">
                      <span class="as-concept-kv-label">{entry.label}</span>
                      <span class={`as-concept-kv-val ${entry.mono ? 'as-mono' : ''}`}>
                        {entry.value}
                        {entry.copyable && (
                          <button
                            type="button"
                            class="as-concept-inline-copy"
                            title={`Copy ${entry.label}`}
                            onClick={() => copyToClipboard(entry.value, entry.label.toLowerCase(), onToast)}
                          >
                            ⧉
                          </button>
                        )}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* LoRAs */}
            {loras.length > 0 && (
              <div class="as-concept-sec">
                <div class="as-concept-sec-head">
                  <h4>LoRAs ({loras.length})</h4>
                </div>
                <ul class="as-concept-list">
                  {loras.map((lora, idx) => (
                    <li key={idx} class="as-mono">
                      {lora}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {/* Inputs / References */}
            {referenceEntries.length > 0 && (
              <div class="as-concept-sec">
                <div class="as-concept-sec-head">
                  <h4>References &amp; Inputs</h4>
                </div>
                <div class="as-concept-ref-list">
                  {referenceEntries.map((r) => (
                    <div key={r.label} class="as-concept-ref-row">
                      <span class="as-concept-kv-label">{r.label}</span>
                      <code class="as-concept-ref-val">{r.value}</code>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Linked ImageGen Workflows */}
            {(imggenLoading || linkedImggen.length > 0) && (
              <div class="as-concept-sec">
                <div class="as-concept-sec-head">
                  <h4>Image Gen Workflow Provenance</h4>
                </div>
                {imggenLoading ? (
                  <div class="as-muted" style="font-size:11.5px">
                    Checking workflow links…
                  </div>
                ) : (
                  <div class="as-concept-imggen-links">
                    {linkedImggen.map((lnk) => (
                      <div key={lnk.id} class="as-concept-imggen-card">
                        <div class="as-concept-sec-head">
                          <span class="as-mono" style="font-size:12px">
                            {lnk.workflowName || lnk.workflowId} <span class="as-pill as-pill-muted">v{lnk.workflowVersion}</span>
                          </span>
                          {onOpenWorkflow && (
                            <button
                              type="button"
                              class="as-btn as-btn-sm"
                              onClick={() => {
                                onClose();
                                onOpenWorkflow(lnk.workflowId, lnk.workflowVersion);
                              }}
                            >
                              Open Workflow ↗
                            </button>
                          )}
                        </div>
                        {lnk.note && <div class="as-muted" style="font-size:11.5px">{lnk.note}</div>}
                        {lnk.vars && Object.keys(lnk.vars).length > 0 && (
                          <div class="as-concept-kv-grid" style="margin-top:6px">
                            {Object.entries(lnk.vars).map(([vk, vv]) => (
                              <div key={vk} class="as-concept-kv-item">
                                <span class="as-concept-kv-label">{vk}</span>
                                <span class="as-concept-kv-val as-mono">{formatScalar(vv)}</span>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* Extra custom detail fields */}
            {extraEntries.length > 0 && (
              <div class="as-concept-sec">
                <div class="as-concept-sec-head">
                  <h4>Additional Details</h4>
                </div>
                <div class="as-concept-ref-list">
                  {extraEntries.map(([k, v]) => {
                    const isObj = typeof v === 'object' && v !== null;
                    return (
                      <div key={k} class="as-concept-ref-row">
                        <span class="as-concept-kv-label">{k}</span>
                        {isObj ? (
                          <details class="as-concept-collapsible">
                            <summary class="as-muted">Inspect JSON</summary>
                            <pre class="as-concept-json-box">{JSON.stringify(v, null, 2)}</pre>
                          </details>
                        ) : (
                          <code class="as-concept-ref-val">{formatScalar(v)}</code>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* ComfyUI Graph JSON */}
            {graphValue !== undefined && graphValue !== null && (
              <div class="as-concept-sec">
                <div class="as-concept-sec-head">
                  <h4>ComfyUI Graph</h4>
                  <button
                    type="button"
                    class="as-btn as-btn-sm"
                    onClick={() => copyToClipboard(JSON.stringify(graphValue, null, 2), 'graph JSON', onToast)}
                  >
                    Copy JSON
                  </button>
                </div>
                <details class="as-concept-collapsible">
                  <summary class="as-muted">
                    {graphNodeCount !== null
                      ? `Inspect workflow graph (${graphNodeCount} nodes)`
                      : 'Inspect workflow graph JSON'}
                  </summary>
                  <pre class="as-concept-json-box">{JSON.stringify(graphValue, null, 2)}</pre>
                </details>
              </div>
            )}

            {/* Record Provenance Footer */}
            <div class="as-concept-sec">
              <div class="as-concept-sec-head">
                <h4>Record Provenance</h4>
                <button
                  type="button"
                  class="as-btn as-btn-sm"
                  onClick={() => copyToClipboard(JSON.stringify(candidate, null, 2), 'candidate JSON', onToast)}
                >
                  Copy All JSON
                </button>
              </div>
              <div class="as-concept-kv-grid">
                <div class="as-concept-kv-item">
                  <span class="as-concept-kv-label">Candidate ID</span>
                  <span class="as-concept-kv-val as-mono">#{candidate.id}</span>
                </div>
                <div class="as-concept-kv-item">
                  <span class="as-concept-kv-label">Subject</span>
                  <span class="as-concept-kv-val as-mono">{candidate.subject}</span>
                </div>
                <div class="as-concept-kv-item">
                  <span class="as-concept-kv-label">Batch</span>
                  <span class="as-concept-kv-val as-mono">{candidate.batch}</span>
                </div>
                <div class="as-concept-kv-item">
                  <span class="as-concept-kv-label">Created</span>
                  <span class="as-concept-kv-val" title={candidate.createdAt}>
                    {formatTimestamp(candidate.createdAt)}
                  </span>
                </div>
                <div class="as-concept-kv-item as-concept-kv-wide">
                  <span class="as-concept-kv-label">SHA-256</span>
                  <span class="as-concept-kv-val as-mono">
                    {candidate.sha256 ? `${candidate.sha256.slice(0, 16)}…${candidate.sha256.slice(-8)}` : '—'}
                    {candidate.sha256 && (
                      <button
                        type="button"
                        class="as-concept-inline-copy"
                        title="Copy full SHA-256"
                        onClick={() => copyToClipboard(candidate.sha256, 'SHA-256', onToast)}
                      >
                        ⧉
                      </button>
                    )}
                  </span>
                </div>
              </div>
            </div>
          </aside>
        )}
      </div>
    </div>
  );
}
