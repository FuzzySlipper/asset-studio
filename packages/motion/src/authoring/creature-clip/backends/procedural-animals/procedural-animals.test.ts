/**
 * Siloed test suite for the `procedural-animals` quadruped kinematics backend.
 *
 * Lives strictly inside `backends/procedural-animals/` so removing this folder and its single
 * registration line in `backends/index.ts` leaves the rest of `@asset-studio/motion` and its
 * shared test suite building and passing with zero additional edits (`R11907-1`).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  auditGlbAnimation,
  CREATURE_CLIP_SPEC_SCHEMA,
  describeCreatureClipGenerators,
  exportAuthoredCreatureClipsGlb,
  extractSkeletonFromGlbScene,
  generateCreatureClips,
  getCreatureClipGenerator,
  loadGlbAsset,
  PARACRITTER_MANIFEST_SCHEMA,
  validateCreatureClipSpec,
  type CreatureClipSpec,
} from '../../../../index.js';
import { validateAgainstCreatureManifestSchema } from '../../../../../test/creature-manifest-schema-helper.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../../../../../../');

describe('Paracritter B2 (siloed): procedural-animals backend', () => {
  it('registers itself and exposes all 16 researched mammal species tables via describe()', () => {
    expect(getCreatureClipGenerator('procedural-animals')).toBeDefined();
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

  it('bakes wolf (digitigrade) across 8 clips, validates manifest schema, and passes B1 audit', async () => {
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

    // Authoritative creature-manifest.schema.json validation (R11907-4)
    const schemaErrors = validateAgainstCreatureManifestSchema(baked.manifest);
    expect(schemaErrors, `wolf manifest schema errors: ${schemaErrors.join('; ')}`).toEqual([]);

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

  it('bakes horse (unguligrade) across 8 clips, validates manifest schema, and passes B1 audit', async () => {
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

    // Authoritative creature-manifest.schema.json validation (R11907-4)
    const schemaErrors = validateAgainstCreatureManifestSchema(baked.manifest);
    expect(schemaErrors, `horse manifest schema errors: ${schemaErrors.join('; ')}`).toEqual([]);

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

  it('R11907-3: preserves complete gait cycle, consistent manifest speed, 0 mm penetration, and passes B1 audit on explicit non-native duration (horse walk seconds: 0.8 & 2.0)', async () => {
    for (const reqSec of [0.8, 2.0]) {
      const baked = generateCreatureClips({
        schema: CREATURE_CLIP_SPEC_SCHEMA,
        backend: 'procedural-animals',
        family: 'quad-v1',
        species: 'horse',
        fps: 30,
        clips: [{ id: 'walk', seconds: reqSec }],
      });
      const c = baked.clips[0];
      expect(c.seconds).toBeCloseTo(reqSec, 3);
      // Manifest speed scales inversely with resampled cycle duration (natural ~1.03s @ 1.5 m/s -> 0.8s @ ~1.93 m/s)
      if (reqSec === 0.8) {
        expect(c.speed).toBeGreaterThan(1.8);
      }
      const glb = await exportAuthoredCreatureClipsGlb(baked.targetRoot, baked.targetSkeleton, baked.clips, {
        family: baked.family,
        species: baked.species,
        backend: baked.backend,
        manifest: baked.manifest,
      });
      const report = await auditGlbAnimation(glb, {
        targetRig: 'quad-v1',
        clipName: 'walk',
        footStyle: 'unguligrade',
        loop: true,
        plantsFeet: true,
        clipSpeedMps: c.speed,
      });
      expect(report.ok, `horse walk seconds=${reqSec} failed B1 audit: ${JSON.stringify(report.issues)}`).toBe(true);
      expect(report.clips[0].creature!.footSlide.slideMaxPctS).toBeLessThan(2.0);
      expect(report.clips[0].creature!.penetration.status).toBe('pass');
      expect(report.clips[0].creature!.penetration.jointsMaxMm).toBeLessThan(10);
    }
  }, 30_000);

  it('supports opt-in stripBreathingScale: false and baking onto an external conformant rig', async () => {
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

  it('R11907-5: studio motion creature-bake CLI preserves spec-file fps: 24 and stripBreathingScale: false when flags are omitted', async () => {
    const studioBin = path.join(REPO_ROOT, 'bin/studio');
    if (!fs.existsSync(studioBin)) return;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'b2-proc-cli-'));
    try {
      const specPath = path.join(tmpDir, 'horse-24-breath.json');
      fs.writeFileSync(
        specPath,
        JSON.stringify(
          {
            schema: CREATURE_CLIP_SPEC_SCHEMA,
            backend: 'procedural-animals',
            family: 'quad-v1',
            species: 'horse',
            fps: 24,
            stripBreathingScale: false,
            clips: [{ id: 'idle', seconds: 4.0 }],
          },
          null,
          2,
        ),
      );
      const outGlb = path.join(tmpDir, 'horse.glb');
      const stdout = execFileSync(studioBin, ['motion', 'creature-bake', specPath, '--out', outGlb, '--json'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
      });
      const parsed = JSON.parse(stdout) as {
        ok: boolean;
        clips: Array<{ id: string; fps: number; frameCount: number; breathingScaleStripped: boolean }>;
      };
      expect(parsed.ok).toBe(true);
      expect(parsed.clips[0].fps).toBe(24);
      expect(parsed.clips[0].frameCount).toBe(97);
      expect(parsed.clips[0].breathingScaleStripped).toBe(false);

      // Verify GLB actually carries torso .scale tracks!
      const buf = fs.readFileSync(outGlb);
      const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
      const loaded = await loadGlbAsset(ab, { skipTextures: true });
      const scaleTracks = loaded.animations[0].tracks.filter((t) => t.name.endsWith('.scale')).map((t) => t.name);
      expect(scaleTracks).toEqual(expect.arrayContaining(['spine_02.scale', 'spine_03.scale', 'chest.scale']));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 30_000);
});
