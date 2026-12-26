// Built on the authoring host. Read Motion Builder's actual axes and joint
// definitions so the portable viewer needs neither packs nor a live service.
import { createHuman, presetParams } from '../../src/index';
import { initMpfbPacksFromDir } from '../../src/node';
import { MPFB_57_FPS_BONE_SPECS } from '../../../motion/src/authoring/fps-rig';
import type { GameTemplate } from './game-rig';

export async function gameTemplate(packs: string): Promise<GameTemplate> {
  await initMpfbPacksFromDir(packs);
  const human = createHuman({
    params: presetParams('mpfb-wayfarer'),
    quality: 'low',
    surfaceMode: 'stick',
    textures: false,
    seed: 1,
  });
  try {
    const bones = human.skeleton.mpfbRig!.fitted.bones;
    return {
      standard: bones.map((b) => ({ name: b.name, parent: bones[b.parent]?.name ?? null, world: b.world })),
      fps: MPFB_57_FPS_BONE_SPECS,
    };
  } finally {
    human.dispose();
  }
}
