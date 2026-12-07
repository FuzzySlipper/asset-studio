import { Box3, Ray, Triangle, Vector3, type Mesh } from 'three';

interface Face { tri: Triangle; normal: Vector3; bounds: Box3; center: Vector3 }
interface Branch { bounds: Box3; faces?: Face[]; children?: [Branch, Branch] }

function tree(faces: Face[]): Branch {
  const bounds = new Box3();
  for (const f of faces) bounds.union(f.bounds);
  if (faces.length <= 12) return { bounds, faces };
  const size = bounds.getSize(new Vector3());
  const axis = size.x > size.y && size.x > size.z ? 'x' : size.y > size.z ? 'y' : 'z';
  faces.sort((a,b) => a.center[axis] - b.center[axis]);
  const half = faces.length >> 1;
  return { bounds, children: [tree(faces.slice(0, half)), tree(faces.slice(half))] };
}

/** Snapshot a patch in its current pose. A digit has one proximal opening.
 * For inside/outside queries close that opening with an inspection-only fan. */
function posedTriangles(mesh: Mesh, names: string[], cap: boolean, read?: (i: number) => Vector3) {
  const index = mesh.geometry.index!, patches = mesh.geometry.userData.surfacePatches as Record<string, number[]>;
  const points = new Map<number, Vector3>(), boundary = new Map<string, [number, number]>();
  const point = (i: number) => {
    if (!points.has(i)) points.set(i, read ? read(i) : mesh.getVertexPosition(i, new Vector3()));
    return points.get(i)!;
  };
  const triangles = names.flatMap(name => patches[name]).map(f => {
    const a = index.getX(f * 3), b = index.getX(f * 3 + 1), c = index.getX(f * 3 + 2);
    if (cap) for (const [x,y] of [[a,b],[b,c],[c,a]]) {
      const key = x < y ? x + '/' + y : y + '/' + x;
      if (!boundary.delete(key)) boundary.set(key, [x,y]);
    }
    return new Triangle(point(a), point(b), point(c));
  });
  if (boundary.size) {
    const center = new Vector3();
    for (const [a] of boundary.values()) center.add(point(a));
    center.divideScalar(boundary.size);
    for (const [a,b] of boundary.values()) triangles.push(new Triangle(point(b), point(a), center));
  }
  return triangles;
}

export function skinClearance(mesh: Mesh, names: string[], read?: (i: number) => Vector3) {
  return triangleClearance(posedTriangles(mesh, names, false, read));
}

/** Frontmost skin at a point on the thumb's approach, in mesh space. */
export function skinRay(mesh: Mesh, names: string[]) {
  const triangles = posedTriangles(mesh, names, false), hit = new Vector3();
  return (ray: Ray) => {
    let best = Infinity;
    for (const tri of triangles) if (ray.intersectTriangle(tri.a, tri.b, tri.c, false, hit)) best = Math.min(best, hit.distanceTo(ray.origin));
    return Number.isFinite(best) ? ray.at(best, new Vector3()) : undefined;
  };
}

export function digitVertices(mesh: Mesh, name: string) {
  const g = mesh.geometry, index = g.index!, faces = g.userData.surfacePatches[name] as number[];
  return [...new Set(faces.flatMap(f => [index.getX(f * 3), index.getX(f * 3 + 1), index.getX(f * 3 + 2)]))];
}

export function digitClearance(mesh: Mesh, names: string[], read?: (i: number) => Vector3, insideOnly = false) {
  const digits = names.map(name => triangleClearance(posedTriangles(mesh, [name], true, read), true, insideOnly));
  const nearest = new Vector3();
  return (p: Vector3, contact?: Vector3) => {
    let best = Infinity;
    for (const distance of digits) {
      const d = distance(p, contact && nearest);
      if (d < best) { best = d; contact?.copy(nearest); }
    }
    return best;
  };
}

export function triangleClearance(triangles: Triangle[], solid = false, insideOnly = false) {
  const root = tree(triangles.map(tri => ({ tri, normal: tri.getNormal(new Vector3()),
    bounds: new Box3().setFromPoints([tri.a, tri.b, tri.c]), center: tri.getMidpoint(new Vector3()) })));
  const nearest = new Vector3(), delta = new Vector3(), ray = new Ray(new Vector3(), new Vector3(0.714, 0.417, 0.562).normalize());
  return (p: Vector3, contact?: Vector3) => {
    if (insideOnly && !root.bounds.containsPoint(p)) return Infinity;
    let best = Infinity, sign = 1;
    const bound = (box: Box3) => box.clampPoint(p, nearest).distanceToSquared(p);
    const visit = (node: Branch) => {
      if (node.faces) {
        for (const { tri, normal, bounds } of node.faces) {
          if (bound(bounds) >= best) continue;
          tri.closestPointToPoint(p, nearest);
          const d = nearest.distanceToSquared(p);
          if (d < best) { best = d; contact?.copy(nearest); sign = delta.copy(p).sub(nearest).dot(normal) < 0 ? -1 : 1; }
        }
      } else {
        const [a,b] = node.children!, da = bound(a.bounds), db = bound(b.bounds);
        if (da < db) { if (da < best) visit(a); if (db < best) visit(b); }
        else { if (db < best) visit(b); if (da < best) visit(a); }
      }
    };
    visit(root);
    if (solid) {
      sign = 1;
      if (root.bounds.containsPoint(p)) {
        ray.origin.copy(p);
        const hits: number[] = [];
        const cross = (node: Branch) => {
          if (!ray.intersectsBox(node.bounds)) return;
          if (node.faces) {
            for (const {tri} of node.faces) if (ray.intersectTriangle(tri.a, tri.b, tri.c, false, nearest)) {
              const t = nearest.distanceTo(p);
              if (!hits.some(previous => Math.abs(t - previous) < 1e-8)) hits.push(t);
            }
          } else { cross(node.children![0]); cross(node.children![1]); }
        };
        cross(root); sign = hits.length % 2 ? -1 : 1;
      }
    }
    return sign * Math.sqrt(best);
  };
}
