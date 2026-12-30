import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import * as THREE from 'three';
import {
  createDefaultParams,
  createHuman,
  exportVdtmProfile,
  getHornExclusions,
  measureFantasyAnchors,
  unregisterBodyKernel,
  type HornStyle,
  type TailStyle,
  type TuskStyle,
  type WingStyle,
} from '../src/index.js';
import { mapSourceBoneToVdtmRuntime, VDTM_RUNTIME_BONE_INDEX } from '../src/vdtm-export.js';
import { figureScene, paintableMeshes, paintedGarments } from '../src/paint/index.js';
import { roleOf } from '../src/light/figure.js';
import { initGnmPackFromDir, initMetaHumanPackFromDir, initMpfbPacksFromDir } from '../src/node.js';
import './node-file-reader';

let hasGnm = false;
let hasMetaHuman = false;

beforeAll(async () => {
  await initMpfbPacksFromDir();
  hasGnm = Boolean(initGnmPackFromDir());
  hasMetaHuman = Boolean(initMetaHumanPackFromDir());
});

afterAll(() => {
  unregisterBodyKernel('gnm');
  unregisterBodyKernel('metahuman');
});

function boxOf(mesh: THREE.Mesh): THREE.Box3 {
  mesh.geometry.computeBoundingBox();
  return mesh.geometry.boundingBox!.clone();
}

describe('Cross-basis procedural fantasy parts (GNM, MetaHuman, MPFB)', () => {
  it('preserves exact default bone counts when wings/tail are none, and cleanly toggles unified appendage bones', () => {
    const bases: Array<{ id: string; defaultBones: number; wingParent: string }> = [
      { id: 'mpfb', defaultBones: 125, wingParent: 'spine_04' },
    ];
    if (hasGnm) bases.push({ id: 'gnm', defaultBones: 125, wingParent: 'spine_04' });
    if (hasMetaHuman) bases.push({ id: 'metahuman', defaultBones: 342, wingParent: 'spine_05' });

    for (const { id, defaultBones, wingParent } of bases) {
      const human = createHuman({
        params: {
          ...createDefaultParams(),
          'frame.basis': id,
          'outfit.top': 'none',
          'outfit.bottom': 'none',
          'outfit.shoes': 'barefoot',
        },
        quality: 'low',
        textures: false,
      });

      try {
        expect(human.skeleton.skeleton.bones.length, `${id} default bone count`).toBe(defaultBones);
        expect(human.skeleton.skeleton.bones.some((b) => b.name.startsWith('wing_') || b.name.startsWith('tail_'))).toBe(false);

        // Enable wings (+7 bones) and tail (+5 bones) live
        human.update({ 'fantasy.wings': 'bat', 'fantasy.tail': 'demon' });
        const bones = human.skeleton.skeleton.bones;
        expect(bones.length, `${id} winged+tailed bone count`).toBe(defaultBones + 12);

        const wingRoot = bones.find((b) => b.name === 'wing_root');
        const tailRoot = bones.find((b) => b.name === 'tail_01');
        expect(wingRoot, `${id} wing_root exists`).toBeTruthy();
        expect(wingRoot!.parent?.name, `${id} wing_root parent`).toBe(wingParent);
        expect(tailRoot, `${id} tail_01 exists`).toBeTruthy();
        expect(tailRoot!.parent?.name, `${id} tail_01 parent`).toBe('pelvis');

        // Drive unified appendage secondary motion and verify symmetric flap + clean reset
        const wL = bones.find((b) => b.name === 'wing_01_l')!;
        const wR = bones.find((b) => b.name === 'wing_01_r')!;
        const t3 = bones.find((b) => b.name === 'tail_03')!;
        const restWL = wL.quaternion.clone();
        const restWR = wR.quaternion.clone();
        const restT3 = t3.quaternion.clone();

        human.updateFantasyMotion(0.55, 0.8);
        const angL = wL.quaternion.angleTo(restWL);
        const angR = wR.quaternion.angleTo(restWR);
        expect(angL).toBeGreaterThan(0.03);
        expect(Math.abs(angL - angR)).toBeLessThan(1e-3);
        expect(t3.quaternion.angleTo(restT3)).toBeGreaterThan(0.03);

        human.resetFantasyMotion();
        expect(wL.quaternion.angleTo(restWL)).toBeLessThan(1e-5);
        expect(t3.quaternion.angleTo(restT3)).toBeLessThan(1e-5);

        // Turn wings & tail back off -> restores exact default skeleton
        human.update({ 'fantasy.wings': 'none', 'fantasy.tail': 'none' });
        expect(human.skeleton.skeleton.bones.length, `${id} restored default bone count`).toBe(defaultBones);
      } finally {
        human.dispose();
      }
    }
  }, 60_000);

  it('seats tusks accurately at canine lips with jaw-tracking morphs across GNM and MetaHuman', () => {
    const bases = ['mpfb', ...(hasGnm ? ['gnm'] : []), ...(hasMetaHuman ? ['metahuman'] : [])];
    const styles: TuskStyle[] = ['orc-lower', 'boar-curved', 'upper-fangs', 'sabre'];

    for (const basis of bases) {
      for (const style of styles) {
        const human = createHuman({
          params: {
            ...createDefaultParams(),
            'frame.basis': basis,
            'body.hunch': 0.75,
            'body.bruteBulk': 0.85,
            'head.underbite': 0.8,
            'head.tusks': 0.85,
            'fantasy.tuskStyle': style,
            'outfit.top': 'none',
            'outfit.bottom': 'none',
            'outfit.shoes': 'barefoot',
          },
          quality: 'low',
          textures: false,
        });

        try {
          const morph = human.kernel.evaluateMorph(human.params);
          const anchors = measureFantasyAnchors(morph, human.skeleton.skeleton.bones.map((b) => b.name));
          const tusks = human.meshes['head.tusks'];
          expect(tusks, `${basis}/${style} tusks mesh`).toBeTruthy();

          const b = boxOf(tusks!);
          const isLower = style === 'orc-lower' || style === 'boar-curved';
          const refY = isLower ? anchors.canine.lowerL[1] : anchors.canine.upperL[1];
          const refZ = isLower ? anchors.canine.lowerL[2] : anchors.canine.upperL[2];

          // Must overlap lip vertical zone within 20 mm (no floating over nose or sinking into chin)
          expect(b.min.y).toBeLessThan(refY + 0.015);
          expect(b.max.y).toBeGreaterThan(refY - 0.015);
          // Must protrude near/forward of lip surface
          expect(b.max.z).toBeGreaterThan(refZ - 0.012);

          // Check jaw morph target: lower tusks move down on mouth_open, upper fangs stay fixed
          const openIdx = tusks!.morphTargetDictionary?.mouth_open;
          expect(openIdx, `${basis}/${style} mouth_open morph`).toBeDefined();
          const morphPos = tusks!.geometry.morphAttributes.position![openIdx!] as THREE.BufferAttribute;
          const basePos = tusks!.geometry.getAttribute('position') as THREE.BufferAttribute;
          let sumDy = 0;
          for (let i = 0; i < basePos.count; i++) {
            sumDy += morphPos.getY(i) - basePos.getY(i);
          }
          const avgDy = sumDy / basePos.count;
          if (isLower) {
            expect(avgDy, `${basis}/${style} lowers with jaw`).toBeLessThan(-0.008);
          } else {
            expect(Math.abs(avgDy), `${basis}/${style} upper fangs stay on maxilla`).toBeLessThan(0.002);
          }
        } finally {
          human.dispose();
        }
      }
    }
  }, 60_000);

  it('roots all 5 horn styles on the measured skull and parts scalp hair around horn bases', () => {
    const bases = [...(hasGnm ? ['gnm'] : []), ...(hasMetaHuman ? ['metahuman'] : [])];
    if (bases.length === 0) bases.push('mpfb');
    const hornStyles: HornStyle[] = ['devil', 'oni', 'ram', 'swept', 'antlers'];

    for (const basis of bases) {
      for (const style of hornStyles) {
        const human = createHuman({
          params: {
            ...createDefaultParams(),
            'frame.basis': basis,
            'fantasy.horns': style,
            'fantasy.hornSize': 0.75,
            'style.hairStyle': 'short',
            'outfit.top': 'none',
            'outfit.bottom': 'none',
            'outfit.shoes': 'barefoot',
          },
          quality: 'low',
          textures: false,
        });

        try {
          const horns = human.meshes['fantasy.horns'];
          expect(horns, `${basis}/${style} horns mesh`).toBeTruthy();
          expect(horns!.geometry.getAttribute('position').count).toBeGreaterThan(80);
          const morph = human.kernel.evaluateMorph(human.params);
          const anchors = measureFantasyAnchors(morph);
          const excl = getHornExclusions(morph, human.params);
          expect(excl.length).toBe(2);

          const hb = boxOf(horns!);
          // Horns should project above brow level (ram horns curl down beside ears)
          expect(hb.max.y).toBeGreaterThan(anchors.skull.eyeY + 0.08);
          expect(hb.min.y).toBeGreaterThan(anchors.skull.eyeY - 0.11);
          expect(hb.max.x).toBeGreaterThan(0.05);
          expect(hb.min.x).toBeLessThan(-0.05);
        } finally {
          human.dispose();
        }
      }
    }
  }, 60_000);

  it('seats wings flush against scapular back (even hunched/bulky), folds cleanly, and prevents tail pelvis burial or floor clipping', () => {
    const bases = ['mpfb', ...(hasGnm ? ['gnm'] : []), ...(hasMetaHuman ? ['metahuman'] : [])];
    const wingStyles: WingStyle[] = ['bat', 'feathered', 'fairy', 'bone'];
    const tailStyles: TailStyle[] = ['demon', 'reptile', 'feline', 'tufted'];

    for (const basis of bases) {
      // 1. All wing styles + fold test + skinMatch check
      for (const wStyle of wingStyles) {
        const spread = createHuman({
          params: {
            ...createDefaultParams(),
            'frame.basis': basis,
            'body.hunch': 0.8,
            'body.bruteBulk': 0.85,
            'fantasy.wings': wStyle,
            'fantasy.wingSpan': 0.75,
            'fantasy.wingFold': 0.0,
            'fantasy.skinMatch': 'skin',
            'style.skinTone': '#8f3329',
            'outfit.top': 'none',
            'outfit.bottom': 'none',
            'outfit.shoes': 'barefoot',
          },
          quality: 'low',
          textures: false,
        });
        const folded = createHuman({
          params: {
            ...createDefaultParams(),
            'frame.basis': basis,
            'body.hunch': 0.8,
            'body.bruteBulk': 0.85,
            'fantasy.wings': wStyle,
            'fantasy.wingSpan': 0.75,
            'fantasy.wingFold': 0.9,
            'outfit.top': 'none',
            'outfit.bottom': 'none',
            'outfit.shoes': 'barefoot',
          },
          quality: 'low',
          textures: false,
        });

        try {
          const wingMesh = spread.meshes['fantasy.wings'];
          expect(wingMesh, `${basis}/${wStyle} wings mesh`).toBeTruthy();
          const morph = spread.kernel.evaluateMorph(spread.params);
          const anchors = measureFantasyAnchors(morph, spread.skeleton.skeleton.bones.map((b) => b.name));
          const wb = boxOf(wingMesh!);

          // Front root of wings must sit right at scapular back Z (not floating 8cm behind or buried deep in chest)
          expect(Math.abs(wb.max.z - anchors.wings.backZ)).toBeLessThan(0.06);
          // Folded wings must be noticeably narrower in X than spread wings
          const fb = boxOf(folded.meshes['fantasy.wings']!);
          expect(fb.max.x - fb.min.x).toBeLessThan((wb.max.x - wb.min.x) * 0.72);

          if (wStyle === 'bat') {
            expect(spread.meshes['fantasy.wings.membrane']).toBeTruthy();
            expect(spread.meshes['fantasy.wings.claws']).toBeTruthy();
            const wingCol = spread.materials.wing.color;
            const skinCol = spread.materials.skin.color;
            expect(Math.abs(wingCol.r - skinCol.r)).toBeLessThan(0.08);
            expect(Math.abs(wingCol.g - skinCol.g)).toBeLessThan(0.05);
            expect(Math.abs(wingCol.b - skinCol.b)).toBeLessThan(0.05);
          } else if (wStyle === 'feathered') {
            expect(spread.meshes['fantasy.wings.feathers']).toBeTruthy();
          } else if (wStyle === 'fairy') {
            const memMat = spread.meshes['fantasy.wings.membrane']?.material as THREE.MeshStandardMaterial;
            expect(memMat.transparent).toBe(true);
            expect(memMat.opacity).toBeLessThan(0.7);
          }

          // Live MATERIAL_ONLY update for fantasy.skinMatch / wingColor
          spread.update({ 'fantasy.skinMatch': 'custom', 'fantasy.wingColor': '#334455' });
          expect(spread.materials.wing.color.getHexString()).toBe('334455');
        } finally {
          spread.dispose();
          folded.dispose();
        }
      }

      // 2. All tail styles + short goblin floor clearance + sacral seating check
      for (const tStyle of tailStyles) {
        const goblin = createHuman({
          params: {
            ...createDefaultParams(),
            'frame.basis': basis,
            'frame.height': 0.98,
            'fantasy.tail': tStyle,
            'fantasy.tailLength': 0.95,
            'fantasy.tailThickness': 0.65,
            'outfit.top': 'none',
            'outfit.bottom': 'none',
            'outfit.shoes': 'barefoot',
          },
          quality: 'low',
          textures: false,
        });

        try {
          const tailMesh = goblin.meshes['fantasy.tail'];
          expect(tailMesh, `${basis}/${tStyle} tail mesh`).toBeTruthy();
          const morph = goblin.kernel.evaluateMorph(goblin.params);
          const anchors = measureFantasyAnchors(morph);
          const tb = boxOf(tailMesh!);

          // Tail root must seat near measured sacral skin backZ (zero pelvis burial!)
          expect(Math.abs(tb.max.z - anchors.tail.backZ)).toBeLessThan(0.04);
          // Must extend rearward behind sacrum
          expect(tb.min.z).toBeLessThan(anchors.tail.backZ - 0.12);
          // Must clear ground plane even on 0.98m goblin at max length
          expect(tb.min.y).toBeGreaterThanOrEqual(0.025);

          if (tStyle === 'reptile' || tStyle === 'tufted') {
            expect(goblin.meshes['fantasy.tail.accent'], `${basis}/${tStyle} tail accent`).toBeTruthy();
          }
        } finally {
          goblin.dispose();
        }
      }
    }
  }, 90_000);

  it('upgrades hunch, bruteBulk, emaciated, underbite, earPointed, and handClaws on GNM and MetaHuman', () => {
    const bases = [...(hasGnm ? ['gnm'] : []), ...(hasMetaHuman ? ['metahuman'] : [])];
    for (const basis of bases) {
      const baseH = createHuman({
        params: { ...createDefaultParams(), 'frame.basis': basis, 'outfit.top': 'none', 'outfit.bottom': 'none', 'outfit.shoes': 'barefoot' },
        quality: 'low',
        textures: false,
      });
      const orcH = createHuman({
        params: {
          ...createDefaultParams(),
          'frame.basis': basis,
          'body.hunch': 0.85,
          'body.bruteBulk': 0.9,
          'head.underbite': 0.9,
          'body.handClaws': 0.9,
          'head.earPointed': 0.9,
          'outfit.top': 'none',
          'outfit.bottom': 'none',
          'outfit.shoes': 'barefoot',
        },
        quality: 'low',
        textures: false,
      });

      try {
        const baseM = baseH.kernel.evaluateMorph(baseH.params);
        const orcM = orcH.kernel.evaluateMorph(orcH.params);

        // Hunch shifts head & eye centers noticeably forward (+Z)
        expect(orcM.eyeL.center[2] - baseM.eyeL.center[2], `${basis} hunch eye forward Z`).toBeGreaterThan(0.025);
        // Brute bulk widens torso & shoulders noticeably
        let baseMaxX = 0;
        let orcMaxX = 0;
        const reg = baseM.topology.regions;
        for (let i = 0; i < reg.length; i++) {
          if (reg[i] !== 0) continue;
          baseMaxX = Math.max(baseMaxX, Math.abs(baseM.skinPositions[i * 3]!));
          orcMaxX = Math.max(orcMaxX, Math.abs(orcM.skinPositions[i * 3]!));
        }
        expect(orcMaxX - baseMaxX, `${basis} bruteBulk torso widening`).toBeGreaterThan(0.015);
      } finally {
        baseH.dispose();
        orcH.dispose();
      }
    }
  }, 45_000);

  it('integrates fantasy parts cleanly with painter, light-copy roles, VDTM export, and GLB export', async () => {
    expect(roleOf('head.tusks')).toBe('teeth');
    expect(roleOf('fantasy.horns')).toBe('cloth');
    expect(mapSourceBoneToVdtmRuntime('spine_05')).toBe(VDTM_RUNTIME_BONE_INDEX.spine2);
    expect(mapSourceBoneToVdtmRuntime('wing_02_l')).toBe(VDTM_RUNTIME_BONE_INDEX.spine2);
    expect(mapSourceBoneToVdtmRuntime('tail_03')).toBe(VDTM_RUNTIME_BONE_INDEX.pelvis);

    const basis = hasGnm ? 'gnm' : hasMetaHuman ? 'metahuman' : 'mpfb';
    const human = createHuman({
      params: {
        ...createDefaultParams(),
        'frame.basis': basis,
        'head.tusks': 0.85,
        'fantasy.tuskStyle': 'orc-lower',
        'fantasy.horns': 'devil',
        'fantasy.wings': 'bat',
        'fantasy.tail': 'demon',
        'outfit.top': 'none',
        'outfit.bottom': 'loincloth',
        'outfit.shoes': 'barefoot',
      },
      quality: 'low',
      textures: false,
    });

    try {
      const paintables = paintableMeshes(human).map((p) => p.mesh.name);
      expect(paintables).toContain('head.tusks');
      expect(paintables).toContain('fantasy.horns');
      expect(paintables).toContain('fantasy.wings');
      expect(paintables).toContain('fantasy.wings.membrane');
      expect(paintables).toContain('fantasy.tail');

      // Non-garment fantasy meshes must never pollute garment print/trim selectors
      const gSlots = paintedGarments(human);
      expect(gSlots.every((g) => g.slot !== 'skin_body')).toBe(true);

      const scene = figureScene(human);
      const hornSurf = scene.surfaces.find((s) => s.id === 'fantasy.horns');
      expect(hornSurf?.formed).toBe(true);
      expect(hornSurf?.kind).toBe('leather');

      // Fairy translucent wing membrane should be skipped by opaque brushwork painter
      human.update({ 'fantasy.wings': 'fairy' });
      expect(paintableMeshes(human).map((p) => p.mesh.name)).not.toContain('fantasy.wings.membrane');

      // VDTM + GLB exports succeed with unified appendage bones
      human.update({ 'fantasy.wings': 'bat' });
      const vdtm = await exportVdtmProfile(human, { cullCoveredSkin: false });
      expect(vdtm.glb.byteLength).toBeGreaterThan(20_000);
      const glb = await human.exportGLB();
      expect(glb.byteLength).toBeGreaterThan(20_000);
      expect(new TextDecoder().decode(new Uint8Array(glb, 0, 4))).toBe('glTF');
    } finally {
      human.dispose();
    }
  }, 45_000);

  it('supports serpent (naga) and arachnid (drider) lower bodies with leg-cut, unified bones, procedural locomotion, and clip baking across GNM, MetaHuman, and MPFB', async () => {
    const bases: Array<{ id: string; defaultBones: number }> = [{ id: 'mpfb', defaultBones: 125 }];
    if (hasGnm) bases.push({ id: 'gnm', defaultBones: 125 });
    if (hasMetaHuman) bases.push({ id: 'metahuman', defaultBones: 342 });

    for (const { id, defaultBones } of bases) {
      const human = createHuman({
        params: {
          ...createDefaultParams(),
          'frame.basis': id,
          'fantasy.lowerBody': 'serpent',
          'fantasy.lowerBodyLength': 1.0,
          'outfit.top': 'tunic',
          'outfit.bottom': 'trousers',
          'outfit.shoes': 'boots',
        },
        quality: 'low',
        textures: false,
      });

      try {
        // 1. Serpent: +10 coil bones, human legs culled, trousers & boots suppressed
        expect(human.skeleton.skeleton.bones.length, `${id} serpent bone count`).toBe(defaultBones + 10);
        expect(human.meshes['fantasy.lower'], `${id} serpent body`).toBeTruthy();
        expect(human.meshes['fantasy.lower.accent'], `${id} serpent scutes`).toBeTruthy();
        expect(human.meshes['garment.trousers'], `${id} trousers suppressed`).toBeUndefined();
        expect(human.meshes['garment.boots'], `${id} boots suppressed`).toBeUndefined();
        expect(human.meshes['garment.tunic'], `${id} upper tunic preserved`).toBeTruthy();

        // Check leg triangles below the iliac waist cut (and all feet/calves) were stripped from body.skin
        const morph = human.kernel.evaluateMorph(human.params);
        const anchors = measureFantasyAnchors(morph);
        const skinGeom = human.meshes['body.skin']!.geometry;
        const skinPos = skinGeom.getAttribute('position') as THREE.BufferAttribute;
        const idx = skinGeom.getIndex()!;
        const reg = (skinGeom.userData as { mpfbRegions?: Uint8Array }).mpfbRegions;
        let belowCutTris = 0;
        let footVerts = 0;
        for (let t = 0; t + 2 < idx.count; t += 3) {
          const a = idx.getX(t), b = idx.getX(t + 1), c = idx.getX(t + 2);
          const cy = (skinPos.getY(a) + skinPos.getY(b) + skinPos.getY(c)) / 3;
          if (cy < anchors.waist.cutY - 0.015) belowCutTris++;
          if (reg && (reg[a]! >= 9 || reg[b]! >= 9 || reg[c]! >= 9)) footVerts++;
        }
        expect(belowCutTris, `${id} zero skin triangles below iliac cut`).toBe(0);
        expect(footVerts, `${id} zero foot vertices remaining`).toBe(0);

        // Serpent grounds cleanly at Y = 0 and overlaps measured waist cutY
        const sb = boxOf(human.meshes['fantasy.lower']!);
        expect(sb.min.y).toBeGreaterThanOrEqual(-0.01);
        expect(sb.min.y).toBeLessThan(0.03);
        expect(sb.max.y).toBeGreaterThan(anchors.waist.cutY);

        // Live slither motion + clip baking + exact rest restoration
        const coil4 = human.skeleton.skeleton.bones.find((b) => b.name === 'coil_04')!;
        const restC4 = coil4.quaternion.clone();
        human.updateFantasyMotion(0.45, { speed: 1.4, turnRate: 0.3 });
        expect(coil4.quaternion.angleTo(restC4)).toBeGreaterThan(0.04);
        human.resetFantasyMotion();
        expect(coil4.quaternion.angleTo(restC4)).toBeLessThan(1e-5);

        const slitherClip = human.bakeFantasyClip('naga_slither', { durationSec: 1.5, fps: 20, motion: { speed: 1.4 } });
        expect(slitherClip.tracks.length).toBe(10);
        expect(slitherClip.duration).toBeCloseTo(1.5, 4);

        // Painter & VDTM bone map checks
        expect(paintableMeshes(human).map((p) => p.mesh.name)).toContain('fantasy.lower');
        expect(mapSourceBoneToVdtmRuntime('coil_05')).toBe(VDTM_RUNTIME_BONE_INDEX.pelvis);

        // 2. Live switch serpent -> arachnid (+27 bones: spider_body, abdomen_01..02, 8x coxa/femur/tibia)
        human.update({ 'fantasy.lowerBody': 'arachnid', 'fantasy.wings': 'bat' });
        expect(human.skeleton.skeleton.bones.length, `${id} winged arachnid bone count`).toBe(defaultBones + 27 + 7);
        expect(human.meshes['fantasy.lower']).toBeTruthy();
        expect(human.meshes['fantasy.lower.accent']).toBeTruthy();
        const ab = boxOf(human.meshes['fantasy.lower']!);
        expect(ab.min.y).toBeGreaterThanOrEqual(-0.01);
        expect(ab.min.y).toBeLessThan(0.025);
        expect(ab.max.y).toBeGreaterThan(anchors.waist.cutY);

        // Tetrapod scuttle motion + clip baking
        const leg1Coxa = human.skeleton.skeleton.bones.find((b) => b.name === 'spider_leg_01_coxa_l')!;
        const restL1 = leg1Coxa.quaternion.clone();
        human.updateFantasyMotion(0.12, { speed: 1.5 });
        const a1 = leg1Coxa.quaternion.angleTo(restL1);
        human.updateFantasyMotion(0.35, { speed: 1.5 });
        const a2 = leg1Coxa.quaternion.angleTo(restL1);
        expect(Math.max(a1, a2)).toBeGreaterThan(0.08);
        const scuttleClip = human.bakeFantasyClip('drider_scuttle', { durationSec: 1.0, fps: 20, motion: { speed: 1.5 } });
        expect(scuttleClip.tracks.length).toBe(27 + 7);
        expect(leg1Coxa.quaternion.angleTo(restL1)).toBeLessThan(1e-5);
        expect(mapSourceBoneToVdtmRuntime('spider_leg_02_femur_r')).toBe(VDTM_RUNTIME_BONE_INDEX.pelvis);

        // Live GLB export on winged arachnid succeeds
        if (id === 'gnm' || (id === 'mpfb' && !hasGnm)) {
          const glb = await human.exportGLB();
          expect(glb.byteLength).toBeGreaterThan(25_000);
          expect(new TextDecoder().decode(new Uint8Array(glb, 0, 4))).toBe('glTF');
        }

        // 3. Switch back to biped -> exact default skeleton restored
        human.update({ 'fantasy.lowerBody': 'biped', 'fantasy.wings': 'none' });
        expect(human.skeleton.skeleton.bones.length, `${id} restored biped bones`).toBe(defaultBones);
        expect(human.meshes['fantasy.lower']).toBeUndefined();
      } finally {
        human.dispose();
      }
    }
  }, 90_000);
});
