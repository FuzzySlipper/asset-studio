import { Quaternion, Vector3, type Interpolant, type SkinnedMesh } from 'three';
import { beforeAll, expect, it } from 'vitest';
import { createHuman, getSkinnedVertex8 } from '../src/index';
import { initGnmPackFromDir, initMpfbPacksFromDir } from '../src/node';

beforeAll(async () => { await initMpfbPacksFromDir(); });

for (const basis of ['mpfb', 'gnm'] as const) {
  it(`wraps the ${basis} thumb across the folded fingers on both hands and bakes the same curl`, ctx => {
    if (basis === 'gnm' && !initGnmPackFromDir()) return ctx.skip();
    const human = createHuman({
      params: {
        'frame.basis': basis, 'outfit.top': 'none', 'outfit.bottom': 'none',
        'outfit.cloak': 'none', 'outfit.belt': 'none', 'outfit.shoes': 'barefoot',
      },
      quality: 'high', surfaceMode: 'styled', textures: false,
    });
    try {
      const skin = human.meshes['body.skin'] as SkinnedMesh;
      const { position, skinIndex } = skin.geometry.attributes;
      for (const side of ['L', 'R'] as const) {
        human.resetPose();
        const joint = (id: string) => skin.skeleton.getBoneByName(id + '_' + side.toLowerCase())!;
        const at = (id: string) => joint(id).getWorldPosition(new Vector3());
        const wrist = at('hand');
        const along = at('middle_01').sub(wrist);
        const length = along.length();
        along.normalize();
        const across = at('pinky_01').sub(at('index_01')).projectOnPlane(along).normalize();
        const normal = along.clone().cross(across).multiplyScalar(side === 'R' ? 1 : -1);

        // Follow the actual skin at the end of each digit. Extrapolating
        // from the last joint misses both thumb roll and long fingertips.
        const pads = ['thumb', 'index', 'middle', 'ring', 'pinky'].map(finger => {
          const id = finger + '_03';
          const bone = skin.skeleton.bones.indexOf(joint(id));
          const direction = at(id).sub(at(finger + '_02')).normalize();
          const vertices = [];
          let end = -Infinity;
          for (let i = 0; i < position.count; i++) {
            if (skinIndex.getX(i) !== bone) continue;
            const d = new Vector3().fromBufferAttribute(position, i).dot(direction);
            vertices.push({ i, d });
            end = Math.max(end, d);
          }
          return vertices.filter(v => v.d > end - length * .03);
        });

        const clip = human.getHandCurlClip(side);
        expect(clip.tracks).toHaveLength(15);
        for (const t of [0, .525, .775, .875, .975, 1]) {
          human.setHandCurl(side, t);
          for (const track of clip.tracks) {
            const live = skin.skeleton.getBoneByName(track.name.split('.')[0])!;
            const interpolant = (track as typeof track & { createInterpolant(): Interpolant }).createInterpolant();
            const values = interpolant.evaluate(t);
            const baked = new Quaternion().fromArray(values).normalize();
            expect(baked.angleTo(live.quaternion), track.name).toBeLessThan(.012);
          }
        }
        const [thumb, ...tips] = pads.map(vertices => {
          expect(vertices.length).toBeGreaterThan(0);
          const point = new Vector3();
          for (const v of vertices) point.add(getSkinnedVertex8(skin, v.i));
          return point.divideScalar(vertices.length).sub(wrist).divideScalar(length);
        });
        expect(thumb.dot(across)).toBeGreaterThan(-.22);
        expect(thumb.dot(across)).toBeLessThan(.08);
        expect(thumb.dot(along)).toBeGreaterThan(.77);
        expect(thumb.dot(normal)).toBeLessThan(.86);
        for (const tip of tips) {
          expect(tip.dot(normal)).toBeGreaterThan(.14);
          expect(tip.dot(normal)).toBeLessThan(.35);
        }
      }
    } finally {
      human.dispose();
    }
  }, 30_000);
}
