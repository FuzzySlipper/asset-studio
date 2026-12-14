import { useEffect, useRef, useState } from 'preact/hooks';
import { apiBase, apiJson } from './api.js';

interface SoundBankDef {
  type: 'sound_bank';
  id: string;
  name?: string;
  clips: string[];
  volume?: [number, number];
  pitch?: [number, number];
  bus?: string;
  cooldown_ms?: number;
  [key: string]: unknown;
}

export function SoundBankStudioView({
  projectId,
  initialId,
  onToast,
}: {
  projectId: string;
  initialId?: string;
  onToast: (msg: string) => void;
}) {
  const [packPath, setPackPath] = useState<string>('audio.json');
  const [rawPack, setRawPack] = useState<Array<Record<string, unknown>>>([]);
  const [selectedId, setSelectedId] = useState<string>('');
  const [lastRoll, setLastRoll] = useState<string>('Ready — click Test Trigger to audition randomized pitch & gain');
  const [saving, setSaving] = useState(false);

  const audioCtxRef = useRef<AudioContext | null>(null);
  const bufferCacheRef = useRef<Map<string, AudioBuffer>>(new Map());
  const lastTriggerRef = useRef<number>(0);

  const load = async () => {
    if (!projectId) return;
    for (const cand of ['audio.json', 'sound_banks.json']) {
      try {
        const res = await apiJson<{ data?: Array<Record<string, unknown>> }>(`${apiBase(projectId)}/packs?path=${encodeURIComponent(cand)}`);
        if (Array.isArray(res.data)) {
          setPackPath(cand);
          setRawPack(res.data);
          const wanted = initialId && res.data.find((x) => x.type === 'sound_bank' && x.id === initialId);
          const first = wanted || res.data.find((x) => x.type === 'sound_bank');
          if (first && typeof first.id === 'string') setSelectedId(first.id);
          return;
        }
      } catch {
        // try next
      }
    }
    setRawPack([]);
  };

  useEffect(() => {
    setSelectedId(initialId ?? '');
    if (!projectId) return;
    void load();
  }, [projectId, initialId]);

  const clipMap: Record<string, string> = {};
  const banks: SoundBankDef[] = [];
  for (const item of rawPack) {
    if (item.type === 'asset' && item.media === 'audio' && typeof item.id === 'string' && typeof item.file === 'string') {
      clipMap[item.id] = item.file;
    } else if (item.type === 'sound_bank' && typeof item.id === 'string') {
      banks.push(item as unknown as SoundBankDef);
    }
  }
  const allClipIds = Object.keys(clipMap);
  const active = banks.find((b) => b.id === selectedId) ?? null;

  const updateActive = (patch: Partial<SoundBankDef>) => {
    setRawPack((prev) =>
      prev.map((item) => (item.type === 'sound_bank' && item.id === selectedId ? { ...item, ...patch } : item)),
    );
  };

  const addBank = () => {
    const id = `bank_${banks.length + 1}`;
    const next: SoundBankDef = {
      type: 'sound_bank',
      id,
      name: `New Sound Bank ${banks.length + 1}`,
      clips: allClipIds.slice(0, 2),
      volume: [0.85, 1.0],
      pitch: [0.92, 1.08],
      bus: 'sfx',
      cooldown_ms: 60,
    };
    setRawPack((prev) => [...prev, next]);
    setSelectedId(id);
  };

  const savePack = async () => {
    setSaving(true);
    try {
      await apiJson(`${apiBase(projectId)}/packs?path=${encodeURIComponent(packPath)}`, {
        method: 'PUT',
        body: JSON.stringify(rawPack),
      });
      onToast(`Saved ${packPath}`);
    } catch (e) {
      onToast(`Save failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setSaving(false);
    }
  };

  const testTrigger = async () => {
    if (!active || !active.clips.length) return;
    const now = performance.now();
    const cooldown = active.cooldown_ms ?? 0;
    if (cooldown > 0 && now - lastTriggerRef.current < cooldown) {
      setLastRoll(`Cooldown suppressed (${cooldown}ms)`);
      return;
    }
    lastTriggerRef.current = now;

    const chosenId = active.clips[Math.floor(Math.random() * active.clips.length)];
    const relFile = clipMap[chosenId];
    if (!relFile) {
      setLastRoll(`Clip "${chosenId}" has no file mapping`);
      return;
    }
    const url = `${apiBase(projectId)}/media/runtime/${relFile}`;
    const [vmin, vmax] = active.volume ?? [0.85, 1.0];
    const [pmin, pmax] = active.pitch ?? [0.95, 1.05];
    const gain = vmin + Math.random() * Math.max(0, vmax - vmin);
    const pitch = pmin + Math.random() * Math.max(0, pmax - pmin);

    try {
      if (!audioCtxRef.current) {
        audioCtxRef.current = new AudioContext();
      }
      if (audioCtxRef.current.state === 'suspended') {
        await audioCtxRef.current.resume();
      }
      let buf = bufferCacheRef.current.get(url);
      if (!buf) {
        const resp = await fetch(url);
        buf = await audioCtxRef.current.decodeAudioData(await resp.arrayBuffer());
        bufferCacheRef.current.set(url, buf);
      }
      const src = audioCtxRef.current.createBufferSource();
      src.buffer = buf;
      src.playbackRate.value = pitch;
      const g = audioCtxRef.current.createGain();
      g.gain.value = gain;
      src.connect(g);
      g.connect(audioCtxRef.current.destination);
      src.start();
      setLastRoll(`▶ ${chosenId} (${relFile}) · pitch=${pitch.toFixed(2)}× · gain=${gain.toFixed(2)} · ${buf.duration.toFixed(2)}s`);
    } catch (err) {
      setLastRoll(`Playback error: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const vol = active?.volume ?? [0.85, 1.0];
  const pit = active?.pitch ?? [0.92, 1.1];

  return (
    <div class="as-detail-shell">
      <div class="as-toolbar">
        <div class="as-toolbar-group">
          <strong>🔊 Sound Bank Studio</strong>
          <span class="as-pill as-pill-gold">{banks.length} banks · {allClipIds.length} clips</span>
          <span class="as-muted as-mono">{packPath}</span>
        </div>
        <div class="as-toolbar-group">
          <button type="button" class="as-btn as-btn-sm" onClick={addBank}>+ New Bank</button>
          <button type="button" class="as-btn as-btn-sm as-btn-primary" disabled={saving} onClick={() => void savePack()}>
            {saving ? 'Saving…' : `Save ${packPath}`}
          </button>
        </div>
      </div>

      <div class="as-detail-body">
        <aside class="as-filmstrip">
          {banks.length === 0 ? (
            <div class="as-muted" style="padding:10px">No sound_bank recipes in {packPath} (click + New Bank to create one).</div>
          ) : (
            banks.map((b) => (
              <button
                key={b.id}
                type="button"
                class={`as-film-item ${b.id === selectedId ? 'active' : ''}`}
                onClick={() => setSelectedId(b.id)}
              >
                <span class="as-film-thumb">🔊</span>
                <span style="min-width:0;flex:1">
                  <div class="as-film-name">{b.name || b.id}</div>
                  <div class="as-muted as-mono" style="font-size:10px">{b.clips.length} clips · {b.bus || 'sfx'}</div>
                </span>
              </button>
            ))
          )}
        </aside>

        <div class="as-page" style="justify-content:center;align-items:center">
          {active ? (
            <div class="as-panel" style="width:100%;max-width:560px;align-items:center;text-align:center;gap:14px">
              <div style="font-size:42px">🔊</div>
              <h2 style="margin:0">{active.name || active.id}</h2>
              <div class="as-muted as-mono">
                {active.clips.length} variants · pitch [{pit[0]}–{pit[1]}×] · gain [{vol[0]}–{vol[1]}] · cooldown {active.cooldown_ms ?? 0}ms
              </div>
              <button type="button" class="as-btn as-btn-primary" style="padding:10px 22px;font-size:14px" onClick={() => void testTrigger()}>
                ▶ Test Trigger (Randomized)
              </button>
              <div class="as-cmd-bar" style="width:100%;justify-content:center">
                <span class="as-mono" style="font-size:11.5px">{lastRoll}</span>
              </div>
            </div>
          ) : (
            <div class="as-muted">Select or create a Sound Bank on the left.</div>
          )}
        </div>

        <aside class="as-inspector">
          <h3>Sound Bank Recipe</h3>
          {active && (
            <>
              <label class="as-fx-row">
                <span>ID</span>
                <input class="as-select" value={active.id} onInput={(e) => updateActive({ id: (e.target as HTMLInputElement).value })} />
              </label>
              <label class="as-fx-row">
                <span>Bus</span>
                <select class="as-select" value={active.bus ?? 'sfx'} onChange={(e) => updateActive({ bus: (e.target as HTMLSelectElement).value })}>
                  <option value="sfx">sfx</option>
                  <option value="ambient">ambient</option>
                  <option value="ui">ui</option>
                  <option value="music">music</option>
                </select>
              </label>
              <label class="as-fx-range">
                <span>Vol Min</span>
                <input type="range" min={0} max={1.5} step={0.02} value={vol[0]} onInput={(e) => updateActive({ volume: [Number((e.target as HTMLInputElement).value), Math.max(vol[1], Number((e.target as HTMLInputElement).value))] })} />
                <span class="as-mono">{vol[0].toFixed(2)}</span>
              </label>
              <label class="as-fx-range">
                <span>Vol Max</span>
                <input type="range" min={0} max={1.5} step={0.02} value={vol[1]} onInput={(e) => updateActive({ volume: [vol[0], Math.max(vol[0], Number((e.target as HTMLInputElement).value))] })} />
                <span class="as-mono">{vol[1].toFixed(2)}</span>
              </label>
              <label class="as-fx-range">
                <span>Pitch Min</span>
                <input type="range" min={0.5} max={1.8} step={0.02} value={pit[0]} onInput={(e) => updateActive({ pitch: [Number((e.target as HTMLInputElement).value), Math.max(pit[1], Number((e.target as HTMLInputElement).value))] })} />
                <span class="as-mono">{pit[0].toFixed(2)}×</span>
              </label>
              <label class="as-fx-range">
                <span>Pitch Max</span>
                <input type="range" min={0.5} max={1.8} step={0.02} value={pit[1]} onInput={(e) => updateActive({ pitch: [pit[0], Math.max(pit[0], Number((e.target as HTMLInputElement).value))] })} />
                <span class="as-mono">{pit[1].toFixed(2)}×</span>
              </label>
              <label class="as-fx-range">
                <span>Cooldown</span>
                <input type="range" min={0} max={500} step={10} value={active.cooldown_ms ?? 50} onInput={(e) => updateActive({ cooldown_ms: Number((e.target as HTMLInputElement).value) })} />
                <span class="as-mono">{active.cooldown_ms ?? 50}ms</span>
              </label>
              <h3>Variant Clips &amp; Weights ({active.clips.length} entries)</h3>
              <div class="as-paired-list">
                {allClipIds.map((cid) => {
                  const count = active.clips.filter((x) => x === cid).length;
                  const removeOne = () => {
                    const idx = active.clips.lastIndexOf(cid);
                    if (idx < 0) return;
                    const next = [...active.clips];
                    next.splice(idx, 1);
                    updateActive({ clips: next });
                  };
                  const addOne = () => {
                    updateActive({ clips: [...active.clips, cid] });
                  };
                  return (
                    <div key={cid} class={`as-paired-row ${count > 0 ? 'active' : ''}`} style="justify-content:space-between;gap:8px">
                      <span class="as-paired-info">
                        <span class="as-paired-name">{cid}</span>
                        <span class="as-paired-sub">{clipMap[cid]}</span>
                      </span>
                      <span class="as-toolbar-group" style="gap:4px;flex-shrink:0">
                        <button type="button" class="as-btn as-btn-sm" disabled={count === 0} onClick={removeOne} title="Remove one copy">−</button>
                        <span class="as-mono" style="min-width:18px;text-align:center;font-size:11.5px">{count}</span>
                        <button type="button" class="as-btn as-btn-sm" onClick={addOne} title="Add weighted copy">+</button>
                      </span>
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </aside>
      </div>
    </div>
  );
}
