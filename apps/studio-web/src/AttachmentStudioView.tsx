import { useEffect, useRef, useState } from 'preact/hooks';
import { apiBase, apiJson, type AssetRecord, mediaUrl } from './api.js';
import type { AsAttachmentEditorElement, AttachmentSpec } from '@asset-studio/editors';

interface AttachmentRecord {
  type: 'attachment';
  id: string;
  name?: string;
  socket: string;
  sprite?: string;
  mesh?: string;
  vdtm?: string;
  height?: number;
  pivot?: [number, number];
  offset?: [number, number, number];
  rotation?: [number, number, number];
  scale?: number;
  hand_pose?: 'auto' | 'fist' | 'open' | 'hidden';
  fx?: string;
  fx_offset?: [number, number, number];
  [key: string]: unknown;
}

const STANDARD_SOCKETS = ['hand_r', 'hand_l', 'weapon_r', 'weapon_l', 'back', 'head', 'waist', 'offhand'] as const;
const HAND_POSES = ['auto', 'fist', 'open', 'hidden'] as const;

export function AttachmentStudioView({
  projectId,
  records,
  initialId,
  onToast,
}: {
  projectId: string;
  records: AssetRecord[];
  initialId?: string;
  onToast: (msg: string) => void;
}) {
  const [rawPack, setRawPack] = useState<Array<Record<string, unknown>>>([]);
  const [selectedId, setSelectedId] = useState<string>('');
  const [viewMode, setViewMode] = useState<'gizmo3d' | 'grip2d'>('gizmo3d');
  const [characterMeshUrl, setCharacterMeshUrl] = useState<string>('');
  const [saving, setSaving] = useState<boolean>(false);
  const editorRef = useRef<AsAttachmentEditorElement | null>(null);
  const fromGizmoRef = useRef(false);
  const selectedIdRef = useRef('');
  selectedIdRef.current = selectedId;

  const load = async () => {
    if (!projectId) return;
    try {
      const res = await apiJson<{ data?: Array<Record<string, unknown>> }>(`${apiBase(projectId)}/packs?path=attachments.json`);
      const arr = Array.isArray(res.data) ? res.data : [];
      setRawPack(arr);
      const wanted = initialId && arr.find((x) => x.type === 'attachment' && x.id === initialId);
      const firstAtt = wanted || arr.find((x) => x.type === 'attachment');
      if (firstAtt && typeof firstAtt.id === 'string' && (wanted || !arr.some((x) => x.type === 'attachment' && x.id === selectedIdRef.current))) {
        setSelectedId(firstAtt.id);
      }
    } catch {
      setRawPack([]);
    }
  };

  useEffect(() => {
    setSelectedId(initialId ?? '');
    setCharacterMeshUrl('');
    if (!projectId) return;
    void load();
  }, [projectId, initialId]);

  // Discover candidate character GLBs (exclude attachments/ and prioritize puppets/characters first)
  const characterMeshes = records
    .filter((r) => r.category !== 'attachments')
    .sort((a, b) => {
      const rank = (cat: string) => (cat === 'puppets' || cat === 'characters' ? 0 : 1);
      return rank(a.category) - rank(b.category) || a.name.localeCompare(b.name);
    })
    .flatMap((r) =>
      r.runtimeFiles
        .filter((f) => f.path.toLowerCase().endsWith('.glb'))
        .map((f) => ({ label: `${r.name} (${f.path.split('/').pop()})`, url: mediaUrl(projectId, f) })),
    );

  useEffect(() => {
    if (!characterMeshUrl && characterMeshes.length > 0) {
      setCharacterMeshUrl(characterMeshes[0].url);
    }
  }, [characterMeshUrl, characterMeshes.length]);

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
    const targetId = selectedIdRef.current;
    setRawPack((prev) =>
      prev.map((item) => (item.type === 'attachment' && item.id === targetId ? { ...item, ...patch } : item)),
    );
  };

  const activeSpriteFile = active?.sprite ? assetFileMap[active.sprite] : undefined;
  const activeSpriteUrl = activeSpriteFile && projectId ? `${apiBase(projectId)}/media/runtime/${activeSpriteFile}` : '';
  const activeMeshUrl = active?.mesh && projectId ? `${apiBase(projectId)}/media/runtime/${active.mesh}` : '';
  const activeSpecKey = active
    ? JSON.stringify([
        active.id,
        active.socket,
        active.offset ?? [0, 0, 0],
        active.rotation ?? [0, 0, 0],
        active.scale ?? 1,
        active.hand_pose ?? 'auto',
        active.fx ?? '',
        active.fx_offset ?? null,
      ])
    : '';

  // Sync active attachment transform into mounted <as-attachment-editor> 3D TransformControls gizmo
  useEffect(() => {
    if (fromGizmoRef.current) {
      fromGizmoRef.current = false;
      return;
    }
    const el = editorRef.current;
    if (!el?.editor || !active || viewMode !== 'gizmo3d') return;
    const spec: AttachmentSpec = {
      type: 'attachment',
      id: active.id,
      name: active.name,
      socket: active.socket || 'hand_r',
      mesh: active.mesh,
      sprite: active.sprite,
      vdtm: active.vdtm,
      offset: active.offset ?? [0, 0, 0],
      rotation: active.rotation ?? [0, 0, 0],
      scale: active.scale ?? 1,
      hand_pose: active.hand_pose ?? 'auto',
      fx: active.fx,
      fx_offset: active.fx_offset,
    };
    el.editor.setValue(spec);
  }, [activeSpecKey, viewMode]);

  // Mount the active attachment's 3D mesh or 2D sprite onto the socket gizmo anchor
  useEffect(() => {
    const el = editorRef.current;
    if (!el?.editor || !active || viewMode !== 'gizmo3d') return;
    void el.editor.setAttachmentVisual(
      activeMeshUrl
        ? { meshUrl: activeMeshUrl }
        : activeSpriteUrl
          ? { spriteUrl: activeSpriteUrl, height: active.height ?? 0.5, pivot: active.pivot ?? [0.5, 0.25] }
          : null,
    );
  }, [active?.id, activeMeshUrl, activeSpriteUrl, active?.height, active?.pivot?.[0], active?.pivot?.[1], viewMode]);

  useEffect(() => {
    const el = editorRef.current;
    if (!el?.editor || !characterMeshUrl || viewMode !== 'gizmo3d') return;
    void el.editor.loadCharacterMesh(characterMeshUrl).catch(() => {});
  }, [characterMeshUrl, viewMode]);

  const savePackRef = useRef<() => Promise<void>>(async () => {});

  useEffect(() => {
    const el = editorRef.current;
    if (!el || viewMode !== 'gizmo3d') return;
    const onChange = (ev: Event) => {
      const detail = (ev as CustomEvent<AttachmentSpec>).detail;
      if (!detail) return;
      fromGizmoRef.current = true;
      updateActive({
        socket: detail.socket,
        offset: detail.offset,
        rotation: detail.rotation,
        scale: detail.scale,
        hand_pose: detail.hand_pose,
        fx: detail.fx,
      });
    };
    const onSave = () => void savePackRef.current();
    el.addEventListener('as:change', onChange);
    el.addEventListener('as:save', onSave);
    return () => {
      el.removeEventListener('as:change', onChange);
      el.removeEventListener('as:save', onSave);
    };
  }, [viewMode, active?.id]);

  const addAttachment = () => {
    const id = `attachment_${attachments.length + 1}`;
    const next: AttachmentRecord = {
      type: 'attachment',
      id,
      name: `New Attachment ${attachments.length + 1}`,
      socket: 'hand_r',
      height: 0.5,
      pivot: [0.5, 0.2],
      offset: [0, 0, 0],
      rotation: [0, 0, 0],
      scale: 1,
      hand_pose: 'fist',
      fx_offset: [0, 0.25, 0],
    };
    setRawPack((prev) => [...prev, next]);
    setSelectedId(id);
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
  savePackRef.current = savePack;

  const spriteFile = active?.sprite ? assetFileMap[active.sprite] : undefined;
  const spriteUrl = spriteFile ? `${apiBase(projectId)}/media/runtime/${spriteFile}` : '';
  const piv = active?.pivot ?? [0.5, 0.5];
  const off = active?.offset ?? [0, 0, 0];
  const rot = active?.rotation ?? [0, 0, 0];
  const fxOff = active?.fx_offset ?? [0, 0.25, 0];

  const validationIssues: string[] = [];
  if (active) {
    if (!STANDARD_SOCKETS.includes(active.socket as (typeof STANDARD_SOCKETS)[number])) {
      validationIssues.push(`non-standard socket "${active.socket}"`);
    }
    if (!active.mesh && !active.sprite && !active.vdtm) {
      validationIssues.push('needs mesh, sprite, or vdtm ref');
    }
  }

  return (
    <div class="as-detail-shell">
      <div class="as-toolbar">
        <div class="as-toolbar-group">
          <strong>⚔ Socket Attachment Studio</strong>
          <span class="as-pill as-pill-gold">{attachments.length} attachments</span>
          <button type="button" class={`as-btn as-btn-sm ${viewMode === 'gizmo3d' ? 'active' : ''}`} onClick={() => setViewMode('gizmo3d')}>
            3D Gizmo Editor
          </button>
          <button type="button" class={`as-btn as-btn-sm ${viewMode === 'grip2d' ? 'active' : ''}`} onClick={() => setViewMode('grip2d')}>
            2D Grip Pivot
          </button>
          {viewMode === 'gizmo3d' && characterMeshes.length > 0 && (
            <select
              class="as-select"
              value={characterMeshUrl}
              onChange={(e) => setCharacterMeshUrl((e.target as HTMLSelectElement).value)}
              title="Reference character mesh for 3D socket gizmo"
            >
              {characterMeshes.map((cm) => (
                <option key={cm.url} value={cm.url}>Host Mesh: {cm.label}</option>
              ))}
            </select>
          )}
        </div>
        <div class="as-toolbar-group">
          <button type="button" class="as-btn as-btn-sm" onClick={addAttachment}>+ New Attachment</button>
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
                    {sf ? <img src={`${apiBase(projectId)}/media/runtime/${sf}`} alt={att.id} /> : att.vdtm ? '🎭' : '🧊'}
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
          {!active ? (
            <div class="as-muted">Select or create an attachment on the left.</div>
          ) : viewMode === 'gizmo3d' ? (
            <as-attachment-editor
              ref={(el: unknown) => { editorRef.current = el as AsAttachmentEditorElement | null; }}
              character-src={characterMeshUrl}
              style="width:100%;height:100%"
            ></as-attachment-editor>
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
                Socket: {active.socket} · Grip Pivot: [{piv[0]}, {piv[1]}] · Height: {active.height ?? 0.5}m · Rot Z: {rot[2]}°
              </div>
            </>
          ) : (
            <div class="as-muted">No 2D sprite on {active.id} — use 3D Gizmo Editor mode.</div>
          )}
        </div>

        <aside class="as-inspector">
          <div class="as-row-head">
            <h3>Socket Transform &amp; Refs</h3>
            <span class={`as-pill ${validationIssues.length === 0 ? 'as-pill-ok' : 'as-pill-warn'}`}>
              {validationIssues.length === 0 ? 'valid' : `${validationIssues.length} issue`}
            </span>
          </div>
          {validationIssues.length > 0 && <div class="as-stale-banner">{validationIssues.join(' · ')}</div>}
          {active && (
            <>
              <label class="as-fx-row">
                <span>ID</span>
                <input class="as-select" value={active.id} onInput={(e) => updateActive({ id: (e.target as HTMLInputElement).value })} />
              </label>
              <label class="as-fx-row">
                <span>Socket</span>
                <select class="as-select" value={active.socket} onChange={(e) => updateActive({ socket: (e.target as HTMLSelectElement).value })}>
                  {STANDARD_SOCKETS.map((s) => (
                    <option key={s} value={s}>{s}</option>
                  ))}
                </select>
              </label>
              <label class="as-fx-row">
                <span>Hand Pose</span>
                <select class="as-select" value={active.hand_pose ?? 'auto'} onChange={(e) => updateActive({ hand_pose: (e.target as HTMLSelectElement).value as AttachmentRecord['hand_pose'] })}>
                  {HAND_POSES.map((h) => (
                    <option key={h} value={h}>{h}</option>
                  ))}
                </select>
              </label>
              <label class="as-fx-row">
                <span>Mesh / GLB</span>
                <input class="as-select" value={active.mesh ?? ''} placeholder="attachments/iron_sword.glb" onInput={(e) => updateActive({ mesh: (e.target as HTMLInputElement).value || undefined })} />
              </label>
              <label class="as-fx-row">
                <span>Sprite ID</span>
                <input class="as-select" value={active.sprite ?? ''} placeholder="broadsword_att_img" onInput={(e) => updateActive({ sprite: (e.target as HTMLInputElement).value || undefined })} />
              </label>
              <label class="as-fx-row">
                <span>VDTM Ref</span>
                <input class="as-select" value={active.vdtm ?? ''} placeholder="optional .vdtm / .rvdtm" onInput={(e) => updateActive({ vdtm: (e.target as HTMLInputElement).value || undefined })} />
              </label>
              <label class="as-fx-row">
                <span>Enchant FX</span>
                <select class="as-select" value={active.fx ?? ''} onChange={(e) => updateActive({ fx: (e.target as HTMLSelectElement).value || undefined })}>
                  <option value="">(none)</option>
                  {fxIds.map((f) => (
                    <option key={f} value={f}>{f}</option>
                  ))}
                </select>
              </label>
              <label class="as-fx-range">
                <span>Height (m)</span>
                <input type="range" min={0.1} max={1.8} step={0.02} value={active.height ?? 0.5} onInput={(e) => updateActive({ height: Number(Number((e.target as HTMLInputElement).value).toFixed(2)) })} />
                <span class="as-mono">{(active.height ?? 0.5).toFixed(2)}m</span>
              </label>
              <label class="as-fx-range">
                <span>Scale</span>
                <input type="range" min={0.2} max={2.5} step={0.05} value={active.scale ?? 1} onInput={(e) => updateActive({ scale: Number(Number((e.target as HTMLInputElement).value).toFixed(2)) })} />
                <span class="as-mono">{(active.scale ?? 1).toFixed(2)}</span>
              </label>
              {(['X', 'Y', 'Z'] as const).map((axis, idx) => (
                <label key={`off-${axis}`} class="as-fx-range">
                  <span>Offset {axis}</span>
                  <input
                    type="range" min={-0.4} max={0.4} step={0.01} value={off[idx]}
                    onInput={(e) => {
                      const next: [number, number, number] = [...off];
                      next[idx] = Number(Number((e.target as HTMLInputElement).value).toFixed(2));
                      updateActive({ offset: next });
                    }}
                  />
                  <span class="as-mono">{off[idx].toFixed(2)}</span>
                </label>
              ))}
              {(['X', 'Y', 'Z'] as const).map((axis, idx) => (
                <label key={`rot-${axis}`} class="as-fx-range">
                  <span>Rot {axis}</span>
                  <input
                    type="range" min={-180} max={180} step={1} value={rot[idx]}
                    onInput={(e) => {
                      const next: [number, number, number] = [...rot];
                      next[idx] = Number((e.target as HTMLInputElement).value);
                      updateActive({ rotation: next });
                    }}
                  />
                  <span class="as-mono">{rot[idx]}°</span>
                </label>
              ))}
              {(['X', 'Y', 'Z'] as const).map((axis, idx) => (
                <label key={`fxoff-${axis}`} class="as-fx-range">
                  <span>FX Off {axis}</span>
                  <input
                    type="range" min={-0.5} max={0.8} step={0.02} value={fxOff[idx]}
                    onInput={(e) => {
                      const next: [number, number, number] = [...fxOff];
                      next[idx] = Number(Number((e.target as HTMLInputElement).value).toFixed(2));
                      updateActive({ fx_offset: next });
                    }}
                  />
                  <span class="as-mono">{fxOff[idx].toFixed(2)}</span>
                </label>
              ))}
            </>
          )}
        </aside>
      </div>
    </div>
  );
}
