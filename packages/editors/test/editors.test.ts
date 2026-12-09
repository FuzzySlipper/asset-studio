import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { AnimationMixer, Skeleton, Vector3 } from 'three';
import { DEFAULT_FX_SPEC, normalizeFxSpec } from '../src/fx-editor.js';
import { DEFAULT_PREFAB_SPEC } from '../src/prefab-editor.js';
import {
  applyTwistAndHelperSolve,
  createHuman,
  presetParams,
} from '@asset-studio/parahuman';
import { initMpfbPacksFromDir } from '../../parahuman/src/node.js';
import {
  buildBuiltinHumanClips,
  buildRigTemplateArmature,
  loadGlbAsset,
  retargetClipBetweenSkeletons,
  RetargetUtils,
  SkeletonType,
  Utility,
} from '@asset-studio/motion';

describe('@asset-studio/editors canonical FX & Prefab schemas', () => {
  it('uses canonical size_curve, color_curve, and lights[] in DEFAULT_FX_SPEC', () => {
    expect(DEFAULT_FX_SPEC.type).toBe('fx');
    expect(DEFAULT_FX_SPEC.particles?.[0]?.size_curve?.length).toBeGreaterThanOrEqual(2);
    expect(DEFAULT_FX_SPEC.particles?.[0]?.color_curve?.length).toBeGreaterThanOrEqual(2);
    expect(DEFAULT_FX_SPEC.lights?.length).toBe(1);
    expect(DEFAULT_FX_SPEC.light).toBeUndefined();
  });

  it('normalizes legacy size_start/color_start/light fields into canonical curves & lights[]', () => {
    const norm = normalizeFxSpec({
      id: 'legacy_spark',
      particles: [
        {
          mode: 'burst',
          blend: 'additive',
          burst: 16,
          size_start: 0.12,
          size_end: 0.02,
          color_start: '#ffaa44',
          color_end: '#aa2200',
        },
      ],
      light: { color: '#ffaa44', intensity: 2.0, range: 4.0 },
    });

    expect(norm.type).toBe('fx');
    expect(norm.particles?.[0]?.size_curve).toEqual([
      { age: 0, value: 0.12 },
      { age: 1, value: 0.02 },
    ]);
    expect(norm.particles?.[0]?.color_curve).toEqual([
      { age: 0, color: '#ffaa44ff' },
      { age: 1, color: '#aa220000' },
    ]);
    expect(norm.lights).toHaveLength(1);
    expect(norm.lights?.[0]?.color).toBe('#ffaa44');
    expect(norm.light).toBeUndefined();
  });

  it('provides valid stateful DEFAULT_PREFAB_SPEC', () => {
    expect(DEFAULT_PREFAB_SPEC.type).toBe('prefab');
    expect(DEFAULT_PREFAB_SPEC.default_state).toBe('lit');
    expect(DEFAULT_PREFAB_SPEC.states?.some((s) => s.id === DEFAULT_PREFAB_SPEC.default_state)).toBe(true);
  });
});

describe('Motion Studio + Parahuman MPFB2 retargeting', () => {
  it('retargets clips cleanly onto a 123-bone MPFB2 Parahuman across styled/mannequin/stick modes', async () => {
    const mpfbDir = path.resolve(process.cwd(), 'packages/parahuman-data/packs');
    if (!fs.existsSync(path.join(mpfbDir, 'mesh.aspack'))) {
      return; // optional gitignored MPFB2 packs not present
    }
    await initMpfbPacksFromDir(mpfbDir);

    const human = createHuman({
      params: presetParams('mpfb-wayfarer'),
      surfaceMode: 'mannequin',
      quality: 'low',
    });
    const skel = human.skeleton.skeleton;
    const rest = RetargetUtils.capture_bone_rest_transforms(skel);
    expect(skel.bones.length).toBeGreaterThanOrEqual(120);

    // Retarget built-in Walk_Cycle (T-pose) onto Parahuman (A-pose)
    const srcArm = buildRigTemplateArmature(SkeletonType.Human);
    const srcSkel = new Skeleton(Utility.bone_list_from_hierarchy(srcArm.children[0]));
    const walk = buildBuiltinHumanClips().find((c) => c.name === 'Walk_Cycle')!;
    const ret = retargetClipBetweenSkeletons(walk, srcArm, srcSkel, human.root, skel, {
      fps: 24,
      targetRestTransforms: rest,
    });
    expect(ret.usedSwingTwist).toBe(true);
    expect(ret.clip.tracks.length).toBeGreaterThan(20);

    // Play on human.root (NOT just a child SkinnedMesh!) and verify arm hangs naturally downward (y < shoulder y)
    const mixer = new AnimationMixer(human.root);
    const action = mixer.clipAction(ret.clip);
    action.play();
    mixer.setTime(0.25);
    mixer.update(0);
    if (human.skeleton.mpfbRig) {
      applyTwistAndHelperSolve(human.skeleton.mpfbRig);
    }
    human.root.updateMatrixWorld(true);

    const upperL = skel.bones.find((b) => b.name === 'upperarm_l')!;
    const lowerL = skel.bones.find((b) => b.name === 'lowerarm_l')!;
    const upperPos = upperL.getWorldPosition(new Vector3());
    const lowerPos = lowerL.getWorldPosition(new Vector3());
    // Elbow should be below shoulder (natural relaxed walk arm), and on the left side (x > 0)
    expect(lowerPos.y).toBeLessThan(upperPos.y);
    expect(lowerPos.x).toBeGreaterThan(0);

    // Switching surface modes styled -> stick -> mannequin preserves skeleton cleanly
    human.setSurfaceMode('stick');
    expect(human.surfaceMode).toBe('stick');
    human.setSurfaceMode('styled');
    expect(human.surfaceMode).toBe('styled');

    // If local UAL pack is staged, verify UAL Walk_Loop retargets onto Parahuman cleanly too
    const ualPath = path.resolve(process.cwd(), 'packages/motion-data/packs/ual/UAL1_Standard.glb');
    if (fs.existsSync(ualPath)) {
      const b = fs.readFileSync(ualPath);
      const ual = await loadGlbAsset(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
      const ualSkel = ual.skeletons[0] ?? new Skeleton(Utility.bone_list_from_hierarchy(ual.scene));
      const ualWalk = ual.animations.find((c) => c.name === 'Walk_Loop')!;
      const ualToPara = retargetClipBetweenSkeletons(ualWalk, ual.scene, ualSkel, human.root, skel, {
        fps: 24,
        targetRestTransforms: rest,
      });
      expect(ualToPara.usedSwingTwist).toBe(true);
      expect(ualToPara.clip.tracks.length).toBeGreaterThan(20);
      // Verify finger bones are mapped and retargeted onto Parahuman's 30 finger bones
      const mappedFingers = Array.from(ualToPara.boneMapping.keys()).filter((b) =>
        /^(thumb|index|middle|ring|pinky)_0[123]_[lr]$/.test(b),
      );
      expect(mappedFingers.length).toBe(30);
      const idxTrack = ualToPara.clip.tracks.find((t) => t.name === 'index_01_l.quaternion');
      expect(idxTrack).toBeDefined();
      // Verify finger quaternion is actually animated (differs from identity/rest across the clip)
      const restIdx = rest[skel.bones.findIndex((b) => b.name === 'index_01_l')].quaternion;
      let maxDelta = 0;
      for (let k = 0; k < idxTrack!.values.length; k += 4) {
        const dot = Math.abs(
          idxTrack!.values[k] * restIdx.x +
            idxTrack!.values[k + 1] * restIdx.y +
            idxTrack!.values[k + 2] * restIdx.z +
            idxTrack!.values[k + 3] * restIdx.w,
        );
        maxDelta = Math.max(maxDelta, 1 - dot);
      }
      expect(maxDelta).toBeGreaterThan(0.001);
    }

    human.dispose();
  });
});
