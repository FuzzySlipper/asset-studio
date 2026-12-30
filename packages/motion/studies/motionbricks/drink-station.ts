import { Vector3 } from 'three';
import type { StationSpec } from '../../src/authoring/foundry-schemas.ts';

// The same station registration drives fitting, mesh generation, playback,
// export and measurements. A seat's height is already baked into the chair bank.
export const roundTable: StationSpec = {
  schema: 'station-spec/1',
  id: 'chair_table',
  standOrigin: [0, 0, 0.38],
  proxies: [
    {
      id: 'tabletop',
      shape: 'cylinder',
      center: [-0.515, 0.73, 0.91],
      size: [0.832, 0.048, 0.832],
      color: '#c18751',
    },
    {
      id: 'cup',
      shape: 'cylinder',
      center: [-0.308, 0.812, 0.634],
      size: [0.075, 0.116, 0.075],
      color: '#287879',
    },
  ],
};

export function drinkStation(spec: StationSpec = roundTable) {
  const proxy = (name: string) => spec.proxies?.find((p) => p.id === name);
  const surface = proxy('tabletop'),
    vessel = proxy('cup'),
    seat = proxy('seat');
  // A missing surface or a noncircular glass would give the hand solver
  // different contact geometry from the intended prop.
  if (!surface || vessel?.shape !== 'cylinder' || vessel.size[0] !== vessel.size[2])
    throw new Error('The drink station needs a tabletop and a circular cup proxy.');
  const [width, thickness, depth] = surface.size;
  const [x, y, z] = surface.center;
  const table = {
    x,
    z,
    top: y + thickness / 2,
    thickness,
    width,
    depth,
    radius: width / 2,
    shape: surface.shape,
    color: surface.color ?? '#c18751',
  };
  const home = new Vector3(vessel.center[0], table.top, vessel.center[2]);
  const cupRadius = vessel.size[0] / 2,
    cupHeight = vessel.size[1];
  const lipRadius = cupRadius + 0.0015;
  return {
    table,
    cupRadius,
    cupHeight,
    lipRadius,
    interior: cupRadius - 0.0045,
    color: vessel.color ?? '#287879',
    home,
    seat,
    backrest: !seat || !!proxy('backrest'),
  };
}
export type DrinkStation = ReturnType<typeof drinkStation>;
export const original = drinkStation();

export function tabletopGap(p: Vector3, table: DrinkStation['table']) {
  const x = p.x - table.x,
    z = p.z - table.z;
  const edge =
    table.shape === 'box'
      ? Math.max(Math.abs(x) - table.width / 2, Math.abs(z) - table.depth / 2)
      : Math.hypot(x, z) - table.radius;
  return Math.max(edge, p.y - table.top, table.top - table.thickness - p.y);
}
