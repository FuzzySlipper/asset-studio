import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { mediaUrl, type AssetRecord } from './api.js';
import type { AsMotionEditorElement } from '@asset-studio/editors';

interface CatalogGlbOption {
  label: string;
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
  const [selectedClipUrl, setSelectedClipUrl] = useState<string>('');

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
    el.addEventListener('as-motion-export', onExport);
    return () => el.removeEventListener('as-motion-export', onExport);
  }, [onToast]);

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
      </div>

      <div class="as-editor-fill" style={{ flex: 1, minHeight: 0 }}>
        <as-motion-editor
          ref={editorRef}
          packs-url="/motion-data/packs"
          parahuman-packs-url="/parahuman-data/packs"
        ></as-motion-editor>
      </div>
    </div>
  );
}
