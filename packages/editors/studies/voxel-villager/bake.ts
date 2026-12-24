import { sampleSurfaces } from './voxelize';
import { finish } from './finish';
import { initMpfbPacksFromUrl } from '@asset-studio/parahuman';
import { buildParahumanFromRecipe, type ParahumanRecipeInput } from '../../src/parahuman-recipe-loader';
import recipe from './villager.json';

export async function bake() {
  await initMpfbPacksFromUrl('/packs');
  const { human, warnings, appliedWardrobe, appliedTextures } = await buildParahumanFromRecipe(
    recipe as ParahumanRecipeInput,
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
  return [true, false].map((adaptive) => {
    const cells = sampleSurfaces(human.root, adaptive);
    console.log('cells', cells.length);
    return finish(cells).map((row) => row.map((n) => +n.toFixed(4)));
  });
}
