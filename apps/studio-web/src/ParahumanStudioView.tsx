import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  fetchParahumanConfig,
  fetchParahumanOverlays,
  findParahumanAssetDir,
  saveParahumanConfig,
  type AssetRecord,
} from './api';

interface ParahumanEditorElementLike extends HTMLElement {
  editor?: {
    getValue: () => Record<string, unknown>;
    setValue: (next: Record<string, unknown>) => void;
    setOverlayUrls?: (overlays: { wardrobeUrls?: string[]; garmentsUrls?: string[]; facesUrls?: string[] }) => void;
    setWardrobeOverlayUrls?: (urls: string[]) => void;
    fit?: () => void;
  } | null;
}

export interface ParahumanStudioViewProps {
  projectId: string;
  records: AssetRecord[];
  initialAssetDir?: string;
  /** Compact inline mode inside the Character Display stage (hides full character picker). */
  inline?: boolean;
  onOpenAsset?: (assetId: string) => void;
  onToast: (msg: string) => void;
}

export function ParahumanStudioView({
  projectId,
  records,
  initialAssetDir = '',
  inline = false,
  onOpenAsset,
  onToast,
}: ParahumanStudioViewProps) {
  const hostRef = useRef<ParahumanEditorElementLike | null>(null);
  const [selectedDir, setSelectedDir] = useState<string>(initialAssetDir);
  const [editorReady, setEditorReady] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [statusNote, setStatusNote] = useState('');

  // Every saved character in the active project that has a `parahuman.json`
  const characterAssets = useMemo(() => {
    const out: Array<{ id: string; name: string; dir: string }> = [];
    for (const r of records) {
      const dir = findParahumanAssetDir(r);
      if (dir) out.push({ id: r.id, name: r.name, dir });
    }
    out.sort((a, b) => a.name.localeCompare(b.name));
    return out;
  }, [records]);

  useEffect(() => {
    if (initialAssetDir) setSelectedDir(initialAssetDir);
  }, [initialAssetDir]);

  const activeChar = useMemo(
    () => characterAssets.find((c) => c.dir === selectedDir) ?? null,
    [characterAssets, selectedDir],
  );

  // Listen to custom element ready/change/save events
  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const onReady = () => setEditorReady(true);
    const onChange = () => setDirty(true);
    const onSaveEvent = () => {
      if (selectedDir) void handleSave();
    };
    el.addEventListener('as:ready', onReady);
    el.addEventListener('as:change', onChange);
    el.addEventListener('as:save', onSaveEvent);
    if (el.editor?.getValue) setEditorReady(true);
    return () => {
      el.removeEventListener('as:ready', onReady);
      el.removeEventListener('as:change', onChange);
      el.removeEventListener('as:save', onSaveEvent);
    };
  }, [selectedDir, projectId]);

  async function loadCharacterConfig(dir: string): Promise<void> {
    if (!dir) {
      setStatusNote('');
      setDirty(false);
      return;
    }
    const ed = hostRef.current?.editor;
    if (!ed) return;
    setLoading(true);
    setStatusNote(`Loading ${dir}/parahuman.json…`);
    try {
      const cfg = await fetchParahumanConfig(projectId, dir);
      ed.setValue(cfg);
      setDirty(false);
      setStatusNote(`Loaded ${dir}/parahuman.json`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setStatusNote(`Load failed: ${msg}`);
      onToast(`Failed to load parahuman.json: ${msg}`);
    } finally {
      setLoading(false);
    }
  }

  // Sync project-local Parahuman overlays (wardrobe/, garments/, faces/)
  useEffect(() => {
    if (!editorReady) return;
    let cancelled = false;
    void fetchParahumanOverlays(projectId).then(({ wardrobeUrls, garmentsUrls, facesUrls }) => {
      if (cancelled) return;
      const ed = hostRef.current?.editor;
      if (ed?.setOverlayUrls) {
        ed.setOverlayUrls({ wardrobeUrls, garmentsUrls, facesUrls });
      } else {
        ed?.setWardrobeOverlayUrls?.(wardrobeUrls);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [editorReady, projectId]);

  // Auto-load when editor becomes ready or selected character changes
  useEffect(() => {
    if (!editorReady || !selectedDir) return;
    void loadCharacterConfig(selectedDir);
  }, [editorReady, selectedDir, projectId]);

  async function handleSave(): Promise<void> {
    if (!selectedDir) {
      onToast('Select a saved character first to save parahuman.json');
      return;
    }
    const ed = hostRef.current?.editor;
    if (!ed) return;
    setSaving(true);
    try {
      const val = ed.getValue();
      await saveParahumanConfig(projectId, selectedDir, val);
      setDirty(false);
      setStatusNote(`Saved ${selectedDir}/parahuman.json`);
      onToast(`Saved ${activeChar?.name ?? selectedDir} (parahuman.json)`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      onToast(`Save failed: ${msg}`);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div style="display:flex;flex-direction:column;height:100%;width:100%;min-height:0">
      <div
        style="display:flex;align-items:center;gap:8px;padding:6px 10px;border-bottom:1px solid var(--as-border,#222b3a);background:var(--as-panel,#111722);flex-wrap:wrap;flex:0 0 auto"
      >
        {!inline ? (
          <>
            <span class="as-muted" style="font-size:12px;font-weight:600">Character:</span>
            <select
              class="as-select"
              style="min-width:210px"
              value={selectedDir}
              aria-label="Load saved character"
              onChange={(e) => setSelectedDir((e.target as HTMLSelectElement).value)}
            >
              <option value="">(Unsaved / Preset Sandbox)</option>
              {characterAssets.map((c) => (
                <option key={c.dir} value={c.dir}>
                  {c.name} ({c.dir})
                </option>
              ))}
            </select>
          </>
        ) : (
          <span style="font-size:12px;font-weight:600;color:var(--as-fg,#e5ecf6)">
            Live Parahuman Editor · {activeChar?.name ?? selectedDir}
          </span>
        )}

        {selectedDir && (
          <>
            <button
              type="button"
              class="as-btn as-btn-sm"
              disabled={loading || !editorReady}
              onClick={() => void loadCharacterConfig(selectedDir)}
            >
              {loading ? 'Loading…' : 'Reload'}
            </button>
            <button
              type="button"
              class={`as-btn as-btn-sm ${dirty ? 'as-btn-primary' : ''}`}
              disabled={saving || !editorReady}
              onClick={() => void handleSave()}
            >
              {saving ? 'Saving…' : dirty ? 'Save parahuman.json *' : 'Save parahuman.json'}
            </button>
          </>
        )}

        {!inline && activeChar && onOpenAsset && (
          <button
            type="button"
            class="as-btn as-btn-sm"
            onClick={() => onOpenAsset(activeChar.id)}
          >
            View Baked Asset ↗
          </button>
        )}

        {statusNote && (
          <span class="as-muted" style="font-size:11px;margin-left:auto">
            {statusNote}
          </span>
        )}
      </div>

      <div class="as-editor-fill" style="flex:1 1 auto;min-height:0">
        <as-parahuman-editor
          ref={hostRef as never}
          packs-url="/parahuman-data/packs"
          wardrobe-url="/parahuman-data/wardrobe"
          garments-url="/parahuman-data/garments"
          faces-url="/parahuman-data/faces"
        ></as-parahuman-editor>
      </div>
    </div>
  );
}
