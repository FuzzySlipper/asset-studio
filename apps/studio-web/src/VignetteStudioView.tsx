import { useEffect, useState } from 'preact/hooks';
import { apiBase, apiJson } from './api.js';

interface VignetteLayer {
  asset: string;
  depth?: number;
  zoom_from?: number;
  zoom_to?: number;
  pan_from?: [number, number];
  pan_to?: [number, number];
  opacity_from?: number;
  opacity_to?: number;
  delay?: number;
  blend?: string;
  easing?: string;
  fit?: string;
}

interface VignetteDef {
  type: 'vignette';
  id: string;
  name?: string;
  duration?: number;
  loop?: boolean;
  fade_in?: number;
  fallback?: string;
  fx?: string[];
  layers: VignetteLayer[];
}

function easeVal(t: number, mode?: string): number {
  const clamped = Math.max(0, Math.min(1, t));
  if (mode === 'ease_in_out') {
    return clamped < 0.5 ? 2 * clamped * clamped : 1 - Math.pow(-2 * clamped + 2, 2) / 2;
  }
  if (mode === 'ease_out') {
    return 1 - (1 - clamped) * (1 - clamped);
  }
  return clamped;
}

export function VignetteStudioView({
  projectId,
  initialId,
  onToast,
}: {
  projectId: string;
  initialId?: string;
  onToast: (msg: string) => void;
}) {
  const [rawPack, setRawPack] = useState<Array<Record<string, unknown>>>([]);
  const [selectedId, setSelectedId] = useState<string>('');
  const [activeLayerIdx, setActiveLayerIdx] = useState<number>(0);
  const [playing, setPlaying] = useState<boolean>(true);
  const [progress, setProgress] = useState<number>(0);
  const [saving, setSaving] = useState<boolean>(false);

  const load = async () => {
    if (!projectId) return;
    try {
      const res = await apiJson<{ data?: Array<Record<string, unknown>> }>(`${apiBase(projectId)}/packs?path=vignettes.json`);
      const arr = Array.isArray(res.data) ? res.data : [];
      setRawPack(arr);
      const wanted = initialId && arr.find((x) => x.type === 'vignette' && x.id === initialId);
      const first = wanted || arr.find((x) => x.type === 'vignette');
      if (first && typeof first.id === 'string') setSelectedId(first.id);
    } catch {
      setRawPack([]);
    }
  };

  useEffect(() => {
    setSelectedId(initialId ?? '');
    if (!projectId) return;
    void load();
  }, [projectId, initialId]);

  const assetFileMap: Record<string, string> = {};
  const vignettes: VignetteDef[] = [];
  for (const item of rawPack) {
    if (item.type === 'asset' && typeof item.id === 'string' && typeof item.file === 'string') {
      assetFileMap[item.id] = item.file;
    } else if (item.type === 'vignette' && typeof item.id === 'string') {
      vignettes.push(item as unknown as VignetteDef);
    }
  }
  const active = vignettes.find((v) => v.id === selectedId) ?? null;
  const dur = Math.max(0.5, active?.duration ?? 6.0);

  useEffect(() => {
    if (!playing || !active) return;
    let raf = 0;
    let last = performance.now();
    const tick = (now: number) => {
      const dt = (now - last) / 1000;
      last = now;
      setProgress((p) => {
        const next = p + dt / dur;
        if (next >= 1) return active.loop !== false ? next - 1 : 1;
        return next;
      });
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, active?.id, dur, active?.loop]);

  const mutateActive = (fn: (v: VignetteDef) => void) => {
    setRawPack((prev) =>
      prev.map((item) => {
        if (item.type === 'vignette' && item.id === selectedId) {
          const copy = JSON.parse(JSON.stringify(item)) as VignetteDef;
          fn(copy);
          return copy as unknown as Record<string, unknown>;
        }
        return item;
      }),
    );
  };

  const addVignette = () => {
    const id = `vignette_${vignettes.length + 1}`;
    const firstAssetId = Object.keys(assetFileMap)[0] ?? 'layer_bg';
    const next: VignetteDef = {
      type: 'vignette',
      id,
      name: `New Vignette ${vignettes.length + 1}`,
      duration: 6.0,
      loop: true,
      fade_in: 0.45,
      layers: [
        {
          asset: firstAssetId,
          depth: 0.1,
          zoom_from: 1.04,
          zoom_to: 1.12,
          pan_from: [-0.02, 0],
          pan_to: [0.02, 0],
          opacity_from: 1.0,
          opacity_to: 1.0,
          blend: 'alpha',
          easing: 'ease_in_out',
          fit: 'cover',
        },
      ],
    };
    setRawPack((prev) => [...prev, next as unknown as Record<string, unknown>]);
    setSelectedId(id);
    setActiveLayerIdx(0);
    setProgress(0);
  };

  const savePack = async () => {
    setSaving(true);
    try {
      await apiJson(`${apiBase(projectId)}/packs?path=vignettes.json`, {
        method: 'PUT',
        body: JSON.stringify(rawPack),
      });
      onToast('Saved vignettes.json');
    } catch (e) {
      onToast(`Save failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setSaving(false);
    }
  };

  const sortedLayers = active ? [...active.layers].sort((a, b) => (a.depth ?? 0) - (b.depth ?? 0)) : [];
  const activeLayer = active?.layers?.[activeLayerIdx];

  return (
    <div class="as-detail-shell">
      <div class="as-toolbar">
        <div class="as-toolbar-group">
          <strong>🎬 Vignette Studio</strong>
          <span class="as-pill as-pill-gold">{vignettes.length} vignettes</span>
          <button type="button" class={`as-btn as-btn-sm ${playing ? 'active' : ''}`} onClick={() => setPlaying((v) => !v)}>
            {playing ? '⏸ Pause' : '▶ Play'}
          </button>
          <button type="button" class="as-btn as-btn-sm" onClick={() => { setProgress(0); setPlaying(true); }}>
            ⏮ Restart
          </button>
          <input
            type="range"
            min={0}
            max={1}
            step={0.005}
            value={progress}
            style="width:160px;accent-color:var(--gold)"
            onInput={(e) => {
              setPlaying(false);
              setProgress(Number((e.target as HTMLInputElement).value));
            }}
          />
          <span class="as-muted as-mono">{(progress * dur).toFixed(2)}s / {dur.toFixed(1)}s</span>
        </div>
        <div class="as-toolbar-group">
          <button type="button" class="as-btn as-btn-sm" onClick={addVignette}>+ New Vignette</button>
          <button type="button" class="as-btn as-btn-sm as-btn-primary" disabled={saving} onClick={() => void savePack()}>
            {saving ? 'Saving…' : 'Save vignettes.json'}
          </button>
        </div>
      </div>

      <div class="as-detail-body">
        <aside class="as-filmstrip">
          {vignettes.length === 0 ? (
            <div class="as-muted" style="padding:10px">No vignettes.json found in this project.</div>
          ) : (
            vignettes.map((v) => {
              const firstFile = v.layers?.[0]?.asset ? assetFileMap[v.layers[0].asset] : undefined;
              return (
                <button
                  key={v.id}
                  type="button"
                  class={`as-film-item ${v.id === selectedId ? 'active' : ''}`}
                  onClick={() => { setSelectedId(v.id); setActiveLayerIdx(0); setProgress(0); }}
                >
                  <span class="as-film-thumb">
                    {firstFile ? <img src={`${apiBase(projectId)}/media/runtime/${firstFile}`} alt={v.id} /> : '🎬'}
                  </span>
                  <span style="min-width:0;flex:1">
                    <div class="as-film-name">{v.name || v.id}</div>
                    <div class="as-muted as-mono" style="font-size:10px">{v.layers.length} layers · {v.duration ?? 6}s</div>
                  </span>
                </button>
              );
            })
          )}
        </aside>

        <div class="as-stage-wrap" style="flex-direction:column;padding:18px;gap:12px">
          {active ? (
            <>
              <div class="as-vignette-stage">
                {sortedLayers.map((layer, idx) => {
                  const rel = assetFileMap[layer.asset];
                  if (!rel) return null;
                  const elapsedSec = progress * dur;
                  const delaySec = Math.max(0, layer.delay ?? 0);
                  const activeSpan = Math.max(0.05, dur - delaySec);
                  const localT = Math.max(0, Math.min(1, (elapsedSec - delaySec) / activeSpan));
                  const et = easeVal(localT, layer.easing ?? 'ease_in_out');
                  const z0 = layer.zoom_from ?? 1;
                  const z1 = layer.zoom_to ?? z0;
                  const z = z0 + (z1 - z0) * et;
                  const px0 = (layer.pan_from?.[0] ?? 0) * 100;
                  const py0 = (layer.pan_from?.[1] ?? 0) * 100;
                  const px1 = (layer.pan_to?.[0] ?? (layer.pan_from?.[0] ?? 0)) * 100;
                  const py1 = (layer.pan_to?.[1] ?? (layer.pan_from?.[1] ?? 0)) * 100;
                  const px = px0 + (px1 - px0) * et;
                  const py = py0 + (py1 - py0) * et;
                  const o0 = layer.opacity_from ?? 1;
                  const o1 = layer.opacity_to ?? o0;
                  const fade = active.fade_in && elapsedSec < active.fade_in ? elapsedSec / active.fade_in : 1;
                  const op = (o0 + (o1 - o0) * et) * fade;
                  const objFit = layer.fit === 'contain' ? 'contain' : layer.fit === 'stretch' ? 'fill' : 'cover';
                  return (
                    <img
                      key={`${layer.asset}-${idx}`}
                      src={`${apiBase(projectId)}/media/runtime/${rel}`}
                      alt={layer.asset}
                      class="as-vignette-layer"
                      style={`object-fit:${objFit};transform:translate(${px}%, ${py}%) scale(${z});opacity:${op.toFixed(3)};mix-blend-mode:${layer.blend === 'additive' ? 'screen' : 'normal'}`}
                    />
                  );
                })}
              </div>
              <div class="as-btn-row">
                {active.fx?.map((fxId) => (
                  <span key={fxId} class="as-pill as-pill-gold">✨ Synced FX: {fxId}</span>
                ))}
                {active.fallback && <span class="as-pill as-pill-muted">Fallback: {active.fallback}</span>}
              </div>
            </>
          ) : (
            <div class="as-muted">Select a vignette on the left.</div>
          )}
        </div>

        <aside class="as-inspector">
          <h3>Vignette Settings</h3>
          {active && (
            <>
              <label class="as-fx-range">
                <span>Duration</span>
                <input type="range" min={1} max={20} step={0.5} value={active.duration ?? 6} onInput={(e) => mutateActive((v) => { v.duration = Number((e.target as HTMLInputElement).value); })} />
                <span class="as-mono">{(active.duration ?? 6).toFixed(1)}s</span>
              </label>
              <label class="as-fx-range">
                <span>Fade In</span>
                <input type="range" min={0} max={3} step={0.1} value={active.fade_in ?? 0.5} onInput={(e) => mutateActive((v) => { v.fade_in = Number((e.target as HTMLInputElement).value); })} />
                <span class="as-mono">{(active.fade_in ?? 0.5).toFixed(1)}s</span>
              </label>
              <label class="as-muted">
                <input type="checkbox" checked={active.loop !== false} onChange={(e) => mutateActive((v) => { v.loop = (e.target as HTMLInputElement).checked; })} /> Loop playback
              </label>

              <h3>Parallax Layers ({active.layers.length})</h3>
              <div class="as-paired-list">
                {active.layers.map((l, i) => {
                  const rel = assetFileMap[l.asset];
                  return (
                    <button
                      key={`${l.asset}-${i}`}
                      type="button"
                      class={`as-paired-row ${activeLayerIdx === i ? 'active' : ''}`}
                      onClick={() => setActiveLayerIdx(i)}
                    >
                      <span class="as-paired-thumb">
                        {rel ? <img src={`${apiBase(projectId)}/media/runtime/${rel}`} alt={l.asset} /> : '🖼'}
                      </span>
                      <span class="as-paired-info">
                        <span class="as-paired-name">{l.asset}</span>
                        <span class="as-paired-sub">depth {l.depth ?? 0} · {l.blend || 'alpha'}</span>
                      </span>
                    </button>
                  );
                })}
              </div>

              {activeLayer && (
                <div class="as-fx-group">
                  <div class="as-fx-group-title">Layer {activeLayerIdx}: {activeLayer.asset}</div>
                  <label class="as-fx-range">
                    <span>Depth</span>
                    <input type="range" min={0} max={1} step={0.02} value={activeLayer.depth ?? 0.5} onInput={(e) => mutateActive((v) => { v.layers[activeLayerIdx].depth = Number((e.target as HTMLInputElement).value); })} />
                    <span class="as-mono">{(activeLayer.depth ?? 0.5).toFixed(2)}</span>
                  </label>
                  <label class="as-fx-range">
                    <span>Zoom From</span>
                    <input type="range" min={0.9} max={1.4} step={0.01} value={activeLayer.zoom_from ?? 1} onInput={(e) => mutateActive((v) => { v.layers[activeLayerIdx].zoom_from = Number((e.target as HTMLInputElement).value); })} />
                    <span class="as-mono">{(activeLayer.zoom_from ?? 1).toFixed(2)}×</span>
                  </label>
                  <label class="as-fx-range">
                    <span>Zoom To</span>
                    <input type="range" min={0.9} max={1.5} step={0.01} value={activeLayer.zoom_to ?? 1.1} onInput={(e) => mutateActive((v) => { v.layers[activeLayerIdx].zoom_to = Number((e.target as HTMLInputElement).value); })} />
                    <span class="as-mono">{(activeLayer.zoom_to ?? 1.1).toFixed(2)}×</span>
                  </label>
                  <label class="as-fx-range">
                    <span>Pan From X</span>
                    <input type="range" min={-0.15} max={0.15} step={0.005} value={activeLayer.pan_from?.[0] ?? 0} onInput={(e) => mutateActive((v) => { const cur = v.layers[activeLayerIdx].pan_from ?? [0, 0]; v.layers[activeLayerIdx].pan_from = [Number((e.target as HTMLInputElement).value), cur[1]]; })} />
                    <span class="as-mono">{(activeLayer.pan_from?.[0] ?? 0).toFixed(3)}</span>
                  </label>
                  <label class="as-fx-range">
                    <span>Pan From Y</span>
                    <input type="range" min={-0.15} max={0.15} step={0.005} value={activeLayer.pan_from?.[1] ?? 0} onInput={(e) => mutateActive((v) => { const cur = v.layers[activeLayerIdx].pan_from ?? [0, 0]; v.layers[activeLayerIdx].pan_from = [cur[0], Number((e.target as HTMLInputElement).value)]; })} />
                    <span class="as-mono">{(activeLayer.pan_from?.[1] ?? 0).toFixed(3)}</span>
                  </label>
                  <label class="as-fx-range">
                    <span>Pan To X</span>
                    <input type="range" min={-0.15} max={0.15} step={0.005} value={activeLayer.pan_to?.[0] ?? 0} onInput={(e) => mutateActive((v) => { const cur = v.layers[activeLayerIdx].pan_to ?? [0, 0]; v.layers[activeLayerIdx].pan_to = [Number((e.target as HTMLInputElement).value), cur[1]]; })} />
                    <span class="as-mono">{(activeLayer.pan_to?.[0] ?? 0).toFixed(3)}</span>
                  </label>
                  <label class="as-fx-range">
                    <span>Pan To Y</span>
                    <input type="range" min={-0.15} max={0.15} step={0.005} value={activeLayer.pan_to?.[1] ?? 0} onInput={(e) => mutateActive((v) => { const cur = v.layers[activeLayerIdx].pan_to ?? [0, 0]; v.layers[activeLayerIdx].pan_to = [cur[0], Number((e.target as HTMLInputElement).value)]; })} />
                    <span class="as-mono">{(activeLayer.pan_to?.[1] ?? 0).toFixed(3)}</span>
                  </label>
                  <label class="as-fx-range">
                    <span>Opac From</span>
                    <input type="range" min={0} max={1} step={0.02} value={activeLayer.opacity_from ?? 1} onInput={(e) => mutateActive((v) => { v.layers[activeLayerIdx].opacity_from = Number((e.target as HTMLInputElement).value); })} />
                    <span class="as-mono">{(activeLayer.opacity_from ?? 1).toFixed(2)}</span>
                  </label>
                  <label class="as-fx-range">
                    <span>Opac To</span>
                    <input type="range" min={0} max={1} step={0.02} value={activeLayer.opacity_to ?? 1} onInput={(e) => mutateActive((v) => { v.layers[activeLayerIdx].opacity_to = Number((e.target as HTMLInputElement).value); })} />
                    <span class="as-mono">{(activeLayer.opacity_to ?? 1).toFixed(2)}</span>
                  </label>
                  <label class="as-fx-range">
                    <span>Delay (s)</span>
                    <input type="range" min={0} max={4} step={0.1} value={activeLayer.delay ?? 0} onInput={(e) => mutateActive((v) => { v.layers[activeLayerIdx].delay = Number((e.target as HTMLInputElement).value); })} />
                    <span class="as-mono">{(activeLayer.delay ?? 0).toFixed(1)}s</span>
                  </label>
                  <label class="as-fx-row">
                    <span>Blend</span>
                    <select class="as-select" value={activeLayer.blend === 'additive' ? 'additive' : 'alpha'} onChange={(e) => mutateActive((v) => { v.layers[activeLayerIdx].blend = (e.target as HTMLSelectElement).value; })}>
                      <option value="alpha">alpha (standard)</option>
                      <option value="additive">additive (light shaft / glow)</option>
                    </select>
                  </label>
                  <label class="as-fx-row">
                    <span>Easing</span>
                    <select class="as-select" value={activeLayer.easing ?? 'ease_in_out'} onChange={(e) => mutateActive((v) => { v.layers[activeLayerIdx].easing = (e.target as HTMLSelectElement).value; })}>
                      <option value="ease_in_out">ease_in_out</option>
                      <option value="ease_out">ease_out</option>
                      <option value="linear">linear</option>
                    </select>
                  </label>
                  <label class="as-fx-row">
                    <span>Fit</span>
                    <select class="as-select" value={activeLayer.fit ?? 'cover'} onChange={(e) => mutateActive((v) => { v.layers[activeLayerIdx].fit = (e.target as HTMLSelectElement).value; })}>
                      <option value="cover">cover</option>
                      <option value="contain">contain</option>
                      <option value="stretch">stretch</option>
                    </select>
                  </label>
                </div>
              )}
            </>
          )}
        </aside>
      </div>
    </div>
  );
}
