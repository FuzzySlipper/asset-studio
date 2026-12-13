import * as THREE from 'three';
import {
  createWorld,
  probeCapabilities,
  weldSurfaceMesh,
  type CapabilityReport,
  type ClothBody,
  type ClothMaterial,
  type Collider,
  type SpringHandle,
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
    bodyContactRadiusMm: 8,
    solverIterations: 5,
    fixedHz: 240,
    colliderMode: 'capsule',
    selfContact: true,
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
  if (n.includes('cloak') || n.includes('cape')) return 'cloak';
  if (n.includes('tabard') || n.includes('apron')) return 'tabard';
  if (
    n.includes('skirt') ||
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
    `--iters ${Math.max(4, Math.min(20, config.solverIterations * 2))}`,
  ];
  return parts.join(' ');
}

interface ActiveGarmentSim {
  name: string;
  role: GarmentRole;
  sourceMesh: THREE.SkinnedMesh;
  overlayMesh: THREE.Mesh;
  body: ClothBody;
  binding: ThreeBinding;
  renderToSim: Uint32Array;
  simToRender: Uint32Array;
  simVertCount: number;
  weldedSeams: number;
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
  springCount: number;
  colliderCount: number;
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

  getSummary(): ClothLabSummary {
    let simVerts = 0;
    let weldedSeams = 0;
    let springCount = 0;
    for (const g of this.garments) {
      simVerts += g.simVertCount;
      weldedSeams += g.weldedSeams;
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
      springCount,
      colliderCount: this.capsules.length + (this.trimeshBody ? 1 : 0) + (this.world ? 1 : 0),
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
      const queryRadiusM = Math.max(0.014, contactRadiusM + 0.006);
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
          clothContactRadius: 0.0025,
          clothContactStiffness: 1000,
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

      // Build skeleton capsules and/or deforming body trimesh collider
      const skeleton = this.host.getActiveSkeleton();
      if (skeleton && (this.config.colliderMode === 'capsule' || this.config.colliderMode === 'both')) {
        this.buildSkeletonCapsules(world, skeleton);
      }
      if (this.config.colliderMode === 'trimesh' || this.config.colliderMode === 'both') {
        const bodyMesh =
          meshes.find((m) => classifyMeshRole(m.name) === 'body') ??
          meshes.find((m) => !chosenNames.has(m.name || 'unnamed_mesh'));
        if (bodyMesh) {
          this.buildBodyTrimeshCollider(world, bodyMesh);
        }
      }

      const material = this.resolvedMaterial();
      const bindings: ThreeBinding[] = [];

      for (const sm of clothMeshes) {
        const role = classifyMeshRole(sm.name);
        const worldPos = sampleSkinnedWorldPositions(sm);
        const rawTris = extractTriangleIndices(sm.geometry);
        const welded = weldSurfaceMesh(worldPos, rawTris, 1e-4);
        const simVertCount = welded.simPositions.length / 3;
        const rawVertCount = worldPos.length / 3;
        const weldedSeams = Math.max(0, rawVertCount - simVertCount);

        // Map each unique sim vertex back to one canonical render vertex for LBS target sampling
        const simToRender = new Uint32Array(simVertCount);
        simToRender.fill(0xffffffff);
        for (let r = 0; r < welded.renderToSim.length; r++) {
          const s = welded.renderToSim[r];
          if (simToRender[s] === 0xffffffff) simToRender[s] = r;
        }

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

        // Graded AnimDrive bodice springs: smoothly cubic-feathered to 0 across the waist/mid-garment
        const springSimList: number[] = [];
        const springWeightList: number[] = [];
        const springHandles: SpringHandle[] = [];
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
          sourceMesh: sm,
          overlayMesh,
          body,
          binding,
          renderToSim: welded.renderToSim,
          simToRender,
          simVertCount,
          weldedSeams,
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
        const steps = useWebGPU ? prerollSteps : Math.min(prerollSteps, 6);
        this.syncGroup.stepAndSync(steps);
      }

      this.running = true;
      this.diagAccumS = 0.5;
      const sum = this.getSummary();
      this.host.onStatus(
        `NeDO Cloth Lab active (${sum.backend}/${sum.precision}): ${sum.garmentCount} garments, ${sum.simVerts} sim verts, ${sum.weldedSeams} seams welded, ${sum.springCount} bodice springs`,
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

  private buildSkeletonCapsules(world: World, skeleton: THREE.Skeleton): void {
    const bones = skeleton.bones;
    const chains: Array<{ a: RegExp[]; b: RegExp[]; radius: number; label: string }> = [
      {
        label: 'pelvis_spine',
        a: [/^pelvis$/i, /^hips$/i, /mixamorig.*hips/i],
        b: [/^spine_02$/i, /^spine_01$/i, /^spine01$/i, /^spine1$/i, /^spine$/i],
        radius: 0.125,
      },
      {
        label: 'torso_chest',
        a: [/^spine_02$/i, /^spine_01$/i, /^spine01$/i, /^spine1$/i],
        b: [/^spine_03$/i, /^spine03$/i, /^spine2$/i, /^chest$/i, /^neck_01$/i, /^neck$/i],
        radius: 0.135,
      },
      {
        label: 'neck_head',
        a: [/^neck_01$/i, /^neck$/i],
        b: [/^head$/i],
        radius: 0.085,
      },
      {
        label: 'upperarm_l',
        a: [/^upperarm_l$/i, /^upperarm\.l$/i, /leftarm$/i],
        b: [/^lowerarm_l$/i, /^lowerarm\.l$/i, /leftforearm$/i],
        radius: 0.048,
      },
      {
        label: 'upperarm_r',
        a: [/^upperarm_r$/i, /^upperarm\.r$/i, /rightarm$/i],
        b: [/^lowerarm_r$/i, /^lowerarm\.r$/i, /rightforearm$/i],
        radius: 0.048,
      },
      {
        label: 'forearm_l',
        a: [/^lowerarm_l$/i, /^lowerarm\.l$/i, /leftforearm$/i],
        b: [/^hand_l$/i, /^wrist\.l$/i, /lefthand$/i],
        radius: 0.038,
      },
      {
        label: 'forearm_r',
        a: [/^lowerarm_r$/i, /^lowerarm\.r$/i, /rightforearm$/i],
        b: [/^hand_r$/i, /^wrist\.r$/i, /righthand$/i],
        radius: 0.038,
      },
      {
        label: 'thigh_l',
        a: [/^thigh_l$/i, /^thigh\.l$/i, /leftupleg$/i],
        b: [/^calf_l$/i, /^shin\.l$/i, /leftleg$/i],
        radius: 0.072,
      },
      {
        label: 'thigh_r',
        a: [/^thigh_r$/i, /^thigh\.r$/i, /rightupleg$/i],
        b: [/^calf_r$/i, /^shin\.r$/i, /rightleg$/i],
        radius: 0.072,
      },
      {
        label: 'calf_l',
        a: [/^calf_l$/i, /^shin\.l$/i, /leftleg$/i],
        b: [/^foot_l$/i, /^foot\.l$/i, /leftfoot$/i],
        radius: 0.052,
      },
      {
        label: 'calf_r',
        a: [/^calf_r$/i, /^shin\.r$/i, /rightleg$/i],
        b: [/^foot_r$/i, /^foot\.r$/i, /rightfoot$/i],
        radius: 0.052,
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
      const collider = world.addCollider({
        type: 'capsule',
        a: [_tmpA.x, _tmpA.y, _tmpA.z],
        b: [_tmpB.x, _tmpB.y, _tmpB.z],
        radius: c.radius,
        friction: 0.55,
        label: c.label,
      });
      this.capsules.push({ collider, boneA, boneB, restDir, radius: c.radius });
    }
  }

  private buildBodyTrimeshCollider(world: World, bodyMesh: THREE.SkinnedMesh): void {
    const rawPos = sampleSkinnedWorldPositions(bodyMesh);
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
    const n = this.world.backend === 'webgpu' ? steps : Math.min(steps, 6);
    this.syncGroup.stepAndSync(n);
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
