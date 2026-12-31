import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  MOTION_PACK_SCHEMA,
  MOTION_SEED_LIBRARY_SCHEMA,
  topoSortPackClips,
  validateMotionPackSpec,
  validateMotionSeedLibrary,
  type MotionPackSpec,
} from '../src/authoring/pack-schemas.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

describe('motion-pack/1 schema & topological sort', () => {
  const validPack: MotionPackSpec = {
    schema: MOTION_PACK_SCHEMA,
    id: 'blacksmith',
    version: '1.0.0',
    rig: 'mpfb-123',
    fps: 30,
    station: 'anvil_work',
    props: {
      hammer: { preset: 'hammer', hand: 'R', recipe: 'axe', weaponRig: 'auto' },
      tongs: { preset: 'tongs', hand: 'L', recipe: 'dagger', weaponRig: 'auto' },
    },
    clips: [
      {
        id: 'hammer_in',
        name: 'Blacksmith_Hammer_In',
        dependsOn: ['forge_strike'],
        source: {
          kind: 'kimodo',
          choreo: 'docs/motion/specs/foundry/blacksmith_hammer_in.choreo.json',
          endPoseFromClip: 'forge_strike',
          endPoseTimeSec: 0,
        },
        props: { R: 'hammer', L: 'tongs' },
        finish: { hubIn: 'stand_neutral' },
      },
      {
        id: 'forge_strike',
        name: 'Blacksmith_Forge_Strike_Loop',
        source: {
          kind: 'spec',
          path: 'docs/motion/specs/foundry/blacksmith_forge_strike.motion.json',
        },
        props: { R: 'hammer', L: 'tongs' },
        finish: {
          loop: true,
          handPins: [
            'R@0.50:0.04,0.88,0.54|tip=cuttingEdge|face=down|shaft=horiz|plane=vertical|in=0.18|hold=0.04|out=0.18',
          ],
        },
        audit: {
          strictHumanoid: true,
          impactTimesSec: [0.5, 1.0],
        },
      },
    ],
    sequences: [
      {
        id: 'forge_chain',
        name: 'Blacksmith_Forge_Chain',
        props: { R: 'hammer', L: 'tongs' },
        segments: [
          { clip: 'Blacksmith_Hammer_In', loops: 1, blendSec: 0 },
          { clip: 'Blacksmith_Forge_Strike_Loop', loops: 2, blendSec: 0.16 },
        ],
      },
    ],
  };

  it('validates a complete profession pack and topologically orders dependencies first', () => {
    const res = validateMotionPackSpec(validPack);
    expect(res.ok).toBe(true);
    expect(res.errors).toEqual([]);

    const sorted = topoSortPackClips(validPack.clips);
    expect(sorted.ok).toBe(true);
    expect(sorted.order.map((c) => c.id)).toEqual(['forge_strike', 'hammer_in']);
  });

  it('rejects unknown prop keys, unknown sequence clips, and self/cyclic dependencies', () => {
    const badPack = {
      ...validPack,
      clips: [
        {
          id: 'a',
          name: 'ClipA',
          dependsOn: ['b'],
          source: { kind: 'seed', seedId: 'villager.standing_idle' },
          props: { R: 'missing_prop' },
        },
        {
          id: 'b',
          name: 'ClipB',
          dependsOn: ['a'],
          source: { kind: 'seed', seedId: 'villager.walk_loop' },
        },
      ],
      sequences: [
        {
          id: 'seq1',
          name: 'Seq1',
          segments: [{ clip: 'NonExistentClip' }],
        },
      ],
    };

    const res = validateMotionPackSpec(badPack);
    expect(res.ok).toBe(false);
    expect(res.errors.some((e) => e.includes('missing_prop'))).toBe(true);
    expect(res.errors.some((e) => e.includes('NonExistentClip'))).toBe(true);

    // Fix prop + sequence errors so cycle check triggers cleanly
    const cycleOnly = {
      ...badPack,
      clips: badPack.clips.map((c) => ({ ...c, props: undefined })),
      sequences: undefined,
    };
    const resCycle = validateMotionPackSpec(cycleOnly);
    expect(resCycle.ok).toBe(false);
    expect(resCycle.errors.some((e) => e.includes('cycle'))).toBe(true);
  });

  it('validates motion-seed-library/1 documents', () => {
    const doc = {
      schema: MOTION_SEED_LIBRARY_SCHEMA,
      version: '1.0.0',
      captureGuidePath: 'CAPTURE_GUIDE.md',
      stations: [
        {
          id: 'anvil_work',
          label: 'Blacksmith Anvil',
          workSurfaceHeightM: 0.85,
          description: 'Standing anvil station',
          tags: ['blacksmith'],
        },
      ],
      packs: [
        {
          id: 'blacksmith',
          label: 'Blacksmith Village Pack',
          path: 'docs/motion/specs/packs/blacksmith.pack.json',
          offlineReady: true,
          clipCount: 5,
          station: 'anvil_work',
          description: 'Offline-ready blacksmith pack',
          tags: ['blacksmith'],
        },
      ],
      seeds: [
        {
          id: 'blacksmith.forge_strike_loop',
          label: 'Blacksmith Forge Strike Loop',
          category: 'craft',
          quality: 'golden',
          offlineReady: true,
          posture: 'upright',
          durationSec: 1.333,
          loop: true,
          station: 'anvil_work',
          props: { R: 'hammer', L: 'tongs' },
          source: {
            kind: 'spec',
            path: 'docs/motion/specs/foundry/blacksmith_forge_strike.motion.json',
          },
          tags: ['blacksmith', 'hammer', 'anvil'],
        },
      ],
    };

    const res = validateMotionSeedLibrary(doc);
    expect(res.ok).toBe(true);
    expect(res.errors).toEqual([]);
  });

  it('validates committed docs/motion/library/index.json and all starter profession packs', () => {
    const libPath = path.join(REPO_ROOT, 'docs/motion/library/index.json');
    const libJson = JSON.parse(readFileSync(libPath, 'utf8'));
    const libRes = validateMotionSeedLibrary(libJson);
    expect(libRes.errors).toEqual([]);
    expect(libRes.ok).toBe(true);

    const seedIds = new Set(libRes.doc!.seeds.map((s) => s.id));
    for (const s of libRes.doc!.seeds) {
      if (s.source.path) {
        expect(existsSync(path.join(REPO_ROOT, s.source.path)), `missing seed path ${s.source.path}`).toBe(true);
      }
    }
    for (const st of libRes.doc!.stations) {
      if (st.path) {
        expect(existsSync(path.join(REPO_ROOT, st.path)), `missing station path ${st.path}`).toBe(true);
      }
    }

    const packsDir = path.join(REPO_ROOT, 'docs/motion/specs/packs');
    const packFiles = readdirSync(packsDir).filter((f) => f.endsWith('.pack.json'));
    expect(packFiles.length).toBeGreaterThanOrEqual(4);
    for (const f of packFiles) {
      const pJson = JSON.parse(readFileSync(path.join(packsDir, f), 'utf8'));
      const pRes = validateMotionPackSpec(pJson);
      expect(pRes.errors, `pack ${f}`).toEqual([]);
      expect(pRes.ok, `pack ${f}`).toBe(true);
      for (const c of pRes.spec!.clips) {
        if (c.source.kind === 'seed') {
          expect(seedIds.has(c.source.seedId), `pack ${f} clip ${c.id} unknown seedId ${c.source.seedId}`).toBe(true);
        }
      }
    }
  });
});
