import { beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import { createHuman, presetParams, type HumanModel } from '@asset-studio/parahuman';
import { initMpfbPacksFromDir } from '../../parahuman/src/node.js';
import { createParahumanControlRig } from '../src/parahuman.js';
import {
  auditGlbAnimation,
  buildCanonicalMixamo22Skeleton,
  exportSkeletonOnlyClipsGlb,
  extractSkeletonFromGlbScene,
  MOTION_SPEC_SCHEMA,
  patchGlbExtras,
  runMotion,
  type ControlRig,
  type MotionSpec,
} from '../src/authoring/index.js';
import { loadGlbAsset } from '../src/pack-loader.js';

const PACKS = path.resolve(process.cwd(), 'packages/parahuman-data/packs');
const hasPacks = fs.existsSync(path.join(PACKS, 'mesh.aspack'));

// Minimal FileReader polyfill for Three.js GLTFExporter binary export in Vitest Node
if (typeof globalThis.FileReader === 'undefined') {
  class NodeFileReader {
    result: ArrayBuffer | string | null = null;
    onloadend: (() => void) | null = null;
    onload: (() => void) | null = null;
    onerror: ((err: unknown) => void) | null = null;
    readAsArrayBuffer(blob: Blob) {
      blob
        .arrayBuffer()
        .then((buf) => {
          this.result = buf;
          this.onload?.();
          this.onloadend?.();
        })
        .catch((err) => this.onerror?.(err));
    }
  }
  (globalThis as unknown as { FileReader: unknown }).FileReader = NodeFileReader;
}

async function exportMixamoTestGlb(
  root: THREE.Object3D,
  clips: THREE.AnimationClip[],
): Promise<ArrayBuffer> {
  const renames: Record<string, string> = {};
  root.traverse((o) => {
    if (o.name.includes(':')) {
      const safe = o.name.replace(/:/g, '');
      renames[safe] = o.name;
      o.name = safe;
    }
  });
  const safeClips = clips.map((c) => {
    const trs = c.tracks.map((tr) => {
      const cl = tr.clone();
      cl.name = cl.name.replace(/:/g, '');
      return cl;
    });
    return new THREE.AnimationClip(c.name, c.duration, trs);
  });
  const raw = await new Promise<ArrayBuffer>((resolve, reject) => {
    new GLTFExporter().parse(
      root,
      (res) => (res instanceof ArrayBuffer ? resolve(res) : reject(new Error('expected binary GLB'))),
      reject,
      { binary: true, animations: safeClips },
    );
  });
  return patchGlbExtras(raw, { nodeRenames: renames });
}

describe('mixamo-22 bake, retarget, and audit-glb', () => {
  let human: HumanModel | null = null;
  let rig: ControlRig | null = null;

  beforeAll(async () => {
    if (!hasPacks) return;
    await initMpfbPacksFromDir(PACKS);
    human = createHuman({
      params: presetParams('mpfb-wayfarer'),
      surfaceMode: 'stick',
      quality: 'low',
    });
    human.root.updateMatrixWorld(true);
    rig = createParahumanControlRig(human);
  });

  it.skipIf(!hasPacks)('bakes an authored MotionSpec to --rig mixamo-22 and passes audit-glb with 22/22 exact joints', async () => {
    const spec: MotionSpec = {
      schema: MOTION_SPEC_SCHEMA,
      rig: rig!.profile.id,
      id: 'wave_greeting_loop',
      name: 'Wave_Greeting_Loop',
      fps: 30,
      duration: 1.0,
      stance: 'relaxed',
      layers: [
        {
          track: 'R.arm.raise',
          keys: [
            [0, 10],
            [0.5, 115],
            [1.0, 10],
          ],
        },
        {
          track: 'R.elbow.bend',
          keys: [
            [0, 20],
            [0.5, 85],
            [1.0, 20],
          ],
        },
      ],
    };

    const { report, clip } = runMotion(spec, rig!, { bake: true, diagnostics: false });
    expect(report.ok).toBe(true);
    expect(clip).toBeDefined();

    rig!.reset();
    human!.root.updateMatrixWorld(true);
    const glb = await exportSkeletonOnlyClipsGlb(
      human!.skeleton.skeleton,
      [{ clip: clip!, extras: { id: spec.id } }],
      { rig: 'mixamo-22', fps: 30 },
    );

    const audit = await auditGlbAnimation(glb, { targetRig: 'mixamo-22', loop: true });
    expect(audit.ok).toBe(true);
    expect(audit.joints.matchedCount).toBe(22);
    expect(audit.joints.exactNameCount).toBe(22);
    expect(audit.joints.missingJoints).toHaveLength(0);
    expect(audit.armature.rootScale).toEqual([1, 1, 1]);
    expect(audit.armature.rootRotationDeg).toBe(0);
    expect(audit.restPose.maxDirectionDeltaDeg).toBeLessThanOrEqual(1);
    expect(audit.clips).toHaveLength(1);
    expect(audit.clips[0].trackCount).toBeGreaterThanOrEqual(18);
    expect(audit.clips[0].antipodalFlips).toBe(0);
    expect(audit.clips[0].loopMaxJointDeltaDeg!).toBeLessThanOrEqual(5);
  });

  it('flags cm-scale (S=0.01), Viggle -90deg Y pivot, twisted A-pose rest shoulders, loop seam jumps, and antipodal spikes', async () => {
    const built = buildCanonicalMixamo22Skeleton();
    const wrapper = new THREE.Group();
    wrapper.name = 'Armature';
    // Inject classic multi-source rig hazards: cm scale + -90deg Y root pivot
    wrapper.scale.set(0.01, 0.01, 0.01);
    wrapper.rotation.y = -Math.PI / 2;

    // Move bones into cm space + drop LeftArm 50 deg (A-pose/twisted rest shoulder trap)
    for (const b of built.bones) {
      b.position.multiplyScalar(100);
    }
    const leftArm = built.bones.find((b) => b.name === 'mixamorig:LeftArm')!;
    leftArm.quaternion.multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), (-50 * Math.PI) / 180));
    wrapper.add(built.bones[0]);
    wrapper.updateMatrixWorld(true);

    // Inject a big loop seam jump AND an antipodal quaternion sign flip + 90 deg single-frame spike
    const q0 = leftArm.quaternion.clone();
    const qMid = q0.clone().multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), (95 * Math.PI) / 180));
    const qEnd = q0.clone().multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), (40 * Math.PI) / 180));
    // Flip sign on qMid to inject an antipodal flip
    const clip = new THREE.AnimationClip('Bad_Walk_Loop', 0.4, [
      new THREE.QuaternionKeyframeTrack(
        'mixamorig:LeftArm.quaternion',
        [0, 0.2, 0.4],
        [q0.x, q0.y, q0.z, q0.w, -qMid.x, -qMid.y, -qMid.z, -qMid.w, qEnd.x, qEnd.y, qEnd.z, qEnd.w],
      ),
    ]);

    const badGlb = await exportMixamoTestGlb(wrapper, [clip]);
    const audit = await auditGlbAnimation(badGlb, { targetRig: 'mixamo-22', loop: true });
    expect(audit.ok).toBe(false);
    const codes = new Set(audit.issues.map((i) => i.code));
    expect(codes.has('cm-scale-trap')).toBe(true);
    expect(codes.has('root-pivot-rotation')).toBe(true);
    expect(codes.has('rest-pose-divergence')).toBe(true);
    expect(codes.has('loop-seam-jump')).toBe(true);
    expect(codes.has('antipodal-quat-flips')).toBe(true);
    expect(codes.has('missing-skin-joints')).toBe(true);
  });

  it('retargets a cm-scaled (S=0.01) + -90deg Y pivoted GLB cleanly onto canonical mixamo-22', async () => {
    const built = buildCanonicalMixamo22Skeleton();
    const wrapper = new THREE.Group();
    wrapper.name = 'Armature';
    wrapper.scale.set(0.01, 0.01, 0.01);
    wrapper.rotation.y = -Math.PI / 2;
    for (const b of built.bones) {
      b.position.multiplyScalar(100);
    }
    wrapper.add(built.bones[0]);
    wrapper.updateMatrixWorld(true);

    const rArm = built.bones.find((b) => b.name === 'mixamorig:RightArm')!;
    const qRest = rArm.quaternion.clone();
    const qUp = qRest.clone().multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), (-35 * Math.PI) / 180));
    const clip = new THREE.AnimationClip('Idle_Loop', 0.6, [
      new THREE.QuaternionKeyframeTrack(
        'mixamorig:RightArm.quaternion',
        [0, 0.3, 0.6],
        [qRest.x, qRest.y, qRest.z, qRest.w, qUp.x, qUp.y, qUp.z, qUp.w, qRest.x, qRest.y, qRest.z, qRest.w],
      ),
    ]);

    const rawBadGlb = await exportMixamoTestGlb(wrapper, [clip]);
    const loaded = await loadGlbAsset(rawBadGlb, { skipTextures: true });
    const ext = extractSkeletonFromGlbScene(loaded.scene, loaded.skeletons, loaded.animations);
    expect(ext).not.toBeNull();

    const fixedGlb = await exportSkeletonOnlyClipsGlb(
      ext!.skeleton,
      [{ clip: loaded.animations[0] }],
      { rig: 'mixamo-22', fps: 30 },
    );

    const audit = await auditGlbAnimation(fixedGlb, { targetRig: 'mixamo-22', loop: true });
    expect(audit.ok).toBe(true);
    expect(audit.joints.exactNameCount).toBe(22);
    expect(audit.armature.rootScale).toEqual([1, 1, 1]);
    expect(audit.armature.rootRotationDeg).toBe(0);
    expect(audit.clips[0].antipodalFlips).toBe(0);
    expect(audit.issues.some((i) => i.code === 'missing-skin-joints')).toBe(false);

    // Verify synthesized skins[0] + MAT4 inverseBindMatrices in raw GLB JSON chunk
    const dv = new DataView(fixedGlb);
    const jLen = dv.getUint32(12, true);
    const doc = JSON.parse(new TextDecoder().decode(new Uint8Array(fixedGlb, 20, jLen))) as {
      nodes: Array<{ name?: string; translation?: number[] }>;
      skins?: Array<{ name?: string; skeleton?: number; joints: number[]; inverseBindMatrices?: number }>;
      accessors?: Array<{ bufferView?: number; componentType: number; count: number; type: string }>;
      bufferViews?: Array<{ buffer: number; byteOffset?: number; byteLength: number }>;
    };
    expect(doc.skins?.length).toBe(1);
    const skin = doc.skins![0];
    expect(skin.joints.length).toBe(22);
    expect(doc.nodes[skin.skeleton!].name).toBe('mixamorig:Hips');
    expect(doc.nodes[skin.joints[0]].name).toBe('mixamorig:Hips');
    const ibmAcc = doc.accessors![skin.inverseBindMatrices!];
    expect(ibmAcc.type).toBe('MAT4');
    expect(ibmAcc.componentType).toBe(5126);
    expect(ibmAcc.count).toBe(22);
    const ibmBv = doc.bufferViews![ibmAcc.bufferView!];
    expect(ibmBv.byteLength).toBe(22 * 16 * 4);
    // Verify Hips inverse bind matrix actually undoes Hips rest Y translation (~ -1.043)
    const binStart = 20 + jLen + 8 + (ibmBv.byteOffset ?? 0);
    const hipsIbmY = new DataView(fixedGlb, binStart, 64).getFloat32(13 * 4, true);
    expect(hipsIbmY).toBeCloseTo(-1.043, 2);
  });

  it('downgrades cancelling Blender +90/-90 X Z-up pair to warn and matches Mixamo X-Bot rest frames to <1deg', async () => {
    const standingPath = path.resolve(process.cwd(), 'packages/motion-data/packs/mixamo/standing-idle.glb');
    if (!fs.existsSync(standingPath)) return;
    const raw = fs.readFileSync(standingPath);
    const buf = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);

    const audit = await auditGlbAnimation(buf, { targetRig: 'mixamo-22', loop: true });
    expect(audit.ok).toBe(true);
    expect(audit.status).toBe('warn');
    expect(audit.joints.exactNameCount).toBe(22);
    expect(audit.restPose.maxDirectionDeltaDeg).toBeLessThan(1.0);
    expect(audit.restPose.maxQuatDeltaDeg).toBeLessThan(1.0);
    const pivotIssue = audit.issues.find((i) => i.code === 'root-pivot-rotation');
    expect(pivotIssue?.severity).toBe('warn');
  });
});
