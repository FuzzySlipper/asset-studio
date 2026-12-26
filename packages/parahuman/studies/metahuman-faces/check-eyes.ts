import { strict as assert } from 'node:assert';
import { Ray, Vector3 } from 'three';
import { vector } from '../gnm-anatomy/geometry';
import { marginHeight, type Eye } from './eyes';
import { blank, type Frame, type Mesh, type Recipe } from './model';

export const eyeCases: Record<string, Recipe> = {
  coupled: {
    ...blank,
    socketSpacing: 3,
    socketWidth: 1.5,
    socketDepth: 3,
    socketHeight: -1.5,
    eyeTilt: 6,
    eyeSize: 7,
    lidOpening: 0.8,
    browHeight: 1,
    browDepth: 2,
    underEye: 1,
    temple: 1,
    browPad: 1,
    cheekWidth: 2,
    bridge: 2,
    mouthHeight: 2,
    muzzle: 2,
  },
  recessed: {
    ...blank,
    socketSpacing: -4,
    socketWidth: -2.5,
    socketHeight: 4,
    socketDepth: 5,
    eyeSize: 10,
    eyeTilt: -9,
    lidOpening: -1.5,
  },
  prominent: {
    ...blank,
    socketSpacing: 4,
    socketWidth: 2.5,
    socketHeight: -4,
    socketDepth: -5,
    eyeSize: -10,
    eyeTilt: 9,
    lidOpening: 1.5,
  },
};

// Independent of the solver's directional index. Trace rays through the
// actual triangles of the edited eye at every named inner lid sample.
export function gaps(eye: Eye, mesh: Mesh, points: Float32Array) {
  const origin = vector(points, eye.joint);
  const vertices = Array.from({ length: mesh.count }, (_, i) => vector(points, i + mesh.offset));
  const triangles = Uint16Array.from(mesh.triangles, (i) => mesh.map[i]);
  const ray = new Ray(origin),
    hit = new Vector3();
  return [...eye.upper, ...eye.lower].map((id) => {
    const offset = vector(points, id).sub(origin);
    const length = offset.length();
    ray.direction.copy(offset).normalize();
    let distance = 0;
    for (let i = 0; i < triangles.length; i += 3) {
      if (
        ray.intersectTriangle(
          vertices[triangles[i]],
          vertices[triangles[i + 1]],
          vertices[triangles[i + 2]],
          false,
          hit,
        )
      )
        distance = Math.max(distance, hit.distanceTo(origin));
    }
    assert.ok(distance > 0, 'lid ray missed globe at ' + id);
    return length - distance;
  });
}

export function checkFit(meshes: Mesh[], frame: Frame) {
  const { base } = frame;
  const eyes = meshes[0].anatomy!.eyes;
  const baseline = eyes.map((eye) => gaps(eye, meshes[eye.mesh], base));
  return (label: string, points: Float32Array, r: Recipe) => {
    for (const [index, eye] of eyes.entries()) {
      const mesh = meshes[eye.mesh];
      const joint = eye.joint * 3;
      const id = frame.name + ' ' + label + ' eye ' + index;
      const translation = [Math.sign(base[joint]) * r.socketSpacing, r.socketHeight, -0.82 * r.socketDepth];
      for (let k = 0; k < 3; k++)
        assert.ok(Math.abs(points[joint + k] - base[joint + k] - translation[k]) < 0.0001, id + ' pivot');
      for (let i = 3 * mesh.offset; i < 3 * (mesh.offset + mesh.count); i++) {
        const pivot = joint + (i % 3);
        const expected = (base[i] - base[pivot]) * (1 + r.eyeSize * 0.01);
        if (Math.abs(points[i] - points[pivot] - expected) > 0.0001) assert.fail(id + ' nonuniform globe');
      }
      const aperture = (p: Float32Array) =>
        marginHeight(p, eye.upper, p[joint]) - marginHeight(p, eye.lower, p[joint]);
      if (label === 'socketDepth1') assert.ok(aperture(points) < aperture(base) - 0.15, id + ' did not narrow');
      if (label === 'lidOpening1') assert.ok(aperture(points) > aperture(base) + 0.8, id + ' did not open');
      if (
        label in eyeCases ||
        label === 'Open' ||
        label === 'Deep set' ||
        label === 'socketDepth1' ||
        label === 'underEye-full'
      ) {
        const current = gaps(eye, mesh, points);
        const worst = Math.max(...current.map((v, i) => Math.abs(v - baseline[index][i])));
        assert.ok(worst < 0.05, id + ' lid clearance drifted ' + worst + ' mm');
      }
    }
  };
}
