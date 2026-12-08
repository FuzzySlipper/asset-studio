import type { AttachmentHandPose, SocketTransform, StandardSocket } from '@asset-studio/core';
import { dispatchStudioEvent } from '@asset-studio/viewer-core';
import { mountMeshViewer, type AttachmentVisualSpec, type MeshViewerHandle } from '@asset-studio/viewer-mesh';

export interface AttachmentSpec {
  type?: 'attachment';
  id: string;
  name?: string;
  socket: StandardSocket | string;
  mesh?: string;
  sprite?: string;
  vdtm?: string;
  offset: [number, number, number];
  rotation: [number, number, number];
  scale: number;
  hand_pose: AttachmentHandPose;
  fx?: string;
  fx_offset?: [number, number, number];
}

export const STANDARD_SOCKETS: readonly StandardSocket[] = [
  'hand_r',
  'hand_l',
  'weapon_r',
  'weapon_l',
  'back',
  'head',
  'waist',
  'offhand',
];

export const DEFAULT_ATTACHMENT_SPEC: AttachmentSpec = {
  type: 'attachment',
  id: 'steel_broadsword',
  name: 'Steel Broadsword',
  socket: 'hand_r',
  offset: [0, 0, 0],
  rotation: [0, 0, 0],
  scale: 1,
  hand_pose: 'fist',
  fx_offset: [0, 0.22, 0],
};

export interface AttachmentEditorOptions {
  value?: AttachmentSpec;
  characterMeshUrl?: string;
  onChange?: (spec: AttachmentSpec) => void;
  onSave?: (spec: AttachmentSpec) => void | Promise<void>;
}

export interface AttachmentEditorHandle {
  getValue(): AttachmentSpec;
  setValue(spec: AttachmentSpec): void;
  loadCharacterMesh(url: string): Promise<void>;
  setAttachmentVisual(visual: AttachmentVisualSpec | null): Promise<void>;
  dispose(): void;
}

/**
 * Controlled universal Socket & Attachment Nudge Editor (`asset-studio/attachment/1`).
 * Composes `@asset-studio/viewer-mesh`'s 3D TransformControls gizmo with live numeric sync.
 */
export function mountAttachmentEditor(
  container: HTMLElement,
  options: AttachmentEditorOptions = {},
): AttachmentEditorHandle {
  let spec: AttachmentSpec = structuredClone(options.value ?? DEFAULT_ATTACHMENT_SPEC);

  container.innerHTML = `
    <div class="as-ed-shell">
      <div class="as-ed-toolbar">
        <strong class="as-ed-title">Socket Attachment Editor</strong>
        <button type="button" class="as-ed-btn active" data-gmode="translate">Move</button>
        <button type="button" class="as-ed-btn" data-gmode="rotate">Rotate</button>
        <button type="button" class="as-ed-btn" data-gmode="scale">Scale</button>
        <span class="as-ed-spacer"></span>
        <button type="button" class="as-ed-btn active" data-act="save">Save Attachment</button>
      </div>
      <div class="as-ed-body">
        <div class="as-ed-viewport" data-role="stage"></div>
        <aside class="as-ed-sidebar">
          <div class="as-ed-controls" data-role="controls"></div>
        </aside>
      </div>
    </div>
  `;

  const stageEl = container.querySelector<HTMLDivElement>('[data-role="stage"]')!;
  const controlsEl = container.querySelector<HTMLDivElement>('[data-role="controls"]')!;

  const notifyChange = () => {
    const copy = structuredClone(spec);
    options.onChange?.(copy);
    dispatchStudioEvent(container, 'as:change', copy);
  };

  const toSocketTransform = (): SocketTransform => ({
    socket: spec.socket,
    offset: [...spec.offset],
    rotation: [...spec.rotation],
    scale: spec.scale,
    handPose: spec.hand_pose,
    fxOffset: spec.fx_offset ? [...spec.fx_offset] : undefined,
  });

  const viewer: MeshViewerHandle = mountMeshViewer(stageEl, {
    src: options.characterMeshUrl,
    socketGizmo: {
      enabled: true,
      mode: 'translate',
      transform: toSocketTransform(),
      onChange: (t) => {
        spec.offset = [...t.offset];
        spec.rotation = [...t.rotation];
        spec.scale = t.scale;
        renderControls();
        notifyChange();
      },
    },
  });

  const renderControls = () => {
    controlsEl.innerHTML = `
      <label class="as-ed-row"><span class="as-ed-label">Attachment ID</span><input class="as-ed-select" data-f="id" value="${spec.id}" /></label>
      <label class="as-ed-row"><span class="as-ed-label">Socket</span>
        <select class="as-ed-select" data-f="socket">
          ${STANDARD_SOCKETS.map((s) => `<option value="${s}" ${spec.socket === s ? 'selected' : ''}>${s}</option>`).join('')}
        </select>
      </label>
      <label class="as-ed-row"><span class="as-ed-label">Hand Pose</span>
        <select class="as-ed-select" data-f="hand_pose">
          ${(['auto', 'fist', 'open', 'hidden'] as const).map((h) => `<option value="${h}" ${spec.hand_pose === h ? 'selected' : ''}>${h}</option>`).join('')}
        </select>
      </label>
      <div class="as-ed-row"><span class="as-ed-label">Offset (X, Y, Z m)</span>
        <div class="as-ed-range-wrap">
          <input class="as-ed-num" data-vec="offset:0" type="number" step="0.01" value="${spec.offset[0]}" />
          <input class="as-ed-num" data-vec="offset:1" type="number" step="0.01" value="${spec.offset[1]}" />
          <input class="as-ed-num" data-vec="offset:2" type="number" step="0.01" value="${spec.offset[2]}" />
        </div>
      </div>
      <div class="as-ed-row"><span class="as-ed-label">Rotation (Pitch, Yaw, Roll °)</span>
        <div class="as-ed-range-wrap">
          <input class="as-ed-num" data-vec="rotation:0" type="number" step="1" value="${spec.rotation[0]}" />
          <input class="as-ed-num" data-vec="rotation:1" type="number" step="1" value="${spec.rotation[1]}" />
          <input class="as-ed-num" data-vec="rotation:2" type="number" step="1" value="${spec.rotation[2]}" />
        </div>
      </div>
      <label class="as-ed-row"><span class="as-ed-label">Scale</span><input class="as-ed-select" data-f="scale" type="number" step="0.05" min="0.05" value="${spec.scale}" /></label>
      <label class="as-ed-row"><span class="as-ed-label">Enchantment FX ID</span><input class="as-ed-select" data-f="fx" value="${spec.fx ?? ''}" placeholder="blade_flame" /></label>
    `;

    controlsEl.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-f]').forEach((el) => {
      el.addEventListener('change', () => {
        const f = el.dataset.f!;
        if (f === 'id') spec.id = el.value;
        else if (f === 'socket') spec.socket = el.value;
        else if (f === 'hand_pose') spec.hand_pose = el.value as AttachmentHandPose;
        else if (f === 'scale') spec.scale = Math.max(0.05, Number(el.value) || 1);
        else if (f === 'fx') spec.fx = el.value || undefined;
        viewer.setSocketTransform(toSocketTransform());
        notifyChange();
      });
    });

    controlsEl.querySelectorAll<HTMLInputElement>('[data-vec]').forEach((el) => {
      el.addEventListener('input', () => {
        const [field, idxStr] = el.dataset.vec!.split(':');
        const idx = Number(idxStr);
        const val = Number(el.value) || 0;
        if (field === 'offset') spec.offset[idx] = val;
        if (field === 'rotation') spec.rotation[idx] = val;
        viewer.setSocketTransform(toSocketTransform());
        notifyChange();
      });
    });
  };

  container.querySelectorAll<HTMLButtonElement>('button[data-gmode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      container.querySelectorAll('button[data-gmode]').forEach((b) => b.classList.toggle('active', b === btn));
      viewer.setSocketGizmoMode(btn.dataset.gmode as 'translate' | 'rotate' | 'scale');
    });
  });

  container.querySelector('[data-act="save"]')?.addEventListener('click', () => {
    const copy = structuredClone(spec);
    void options.onSave?.(copy);
    dispatchStudioEvent(container, 'as:save', copy);
  });

  renderControls();

  return {
    getValue: () => structuredClone(spec),
    setValue(next) {
      spec = structuredClone(next);
      viewer.setSocketTransform(toSocketTransform());
      renderControls();
    },
    loadCharacterMesh: (url) => viewer.load(url),
    setAttachmentVisual: (visual) => viewer.setAttachmentVisual(visual),
    dispose() {
      viewer.dispose();
    },
  };
}

export class AsAttachmentEditorElement extends HTMLElement {
  private handle: AttachmentEditorHandle | null = null;
  get editor(): AttachmentEditorHandle | null { return this.handle; }
  connectedCallback(): void {
    if (this.handle) return;
    this.classList.add('as-ed-host');
    this.handle = mountAttachmentEditor(this, {
      characterMeshUrl: this.getAttribute('character-src') || undefined,
    });
  }
  disconnectedCallback(): void {
    this.handle?.dispose();
    this.handle = null;
  }
}

export function defineAttachmentEditorElement(tagName = 'as-attachment-editor'): void {
  if (typeof customElements !== 'undefined' && !customElements.get(tagName)) {
    customElements.define(tagName, AsAttachmentEditorElement);
  }
}
