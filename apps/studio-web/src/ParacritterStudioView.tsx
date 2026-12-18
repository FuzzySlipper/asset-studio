import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { ParacritterEditorHandle } from '@asset-studio/editors';
import { parseCritterRecipe, serializeCritterRecipe, type CritterRecipe } from '@asset-studio/paracritter';
import { mediaUrl, type AssetFile, type AssetRecord } from './api.js';

interface ParacritterEditorElementLike extends HTMLElement {
  editor?: ParacritterEditorHandle | null;
}

interface ParacritterAssetEntry {
  assetId: string;
  name: string;
  kind: 'recipe' | 'aspack' | 'glb';
  file: AssetFile;
}

function findParacritterFile(record: AssetRecord): { kind: 'recipe' | 'aspack' | 'glb'; file: AssetFile } | null {
  const all = [...(record.authoringFiles ?? []), ...(record.runtimeFiles ?? [])];
  for (const f of all) {
    const p = f.path.toLowerCase();
    if (
      p === 'paracritter.recipe.json' ||
      p.endsWith('/paracritter.recipe.json') ||
      p.endsWith('.paracritter.recipe.json') ||
      (p.includes('paracritter') && p.endsWith('.recipe.json'))
    ) {
      return { kind: 'recipe', file: f };
    }
  }
  for (const f of all) {
    const p = f.path.toLowerCase();
    if (p.endsWith('.aspack') && (p.includes('critter') || p.includes('creature') || p.includes('species'))) {
      return { kind: 'aspack', file: f };
    }
  }
  for (const f of all) {
    const p = f.path.toLowerCase();
    if (p.endsWith('.glb') && (p.includes('creature') || p.includes('mount') || p.includes('animal') || p.includes('critter'))) {
      return { kind: 'glb', file: f };
    }
  }
  return null;
}

export interface ParacritterStudioViewProps {
  projectId: string;
  records: AssetRecord[];
  initialSpecies?: string;
  onOpenAsset?: (assetId: string) => void;
  onToast: (msg: string) => void;
}

export function ParacritterStudioView({
  projectId,
  records,
  initialSpecies,
  onOpenAsset,
  onToast,
}: ParacritterStudioViewProps) {
  const hostRef = useRef<ParacritterEditorElementLike | null>(null);
  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;
  const loadedKeyRef = useRef<string>('');
  const [editorReady, setEditorReady] = useState(false);
  const [selectedAssetId, setSelectedAssetId] = useState<string>('');
  const [loading, setLoading] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [statusNote, setStatusNote] = useState('Serving species packs from /paracritter-data/packs');

  const critterAssets = useMemo<ParacritterAssetEntry[]>(() => {
    const out: ParacritterAssetEntry[] = [];
    for (const r of records) {
      const found = findParacritterFile(r);
      if (found) out.push({ assetId: r.id, name: r.name, kind: found.kind, file: found.file });
    }
    out.sort((a, b) => a.name.localeCompare(b.name));
    return out;
  }, [records]);

  const activeAsset = useMemo(
    () => critterAssets.find((a) => a.assetId === selectedAssetId) ?? null,
    [critterAssets, selectedAssetId],
  );
  const activeAssetKey = activeAsset
    ? `${projectId}::${activeAsset.assetId}::${activeAsset.file.mount}::${activeAsset.file.mountPath}`
    : '';
  const activeAssetRef = useRef<ParacritterAssetEntry | null>(activeAsset);
  activeAssetRef.current = activeAsset;

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const onReady = (ev: Event) => {
      setEditorReady(true);
      const detail = (ev as CustomEvent<{ availableSpecies?: string[] }>).detail;
      const count = detail?.availableSpecies?.length ?? el.editor?.listAvailableSpecies().length ?? 0;
      setStatusNote(
        count > 0
          ? `${count} real species pack(s) ready`
          : 'No installed species packs yet — drop .aspack/.glb or run `studio paracritter adopt`',
      );
    };
    const onChange = () => setDirty(true);
    const onSave = (ev: Event) => {
      const detail = (ev as CustomEvent<{ recipe?: CritterRecipe }>).detail;
      const recipe = detail?.recipe ?? el.editor?.getRecipe();
      if (!recipe) return;
      const json = serializeCritterRecipe(recipe) + '\n';
      if (navigator.clipboard?.writeText) {
        void navigator.clipboard.writeText(json).catch(() => {});
      }
      const blob = new Blob([json], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${recipe.species}.paracritter.recipe.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setDirty(false);
      setStatusNote(`Saved ${recipe.species}.paracritter.recipe.json`);
      onToastRef.current(`Saved ${recipe.species} recipe (downloaded + copied to clipboard)`);
    };
    el.addEventListener('as:ready', onReady);
    el.addEventListener('as:change', onChange);
    el.addEventListener('as:save', onSave);
    if (el.editor?.listAvailableSpecies) setEditorReady(true);
    return () => {
      el.removeEventListener('as:ready', onReady);
      el.removeEventListener('as:change', onChange);
      el.removeEventListener('as:save', onSave);
    };
  }, []);

  useEffect(() => {
    if (!editorReady) return;
    if (!activeAssetKey) {
      loadedKeyRef.current = '';
      return;
    }
    if (loadedKeyRef.current === activeAssetKey) return;
    const target = activeAssetRef.current;
    const ed = hostRef.current?.editor;
    if (!target || !ed) return;
    let cancelled = false;
    setLoading(true);
    setStatusNote(`Loading ${target.file.path}…`);
    void fetch(mediaUrl(projectId, target.file), { cache: 'no-cache' })
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        if (target.kind === 'recipe') {
          const parsed = parseCritterRecipe(await res.text());
          if (cancelled) return;
          await ed.setRecipe(parsed);
        } else if (target.kind === 'aspack') {
          const bytes = new Uint8Array(await res.arrayBuffer());
          if (cancelled) return;
          const k = await ed.loadPackBytes(bytes);
          await ed.setSpecies(k.id);
        } else {
          const buf = await res.arrayBuffer();
          if (cancelled) return;
          await ed.loadGlbBytes(buf, { sourceLabel: target.file.path });
        }
        if (cancelled) return;
        loadedKeyRef.current = activeAssetKey;
        setDirty(false);
        setStatusNote(`Loaded ${target.file.path}`);
      })
      .catch((err) => {
        if (cancelled) return;
        const msg = err instanceof Error ? err.message : String(err);
        setStatusNote(`Load failed: ${msg}`);
        onToastRef.current(`Failed to load Paracritter asset: ${msg}`);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [editorReady, projectId, activeAssetKey]);

  return (
    <div class="as-editor-context-wrap" style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      <div class="as-editor-context-bar" style={{ gap: '8px', flexWrap: 'wrap' }}>
        <strong style={{ fontSize: '13px' }}>Paracritter Studio</strong>
        <select
          class="as-select"
          value={selectedAssetId}
          disabled={loading}
          onChange={(e) => setSelectedAssetId((e.target as HTMLSelectElement).value)}
          title="Open a project creature recipe, .aspack, or rigged .glb"
        >
          <option value="">Hub Species Packs (/paracritter-data/packs)</option>
          {critterAssets.map((a) => (
            <option key={a.assetId} value={a.assetId}>
              [{a.kind}] {a.name} — {a.file.path}
            </option>
          ))}
        </select>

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
        <as-paracritter-editor
          ref={(el: unknown) => {
            hostRef.current = el as ParacritterEditorElementLike | null;
          }}
          packs-url="/paracritter-data/packs"
          {...(initialSpecies ? { species: initialSpecies } : {})}
        ></as-paracritter-editor>
      </div>
    </div>
  );
}
