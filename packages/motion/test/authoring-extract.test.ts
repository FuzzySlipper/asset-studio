import { beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createHuman, presetParams, applyTwistAndHelperSolve, type HumanModel } from '@asset-studio/parahuman';
import { initMpfbPacksFromDir } from '../../parahuman/src/node.js';
import { createParahumanControlRig } from '../src/parahuman.js';
import {
  compareMotionToClip,
  extractMotionSpecFromClip,
  runMotion,
  simplifyTrack,
  type ControlRig,
  type MotionSpec,
} from '../src/authoring/index.js';

const PACKS = path.resolve(process.cwd(), 'packages/parahuman-data/packs');
const hasPacks = fs.existsSync(path.join(PACKS, 'mesh.aspack'));

describe('motion extract & compare', () => {
  it('simplifyTrack collapses linear segments and preserves peaks within tolerance', () => {
    const times = [0, 0.25, 0.5, 0.75, 1.0, 1.25, 1.5, 1.75, 2.0];
    const values = [0, 25, 50, 75, 100, 75, 50, 25, 0];
    const keys = simplifyTrack(times, values, 1.0);
    expect(keys).toEqual([
      [0, 0],
      [1, 100],
      [2, 0],
    ]);
  });

  describe.skipIf(!hasPacks)('Parahuman clip round-trip', () => {
    let human: HumanModel;
    let rig: ControlRig;

    beforeAll(async () => {
      await initMpfbPacksFromDir(PACKS);
      human = createHuman({ params: presetParams('mpfb-wayfarer'), surfaceMode: 'stick', quality: 'low' });
      human.root.updateMatrixWorld(true);
      rig = createParahumanControlRig(human);
    });

    it('extracts a sparse, strictly valid motion-spec/1 from a baked wave clip with low end-effector error', () => {
      const wavePath = path.resolve(process.cwd(), 'docs/motion/specs/wave.motion.json');
      const waveSpec = JSON.parse(fs.readFileSync(wavePath, 'utf8')) as MotionSpec;
      const { clip } = runMotion(waveSpec, rig, { bake: true, diagnostics: false });
      expect(clip).toBeDefined();

      const extracted = extractMotionSpecFromClip(clip!, rig, human.root, {
        fps: 30,
        toleranceDeg: 2.0,
        postSolve: () => applyTwistAndHelperSolve(human.skeleton.mpfbRig!),
      });

      // Sparse keyframes: far fewer than 91 frames per active track and well under half the 56 controls.
      expect(extracted.stats.activeTracks).toBeGreaterThanOrEqual(4);
      expect(extracted.stats.activeTracks).toBeLessThan(30);
      expect(extracted.stats.totalKeys).toBeLessThan(extracted.stats.activeTracks * 30);

      // Strictly valid and accurate end-effector reconstruction.
      expect(extracted.comparison.report.ok).toBe(true);
      expect(extracted.comparison.meanErrorMm).toBeLessThan(12);
      expect(extracted.comparison.maxErrorMm).toBeLessThan(35);
      expect(extracted.comparison.worstFrames.length).toBeGreaterThan(0);
    });

    it('compareMotionToClip detects intentional pose mismatch and pinpoints the wrong control', () => {
      const wavePath = path.resolve(process.cwd(), 'docs/motion/specs/wave.motion.json');
      const waveSpec = JSON.parse(fs.readFileSync(wavePath, 'utf8')) as MotionSpec;
      const { clip } = runMotion(waveSpec, rig, { bake: true, diagnostics: false });

      // Empty spec (same base stance, no wave) compared against Wave should show large R hand error and R.arm.raise diff.
      const relaxedOnly: MotionSpec = {
        schema: 'motion-spec/1',
        rig: 'parahuman-mpfb-123-v1',
        name: 'RelaxedOnly',
        duration: waveSpec.duration,
        stance: waveSpec.stance,
        layers: [],
      };
      const cmp = compareMotionToClip(relaxedOnly, clip!, rig, human.root, {
        fps: 15,
        postSolve: () => applyTwistAndHelperSolve(human.skeleton.mpfbRig!),
      });

      expect(cmp.perBone.hand_r.maxMm).toBeGreaterThan(400);
      expect(cmp.perBone.hand_l.maxMm, JSON.stringify({ perBone: cmp.perBone, diffs: cmp.topControlDiffs.slice(0, 5) })).toBeLessThan(60);
      expect(cmp.topControlDiffs.some((d) => d.control === 'R.arm.raise')).toBe(true);
    });
  });
});
