import { BoxGeometry, BufferAttribute, PlaneGeometry } from 'three';
import { describe, expect, it } from 'vitest';
import { compact, findFork, pieces, restTriangles, SurfaceGrid, splitTriangles, subdivide, subdividePoints } from '../src/cloth/geometry';
import { solveCloth, type ClothProblem } from '../src/cloth/solver';
import {
  clearBootCuffs,
  contactSurface,
  coverBody,
  coveredBy,
  drawUnder,
  easeShoulderGap,
  followCap,
  hemHeights,
  outerFaces,
  relaxCoatFolds,
  seatCoatShoulders,
  wrapStrap,
  partLegs,
} from '../src/cloth/tailoring';
import { refineGarment } from '../src/nedo';

const pts = (...rows: number[][]) => Float32Array.from(rows.flat());
const tri = (...rows: number[][]) => Uint32Array.from(rows.flat());
const row = (points: Float32Array, i: number) => Array.from(points.subarray(i * 3, i * 3 + 3));
const same = (a: Float32Array, b: Float32Array, ...rows: number[]) => {
  for (const i of rows) expect(row(a, i), `point ${i}`).toEqual(row(b, i));
};
const gap = (a: number[], b: number[]) => Math.hypot(...a.map((v, i) => v - b[i]));

describe('tailoring', () => {
  it('eases a loose shoulder but leaves the neck, the sleeve and close contact alone', () => {
    const shirt = pts([0.17, 1.4, 0], [0, 1.4, 0], [0.32, 1.4, 0], [-0.17, 1.4, 0]);
    const normals = pts([0, 1, 0], [0, 1, 0], [0, 1, 0], [0, -1, 0]);
    const before = pts([0.17, 1.425, 0], [0, 1.425, 0], [0.32, 1.425, 0], [-0.17, 1.375, 0], [0.17, 1.407, 0], [0.17, 1.395, 0]);
    for (const [sleeveless, expected] of [[true, 1.409], [false, 1.412]] as const) {
      const panel = Float32Array.from(before);
      easeShoulderGap(panel, shirt, normals, 1.7, 0.007, sleeveless);
      expect(panel[1]).toBeCloseTo(expected, 5);
      same(panel, before, 1, 2, 3, 4, 5);
    }
  });

  it('ignores points that belong to no triangle when testing contact', () => {
    const points = pts([0, 0, 0], [0, 1, 0], [0, 0, 1], [0.01, 0.4, 0.5]);
    const surface = contactSurface(points, tri([0, 1, 2]));
    expect(Array.from(surface.points)).toEqual(Array.from(points.subarray(0, 9)));
    for (let i = 0; i < 3; i++) expect(gap(row(surface.normals, i), [1, 0, 0])).toBeLessThan(1e-6);
  });

  it('clears both boot rims without moving the front opening', () => {
    const boots: number[][] = [];
    for (const x of [-0.2, 0.2]) for (const dx of [-0.04, 0.04]) for (const y of [0.3, 0.31, 0.32]) for (const z of [-0.08, 0.08]) boots.push([x + dx, y, z]);
    const panel = pts([-0.239, 0.31, 0], [0.239, 0.31, 0], [0, 0.31, 0], [0.22, 0.36, 0]);
    const before = Float32Array.from(panel);
    clearBootCuffs(panel, pts(...boots));
    expect(Math.abs(panel[0] + 0.246)).toBeLessThan(0.001);
    expect(Math.abs(panel[3] - 0.246)).toBeLessThan(0.001);
    same(panel, before, 2, 3);
  });

  it('relaxes a stretched coat fold, keeps UV copies together and leaves the hem alone', () => {
    const points = pts([0.1, 1.41, -0.08], [0.1, 1.4, 0.09], [0.13, 1.39, 0.08], [0.1, 1.4, 0.09], [0.13, 1.34, 0.09], [0.18, 0.38, 0.1]);
    const before = Float32Array.from(points);
    relaxCoatFolds(points, tri([0, 1, 2], [2, 3, 4], [2, 4, 5]), 1.7);
    expect(gap(row(points, 0), row(points, 1))).toBeLessThan(0.06);
    expect(row(points, 1)).toEqual(row(points, 3));
    same(points, before, 5);
  });

  it('lifts a sunken coat shoulder without lifting the neck or the cuff', () => {
    const shirt = pts([0.17, 1.4, 0], [-0.17, 1.4, 0], [0, 1.45, 0]);
    const coat = pts([0.17, 1.38, 0], [-0.17, 1.42, 0], [0, 1.43, 0], [0.3, 1.1, 0]);
    const before = Float32Array.from(coat);
    seatCoatShoulders(coat, shirt, 1.7);
    expect(coat[1]).toBeGreaterThan(1.405);
    same(coat, before, 1, 2, 3);
  });

  it('settles a waistcoat onto the shirt but never lowers a coat', () => {
    const shirt = pts([0.17, 1.4, 0], [-0.17, 1.4, 0], [0, 1.45, 0]);
    const vest = pts([0.17, 1.44, 0], [-0.17, 1.39, 0], [0, 1.48, 0]);
    const coat = Float32Array.from(vest);
    seatCoatShoulders(vest, shirt, 1.7, true);
    seatCoatShoulders(coat, shirt, 1.7);
    expect(vest[1]).toBeLessThan(1.42);
    expect(vest[1]).toBeGreaterThan(1.4);
    expect(vest[4]).toBeGreaterThan(1.405);
    expect(coat[1]).toBeCloseTo(1.44, 5);
    expect(row(vest, 2)).toEqual(row(coat, 2));
  });

  it('turns a hem lining with the cloth it is sewn to', () => {
    // The cloth swings from facing +z to facing +x. Its lining, 5 mm behind it, must end up behind it again.
    const flat = pts([0, 0, 0], [0.1, 0, 0], [0.1, 0.1, 0], [0, 0.1, 0]);
    const turned = pts([0, 0, 0], [0, 0, -0.1], [0, 0.1, -0.1], [0, 0.1, 0]);
    const lining = pts([0, 0, -0.005], [0.1, 0, -0.005]);
    followCap(lining, tri([0, 1, 2], [0, 2, 3]), flat, turned);
    expect(gap(row(lining, 0), [-0.005, 0, 0])).toBeLessThan(1e-5);
    expect(gap(row(lining, 1), [-0.005, 0, -0.1])).toBeLessThan(1e-5);
  });

  it('parts trouser legs in a wedge below the seam, and leaves the seam alone', () => {
    // Two legs, 1 cm squares. They share the middle column above the fork at y = 0 and are apart below it.
    const p: number[] = [], t: number[] = [], id = new Map<string, number>();
    const at = (leg: number, i: number, j: number) => {
      const key = i === 0 && j >= 0 ? `seam ${j}` : `${leg} ${i} ${j}`;
      if (!id.has(key)) { id.set(key, p.length / 3); p.push(leg * (i * 0.01 + (j < 0 && i === 0 ? 0.004 : 0)), j * 0.01, 0); }
      return id.get(key)!;
    };
    for (const leg of [1, -1]) for (let i = 0; i < 12; i++) for (let j = -20; j < 10; j++) {
      const [a, b, c, d] = [at(leg, i, j), at(leg, i + 1, j), at(leg, i, j + 1), at(leg, i + 1, j + 1)];
      t.push(a, b, c, b, d, c);
    }
    const rest = Float32Array.from(p), points = Float32Array.from(p);
    // Let the legs touch below the fork.
    for (const [key, v] of id) if (/^-?1 0 /.test(key)) points[v * 3] = 0;
    const before = Float32Array.from(points);
    partLegs(points, Uint32Array.from(t), rest, 1.75, new Uint8Array(rest.length / 3));
    for (let j = 0; j < 10; j++) expect([...points.subarray(id.get(`seam ${j}`)! * 3, id.get(`seam ${j}`)! * 3 + 3)]).toEqual([...before.subarray(id.get(`seam ${j}`)! * 3, id.get(`seam ${j}`)! * 3 + 3)]);
    const gap = [-1, -2, -3, -4].map((j) => points[id.get(`1 0 ${j}`)! * 3] - points[id.get(`-1 0 ${j}`)! * 3]);
    gap.forEach((g, k) => expect(g).toBeGreaterThan(k ? gap[k - 1] - 1e-4 : 0.004));
  });

  it('finds the fork where the legs are sewn together, not where they touch', () => {
    // Two flat legs of 2 cm squares, joined above y = 0. Their inner edges meet again 10 cm further down.
    const p: number[] = [], t: number[] = [], id = new Map<string, number>();
    const at = (leg: number, i: number, j: number) => {
      const key = i === 0 && j >= 0 ? `seam ${j}` : `${leg} ${i} ${j}`;
      if (!id.has(key)) { id.set(key, p.length / 3); p.push(leg * (i * 0.02 + (i === 0 && j < 0 && j !== -5 ? 0.012 : 0)), j * 0.02, 0); }
      return id.get(key)!;
    };
    for (const leg of [1, -1]) for (let i = 0; i < 5; i++) for (let j = -20; j < 5; j++) {
      const [a, b, c, d] = [at(leg, i, j), at(leg, i + 1, j), at(leg, i, j + 1), at(leg, i + 1, j + 1)];
      t.push(a, b, c, b, d, c);
    }
    const fork = findFork(Float32Array.from(p), Uint32Array.from(t))!;
    expect(fork.y).toBeCloseTo(0, 5);
    expect([fork.leg[id.get('1 0 -5')!], fork.leg[id.get('-1 0 -5')!], fork.leg[id.get('seam 2')!]]).toEqual([1, 2, 0]);
    // A tube has no legs to part.
    expect(findFork(Float32Array.from([0, 0, 0, 0.1, 0, 0, 0, 0.1, 0]), Uint32Array.from([0, 1, 2]))).toBeNull();
  });

  it('draws cloth in under a belt only, and wraps the belt around what it finds', () => {
    // An upright tube of rings 1 cm apart, 48 points each.
    const tube = (radius: (y: number, a: number) => number, from: number, rings: number) => {
      const p: number[] = [], t: number[] = [];
      for (let r = 0; r < rings; r++) for (let k = 0; k < 48; k++) {
        const a = (k * Math.PI) / 24, y = from + r * 0.01, q = radius(y, a);
        p.push(Math.sin(a) * q, y, Math.cos(a) * q);
        if (r) t.push((r - 1) * 48 + k, (r - 1) * 48 + ((k + 1) % 48), r * 48 + ((k + 1) % 48), (r - 1) * 48 + k, r * 48 + ((k + 1) % 48), r * 48 + k);
      }
      return { points: Float32Array.from(p), tris: Uint32Array.from(t) };
    };
    const round = (p: Float32Array, i: number) => Math.hypot(p[i * 3], p[i * 3 + 2]);
    const belt = tube(() => 0.15, 1, 5).points, shirt = tube((_, a) => 0.18 + 0.006 * Math.cos(6 * a), 0.8, 45), was = Float32Array.from(shirt.points);
    drawUnder(shirt.points, belt);
    for (let i = 0; i < was.length / 3; i++) {
      const y = was[i * 3 + 1];
      expect(shirt.points[i * 3 + 1]).toBe(y);
      if (y > 0.999 && y < 1.041) expect(round(shirt.points, i)).toBeLessThan(0.1495);
      else expect(round(shirt.points, i)).toBeGreaterThan(0.14);
      if (y < 0.92 || y > 1.12) expect(round(shirt.points, i)).toBeCloseTo(round(was, i), 5);
    }
    const wide = tube(() => 0.17, 0.8, 45), sleeve = { points: Float32Array.from(wide.points, (v, i) => (i % 3 === 0 ? v * 0.2 + 0.4 : v)), tris: wide.tris }, wrapped = wrapStrap(belt, [wide, sleeve]);
    for (let i = 0; i < wrapped.length / 3; i++) expect(Math.abs(round(wrapped, i) - 0.1715)).toBeLessThan(0.001);
  });

  it('keeps only the outer side of a plate and finds the cloth beneath it', () => {
    const plate = new BoxGeometry(0.1, 0.1, 0.004).translate(0, 0, 0.05);
    const points = Float32Array.from(plate.attributes.position.array), tris = Uint32Array.from(plate.index!.array);
    const faces = outerFaces(points, tris, pts([0, 0, 0]));
    const depths = Array.from(faces, (v) => points[v * 3 + 2]);
    // Front face and rims stay. The back, whose corners are all nearer the body, goes.
    let backs = 0;
    for (let t = 0; t < depths.length; t += 3) if (depths.slice(t, t + 3).every((z) => z < 0.05)) backs++;
    expect(faces.length).toBeGreaterThan(0);
    expect(backs).toBe(0);

    const cloth = new PlaneGeometry(0.1, 0.1).translate(0, 0, 0.04);
    const under = Float32Array.from(cloth.attributes.position.array), over = Float32Array.from(under, (v, i) => (i % 3 === 2 ? 0.065 : v));
    const sheet = Uint32Array.from(cloth.index!.array);
    expect(Array.from(coveredBy(under, sheet, points))).toEqual([1, 1, 1, 1]);
    expect(Array.from(coveredBy(over, sheet, points))).toEqual([0, 0, 0, 0]);
  });
});

describe('hems', () => {
  it('reads the height of a hem all the way round, and fills an open front from its two ends', () => {
    const ring = Array.from({ length: 96 }, (_, i) => (i / 96) * 2 * Math.PI).map((a) => [Math.sin(a) * 0.15, 1 + 0.05 * Math.cos(a), Math.cos(a) * 0.15]);
    const whole = hemHeights(ring, 0);
    expect(whole(0, 0.2)).toBeCloseTo(1.05, 2);
    expect(whole(0, -0.2)).toBeCloseTo(0.95, 2);
    expect(whole(0.2, 0)).toBeGreaterThan(0.995);
    const open = hemHeights(ring.filter(([x, , z]) => !(z > 0 && Math.abs(x) < 0.05)), 0);
    expect(open(0, 0.2)).toBeGreaterThan(1.03);
    expect(hemHeights([], 0.7)(0, 1)).toBe(0.7);
  });
});

describe('cloth meshes', () => {
  it('drops collapsed triangles from the solve and keeps every vertex addressable', () => {
    const points = pts([0, 0, 0], [0, 0, 0], [1, 0, 0], [2, 0, 0], [0, 0.01, 0]);
    const kept = restTriangles(points, tri([0, 0, 2], [0, 1, 4], [0, 2, 3], [1, 2, 4]));
    expect(Array.from(kept)).toEqual([1, 2, 4]);
    const small = compact(points, kept);
    expect(small.points.length).toBe(9);
    expect(small.remap.length).toBe(5);
    small.remap.forEach((to, from) => expect(gap(row(small.points, to), row(points, from))).toBeLessThanOrEqual(1));
    expect(row(small.points, small.remap[0])).toEqual([0, 0, 0]);
    expect(row(small.points, small.remap[4])).toEqual(row(points, 4));
  });

  it('separates pieces that share no triangle', () => {
    const [a, b, c, d, e, f] = pieces(6, tri([0, 1, 2], [3, 4, 5]));
    expect([b, c]).toEqual([a, a]);
    expect([e, f]).toEqual([d, d]);
    expect(d).not.toBe(a);
  });

  it('refines a skinned garment in the vertex order the solver returns', () => {
    const geo = new PlaneGeometry(1, 1);
    // The two ends of an edge lean on different bones. Averaging bone numbers would name a third.
    geo.setAttribute('skinIndex', new BufferAttribute(Uint16Array.from([4, 0, 0, 0, 9, 0, 0, 0, 4, 0, 0, 0, 4, 9, 0, 0]), 4));
    geo.setAttribute('skinWeight', new BufferAttribute(Float32Array.from([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 0.75, 0.25, 0, 0]), 4));
    const fine = refineGarment(geo, 2);
    const tris = Uint32Array.from(geo.index!.array);
    expect(Array.from(fine.index!.array)).toEqual(Array.from(splitTriangles(4, tris, 2)));
    const once = subdivide(4, tris);
    const points = subdividePoints(geo.attributes.position.array, once.parents);
    const twice = subdivide(points.length / 3, once.tris);
    expect(Array.from(fine.attributes.position.array)).toEqual(Array.from(subdividePoints(points, twice.parents)));
    const { skinIndex, skinWeight } = fine.attributes;
    for (let v = 0; v < skinIndex.count; v++) {
      let sum = 0;
      for (let j = 0; j < 4; j++) {
        const w = skinWeight.getComponent(v, j);
        sum += w;
        if (w) expect([4, 9]).toContain(skinIndex.getComponent(v, j));
      }
      expect(sum).toBeCloseTo(1, 5);
    }
  });
});

describe('coarse copies', () => {
  it('lift a triangle that cuts through a limb until the limb is behind it', () => {
    // A round bar along z, and one big triangle whose corners clear it while its middle does not.
    const ring = 48, bar: number[] = [], tris: number[] = [];
    for (let z = 0; z <= 20; z++) for (let i = 0; i < ring; i++) bar.push(0.04 * Math.cos((i / ring) * 2 * Math.PI), 0.04 * Math.sin((i / ring) * 2 * Math.PI), z * 0.01 - 0.1);
    for (let z = 0; z < 20; z++) for (let i = 0; i < ring; i++) {
      const a = z * ring + i, b = z * ring + ((i + 1) % ring);
      tris.push(a, b, b + ring, a, b + ring, a + ring);
    }
    const body = new SurfaceGrid(Float32Array.from(bar), Uint32Array.from(tris)), cloth = Float32Array.from([-0.028, 0.032, -0.02, 0.028, 0.032, -0.02, 0, 0.042, 0.03]);
    const middle = () => body.query((cloth[0] + cloth[3]) / 2, (cloth[1] + cloth[4]) / 2, (cloth[2] + cloth[5]) / 2)!.distance;
    expect(middle()).toBeLessThan(-0.004);
    coverBody(cloth, Uint32Array.from([0, 1, 2]), body);
    expect(middle()).toBeGreaterThan(0);
    expect(Math.max(cloth[1], cloth[4])).toBeLessThan(0.055);
  });
});

describe('solver', () => {
  /** A strip of cloth hanging from its top edge. */
  function strip(spareAlong: number): ClothProblem {
    const geo = new PlaneGeometry(0.06, 0.12, 3, 6);
    const rest = Float32Array.from(geo.attributes.position.array), tris = Uint32Array.from(geo.index!.array);
    const edges = new Float32Array((tris.length / 3) * 4);
    for (let f = 0; f < tris.length / 3; f++) {
      const [a, b, c] = [0, 1, 2].map((k) => row(rest, tris[f * 3 + k]));
      // Rows are "along" (down the strip) and "around" (across it); columns are the two edges.
      edges.set([b[1] - a[1], b[0] - a[0], c[1] - a[1], c[0] - a[0]], f * 4);
    }
    const faces = tris.length / 3;
    return {
      rest, start: rest, tris,
      pinned: Uint8Array.from({ length: rest.length / 3 }, (_, v) => (rest[v * 3 + 1] > 0.059 ? 1 : 0)),
      springs: [], folds: [], tacks: [],
      spare: spareAlong ? { edges, along: new Float32Array(faces).fill(1 + spareAlong), around: new Float32Array(faces).fill(1) } : null,
      flat: true, body: { points: new Float32Array(), tris: new Uint32Array() }, plates: null,
      material: { density: 0.2, stretch: 26, area: 52, bend: 1.6e-4, bodyFriction: 0.5, clothFriction: 0.5 },
      steps: 40, ramp: 20, rate: 150, iterations: 4, damping: 6, strainDamping: 0, contactRadius: 0.003, queryRadius: 0.006, filterRings: 1,
    };
  }
  const lowest = (points: Float32Array) => points.reduce((m, v, i) => (i % 3 === 1 ? Math.min(m, v) : m), Infinity);

  it('hangs lower when it is cut longer, and holds its pinned edge', async () => {
    const plain = await solveCloth(strip(0)), long = await solveCloth(strip(0.3));
    const problem = strip(0);
    problem.pinned.forEach((p, v) => p && expect(gap(row(long.points, v), row(problem.rest, v))).toBeLessThan(1e-5));
    // 30% more cloth on a 12 cm strip is 36 mm. The short solve is still falling, so ask for half.
    expect(lowest(plain.points) - lowest(long.points)).toBeGreaterThan(0.018);
  }, 60_000);
});
