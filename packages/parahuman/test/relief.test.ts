import { beforeAll, expect, it } from 'vitest';
import { BufferAttribute, Matrix4, PlaneGeometry, UnsignedIntType, Vector3 } from 'three';
import { createHuman } from '../src';
import { exposedSurface, shellSample, type ShellCell } from '../src/relief/shell';
import { reducePart, reductionReady } from '../src/kernel/reduction';
import { initGnmPackFromDir, initMpfbPacksFromDir } from '../src/node';
import {
  bakeRelief,
  crunchSettings,
  envelopeNormals,
  faceOrigin,
  faceSize,
  paintExpression,
  packRelief,
  Part,
  reliefFace,
  reliefMaps,
  reliefPalette,
  unit,
  type ReliefFace,
} from '../src/relief';

beforeAll(async () => {
  await initMpfbPacksFromDir();
});

it('keeps the Balanced response per material independent of editor adjustments', () => {
  const adjusted = crunchSettings();
  adjusted.face.planes = 0;
  expect(crunchSettings()).toMatchObject({
    lift: 0.82,
    skinSteps: 5,
    outfitSteps: 5,
    protection: 75,
    tint: 78,
    face: { facets: 7, planes: 48, banding: 48 },
    skin: { facets: 14, planes: 58, banding: 60 },
    leather: { facets: 24, planes: 0, banding: 68 },
  });
});

it('expands coincident UV seam vertices together without changing the form normals', () => {
  const g = new PlaneGeometry().toNonIndexed();
  const p = g.attributes.position;
  const duplicate = [3, 4, 5].find((i) => p.getX(i) === p.getX(1) && p.getY(i) === p.getY(1))!;
  g.attributes.normal.setXYZ(duplicate, 0, 1, 0);
  const normals = envelopeNormals(g);
  expect(normals[1]).toEqual(normals[duplicate]);
  expect(normals[1].z).toBeCloseTo(Math.SQRT1_2);
  expect(g.attributes.normal.getZ(duplicate)).toBe(0);
  g.dispose();
});

it('preserves the selected source vertices and their morph offsets through a faceted cut', async () => {
  await reductionReady;
  const surface = new PlaneGeometry(1, 1, 24, 24);
  const count = surface.attributes.position.count;
  const ids = Uint32Array.from({ length: count }, (_, i) => i);
  surface.setAttribute('sourceVertex', new BufferAttribute(ids, 1));
  const blink = surface.attributes.position.clone();
  const pins = new Uint8Array(count);
  for (let i = 308; i <= 316; i++) {
    pins[i] = 1;
    blink.setZ(i, 0.01);
  }
  surface.morphAttributes.position = [blink];
  const cut = reducePart(surface, 120, pins);
  expect(cut.index!.count).toBeLessThan(surface.index!.count);
  const source = Array.from(cut.attributes.sourceVertex.array);
  for (let i = 308; i <= 316; i++) {
    const j = source.indexOf(i);
    expect(j).toBeGreaterThanOrEqual(0);
    expect(cut.morphAttributes.position![0].getZ(j)).toBeCloseTo(0.01);
  }
  cut.dispose();
  surface.dispose();
});

function countEye(pixels: Uint8Array, left: boolean) {
  let visible = 0;
  for (let i = 3; i < pixels.length; i += 4) {
    if (pixels[i] === 255 && (i >> 2) % faceSize > faceOrigin[0] === left) visible++;
  }
  return visible;
}

function verifyBlink(face: ReliefFace) {
  const pixels = paintExpression(face);
  const full = countEye(pixels, true);
  expect(full).toBeGreaterThan(7);
  paintExpression(face, { blink_L: 0.5 }, pixels);
  expect(countEye(pixels, true)).toBeLessThan(full);
  expect(countEye(pixels, true)).toBeGreaterThan(0);
  paintExpression(face, { blink_L: 1 }, pixels);
  expect(countEye(pixels, true)).toBe(0);
  expect(countEye(pixels, false)).toBeGreaterThan(7);
  paintExpression(face, { blink_L: 1, blink_R: 1, mouth_smile: 0.8 }, pixels);
  expect(countEye(pixels, true) + countEye(pixels, false)).toBe(0);

  // A glance moves the two catchlights together. Lids mask the whole
  // moving pattern, including its brightest point at full deflection.
  const centers = (yawDeg: number, pitchDeg = 0) => {
    paintExpression(face, {}, pixels, { yawDeg, pitchDeg });
    const positions: number[][] = [[], []];
    for (let i = 0; i < pixels.length; i += 4) {
      if (pixels[i + 3] !== 255 || pixels[i] < 245 || pixels[i + 1] < 240) continue;
      const x = (i / 4) % faceSize;
      positions[Number(x > faceOrigin[0])].push(x);
    }
    return positions.map((p) => p.reduce((a, b) => a + b, 0) / p.length);
  };
  const right = centers(-26),
    straight = centers(0),
    left = centers(26);
  for (let side = 0; side < 2; side++) {
    expect(right[side]).toBeLessThan(straight[side]);
    expect(left[side]).toBeGreaterThan(straight[side]);
  }
  expect(centers(80)).toEqual(left);
  for (const yawDeg of [-26, 26])
    for (const pitchDeg of [-16, 16]) {
      paintExpression(face, { blink_L: 1, blink_R: 1 }, pixels, { yawDeg, pitchDeg });
      expect(countEye(pixels, true) + countEye(pixels, false)).toBe(0);
    }
}

it('anchors ink to both eyes and the actual neutral lip seam across two GNM fits', (ctx) => {
  if (!initGnmPackFromDir()) return ctx.skip();
  const seams = [];
  for (const gender of [0, 1]) {
    const h = createHuman({
      quality: 'low',
      textures: false,
      params: {
        'frame.basis': 'gnm',
        'frame.height': gender ? 1.86 : 1.55,
        'body.gender': gender,
        'head.eyeSpacing': gender ? 0.93 : 1.1,
        'head.height': gender ? 1.07 : 0.97,
        'head.lipThickness': gender ? 0.78 : 1.25,
      },
    });
    try {
      h.setBoneRotation('head', [3, -18, 6]);
      h.root.updateMatrixWorld(true);
      const face = reliefFace(h);
      const matrix = new Matrix4().fromArray(face.toFace);
      const left = h.getLandmarkWorld('eye.L').applyMatrix4(matrix);
      expect(left.x).toBeCloseTo(face.eyeX, 4);
      expect(Math.abs(left.y)).toBeLessThan(0.15);
      const a = h.meshes['body.skin'].geometry.userData.faceAnchors;
      expect(face.seam * unit).toBeCloseTo(a.eyeY - a.mouthSlitY, 6);
      seams.push(face.seam);
      verifyBlink(face);
      // A parted mouth adds a dark interior at least one pixel below the closed seam.
      const idx = 4 * ((faceOrigin[1] + Math.round(face.seam) + 1) * faceSize + faceOrigin[0]);
      const neutral = paintExpression(face);
      const contour = paintExpression(face, {}, undefined, undefined, 'contour');
      const smiling = paintExpression(face, { mouth_smile: 1 }, undefined, undefined, 'contour');
      // The new cheek treatment follows an expression without repainting
      // the eyes or the mouth on a resting face.
      const band = (y: number) => (faceOrigin[1] + y) * faceSize * 4;
      expect(contour.slice(0, band(3))).toEqual(neutral.slice(0, band(3)));
      expect(contour.slice(band(13))).toEqual(neutral.slice(band(13)));
      expect(contour.slice(band(5), band(10))).not.toEqual(neutral.slice(band(5), band(10)));
      expect(contour.slice(band(5), band(10))).not.toEqual(smiling.slice(band(5), band(10)));
      const opened = paintExpression(face, { mouth_open: 0.9 });
      expect(opened[idx]).toBeLessThan(neutral[idx]);
      expect(opened[idx + 3]).toBeGreaterThan(neutral[idx + 3]);
    } finally {
      h.dispose();
    }
  }
  expect(seams[1] - seams[0]).toBeGreaterThan(3);
}, 60000);

it.each([false, true])('keeps a boot shaft exterior over a closer lining, outer first %s', (outerFirst) => {
  function leather(x: number, y: number, z: number, outward: boolean): ShellCell {
    return {
      center: new Vector3(x, y, z),
      size: 4,
      part: Part.Leather,
      color: new Vector3(outward ? 0.7 : 0.1, 0.2, 0.1),
      normal: new Vector3(0, 0, outward ? 1 : -1),
      distance: outward ? 1.1 : 0.4,
    };
  }
  const outside = leather(0, 0, 0, true),
    lining = leather(0, 0, 0, false);
  const cells = [outerFirst ? shellSample(lining, outside) : shellSample(outside, lining)];
  // The opposite wall occludes the lining. The outside sees open sky.
  for (let x = -24; x <= 24; x += 4) for (let y = -24; y <= 24; y += 4) cells.push(leather(x, y, -12, false));
  const count = cells.length;
  const ao = exposedSurface(cells);
  expect(ao).toHaveLength(count);
  expect(ao[0]).toBeGreaterThan(0.9);
  expect(cells[0].normal.z).toBe(1);
  expect(cells[0].color.x).toBe(0.7);
});

it('bakes a posed MPFB character at neutral without changing its live expression or dropping its legs', () => {
  const human = createHuman({
    quality: 'low',
    textures: false,
    params: { 'frame.basis': 'mpfb', 'outfit.top': 'tee', 'outfit.bottom': 'shorts' },
  });
  try {
    human.setPose('portrait');
    human.setExpressions({ mouth_smile: 0.91, blink_R: 1 });
    const expression = human.getExpressions();
    const field = bakeRelief(human);
    expect(human.getExpressions()).toEqual(expression);
    verifyBlink(field.face);
    expect(field.rows.every((row) => row.length === 12 && row.every(Number.isFinite))).toBe(true);
    expect(field.rows.some(([, y, , , part]) => part === 1 && y * unit > 0.4 && y * unit < 0.5)).toBe(true);
    const maps = reliefMaps(field);
    const row = [...field.rows[0]];
    row.splice(5, 3, 171, 74, 89);
    const repainted = { ...field, rows: [row, ...field.rows.slice(1)] };
    const palette = reliefPalette(repainted);
    const prior = maps.palette.image.data;
    expect(palette.slice(0, 3)).not.toEqual(prior.slice(0, 3));
    expect(palette.subarray(3).every((v, i) => v === prior[i + 3])).toBe(true);
    const { width, height, data: pages } = maps.pages.image;
    const samples = maps.samples.image.data;
    let failures = 0;
    for (const [index, [x, y, z, s]] of field.rows.entries()) {
      const a = x - s / 2,
        b = y - s / 2,
        c = z - s / 2;
      const page =
        pages[
          2 *
            ((a >> 2) +
              maps.offset.x +
              width * ((b >> 2) + maps.offset.y + height * ((c >> 2) + maps.offset.z)))
        ];
      if (samples[(page - 1) * 64 + (a & 3) + 4 * (b & 3) + 16 * (c & 3)] !== index + 1) failures++;
    }
    expect(failures).toBe(0);
    maps.pages.dispose();
    maps.samples.dispose();
    maps.palette.dispose();
  } finally {
    human.dispose();
  }
}, 60000);

it('preserves sample 65536 instead of treating it as empty', () => {
  const rows = Array.from({ length: 65536 }, (_, i) => [(i & 255) + 0.5, (i >> 8) + 0.5, 0.5, 1]);
  const maps = packRelief(rows, new Uint8Array(65536 * 8));
  expect(maps.samples.type).toBe(UnsignedIntType);
  expect(maps.samples.image.data).toContain(65536);
  maps.pages.dispose();
  maps.samples.dispose();
  maps.palette.dispose();
});
