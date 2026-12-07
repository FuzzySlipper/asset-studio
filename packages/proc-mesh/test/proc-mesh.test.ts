import { describe, expect, it } from 'vitest';
import { Mesh, Vector3 } from 'three';
import {
  buildProcMesh,
  connectedContours,
  radiusAlong,
  sliceSurface,
  surfaceFromMeshes,
  type ProcMeshRecipe,
} from '../src/index.js';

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
});
