import { describe, expect, it } from 'vitest';
import { BufferGeometry, Mesh, Vector3 } from 'three';
import {
  buildBevelBox,
  buildCarapaceShell,
  buildExtrudePlate,
  buildProcMesh,
  connectedContours,
  radiusAlong,
  sliceSurface,
  surfaceFromMeshes,
  type ProcMeshRecipe,
} from '../src/index.js';

function assertValidGeometry(geo: BufferGeometry, minTriangles: number): void {
  const pos = geo.getAttribute('position');
  const norm = geo.getAttribute('normal');
  const uv = geo.getAttribute('uv');
  expect(pos).toBeDefined();
  expect(norm).toBeDefined();
  expect(uv).toBeDefined();
  expect(pos.count).toBeGreaterThan(0);
  expect(norm.count).toBe(pos.count);
  expect(uv.count).toBe(pos.count);

  const triCount = geo.index ? Math.floor(geo.index.count / 3) : Math.floor(pos.count / 3);
  expect(triCount).toBeGreaterThanOrEqual(minTriangles);

  for (let i = 0; i < pos.count; i++) {
    expect(Number.isFinite(pos.getX(i))).toBe(true);
    expect(Number.isFinite(pos.getY(i))).toBe(true);
    expect(Number.isFinite(pos.getZ(i))).toBe(true);
    const nx = norm.getX(i);
    const ny = norm.getY(i);
    const nz = norm.getZ(i);
    const nLen = Math.hypot(nx, ny, nz);
    expect(nLen).toBeGreaterThan(0.95);
    expect(nLen).toBeLessThan(1.05);
  }
}

describe('@asset-studio/proc-mesh (non-humanoid procedural geometry)', () => {
  it('builds a multi-part prop recipe combining loft, lathe, and tapered tube parts', () => {
    const brazier: ProcMeshRecipe = {
      schema: 'proc-mesh/1',
      name: 'catacomb_brazier',
      parts: [
        {
          id: 'pedestal',
          kind: 'lathe',
          profile: [
            [0.32, 0.0],
            [0.26, 0.08],
            [0.14, 0.25],
            [0.18, 0.72],
            [0.36, 0.85],
            [0.34, 0.96],
          ],
          sides: 12,
          material: { color: '#4b5563', metalness: 0.7, roughness: 0.45 },
        },
        {
          id: 'flame_core',
          kind: 'loft',
          stations: [
            { y: 0.92, halfWidth: 0.22, frontDepth: 0.22, exponent: 2.2 },
            { y: 1.12, halfWidth: 0.16, frontDepth: 0.16, exponent: 2.0 },
            { y: 1.38, halfWidth: 0.04, frontDepth: 0.04, exponent: 1.8 },
          ],
          sides: 12,
          fairPasses: 2,
          material: { color: '#f97316', emissive: '#ea580c' },
        },
        {
          id: 'handle_l',
          kind: 'tube',
          points: [
            [-0.32, 0.82, 0],
            [-0.44, 0.75, 0],
            [-0.30, 0.65, 0],
          ],
          radii: [0.02, 0.025, 0.02],
          radialSegments: 8,
        },
      ],
    };

    const built = buildProcMesh(brazier);
    expect(built.partNames).toEqual(['pedestal', 'flame_core', 'handle_l']);
    expect(built.vertexCount).toBeGreaterThan(200);
    expect(built.triangleCount).toBeGreaterThan(200);

    // Verify cross-section slicer on pedestal at y = 0.5
    const pedestal = built.group.getObjectByName('pedestal') as Mesh;
    const surf = surfaceFromMeshes([pedestal]);
    const edges = sliceSurface(surf, new Vector3(0, 0.5, 0));
    expect(edges.length).toBeGreaterThan(6);
    const contours = connectedContours(edges);
    expect(contours.length).toBe(1);
    const r = radiusAlong(edges, 0);
    expect(r).toBeGreaterThan(0.1);
    expect(r).toBeLessThan(0.25);

    built.dispose();
  });

  it('builds hard-surface bevel-box, extrude-plate, and carapace-shell primitives with materialZone', () => {
    const crisp = buildBevelBox({ size: [0.3, 0.4, 0.2], bevel: 0.025, segments: 1 });
    assertValidGeometry(crisp, 44);
    expect(crisp.getAttribute('position').count / 3).toBe(44);
    expect(crisp.boundingBox?.min.x).toBeCloseTo(-0.15, 5);
    expect(crisp.boundingBox?.max.x).toBeCloseTo(0.15, 5);
    crisp.dispose();

    const rounded = buildBevelBox({ size: [0.24, 0.24, 0.24], bevel: 0.03, segments: 3 });
    assertValidGeometry(rounded, 200);
    rounded.dispose();

    // Concave chevron armor plate
    const plate = buildExtrudePlate({
      contour: [
        [-0.14, -0.08],
        [0.0, -0.12],
        [0.14, -0.08],
        [0.12, 0.1],
        [0.0, 0.04],
        [-0.12, 0.1],
      ],
      thickness: 0.04,
      bevel: 0.008,
    });
    assertValidGeometry(plate, 30);
    expect(plate.boundingBox?.min.z).toBeCloseTo(-0.02, 5);
    expect(plate.boundingBox?.max.z).toBeCloseTo(0.02, 5);
    plate.dispose();

    const carapace = buildCarapaceShell({
      length: 0.55,
      width: 0.42,
      domeHeight: 0.14,
      thickness: 0.018,
      ridgeHeight: 0.025,
      segmentsU: 8,
      segmentsV: 8,
    });
    assertValidGeometry(carapace, 250);
    expect(carapace.boundingBox?.max.y).toBeGreaterThan(0.14);
    carapace.dispose();

    const recipe: ProcMeshRecipe = {
      schema: 'proc-mesh/1',
      name: 'hard_surface_kit',
      parts: [
        {
          id: 'chest_block',
          kind: 'bevel-box',
          size: [0.32, 0.36, 0.22],
          bevel: 0.02,
          materialZone: 'armor_primary',
        },
        {
          id: 'reactive_plate',
          kind: 'extrude-plate',
          contour: [
            [-0.12, -0.1],
            [0.12, -0.1],
            [0.1, 0.12],
            [-0.1, 0.12],
          ],
          thickness: 0.03,
          bevel: 0.006,
          position: [0, 0, 0.125],
          materialZone: 'armor_secondary',
        },
        {
          id: 'dorsal_shell',
          kind: 'carapace-shell',
          length: 0.4,
          width: 0.34,
          domeHeight: 0.1,
          position: [0, 0.18, 0],
          materialZone: 'chitin_shell',
        },
      ],
    };

    const built = buildProcMesh(recipe);
    expect(built.partNames).toEqual(['chest_block', 'reactive_plate', 'dorsal_shell']);
    const chest = built.group.getObjectByName('chest_block') as Mesh;
    const plateMesh = built.group.getObjectByName('reactive_plate') as Mesh;
    const shellMesh = built.group.getObjectByName('dorsal_shell') as Mesh;
    expect(chest.userData.materialZone).toBe('armor_primary');
    expect(plateMesh.userData.materialZone).toBe('armor_secondary');
    expect(shellMesh.userData.materialZone).toBe('chitin_shell');
    built.dispose();
  });
});
