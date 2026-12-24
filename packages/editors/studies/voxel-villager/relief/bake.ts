import { BufferGeometry, Float32BufferAttribute, Mesh, Vector3 } from 'three';
import { initMpfbPacksFromUrl, initExternalBodyPackFromUrl, type HumanModel } from '@asset-studio/parahuman';
import { reducePart, reductionReady } from '../../../../parahuman/src/kernel/reduction';
import { buildSubject } from '../bake';
import { posedGeometry, partOf, Part, sampleSurfaces } from '../voxelize';
import { binding, walkCycle } from '../motion';
import { finish } from '../finish';
import { hemHeight } from '../tailored';
import fit from '../gnm.json';

export interface MeshData {
  vertices: number[][];
  indices: number[];
}

// Keep the posed surface in the same coordinate system as the paint bake.
// Clip the tunic at the cut and omit the same region under the opaque skirt.
function garment(mesh: Mesh, human: HumanModel) {
  const g = posedGeometry(mesh, true);
  const bind = binding(mesh, human.skeleton.skeleton);
  const pos = g.attributes.position;
  const tunic = mesh.name === 'garment.tunic';
  const body = mesh.name === 'body.skin';
  const positions: number[] = [],
    influences: number[][] = [],
    indices: number[] = [];
  const welded = new Map<string, number>();
  const vertex = (i: number) => (g.index ? g.index.getX(i) : i);
  const corners = [0, 1, 2].map(() => ({ p: new Vector3(), b: new Vector3(), d: 0 }));
  function emit(p: Vector3, b: Vector3, i: number) {
    const key = [p.x, p.y, p.z].map((q) => Math.round(q * 1e6)).join('/');
    let id = welded.get(key);
    if (id === undefined) {
      id = positions.length / 3;
      welded.set(key, id);
      positions.push(...p.toArray());
      influences.push(bind(p.y, i, b, p.x, p.z));
    }
    return id;
  }
  for (let i = 0; i < (g.index?.count ?? pos.count); i += 3) {
    for (let j = 0; j < 3; j++) {
      const { p, b } = corners[j];
      p.fromBufferAttribute(pos, vertex(i + j));
      b.set(0, 0, 0).setComponent(j, 1);
      corners[j].d = tunic ? p.y - hemHeight(p.x, p.z) : 1;
    }
    if (body && corners.every(({ p }) => p.y < 0.775 && p.y > 0.38 && Math.abs(p.x) < 0.23)) continue;
    const face: number[] = [];
    for (let j = 0; j < 3; j++) {
      const a = corners[j],
        c = corners[(j + 1) % 3];
      const inside = a.d >= 0;
      const nextInside = c.d >= 0;
      if (inside) face.push(emit(a.p, a.b, i));
      if (inside !== nextInside) {
        const t = a.d / (a.d - c.d);
        face.push(emit(a.p.clone().lerp(c.p, t), a.b.clone().lerp(c.b, t), i));
      }
    }
    for (let j = 2; j < face.length; j++) indices.push(face[0], face[j - 1], face[j]);
  }
  g.dispose();
  const source = new BufferGeometry();
  source.setAttribute('position', new Float32BufferAttribute(positions, 3));
  source.setAttribute(
    'original',
    new Float32BufferAttribute(
      influences.map((_, i) => i),
      1,
    ),
  );
  source.setIndex(indices);
  source.computeVertexNormals();
  return { source, influences, part: partOf(mesh.name) };
}

function carriers(human: HumanModel) {
  const lods: MeshData[] = [0, 1, 2].map(() => ({ vertices: [], indices: [] }));
  human.root.traverseVisible((mesh) => {
    if (!(mesh instanceof Mesh) || /^(iris|pupil)\./.test(mesh.name)) return;
    const { source, part, influences } = garment(mesh, human);
    const targets =
      part === Part.Skin
        ? [15000, 4900, 1900]
        : part === Part.Hair
          ? [5200, 2100, 840]
          : part === Part.Leather
            ? [1800, 700, 280]
            : part === Part.Cloth
              ? [3900, 1750, 690]
              : [170, 80, 36];
    const counts: number[] = [];
    lods.forEach(({ vertices, indices }, j) => {
      const reduced = reducePart(source, targets[j]);
      const { position: p, normal: n, original } = reduced.attributes;
      const offset = vertices.length;
      for (let i = 0; i < p.count; i++) {
        const w = influences[original.getX(i)];
        vertices.push(
          [p.getX(i), p.getY(i), p.getZ(i), n.getX(i), n.getY(i), n.getZ(i), part, ...w].map((x) => +x.toFixed(6)),
        );
      }
      for (const index of reduced.index!.array) indices.push(index + offset);
      counts.push(reduced.index!.count / 3);
      if (reduced !== source) reduced.dispose();
    });
    console.log(mesh.name, source.index!.count / 3, 'to', counts.join(', '));
    source.dispose();
  });
  return lods;
}

export async function bake() {
  await initMpfbPacksFromUrl('/packs');
  const gnm = await initExternalBodyPackFromUrl('/packs/bases/gnm.aspack');
  if (!gnm) console.warn('GNM Body v4 unavailable. The relief study is fitted to GNM and may look different.');
  await reductionReady;
  const human = await buildSubject({ ...fit, 'outfit.belt': 'none' }, true);
  const eyes = [human.getLandmarkWorld('eye.L'), human.getLandmarkWorld('eye.R')];
  const lods = carriers(human);
  const samples = [
    sampleSurfaces(human.root, true, human.skeleton.skeleton, true),
    sampleSurfaces(human.root, false, human.skeleton.skeleton, true),
    sampleSurfaces(human.root, true, human.skeleton.skeleton, true, 2),
  ];
  // Record the original posed triangle interpolation before the voxel
  // experiment's neighbor smoothing. These normals have no cube contribution.
  const normals = samples[0].flatMap((c) => c.normal.toArray().map((v) => +v.toFixed(4)));
  const variants = samples.map((cells) => finish(cells, eyes).map((row) => row.map((v) => +v.toFixed(4))));
  const walk = await walkCycle(human);
  human.dispose();
  return { name: 'Waist-length', variants, walk, landmarks: eyes.map((p) => p.toArray()), lods, normals };
}
export type Subject = Awaited<ReturnType<typeof bake>>;
