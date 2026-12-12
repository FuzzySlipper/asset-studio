import { useEffect, useState } from 'preact/hooks';
import { apiJson, type ReviewBatch } from './api.js';
import { isAudioReviewBatch, MusicReviewWorkspace } from './MusicReviewWorkspace.js';

export function ListenPage({ batchId }: { batchId: string }) {
  const [batch, setBatch] = useState<ReviewBatch | null>(null);
  const [feedUrl, setFeedUrl] = useState<string>('/?tab=feed');
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string>('');
  const [toast, setToast] = useState<string>('');

  const showToast = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast((cur) => (cur === msg ? '' : cur)), 2400);
  };

  useEffect(() => {
    document.documentElement.classList.add('as-listen-doc');
    document.body.classList.add('as-listen-doc');
    return () => {
      document.documentElement.classList.remove('as-listen-doc');
      document.body.classList.remove('as-listen-doc');
    };
  }, []);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError('');
    void apiJson<{ batch: ReviewBatch; feedUrl?: string }>(`/api/v1/review-batches/${encodeURIComponent(batchId)}`)
      .then((res) => {
        if (!active) return;
        setBatch(res.batch);
        if (res.batch.title) {
          document.title = `${res.batch.title} · Asset Studio`;
        }
        if (res.batch.project) {
          setFeedUrl(`/?p=${encodeURIComponent(res.batch.project)}&tab=feed&batch=${encodeURIComponent(res.batch.id)}`);
        } else {
          setFeedUrl(`/?tab=feed&batch=${encodeURIComponent(res.batch.id)}`);
        }
      })
      .catch((err) => {
        if (!active) return;
        setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [batchId]);

  const updateStatus = async (status: ReviewBatch['status']) => {
    if (!batch) return;
    try {
      await apiJson(`/api/v1/review-batches/${encodeURIComponent(batch.id)}`, {
        method: 'PUT',
        body: JSON.stringify({ status }),
      });
      setBatch((prev) => (prev ? { ...prev, status } : prev));
      showToast(`Marked ${status}`);
    } catch (err) {
      showToast(`Status failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  return (
    <div class="as-listen-page">
      <header class="as-listen-header">
        <div class="as-listen-toprow">
          <a class="as-btn as-btn-sm" href={feedUrl} title="Open inside full Asset Studio Hub Feed">
            ← Hub Feed
          </a>
          <div class="as-listen-pills">
            {batch?.project && <span class="as-pill as-pill-gold">{batch.project}</span>}
            {batch && <span class="as-pill as-pill-muted as-mono">{batch.id}</span>}
          </div>
        </div>

        {batch && (
          <div class="as-listen-title-row">
            <h1 class="as-listen-title">{batch.title}</h1>
            <div class="as-btn-row" style="flex-shrink:0">
              {(['open', 'approved', 'needs-fix', 'archived'] as const).map((st) => (
                <button
                  key={st}
                  type="button"
                  class={`as-btn as-btn-sm ${batch.status === st ? 'active' : ''}`}
                  onClick={() => void updateStatus(st)}
                >
                  {st}
                </button>
              ))}
            </div>
          </div>
        )}

        {batch?.description && <p class="as-listen-desc">{batch.description}</p>}
      </header>

      <main class="as-listen-main">
        {loading ? (
          <div class="as-muted" style="padding:24px;text-align:center">Loading listening room…</div>
        ) : error ? (
          <div class="as-panel" style="padding:18px">
            <strong style="color:var(--red)">Could not load listening room</strong>
            <div class="as-muted as-mono" style="margin-top:6px">{error}</div>
          </div>
        ) : batch && isAudioReviewBatch(batch) ? (
          <MusicReviewWorkspace
            batch={batch}
            standalone={true}
            onBatchChange={(updater) => setBatch((prev) => (prev ? updater(prev) : prev))}
            onToast={showToast}
          />
        ) : batch ? (
          <div class="as-panel" style="padding:18px">
            <div>This batch is not an audio comparison review.</div>
            <div style="margin-top:10px">
              <a class="as-btn as-btn-primary" href={feedUrl}>Open in Hub Feed</a>
            </div>
          </div>
        ) : null}
      </main>

      {toast && <div class="as-toast">{toast}</div>}
    </div>
  );
}
