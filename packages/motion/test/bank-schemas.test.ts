import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  MOTION_BANK_SCHEMA,
  normalizeBankPackRef,
  validateMotionBankSpec,
  type MotionBankSpec,
} from '../src/authoring/bank-schemas.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

describe('motion-bank/1 schema & validators', () => {
  const validBank: MotionBankSpec = {
    schema: MOTION_BANK_SCHEMA,
    id: 'village-test',
    version: '1.0.0',
    rig: 'mpfb-123',
    fps: 30,
    frames: {
      adult_man: {
        referenceBody: 'ada',
        heightM: 1.76,
        packs: ['villager_social', { id: 'blacksmith', outFile: 'motions/adult_man-blacksmith.glb' }],
      },
    },
    bodies: {
      ada: {
        frame: 'adult_man',
        model: 'ada.glb',
        license: 'Apache-2.0',
        attribution: 'MPFB2 base',
      },
    },
    cast: {
      Ada: 'ada',
    },
    activities: {
      stand: {
        mode: 'loop',
        clip: 'Villager_Standing_Idle',
        hubIn: 'stand_neutral',
        hubOut: 'stand_neutral',
      },
      'work.anvil': {
        mode: 'station',
        inClip: 'Blacksmith_Forge_In',
        loopClip: 'Blacksmith_Forge_Strike_Loop',
        ackClip: 'Blacksmith_Forge_Ack',
        outClip: 'Blacksmith_Forge_Out',
        station: 'anvil_work',
        props: { R: 'hammer', L: 'tongs' },
      },
      'handoff.give': {
        mode: 'oneshot',
        clip: 'Villager_Handoff_Give',
      },
      'handoff.take': {
        mode: 'oneshot',
        clip: 'Villager_Handoff_Take',
      },
    },
    interactions: {
      'handoff.standing_cup': {
        kind: 'handoff_standing',
        prop: 'cup',
        giverActivity: 'handoff.give',
        receiverActivity: 'handoff.take',
        formation: {
          giverOffset: [0, -0.45],
          giverYawDeg: 0,
          receiverOffset: [0, 0.45],
          receiverYawDeg: 180,
          propHeightM: 1.04,
          laneSeparationM: 0.9,
        },
        timing: {
          contactStartNorm: 0.28,
          transferNorm: 0.45,
          contactEndNorm: 0.6,
          secureSec: 0.22,
        },
      },
    },
  };

  it('validates a complete motion-bank/1 manifest', () => {
    const res = validateMotionBankSpec(validBank);
    expect(res.ok).toBe(true);
    expect(res.errors).toEqual([]);
    expect(normalizeBankPackRef('villager_social')).toEqual({ id: 'villager_social' });
  });

  it('rejects bad body/frame/cast/activity/interaction references and out-of-order timing', () => {
    const broken = {
      ...validBank,
      bodies: {
        ada: { frame: 'missing_frame', model: 'ada.glb' },
      },
      cast: { Bob: 'nobody' },
      activities: {
        bad_station: { mode: 'station' },
      },
      interactions: {
        bad_handoff: {
          kind: 'handoff_standing',
          giverActivity: 'missing_a',
          receiverActivity: 'missing_b',
          formation: { giverOffset: [0, 0], giverYawDeg: 0, receiverOffset: [0, 1], receiverYawDeg: 180, propHeightM: 1 },
          timing: { contactStartNorm: 0.7, transferNorm: 0.5, contactEndNorm: 0.4, secureSec: 0.22 },
        },
      },
    };
    const res = validateMotionBankSpec(broken);
    expect(res.ok).toBe(false);
    expect(res.errors.some((e) => e.includes('missing_frame'))).toBe(true);
    expect(res.errors.some((e) => e.includes('nobody'))).toBe(true);
    expect(res.errors.some((e) => e.includes('bad_station'))).toBe(true);
    expect(res.errors.some((e) => e.includes('contactStartNorm <= transferNorm <= contactEndNorm'))).toBe(true);
  });

  it('validates all committed docs/motion/specs/banks/*.bank.json files', () => {
    const banksDir = path.join(REPO_ROOT, 'docs/motion/specs/banks');
    if (!existsSync(banksDir)) return;
    const files = readdirSync(banksDir).filter((f) => f.endsWith('.bank.json'));
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      const raw = JSON.parse(readFileSync(path.join(banksDir, f), 'utf8'));
      const res = validateMotionBankSpec(raw);
      expect(res.errors, `${f} validation errors`).toEqual([]);
      expect(res.ok, `${f} should be valid`).toBe(true);
    }
  });
});
