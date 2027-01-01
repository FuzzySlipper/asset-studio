import fs from 'node:fs';
import path from 'node:path';
import { createHuman, presetParams, type HumanModel } from '@asset-studio/parahuman';
import { AnimationClip, VectorKeyframeTrack } from 'three';
import { beforeAll, describe, expect, it } from 'vitest';
import { initMpfbPacksFromDir } from '../../parahuman/src/node.js';
import {
  applySeatHeightFit,
  auditGlbAnimation,
  buildCanonicalUe5Skeleton,
  buildFpsStarterPack,
  buildFpsWeaponProxy,
  defaultFpsPropConfig,
  exportSkeletonOnlyClipsGlb,
  MOTION_SPEC_SCHEMA,
  runMotion,
  validateMotionPackSpec,
  validateMotionSeedLibrary,
  type MotionSpec,
} from '../src/index.js';
import { createParahumanControlRig } from '../src/parahuman.js';

// Polyfill FileReader for Three.js GLTFExporter in Node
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
          this.onload?.({ target: this });
          this.onloadend?.({ target: this });
        })
        .catch((e) => this.onerror?.(e));
    }
  }
  (globalThis as unknown as { FileReader: unknown }).FileReader = NodeFileReader;
}

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

describe('Bucket C: combat seeds, FPS melee pack, seat-height fit, and poseKind audit', () => {
  let human: HumanModel;

  beforeAll(async () => {
    await initMpfbPacksFromDir(path.join(REPO_ROOT, 'assets', 'parahuman'));
    human = await createHuman({
      params: presetParams('adult_neutral'),
      surface: 'stick',
      quality: 'low',
    });
  }, 60_000);

  it('expands init-fps --archetype melee with idle, slash LR, overhead, guard, guard jolt, and open', () => {
    const pack = buildFpsStarterPack('melee', { inlineAnchor: true });
    const ids = pack.specs.map((s) => s.id);
    for (const want of [
      'fps_melee_idle',
      'fps_melee_slash',
      'fps_melee_slash_lr',
      'fps_melee_overhead',
      'fps_melee_guard',
      'fps_melee_guard_jolt',
      'fps_melee_open',
      'fps_throw',
    ]) {
      expect(ids).toContain(want);
    }

    const rig = createParahumanControlRig(human);
    const eyeAnchorRest = human.getEyeAnchorRest();
    for (const entry of pack.specs) {
      const { report, clip } = runMotion(entry.spec, rig, {
        bake: true,
        diagnostics: false,
        weaponIk: { eyeAnchorRest },
      });
      expect(report.ok, `${entry.id}: ${report.errors.join('; ')}`).toBe(true);
      expect(clip?.tracks.length ?? 0).toBeGreaterThan(0);
    }
    rig.reset();
  }, 30_000);

  it('builds valid procedural weapon proxy geometry for every export-prop preset', () => {
    for (const preset of ['sword', 'pistol', 'rifle', 'axe', 'dagger', 'hammer', 'tongs'] as const) {
      const proxy = buildFpsWeaponProxy(defaultFpsPropConfig(preset));
      expect(proxy.children.length).toBeGreaterThan(0);
    }
  });

  it('validates all 7 third-person combat Golden Seeds and combat_melee.pack.json with zero errors or clamps', () => {
    const libPath = path.join(REPO_ROOT, 'docs', 'motion', 'library', 'index.json');
    const libRaw = JSON.parse(fs.readFileSync(libPath, 'utf8'));
    const libVal = validateMotionSeedLibrary(libRaw);
    expect(libVal.ok, libVal.errors.join('; ')).toBe(true);

    const packPath = path.join(REPO_ROOT, 'docs', 'motion', 'specs', 'packs', 'combat_melee.pack.json');
    const packRaw = JSON.parse(fs.readFileSync(packPath, 'utf8'));
    const packVal = validateMotionPackSpec(packRaw);
    expect(packVal.ok, packVal.errors.join('; ')).toBe(true);

    const specFiles = [
      'combat_melee_ready_idle.motion.json',
      'combat_melee_guard.motion.json',
      'combat_melee_slash_right.motion.json',
      'combat_melee_slash_overhead.motion.json',
      'combat_melee_thrust.motion.json',
      'combat_hit_flinch.motion.json',
      'combat_kneel.motion.json',
    ];
    const rig = createParahumanControlRig(human);
    for (const fname of specFiles) {
      const spec = JSON.parse(
        fs.readFileSync(path.join(REPO_ROOT, 'docs', 'motion', 'library', 'specs', fname), 'utf8'),
      ) as MotionSpec;
      const { report, clip } = runMotion(spec, rig, { bake: true, diagnostics: false });
      expect(report.ok, `${fname}: ${report.errors.join('; ')}`).toBe(true);
      expect(report.clamps, `${fname} should not clamp`).toHaveLength(0);
      expect(clip?.tracks.length ?? 0).toBeGreaterThan(0);
    }
    rig.reset();
  }, 30_000);

  it('adapts seated hip drop and knee bend proportionally across short and tall skeletons via applySeatHeightFit', () => {
    const shortSkel = buildCanonicalUe5Skeleton('ue5-core-82');
    const tallSkel = buildCanonicalUe5Skeleton('ue5-core-82');
    // Uniformly scale joint local translations to synthesize a shorter (~0.88x) vs taller (~1.12x) frame
    for (const b of shortSkel.skeleton.bones) {
      if (b.name !== 'root') b.position.multiplyScalar(0.88);
    }
    for (const b of tallSkel.skeleton.bones) {
      if (b.name !== 'root') b.position.multiplyScalar(1.12);
    }
    shortSkel.root.updateMatrixWorld(true);
    tallSkel.root.updateMatrixWorld(true);

    const baseSitSpec: MotionSpec = {
      schema: MOTION_SPEC_SCHEMA,
      rig: 'parahuman-mpfb-123-v1',
      id: 'shared_sit',
      name: 'Shared_Sit',
      fps: 30,
      duration: 2,
      loop: true,
      stance: { from: 'relaxed', values: { 'spine.bend': 4 } },
      layers: [],
    };

    const shortFit = applySeatHeightFit(baseSitSpec, shortSkel.skeleton, 0.45);
    const tallFit = applySeatHeightFit(baseSitSpec, tallSkel.skeleton, 0.45);

    // Original spec is not mutated
    expect((baseSitSpec.stance as { values: Record<string, number> }).values['pelvis.height']).toBeUndefined();

    // Taller character must drop hips further (more negative pelvis.height) and bend knees deeper for the same 0.45 m seat
    expect(tallFit.pelvisDropM).toBeGreaterThan(shortFit.pelvisDropM);
    expect(tallFit.values['pelvis.height']).toBeLessThan(shortFit.values['pelvis.height']);
    expect(tallFit.bendDeg).toBeGreaterThan(shortFit.bendDeg);
    expect(shortFit.values['L.leg.raise']).toBe(shortFit.values['R.knee.bend']);
    // Existing stance keys (e.g. spine.bend) are preserved
    expect((tallFit.spec.stance as { values: Record<string, number> }).values['spine.bend']).toBe(4);
  });

  it('respects poseKind="kneel"|"prone" and floorClipExempt in auditGlbAnimation', async () => {
    const built = buildCanonicalUe5Skeleton('ue5-core-82');
    const pelvis = built.skeleton.bones.find((b) => b.name === 'pelvis')!;
    const restPos = pelvis.position.clone();
    // Create a clip that drops pelvis by 0.55 m (to ~0.41 m) so feet plunge below floor without finisher lift
    const clip = new AnimationClip('Custom_Action', 1.0, [
      new VectorKeyframeTrack('pelvis.position', [0, 0.5, 1.0], [
        restPos.x,
        restPos.y - 0.55,
        restPos.z,
        restPos.x,
        restPos.y - 0.55,
        restPos.z,
        restPos.x,
        restPos.y - 0.55,
        restPos.z,
      ]),
    ]);
    const glb = await exportSkeletonOnlyClipsGlb(built.skeleton, [{ clip }], {
      rig: 'ue5-core-82',
      fps: 30,
    });

    // Default standing audit fails on foot-floor-clip (and possibly hips-height-range)
    const standing = await auditGlbAnimation(glb, {
      targetRig: 'ue5-core-82',
      strictHumanoid: true,
    });
    expect(standing.ok).toBe(false);
    expect(standing.issues.some((i) => i.code === 'foot-floor-clip' && i.severity === 'error')).toBe(true);

    // poseKind="kneel" + floorClipExempt=true downgrades floor clip to info and passes hips bounds
    const kneel = await auditGlbAnimation(glb, {
      targetRig: 'ue5-core-82',
      strictHumanoid: true,
      poseKind: 'kneel',
      floorClipExempt: true,
    });
    expect(kneel.ok, kneel.issues.map((i) => `${i.severity}:${i.code}:${i.message}`).join('\n')).toBe(true);
    expect(kneel.issues.some((i) => i.code === 'foot-floor-clip' && i.severity === 'info')).toBe(true);

    // poseKind="prone" also exempts floor-clip automatically
    const prone = await auditGlbAnimation(glb, {
      targetRig: 'ue5-core-82',
      strictHumanoid: true,
      poseKind: 'prone',
    });
    expect(prone.ok, prone.issues.map((i) => `${i.severity}:${i.code}:${i.message}`).join('\n')).toBe(true);
  });
});
