import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  auditGlbAnimation,
  buildConformantCreatureRig,
  CREATURE_CLIP_SPEC_SCHEMA,
  describeCreatureClipGenerators,
  exportAuthoredCreatureClipsGlb,
  extractSkeletonFromGlbScene,
  generateCreatureClips,
  getCreatureClipGenerator,
  listCreatureClipGenerators,
  loadGlbAsset,
  measureCreatureSupportMetrics,
  PARACRITTER_MANIFEST_SCHEMA,
  registerCreatureClipGenerator,
  resolveRigProfile,
  unregisterCreatureClipGenerator,
  validateCreatureClipSpec,
  type CanonicalBoneSpec,
  type CreatureClipSpec,
  type CreatureFamilyId,
} from '../src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOTION_SRC_DIR = path.resolve(__dirname, '../src');
const CREATURE_CLIP_DIR = path.resolve(MOTION_SRC_DIR, 'authoring/creature-clip');
const PROC_BACKEND_DIR = path.resolve(CREATURE_CLIP_DIR, 'backends/procedural-animals');

function collectTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectTsFiles(full));
    else if (entry.isFile() && /\.(ts|tsx|js|mjs)$/.test(entry.name)) out.push(full);
  }
  return out;
}

describe('Paracritter B2: CreatureClipGenerator architecture & strict silo isolation', () => {
  it('enforces strict silo isolation for backends/procedural-animals/ with single registration line', () => {
    const allFiles = collectTsFiles(MOTION_SRC_DIR);
    const importers: string[] = [];
    const leakedSymbols: Array<{ file: string; token: string }> = [];
    const forbiddenInternalTokens = [
      'scapTopL',
      'scapTopR',
      'mcpL',
      'mcpR',
      'fcoffinL',
      'hcoffinL',
      'QuadrupedMotion',
      'createQuadrupedMotion',
    ];

    for (const file of allFiles) {
      if (file.startsWith(PROC_BACKEND_DIR + path.sep)) continue;
      const content = fs.readFileSync(file, 'utf8');
      const rel = path.relative(MOTION_SRC_DIR, file);

      if (/procedural-animals/.test(content)) {
        // Only `backends/index.ts` is permitted to import/register the procedural-animals backend
        if (/(?:from|import)\s+['"][^'"]*procedural-animals/.test(content)) {
          importers.push(rel);
        }
      }
      for (const tok of forbiddenInternalTokens) {
        if (content.includes(tok)) {
          leakedSymbols.push({ file: rel, token: tok });
        }
      }
    }

    expect(importers).toEqual(['authoring/creature-clip/backends/index.ts']);
    expect(leakedSymbols).toEqual([]);
  });

  it('contains zero sibling-repo or host-specific path dependencies in creature-clip authoring code', () => {
    const files = collectTsFiles(CREATURE_CLIP_DIR);
    const badPaths: Array<{ file: string; match: string }> = [];
    const forbidden = /\.\.\/(?:rusty-wandering|rusty-dagger|puppet-studio|asset-pipeline)|\/home\/agent/g;
    for (const file of files) {
      const text = fs.readFileSync(file, 'utf8');
      const hits = text.match(forbidden);
      if (hits) badPaths.push({ file: path.relative(CREATURE_CLIP_DIR, file), match: hits.join(', ') });
    }
    expect(badPaths).toEqual([]);
  });

  it('registers both backends and remains healthy if procedural-animals is unregistered', () => {
    const ids = listCreatureClipGenerators().map((g) => g.id);
    expect(ids).toContain('procedural-animals');
    expect(ids).toContain('declarative-gait');

    const procBackend = getCreatureClipGenerator('procedural-animals')!;
    expect(procBackend).toBeDefined();

    // Unregistering procedural-animals must leave declarative-gait and core intact
    expect(unregisterCreatureClipGenerator('procedural-animals')).toBe(true);
    try {
      expect(getCreatureClipGenerator('procedural-animals')).toBeUndefined();
      const res = generateCreatureClips({
        schema: CREATURE_CLIP_SPEC_SCHEMA,
        backend: 'declarative-gait',
        family: 'quad-v1',
        species: 'hipparion',
        clips: [{ id: 'walk' }],
      });
      expect(res.clips).toHaveLength(1);
      expect(res.clips[0].speed).toBeCloseTo(1.6, 2);
    } finally {
      registerCreatureClipGenerator(procBackend);
    }
    expect(getCreatureClipGenerator('procedural-animals')).toBeDefined();
  });

  it('derives supportHeightMetres strictly from rest supportReferenceBones above feet (never tail-inclusive bbox)', () => {
    const profile = resolveRigProfile('quad-v1');
    const makeQuadSpecs = (tailHeightY: number): CanonicalBoneSpec[] => [
      { name: 'root', parent: null, head: [0, 0, 0], tail: [0, 0.1, 0] },
      { name: 'pelvis', parent: 'root', head: [0, 0.80, -0.30], tail: [0, 0.80, -0.10] },
      { name: 'spine_01', parent: 'pelvis', head: [0, 0.80, -0.10], tail: [0, 0.82, 0.10] },
      { name: 'chest', parent: 'spine_01', head: [0, 0.82, 0.10], tail: [0, 0.84, 0.30] },
      { name: 'neck_01', parent: 'chest', head: [0, 0.84, 0.30], tail: [0, 0.96, 0.45] },
      { name: 'head', parent: 'neck_01', head: [0, 0.96, 0.45], tail: [0, 0.94, 0.65] },
      // Giant vertical plume tail reaching y = tailHeightY
      { name: 'tail_01', parent: 'pelvis', head: [0, 0.80, -0.35], tail: [0, tailHeightY, -0.90] },
      { name: 'tail_tip', parent: 'tail_01', head: [0, tailHeightY, -0.90], tail: [0, tailHeightY + 0.5, -1.0] },
      // Minimal symmetric limbs grounded at y = 0
      ...(['l', 'r'] as const).flatMap((side): CanonicalBoneSpec[] => {
        const sx = side === 'l' ? 1 : -1;
        return [
          { name: `front_upperarm_${side}`, parent: 'chest', head: [sx * 0.12, 0.72, 0.30], tail: [sx * 0.12, 0.48, 0.24] },
          { name: `front_forearm_${side}`, parent: `front_upperarm_${side}`, head: [sx * 0.12, 0.48, 0.24], tail: [sx * 0.12, 0.22, 0.28] },
          { name: `front_metacarpus_${side}`, parent: `front_forearm_${side}`, head: [sx * 0.12, 0.22, 0.28], tail: [sx * 0.12, 0.03, 0.29] },
          { name: `front_paw_${side}`, parent: `front_metacarpus_${side}`, head: [sx * 0.12, 0.03, 0.29], tail: [sx * 0.12, 0.0, 0.36] },
          { name: `front_toe_tip_${side}`, parent: `front_paw_${side}`, head: [sx * 0.12, 0.0, 0.36], tail: [sx * 0.12, 0.0, 0.39] },
          { name: `hind_thigh_${side}`, parent: 'pelvis', head: [sx * 0.12, 0.72, -0.30], tail: [sx * 0.12, 0.48, -0.22] },
          { name: `hind_shin_${side}`, parent: `hind_thigh_${side}`, head: [sx * 0.12, 0.48, -0.22], tail: [sx * 0.12, 0.22, -0.36] },
          { name: `hind_metatarsus_${side}`, parent: `hind_shin_${side}`, head: [sx * 0.12, 0.22, -0.36], tail: [sx * 0.12, 0.03, -0.32] },
          { name: `hind_paw_${side}`, parent: `hind_metatarsus_${side}`, head: [sx * 0.12, 0.03, -0.32], tail: [sx * 0.12, 0.0, -0.25] },
          { name: `hind_toe_tip_${side}`, parent: `hind_paw_${side}`, head: [sx * 0.12, 0.0, -0.25], tail: [sx * 0.12, 0.0, -0.22] },
        ];
      }),
    ];

    const normal = buildConformantCreatureRig(profile, makeQuadSpecs(0.70));
    const giantTail = buildConformantCreatureRig(profile, makeQuadSpecs(6.50));
    const mNormal = measureCreatureSupportMetrics(profile, normal.skeleton.bones, 'digitigrade');
    const mGiant = measureCreatureSupportMetrics(profile, giantTail.skeleton.bones, 'digitigrade');

    // Mean of pelvis (0.80) and chest (0.82) above feet (0.0) = 0.81 m, completely unaffected by 6.5m tail
    expect(mNormal.supportHeightMetres).toBeCloseTo(0.81, 3);
    expect(mGiant.supportHeightMetres).toBe(mNormal.supportHeightMetres);
  });
});

describe('Paracritter B2: procedural-animals backend (MIT quadruped kinematics)', () => {
  it('exposes all 16 researched mammal species tables via describe()', () => {
    const desc = describeCreatureClipGenerators().find((d) => d.id === 'procedural-animals')!;
    expect(desc).toBeDefined();
    expect(desc.supportedFamilies).toEqual(['quad-v1']);
    const speciesIds = desc.speciesPresets.map((s) => s.id);
    expect(speciesIds).toHaveLength(16);
    for (const sp of [
      'wolf', 'dog', 'fox', 'cat', 'lion', 'cheetah', 'bear', 'rat',
      'rabbit', 'horse', 'deer', 'cow', 'pig', 'sheep', 'goat', 'boar',
    ]) {
      expect(speciesIds).toContain(sp);
    }
  });

  it('bakes wolf (digitigrade) across idle, walk, trot, gallop, sit, eat, attack, die and passes B1 audit', async () => {
    const spec: CreatureClipSpec = {
      schema: CREATURE_CLIP_SPEC_SCHEMA,
      backend: 'procedural-animals',
      family: 'quad-v1',
      species: 'wolf',
      fps: 30,
      stripBreathingScale: true,
      clips: [
        { id: 'idle' },
        { id: 'walk' },
        { id: 'trot' },
        { id: 'gallop' },
        { id: 'sit' },
        { id: 'eat' },
        { id: 'attack' },
        { id: 'die' },
      ],
    };
    expect(validateCreatureClipSpec(spec).ok).toBe(true);

    const baked = generateCreatureClips(spec);
    expect(baked.footStyle).toBe('digitigrade');
    expect(baked.manifest.schema).toBe(PARACRITTER_MANIFEST_SCHEMA);
    expect(baked.manifest.contractVersion).toBe('creature-v1');
    expect(baked.manifest.body.originZMidMetres).toBe(0);
    expect(baked.clips).toHaveLength(8);

    // Breathing scale must be stripped by default (zero .scale tracks)
    for (const c of baked.clips) {
      expect(c.breathingScaleStripped).toBe(true);
      expect(c.clip.tracks.some((tr) => tr.name.endsWith('.scale'))).toBe(false);
    }

    const glb = await exportAuthoredCreatureClipsGlb(baked.targetRoot, baked.targetSkeleton, baked.clips, {
      family: baked.family,
      species: baked.species,
      backend: baked.backend,
      manifest: baked.manifest,
    });
    expect(glb.byteLength).toBeGreaterThan(20_000);

    for (const c of baked.clips) {
      const report = await auditGlbAnimation(glb, {
        targetRig: 'quad-v1',
        clipName: c.id,
        footStyle: 'digitigrade',
        loop: c.loops,
        plantsFeet: c.plantsFeet,
        clipSpeedMps: c.speed,
      });
      expect(report.ok, `wolf/${c.id} failed audit: ${JSON.stringify(report.issues)}`).toBe(true);
    }
  }, 30_000);

  it('bakes horse (unguligrade) across idle, walk, trot, canter, gallop, graze, lie, die and passes B1 audit', async () => {
    const baked = generateCreatureClips({
      schema: CREATURE_CLIP_SPEC_SCHEMA,
      backend: 'procedural-animals',
      family: 'quad-v1',
      species: 'horse',
      fps: 30,
      clips: [
        { id: 'idle' },
        { id: 'walk' },
        { id: 'trot' },
        { id: 'canter' },
        { id: 'gallop' },
        { id: 'graze' },
        { id: 'lie' },
        { id: 'die' },
      ],
    });
    expect(baked.footStyle).toBe('unguligrade');
    expect(baked.manifest.clips.walk.speed).toBeGreaterThan(1.0);
    expect(baked.manifest.clips.gallop.speed).toBeGreaterThan(8.0);

    const glb = await exportAuthoredCreatureClipsGlb(baked.targetRoot, baked.targetSkeleton, baked.clips, {
      family: baked.family,
      species: baked.species,
      backend: baked.backend,
      manifest: baked.manifest,
    });

    for (const c of baked.clips) {
      const report = await auditGlbAnimation(glb, {
        targetRig: 'quad-v1',
        clipName: c.id,
        footStyle: 'unguligrade',
        loop: c.loops,
        plantsFeet: c.plantsFeet,
        clipSpeedMps: c.speed,
      });
      expect(report.ok, `horse/${c.id} failed audit: ${JSON.stringify(report.issues)}`).toBe(true);
    }
  }, 30_000);

  it('supports opt-in stripBreathingScale: false (emitting torso .scale tracks) and baking onto an external conformant rig', async () => {
    // 1) Opt-in breathing scale tracks
    const withBreath = generateCreatureClips({
      schema: CREATURE_CLIP_SPEC_SCHEMA,
      backend: 'procedural-animals',
      family: 'quad-v1',
      species: 'wolf',
      stripBreathingScale: false,
      clips: [{ id: 'idle', seconds: 1.0 }],
    });
    const scaleTracks = withBreath.clips[0].clip.tracks.filter((tr) => tr.name.endsWith('.scale')).map((t) => t.name);
    expect(scaleTracks).toEqual(expect.arrayContaining(['spine_02.scale', 'spine_03.scale', 'chest.scale']));

    // 2) Bake directly onto an external conformant #11905 target skeleton (1.2x wolf proportions)
    const refBaked = generateCreatureClips({
      schema: CREATURE_CLIP_SPEC_SCHEMA,
      backend: 'procedural-animals',
      family: 'quad-v1',
      species: 'wolf',
      sizeScale: 1.2,
      clips: [{ id: 'rest' }],
    });
    const refGlb = await exportAuthoredCreatureClipsGlb(refBaked.targetRoot, refBaked.targetSkeleton, refBaked.clips, {
      family: 'quad-v1',
      species: 'wolf',
      backend: 'procedural-animals',
    });
    const loadedRef = await loadGlbAsset(refGlb, { skipTextures: true });
    const refExtracted = extractSkeletonFromGlbScene(loadedRef.scene, loadedRef.skeletons, loadedRef.animations);
    expect(refExtracted).not.toBeNull();
    loadedRef.scene.updateMatrixWorld(true);

    const ontoRef = generateCreatureClips(
      {
        schema: CREATURE_CLIP_SPEC_SCHEMA,
        backend: 'procedural-animals',
        family: 'quad-v1',
        species: 'wolf',
        clips: [{ id: 'walk' }],
      },
      { root: loadedRef.scene, skeleton: refExtracted!.skeleton, footStyle: 'digitigrade' },
    );
    expect(ontoRef.support.supportHeightMetres).toBeCloseTo(refBaked.support.supportHeightMetres, 2);
    const outGlb = await exportAuthoredCreatureClipsGlb(ontoRef.targetRoot, ontoRef.targetSkeleton, ontoRef.clips, {
      family: 'quad-v1',
      species: 'wolf',
      backend: 'procedural-animals',
      manifest: ontoRef.manifest,
    });
    const audit = await auditGlbAnimation(outGlb, {
      targetRig: 'quad-v1',
      footStyle: 'digitigrade',
      loop: true,
      plantsFeet: true,
      clipSpeedMps: ontoRef.clips[0].speed,
    });
    expect(audit.ok, `external ref rig walk failed audit: ${JSON.stringify(audit.issues)}`).toBe(true);
  }, 25_000);
});

describe('Paracritter B2: declarative-gait backend (all 7 creature-v1 families)', () => {
  it('bakes hipparion walk with exact rusty-wandering gait parameters (1.2s, 1.92m -> 1.60 m/s) and passes B1 audit', async () => {
    const baked = generateCreatureClips({
      schema: CREATURE_CLIP_SPEC_SCHEMA,
      backend: 'declarative-gait',
      family: 'quad-v1',
      species: 'hipparion',
      clips: [{ id: 'idle' }, { id: 'walk' }, { id: 'trot' }, { id: 'run' }, { id: 'graze' }],
    });
    expect(baked.footStyle).toBe('unguligrade');
    expect(baked.manifest.clips.walk.seconds).toBe(1.2);
    expect(baked.manifest.clips.walk.speed).toBe(1.6);
    expect(baked.manifest.body.originZMidMetres).toBe(0);

    const glb = await exportAuthoredCreatureClipsGlb(baked.targetRoot, baked.targetSkeleton, baked.clips, {
      family: baked.family,
      species: baked.species,
      backend: baked.backend,
      manifest: baked.manifest,
    });
    for (const c of baked.clips) {
      const report = await auditGlbAnimation(glb, {
        targetRig: 'quad-v1',
        clipName: c.id,
        footStyle: 'unguligrade',
        loop: c.loops,
        plantsFeet: c.plantsFeet,
        clipSpeedMps: c.speed,
      });
      expect(report.ok, `hipparion/${c.id} failed audit: ${JSON.stringify(report.issues)}`).toBe(true);
      if (c.id === 'walk') {
        expect(report.clips[0].creature!.footSlide.slideMaxPctS).toBeLessThan(0.5);
        expect(report.clips[0].creature!.penetration.jointsMaxMm).toBe(0);
      }
    }
  }, 25_000);

  const familyCases: Array<{ family: CreatureFamilyId; species: string; clips: string[] }> = [
    { family: 'avian-v1', species: 'axe-beak', clips: ['idle', 'walk', 'run', 'peck'] },
    { family: 'tripod-v1', species: 'channel-sifter', clips: ['idle', 'walk', 'run'] },
    { family: 'polypod-v1', species: 'brood-bearer', clips: ['idle', 'walk', 'run'] },
    { family: 'serpent-v1', species: 'root-adder', clips: ['idle', 'slither', 'hang', 'drop', 'strike'] },
    { family: 'flyer-v1', species: 'streamer', clips: ['hover', 'flap', 'glide'] },
    { family: 'arachnid-v1', species: 'orb-weaver', clips: ['idle', 'walk', 'run', 'threat'] },
  ];

  for (const tc of familyCases) {
    it(`bakes ${tc.family} (${tc.species}) clips [${tc.clips.join(', ')}] and passes B1 audit`, async () => {
      const baked = generateCreatureClips({
        schema: CREATURE_CLIP_SPEC_SCHEMA,
        backend: 'declarative-gait',
        family: tc.family,
        species: tc.species,
        clips: tc.clips.map((id) => ({ id })),
      });
      const glb = await exportAuthoredCreatureClipsGlb(baked.targetRoot, baked.targetSkeleton, baked.clips, {
        family: baked.family,
        species: baked.species,
        backend: baked.backend,
        manifest: baked.manifest,
      });
      for (const c of baked.clips) {
        const report = await auditGlbAnimation(glb, {
          targetRig: tc.family,
          clipName: c.id,
          footStyle: baked.footStyle,
          loop: c.loops,
          plantsFeet: c.plantsFeet,
          clipSpeedMps: c.speed,
        });
        expect(report.ok, `${tc.family}/${tc.species}/${c.id} failed audit: ${JSON.stringify(report.issues)}`).toBe(true);
      }
    }, 25_000);
  }
});
