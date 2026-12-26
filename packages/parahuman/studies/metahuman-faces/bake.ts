import { openClothDevice } from '../../src/cloth/solver';
import { ambientOcclusion, skinTopology, smoothField } from '../../src/skin/fields';
import { BufferGeometry, BufferAttribute } from 'three';
import { skin, type Mesh } from './model';
import { mm, readModel, structure } from './structure';
import { registration, tissue, jawTissue } from './tissue';

interface Inputs {
  meshes: Mesh[];
  markers: Record<string, number>;
  fixed: number[];
  model: Buffer;
  read: (name: string) => { positions: Float32Array; rotations: Float32Array[] };
}

// Use the same per-preset cavity lighting in the two panes so the
// comparison only changes the shape. Nothing here goes into a GLB.
export function lighting(mesh: Mesh, base: Float32Array) {
  const { offset, end, regions, tri } = skin(mesh);
  const pos = base.subarray(offset, end);
  const topology = skinTopology({
    skinVerts: mesh.count,
    base: pos,
    regions,
    skinTri: tri,
    uvMap: mesh.map,
    uv: mesh.uv,
    tri: mesh.triangles,
  });
  const geo = new BufferGeometry();
  geo.setAttribute('position', new BufferAttribute(pos, 3));
  geo.setIndex(new BufferAttribute(tri, 1));
  geo.computeVertexNormals();
  const normals = Float32Array.from(geo.getAttribute('normal').array);
  const light = ambientOcclusion(topology, pos, normals, 64, 448, 1.3);
  geo.dispose();
  return Uint8Array.from(smoothField(topology, light, 1, 2), (v) => Math.round(255 * v));
}

export async function bake(
  gpu: GPU,
  inputs: Inputs,
  names: string[],
  store: (result: { name: string; base: Float32Array; fields: Record<string, Float32Array> }) => void,
  preparedFields = 0,
) {
  const model = readModel(inputs.model);
  const surface = skin(inputs.meshes[0]);
  const vertices = registration(mm(model.mean), surface, inputs.fixed);
  const shift = 78;
  const upper = registration(mm(model.mean), surface, inputs.fixed, shift);
  const hardware = await openClothDevice(gpu);
  // Without hardware NeDO there are no settled fields to export.
  if (!hardware) throw Error('Face preparation needs a hardware WebGPU adapter for NeDO.');
  const { device, name: adapter } = hardware;
  console.log('NeDO ·', adapter);
  try {
    for (const name of names) {
      const { positions, rotations } = inputs.read(name);
      const base = mm(positions);
      const lower =
        preparedFields >= 12
          ? {}
          : {
              ...structure(model, surface, inputs.markers, rotations, inputs.fixed),
              ...(await tissue(device, surface, vertices, base, inputs.fixed)),
            };
      const orbit = preparedFields >= 18 ? {} : await tissue(device, surface, upper, base, inputs.fixed, shift);
      const jaw = await jawTissue(device, surface, mm(model.mean), base, inputs.fixed);
      store({ name, base, fields: { ...lower, ...orbit, ...jaw } });
    }
  } finally {
    device.destroy();
  }
}
