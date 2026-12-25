import { describe, expect, it } from 'vitest';
import {
  buildNedoDrapeCliCommand,
  classifyMeshRole,
  CLOTH_LAB_PRESETS,
  defaultClothLabConfig,
  isDefaultClothMesh,
} from '../src/motion-cloth-lab.js';
import fs from 'node:fs';
import path from 'node:path';
import { AnimationMixer, BoxGeometry, BufferAttribute, BufferGeometry, MeshStandardMaterial, Quaternion, Skeleton, Vector3 } from 'three';
import { DEFAULT_FX_SPEC, normalizeFxSpec } from '../src/fx-editor.js';
import { DEFAULT_PREFAB_SPEC } from '../src/prefab-editor.js';
import {
  createParabotDebrisBody,
  defineParabotEditorElement,
  mountParabotEditor,
  stepParabotDebrisBody,
} from '../src/parabot-editor.js';
import { assembleParabot, createDefaultRecipe, loadBundledStarterKits } from '@asset-studio/parabot';
import {
  applyHatCrownTuck,
  mountWardrobeOnHuman,
  unmountWardrobe,
  type LoadedWardrobePiece,
} from '../src/parahuman-wardrobe.js';
import { dyeTintRgb01 } from '../src/parahuman-tint.js';
import {
  applyTwistAndHelperSolve,
  createHuman,
  presetParams,
} from '@asset-studio/parahuman';
import { initMpfbPacksFromDir } from '../../parahuman/src/node.js';
import {
  buildBuiltinHumanClips,
  buildRigTemplateArmature,
  loadGlbAsset,
  retargetClipBetweenSkeletons,
  RetargetUtils,
  SkeletonType,
  Utility,
} from '@asset-studio/motion';

describe('@asset-studio/editors canonical FX & Prefab schemas', () => {
  it('uses canonical size_curve, color_curve, and lights[] in DEFAULT_FX_SPEC', () => {
    expect(DEFAULT_FX_SPEC.type).toBe('fx');
    expect(DEFAULT_FX_SPEC.particles?.[0]?.size_curve?.length).toBeGreaterThanOrEqual(2);
    expect(DEFAULT_FX_SPEC.particles?.[0]?.color_curve?.length).toBeGreaterThanOrEqual(2);
    expect(DEFAULT_FX_SPEC.lights?.length).toBe(1);
    expect(DEFAULT_FX_SPEC.light).toBeUndefined();
  });

  it('normalizes legacy size_start/color_start/light fields into canonical curves & lights[]', () => {
    const norm = normalizeFxSpec({
      id: 'legacy_spark',
      particles: [
        {
          mode: 'burst',
          blend: 'additive',
          burst: 16,
          size_start: 0.12,
          size_end: 0.02,
          color_start: '#ffaa44',
          color_end: '#aa2200',
        },
      ],
      light: { color: '#ffaa44', intensity: 2.0, range: 4.0 },
    });

    expect(norm.type).toBe('fx');
    expect(norm.particles?.[0]?.size_curve).toEqual([
      { age: 0, value: 0.12 },
      { age: 1, value: 0.02 },
    ]);
    expect(norm.particles?.[0]?.color_curve).toEqual([
      { age: 0, color: '#ffaa44ff' },
      { age: 1, color: '#aa220000' },
    ]);
    expect(norm.lights).toHaveLength(1);
    expect(norm.lights?.[0]?.color).toBe('#ffaa44');
    expect(norm.light).toBeUndefined();
  });

  it('provides valid stateful DEFAULT_PREFAB_SPEC', () => {
    expect(DEFAULT_PREFAB_SPEC.type).toBe('prefab');
    expect(DEFAULT_PREFAB_SPEC.default_state).toBe('lit');
    expect(DEFAULT_PREFAB_SPEC.states?.some((s) => s.id === DEFAULT_PREFAB_SPEC.default_state)).toBe(true);
  });
});

describe('Motion Studio + Parahuman MPFB2 retargeting', () => {
  it('retargets clips cleanly onto a 123-bone MPFB2 Parahuman across styled/mannequin/stick modes', async () => {
    const mpfbDir = path.resolve(process.cwd(), 'packages/parahuman-data/packs');
    if (!fs.existsSync(path.join(mpfbDir, 'mesh.aspack'))) {
      return; // optional gitignored MPFB2 packs not present
    }
    await initMpfbPacksFromDir(mpfbDir);

    const human = createHuman({
      params: presetParams('mpfb-wayfarer'),
      surfaceMode: 'mannequin',
      quality: 'low',
    });
    const skel = human.skeleton.skeleton;
    const rest = RetargetUtils.capture_bone_rest_transforms(skel);
    expect(skel.bones.length).toBeGreaterThanOrEqual(120);

    // Retarget built-in Walk_Cycle (T-pose) onto Parahuman (A-pose)
    const srcArm = buildRigTemplateArmature(SkeletonType.Human);
    const srcSkel = new Skeleton(Utility.bone_list_from_hierarchy(srcArm.children[0]));
    const walk = buildBuiltinHumanClips().find((c) => c.name === 'Walk_Cycle')!;
    const ret = retargetClipBetweenSkeletons(walk, srcArm, srcSkel, human.root, skel, {
      fps: 24,
      targetRestTransforms: rest,
    });
    expect(ret.usedSwingTwist).toBe(true);
    expect(ret.clip.tracks.length).toBeGreaterThan(20);

    // Play on human.root (NOT just a child SkinnedMesh!) and verify arm hangs naturally downward (y < shoulder y)
    const mixer = new AnimationMixer(human.root);
    const action = mixer.clipAction(ret.clip);
    action.play();
    mixer.setTime(0.25);
    mixer.update(0);
    if (human.skeleton.mpfbRig) {
      applyTwistAndHelperSolve(human.skeleton.mpfbRig);
    }
    human.root.updateMatrixWorld(true);

    const upperL = skel.bones.find((b) => b.name === 'upperarm_l')!;
    const lowerL = skel.bones.find((b) => b.name === 'lowerarm_l')!;
    const upperPos = upperL.getWorldPosition(new Vector3());
    const lowerPos = lowerL.getWorldPosition(new Vector3());
    // Elbow should be below shoulder (natural relaxed walk arm), and on the left side (x > 0)
    expect(lowerPos.y).toBeLessThan(upperPos.y);
    expect(lowerPos.x).toBeGreaterThan(0);

    // Switching surface modes styled -> stick -> mannequin preserves skeleton cleanly
    human.setSurfaceMode('stick');
    expect(human.surfaceMode).toBe('stick');
    human.setSurfaceMode('styled');
    expect(human.surfaceMode).toBe('styled');

    // If local UAL pack is staged, verify UAL Walk_Loop retargets onto Parahuman cleanly too
    const ualPath = path.resolve(process.cwd(), 'packages/motion-data/packs/ual/UAL1_Standard.glb');
    if (fs.existsSync(ualPath)) {
      const b = fs.readFileSync(ualPath);
      const ual = await loadGlbAsset(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
      const ualSkel = ual.skeletons[0] ?? new Skeleton(Utility.bone_list_from_hierarchy(ual.scene));
      const ualWalk = ual.animations.find((c) => c.name === 'Walk_Loop')!;
      const ualToPara = retargetClipBetweenSkeletons(ualWalk, ual.scene, ualSkel, human.root, skel, {
        fps: 24,
        targetRestTransforms: rest,
      });
      expect(ualToPara.usedSwingTwist).toBe(true);
      expect(ualToPara.clip.tracks.length).toBeGreaterThan(20);
      // Verify finger bones are mapped and retargeted onto Parahuman's 30 finger bones
      const mappedFingers = Array.from(ualToPara.boneMapping.keys()).filter((b) =>
        /^(thumb|index|middle|ring|pinky)_0[123]_[lr]$/.test(b),
      );
      expect(mappedFingers.length).toBe(30);
      const idxTrack = ualToPara.clip.tracks.find((t) => t.name === 'index_01_l.quaternion');
      expect(idxTrack).toBeDefined();
      // Verify finger quaternion is actually animated (differs from identity/rest across the clip)
      const restIdx = rest[skel.bones.findIndex((b) => b.name === 'index_01_l')].quaternion;
      let maxDelta = 0;
      for (let k = 0; k < idxTrack!.values.length; k += 4) {
        const dot = Math.abs(
          idxTrack!.values[k] * restIdx.x +
            idxTrack!.values[k + 1] * restIdx.y +
            idxTrack!.values[k + 2] * restIdx.z +
            idxTrack!.values[k + 3] * restIdx.w,
        );
        maxDelta = Math.max(maxDelta, 1 - dot);
      }
      expect(maxDelta).toBeGreaterThan(0.001);
    }

    human.dispose();
  }, 30_000);

  it('mounts custom frontier slots (hat with hairPolicy=tuck-crown, neck, pack, custom holster) via declarative attach metadata', async () => {
    const mpfbDir = path.resolve(process.cwd(), 'packages/parahuman-data/packs');
    if (!fs.existsSync(path.join(mpfbDir, 'mesh.aspack'))) return;
    await initMpfbPacksFromDir(mpfbDir);

    const human = createHuman({ params: presetParams('mpfb-wayfarer'), quality: 'low' });
    const makePiece = (slot: string, id: string, attach?: LoadedWardrobePiece['meta']['attach']): LoadedWardrobePiece => ({
      slot,
      id,
      meta: { id, slot, mirror: false, attach },
      parts: [{ geometry: new BoxGeometry(0.2, 0.2, 0.2, 4, 4, 4), material: new MeshStandardMaterial() }],
    });

    // 1. Hair + Hat (tuck-crown): BOTH mount, and upper crown hair vertices tuck inward while lower ear/neck hair stays intact
    const hairPiece = makePiece('hair', 'test-hair');
    const hatPiece = makePiece('hat', 'slouch-felt', { hairPolicy: 'tuck-crown', tuckCrownYM: 0.08, tuckCrownScale: 0.72 });
    const packPiece = makePiece('pack', 'surveyor-pack');
    const customPiece = makePiece('holster', 'belt-holster', {
      mode: 'bone-box',
      bone: 'hips',
      boxMinM: [-0.24, -0.18, -0.08],
      boxMaxM: [-0.12, 0.02, 0.08],
    });

    const mounted = mountWardrobeOnHuman(human, {
      hair: hairPiece,
      hat: hatPiece,
      pack: packPiece,
      holster: customPiece,
    });
    const mountedSlots = mounted.debugSlots.map((d) => d.slot);
    expect(mountedSlots).toContain('hair');
    expect(mountedSlots).toContain('hat');
    expect(mountedSlots).toContain('pack');
    expect(mountedSlots).toContain('holster');
    unmountWardrobe(mounted);

    // 2. Closed helmet (default hairPolicy=hide) suppresses hair slot
    const helmetPiece = makePiece('helmet', 'closed-sallet');
    const mountedHelmet = mountWardrobeOnHuman(human, { hair: hairPiece, helmet: helmetPiece });
    expect(mountedHelmet.debugSlots.map((d) => d.slot)).toEqual(['helmet']);
    unmountWardrobe(mountedHelmet);

    // 3. Direct applyHatCrownTuck compresses upper crown radially while leaving lower ear-level vertices unchanged
    const g = new BoxGeometry(0.24, 0.24, 0.24, 4, 4, 4);
    g.translate(0, 1.60, 0);
    const head = new Vector3(0, 1.52, 0);
    const beforeMaxXTop = (() => {
      const p = g.getAttribute('position');
      let mx = 0;
      for (let i = 0; i < p.count; i++) if (p.getY(i) > 1.68) mx = Math.max(mx, Math.abs(p.getX(i)));
      return mx;
    })();
    const beforeMaxXBot = (() => {
      const p = g.getAttribute('position');
      let mx = 0;
      for (let i = 0; i < p.count; i++) if (p.getY(i) < 1.54) mx = Math.max(mx, Math.abs(p.getX(i)));
      return mx;
    })();
    applyHatCrownTuck([g], head, 1.0, 0.09, 0.72);
    const pAfter = g.getAttribute('position');
    let afterMaxXTop = 0, afterMaxXBot = 0;
    for (let i = 0; i < pAfter.count; i++) {
      if (pAfter.getY(i) > 1.64) afterMaxXTop = Math.max(afterMaxXTop, Math.abs(pAfter.getX(i)));
      if (pAfter.getY(i) < 1.54) afterMaxXBot = Math.max(afterMaxXBot, Math.abs(pAfter.getX(i)));
    }
    expect(afterMaxXTop).toBeLessThan(beforeMaxXTop * 0.85);
    expect(Math.abs(afterMaxXBot - beforeMaxXBot)).toBeLessThan(1e-5);
    g.dispose();
    human.dispose();

    // 4. Skull-measured fitting keeps hair seated on real body.skin crown (zero float!) across headSize & body.proportions
    for (const cfg of [
      { 'body.proportions': 0.15, 'frame.headSize': 0.86, 'frame.height': 1.78 },
      { 'body.proportions': 0.86, 'frame.headSize': 1.14, 'frame.height': 1.64 },
    ]) {
      const h2 = createHuman({
        params: { ...presetParams('mpfb-wayfarer'), ...cfg, 'outfit.top': 'none', 'outfit.bottom': 'none', 'outfit.shoes': 'barefoot', 'outfit.belt': 'none' },
        surfaceMode: 'styled',
        quality: 'low',
        textures: false,
      });
      h2.setPose('portrait');
      h2.root.updateMatrixWorld(true);
      const skinMesh = h2.meshes['body.skin'] as import('three').SkinnedMesh;
      const skinPos = skinMesh.geometry.getAttribute('position');
      const v = new Vector3();
      let skinCrownY = -Infinity;
      for (let i = 0; i < skinPos.count; i++) {
        v.fromBufferAttribute(skinPos, i);
        skinMesh.applyBoneTransform(i, v);
        v.applyMatrix4(skinMesh.matrixWorld);
        if (v.y > skinCrownY) skinCrownY = v.y;
      }
      const m2 = mountWardrobeOnHuman(h2, {
        hair: {
          slot: 'hair',
          id: 'unit-hair',
          meta: { id: 'unit-hair', slot: 'hair', mirror: false, fit: { scaleMult: [1.0, 1.0, 1.0] } },
          parts: [{ geometry: new BoxGeometry(0.2, 0.2, 0.2, 2, 2, 2), material: new MeshStandardMaterial() }],
        },
      });
      const hairSlot = m2.debugSlots.find((d) => d.slot === 'hair')!;
      expect(hairSlot).toBeTruthy();
      const topGap = hairSlot.fittedBox.max.y - skinCrownY;
      expect(topGap).toBeGreaterThan(-0.008);
      expect(topGap).toBeLessThan(0.014);
      unmountWardrobe(m2);
      h2.dispose();
    }

    // 5. Tintable hairpiece applies style.hairColor / options.hairColor directly onto material.color
    const hTint = createHuman({
      params: { ...presetParams('mpfb-wayfarer'), 'style.hairColor': '#5a4332', 'outfit.top': 'none', 'outfit.bottom': 'none', 'outfit.shoes': 'barefoot', 'outfit.belt': 'none' },
      surfaceMode: 'styled',
      quality: 'low',
      textures: false,
    });
    const mTint = mountWardrobeOnHuman(
      hTint,
      {
        hair: {
          slot: 'hair',
          id: 'braid-crown-tintable',
          meta: { id: 'braid-crown-tintable', slot: 'hair', mirror: false, fit: { tintable: true } },
          parts: [{ geometry: new BoxGeometry(0.2, 0.2, 0.2, 2, 2, 2), material: new MeshStandardMaterial({ color: 0xffffff }) }],
        },
      },
      {},
      false,
      true,
      { hairColor: '#5a4332' },
    );
    const hairGrp = mTint.attachedNodes[0].node;
    const hairMesh = hairGrp.children[0] as import('three').Mesh;
    const hairMat = hairMesh.material as MeshStandardMaterial;
    expect(hairMat.color.getHexString()).toBe('5a4332');
    unmountWardrobe(mTint);

    // 6. Generic tintable hat respects wardrobeTints and dyeTintRgb01 preserves shadows & brass accents
    const mHat = mountWardrobeOnHuman(
      hTint,
      {
        hat: {
          slot: 'hat',
          id: 'slouch-felt',
          meta: { id: 'slouch-felt', slot: 'hat', mirror: false, tintable: true },
          parts: [{ geometry: new BoxGeometry(0.24, 0.14, 0.24), material: new MeshStandardMaterial({ color: 0xffffff }) }],
        },
      },
      {},
      false,
      true,
      { wardrobeTints: { hat: '#464234' } },
    );
    const hatMat = (mHat.attachedNodes[0].node.children[0] as import('three').Mesh).material as MeshStandardMaterial;
    expect(hatMat.color.getHexString()).toBe('464234');
    unmountWardrobe(mHat);
    hTint.dispose();

    // Neutral-silver midtone (0.58) hits exact target dye
    const [mr, mg, mb] = dyeTintRgb01(0.58, 0.58, 0.58, 0.275, 0.259, 0.204);
    expect(mr).toBeCloseTo(0.275, 2);
    expect(mg).toBeCloseTo(0.259, 2);
    expect(mb).toBeCloseTo(0.204, 2);
    // Dark crease keeps warm cool-umber depth instead of crushing to pure black
    const [sr, sg, sb] = dyeTintRgb01(0.14, 0.14, 0.14, 0.18, 0.22, 0.28);
    expect(sr).toBeGreaterThan(0.03);
    expect(sg).toBeGreaterThan(0.03);
    expect(sb).toBeGreaterThan(0.03);
    // High-saturation brass buckle pixel is protected from dye washout
    const [br, bg, bb] = dyeTintRgb01(0.84, 0.64, 0.18, 0.22, 0.30, 0.38);
    expect(br).toBeGreaterThan(0.75);
    expect(br).toBeGreaterThan(bb + 0.45);
  }, 30_000);

  it('applies rotDeg before sourceSide X-mirror so rotY=-90 shoes mirror L/R instead of flipping heel/toe', () => {
    const human = createHuman({
      params: { ...presetParams('mpfb-wayfarer'), 'outfit.top': 'none', 'outfit.bottom': 'none', 'outfit.shoes': 'barefoot', 'outfit.belt': 'none' },
      surfaceMode: 'styled',
      quality: 'low',
      textures: false,
    });
    human.setPose('portrait');
    human.root.updateMatrixWorld(true);

    // Construct an asymmetric Right-foot raw shoe oriented along +X (like alchemist-oxford-amiga, rotDeg=[0,-90,0]):
    // Raw vertices: heel at (-0.5, 0..0.2, 0), pointed toe tip at (+0.5, 0.04, -0.18) so after rotY(-90°)
    // toe is at +Z (+0.5) and big-toe/medial bias is at +X (+0.18) -> Right foot!
    // After mirroring X for Left foot (sourceSide: 'R'), toe MUST STAY at +Z while big-toe flips to -X (medial!).
    const g = new BufferGeometry();
    const verts = new Float32Array([
      // Heel block at x=-0.5, centered in Z
      -0.5, 0.0, -0.08,
      -0.5, 0.0, +0.08,
      -0.5, 0.2, -0.08,
      -0.5, 0.2, +0.08,
      // Midfoot
      0.0, 0.0, -0.12,
      0.0, 0.0, +0.12,
      0.0, 0.16, 0.0,
      // Toe tip biased toward -Z (which becomes +X after rotY(-90°), then -X medial after Left-foot X-mirror)
      +0.5, 0.02, -0.14,
      +0.42, 0.02, +0.10,
      +0.45, 0.08, -0.06,
    ]);
    g.setAttribute('position', new BufferAttribute(verts, 3));
    g.setIndex([0, 1, 2, 1, 3, 2, 4, 5, 6, 7, 8, 9]);

    const mounted = mountWardrobeOnHuman(human, {
      boots: {
        slot: 'boots',
        id: 'test-rot-oxford',
        meta: {
          id: 'test-rot-oxford',
          slot: 'boots',
          mirror: true,
          fit: { footwearMode: 'low-shoe', sourceSide: 'R', rotDeg: [0, -90, 0], targetHeightM: 0.12, targetWidthM: 0.13, targetLengthM: 0.29 },
        },
        parts: [{ geometry: g, material: new MeshStandardMaterial() }],
      },
    });
    const leftMesh = mounted.attachedNodes
      .map((n) => n.node)
      .find((n) => n.name.includes('boots.L'))
      ?.children[0] as import('three').Mesh | undefined;
    expect(leftMesh).toBeDefined();
    const pos = leftMesh!.geometry.getAttribute('position');
    // Vertex 7 is the pointed big-toe tip; vertex 0 is the heel.
    // On the Left foot, toe Z must be WELL in front of heel Z (NOT flipped backwards!)
    // and big-toe X must be medial (smaller X than pinky vertex 8!).
    const heelZ = pos.getZ(0);
    const toeZ = pos.getZ(7);
    const bigToeX = pos.getX(7);
    const pinkyX = pos.getX(8);
    expect(toeZ).toBeGreaterThan(heelZ + 0.15);
    expect(bigToeX).toBeLessThan(pinkyX);

    // Headless mode hides head-mounted wardrobe (hat/hair) while keeping body/limb slots (boots) visible
    const hatGeom = new BoxGeometry(0.24, 0.14, 0.24);
    const mHead = mountWardrobeOnHuman(human, {
      hat: {
        slot: 'hat',
        id: 'fps-test-hat',
        meta: { id: 'fps-test-hat', slot: 'hat', mirror: false },
        parts: [{ geometry: hatGeom, material: new MeshStandardMaterial() }],
      },
    });
    const hatGroup = mHead.attachedNodes[0].node;
    expect(hatGroup.visible).toBe(true);
    human.setHeadless(true);
    expect(hatGroup.visible).toBe(false);
    expect(mounted.attachedNodes[0].node.visible).toBe(true);
    human.setHeadless(false);
    expect(hatGroup.visible).toBe(true);

    unmountWardrobe(mHead);
    hatGeom.dispose();
    unmountWardrobe(mounted);
    g.dispose();
    human.dispose();
  }, 20_000);

  it('anchors eyewear lenses dead-center on eye.L/eye.R midpoint and spans from nose bridge to ear-back across head morphs', () => {
    for (const cfg of [
      { 'body.gender': 0, 'body.age': 0.32, 'frame.headSize': 1.06, 'frame.height': 1.66 },
      { 'body.gender': 1, 'body.age': 0.58, 'frame.headSize': 0.94, 'frame.height': 1.79 },
    ]) {
      const human = createHuman({
        params: { ...presetParams('mpfb-wayfarer'), ...cfg, 'outfit.top': 'none', 'outfit.bottom': 'none', 'outfit.shoes': 'barefoot', 'outfit.belt': 'none' },
        surfaceMode: 'styled',
        quality: 'low',
        textures: false,
      });
      human.setPose('portrait');
      human.root.updateMatrixWorld(true);
      const eyeMid = human.getLandmarkWorld('eye.L').add(human.getLandmarkWorld('eye.R')).multiplyScalar(0.5);

      const g = new BoxGeometry(1.0, 0.37, 0.91);
      const mounted = mountWardrobeOnHuman(human, {
        eyewear: {
          slot: 'eyewear',
          id: 'test-spectacles',
          meta: { id: 'test-spectacles', slot: 'eyewear', mirror: false },
          parts: [{ geometry: g, material: new MeshStandardMaterial() }],
        },
      });
      const slotInfo = mounted.debugSlots.find((s) => s.slot === 'eyewear')!;
      expect(slotInfo).toBeDefined();
      const midY = 0.5 * (slotInfo.fittedBox.min.y + slotInfo.fittedBox.max.y);
      const depthM = slotInfo.fittedBox.max.z - slotInfo.fittedBox.min.z;
      const widthM = slotInfo.fittedBox.max.x - slotInfo.fittedBox.min.x;
      // Lenses centered dead-on eyeMid.y (within 2 mm)
      expect(Math.abs(midY - eyeMid.y)).toBeLessThan(0.002);
      // Front bridge sits just forward of eyeMid.z and temple hooks reach back behind the ears (~11-16 cm depth)
      expect(slotInfo.fittedBox.max.z).toBeGreaterThan(eyeMid.z + 0.015);
      expect(depthM).toBeGreaterThan(0.11);
      expect(depthM).toBeLessThan(0.17);
      // Width tracks bony temples cleanly (~13-18 cm) and preserves circular X:Y ratio (~0.37)
      expect(widthM).toBeGreaterThan(0.13);
      expect(widthM).toBeLessThan(0.19);
      const heightM = slotInfo.fittedBox.max.y - slotInfo.fittedBox.min.y;
      expect(heightM / widthM).toBeCloseTo(0.37, 2);

      // Verify live 4-metric Wig Fit Checker flags conehead + visor overhang and suggests a better fit
      const wigGeom = new BoxGeometry(1, 1, 1);
      const mBadWig = mountWardrobeOnHuman(human, {
        hair: {
          slot: 'hair',
          id: 'test-conehead-wig',
          meta: {
            id: 'test-conehead-wig',
            slot: 'hair',
            mirror: false,
            fit: { scaleMult: [1.1, 1.45, 1.55], offsetM: [0, 0.035, 0.03] },
          },
          parts: [{ geometry: wigGeom, material: new MeshStandardMaterial() }],
        },
      });
      const wigDbg = mBadWig.debugSlots.find((s) => s.slot === 'hair')?.wigFit;
      expect(wigDbg).toBeDefined();
      expect(wigDbg!.ok).toBe(false);
      expect(wigDbg!.flags).toContain('conehead');
      expect(wigDbg!.flags).toContain('visor-overhang');
      expect(wigDbg!.suggestedFit).toBeDefined();
      unmountWardrobe(mBadWig);
      wigGeom.dispose();

      unmountWardrobe(mounted);
      g.dispose();
      human.dispose();
    }
  }, 20_000);

  it('MotionClothLab classifies Parahuman garment roles and formats cloth-drape CLI flags', () => {
    expect(classifyMeshRole('body.skin')).toBe('body');
    expect(classifyMeshRole('garment.tunic')).toBe('top');
    expect(classifyMeshRole('garment.coat')).toBe('top');
    expect(classifyMeshRole('garment.long-skirt')).toBe('bottom');
    expect(classifyMeshRole('garment.cloak')).toBe('cloak');
    expect(classifyMeshRole('garment.tabard')).toBe('tabard');
    expect(classifyMeshRole('garment.belt')).toBe('rigid');
    expect(classifyMeshRole('garment.boots')).toBe('rigid');
    expect(classifyMeshRole('hair.main')).toBe('rigid');

    expect(isDefaultClothMesh('garment.coat')).toBe(true);
    expect(isDefaultClothMesh('garment.cloak')).toBe(true);
    expect(isDefaultClothMesh('garment.belt')).toBe(false);
    expect(isDefaultClothMesh('body.skin')).toBe(false);

    const cfg = defaultClothLabConfig();
    expect(CLOTH_LAB_PRESETS[cfg.fabric].material.strainDamping).toBeGreaterThan(0);
    const cli = buildNedoDrapeCliCommand(cfg, 'characters/hero_01');
    expect(cli).toContain('cloth-drape');
    expect(cli).toContain('--fit fitted');
    expect(cli).toContain('--fabric tailored');
    expect(cli).toContain('--strain-damping 0.0028');
    expect(cli).toContain('--bodice-spring 120');
  });
});

describe('Parabot Editor & zero-server embed bundle', () => {
  it('exports mountParabotEditor + defineParabotEditorElement and ships a zero-server parabot-editor embed bundle', () => {
    expect(typeof mountParabotEditor).toBe('function');
    expect(typeof defineParabotEditorElement).toBe('function');

    const bundlePath = path.resolve(process.cwd(), 'dist/embed/parabot-editor.bundle.mjs');
    const manifestPath = path.resolve(process.cwd(), 'dist/embed/embed-manifest.json');
    if (fs.existsSync(bundlePath) && fs.existsSync(manifestPath)) {
      const code = fs.readFileSync(bundlePath, 'utf8');
      expect(code).not.toMatch(/\.\.\/(api|media)\//);
      expect(code).not.toContain('importmap');
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
        bundles?: Record<string, { js: string; css: string }>;
      };
      expect(manifest.bundles?.['parabot-editor']?.js).toBe('parabot-editor.bundle.mjs');
      expect(manifest.bundles?.['parabot-editor']?.css).toBe('parabot-editor.css');
    }
  });

  it('detaches heads and limbs on biped-bot and hexapod-bug and settles lowest world-space vertex flush on y=0 (regressions R11942-2, R11942-5)', async () => {
    const catalog = loadBundledStarterKits();
    const cases: Array<{ family: 'biped-bot' | 'hexapod-bug'; slots: string[] }> = [
      { family: 'biped-bot', slots: ['head', 'arm_upper_r', 'leg_upper_l', 'armor_chest_front'] },
      { family: 'hexapod-bug', slots: ['head', 'leg_01_upper_r', 'carapace_dorsal'] },
    ];

    const measureWorldMinY = (mesh: { geometry: BufferGeometry; matrixWorld: { elements: number[] } }): number => {
      const pos = mesh.geometry.getAttribute('position');
      const v = new Vector3();
      let minY = Infinity;
      const e = mesh.matrixWorld.elements;
      for (let i = 0; i < pos.count; i++) {
        v.set(pos.getX(i), pos.getY(i), pos.getZ(i));
        const wy = e[1] * v.x + e[5] * v.y + e[9] * v.z + e[13];
        if (wy < minY) minY = wy;
      }
      return minY;
    };

    for (const tc of cases) {
      for (const slot of tc.slots) {
        const recipe = createDefaultRecipe(tc.family, catalog, { id: `debris-sim-${tc.family}-${slot}` });
        const model = await assembleParabot(recipe, catalog);
        try {
          const res = model.detachPart(slot);
          expect(res.debris.length).toBeGreaterThan(0);

          const center = new Vector3(0, tc.family === 'hexapod-bug' ? 0.35 : 0.9, 0);
          const body = createParabotDebrisBody(res.debris[0], center, () => 0.7);
          expect(body.piece.mesh.matrixAutoUpdate).toBe(true);

          const startPos = new Vector3();
          const startQuat = new Quaternion();
          const startScl = new Vector3();
          body.piece.mesh.updateMatrixWorld(true);
          body.piece.mesh.matrixWorld.decompose(startPos, startQuat, startScl);

          for (let frame = 0; frame < 360; frame++) {
            stepParabotDebrisBody(body, 1 / 60);
          }
          body.piece.mesh.updateMatrixWorld(true);

          const endPos = new Vector3();
          const endQuat = new Quaternion();
          const endScl = new Vector3();
          body.piece.mesh.matrixWorld.decompose(endPos, endQuat, endScl);

          expect(endPos.distanceTo(startPos)).toBeGreaterThan(0.2);
          expect(endQuat.angleTo(startQuat)).toBeGreaterThan(0.1);
          expect(body.settled).toBe(true);

          // Exact lowest rendered world-space vertex must sit flush on the visible y = 0 floor
          const settledMinY = measureWorldMinY(body.piece.mesh);
          expect(Math.abs(settledMinY)).toBeLessThan(0.002);

          for (const d of res.debris) d.mesh.geometry.dispose();
        } finally {
          model.dispose();
        }
      }
    }
  });
});
