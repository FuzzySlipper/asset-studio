import { resolve } from 'node:path';
import * as THREE from 'three';
import { beforeAll, describe, expect, it } from 'vitest';
import { createHuman, DEFAULT_PARAMS, measureFantasyAnchors, unregisterBodyKernel } from '@asset-studio/parahuman';
import { initGnmPackFromDir, initMetaHumanPackFromDir, initMpfbPacksFromDir } from '../../parahuman/src/node';
import { dyeTintRgb01, parseHexRgb01 } from '../src/parahuman-tint';
import {
  mountWardrobeOnHuman,
  resetWardrobeSecondaryMotion,
  unmountWardrobe,
  updateWardrobeSecondaryMotion,
  type LoadedWardrobePiece,
} from '../src/parahuman-wardrobe';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const PACKS_DIR = resolve(REPO_ROOT, 'packages/parahuman-data/packs');

let hasGnm = false;
let hasMetaHuman = false;

beforeAll(async () => {
  await initMpfbPacksFromDir(PACKS_DIR);
  hasGnm = Boolean(initGnmPackFromDir(PACKS_DIR));
  hasMetaHuman = Boolean(initMetaHumanPackFromDir(PACKS_DIR));
});

describe('Fantasy wardrobe skin tint parity (#11975) & wing/tail secondary motion (#11972)', () => {
  it('calibrates neutral-silver skin-matched dye tinting without pink/light washout (#11975)', () => {
    const [tr, tg, tb] = parseHexRgb01('#9c3228')!;
    // Neutral-silver mid-lit texel (lum = 0.70, typical of Amiga-painted neutral-silver wings/tails)
    const [cr, cg, cb] = dyeTintRgb01(0.70, 0.70, 0.70, tr, tg, tb, 'cloth');
    const [sr, sg, sb] = dyeTintRgb01(0.70, 0.70, 0.70, tr, tg, tb, 'skin');

    // Skin parity should land tightly on #9c3228 (within ±5%), whereas cloth lifts highlights +20%+ lighter/pinker
    expect(Math.abs(sr - tr)).toBeLessThan(0.05);
    expect(Math.abs(sg - tg)).toBeLessThan(0.05);
    expect(Math.abs(sb - tb)).toBeLessThan(0.05);
    // Cloth mode lifts the green/blue channels noticeably toward pink/white
    expect(cg).toBeGreaterThan(sg + 0.04);
    expect(cr).toBeGreaterThan(sr + 0.03);
  });

  it('auto-inherits style.skinTone on wings/tail + explicit tintFrom skinTone on horns (#11975) and animates wings/tail (#11972)', () => {
    const human = createHuman({
      params: {
        ...DEFAULT_PARAMS,
        'style.skinTone': '#9c3228',
        'outfit.top': 'none',
        'outfit.bottom': 'loincloth',
        'outfit.shoes': 'barefoot',
      },
      quality: 'low',
      surfaceMode: 'styled',
    });

    const wingGeom = new THREE.BoxGeometry(1.0, 0.5, 0.15, 6, 2, 1);
    const wingPiece: LoadedWardrobePiece = {
      slot: 'wings',
      id: 'gargoyle-bat-wings',
      meta: { id: 'gargoyle-bat-wings', slot: 'wings', tintable: true },
      parts: [{ geometry: wingGeom, material: new THREE.MeshStandardMaterial({ color: 0xffffff }) }],
    };

    const tailGeom = new THREE.CylinderGeometry(0.05, 0.02, 0.8, 6, 8);
    tailGeom.rotateX(Math.PI * 0.4);
    const tailPiece: LoadedWardrobePiece = {
      slot: 'tail',
      id: 'gargoyle-barbed-tail',
      meta: { id: 'gargoyle-barbed-tail', slot: 'tail', tintable: true },
      parts: [{ geometry: tailGeom, material: new THREE.MeshStandardMaterial({ color: 0xffffff }) }],
    };

    const hornGeom = new THREE.ConeGeometry(0.05, 0.25, 6);
    const hornPiece: LoadedWardrobePiece = {
      slot: 'horns',
      id: 'gargoyle-swept-horns',
      meta: { id: 'gargoyle-swept-horns', slot: 'horns', tintable: true, tintFrom: 'skinTone' },
      parts: [{ geometry: hornGeom, material: new THREE.MeshStandardMaterial({ color: 0xffffff }) }],
    };

    const mounted = mountWardrobeOnHuman(human, {
      wings: wingPiece,
      tail: tailPiece,
      horns: hornPiece,
    });

    // 1. Verify automatic style.skinTone inheritance across wings, tail, and tintFrom:skinTone horns
    const findMeshColor = (prefix: string): string => {
      for (const { node } of mounted.attachedNodes) {
        if (!node.name.startsWith(prefix)) continue;
        let hex = '';
        node.traverse((obj) => {
          const m = obj as THREE.Mesh;
          if (m.isMesh && m.material && 'color' in m.material) {
            hex = (m.material as THREE.MeshStandardMaterial).color.getHexString();
          }
        });
        return hex;
      }
      return '';
    };
    expect(findMeshColor('wardrobe.wings.')).toBe('9c3228');
    expect(findMeshColor('wardrobe.tail.')).toBe('9c3228');
    expect(findMeshColor('wardrobe.horns.')).toBe('9c3228');

    // 2. Verify secondary-motion skinned rigs were synthesized for wings & tail
    const wingCtrl = mounted.secondaryMotion.find((c) => c.slot === 'wings');
    const tailCtrl = mounted.secondaryMotion.find((c) => c.slot === 'tail');
    expect(wingCtrl).toBeTruthy();
    expect(wingCtrl!.wingL).toBeTruthy();
    expect(wingCtrl!.wingR).toBeTruthy();
    expect(tailCtrl).toBeTruthy();
    expect(tailCtrl!.bones.length).toBe(3);

    // 3. Drive secondary motion and verify symmetric wing flap + traveling tail wave + clean reset
    updateWardrobeSecondaryMotion(mounted, 0.45, 0.7);
    const wingLAngle = wingCtrl!.wingL!.quaternion.angleTo(wingCtrl!.wingLRest!);
    const wingRAngle = wingCtrl!.wingR!.quaternion.angleTo(wingCtrl!.wingRRest!);
    expect(wingLAngle).toBeGreaterThan(0.05);
    expect(Math.abs(wingLAngle - wingRAngle)).toBeLessThan(1e-4);

    const tailAngle0 = tailCtrl!.bones[0]!.quaternion.angleTo(tailCtrl!.restQuats[0]!);
    const tailAngle2 = tailCtrl!.bones[2]!.quaternion.angleTo(tailCtrl!.restQuats[2]!);
    expect(Math.max(tailAngle0, tailAngle2)).toBeGreaterThan(0.05);

    resetWardrobeSecondaryMotion(mounted);
    expect(wingCtrl!.wingL!.quaternion.angleTo(wingCtrl!.wingLRest!)).toBeLessThan(1e-5);
    expect(tailCtrl!.bones[2]!.quaternion.angleTo(tailCtrl!.restQuats[2]!)).toBeLessThan(1e-5);

    unmountWardrobe(mounted);
    human.dispose();
  });

  it('surface-anchors wardrobe wings/tail/horns/tusks on GNM & MetaHuman (spine_05 wings, flush sacrum tail, hides procedural)', () => {
    const bases = [...(hasGnm ? ['gnm'] : []), ...(hasMetaHuman ? ['metahuman'] : [])];
    if (bases.length === 0) return;

    for (const basis of bases) {
      const human = createHuman({
        params: {
          ...DEFAULT_PARAMS,
          'frame.basis': basis,
          'head.tusks': 0.85,
          'fantasy.horns': 'devil',
          'fantasy.wings': 'bat',
          'fantasy.tail': 'demon',
          'outfit.top': 'none',
          'outfit.bottom': 'none',
          'outfit.shoes': 'barefoot',
        },
        quality: 'low',
        surfaceMode: 'styled',
      });

      const wingPiece: LoadedWardrobePiece = {
        slot: 'wings',
        id: 'test-wings',
        meta: { id: 'test-wings', slot: 'wings', tintable: true },
        parts: [{ geometry: new THREE.BoxGeometry(1.0, 0.5, 0.15, 4, 2, 1), material: new THREE.MeshStandardMaterial({ color: 0xffffff }) }],
      };
      const tailPiece: LoadedWardrobePiece = {
        slot: 'tail',
        id: 'test-tail',
        meta: { id: 'test-tail', slot: 'tail', tintable: true },
        parts: [{ geometry: new THREE.CylinderGeometry(0.04, 0.015, 0.7, 6, 6), material: new THREE.MeshStandardMaterial({ color: 0xffffff }) }],
      };
      const hornPiece: LoadedWardrobePiece = {
        slot: 'horns',
        id: 'test-horns',
        meta: { id: 'test-horns', slot: 'horns' },
        parts: [{ geometry: new THREE.ConeGeometry(0.04, 0.2, 6), material: new THREE.MeshStandardMaterial({ color: 0x333333 }) }],
      };
      const tuskPiece: LoadedWardrobePiece = {
        slot: 'tusks',
        id: 'test-tusks',
        meta: { id: 'test-tusks', slot: 'tusks' },
        parts: [{ geometry: new THREE.ConeGeometry(0.015, 0.05, 6), material: new THREE.MeshStandardMaterial({ color: 0xeee8d5 }) }],
      };

      const morph = human.kernel.evaluateMorph(human.params);
      const anchors = measureFantasyAnchors(morph, human.skeleton.skeleton.bones.map((b) => b.name));
      const mounted = mountWardrobeOnHuman(human, {
        wings: wingPiece,
        tail: tailPiece,
        horns: hornPiece,
        tusks: tuskPiece,
      });

      try {
        // Procedural fantasy meshes must be hidden whenever a wardrobe piece occupies the same slot
        expect(human.meshes['fantasy.wings']!.visible).toBe(false);
        expect(human.meshes['fantasy.wings.membrane']!.visible).toBe(false);
        expect(human.meshes['fantasy.tail']!.visible).toBe(false);
        expect(human.meshes['fantasy.horns']!.visible).toBe(false);
        expect(human.meshes['head.tusks']!.visible).toBe(false);

        // MetaHuman wings must attach to spine_05, GNM wings to spine_04
        const wingNode = mounted.attachedNodes.find((a) => a.node.name.startsWith('wardrobe.wings.'));
        expect(wingNode, `${basis} wing node`).toBeTruthy();
        expect(wingNode!.parent.name, `${basis} wing parent bone`).toBe(basis === 'metahuman' ? 'spine_05' : 'spine_04');

        // Tail fitted box front face must sit flush against sacral skin backZ (not buried 15cm inside pelvis!)
        const tailDbg = mounted.debugSlots.find((s) => s.slot === 'tail');
        expect(tailDbg?.fittedBox).toBeTruthy();
        expect(Math.abs(tailDbg!.fittedBox!.max.z - anchors.tail.backZ)).toBeLessThan(0.06);
      } finally {
        unmountWardrobe(mounted);
        human.dispose();
      }
    }
    unregisterBodyKernel('gnm');
    unregisterBodyKernel('metahuman');
  }, 60_000);
});
