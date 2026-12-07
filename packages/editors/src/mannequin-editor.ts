import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { TransformControls } from 'three/examples/jsm/controls/TransformControls.js';
import { dispatchStudioEvent, type CameraState, type ViewportHandle } from '@asset-studio/viewer-core';

export interface MannequinSpec {
  schema?: string;
  height_m: number;
  pitch_deg: number;
  fill_frac: number;
  joints: Record<string, [number, number, number]>;
}

export const DEFAULT_MANNEQUIN_SPEC: MannequinSpec = {
  schema: 'mannequin/1',
  height_m: 1.72,
  pitch_deg: 0,
  fill_frac: 0.78,
  joints: {
    pelvis: [0, 0.92, 0],
    spine: [0, 1.12, 0],
    chest: [0, 1.32, 0],
    neck: [0, 1.46, 0],
    head: [0, 1.61, 0],
    shoulder_l: [0.19, 1.40, 0],
    elbow_l: [0.34, 1.15, -0.02],
    wrist_l: [0.42, 0.90, 0.03],
    shoulder_r: [-0.19, 1.40, 0],
    elbow_r: [-0.34, 1.15, -0.02],
    wrist_r: [-0.42, 0.90, 0.03],
    hip_l: [0.10, 0.88, 0],
    knee_l: [0.11, 0.48, 0.02],
    ankle_l: [0.11, 0.08, 0],
    hip_r: [-0.10, 0.88, 0],
    knee_r: [-0.11, 0.48, 0.02],
    ankle_r: [-0.11, 0.08, 0],
  },
};

const LIMB_LINKS: Array<[string, string, number]> = [
  ['pelvis', 'spine', 0.11],
  ['spine', 'chest', 0.13],
  ['chest', 'neck', 0.06],
  ['neck', 'head', 0.09],
  ['chest', 'shoulder_l', 0.055],
  ['shoulder_l', 'elbow_l', 0.048],
  ['elbow_l', 'wrist_l', 0.038],
  ['chest', 'shoulder_r', 0.055],
  ['shoulder_r', 'elbow_r', 0.048],
  ['elbow_r', 'wrist_r', 0.038],
  ['pelvis', 'hip_l', 0.07],
  ['hip_l', 'knee_l', 0.065],
  ['knee_l', 'ankle_l', 0.048],
  ['pelvis', 'hip_r', 0.07],
  ['hip_r', 'knee_r', 0.065],
  ['knee_r', 'ankle_r', 0.048],
];

export interface MannequinEditorOptions {
  value?: Partial<MannequinSpec>;
  mirror?: boolean;
  onChange?: (spec: MannequinSpec) => void;
  onSave?: (spec: MannequinSpec) => void | Promise<void>;
}

export interface MannequinEditorHandle extends ViewportHandle {
  getValue(): MannequinSpec;
  setValue(spec: Partial<MannequinSpec>): void;
  setMirror(enabled: boolean): void;
  setDepthPreview(enabled: boolean): void;
}

function mirrorPair(name: string): string | null {
  if (name.endsWith('_l')) return `${name.slice(0, -2)}_r`;
  if (name.endsWith('_r')) return `${name.slice(0, -2)}_l`;
  return null;
}

/**
 * Controlled, zero-server 3D Mannequin & Orbit Framing Editor.
 * Interactive joint gizmo dragging with L/R mirror symmetry, orbit ring guide,
 * and H3 linear-depth preview toggle.
 */
export function mountMannequinEditor(
  container: HTMLElement,
  options: MannequinEditorOptions = {},
): MannequinEditorHandle {
  const spec: MannequinSpec = {
    schema: 'mannequin/1',
    height_m: options.value?.height_m ?? DEFAULT_MANNEQUIN_SPEC.height_m,
    pitch_deg: options.value?.pitch_deg ?? DEFAULT_MANNEQUIN_SPEC.pitch_deg,
    fill_frac: options.value?.fill_frac ?? DEFAULT_MANNEQUIN_SPEC.fill_frac,
    joints: structuredClone(options.value?.joints ?? DEFAULT_MANNEQUIN_SPEC.joints),
  };

  let mirror = options.mirror !== false;
  let depthPreview = false;

  container.innerHTML = `
    <div class="as-ed-shell">
      <div class="as-ed-toolbar">
        <strong class="as-ed-title">3D Mannequin</strong>
        <button type="button" class="as-ed-btn ${mirror ? 'active' : ''}" data-act="mirror">Mirror L↔R</button>
        <button type="button" class="as-ed-btn" data-act="depth">H3 Depth</button>
        <label class="as-ed-inline">Pitch <input class="as-ed-num" data-role="pitch" type="number" step="1" min="-45" max="45" value="${spec.pitch_deg}" />°</label>
        <label class="as-ed-inline">Fill <input class="as-ed-num" data-role="fill" type="number" step="0.02" min="0.4" max="0.95" value="${spec.fill_frac}" /></label>
        <button type="button" class="as-ed-btn" data-act="reset">Reset</button>
        <span class="as-ed-spacer"></span>
        <span class="as-ed-meta" data-role="sel">Click a joint to drag</span>
        <button type="button" class="as-ed-btn active" data-act="save">Save</button>
      </div>
      <div class="as-ed-viewport" data-role="stage"></div>
    </div>
  `;

  const stageEl = container.querySelector<HTMLDivElement>('[data-role="stage"]')!;
  const selEl = container.querySelector<HTMLSpanElement>('[data-role="sel"]')!;
  const pitchEl = container.querySelector<HTMLInputElement>('[data-role="pitch"]')!;
  const fillEl = container.querySelector<HTMLInputElement>('[data-role="fill"]')!;

  const w0 = Math.max(1, stageEl.clientWidth || 640);
  const h0 = Math.max(1, stageEl.clientHeight || 460);
  const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(w0, h0, false);
  renderer.domElement.style.width = '100%';
  renderer.domElement.style.height = '100%';
  renderer.domElement.style.display = 'block';
  stageEl.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color('#111620');
  scene.add(new THREE.HemisphereLight(0xf1f5f9, 0x334155, 1.4));
  const dir = new THREE.DirectionalLight(0xffffff, 1.5);
  dir.position.set(2, 4, 3);
  scene.add(dir);
  scene.add(new THREE.GridHelper(3, 12, 0x475569, 0x1e293b));

  // Orbit reference ring at floor
  const ringGeo = new THREE.RingGeometry(0.98, 1.0, 48);
  ringGeo.rotateX(-Math.PI / 2);
  const ringMesh = new THREE.Mesh(
    ringGeo,
    new THREE.MeshBasicMaterial({ color: 0x38bdf8, side: THREE.DoubleSide, transparent: true, opacity: 0.35 }),
  );
  ringMesh.position.y = 0.002;
  scene.add(ringMesh);

  const camera = new THREE.PerspectiveCamera(34, w0 / h0, 0.05, 50);
  camera.position.set(0.3, 1.05, 3.1);
  const orbit = new OrbitControls(camera, renderer.domElement);
  orbit.target.set(0, 0.9, 0);
  orbit.enableDamping = true;
  orbit.update();

  const gizmo = new TransformControls(camera, renderer.domElement);
  gizmo.setMode('translate');
  gizmo.addEventListener('dragging-changed', (ev) => {
    orbit.enabled = !ev.value;
  });
  scene.add(gizmo.getHelper());

  const shadedLimbMat = new THREE.MeshStandardMaterial({ color: 0x94a3b8, roughness: 0.6 });
  const depthLimbMat = new THREE.MeshDepthMaterial();
  const jointMat = new THREE.MeshStandardMaterial({ color: 0xf59e0b, roughness: 0.35 });
  const jointGeo = new THREE.SphereGeometry(0.036, 14, 12);

  const jointNodes = new Map<string, THREE.Mesh>();
  const limbMeshes: Array<{ a: string; b: string; radius: number; mesh: THREE.Mesh }> = [];
  const upVec = new THREE.Vector3(0, 1, 0);

  for (const [name, pos] of Object.entries(spec.joints)) {
    const m = new THREE.Mesh(jointGeo, jointMat.clone());
    m.name = name;
    m.position.set(pos[0], pos[1], pos[2]);
    scene.add(m);
    jointNodes.set(name, m);
  }

  for (const [a, b, radius] of LIMB_LINKS) {
    const cyl = new THREE.Mesh(new THREE.CylinderGeometry(radius * 0.88, radius, 1, 12), shadedLimbMat);
    scene.add(cyl);
    limbMeshes.push({ a, b, radius, mesh: cyl });
  }

  const updateLimbs = () => {
    const va = new THREE.Vector3();
    const vb = new THREE.Vector3();
    const diff = new THREE.Vector3();
    const mid = new THREE.Vector3();
    for (const l of limbMeshes) {
      const na = jointNodes.get(l.a);
      const nb = jointNodes.get(l.b);
      if (!na || !nb) continue;
      va.copy(na.position);
      vb.copy(nb.position);
      diff.subVectors(vb, va);
      const len = Math.max(0.005, diff.length());
      mid.addVectors(va, vb).multiplyScalar(0.5);
      l.mesh.position.copy(mid);
      l.mesh.scale.set(1, len, 1);
      l.mesh.quaternion.setFromUnitVectors(upVec, diff.normalize());
    }
  };
  updateLimbs();

  const notifyChange = () => {
    for (const [name, node] of jointNodes.entries()) {
      spec.joints[name] = [
        Number(node.position.x.toFixed(4)),
        Number(node.position.y.toFixed(4)),
        Number(node.position.z.toFixed(4)),
      ];
    }
    const copy = structuredClone(spec);
    options.onChange?.(copy);
    dispatchStudioEvent(container, 'as:change', copy);
  };

  let selectedJoint: string | null = null;
  gizmo.addEventListener('objectChange', () => {
    if (!selectedJoint) return;
    const node = jointNodes.get(selectedJoint);
    if (!node) return;
    if (mirror) {
      const opp = mirrorPair(selectedJoint);
      const oppNode = opp ? jointNodes.get(opp) : null;
      if (oppNode) {
        oppNode.position.set(-node.position.x, node.position.y, node.position.z);
      }
    }
    updateLimbs();
    notifyChange();
  });

  const raycaster = new THREE.Raycaster();
  const pointer = new THREE.Vector2();
  const onPointerDown = (ev: PointerEvent) => {
    if (ev.button !== 0 || gizmo.dragging) return;
    const rect = renderer.domElement.getBoundingClientRect();
    pointer.x = ((ev.clientX - rect.left) / rect.width) * 2 - 1;
    pointer.y = -((ev.clientY - rect.top) / rect.height) * 2 + 1;
    raycaster.setFromCamera(pointer, camera);
    const hits = raycaster.intersectObjects([...jointNodes.values()], false);
    if (hits.length) {
      const hit = hits[0].object as THREE.Mesh;
      selectedJoint = hit.name;
      gizmo.attach(hit);
      selEl.textContent = `Joint: ${selectedJoint}`;
    }
  };
  renderer.domElement.addEventListener('pointerdown', onPointerDown);

  const setDepthPreview = (enabled: boolean) => {
    depthPreview = enabled;
    for (const l of limbMeshes) {
      l.mesh.material = enabled ? depthLimbMat : shadedLimbMat;
    }
    scene.background = new THREE.Color(enabled ? '#000000' : '#111620');
  };

  container.querySelector('[data-act="mirror"]')?.addEventListener('click', (e) => {
    mirror = !mirror;
    (e.currentTarget as HTMLElement).classList.toggle('active', mirror);
  });
  container.querySelector('[data-act="depth"]')?.addEventListener('click', (e) => {
    setDepthPreview(!depthPreview);
    (e.currentTarget as HTMLElement).classList.toggle('active', depthPreview);
  });
  container.querySelector('[data-act="reset"]')?.addEventListener('click', () => {
    for (const [k, pos] of Object.entries(DEFAULT_MANNEQUIN_SPEC.joints)) {
      jointNodes.get(k)?.position.set(pos[0], pos[1], pos[2]);
    }
    updateLimbs();
    notifyChange();
  });
  container.querySelector('[data-act="save"]')?.addEventListener('click', () => {
    const copy = structuredClone(spec);
    void options.onSave?.(copy);
    dispatchStudioEvent(container, 'as:save', copy);
  });
  pitchEl.addEventListener('change', () => {
    spec.pitch_deg = Number(pitchEl.value) || 0;
    notifyChange();
  });
  fillEl.addEventListener('change', () => {
    spec.fill_frac = Math.max(0.4, Math.min(0.95, Number(fillEl.value) || 0.78));
    notifyChange();
  });

  const camListeners = new Set<(c: CameraState) => void>();
  const getCameraState = (): CameraState => {
    const off = camera.position.clone().sub(orbit.target);
    const dist = Math.max(0.05, off.length());
    return {
      azimuthDeg: THREE.MathUtils.radToDeg(Math.atan2(off.x, off.z)),
      pitchDeg: THREE.MathUtils.radToDeg(Math.asin(Math.max(-1, Math.min(1, off.y / dist)))),
      distance: dist,
      target: [orbit.target.x, orbit.target.y, orbit.target.z],
      projection: 'perspective',
      fovDeg: camera.fov,
    };
  };
  orbit.addEventListener('change', () => {
    const st = getCameraState();
    for (const cb of camListeners) cb(st);
  });

  let disposed = false;
  let rafId = 0;
  const ro = new ResizeObserver(() => {
    const w = stageEl.clientWidth;
    const h = stageEl.clientHeight;
    if (!w || !h || disposed) return;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  });
  ro.observe(stageEl);

  const loop = () => {
    if (disposed) return;
    rafId = requestAnimationFrame(loop);
    orbit.update();
    renderer.render(scene, camera);
  };
  loop();

  return {
    getValue: () => structuredClone(spec),
    setValue(next) {
      if (typeof next.height_m === 'number') spec.height_m = next.height_m;
      if (typeof next.pitch_deg === 'number') {
        spec.pitch_deg = next.pitch_deg;
        pitchEl.value = String(next.pitch_deg);
      }
      if (typeof next.fill_frac === 'number') {
        spec.fill_frac = next.fill_frac;
        fillEl.value = String(next.fill_frac);
      }
      if (next.joints) {
        for (const [k, pos] of Object.entries(next.joints)) {
          spec.joints[k] = [...pos];
          jointNodes.get(k)?.position.set(pos[0], pos[1], pos[2]);
        }
        updateLimbs();
      }
    },
    setMirror(enabled) {
      mirror = enabled;
    },
    setDepthPreview,
    fit() {
      orbit.target.set(0, 0.9, 0);
      camera.position.set(0.3, 1.05, 3.1);
      orbit.update();
    },
    setCamera(next) {
      const merged = { ...getCameraState(), ...next };
      const az = THREE.MathUtils.degToRad(merged.azimuthDeg);
      const pitch = THREE.MathUtils.degToRad(Math.max(-85, Math.min(85, merged.pitchDeg)));
      const cp = Math.cos(pitch);
      orbit.target.set(merged.target[0], merged.target[1], merged.target[2]);
      camera.position.set(
        merged.target[0] + merged.distance * cp * Math.sin(az),
        merged.target[1] + merged.distance * Math.sin(pitch),
        merged.target[2] + merged.distance * cp * Math.cos(az),
      );
      orbit.update();
    },
    getCamera: getCameraState,
    onCameraChange(cb) {
      camListeners.add(cb);
      return () => camListeners.delete(cb);
    },
    async captureFrame(mime = 'image/png') {
      renderer.render(scene, camera);
      return new Promise((resolve) => renderer.domElement.toBlob((blob) => resolve(blob), mime));
    },
    dispose() {
      disposed = true;
      cancelAnimationFrame(rafId);
      ro.disconnect();
      renderer.domElement.removeEventListener('pointerdown', onPointerDown);
      camListeners.clear();
      gizmo.dispose();
      orbit.dispose();
      renderer.dispose();
    },
  };
}

export class AsMannequinEditorElement extends HTMLElement {
  private handle: MannequinEditorHandle | null = null;

  get editor(): MannequinEditorHandle | null {
    return this.handle;
  }

  connectedCallback(): void {
    if (this.handle) return;
    this.classList.add('as-ed-host');
    this.handle = mountMannequinEditor(this, {
      mirror: this.getAttribute('mirror') !== 'false',
    });
  }

  disconnectedCallback(): void {
    this.handle?.dispose();
    this.handle = null;
  }
}

export function defineMannequinEditorElement(tagName = 'as-mannequin-editor'): void {
  if (typeof customElements !== 'undefined' && !customElements.get(tagName)) {
    customElements.define(tagName, AsMannequinEditorElement);
  }
}
