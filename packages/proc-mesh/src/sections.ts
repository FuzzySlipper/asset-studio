import { Vector2, Vector3, type Mesh } from 'three';

export type Triangle = [number, number, number];
export interface SurfaceMesh {
  points: Vector3[];
  faces: Triangle[];
}
export type Edge2D = [Vector2, Vector2];

const X = new Vector3(1, 0, 0);
const Y = new Vector3(0, 1, 0);
const Z = new Vector3(0, 0, 1);

/** Intersect an indexed triangle mesh with a plane to extract 2D cross-section line segments. */
export function sliceSurface(mesh: SurfaceMesh, origin: Vector3, normal = Y, u = X, v = Z): Edge2D[] {
  const offset = normal.dot(origin);
  const distances = mesh.points.map((p) => normal.dot(p) - offset);
  const ou = u.dot(origin);
  const ov = v.dot(origin);
  const segments: Edge2D[] = [];
  for (const face of mesh.faces) {
    const hits: Vector2[] = [];
    for (let i = 0; i < 3; i++) {
      const a = face[i];
      const b = face[(i + 1) % 3];
      const da = distances[a];
      const db = distances[b];
      if ((da < 0) === (db < 0)) continue;
      const p = mesh.points[a].clone().lerp(mesh.points[b], da / (da - db));
      hits.push(new Vector2(u.dot(p) - ou, v.dot(p) - ov));
    }
    if (hits.length === 2 && hits[0].distanceToSquared(hits[1]) > 1e-14) {
      segments.push([hits[0], hits[1]]);
    }
  }
  return segments;
}

/** Group cross-section segments into connected contour loops. */
export function connectedContours(edges: Edge2D[]): Edge2D[][] {
  const links = new Map<string, number[]>();
  const key = (p: Vector2) => `${Math.round(p.x * 1000)}/${Math.round(p.y * 1000)}`;
  edges.forEach((edge, i) =>
    edge.forEach((p) => {
      const k = key(p);
      const bucket = links.get(k);
      if (bucket) bucket.push(i);
      else links.set(k, [i]);
    }),
  );
  const visited = new Set<number>();
  const parts: Edge2D[][] = [];
  for (let i = 0; i < edges.length; i++) {
    if (visited.has(i)) continue;
    const part: Edge2D[] = [];
    const queue = [i];
    while (queue.length) {
      const j = queue.pop()!;
      if (visited.has(j)) continue;
      visited.add(j);
      const edge = edges[j];
      part.push(edge);
      for (const p of edge) {
        for (const n of links.get(key(p)) ?? []) {
          if (!visited.has(n)) queue.push(n);
        }
      }
    }
    parts.push(part);
  }
  return parts;
}

/** Ray-cast from the slice origin at `angle` to measure radial profile distance. */
export function radiusAlong(edges: Edge2D[], angle: number, surface: 'first' | 'outer' = 'first'): number | undefined {
  const dx = Math.sin(angle);
  const dy = Math.cos(angle);
  let hit = surface === 'first' ? Infinity : -Infinity;
  for (const [a, b] of edges) {
    const ex = b.x - a.x;
    const ey = b.y - a.y;
    const det = dx * ey - dy * ex;
    if (Math.abs(det) < 1e-10) continue;
    const distance = (a.x * ey - a.y * ex) / det;
    const fraction = (a.x * dy - a.y * dx) / det;
    if (distance > 0 && fraction >= -1e-9 && fraction <= 1 + 1e-9) {
      hit = surface === 'first' ? Math.min(hit, distance) : Math.max(hit, distance);
    }
  }
  return Number.isFinite(hit) ? hit : undefined;
}

/** Convert Three.js meshes in world space into a `SurfaceMesh` for section analysis. */
export function surfaceFromMeshes(meshes: Mesh[], scale = 1): SurfaceMesh {
  const points: Vector3[] = [];
  const faces: Triangle[] = [];
  for (const mesh of meshes) {
    mesh.updateMatrixWorld(true);
    const offset = points.length;
    const geo = mesh.geometry;
    const pos = geo.getAttribute('position');
    for (let i = 0; i < pos.count; i++) {
      points.push(new Vector3(pos.getX(i), pos.getY(i), pos.getZ(i)).applyMatrix4(mesh.matrixWorld).multiplyScalar(scale));
    }
    const idx = geo.index;
    const count = idx?.count ?? pos.count;
    for (let i = 0; i + 2 < count; i += 3) {
      const a = idx ? idx.getX(i) : i;
      const b = idx ? idx.getX(i + 1) : i + 1;
      const c = idx ? idx.getX(i + 2) : i + 2;
      faces.push([offset + a, offset + b, offset + c]);
    }
  }
  return { points, faces };
}
