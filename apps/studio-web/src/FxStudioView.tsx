import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { apiBase, apiJson } from './api.js';

interface ColorKey {
  age: number;
  color: string;
}
interface SizeKey {
  age: number;
  value: number;
}
interface ParticleLayer {
  mode?: 'loop' | 'burst';
  blend?: 'additive' | 'alpha';
  sampling?: 'linear' | 'nearest';
  rate?: number;
  burst?: number;
  max_particles?: number;
  lifetime?: [number, number];
  offset?: [number, number, number];
  velocity_min?: [number, number, number];
  velocity_max?: [number, number, number];
  acceleration?: [number, number, number];
  softness?: number;
  size_curve?: SizeKey[];
  color_curve?: ColorKey[];
}
interface LightLayer {
  color?: string;
  intensity?: number;
  range?: number;
  offset?: [number, number, number];
  flicker_speed?: number;
  flicker_amount?: number;
}
interface FxRecipe {
  type?: string;
  id: string;
  name?: string;
  duration?: number;
  sound?: string;
  particles?: ParticleLayer[];
  lights?: LightLayer[];
  sprites?: Array<{ asset?: string; height?: number; blend?: string; tint?: string; emission_intensity?: number }>;
  decals?: Array<{ asset?: string; size?: number[]; color?: string; emission?: string; emission_intensity?: number }>;
  [key: string]: unknown;
}

interface FxWorkspaceSummary {
  id: string;
  name: string;
  moduleId: string;
  targetFile: string;
  hasExport?: boolean;
  isDirty?: boolean;
  openFlags?: number;
  draftCount?: number;
  selectedDraft?: string | null;
  source: 'workspace' | 'pack';
  packPath?: string;
}

interface FxDraft {
  id: string;
  file?: string;
  label?: string;
  round?: number;
  seed?: number;
  prompt?: string;
  verdict?: string;
  note?: string;
  picked?: boolean;
}

interface FxGenerationLog {
  format?: number;
  fx_id?: string;
  fxId?: string;
  kind?: string;
  selected?: string | null;
  drafts: FxDraft[];
}

interface FxFlag {
  id: string;
  tag: string;
  note: string;
  status: string;
  author?: string;
}

interface FxWorkspaceDetail {
  summary: FxWorkspaceSummary;
  fx: FxRecipe;
  generation?: FxGenerationLog | null;
  drafts?: FxDraft[];
  flags?: FxFlag[];
  validation?: { ok?: boolean; diagnostics?: Array<{ rule: string; path: string; message: string }>; advisories?: Array<{ rule: string; message: string }> };
}

const FLAG_TAGS = ['too-noisy', 'style-drift', 'bad-timing', 'regen-flipbook', 'color-off', 'scale-off'];

function splitHexAlpha(hex = '#fff0b8ff'): { rgb: string; alpha: number } {
  const clean = hex.replace(/^#/, '');
  if (clean.length === 8) {
    return { rgb: '#' + clean.slice(0, 6).toLowerCase(), alpha: parseInt(clean.slice(6, 8), 16) / 255 };
  }
  if (clean.length === 6) {
    return { rgb: '#' + clean.toLowerCase(), alpha: 1 };
  }
  return { rgb: '#fff0b8', alpha: 1 };
}

function joinHexAlpha(rgb: string, alpha: number): string {
  const a = Math.round(Math.max(0, Math.min(1, alpha)) * 255)
    .toString(16)
    .padStart(2, '0');
  return `${rgb.toLowerCase()}${a}`;
}

function makeTemplateFx(id: string, template: string): FxRecipe {
  switch (template) {
    case 'impact':
      return {
        type: 'fx',
        id,
        name: id,
        duration: 0.5,
        particles: [
          {
            mode: 'burst',
            burst: 32,
            max_particles: 44,
            blend: 'additive',
            sampling: 'linear',
            lifetime: [0.22, 0.58],
            velocity_min: [-1.1, 0.2, -1.1],
            velocity_max: [1.1, 1.6, 1.1],
            acceleration: [0, -2.0, 0],
            softness: 0.12,
            size_curve: [{ age: 0, value: 0.14 }, { age: 1, value: 0.01 }],
            color_curve: [{ age: 0, color: '#fff8d8ff' }, { age: 0.5, color: '#ff8828ee' }, { age: 1, color: '#44080000' }],
          },
        ],
        lights: [{ color: '#ff7a22', intensity: 2.8, range: 4.5, flicker_speed: 0, flicker_amount: 0 }],
      };
    case 'aura':
      return {
        type: 'fx',
        id,
        name: id,
        particles: [
          {
            mode: 'loop',
            rate: 12,
            max_particles: 32,
            blend: 'additive',
            sampling: 'linear',
            lifetime: [0.8, 1.6],
            velocity_min: [-0.2, 0.15, -0.2],
            velocity_max: [0.2, 0.45, 0.2],
            acceleration: [0, 0.05, 0],
            softness: 0.18,
            size_curve: [{ age: 0, value: 0.03 }, { age: 0.5, value: 0.08 }, { age: 1, value: 0.01 }],
            color_curve: [{ age: 0, color: '#a8ccf500' }, { age: 0.35, color: '#64a5f6cc' }, { age: 1, color: '#e4a94c00' }],
          },
        ],
        lights: [{ color: '#64a5f6', intensity: 1.3, range: 3.2, flicker_speed: 2.0, flicker_amount: 0.12 }],
      };
    case 'projectile':
      return {
        type: 'fx',
        id,
        name: id,
        particles: [
          {
            mode: 'loop',
            rate: 42,
            max_particles: 48,
            blend: 'additive',
            sampling: 'linear',
            lifetime: [0.18, 0.38],
            velocity_min: [-0.25, 0.05, -0.25],
            velocity_max: [0.25, 0.45, 0.25],
            acceleration: [0, 0, 0],
            softness: 0.12,
            size_curve: [{ age: 0, value: 0.11 }, { age: 1, value: 0.01 }],
            color_curve: [{ age: 0, color: '#fff4b0ff' }, { age: 0.5, color: '#ff6a18ee' }, { age: 1, color: '#550c0000' }],
          },
        ],
        lights: [{ color: '#ff7422', intensity: 2.2, range: 4.0 }],
      };
    default:
      return {
        type: 'fx',
        id,
        name: id,
        particles: [
          {
            mode: 'loop',
            rate: 14,
            max_particles: 36,
            blend: 'additive',
            sampling: 'linear',
            lifetime: [0.55, 1.35],
            velocity_min: [-0.12, 0.22, -0.12],
            velocity_max: [0.12, 0.58, 0.12],
            acceleration: [0, 0.08, 0],
            softness: 0.12,
            size_curve: [{ age: 0, value: 0.075 }, { age: 1, value: 0.008 }],
            color_curve: [{ age: 0, color: '#fff0b8f0' }, { age: 0.4, color: '#f2a944dd' }, { age: 1, color: '#2a0e0800' }],
          },
        ],
        lights: [{ color: '#ff9e42', intensity: 1.5, range: 3.8, flicker_speed: 5.5, flicker_amount: 0.18 }],
      };
  }
}

export function FxStudioView({
  projectId,
  liveStagePluginId,
  initialId,
  onToast,
}: {
  projectId: string;
  liveStagePluginId: string;
  initialId?: string;
  onToast: (msg: string) => void;
}) {
  const hasEnginePlugin = Boolean(liveStagePluginId);
  const [items, setItems] = useState<FxWorkspaceSummary[]>([]);
  const [selectedKey, setSelectedKey] = useState<string>('');
  const [detail, setDetail] = useState<FxWorkspaceDetail | null>(null);
  const [fx, setFx] = useState<FxRecipe | null>(null);
  const [packAssets, setPackAssets] = useState<Record<string, string>>({});
  const [layerIdx, setLayerIdx] = useState<number>(0);

  // Playback & Engine state
  const [stage, setStage] = useState<string>('dungeon_cell');
  const [timeScale, setTimeScale] = useState<number>(1);
  const [bloomIntensity, setBloomIntensity] = useState<number>(0.45);
  const [bloomThreshold, setBloomThreshold] = useState<number>(0.95);
  const [viewportMode, setViewportMode] = useState<'canvas' | 'engine'>('canvas');
  const [engineUrl, setEngineUrl] = useState<string>('');
  const [engineStatus, setEngineStatus] = useState<string>('engine idle');
  const [saveState, setSaveState] = useState<string>('saved');
  const [showRawJson, setShowRawJson] = useState<boolean>(false);
  const [rawJsonText, setRawJsonText] = useState<string>('');

  // New FX form
  const [showNew, setShowNew] = useState<boolean>(false);
  const [newId, setNewId] = useState<string>('');
  const [newTemplate, setNewTemplate] = useState<string>('embers');
  const [newTarget, setNewTarget] = useState<string>('fx.json');

  // Flag form
  const [flagTag, setFlagTag] = useState<string>(FLAG_TAGS[0]);
  const [flagNote, setFlagNote] = useState<string>('');

  const saveTimerRef = useRef<number | null>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const burstTriggerRef = useRef<number>(0);
  const stepTriggerRef = useRef<number>(0);

  // Native Asset Studio Go API for project-agnostic source/fx/<id>/ workspaces (works in EVERY repo!).
  const studioFxApi = (path: string) => `${apiBase(projectId)}/fx${path}`;
  // Optional Engine live-stage plugin proxy (discovered by plugin slot, never hardcoded to rusty-tales).
  const engineApi = (path: string) => `${apiBase(projectId)}/ext/${encodeURIComponent(liveStagePluginId)}${path}`;

  const pushToLiveEngine = async (recipe: FxRecipe, item?: FxWorkspaceSummary | null, autoStart = false) => {
    if (!hasEnginePlugin) return;
    try {
      const res = await apiJson<{ ok?: boolean; session?: { url?: string }; error?: string }>(engineApi('/api/fx/preview'), {
        method: 'POST',
        body: JSON.stringify({
          id: item?.id ?? recipe.id,
          module: item?.moduleId ?? projectId,
          fx: recipe,
          stage,
          bloomIntensity,
          bloomThreshold,
          autoStart,
        }),
      });
      if (res.session?.url) {
        setEngineUrl(res.session.url);
        setViewportMode('engine');
        setEngineStatus('engine live');
      }
    } catch (e) {
      if (autoStart) {
        setEngineStatus('engine idle');
        onToast(`Engine preview unavailable: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  };

  const loadAllFx = async () => {
    const discovered: FxWorkspaceSummary[] = [];
    const seen = new Set<string>();
    const assetMap: Record<string, string> = {};

    // 1. Load source/fx/* workspaces directly from Asset Studio's native Go API (works in any repo!)
    try {
      const res = await apiJson<{ workspaces?: Array<FxWorkspaceSummary> }>(studioFxApi('/list'));
      for (const w of res.workspaces ?? []) {
        seen.add(w.id);
        discovered.push({
          ...w,
          name: w.name || w.id,
          moduleId: w.moduleId || projectId,
          targetFile: w.targetFile || 'fx.json',
          openFlags: w.openFlags ?? 0,
          source: 'workspace',
        });
      }
    } catch {
      // Native workspace listing unavailable; continue to pack scan
    }

    // 2. Also scan fx.json, combat_fx.json, attachments.json directly from project packs
    for (const packPath of ['fx.json', 'combat_fx.json', 'attachments.json']) {
      try {
        const res = await apiJson<{ data?: unknown }>(`${apiBase(projectId)}/packs?path=${encodeURIComponent(packPath)}`);
        if (Array.isArray(res.data)) {
          for (const entry of res.data as Array<Record<string, unknown>>) {
            if (entry.type === 'asset' && typeof entry.id === 'string' && typeof entry.file === 'string') {
              assetMap[entry.id] = entry.file;
            }
            if (entry.type === 'fx' && typeof entry.id === 'string' && !seen.has(entry.id)) {
              seen.add(entry.id);
              discovered.push({
                id: entry.id,
                name: typeof entry.name === 'string' ? entry.name : entry.id,
                moduleId: projectId,
                targetFile: packPath,
                source: 'pack',
                packPath,
              });
            }
          }
        }
      } catch {
        // File optional in project
      }
    }

    setPackAssets(assetMap);
    setItems(discovered);
    setSelectedKey((prev) => {
      if (initialId) {
        const hit = discovered.find((d) => d.id === initialId);
        if (hit) return `${hit.source === 'workspace' ? 'ws' : 'pack'}:${hit.id}`;
      }
      if (prev && discovered.some((d) => `${d.source === 'workspace' ? 'ws' : 'pack'}:${d.id}` === prev)) {
        return prev;
      }
      return discovered.length > 0 ? `${discovered[0].source === 'workspace' ? 'ws' : 'pack'}:${discovered[0].id}` : '';
    });
  };

  useEffect(() => {
    setSelectedKey('');
    setDetail(null);
    setFx(null);
    void loadAllFx();
  }, [projectId, liveStagePluginId, initialId]);

  const activeItem = useMemo(
    () => items.find((it) => `${it.source === 'workspace' ? 'ws' : 'pack'}:${it.id}` === selectedKey) ?? null,
    [items, selectedKey],
  );

  // Load selected FX detail and hot-swap live Engine preview when active
  useEffect(() => {
    if (!activeItem) return;
    setLayerIdx(0);
    setSaveState(activeItem.isDirty ? 'dirty' : 'saved');
    if (activeItem.source === 'workspace') {
      void apiJson<{ detail?: FxWorkspaceDetail }>(studioFxApi(`/show?id=${encodeURIComponent(activeItem.id)}`))
        .then((res) => {
          if (res.detail) {
            setDetail(res.detail);
            setFx(res.detail.fx);
            setRawJsonText(JSON.stringify(res.detail.fx, null, 2));
            setSaveState(res.detail.summary.isDirty ? 'dirty' : 'saved');
            if (viewportMode === 'engine') {
              void pushToLiveEngine(res.detail.fx, activeItem, false);
            }
          }
        })
        .catch((e) => onToast(`Load FX failed: ${String(e)}`));
    } else if (activeItem.packPath) {
      void apiJson<{ data?: FxRecipe[] }>(`${apiBase(projectId)}/packs?path=${encodeURIComponent(activeItem.packPath)}`)
        .then((res) => {
          const found = (res.data ?? []).find((x) => x.type === 'fx' && x.id === activeItem.id);
          if (found) {
            setDetail({ summary: activeItem, fx: found, flags: [], generation: null });
            setFx(found);
            setRawJsonText(JSON.stringify(found, null, 2));
            if (viewportMode === 'engine') {
              void pushToLiveEngine(found, activeItem, false);
            }
          }
        })
        .catch((e) => onToast(`Load pack FX failed: ${String(e)}`));
    }
  }, [activeItem?.id, activeItem?.source, activeItem?.packPath, projectId]);

  // Interactive 2D/3D particle & flickering light preview canvas (zero-server fallback + instant visual)
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !fx || viewportMode !== 'canvas') return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    type Particle = { x: number; y: number; vx: number; vy: number; age: number; life: number; layer: number };
    const pool: Particle[] = [];
    let raf = 0;
    let lastT = performance.now();
    let elapsed = 0;
    let accum = 0;
    let lastBurstSeen = burstTriggerRef.current;
    let lastStepSeen = stepTriggerRef.current;

    const spawn = (li: number, p: ParticleLayer) => {
      const lmin = p.lifetime?.[0] ?? 0.5;
      const lmax = p.lifetime?.[1] ?? 1.2;
      const vmin = p.velocity_min ?? [-0.2, 0.2, -0.2];
      const vmax = p.velocity_max ?? [0.2, 0.6, 0.2];
      pool.push({
        x: (p.offset?.[0] ?? 0) * 90 + (Math.random() - 0.5) * 14,
        y: -(p.offset?.[1] ?? 0) * 90,
        vx: (vmin[0] + Math.random() * (vmax[0] - vmin[0])) * 110,
        vy: -(vmin[1] + Math.random() * (vmax[1] - vmin[1])) * 110,
        age: 0,
        life: lmin + Math.random() * Math.max(0.05, lmax - lmin),
        layer: li,
      });
    };

    const triggerBursts = () => {
      (fx.particles ?? []).forEach((p, li) => {
        if (p.mode === 'burst') {
          const n = Math.min(120, p.burst ?? 24);
          for (let i = 0; i < n; i++) spawn(li, p);
        }
      });
    };
    triggerBursts();

    const sampleColor = (curve: ColorKey[] | undefined, t: number): { hex: string; a: number } => {
      if (!curve?.length) return { hex: '#ffaa44', a: 1 - t };
      let k0 = curve[0];
      let k1 = curve[curve.length - 1];
      for (let i = 0; i < curve.length - 1; i++) {
        if (t >= curve[i].age && t <= curve[i + 1].age) {
          k0 = curve[i];
          k1 = curve[i + 1];
          break;
        }
      }
      const c0 = splitHexAlpha(k0.color);
      const c1 = splitHexAlpha(k1.color);
      const span = Math.max(0.0001, k1.age - k0.age);
      const f = Math.max(0, Math.min(1, (t - k0.age) / span));
      const r0 = parseInt(c0.rgb.slice(1, 3), 16), g0 = parseInt(c0.rgb.slice(3, 5), 16), b0 = parseInt(c0.rgb.slice(5, 7), 16);
      const r1 = parseInt(c1.rgb.slice(1, 3), 16), g1 = parseInt(c1.rgb.slice(3, 5), 16), b1 = parseInt(c1.rgb.slice(5, 7), 16);
      const r = Math.round(r0 + (r1 - r0) * f);
      const g = Math.round(g0 + (g1 - g0) * f);
      const b = Math.round(b0 + (b1 - b0) * f);
      return { hex: `rgb(${r},${g},${b})`, a: c0.alpha + (c1.alpha - c0.alpha) * f };
    };

    const sampleSize = (curve: SizeKey[] | undefined, t: number): number => {
      if (!curve?.length) return 14;
      let k0 = curve[0];
      let k1 = curve[curve.length - 1];
      for (let i = 0; i < curve.length - 1; i++) {
        if (t >= curve[i].age && t <= curve[i + 1].age) {
          k0 = curve[i];
          k1 = curve[i + 1];
          break;
        }
      }
      const span = Math.max(0.0001, k1.age - k0.age);
      const f = Math.max(0, Math.min(1, (t - k0.age) / span));
      return Math.max(2, (k0.value + (k1.value - k0.value) * f) * 260);
    };

    const tick = (now: number) => {
      let dt = Math.min(0.05, (now - lastT) / 1000) * timeScale;
      lastT = now;
      if (stepTriggerRef.current !== lastStepSeen) {
        lastStepSeen = stepTriggerRef.current;
        dt = 1 / 30;
      }
      elapsed += dt;

      if (burstTriggerRef.current !== lastBurstSeen) {
        lastBurstSeen = burstTriggerRef.current;
        triggerBursts();
      }

      const w = canvas.width;
      const h = canvas.height;
      const cx = w * 0.5;
      const cy = h * 0.66;

      // Stage backdrop
      ctx.globalCompositeOperation = 'source-over';
      const bgGrad = ctx.createRadialGradient(cx, cy - 30, 10, cx, cy, Math.max(w, h) * 0.75);
      if (stage === 'side_view') {
        bgGrad.addColorStop(0, '#1e2436');
        bgGrad.addColorStop(1, '#0a0d14');
      } else if (stage === 'tactical') {
        bgGrad.addColorStop(0, '#18242a');
        bgGrad.addColorStop(1, '#090d11');
      } else {
        bgGrad.addColorStop(0, '#221b18');
        bgGrad.addColorStop(1, '#090a0e');
      }
      ctx.fillStyle = bgGrad;
      ctx.fillRect(0, 0, w, h);

      // Perspective floor grid
      ctx.strokeStyle = 'rgba(228,169,76,0.12)';
      ctx.lineWidth = 1;
      for (let gx = -5; gx <= 5; gx++) {
        ctx.beginPath();
        ctx.moveTo(cx + gx * 48, cy + 4);
        ctx.lineTo(cx + gx * 110, h);
        ctx.stroke();
      }
      for (let gy = 0; gy < 5; gy++) {
        const y = cy + 6 + gy * gy * 12;
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(w, y);
        ctx.stroke();
      }

      // Dynamic point light glow
      for (const l of fx.lights ?? []) {
        const flick = 1 + Math.sin(elapsed * (l.flicker_speed ?? 0) * Math.PI * 2) * (l.flicker_amount ?? 0);
        const radius = Math.max(40, (l.range ?? 3.5) * 44 * flick);
        const alpha = Math.min(0.7, (l.intensity ?? 1.5) * 0.14 * flick);
        const lc = splitHexAlpha(l.color || '#ff9e42').rgb;
        const r = parseInt(lc.slice(1, 3), 16), g = parseInt(lc.slice(3, 5), 16), b = parseInt(lc.slice(5, 7), 16);
        const lg = ctx.createRadialGradient(cx, cy - (l.offset?.[1] ?? 0) * 70, 4, cx, cy, radius);
        lg.addColorStop(0, `rgba(${r},${g},${b},${alpha})`);
        lg.addColorStop(1, `rgba(${r},${g},${b},0)`);
        ctx.globalCompositeOperation = 'lighter';
        ctx.fillStyle = lg;
        ctx.beginPath();
        ctx.arc(cx, cy - (l.offset?.[1] ?? 0) * 70, radius, 0, Math.PI * 2);
        ctx.fill();
      }

      // Spawn loop particles & auto-replay bursts every 1.4s
      const layers = fx.particles ?? [];
      layers.forEach((p, li) => {
        if (p.mode !== 'burst') {
          accum += (p.rate ?? 14) * dt;
          while (accum >= 1 && pool.length < (p.max_particles ?? 64) * 2) {
            accum -= 1;
            spawn(li, p);
          }
        }
      });
      if (layers.some((p) => p.mode === 'burst') && pool.length === 0 && timeScale > 0) {
        triggerBursts();
      }

      // Integrate & draw particles
      for (let i = pool.length - 1; i >= 0; i--) {
        const pt = pool[i];
        pt.age += dt;
        if (pt.age >= pt.life) {
          pool.splice(i, 1);
          continue;
        }
        const layer = layers[pt.layer] ?? layers[0];
        const acc = layer?.acceleration ?? [0, 0, 0];
        pt.vx += acc[0] * 110 * dt;
        pt.vy -= acc[1] * 110 * dt;
        pt.x += pt.vx * dt;
        pt.y += pt.vy * dt;

        const t = pt.age / pt.life;
        const col = sampleColor(layer?.color_curve, t);
        const sz = sampleSize(layer?.size_curve, t);
        ctx.globalCompositeOperation = layer?.blend === 'alpha' ? 'source-over' : 'lighter';
        ctx.globalAlpha = Math.max(0, Math.min(1, col.a));
        const soft = (layer?.softness ?? 0.12) > 0.04;
        if (soft && layer?.sampling !== 'nearest') {
          const g = ctx.createRadialGradient(cx + pt.x, cy + pt.y, 0, cx + pt.x, cy + pt.y, sz);
          g.addColorStop(0, col.hex);
          g.addColorStop(1, 'rgba(0,0,0,0)');
          ctx.fillStyle = g;
          ctx.beginPath();
          ctx.arc(cx + pt.x, cy + pt.y, sz, 0, Math.PI * 2);
          ctx.fill();
        } else {
          ctx.fillStyle = col.hex;
          ctx.fillRect(cx + pt.x - sz * 0.5, cy + pt.y - sz * 0.5, sz, sz);
        }
      }
      ctx.globalAlpha = 1;
      raf = requestAnimationFrame(tick);
    };

    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [fx, stage, timeScale, viewportMode]);

  const persistFx = async (nextFx: FxRecipe) => {
    if (!activeItem) return;
    setSaveState('saving…');
    try {
      if (activeItem.source === 'workspace') {
        const res = await apiJson<{ detail?: FxWorkspaceDetail }>(studioFxApi('/save'), {
          method: 'POST',
          body: JSON.stringify({ id: activeItem.id, fx: nextFx }),
        });
        if (res.detail) {
          setDetail(res.detail);
          setSaveState(res.detail.summary.isDirty ? 'saved · dirty' : 'synced');
        } else {
          setSaveState('saved');
        }
      } else if (activeItem.packPath) {
        const pack = await apiJson<{ data?: Array<Record<string, unknown>> }>(
          `${apiBase(projectId)}/packs?path=${encodeURIComponent(activeItem.packPath)}`,
        );
        const arr = Array.isArray(pack.data) ? [...pack.data] : [];
        const idx = arr.findIndex((x) => x.type === 'fx' && x.id === nextFx.id);
        if (idx >= 0) arr[idx] = nextFx;
        else arr.push(nextFx);
        await apiJson(`${apiBase(projectId)}/packs?path=${encodeURIComponent(activeItem.packPath)}`, {
          method: 'PUT',
          body: JSON.stringify(arr),
        });
        setSaveState('saved');
      }
      if (viewportMode === 'engine' && hasEnginePlugin) {
        await pushToLiveEngine(nextFx, activeItem, false);
      }
    } catch (e) {
      setSaveState('error');
      onToast(`Save FX failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const mutateFx = (updater: (draft: FxRecipe) => void) => {
    if (!fx) return;
    const copy: FxRecipe = JSON.parse(JSON.stringify(fx));
    updater(copy);
    setFx(copy);
    setRawJsonText(JSON.stringify(copy, null, 2));
    setSaveState('dirty');
    if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
    saveTimerRef.current = window.setTimeout(() => void persistFx(copy), 220);
  };

  const startEnginePreview = async () => {
    if (!activeItem || !fx || !hasEnginePlugin) return;
    setEngineStatus('starting…');
    await pushToLiveEngine(fx, activeItem, true);
    onToast('Engine FX preview connected');
  };

  const sendEngineCmd = async (endpoint: string, body: Record<string, unknown> = {}) => {
    if (viewportMode !== 'engine' || !hasEnginePlugin) return;
    try {
      await apiJson(engineApi(endpoint), { method: 'POST', body: JSON.stringify(body) });
    } catch {
      // Ignore if engine session idle
    }
  };

  const createNewFx = async (e: Event) => {
    e.preventDefault();
    const id = newId.trim();
    if (!id) return;
    try {
      const res = await apiJson<{ detail?: FxWorkspaceDetail }>(studioFxApi('/new'), {
        method: 'POST',
        body: JSON.stringify({ id, template: newTemplate, targetFile: newTarget || 'fx.json' }),
      });
      setShowNew(false);
      setNewId('');
      onToast(`Created FX workspace "${id}"`);
      await loadAllFx();
      if (res.detail) {
        setSelectedKey(`ws:${res.detail.summary.id}`);
      }
    } catch (err) {
      onToast(`Create FX failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const exportFxToModule = async () => {
    if (!activeItem || !fx) return;
    try {
      if (activeItem.source === 'workspace') {
        const res = await apiJson<{ detail?: FxWorkspaceDetail; exported?: { targetFile: string; sourceHash: string } }>(
          studioFxApi('/export'),
          {
            method: 'POST',
            body: JSON.stringify({ id: activeItem.id, targetFile: activeItem.targetFile }),
          },
        );
        if (res.detail) setDetail(res.detail);
        setSaveState('synced');
        onToast(`Exported ${activeItem.id} → ${res.exported?.targetFile ?? activeItem.targetFile}`);
        await loadAllFx();
      } else {
        await persistFx(fx);
        onToast(`Saved ${activeItem.id} in ${activeItem.targetFile}`);
      }
    } catch (e) {
      onToast(`Export failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const submitFlag = async (e: Event) => {
    e.preventDefault();
    if (!activeItem || !flagNote.trim()) return;
    try {
      if (activeItem.source === 'workspace') {
        const res = await apiJson<{ detail?: FxWorkspaceDetail }>(studioFxApi('/flags'), {
          method: 'POST',
          body: JSON.stringify({ id: activeItem.id, action: 'add', tag: flagTag, note: flagNote }),
        });
        if (res.detail) setDetail(res.detail);
      } else {
        await apiJson(`${apiBase(projectId)}/annotations`, {
          method: 'POST',
          body: JSON.stringify({ assetId: `fx/${activeItem.id}`, kind: 'fx', tag: flagTag, note: flagNote }),
        });
      }
      setFlagNote('');
      onToast('Flag recorded for agent');
      await loadAllFx();
    } catch (err) {
      onToast(`Flag failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const draftsList: FxDraft[] = detail?.generation?.drafts ?? detail?.drafts ?? [];
  const selectedDraftId = detail?.generation?.selected ?? null;

  const activeLayer = fx?.particles?.[layerIdx];
  const activeLight = fx?.lights?.[0];

  return (
    <div class="as-detail-shell">
      <div class="as-toolbar">
        <div class="as-toolbar-group">
          <strong>✨ FX Studio</strong>
          <span class={`as-pill ${engineStatus === 'engine live' ? 'as-pill-ok' : 'as-pill-muted'}`}>{engineStatus}</span>
          {activeItem && (
            <span class="as-muted as-mono">
              {activeItem.source === 'workspace' ? `source/fx/${activeItem.id}/fx.json → ` : ''}
              {activeItem.targetFile}
            </span>
          )}
        </div>
        <div class="as-toolbar-group">
          <select
            class="as-select"
            value={stage}
            onChange={(e) => {
              const s = (e.target as HTMLSelectElement).value;
              setStage(s);
              void sendEngineCmd('/api/fx/stage', { stage: s });
            }}
          >
            <option value="dungeon_cell">Stage: Dungeon Cell</option>
            <option value="first_person">Stage: First-Person</option>
            <option value="side_view">Stage: Side-View (Caster → Target)</option>
            <option value="tactical">Stage: Tactical Grid</option>
          </select>
          {([
            [1, '▶ 1×'],
            [0.25, '🐢 0.25×'],
            [0, '⏸ Pause'],
          ] as const).map(([sc, lbl]) => (
            <button
              key={sc}
              type="button"
              class={`as-btn as-btn-sm ${timeScale === sc ? 'active' : ''}`}
              onClick={() => {
                setTimeScale(sc);
                void sendEngineCmd('/api/fx/timescale', { scale: sc });
              }}
            >
              {lbl}
            </button>
          ))}
          <button
            type="button"
            class="as-btn as-btn-sm"
            onClick={() => {
              stepTriggerRef.current += 1;
              void sendEngineCmd('/api/fx/step', { frames: 1 });
            }}
          >
            ⏭ Step
          </button>
          <button
            type="button"
            class="as-btn as-btn-sm"
            onClick={() => {
              burstTriggerRef.current += 1;
              void sendEngineCmd('/api/fx/trigger');
            }}
          >
            🔁 Replay Burst
          </button>
          <button type="button" class="as-btn as-btn-sm as-btn-primary" onClick={() => void exportFxToModule()}>
            Export → Module
          </button>
          {viewportMode === 'engine' && (
            <button
              type="button"
              class="as-btn as-btn-sm"
              onClick={() => {
                setViewportMode('canvas');
                void sendEngineCmd('/api/fx/clear');
              }}
            >
              Exit Engine Stage
            </button>
          )}
        </div>
      </div>

      <div class="as-fx-grid">
        {/* LEFT RAIL: FX RECIPES */}
        <aside class="as-filmstrip">
          <div class="as-row-head" style="padding:4px 4px 8px">
            <strong style="font-size:12px">FX Recipes ({items.length})</strong>
            <button type="button" class="as-btn as-btn-sm as-btn-primary" onClick={() => setShowNew((v) => !v)}>
              + New FX
            </button>
          </div>
          {showNew && (
            <form class="as-panel" style="padding:8px;gap:6px;margin-bottom:8px" onSubmit={(e) => void createNewFx(e)}>
              <input class="as-select" value={newId} onInput={(e) => setNewId((e.target as HTMLInputElement).value)} placeholder="fx_id (e.g. frost_nova)" required />
              <select class="as-select" value={newTemplate} onChange={(e) => setNewTemplate((e.target as HTMLSelectElement).value)}>
                <option value="embers">Template: Embers</option>
                <option value="impact">Template: Impact Burst</option>
                <option value="projectile">Template: Projectile Trail</option>
                <option value="aura">Template: Aura</option>
                <option value="beam">Template: Beam</option>
              </select>
              <input class="as-select" value={newTarget} onInput={(e) => setNewTarget((e.target as HTMLInputElement).value)} placeholder="fx.json or combat_fx.json" />
              <div class="as-btn-row">
                <button type="submit" class="as-btn as-btn-sm as-btn-primary">Create</button>
                <button type="button" class="as-btn as-btn-sm" onClick={() => setShowNew(false)}>Cancel</button>
              </div>
            </form>
          )}

          {items.map((it) => {
            const key = `${it.source === 'workspace' ? 'ws' : 'pack'}:${it.id}`;
            return (
              <button
                key={key}
                type="button"
                class={`as-film-item ${selectedKey === key ? 'active' : ''}`}
                onClick={() => setSelectedKey(key)}
              >
                <span class="as-film-thumb">✨</span>
                <span style="min-width:0;flex:1">
                  <div class="as-film-name">{it.name}</div>
                  <div class="as-muted as-mono" style="font-size:10px">
                    {it.id} · {it.targetFile}
                  </div>
                </span>
              </button>
            );
          })}
        </aside>

        {/* CENTER: VIEWPORT + DRAFTS + FLAGS */}
        <div class="as-fx-center">
          <div class="as-fx-viewport">
            <div class="as-fx-vp-bar">
              <div class="as-btn-row">
                <button
                  type="button"
                  class={`as-btn as-btn-sm ${viewportMode === 'canvas' ? 'active' : ''}`}
                  onClick={() => setViewportMode('canvas')}
                >
                  Instant Preview
                </button>
                {hasEnginePlugin && (
                  <button
                    type="button"
                    class={`as-btn as-btn-sm ${viewportMode === 'engine' ? 'active' : ''}`}
                    onClick={() => (engineUrl ? (setViewportMode('engine'), fx && void pushToLiveEngine(fx, activeItem, false)) : void startEnginePreview())}
                  >
                    ▶ Live Rusty Engine Preview
                  </button>
                )}
              </div>
              {fx && (
                <span class="as-muted as-mono">
                  {fx.particles?.length ?? 0} emitters · {fx.lights?.length ?? 0} lights · {(fx.sprites?.length ?? 0) + (fx.decals?.length ?? 0)} overlays
                </span>
              )}
            </div>
            {viewportMode === 'engine' && engineUrl ? (
              <iframe src={engineUrl} class="as-engine-iframe" title="Rusty Engine Live FX Preview" allow="autoplay; fullscreen" />
            ) : (
              <canvas ref={canvasRef} width={760} height={380} class="as-fx-canvas" />
            )}
          </div>

          <div class="as-fx-bottom">
            {/* Referenced Sprites & Decals thumbnails */}
            {fx && ((fx.sprites?.length ?? 0) > 0 || (fx.decals?.length ?? 0) > 0) && (
              <div class="as-panel">
                <h3 style="margin:0;font-size:12px">Referenced Sprite &amp; Decal Textures</h3>
                <div class="as-btn-row">
                  {[...(fx.sprites ?? []), ...(fx.decals ?? [])].map((item, i) => {
                    const rel = item.asset ? packAssets[item.asset] : undefined;
                    return (
                      <div key={i} class="as-paired-row" style="width:auto;min-width:180px">
                        <span class="as-paired-thumb">
                          {rel ? <img src={`${apiBase(projectId)}/media/runtime/${rel}`} alt={item.asset} /> : '🖼'}
                        </span>
                        <span class="as-paired-info">
                          <span class="as-paired-name">{item.asset}</span>
                          <span class="as-paired-sub">{rel || 'asset ref'}</span>
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Generated Drafts (generation.json) */}
            {draftsList.length > 0 && (
              <div class="as-panel">
                <div class="as-row-head">
                  <h3 style="margin:0;font-size:12px">Generated Drafts (generation.json)</h3>
                  <span class="as-muted as-mono" style="font-size:11px">
                    {detail?.generation?.kind || 'flipbook'} · {draftsList.length} candidates · picked: {selectedDraftId || 'none'}
                  </span>
                </div>
                <div class="as-gallery compact">
                  {draftsList.map((dr) => {
                    const isPicked = dr.id === selectedDraftId || dr.verdict === 'picked' || Boolean(dr.picked);
                    return (
                      <div key={dr.id} class={`as-asset-card ${isPicked ? 'pin-approved' : ''}`}>
                        <div class="as-card-stage" style="height:100px">
                          {dr.file && activeItem && (
                            <img
                              src={studioFxApi(`/file?id=${encodeURIComponent(activeItem.id)}&file=${encodeURIComponent(dr.file)}`)}
                              alt={dr.label || dr.id}
                            />
                          )}
                        </div>
                        <div class="as-card-foot">
                          <span class="as-muted as-mono">
                            {dr.label || dr.id}
                            {dr.seed ? ` · #${dr.seed}` : ''}
                          </span>
                          <button
                            type="button"
                            class={`as-btn as-btn-sm ${isPicked ? 'as-btn-primary' : ''}`}
                            onClick={async () => {
                              const res = await apiJson<{ detail?: FxWorkspaceDetail }>(studioFxApi('/draft-pick'), {
                                method: 'POST',
                                body: JSON.stringify({ id: activeItem!.id, draftId: dr.id }),
                              });
                              if (res.detail) setDetail(res.detail);
                              onToast(`Picked draft ${dr.id}`);
                            }}
                          >
                            {isPicked ? '✓ Picked' : 'Pick'}
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Flag for Agent */}
            <div class="as-panel">
              <div class="as-row-head">
                <h3 style="margin:0;font-size:12px">Flag for Agent (review-flags.json)</h3>
                <span class="as-badge">{(detail?.flags ?? []).filter((f) => f.status !== 'resolved').length} open</span>
              </div>
              <form class="as-toolbar-group" onSubmit={(e) => void submitFlag(e)}>
                <select class="as-select" value={flagTag} onChange={(e) => setFlagTag((e.target as HTMLSelectElement).value)}>
                  {FLAG_TAGS.map((t) => (
                    <option key={t} value={t}>{t}</option>
                  ))}
                </select>
                <input
                  class="as-search"
                  style="flex:1;min-width:180px"
                  value={flagNote}
                  onInput={(e) => setFlagNote((e.target as HTMLInputElement).value)}
                  placeholder="Tell the agent what to fix or regenerate…"
                />
                <button type="submit" class="as-btn as-btn-sm" style="border-color:var(--red);color:var(--red)">
                  Flag
                </button>
              </form>
              {(detail?.flags ?? []).length > 0 && (
                <div class="as-list">
                  {detail!.flags!.map((f) => (
                    <div key={f.id} class="as-list-row" style="padding:6px 9px">
                      <span>
                        <span class="as-pill as-pill-warn">{f.tag}</span> {f.note}
                      </span>
                      {f.status !== 'resolved' ? (
                        <button
                          type="button"
                          class="as-btn as-btn-sm"
                          onClick={async () => {
                            const res = await apiJson<{ detail?: FxWorkspaceDetail }>(studioFxApi('/flags'), {
                              method: 'POST',
                              body: JSON.stringify({ id: activeItem!.id, action: 'resolve', flagId: f.id }),
                            });
                            if (res.detail) setDetail(res.detail);
                            await loadAllFx();
                          }}
                        >
                          Resolve
                        </button>
                      ) : (
                        <span class="as-pill as-pill-ok">resolved</span>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>

        {/* RIGHT RAIL: LIVE RECIPE CONTROLS */}
        <aside class="as-inspector">
          <div class="as-row-head">
            <div>
              <div class="as-muted as-mono" style="font-size:10px">LIVE RECIPE CONTROLS</div>
              <strong>{fx ? `${fx.name || fx.id}` : 'No FX selected'}</strong>
            </div>
            <span class={`as-pill ${saveState === 'saved' ? 'as-pill-ok' : saveState === 'error' ? 'as-pill-err' : 'as-pill-warn'}`}>
              {saveState}
            </span>
          </div>

          {fx && (
            <>
              {/* 1. Engine Bloom Budget */}
              <div class="as-fx-group">
                <div class="as-fx-group-title">Engine Bloom Budget</div>
                <label class="as-fx-range">
                  <span>Intensity</span>
                  <input
                    type="range" min={0} max={2} step={0.05} value={bloomIntensity}
                    onInput={(e) => {
                      const v = Number((e.target as HTMLInputElement).value);
                      setBloomIntensity(v);
                      void sendEngineCmd('/api/fx/bloom', { intensity: v, threshold: bloomThreshold });
                    }}
                  />
                  <span class="as-mono">{bloomIntensity.toFixed(2)}</span>
                </label>
                <label class="as-fx-range">
                  <span>Threshold</span>
                  <input
                    type="range" min={0.2} max={2} step={0.05} value={bloomThreshold}
                    onInput={(e) => {
                      const v = Number((e.target as HTMLInputElement).value);
                      setBloomThreshold(v);
                      void sendEngineCmd('/api/fx/bloom', { intensity: bloomIntensity, threshold: v });
                    }}
                  />
                  <span class="as-mono">{bloomThreshold.toFixed(2)}</span>
                </label>
              </div>

              {/* 2. Particle Layers */}
              <div class="as-fx-group">
                <div class="as-row-head">
                  <div class="as-fx-group-title">Particles ({fx.particles?.length ?? 0})</div>
                  <button
                    type="button"
                    class="as-btn as-btn-sm"
                    onClick={() =>
                      mutateFx((d) => {
                        d.particles = d.particles ?? [];
                        d.particles.push(makeTemplateFx(d.id, 'embers').particles![0]);
                      })
                    }
                  >
                    + Layer
                  </button>
                </div>
                {(fx.particles?.length ?? 0) > 1 && (
                  <div class="as-btn-row">
                    {fx.particles!.map((_, i) => (
                      <button
                        key={i}
                        type="button"
                        class={`as-btn as-btn-sm ${layerIdx === i ? 'active' : ''}`}
                        onClick={() => setLayerIdx(i)}
                      >
                        Layer {i}
                      </button>
                    ))}
                  </div>
                )}

                {activeLayer && (
                  <>
                    <label class="as-fx-row">
                      <span>Mode</span>
                      <select
                        class="as-select"
                        value={activeLayer.mode || 'loop'}
                        onChange={(e) => {
                          const mode = (e.target as HTMLSelectElement).value as 'loop' | 'burst';
                          mutateFx((d) => {
                            const p = d.particles![layerIdx];
                            p.mode = mode;
                            if (mode === 'burst' && !(p.burst && p.burst > 0)) p.burst = 24;
                            if (mode === 'loop' && !(p.rate && p.rate > 0)) p.rate = 14;
                          });
                        }}
                      >
                        <option value="loop">loop (continuous)</option>
                        <option value="burst">burst (one-shot)</option>
                      </select>
                    </label>
                    <label class="as-fx-row">
                      <span>Blend</span>
                      <select
                        class="as-select"
                        value={activeLayer.blend || 'additive'}
                        onChange={(e) => mutateFx((d) => { d.particles![layerIdx].blend = (e.target as HTMLSelectElement).value as 'additive' | 'alpha'; })}
                      >
                        <option value="additive">additive (glow/fire/magic)</option>
                        <option value="alpha">alpha (smoke/ash/dust)</option>
                      </select>
                    </label>
                    <label class="as-fx-row">
                      <span>Sampling</span>
                      <select
                        class="as-select"
                        value={activeLayer.sampling || 'linear'}
                        onChange={(e) => mutateFx((d) => { d.particles![layerIdx].sampling = (e.target as HTMLSelectElement).value as 'linear' | 'nearest'; })}
                      >
                        <option value="linear">linear (soft)</option>
                        <option value="nearest">nearest (crisp pixel)</option>
                      </select>
                    </label>

                    {activeLayer.mode === 'burst' ? (
                      <label class="as-fx-range">
                        <span>Burst</span>
                        <input
                          type="range" min={1} max={160} step={1} value={activeLayer.burst ?? 24}
                          onInput={(e) => mutateFx((d) => {
                            const v = Math.round(Number((e.target as HTMLInputElement).value));
                            d.particles![layerIdx].burst = v;
                            d.particles![layerIdx].max_particles = Math.max(d.particles![layerIdx].max_particles ?? 32, v + 8);
                          })}
                        />
                        <span class="as-mono">{activeLayer.burst ?? 24}</span>
                      </label>
                    ) : (
                      <label class="as-fx-range">
                        <span>Rate</span>
                        <input
                          type="range" min={0} max={120} step={1} value={activeLayer.rate ?? 14}
                          onInput={(e) => mutateFx((d) => { d.particles![layerIdx].rate = Math.round(Number((e.target as HTMLInputElement).value)); })}
                        />
                        <span class="as-mono">{activeLayer.rate ?? 14}/s</span>
                      </label>
                    )}

                    <label class="as-fx-range">
                      <span>Life Min</span>
                      <input
                        type="range" min={0.05} max={3} step={0.05} value={activeLayer.lifetime?.[0] ?? 0.5}
                        onInput={(e) => mutateFx((d) => {
                          const v = Number(Number((e.target as HTMLInputElement).value).toFixed(2));
                          const cur = d.particles![layerIdx].lifetime ?? [0.5, 1.2];
                          d.particles![layerIdx].lifetime = [v, Math.max(v, cur[1])];
                        })}
                      />
                      <span class="as-mono">{(activeLayer.lifetime?.[0] ?? 0.5).toFixed(2)}s</span>
                    </label>
                    <label class="as-fx-range">
                      <span>Life Max</span>
                      <input
                        type="range" min={0.1} max={4.5} step={0.05} value={activeLayer.lifetime?.[1] ?? 1.2}
                        onInput={(e) => mutateFx((d) => {
                          const v = Number(Number((e.target as HTMLInputElement).value).toFixed(2));
                          const cur = d.particles![layerIdx].lifetime ?? [0.5, 1.2];
                          d.particles![layerIdx].lifetime = [cur[0], Math.max(cur[0], v)];
                        })}
                      />
                      <span class="as-mono">{(activeLayer.lifetime?.[1] ?? 1.2).toFixed(2)}s</span>
                    </label>
                    <label class="as-fx-range">
                      <span>Rise Vel Y</span>
                      <input
                        type="range" min={-2} max={3.5} step={0.05} value={activeLayer.velocity_max?.[1] ?? 0.5}
                        onInput={(e) => mutateFx((d) => {
                          const v = Number(Number((e.target as HTMLInputElement).value).toFixed(2));
                          const p = d.particles![layerIdx];
                          p.velocity_max = p.velocity_max ?? [0.2, 0.5, 0.2];
                          p.velocity_max[1] = v;
                        })}
                      />
                      <span class="as-mono">{(activeLayer.velocity_max?.[1] ?? 0.5).toFixed(2)}</span>
                    </label>
                    <label class="as-fx-range">
                      <span>Gravity Y</span>
                      <input
                        type="range" min={-4} max={2.5} step={0.05} value={activeLayer.acceleration?.[1] ?? 0}
                        onInput={(e) => mutateFx((d) => {
                          const v = Number(Number((e.target as HTMLInputElement).value).toFixed(2));
                          const p = d.particles![layerIdx];
                          p.acceleration = p.acceleration ?? [0, 0, 0];
                          p.acceleration[1] = v;
                        })}
                      />
                      <span class="as-mono">{(activeLayer.acceleration?.[1] ?? 0).toFixed(2)}</span>
                    </label>
                    <label class="as-fx-range">
                      <span>Softness</span>
                      <input
                        type="range" min={0} max={0.8} step={0.02} value={activeLayer.softness ?? 0.12}
                        onInput={(e) => mutateFx((d) => { d.particles![layerIdx].softness = Number(Number((e.target as HTMLInputElement).value).toFixed(2)); })}
                      />
                      <span class="as-mono">{(activeLayer.softness ?? 0.12).toFixed(2)}m</span>
                    </label>
                    <label class="as-fx-range">
                      <span>Start Size</span>
                      <input
                        type="range" min={0.01} max={0.45} step={0.005} value={activeLayer.size_curve?.[0]?.value ?? 0.08}
                        onInput={(e) => mutateFx((d) => {
                          const p = d.particles![layerIdx];
                          p.size_curve = p.size_curve ?? [{ age: 0, value: 0.08 }, { age: 1, value: 0.01 }];
                          p.size_curve[0].value = Number(Number((e.target as HTMLInputElement).value).toFixed(3));
                        })}
                      />
                      <span class="as-mono">{(activeLayer.size_curve?.[0]?.value ?? 0.08).toFixed(3)}</span>
                    </label>

                    <div class="as-fx-group-title" style="margin-top:4px">Color Ramp (color_curve)</div>
                    {(activeLayer.color_curve ?? []).map((ck, ci) => {
                      const { rgb, alpha } = splitHexAlpha(ck.color);
                      return (
                        <div key={ci} class="as-fx-ramp-row">
                          <span class="as-mono as-muted" style="width:32px">{Math.round(ck.age * 100)}%</span>
                          <input
                            type="color" value={rgb}
                            onInput={(e) => mutateFx((d) => {
                              d.particles![layerIdx].color_curve![ci].color = joinHexAlpha((e.target as HTMLInputElement).value, alpha);
                            })}
                          />
                          <input
                            type="range" min={0} max={1} step={0.05} value={Number(alpha.toFixed(2))} style="flex:1"
                            onInput={(e) => mutateFx((d) => {
                              d.particles![layerIdx].color_curve![ci].color = joinHexAlpha(rgb, Number((e.target as HTMLInputElement).value));
                            })}
                          />
                          <span class="as-mono as-muted" style="font-size:10px">{ck.color}</span>
                        </div>
                      );
                    })}
                  </>
                )}
              </div>

              {/* 3. Dynamic Point Light */}
              <div class="as-fx-group">
                <div class="as-row-head">
                  <div class="as-fx-group-title">Dynamic Point Light</div>
                  {!activeLight && (
                    <button
                      type="button"
                      class="as-btn as-btn-sm"
                      onClick={() => mutateFx((d) => {
                        d.lights = [{ color: '#ff9e42', intensity: 1.6, range: 4.0, offset: [0, 0.3, 0], flicker_speed: 4.5, flicker_amount: 0.15 }];
                      })}
                    >
                      + Add Light
                    </button>
                  )}
                </div>
                {activeLight && (
                  <>
                    <div class="as-fx-ramp-row">
                      <span style="width:60px">Color</span>
                      <input
                        type="color" value={splitHexAlpha(activeLight.color || '#ff9e42').rgb}
                        onInput={(e) => mutateFx((d) => { d.lights![0].color = (e.target as HTMLInputElement).value.toLowerCase(); })}
                      />
                      <span class="as-mono as-muted">{activeLight.color}</span>
                    </div>
                    <label class="as-fx-range">
                      <span>Intensity</span>
                      <input
                        type="range" min={0} max={6} step={0.1} value={activeLight.intensity ?? 1.5}
                        onInput={(e) => mutateFx((d) => { d.lights![0].intensity = Number(Number((e.target as HTMLInputElement).value).toFixed(2)); })}
                      />
                      <span class="as-mono">{(activeLight.intensity ?? 1.5).toFixed(1)}</span>
                    </label>
                    <label class="as-fx-range">
                      <span>Range</span>
                      <input
                        type="range" min={0.5} max={10} step={0.2} value={activeLight.range ?? 4.0}
                        onInput={(e) => mutateFx((d) => { d.lights![0].range = Number(Number((e.target as HTMLInputElement).value).toFixed(2)); })}
                      />
                      <span class="as-mono">{(activeLight.range ?? 4.0).toFixed(1)}c</span>
                    </label>
                    <label class="as-fx-range">
                      <span>Flicker Hz</span>
                      <input
                        type="range" min={0} max={16} step={0.25} value={activeLight.flicker_speed ?? 0}
                        onInput={(e) => mutateFx((d) => { d.lights![0].flicker_speed = Number(Number((e.target as HTMLInputElement).value).toFixed(2)); })}
                      />
                      <span class="as-mono">{(activeLight.flicker_speed ?? 0).toFixed(1)}Hz</span>
                    </label>
                    <label class="as-fx-range">
                      <span>Flicker Amp</span>
                      <input
                        type="range" min={0} max={0.8} step={0.02} value={activeLight.flicker_amount ?? 0}
                        onInput={(e) => mutateFx((d) => { d.lights![0].flicker_amount = Number(Number((e.target as HTMLInputElement).value).toFixed(2)); })}
                      />
                      <span class="as-mono">{Math.round((activeLight.flicker_amount ?? 0) * 100)}%</span>
                    </label>
                  </>
                )}
              </div>

              {/* 4. Timing, Audio & Raw JSON */}
              <div class="as-fx-group">
                <div class="as-row-head">
                  <div class="as-fx-group-title">Timing, Audio &amp; Raw JSON</div>
                  <button type="button" class="as-btn as-btn-sm" onClick={() => setShowRawJson((v) => !v)}>
                    {showRawJson ? 'Hide JSON' : 'Edit JSON'}
                  </button>
                </div>
                <label class="as-fx-row">
                  <span>Duration (s)</span>
                  <input
                    class="as-select"
                    type="number"
                    step="0.05"
                    value={fx.duration ?? ''}
                    placeholder="loop"
                    onInput={(e) => {
                      const raw = (e.target as HTMLInputElement).value;
                      mutateFx((d) => {
                        if (raw === '') delete d.duration;
                        else d.duration = Number(raw);
                      });
                    }}
                  />
                </label>
                <label class="as-fx-row">
                  <span>Sound ID</span>
                  <input
                    class="as-select"
                    value={fx.sound ?? ''}
                    placeholder="optional sound asset id"
                    onInput={(e) => mutateFx((d) => {
                      const s = (e.target as HTMLInputElement).value.trim();
                      if (s) d.sound = s;
                      else delete d.sound;
                    })}
                  />
                </label>
                {showRawJson && (
                  <>
                    <textarea
                      class="as-textarea as-mono"
                      rows={10}
                      value={rawJsonText}
                      onInput={(e) => setRawJsonText((e.target as HTMLTextAreaElement).value)}
                    />
                    <button
                      type="button"
                      class="as-btn as-btn-sm as-btn-primary"
                      onClick={() => {
                        try {
                          const parsed = JSON.parse(rawJsonText) as FxRecipe;
                          setFx(parsed);
                          void persistFx(parsed);
                        } catch (err) {
                          onToast(`Invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
                        }
                      }}
                    >
                      Apply &amp; Save JSON
                    </button>
                  </>
                )}
              </div>
            </>
          )}
        </aside>
      </div>
    </div>
  );
}
