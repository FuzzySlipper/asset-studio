import { useEffect, useState } from 'preact/hooks';
import { apiBase, apiJson } from './api.js';

interface DriftAdvisory {
  assetId: string;
  path: string;
  category: string;
  rule: string;
  message: string;
}

interface StylePayload {
  path: string;
  exists: boolean;
  style: Record<string, unknown>;
  validation: { ok: boolean; errors?: string[]; warnings?: string[] };
  drift?: DriftAdvisory[];
}

export function StyleStudioView({
  projectId,
  onToast,
}: {
  projectId: string;
  onToast: (msg: string) => void;
}) {
  const [payload, setPayload] = useState<StylePayload | null>(null);
  const [doc, setDoc] = useState<Record<string, unknown> | null>(null);
  const [saving, setSaving] = useState(false);
  const [newColorName, setNewColorName] = useState('');
  const [newColorHex, setNewColorHex] = useState('#c89d42');

  const load = async () => {
    if (!projectId) return;
    try {
      const res = await apiJson<StylePayload>(`${apiBase(projectId)}/style`);
      setPayload(res);
      setDoc(res.style);
    } catch (e) {
      onToast(`Load style failed: ${String(e)}`);
    }
  };

  useEffect(() => {
    if (!projectId) return;
    void load();
  }, [projectId]);

  const mutate = (fn: (d: Record<string, unknown>) => void) => {
    if (!doc) return;
    const copy = JSON.parse(JSON.stringify(doc)) as Record<string, unknown>;
    fn(copy);
    setDoc(copy);
  };

  const save = async () => {
    if (!doc) return;
    setSaving(true);
    try {
      const res = await apiJson<StylePayload>(`${apiBase(projectId)}/style`, {
        method: 'PUT',
        body: JSON.stringify(doc),
      });
      setPayload(res);
      setDoc(res.style);
      onToast(`Saved ${res.path}`);
    } catch (e) {
      onToast(`Save failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setSaving(false);
    }
  };

  if (!doc || !payload) {
    return <section class="as-page"><div class="as-muted">Loading style profile…</div></section>;
  }

  const td = (doc.texel_density as Record<string, number> | undefined) ?? {};
  const pix = (doc.pixelation as Record<string, unknown> | undefined) ?? {};
  const pal = (doc.palette as { colors?: Record<string, string>; ramps?: Record<string, string[]> } | undefined) ?? {};
  const light = (doc.lighting as { mood?: string; temperature?: string; ambient_range?: number[]; bloom?: { enabled?: boolean; threshold?: number; intensity?: number } } | undefined) ?? {};
  const gen = (doc.generation as Record<string, unknown> | undefined) ?? {};
  const refs = (doc.references as Array<{ path: string; role?: string; note?: string }> | undefined) ?? [];

  return (
    <section class="as-page">
      <div class="as-row-head">
        <div>
          <h2 style="margin:0">Style Profile &amp; Drift Audit</h2>
          <div class="as-muted as-mono">
            {payload.path} {payload.exists ? '(loaded)' : '(unsaved template)'}
          </div>
        </div>
        <div class="as-btn-row">
          <span class={`as-pill ${payload.validation.ok ? 'as-pill-ok' : 'as-pill-err'}`}>
            {payload.validation.ok ? 'Schema Valid' : 'Invalid'}
          </span>
          <span class={`as-pill ${(payload.drift?.length ?? 0) === 0 ? 'as-pill-ok' : 'as-pill-warn'}`}>
            {payload.drift?.length ?? 0} drift advisories
          </span>
          <button type="button" class="as-btn as-btn-primary" disabled={saving} onClick={() => void save()}>
            {saving ? 'Saving…' : 'Save style.json'}
          </button>
        </div>
      </div>

      <div class="as-meta-cols">
        {/* Identity, Sampling & Pixelation */}
        <div class="as-panel">
          <h3 style="margin:0;font-size:13px">Identity, Sampling &amp; Pixelation</h3>
          <label class="as-fx-row">
            <span>ID</span>
            <input class="as-select" value={String(doc.id ?? '')} onInput={(e) => mutate((d) => { d.id = (e.target as HTMLInputElement).value; })} />
          </label>
          <label class="as-fx-row">
            <span>Title</span>
            <input class="as-select" value={String(doc.title ?? '')} onInput={(e) => mutate((d) => { d.title = (e.target as HTMLInputElement).value; })} />
          </label>
          <label class="as-fx-row">
            <span>Sampling</span>
            <select class="as-select" value={String(doc.sampling ?? 'linear')} onChange={(e) => mutate((d) => { d.sampling = (e.target as HTMLSelectElement).value; })}>
              <option value="linear">linear (painted/gouache)</option>
              <option value="nearest">nearest (pixel-art crisp)</option>
            </select>
          </label>
          <label class="as-fx-row">
            <span>Outline</span>
            <input class="as-select" value={String(pix.outline ?? '')} onInput={(e) => mutate((d) => {
              d.pixelation = { ...pix, outline: (e.target as HTMLInputElement).value };
            })} />
          </label>
          <label class="as-fx-row">
            <span>Dither</span>
            <input class="as-select" value={String(pix.dither ?? 'none')} onInput={(e) => mutate((d) => {
              d.pixelation = { ...pix, dither: (e.target as HTMLInputElement).value };
            })} />
          </label>
          <div class="as-btn-row">
            <label class="as-muted">
              <input
                type="checkbox"
                checked={Boolean(pix.pixel_art)}
                onChange={(e) => mutate((d) => { d.pixelation = { ...pix, pixel_art: (e.target as HTMLInputElement).checked }; })}
              />{' '}
              Pixel Art Mode
            </label>
            <label class="as-muted">
              <input
                type="checkbox"
                checked={Boolean(pix.snap_fx_texels)}
                onChange={(e) => mutate((d) => { d.pixelation = { ...pix, snap_fx_texels: (e.target as HTMLInputElement).checked }; })}
              />{' '}
              Snap FX Texels
            </label>
          </div>
        </div>

        {/* Texel Density & Lighting/Bloom */}
        <div class="as-panel">
          <h3 style="margin:0;font-size:13px">Texel Density &amp; Lighting / Bloom</h3>
          <div class="as-kv-grid">
            {(['wall_px', 'figure_px', 'portrait_px', 'icon_px', 'fx_px'] as const).map((k) => (
              <label key={k} class="as-kv" style="align-items:center">
                <span class="as-muted">{k}</span>
                <input
                  type="number"
                  class="as-select"
                  style="width:70px;padding:2px 5px"
                  value={td[k] ?? 128}
                  onInput={(e) => mutate((d) => {
                    d.texel_density = { ...td, [k]: Number((e.target as HTMLInputElement).value) || 0 };
                  })}
                />
              </label>
            ))}
          </div>
          <label class="as-fx-row">
            <span>Mood</span>
            <input class="as-select" value={light.mood ?? ''} onInput={(e) => mutate((d) => { d.lighting = { ...light, mood: (e.target as HTMLInputElement).value }; })} />
          </label>
          <label class="as-fx-range">
            <span>Bloom Int</span>
            <input
              type="range" min={0} max={2} step={0.05} value={light.bloom?.intensity ?? 0.35}
              onInput={(e) => mutate((d) => {
                d.lighting = { ...light, bloom: { ...(light.bloom ?? {}), intensity: Number((e.target as HTMLInputElement).value) } };
              })}
            />
            <span class="as-mono">{(light.bloom?.intensity ?? 0.35).toFixed(2)}</span>
          </label>
          <label class="as-fx-range">
            <span>Bloom Thr</span>
            <input
              type="range" min={0.2} max={2} step={0.05} value={light.bloom?.threshold ?? 1.05}
              onInput={(e) => mutate((d) => {
                d.lighting = { ...light, bloom: { ...(light.bloom ?? {}), threshold: Number((e.target as HTMLInputElement).value) } };
              })}
            />
            <span class="as-mono">{(light.bloom?.threshold ?? 1.05).toFixed(2)}</span>
          </label>
        </div>
      </div>

      {/* Palette Colors & Multi-Stop Ramps */}
      <div class="as-panel">
        <div class="as-row-head">
          <h3 style="margin:0;font-size:13px">Palette Colors &amp; Ramps</h3>
          <div class="as-btn-row">
            <input class="as-select" style="width:120px" value={newColorName} onInput={(e) => setNewColorName((e.target as HTMLInputElement).value)} placeholder="swatch name" />
            <input type="color" value={newColorHex} onInput={(e) => setNewColorHex((e.target as HTMLInputElement).value)} />
            <button
              type="button"
              class="as-btn as-btn-sm"
              onClick={() => {
                if (!newColorName.trim()) return;
                mutate((d) => {
                  const p = (d.palette as { colors?: Record<string, string>; ramps?: Record<string, string[]> }) ?? {};
                  p.colors = { ...(p.colors ?? {}), [newColorName.trim()]: newColorHex };
                  d.palette = p;
                });
                setNewColorName('');
              }}
            >
              + Add Swatch
            </button>
          </div>
        </div>
        <div class="as-swatches">
          {Object.entries(pal.colors ?? {}).map(([name, hex]) => (
            <label key={name} class="as-swatch">
              <input
                type="color"
                value={hex}
                style="width:20px;height:20px;border:none;background:none;padding:0;cursor:pointer"
                onInput={(e) => mutate((d) => {
                  const p = (d.palette as { colors?: Record<string, string> }) ?? {};
                  p.colors = { ...(p.colors ?? {}), [name]: (e.target as HTMLInputElement).value };
                  d.palette = p;
                })}
              />
              <span>{name}</span>
              <span class="as-muted">{hex}</span>
            </label>
          ))}
        </div>

        {pal.ramps && Object.keys(pal.ramps).length > 0 && (
          <div style="display:flex;flex-direction:column;gap:8px;margin-top:6px">
            <div class="as-fx-group-title">Elemental &amp; Material Ramps</div>
            {Object.entries(pal.ramps).map(([rampName, stops]) => (
              <div key={rampName} class="as-list-row">
                <strong style="width:84px">{rampName}</strong>
                <div style="display:flex;gap:4px;flex:1;align-items:center">
                  {stops.map((hex, i) => (
                    <span key={i} class="as-swatch" style="padding:2px 6px 2px 3px">
                      <span class="as-swatch-dot" style={`background:${hex}`} />
                      <span>{hex}</span>
                    </span>
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Generation Defaults & Visual References */}
      <div class="as-meta-cols">
        <div class="as-panel">
          <h3 style="margin:0;font-size:13px">Generation Defaults</h3>
          <div class="as-kv-grid">
            {Object.entries(gen).map(([k, v]) => (
              <div key={k} class="as-kv">
                <span class="as-muted">{k}</span>
                <code class="as-mono">{typeof v === 'object' ? JSON.stringify(v) : String(v)}</code>
              </div>
            ))}
          </div>
        </div>
        <div class="as-panel">
          <h3 style="margin:0;font-size:13px">Style References ({refs.length})</h3>
          <div class="as-paired-list">
            {refs.map((r, i) => {
              const refUrl = r.path.startsWith('source/')
                ? `${apiBase(projectId)}/media/source/${r.path.slice('source/'.length)}`
                : `${apiBase(projectId)}/media/runtime/${r.path}`;
              return (
                <div key={i} class="as-paired-row">
                  <span class="as-paired-thumb">
                    <img src={refUrl} alt={r.path} />
                  </span>
                  <span class="as-paired-info">
                    <span class="as-paired-name">{r.path}</span>
                    <span class="as-paired-sub">{r.role || 'ref'} · {r.note || ''}</span>
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {/* Cross-Asset Style Drift Advisories */}
      <div class="as-panel">
        <h3 style="margin:0;font-size:13px">Style Drift Advisories ({payload.drift?.length ?? 0})</h3>
        {(payload.drift?.length ?? 0) === 0 ? (
          <div class="as-muted">✓ All audited assets and packs conform to the project style.json sampling &amp; texel-density contract.</div>
        ) : (
          <div class="as-list">
            {payload.drift!.map((d, i) => (
              <div key={i} class="as-list-row">
                <span>
                  <span class="as-pill as-pill-warn">{d.rule}</span> <strong>{d.assetId}</strong> — {d.message}
                </span>
                <code class="as-muted">{d.path}</code>
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
