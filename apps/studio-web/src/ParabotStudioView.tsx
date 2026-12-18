import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { ParabotEditorHandle } from '@asset-studio/editors';
import type { ParabotFamilyId, ParabotRecipe } from '@asset-studio/parabot';
import { mediaUrl, type AssetFile, type AssetRecord } from './api.js';

interface ParabotEditorElementLike extends HTMLElement {
  editor?: ParabotEditorHandle | null;
}

interface ParabotRecipeAsset {
  assetId: string;
  name: string;
  file: AssetFile;
}

interface ParabotKitEntry {
  label: string;
  baseUrl: string;
}

function findParabotRecipeFile(record: AssetRecord): AssetFile | null {
  const all = [...(record.authoringFiles ?? []), ...(record.runtimeFiles ?? [])];
  for (const f of all) {
    const p = f.path.toLowerCase();
    if (
      p === 'parabot.recipe.json' ||
      p.endsWith('/parabot.recipe.json') ||
      p.endsWith('.parabot.json') ||
      (p.includes('parabot') && p.endsWith('.recipe.json'))
    ) {
      return f;
    }
  }
  return null;
}

function findProjectKitEntries(projectId: string, records: AssetRecord[]): ParabotKitEntry[] {
  const seen = new Set<string>();
  const out: ParabotKitEntry[] = [];
  for (const r of records) {
    const all = [...(r.authoringFiles ?? []), ...(r.runtimeFiles ?? [])];
    for (const f of all) {
      const p = f.path.toLowerCase();
      if ((p.includes('parabot') || p.includes('kits/')) && (p === 'index.json' || p.endsWith('/index.json'))) {
        const idxUrl = mediaUrl(projectId, f);
        const baseUrl = idxUrl.replace(/\/index\.json$/i, '');
        if (!seen.has(baseUrl)) {
          seen.add(baseUrl);
          const dirLabel = f.path.replace(/\/?index\.json$/i, '') || r.name;
          out.push({ label: dirLabel, baseUrl });
        }
      }
    }
  }
  out.sort((a, b) => a.label.localeCompare(b.label));
  return out;
}

export interface ParabotStudioViewProps {
  projectId: string;
  records: AssetRecord[];
  initialFamily?: ParabotFamilyId;
  onOpenAsset?: (assetId: string) => void;
  onToast: (msg: string) => void;
}

export function ParabotStudioView({
  projectId,
  records,
  initialFamily = 'biped-bot',
  onOpenAsset,
  onToast,
}: ParabotStudioViewProps) {
  const hostRef = useRef<ParabotEditorElementLike | null>(null);
  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;
  const loadedRecipeKeyRef = useRef<string>('');
  const [editorReady, setEditorReady] = useState(false);
  const [selectedAssetId, setSelectedAssetId] = useState<string>('');
  const [loading, setLoading] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [statusNote, setStatusNote] = useState('Built-in starter kits ready (biped-bot & hexapod-bug)');

  const parabotAssets = useMemo<ParabotRecipeAsset[]>(() => {
    const out: ParabotRecipeAsset[] = [];
    for (const r of records) {
      const file = findParabotRecipeFile(r);
      if (file) out.push({ assetId: r.id, name: r.name, file });
    }
    out.sort((a, b) => a.name.localeCompare(b.name));
    return out;
  }, [records]);

  const projectKits = useMemo(
    () => findProjectKitEntries(projectId, records),
    [projectId, records],
  );

  const activeAsset = useMemo(
    () => parabotAssets.find((a) => a.assetId === selectedAssetId) ?? null,
    [parabotAssets, selectedAssetId],
  );

  // Stable primitive key so notification/toast rerenders or records array churn never reload the open recipe.
  const activeAssetKey = activeAsset
    ? `${projectId}::${activeAsset.assetId}::${activeAsset.file.mount}::${activeAsset.file.mountPath}`
    : '';
  const activeAssetRef = useRef<ParabotRecipeAsset | null>(activeAsset);
  activeAssetRef.current = activeAsset;

  // Wire custom element lifecycle events once (reads latest onToast via ref)
  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const onReady = () => setEditorReady(true);
    const onChange = () => setDirty(true);
    const onSave = (ev: Event) => {
      const detail = (ev as CustomEvent<{ recipe?: ParabotRecipe }>).detail;
      const recipe = detail?.recipe ?? el.editor?.getRecipe();
      if (!recipe) return;
      const json = JSON.stringify(recipe, null, 2) + '\n';
      if (navigator.clipboard?.writeText) {
        void navigator.clipboard.writeText(json).catch(() => {});
      }
      const blob = new Blob([json], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${recipe.id || 'parabot'}.recipe.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setDirty(false);
      setStatusNote(`Exported ${recipe.id || 'parabot'}.recipe.json`);
      onToastRef.current(`Saved ${recipe.id || 'parabot'}.recipe.json (downloaded + copied to clipboard)`);
    };
    el.addEventListener('as:ready', onReady);
    el.addEventListener('as:change', onChange);
    el.addEventListener('as:save', onSave);
    if (el.editor?.getRecipe) setEditorReady(true);
    return () => {
      el.removeEventListener('as:ready', onReady);
      el.removeEventListener('as:change', onChange);
      el.removeEventListener('as:save', onSave);
    };
  }, []);

  // Load selected project recipe into <as-parabot-editor> strictly when (projectId, activeAssetKey) changes
  useEffect(() => {
    if (!editorReady) return;
    if (!activeAssetKey) {
      loadedRecipeKeyRef.current = '';
      return;
    }
    if (loadedRecipeKeyRef.current === activeAssetKey) return;
    const targetAsset = activeAssetRef.current;
    const ed = hostRef.current?.editor;
    if (!targetAsset || !ed) return;
    let cancelled = false;
    setLoading(true);
    setStatusNote(`Loading ${targetAsset.file.path}…`);
    void fetch(mediaUrl(projectId, targetAsset.file), { cache: 'no-cache' })
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const parsed = (await res.json()) as ParabotRecipe;
        if (!parsed || parsed.schema !== 'parabot-recipe/1') {
          throw new Error('File is not a valid parabot-recipe/1 document');
        }
        if (cancelled) return;
        await ed.setRecipe(parsed);
        loadedRecipeKeyRef.current = activeAssetKey;
        setDirty(false);
        setStatusNote(`Loaded ${targetAsset.file.path}`);
      })
      .catch((err) => {
        if (cancelled) return;
        const msg = err instanceof Error ? err.message : String(err);
        setStatusNote(`Load failed: ${msg}`);
        onToastRef.current(`Failed to load Parabot recipe: ${msg}`);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [editorReady, projectId, activeAssetKey]);

  async function handleLoadProjectKit(baseUrl: string): Promise<void> {
    if (!baseUrl) return;
    const ed = hostRef.current?.editor;
    if (!ed) return;
    setLoading(true);
    setStatusNote(`Loading project kit from ${baseUrl}…`);
    try {
      await ed.loadKitUrl(baseUrl);
      const count = ed.getCatalog().listParts({ includeMirrors: false }).length;
      setStatusNote(`Kit loaded (${count} authored parts in catalog)`);
      onToast(`Loaded Parabot kit (${count} parts total)`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setStatusNote(`Kit load failed: ${msg}`);
      onToast(`Failed to load Parabot kit: ${msg}`);
    } finally {
      setLoading(false);
    }
  }

  return (
    <div class="as-editor-context-wrap" style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      <div class="as-editor-context-bar" style={{ gap: '8px', flexWrap: 'wrap' }}>
        <strong style={{ fontSize: '13px' }}>Parabot Studio</strong>
        <select
          class="as-select"
          value={selectedAssetId}
          disabled={loading}
          onChange={(e) => setSelectedAssetId((e.target as HTMLSelectElement).value)}
          title="Select a project Parabot recipe or use the built-in starter kit sandbox"
        >
          <option value="">Starter Kit Sandbox (Offline Built-in)</option>
          {parabotAssets.map((a) => (
            <option key={a.assetId} value={a.assetId}>
              {a.name} — {a.file.path}
            </option>
          ))}
        </select>

        {projectKits.length > 0 && (
          <select
            class="as-select"
            value=""
            disabled={loading || !editorReady}
            onChange={(e) => {
              const val = (e.target as HTMLSelectElement).value;
              if (val) void handleLoadProjectKit(val);
            }}
            title="Layer a project Parabot kit directory into the editor catalog"
          >
            <option value="">+ Load Project Kit…</option>
            {projectKits.map((k) => (
              <option key={k.baseUrl} value={k.baseUrl}>
                {k.label}
              </option>
            ))}
          </select>
        )}

        {activeAsset && onOpenAsset && (
          <button
            type="button"
            class="as-btn as-btn-sm"
            onClick={() => onOpenAsset(activeAsset.assetId)}
          >
            Open Asset
          </button>
        )}

        <span style={{ flex: 1 }} />
        <span class="as-muted" style={{ fontSize: '12px' }}>
          {dirty ? '● ' : ''}
          {statusNote}
        </span>
      </div>

      <div class="as-editor-fill" style={{ flex: 1, minHeight: 0 }}>
        <as-parabot-editor
          ref={(el: unknown) => {
            hostRef.current = el as ParabotEditorElementLike | null;
          }}
          family={initialFamily}
        ></as-parabot-editor>
      </div>
    </div>
  );
}
