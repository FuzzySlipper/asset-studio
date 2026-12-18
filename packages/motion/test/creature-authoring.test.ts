import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  auditGlbAnimation,
  buildConformantCreatureRig,
  CREATURE_CLIP_SPEC_SCHEMA,
  exportAuthoredCreatureClipsGlb,
  generateCreatureClips,
  getCreatureClipGenerator,
  listCreatureClipGenerators,
  measureCreatureSupportMetrics,
  PARACRITTER_MANIFEST_SCHEMA,
  resolveRigProfile,
  validateCreatureClipSpec,
  type CanonicalBoneSpec,
  type CreatureFamilyId,
} from '../src/index.js';
import { validateAgainstCreatureManifestSchema } from './creature-manifest-schema-helper.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../..');
const MOTION_SRC_DIR = path.resolve(__dirname, '../src');
const MOTION_TEST_DIR = path.resolve(__dirname, '.');
const CREATURE_CLIP_DIR = path.resolve(MOTION_SRC_DIR, 'authoring/creature-clip');
const PROC_BACKEND_DIR = path.resolve(CREATURE_CLIP_DIR, 'backends/procedural-animals');
const SAMPLES_DIR = path.resolve(__dirname, '../../paracritter-data/samples');

function collectTsFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectTsFiles(full));
    else if (entry.isFile() && /\.(ts|tsx|js|mjs)$/.test(entry.name)) out.push(full);
  }
  return out;
}

describe('Paracritter B2: CreatureClipGenerator architecture & strict silo isolation', () => {
  it('enforces strict single-line silo isolation for backends/procedural-animals/ across src and shared tests', () => {
    const allSrcFiles = collectTsFiles(MOTION_SRC_DIR);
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

    for (const file of allSrcFiles) {
      if (file.startsWith(PROC_BACKEND_DIR + path.sep)) continue;
      const content = fs.readFileSync(file, 'utf8');
      const rel = path.relative(MOTION_SRC_DIR, file);

      if (/(?:from|import)\s+['"][^'"]*procedural-animals/.test(content)) {
        importers.push(rel);
      }
      for (const tok of forbiddenInternalTokens) {
        if (content.includes(tok)) {
          leakedSymbols.push({ file: rel, token: tok });
        }
      }
    }

    // Whether backends/procedural-animals/ is present or deleted, at most ONE file (`backends/index.ts`)
    // may contain a single side-effect import line referencing it, and zero internal tokens may leak.
    const procExists = fs.existsSync(PROC_BACKEND_DIR);
    if (procExists) {
      expect(importers).toEqual(['authoring/creature-clip/backends/index.ts']);
      const regLines = fs
        .readFileSync(path.join(CREATURE_CLIP_DIR, 'backends/index.ts'), 'utf8')
        .split('\n')
        .filter((l) => !l.trim().startsWith('*') && !l.trim().startsWith('//') && l.includes('procedural-animals'));
      expect(regLines).toHaveLength(1);
    } else {
      expect(importers).toEqual([]);
    }
    expect(leakedSymbols).toEqual([]);

    // Shared tests outside backends/procedural-animals/ must also never import from it directly
    for (const tf of collectTsFiles(MOTION_TEST_DIR)) {
      const content = fs.readFileSync(tf, 'utf8');
      expect(/(?:from|import)\s+['"][^'"]*procedural-animals/.test(content)).toBe(false);
    }
  });

  it('contains zero sibling-repo or host-specific path dependencies in creature-clip authoring code', () => {
    const files = collectTsFiles(CREATURE_CLIP_DIR);
    const badPaths: Array<{ file: string; match: string }> = [];
    const forbidden = /\.\.\/(?:rusty-wandering|rusty-dagger|puppet-studio|asset-pipeline)|\/home\/agent/g;
    for (const file of files) {
      if (file.endsWith('.test.ts')) continue;
      const text = fs.readFileSync(file, 'utf8');
      const hits = text.match(forbidden);
      if (hits) badPaths.push({ file: path.relative(CREATURE_CLIP_DIR, file), match: hits.join(', ') });
    }
    expect(badPaths).toEqual([]);
  });

  it('keeps declarative-gait registered and operational independent of any optional backend', () => {
    const ids = listCreatureClipGenerators().map((g) => g.id);
    expect(ids).toContain('declarative-gait');
    expect(getCreatureClipGenerator('declarative-gait')).toBeDefined();

    const res = generateCreatureClips({
      schema: CREATURE_CLIP_SPEC_SCHEMA,
      backend: 'declarative-gait',
      family: 'quad-v1',
      species: 'hipparion',
      clips: [{ id: 'walk' }],
    });
    expect(res.clips).toHaveLength(1);
    expect(res.clips[0].speed).toBeCloseTo(1.6, 2);
  });

  it('validates all checked-in paracritter-data sample manifests cleanly against creature-manifest.schema.json', () => {
    const sampleFiles = fs.readdirSync(SAMPLES_DIR).filter((f) => f.endsWith('.manifest.json'));
    expect(sampleFiles.length).toBeGreaterThanOrEqual(4);
    for (const sf of sampleFiles) {
      const doc = JSON.parse(fs.readFileSync(path.join(SAMPLES_DIR, sf), 'utf8'));
      const errs = validateAgainstCreatureManifestSchema(doc);
      expect(errs, `${sf} schema errors: ${errs.join('; ')}`).toEqual([]);
    }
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
      { name: 'tail_01', parent: 'pelvis', head: [0, 0.80, -0.35], tail: [0, tailHeightY, -0.90] },
      { name: 'tail_tip', parent: 'tail_01', head: [0, tailHeightY, -0.90], tail: [0, tailHeightY + 0.5, -1.0] },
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

    expect(mNormal.supportHeightMetres).toBeCloseTo(0.81, 3);
    expect(mGiant.supportHeightMetres).toBe(mNormal.supportHeightMetres);
  });

  it('R11907-7: enforces creature-manifest clip/species ID grammar and rejects case-colliding or invalid clip IDs before baking', () => {
    const caseCollision = validateCreatureClipSpec({
      schema: CREATURE_CLIP_SPEC_SCHEMA,
      backend: 'declarative-gait',
      family: 'quad-v1',
      species: 'hipparion',
      clips: [
        { id: 'Walk', kind: 'walk' },
        { id: 'walk', kind: 'walk', seconds: 2 },
      ],
    });
    expect(caseCollision.ok).toBe(false);
    expect(caseCollision.errors.some((e) => /Invalid clip id "Walk"/.test(e))).toBe(true);
    expect(caseCollision.errors.some((e) => /Duplicate clip id "walk"/.test(e))).toBe(true);

    const spacesId = validateCreatureClipSpec({
      schema: CREATURE_CLIP_SPEC_SCHEMA,
      backend: 'declarative-gait',
      family: 'quad-v1',
      species: 'hipparion',
      clips: [{ id: 'Horse Walk', kind: 'walk' }],
    });
    expect(spacesId.ok).toBe(false);
    expect(spacesId.errors.some((e) => /Invalid clip id "Horse Walk"/.test(e))).toBe(true);

    const upperSpecies = validateCreatureClipSpec({
      schema: CREATURE_CLIP_SPEC_SCHEMA,
      backend: 'declarative-gait',
      family: 'quad-v1',
      species: 'Hipparion',
      clips: [{ id: 'walk' }],
    });
    expect(upperSpecies.ok).toBe(false);
    expect(upperSpecies.errors.some((e) => /Invalid species id "Hipparion"/.test(e))).toBe(true);

    // Valid distinct schema-conformant clip IDs preserve exact 1-to-1 clip <-> manifest parity
    const valid = generateCreatureClips({
      schema: CREATURE_CLIP_SPEC_SCHEMA,
      backend: 'declarative-gait',
      family: 'quad-v1',
      species: 'hipparion',
      clips: [
        { id: 'walk', kind: 'walk' },
        { id: 'walk_slow', kind: 'walk', seconds: 2.0 },
      ],
    });
    expect(valid.clips.map((c) => c.clip.name)).toEqual(['walk', 'walk_slow']);
    expect(Object.keys(valid.manifest.clips)).toEqual(['walk', 'walk_slow']);
    expect(valid.manifest.clips.walk.seconds).toBe(1.2);
    expect(valid.manifest.clips.walk_slow.seconds).toBe(2);
    expect(validateAgainstCreatureManifestSchema(valid.manifest)).toEqual([]);
  });
});

describe('Paracritter B2: declarative-gait backend (all 7 creature-v1 families + schema compliance)', () => {
  it('bakes hipparion walk (1.2s, 1.92m -> 1.60 m/s), validates against creature-manifest.schema.json, and passes B1 audit', async () => {
    const baked = generateCreatureClips({
      schema: CREATURE_CLIP_SPEC_SCHEMA,
      backend: 'declarative-gait',
      family: 'quad-v1',
      species: 'hipparion',
      clips: [{ id: 'idle' }, { id: 'walk' }, { id: 'trot' }, { id: 'run' }, { id: 'graze' }],
    });
    expect(baked.footStyle).toBe('unguligrade');
    expect(baked.manifest.schema).toBe(PARACRITTER_MANIFEST_SCHEMA);
    expect(baked.manifest.clips.walk.seconds).toBe(1.2);
    expect(baked.manifest.clips.walk.speed).toBe(1.6);
    expect(baked.manifest.body.originZMidMetres).toBe(0);

    // Authoritative creature-manifest.schema.json validation (R11907-4)
    const schemaErrors = validateAgainstCreatureManifestSchema(baked.manifest);
    expect(schemaErrors, `hipparion manifest schema errors: ${schemaErrors.join('; ')}`).toEqual([]);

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
    it(`bakes ${tc.family} (${tc.species}) clips [${tc.clips.join(', ')}], validates schema, and passes B1 audit`, async () => {
      const baked = generateCreatureClips({
        schema: CREATURE_CLIP_SPEC_SCHEMA,
        backend: 'declarative-gait',
        family: tc.family,
        species: tc.species,
        clips: tc.clips.map((id) => ({ id })),
      });

      // Authoritative creature-manifest.schema.json validation (R11907-4 — including legless 0 fore/hindMetres & 0-count chains)
      const schemaErrors = validateAgainstCreatureManifestSchema(baked.manifest);
      expect(schemaErrors, `${tc.family}/${tc.species} manifest schema errors: ${schemaErrors.join('; ')}`).toEqual([]);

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

describe('Paracritter B2: CLI & worker spec preservation and manifest path safety (R11907-5, R11907-6)', () => {
  const studioBin = path.join(REPO_ROOT, 'bin/studio');

  it('preserves spec-file fps when CLI flags are omitted and derives distinct manifest path for extensionless --out', () => {
    if (!fs.existsSync(studioBin)) return;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'b2-cli-check-'));
    try {
      const specPath = path.join(tmpDir, 'hipparion-24fps.json');
      fs.writeFileSync(
        specPath,
        JSON.stringify(
          {
            schema: CREATURE_CLIP_SPEC_SCHEMA,
            backend: 'declarative-gait',
            family: 'quad-v1',
            species: 'hipparion',
            fps: 24,
            clips: [{ id: 'walk', seconds: 1.0 }],
          },
          null,
          2,
        ),
      );
      // R11907-6: extensionless --out must NEVER be overwritten by manifest JSON
      const outNoExt = path.join(tmpDir, 'hipparion_out');
      const stdout = execFileSync(studioBin, ['motion', 'creature-bake', specPath, '--out', outNoExt, '--json'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
      });
      const parsed = JSON.parse(stdout) as {
        ok: boolean;
        out: string;
        manifestOut: string;
        clips: Array<{ id: string; fps: number; frameCount: number }>;
      };
      expect(parsed.ok).toBe(true);
      expect(parsed.out).toBe(outNoExt);
      expect(parsed.manifestOut).toBe(`${outNoExt}.manifest.json`);
      // Binary GLB magic header ("glTF") must still be intact!
      const glbHeader = fs.readFileSync(outNoExt).subarray(0, 4).toString('ascii');
      expect(glbHeader).toBe('glTF');
      // R11907-5: spec fps: 24 must NOT be overwritten with CLI default 30!
      expect(parsed.clips[0].fps).toBe(24);
      expect(parsed.clips[0].frameCount).toBe(25);

      // R11907-6: explicit --manifest-out identical to --out must fail before writing
      const outSame = path.join(tmpDir, 'collide.glb');
      let threw = false;
      try {
        execFileSync(
          studioBin,
          ['motion', 'creature-bake', specPath, '--out', outSame, '--manifest-out', outSame, '--json'],
          { cwd: REPO_ROOT, stdio: 'pipe' },
        );
      } catch {
        threw = true;
      }
      expect(threw).toBe(true);
      expect(fs.existsSync(outSame)).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 30_000);
});
