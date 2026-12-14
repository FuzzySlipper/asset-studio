import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { AsPrefabEditorElement, PrefabSpec } from '@asset-studio/editors';
import { apiBase, apiJson } from './api.js';

interface PropSheetEntry {
  type: 'asset';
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

type PackEntry = Record<string, unknown> & { type?: string; id?: string };

export function PrefabStudioView({
  projectId,
  initialId,
  onToast,
}: {
  projectId: string;
  initialId?: string;
  onToast: (msg: string) => void;
}) {
  const [allEntries, setAllEntries] = useState<PackEntry[]>([]);
  const [selectedPrefabId, setSelectedPrefabId] = useState<string>('');
  const [selectedSheetId, setSelectedSheetId] = useState<string>('');
  const [mode, setMode] = useState<'prefabs' | 'sheets'>('prefabs');
  const [saving, setSaving] = useState<boolean>(false);

  const editorHostRef = useRef<AsPrefabEditorElement | null>(null);

  const prefabs = useMemo(
    () => allEntries.filter((e): e is PrefabSpec => e.type === 'prefab' && typeof e.id === 'string'),
    [allEntries],
  );
  const sheets = useMemo(
    () => allEntries.filter((e): e is PropSheetEntry => e.type === 'asset' && typeof e.id === 'string' && typeof e.file === 'string'),
    [allEntries],
  );

  const sheetFileMap = useMemo(() => {
    const map: Record<string, string> = {};
    for (const s of sheets) {
      map[s.id] = s.file;
    }
    return map;
  }, [sheets]);

  const resolveAssetUrl = useMemo(() => {
    return (refOrPath: string): string | null => {
      const trimmed = refOrPath.trim();
      if (!trimmed) return null;
      if (trimmed.startsWith('http://') || trimmed.startsWith('https://') || trimmed.startsWith('/')) {
        return trimmed;
      }
      // Strip optional "module:" qualifier and check logical sheet IDs first
      const shortId = trimmed.includes(':') ? trimmed.split(':').pop()! : trimmed;
      if (sheetFileMap[shortId]) {
        return `${apiBase(projectId)}/media/runtime/${sheetFileMap[shortId]}`;
      }
      return `${apiBase(projectId)}/media/runtime/${trimmed}`;
    };
  }, [projectId, sheetFileMap]);

  const load = async () => {
    try {
      const res = await apiJson<{ data?: PackEntry[] }>(`${apiBase(projectId)}/packs?path=prefabs.json`);
      const list = Array.isArray(res.data) ? res.data : [];
      setAllEntries(list);

      const loadedPrefabs = list.filter((e) => e.type === 'prefab' && typeof e.id === 'string');
      const loadedSheets = list.filter((e) => e.type === 'asset' && typeof e.id === 'string' && typeof e.file === 'string');

      if (loadedPrefabs.length > 0) {
        const want = initialId && loadedPrefabs.some((p) => p.id === initialId) ? initialId : '';
        setSelectedPrefabId((prev) => (want || (loadedPrefabs.some((p) => p.id === prev) ? prev : String(loadedPrefabs[0].id))));
        setMode('prefabs');
      } else {
        setSelectedPrefabId('');
        if (loadedSheets.length > 0) {
          setMode('sheets');
        }
      }

      if (loadedSheets.length > 0) {
        const wantSheet = initialId && loadedSheets.some((s) => s.id === initialId) ? initialId : '';
        if (wantSheet && !loadedPrefabs.some((p) => p.id === initialId)) {
          setMode('sheets');
        }
        setSelectedSheetId((prev) => (wantSheet || (loadedSheets.some((s) => s.id === prev) ? prev : String(loadedSheets[0].id))));
      } else {
        setSelectedSheetId('');
      }
    } catch {
      setAllEntries([]);
    }
  };

  useEffect(() => {
    setSelectedPrefabId(initialId ?? '');
    setSelectedSheetId(initialId ?? '');
    void load();
  }, [projectId, initialId]);

  const activePrefab = prefabs.find((p) => p.id === selectedPrefabId) ?? null;
  const activeSheet = sheets.find((s) => s.id === selectedSheetId) ?? null;

  const persistEntries = async (nextEntries: PackEntry[], label = 'Saved prefabs.json') => {
    setSaving(true);
    try {
      await apiJson(`${apiBase(projectId)}/packs?path=prefabs.json`, {
        method: 'PUT',
        body: JSON.stringify(nextEntries),
      });
      setAllEntries(nextEntries);
      onToast(label);
    } catch (e) {
      onToast(`Save failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setSaving(false);
    }
  };

  // Sync <as-prefab-editor> value, asset resolver, and as:change / as:save listeners
  useEffect(() => {
    const el = editorHostRef.current;
    if (!el || mode !== 'prefabs' || !activePrefab) return;

    const applyToEditor = () => {
      if (!el.editor) return;
      el.editor.setResolveAssetUrl(resolveAssetUrl);
      el.editor.setValue(activePrefab);
    };
    applyToEditor();
    const raf = requestAnimationFrame(applyToEditor);

    const onChange = (ev: Event) => {
      const updated = (ev as CustomEvent<PrefabSpec>).detail;
      if (!updated) return;
      setAllEntries((prev) => prev.map((entry) => (entry.type === 'prefab' && entry.id === selectedPrefabId ? updated : entry)));
      if (updated.id && updated.id !== selectedPrefabId) {
        setSelectedPrefabId(updated.id);
      }
    };

    const onSave = (ev: Event) => {
      const updated = (ev as CustomEvent<PrefabSpec>).detail;
      if (!updated) return;
      const next = allEntries.map((entry) => (entry.type === 'prefab' && entry.id === selectedPrefabId ? updated : entry));
      void persistEntries(next, `Saved stateful prefab "${updated.id}"`);
    };

    el.addEventListener('as:change', onChange);
    el.addEventListener('as:save', onSave);
    return () => {
      cancelAnimationFrame(raf);
      el.removeEventListener('as:change', onChange);
      el.removeEventListener('as:save', onSave);
    };
  }, [mode, activePrefab?.id, resolveAssetUrl, allEntries]);

  const updateActiveSheet = (patch: Partial<PropSheetEntry>) => {
    setAllEntries((prev) =>
      prev.map((e) => (e.type === 'asset' && e.id === selectedSheetId ? { ...e, ...patch } : e)),
    );
  };

  const addStatefulPrefab = () => {
    const id = `prefab_${prefabs.length + 1}`;
    const firstSheet = sheets[0]?.id;
    const secondSheet = sheets[1]?.id;
    const next: PrefabSpec = {
      type: 'prefab',
      id,
      name: `New Prefab ${prefabs.length + 1}`,
      anchor: 'floor',
      scale: 1.0,
      default_state: 'lit',
      states: [
        {
          id: 'lit',
          label: 'Extinguish',
          sprite: secondSheet || firstSheet,
          fx: [],
          light: { color: '#ff9e42', intensity: 2.0, range: 4.5, offset: [0, 0.72, 0], flicker_speed: 5.5, flicker_amount: 0.18 },
        },
        {
          id: 'unlit',
          label: 'Ignite',
          sprite: firstSheet,
          fx: [],
        },
      ],
    };
    setAllEntries((prev) => [...prev, next]);
    setSelectedPrefabId(id);
    setMode('prefabs');
  };

  const addPropSheet = () => {
    const id = `prop_sheet_${sheets.length + 1}`;
    const next: PropSheetEntry = {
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
    setAllEntries((prev) => [...prev, next]);
    setSelectedSheetId(id);
    setMode('sheets');
  };

  // Detect paired sprite states (e.g. brazier_unlit <-> brazier_lit, shrine_dormant <-> shrine_blessed)
  const stem = activeSheet?.id.split('_')[0] ?? '';
  const stateSiblings = stem ? sheets.filter((e) => e.id.startsWith(stem + '_')) : [];

  const imgUrl = activeSheet ? `${apiBase(projectId)}/media/runtime/${activeSheet.file}` : '';
  const fw = activeSheet?.frame_size?.[0] ?? 128;
  const fh = activeSheet?.frame_size?.[1] ?? 128;
  const ax = activeSheet?.anchor?.[0] ?? Math.round(fw / 2);
  const ay = activeSheet?.anchor?.[1] ?? fh - 3;

  return (
    <div class="as-detail-shell">
      <div class="as-toolbar">
        <div class="as-toolbar-group">
          <strong>🏛 Prefab Studio</strong>
          <button type="button" class={`as-btn as-btn-sm ${mode === 'prefabs' ? 'active' : ''}`} onClick={() => setMode('prefabs')}>
            Stateful Prefabs ({prefabs.length})
          </button>
          <button type="button" class={`as-btn as-btn-sm ${mode === 'sheets' ? 'active' : ''}`} onClick={() => setMode('sheets')}>
            Prop Sprite Sheets ({sheets.length})
          </button>
        </div>
        <div class="as-toolbar-group">
          <button type="button" class="as-btn as-btn-sm" onClick={addStatefulPrefab}>+ New Stateful Prefab</button>
          <button type="button" class="as-btn as-btn-sm" onClick={addPropSheet}>+ New Prop Sheet</button>
          <button type="button" class="as-btn as-btn-sm as-btn-primary" disabled={saving} onClick={() => void persistEntries(allEntries)}>
            {saving ? 'Saving…' : 'Save prefabs.json'}
          </button>
        </div>
      </div>

      {mode === 'prefabs' ? (
        <div class="as-detail-body" style="grid-template-columns:220px minmax(0,1fr)">
          <aside class="as-filmstrip">
            {prefabs.length === 0 ? (
              <div class="as-muted" style="padding:10px;display:flex;flex-direction:column;gap:8px">
                <span>No <code>type: &quot;prefab&quot;</code> definitions in this project&apos;s <code>prefabs.json</code> yet.</span>
                {sheets.length > 0 && (
                  <span>
                    Found {sheets.length} prop sprite sheets — click <strong>+ New Stateful Prefab</strong> to compose states, lights, and FX over them.
                  </span>
                )}
              </div>
            ) : (
              prefabs.map((p) => {
                const previewSprite = p.states?.[0]?.sprite || p.sprite;
                const thumbUrl = previewSprite ? resolveAssetUrl(previewSprite) : null;
                return (
                  <button
                    key={p.id}
                    type="button"
                    class={`as-film-item ${p.id === selectedPrefabId ? 'active' : ''}`}
                    onClick={() => setSelectedPrefabId(p.id)}
                  >
                    <span class="as-film-thumb">
                      {thumbUrl ? <img src={thumbUrl} alt={p.id} /> : '🏛'}
                    </span>
                    <span style="min-width:0;flex:1">
                      <div class="as-film-name">{p.name || p.id}</div>
                      <div class="as-muted as-mono" style="font-size:10px">
                        {p.states?.length ?? 0} states · {p.anchor ?? 'floor'}
                      </div>
                    </span>
                  </button>
                );
              })
            )}
          </aside>

          <div class="as-editor-fill">
            {activePrefab ? (
              <as-prefab-editor ref={editorHostRef}></as-prefab-editor>
            ) : (
              <div class="as-muted" style="padding:24px">
                Select a stateful prefab or click <strong>+ New Stateful Prefab</strong> to launch the 3D Multi-State Composer.
              </div>
            )}
          </div>
        </div>
      ) : (
        <div class="as-detail-body">
          <aside class="as-filmstrip">
            {sheets.length === 0 ? (
              <div class="as-muted" style="padding:10px">No prop sprite sheets found in prefabs.json yet.</div>
            ) : (
              sheets.map((e) => (
                <button
                  key={e.id}
                  type="button"
                  class={`as-film-item ${e.id === selectedSheetId ? 'active' : ''}`}
                  onClick={() => setSelectedSheetId(e.id)}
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
            {activeSheet ? (
              <>
                {stateSiblings.length > 1 && (
                  <div class="as-btn-row">
                    <span class="as-muted">Paired sheets:</span>
                    {stateSiblings.map((s) => (
                      <button
                        key={s.id}
                        type="button"
                        class={`as-btn as-btn-sm ${s.id === activeSheet.id ? 'active' : ''}`}
                        onClick={() => setSelectedSheetId(s.id)}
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
                    updateActiveSheet({ anchor: [Math.max(0, Math.min(fw, nx)), Math.max(0, Math.min(fh, ny))] });
                  }}
                >
                  <img
                    src={imgUrl}
                    alt={activeSheet.id}
                    class={activeSheet.sampling === 'nearest' ? 'sampling-nearest' : 'sampling-linear'}
                    style="width:100%;height:100%;object-fit:contain;pointer-events:none"
                  />
                  <div
                    class="as-crosshair"
                    style={`left:${(ax / fw) * 100}%;top:${(ay / fh) * 100}%`}
                    title={`Anchor [${ax}, ${ay}]`}
                  />
                </div>
                <div class="as-muted as-mono">
                  World Height: {activeSheet.height ?? 0.7}m · Anchor: [{ax}, {ay}] / {fw}×{fh}px · Click sprite to nudge anchor
                </div>
              </>
            ) : (
              <div class="as-muted">Select or create a prop sprite sheet on the left.</div>
            )}
          </div>

          <aside class="as-inspector">
            <h3>Prop Sprite Sheet</h3>
            {activeSheet && (
              <>
                <label class="as-fx-row">
                  <span>ID</span>
                  <input class="as-select" value={activeSheet.id} onInput={(e) => updateActiveSheet({ id: (e.target as HTMLInputElement).value })} />
                </label>
                <label class="as-fx-row">
                  <span>File</span>
                  <input class="as-select" value={activeSheet.file} onInput={(e) => updateActiveSheet({ file: (e.target as HTMLInputElement).value })} />
                </label>
                <label class="as-fx-row">
                  <span>Sampling</span>
                  <select class="as-select" value={activeSheet.sampling ?? 'linear'} onChange={(e) => updateActiveSheet({ sampling: (e.target as HTMLSelectElement).value as 'linear' | 'nearest' })}>
                    <option value="linear">linear</option>
                    <option value="nearest">nearest (pixel)</option>
                  </select>
                </label>
                <label class="as-fx-row">
                  <span>Faces</span>
                  <select class="as-select" value={activeSheet.faces ?? 'right'} onChange={(e) => updateActiveSheet({ faces: (e.target as HTMLSelectElement).value as 'left' | 'right' })}>
                    <option value="right">right</option>
                    <option value="left">left</option>
                  </select>
                </label>
                <label class="as-fx-range">
                  <span>Height (m)</span>
                  <input
                    type="range" min={0.2} max={2.5} step={0.02} value={activeSheet.height ?? 0.7}
                    onInput={(e) => updateActiveSheet({ height: Number(Number((e.target as HTMLInputElement).value).toFixed(2)) })}
                  />
                  <span class="as-mono">{(activeSheet.height ?? 0.7).toFixed(2)}m</span>
                </label>
                <label class="as-fx-range">
                  <span>Anchor X</span>
                  <input
                    type="range" min={0} max={fw} step={1} value={ax}
                    onInput={(e) => updateActiveSheet({ anchor: [Number((e.target as HTMLInputElement).value), ay] })}
                  />
                  <span class="as-mono">{ax}</span>
                </label>
                <label class="as-fx-range">
                  <span>Anchor Y</span>
                  <input
                    type="range" min={0} max={fh} step={1} value={ay}
                    onInput={(e) => updateActiveSheet({ anchor: [ax, Number((e.target as HTMLInputElement).value)] })}
                  />
                  <span class="as-mono">{ay}</span>
                </label>
                <pre class="as-log-box" style="max-height:180px">{JSON.stringify(activeSheet, null, 2)}</pre>
              </>
            )}
          </aside>
        </div>
      )}
    </div>
  );
}
