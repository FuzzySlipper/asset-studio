import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { fetchParahumanConfig, fetchParahumanOverlays, mediaUrl, type AssetRecord } from './api.js';
import type { AsMotionEditorElement, MotionAuthorSavePayload, MotionSpec, ParahumanRecipeInput } from '@asset-studio/editors';

interface SavedMotionEntry {
  id: string;
  name: string;
  hasGlb: boolean;
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

interface CatalogGlbOption {
  label: string;
  assetDir?: string;
  name: string;
  url: string;
}

export function MotionStudioView({
  projectId,
  records,
  onToast,
}: {
  projectId: string;
  records: AssetRecord[];
  onToast: (msg: string) => void;
}) {
  const editorRef = useRef<AsMotionEditorElement | null>(null);
  const [selectedModelUrl, setSelectedModelUrl] = useState<string>('');
  const [selectedRecipeUrl, setSelectedRecipeUrl] = useState<string>('');
  const [selectedClipUrl, setSelectedClipUrl] = useState<string>('');
  const [savedMotions, setSavedMotions] = useState<SavedMotionEntry[]>([]);
  const [selectedMotionId, setSelectedMotionId] = useState<string>('');

  const refreshSavedMotions = useCallback(async () => {
    try {
      const res = await fetch(`/api/v1/p/${encodeURIComponent(projectId)}/motions`);
      if (!res.ok) return;
      const data = (await res.json()) as { motions?: SavedMotionEntry[] };
      setSavedMotions(data.motions ?? []);
    } catch {
      // ignore offline
    }
  }, [projectId]);

  useEffect(() => {
    void refreshSavedMotions();
  }, [refreshSavedMotions]);

  const catalogGlbs = useMemo<CatalogGlbOption[]>(() => {
    const out: CatalogGlbOption[] = [];
    for (const rec of records) {
      const files = [...rec.runtimeFiles, ...(rec.authoringFiles ?? [])];
      const seen = new Set<string>();
      for (const f of files) {
        if (seen.has(f.path)) continue;
        if (!/\.(glb|gltf)$/i.test(f.path)) continue;
        seen.add(f.path);
        const base = f.path.split('/').pop() ?? f.path;
        out.push({
          label: `${rec.name} (${base})`,
          name: rec.name,
          url: mediaUrl(projectId, f),
        });
      }
    }
    return out.sort((a, b) => a.label.localeCompare(b.label));
  }, [projectId, records]);

  const catalogRecipes = useMemo<CatalogGlbOption[]>(() => {
    const out: CatalogGlbOption[] = [];
    for (const rec of records) {
      const files = [...rec.runtimeFiles, ...(rec.authoringFiles ?? [])];
      const seen = new Set<string>();
      for (const f of files) {
        if (seen.has(f.path)) continue;
        if (!/(^|\/)parahuman\.json$/i.test(f.path)) continue;
        seen.add(f.path);
        out.push({
          label: rec.name,
          assetDir: f.path.replace(/\/?parahuman\.json$/i, ''),
          name: rec.name,
          url: mediaUrl(projectId, f),
        });
      }
    }
    return out.sort((a, b) => a.label.localeCompare(b.label));
  }, [projectId, records]);

  const handleLoadCatalogRecipe = async () => {
    const entry = catalogRecipes.find((x) => x.url === selectedRecipeUrl);
    if (!entry || !editorRef.current?.editor) return;
    try {
      const res = await fetch(entry.url);
      if (!res.ok) {
        onToast(`Failed to load recipe ${entry.name}: HTTP ${res.status}`);
        return;
      }
      let recipe = (await res.json()) as ParahumanRecipeInput;
      if (recipe.gnmFit && !recipe.gnmFit.pack && entry.assetDir) {
        recipe = await fetchParahumanConfig(projectId, entry.assetDir) as ParahumanRecipeInput;
      }
      const overlays = await fetchParahumanOverlays(projectId);
      await editorRef.current.editor.loadParahumanRecipe(recipe, entry.name, overlays);
      onToast(`Loaded textured Parahuman recipe "${entry.name}"`);
    } catch (err) {
      onToast(`Failed to load recipe: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  useEffect(() => {
    const el = editorRef.current;
    if (!el) return;
    const onExport = (ev: Event) => {
      const detail = (ev as CustomEvent<{ filename?: string; bytes?: number; clipCount?: number }>).detail;
      if (detail?.filename) {
        const kb = detail.bytes ? ` (${(detail.bytes / 1024).toFixed(1)} KB)` : '';
        onToast(`Exported ${detail.filename}${kb}`);
      }
    };
    const onSave = (ev: Event) => {
      const ce = ev as CustomEvent<MotionAuthorSavePayload>;
      if (!ce.detail) return;
      ev.preventDefault();
      const { id, spec, glbBytes } = ce.detail;
      void (async () => {
        try {
          const res = await fetch(`/api/v1/p/${encodeURIComponent(projectId)}/motions/${encodeURIComponent(id)}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ spec, glbBase64: bytesToBase64(glbBytes) }),
          });
          if (!res.ok) {
            onToast(`Failed to save motion ${id}: HTTP ${res.status}`);
            return;
          }
          onToast(`Saved motions/${id}.motion.json + ${id}.glb`);
          void refreshSavedMotions();
        } catch (err) {
          onToast(`Failed to save motion: ${err instanceof Error ? err.message : String(err)}`);
        }
      })();
    };
    el.addEventListener('as-motion-export', onExport);
    el.addEventListener('as-motion-save', onSave);
    return () => {
      el.removeEventListener('as-motion-export', onExport);
      el.removeEventListener('as-motion-save', onSave);
    };
  }, [onToast, projectId, refreshSavedMotions]);

  const handleLoadCatalogModel = async () => {
    const entry = catalogGlbs.find((x) => x.url === selectedModelUrl);
    if (!entry || !editorRef.current?.editor) return;
    await editorRef.current.editor.loadModel(entry.url, entry.name);
    onToast(`Loaded ${entry.name} into Motion Editor`);
  };

  const handleRetargetCatalogClip = async () => {
    const entry = catalogGlbs.find((x) => x.url === selectedClipUrl);
    if (!entry || !editorRef.current?.editor) return;
    const count = await editorRef.current.editor.importClips(entry.url, entry.name);
    onToast(count > 0 ? `Imported & retargeted ${count} clip(s) from ${entry.name}` : `No animation clips found in ${entry.name}`);
  };

  const handleLoadSavedMotion = async () => {
    if (!selectedMotionId || !editorRef.current?.editor) return;
    try {
      const res = await fetch(`/api/v1/p/${encodeURIComponent(projectId)}/motions/${encodeURIComponent(selectedMotionId)}`);
      if (!res.ok) {
        onToast(`Could not load motion ${selectedMotionId}`);
        return;
      }
      const spec = (await res.json()) as MotionSpec;
      editorRef.current.editor.loadMotionSpec(spec);
      onToast(`Loaded motions/${selectedMotionId}.motion.json into Author tab`);
    } catch (err) {
      onToast(`Load failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', gap: '8px' }}>
      <div
        class="as-ed-toolbar"
        style={{ borderRadius: '6px', border: '1px solid #2d3748' }}
      >
        <span class="as-ed-meta">Catalog Model:</span>
        <select
          class="as-ed-select"
          value={selectedModelUrl}
          onChange={(e) => setSelectedModelUrl((e.target as HTMLSelectElement).value)}
          style={{ maxWidth: '240px' }}
        >
          <option value="">-- Built-in Mannequin / Upload --</option>
          {catalogGlbs.map((g) => (
            <option key={g.url} value={g.url}>
              {g.label}
            </option>
          ))}
        </select>
        <button
          type="button"
          class="as-ed-btn"
          disabled={!selectedModelUrl}
          onClick={() => void handleLoadCatalogModel()}
        >
          Load Model
        </button>

        {catalogRecipes.length > 0 && (
          <>
            <span class="as-ed-meta" style={{ marginLeft: '8px' }}>Parahuman Recipe:</span>
            <select
              class="as-ed-select"
              value={selectedRecipeUrl}
              onChange={(e) => setSelectedRecipeUrl((e.target as HTMLSelectElement).value)}
              style={{ maxWidth: '180px' }}
            >
              <option value="">-- Character recipe --</option>
              {catalogRecipes.map((r) => (
                <option key={`recipe-${r.url}`} value={r.url}>
                  {r.label}
                </option>
              ))}
            </select>
            <button
              type="button"
              class="as-ed-btn"
              disabled={!selectedRecipeUrl}
              onClick={() => void handleLoadCatalogRecipe()}
            >
              Load Recipe
            </button>
          </>
        )}

        <span class="as-ed-meta" style={{ marginLeft: '8px' }}>Catalog Clip GLB:</span>
        <select
          class="as-ed-select"
          value={selectedClipUrl}
          onChange={(e) => setSelectedClipUrl((e.target as HTMLSelectElement).value)}
          style={{ maxWidth: '220px' }}
        >
          <option value="">-- Select animated GLB --</option>
          {catalogGlbs.map((g) => (
            <option key={`clip-${g.url}`} value={g.url}>
              {g.label}
            </option>
          ))}
        </select>
        <button
          type="button"
          class="as-ed-btn"
          disabled={!selectedClipUrl}
          onClick={() => void handleRetargetCatalogClip()}
        >
          Import &amp; Retarget
        </button>

        {savedMotions.length > 0 && (
          <>
            <span class="as-ed-meta" style={{ marginLeft: '8px' }}>Authored Motion:</span>
            <select
              class="as-ed-select"
              value={selectedMotionId}
              onChange={(e) => setSelectedMotionId((e.target as HTMLSelectElement).value)}
              style={{ maxWidth: '180px' }}
            >
              <option value="">-- Project motions --</option>
              {savedMotions.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name} ({m.id})
                </option>
              ))}
            </select>
            <button
              type="button"
              class="as-ed-btn"
              disabled={!selectedMotionId}
              onClick={() => void handleLoadSavedMotion()}
            >
              Edit in Author
            </button>
          </>
        )}
      </div>

      <div class="as-editor-fill" style={{ flex: 1, minHeight: 0 }}>
        <as-motion-editor
          ref={editorRef}
          packs-url="/motion-data/packs"
          parahuman-packs-url="/parahuman-data/packs"
          parahuman-data-url="/parahuman-data"
        ></as-motion-editor>
      </div>
    </div>
  );
}
