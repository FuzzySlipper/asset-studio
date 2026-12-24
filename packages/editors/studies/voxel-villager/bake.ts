import { sampleSurfaces } from './voxelize';
import { finish } from './finish';
import { walkCycle } from './motion';
import { initExternalBodyPackFromUrl, initMpfbPacksFromUrl } from '@asset-studio/parahuman';
import { buildParahumanFromRecipe, type ParahumanRecipeInput } from '../../src/parahuman-recipe-loader';
import recipe from './villager.json';
import fit from './gnm.json';

export async function buildSubject(patch: Record<string, string | number>, unbelted = false) {
  // Leaving the accessory mounted or the pattern cinched changes the waist.
  const wardrobe = { ...recipe.wardrobe };
  if (unbelted) wardrobe.belt = '';
  const { human, warnings, appliedWardrobe, appliedTextures } = await buildParahumanFromRecipe(
    { ...recipe, wardrobe, params: { ...recipe.params, ...patch } } as ParahumanRecipeInput,
    {
      wardrobeUrl: '/wardrobe',
      garmentsUrl: '/garments',
      facesUrl: '/faces',
      pose: 'portrait',
    },
  );
  console.log(human.basis, appliedWardrobe.join(), appliedTextures.join(), warnings.join());
  human.setPose({
    portrait: {
      armsL: -24,
      armsR: -21,
      armPitchL: -2,
      armPitchR: -10,
      elbowFlexL: 7,
      elbowFlexR: -4,
      handCurl: 0.31,
      fingerSpread: 0.4,
      legs: -1,
      toeOut: 9,
    },
  });
  human.setBoneRotation('head', [0, -8, -4]);
  human.setExpressions({ mouth_smile: 0.93, brow_up: 0.28 });
  human.setEyeLook(0, 1);
  human.root.updateMatrixWorld(true);
  return human;
}

async function character(name: string, patch: Record<string, string | number>, unbelted = false) {
  const human = await buildSubject(patch, unbelted);
  const eyes = [human.getLandmarkWorld('eye.L'), human.getLandmarkWorld('eye.R')];
  const sample = (tailored: boolean) =>
    [true, false].map((adaptive) => {
      const cells = sampleSurfaces(human.root, adaptive, human.skeleton.skeleton, tailored);
      console.log(name, 'cells', cells.length);
      return finish(cells, eyes).map((row) => row.map((n) => +n.toFixed(4)));
    });
  const cuts = [{ name, variants: sample(false) }];
  if (unbelted) cuts.push({ name: 'Waist-length', variants: sample(true) });
  const landmarks = eyes.map((eye) => eye.toArray());
  const walk = await walkCycle(human);
  console.log(name, 'frames', walk.frames.length, walk.duration);
  human.dispose();
  return cuts.map((cut) => ({ ...cut, walk, landmarks }));
}

export async function bake() {
  await initMpfbPacksFromUrl('/packs');
  const gnm = await initExternalBodyPackFromUrl('/packs/bases/gnm.aspack');
  const models = [];
  if (gnm) {
    models.push(...(await character('No belt', { ...fit, 'outfit.belt': 'none' }, true)));
    models.push(...(await character('Belted', fit)));
    models.push(...(await character('GNM same sliders', { 'frame.basis': 'gnm' })));
  } else console.warn('GNM Body v4 unavailable. Building only the MPFB2 control.');
  models.push(...(await character('MPFB2', {})));
  return models;
}

export type StudyModel = Awaited<ReturnType<typeof character>>[number];
