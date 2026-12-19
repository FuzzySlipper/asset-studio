import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { dispatchStudioEvent, type CameraState, type ViewportHandle } from '@asset-studio/viewer-core';
import {
  applyParabotPelvisBias,
  assembleParabot,
  bindClipToParabot,
  buildBuiltinClipsForParabot,
  createDefaultRecipe,
  exportParabotGLB,
  getAuthoredParabotClipPack,
  getFamilySpec,
  listFamilies,
  listJointStyles,
  listPalettePresets,
  loadBundledStarterKits,
  loadKitFromUrl,
  mirrorParabotClipX,
  PartCatalog,
  randomizeRecipe,
  resolveParabotLocomotionState,
  type ParabotCollider,
  type ParabotDebrisPiece,
  type ParabotDetachResult,
  type ParabotFamilyId,
  type ParabotJointStyleId,
  type ParabotLocomotionState,
  type ParabotManifestPart,
  type ParabotModel,
  type ParabotPartDef,
  type ParabotRecipe,
} from '@asset-studio/parabot';

export interface ParabotEditorOptions {
  /** Initial family when no `value` recipe is provided (defaults to `'biped-bot'`). */
  family?: ParabotFamilyId;
  /** Optional initial `parabot-recipe/1` document. */
  value?: ParabotRecipe;
  /** Optional pre-populated `PartCatalog` (defaults to zero-server bundled starter kits). */
  catalog?: PartCatalog;
  /** Optional external kit URL to layer on top of bundled starter kits. */
  kitUrl?: string;
  onChange?: (recipe: ParabotRecipe) => void;
  onSave?: (recipe: ParabotRecipe) => void | Promise<void>;
  onDetach?: (result: ParabotDetachResult) => void;
}

export interface ParabotEditorHandle extends ViewportHandle {
  getRecipe(): ParabotRecipe;
  getValue(): ParabotRecipe;
  setRecipe(recipe: ParabotRecipe): Promise<void>;
  setValue(recipe: ParabotRecipe): Promise<void>;
  setFamily(family: ParabotFamilyId): Promise<void>;
  setDamageMode(enabled: boolean): void;
  setColliderOverlay(enabled: boolean): void;
  detachPart(partIdOrSlot: number | string): ParabotDetachResult | null;
  repairAll(): void;
  playClip(clipName: string | null): Promise<void>;
  exportGlb(options?: { mode?: 'merged' | 'split'; includeClips?: boolean }): Promise<ArrayBuffer>;
  getCatalog(): PartCatalog;
  loadKitUrl(url: string): Promise<void>;
}

export interface ParabotDebrisBody {
  piece: ParabotDebrisPiece;
  velocity: THREE.Vector3;
  angularVel: THREE.Vector3;
  floorRadius: number;
  settled: boolean;
  age: number;
}

const _debrisStepQuat = new THREE.Quaternion();
const _debrisStepEuler = new THREE.Euler();

/** Computes the exact minimum Y coordinate of `mesh`'s oriented vertices in parent/world space. */
export function computeMeshMinWorldY(mesh: THREE.Mesh): number {
  mesh.updateMatrix();
  const posAttr = mesh.geometry.getAttribute('position');
  if (!posAttr || posAttr.count === 0) return mesh.position.y;
  const e = mesh.matrix.elements;
  const m1 = e[1];
  const m5 = e[5];
  const m9 = e[9];
  const m13 = e[13];
  let minY = Infinity;
  for (let i = 0; i < posAttr.count; i++) {
    const wy = m1 * posAttr.getX(i) + m5 * posAttr.getY(i) + m9 * posAttr.getZ(i) + m13;
    if (wy < minY) minY = wy;
  }
  return Number.isFinite(minY) ? minY : mesh.position.y;
}

/**
 * Prepares a detached `ParabotDebrisPiece` mesh for interactive ballistic preview:
 * re-enables `matrixAutoUpdate` (assembler emits static matrix-locked debris meshes),
 * decomposes `worldMatrix` into TRS, and assigns an outward + upward tumble impulse.
 */
export function createParabotDebrisBody(
  piece: ParabotDebrisPiece,
  center: THREE.Vector3,
  rng: () => number = Math.random,
): ParabotDebrisBody {
  piece.mesh.castShadow = true;
  piece.mesh.receiveShadow = true;
  piece.mesh.geometry.computeBoundingBox();

  const pos = new THREE.Vector3();
  const quat = new THREE.Quaternion();
  const scl = new THREE.Vector3();
  piece.worldMatrix.decompose(pos, quat, scl);

  // Assembler returns debris meshes with matrixAutoUpdate = false; re-enable so TRS drives matrixWorld.
  piece.mesh.matrixAutoUpdate = true;
  piece.mesh.position.copy(pos);
  piece.mesh.quaternion.copy(quat);
  piece.mesh.scale.copy(scl);
  piece.mesh.updateMatrix();
  piece.mesh.updateMatrixWorld(true);

  const initialMinY = computeMeshMinWorldY(piece.mesh);
  const floorRadius = Math.max(0.01, pos.y - initialMinY);

  const outward = pos.clone().sub(center);
  outward.y = 0;
  if (outward.lengthSq() < 1e-4) outward.set((rng() - 0.5) * 2, 0, 1);
  outward.normalize();
  const speed = 1.2 + rng() * 1.1;
  const velocity = outward.multiplyScalar(speed);
  velocity.y = 1.4 + rng() * 0.9;

  const angularVel = new THREE.Vector3((rng() - 0.5) * 8, (rng() - 0.5) * 7, (rng() - 0.5) * 8);
  return { piece, velocity, angularVel, floorRadius, settled: false, age: 0 };
}

/** Steps one detached debris body under gravity with oriented vertex floor contact on `y = 0`. */
export function stepParabotDebrisBody(body: ParabotDebrisBody, dt: number): void {
  if (body.settled) return;
  body.age += dt;
  body.velocity.y -= 9.81 * dt;
  body.piece.mesh.position.addScaledVector(body.velocity, dt);

  _debrisStepEuler.set(body.angularVel.x * dt, body.angularVel.y * dt, body.angularVel.z * dt);
  _debrisStepQuat.setFromEuler(_debrisStepEuler);
  body.piece.mesh.quaternion.premultiply(_debrisStepQuat);

  const minWorldY = computeMeshMinWorldY(body.piece.mesh);
  if (minWorldY <= 0) {
    // Lift the debris mesh so its exact lowest oriented vertex meets the visible y = 0 floor.
    body.piece.mesh.position.y -= minWorldY;
    body.floorRadius = Math.max(0, body.piece.mesh.position.y);

    if (body.velocity.y < -0.35) {
      body.velocity.y = -body.velocity.y * 0.3;
      body.velocity.x *= 0.65;
      body.velocity.z *= 0.65;
      body.angularVel.multiplyScalar(0.55);
    } else if (body.velocity.y <= 0) {
      body.velocity.y = 0;
      body.velocity.x *= 0.72;
      body.velocity.z *= 0.72;
      body.angularVel.multiplyScalar(0.6);
      if (body.velocity.lengthSq() < 0.002 && body.angularVel.lengthSq() < 0.02) {
        body.velocity.set(0, 0, 0);
        body.angularVel.set(0, 0, 0);
        body.settled = true;
      }
    }
    body.piece.mesh.updateMatrix();
  }
}

interface ColliderVisual {
  mesh: THREE.LineSegments;
  boneName: string;
  kind: 'part' | 'weakpoint';
  partId: number;
  weakpointId?: string;
  localMatrix: THREE.Matrix4;
}

function mirrorSlotName(slot: string): string | null {
  if (slot.endsWith('_l')) return `${slot.slice(0, -2)}_r`;
  if (slot.endsWith('_r')) return `${slot.slice(0, -2)}_l`;
  return null;
}

function findMirroredPartId(catalog: PartCatalog, partId: string, targetSlot: string, family: ParabotFamilyId): string | null {
  const src = catalog.getPart(partId);
  if (!src) return null;
  if (src.mirrorOf && catalog.hasPart(src.mirrorOf)) {
    const m = catalog.getPart(src.mirrorOf);
    if (m && m.slot === targetSlot && m.families.includes(family)) return m.id;
  }
  const suffixSwapped = partId.endsWith('-l')
    ? `${partId.slice(0, -2)}-r`
    : partId.endsWith('-r')
      ? `${partId.slice(0, -2)}-l`
      : null;
  if (suffixSwapped && catalog.hasPart(suffixSwapped)) {
    const m = catalog.getPart(suffixSwapped);
    if (m && m.slot === targetSlot && m.families.includes(family)) return m.id;
  }
  const candidates = catalog.listParts({ family, slot: targetSlot, includeMirrors: true });
  const byMirror = candidates.find((c) => c.mirrorOf === partId);
  return byMirror ? byMirror.id : null;
}

function createColliderWireGeometry(c: ParabotCollider): THREE.EdgesGeometry {
  let base: THREE.BufferGeometry;
  if (c.shape === 'box' && c.halfExtents) {
    base = new THREE.BoxGeometry(c.halfExtents[0] * 2, c.halfExtents[1] * 2, c.halfExtents[2] * 2);
  } else if (c.shape === 'capsule' && c.radius && c.height) {
    const bodyLen = Math.max(0.002, c.height - c.radius * 2);
    base = new THREE.CapsuleGeometry(c.radius, bodyLen, 4, 10);
    if (c.axis === 'x') base.rotateZ(Math.PI / 2);
    else if (c.axis === 'z') base.rotateX(Math.PI / 2);
  } else {
    const r = c.radius ?? 0.08;
    base = new THREE.SphereGeometry(r, 12, 8);
  }
  const edges = new THREE.EdgesGeometry(base);
  base.dispose();
  return edges;
}

function buildColliderLocalMatrix(c: ParabotCollider): THREE.Matrix4 {
  const m = new THREE.Matrix4();
  const pos = new THREE.Vector3(c.center[0], c.center[1], c.center[2]);
  const q = new THREE.Quaternion();
  if (c.rotationDeg) {
    const d2r = Math.PI / 180;
    q.setFromEuler(new THREE.Euler(c.rotationDeg[0] * d2r, c.rotationDeg[1] * d2r, c.rotationDeg[2] * d2r, 'XYZ'));
  }
  m.compose(pos, q, new THREE.Vector3(1, 1, 1));
  return m;
}

function triggerDownload(bytes: ArrayBuffer | string, filename: string, mime: string): void {
  const blob = new Blob([bytes], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Controlled, zero-server 3D Parabot Modular Robot & Exoskeleton Bug Editor.
 *
 * Features:
 * - Zero running server required (loads bundled `biped-bot` + `hexapod-bug` starter kits synchronously).
 * - Click-to-swap per-slot part picker with L/R Mirror symmetry toggle OR independent asymmetric swaps.
 * - Domain palette & finish switcher (wear + emissive overrides) and 4-stream locked RNG reroll.
 * - Live `@asset-studio/motion` authored clip playback (Motion Builder `mixamo-22` for `biped-bot`, Mesh2Motion spider `arachnid-v1` for `hexapod-bug`).
 * - Interactive Damage / Detach Preview mode with ballistic floor-settling debris, revealed non-gore recessed
 *   stumps, exposed weakpoint transitions, bone-local collider overlay, and Repair All.
 */
export function mountParabotEditor(
  container: HTMLElement,
  options: ParabotEditorOptions = {},
): ParabotEditorHandle {
  const catalog = options.catalog ?? loadBundledStarterKits();
  const initialFamily: ParabotFamilyId = options.value?.family ?? options.family ?? 'biped-bot';

  let recipe: ParabotRecipe = options.value
    ? structuredClone(options.value)
    : createDefaultRecipe(initialFamily, catalog, {
        id: initialFamily === 'biped-bot' ? 'parabot-biped-01' : 'parabot-hexapod-01',
        mirrorLR: false,
      });

  // Make starter biped showcase asymmetry out of the box if no value was provided
  if (!options.value && initialFamily === 'biped-bot' && catalog.hasPart('forearm-cannon-r')) {
    recipe.slots.arm_lower_r = { partId: 'forearm-cannon-r' };
    delete recipe.slots.hand_r;
  } else if (!options.value && initialFamily === 'hexapod-bug' && catalog.hasPart('forelimb-pincer-r')) {
    recipe.slots.forelimb_r = { partId: 'forelimb-pincer-r' };
  }

  let activeTab: 'slots' | 'finish' | 'motion' | 'damage' = 'slots';
  let damageMode = false;
  let showColliders = false;
  let selectedSlot: string | null = null;
  let currentModel: ParabotModel | null = null;
  let mixer: THREE.AnimationMixer | null = null;
  let availableClips: THREE.AnimationClip[] = [];
  let activeClipName: string | null = null;
  let activeClipMirrored = false;
  let currentLocomotion: ParabotLocomotionState | null = null;
  let activeAction: THREE.AnimationAction | null = null;
  let isPlaying = true;
  let playbackSpeed = 1.0;
  let assembleSeq = 0;
  let lastDetachSummary = 'Click any armor plate or limb in Damage Preview to pop it off.';
  const activeDebris: ParabotDebrisBody[] = [];
  const colliderVisuals: ColliderVisual[] = [];

  container.innerHTML = `
    <div class="as-ed-shell as-pb-shell">
      <div class="as-ed-toolbar">
        <strong class="as-ed-title">Parabot Editor</strong>
        <select class="as-ed-select" data-role="family" title="Chassis family">
          ${listFamilies()
            .map(
              (f) =>
                `<option value="${f.id}" ${f.id === recipe.family ? 'selected' : ''}>${escapeHtml(f.spec.label)} (${f.id})</option>`,
            )
            .join('')}
        </select>
        <button type="button" class="as-ed-btn ${recipe.frame.mirrorLR ? 'active' : ''}" data-act="mirror" title="Mirror L/R slot swaps">Mirror L↔R</button>
        <button type="button" class="as-ed-btn" data-act="damage" title="Click parts in 3D viewport to detach & tumble debris">💥 Damage Preview</button>
        <button type="button" class="as-ed-btn" data-act="colliders" title="Show bone-local part & weakpoint colliders">Colliders</button>
        <button type="button" class="as-ed-btn" data-act="repair" title="Restore all detached parts and clear debris">Repair All</button>
        <select class="as-ed-select" data-role="quick-clip" title="Motion preview clip">
          <option value="">Bind Pose</option>
        </select>
        <button type="button" class="as-ed-btn" data-act="play-toggle" title="Play / pause animation">▶</button>
        <span class="as-ed-spacer"></span>
        <span class="as-ed-meta" data-role="stats">Booting…</span>
        <button type="button" class="as-ed-btn" data-act="export-glb" title="Download merged rigged GLB">GLB</button>
        <button type="button" class="as-ed-btn" data-act="export-json" title="Download recipe JSON">JSON</button>
        <button type="button" class="as-ed-btn active" data-act="save" title="Save recipe">Save</button>
      </div>
      <div class="as-ed-body">
        <div class="as-ed-viewport" data-role="stage">
          <div class="as-pb-hud" data-role="hud"></div>
          <div class="as-ed-status" data-role="loading" style="display:none">Assembling Parabot…</div>
        </div>
        <aside class="as-ed-sidebar">
          <div class="as-ed-tabs" data-role="tabs">
            <button type="button" class="as-ed-tab active" data-tab="slots">Slots</button>
            <button type="button" class="as-ed-tab" data-tab="finish">Finish &amp; RNG</button>
            <button type="button" class="as-ed-tab" data-tab="motion">Motion</button>
            <button type="button" class="as-ed-tab" data-tab="damage">Damage</button>
          </div>
          <div class="as-ed-panel" data-role="panel"></div>
        </aside>
      </div>
    </div>
  `;

  const stageEl = container.querySelector<HTMLDivElement>('[data-role="stage"]')!;
  const hudEl = container.querySelector<HTMLDivElement>('[data-role="hud"]')!;
  const loadingEl = container.querySelector<HTMLDivElement>('[data-role="loading"]')!;
  const statsEl = container.querySelector<HTMLSpanElement>('[data-role="stats"]')!;
  const panelEl = container.querySelector<HTMLDivElement>('[data-role="panel"]')!;
  const familySelect = container.querySelector<HTMLSelectElement>('[data-role="family"]')!;
  const quickClipSelect = container.querySelector<HTMLSelectElement>('[data-role="quick-clip"]')!;
  const mirrorBtn = container.querySelector<HTMLButtonElement>('[data-act="mirror"]')!;
  const damageBtn = container.querySelector<HTMLButtonElement>('[data-act="damage"]')!;
  const collidersBtn = container.querySelector<HTMLButtonElement>('[data-act="colliders"]')!;
  const playToggleBtn = container.querySelector<HTMLButtonElement>('[data-act="play-toggle"]')!;

  // Three.js scene setup
  const scene = new THREE.Scene();
  scene.background = new THREE.Color('#0f141e');

  const camera = new THREE.PerspectiveCamera(40, 1, 0.05, 80);
  camera.position.set(1.6, 1.35, 2.75);

  const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.1;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.domElement.style.display = 'block';
  renderer.domElement.style.width = '100%';
  renderer.domElement.style.height = '100%';
  stageEl.prepend(renderer.domElement);

  const orbit = new OrbitControls(camera, renderer.domElement);
  orbit.enableDamping = true;
  orbit.dampingFactor = 0.08;
  orbit.target.set(0, 0.85, 0);
  orbit.update();

  // Studio lighting
  const hemi = new THREE.HemisphereLight('#d8e6ff', '#2a303c', 1.15);
  scene.add(hemi);

  const keyLight = new THREE.DirectionalLight('#fff5e6', 2.2);
  keyLight.position.set(2.8, 4.5, 3.2);
  keyLight.castShadow = true;
  keyLight.shadow.mapSize.set(1024, 1024);
  keyLight.shadow.camera.near = 0.5;
  keyLight.shadow.camera.far = 14;
  const sc = 2.6;
  keyLight.shadow.camera.left = -sc;
  keyLight.shadow.camera.right = sc;
  keyLight.shadow.camera.top = sc;
  keyLight.shadow.camera.bottom = -sc;
  keyLight.shadow.bias = -0.0005;
  scene.add(keyLight);

  const rimLight = new THREE.DirectionalLight('#60a5fa', 1.0);
  rimLight.position.set(-2.6, 2.4, -2.8);
  scene.add(rimLight);

  // Ground plane + subtle studio grid at y = 0
  const floorGeo = new THREE.PlaneGeometry(16, 16);
  floorGeo.rotateX(-Math.PI / 2);
  const floorMat = new THREE.MeshStandardMaterial({ color: '#141b26', roughness: 0.88, metalness: 0.08 });
  const floor = new THREE.Mesh(floorGeo, floorMat);
  floor.receiveShadow = true;
  scene.add(floor);

  const grid = new THREE.GridHelper(10, 20, '#334155', '#1e293b');
  grid.position.y = 0.001;
  scene.add(grid);

  const modelGroup = new THREE.Group();
  modelGroup.name = 'parabot_model_host';
  scene.add(modelGroup);

  const debrisGroup = new THREE.Group();
  debrisGroup.name = 'parabot_debris_host';
  scene.add(debrisGroup);

  const colliderGroup = new THREE.Group();
  colliderGroup.name = 'parabot_collider_overlay';
  colliderGroup.visible = false;
  scene.add(colliderGroup);

  const camListeners = new Set<(state: CameraState) => void>();
  function getCameraState(): CameraState {
    const off = camera.position.clone().sub(orbit.target);
    const dist = Math.max(0.05, off.length());
    const pitch = Math.asin(THREE.MathUtils.clamp(off.y / dist, -1, 1));
    const az = Math.atan2(off.x, off.z);
    return {
      azimuthDeg: THREE.MathUtils.radToDeg(az),
      pitchDeg: THREE.MathUtils.radToDeg(pitch),
      distance: dist,
      target: [orbit.target.x, orbit.target.y, orbit.target.z],
      projection: 'perspective',
    };
  }
  orbit.addEventListener('change', () => {
    const st = getCameraState();
    for (const cb of camListeners) cb(st);
  });

  function fitCameraForFamily(fam: ParabotFamilyId): void {
    if (fam === 'hexapod-bug') {
      orbit.target.set(0, 0.35, 0);
      camera.position.set(1.25, 0.95, 1.85);
    } else {
      orbit.target.set(0, 0.88, 0);
      camera.position.set(1.35, 1.25, 2.75);
    }
    orbit.update();
  }

  function clearDebris(): void {
    for (const d of activeDebris) {
      debrisGroup.remove(d.piece.mesh);
      d.piece.mesh.geometry.dispose();
    }
    activeDebris.length = 0;
  }

  function clearColliderOverlay(): void {
    for (const cv of colliderVisuals) {
      colliderGroup.remove(cv.mesh);
      cv.mesh.geometry.dispose();
      (cv.mesh.material as THREE.Material).dispose();
    }
    colliderVisuals.length = 0;
  }

  function rebuildColliderOverlay(): void {
    clearColliderOverlay();
    if (!currentModel) return;
    for (const p of currentModel.manifest.parts) {
      if (p.kind === 'stump') continue;
      const geo = createColliderWireGeometry(p.collider);
      const mat = new THREE.LineBasicMaterial({
        color: p.damage?.detachable ? '#38bdf8' : '#64748b',
        transparent: true,
        opacity: 0.75,
        depthTest: false,
      });
      const mesh = new THREE.LineSegments(geo, mat);
      mesh.matrixAutoUpdate = false;
      colliderGroup.add(mesh);
      colliderVisuals.push({
        mesh,
        boneName: p.bone,
        kind: 'part',
        partId: p.partId,
        localMatrix: buildColliderLocalMatrix(p.collider),
      });
    }
    for (const wp of currentModel.manifest.weakpoints) {
      const owner = currentModel.manifest.parts.find((p) => p.partId === wp.partId);
      if (!owner) continue;
      const geo = createColliderWireGeometry(wp.collider);
      const mat = new THREE.LineBasicMaterial({
        color: '#f59e0b',
        transparent: true,
        opacity: 0.95,
        depthTest: false,
      });
      const mesh = new THREE.LineSegments(geo, mat);
      mesh.matrixAutoUpdate = false;
      colliderGroup.add(mesh);
      colliderVisuals.push({
        mesh,
        boneName: owner.bone,
        kind: 'weakpoint',
        partId: wp.partId,
        weakpointId: wp.id,
        localMatrix: buildColliderLocalMatrix(wp.collider),
      });
    }
    updateColliderOverlayTransforms();
  }

  const _colMatTmp = new THREE.Matrix4();
  function updateColliderOverlayTransforms(): void {
    if (!currentModel || !colliderGroup.visible) return;
    currentModel.root.updateMatrixWorld(true);
    for (const cv of colliderVisuals) {
      const bone = currentModel.boneByName.get(cv.boneName);
      if (!bone) {
        cv.mesh.visible = false;
        continue;
      }
      if (cv.kind === 'part') {
        cv.mesh.visible = currentModel.isPartVisible(cv.partId);
      } else {
        cv.mesh.visible = true;
        const exposed = cv.weakpointId ? currentModel.isWeakpointExposed(cv.weakpointId) : false;
        (cv.mesh.material as THREE.LineBasicMaterial).color.set(exposed ? '#ef4444' : '#f59e0b');
      }
      _colMatTmp.multiplyMatrices(bone.matrixWorld, cv.localMatrix);
      cv.mesh.matrix.copy(_colMatTmp);
    }
  }

  function emitChange(): void {
    const copy = structuredClone(recipe);
    options.onChange?.(copy);
    dispatchStudioEvent(container, 'as:change', { recipe: copy });
  }

  function updateHud(): void {
    if (!currentModel) {
      hudEl.textContent = '';
      return;
    }
    const exposedWps = currentModel.manifest.weakpoints.filter((w) => currentModel!.isWeakpointExposed(w.id));
    const detachedCount = currentModel.manifest.parts.filter(
      (p) => p.initialVisible && !currentModel!.isPartVisible(p.partId),
    ).length;

    const badges: string[] = [];
    if (damageMode) {
      badges.push('<span class="as-pb-badge danger">DAMAGE PREVIEW — Click part to detach</span>');
    } else {
      badges.push('<span class="as-pb-badge">INSPECT — Click part to select slot</span>');
    }
    if (detachedCount > 0) {
      badges.push(`<span class="as-pb-badge warn">Detached: ${detachedCount}</span>`);
    }
    if (currentLocomotion && (detachedCount > 0 || currentLocomotion.bucket !== 'normal')) {
      const mirrorTag = currentLocomotion.mirrorX ? ' [mirror]' : '';
      badges.push(
        `<span class="as-pb-badge">Gait: ${escapeHtml(currentLocomotion.bucket)} · ${escapeHtml(currentLocomotion.clipName)}${mirrorTag} (${Math.round(currentLocomotion.speedScale * 100)}%)</span>`,
      );
    }
    for (const wp of exposedWps) {
      badges.push(`<span class="as-pb-badge danger">WEAKPOINT EXPOSED: ${escapeHtml(wp.id)} (${wp.damageMultiplier}×)</span>`);
    }
    hudEl.innerHTML = badges.join(' ');
    renderer.domElement.style.cursor = damageMode ? 'crosshair' : 'grab';
  }

  function syncQuickClipSelect(): void {
    const opts = ['<option value="">Bind Pose</option>'];
    for (const clip of availableClips) {
      opts.push(
        `<option value="${escapeHtml(clip.name)}" ${clip.name === activeClipName ? 'selected' : ''}>${escapeHtml(clip.name)} (${clip.duration.toFixed(1)}s)</option>`,
      );
    }
    quickClipSelect.innerHTML = opts.join('');
    playToggleBtn.textContent = isPlaying && activeClipName ? '⏸' : '▶';
    playToggleBtn.classList.toggle('active', Boolean(isPlaying && activeClipName));
  }

  async function ensureClipsLoaded(): Promise<void> {
    if (!currentModel) return;
    if (availableClips.length === 0) {
      availableClips = await buildBuiltinClipsForParabot(currentModel);
      syncQuickClipSelect();
    }
  }

  async function applyClipSelection(
    clipName: string | null,
    clipOpts?: { mirrorX?: boolean; speedMultiplier?: number },
  ): Promise<void> {
    activeClipName = clipName || null;
    activeClipMirrored = Boolean(clipOpts?.mirrorX);
    if (!currentModel) return;
    if (mixer) {
      mixer.stopAllAction();
      activeAction = null;
    }
    if (!activeClipName) {
      currentModel.skeleton.pose();
      currentModel.root.updateMatrixWorld(true);
      syncQuickClipSelect();
      if (activeTab === 'motion') renderPanel();
      return;
    }
    await ensureClipsLoaded();
    if (!currentModel) return;
    let clip: THREE.AnimationClip | undefined;
    if (activeClipMirrored) {
      const pack = await getAuthoredParabotClipPack(currentModel.family);
      const raw = pack.clips.find((c) => c.name === activeClipName);
      if (raw) {
        clip = bindClipToParabot(
          currentModel,
          mirrorParabotClipX(raw, { name: `${raw.name}_R` }),
          { sourceRestRootY: pack.restRootY },
        );
      }
    }
    if (!clip) {
      clip = availableClips.find((c) => c.name === activeClipName);
    }
    if (!clip) return;
    if (!mixer) mixer = new THREE.AnimationMixer(currentModel.root);
    activeAction = mixer.clipAction(clip);
    activeAction.reset();
    activeAction.timeScale = playbackSpeed * (clipOpts?.speedMultiplier ?? 1);
    activeAction.play();
    isPlaying = true;
    syncQuickClipSelect();
    if (activeTab === 'motion') renderPanel();
  }

  function recomputeDamageLocomotion(autoSwitchClip: boolean): void {
    if (!currentModel) {
      currentLocomotion = null;
      return;
    }
    const detachedSlots = currentModel.manifest.parts
      .filter((p) => p.initialVisible && !currentModel!.isPartVisible(p.partId))
      .map((p) => p.slot);
    currentLocomotion = resolveParabotLocomotionState(currentModel.family, detachedSlots);
    const isPlayingLocomotion =
      activeClipName !== null && /^(Walk|Limp|Drag_Rear|Crawl|Standing-Idle|Idle)$/i.test(activeClipName);
    if (autoSwitchClip && isPlaying && isPlayingLocomotion) {
      const desired = currentLocomotion.clipName;
      if (activeClipName !== desired || activeClipMirrored !== currentLocomotion.mirrorX) {
        void applyClipSelection(desired, {
          mirrorX: currentLocomotion.mirrorX,
          speedMultiplier: currentLocomotion.canMove ? currentLocomotion.speedScale : 1,
        });
      } else if (activeAction) {
        activeAction.timeScale = playbackSpeed * (currentLocomotion.canMove ? currentLocomotion.speedScale : 1);
      }
    }
  }

  async function rebuildModel(opts?: { refitCamera?: boolean }): Promise<void> {
    const seq = ++assembleSeq;
    loadingEl.style.display = 'flex';
    const prevClip = activeClipName;

    try {
      const nextModel = await assembleParabot(recipe, catalog);
      if (seq !== assembleSeq || disposed) {
        nextModel.dispose();
        return;
      }

      clearDebris();
      clearColliderOverlay();
      if (mixer) {
        mixer.stopAllAction();
        mixer = null;
        activeAction = null;
      }
      if (currentModel) {
        modelGroup.remove(currentModel.root);
        currentModel.dispose();
      }

      currentModel = nextModel;
      for (const sm of currentModel.skinnedMeshes) {
        sm.castShadow = true;
        sm.receiveShadow = true;
        sm.frustumCulled = false;
      }
      modelGroup.add(currentModel.root);
      availableClips = [];

      const fam = getFamilySpec(recipe.family);
      statsEl.textContent = `${fam.rigProfile} · ${currentModel.manifest.parts.length} parts · ${currentModel.manifest.crowd.drawCallCount} draws`;
      familySelect.value = recipe.family;
      mirrorBtn.classList.toggle('active', Boolean(recipe.frame.mirrorLR));

      if (opts?.refitCamera) {
        fitCameraForFamily(recipe.family);
      }

      rebuildColliderOverlay();
      updateHud();

      // Preload clips in background so clip selector populates immediately
      void buildBuiltinClipsForParabot(currentModel).then((clips) => {
        if (seq !== assembleSeq || disposed) return;
        availableClips = clips;
        syncQuickClipSelect();
        if (prevClip && clips.some((c) => c.name === prevClip)) {
          void applyClipSelection(prevClip);
        } else if (activeTab === 'motion') {
          renderPanel();
        }
      });

      renderPanel();
    } catch (err) {
      statsEl.textContent = `Assembly error: ${err instanceof Error ? err.message : String(err)}`;
    } finally {
      if (seq === assembleSeq) {
        loadingEl.style.display = 'none';
      }
    }
  }

  function spawnDebrisBodies(pieces: ParabotDebrisPiece[]): void {
    if (!currentModel) return;
    const center = new THREE.Vector3(0, currentModel.family === 'hexapod-bug' ? 0.35 : 0.9, 0);
    for (const piece of pieces) {
      const body = createParabotDebrisBody(piece, center);
      debrisGroup.add(piece.mesh);
      piece.mesh.updateMatrixWorld(true);
      activeDebris.push(body);
    }
  }

  function performDetach(partIdOrSlot: number | string): ParabotDetachResult | null {
    if (!currentModel) return null;
    const part =
      typeof partIdOrSlot === 'number'
        ? currentModel.manifest.parts.find((p) => p.partId === partIdOrSlot)
        : currentModel.manifest.parts.find((p) => p.slot === partIdOrSlot);
    if (!part) return null;
    if (!part.damage?.detachable || !currentModel.isPartVisible(part.partId)) {
      lastDetachSummary = `"${part.slot}" (#${part.partId}) is structural or already detached.`;
      if (activeTab === 'damage') renderPanel();
      return null;
    }

    const res = currentModel.detachPart(part.partId);
    spawnDebrisBodies(res.debris);

    const bits: string[] = [`Detached ${part.slot} (${res.debrisPartIds.length} part${res.debrisPartIds.length === 1 ? '' : 's'})`];
    if (res.revealedStumpPartId !== undefined) {
      const stump = currentModel.manifest.parts.find((p) => p.partId === res.revealedStumpPartId);
      bits.push(`stump: ${stump?.slot ?? `#${res.revealedStumpPartId}`}`);
    }
    if (res.newlyExposedWeakpoints.length > 0) {
      bits.push(`EXPOSED: ${res.newlyExposedWeakpoints.join(', ')}`);
    }
    lastDetachSummary = bits.join(' · ');

    recomputeDamageLocomotion(true);
    updateHud();
    updateColliderOverlayTransforms();
    if (activeTab === 'damage') renderPanel();
    options.onDetach?.(res);
    dispatchStudioEvent(container, 'as:detach', {
      partId: part.partId,
      slot: part.slot,
      debrisPartIds: res.debrisPartIds,
      revealedStumpPartId: res.revealedStumpPartId,
      newlyExposedWeakpoints: res.newlyExposedWeakpoints,
    });
    return res;
  }

  function performRepairAll(): void {
    clearDebris();
    if (currentModel) {
      currentModel.repairAll();
    }
    lastDetachSummary = 'All parts repaired and weakpoint armor restored.';
    recomputeDamageLocomotion(true);
    updateHud();
    updateColliderOverlayTransforms();
    if (activeTab === 'damage') renderPanel();
  }

  // Slot swapping (honoring L/R Mirror symmetry toggle OR asymmetric swaps)
  function swapSlotPart(slot: string, partId: string): void {
    const fam = getFamilySpec(recipe.family);
    const slotSpec = fam.slots[slot];
    if (!slotSpec) return;

    const prevPartId = recipe.slots[slot]?.partId;
    const prevDef = prevPartId ? catalog.getPart(prevPartId) : undefined;
    const prevSockets = new Set(Object.keys(prevDef?.childSockets ?? {}));

    if (!partId) {
      if (!slotSpec.required) {
        delete recipe.slots[slot];
      }
    } else {
      recipe.slots[slot] = { partId };
      // If the newly selected part omits a child socket that the previous part provided (e.g. forearm-cannon-r omitting wrist_r),
      // clear any optional child slot attached to that removed socket.
      const def = catalog.getPart(partId);
      if (def) {
        const nextSockets = new Set(Object.keys(def.childSockets ?? {}));
        for (const [childSlot, childSpec] of Object.entries(fam.slots)) {
          if (childSpec.attachTo && !childSpec.required && prevSockets.has(childSpec.attachTo) && !nextSockets.has(childSpec.attachTo)) {
            delete recipe.slots[childSlot];
          }
        }
      }
    }

    if (recipe.frame.mirrorLR) {
      const opp = mirrorSlotName(slot);
      if (opp && fam.slots[opp]) {
        if (!partId) {
          if (!fam.slots[opp].required) delete recipe.slots[opp];
        } else {
          const mirrored = findMirroredPartId(catalog, partId, opp, recipe.family);
          if (mirrored) {
            recipe.slots[opp] = { partId: mirrored };
          }
        }
      }
    }

    emitChange();
    void rebuildModel();
  }

  function renderSlotsPanel(): string {
    const fam = getFamilySpec(recipe.family);
    const domain = fam.domain;
    const jointStyles = listJointStyles(domain);
    const slotLocks = recipe.locks?.slots ?? {};

    const slotRows = Object.entries(fam.slots)
      .map(([slotName, slotSpec]) => {
        const candidates = catalog.listParts({ family: recipe.family, slot: slotName, includeMirrors: true });
        const curPartId = recipe.slots[slotName]?.partId ?? '';
        const locked = Boolean(slotLocks[slotName]);
        const isSel = selectedSlot === slotName;

        const opts: string[] = [];
        if (!slotSpec.required) {
          opts.push(`<option value="" ${curPartId === '' ? 'selected' : ''}>— None (Empty) —</option>`);
        }
        for (const c of candidates) {
          opts.push(
            `<option value="${escapeHtml(c.id)}" ${c.id === curPartId ? 'selected' : ''}>${escapeHtml(c.label)}${c.mirrorOf ? ' [mirrored]' : ''}</option>`,
          );
        }

        return `
          <div class="as-pb-slot-row ${isSel ? 'selected' : ''}" data-slot-row="${escapeHtml(slotName)}">
            <div class="as-pb-slot-head">
              <span class="as-pb-slot-name">${escapeHtml(slotName)}${slotSpec.required ? '' : ' <small>(opt)</small>'}</span>
              <button type="button" class="as-pb-lock ${locked ? 'locked' : ''}" data-slot-lock="${escapeHtml(slotName)}" title="Lock slot during RNG rerolls">${locked ? '🔒' : '🔓'}</button>
            </div>
            <select class="as-ed-select as-pb-full" data-slot-select="${escapeHtml(slotName)}">
              ${opts.join('')}
            </select>
          </div>
        `;
      })
      .join('');

    const jointOpts = jointStyles
      .map(
        (j) =>
          `<option value="${j.id}" ${j.id === recipe.joints.defaultStyle ? 'selected' : ''}>${escapeHtml(j.label)}</option>`,
      )
      .join('');

    return `
      <div class="as-pb-section">
        <div class="as-pb-sec-title">Joint Style</div>
        <select class="as-ed-select as-pb-full" data-role="joint-style">${jointOpts}</select>
      </div>
      <div class="as-pb-section">
        <div class="as-pb-sec-title">Parts (${Object.keys(recipe.slots).length} mounted · ${recipe.frame.mirrorLR ? 'L↔R Mirrored' : 'Asymmetric'})</div>
        <div class="as-pb-list">${slotRows}</div>
      </div>
    `;
  }

  function renderFinishPanel(): string {
    const fam = getFamilySpec(recipe.family);
    const presets = listPalettePresets(fam.domain);
    const curPreset = recipe.finish.preset ?? presets[0]?.id ?? '';
    const curWear = recipe.finish.wear ?? 0.2;
    const curEmissive = recipe.finish.zones?.emissiveOptics?.emissive ?? (fam.domain === 'bug' ? '#4ade80' : '#38bdf8');
    const curEmissiveInt = recipe.finish.zones?.emissiveOptics?.emissiveIntensity ?? 2.2;
    const streamLocks = recipe.locks?.streams ?? {};

    const streams: Array<{ key: keyof ParabotRecipe['seeds']; label: string }> = [
      { key: 'frame', label: 'Frame' },
      { key: 'parts', label: 'Parts' },
      { key: 'joints', label: 'Joints' },
      { key: 'finish', label: 'Finish' },
    ];

    const streamRows = streams
      .map(
        (s) => `
        <div class="as-pb-rng-row">
          <button type="button" class="as-pb-lock ${streamLocks[s.key] ? 'locked' : ''}" data-stream-lock="${s.key}" title="Lock ${s.label} stream">${streamLocks[s.key] ? '🔒' : '🔓'}</button>
          <span class="as-pb-rng-lbl">${s.label}</span>
          <code class="as-pb-seed">#${recipe.seeds[s.key]}</code>
          <button type="button" class="as-ed-btn" data-reroll-stream="${s.key}" ${streamLocks[s.key] ? 'disabled' : ''}>🎲</button>
        </div>
      `,
      )
      .join('');

    return `
      <div class="as-pb-section">
        <div class="as-pb-sec-title">Palette Preset (${fam.domain})</div>
        <select class="as-ed-select as-pb-full" data-role="finish-preset">
          ${presets.map((p) => `<option value="${escapeHtml(p.id)}" ${p.id === curPreset ? 'selected' : ''}>${escapeHtml(p.spec.label)}</option>`).join('')}
        </select>
        <label class="as-pb-slider">
          <span>Wear <code>${curWear.toFixed(2)}</code></span>
          <input type="range" min="0" max="1" step="0.02" value="${curWear}" data-role="finish-wear" />
        </label>
        <div class="as-pb-inline-row">
          <label class="as-ed-inline">Emissive <input type="color" value="${escapeHtml(curEmissive)}" data-role="emissive-color" /></label>
          <label class="as-ed-inline">Glow <input class="as-ed-num" type="number" min="0" max="5" step="0.2" value="${curEmissiveInt}" data-role="emissive-int" /></label>
        </div>
        <label class="as-pb-slider">
          <span>Frame Scale <code>${recipe.frame.scale.toFixed(2)}×</code></span>
          <input type="range" min="0.75" max="1.35" step="0.02" value="${recipe.frame.scale}" data-role="frame-scale" />
        </label>
      </div>
      <div class="as-pb-section">
        <div class="as-pb-sec-title">4-Stream Locked RNG</div>
        <div class="as-pb-list">${streamRows}</div>
        <button type="button" class="as-ed-btn active as-pb-full" style="margin-top:8px" data-act="reroll-all">🎲 Reroll Unlocked Streams</button>
      </div>
    `;
  }

  function renderMotionPanel(): string {
    const fam = getFamilySpec(recipe.family);
    const clipButtons = [
      `<button type="button" class="as-ed-btn ${activeClipName === null ? 'active' : ''}" data-pick-clip="">Bind Pose</button>`,
      ...availableClips.map(
        (c) =>
          `<button type="button" class="as-ed-btn ${activeClipName === c.name ? 'active' : ''}" data-pick-clip="${escapeHtml(c.name)}">${escapeHtml(c.name)} (${c.duration.toFixed(1)}s)</button>`,
      ),
    ].join('');

    return `
      <div class="as-pb-section">
        <div class="as-pb-sec-title">Rig Profile: ${escapeHtml(fam.rigProfile)}</div>
        <div class="as-pb-meta-note">
          ${
            recipe.family === 'biped-bot'
              ? 'Plays Motion Builder <code>mixamo-22</code> clips (<code>Standing-Idle</code>, <code>Walk</code>, <code>Wave</code>, <code>Point</code>).'
              : 'Plays CC0 Mesh2Motion <code>arachnid-v1</code> clips (<code>Threat</code>, <code>Walk</code>, <code>Attack</code>, <code>Bite</code>).'
          }
        </div>
        <div class="as-pb-clip-grid">${clipButtons}</div>
      </div>
      <div class="as-pb-section">
        <div class="as-pb-sec-title">Playback</div>
        <div class="as-pb-inline-row">
          <button type="button" class="as-ed-btn ${isPlaying ? 'active' : ''}" data-act="play-toggle-panel">${isPlaying ? '⏸ Pause' : '▶ Play'}</button>
          <button type="button" class="as-ed-btn ${playbackSpeed === 0.5 ? 'active' : ''}" data-speed="0.5">0.5×</button>
          <button type="button" class="as-ed-btn ${playbackSpeed === 1 ? 'active' : ''}" data-speed="1">1×</button>
          <button type="button" class="as-ed-btn ${playbackSpeed === 1.5 ? 'active' : ''}" data-speed="1.5">1.5×</button>
        </div>
        <label class="as-pb-slider" style="margin-top:8px">
          <span>Scrub</span>
          <input type="range" min="0" max="1" step="0.01" value="0" data-role="clip-scrub" ${activeAction ? '' : 'disabled'} />
        </label>
      </div>
    `;
  }

  function renderDamagePanel(): string {
    if (!currentModel) return '<div class="as-pb-meta-note">Loading…</div>';
    const weakpoints = currentModel.manifest.weakpoints
      .map((wp) => {
        const exposed = currentModel!.isWeakpointExposed(wp.id);
        return `
          <div class="as-pb-wp-row ${exposed ? 'exposed' : ''}">
            <strong>${escapeHtml(wp.id)}</strong>
            <span>${exposed ? `EXPOSED (${wp.damageMultiplier}×)` : 'PROTECTED'}</span>
          </div>
        `;
      })
      .join('');

    const detachableParts = currentModel.manifest.parts
      .filter((p) => p.damage?.detachable)
      .map((p: ParabotManifestPart) => {
        const intact = currentModel!.isPartVisible(p.partId);
        return `
          <div class="as-pb-dmg-row ${intact ? '' : 'detached'}">
            <span class="as-pb-slot-name">${escapeHtml(p.slot)} <small>${p.massKg}kg</small></span>
            <button type="button" class="as-ed-btn" data-detach-pid="${p.partId}" ${intact ? '' : 'disabled'}>
              ${intact ? 'Detach' : 'Popped'}
            </button>
          </div>
        `;
      })
      .join('');

    const visibleStumps = currentModel.manifest.parts
      .filter((p) => p.kind === 'stump' && currentModel!.isPartVisible(p.partId))
      .map((p) => `<span class="as-pb-stump-pill">${escapeHtml(p.slot)}</span>`)
      .join(' ');

    const loco = currentLocomotion ?? resolveParabotLocomotionState(currentModel.family, []);
    const locoSummary = `${loco.bucket} → ${loco.clipName}${loco.mirrorX ? ' (mirrored)' : ''} · ${Math.round(loco.speedScale * 100)}% speed (${loco.survivingLegs}/${loco.totalLegs} legs)`;

    return `
      <div class="as-pb-section">
        <div class="as-pb-meta-note">${escapeHtml(lastDetachSummary)}</div>
        <div class="as-pb-meta-note" style="margin-top:4px;opacity:0.9"><strong>Locomotion:</strong> ${escapeHtml(locoSummary)}</div>
        <div class="as-pb-inline-row" style="margin-top:6px">
          <button type="button" class="as-ed-btn ${damageMode ? 'active' : ''}" data-act="toggle-damage-panel">💥 ${damageMode ? 'Damage Click ON' : 'Enable Damage Click'}</button>
          <button type="button" class="as-ed-btn" data-act="repair-panel">Repair All</button>
        </div>
      </div>
      <div class="as-pb-section">
        <div class="as-pb-sec-title">Weakpoints</div>
        <div class="as-pb-list">${weakpoints || '<div class="as-pb-meta-note">None</div>'}</div>
      </div>
      ${
        visibleStumps
          ? `<div class="as-pb-section"><div class="as-pb-sec-title">Revealed Stumps</div><div>${visibleStumps}</div></div>`
          : ''
      }
      <div class="as-pb-section">
        <div class="as-pb-sec-title">Detachable Armor &amp; Limbs</div>
        <div class="as-pb-list">${detachableParts}</div>
      </div>
    `;
  }

  function renderPanel(): void {
    if (activeTab === 'slots') panelEl.innerHTML = renderSlotsPanel();
    else if (activeTab === 'finish') panelEl.innerHTML = renderFinishPanel();
    else if (activeTab === 'motion') panelEl.innerHTML = renderMotionPanel();
    else panelEl.innerHTML = renderDamagePanel();
  }

  // Event delegation for sidebar panel controls
  panelEl.addEventListener('change', (ev) => {
    const target = ev.target as HTMLElement;
    if (target instanceof HTMLSelectElement) {
      const slot = target.dataset.slotSelect;
      if (slot) {
        selectedSlot = slot;
        swapSlotPart(slot, target.value);
        return;
      }
      if (target.dataset.role === 'joint-style') {
        recipe.joints.defaultStyle = target.value as ParabotJointStyleId;
        emitChange();
        void rebuildModel();
        return;
      }
      if (target.dataset.role === 'finish-preset') {
        recipe.finish.preset = target.value;
        delete recipe.finish.zones;
        emitChange();
        void rebuildModel();
        return;
      }
    }
    if (target instanceof HTMLInputElement) {
      if (target.dataset.role === 'finish-wear') {
        recipe.finish.wear = Number(target.value);
        emitChange();
        void rebuildModel();
        return;
      }
      if (target.dataset.role === 'frame-scale') {
        recipe.frame.scale = Number(target.value);
        emitChange();
        void rebuildModel();
        return;
      }
      if (target.dataset.role === 'emissive-color' || target.dataset.role === 'emissive-int') {
        recipe.finish.zones = recipe.finish.zones ?? {};
        const cur = recipe.finish.zones.emissiveOptics ?? {};
        if (target.dataset.role === 'emissive-color') cur.emissive = target.value;
        else cur.emissiveIntensity = Number(target.value);
        recipe.finish.zones.emissiveOptics = cur;
        emitChange();
        void rebuildModel();
        return;
      }
    }
  });

  panelEl.addEventListener('input', (ev) => {
    const target = ev.target as HTMLElement;
    if (target instanceof HTMLInputElement && target.dataset.role === 'clip-scrub' && activeAction && mixer) {
      const dur = activeAction.getClip().duration;
      isPlaying = false;
      mixer.setTime(Number(target.value) * dur);
      syncQuickClipSelect();
    }
  });

  panelEl.addEventListener('click', (ev) => {
    const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('button');
    if (!btn) return;

    if (btn.dataset.slotLock) {
      const slot = btn.dataset.slotLock;
      recipe.locks = recipe.locks ?? {};
      recipe.locks.slots = recipe.locks.slots ?? {};
      recipe.locks.slots[slot] = !recipe.locks.slots[slot];
      emitChange();
      renderPanel();
      return;
    }

    if (btn.dataset.streamLock) {
      const st = btn.dataset.streamLock as keyof ParabotRecipe['seeds'];
      recipe.locks = recipe.locks ?? {};
      recipe.locks.streams = recipe.locks.streams ?? {};
      recipe.locks.streams[st] = !recipe.locks.streams[st];
      emitChange();
      renderPanel();
      return;
    }

    if (btn.dataset.rerollStream) {
      const st = btn.dataset.rerollStream as keyof ParabotRecipe['seeds'];
      const nextSeed = ((Math.random() * 0x7fffffff) | 0) + 1;
      const savedLocks = structuredClone(recipe.locks?.streams ?? {});
      const tempRecipe = structuredClone(recipe);
      tempRecipe.locks = tempRecipe.locks ?? {};
      tempRecipe.locks.streams = {
        frame: st !== 'frame',
        parts: st !== 'parts',
        joints: st !== 'joints',
        finish: st !== 'finish',
      };
      recipe = randomizeRecipe(tempRecipe, catalog, {
        seeds: { [st]: nextSeed },
        mirrorLR: Boolean(recipe.frame.mirrorLR),
      });
      recipe.locks = { ...recipe.locks, streams: savedLocks };
      emitChange();
      void rebuildModel();
      return;
    }

    if (btn.dataset.act === 'reroll-all') {
      const nextSeeds = {
        frame: ((Math.random() * 0x7fffffff) | 0) + 1,
        parts: ((Math.random() * 0x7fffffff) | 0) + 1,
        joints: ((Math.random() * 0x7fffffff) | 0) + 1,
        finish: ((Math.random() * 0x7fffffff) | 0) + 1,
      };
      recipe = randomizeRecipe(recipe, catalog, {
        seeds: nextSeeds,
        mirrorLR: Boolean(recipe.frame.mirrorLR),
      });
      emitChange();
      void rebuildModel();
      return;
    }

    if (btn.dataset.pickClip !== undefined) {
      void applyClipSelection(btn.dataset.pickClip || null);
      return;
    }

    if (btn.dataset.speed) {
      playbackSpeed = Number(btn.dataset.speed);
      if (activeAction) activeAction.timeScale = playbackSpeed;
      renderPanel();
      return;
    }

    if (btn.dataset.act === 'play-toggle-panel') {
      isPlaying = !isPlaying;
      if (isPlaying && !activeClipName && availableClips.length > 0) {
        void applyClipSelection(availableClips[0].name);
      } else {
        syncQuickClipSelect();
        renderPanel();
      }
      return;
    }

    if (btn.dataset.detachPid) {
      performDetach(Number(btn.dataset.detachPid));
      return;
    }

    if (btn.dataset.act === 'toggle-damage-panel') {
      damageMode = !damageMode;
      damageBtn.classList.toggle('active', damageMode);
      updateHud();
      renderPanel();
      return;
    }

    if (btn.dataset.act === 'repair-panel') {
      performRepairAll();
      return;
    }
  });

  // Sidebar tab switching
  container.querySelector<HTMLDivElement>('[data-role="tabs"]')!.addEventListener('click', (ev) => {
    const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('[data-tab]');
    if (!btn) return;
    activeTab = btn.dataset.tab as typeof activeTab;
    container.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach((b) => {
      b.classList.toggle('active', b === btn);
    });
    renderPanel();
  });

  // Toolbar controls
  familySelect.addEventListener('change', () => {
    const fam = familySelect.value as ParabotFamilyId;
    recipe = createDefaultRecipe(fam, catalog, {
      id: fam === 'biped-bot' ? 'parabot-biped-01' : 'parabot-hexapod-01',
      mirrorLR: Boolean(recipe.frame.mirrorLR),
    });
    if (fam === 'biped-bot' && catalog.hasPart('forearm-cannon-r')) {
      recipe.slots.arm_lower_r = { partId: 'forearm-cannon-r' };
      delete recipe.slots.hand_r;
    } else if (fam === 'hexapod-bug' && catalog.hasPart('forelimb-pincer-r')) {
      recipe.slots.forelimb_r = { partId: 'forelimb-pincer-r' };
    }
    activeClipName = null;
    emitChange();
    void rebuildModel({ refitCamera: true });
  });

  quickClipSelect.addEventListener('change', () => {
    void applyClipSelection(quickClipSelect.value || null);
  });

  mirrorBtn.addEventListener('click', () => {
    recipe.frame.mirrorLR = !recipe.frame.mirrorLR;
    mirrorBtn.classList.toggle('active', Boolean(recipe.frame.mirrorLR));
    emitChange();
    if (activeTab === 'slots') renderPanel();
  });

  damageBtn.addEventListener('click', () => {
    damageMode = !damageMode;
    damageBtn.classList.toggle('active', damageMode);
    if (damageMode && activeTab !== 'damage') {
      activeTab = 'damage';
      container.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach((b) => {
        b.classList.toggle('active', b.dataset.tab === 'damage');
      });
      renderPanel();
    }
    updateHud();
  });

  collidersBtn.addEventListener('click', () => {
    showColliders = !showColliders;
    colliderGroup.visible = showColliders;
    collidersBtn.classList.toggle('active', showColliders);
    updateColliderOverlayTransforms();
  });

  container.querySelector<HTMLButtonElement>('[data-act="repair"]')!.addEventListener('click', () => {
    performRepairAll();
  });

  playToggleBtn.addEventListener('click', () => {
    if (!activeClipName && availableClips.length > 0) {
      const preferred =
        availableClips.find((c) => /walk/i.test(c.name))?.name ?? availableClips[0].name;
      void applyClipSelection(preferred);
      return;
    }
    isPlaying = !isPlaying;
    syncQuickClipSelect();
    if (activeTab === 'motion') renderPanel();
  });

  container.querySelector<HTMLButtonElement>('[data-act="export-glb"]')!.addEventListener('click', async () => {
    if (!currentModel) return;
    const savedTime = activeAction ? activeAction.time : 0;
    const savedClip = activeClipName;
    if (mixer) mixer.stopAllAction();
    currentModel.skeleton.pose();
    currentModel.root.updateMatrixWorld(true);
    try {
      const exported = await exportParabotGLB(currentModel, {
        exportMode: 'merged',
        animations: availableClips.length > 0 ? availableClips : undefined,
      });
      triggerDownload(exported.glb, `${recipe.id || 'parabot'}.glb`, 'model/gltf-binary');
    } finally {
      if (savedClip) {
        await applyClipSelection(savedClip);
        if (mixer) mixer.setTime(savedTime);
      }
    }
  });

  container.querySelector<HTMLButtonElement>('[data-act="export-json"]')!.addEventListener('click', () => {
    triggerDownload(JSON.stringify(recipe, null, 2) + '\n', `${recipe.id || 'parabot'}.recipe.json`, 'application/json');
  });

  container.querySelector<HTMLButtonElement>('[data-act="save"]')!.addEventListener('click', () => {
    const copy = structuredClone(recipe);
    void options.onSave?.(copy);
    dispatchStudioEvent(container, 'as:save', { recipe: copy });
  });

  // Pointer click picking (distinguishing orbit drag vs crisp click)
  const raycaster = new THREE.Raycaster();
  const pointer = new THREE.Vector2();
  let downX = 0;
  let downY = 0;

  function onPointerDown(ev: PointerEvent): void {
    downX = ev.clientX;
    downY = ev.clientY;
  }

  function onPointerUp(ev: PointerEvent): void {
    if (!currentModel || ev.button !== 0) return;
    if (Math.hypot(ev.clientX - downX, ev.clientY - downY) > 5) return;

    const rect = renderer.domElement.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    pointer.x = ((ev.clientX - rect.left) / rect.width) * 2 - 1;
    pointer.y = -((ev.clientY - rect.top) / rect.height) * 2 + 1;
    raycaster.setFromCamera(pointer, camera);

    const hits = raycaster.intersectObjects(currentModel.skinnedMeshes, false);
    if (hits.length === 0) return;
    const hit = hits[0];
    if (!hit.face) return;

    const sm = hit.object as THREE.SkinnedMesh;
    const pidAttr = sm.geometry.getAttribute('_PARABOT_PART_ID');
    if (!pidAttr) return;
    const hitPartId = Math.round(pidAttr.getX(hit.face.a));
    const part = currentModel.manifest.parts.find((p) => p.partId === hitPartId);
    if (!part) return;

    if (damageMode) {
      performDetach(hitPartId);
    } else {
      selectedSlot = part.slot;
      if (activeTab !== 'slots') {
        activeTab = 'slots';
        container.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach((b) => {
          b.classList.toggle('active', b.dataset.tab === 'slots');
        });
      }
      renderPanel();
      const row = panelEl.querySelector<HTMLElement>(`[data-slot-row="${CSS.escape(part.slot)}"]`);
      row?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  }

  renderer.domElement.addEventListener('pointerdown', onPointerDown);
  renderer.domElement.addEventListener('pointerup', onPointerUp);

  // Resize observer
  function syncSize(): void {
    const w = Math.max(1, stageEl.clientWidth);
    const h = Math.max(1, stageEl.clientHeight);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setSize(w, h, false);
  }
  const ro = new ResizeObserver(syncSize);
  ro.observe(stageEl);
  syncSize();

  // Main animation & debris ballistic tumble/settle loop
  let disposed = false;
  let rafId = 0;
  let lastTs = performance.now();

  function tick(ts: number): void {
    if (disposed) return;
    rafId = requestAnimationFrame(tick);
    const dt = Math.min(0.05, Math.max(0.001, (ts - lastTs) / 1000));
    lastTs = ts;

    if (mixer && isPlaying && activeClipName) {
      mixer.update(dt);
      if (
        currentModel &&
        currentLocomotion &&
        /^(Walk|Limp|Drag_Rear|Crawl)$/i.test(activeClipName)
      ) {
        applyParabotPelvisBias(currentModel, currentLocomotion);
      }
      const scrub = panelEl.querySelector<HTMLInputElement>('[data-role="clip-scrub"]');
      if (scrub && activeAction) {
        const dur = Math.max(1e-4, activeAction.getClip().duration);
        scrub.value = String((activeAction.time % dur) / dur);
      }
    }

    // Step detached debris pieces under gravity with bounce & floor settling on y = 0
    for (const body of activeDebris) {
      stepParabotDebrisBody(body, dt);
    }

    updateColliderOverlayTransforms();
    orbit.update();
    renderer.render(scene, camera);
  }
  rafId = requestAnimationFrame(tick);

  // Optional external kit URL, then initial assembly
  void (async () => {
    if (options.kitUrl) {
      try {
        await loadKitFromUrl(options.kitUrl, catalog);
      } catch (err) {
        statsEl.textContent = `Kit load warning: ${err instanceof Error ? err.message : String(err)}`;
      }
    }
    await rebuildModel({ refitCamera: true });
    if (!disposed) {
      dispatchStudioEvent(container, 'as:ready', { family: recipe.family });
    }
  })();

  return {
    getRecipe() {
      return structuredClone(recipe);
    },
    getValue() {
      return structuredClone(recipe);
    },
    async setRecipe(next: ParabotRecipe) {
      const famChanged = next.family !== recipe.family;
      recipe = structuredClone(next);
      activeClipName = null;
      await rebuildModel({ refitCamera: famChanged });
    },
    async setValue(next: ParabotRecipe) {
      const famChanged = next.family !== recipe.family;
      recipe = structuredClone(next);
      activeClipName = null;
      await rebuildModel({ refitCamera: famChanged });
    },
    async setFamily(fam: ParabotFamilyId) {
      recipe = createDefaultRecipe(fam, catalog, {
        id: fam === 'biped-bot' ? 'parabot-biped-01' : 'parabot-hexapod-01',
        mirrorLR: Boolean(recipe.frame.mirrorLR),
      });
      activeClipName = null;
      await rebuildModel({ refitCamera: true });
    },
    setDamageMode(enabled: boolean) {
      damageMode = enabled;
      damageBtn.classList.toggle('active', damageMode);
      updateHud();
    },
    setColliderOverlay(enabled: boolean) {
      showColliders = enabled;
      colliderGroup.visible = enabled;
      collidersBtn.classList.toggle('active', enabled);
      updateColliderOverlayTransforms();
    },
    detachPart: performDetach,
    repairAll: performRepairAll,
    playClip: applyClipSelection,
    async exportGlb(exportOpts = {}) {
      if (!currentModel) throw new Error('Parabot model not yet assembled');
      if (mixer) mixer.stopAllAction();
      currentModel.skeleton.pose();
      currentModel.root.updateMatrixWorld(true);
      const clips = exportOpts.includeClips
        ? availableClips.length > 0
          ? availableClips
          : await buildBuiltinClipsForParabot(currentModel)
        : undefined;
      const exported = await exportParabotGLB(currentModel, {
        exportMode: exportOpts.mode ?? 'merged',
        animations: clips,
      });
      return exported.glb;
    },
    getCatalog() {
      return catalog;
    },
    async loadKitUrl(url: string) {
      await loadKitFromUrl(url, catalog);
      renderPanel();
    },
    fit() {
      fitCameraForFamily(recipe.family);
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
      renderer.domElement.removeEventListener('pointerup', onPointerUp);
      clearDebris();
      clearColliderOverlay();
      if (currentModel) {
        modelGroup.remove(currentModel.root);
        currentModel.dispose();
        currentModel = null;
      }
      floorGeo.dispose();
      floorMat.dispose();
      camListeners.clear();
      orbit.dispose();
      renderer.dispose();
    },
  };
}

const BaseHTMLElement = (typeof HTMLElement !== 'undefined' ? HTMLElement : class {}) as typeof HTMLElement;

export class AsParabotEditorElement extends BaseHTMLElement {
  static observedAttributes = ['family', 'kit-url'];
  private handle: ParabotEditorHandle | null = null;

  get editor(): ParabotEditorHandle | null {
    return this.handle;
  }

  connectedCallback(): void {
    if (this.handle) return;
    this.classList.add('as-ed-host');
    const famAttr = this.getAttribute('family');
    const family: ParabotFamilyId = famAttr === 'hexapod-bug' ? 'hexapod-bug' : 'biped-bot';
    const kitUrl = this.getAttribute('kit-url') || undefined;
    this.handle = mountParabotEditor(this, { family, kitUrl });
  }

  attributeChangedCallback(name: string, oldVal: string | null, newVal: string | null): void {
    if (!this.handle || oldVal === newVal || !newVal) return;
    if (name === 'family' && (newVal === 'biped-bot' || newVal === 'hexapod-bug')) {
      void this.handle.setFamily(newVal);
    } else if (name === 'kit-url') {
      void this.handle.loadKitUrl(newVal);
    }
  }

  disconnectedCallback(): void {
    this.handle?.dispose();
    this.handle = null;
  }
}

export function defineParabotEditorElement(tagName = 'as-parabot-editor'): void {
  if (typeof customElements !== 'undefined' && !customElements.get(tagName)) {
    customElements.define(tagName, AsParabotEditorElement);
  }
}

export type { ParabotPartDef };
