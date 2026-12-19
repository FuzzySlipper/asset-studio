import * as THREE from 'three';
import {
  extractClothConstraints,
  garmentLayerOrder,
  weldPatternMesh,
} from '@asset-studio/parahuman';
import {
  createWorld,
  probeCapabilities,
  weldSurfaceMesh,
  type CapabilityReport,
  type ClothBody,
  type ClothMaterial,
  type Collider,
  type SpringHandle,
  type StitchHandle,
  type World,
  type WorldDiagnostics,
} from 'nedo-web-sim';
import {
  createThreeBinding,
  createThreeSyncGroup,
  type ThreeBinding,
  type ThreeSyncGroup,
} from 'nedo-web-sim/three';

export type ClothLabFabricId = 'tailored' | 'linen' | 'cotton' | 'wool' | 'leather' | 'silk';
export type ClothLabColliderMode = 'capsule' | 'trimesh' | 'both';

export interface ClothLabFabricPreset {
  id: ClothLabFabricId;
  label: string;
  material: ClothMaterial;
}

/**
 * Physical fabric presets in SI units matching `workers/py/nedo_drape/nedo_drape.py`
 * plus rotation-invariant Rayleigh `strainDamping` from `nedo-web-sim`.
 */
export const CLOTH_LAB_PRESETS: Record<ClothLabFabricId, ClothLabFabricPreset> = {
  tailored: {
    id: 'tailored',
    label: 'Tailored (Heavy Wool/Canvas)',
    material: {
      density: 0.36,
      triKe: 42.0,
      triKa: 84.0,
      edgeKe: 1.0e-3,
      friction: 0.65,
      clothFriction: 0.58,
      dampingRate: 0.85,
      strainDamping: 0.0028,
    },
  },
  linen: {
    id: 'linen',
    label: 'Linen',
    material: {
      density: 0.2,
      triKe: 26.0,
      triKa: 52.0,
      edgeKe: 1.6e-4,
      friction: 0.55,
      clothFriction: 0.5,
      dampingRate: 0.6,
      strainDamping: 0.0018,
    },
  },
  cotton: {
    id: 'cotton',
    label: 'Cotton',
    material: {
      density: 0.18,
      triKe: 22.0,
      triKa: 44.0,
      edgeKe: 1.2e-4,
      friction: 0.55,
      clothFriction: 0.48,
      dampingRate: 0.5,
      strainDamping: 0.0015,
    },
  },
  wool: {
    id: 'wool',
    label: 'Wool',
    material: {
      density: 0.3,
      triKe: 30.0,
      triKa: 60.0,
      edgeKe: 4.2e-4,
      friction: 0.65,
      clothFriction: 0.6,
      dampingRate: 0.75,
      strainDamping: 0.0022,
    },
  },
  leather: {
    id: 'leather',
    label: 'Leather',
    material: {
      density: 0.42,
      triKe: 45.0,
      triKa: 90.0,
      edgeKe: 1.4e-3,
      friction: 0.65,
      clothFriction: 0.55,
      dampingRate: 0.95,
      strainDamping: 0.0032,
    },
  },
  silk: {
    id: 'silk',
    label: 'Silk',
    material: {
      density: 0.11,
      triKe: 18.0,
      triKa: 36.0,
      edgeKe: 3.5e-5,
      friction: 0.35,
      clothFriction: 0.3,
      dampingRate: 0.4,
      strainDamping: 0.0022,
    },
  },
};

export interface ClothLabConfig {
  fabric: ClothLabFabricId;
  strainDamping: number;
  dampingRate: number;
  bodiceSpringStiffness: number;
  bodiceFeatherFrac: number;
  bodyContactRadiusMm: number;
  solverIterations: number;
  fixedHz: 180 | 240 | 300;
  colliderMode: ClothLabColliderMode;
  selfContact: boolean;
  /** Preserve collar/lapel folds & skirt pleat hinges during simulation. */
  preserveFolds: boolean;
  /** Enable point-to-point closure/tie tack stitches & cross-layer shoulder pins. */
  enableTacks: boolean;
  /** Minimum layer-to-layer cloth contact clearance in mm (for multi-layer outfits). */
  layerClearanceMm: number;
  /** Optional garment mesh names explicitly enabled; empty = auto-detect cloth meshes. */
  selectedMeshes: string[];
}

export function defaultClothLabConfig(): ClothLabConfig {
  const base = CLOTH_LAB_PRESETS.tailored.material;
  return {
    fabric: 'tailored',
    strainDamping: base.strainDamping ?? 0.0028,
    dampingRate: base.dampingRate ?? 0.85,
    bodiceSpringStiffness: 120,
    bodiceFeatherFrac: 0.42,
    bodyContactRadiusMm: 5,
    solverIterations: 5,
    fixedHz: 240,
    colliderMode: 'capsule',
    selfContact: true,
    preserveFolds: true,
    enableTacks: true,
    layerClearanceMm: 6,
    selectedMeshes: [],
  };
}

export type GarmentRole = 'top' | 'bottom' | 'cloak' | 'tabard' | 'body' | 'rigid' | 'other';

export function classifyMeshRole(name: string): GarmentRole {
  const n = name.toLowerCase();
  if (n === 'body.skin' || n.includes('body.skin') || n === 'body' || n === 'skin') return 'body';
  if (
    n.includes('belt') ||
    n.includes('boot') ||
    n.includes('shoe') ||
    n.includes('sneaker') ||
    n.includes('pauldron') ||
    n.includes('bracer') ||
    n.includes('helmet') ||
    n.includes('hat') ||
    n.includes('eyewear') ||
    n.includes('glasses') ||
    n.includes('hair') ||
    n.includes('beard') ||
    n.includes('eye') ||
    n.includes('teeth') ||
    n.includes('tongue') ||
    n.includes('cap')
  ) {
    return 'rigid';
  }
  if (n.includes('cloak') || n.includes('cape') || n.includes('poncho')) return 'cloak';
  if (n.includes('tabard') || n.includes('apron')) return 'tabard';
  if (
    n.includes('skirt') ||
    n.includes('kilt') ||
    n.includes('loincloth') ||
    n.includes('shorts') ||
    n.includes('trouser') ||
    n.includes('breeches') ||
    n.includes('pant') ||
    n.includes('bottom')
  ) {
    return 'bottom';
  }
  if (
    n.includes('tunic') ||
    n.includes('robe') ||
    n.includes('shirt') ||
    n.includes('jerkin') ||
    n.includes('coat') ||
    n.includes('waistcoat') ||
    n.includes('dress') ||
    n.includes('top')
  ) {
    return 'top';
  }
  return 'other';
}

export function isDefaultClothMesh(name: string): boolean {
  const role = classifyMeshRole(name);
  return role === 'top' || role === 'bottom' || role === 'cloak' || role === 'tabard';
}

/**
 * Formats equivalent offline `studio pipeline run <asset-dir> cloth-drape` CLI flags
 * from the current interactive Cloth Lab settings.
 */
export function buildNedoDrapeCliCommand(config: ClothLabConfig, assetDir = '<asset-dir>'): string {
  const parts = [
    './bin/studio pipeline run',
    assetDir,
    'cloth-drape',
    `--fabric ${config.fabric}`,
    `--damping ${config.dampingRate.toFixed(2)}`,
    `--strain-damping ${config.strainDamping.toFixed(4)}`,
    `--bodice-spring ${Math.round(config.bodiceSpringStiffness)}`,
    `--layer-clearance-mm ${config.layerClearanceMm.toFixed(1)}`,
    `--iters ${Math.max(4, Math.min(20, config.solverIterations * 2))}`,
  ];
  if (!config.preserveFolds) parts.push('--no-preserve-folds');
  if (!config.enableTacks) parts.push('--tack-stiffness 0');
  return parts.join(' ');
}

interface ActiveGarmentSim {
  name: string;
  role: GarmentRole;
  layerOrder: number;
  sourceMesh: THREE.SkinnedMesh;
  overlayMesh: THREE.Mesh;
  body: ClothBody;
  binding: ThreeBinding;
  renderToSim: Uint32Array;
  simToRender: Uint32Array;
  simVertCount: number;
  weldedSeams: number;
  blockedFoldWelds: number;
  foldHinges: number;
  tackStitches: StitchHandle[];
  pinSimIndices: Uint32Array;
  pinTargetsBuf: Float32Array;
  springSimIndices: Uint32Array;
  springHandles: SpringHandle[];
  springTargetsBuf: Float32Array;
  springBaseWeights: Float32Array;
}

interface CapsuleBoneCollider {
  collider: Collider;
  boneA: THREE.Bone;
  boneB: THREE.Bone;
  restDir: THREE.Vector3;
  radius: number;
}

interface TrimeshBodyCollider {
  collider: Collider;
  sourceMesh: THREE.SkinnedMesh;
  simToRender: Uint32Array;
  posBuf: Float32Array;
}

export interface ClothLabHost {
  scene: THREE.Scene;
  renderer: THREE.WebGLRenderer;
  getSkinnedMeshes: () => THREE.SkinnedMesh[];
  getActiveSkeleton: () => THREE.Skeleton | null;
  onStatus: (msg: string, busy?: boolean) => void;
}

export interface ClothLabSummary {
  active: boolean;
  running: boolean;
  backend: 'webgpu' | 'cpu-ref' | 'none';
  precision: 'fp32' | 'f16' | 'none';
  garmentCount: number;
  simVerts: number;
  weldedSeams: number;
  blockedFoldWelds: number;
  foldHinges: number;
  tackStitches: number;
  springCount: number;
  colliderCount: number;
  webgpuNotice: string | null;
  diagnostics: WorldDiagnostics | null;
}

const _tmpV = new THREE.Vector3();
const _tmpA = new THREE.Vector3();
const _tmpB = new THREE.Vector3();
const _tmpDir = new THREE.Vector3();
const _tmpQ = new THREE.Quaternion();

function extractTriangleIndices(geom: THREE.BufferGeometry): Uint32Array {
  const idx = geom.getIndex();
  if (idx) {
    const out = new Uint32Array(idx.count);
    for (let i = 0; i < idx.count; i++) out[i] = idx.getX(i);
    return out;
  }
  const pos = geom.getAttribute('position');
  const count = pos ? pos.count : 0;
  const out = new Uint32Array(count);
  for (let i = 0; i < count; i++) out[i] = i;
  return out;
}

/**
 * Evaluates current posed world-space vertex positions of a SkinnedMesh into `out`.
 */
function sampleSkinnedWorldPositions(mesh: THREE.SkinnedMesh, out?: Float32Array): Float32Array {
  mesh.updateMatrixWorld(true);
  mesh.skeleton?.update();
  const posAttr = mesh.geometry.getAttribute('position');
  const count = posAttr.count;
  const buf = out && out.length >= count * 3 ? out : new Float32Array(count * 3);
  const mw = mesh.matrixWorld;
  for (let i = 0; i < count; i++) {
    _tmpV.fromBufferAttribute(posAttr, i);
    mesh.applyBoneTransform(i, _tmpV);
    _tmpV.applyMatrix4(mw);
    buf[i * 3] = _tmpV.x;
    buf[i * 3 + 1] = _tmpV.y;
    buf[i * 3 + 2] = _tmpV.z;
  }
  return buf;
}

/**
 * Samples only selected render indices of a SkinnedMesh into packed `out` (zero-alloc hot path).
 */
function sampleSkinnedSubset(
  mesh: THREE.SkinnedMesh,
  simIndices: Uint32Array,
  simToRender: Uint32Array,
  out: Float32Array,
): void {
  mesh.updateMatrixWorld(true);
  mesh.skeleton?.update();
  const posAttr = mesh.geometry.getAttribute('position');
  const mw = mesh.matrixWorld;
  for (let k = 0; k < simIndices.length; k++) {
    const ri = simToRender[simIndices[k]];
    _tmpV.fromBufferAttribute(posAttr, ri);
    mesh.applyBoneTransform(ri, _tmpV);
    _tmpV.applyMatrix4(mw);
    out[k * 3] = _tmpV.x;
    out[k * 3 + 1] = _tmpV.y;
    out[k * 3 + 2] = _tmpV.z;
  }
}

function findBoneByPatterns(bones: THREE.Bone[], patterns: RegExp[]): THREE.Bone | null {
  for (const re of patterns) {
    const hit = bones.find((b) => re.test(b.name));
    if (hit) return hit;
  }
  return null;
}

function makeVisualClothOverlay(source: THREE.SkinnedMesh, initialWorldPos: Float32Array): THREE.Mesh {
  const srcGeom = source.geometry;
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(new Float32Array(initialWorldPos), 3));
  const normalCount = initialWorldPos.length;
  const srcNorm = srcGeom.getAttribute('normal');
  const normArr = new Float32Array(normalCount);
  if (srcNorm && srcNorm.count * 3 === normalCount) {
    for (let i = 0; i < srcNorm.count; i++) {
      normArr[i * 3] = srcNorm.getX(i);
      normArr[i * 3 + 1] = srcNorm.getY(i);
      normArr[i * 3 + 2] = srcNorm.getZ(i);
    }
  }
  geom.setAttribute('normal', new THREE.BufferAttribute(normArr, 3));
  const srcUv = srcGeom.getAttribute('uv');
  if (srcUv) {
    geom.setAttribute('uv', srcUv.clone());
  }
  const srcIdx = srcGeom.getIndex();
  if (srcIdx) {
    geom.setIndex(srcIdx.clone());
  }
  geom.computeVertexNormals();

  const cloneMat = (m: THREE.Material): THREE.Material => {
    const c = m.clone();
    c.side = THREE.DoubleSide;
    return c;
  };
  const mat = Array.isArray(source.material)
    ? source.material.map(cloneMat)
    : cloneMat(source.material);

  const mesh = new THREE.Mesh(geom, mat);
  mesh.name = `nedo_cloth_${source.name}`;
  mesh.castShadow = source.castShadow;
  mesh.receiveShadow = source.receiveShadow;
  mesh.frustumCulled = false;
  return mesh;
}

/**
 * Interactive WebGPU NeDO Cloth Testing Lab embedded inside Motion Studio.
 *
 * Uses `nedo-web-sim` with hard-welded UV-seam topology (`weldSurfaceMesh` + `renderToSim`),
 * graded cubic-feathered `AnimDrive` bodice springs, rotation-invariant Rayleigh `strainDamping`,
 * and synchronized animated skeleton/trimesh colliders (`kinematicInterpolation: true`,
 * `refreshMode: 'dat-exact'`).
 */
export class MotionClothLab {
  private readonly host: ClothLabHost;
  private config: ClothLabConfig = defaultClothLabConfig();
  private capability: CapabilityReport | null = null;
  private capProbed = false;

  private world: World | null = null;
  private syncGroup: ThreeSyncGroup | null = null;
  private overlayGroup: THREE.Group | null = null;
  private garments: ActiveGarmentSim[] = [];
  private capsules: CapsuleBoneCollider[] = [];
  private trimeshBody: TrimeshBodyCollider | null = null;

  private running = false;
  private starting = false;
  private lastDiag: WorldDiagnostics | null = null;
  private diagAccumS = 0;
  private diagInFlight = false;
  private onUpdateCb: (() => void) | null = null;

  constructor(host: ClothLabHost) {
    this.host = host;
  }

  setOnUpdate(cb: (() => void) | null): void {
    this.onUpdateCb = cb;
  }

  getConfig(): ClothLabConfig {
    return { ...this.config, selectedMeshes: [...this.config.selectedMeshes] };
  }

  getCapability(): CapabilityReport | null {
    return this.capability;
  }

  async ensureProbed(): Promise<CapabilityReport> {
    if (!this.capProbed) {
      this.capProbed = true;
      try {
        this.capability = await probeCapabilities();
      } catch {
        this.capability = {
          webgpu: false,
          shaderF16: false,
          maxStorageBuffersPerShaderStage: 0,
          maxBufferSize: 0,
          maxComputeWorkgroupStorageSize: 0,
        };
      }
      this.onUpdateCb?.();
    }
    return this.capability!;
  }

  getWebGpuNotice(): string | null {
    if (!this.capProbed || !this.capability) return null;
    if (this.capability.webgpu) return null;
    const isInsecureHttp =
      typeof window !== 'undefined' &&
      typeof window.isSecureContext === 'boolean' &&
      !window.isSecureContext;
    if (isInsecureHttp) {
      return `WebGPU is disabled by Chrome on insecure HTTP (${window.location.origin}). Open via http://localhost:7860, add this origin to chrome://flags/#unsafely-treat-insecure-origin-as-secure, or use Step 1x (CPU) / Server RX 9070 Drape.`;
    }
    return 'No WebGPU adapter detected in this browser. Auto-loop is paused to avoid freezing the tab — use Step 1x (CPU) or Server RX 9070 Drape.';
  }

  getSummary(): ClothLabSummary {
    let simVerts = 0;
    let weldedSeams = 0;
    let blockedFoldWelds = 0;
    let foldHinges = 0;
    let tackStitches = 0;
    let springCount = 0;
    for (const g of this.garments) {
      simVerts += g.simVertCount;
      weldedSeams += g.weldedSeams;
      blockedFoldWelds += g.blockedFoldWelds;
      foldHinges += g.foldHinges;
      tackStitches += g.tackStitches.length;
      springCount += g.springHandles.length;
    }
    return {
      active: this.world !== null,
      running: this.running,
      backend: this.world ? this.world.backend : 'none',
      precision: this.world ? this.world.precision : 'none',
      garmentCount: this.garments.length,
      simVerts,
      weldedSeams,
      blockedFoldWelds,
      foldHinges,
      tackStitches,
      springCount,
      colliderCount: this.capsules.length + (this.trimeshBody ? 1 : 0) + (this.world ? 1 : 0),
      webgpuNotice: this.getWebGpuNotice(),
      diagnostics: this.lastDiag,
    };
  }

  updateConfig(patch: Partial<ClothLabConfig>): void {
    const prevFabric = this.config.fabric;
    Object.assign(this.config, patch);
    if (patch.fabric && patch.fabric !== prevFabric) {
      const mat = CLOTH_LAB_PRESETS[patch.fabric].material;
      if (patch.strainDamping === undefined) this.config.strainDamping = mat.strainDamping ?? 0.0018;
      if (patch.dampingRate === undefined) this.config.dampingRate = mat.dampingRate ?? 0.6;
    }

    // Apply live material/spring/iteration tweaks without rebuilding GPU topology
    if (this.world && !this.world.isDisposed) {
      const mat = this.resolvedMaterial();
      for (const g of this.garments) {
        g.body.setMaterial(mat);
        if (patch.bodiceSpringStiffness !== undefined) {
          for (let i = 0; i < g.springHandles.length; i++) {
            g.springHandles[i].setStiffness(this.config.bodiceSpringStiffness * g.springBaseWeights[i]);
          }
        }
      }
      if (patch.solverIterations !== undefined) {
        this.world.setSolverIterations(this.config.solverIterations);
      }
    }
    this.onUpdateCb?.();
  }

  private resolvedMaterial(): ClothMaterial {
    const preset = CLOTH_LAB_PRESETS[this.config.fabric].material;
    return {
      ...preset,
      dampingRate: this.config.dampingRate,
      strainDamping: this.config.strainDamping,
    };
  }

  getCandidateMeshes(): Array<{ name: string; role: GarmentRole; verts: number; selected: boolean }> {
    const meshes = this.host.getSkinnedMeshes();
    const explicit = this.config.selectedMeshes.length > 0 ? new Set(this.config.selectedMeshes) : null;
    return meshes
      .filter((m) => (m.geometry.getAttribute('position')?.count ?? 0) > 0)
      .map((m) => {
        const name = m.name || 'unnamed_mesh';
        const role = classifyMeshRole(name);
        const selected = explicit ? explicit.has(name) : isDefaultClothMesh(name);
        return {
          name,
          role,
          verts: m.geometry.getAttribute('position').count,
          selected,
        };
      });
  }

  async start(prerollSteps = 30): Promise<boolean> {
    if (this.starting) return false;
    this.starting = true;
    try {
      this.stop();
      const cap = await this.ensureProbed();
      const meshes = this.host.getSkinnedMeshes();
      if (meshes.length === 0) {
        this.host.onStatus('Cloth Lab: load a Parahuman or rigged GLB first');
        return false;
      }

      const candidates = this.getCandidateMeshes();
      const chosenNames = new Set(candidates.filter((c) => c.selected).map((c) => c.name));
      const clothMeshes = meshes.filter((m) => chosenNames.has(m.name || 'unnamed_mesh'));
      if (clothMeshes.length === 0) {
        this.host.onStatus('Cloth Lab: select at least one garment mesh to simulate');
        return false;
      }

      const useWebGPU = cap.webgpu;
      const backend = useWebGPU ? 'webgpu' : 'cpu-ref';
      this.host.onStatus(
        `Initializing NeDO Cloth Lab (${backend}${cap.shaderF16 ? ' f16' : ''}, ${clothMeshes.length} garment${clothMeshes.length === 1 ? '' : 's'})...`,
        true,
      );

      const contactRadiusM = Math.max(0.002, this.config.bodyContactRadiusMm / 1000);
      const clothContactRadiusM = Math.max(0.002, this.config.layerClearanceMm / 1000);
      const queryRadiusM = Math.max(0.014, Math.max(contactRadiusM, clothContactRadiusM) + 0.006);
      const world = await createWorld({
        backend,
        precision: useWebGPU ? 'auto' : 'fp32',
        fixedDt: 1 / this.config.fixedHz,
        maxSubsteps: 4,
        solverIterations: this.config.solverIterations,
        kinematicInterpolation: true,
        contact: {
          refreshMode: 'dat-exact',
          analyticSurfaceContact: true,
          selfContact: this.config.selfContact,
          bodyContactRadius: contactRadiusM,
          bodyContactStiffness: 1200,
          clothContactRadius: clothContactRadiusM,
          clothContactStiffness: 1400,
          queryRadius: queryRadiusM,
          restExclusionRadius: queryRadiusM + 0.002,
        },
        preloadPipelines: useWebGPU ? ['cloth', 'selfContact', 'analyticSurface'] : undefined,
      });

      this.world = world;
      this.overlayGroup = new THREE.Group();
      this.overlayGroup.name = 'nedo_cloth_lab_overlays';
      this.host.scene.add(this.overlayGroup);

      // Floor collider so cloaks and long skirts never sink below y = 0
      world.addCollider({ type: 'plane', normal: [0, 1, 0], offset: 0, friction: 0.6, label: 'floor' });

      // Locate body mesh for both body-fitted capsule sizing and optional trimesh collider
      const bodyMesh =
        meshes.find((m) => classifyMeshRole(m.name) === 'body') ??
        meshes.find((m) => !chosenNames.has(m.name || 'unnamed_mesh')) ??
        null;
      const bodyWorldPos = bodyMesh ? sampleSkinnedWorldPositions(bodyMesh) : null;

      // Build body-fitted skeleton capsules and/or deforming body trimesh collider
      const skeleton = this.host.getActiveSkeleton();
      if (skeleton && (this.config.colliderMode === 'capsule' || this.config.colliderMode === 'both')) {
        this.buildSkeletonCapsules(world, skeleton, bodyWorldPos, contactRadiusM);
      }
      if ((this.config.colliderMode === 'trimesh' || this.config.colliderMode === 'both') && bodyMesh) {
        this.buildBodyTrimeshCollider(world, bodyMesh, bodyWorldPos ?? undefined);
      }

      const material = this.resolvedMaterial();
      const bindings: ThreeBinding[] = [];

      // Sort garments inner -> outer (`layerOrder` 0..3) so multi-layer contact & cross-layer pins apply cleanly
      const orderedMeshes = clothMeshes
        .slice()
        .sort((a, b) => garmentLayerOrder(a.name) - garmentLayerOrder(b.name));

      for (const sm of orderedMeshes) {
        const role = classifyMeshRole(sm.name);
        const layerOrder = garmentLayerOrder(sm.name);
        const worldPos = sampleSkinnedWorldPositions(sm);
        const rawTris = extractTriangleIndices(sm.geometry);
        const constraints = extractClothConstraints(worldPos, rawTris, sm.name || role);
        const welded = weldPatternMesh(worldPos, rawTris, {
          toleranceM: 0.0005,
          normalMinDot: 0.25,
          seamPairs: constraints.seamPairs,
        });
        const simVertCount = welded.simPositions.length / 3;
        const weldedSeams = welded.weldedSeams;
        const simToRender = welded.simToRender;

        // Compute garment vertical bounds in posed world space
        let yMin = Infinity;
        let yMax = -Infinity;
        for (let v = 0; v < simVertCount; v++) {
          const y = welded.simPositions[v * 3 + 1];
          if (y < yMin) yMin = y;
          if (y > yMax) yMax = y;
        }
        const height = Math.max(0.05, yMax - yMin);

        // Structural top anchor pins (collar/shoulders/waistband)
        const pinBandM = role === 'cloak' || role === 'tabard' ? 0.032 : 0.026;
        const pinList: number[] = [];
        const isPinned = new Uint8Array(simVertCount);
        for (let v = 0; v < simVertCount; v++) {
          const y = welded.simPositions[v * 3 + 1];
          if (y >= yMax - pinBandM) {
            pinList.push(v);
            isPinned[v] = 1;
          }
        }
        if (pinList.length === 0 && simVertCount > 0) {
          pinList.push(0);
          isPinned[0] = 1;
        }
        const pinSimIndices = new Uint32Array(pinList);

        const body = world.addCloth({
          positions: welded.simPositions,
          triangles: welded.simTriangles,
          pinnedVertices: pinSimIndices,
          material,
          selfContact: this.config.selfContact,
          label: sm.name || 'garment',
        });

        // Graded AnimDrive bodice springs + crease-preserving fold/pleat ridge springs
        const springSimList: number[] = [];
        const springWeightList: number[] = [];
        const springHandles: SpringHandle[] = [];
        const springAdded = new Uint8Array(simVertCount);
        const featherHeight = height * Math.max(0.05, Math.min(0.85, this.config.bodiceFeatherFrac));
        const applyBodice = role === 'top' || role === 'tabard' || role === 'bottom';
        if (applyBodice && this.config.bodiceSpringStiffness > 0) {
          const maxSpringsPerGarment = 600;
          const stride = Math.max(1, Math.floor(simVertCount / maxSpringsPerGarment));
          for (let v = 0; v < simVertCount; v += stride) {
            if (isPinned[v]) continue;
            const y = welded.simPositions[v * 3 + 1];
            const distFromTop = yMax - y;
            if (distFromTop <= pinBandM || distFromTop >= featherHeight) continue;
            const u = (distFromTop - pinBandM) / Math.max(1e-4, featherHeight - pinBandM);
            const w = Math.pow(Math.max(0, 1 - u), 3);
            if (w < 0.03) continue;
            const h = world.addSpring({
              body,
              vertexIndex: v,
              target: [
                welded.simPositions[v * 3],
                welded.simPositions[v * 3 + 1],
                welded.simPositions[v * 3 + 2],
              ],
              stiffness: this.config.bodiceSpringStiffness * w,
              maxForce: 4.0,
              damping: 0.25,
            });
            springSimList.push(v);
            springWeightList.push(w);
            springHandles.push(h);
            springAdded[v] = 1;
          }
        }

        // Preserve folded collar/lapel ridges & skirt pleat lines via targeted crease springs
        const foldHinges = this.config.preserveFolds ? constraints.folds.length : 0;
        if (this.config.preserveFolds && constraints.folds.length > 0) {
          const foldVerts = new Set<number>();
          for (const f of constraints.folds) {
            if (f.kind === 'collar' || f.kind === 'lapel') {
              foldVerts.add(welded.renderToSim[f.e0]);
              foldVerts.add(welded.renderToSim[f.e1]);
              foldVerts.add(welded.renderToSim[f.opp0]);
              foldVerts.add(welded.renderToSim[f.opp1]);
            }
          }
          for (const v of foldVerts) {
            if (isPinned[v] || springAdded[v]) continue;
            const w = 0.85;
            const h = world.addSpring({
              body,
              vertexIndex: v,
              target: [
                welded.simPositions[v * 3],
                welded.simPositions[v * 3 + 1],
                welded.simPositions[v * 3 + 2],
              ],
              stiffness: Math.max(85, this.config.bodiceSpringStiffness * w),
              maxForce: 5.0,
              damping: 0.35,
            });
            springSimList.push(v);
            springWeightList.push(w);
            springHandles.push(h);
            springAdded[v] = 1;
          }
        }

        // Native WebGPU/CPU point-to-point tack stitches (fastened waistcoat/apron closures)
        const tackStitches: StitchHandle[] = [];
        if (this.config.enableTacks && constraints.tacks.length > 0) {
          for (const tk of constraints.tacks) {
            const sa = welded.renderToSim[tk.vA];
            const sb = welded.renderToSim[tk.vB];
            if (sa === sb) continue;
            tackStitches.push(
              world.addStitch({
                bodyA: body,
                vertexA: sa,
                bodyB: body,
                edgeVertexB0: sb,
                edgeVertexB1: sb,
                ratio: 0,
                stiffness: tk.stiffness,
              }),
            );
          }
        }

        // Cross-layer shoulder/collar tack stitches coupling outer layer (coat/waistcoat/tabard) to inner layer (top)
        if (this.config.enableTacks && layerOrder >= 2) {
          const innerTop = this.garments.find((g) => g.layerOrder === 1);
          if (innerTop) {
            const innerPos = sampleSkinnedWorldPositions(innerTop.sourceMesh);
            let addedCross = 0;
            for (let v = 0; v < simVertCount && addedCross < 12; v += Math.max(1, Math.floor(simVertCount / 80))) {
              if (isPinned[v]) continue;
              const py = welded.simPositions[v * 3 + 1];
              if (py < yMax - 0.14 || py > yMax - pinBandM) continue;
              const px = welded.simPositions[v * 3];
              const pz = welded.simPositions[v * 3 + 2];
              let bestIn = -1;
              let bestD2 = 0.032 * 0.032;
              for (let iv = 0; iv < innerTop.simVertCount; iv++) {
                const ri = innerTop.simToRender[iv];
                const dx = innerPos[ri * 3] - px;
                const dy = innerPos[ri * 3 + 1] - py;
                const dz = innerPos[ri * 3 + 2] - pz;
                const d2 = dx * dx + dy * dy + dz * dz;
                if (d2 < bestD2) {
                  bestD2 = d2;
                  bestIn = iv;
                }
              }
              if (bestIn >= 0) {
                tackStitches.push(
                  world.addStitch({
                    bodyA: body,
                    vertexA: v,
                    bodyB: innerTop.body,
                    edgeVertexB0: bestIn,
                    edgeVertexB1: bestIn,
                    ratio: 0,
                    stiffness: 220,
                  }),
                );
                addedCross++;
              }
            }
          }
        }

        const overlayMesh = makeVisualClothOverlay(sm, worldPos);
        this.overlayGroup.add(overlayMesh);
        sm.visible = false;

        const binding = createThreeBinding({
          renderer: this.host.renderer,
          world,
          body,
          mesh: overlayMesh,
          renderToSim: welded.renderToSim,
          syncNormals: true,
        });
        bindings.push(binding);

        this.garments.push({
          name: sm.name || 'garment',
          role,
          layerOrder,
          sourceMesh: sm,
          overlayMesh,
          body,
          binding,
          renderToSim: welded.renderToSim,
          simToRender,
          simVertCount,
          weldedSeams,
          blockedFoldWelds: welded.blockedFoldWelds,
          foldHinges,
          tackStitches,
          pinSimIndices,
          pinTargetsBuf: new Float32Array(pinSimIndices.length * 3),
          springSimIndices: new Uint32Array(springSimList),
          springHandles,
          springTargetsBuf: new Float32Array(springSimList.length * 3),
          springBaseWeights: new Float32Array(springWeightList),
        });
      }

      this.syncGroup = createThreeSyncGroup({
        renderer: this.host.renderer,
        world,
        bindings,
      });

      world.on('nanDetected', () => {
        this.host.onStatus('Cloth Lab: NaN detected — hit Reset or raise damping');
      });

      // Teleport colliders/pins to exact initial pose & optional settle preroll
      this.syncKinematics(true);
      if (prerollSteps > 0) {
        // On cpu-ref, run only 1 safe step on startup so high-res outfits never freeze the UI thread
        const steps = useWebGPU ? prerollSteps : Math.min(prerollSteps, 1);
        this.syncGroup.stepAndSync(steps);
      }

      // Only auto-run continuous rAF stepping on WebGPU; on cpu-ref stay paused for explicit Step 1x
      this.running = useWebGPU;
      this.diagAccumS = 0.5;
      const sum = this.getSummary();
      this.host.onStatus(
        useWebGPU
          ? `NeDO Cloth Lab active (${sum.backend}/${sum.precision}): ${sum.garmentCount} garments, ${sum.simVerts} sim verts, ${sum.weldedSeams} seams welded, ${sum.springCount} bodice springs`
          : `NeDO Cloth Lab ready in CPU-Ref mode (paused to avoid lag — click Step 1x, or open on localhost/WebGPU for 60fps)`,
      );
      this.onUpdateCb?.();
      return true;
    } catch (err) {
      this.stop();
      this.host.onStatus(
        `NeDO Cloth Lab failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    } finally {
      this.starting = false;
    }
  }

  private buildSkeletonCapsules(
    world: World,
    skeleton: THREE.Skeleton,
    bodyWorldPos: Float32Array | null,
    contactRadiusM: number,
  ): void {
    const bones = skeleton.bones;
    const chains: Array<{ a: RegExp[]; b: RegExp[]; radius: number; minRadius: number; maxProbe: number; label: string }> = [
      {
        label: 'pelvis_spine',
        a: [/^pelvis$/i, /^hips$/i, /mixamorig.*hips/i],
        b: [/^spine_02$/i, /^spine_01$/i, /^spine01$/i, /^spine1$/i, /^spine$/i],
        radius: 0.115,
        minRadius: 0.065,
        maxProbe: 0.22,
      },
      {
        label: 'torso_chest',
        a: [/^spine_02$/i, /^spine_01$/i, /^spine01$/i, /^spine1$/i],
        b: [/^spine_03$/i, /^spine03$/i, /^spine2$/i, /^chest$/i, /^neck_01$/i, /^neck$/i],
        radius: 0.12,
        minRadius: 0.072,
        maxProbe: 0.24,
      },
      {
        label: 'neck_head',
        a: [/^neck_01$/i, /^neck$/i],
        b: [/^head$/i],
        radius: 0.08,
        minRadius: 0.048,
        maxProbe: 0.14,
      },
      {
        label: 'upperarm_l',
        a: [/^upperarm_l$/i, /^upperarm\.l$/i, /leftarm$/i],
        b: [/^lowerarm_l$/i, /^lowerarm\.l$/i, /leftforearm$/i],
        radius: 0.045,
        minRadius: 0.032,
        maxProbe: 0.09,
      },
      {
        label: 'upperarm_r',
        a: [/^upperarm_r$/i, /^upperarm\.r$/i, /rightarm$/i],
        b: [/^lowerarm_r$/i, /^lowerarm\.r$/i, /rightforearm$/i],
        radius: 0.045,
        minRadius: 0.032,
        maxProbe: 0.09,
      },
      {
        label: 'forearm_l',
        a: [/^lowerarm_l$/i, /^lowerarm\.l$/i, /leftforearm$/i],
        b: [/^hand_l$/i, /^wrist\.l$/i, /lefthand$/i],
        radius: 0.036,
        minRadius: 0.024,
        maxProbe: 0.075,
      },
      {
        label: 'forearm_r',
        a: [/^lowerarm_r$/i, /^lowerarm\.r$/i, /rightforearm$/i],
        b: [/^hand_r$/i, /^wrist\.r$/i, /righthand$/i],
        radius: 0.036,
        minRadius: 0.024,
        maxProbe: 0.075,
      },
      {
        label: 'thigh_l',
        a: [/^thigh_l$/i, /^thigh\.l$/i, /leftupleg$/i],
        b: [/^calf_l$/i, /^shin\.l$/i, /leftleg$/i],
        radius: 0.068,
        minRadius: 0.048,
        maxProbe: 0.13,
      },
      {
        label: 'thigh_r',
        a: [/^thigh_r$/i, /^thigh\.r$/i, /rightupleg$/i],
        b: [/^calf_r$/i, /^shin\.r$/i, /rightleg$/i],
        radius: 0.068,
        minRadius: 0.048,
        maxProbe: 0.13,
      },
      {
        label: 'calf_l',
        a: [/^calf_l$/i, /^shin\.l$/i, /leftleg$/i],
        b: [/^foot_l$/i, /^foot\.l$/i, /leftfoot$/i],
        radius: 0.048,
        minRadius: 0.034,
        maxProbe: 0.1,
      },
      {
        label: 'calf_r',
        a: [/^calf_r$/i, /^shin\.r$/i, /rightleg$/i],
        b: [/^foot_r$/i, /^foot\.r$/i, /rightfoot$/i],
        radius: 0.048,
        minRadius: 0.034,
        maxProbe: 0.1,
      },
    ];

    for (const c of chains) {
      const boneA = findBoneByPatterns(bones, c.a);
      const boneB = findBoneByPatterns(bones, c.b);
      if (!boneA || !boneB || boneA === boneB) continue;
      boneA.updateWorldMatrix(true, false);
      boneB.updateWorldMatrix(true, false);
      boneA.getWorldPosition(_tmpA);
      boneB.getWorldPosition(_tmpB);
      const len = _tmpA.distanceTo(_tmpB);
      if (len < 0.02) continue;

      const restDir = _tmpB.clone().sub(_tmpA).normalize();
      let radius = c.radius;
      if (bodyWorldPos && bodyWorldPos.length >= 9) {
        // Fit capsule radius to the character's actual body.skin tightest semi-axis (p10 radial distance)
        // minus bodyContactRadius + 4mm clearance so slim waists/hips/arms NEVER blow cloth outward on frame 1!
        const dists: number[] = [];
        const ax = _tmpA.x, ay = _tmpA.y, az = _tmpA.z;
        const dx = restDir.x, dy = restDir.y, dz = restDir.z;
        const maxP2 = c.maxProbe * c.maxProbe;
        const nv = bodyWorldPos.length / 3;
        const stride = Math.max(1, Math.floor(nv / 3500));
        for (let i = 0; i < nv; i += stride) {
          const px = bodyWorldPos[i * 3] - ax;
          const py = bodyWorldPos[i * 3 + 1] - ay;
          const pz = bodyWorldPos[i * 3 + 2] - az;
          const proj = px * dx + py * dy + pz * dz;
          if (proj < len * 0.12 || proj > len * 0.88) continue;
          const rx = px - proj * dx;
          const ry = py - proj * dy;
          const rz = pz - proj * dz;
          const r2 = rx * rx + ry * ry + rz * rz;
          if (r2 > 1e-6 && r2 < maxP2) {
            dists.push(Math.sqrt(r2));
          }
        }
        if (dists.length >= 12) {
          dists.sort((u, v) => u - v);
          const p25 = dists[Math.floor(dists.length * 0.25)];
          radius = Math.max(c.minRadius, Math.min(c.radius, p25 - contactRadiusM - 0.004));
        }
      }

      const collider = world.addCollider({
        type: 'capsule',
        a: [_tmpA.x, _tmpA.y, _tmpA.z],
        b: [_tmpB.x, _tmpB.y, _tmpB.z],
        radius,
        friction: 0.55,
        label: c.label,
      });
      this.capsules.push({ collider, boneA, boneB, restDir, radius });
    }
  }

  private buildBodyTrimeshCollider(
    world: World,
    bodyMesh: THREE.SkinnedMesh,
    precomputedWorldPos?: Float32Array,
  ): void {
    const rawPos = precomputedWorldPos ?? sampleSkinnedWorldPositions(bodyMesh);
    const rawTris = extractTriangleIndices(bodyMesh.geometry);
    const welded = weldSurfaceMesh(rawPos, rawTris, 1e-4);
    const simVertCount = welded.simPositions.length / 3;
    const simToRender = new Uint32Array(simVertCount);
    simToRender.fill(0xffffffff);
    for (let r = 0; r < welded.renderToSim.length; r++) {
      const s = welded.renderToSim[r];
      if (simToRender[s] === 0xffffffff) simToRender[s] = r;
    }
    const collider = world.addCollider({
      type: 'trimesh',
      positions: welded.simPositions,
      indices: welded.simTriangles,
      friction: 0.55,
      maxQueryDist: 0.05,
      label: bodyMesh.name || 'body_trimesh',
    });
    this.trimeshBody = {
      collider,
      sourceMesh: bodyMesh,
      simToRender,
      posBuf: new Float32Array(simVertCount * 3),
    };
  }

  private syncKinematics(teleport: boolean): void {
    if (!this.world) return;
    const opts = teleport ? { teleport: true } : undefined;

    // 1. Update skeleton capsules using (midpoint, deltaQuat) per GUIDE.md Mistake #1
    for (const cap of this.capsules) {
      cap.boneA.updateWorldMatrix(true, false);
      cap.boneB.updateWorldMatrix(true, false);
      cap.boneA.getWorldPosition(_tmpA);
      cap.boneB.getWorldPosition(_tmpB);
      _tmpDir.copy(_tmpB).sub(_tmpA);
      const len = _tmpDir.length();
      if (len < 1e-5) continue;
      _tmpDir.multiplyScalar(1 / len);
      _tmpQ.setFromUnitVectors(cap.restDir, _tmpDir);
      cap.collider.setTransform(
        [0.5 * (_tmpA.x + _tmpB.x), 0.5 * (_tmpA.y + _tmpB.y), 0.5 * (_tmpA.z + _tmpB.z)],
        [_tmpQ.x, _tmpQ.y, _tmpQ.z, _tmpQ.w],
        opts,
      );
    }

    // 2. Update deforming body trimesh collider if enabled
    if (this.trimeshBody && this.trimeshBody.collider.updateMeshPositions) {
      const mesh = this.trimeshBody.sourceMesh;
      mesh.updateMatrixWorld(true);
      mesh.skeleton?.update();
      const posAttr = mesh.geometry.getAttribute('position');
      const mw = mesh.matrixWorld;
      const buf = this.trimeshBody.posBuf;
      const map = this.trimeshBody.simToRender;
      for (let s = 0; s < map.length; s++) {
        const ri = map[s];
        _tmpV.fromBufferAttribute(posAttr, ri);
        mesh.applyBoneTransform(ri, _tmpV);
        _tmpV.applyMatrix4(mw);
        buf[s * 3] = _tmpV.x;
        buf[s * 3 + 1] = _tmpV.y;
        buf[s * 3 + 2] = _tmpV.z;
      }
      this.trimeshBody.collider.updateMeshPositions(buf);
    }

    // 3. Update pinned vertex rings & AnimDrive bodice springs from live LBS pose
    for (const g of this.garments) {
      if (g.pinSimIndices.length > 0) {
        sampleSkinnedSubset(g.sourceMesh, g.pinSimIndices, g.simToRender, g.pinTargetsBuf);
        g.body.setPinTargets(g.pinSimIndices, g.pinTargetsBuf, opts);
      }
      if (g.springHandles.length > 0) {
        sampleSkinnedSubset(g.sourceMesh, g.springSimIndices, g.simToRender, g.springTargetsBuf);
        this.world.setSpringTargets(g.springHandles, g.springTargetsBuf, opts);
      }
    }
  }

  setRunning(run: boolean): void {
    this.running = run;
    this.onUpdateCb?.();
  }

  preroll(steps = 40): void {
    if (!this.world || !this.syncGroup) return;
    this.syncKinematics(true);
    const n = this.world.backend === 'webgpu' ? steps : Math.min(steps, 3);
    this.syncGroup.stepAndSync(n);
    void this.world
      .readDiagnostics()
      .then((d) => {
        this.lastDiag = d;
        this.onUpdateCb?.();
      })
      .catch(() => {});
    this.onUpdateCb?.();
  }

  stepOnce(substeps = 1): void {
    if (!this.world || !this.syncGroup) return;
    this.syncKinematics(false);
    this.syncGroup.stepAndSync(Math.max(1, substeps));
    void this.world
      .readDiagnostics()
      .then((d) => {
        this.lastDiag = d;
        this.onUpdateCb?.();
      })
      .catch(() => {});
    this.onUpdateCb?.();
  }

  resetToCurrentPose(): void {
    if (!this.world || !this.syncGroup) return;
    for (const g of this.garments) {
      const worldPos = sampleSkinnedWorldPositions(g.sourceMesh);
      const resetSim = new Float32Array(g.simVertCount * 3);
      for (let s = 0; s < g.simVertCount; s++) {
        const r = g.simToRender[s];
        resetSim[s * 3] = worldPos[r * 3];
        resetSim[s * 3 + 1] = worldPos[r * 3 + 1];
        resetSim[s * 3 + 2] = worldPos[r * 3 + 2];
      }
      g.body.reset(resetSim);
    }
    this.syncKinematics(true);
    this.syncGroup.sync();
    this.onUpdateCb?.();
  }

  /** Called once per animation frame inside Motion Editor's render loop (after mixer.update). */
  tick(dt: number): void {
    if (!this.world || !this.syncGroup || !this.running || this.world.isDisposed) return;
    this.syncKinematics(false);
    const clampedDt = Math.min(Math.max(dt, 1 / 240), 1 / 30);
    this.syncGroup.advanceAndSync(clampedDt);

    this.diagAccumS += dt;
    if (this.diagAccumS >= 0.45 && !this.diagInFlight) {
      this.diagAccumS = 0;
      this.diagInFlight = true;
      const w = this.world;
      void w
        .readDiagnostics()
        .then((d) => {
          if (this.world === w) {
            this.lastDiag = d;
            this.onUpdateCb?.();
          }
        })
        .catch(() => {})
        .finally(() => {
          this.diagInFlight = false;
        });
    }
  }

  stop(): void {
    this.running = false;
    for (const g of this.garments) {
      g.sourceMesh.visible = true;
      g.binding.dispose();
      g.overlayMesh.geometry.dispose();
      const mat = g.overlayMesh.material;
      if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
      else mat.dispose();
    }
    this.garments = [];
    this.capsules = [];
    this.trimeshBody = null;
    if (this.syncGroup) {
      this.syncGroup.dispose();
      this.syncGroup = null;
    }
    if (this.overlayGroup) {
      this.host.scene.remove(this.overlayGroup);
      this.overlayGroup = null;
    }
    if (this.world) {
      this.world.dispose();
      this.world = null;
    }
    this.lastDiag = null;
    this.onUpdateCb?.();
  }

  dispose(): void {
    this.stop();
    this.onUpdateCb = null;
  }
}

function escapeHtmlAttr(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export interface ClothLabPanelOptions {
  /** Optional preset picker shown when host has no Styled Parahuman loaded (Motion Studio). */
  presets?: Array<{ id: string; name: string }>;
  activePresetId?: string;
  showLoadStyledPreset?: boolean;
  onLoadStyledPreset?: (presetId: string) => void;
  /** Optional gentle sway animation toggle (Parahuman Studio). */
  swayEnabled?: boolean;
  onToggleSway?: (enabled: boolean) => void;
  /** Optional server-side RX 9070 GPU NeDO drape runner (Parahuman Studio when editing a saved character). */
  serverDrapeLabel?: string;
  serverDrapeBusy?: boolean;
  onRunServerDrape?: (cfg: ClothLabConfig) => void;
  onStatus: (msg: string) => void;
}

/**
 * Shared interactive sidebar UI for `MotionClothLab`, mounted inside both
 * Motion Studio (`Cloth Lab` tab) and Parahuman Editor (`Cloth Lab` tab).
 */
export function renderClothLabPanel(
  containerEl: HTMLElement,
  clothLab: MotionClothLab,
  opts: ClothLabPanelOptions,
): void {
  const cap = clothLab.getCapability();
  const cfg = clothLab.getConfig();
  const sum = clothLab.getSummary();
  const candidates = clothLab.getCandidateMeshes();
  const cliCmd = buildNedoDrapeCliCommand(cfg);
  const diag = sum.diagnostics;

  const webgpuBadge = !cap
    ? '<span class="as-ed-meta">Probing WebGPU…</span>'
    : cap.webgpu
      ? `<span class="as-ed-meta" style="color:#4ade80">WebGPU Ready${cap.shaderF16 ? ' (f16)' : ' (fp32)'}</span>`
      : '<span class="as-ed-meta" style="color:#fbbf24">CPU-Ref Mode</span>';

  const noticeHtml = sum.webgpuNotice
    ? `<div style="margin-top:6px;padding:6px 8px;border:1px solid #92400e;border-radius:4px;background:rgba(245,158,11,0.12);color:#fde68a;font-size:11px;line-height:1.4">${escapeHtmlAttr(sum.webgpuNotice)}</div>`
    : '';

  const fabricOptions = Object.values(CLOTH_LAB_PRESETS)
    .map(
      (p) =>
        `<option value="${p.id}" ${cfg.fabric === p.id ? 'selected' : ''}>${escapeHtmlAttr(p.label)}</option>`,
    )
    .join('');

  const presetPickerHtml =
    opts.showLoadStyledPreset && opts.presets && opts.presets.length > 0
      ? `
        <div style="display:flex;gap:4px;margin-top:6px">
          <select class="as-ed-select" data-act="cloth-para-preset" style="flex:1">
            ${opts.presets
              .map(
                (p) =>
                  `<option value="${escapeHtmlAttr(p.id)}" ${p.id === opts.activePresetId ? 'selected' : ''}>${escapeHtmlAttr(p.name)}</option>`,
              )
              .join('')}
          </select>
          <button type="button" class="as-ed-btn" data-act="cloth-load-para">Load Styled</button>
        </div>`
      : '';

  const serverDrapeHtml = opts.onRunServerDrape
    ? `
      <div class="as-motion-section" style="margin-top:8px">
        <h4>Server GPU Drape (RX 9070)</h4>
        <div class="as-ed-meta" style="font-size:11px">
          Runs upgraded <code>nedo_drape.py</code> on the server RX 9070 GPU with the exact fabric, strain damping, and bodice spring settings below.
        </div>
        <button type="button" class="as-ed-btn active" data-act="cloth-server-drape" ${opts.serverDrapeBusy ? 'disabled' : ''} style="margin-top:4px;width:100%">
          ${opts.serverDrapeBusy ? 'Running RX 9070 NeDO Drape…' : escapeHtmlAttr(opts.serverDrapeLabel || '▶ Run Server GPU NeDO Drape')}
        </button>
      </div>`
    : '';

  const swayHtml = opts.onToggleSway
    ? `
      <label class="as-ed-inline" style="margin-top:4px" title="Gently sway pelvis & spine so you can inspect live cloth motion right inside Parahuman Studio">
        <input type="checkbox" data-act="cloth-sway" ${opts.swayEnabled ? 'checked' : ''} />
        Live Sway Motion Test
      </label>`
    : '';

  const meshChecks =
    candidates.length === 0
      ? '<div class="as-ed-meta">No skinned garment meshes found. Switch surface to Styled and equip a top/bottom/cloak.</div>'
      : candidates
          .map(
            (c) => `
              <label class="as-ed-inline" style="justify-content:space-between;width:100%">
                <span style="display:inline-flex;align-items:center;gap:6px;min-width:0">
                  <input type="checkbox" data-cloth-mesh="${escapeHtmlAttr(c.name)}" ${c.selected ? 'checked' : ''} />
                  <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtmlAttr(c.name)}</span>
                </span>
                <span class="as-ed-meta" style="font-size:10px">${c.role} · ${c.verts}v</span>
              </label>`,
          )
          .join('');

  const diagHtml = sum.active
    ? `
      <div class="as-motion-section">
        <h4>Live Telemetry</h4>
        <div class="as-ed-meta" style="font-family:monospace;font-size:11px;line-height:1.5">
          backend: ${sum.backend} (${sum.precision})<br/>
          garments: ${sum.garmentCount} · simVerts: ${sum.simVerts} · weldedSeams: ${sum.weldedSeams} (blockedFolds: ${sum.blockedFoldWelds})<br/>
          folds: ${sum.foldHinges} · tackStitches: ${sum.tackStitches} · bodiceSprings: ${sum.springCount} · colliders: ${sum.colliderCount}<br/>
          ${
            diag
              ? `encode: ${diag.lastEncodeMs.toFixed(2)}ms · maxSpeed: ${diag.maxSpeed.toFixed(2)} m/s<br/>VT/EE: ${diag.activeVtPairs}/${diag.activeEePairs} · NaN: ${diag.nanDetected ? 'YES' : 'no'} · overflow: ${diag.vtOverflow + diag.eeOverflow}`
              : 'ready — click Step 1x or wait for first sample…'
          }
        </div>
      </div>`
    : '';

  containerEl.innerHTML = `
    <div class="as-motion-section">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:6px">
        <h4 style="margin:0">NeDO WebGPU Cloth Lab</h4>
        ${webgpuBadge}
      </div>
      <div class="as-ed-meta" style="font-size:11px">
        Live NeDO neural cloth testing lab (hard-welded UV seams, body-fitted colliders, graded AnimDrive bodice springs, Rayleigh strain damping).
      </div>
      ${noticeHtml}
      ${presetPickerHtml}
      <div style="display:flex;flex-wrap:wrap;gap:4px;margin-top:6px">
        <button type="button" class="as-ed-btn ${sum.active ? '' : 'active'}" data-act="cloth-start">
          ${sum.active ? '↻ Rebuild Sim' : '▶ Start Cloth Sim'}
        </button>
        ${
          sum.active
            ? `
          <button type="button" class="as-ed-btn ${sum.running ? 'active' : ''}" data-act="cloth-toggle-run">
            ${sum.running ? 'Pause Sim' : 'Resume Sim'}
          </button>
          <button type="button" class="as-ed-btn" data-act="cloth-step-1" title="Advance 1 substep (safe on CPU-Ref)">Step 1x</button>
          <button type="button" class="as-ed-btn" data-act="cloth-preroll" title="Run settle substeps">Preroll</button>
          <button type="button" class="as-ed-btn" data-act="cloth-reset" title="Reset cloth to current posed mesh">Reset</button>
          <button type="button" class="as-ed-btn" data-act="cloth-stop" title="Stop sim and restore skinned garments">Stop</button>`
            : ''
        }
      </div>
      ${swayHtml}
    </div>

    ${serverDrapeHtml}

    <div class="as-motion-section">
      <h4>Fabric &amp; Damping (Live)</h4>
      <label class="as-ed-meta">Fabric Preset</label>
      <select class="as-ed-select" data-act="cloth-fabric">${fabricOptions}</select>

      <label class="as-ed-meta" style="display:flex;justify-content:space-between">
        <span>Strain Damping (Rayleigh)</span>
        <span>${cfg.strainDamping.toFixed(4)} s</span>
      </label>
      <input type="range" min="0" max="0.006" step="0.0001" value="${cfg.strainDamping}" data-act="cloth-strain-damp" />

      <label class="as-ed-meta" style="display:flex;justify-content:space-between">
        <span>Velocity Damping</span>
        <span>${cfg.dampingRate.toFixed(2)} /s</span>
      </label>
      <input type="range" min="0.05" max="2.5" step="0.05" value="${cfg.dampingRate}" data-act="cloth-vel-damp" />

      <label class="as-ed-meta" style="display:flex;justify-content:space-between">
        <span>Bodice Spring (AnimDrive)</span>
        <span>${Math.round(cfg.bodiceSpringStiffness)} N/m</span>
      </label>
      <input type="range" min="0" max="260" step="5" value="${cfg.bodiceSpringStiffness}" data-act="cloth-bodice-k" />

      <label class="as-ed-meta" style="display:flex;justify-content:space-between">
        <span>Bodice Feather Zone (top %)</span>
        <span>${Math.round(cfg.bodiceFeatherFrac * 100)}%</span>
      </label>
      <input type="range" min="0.1" max="0.8" step="0.02" value="${cfg.bodiceFeatherFrac}" data-act="cloth-bodice-frac" />
    </div>

    <div class="as-motion-section">
      <h4>Solver &amp; Colliders (Apply on Start/Rebuild)</h4>
      <label class="as-ed-meta">Body Collider Mode</label>
      <select class="as-ed-select" data-act="cloth-collider-mode">
        <option value="capsule" ${cfg.colliderMode === 'capsule' ? 'selected' : ''}>Body-Fitted Capsules (fast, animated)</option>
        <option value="trimesh" ${cfg.colliderMode === 'trimesh' ? 'selected' : ''}>Body Trimesh BVH (exact skin)</option>
        <option value="both" ${cfg.colliderMode === 'both' ? 'selected' : ''}>Both Capsules + Trimesh</option>
      </select>

      <div style="display:flex;gap:6px;align-items:center">
        <div style="flex:1">
          <label class="as-ed-meta">Contact Gap (${cfg.bodyContactRadiusMm}mm)</label>
          <input type="range" min="2" max="14" step="1" value="${cfg.bodyContactRadiusMm}" data-act="cloth-contact-mm" />
        </div>
        <div style="width:84px">
          <label class="as-ed-meta">Rate</label>
          <select class="as-ed-select" data-act="cloth-hz">
            <option value="180" ${cfg.fixedHz === 180 ? 'selected' : ''}>180 Hz</option>
            <option value="240" ${cfg.fixedHz === 240 ? 'selected' : ''}>240 Hz</option>
            <option value="300" ${cfg.fixedHz === 300 ? 'selected' : ''}>300 Hz</option>
          </select>
        </div>
      </div>

      <label class="as-ed-meta" style="display:flex;justify-content:space-between">
        <span>NeDO Iterations / Substep</span>
        <span>${cfg.solverIterations}</span>
      </label>
      <input type="range" min="3" max="8" step="1" value="${cfg.solverIterations}" data-act="cloth-iters" />

      <label class="as-ed-inline">
        <input type="checkbox" data-act="cloth-self-contact" ${cfg.selfContact ? 'checked' : ''} />
        Self &amp; Multi-Layer Contact (DAT)
      </label>
      <label class="as-ed-inline">
        <input type="checkbox" data-act="cloth-preserve-folds" ${cfg.preserveFolds ? 'checked' : ''} />
        Preserve Collar/Lapel Folds &amp; Skirt Pleats
      </label>
      <label class="as-ed-inline">
        <input type="checkbox" data-act="cloth-enable-tacks" ${cfg.enableTacks ? 'checked' : ''} />
        Closure Tacks &amp; Multi-Layer Shoulder Pins
      </label>
      <label class="as-ed-meta" style="display:flex;justify-content:space-between">
        <span>Layer-to-Layer Clearance</span>
        <span>${cfg.layerClearanceMm.toFixed(1)} mm</span>
      </label>
      <input type="range" min="2" max="14" step="0.5" value="${cfg.layerClearanceMm}" data-act="cloth-layer-mm" />
    </div>

    <div class="as-motion-section">
      <h4>Garment Meshes (${candidates.filter((c) => c.selected).length}/${candidates.length})</h4>
      <div class="as-motion-list" style="max-height:140px">${meshChecks}</div>
    </div>

    ${diagHtml}

    <div class="as-motion-section">
      <h4>Transfer to Offline <code>nedo_drape</code></h4>
      <code style="display:block;font-size:10.5px;padding:6px;background:#0b101a;border-radius:4px;word-break:break-all;color:#cbd5e1">${escapeHtmlAttr(cliCmd)}</code>
      <button type="button" class="as-ed-btn" data-act="cloth-copy-cli" style="margin-top:4px">Copy CLI Flags</button>
    </div>
  `;

  containerEl.querySelector('[data-act="cloth-load-para"]')?.addEventListener('click', () => {
    const sel =
      containerEl.querySelector<HTMLSelectElement>('[data-act="cloth-para-preset"]')?.value ??
      opts.activePresetId ??
      '';
    if (sel) opts.onLoadStyledPreset?.(sel);
  });
  containerEl.querySelector('[data-act="cloth-start"]')?.addEventListener('click', () => {
    void clothLab.start(30);
  });
  containerEl.querySelector('[data-act="cloth-toggle-run"]')?.addEventListener('click', () => {
    clothLab.setRunning(!clothLab.getSummary().running);
  });
  containerEl.querySelector('[data-act="cloth-step-1"]')?.addEventListener('click', () => {
    clothLab.stepOnce(1);
  });
  containerEl.querySelector('[data-act="cloth-preroll"]')?.addEventListener('click', () => {
    clothLab.preroll(40);
  });
  containerEl.querySelector('[data-act="cloth-reset"]')?.addEventListener('click', () => {
    clothLab.resetToCurrentPose();
  });
  containerEl.querySelector('[data-act="cloth-stop"]')?.addEventListener('click', () => {
    clothLab.stop();
    opts.onStatus('NeDO Cloth Lab stopped (restored skinned garments)');
  });
  containerEl.querySelector<HTMLInputElement>('[data-act="cloth-sway"]')?.addEventListener('change', (ev) => {
    opts.onToggleSway?.((ev.target as HTMLInputElement).checked);
  });
  containerEl.querySelector('[data-act="cloth-server-drape"]')?.addEventListener('click', () => {
    opts.onRunServerDrape?.(clothLab.getConfig());
  });
  containerEl.querySelector<HTMLSelectElement>('[data-act="cloth-fabric"]')?.addEventListener('change', (ev) => {
    clothLab.updateConfig({ fabric: (ev.target as HTMLSelectElement).value as ClothLabFabricId });
  });
  containerEl.querySelector<HTMLInputElement>('[data-act="cloth-strain-damp"]')?.addEventListener('input', (ev) => {
    clothLab.updateConfig({ strainDamping: Number((ev.target as HTMLInputElement).value) });
  });
  containerEl.querySelector<HTMLInputElement>('[data-act="cloth-vel-damp"]')?.addEventListener('input', (ev) => {
    clothLab.updateConfig({ dampingRate: Number((ev.target as HTMLInputElement).value) });
  });
  containerEl.querySelector<HTMLInputElement>('[data-act="cloth-bodice-k"]')?.addEventListener('input', (ev) => {
    clothLab.updateConfig({ bodiceSpringStiffness: Number((ev.target as HTMLInputElement).value) });
  });
  containerEl.querySelector<HTMLInputElement>('[data-act="cloth-bodice-frac"]')?.addEventListener('input', (ev) => {
    clothLab.updateConfig({ bodiceFeatherFrac: Number((ev.target as HTMLInputElement).value) });
  });
  containerEl.querySelector<HTMLSelectElement>('[data-act="cloth-collider-mode"]')?.addEventListener('change', (ev) => {
    clothLab.updateConfig({ colliderMode: (ev.target as HTMLSelectElement).value as ClothLabColliderMode });
  });
  containerEl.querySelector<HTMLInputElement>('[data-act="cloth-contact-mm"]')?.addEventListener('input', (ev) => {
    clothLab.updateConfig({ bodyContactRadiusMm: Number((ev.target as HTMLInputElement).value) });
  });
  containerEl.querySelector<HTMLSelectElement>('[data-act="cloth-hz"]')?.addEventListener('change', (ev) => {
    clothLab.updateConfig({ fixedHz: Number((ev.target as HTMLSelectElement).value) as 180 | 240 | 300 });
  });
  containerEl.querySelector<HTMLInputElement>('[data-act="cloth-iters"]')?.addEventListener('input', (ev) => {
    clothLab.updateConfig({ solverIterations: Number((ev.target as HTMLInputElement).value) });
  });
  containerEl.querySelector<HTMLInputElement>('[data-act="cloth-self-contact"]')?.addEventListener('change', (ev) => {
    clothLab.updateConfig({ selfContact: (ev.target as HTMLInputElement).checked });
  });
  containerEl.querySelector<HTMLInputElement>('[data-act="cloth-preserve-folds"]')?.addEventListener('change', (ev) => {
    clothLab.updateConfig({ preserveFolds: (ev.target as HTMLInputElement).checked });
  });
  containerEl.querySelector<HTMLInputElement>('[data-act="cloth-enable-tacks"]')?.addEventListener('change', (ev) => {
    clothLab.updateConfig({ enableTacks: (ev.target as HTMLInputElement).checked });
  });
  containerEl.querySelector<HTMLInputElement>('[data-act="cloth-layer-mm"]')?.addEventListener('input', (ev) => {
    clothLab.updateConfig({ layerClearanceMm: Number((ev.target as HTMLInputElement).value) });
  });
  containerEl.querySelectorAll<HTMLInputElement>('[data-cloth-mesh]').forEach((cb) => {
    cb.addEventListener('change', () => {
      const chosen: string[] = [];
      containerEl.querySelectorAll<HTMLInputElement>('[data-cloth-mesh]').forEach((el) => {
        if (el.checked && el.dataset.clothMesh) chosen.push(el.dataset.clothMesh);
      });
      clothLab.updateConfig({ selectedMeshes: chosen });
    });
  });
  containerEl.querySelector('[data-act="cloth-copy-cli"]')?.addEventListener('click', () => {
    const cmd = buildNedoDrapeCliCommand(clothLab.getConfig());
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(cmd).then(() => opts.onStatus('Copied nedo_drape CLI command to clipboard'));
    } else {
      opts.onStatus(cmd);
    }
  });
}
