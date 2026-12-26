import type { Mesh } from './model';
import { marginHeight } from './eyes';

// Slice the same welded head and eye that the GLB uses. The plane
// follows the right pivot sideways. Keep depth and height registered
// to the unedited head so socket movement is visible across panels.
export function section(
  canvas: HTMLCanvasElement,
  meshes: Mesh[],
  base: Float32Array,
  points: Float32Array,
  zoom: number,
) {
  const eye = meshes[0].anatomy!.eyes[1],
    c = 3 * eye.joint;
  const ratio = Math.min(devicePixelRatio, 2),
    width = canvas.clientWidth,
    height = canvas.clientHeight;
  canvas.width = Math.round(width * ratio);
  canvas.height = Math.round(height * ratio);
  const g = canvas.getContext('2d')!;
  g.scale(ratio, ratio);
  const s = Math.min(height / 48, width / 61) * zoom;
  const X = (z: number) => width / 2 + (z - base[c + 2] - 5) * s;
  const Y = (y: number) => height / 2 - (y - base[c + 1]) * s;
  const cx = points[c],
    cy = points[c + 1],
    cz = points[c + 2];
  type Point = [number, number];
  function cut(m: Mesh, segment: (a: Point, b: Point) => void) {
    for (let k = 0; k < m.triangles.length; k += 3) {
      const a = 3 * (m.offset + m.map[m.triangles[k]]),
        b = 3 * (m.offset + m.map[m.triangles[k + 1]]),
        c = 3 * (m.offset + m.map[m.triangles[k + 2]]);
      const A = points[a] > cx,
        B = points[b] > cx,
        C = points[c] > cx;
      if (A === B && B === C) continue;
      function at(i: number, j: number): Point {
        const t = (cx - points[i]) / (points[j] - points[i]);
        return [
          X(points[i + 2] + t * (points[j + 2] - points[i + 2])),
          Y(points[i + 1] + t * (points[j + 1] - points[i + 1])),
        ];
      }
      segment(A !== B ? at(a, b) : at(a, c), B !== C ? at(b, c) : at(a, c));
    }
  }
  g.beginPath();
  for (let n = -16; n <= 16; n++) {
    const x = X(base[c + 2] + n * 5),
      y = Y(base[c + 1] + n * 5);
    g.moveTo(x, 0);
    g.lineTo(x, height);
    g.moveTo(0, y);
    g.lineTo(width, y);
  }
  g.strokeStyle = '#cad7ed12';
  g.stroke();
  const globe: Point[] = [];
  cut(meshes[eye.mesh], (a, b) => globe.push(a, b));
  const angle = ([x, y]: Point) => Math.atan2(y - Y(cy), x - X(cz));
  globe.sort((a, b) => angle(a) - angle(b));
  // The source skin closes behind the lids, inside the eyeball. Let
  // the globe occlude that hidden cap just as in the 3D view.
  g.beginPath();
  cut(meshes[0], (a, b) => {
    g.moveTo(...a);
    g.lineTo(...b);
  });
  g.lineCap = 'round';
  g.lineWidth = 2.5;
  g.strokeStyle = '#ffc18d';
  g.stroke();
  g.beginPath();
  for (const p of globe) g.lineTo(...p);
  g.closePath();
  g.fillStyle = '#314b51';
  g.fill();
  g.strokeStyle = '#7de2d7';
  g.lineWidth = 2;
  g.stroke();
  g.beginPath();
  g.moveTo(X(cz) - 5, Y(cy));
  g.lineTo(X(cz) + 5, Y(cy));
  g.moveTo(X(cz), Y(cy) - 5);
  g.lineTo(X(cz), Y(cy) + 5);
  g.strokeStyle = '#b6fff6';
  g.lineWidth = 1.5;
  g.stroke();
  // Height of the opening at this plane, measured on the inner margins.
  const arrow = X(cz + 19);
  const top = Y(marginHeight(points, eye.upper, cx)),
    bottom = Y(marginHeight(points, eye.lower, cx));
  g.beginPath();
  g.moveTo(arrow, top);
  g.lineTo(arrow, bottom);
  for (const y of [top, bottom]) {
    g.moveTo(arrow - 3, y);
    g.lineTo(arrow + 3, y);
  }
  g.lineWidth = 1;
  g.strokeStyle = '#cdd6df';
  g.stroke();
  g.font = '11px ui-monospace, monospace';
  g.fillStyle = '#ecf3f6';
  if (arrow + 60 < width) g.fillText(((bottom - top) / s).toFixed(1) + ' mm', arrow + 7, (top + bottom) / 2 + 4);
}
