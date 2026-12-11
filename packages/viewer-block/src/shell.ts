import type { BlockLayerSpec } from './types.js';

export interface BlockSplitShellSlots {
  root: HTMLDivElement;
  toolbar: HTMLDivElement;
  stage3D: HTMLDivElement;
  planPane: HTMLDivElement;
  inspectorPane: HTMLDivElement;
  dispose: () => void;
}

/**
 * Mounts a reusable Plan + 3D + Inspector split layout for block/settlement viewers
 * (usable by both Wandering's 2D SVG TilePlan + 3D + Inspector and Dagger's 3D + Editor panes).
 */
export function mountBlockSplitShell(
  container: HTMLElement,
  opts?: { showPlan?: boolean },
): BlockSplitShellSlots {
  const showPlan = opts?.showPlan !== false;
  const root = document.createElement('div');
  root.className = 'as-block-shell';
  root.style.cssText = 'display:flex;flex-direction:column;width:100%;height:100%;min-height:0;overflow:hidden;';

  const toolbar = document.createElement('div');
  toolbar.className = 'as-block-toolbar';
  toolbar.style.cssText =
    'display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:6px 10px;border-bottom:1px solid rgba(255,255,255,0.1);flex-shrink:0;';

  const body = document.createElement('div');
  body.style.cssText = `flex:1;min-height:0;display:grid;grid-template-columns:${
    showPlan ? 'minmax(240px, 320px) 1fr minmax(260px, 340px)' : '1fr minmax(280px, 360px)'
  };`;

  const planPane = document.createElement('div');
  planPane.className = 'as-block-plan';
  planPane.style.cssText = 'min-height:0;overflow:auto;border-right:1px solid rgba(255,255,255,0.1);padding:8px;';

  const stage3D = document.createElement('div');
  stage3D.className = 'as-block-stage';
  stage3D.style.cssText = 'position:relative;min-height:240px;min-width:0;overflow:hidden;';

  const inspectorPane = document.createElement('div');
  inspectorPane.className = 'as-block-inspector';
  inspectorPane.style.cssText = 'min-height:0;overflow:auto;border-left:1px solid rgba(255,255,255,0.1);padding:10px;';

  if (showPlan) body.appendChild(planPane);
  body.appendChild(stage3D);
  body.appendChild(inspectorPane);
  root.appendChild(toolbar);
  root.appendChild(body);

  container.innerHTML = '';
  container.appendChild(root);

  return {
    root,
    toolbar,
    stage3D,
    planPane,
    inspectorPane,
    dispose: () => {
      container.innerHTML = '';
    },
  };
}

/**
 * Renders a compact colour-swatch layer visibility toggle bar bound to a layer list.
 */
export function mountLayerSwatchBar(
  container: HTMLElement,
  layers: BlockLayerSpec[],
  onChange: (id: string, visible: boolean) => void,
): () => void {
  const state = new Map<string, boolean>();
  for (const l of layers) state.set(l.id, l.visible !== false);

  const render = () => {
    container.innerHTML = '';
    const bar = document.createElement('div');
    bar.style.cssText = 'display:inline-flex;align-items:center;gap:5px;flex-wrap:wrap;';
    for (const l of layers) {
      const vis = state.get(l.id) !== false;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.setAttribute('aria-pressed', vis ? 'true' : 'false');
      btn.style.cssText = `display:inline-flex;align-items:center;gap:5px;padding:3px 8px;border-radius:999px;font-size:11px;cursor:pointer;border:1px solid ${
        vis ? 'rgba(255,255,255,0.28)' : 'rgba(255,255,255,0.1)'
      };background:${vis ? 'rgba(255,255,255,0.08)' : 'transparent'};color:inherit;opacity:${vis ? '1' : '0.48'};`;
      const swatch = document.createElement('span');
      swatch.style.cssText = `width:8px;height:8px;border-radius:50%;background:${l.color};display:inline-block;`;
      const lbl = document.createElement('span');
      lbl.textContent = l.label;
      btn.appendChild(swatch);
      btn.appendChild(lbl);
      btn.addEventListener('click', () => {
        const next = !(state.get(l.id) !== false);
        state.set(l.id, next);
        onChange(l.id, next);
        render();
      });
      bar.appendChild(btn);
    }
    container.appendChild(bar);
  };

  render();
  return () => {
    container.innerHTML = '';
  };
}
