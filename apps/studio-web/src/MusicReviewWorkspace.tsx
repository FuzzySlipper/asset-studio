import { useEffect, useMemo, useRef } from 'preact/hooks';
import {
  buildAudioShareParams,
  parseAudioShareParams,
  type AsAudioCompareElement,
  type AudioCompareConfig,
  type AudioCompareGroup,
  type AudioCompareRating,
  type AudioCompareState,
} from '@asset-studio/viewer-media';
import { apiJson, type ReviewBatch, type ReviewBatchItem, type ReviewBatchNote } from './api.js';

interface StoredAudioTake {
  id: string;
  label?: string;
  file: string;
  originalFile?: string;
  origin?: number;
  duration: number;
  gain?: number;
  gainDb?: number;
  lufs?: number;
  truePeakDb?: number;
  transcoded?: boolean;
  note?: string;
}

interface StoredAudioGroup {
  id: string;
  title?: string;
  question?: string;
  levels?: 'preserve' | 'match';
  origin?: number;
  loop?: { start: number; end: number } | null;
  commonRange?: { start: number; end: number } | null;
  playableRange?: { start: number; end: number };
  marks?: Array<{ at: number; label: string }>;
  takes: StoredAudioTake[];
  warnings?: string[];
}

interface StoredAudioReview {
  version?: number;
  groups?: StoredAudioGroup[];
}

export function getAudioReviewMeta(batch: ReviewBatch | null | undefined): StoredAudioReview | null {
  if (!batch?.metadata) return null;
  const raw = batch.metadata['audioReview'];
  if (!raw || typeof raw !== 'object') return null;
  const meta = raw as StoredAudioReview;
  if (!Array.isArray(meta.groups) || meta.groups.length === 0) return null;
  return meta;
}

export function isAudioReviewBatch(batch: ReviewBatch | null | undefined): boolean {
  return getAudioReviewMeta(batch) !== null;
}

function batchMediaUrl(batchId: string, name: string): string {
  return `/api/v1/review-batches/${encodeURIComponent(batchId)}/media/${encodeURIComponent(name)}`;
}

function buildCompareConfig(batch: ReviewBatch, meta: StoredAudioReview): AudioCompareConfig {
  const groups: AudioCompareGroup[] = (meta.groups ?? []).map((g) => {
    const takes = (g.takes ?? []).map((tk) => ({
      id: tk.id,
      label: tk.label || tk.id,
      src: batchMediaUrl(batch.id, tk.file),
      itemName: tk.file,
      originalFile: tk.originalFile,
      origin: typeof tk.origin === 'number' ? tk.origin : typeof g.origin === 'number' ? g.origin : 0,
      duration: typeof tk.duration === 'number' ? tk.duration : 0,
      gain: typeof tk.gain === 'number' && tk.gain > 0 ? tk.gain : 1.0,
      gainDb: tk.gainDb,
      lufs: tk.lufs,
      truePeakDb: tk.truePeakDb,
      transcoded: tk.transcoded,
      note: tk.note,
    }));

    let playableRange = g.playableRange;
    if (!playableRange) {
      let minS = Infinity;
      let maxE = 0;
      for (const tk of takes) {
        if (tk.origin < minS) minS = tk.origin;
        if (tk.origin + tk.duration > maxE) maxE = tk.origin + tk.duration;
      }
      playableRange = { start: Number.isFinite(minS) ? minS : 0, end: Math.max(maxE, 0.1) };
    }

    return {
      id: g.id,
      title: g.title || g.id,
      question: g.question,
      levels: g.levels === 'match' ? 'match' : 'preserve',
      origin: typeof g.origin === 'number' ? g.origin : 0,
      loop: g.loop ?? null,
      commonRange: g.commonRange ?? null,
      playableRange,
      marks: g.marks ?? [],
      takes,
      warnings: g.warnings ?? [],
    };
  });

  return {
    title: batch.title,
    description: batch.description,
    groups,
  };
}

export function MusicReviewWorkspace({
  batch,
  standalone = false,
  onBatchChange,
  onToast,
}: {
  batch: ReviewBatch;
  standalone?: boolean;
  onBatchChange: (updater: (prev: ReviewBatch) => ReviewBatch) => void;
  onToast: (msg: string) => void;
}) {
  const playerRef = useRef<AsAudioCompareElement | null>(null);
  const meta = useMemo(() => getAudioReviewMeta(batch), [batch]);

  const compareConfig = useMemo(() => {
    if (!meta) return null;
    return buildCompareConfig(batch, meta);
  }, [batch.id, batch.title, batch.description, meta]);

  const ratingsMap = useMemo<Record<string, AudioCompareRating>>(() => {
    const out: Record<string, AudioCompareRating> = {};
    for (const it of batch.items ?? []) {
      out[it.name] = { rating: it.rating ?? '', marked: Boolean(it.marked) };
    }
    return out;
  }, [batch.items]);

  const shareBaseUrl = useMemo(() => {
    const origin = typeof window !== 'undefined' ? window.location.origin : '';
    return `${origin}/listen/${encodeURIComponent(batch.id)}`;
  }, [batch.id]);

  // Apply config + initial URL deep-link params when batch changes
  useEffect(() => {
    const el = playerRef.current;
    if (!el || !compareConfig) return;
    el.shareBaseUrl = shareBaseUrl;
    if (standalone && typeof window !== 'undefined') {
      const parsed = parseAudioShareParams(window.location.search);
      if (Object.keys(parsed).length > 0) {
        el.initialState = parsed;
      } else {
        el.initialState = null;
      }
    } else {
      el.initialState = null;
    }
    el.config = compareConfig;
  }, [compareConfig, shareBaseUrl, standalone]);

  // Keep notes & ratings synced into the Web Component without resetting audio playback
  useEffect(() => {
    const el = playerRef.current;
    if (!el) return;
    el.notes = batch.notes ?? [];
  }, [batch.notes]);

  useEffect(() => {
    const el = playerRef.current;
    if (!el) return;
    el.ratings = ratingsMap;
  }, [ratingsMap]);

  // Bind custom events from <as-audio-compare>
  useEffect(() => {
    const el = playerRef.current;
    if (!el) return;

    const onNoteAdd = async (ev: Event) => {
      const detail = (ev as CustomEvent<{
        groupId: string;
        takeId: string;
        itemName: string;
        songTime: number;
        loopStart: number | null;
        loopEnd: number | null;
        text: string;
      }>).detail;
      if (!detail || !detail.text?.trim()) return;
      try {
        const created = await apiJson<ReviewBatchNote>(
          `/api/v1/review-batches/${encodeURIComponent(batch.id)}/notes`,
          {
            method: 'POST',
            body: JSON.stringify(detail),
          },
        );
        onBatchChange((prev) => ({
          ...prev,
          notes: [...(prev.notes ?? []), created],
        }));
        onToast('Saved timed note');
      } catch (err) {
        onToast(`Save note failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    };

    const onNoteDelete = async (ev: Event) => {
      const detail = (ev as CustomEvent<{ noteId: string }>).detail;
      if (!detail?.noteId) return;
      try {
        await apiJson(
          `/api/v1/review-batches/${encodeURIComponent(batch.id)}/notes/${encodeURIComponent(detail.noteId)}`,
          { method: 'DELETE' },
        );
        onBatchChange((prev) => ({
          ...prev,
          notes: (prev.notes ?? []).filter((n) => n.id !== detail.noteId),
        }));
        onToast('Deleted note');
      } catch (err) {
        onToast(`Delete note failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    };

    const onRate = async (ev: Event) => {
      const detail = (ev as CustomEvent<{
        itemName: string;
        rating?: string;
        marked?: boolean;
      }>).detail;
      if (!detail?.itemName) return;
      const patch: { rating?: string; marked?: boolean } = {};
      if (detail.rating !== undefined) patch.rating = detail.rating;
      if (detail.marked !== undefined) patch.marked = detail.marked;
      try {
        const updated = await apiJson<ReviewBatchItem>(
          `/api/v1/review-batches/${encodeURIComponent(batch.id)}/items/${encodeURIComponent(detail.itemName)}`,
          {
            method: 'PUT',
            body: JSON.stringify(patch),
          },
        );
        onBatchChange((prev) => ({
          ...prev,
          items: (prev.items ?? []).map((it) => (it.name === updated.name ? updated : it)),
        }));
        onToast(`Updated rating for ${updated.name}`);
      } catch (err) {
        onToast(`Rating update failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    };

    const onCopyLink = (ev: Event) => {
      const detail = (ev as CustomEvent<{ url: string; copied: boolean }>).detail;
      if (detail?.copied) {
        onToast('Copied listening link');
      }
    };

    const onState = (ev: Event) => {
      if (!standalone || typeof window === 'undefined') return;
      const st = (ev as CustomEvent<AudioCompareState>).detail;
      if (!st) return;
      const params = buildAudioShareParams(st);
      const nextUrl = `${window.location.pathname}?${params.toString()}`;
      if (window.location.protocol !== 'blob:' && nextUrl !== window.location.pathname + window.location.search) {
        try {
          window.history.replaceState(null, '', nextUrl);
        } catch {
          // Ignore SecurityError in embedded frames.
        }
      }
    };

    el.addEventListener('as-audio-note-add', onNoteAdd);
    el.addEventListener('as-audio-note-delete', onNoteDelete);
    el.addEventListener('as-audio-rate', onRate);
    el.addEventListener('as-audio-copy-link', onCopyLink);
    el.addEventListener('as-audio-state', onState);
    return () => {
      el.removeEventListener('as-audio-note-add', onNoteAdd);
      el.removeEventListener('as-audio-note-delete', onNoteDelete);
      el.removeEventListener('as-audio-rate', onRate);
      el.removeEventListener('as-audio-copy-link', onCopyLink);
      el.removeEventListener('as-audio-state', onState);
    };
  }, [batch.id, standalone, onBatchChange, onToast]);

  if (!compareConfig) {
    return <div class="as-muted" style="padding:16px">This batch has no audioReview metadata.</div>;
  }

  return (
    <div class={`as-music-workspace ${standalone ? 'is-standalone' : ''}`}>
      <as-audio-compare ref={playerRef}></as-audio-compare>
    </div>
  );
}
