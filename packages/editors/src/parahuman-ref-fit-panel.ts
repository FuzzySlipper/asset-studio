/**
 * Zero-server browser UI panel for Reference / Concept-Art Auto-Align (`Ref Fit` tab in Parahuman Editor).
 * Decodes uploaded PNG/JPG/WebP images directly via browser Canvas 2D -> `fitReferenceImages()`
 * -> live colored mm-gap diagnostic preview canvas & one-click Apply / Undo.
 */
import {
  fitReferenceImages,
  renderFitDiagnostic,
  type BodyBasisId,
  type HumanParams,
  type ParamId,
  type RefFitResult,
  type RefViewInput,
  type RefViewKind,
} from '@asset-studio/parahuman';
import type { GnmFit, GnmFitRunner } from './parahuman-gnm';
import { encodePng, type RasterImage } from '@asset-studio/parahuman/skin';

export interface RefFitPanelState {
  status?: string;
  slack: string;
  facing: string;
  views: Partial<Record<RefViewKind | 'face', { name: string; image: RasterImage }>>;
  clothed: boolean;
  lockGender: boolean;
  lockHeight: boolean;
  fitHead: boolean;
  quality: 1 | 2 | 3;
  busy: boolean;
  lastResult: RefFitResult | null;
  lastDiag: RasterImage | null;
  prevParams: Partial<HumanParams> | null;
  error: string | null;
}

export function createRefFitPanelState(): RefFitPanelState {
  return {
    slack: 'tunic',
    facing: 'left',
    views: {},
    clothed: true,
    lockGender: true,
    lockHeight: true,
    fitHead: true,
    quality: 2,
    busy: false,
    lastResult: null,
    lastDiag: null,
    prevParams: null,
    error: null,
  };
}

async function decodeBlobToRaster(blob: Blob, maxEdge = 1024): Promise<RasterImage> {
  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.crossOrigin = 'anonymous';
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Failed to decode reference image'));
      el.src = url;
    });
    const scale = Math.min(1, maxEdge / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
    const w = Math.max(1, Math.round((img.naturalWidth || 1) * scale));
    const h = Math.max(1, Math.round((img.naturalHeight || 1) * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D context unavailable');
    ctx.drawImage(img, 0, 0, w, h);
    const imgData = ctx.getImageData(0, 0, w, h);
    return {
      width: w,
      height: h,
      channels: 4,
      data: new Uint8Array(imgData.data.buffer, imgData.data.byteOffset, imgData.data.byteLength),
    };
  } finally {
    URL.revokeObjectURL(url);
  }
}

export interface RenderRefFitPanelHooks {
  fitGnm?: GnmFitRunner;
  currentFit?: GnmFit;
  isCurrent: () => boolean;
  onGnmFit: (fit: GnmFit) => void;
  getBasis: () => BodyBasisId;
  getCurrentParams: () => HumanParams;
  referenceUrl?: string;
  onApplyPatch: (patch: Partial<HumanParams>) => void;
  onRerender: () => void;
}

export function renderRefFitPanel(
  container: HTMLElement,
  state: RefFitPanelState,
  hooks: RenderRefFitPanelHooks,
): void {
  const status = (message: string) => { state.status = message; };
  const wrap = document.createElement('div');
  wrap.style.cssText = 'display:flex;flex-direction:column;gap:10px;padding:6px 2px;font-size:12px;';

  const intro = document.createElement('div');
  intro.style.cssText = 'color:#9aa7bd;line-height:1.4;';
  intro.textContent =
    'Upload Front (+ optional Side / Back) concept art or turnaround renders to auto-fit frame, body & head sliders directly in-browser.';
  wrap.appendChild(intro);

  // Optional button to pull the editor's active referenceUrl if present
  if (hooks.referenceUrl && !state.views.front) {
    const pullBtn = document.createElement('button');
    pullBtn.type = 'button';
    pullBtn.className = 'as-ed-btn';
    pullBtn.textContent = 'Load Active Concept Reference as Front';
    pullBtn.addEventListener('click', async () => {
      try {
        state.error = null;
        const res = await fetch(hooks.referenceUrl!);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const blob = await res.blob();
        const raster = await decodeBlobToRaster(blob);
        state.views.front = { name: 'concept-ref', image: raster };
        hooks.onRerender();
      } catch (err) {
        state.error = err instanceof Error ? err.message : String(err);
        hooks.onRerender();
      }
    });
    wrap.appendChild(pullBtn);
  }

  // View pickers: Front, Side, Back
  const slots: Array<{ kind: RefViewKind | 'face'; label: string }> = [
    { kind: 'front', label: 'Front View' },
    { kind: 'side', label: 'Side Profile (opt)' },
    { kind: 'back', label: 'Back View (opt)' },
  ];
  if (hooks.fitGnm) slots.push({ kind: 'face', label: 'GNM portrait' });
  for (const slot of slots) {
    const row = document.createElement('div');
    row.style.cssText =
      'display:flex;align-items:center;gap:6px;background:rgba(255,255,255,0.03);padding:6px 8px;border-radius:6px;border:1px solid rgba(255,255,255,0.07);';
    const lbl = document.createElement('span');
    lbl.style.cssText = 'min-width:110px;color:#d6deeb;font-weight:500;';
    lbl.textContent = slot.label;
    row.appendChild(lbl);

    const existing = state.views[slot.kind];
    const info = document.createElement('span');
    info.style.cssText = 'flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#8fa3bf;font-size:11px;';
    info.textContent = existing ? `${existing.name} (${existing.image.width}×${existing.image.height})` : 'None';
    row.appendChild(info);

    const input = document.createElement('input');
    input.type = 'file';
    input.dataset.view = slot.kind;
    input.accept = 'image/png,image/jpeg,image/webp';
    input.style.display = 'none';
    input.addEventListener('change', async () => {
      const file = input.files?.[0];
      if (!file) return;
      try {
        state.error = null;
        const raster = await decodeBlobToRaster(file);
        state.views[slot.kind] = { name: file.name, image: raster };
        hooks.onRerender();
      } catch (err) {
        state.error = err instanceof Error ? err.message : String(err);
        hooks.onRerender();
      }
    });
    row.appendChild(input);

    const pickBtn = document.createElement('button');
    pickBtn.type = 'button';
    pickBtn.className = 'as-ed-btn';
    pickBtn.textContent = existing ? 'Replace' : 'Choose';
    pickBtn.addEventListener('click', () => input.click());
    row.appendChild(pickBtn);

    if (existing) {
      const clrBtn = document.createElement('button');
      clrBtn.type = 'button';
      clrBtn.className = 'as-ed-btn';
      clrBtn.textContent = '×';
      clrBtn.title = `Clear ${slot.label}`;
      clrBtn.addEventListener('click', () => {
        delete state.views[slot.kind];
        hooks.onRerender();
      });
      row.appendChild(clrBtn);
    }
    wrap.appendChild(row);
  }

  // Options
  const optBox = document.createElement('div');
  optBox.style.cssText = 'display:grid;grid-template-columns:1fr 1fr;gap:6px;padding:4px 2px;';
  const addCheck = (label: string, checked: boolean, onChange: (v: boolean) => void) => {
    const l = document.createElement('label');
    l.style.cssText = 'display:flex;align-items:center;gap:6px;color:#cdd7e6;cursor:pointer;';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = checked;
    cb.addEventListener('change', () => onChange(cb.checked));
    l.appendChild(cb);
    l.appendChild(document.createTextNode(label));
    optBox.appendChild(l);
  };
  addCheck('Clothed concept', state.clothed, (v) => { state.clothed = v; hooks.onRerender(); });
  addCheck('Fit head / face', state.fitHead, (v) => { state.fitHead = v; });
  addCheck('Pin gender', state.lockGender, (v) => { state.lockGender = v; });
  addCheck('Pin height', state.lockHeight, (v) => { state.lockHeight = v; });
  wrap.appendChild(optBox);

  // Actions
  const actRow = document.createElement('div');
  actRow.style.cssText = 'display:flex;gap:8px;align-items:center;';
  const hasAnyView = Boolean(state.views.front || state.views.side || state.views.back);

  const fitBtn = document.createElement('button');
  fitBtn.type = 'button';
  fitBtn.className = 'as-ed-btn active';
  fitBtn.style.flex = '1';
  fitBtn.disabled = !hasAnyView || state.busy;
  fitBtn.textContent = state.busy ? 'Fitting…' : 'Auto-Fit to Reference';
  fitBtn.addEventListener('click', () => {
    if (state.busy) return;
    const inputs: RefViewInput[] = [];
    for (const kind of ['front', 'side', 'back'] as const) {
      const v = state.views[kind];
      if (v) inputs.push({ kind, image: v.image });
    }
    if (inputs.length === 0) return;

    state.busy = true;
    state.error = null;
    status('Auto-fitting Parahuman sliders to reference…');
    hooks.onRerender();

    // Yield one frame so the busy state paints before synchronous optimization runs (~0.6-1.2s)
    window.setTimeout(() => {
      if (!hooks.isCurrent()) return;
      try {
        const curParams = hooks.getCurrentParams();
        state.prevParams = { ...curParams };
        const pinned: ParamId[] = [];
        if (state.lockGender) pinned.push('body.gender');
        if (state.lockHeight) pinned.push('frame.height');

        const res = fitReferenceImages(inputs, {
          basis: hooks.getBasis(),
          baseParams: curParams,
          pinned,
          clothed: state.clothed,
          fitHead: state.fitHead,
          quality: state.quality,
        });
        state.lastResult = res;
        state.lastDiag = renderFitDiagnostic(res, 384);
        hooks.onApplyPatch(res.deltaParams);
        status(
          `Ref Fit (${res.basis}): IoU ${(res.overallIou * 100).toFixed(1)}% · mean ${res.meanGapMm.toFixed(1)} mm · <4mm ${res.within4mmPct.toFixed(0)}% (${res.elapsedMs} ms)`,
        );
      } catch (err) {
        state.error = err instanceof Error ? err.message : String(err);
        status(`Ref Fit failed: ${state.error}`);
      } finally {
        state.busy = false;
        hooks.onRerender();
      }
    }, 20);
  });
  actRow.appendChild(fitBtn);

  if (state.prevParams) {
    const undoBtn = document.createElement('button');
    undoBtn.type = 'button';
    undoBtn.className = 'as-ed-btn';
    undoBtn.textContent = 'Undo Fit';
    undoBtn.addEventListener('click', () => {
      if (state.busy || !state.prevParams) return;
      hooks.onApplyPatch(state.prevParams);
      state.prevParams = null;
      status('Reverted Ref Fit changes');
      hooks.onRerender();
    });
    actRow.appendChild(undoBtn);
  }
  wrap.appendChild(actRow);

  if (hooks.fitGnm) {
    const run = hooks.fitGnm;
    const section = document.createElement('section');
    section.style.cssText = 'display:grid;gap:8px;border-top:1px solid #435266;padding-top:12px';
    const title = document.createElement('strong');
    title.textContent = 'GNM identity';
    section.appendChild(title);
    const note = document.createElement('div');
    note.textContent = 'Use a standing front view. Add a side view for depth or a portrait for face detail. The fit replaces shape sliders and keeps the outfit and paint.';
    section.appendChild(note);
    const choice = (label: string, entries: string[], value: string, set: (v: string) => void) => {
      const row = document.createElement('label');
      row.style.cssText = 'display:flex;align-items:center;justify-content:space-between';
      row.textContent = label;
      const input = document.createElement('select');
      input.className = 'as-ed-select';
      for (const name of entries) input.add(new Option(name, name));
      input.value = value;
      input.onchange = () => set(input.value);
      row.appendChild(input);
      section.appendChild(row);
    };
    if (state.clothed) choice('Clothing allowance', ['tight', 'tunic', 'skirt', 'cloak'], state.slack, v => { state.slack = v; });
    if (state.views.side) choice('Profile faces', ['left', 'right'], state.facing, v => { state.facing = v; });
    const button = document.createElement('button');
    button.className = 'as-ed-btn active';
    button.type = 'button';
    button.dataset.act = 'gnm-fit';
    button.textContent = state.busy ? 'Fitting…' : 'Fit GNM to concept';
    button.disabled = state.busy || !state.views.front;
    button.onclick = async () => {
      if (!state.views.front || state.busy) return;
      const params = hooks.getCurrentParams();
      const request = new FormData();
      const input = (key: string, image?: RasterImage) => {
        if (image) request.append(key, new Blob([new Uint8Array(encodePng(image))], { type: 'image/png' }), key + '.png');
      };
      input('front', state.views.front.image);
      input('side', state.views.side?.image);
      if (state.fitHead) input('face', state.views.face?.image);
      request.set('fit-head', String(state.fitHead));
      request.set('garment-slack', state.clothed ? state.slack : 'tight');
      request.set('side-facing', state.facing);
      if (state.lockHeight) request.set('target-height', String(params['frame.height']));
      if (state.lockGender && params['body.gender'] !== 0.5) request.set('gender', params['body.gender'] > 0.5 ? 'male' : 'female');
      state.busy = true;
      state.error = null;
      status('Fitting the GNM body and preparing the character pack…');
      hooks.onRerender();
      try {
        const fit = await run(request);
        if (!hooks.isCurrent()) return;
        state.prevParams = params;
        state.lastResult = null;
        state.lastDiag = null;
        hooks.onGnmFit(fit);
        status('Applied GNM identity. Use Undo Fit to revert or Save to keep it.');
      } catch (err) {
        if (!hooks.isCurrent()) return;
        state.error = err instanceof Error ? err.message : String(err);
        status('GNM fit failed. The current character is unchanged.');
      } finally {
        state.busy = false;
        if (hooks.isCurrent()) hooks.onRerender();
      }
    };
    section.appendChild(button);
    const fit = hooks.currentFit;
    if (fit) {
      const info = document.createElement('div');
      info.textContent = `${(fit.silhouetteIoU * 100).toFixed(1)}% silhouette overlap · ${fit.heightM.toFixed(2)} m · ${fit.headFit ? 'portrait fit' : 'body fit only'}`;
      section.appendChild(info);
      if (fit.diagnostic) {
        const img = document.createElement('img');
        img.alt = 'Green overlap, red reference only, blue fit only';
        img.style.cssText = 'max-width:100%;margin:auto';
        img.src = 'data:image/png;base64,' + fit.diagnostic;
        section.appendChild(img);
      }
    }
    wrap.appendChild(section);
  }

  if (state.status && !state.error) {
    const message = document.createElement('div');
    message.setAttribute('role', 'status');
    message.textContent = state.status;
    wrap.appendChild(message);
  }
  if (state.error) {
    const errEl = document.createElement('div');
    errEl.style.cssText = 'color:#ff7b7b;background:rgba(255,80,80,0.1);padding:6px 8px;border-radius:5px;';
    errEl.textContent = state.error;
    wrap.appendChild(errEl);
  }

  // Diagnostic overlay preview + summary
  if (state.lastResult && state.lastDiag) {
    const res = state.lastResult;
    const stat = document.createElement('div');
    stat.style.cssText =
      'background:rgba(255,255,255,0.04);padding:7px 9px;border-radius:6px;border:1px solid rgba(255,255,255,0.08);line-height:1.5;color:#dbe4f2;';
    const changedCount = Object.keys(res.deltaParams).length;
    stat.innerHTML =
      `<strong>IoU ${(res.overallIou * 100).toFixed(1)}%</strong> · mean gap <strong>${res.meanGapMm.toFixed(1)} mm</strong> · ` +
      `&lt;4 mm: <strong>${res.within4mmPct.toFixed(0)}%</strong><br>` +
      `<span style="color:#8fa3bf;font-size:11px;">${changedCount} sliders updated · arm pose ${res.fittedPose.armDropDeg}° · ${res.evaluations} evals in ${res.elapsedMs} ms</span>`;
    wrap.appendChild(stat);

    const canvas = document.createElement('canvas');
    canvas.width = state.lastDiag.width;
    canvas.height = state.lastDiag.height;
    canvas.style.cssText =
      'width:100%;height:auto;border-radius:6px;border:1px solid rgba(255,255,255,0.1);background:#181c24;';
    const ctx = canvas.getContext('2d');
    if (ctx) {
      const clamped = new Uint8ClampedArray(state.lastDiag.data);
      ctx.putImageData(new ImageData(clamped, state.lastDiag.width, state.lastDiag.height), 0, 0);
    }
    wrap.appendChild(canvas);
  }

  container.appendChild(wrap);
}
