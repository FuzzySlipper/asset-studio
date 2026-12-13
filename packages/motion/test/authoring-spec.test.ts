import { beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { AnimationMixer, Vector3 } from 'three';
import { createHuman, presetParams, applyTwistAndHelperSolve, type HumanModel } from '@asset-studio/parahuman';
import { initMpfbPacksFromDir } from '../../parahuman/src/node.js';
import { buildBuiltinParahumanClips, createParahumanControlRig } from '../src/parahuman.js';
import {
  BUILTIN_PARAHUMAN_SPECS,
  compileMotion,
  evaluateMotionAt,
  resolvePreviewViews,
  runMotion,
  type ControlRig,
  type MotionSpec,
} from '../src/authoring/index.js';

const PACKS = path.resolve(process.cwd(), 'packages/parahuman-data/packs');
const hasPacks = fs.existsSync(path.join(PACKS, 'mesh.aspack'));

const spec = (layers: MotionSpec['layers'], extra: Partial<MotionSpec> = {}): MotionSpec => ({
  schema: 'motion-spec/1',
  rig: 'parahuman-mpfb-123-v1',
  name: 'Test',
  duration: 2,
  layers,
  ...extra,
});

const WAVE: MotionSpec = spec(
  [
    { primitive: 'arm.raise', side: 'R', start: 0, end: 0.5, params: { raise: 150, direction: 20 } },
    { track: 'R.elbow.bend', keys: [[0, 12], [0.5, 100]] },
    { primitive: 'oscillate', start: 0.5, end: 1.6, params: { control: 'R.elbow.bend', from: 80, to: 115, hz: 2.5 } },
    { track: 'R.hand.curl', keys: [[0, 0.2], [0.3, 0.7], [0.6, 0]] },
  ],
  { name: 'Wave Start', duration: 1.6 },
);

describe.skipIf(!hasPacks)('motion authoring: motion spec', () => {
  let human: HumanModel;
  let rig: ControlRig;

  beforeAll(async () => {
    await initMpfbPacksFromDir(PACKS);
    human = createHuman({ params: presetParams('mpfb-wayfarer'), surfaceMode: 'stick', quality: 'low' });
    rig = createParahumanControlRig(human);
  }, 60_000);

  it('reports structural problems with paths and suggestions', () => {
    const bad = compileMotion(
      {
        schema: 'motion-spec/1',
        rig: 'parahuman-mpfb-123-v1',
        name: 'Bad',
        duration: 1,
        layers: [
          { track: 'R.elbow.flex', keys: [[0, 0]] },
          { track: 'R.elbow.bend', keys: [[0.5, 10], [0.2, 20]] },
          { primitive: 'arm.raise', start: 0, end: 1 },
          { primitive: 'arm.raise', side: 'L', start: 0, end: 1, params: { height: 3 } },
          { primitive: 'teleport', start: 0, end: 1 },
        ],
      } as MotionSpec,
      rig,
    );
    expect(bad.errors).toEqual([
      'layers[0].track: unknown control "R.elbow.flex" (did you mean R.elbow.bend?)',
      'layers[1].keys[1]: times must increase',
      'layers[2].side: "arm.raise" needs side "L", "R" or "both"',
      'layers[3].params.height: unknown parameter (available: raise, direction)',
      expect.stringMatching(/^layers\[4\].primitive: unknown primitive "teleport"/),
    ]);
  });

  it('evaluates keyframed tracks with easing, holds and additive layers', () => {
    const c = compileMotion(
      spec([
        { track: 'R.elbow.bend', keys: [[0.5, 20], [1.5, 120]], ease: 'linear' },
        { track: 'head.turn', keys: [[0, 0], [1, 40]], hold: false },
        { track: 'R.elbow.bend', mode: 'add', keys: [[0, 5], [2, 5]] },
      ]),
      rig,
    );
    expect(c.errors).toEqual([]);
    expect(evaluateMotionAt(c, 0)['R.elbow.bend']).toBeCloseTo(25, 6); // holds first key, +5 add layer
    expect(evaluateMotionAt(c, 1)['R.elbow.bend']).toBeCloseTo(75, 6);
    expect(evaluateMotionAt(c, 2)['R.elbow.bend']).toBeCloseTo(125, 6);
    expect(evaluateMotionAt(c, 0.5)['head.turn']).toBeCloseTo(20, 6); // inOut at the midpoint
    expect(evaluateMotionAt(c, 1.5)['head.turn']).toBe(0); // no hold: falls back to the stance
  });

  it('ramps primitives from whatever is underneath and oscillates from the start value', () => {
    const c = compileMotion(WAVE, rig);
    expect(c.errors).toEqual([]);
    expect(evaluateMotionAt(c, 0)['R.arm.raise']).toBeCloseTo(8, 6); // relaxed stance
    expect(evaluateMotionAt(c, 0.25)['R.arm.raise']).toBeCloseTo(79, 6);
    expect(evaluateMotionAt(c, 1.2)['R.arm.raise']).toBeCloseTo(150, 6); // held
    expect(evaluateMotionAt(c, 0.5)['R.elbow.bend']).toBeCloseTo(100, 6); // oscillator fades in from the track value
    const mid = evaluateMotionAt(c, 0.6);
    expect(mid['R.elbow.bend']).toBeGreaterThan(80);
    expect(mid['R.elbow.bend']).toBeLessThan(115);
  });

  it('validates a clean wave with no clamps or collisions', () => {
    const { report } = runMotion(WAVE, rig);
    expect(report.ok).toBe(true);
    expect(report.id).toBe('wave-start');
    expect(report.frames).toBe(49);
    expect(report.clamps).toEqual([]);
    expect(report.collisions).toEqual([]);
    expect(report.diagnostics?.[0].points.hand_r).toHaveLength(3);
    // Hand is up near head height while waving
    const atWave = report.diagnostics!.find((d) => d.t >= 1)!;
    expect(atWave.points.hand_r[1]).toBeGreaterThan(1.5);
  });

  it('reports clamps, collisions (errors when strict) and loop mismatches', () => {
    const clamped = runMotion(spec([{ track: 'R.elbow.bend', keys: [[0, 12], [1, 200]] }]), rig).report;
    expect(clamped.ok).toBe(true);
    expect(clamped.clamps[0]).toMatchObject({ control: 'R.elbow.bend', reason: 'range', worst: { requested: 200, applied: 150 } });

    const intoBelly = spec(
      [
        { track: 'R.arm.raise', keys: [[0, 15]] },
        { track: 'R.arm.direction', keys: [[0, 90]] },
        { track: 'R.elbow.bend', keys: [[0, 12], [1, 120]] },
        { track: 'R.arm.twist', keys: [[0, -70]] },
      ],
      { loop: true },
    );
    const loose = runMotion(intoBelly, rig).report;
    expect(loose.ok).toBe(true);
    expect(loose.collisions.map((c) => `${c.a}/${c.b}`)).toContain('R.forearm/chest');
    expect(loose.warnings.join(' ')).toMatch(/loop: last frame differs from the first \(R\.elbow\.bend/);
    const strict = runMotion(intoBelly, rig, { strict: true }).report;
    expect(strict.ok).toBe(false);
    expect(strict.errors.some((e) => /^collision: R\.forearm enters chest at /.test(e))).toBe(true);
  });

  it('crouches with the feet roughly planted', () => {
    rig.apply({}, rig.stance('relaxed'));
    const foot0 = rig.bonePosition('foot_l');
    const pelvis0 = rig.bonePosition('pelvis');
    const { report, frames } = runMotion(spec([{ primitive: 'crouch', start: 0, end: 1, params: { drop: 0.15 } }]), rig);
    expect(report.ok).toBe(true);
    expect(report.clamps).toEqual([]);
    rig.apply(frames!.at(-1)!.values, frames!.at(-1)!.values);
    expect(rig.bonePosition('pelvis').y).toBeCloseTo(pelvis0.y - 0.15, 3);
    const foot = rig.bonePosition('foot_l');
    expect(foot.distanceTo(foot0)).toBeLessThan(0.03);
    expect(frames!.at(-1)!.values['L.knee.bend']).toBeGreaterThan(60);
    rig.reset();
  });

  it('bakes a clip that replays the resolved pose on the Parahuman', () => {
    const { report, clip, frames } = runMotion(WAVE, rig, { bake: true });
    expect(report.ok).toBe(true);
    expect(clip!.duration).toBeCloseTo(1.6, 6);
    const names = new Set(clip!.tracks.map((t) => t.name));
    expect(names.has('upperarm_r.quaternion')).toBe(true);
    expect(names.has('index_02_r.quaternion')).toBe(true); // hand curl
    // The left arm holds the relaxed stance, which differs from the bind pose, so it is keyed too;
    // bones that never leave their bind pose (e.g. the eyes) are left out.
    expect(names.has('upperarm_l.quaternion')).toBe(true);
    expect(names.has('eye.L.quaternion')).toBe(false);

    const t = 1.0;
    const expected = frames!.find((f) => Math.abs(f.t - t) < 1e-9)!.values;
    rig.apply(expected, expected);
    const want = new Map(rig.bones.map((b) => [b.name, b.quaternion.clone()]));
    rig.reset();

    const mixer = new AnimationMixer(human.root);
    const action = mixer.clipAction(clip!);
    action.play();
    action.time = t;
    mixer.update(0);
    applyTwistAndHelperSolve(human.skeleton.mpfbRig!);
    for (const b of rig.bones) {
      if (!names.has(`${b.name}.quaternion`)) continue;
      expect(1 - Math.abs(b.quaternion.dot(want.get(b.name)!))).toBeLessThan(1e-6);
    }
    mixer.stopAllAction();
    rig.reset();
    expect(new Vector3().copy(rig.bonePosition('hand_r')).length()).toBeGreaterThan(0);
  });

  it('resolvePreviewViews expands turnaround sets, custom azimuth/elevation, and rejects unknown names', () => {
    const turn = resolvePreviewViews(['turnaround']);
    expect(turn.map((v) => v.label)).toEqual(['front', 'right', 'back', 'left']);
    expect(turn.map((v) => v.azimuth)).toEqual([0, -90, 180, 90]);

    const custom = resolvePreviewViews([], 35, 12);
    expect(custom).toHaveLength(1);
    expect(custom[0]).toMatchObject({ azimuth: 35, elevation: 12 });

    expect(() => resolvePreviewViews(['sideways'])).toThrow(/unknown preview view/i);
  });

  it('all bundled example specs in docs/motion/specs validate strictly with zero clamps or overlaps', () => {
    const specsDir = path.resolve(process.cwd(), 'docs/motion/specs');
    const files = fs.readdirSync(specsDir).filter((f) => f.endsWith('.motion.json')).sort();
    expect(files.length).toBeGreaterThanOrEqual(6);
    for (const file of files) {
      const s = JSON.parse(fs.readFileSync(path.join(specsDir, file), 'utf8')) as MotionSpec;
      const { report } = runMotion(s, rig, { strict: true, diagnostics: false });
      expect(report.ok, `${file}: ${report.errors.join('; ')}`).toBe(true);
      expect(report.warnings, `${file} warnings`).toEqual([]);
      expect(report.clamps, `${file} clamps`).toEqual([]);
      expect(report.collisions, `${file} collisions`).toEqual([]);
    }
  });

  it('BUILTIN_PARAHUMAN_SPECS stay in sync with docs/motion/specs and buildBuiltinParahumanClips bakes native clips', () => {
    const specsDir = path.resolve(process.cwd(), 'docs/motion/specs');
    const canonicalIds = ['standing-idle', 'walk', 'wave', 'jump'];
    expect(BUILTIN_PARAHUMAN_SPECS.map((s) => s.id)).toEqual(canonicalIds);
    for (let i = 0; i < canonicalIds.length; i++) {
      const disk = JSON.parse(
        fs.readFileSync(path.join(specsDir, `${canonicalIds[i]}.motion.json`), 'utf8'),
      ) as MotionSpec;
      expect(BUILTIN_PARAHUMAN_SPECS[i]).toEqual(disk);
    }

    const baked = buildBuiltinParahumanClips(human);
    expect(baked.map((b) => b.spec.name)).toEqual(['Standing-Idle', 'Walk', 'Wave', 'Jump']);
    for (const { clip } of baked) {
      expect(clip.tracks.length).toBeGreaterThan(10);
      expect(['Idle_Breathing', 'Walk_Cycle', 'Wave_Greeting', 'Jump_Hop']).not.toContain(clip.name);
    }
  });
});
