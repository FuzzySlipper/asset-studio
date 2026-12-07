import { useEffect, useState } from 'preact/hooks';
import { apiBase, apiJson } from './api.js';

interface AttachmentRecord {
  type: 'attachment';
  id: string;
  name?: string;
  socket: string;
  sprite?: string;
  mesh?: string;
  height?: number;
  pivot?: [number, number];
  offset?: [number, number, number];
  rotation?: [number, number, number];
  scale?: number;
  hand_pose?: string;
  fx?: string;
  fx_offset?: [number, number, number];
  [key: string]: unknown;
}

const SOCKETS = ['hand_r', 'hand_l', 'head', 'back', 'waist', 'chest'];

export function AttachmentStudioView({
  projectId,
  onToast,
}: {
  projectId: string;
  onToast: (msg: string) => void;
}) {
  const [rawPack, setRawPack] = useState<Array<Record<string, unknown>>>([]);
  const [selectedId, setSelectedId] = useState<string>('');
  const [saving, setSaving] = useState<boolean>(false);

  const load = async () => {
    try {
      const res = await apiJson<{ data?: Array<Record<string, unknown>> }>(`${apiBase(projectId)}/packs?path=attachments.json`);
      const arr = Array.isArray(res.data) ? res.data : [];
      setRawPack(arr);
      const firstAtt = arr.find((x) => x.type === 'attachment');
      if (firstAtt && typeof firstAtt.id === 'string' && !arr.some((x) => x.type === 'attachment' && x.id === selectedId)) {
        setSelectedId(firstAtt.id);
      }
    } catch {
      setRawPack([]);
    }
  };

  useEffect(() => {
    setSelectedId('');
    void load();
  }, [projectId]);

  const assetFileMap: Record<string, string> = {};
  const fxIds: string[] = [];
  const attachments: AttachmentRecord[] = [];
  for (const item of rawPack) {
    if (item.type === 'asset' && typeof item.id === 'string' && typeof item.file === 'string') {
      assetFileMap[item.id] = item.file;
    } else if (item.type === 'fx' && typeof item.id === 'string') {
      fxIds.push(item.id);
    } else if (item.type === 'attachment' && typeof item.id === 'string') {
      attachments.push(item as unknown as AttachmentRecord);
    }
  }

  const active = attachments.find((a) => a.id === selectedId) ?? null;

  const updateActive = (patch: Partial<AttachmentRecord>) => {
    setRawPack((prev) =>
      prev.map((item) => (item.type === 'attachment' && item.id === selectedId ? { ...item, ...patch } : item)),
    );
  };

  const savePack = async () => {
    setSaving(true);
    try {
      await apiJson(`${apiBase(projectId)}/packs?path=attachments.json`, {
        method: 'PUT',
        body: JSON.stringify(rawPack),
      });
      onToast('Saved attachments.json');
    } catch (e) {
      onToast(`Save failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setSaving(false);
    }
  };

  const spriteFile = active?.sprite ? assetFileMap[active.sprite] : undefined;
  const spriteUrl = spriteFile ? `${apiBase(projectId)}/media/runtime/${spriteFile}` : '';
  const meshUrl = active?.mesh ? `${apiBase(projectId)}/media/runtime/${active.mesh}` : '';
  const piv = active?.pivot ?? [0.5, 0.5];
  const off = active?.offset ?? [0, 0, 0];
  const rot = active?.rotation ?? [0, 0, 0];
  const fxOff = active?.fx_offset ?? [0, 0.25, 0];

  return (
    <div class="as-detail-shell">
      <div class="as-toolbar">
        <div class="as-toolbar-group">
          <strong>⚔ Socket Attachment Studio</strong>
          <span class="as-pill as-pill-gold">{attachments.length} attachments</span>
        </div>
        <div class="as-toolbar-group">
          <button type="button" class="as-btn as-btn-sm as-btn-primary" disabled={saving} onClick={() => void savePack()}>
            {saving ? 'Saving…' : 'Save attachments.json'}
          </button>
        </div>
      </div>

      <div class="as-detail-body">
        <aside class="as-filmstrip">
          {attachments.length === 0 ? (
            <div class="as-muted" style="padding:10px">No attachments.json found in this project.</div>
          ) : (
            attachments.map((att) => {
              const sf = att.sprite ? assetFileMap[att.sprite] : undefined;
              return (
                <button
                  key={att.id}
                  type="button"
                  class={`as-film-item ${att.id === selectedId ? 'active' : ''}`}
                  onClick={() => setSelectedId(att.id)}
                >
                  <span class="as-film-thumb">
                    {sf ? <img src={`${apiBase(projectId)}/media/runtime/${sf}`} alt={att.id} /> : '🧊'}
                  </span>
                  <span style="min-width:0;flex:1">
                    <div class="as-film-name">{att.name || att.id}</div>
                    <div class="as-muted as-mono" style="font-size:10px">
                      {att.socket} {att.fx ? `· ✨${att.fx}` : ''}
                    </div>
                  </span>
                </button>
              );
            })
          )}
        </aside>

        <div class="as-stage-wrap" style="flex-direction:column;gap:12px">
          {active ? (
            meshUrl ? (
              <as-mesh-viewer src={meshUrl} style="width:100%;height:100%"></as-mesh-viewer>
            ) : spriteUrl ? (
              <>
                <div
                  class="as-anchor-stage"
                  title="Click to move grip pivot [u, v]"
                  onClick={(ev) => {
                    const rect = (ev.currentTarget as HTMLDivElement).getBoundingClientRect();
                    const u = Number(Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width)).toFixed(2));
                    const v = Number(Math.max(0, Math.min(1, 1 - (ev.clientY - rect.top) / rect.height)).toFixed(2));
                    updateActive({ pivot: [u, v] });
                  }}
                >
                  <img
                    src={spriteUrl}
                    alt={active.id}
                    style={`width:100%;height:100%;object-fit:contain;pointer-events:none;transform:rotate(${rot[2]}deg) scale(${active.scale ?? 1})`}
                  />
                  <div
                    class="as-crosshair"
                    style={`left:${piv[0] * 100}%;top:${(1 - piv[1]) * 100}%`}
                    title={`Grip Pivot [${piv[0]}, ${piv[1]}]`}
                  />
                </div>
                <div class="as-muted as-mono">
                  Socket: {active.socket} · Grip Pivot: [{piv[0]}, {piv[1]}] · Rot Z: {rot[2]}° · Click sprite to nudge grip
                </div>
              </>
            ) : (
              <div class="as-muted">No sprite or mesh linked to {active.id}.</div>
            )
          ) : (
            <div class="as-muted">Select an attachment on the left.</div>
          )}
        </div>

        <aside class="as-inspector">
          <h3>Socket Transform</h3>
          {active && (
            <>
              <label class="as-fx-row">
                <span>Socket</span>
                <select class="as-select" value={active.socket} onChange={(e) => updateActive({ socket: (e.target as HTMLSelectElement).value })}>
                  {SOCKETS.map((s) => (
                    <option key={s} value={s}>{s}</option>
                  ))}
                </select>
              </label>
              <label class="as-fx-row">
                <span>Enchant FX</span>
                <select
                  class="as-select"
                  value={active.fx ?? ''}
                  onChange={(e) => {
                    const v = (e.target as HTMLSelectElement).value;
                    updateActive({ fx: v || undefined });
                  }}
                >
                  <option value="">(none)</option>
                  {fxIds.map((f) => (
                    <option key={f} value={f}>{f}</option>
                  ))}
                </select>
              </label>
              <label class="as-fx-range">
                <span>Scale</span>
                <input
                  type="range" min={0.2} max={2.5} step={0.05} value={active.scale ?? 1}
                  onInput={(e) => updateActive({ scale: Number(Number((e.target as HTMLInputElement).value).toFixed(2)) })}
                />
                <span class="as-mono">{(active.scale ?? 1).toFixed(2)}</span>
              </label>
              <label class="as-fx-range">
                <span>Rot X</span>
                <input type="range" min={-180} max={180} step={1} value={rot[0]} onInput={(e) => updateActive({ rotation: [Number((e.target as HTMLInputElement).value), rot[1], rot[2]] })} />
                <span class="as-mono">{rot[0]}°</span>
              </label>
              <label class="as-fx-range">
                <span>Rot Y</span>
                <input type="range" min={-180} max={180} step={1} value={rot[1]} onInput={(e) => updateActive({ rotation: [rot[0], Number((e.target as HTMLInputElement).value), rot[2]] })} />
                <span class="as-mono">{rot[1]}°</span>
              </label>
              <label class="as-fx-range">
                <span>Rot Z</span>
                <input type="range" min={-180} max={180} step={1} value={rot[2]} onInput={(e) => updateActive({ rotation: [rot[0], rot[1], Number((e.target as HTMLInputElement).value)] })} />
                <span class="as-mono">{rot[2]}°</span>
              </label>
              <label class="as-fx-range">
                <span>Offset X</span>
                <input type="range" min={-0.3} max={0.3} step={0.01} value={off[0]} onInput={(e) => updateActive({ offset: [Number(Number((e.target as HTMLInputElement).value).toFixed(2)), off[1], off[2]] })} />
                <span class="as-mono">{off[0].toFixed(2)}</span>
              </label>
              <label class="as-fx-range">
                <span>Offset Y</span>
                <input type="range" min={-0.3} max={0.3} step={0.01} value={off[1]} onInput={(e) => updateActive({ offset: [off[0], Number(Number((e.target as HTMLInputElement).value).toFixed(2)), off[2]] })} />
                <span class="as-mono">{off[1].toFixed(2)}</span>
              </label>
              <label class="as-fx-range">
                <span>FX Off Y</span>
                <input type="range" min={-0.3} max={0.8} step={0.02} value={fxOff[1]} onInput={(e) => updateActive({ fx_offset: [fxOff[0], Number(Number((e.target as HTMLInputElement).value).toFixed(2)), fxOff[2]] })} />
                <span class="as-mono">{fxOff[1].toFixed(2)}</span>
              </label>
              <pre class="as-log-box" style="max-height:160px">{JSON.stringify(active, null, 2)}</pre>
            </>
          )}
        </aside>
      </div>
    </div>
  );
}
