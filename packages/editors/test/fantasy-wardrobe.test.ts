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
  }, 60_000);

  it('replaces human head (region 1 only, keeping neck) with isotropic neck-anchored non-human heads + morph & bone passthrough across GNM, MetaHuman, and MPFB', () => {
    const bases = ['mpfb', ...(hasGnm ? ['gnm'] : []), ...(hasMetaHuman ? ['metahuman'] : [])];

    for (const basis of bases) {
      const human = createHuman({
        params: {
          ...DEFAULT_PARAMS,
          'frame.basis': basis,
          'style.skinTone': '#80342a',
          'style.hairStyle': 'short',
          'head.tusks': 0.8,
          'fantasy.horns': 'devil',
          'outfit.top': 'none',
          'outfit.bottom': 'none',
          'outfit.shoes': 'barefoot',
        },
        quality: 'low',
        surfaceMode: 'styled',
      });

      // 1. Long-snouted dragon head (Z/X aspect = 2.25) with synthesized jaw hinge (`jawPivotFrac`)
      const dragonGeom = new THREE.BoxGeometry(0.16, 0.22, 0.36, 4, 4, 6);
      dragonGeom.translate(0, 0.11, 0.08); // min.y = 0, snout projects +Z
      const dragonPiece: LoadedWardrobePiece = {
        slot: 'head',
        id: 'test-dragon-head',
        meta: {
          id: 'test-dragon-head',
          slot: 'head',
          tintable: true,
          attach: { mode: 'head-replace', jawPivotFrac: 0.36 },
        },
        parts: [{ geometry: dragonGeom, material: new THREE.MeshStandardMaterial({ color: 0xffffff }) }],
      };

      const mountedDragon = mountWardrobeOnHuman(human, { head: dragonPiece });
      try {
        expect(human.headReplaced, `${basis} headReplaced active`).toBe(true);
        expect(human.meshes['fantasy.horns']!.visible, `${basis} horns hidden by replacement head`).toBe(false);
        expect(human.meshes['head.tusks']!.visible, `${basis} tusks hidden by replacement head`).toBe(false);

        // Verify human head above neckTopY was stripped while the neck column remains intact across all bases!
        const morph = human.kernel.evaluateMorph(human.params);
        const anchors = measureFantasyAnchors(morph);
        const skinGeom = human.meshes['body.skin']!.geometry;
        const skinPos = skinGeom.getAttribute('position') as THREE.BufferAttribute;
        const idx = skinGeom.getIndex()!;
        let aboveNeckTris = 0;
        let neckColTris = 0;
        for (let t = 0; t + 2 < idx.count; t += 3) {
          const a = idx.getX(t), b = idx.getX(t + 1), c = idx.getX(t + 2);
          const cy = (skinPos.getY(a) + skinPos.getY(b) + skinPos.getY(c)) / 3;
          if (cy > anchors.neck.neckTopY + 0.03) aboveNeckTris++;
          else if (cy >= anchors.neck.neckBaseY - 0.01 && cy <= anchors.neck.neckTopY + 0.02) neckColTris++;
        }
        expect(aboveNeckTris, `${basis} human head stripped above neck`).toBe(0);
        expect(neckColTris, `${basis} neck column preserved`).toBeGreaterThan(20);

        // Verify isotropic scaling preserved the 2.25 Z/X dragon snout ratio on rest vertices (never squashed into a human skull box!)
        const headGroup = mountedDragon.attachedNodes.find((a) => a.node.name.startsWith('wardrobe.head.'))!.node;
        let mesh: THREE.Mesh | null = null;
        headGroup.traverse((o) => { if ((o as THREE.Mesh).isMesh) mesh = o as THREE.Mesh; });
        expect(mesh).toBeTruthy();
        const restBox = new THREE.Box3().setFromBufferAttribute(mesh!.geometry.getAttribute('position') as THREE.BufferAttribute);
        const size = restBox.getSize(new THREE.Vector3());
        expect(size.z / size.x, `${basis} dragon snout Z/X aspect preserved`).toBeCloseTo(0.36 / 0.16, 2);

        // Verify skinTone inheritance + synthesized mouth_open morph passthrough
        expect((mesh!.material as THREE.MeshStandardMaterial).color.getHexString()).toBe('80342a');
        expect(mesh!.morphTargetDictionary?.mouth_open).toBeDefined();
        human.setExpression('mouth_open', 0.85);
        expect(mesh!.morphTargetInfluences![mesh!.morphTargetDictionary!.mouth_open!]).toBeCloseTo(0.85, 3);

        // Verify FPS headless hides the custom head, and turning FPS headless off restores it (not the human head)
        human.setHeadless(true);
        expect(headGroup.visible).toBe(false);
        human.setHeadless(false);
        expect(headGroup.visible).toBe(true);
      } finally {
        unmountWardrobe(mountedDragon);
      }

      // Unmounting must restore the original human head completely
      expect(human.headReplaced, `${basis} restored after unmount`).toBe(false);
      human.setExpression('mouth_open', 0);

      // 2. Pre-skinned insectoid head with mandible_l/r expression bones + antenna_l/r secondary-motion bones
      const bugGeom = new THREE.ConeGeometry(0.08, 0.22, 8, 4);
      bugGeom.translate(0, 0.11, 0);
      const nV = bugGeom.getAttribute('position').count;
      const si = new Uint16Array(nV * 4);
      const sw = new Float32Array(nV * 4);
      for (let i = 0; i < nV; i++) {
        si[i * 4] = i % 3 === 0 ? 1 : i % 3 === 1 ? 2 : 3;
        sw[i * 4] = 1;
      }
      bugGeom.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(si, 4));
      bugGeom.setAttribute('skinWeight', new THREE.Float32BufferAttribute(sw, 4));
      const bRoot = new THREE.Bone(); bRoot.name = 'head_root';
      const bMandL = new THREE.Bone(); bMandL.name = 'mandible_l';
      const bMandR = new THREE.Bone(); bMandR.name = 'mandible_r';
      const bAntL = new THREE.Bone(); bAntL.name = 'antenna_l';
      const bugPiece: LoadedWardrobePiece = {
        slot: 'head',
        id: 'test-mantis-head',
        meta: { id: 'test-mantis-head', slot: 'head', attach: { mode: 'head-replace' } },
        parts: [{
          geometry: bugGeom,
          material: new THREE.MeshStandardMaterial({ color: 0x3b5239 }),
          sourceBones: [bRoot, bMandL, bMandR, bAntL],
          sourceBoneParents: [-1, 0, 0, 0],
          sourceBoneWorldPos: [[0, 0.05, 0], [0.03, 0.04, 0.07], [-0.03, 0.04, 0.07], [0.02, 0.20, 0.02]],
        }],
      };

      const mountedBug = mountWardrobeOnHuman(human, { head: bugPiece });
      try {
        const bugGroup = mountedBug.attachedNodes.find((a) => a.node.name.startsWith('wardrobe.head.'))!.node;
        const mandL = bugGroup.getObjectByName('mandible_l') as THREE.Bone;
        const antL = bugGroup.getObjectByName('antenna_l') as THREE.Bone;
        expect(mandL).toBeTruthy();
        expect(antL).toBeTruthy();
        const restMand = mandL.quaternion.clone();
        const restAnt = antL.quaternion.clone();

        human.setExpression('mouth_open', 0.9);
        expect(mandL.quaternion.angleTo(restMand), `${basis} mandible driven by mouth_open`).toBeGreaterThan(0.15);

        updateWardrobeSecondaryMotion(mountedBug, 0.35, 0.7);
        expect(antL.quaternion.angleTo(restAnt), `${basis} antenna driven by secondary motion`).toBeGreaterThan(0.03);
      } finally {
        unmountWardrobe(mountedBug);
        human.dispose();
      }
    }

    unregisterBodyKernel('gnm');
    unregisterBodyKernel('metahuman');
  }, 60_000);
});
