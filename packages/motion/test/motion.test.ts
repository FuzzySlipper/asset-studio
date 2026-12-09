import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  AnimationClip,
  AnimationMixer,
  Bone,
  Group,
  Skeleton,
  SkinnedMesh,
  BufferGeometry,
  Float32BufferAttribute,
  Uint16BufferAttribute,
  Vector3,
  VectorKeyframeTrack,
} from 'three';
import {
  AnimationUtility,
  autoSkinMeshes,
  BoneAutoMapper,
  BoneNamingStructure,
  buildBuiltinHumanClips,
  buildProceduralMannequinMesh,
  buildRigTemplateArmature,
  ComposerClipBuilder,
  createWeightPaintedPreviewMesh,
  CustomSkeletonHelper,
  exportRiggedGlb,
  extractSkinningSourceMeshes,
  loadGlbAsset,
  retargetClipBetweenSkeletons,
  RetargetUtils,
  SkeletonType,
  stripRootMotion,
  TargetBoneMappingType,
  UndoRedoSystem,
  Utility,
  WeightPaintManager,
} from '@asset-studio/motion';

function buildMixamoTargetRig(): { armature: Group; skeleton: Skeleton; skinnedMesh: SkinnedMesh } {
  const defs: Array<[string, string | null, [number, number, number]]> = [
    ['mixamorigHips', null, [0, 0.94, 0]],
    ['mixamorigSpine', 'mixamorigHips', [0, 1.07, 0]],
    ['mixamorigSpine1', 'mixamorigSpine', [0, 1.22, 0]],
    ['mixamorigSpine2', 'mixamorigSpine1', [0, 1.37, 0]],
    ['mixamorigNeck', 'mixamorigSpine2', [0, 1.48, 0]],
    ['mixamorigHead', 'mixamorigNeck', [0, 1.58, 0]],
    ['mixamorigLeftShoulder', 'mixamorigSpine2', [0.06, 1.43, 0]],
    ['mixamorigLeftArm', 'mixamorigLeftShoulder', [0.18, 1.42, 0]],
    ['mixamorigLeftForeArm', 'mixamorigLeftArm', [0.44, 1.41, -0.02]],
    ['mixamorigLeftHand', 'mixamorigLeftForeArm', [0.68, 1.41, 0.01]],
    ['mixamorigRightShoulder', 'mixamorigSpine2', [-0.06, 1.43, 0]],
    ['mixamorigRightArm', 'mixamorigRightShoulder', [-0.18, 1.42, 0]],
    ['mixamorigRightForeArm', 'mixamorigRightArm', [-0.44, 1.41, -0.02]],
    ['mixamorigRightHand', 'mixamorigRightForeArm', [-0.68, 1.41, 0.01]],
    ['mixamorigLeftUpLeg', 'mixamorigHips', [0.10, 0.90, 0]],
    ['mixamorigLeftLeg', 'mixamorigLeftUpLeg', [0.10, 0.49, 0.02]],
    ['mixamorigLeftFoot', 'mixamorigLeftLeg', [0.10, 0.08, -0.01]],
    ['mixamorigRightUpLeg', 'mixamorigHips', [-0.10, 0.90, 0]],
    ['mixamorigRightLeg', 'mixamorigRightUpLeg', [-0.10, 0.49, 0.02]],
    ['mixamorigRightFoot', 'mixamorigRightLeg', [-0.10, 0.08, -0.01]],
  ];

  const armature = new Group();
  const map = new Map<string, Bone>();
  const worldPos = new Map<string, [number, number, number]>();
  const bones: Bone[] = [];

  for (const [name, parent, wp] of defs) {
    const b = new Bone();
    b.name = name;
    worldPos.set(name, wp);
    if (parent && map.has(parent)) {
      const p = map.get(parent)!;
      const pwp = worldPos.get(parent)!;
      b.position.set(wp[0] - pwp[0], wp[1] - pwp[1], wp[2] - pwp[2]);
      p.add(b);
    } else {
      b.position.set(wp[0], wp[1], wp[2]);
      armature.add(b);
    }
    map.set(name, b);
    bones.push(b);
  }
  armature.updateMatrixWorld(true);

  const geom = new BufferGeometry();
  geom.setAttribute('position', new Float32BufferAttribute([0, 0, 0, 0, 1, 0, 1, 0, 0], 3));
  geom.setAttribute('skinIndex', new Uint16BufferAttribute([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], 4));
  geom.setAttribute('skinWeight', new Float32BufferAttribute([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0], 4));
  const skeleton = new Skeleton(bones);
  skeleton.calculateInverses();
  const sm = new SkinnedMesh(geom);
  sm.add(bones[0]);
  sm.bind(skeleton);
  const root = new Group();
  root.add(sm);
  root.updateMatrixWorld(true);
  return { armature: root, skeleton, skinnedMesh: sm };
}

describe('@asset-studio/motion root motion', () => {
  // Z-up armature like Blender/Mesh2Motion/UAL/Mixamo exports: root bone rotated -90° about X,
  // so the pelvis' local +Y is world forward (-Z) and local +Z is world up.
  function buildZUpRig() {
    const group = new Group();
    const root = new Bone();
    root.name = 'root';
    root.rotation.x = -Math.PI / 2;
    const pelvis = new Bone();
    pelvis.name = 'pelvis';
    pelvis.position.set(0, 0, 0.92);
    root.add(pelvis);
    group.add(root);
    group.updateMatrixWorld(true);
    return { group, skeleton: new Skeleton([root, pelvis]), pelvis };
  }

  // Walks 2m forward along local Y with a vertical bob along local Z
  const walk = new AnimationClip('Walk_Forward', 1, [
    new VectorKeyframeTrack('pelvis.position', [0, 0.5, 1], [0, 0, 0.92, 0, 1, 1.0, 0, 2, 0.92]),
  ]);

  function sampleWorld(clip: AnimationClip, t: number) {
    const rig = buildZUpRig();
    const mixer = new AnimationMixer(rig.group);
    const action = mixer.clipAction(clip);
    action.play();
    action.time = t;
    mixer.update(0);
    rig.group.updateMatrixWorld(true);
    return rig.pelvis.getWorldPosition(new Vector3());
  }

  it('authored clip travels in world space (sanity)', () => {
    const end = sampleWorld(walk, 1);
    expect(end.z).toBeCloseTo(-2, 3);
  });

  it('in-place removes world XZ travel on Z-up rigs and keeps vertical bob', () => {
    const { skeleton } = buildZUpRig();
    const inPlace = stripRootMotion(walk, skeleton, { mode: 'in-place', fps: 30 });
    const start = sampleWorld(inPlace, 0);
    const mid = sampleWorld(inPlace, 0.5);
    const end = sampleWorld(inPlace, 1);
    expect(end.x).toBeCloseTo(start.x, 4);
    expect(end.z).toBeCloseTo(start.z, 4);
    expect(mid.z).toBeCloseTo(start.z, 4);
    expect(mid.y).toBeCloseTo(1.0, 2); // bob preserved
    expect(end.y).toBeCloseTo(0.92, 3); // last frame stays at t = duration (no wrap to frame 0)
  });

  it('pinned removes all root translation', () => {
    const { skeleton } = buildZUpRig();
    const pinned = stripRootMotion(walk, skeleton, { mode: 'pinned', fps: 30 });
    const mid = sampleWorld(pinned, 0.5);
    expect(mid.y).toBeCloseTo(0.92, 3);
    expect(mid.z).toBeCloseTo(0, 4);
  });
});

describe('@asset-studio/motion core pipeline', () => {
  it('builds zero-server rig templates across species and auto-skins a procedural mannequin', () => {
    const humanArm = buildRigTemplateArmature(SkeletonType.Human);
    const foxArm = buildRigTemplateArmature(SkeletonType.Fox);
    const birdArm = buildRigTemplateArmature(SkeletonType.Bird);
    expect(humanArm.children.length).toBeGreaterThan(0);
    expect(foxArm.children.length).toBeGreaterThan(0);
    expect(birdArm.children.length).toBeGreaterThan(0);

    const mesh = buildProceduralMannequinMesh();
    const sources = extractSkinningSourceMeshes(mesh);
    expect(sources.length).toBe(1);

    const result = autoSkinMeshes(sources, humanArm, {
      skeletonType: SkeletonType.Human,
      headWeightCorrection: true,
      headPlaneHeight: 1.48,
    });
    expect(result.skinnedMeshes.length).toBe(1);
    expect(result.skeleton.bones.length).toBeGreaterThanOrEqual(20);

    // Every vertex should have normalized weights summing to ~1.0
    const sw = result.skinnedMeshes[0].geometry.attributes.skinWeight;
    expect(sw.count).toBeGreaterThan(100);
    for (let i = 0; i < sw.count; i++) {
      const sum = sw.getX(i) + sw.getY(i) + sw.getZ(i) + sw.getW(i);
      expect(sum).toBeGreaterThan(0.99);
      expect(sum).toBeLessThan(1.01);
    }

    // Weight heatmap preview mesh builds cleanly
    const preview = createWeightPaintedPreviewMesh(
      result.skinnedMeshes[0].geometry,
      result.skinData[0].skinIndices,
      result.skinData[0].skinWeights,
      1,
    );
    expect(preview.geometry.attributes.color.count).toBe(sw.count);

    // CustomSkeletonHelper initializes with procedural DataTexture (no external PNG / DOM)
    const helper = new CustomSkeletonHelper(result.skeleton.bones[0]);
    expect(helper.bones.length).toBe(result.skeleton.bones.length);
  });

  it('supports weight painting overrides with undo/redo', () => {
    const humanArm = buildRigTemplateArmature(SkeletonType.Human);
    const mesh = buildProceduralMannequinMesh();
    const sources = extractSkinningSourceMeshes(mesh);
    const skinned = autoSkinMeshes(sources, humanArm, { skeletonType: SkeletonType.Human });
    const sm = skinned.skinnedMeshes[0];

    const paintMgr = new WeightPaintManager();
    const headIdx = skinned.skeleton.bones.findIndex((b) => b.name === 'head');
    expect(headIdx).toBeGreaterThan(0);

    paintMgr.begin_stroke();
    paintMgr.paint_vertices(
      sm,
      0,
      [{ vertex_index: 0, falloff: 1 }],
      headIdx,
      skinned.skeleton.bones,
      'replace',
      1.0,
      false,
    );
    paintMgr.finish_stroke();
    expect(paintMgr.has_overrides()).toBe(true);
    expect(paintMgr.can_undo()).toBe(true);

    paintMgr.undo();
    expect(paintMgr.painted_vertex_count()).toBe(0);
    expect(paintMgr.can_redo()).toBe(true);

    paintMgr.redo();
    expect(paintMgr.painted_vertex_count()).toBe(1);
  });

  it('auto-maps Mixamo bones and runs swing-twist HumanClipRetargeter', () => {
    const sourceArm = buildRigTemplateArmature(SkeletonType.Human);
    const mesh = buildProceduralMannequinMesh();
    const skinnedSrc = autoSkinMeshes(extractSkinningSourceMeshes(mesh), sourceArm, {
      skeletonType: SkeletonType.Human,
    });
    const mixamo = buildMixamoTargetRig();
    const clips = buildBuiltinHumanClips();
    const walk = clips.find((c) => c.name === 'Walk_Cycle')!;

    const detected = BoneAutoMapper.detect_mapping_type(
      skinnedSrc.skeleton.bones.map((b) => b.name),
      mixamo.skeleton.bones.map((b) => b.name),
    );
    expect(detected).toBe(TargetBoneMappingType.Mixamo);

    const retargeted = retargetClipBetweenSkeletons(
      walk,
      sourceArm,
      skinnedSrc.skeleton,
      mixamo.armature,
      mixamo.skeleton,
      { fps: 24, clipName: 'Walk_Mixamo' },
    );
    expect(retargeted.mappingType).toBe(TargetBoneMappingType.Mixamo);
    expect(retargeted.boneMapping.size).toBeGreaterThanOrEqual(15);
    expect(retargeted.usedSwingTwist).toBe(true);
    expect(retargeted.clip.name).toBe('Walk_Mixamo');
    expect(retargeted.clip.tracks.length).toBeGreaterThan(0);
    expect(retargeted.clip.tracks.some((t) => t.name.startsWith('mixamorig'))).toBe(true);
  });

  it('composes upper/lower body clips and mirrors clips cleanly', () => {
    const humanArm = buildRigTemplateArmature(SkeletonType.Human);
    const skinned = autoSkinMeshes(
      extractSkinningSourceMeshes(buildProceduralMannequinMesh()),
      humanArm,
      { skeletonType: SkeletonType.Human },
    );
    const clips = buildBuiltinHumanClips();
    const walk = clips.find((c) => c.name === 'Walk_Cycle')!;
    const wave = clips.find((c) => c.name === 'Wave_Greeting')!;

    const upperBones = ComposerClipBuilder.upper_body_bone_names(skinned.skeleton, 'spine_01');
    expect(upperBones.has('spine_01')).toBe(true);
    expect(upperBones.has('hand_r')).toBe(true);
    expect(upperBones.has('thigh_l')).toBe(false);

    const uprightRig = ComposerClipBuilder.upright_upper_body_rig(skinned.skeleton, 'spine_01');
    const composed = ComposerClipBuilder.compose_clip({
      upper_clip: wave,
      lower_clip: walk,
      upper_body_bone_names: upperBones,
      fps: 24,
      name: 'Walk_While_Waving',
      upright_upper_body: uprightRig,
    });
    expect(composed.name).toBe('Walk_While_Waving');
    expect(composed.duration).toBeCloseTo(Math.max(walk.duration, wave.duration), 3);
    expect(composed.tracks.length).toBeGreaterThan(0);

    const mirrored = AnimationUtility.create_mirrored_clip(wave);
    expect(mirrored.tracks.length).toBe(wave.tracks.length);
  });

  it('supports UndoRedoSystem and exports a valid binary GLB', async () => {
    const humanArm = buildRigTemplateArmature(SkeletonType.Human);
    const skinned = autoSkinMeshes(
      extractSkinningSourceMeshes(buildProceduralMannequinMesh()),
      humanArm,
      { skeletonType: SkeletonType.Human },
    );

    const undo = new UndoRedoSystem();
    undo.set_skeleton(skinned.skeleton);
    const pelvis = skinned.skeleton.bones.find((b) => b.name === 'pelvis')!;
    const origY = pelvis.position.y;
    undo.store_current_state();
    pelvis.position.y += 0.1;
    expect(undo.can_undo()).toBe(true);
    undo.undo();
    expect(pelvis.position.y).toBeCloseTo(origY, 4);

    const clips = buildBuiltinHumanClips();
    const glb = await exportRiggedGlb(skinned.skinnedMeshes, [clips[0], clips[1]], {
      boneNaming: BoneNamingStructure.Mixamo,
    });
    expect(glb.byteLength).toBeGreaterThan(1000);
    // Verify GLB magic 'glTF'
    const view = new DataView(glb);
    expect(view.getUint32(0, true)).toBe(0x46546c67);
    // Verify original skeleton bone names were restored after Mixamo export
    expect(skinned.skeleton.bones.some((b) => b.name === 'pelvis')).toBe(true);
  });

  it('decodes Meshopt-compressed CC0 pack GLBs and retargets cleanly when local pack is present', async () => {
    const packDir = path.resolve(process.cwd(), 'packages/motion-data/packs/mesh2motion/human');
    const animPath = path.join(packDir, 'animations/crouch-walk.glb');
    const skelPath = path.join(packDir, 'skeleton.glb');
    if (!fs.existsSync(animPath) || !fs.existsSync(skelPath)) {
      return; // optional gitignored pack not fetched in CI
    }

    const animBuf = fs.readFileSync(animPath);
    const animLoaded = await loadGlbAsset(
      animBuf.buffer.slice(animBuf.byteOffset, animBuf.byteOffset + animBuf.byteLength),
    );
    expect(animLoaded.animations.length).toBeGreaterThan(0);
    const srcBones = Utility.bone_list_from_hierarchy(animLoaded.scene);
    const srcSkel = new Skeleton(srcBones);

    // 1. Retarget onto procedural identity-rest mannequin -> should use swing-twist (not naive clone)
    const procArm = buildRigTemplateArmature(SkeletonType.Human);
    const procSkel = new Skeleton(Utility.bone_list_from_hierarchy(procArm.children[0]));
    const toProc = retargetClipBetweenSkeletons(
      animLoaded.animations[0],
      animLoaded.scene,
      srcSkel,
      procArm,
      procSkel,
      { fps: 24 },
    );
    expect(toProc.usedSwingTwist).toBe(true);
    expect(toProc.clip.tracks.length).toBeGreaterThan(0);

    // 2. Retarget onto matching CC0 skeleton.glb -> rest orientations match, plays natively 1:1
    const skelBuf = fs.readFileSync(skelPath);
    const skelLoaded = await loadGlbAsset(
      skelBuf.buffer.slice(skelBuf.byteOffset, skelBuf.byteOffset + skelBuf.byteLength),
    );
    const dstSkel = new Skeleton(Utility.bone_list_from_hierarchy(skelLoaded.scene));
    const toNative = retargetClipBetweenSkeletons(
      animLoaded.animations[0],
      animLoaded.scene,
      srcSkel,
      skelLoaded.scene,
      dstSkel,
      { fps: 24 },
    );
    expect(toNative.usedSwingTwist).toBe(false);
    expect(toNative.clip.tracks.length).toBe(animLoaded.animations[0].tracks.length);
  });

  it('retargets across Quaternius UAL, Mixamo, and Viggle 441-bone packs when locally staged', async () => {
    const packsRoot = path.resolve(process.cwd(), 'packages/motion-data/packs');
    const ualPath = path.join(packsRoot, 'ual/UAL1_Standard.glb');
    const mixamoPath = path.join(packsRoot, 'mixamo/walking.glb');
    const vigglePath = path.join(packsRoot, 'viggle/walking.glb');
    if (!fs.existsSync(ualPath) || !fs.existsSync(mixamoPath) || !fs.existsSync(vigglePath)) {
      return; // optional gitignored packs not staged in CI
    }

    const loadDisk = async (p: string) => {
      const b = fs.readFileSync(p);
      return loadGlbAsset(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
    };

    const [ual, mixamo, viggle] = await Promise.all([
      loadDisk(ualPath),
      loadDisk(mixamoPath),
      loadDisk(vigglePath),
    ]);

    const procArm = buildRigTemplateArmature(SkeletonType.Human);
    const procSkel = new Skeleton(Utility.bone_list_from_hierarchy(procArm.children[0]));

    const ualSkel = ual.skeletons[0] ?? new Skeleton(Utility.bone_list_from_hierarchy(ual.scene));
    const mixSkel = mixamo.skeletons[0] ?? new Skeleton(Utility.bone_list_from_hierarchy(mixamo.scene));
    const vigSkel = viggle.skeletons[0] ?? new Skeleton(Utility.bone_list_from_hierarchy(viggle.scene));

    // UAL Walk_Loop -> Procedural Mannequin
    const ualWalk = ual.animations.find((c) => c.name === 'Walk_Loop') ?? ual.animations[0];
    const ualToProc = retargetClipBetweenSkeletons(ualWalk, ual.scene, ualSkel, procArm, procSkel, { fps: 24 });
    expect(ualToProc.usedSwingTwist).toBe(true);
    expect(ualToProc.clip.tracks.length).toBeGreaterThan(10);

    // Mixamo walking -> Procedural Mannequin
    const mixToProc = retargetClipBetweenSkeletons(mixamo.animations[0], mixamo.scene, mixSkel, procArm, procSkel, { fps: 24 });
    expect(mixToProc.usedSwingTwist).toBe(true);
    expect(mixToProc.clip.tracks.length).toBeGreaterThan(10);

    // Viggle 441-bone MetaHuman walking -> Procedural Mannequin
    const vigToProc = retargetClipBetweenSkeletons(viggle.animations[0], viggle.scene, vigSkel, procArm, procSkel, { fps: 24 });
    expect(vigToProc.usedSwingTwist).toBe(true);
    expect(vigToProc.clip.tracks.length).toBeGreaterThan(10);

    // Cross-rig: Mixamo 65-bone -> UAL 65-bone via canonical hub
    const mixToUal = retargetClipBetweenSkeletons(mixamo.animations[0], mixamo.scene, mixSkel, ual.scene, ualSkel, { fps: 24 });
    expect(mixToUal.usedSwingTwist).toBe(true);
    expect(mixToUal.clip.tracks.length).toBeGreaterThan(10);

    // Regression: passing targetRestTransforms produces identical output even when live target is mid-animation!
    const procRest = RetargetUtils.capture_bone_rest_transforms(procSkel);
    const upperArmL = procSkel.bones.find((b) => b.name === 'upperarm_l')!;
    const cleanRetarget = retargetClipBetweenSkeletons(
      ualWalk,
      ual.scene,
      ualSkel,
      procArm,
      procSkel,
      { fps: 24, targetRestTransforms: procRest },
    );
    // Perturb live skeleton (simulating Idle_Breathing mid-playback)
    upperArmL.rotation.set(0.4, -0.3, -1.2);
    procArm.updateMatrixWorld(true);
    const midAnimRetarget = retargetClipBetweenSkeletons(
      ualWalk,
      ual.scene,
      ualSkel,
      procArm,
      procSkel,
      { fps: 24, targetRestTransforms: procRest },
    );
    const tA = cleanRetarget.clip.tracks.find((t) => t.name === 'upperarm_l.quaternion')!;
    const tB = midAnimRetarget.clip.tracks.find((t) => t.name === 'upperarm_l.quaternion')!;
    expect(tA.values.length).toBe(tB.values.length);
    for (let i = 0; i < Math.min(16, tA.values.length); i++) {
      expect(tB.values[i]).toBeCloseTo(tA.values[i], 4);
    }
  });
});
