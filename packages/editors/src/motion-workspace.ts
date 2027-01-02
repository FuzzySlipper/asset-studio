/**
 * Preconfigured Motion / FPS Studio Workspace (`mountMotionWorkspace`).
 *
 * Wraps `<as-motion-editor>` with a compact "jam bar" (Character dropdown, Weapon dropdown,
 * Animation list with Prev/Next + `[` / `]` hotkeys, FPS lens pills, and scoped Save/Bake)
 * so any game/module Studio plugin can drop in a pre-wired FPS/motion review & authoring tab
 * with zero reimplementation of the underlying editors.
 *
 * Usable both declaratively via `asset-studio.json` (`preset: "motion-fps"`, `config: { ... }`)
 * AND programmatically from custom module plugins via `ctx.mountMotionWorkspace(container, config)`
 * or `@asset-studio/plugin-kit`'s `mountMotionWorkspace`.
 */
import {
  buildFpsStarterTemplate,
  FPS_STARTER_TEMPLATES,
  slugify,
  type FpsCameraConfig,
  type FpsStarterTemplateId,
  type GripRecipeId,
  type MotionSpec,
  type Side,
  type SocketLocalTransform,
  type WeaponIkKey,
  type WeaponRigSpec,
  type WristRange,
} from '@asset-studio/motion';
import {
  defineMotionEditorElement,
  type AsMotionEditorElement,
  type MotionAuthorSavePayload,
  type MotionEditorHandle,
  type MotionEditorTab,
} from './motion-editor.js';
import type { ClipSpecSource } from './motion-arms-session.js';
import type { FpsViewportMode } from './motion-fps-lab.js';
import type { ParahumanRecipeInput } from './parahuman-recipe-loader.js';

export interface MotionWorkspaceCharacter {
  id: string;
  label?: string;
  /** Project-relative path or URL to a rigged `.glb` character. */
  glb?: string;
  /** Project-relative path/URL to a `parahuman.json` recipe, or an inline recipe object. */
  recipe?: string | ParahumanRecipeInput;
  /** Built-in Parahuman preset ID (e.g. `'mpfb-wayfarer'`). */
  parahumanPreset?: string;
  /** Surface mode for Parahuman (`'styled' | 'mannequin' | 'blockout'`). */
  surface?: 'styled' | 'mannequin' | 'blockout';
  /** Optional per-character FPS camera override (`fovDeg`, `eyeHeightM`, `fpsOffset`, `nearM`). */
  camera?: Partial<FpsCameraConfig>;
  /** Optional per-character default hand socket (e.g. Tales `{ offset, rotation }`). */
  socket?: SocketLocalTransform | Record<string, unknown>;
  default?: boolean;
}

export interface MotionWorkspaceWeapon {
  id: string;
  label?: string;
  /** Project-relative path or URL to a weapon `.glb` (omit/null for unarmed). */
  glb?: string | null;
  /** Optional `weapon-rig/1` project-relative path/URL or inline object. */
  weaponRig?: string | WeaponRigSpec | Record<string, unknown>;
  /** Optional inline hand socket (`{ position, quaternion }` or Tales `{ offset, rotation }`). */
  socket?: SocketLocalTransform | Record<string, unknown>;
  /** Optional weapon-local muzzle axis override (e.g. `"+Z"` or `[0, 0, 1]`). */
  muzzleAxis?: string | [number, number, number];
  /** Hand side (`'R' | 'L'`, default `'R'`). */
  side?: Side;
  /** Grip recipe when auto-seating without an explicit socket (default `'rifle'`). */
  recipe?: GripRecipeId;
  /** False keeps the hold in `weaponRig` as it is. Otherwise a rig with a primary grip is fitted to the character's hand. */
  autoGrip?: boolean;
  /** Optional animation clip/spec id to select when switching to this weapon. */
  defaultAnimation?: string;
  default?: boolean;
}

export interface MotionWorkspaceAnimationItem {
  id: string;
  label?: string;
  kind: 'embedded' | 'spec' | 'glb';
  /** Project-relative path or URL for `'spec'` (`.motion.json`) or `'glb'` clip. */
  path?: string;
  /** Clip name for `'embedded'` (or specific clip inside `'glb'`). */
  clipName?: string;
  /** Inline `motion-spec/1` document. */
  spec?: MotionSpec;
  /** Optional preferred weapon ID to pair with this animation. */
  weaponId?: string;
  /** Other weapons that play it too: picking the clip leaves one of these in the hand. */
  sharedWith?: string[];
  /** For an `'embedded'` clip that was baked from a spec: what it takes to edit it where it plays (see `clipSpecs`). */
  edit?: {
    /** The `weapon-rig/1` of the weapon it was made with: a project-relative path, a URL or the rig itself. */
    weaponRig: string | WeaponRigSpec;
    /** How far a wrist may bend, in degrees. */
    wrist?: Partial<WristRange>;
    /** The hands whose forearms this clip's own keys decide, when that is not both. */
    easesSides?: ReadonlyArray<'L' | 'R'>;
  };
}

/** How a project's plugin reads and writes the specs behind its embedded clips, for items that have `edit`. */
export interface MotionWorkspaceClipSpecs {
  /** Answers the spec the clip was baked from, with every key filled in. */
  open: (item: MotionWorkspaceAnimationItem) => Promise<MotionSpec>;
  /** Writes the edited spec and bakes it into the character's GLB. */
  save: (item: MotionWorkspaceAnimationItem, spec: MotionSpec) => Promise<void>;
  /** Something to know about a key before changing it. */
  keyNote?: (key: WeaponIkKey) => string | undefined;
}

export interface MotionWorkspaceAnimationsConfig {
  /** Project-relative directory of `.motion.json` specs (auto-listed via `/motions?dir=...` and used as Save target). */
  specDir?: string;
  /** Optional project-relative directory where baked `.glb` clips are written on Save. */
  bakedDir?: string;
  /** Include embedded clips from the loaded character GLB (default true). */
  includeEmbedded?: boolean;
  /** Optional prefix used to sort/highlight matching embedded clips first (e.g. `"FPS_"`). */
  embeddedPrefix?: string;
  /** Default animation clip name or spec ID to select on open (e.g. `"FPS_Idle"`). */
  default?: string;
  /** Explicit additional animation entries. One of kind `'embedded'` adds to what is known of a clip in the character. */
  items?: MotionWorkspaceAnimationItem[];
  /** Lets the FPS Lab edit the weapon keys of embedded clips on the character that plays them. */
  clipSpecs?: MotionWorkspaceClipSpecs;
}

export interface MotionWorkspaceConfig {
  title?: string;
  /** Initial editor tab (`'fps' | 'author' | 'animate'`, default `'fps'`). */
  defaultTab?: MotionEditorTab;
  /** Initial FPS viewport lens mode (`'split' | 'fullscreen' | 'pip' | 'off'`, default `'split'`). */
  viewportMode?: FpsViewportMode;
  /** Optional project-relative path or URL to an `fps-context/1` JSON file. */
  fpsContext?: string;
  /** Default FPS camera settings (`fovDeg`, `nearM`, `aspect`, `eyeHeightM`, `fpsOffset`, `eyeOffset`). */
  camera?: Partial<FpsCameraConfig>;
  /** Characters listed in the Character dropdown (default character loads automatically). */
  characters?: MotionWorkspaceCharacter[];
  /** Weapons listed in the Weapon dropdown (default weapon mounts automatically). */
  weapons?: MotionWorkspaceWeapon[];
  /** Animation discovery & list settings. */
  animations?: MotionWorkspaceAnimationsConfig;
  /** Optional asset-studio data pack URLs. */
  packsUrl?: string;
  parahumanPacksUrl?: string;
  parahumanDataUrl?: string;
}

export interface MotionWorkspaceHostContext {
  projectId: string;
  pluginId: string;
  apiBase: string;
  toast?: (msg: string) => void;
}

interface DiscoveredMotionSpec {
  id: string;
  name: string;
  hasGlb: boolean;
  path?: string;
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function resolveProjectUrl(ctx: MotionWorkspaceHostContext, rawPath: string): string {
  const trimmed = (rawPath ?? '').trim();
  if (!trimmed) return '';
  if (
    trimmed.startsWith('http://') ||
    trimmed.startsWith('https://') ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('blob:') ||
    trimmed.startsWith('data:')
  ) {
    return trimmed;
  }
  const clean = trimmed.replace(/^\.\/+/, '').replace(/^\/+/, '');
  return `${ctx.apiBase}/plugin-assets/${encodeURIComponent(ctx.pluginId)}/${clean
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/')}`;
}

function escapeHtml(s: string): string {
  return String(s ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

const PARAHUMAN_AUTHOR_CHAR_ID = '__parahuman_author__';

/**
 * Mounts a preconfigured Motion / FPS Studio workspace inside `container` and returns a cleanup callback.
 */
export function mountMotionWorkspace(
  container: HTMLElement,
  ctx: MotionWorkspaceHostContext,
  rawConfig: MotionWorkspaceConfig = {},
): () => void {
  defineMotionEditorElement();

  let disposed = false;
  let config: MotionWorkspaceConfig = { ...rawConfig };
  let characters: MotionWorkspaceCharacter[] = [];
  let weapons: MotionWorkspaceWeapon[] = [];
  let discoveredSpecs: DiscoveredMotionSpec[] = [];
  let embeddedClips: Array<{ id: string; name: string; duration: number; source: string }> = [];
  let allAnimEntries: Array<{ key: string; label: string; group: 'embedded' | 'spec' | 'glb'; item: MotionWorkspaceAnimationItem }> = [];

  let activeCharId = '';
  let activeWeaponId = '';
  let activeAnimKey = '';
  /** The spec file that is open, with the id Save would otherwise make up for it. */
  let openSpec: { file: string; slug: string; id?: string } | null = null;
  let activeViewportMode: FpsViewportMode = config.viewportMode ?? 'split';
  let isPlaying = true;
  let editorHandle: MotionEditorHandle | null = null;
  /** Edits of embedded clips that are not saved, by clip. They outlast a look at another clip or other arms. */
  const unsaved = new Map<string, MotionSpec>();

  const toast = (msg: string) => ctx.toast?.(msg);

  // Build shell DOM
  container.innerHTML = '';
  const root = document.createElement('div');
  root.style.cssText = 'display:flex;flex-direction:column;height:100%;min-height:0;gap:6px;padding:6px 8px;box-sizing:border-box;';

  const bar = document.createElement('div');
  bar.className = 'as-ed-toolbar';
  bar.style.cssText =
    'display:flex;flex-wrap:wrap;align-items:center;gap:6px;padding:6px 10px;border-radius:6px;border:1px solid #2d3748;background:#111827;flex-shrink:0;';

  bar.innerHTML = `
    <span class="as-ed-meta" style="font-weight:600;color:#93c5fd">Character:</span>
    <select class="as-ed-select" data-mw-char style="max-width:190px"></select>

    <span class="as-ed-meta" style="font-weight:600;color:#93c5fd;margin-left:4px">Weapon:</span>
    <select class="as-ed-select" data-mw-weapon style="max-width:180px"></select>

    <span class="as-ed-meta" style="font-weight:600;color:#93c5fd;margin-left:4px">Animation:</span>
    <button type="button" class="as-ed-btn" data-mw-prev title="Previous animation ([)" style="padding:2px 7px">◀</button>
    <select class="as-ed-select" data-mw-anim style="min-width:180px;max-width:250px"></select>
    <button type="button" class="as-ed-btn" data-mw-next title="Next animation (])" style="padding:2px 7px">▶</button>
    <button type="button" class="as-ed-btn" data-mw-play title="Play / Pause" style="padding:2px 8px">⏸</button>
    <select class="as-ed-select" data-mw-template title="Spawn a reusable FPS weaponIk starter template into Author" style="max-width:140px;margin-left:2px">
      <option value="">+ Template…</option>
      ${FPS_STARTER_TEMPLATES.map(
        (t) => `<option value="${escapeHtml(t.id)}">${escapeHtml(t.name)} (${t.archetype})</option>`,
      ).join('')}
    </select>

    <span style="flex:1;min-width:8px"></span>

    <div style="display:inline-flex;gap:2px;background:#0b1120;padding:2px;border-radius:5px;border:1px solid #1f2937" data-mw-lens-group>
      <button type="button" class="as-ed-btn" data-mw-lens="split" style="padding:2px 7px;font-size:11px">Split</button>
      <button type="button" class="as-ed-btn" data-mw-lens="fullscreen" style="padding:2px 7px;font-size:11px">FPS</button>
      <button type="button" class="as-ed-btn" data-mw-lens="pip" style="padding:2px 7px;font-size:11px">PiP</button>
      <button type="button" class="as-ed-btn" data-mw-lens="off" style="padding:2px 7px;font-size:11px">3P</button>
    </div>

    <div style="display:inline-flex;gap:2px;margin-left:4px" data-mw-tab-group>
      <button type="button" class="as-ed-btn" data-mw-tab="fps" style="padding:2px 7px;font-size:11px" title="Open FPS Lab panel">FPS Lab</button>
      <button type="button" class="as-ed-btn" data-mw-tab="author" style="padding:2px 7px;font-size:11px" title="Open Author panel to tweak keys & weaponIk">Author</button>
      <button type="button" class="as-ed-btn" data-mw-tab="animate" style="padding:2px 7px;font-size:11px" title="Open Animate clips panel">Clips</button>
    </div>

    <span class="as-ed-meta" data-mw-status style="font-size:11px;color:#9ca3af;margin-left:4px"></span>
  `;

  const editorWrap = document.createElement('div');
  editorWrap.className = 'as-editor-fill';
  editorWrap.style.cssText = 'flex:1;min-height:0;display:flex;flex-direction:column;';

  const editorEl = document.createElement('as-motion-editor') as AsMotionEditorElement;
  editorEl.setAttribute('packs-url', config.packsUrl ?? '/motion-data/packs');
  editorEl.setAttribute('parahuman-packs-url', config.parahumanPacksUrl ?? '/parahuman-data/packs');
  editorEl.setAttribute('parahuman-data-url', config.parahumanDataUrl ?? '/parahuman-data');
  editorEl.style.cssText = 'flex:1;min-height:0;width:100%;height:100%;';
  editorWrap.appendChild(editorEl);

  root.appendChild(bar);
  root.appendChild(editorWrap);
  container.appendChild(root);

  const charSelect = bar.querySelector<HTMLSelectElement>('[data-mw-char]')!;
  const weaponSelect = bar.querySelector<HTMLSelectElement>('[data-mw-weapon]')!;
  const animSelect = bar.querySelector<HTMLSelectElement>('[data-mw-anim]')!;
  const prevBtn = bar.querySelector<HTMLButtonElement>('[data-mw-prev]')!;
  const nextBtn = bar.querySelector<HTMLButtonElement>('[data-mw-next]')!;
  const playBtn = bar.querySelector<HTMLButtonElement>('[data-mw-play]')!;
  const templateSelect = bar.querySelector<HTMLSelectElement>('[data-mw-template]')!;
  const statusEl = bar.querySelector<HTMLSpanElement>('[data-mw-status]')!;

  const setBarStatus = (msg: string) => {
    if (!disposed) statusEl.textContent = msg;
  };

  const syncLensButtons = () => {
    bar.querySelectorAll<HTMLButtonElement>('[data-mw-lens]').forEach((btn) => {
      const active = btn.dataset.mwLens === activeViewportMode;
      btn.style.background = active ? '#2563eb' : '';
      btn.style.color = active ? '#ffffff' : '';
    });
  };

  const getActiveChar = () => characters.find((c) => c.id === activeCharId);
  const getActiveWeapon = () => weapons.find((w) => w.id === activeWeaponId);

  const renderCharacterOptions = () => {
    const opts = characters.map(
      (c) => `<option value="${escapeHtml(c.id)}">${escapeHtml(c.label || c.id)}</option>`,
    );
    if (!characters.some((c) => c.id === PARAHUMAN_AUTHOR_CHAR_ID)) {
      opts.push(`<option value="${PARAHUMAN_AUTHOR_CHAR_ID}">Parahuman (Author Rig)</option>`);
    }
    charSelect.innerHTML = opts.join('');
    if (activeCharId) charSelect.value = activeCharId;
  };

  const renderWeaponOptions = () => {
    const opts = [`<option value="">None (Unarmed)</option>`];
    for (const w of weapons) {
      opts.push(`<option value="${escapeHtml(w.id)}">${escapeHtml(w.label || w.id)}</option>`);
    }
    weaponSelect.innerHTML = opts.join('');
    weaponSelect.value = activeWeaponId;
  };

  const rebuildAnimationEntries = () => {
    const animCfg = config.animations ?? {};
    const includeEmbedded = animCfg.includeEmbedded !== false;
    const prefix = (animCfg.embeddedPrefix ?? '').trim().toLowerCase();

    const entries: typeof allAnimEntries = [];
    const known = new Map<string, MotionWorkspaceAnimationItem[]>();
    for (const i of (animCfg.items ?? []).filter((i) => i.kind === 'embedded')) known.set(i.clipName ?? i.id, [...(known.get(i.clipName ?? i.id) ?? []), i]);

    if (includeEmbedded && embeddedClips.length > 0) {
      const sorted = [...embeddedClips].sort((a, b) => {
        if (prefix) {
          const ap = a.name.toLowerCase().startsWith(prefix) ? 0 : 1;
          const bp = b.name.toLowerCase().startsWith(prefix) ? 0 : 1;
          if (ap !== bp) return ap - bp;
        }
        return a.name.localeCompare(b.name);
      });
      for (const c of sorted) {
        const [main, ...others] = known.get(c.name) ?? [];
        const entry = (item: MotionWorkspaceAnimationItem, name: string) => entries.push({
          key: `embedded:${item.id}`,
          label: `${name} (${c.duration.toFixed(2)}s)${unsaved.has(item.id) ? ' · not saved' : ''}`,
          group: 'embedded',
          item: { ...item, label: name, clipName: c.name },
        });
        entry({ ...main, id: c.name, kind: 'embedded' }, c.name);
        // The same clip with other keys to edit, such as its other hand.
        for (const item of others) entry(item, item.label || item.id);
      }
    }

    const seenSpecIds = new Set<string>();
    for (const s of discoveredSpecs) {
      seenSpecIds.add(s.id);
      entries.push({
        key: `spec:${s.id}`,
        label: `${s.name} [spec]`,
        group: 'spec',
        item: {
          id: s.id,
          label: s.name,
          kind: 'spec',
          path: s.path,
        },
      });
    }

    for (const item of animCfg.items ?? []) {
      const key = `${item.kind}:${item.id}`;
      if (item.kind === 'embedded' || (item.kind === 'spec' && seenSpecIds.has(item.id))) continue;
      entries.push({
        key,
        label: item.label || item.id,
        group: item.kind,
        item,
      });
    }

    allAnimEntries = entries;

    const embHtml = entries
      .filter((e) => e.group === 'embedded')
      .map((e) => `<option value="${escapeHtml(e.key)}">${escapeHtml(e.label)}</option>`)
      .join('');
    const specHtml = entries
      .filter((e) => e.group === 'spec')
      .map((e) => `<option value="${escapeHtml(e.key)}">${escapeHtml(e.label)}</option>`)
      .join('');
    const glbHtml = entries
      .filter((e) => e.group === 'glb')
      .map((e) => `<option value="${escapeHtml(e.key)}">${escapeHtml(e.label)}</option>`)
      .join('');

    const parts: string[] = [];
    if (embHtml) parts.push(`<optgroup label="Embedded GLB Clips">${embHtml}</optgroup>`);
    if (specHtml) parts.push(`<optgroup label="Authored Specs (.motion.json)">${specHtml}</optgroup>`);
    if (glbHtml) parts.push(`<optgroup label="External Clip GLBs">${glbHtml}</optgroup>`);
    if (parts.length === 0) parts.push(`<option value="">-- No animations --</option>`);
    animSelect.innerHTML = parts.join('');
    if (activeAnimKey && entries.some((e) => e.key === activeAnimKey)) {
      animSelect.value = activeAnimKey;
    } else if (entries.length > 0) {
      animSelect.value = entries[0].key;
    }
  };

  const applyCameraForActiveChar = () => {
    if (!editorHandle) return;
    const ch = getActiveChar();
    const mergedCam: Partial<FpsCameraConfig> = {
      ...(config.camera ?? {}),
      ...(ch?.camera ?? {}),
    };
    editorHandle.setFpsCamera(mergedCam, activeViewportMode);
    syncLensButtons();
  };

  const mountActiveWeapon = async () => {
    if (!editorHandle) return;
    const w = getActiveWeapon();
    if (!w || !w.glb) {
      await editorHandle.loadWeapon(null);
      return;
    }
    const ch = getActiveChar();
    const url = resolveProjectUrl(ctx, w.glb);
    const weaponRig =
      typeof w.weaponRig === 'string' && w.weaponRig.trim()
        ? resolveProjectUrl(ctx, w.weaponRig)
        : w.weaponRig;
    // Prefer weapon-specific weaponRig/socket; fall back to character default socket when present
    const socket = w.socket ?? (!weaponRig ? ch?.socket : undefined);
    setBarStatus(`Mounting ${w.label || w.id}...`);
    await editorHandle.loadWeapon(url, {
      label: w.label || w.id,
      side: w.side ?? 'R',
      weaponRig,
      socket,
      muzzleAxis: w.muzzleAxis,
      recipe: w.recipe,
      autoGrip: w.autoGrip,
    });
    setBarStatus('');
  };

  const loadCharacterById = async (charId: string, preserveWeapon = true) => {
    if (!editorHandle) return;
    activeCharId = charId;
    charSelect.value = charId;
    const ch = getActiveChar();
    setBarStatus(`Loading ${ch?.label || 'Parahuman'}...`);
    try {
      if (!ch || charId === PARAHUMAN_AUTHOR_CHAR_ID) {
        await editorHandle.loadParahuman(ch?.parahumanPreset ?? 'mpfb-wayfarer', ch?.surface ?? 'mannequin');
      } else if (ch.glb) {
        const url = resolveProjectUrl(ctx, ch.glb);
        await editorHandle.loadModel(url, ch.label || ch.id);
      } else if (ch.recipe) {
        let recipeObj: ParahumanRecipeInput;
        if (typeof ch.recipe === 'string') {
          const res = await fetch(resolveProjectUrl(ctx, ch.recipe));
          if (!res.ok) throw new Error(`HTTP ${res.status} loading recipe ${ch.recipe}`);
          recipeObj = (await res.json()) as ParahumanRecipeInput;
        } else {
          recipeObj = ch.recipe;
        }
        await editorHandle.loadParahumanRecipe(recipeObj, ch.label || ch.id);
      } else {
        await editorHandle.loadParahuman(ch.parahumanPreset ?? 'mpfb-wayfarer', ch.surface ?? 'styled');
      }
      if (disposed) return;
      embeddedClips = editorHandle.listClips();
      rebuildAnimationEntries();
      if (activeViewportMode !== 'off') {
        editorHandle.setShowSkeleton(false);
      }
      applyCameraForActiveChar();
      if (preserveWeapon && activeWeaponId) {
        await mountActiveWeapon();
      }
      setBarStatus('');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setBarStatus(`Error: ${msg}`);
      toast(`Failed to load character: ${msg}`);
    }
  };

  /** Makes the keys of the clip that just started editable, when the project has its spec. */
  const openEmbeddedSpec = async (item: MotionWorkspaceAnimationItem, clipName: string) => {
    const specs = config.animations?.clipSpecs;
    const arms = getActiveChar();
    setBarStatus('');
    if (!specs || !item.edit || !arms?.glb) return;
    const key = activeAnimKey;
    try {
      const { weaponRig, wrist, easesSides } = item.edit;
      const rig = async () => {
        if (typeof weaponRig !== 'string') return weaponRig;
        const res = await fetch(resolveProjectUrl(ctx, weaponRig));
        if (!res.ok) throw new Error(`HTTP ${res.status} loading ${weaponRig}`);
        return (await res.json()) as WeaponRigSpec;
      };
      const [spec, heldRig] = await Promise.all([specs.open(item), rig()]);
      // Another clip or other arms may have been picked meanwhile.
      if (disposed || !editorHandle || activeAnimKey !== key || getActiveChar() !== arms) return;
      const source: ClipSpecSource = {
        spec,
        edited: unsaved.get(item.id),
        weaponRig: heldRig,
        wrist,
        easesSides,
        keyNote: specs.keyNote,
        save: async (edited) => {
          await specs.save(item, edited);
          return `${resolveProjectUrl(ctx, arms.glb!)}?saved=${Date.now()}`;
        },
        onEdited: (edited) => {
          if (Boolean(edited) !== unsaved.has(item.id)) setTimeout(rebuildAnimationEntries);
          if (edited) unsaved.set(item.id, edited);
          else unsaved.delete(item.id);
        },
      };
      editorHandle.openClipSpec(clipName, source);
      editorHandle.setPlaying(isPlaying);
    } catch (err) {
      setBarStatus(`Keys of ${clipName} cannot be edited: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const selectAnimationByKey = async (key: string) => {
    if (!editorHandle) return;
    const entry = allAnimEntries.find((e) => e.key === key);
    if (!entry) return;
    activeAnimKey = entry.key;
    animSelect.value = entry.key;

    const held = entry.item.sharedWith?.includes(activeWeaponId);
    if (entry.item.weaponId && !held && entry.item.weaponId !== activeWeaponId && weapons.some((w) => w.id === entry.item.weaponId)) {
      activeWeaponId = entry.item.weaponId;
      weaponSelect.value = activeWeaponId;
      await mountActiveWeapon();
    }

    if (entry.group === 'embedded') {
      const clipName = entry.item.clipName || entry.item.id;
      const ok = editorHandle.selectClip(clipName);
      if (ok) {
        isPlaying = true;
        playBtn.textContent = '⏸';
        editorHandle.setPlaying(true);
        await openEmbeddedSpec(entry.item, clipName);
      }
      return;
    }

    if (entry.group === 'spec') {
      setBarStatus(`Loading ${entry.item.id}.motion.json...`);
      try {
        let specObj: MotionSpec | null = entry.item.spec ?? null;
        if (!specObj) {
          const specDir = config.animations?.specDir?.trim();
          const specUrl = entry.item.path
            ? resolveProjectUrl(ctx, entry.item.path)
            : `${ctx.apiBase}/motions/${encodeURIComponent(entry.item.id)}${specDir ? `?dir=${encodeURIComponent(specDir)}` : ''}`;
          const res = await fetch(specUrl);
          if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${specUrl}`);
          specObj = (await res.json()) as MotionSpec;
        }
        if (disposed || !specObj) return;
        // Authoring specs run natively on Parahuman Author rig
        if (!editorHandle.getState().isParahuman) {
          await loadCharacterById(PARAHUMAN_AUTHOR_CHAR_ID, true);
        }
        editorHandle.loadMotionSpec(specObj);
        openSpec = { file: entry.item.id, slug: slugify(specObj.id || specObj.name || 'motion'), id: specObj.id };
        applyCameraForActiveChar();
        setBarStatus('');
        toast(`Opened ${entry.item.id}.motion.json in Author`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setBarStatus(`Spec load error`);
        toast(`Could not load spec ${entry.item.id}: ${msg}`);
      }
      return;
    }

    if (entry.group === 'glb' && entry.item.path) {
      setBarStatus(`Importing ${entry.label}...`);
      const count = await editorHandle.importClips(
        resolveProjectUrl(ctx, entry.item.path),
        entry.label,
        entry.item.clipName,
      );
      embeddedClips = editorHandle.listClips();
      rebuildAnimationEntries();
      if (count > 0) {
        toast(`Imported ${count} clip(s) from ${entry.label}`);
      }
      setBarStatus('');
    }
  };

  const stepAnimation = (delta: number) => {
    if (allAnimEntries.length === 0) return;
    const idx = allAnimEntries.findIndex((e) => e.key === activeAnimKey);
    const nextIdx = idx < 0 ? 0 : (idx + delta + allAnimEntries.length) % allAnimEntries.length;
    void selectAnimationByKey(allAnimEntries[nextIdx].key);
  };

  const refreshDiscoveredSpecs = async () => {
    const specDir = config.animations?.specDir?.trim();
    if (!specDir) {
      discoveredSpecs = [];
      return;
    }
    try {
      const res = await fetch(`${ctx.apiBase}/motions?dir=${encodeURIComponent(specDir)}`);
      if (!res.ok) return;
      const data = (await res.json()) as { motions?: DiscoveredMotionSpec[] };
      discoveredSpecs = data.motions ?? [];
      rebuildAnimationEntries();
    } catch {
      // ignore offline
    }
  };

  // Wire UI handlers
  charSelect.addEventListener('change', () => {
    void (async () => {
      // Loading a model opens its clip list on its first clip. Stay with the clip and the tab that were open.
      const inLab = editorHandle?.getState().tab === 'fps';
      await loadCharacterById(charSelect.value, true);
      if (disposed || !editorHandle) return;
      if (inLab) editorHandle.setTab('fps');
      if (allAnimEntries.find((e) => e.key === activeAnimKey)?.group === 'embedded') await selectAnimationByKey(activeAnimKey);
    })();
  });
  weaponSelect.addEventListener('change', () => {
    activeWeaponId = weaponSelect.value;
    void (async () => {
      await mountActiveWeapon();
      const w = getActiveWeapon();
      if (w?.defaultAnimation) {
        const hit =
          allAnimEntries.find((e) => e.item.id.toLowerCase() === w.defaultAnimation!.toLowerCase()) ??
          allAnimEntries.find((e) => e.key.toLowerCase() === w.defaultAnimation!.toLowerCase());
        if (hit) await selectAnimationByKey(hit.key);
      }
    })();
  });
  animSelect.addEventListener('change', () => {
    void selectAnimationByKey(animSelect.value);
  });
  prevBtn.addEventListener('click', () => stepAnimation(-1));
  nextBtn.addEventListener('click', () => stepAnimation(1));
  playBtn.addEventListener('click', () => {
    if (!editorHandle) return;
    isPlaying = !isPlaying;
    editorHandle.setPlaying(isPlaying);
    playBtn.textContent = isPlaying ? '⏸' : '▶';
  });
  templateSelect.addEventListener('change', () => {
    const tmplId = templateSelect.value as FpsStarterTemplateId | '';
    templateSelect.value = '';
    if (!tmplId || !editorHandle) return;
    void (async () => {
      try {
        const w = getActiveWeapon();
        const spec = buildFpsStarterTemplate(tmplId, { inlineAnchor: true, side: w?.side ?? 'R' });
        if (!editorHandle!.getState().isParahuman) {
          await loadCharacterById(PARAHUMAN_AUTHOR_CHAR_ID, true);
        }
        if (disposed || !editorHandle) return;
        editorHandle.loadMotionSpec(spec);
        openSpec = null;
        applyCameraForActiveChar();
        toast(`Loaded starter template "${spec.name}" into Author — tweak & Save to write to module`);
      } catch (err) {
        toast(`Template load failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    })();
  });
  bar.querySelectorAll<HTMLButtonElement>('[data-mw-lens]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.mwLens as FpsViewportMode;
      activeViewportMode = mode;
      editorHandle?.setFpsViewportMode(mode);
      syncLensButtons();
    });
  });
  bar.querySelectorAll<HTMLButtonElement>('[data-mw-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tab = btn.dataset.mwTab as MotionEditorTab;
      editorHandle?.setTab(tab);
    });
  });

  // Keyboard hotkeys: `[` / `]` to step through animations quickly
  const onKeyDown = (ev: KeyboardEvent) => {
    if (disposed) return;
    const tag = (ev.target as HTMLElement | null)?.tagName?.toLowerCase() ?? '';
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
    if (ev.key === '[') {
      ev.preventDefault();
      stepAnimation(-1);
    } else if (ev.key === ']') {
      ev.preventDefault();
      stepAnimation(1);
    }
  };
  window.addEventListener('keydown', onKeyDown);

  // Intercept Save from Author tab -> write directly to configured specDir (+ optional bakedDir)
  // The editor stops the clip by itself when a key is dragged or the clip runs out.
  const onEditorChange = (ev: Event) => {
    const playing = (ev as CustomEvent<{ playing?: boolean }>).detail?.playing;
    if (playing === undefined || playing === isPlaying) return;
    isPlaying = playing;
    playBtn.textContent = isPlaying ? '⏸' : '▶';
  };
  editorEl.addEventListener('as-motion-change', onEditorChange);
  const onSave = (ev: Event) => {
    const ce = ev as CustomEvent<MotionAuthorSavePayload>;
    if (!ce.detail) return;
    ev.preventDefault();
    const { glbBytes } = ce.detail;
    let { id, spec } = ce.detail;
    // Save over the file the clip came from: its name need not be what the clip's id turns into.
    if (openSpec && openSpec.slug === id && discoveredSpecs.some((s) => s.id === openSpec?.file)) {
      id = openSpec.file;
      if (openSpec.id) spec = { ...spec, id: openSpec.id };
    }
    const specDir = config.animations?.specDir?.trim();
    const bakedDir = config.animations?.bakedDir?.trim();
    void (async () => {
      try {
        const url = `${ctx.apiBase}/motions/${encodeURIComponent(id)}${specDir ? `?dir=${encodeURIComponent(specDir)}` : ''}`;
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            spec,
            glbBase64: bytesToBase64(glbBytes),
            ...(bakedDir ? { bakedDir } : {}),
          }),
        });
        if (!res.ok) {
          toast(`Save failed (HTTP ${res.status})`);
          return;
        }
        const out = (await res.json()) as { specPath?: string; glbPath?: string };
        toast(`Saved ${out.specPath || id + '.motion.json'}`);
        await refreshDiscoveredSpecs();
      } catch (err) {
        toast(`Save failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    })();
  };
  editorEl.addEventListener('as-motion-save', onSave);

  // Async bootstrap: wait for custom element editor handle, load optional fpsContext, discover specs, load defaults!
  void (async () => {
    // Wait up to 3s for <as-motion-editor> connectedCallback to initialize `.editor`
    for (let i = 0; i < 60 && !editorEl.editor && !disposed; i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    if (disposed || !editorEl.editor) return;
    editorHandle = editorEl.editor;

    // Optional fps-context/1 JSON file merge
    if (config.fpsContext) {
      try {
        const res = await fetch(resolveProjectUrl(ctx, config.fpsContext));
        if (res.ok) {
          const fpsCtx = (await res.json()) as {
            characterGlb?: string;
            weaponGlb?: string;
            weaponRig?: string;
            socket?: Record<string, unknown>;
            camera?: Partial<FpsCameraConfig>;
          };
          if (fpsCtx.camera) {
            config = { ...config, camera: { ...fpsCtx.camera, ...(config.camera ?? {}) } };
          }
          if ((!config.characters || config.characters.length === 0) && fpsCtx.characterGlb) {
            config = {
              ...config,
              characters: [{ id: 'default', label: 'Default Character', glb: fpsCtx.characterGlb, socket: fpsCtx.socket, default: true }],
            };
          }
          if ((!config.weapons || config.weapons.length === 0) && fpsCtx.weaponGlb) {
            config = {
              ...config,
              weapons: [{ id: 'default', label: 'Default Weapon', glb: fpsCtx.weaponGlb, weaponRig: fpsCtx.weaponRig, socket: fpsCtx.socket, default: true }],
            };
          }
        }
      } catch {
        // ignore optional context fetch failure
      }
    }
    if (disposed) return;

    characters = [...(config.characters ?? [])];
    weapons = [...(config.weapons ?? [])];
    renderCharacterOptions();
    renderWeaponOptions();

    await refreshDiscoveredSpecs();
    if (disposed) return;

    // Pick initial weapon before loading character so loadCharacter mounts it automatically
    const defaultWeapon = weapons.find((w) => w.default) ?? weapons[0];
    if (defaultWeapon) {
      activeWeaponId = defaultWeapon.id;
      weaponSelect.value = activeWeaponId;
    }

    // Load default character (or Parahuman author rig if none configured)
    const defaultChar = characters.find((c) => c.default) ?? characters[0];
    const startCharId = defaultChar ? defaultChar.id : PARAHUMAN_AUTHOR_CHAR_ID;
    await loadCharacterById(startCharId, true);
    if (disposed) return;

    // Select default animation clip/spec if configured (or first matching embeddedPrefix clip)
    const desiredAnim = (config.animations?.default ?? '').trim().toLowerCase();
    let initialAnim = desiredAnim
      ? allAnimEntries.find((e) => e.item.id.toLowerCase() === desiredAnim || e.key.toLowerCase() === desiredAnim)
      : undefined;
    if (!initialAnim && allAnimEntries.length > 0) {
      initialAnim = allAnimEntries[0];
    }
    if (initialAnim) {
      await selectAnimationByKey(initialAnim.key);
    }

    // Switch to requested default tab (default `'fps'`)
    const startTab = config.defaultTab ?? 'fps';
    if (startTab !== 'animate' || activeAnimKey.startsWith('embedded:')) {
      editorHandle.setTab(startTab);
    }
    syncLensButtons();
  })();

  return () => {
    disposed = true;
    window.removeEventListener('keydown', onKeyDown);
    editorEl.removeEventListener('as-motion-save', onSave);
    editorEl.removeEventListener('as-motion-change', onEditorChange);
    container.innerHTML = '';
  };
}
