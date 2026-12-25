import { Box3, Matrix4, Vector3, Mesh, type BufferGeometry } from 'three';
import type { HumanModel } from '../human';
import { EXPRESSION_NAMES, type FaceAnchors } from '../kernel/expressions';
import { Part, partOf, unit, sampleMesh, posedSurface, type SurfaceCell } from './surface';
import { Visibility } from './visibility';
import { packRelief } from './atlas';

export interface ReliefOptions {
  eyeColor?: string;
  browColor?: string;
  /** Called with a private, posed geometry. The caller may fit or capture it before sampling. */
  prepare?: (mesh: Mesh, geometry: BufferGeometry) => void;
}

export interface ReliefFace {
  /** From the bake pose in metres to eye-relative, head-aligned coordinates in fine cells. */
  toFace: number[];
  eyes: number[];
  eyeRadius: number;
  eyeX: number;
  nose: number;
  seam: number;
  halfWidth: number;
  lipHeight: number;
  lipDepth: number;
  browHeight: number;
  tilt: number;
  age: number;
  brow: number;
  iris: string;
  eyebrows: string;
  skin: string;
}

// Serializable, independent of the render mesh and all motion clips.
export interface ReliefBake {
  face: ReliefFace;
  /** Cell center (fine lattice units), size, material, then 8-bit sRGB, occlusion, XYZ normal. */
  rows: number[][];
}

export function reliefFace(human: HumanModel, options: ReliefOptions = {}): ReliefFace {
  const p = human.params;
  const a = human.meshes['body.skin'].geometry.userData.faceAnchors as FaceAnchors;
  const rig = human.skeleton.skeleton;
  const head = human.skeleton.bones.get('head')!;
  const center = human.getLandmarkWorld('eye.L').lerp(human.getLandmarkWorld('eye.R'), 0.5);
  const intoHead = new Matrix4()
    .multiplyMatrices(head.matrixWorld, rig.boneInverses[rig.bones.indexOf(head)])
    .invert();
  const basis = new Matrix4().extractRotation(intoHead);
  const toFace = basis
    .multiply(new Matrix4().makeTranslation(-center.x, -center.y, -center.z))
    .premultiply(new Matrix4().makeScale(1 / unit, 1 / unit, 1 / unit));
  const eyes = human.getLandmarkWorld('eye.L').applyMatrix4(toFace);
  return {
    toFace: toFace.toArray(),
    eyes: center.toArray(),
    eyeRadius: (a.rEyeL + a.rEyeR) / (2 * unit),
    nose: (a.eyeY - a.noseTipY) / unit,
    seam: (a.eyeY - a.mouthSlitY) / unit,
    halfWidth: (a.mouthHalfW * p['head.mouthWidth']) / unit,
    lipDepth: (a.mouthZ - a.eyeZ) / unit,
    lipHeight: Math.max(1.6, Math.min(5.5, (a.upperLipY - a.lowerLipY) / unit)),
    browHeight: (0.095 * a.headH) / unit,
    tilt: Math.tan((p['head.eyeTilt'] * Math.PI) / 180),
    age: Math.min(1, Math.max(0, (p['body.age'] - 0.47) * 2)),
    brow: p['head.brow'],
    iris: options.eyeColor || p['style.eyeColor'],
    eyebrows: options.browColor || p['style.hairColor'],
    skin: p['style.skinTone'],
    eyeX: Math.abs(eyes.x),
  };
}

// The lattice is shared by every part. Decide the pitch at the brick center
// so an eyelid and a lock of hair cannot disagree about the same volume.
export function reliefRegions(human: HumanModel, face: ReliefFace) {
  const matrix = new Matrix4().fromArray(face.toFace);
  const neck = human.getLandmarkWorld('neck');
  const waist = human.getLandmarkWorld('waist.L').lerp(human.getLandmarkWorld('waist.R'), 0.5);
  const hands = [human.getLandmarkWorld('wrist.L'), human.getLandmarkWorld('wrist.R')];
  const q = new Vector3(),
    p = new Vector3();
  const scale = human.params['frame.height'] / 1.7;
  const fineFrom = face.eyes[1] - 0.25;
  function sizeAt(v: Vector3) {
    p.copy(v)
      .multiplyScalar(0.25)
      .floor()
      .addScalar(0.5)
      .multiplyScalar(4 * unit);
    if (p.y > fineFrom) {
      q.copy(p).applyMatrix4(matrix);
      if (Math.abs(q.x) < face.eyeX + 15 && q.z > -12 && q.y < 16 && q.y > -face.seam - 15) return 1;
      if (p.y > neck.y) return 2;
    }
    if (
      Math.abs(p.y - waist.y) < 0.055 * scale ||
      (p.y > waist.y && Math.abs(p.x - waist.x) < 0.08 * scale && p.z > waist.z + 0.035)
    )
      return 2;
    if (hands.some((h) => p.distanceToSquared(h) < (0.23 * scale) ** 2)) return 2;
    return 4;
  }
  return { sizeAt, fineFrom };
}

/** Sample the present body pose with the face relaxed. The same field is
 * reused across expressions. The model's expression controls are restored. */
export function bakeRelief(human: HumanModel, options: ReliefOptions = {}): ReliefBake {
  const previous = human.getExpressions();
  const cells = new Map<number, SurfaceCell>();
  human.root.updateMatrixWorld(true);
  const face = reliefFace(human, options);
  const regions = reliefRegions(human, face);
  try {
    human.setExpressions(Object.fromEntries(EXPRESSION_NAMES.map((name) => [name, 0])));
    human.root.traverseVisible((object) => {
      if (!(object instanceof Mesh)) return;
      const mesh = object;
      if (/^(iris|pupil)\./.test(mesh.name)) return;
      const g = posedSurface(mesh);
      const part = partOf(mesh.name);
      try {
        options.prepare?.(mesh, g);
        sampleMesh(cells, mesh, g, {
          ...regions,
          sizes: [4, 2, 1],
          accept(prior, p, distance) {
            if (!prior) return true;
            if (prior.part === Part.Leather && part === Part.Cloth) return false;
            if (prior.part === Part.Skin && part === Part.Cloth) return true;
            return prior.distance >= distance;
          },
          emit: (c) => c,
        });
      } finally {
        g.dispose();
      }
    });
  } finally {
    human.setExpressions(previous);
  }
  const samples = [...cells.values()];
  const bounds = new Box3();
  for (const c of samples) bounds.expandByPoint(c.center);
  const width = 2 * Math.ceil(bounds.getSize(new Vector3()).length() / 2 + 4);
  const ao = new Visibility(samples, width, bounds.getCenter(new Vector3())).ambient(
    samples.map((c) => c.normal),
  );
  const byte = (n: number) => Math.min(255, Math.max(0, Math.round(n * 255)));
  const rows = samples.map(({ center, size, part, color, normal }, i) => {
    const { x, y, z } = normal;
    return [
      ...center.toArray(),
      size,
      part,
      ...color.toArray().map(byte),
      byte(ao[i]),
      byte((x + 1) / 2),
      byte((y + 1) / 2),
      byte((z + 1) / 2),
    ];
  });
  return { face, rows };
}

/** Repaint without rebuilding the lattice. Color accents stay relative to
 * the garment's own pigment, so highlights on silver hair don't turn copper. */
export function reliefPalette({ rows }: ReliefBake) {
  const colors = new Uint8ClampedArray(2048 * Math.ceil(rows.length / 256));
  rows.forEach((row, i) => {
    const [, , , , part, r, g, b, ao, nx, ny, nz] = row;
    let gain = 1;
    if (part === Part.Hair) gain = ny < 90 || ao < 150 ? 0.75 : ny > 152 ? 1.07 : 0.9;
    if (part === Part.Cloth || part === Part.Leather) gain = ny < 108 || ao < 150 ? 0.82 : ny > 158 ? 1.1 : 1;
    const warmth = gain > 1 ? 4 : 0;
    colors.set([r * gain + warmth, g * gain, b * gain + (gain < 1 ? 6 : 0), ao, nx, ny, nz, part], i * 8);
  });
  return new Uint8Array(colors.buffer);
}

export function reliefMaps(field: ReliefBake) {
  return packRelief(field.rows, reliefPalette(field));
}
