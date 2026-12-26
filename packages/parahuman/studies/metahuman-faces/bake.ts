import { openClothDevice } from '../../src/cloth/solver';
import { ambientOcclusion, skinTopology, smoothField } from '../../src/skin/fields';
import { BufferGeometry, BufferAttribute } from 'three';
import { skin, type Mesh, type Frame } from './model';
import { mm, readModel, structure } from './structure';
import { registration, tissue } from './tissue';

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

export async function bake(gpu: GPU, inputs: Inputs, names: string[], store: (result: Omit<Frame, 'light'>) => void) {
  const model = readModel(inputs.model);
  const surface = skin(inputs.meshes[0]);
  const vertices = registration(mm(model.mean), surface, inputs.fixed);
  const hardware = await openClothDevice(gpu);
  // Without hardware NeDO there are no settled fields to export.
  if (!hardware) throw Error('Face preparation needs a hardware WebGPU adapter for NeDO.');
  const { device, name: adapter } = hardware;
  console.log('NeDO ·', adapter);
  try {
    for (const name of names) {
      const { positions, rotations } = inputs.read(name);
      const base = mm(positions);
      const bones = structure(model, surface, inputs.markers, rotations, inputs.fixed);
      const fat = await tissue(device, surface, vertices, base, inputs.fixed);
      store({ name, base, fields: { ...bones, ...fat } });
    }
  } finally {
    device.destroy();
  }
}
