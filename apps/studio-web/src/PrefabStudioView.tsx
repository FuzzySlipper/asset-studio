import { useEffect, useState } from 'preact/hooks';
import { apiBase, apiJson } from './api.js';

interface PrefabEntry {
  type?: string;
  id: string;
  media?: string;
  sampling?: 'linear' | 'nearest';
  file: string;
  frame_size?: [number, number];
  frame_count?: number;
  faces?: 'left' | 'right';
  anchor?: [number, number];
  height?: number;
  animations?: Record<string, { frames: number[]; fps: number; loop: boolean }>;
  [key: string]: unknown;
}

export function PrefabStudioView({
  projectId,
  onToast,
}: {
  projectId: string;
  onToast: (msg: string) => void;
}) {
  const [entries, setEntries] = useState<PrefabEntry[]>([]);
  const [selectedId, setSelectedId] = useState<string>('');
  const [mode, setMode] = useState<'pack' | 'composer'>('pack');
  const [saving, setSaving] = useState<boolean>(false);

  const load = async () => {
    try {
      const res = await apiJson<{ data?: PrefabEntry[] }>(`${apiBase(projectId)}/packs?path=prefabs.json`);
      const list = Array.isArray(res.data) ? res.data : [];
      setEntries(list);
      if (list.length > 0 && !list.some((e) => e.id === selectedId)) {
        setSelectedId(list[0].id);
      }
    } catch {
      setEntries([]);
    }
  };

  useEffect(() => {
    setSelectedId('');
    void load();
  }, [projectId]);

  const active = entries.find((e) => e.id === selectedId) ?? null;

  const updateActive = (patch: Partial<PrefabEntry>) => {
    setEntries((prev) => prev.map((e) => (e.id === selectedId ? { ...e, ...patch } : e)));
  };

  const savePack = async () => {
    setSaving(true);
    try {
      await apiJson(`${apiBase(projectId)}/packs?path=prefabs.json`, {
        method: 'PUT',
        body: JSON.stringify(entries),
      });
      onToast('Saved prefabs.json');
    } catch (e) {
      onToast(`Save failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setSaving(false);
    }
  };

  const addPrefab = () => {
    const id = `prefab_${entries.length + 1}`;
    const next: PrefabEntry = {
      type: 'asset',
      id,
      media: 'sheet',
      sampling: 'linear',
      file: `prefabs/${id}.png`,
      frame_size: [128, 128],
      frame_count: 1,
      faces: 'right',
      anchor: [64, 124],
      height: 0.75,
      animations: { idle: { frames: [0], fps: 1, loop: true } },
    };
    setEntries((prev) => [...prev, next]);
    setSelectedId(id);
  };

  // Detect paired states (e.g. brazier_unlit <-> brazier_lit, shrine_dormant <-> shrine_blessed)
  const stem = active?.id.split('_')[0] ?? '';
  const stateSiblings = stem ? entries.filter((e) => e.id.startsWith(stem + '_')) : [];

  const imgUrl = active ? `${apiBase(projectId)}/media/runtime/${active.file}` : '';
  const fw = active?.frame_size?.[0] ?? 128;
  const fh = active?.frame_size?.[1] ?? 128;
  const ax = active?.anchor?.[0] ?? Math.round(fw / 2);
  const ay = active?.anchor?.[1] ?? fh - 3;

  return (
    <div class="as-detail-shell">
      <div class="as-toolbar">
        <div class="as-toolbar-group">
          <strong>🏛 Prefab Studio</strong>
          <span class="as-pill as-pill-gold">{entries.length} prefabs</span>
          <button type="button" class={`as-btn as-btn-sm ${mode === 'pack' ? 'active' : ''}`} onClick={() => setMode('pack')}>
            Module prefabs.json
          </button>
          <button type="button" class={`as-btn as-btn-sm ${mode === 'composer' ? 'active' : ''}`} onClick={() => setMode('composer')}>
            Multi-State Composer
          </button>
        </div>
        <div class="as-toolbar-group">
          <button type="button" class="as-btn as-btn-sm" onClick={addPrefab}>+ New Prefab</button>
          <button type="button" class="as-btn as-btn-sm as-btn-primary" disabled={saving} onClick={() => void savePack()}>
            {saving ? 'Saving…' : 'Save prefabs.json'}
          </button>
        </div>
      </div>

      {mode === 'composer' ? (
        <div class="as-editor-fill">
          <as-prefab-editor></as-prefab-editor>
        </div>
      ) : (
        <div class="as-detail-body">
          <aside class="as-filmstrip">
            {entries.length === 0 ? (
              <div class="as-muted" style="padding:10px">No prefabs.json entries found in this project yet.</div>
            ) : (
              entries.map((e) => (
                <button
                  key={e.id}
                  type="button"
                  class={`as-film-item ${e.id === selectedId ? 'active' : ''}`}
                  onClick={() => setSelectedId(e.id)}
                >
                  <span class="as-film-thumb">
                    <img src={`${apiBase(projectId)}/media/runtime/${e.file}`} alt={e.id} class={e.sampling === 'nearest' ? 'sampling-nearest' : 'sampling-linear'} />
                  </span>
                  <span style="min-width:0;flex:1">
                    <div class="as-film-name">{e.id}</div>
                    <div class="as-muted as-mono" style="font-size:10px">{e.height ?? 0.7}m · {e.faces ?? 'right'}</div>
                  </span>
                </button>
              ))
            )}
          </aside>

          <div class="as-stage-wrap" style="flex-direction:column;gap:14px;padding:18px">
            {active ? (
              <>
                {stateSiblings.length > 1 && (
                  <div class="as-btn-row">
                    <span class="as-muted">State toggle:</span>
                    {stateSiblings.map((s) => (
                      <button
                        key={s.id}
                        type="button"
                        class={`as-btn as-btn-sm ${s.id === active.id ? 'active' : ''}`}
                        onClick={() => setSelectedId(s.id)}
                      >
                        {s.id}
                      </button>
                    ))}
                  </div>
                )}
                <div
                  class="as-anchor-stage"
                  title="Click to move anchor point"
                  onClick={(ev) => {
                    const rect = (ev.currentTarget as HTMLDivElement).getBoundingClientRect();
                    const nx = Math.round(((ev.clientX - rect.left) / rect.width) * fw);
                    const ny = Math.round(((ev.clientY - rect.top) / rect.height) * fh);
                    updateActive({ anchor: [Math.max(0, Math.min(fw, nx)), Math.max(0, Math.min(fh, ny))] });
                  }}
                >
                  <img
                    src={imgUrl}
                    alt={active.id}
                    class={active.sampling === 'nearest' ? 'sampling-nearest' : 'sampling-linear'}
                    style="width:100%;height:100%;object-fit:contain;pointer-events:none"
                  />
                  <div
                    class="as-crosshair"
                    style={`left:${(ax / fw) * 100}%;top:${(ay / fh) * 100}%`}
                    title={`Anchor [${ax}, ${ay}]`}
                  />
                </div>
                <div class="as-muted as-mono">
                  World Height: {active.height ?? 0.7}m · Anchor: [{ax}, {ay}] / {fw}×{fh}px · Click sprite to nudge anchor
                </div>
              </>
            ) : (
              <div class="as-muted">Select or create a prefab on the left.</div>
            )}
          </div>

          <aside class="as-inspector">
            <h3>Prefab Definition</h3>
            {active && (
              <>
                <label class="as-fx-row">
                  <span>ID</span>
                  <input class="as-select" value={active.id} onInput={(e) => updateActive({ id: (e.target as HTMLInputElement).value })} />
                </label>
                <label class="as-fx-row">
                  <span>File</span>
                  <input class="as-select" value={active.file} onInput={(e) => updateActive({ file: (e.target as HTMLInputElement).value })} />
                </label>
                <label class="as-fx-row">
                  <span>Sampling</span>
                  <select class="as-select" value={active.sampling ?? 'linear'} onChange={(e) => updateActive({ sampling: (e.target as HTMLSelectElement).value as 'linear' | 'nearest' })}>
                    <option value="linear">linear</option>
                    <option value="nearest">nearest (pixel)</option>
                  </select>
                </label>
                <label class="as-fx-row">
                  <span>Faces</span>
                  <select class="as-select" value={active.faces ?? 'right'} onChange={(e) => updateActive({ faces: (e.target as HTMLSelectElement).value as 'left' | 'right' })}>
                    <option value="right">right</option>
                    <option value="left">left</option>
                  </select>
                </label>
                <label class="as-fx-range">
                  <span>Height (m)</span>
                  <input
                    type="range" min={0.2} max={2.5} step={0.02} value={active.height ?? 0.7}
                    onInput={(e) => updateActive({ height: Number(Number((e.target as HTMLInputElement).value).toFixed(2)) })}
                  />
                  <span class="as-mono">{(active.height ?? 0.7).toFixed(2)}m</span>
                </label>
                <label class="as-fx-range">
                  <span>Anchor X</span>
                  <input
                    type="range" min={0} max={fw} step={1} value={ax}
                    onInput={(e) => updateActive({ anchor: [Number((e.target as HTMLInputElement).value), ay] })}
                  />
                  <span class="as-mono">{ax}</span>
                </label>
                <label class="as-fx-range">
                  <span>Anchor Y</span>
                  <input
                    type="range" min={0} max={fh} step={1} value={ay}
                    onInput={(e) => updateActive({ anchor: [ax, Number((e.target as HTMLInputElement).value)] })}
                  />
                  <span class="as-mono">{ay}</span>
                </label>
                <pre class="as-log-box" style="max-height:180px">{JSON.stringify(active, null, 2)}</pre>
              </>
            )}
          </aside>
        </div>
      )}
    </div>
  );
}
