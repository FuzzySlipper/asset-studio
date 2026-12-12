import { useEffect, useRef, useState } from 'preact/hooks';
import { apiJson, type ReviewBatch, type ReviewBatchItem } from './api.js';
import { isAudioReviewBatch, MusicReviewWorkspace } from './MusicReviewWorkspace.js';

function batchMediaUrl(batchId: string, name: string): string {
  return `/api/v1/review-batches/${encodeURIComponent(batchId)}/media/${encodeURIComponent(name)}`;
}

function itemGlyph(kind: string): string {
  switch (kind) {
    case 'splat': return '✦';
    case 'mesh': return '🧊';
    case 'vdtm': return '🎭';
    case 'video': return '🎬';
    case 'audio': return '🔊';
    case 'image': return '🖼';
    default: return '📦';
  }
}

function extractFirstParagraph(raw: string): { preview: string; hasMore: boolean } {
  const normalized = raw.replace(/\r\n/g, '\n').trim();
  if (!normalized) return { preview: '', hasMore: false };
  const paragraphs = normalized.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  const first = paragraphs[0] ?? normalized;
  const hasMore = paragraphs.length > 1 || first.length > 240;
  return { preview: first, hasMore };
}

export function FeedReviewView({
  projectId,
  selectedBatchId,
  onSelectBatch,
  onToast,
}: {
  projectId: string;
  selectedBatchId: string;
  onSelectBatch: (id: string) => void;
  onToast: (msg: string) => void;
}) {
  const [batches, setBatches] = useState<ReviewBatch[]>([]);
  const [scopeAll, setScopeAll] = useState<boolean>(true);
  const [activeBatch, setActiveBatch] = useState<ReviewBatch | null>(null);
  const [activeItemName, setActiveItemName] = useState<string>('');
  const [compareItemName, setCompareItemName] = useState<string>('');
  const [viewMode, setViewMode] = useState<'single' | 'side_by_side' | 'swipe'>('single');
  const [noteDraft, setNoteDraft] = useState<string>('');
  const [notePopoverOpen, setNotePopoverOpen] = useState<boolean>(false);
  const [loading, setLoading] = useState<boolean>(false);
  const itemRowRefs = useRef<Record<string, HTMLButtonElement | null>>({});

  const loadList = async () => {
    setLoading(true);
    try {
      const qs = scopeAll ? '' : `?project=${encodeURIComponent(projectId)}`;
      const res = await apiJson<{ batches: ReviewBatch[] }>(`/api/v1/review-batches${qs}`);
      const list = res.batches ?? [];
      setBatches(list);
      if (!selectedBatchId && list.length > 0) {
        onSelectBatch(list[0].id);
      }
    } catch (e) {
      onToast(`Failed to load feed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setLoading(false);
    }
  };

  const loadBatch = async (id: string) => {
    if (!id) {
      setActiveBatch(null);
      return;
    }
    try {
      const res = await apiJson<{ batch: ReviewBatch }>(`/api/v1/review-batches/${encodeURIComponent(id)}`);
      setActiveBatch(res.batch);
      setViewMode(res.batch.mode || 'single');
      const items = res.batch.items ?? [];
      if (items.length > 0) {
        const keep = items.find((i) => i.name === activeItemName) ?? items[0];
        setActiveItemName(keep.name);
        setNoteDraft(keep.note ?? '');
        if (items.length > 1) {
          setCompareItemName(items[1].name);
        } else {
          setCompareItemName('');
        }
      }
    } catch (e) {
      onToast(`Load batch failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  useEffect(() => {
    void loadList();
  }, [projectId, scopeAll]);

  useEffect(() => {
    setNotePopoverOpen(false);
    void loadBatch(selectedBatchId);
  }, [selectedBatchId]);

  const items = activeBatch?.items ?? [];
  const activeIsAudioReview = isAudioReviewBatch(activeBatch);
  const activeItem: ReviewBatchItem | null = items.find((i) => i.name === activeItemName) ?? items[0] ?? null;
  const compareItem: ReviewBatchItem | null = items.find((i) => i.name === compareItemName) ?? null;

  useEffect(() => {
    setNoteDraft(activeItem?.note ?? '');
    if (activeItem) {
      itemRowRefs.current[activeItem.name]?.scrollIntoView({ block: 'nearest' });
    }
  }, [activeItem?.name, activeItem?.batchId]);

  // Close full batch-note popover on Escape
  useEffect(() => {
    if (!notePopoverOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setNotePopoverOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [notePopoverOpen]);

  // Keyboard shortcuts: 1/2/3 -> Good/Maybe/Bad, Arrow keys -> prev/next batch item
  useEffect(() => {
    if (!activeBatch || !activeItem || notePopoverOpen || activeIsAudioReview) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const el = e.target as HTMLElement | null;
      const tag = el?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el?.isContentEditable) return;

      if (e.key === '1' || e.key === '2' || e.key === '3') {
        e.preventDefault();
        const r = e.key === '1' ? 'good' : e.key === '2' ? 'maybe' : 'bad';
        void updateItem(activeItem, { rating: activeItem.rating === r ? '' : r });
      } else if (e.key === 'ArrowRight' || e.key === 'ArrowDown' || e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
        if (items.length <= 1) return;
        const idx = items.findIndex((i) => i.name === activeItem.name);
        if (idx < 0) return;
        const delta = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : -1;
        const nextIdx = Math.max(0, Math.min(items.length - 1, idx + delta));
        if (nextIdx !== idx) {
          e.preventDefault();
          setActiveItemName(items[nextIdx].name);
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [activeBatch, activeItem, items, notePopoverOpen, activeIsAudioReview]);

  const updateItem = async (item: ReviewBatchItem, patch: { rating?: string; marked?: boolean; note?: string }) => {
    try {
      const updated = await apiJson<ReviewBatchItem>(
        `/api/v1/review-batches/${encodeURIComponent(item.batchId)}/items/${encodeURIComponent(item.name)}`,
        {
          method: 'PUT',
          body: JSON.stringify(patch),
        },
      );
      setActiveBatch((prev) =>
        prev
          ? {
              ...prev,
              items: (prev.items ?? []).map((it) => (it.name === updated.name ? updated : it)),
            }
          : prev,
      );
      void loadList();
      onToast(`Updated ${item.name}`);
    } catch (e) {
      onToast(`Update failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const updateBatchStatus = async (status: ReviewBatch['status']) => {
    if (!activeBatch) return;
    try {
      await apiJson(`/api/v1/review-batches/${encodeURIComponent(activeBatch.id)}`, {
        method: 'PUT',
        body: JSON.stringify({ status }),
      });
      setActiveBatch((prev) => (prev ? { ...prev, status } : prev));
      void loadList();
      onToast(`Batch marked ${status}`);
    } catch (e) {
      onToast(`Status update failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const batchDescription = (activeBatch?.description ?? '').trim();
  const batchSummary = extractFirstParagraph(batchDescription);

  return (
    <div class="as-detail-shell">
      <div class="as-toolbar">
        <div class="as-toolbar-group">
          <strong>📡 Hub Media Feed &amp; Review Batches</strong>
          <span class="as-pill as-pill-gold">{batches.length} drops</span>
          <button
            type="button"
            class={`as-btn as-btn-sm ${scopeAll ? 'active' : ''}`}
            onClick={() => setScopeAll(true)}
          >
            All Hub Projects
          </button>
          <button
            type="button"
            class={`as-btn as-btn-sm ${!scopeAll ? 'active' : ''}`}
            onClick={() => setScopeAll(false)}
          >
            Only {projectId}
          </button>
        </div>

        <div class="as-toolbar-group">
          {activeItem?.mediaKind === 'image' && items.filter((i) => i.mediaKind === 'image').length > 1 && (
            <>
              {(['single', 'side_by_side', 'swipe'] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  class={`as-btn as-btn-sm ${viewMode === m ? 'active' : ''}`}
                  onClick={() => setViewMode(m)}
                >
                  {m === 'single' ? 'Single' : m === 'side_by_side' ? 'Side-by-Side' : 'Swipe'}
                </button>
              ))}
            </>
          )}
          <button type="button" class="as-btn as-btn-sm" onClick={() => void loadList()}>
            {loading ? '…' : '↻ Refresh'}
          </button>
        </div>
      </div>

      <div class={`as-detail-body ${activeIsAudioReview ? 'is-audio-review' : ''}`}>
        <aside class="as-filmstrip">
          {batches.length === 0 ? (
            <div class="as-muted" style="padding:12px;font-size:12px">
              No review drops yet. Send media with <code>studio review create --request batch.json</code>,{' '}
              <code>studio review audio --take a=file.mp3</code>, or{' '}
              <code>studio feed send img.png --title "..."</code>.
            </div>
          ) : (
            batches.map((b) => {
              const isAudioRev = isAudioReviewBatch(b);
              return (
                <button
                  key={b.id}
                  type="button"
                  class={`as-film-item ${b.id === activeBatch?.id ? 'active' : ''}`}
                  onClick={() => onSelectBatch(b.id)}
                >
                  <span class="as-film-thumb">
                    {isAudioRev ? (
                      '🎵'
                    ) : b.thumbKind === 'image' && b.thumbName ? (
                      <img src={batchMediaUrl(b.id, b.thumbName)} alt={b.title} loading="lazy" />
                    ) : (
                      itemGlyph(b.thumbKind || 'file')
                    )}
                  </span>
                  <span style="min-width:0;flex:1">
                    <div class="as-film-name">{b.title}</div>
                    <div class="as-muted as-mono" style="font-size:10px">
                      {b.project || 'hub'} · {b.itemCount ?? 0}f · {b.status}
                      {(b.goodCount ?? 0) > 0 ? ` · ✓${b.goodCount}` : ''}
                      {(b.badCount ?? 0) > 0 ? ` · !${b.badCount}` : ''}
                      {(b.noteCount ?? 0) > 0 ? ` · 💬${b.noteCount}` : ''}
                    </div>
                  </span>
                </button>
              );
            })
          )}
        </aside>

        <div class={`as-stage-wrap ${activeIsAudioReview ? 'as-stage-audio-review' : ''}`}>
          {!activeBatch || (!activeItem && !activeIsAudioReview) ? (
            <div class="as-stage-viewport">
              <div class="as-muted">Select a review batch or media drop on the left.</div>
            </div>
          ) : (
            <>
              <div class="as-stage-head">
                <div style="min-width:0">
                  <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                    <strong>{activeBatch.title}</strong>
                    <span class="as-pill as-pill-muted as-mono">{activeBatch.id}</span>
                    {activeBatch.project && <span class="as-pill as-pill-gold">{activeBatch.project}</span>}
                    <span class={`as-pill ${activeBatch.status === 'approved' ? 'as-pill-ok' : activeBatch.status === 'needs-fix' ? 'as-pill-err' : 'as-pill-muted'}`}>
                      {activeBatch.status}
                    </span>
                  </div>
                </div>
                <div class="as-btn-row" style="flex-shrink:0">
                  {activeIsAudioReview && (
                    <a
                      class="as-btn as-btn-sm as-btn-primary"
                      href={`/listen/${encodeURIComponent(activeBatch.id)}`}
                      target="_blank"
                      rel="noreferrer"
                      title="Open dedicated listening room (compact / sidebar-friendly)"
                    >
                      Open dedicated view ↗
                    </a>
                  )}
                  {(['open', 'approved', 'needs-fix', 'archived'] as const).map((st) => (
                    <button
                      key={st}
                      type="button"
                      class={`as-btn as-btn-sm ${activeBatch.status === st ? 'active' : ''}`}
                      onClick={() => void updateBatchStatus(st)}
                    >
                      {st}
                    </button>
                  ))}
                </div>
              </div>

              {activeIsAudioReview ? (
                <div class="as-audio-review-scroll">
                  {batchDescription && (
                    <div class="as-audio-review-desc">{batchDescription}</div>
                  )}
                  <MusicReviewWorkspace
                    batch={activeBatch}
                    standalone={false}
                    onBatchChange={(updater) => {
                      setActiveBatch((prev) => (prev ? updater(prev) : prev));
                      void loadList();
                    }}
                    onToast={onToast}
                  />
                </div>
              ) : (
              <div class="as-stage-viewport">
                {activeItem!.mediaKind === 'splat' ? (
                  <as-splat-viewer
                    key={`${activeBatch.id}/${activeItem!.name}`}
                    manifest={batchMediaUrl(activeBatch.id, activeItem!.name)}
                    title={activeItem!.name}
                  ></as-splat-viewer>
                ) : activeItem!.mediaKind === 'mesh' ? (
                  <as-mesh-viewer
                    key={`${activeBatch.id}/${activeItem!.name}`}
                    src={batchMediaUrl(activeBatch.id, activeItem!.name)}
                  ></as-mesh-viewer>
                ) : activeItem!.mediaKind === 'vdtm' ? (
                  <as-vdtm-viewer
                    key={`${activeBatch.id}/${activeItem!.name}`}
                    src={batchMediaUrl(activeBatch.id, activeItem!.name)}
                  ></as-vdtm-viewer>
                ) : activeItem!.mediaKind === 'video' ? (
                  <as-video-player
                    key={`${activeBatch.id}/${activeItem!.name}`}
                    src={batchMediaUrl(activeBatch.id, activeItem!.name)}
                    loop="true"
                    label={activeItem!.name}
                  ></as-video-player>
                ) : activeItem!.mediaKind === 'audio' ? (
                  <as-audio-bank
                    key={`${activeBatch.id}/${activeItem!.name}`}
                    src={batchMediaUrl(activeBatch.id, activeItem!.name)}
                    label={activeItem!.name}
                  ></as-audio-bank>
                ) : activeItem!.mediaKind === 'image' ? (
                  viewMode !== 'single' && compareItem && compareItem.mediaKind === 'image' ? (
                    <as-image-compare
                      key={`${activeBatch.id}/${activeItem!.name}/${compareItem.name}/${viewMode}`}
                      src={batchMediaUrl(activeBatch.id, activeItem!.name)}
                      compare-src={batchMediaUrl(activeBatch.id, compareItem.name)}
                      mode={viewMode === 'side_by_side' ? 'side-by-side' : viewMode}
                      label={activeItem!.name}
                      compare-label={compareItem.name}
                    ></as-image-compare>
                  ) : (
                    <as-image-compare
                      key={`${activeBatch.id}/${activeItem!.name}`}
                      src={batchMediaUrl(activeBatch.id, activeItem!.name)}
                      label={activeItem!.name}
                    ></as-image-compare>
                  )
                ) : (
                  <div class="as-stage-glyph">
                    📦
                    <a class="as-btn as-btn-primary" href={batchMediaUrl(activeBatch.id, activeItem!.name)} target="_blank" rel="noreferrer">
                      Download {activeItem!.name}
                    </a>
                  </div>
                )}
              </div>
              )}
            </>
          )}
        </div>

        {!activeIsAudioReview && (
        <aside class="as-inspector">
          {activeBatch && batchDescription && (
            <button
              type="button"
              class="as-batch-note-card"
              onClick={() => setNotePopoverOpen(true)}
              title="Click to open full batch notes (Esc to close)"
            >
              <div class="as-batch-note-head">
                <span>Batch Notes</span>
                <span class="as-batch-note-more">{batchSummary.hasMore ? 'Read full ↗' : 'Expand ↗'}</span>
              </div>
              <div class="as-batch-note-preview">{batchSummary.preview}</div>
            </button>
          )}
          {activeItem && activeBatch && (
            <>
              <h3>Item Review ({activeItem.name})</h3>
              <div class="as-btn-row">
                {(['good', 'maybe', 'bad'] as const).map((r, i) => (
                  <button
                    key={r}
                    type="button"
                    title={`Shortcut: ${i + 1}`}
                    class={`as-btn ${activeItem.rating === r ? 'active' : ''}`}
                    onClick={() => void updateItem(activeItem, { rating: activeItem.rating === r ? '' : r })}
                  >
                    {r === 'good' ? '✓ Good' : r === 'maybe' ? '? Maybe' : '! Bad'}{' '}
                    <span class="as-muted as-mono" style="font-size:10px;opacity:0.75">
                      {i + 1}
                    </span>
                  </button>
                ))}
                <button
                  type="button"
                  class={`as-btn ${activeItem.marked ? 'active' : ''}`}
                  onClick={() => void updateItem(activeItem, { marked: !activeItem.marked })}
                >
                  {activeItem.marked ? '★' : '☆'}
                </button>
              </div>
              <textarea
                class="as-textarea"
                rows={3}
                value={noteDraft}
                onInput={(e) => setNoteDraft((e.target as HTMLTextAreaElement).value)}
                placeholder="Notes or fix instructions read back by `studio review show`…"
              />
              <button
                type="button"
                class="as-btn as-btn-primary"
                onClick={() => void updateItem(activeItem, { note: noteDraft })}
              >
                Save Item Note
              </button>

              {viewMode !== 'single' && items.filter((i) => i.mediaKind === 'image').length > 1 && (
                <label class="as-fx-row">
                  <span>Compare B</span>
                  <select
                    class="as-select"
                    value={compareItemName}
                    onChange={(e) => setCompareItemName((e.target as HTMLSelectElement).value)}
                  >
                    {items
                      .filter((i) => i.mediaKind === 'image')
                      .map((it) => (
                        <option key={it.name} value={it.name}>
                          {it.name}
                        </option>
                      ))}
                  </select>
                </label>
              )}

              <div style="display:flex;align-items:center;justify-content:space-between;gap:8px">
                <h3>Batch Items ({items.length})</h3>
                <span class="as-muted as-mono" style="font-size:10px" title="Keyboard shortcuts: 1/2/3 rate, Arrow keys navigate">
                  1/2/3 · ←→/↑↓
                </span>
              </div>
              <div class="as-paired-list">
                {items.map((it) => (
                  <button
                    key={it.name}
                    ref={(el) => {
                      itemRowRefs.current[it.name] = el;
                    }}
                    type="button"
                    class={`as-paired-row ${it.name === activeItem.name ? 'active' : ''}`}
                    onClick={() => setActiveItemName(it.name)}
                  >
                    <div class="as-paired-thumb">
                      {it.mediaKind === 'image' ? (
                        <img src={batchMediaUrl(activeBatch.id, it.name)} alt={it.name} loading="lazy" />
                      ) : (
                        <span>{itemGlyph(it.mediaKind)}</span>
                      )}
                    </div>
                    <div class="as-paired-info">
                      <div class="as-paired-name">{it.name}</div>
                      <div class="as-paired-sub">
                        {it.mediaKind} · {it.rating ? `rating:${it.rating}` : 'unrated'}
                        {it.marked ? ' · ★' : ''}
                      </div>
                    </div>
                  </button>
                ))}
              </div>
            </>
          )}
        </aside>
        )}
      </div>

      {notePopoverOpen && activeBatch && batchDescription && (
        <div
          class="as-note-popover-bg"
          role="dialog"
          aria-modal="true"
          aria-label={`Batch notes for ${activeBatch.title}`}
          onClick={() => setNotePopoverOpen(false)}
        >
          <div class="as-note-popover" onClick={(e) => e.stopPropagation()}>
            <div class="as-note-popover-head">
              <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0">
                <strong>{activeBatch.title}</strong>
                <span class="as-pill as-pill-muted as-mono">{activeBatch.id}</span>
                {activeBatch.project && <span class="as-pill as-pill-gold">{activeBatch.project}</span>}
              </div>
              <button
                type="button"
                class="as-btn as-btn-sm"
                onClick={() => setNotePopoverOpen(false)}
                title="Close (Esc)"
              >
                ✕ Close <span class="as-muted as-mono" style="font-size:10px;opacity:0.75">Esc</span>
              </button>
            </div>
            <div class="as-note-popover-body">{batchDescription}</div>
          </div>
        </div>
      )}
    </div>
  );
}
