import { Matrix3, Quaternion, Vector3 } from 'three';
import { smoothDelta } from '../gnm-anatomy/geometry';
import { type Fields, type Skin } from './model';

interface Region {
  name: string;
  count: number;
  basis: Float32Array;
  index: Uint32Array;
  weight: Float32Array;
}

// UE 5.8 geo_and_bindpose. Each patch is a column-major matrix of
// correlated movements of the face joints, head surface, teeth and eyes.
export function readModel(data: Buffer) {
  let pos = 8;
  const word = () => {
    const v = data.readUInt32LE(pos);
    pos += 4;
    return v;
  };
  const string = () => {
    const n = word();
    pos += n;
    return data.toString('utf8', pos - n, pos);
  };
  const block = (length: number) => {
    const b = data.subarray(pos, pos + 4 * length);
    pos += 4 * length;
    return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
  };
  const matrix = () => block(word() * word());
  const count = word();
  const mean = new Float32Array(matrix());
  const regions: Region[] = [];
  for (let i = 0; i < count; i++) {
    const name = string();
    const basis = new Float32Array(matrix());
    const index = new Uint32Array(matrix());
    const weight = new Float32Array(matrix());
    const size = word();
    word();
    for (let j = 0; j < size; j++) string();
    regions.push({ name, count: size, basis, index, weight });
  }
  return { mean, regions };
}

export function mm(coords: Float32Array) {
  return coords.map((x, i) => x * 10 - (i % 3 === 1 ? 1470 : 0));
}

// Minimum-norm fit of a three-dimensional landmark displacement. One
// ridged 3 × 3 solve replaces a much larger solve over PCA coefficients.
// The patch's saved orientation puts the constraint in the preset frame.
function field(region: Region, rotation: Quaternion, anchor: number, target: Vector3, out: Float32Array) {
  const { count, index, weight, basis } = region;
  const k = index.indexOf(anchor);
  const inverse = rotation.clone().invert();
  target.applyQuaternion(inverse);
  const n = index.length * 3;
  const matrix = new Matrix3().multiplyScalar(0.00001);
  const sample = new Vector3();
  for (let i = 0; i < count; i++) {
    sample.fromArray(basis, i * n + k * 3).multiplyScalar(weight[k]);
    for (let a = 0; a < 3; a++)
      for (let b = 0; b < 3; b++) matrix.elements[a * 3 + b] += sample.getComponent(a) * sample.getComponent(b);
  }
  target.applyMatrix3(matrix.invert());
  const coef = Float64Array.from(
    { length: count },
    (_, i) => sample.fromArray(basis, i * n + k * 3).dot(target) * weight[k],
  );
  const v = new Vector3();
  for (let j = 0; j < index.length; j++) {
    if (index[j] * 3 >= out.length) continue;
    v.set(0, 0, 0);
    for (let i = 0; i < count; i++) v.addScaledVector(sample.fromArray(basis, i * n + j * 3), coef[i]);
    v.applyQuaternion(rotation).multiplyScalar(weight[j]);
    const id = index[j] * 3;
    out[id] += v.x;
    out[id + 1] += v.y;
    out[id + 2] += v.z;
  }
}

export function structure(
  model: ReturnType<typeof readModel>,
  skin: Skin,
  markers: Record<string, number>,
  rotations: Float32Array[],
  fixed: number[],
) {
  const shape = (region: string, x: number, y: number, z: number) => {
    const result = new Float32Array(skin.end);
    for (const suffix of region === 'chin' ? [''] : ['_L', '_R']) {
      const name = region + suffix;
      const index = model.regions.findIndex((r) => r.name === name);
      const target = new Vector3(suffix === '_R' ? -x : x, y, z);
      field(model.regions[index], new Quaternion().fromArray(rotations[index]), markers[name], target, result);
    }
    const surface = result.subarray(skin.offset);
    // Ease constraints through the one-ring around eyelids, lips, ears
    // and the neck. Keep the actual contact lines fixed.
    for (let pass = 0; pass < 3; pass++) {
      for (const i of fixed) surface.fill(0, 3 * i, 3 * i + 3);
      smoothDelta(surface, skin.tri, 1);
    }
    for (const i of fixed) surface.fill(0, 3 * i, 3 * i + 3);
    return result;
  };
  return {
    cheekWidth: shape('cheekbone', 1, 0, 0),
    cheekHeight: shape('cheekbone', 0, 1, 0),
    cheekDepth: shape('cheekbone', 0, 0, 1),
    jawWidth: shape('jaw', 1, 0, 0),
    chinDepth: shape('chin', 0, 0, 1),
    chinLength: shape('chin', 0, -1, 0),
  } satisfies Partial<Fields>;
}
