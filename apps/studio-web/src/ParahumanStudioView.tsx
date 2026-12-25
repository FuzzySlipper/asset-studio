import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  hostNedoRunner,
  resolveArchetype,
  SAMPLE_ARCHETYPES,
  type ClothLabConfig,
  type GnmFit,
  type GnmFitRunner,
  type NedoRunner,
  type ParahumanArchetype,
  type ParahumanClothLabServerRunner,
  type ResolvedArchetypeResult,
} from '@asset-studio/editors';
import {
  apiBase,
  apiJson,
  fetchParahumanArchetypes,
  fetchParahumanConfig,
  fetchParahumanOverlays,
  findParahumanAssetDir,
  saveParahumanConfig,
  type AssetRecord,
  type JobRecord,
} from './api';

interface ParahumanEditorElementLike extends HTMLElement {
  editor?: {
    getValue: () => Record<string, unknown>;
    setValue: (next: Record<string, unknown>, newCharacter?: boolean) => void;
    setOverlayUrls?: (overlays: { wardrobeUrls?: string[]; garmentsUrls?: string[]; facesUrls?: string[] }) => void;
    setWardrobeOverlayUrls?: (urls: string[]) => void;
    waitForDrape?: () => Promise<void>;
    setNedoRunner?: (runner: NedoRunner | null) => void;
    setGnmFitRunner?: (runner: GnmFitRunner | null) => void;
    setClothLabServerRunner?: (runner: ParahumanClothLabServerRunner | null) => void;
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

  // Archetype Crowd Strip state
  const [showCrowd, setShowCrowd] = useState(false);
  const [projectArchetypes, setProjectArchetypes] = useState<ParahumanArchetype[]>([]);
  const [selectedArchetypeId, setSelectedArchetypeId] = useState<string>('');
  const [seedBase, setSeedBase] = useState<number>(1);
  const [activeSeed, setActiveSeed] = useState<number | null>(null);

  const allArchetypes = useMemo<ParahumanArchetype[]>(() => {
    const byId = new Map<string, ParahumanArchetype>();
    for (const a of projectArchetypes) byId.set(a.id, a);
    for (const s of SAMPLE_ARCHETYPES) {
      if (!byId.has(s.id)) byId.set(s.id, s);
    }
    return Array.from(byId.values());
  }, [projectArchetypes]);

  const activeArchetype = useMemo(
    () => allArchetypes.find((a) => a.id === selectedArchetypeId) ?? allArchetypes[0] ?? null,
    [allArchetypes, selectedArchetypeId],
  );

  const crowdRolls = useMemo<ResolvedArchetypeResult[]>(() => {
    if (!showCrowd || !activeArchetype) return [];
    const out: ResolvedArchetypeResult[] = [];
    for (let i = 0; i < 8; i++) {
      out.push(resolveArchetype(activeArchetype, seedBase + i));
    }
    return out;
  }, [showCrowd, activeArchetype, seedBase]);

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
      setActiveSeed(null);
      setStatusNote(`Loaded ${dir}/parahuman.json`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setStatusNote(`Load failed: ${msg}`);
      onToast(`Failed to load parahuman.json: ${msg}`);
    } finally {
      setLoading(false);
    }
  }

  // Sync project-local Parahuman overlays (wardrobe/, garments/, faces/) and project archetypes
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
    void fetchParahumanArchetypes(projectId).then(({ archetypes }) => {
      if (cancelled) return;
      const valid = (archetypes as unknown[]).filter((a): a is ParahumanArchetype => {
        if (!a || typeof a !== 'object') return false;
        const r = a as Record<string, unknown>;
        return r.schema === 'parahuman-archetype/1' && typeof r.id === 'string';
      });
      setProjectArchetypes(valid);
      if (valid.length > 0) {
        setSelectedArchetypeId((cur) => (valid.some((v) => v.id === cur) ? cur : valid[0].id));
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

  useEffect(() => {
    const editor = hostRef.current?.editor;
    if (!editorReady || !editor?.setGnmFitRunner) return;
    const controller = new AbortController();
    editor.setNedoRunner?.(hostNedoRunner(async body => {
      const res = await fetch(`${apiBase(projectId)}/parahuman-nedo`, {
        method: 'POST', body, headers: { 'Content-Type': 'application/json' }, signal: controller.signal,
      });
      const result = await res.json() as { error?: string };
      if (!res.ok) {
        const reason = result.error || `The cloth settle failed on the host (HTTP ${res.status})`;
        onToast(reason);
        throw new Error(reason);
      }
      return result;
    }));
    editor.setGnmFitRunner(async request => {
      const res = await fetch(`${apiBase(projectId)}/parahuman-gnm-fit`, {
        method: 'POST', body: request, signal: controller.signal,
      });
      const result = await res.json() as GnmFit & { error?: string };
      if (!res.ok) throw new Error(result.error || `GNM fit failed (HTTP ${res.status})`);
      return result;
    });
    return () => {
      controller.abort();
      editor.setGnmFitRunner?.(null);
      editor.setNedoRunner?.(null);
    };
  }, [editorReady, projectId, selectedDir]);

  // Wire the host's cloth-drape stage into Parahuman Editor's Cloth Lab tab
  useEffect(() => {
    if (!editorReady) return;
    const ed = hostRef.current?.editor;
    if (!ed?.setClothLabServerRunner) return;
    if (!selectedDir) {
      ed.setClothLabServerRunner(null);
      return;
    }

    const waitJob = async (jobId: string): Promise<JobRecord> => {
      for (let i = 0; i < 600; i++) {
        await new Promise((r) => setTimeout(r, 500));
        const res = await apiJson<{ job: JobRecord }>(`${apiBase(projectId)}/jobs/${encodeURIComponent(jobId)}`);
        if (res.job.status !== 'queued' && res.job.status !== 'running') {
          return res.job;
        }
      }
      throw new Error('Timed out waiting for server cloth-drape job');
    };

    ed.setClothLabServerRunner({
      label: `▶ Run cloth-drape on the host (${activeChar?.name ?? selectedDir})`,
      run: async (cfg: ClothLabConfig) => {
        try {
          setStatusNote(`Saving ${selectedDir}/parahuman.json before the cloth drape…`);
          await ed.waitForDrape?.();
          await saveParahumanConfig(projectId, selectedDir, ed.getValue());
          setDirty(false);

          setStatusNote(`Exporting proxy.glb for ${selectedDir}…`);
          const proxyJob = await apiJson<JobRecord>(`${apiBase(projectId)}/pipeline/run`, {
            method: 'POST',
            body: JSON.stringify({ dir: selectedDir, stageId: 'parahuman-proxy' }),
          });
          const proxyDone = await waitJob(proxyJob.id);
          if (proxyDone.status !== 'done') {
            throw new Error(proxyDone.error || 'parahuman-proxy failed');
          }

          setStatusNote(`Settling the cloth on the host (${cfg.fabric})…`);
          const extraArgs = [
            '--fit', 'fitted',
            '--fabric', cfg.fabric,
            '--damping', cfg.dampingRate.toFixed(2),
            '--strain-damping', cfg.strainDamping.toFixed(5),
            '--bodice-spring', String(Math.round(cfg.bodiceSpringStiffness)),
            '--bodice-feather', cfg.bodiceFeatherFrac.toFixed(3),
            '--iters', String(Math.max(6, Math.min(20, cfg.solverIterations * 2))),
          ];
          const drapeJob = await apiJson<JobRecord>(`${apiBase(projectId)}/pipeline/run`, {
            method: 'POST',
            body: JSON.stringify({ dir: selectedDir, stageId: 'cloth-drape', extraArgs }),
          });
          const drapeDone = await waitJob(drapeJob.id);
          if (drapeDone.status !== 'done') {
            throw new Error(drapeDone.error || 'cloth-drape failed');
          }
          setStatusNote(`Cloth drape complete (${cfg.fabric}) -> ${selectedDir}/orbit/vdtm/cloth_drape_proof.png`);
          onToast(`Host cloth drape finished for ${activeChar?.name ?? selectedDir}`);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          setStatusNote(`Cloth drape failed: ${msg}`);
          onToast(`Host cloth drape failed: ${msg}`);
        }
      },
    });
    return () => {
      ed.setClothLabServerRunner?.(null);
    };
  }, [editorReady, selectedDir, projectId, activeChar?.name]);

  function applyCrowdRoll(roll: ResolvedArchetypeResult): void {
    const ed = hostRef.current?.editor;
    if (!ed) return;
    setSelectedDir('');
    ed.setValue(roll.recipe as unknown as Record<string, unknown>, true);
    setActiveSeed(roll.seed);
    setDirty(false);
    setStatusNote(`Archetype ${roll.archetypeId} · seed #${roll.seed}${roll.colorwayLabel ? ` (${roll.colorwayLabel})` : ''}`);
  }

  async function handleCopyRecipe(): Promise<void> {
    const ed = hostRef.current?.editor;
    if (!ed) return;
    try {
      await navigator.clipboard.writeText(JSON.stringify(ed.getValue(), null, 2));
      onToast('Copied resolved parahuman/1 JSON to clipboard');
    } catch {
      onToast('Clipboard unavailable');
    }
  }

  async function handleSave(): Promise<void> {
    if (!selectedDir) {
      onToast('Select a saved character first to save parahuman.json');
      return;
    }
    const ed = hostRef.current?.editor;
    if (!ed) return;
    setSaving(true);
    try {
      await ed.waitForDrape?.();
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
            <button
              type="button"
              class={`as-btn as-btn-sm ${showCrowd ? 'as-btn-primary' : ''}`}
              onClick={() => setShowCrowd((v) => !v)}
              title="Preview deterministic parahuman-archetype/1 crowd rolls"
            >
              Archetypes ({allArchetypes.length})
            </button>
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

      {!inline && showCrowd && activeArchetype && (
        <div style="display:flex;flex-direction:column;gap:6px;padding:8px 10px;border-bottom:1px solid var(--as-border,#222b3a);background:#0c121d;flex:0 0 auto">
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
            <span class="as-muted" style="font-size:11.5px;font-weight:600">Archetype:</span>
            <select
              class="as-select"
              style="min-width:210px"
              value={activeArchetype.id}
              onChange={(e) => setSelectedArchetypeId((e.target as HTMLSelectElement).value)}
            >
              {allArchetypes.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.label || a.id} {projectArchetypes.some((p) => p.id === a.id) ? '(Project)' : '(Demo)'}
                </option>
              ))}
            </select>
            <button
              type="button"
              class="as-btn as-btn-sm"
              onClick={() => setSeedBase((s) => Math.max(1, s - 8))}
            >
              ← Prev 8
            </button>
            <button
              type="button"
              class="as-btn as-btn-sm"
              onClick={() => setSeedBase((s) => s + 8)}
            >
              Next 8 →
            </button>
            <button
              type="button"
              class="as-btn as-btn-sm"
              onClick={() => {
                const rnd = 1 + Math.floor(Math.random() * 9999);
                setSeedBase(rnd);
                applyCrowdRoll(resolveArchetype(activeArchetype, rnd));
              }}
            >
              🎲 Random Roll
            </button>
            <button
              type="button"
              class="as-btn as-btn-sm"
              onClick={() => void handleCopyRecipe()}
              title="Copy the currently previewed parahuman/1 JSON"
            >
              Copy JSON
            </button>
            {activeArchetype.description && (
              <span class="as-muted" style="font-size:11px;margin-left:auto">
                {activeArchetype.description}
              </span>
            )}
          </div>
          <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(160px,1fr));gap:6px">
            {crowdRolls.map((roll) => {
              const isSelected = activeSeed === roll.seed;
              const slotBits = Object.entries(roll.summary.slots)
                .filter(([k]) => k !== 'bottom')
                .slice(0, 3)
                .map(([k, v]) => `${k}:${v}`)
                .join(' · ');
              return (
                <button
                  key={roll.seed}
                  type="button"
                  onClick={() => applyCrowdRoll(roll)}
                  style={`text-align:left;padding:6px 8px;border-radius:6px;cursor:pointer;border:1px solid ${isSelected ? '#38bdf8' : '#263248'};background:${isSelected ? 'rgba(56,189,248,0.14)' : 'rgba(17,23,34,0.85)'};color:#e5ecf6;display:flex;flex-direction:column;gap:4px`}
                >
                  <div style="display:flex;align-items:center;justify-content:space-between;gap:4px">
                    <strong style="font-size:11.5px">Seed #{roll.seed}</strong>
                    <div style="display:flex;gap:2px">
                      {roll.summary.swatches.map((hex, i) => (
                        <span
                          key={i}
                          style={`width:10px;height:10px;border-radius:2px;background:${hex};border:1px solid rgba(255,255,255,0.22);display:inline-block`}
                          title={hex}
                        />
                      ))}
                    </div>
                  </div>
                  {roll.colorwayLabel && (
                    <div style="font-size:10.5px;color:#93c5fd;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">
                      {roll.colorwayLabel}
                    </div>
                  )}
                  <div style="font-size:10px;color:#94a3b8;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">
                    {slotBits || 'base outfit'}
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      )}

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
