/**
 * A few rooms and halls dressed as `RustyTales.Core/Campaigns/VoxelDressing.cs` dresses an area: walls run from corner to
 * corner with the ways through them, posts stand where two meet, bands and edges turn the corners. Its floors lie at one height.
 */
import { dressTile, dressWall, tileChance, type Laid, type Way } from './dressing.js';
import { Palette, VoxelGrid, type Size3 } from './grid.js';
import { CELL_METRES, DEFAULT_RESOLUTION, surfaceOfRole, type StyleSpec, type SurfaceSetSpec, type VoxelKitSpec } from './model.js';
import { VoxelPiece } from './piece.js';
import { lampsOf, layPiece, wearEdges, type LayOn, type SceneLamp, type VoxelScene } from './scenes.js';

export type Facing = 'north' | 'east' | 'south' | 'west';
export const FACINGS: readonly Facing[] = ['north', 'east', 'south', 'west'];
/** East and south. */
const STEPS: Record<Facing, readonly [number, number]> = { north: [0, -1], east: [1, 0], south: [0, 1], west: [-1, 0] };

export const turned = (facing: Facing, quarters: number): Facing => FACINGS[(FACINGS.indexOf(facing) + quarters + 4) % 4];

export interface PlanEdge {
  at: readonly [number, number];
  side: Facing;
}

/** A map to try pieces on. Each character of `rows` is a cell: `#` is rock, any other the zone it is in. */
export interface RoomPlan {
  id: string;
  label: string;
  note: string;
  rows: readonly string[];
  /** What each character is there for, by the roles of a theme, the first that a theme has. */
  zones: Record<string, readonly string[]>;
  /** A solid cell of its own style, such as a pillar. */
  solid?: string;
  doors: readonly PlanEdge[];
  /** Thin walls between open cells. */
  walls?: readonly PlanEdge[];
  /** Where one stands first, and which way one looks. */
  start: PlanEdge;
  /** Where furniture is tried: in the middle of a room, at a wall, and in a corner. */
  stands: { floor: PlanEdge; wall: PlanEdge; corner: PlanEdge };
}

const HALL = ['passage', 'hall', 'corridor'];
const ROOM = ['atrium', 'hall', 'room'];

export const ROOM_PLANS: readonly RoomPlan[] = [
  {
    id: 'wide',
    label: 'Wide halls and a room',
    note: 'Halls two cells wide with a T and corners, a door and an open way into a room with a pillar: for cells of 1 m',
    rows: ['hh####rrrrr', 'hh####rrrrr', 'hhhhhhrrPrr', 'hhhhh#rrrrr', '##hh##rrrrr', '##hhhhrrrrr', '##hhhhrrrrr'],
    zones: { h: HALL, r: ROOM, P: ['pillar', ...ROOM] },
    solid: 'P',
    doors: [{ at: [5, 2], side: 'east' }],
    start: { at: [3, 5], side: 'east' },
    stands: { floor: { at: [8, 4], side: 'south' }, wall: { at: [8, 0], side: 'north' }, corner: { at: [10, 0], side: 'north' } },
  },
  {
    id: 'halls',
    label: 'Halls and a room',
    note: 'Corridors round a block of rock, a T, a door and an open way into a room with a pillar',
    rows: ['hhhhh#rrrr', 'h###h#rrrr', 'h###hhrrrr', 'h###h#rrPr', 'hhhhhhrrrr'],
    zones: { h: HALL, r: ROOM, P: ['pillar', ...ROOM] },
    solid: 'P',
    doors: [{ at: [5, 2], side: 'east' }],
    start: { at: [4, 4], side: 'north' },
    stands: { floor: { at: [7, 1], side: 'south' }, wall: { at: [8, 0], side: 'north' }, corner: { at: [9, 0], side: 'north' } },
  },
  {
    id: 'grid',
    label: 'Grid dungeon',
    note: 'Thin walls on the lines of a grid, as a map drawn cell by cell has them',
    rows: ['hhhhrrr', 'hhhhrrr', 'hhhhrrr', 'hhhhrrr'],
    zones: { h: HALL, r: ROOM },
    doors: [{ at: [3, 2], side: 'east' }, { at: [1, 1], side: 'south' }],
    walls: [
      ...[0, 1, 3].map((y) => ({ at: [3, y] as const, side: 'east' as const })),
      ...[0, 2].map((x) => ({ at: [x, 1] as const, side: 'south' as const })),
      { at: [0, 0], side: 'south' },
      { at: [1, 0], side: 'south' },
      { at: [1, 2], side: 'east' },
      { at: [2, 0], side: 'east' },
    ],
    start: { at: [3, 3], side: 'north' },
    stands: { floor: { at: [5, 1], side: 'south' }, wall: { at: [5, 0], side: 'north' }, corner: { at: [6, 0], side: 'north' } },
  },
];

/** What a cell wears. */
export interface ZoneLook {
  /** Without one it is plain. */
  style: StyleSpec | null;
  wall: string;
  floor: string;
  ceiling: string;
  /** What a door in its walls is of; the walls' surface where it is not said. */
  door?: string;
  /** What the posts beside a door and the wall over it are of; the walls' surface where it is not said. */
  jamb?: string;
  /** Cubes from the floor to the ceiling. */
  height: number;
  /** Cubes from the floor to the top of a door; three quarters of the height where it is not said. */
  doorHeight?: number;
}

export interface RoomOptions {
  look: (zone: string) => ZoneLook;
  /** Seen from above, rooms have none. */
  ceiling?: boolean;
  /** Doors stand open, against the wall of their cell. */
  open?: boolean;
  seed?: number;
  worn?: boolean;
  /** How far a wall stands into the cells beside it, in cubes. */
  thickness?: number;
  /** Metres across a cell. */
  cellMetres?: number;
}

export interface RoomScene extends VoxelScene {
  /** Cubes across a cell. */
  resolution: number;
  /** The first cube of cell (0, 0) at the floor. */
  corner: Size3;
}

type Edge = 'open' | 'door' | 'wall';

interface Side {
  x: number;
  y: number;
  /** Cubes over the floor that a way through is high; null for a wall. */
  head: number | null;
  door: boolean;
  ceiling: number;
  look: ZoneLook;
  backing: number;
}

interface Wall {
  facing: Facing;
  x: number;
  y: number;
  start: number;
  length: number;
  height: number;
  look: ZoneLook;
  ways: Way[];
  meets: { left: boolean; right: boolean };
  turns: { left: boolean; right: boolean };
  backing: number[];
  place: LayOn['place'];
  narrow?: boolean;
}

/** The map of a plan with its edges, as `AreaMap` answers for one. */
class PlanMap {
  readonly width: number;
  readonly height: number;
  private readonly edges = new Map<string, Edge>();

  constructor(readonly plan: RoomPlan) {
    this.width = Math.max(...plan.rows.map((row) => row.length));
    this.height = plan.rows.length;
    const set = ({ at: [x, y], side }: PlanEdge, edge: Edge) => {
      const [east, south] = STEPS[side];
      this.edges.set(`${x},${y},${side}`, edge);
      this.edges.set(`${x + east},${y + south},${turned(side, 2)}`, edge);
    };
    for (const wall of plan.walls ?? []) set(wall, 'wall');
    for (const door of plan.doors) set(door, 'door');
  }

  zone(x: number, y: number): string {
    return this.plan.rows[y]?.[x] ?? '#';
  }

  isOpen(x: number, y: number): boolean {
    const zone = this.zone(x, y);
    return zone !== '#' && zone !== this.plan.solid;
  }

  edge(x: number, y: number, side: Facing): Edge {
    const [east, south] = STEPS[side];
    if (!this.isOpen(x, y) || !this.isOpen(x + east, y + south)) return 'wall';
    return this.edges.get(`${x},${y},${side}`) ?? 'open';
  }
}

/** Whether one can go from a cell to the one on a side of it. */
export function canStep(plan: RoomPlan, x: number, y: number, side: Facing): boolean {
  return new PlanMap(plan).edge(x, y, side) !== 'wall';
}

export function stepFrom(x: number, y: number, side: Facing): [number, number] {
  return [x + STEPS[side][0], y + STEPS[side][1]];
}

/** The rooms of a plan, dressed. */
export function roomScene(kit: VoxelKitSpec, set: SurfaceSetSpec, plan: RoomPlan, options: RoomOptions): RoomScene {
  const r = kit.resolution ?? DEFAULT_RESOLUTION;
  const thick = Math.max(0, options.thickness ?? 1);
  const seed = options.seed ?? 0;
  const map = new PlanMap(plan);
  const looks = new Map(Object.keys(plan.zones).map((zone) => [zone, options.look(zone)]));
  const lookAt = (x: number, y: number): ZoneLook => looks.get(map.zone(x, y))!;
  const pieces = new Map(Object.entries(kit.pieces).filter(([, spec]) => spec.rows.length).map(([id, spec]) => [id, new VoxelPiece(id, spec)]));
  // Room behind the walls, under the floor and over the ceiling for whatever the kit cuts into them.
  const margin = Math.max(1, ...[...pieces.values()].map((piece) => piece.deep)) + 2;
  const tallest = Math.max(...[...looks.values()].map((look) => look.height));
  const grid = new VoxelGrid([map.width * r + 2 * margin, margin + tallest + (options.ceiling ? margin : 0), map.height * r + 2 * margin]);
  const palette = new Palette();
  const fill = (from: Size3, to: Size3, slot: number) =>
    grid.fill(from.map((edge) => Math.max(0, edge)) as Size3, to.map((edge, axis) => Math.min(grid.size[axis], edge)) as Size3, slot);
  const cells: [number, number][] = [];
  for (let y = 0; y < map.height; y += 1) for (let x = 0; x < map.width; x += 1) if (map.isOpen(x, y)) cells.push([x, y]);

  // Rock about the open cells, as thick as half a cell or the margin, then the rooms out of it. Without ceilings it is as high as they are.
  const about = Math.max(margin, r >> 1);
  const top = grid.size[1];
  for (const [x, y] of cells) {
    const look = lookAt(x, y);
    const to = options.ceiling ? top : margin + look.height;
    fill([margin + x * r - about, 0, margin + y * r - about], [margin + (x + 1) * r + about, to, margin + (y + 1) * r + about], palette.slot(look.wall));
  }
  for (const [x, y] of cells) {
    const look = lookAt(x, y);
    const [low, high]: [Size3, Size3] = [[margin + x * r, 0, margin + y * r], [margin + (x + 1) * r, margin, margin + (y + 1) * r]];
    fill(low, high, palette.slot(look.floor));
    fill([low[0], margin, low[2]], [high[0], options.ceiling ? margin + look.height : top, high[2]], 0);
    if (options.ceiling) fill([low[0], margin + look.height, low[2]], [high[0], top, high[2]], palette.slot(look.ceiling));
  }
  // The faces of walls stand into the cells beside them, and carry on past their ends as posts.
  for (const [x, y] of cells) {
    for (const facing of FACINGS) {
      if (map.edge(x, y, facing) !== 'wall') continue;
      const look = lookAt(x, y);
      const place = placeOn(facing, x, y, 0, 0);
      const slot = palette.slot(ownOf(map, x, y, facing, lookAt).wall);
      const [a, b] = [place(-thick, 0, 0), place(r + thick - 1, look.height - 1, thick - 1)];
      const box = (cells3: number[]) => cells3.map((edge, axis) => (axis === 1 ? edge : Math.max(margin, Math.min(edge, grid.size[axis] - margin - 1)))) as Size3;
      const [from, to] = [box(a.map((edge, axis) => Math.min(edge, b[axis]))), box(a.map((edge, axis) => Math.max(edge, b[axis]))).map((edge) => edge + 1) as Size3];
      for (let cubeZ = from[2]; cubeZ < to[2]; cubeZ += 1) {
        for (let cubeY = from[1]; cubeY < to[1]; cubeY += 1) {
          for (let cubeX = from[0]; cubeX < to[0]; cubeX += 1) if (!grid.get(cubeX, cubeY, cubeZ)) grid.set(cubeX, cubeY, cubeZ, slot);
        }
      }
    }
  }

  /** The face `plane` cubes into a cell from its side, from `start` cubes past its left end. */
  function placeOn(facing: Facing, x: number, y: number, start: number, plane: number): LayOn['place'] {
    const [west, north] = [margin + x * r, margin + y * r];
    const [east, south] = [west + r - 1, north + r - 1];
    if (facing === 'north') return (right, up, out) => [west + start + right, margin + up, north + plane + out];
    if (facing === 'south') return (right, up, out) => [east - start - right, margin + up, south - plane - out];
    if (facing === 'west') return (right, up, out) => [west + plane + out, margin + up, south - start - right];
    return (right, up, out) => [east - plane - out, margin + up, north + start + right];
  }

  const doorHead = (look: ZoneLook) => Math.min(look.height, look.doorHeight ?? Math.floor((look.height * 3) / 4));
  const sideAt = (x: number, y: number, facing: Facing): Side | null => {
    if (!map.isOpen(x, y)) return null;
    const look = lookAt(x, y);
    const [nx, ny] = stepFrom(x, y, facing);
    const [rock, thin] = [thick + Math.min(margin - 2, Math.max(0, (r >> 1) - 1)), Math.max(0, thick - 1)];
    const side = { x, y, ceiling: look.height, look, door: false, head: null, backing: thin };
    const edge = map.edge(x, y, facing);
    if (edge === 'door') return { ...side, door: true, head: doorHead(look) };
    if (edge === 'wall') return map.isOpen(nx, ny) ? side : { ...side, look: { ...ownOf(map, x, y, facing, lookAt), height: look.height }, backing: rock };
    const beyond = lookAt(nx, ny);
    return beyond.height < look.height ? { ...side, head: beyond.height, backing: rock } : null;
  };
  const closed = (x: number, y: number, facing: Facing) => map.edge(x, y, facing) !== 'open';

  const walls: Wall[] = [];
  const addWall = (run: Side[], facing: Facing, afterWall: boolean, beforeWall: boolean) => {
    const standing = run.some((side) => side.head === null || side.door);
    const plane = standing ? thick : 0;
    const [first, last] = [run[0], run[run.length - 1]];
    const [toLeft, toRight] = [turned(facing, -1), turned(facing, 1)];
    const goesOn = (end: Side, toward: Facing) => {
      const [x, y] = stepFrom(end.x, end.y, toward);
      const beside = sideAt(x, y, facing);
      return beside !== null && (!standing || beside.head === null || beside.door);
    };
    const meets = { left: closed(first.x, first.y, toLeft), right: closed(last.x, last.y, toRight) };
    const turns = { left: !meets.left && !afterWall && !goesOn(first, toLeft), right: !meets.right && !beforeWall && !goesOn(last, toRight) };
    const start = meets.left || afterWall ? thick : turns.left ? -plane : 0;
    const end = run.length * r + (meets.right || beforeWall ? -thick : turns.right ? plane : 0);
    const ways: Way[] = [];
    for (let i = 0; i < run.length; i += 1) {
      const { head, door } = run[i];
      if (head === null) continue;
      const at = i;
      while (!door && run[i + 1]?.head === head && !run[i + 1].door) i += 1;
      const stands = (side: Side | undefined) => side !== undefined && (side.head === null || side.door);
      const from = Math.max(start, at * r + (door || stands(run[at - 1]) ? thick : 0));
      const to = Math.min(end, (i + 1) * r - (door || stands(run[i + 1]) ? thick : 0));
      ways.push({ from: from - start, to: to - start, head, door });
    }
    walls.push({
      facing, x: first.x, y: first.y, start, length: end - start, height: first.ceiling, meets, turns, ways,
      look: (run.find((side) => side.head === null) ?? first).look,
      backing: run.map((side) => side.backing),
      place: placeOn(facing, first.x, first.y, start, plane),
    });
  };
  for (const facing of FACINGS) {
    const [dx, dy] = STEPS[turned(facing, 1)];
    const [lines, places] = dx ? [map.height, map.width] : [map.width, map.height];
    for (let line = 0; line < lines; line += 1) {
      let run: Side[] = [];
      const finish = () => {
        if (!run.length) return;
        const stands = run.map((side) => side.head === null || side.door);
        const [first, last] = [stands.indexOf(true), stands.lastIndexOf(true)];
        if (first < 0) addWall(run, facing, false, false);
        else {
          // Open ways at an end of it where no other wall meets it are a wall of their own, above them alone.
          const from = closed(run[0].x, run[0].y, turned(facing, -1)) ? 0 : first;
          const to = closed(run[run.length - 1].x, run[run.length - 1].y, turned(facing, 1)) ? run.length : last + 1;
          if (from > 0) addWall(run.slice(0, from), facing, false, true);
          addWall(run.slice(from, to), facing, false, false);
          if (to < run.length) addWall(run.slice(to), facing, true, false);
        }
        run = [];
      };
      for (let i = 0; i <= places; i += 1) {
        const at = dx + dy > 0 ? i : places - 1 - i;
        const side = i === places ? null : sideAt(dx ? at : line, dx ? line : at, facing);
        const before = run[run.length - 1];
        const goes = side && before && !closed(before.x, before.y, turned(facing, 1)) && side.ceiling === before.ceiling &&
          (side.head !== null || run.every((one) => one.head !== null || (one.look.style === side.look.style && one.look.wall === side.look.wall)));
        if (!goes) finish();
        if (side) run.push(side);
      }
    }
  }
  // The ends of thin walls that stop in a room.
  for (let y = 1; y < map.height; y += 1) {
    for (let x = 1; x < map.width; x += 1) {
      const meeting = ([[x, y - 1, 'west', 'north'], [x, y, 'west', 'south'], [x - 1, y, 'north', 'west'], [x, y, 'north', 'east']] as const).filter(([cx, cy, side]) => closed(cx, cy, side));
      if (meeting.length !== 1 || map.edge(meeting[0][0], meeting[0][1], meeting[0][2]) === 'door') continue;
      const goes = meeting[0][3];
      const [near, other] = { north: [[x, y], [x - 1, y]], south: [[x - 1, y - 1], [x, y - 1]], west: [[x, y - 1], [x, y]], east: [[x - 1, y], [x - 1, y - 1]] }[goes];
      if (!map.isOpen(near[0], near[1]) || !map.isOpen(other[0], other[1])) continue;
      const look = lookAt(near[0], near[1]);
      walls.push({
        facing: goes, x: near[0], y: near[1], start: -thick, length: 2 * thick, height: Math.min(look.height, lookAt(other[0], other[1]).height), look, ways: [], narrow: true,
        meets: { left: false, right: false }, turns: { left: true, right: true }, backing: [Math.max(0, thick - 1)], place: placeOn(goes, near[0], near[1], -thick, thick),
      });
    }
  }

  // Jambs with a surface of their own: the posts at both ends of a door, all the way up, and the wall over it.
  for (const { at, side } of plan.doors) {
    if (map.edge(at[0], at[1], side) !== 'door') continue;
    const both = [{ x: at[0], y: at[1], facing: side }, { x: stepFrom(...at, side)[0], y: stepFrom(...at, side)[1], facing: turned(side, 2) }];
    const jamb = both.map(({ x, y }) => lookAt(x, y).jamb).find(Boolean);
    if (!jamb) continue;
    const slot = palette.slot(jamb);
    for (const { x, y, facing } of both) {
      const place = placeOn(facing, x, y, 0, 0);
      for (let right = -thick; right < r + thick; right += 1) {
        for (let out = 0; out < thick; out += 1) {
          const [cubeX, , cubeZ] = place(right, 0, out);
          const cell = [Math.floor((cubeX - margin) / r), Math.floor((cubeZ - margin) / r)] as const;
          if (!map.isOpen(...cell)) continue;
          const beside = right < 0 || right >= r;
          const from = right < thick || right >= r - thick ? 0 : doorHead(lookAt(x, y));
          for (let up = from; up < lookAt(...cell).height; up += 1) {
            // A post stands into the cells beside the door only where they have a wall there.
            if (!beside || grid.get(cubeX, margin + up, cubeZ)) grid.set(cubeX, margin + up, cubeZ, slot);
          }
        }
      }
    }
  }

  const lamps: SceneLamp[] = [];
  for (const wall of walls) {
    const { style, wall: own } = wall.look;
    const slot = palette.slot(own);
    // Over its ways the wall comes forward to the face beside them, so that both are one.
    for (const way of wall.ways) {
      for (let column = way.from; column < way.to; column += 1) {
        for (let up = way.head; up < wall.height; up += 1) {
          for (let out = -thick; out < 0; out += 1) {
            const [x, y, z] = wall.place(column, up, out);
            if (!grid.get(x, y, z)) grid.set(x, y, z, slot);
          }
        }
      }
      if (!way.door) continue;
      // Its jambs.
      for (const column of [...Array(thick).keys()].flatMap((one) => [way.from - 1 - one, way.to + one])) {
        for (let up = 0; up < way.head; up += 1) {
          for (let out = -thick; out < 0; out += 1) {
            const [x, y, z] = wall.place(column, up, out);
            if (!grid.get(x, y, z)) grid.set(x, y, z, slot);
          }
        }
      }
    }
    if (!style) continue;
    const on: LayOn = {
      grid, palette, place: wall.place, surfaceOf: (role) => surfaceOfRole(kit, style, role, own),
      backing: (column) => wall.backing[Math.max(0, Math.min(wall.backing.length - 1, Math.floor((column + wall.start) / r)))],
    };
    const laid = dressWall(kit, style, { ...wall, seed: placeSeed(seed, wall.x, wall.y, FACINGS.indexOf(wall.facing)) });
    for (const one of laid) {
      layPiece(one, on, wall.ways);
      lamps.push(...lampsOf(one, wall.place).filter(() => !one.stopsAtWays));
    }
  }

  // Each door hangs between the two faces of its wall.
  for (const { at: [x, y], side } of plan.doors) {
    if (!map.isOpen(x, y)) continue;
    const look = lookAt(x, y);
    const [wide, high] = [r - 2 * thick, doorHead(look)];
    const leafId = look.style?.doorway?.leaf;
    const leaf = leafId ? pieces.get(leafId) : undefined;
    const own = look.door ?? look.wall;
    const face = placeOn(side, x, y, thick, thick);
    // Open, it stands along the wall to its left, a cube off it.
    const swung = options.open;
    const front: LayOn['place'] = swung ? (right, up, out) => face(thick + 1 - out, up, right + 1) : face;
    const back: LayOn['place'] = swung ? (right, up, out) => face(1 - thick + 1 + out - 1, up, wide - right) : (right, up, out) => face(wide - 1 - right, up, -2 * thick - 1 - out);
    const slot = palette.slot(own);
    for (let right = 0; right < wide; right += 1) {
      for (let up = 0; up < high; up += 1) for (let deep = 1; deep <= 2 * thick; deep += 1) grid.set(...front(right, up, -deep), slot);
    }
    if (!leaf?.fits(wide, high)) continue;
    const on = { grid, palette, surfaceOf: (role: string) => surfaceOfRole(kit, look.style, role, own), backing: () => 0 };
    const laid: Laid = { piece: leaf, left: 0, low: 0, width: wide, height: high };
    layPiece(laid, { ...on, place: front });
    if (!swung) layPiece(laid, { ...on, place: back });
  }

  const seen = new Set<string>();
  for (const [startX, startY] of cells) {
    if (seen.has(`${startX},${startY}`)) continue;
    // Cells of one look with nothing closed between them are a room, and its patterns have their middle on its middle.
    const look = lookAt(startX, startY);
    const room: [number, number][] = [[startX, startY]];
    seen.add(`${startX},${startY}`);
    for (const [x, y] of room) {
      for (const facing of FACINGS) {
        const [nx, ny] = stepFrom(x, y, facing);
        if (seen.has(`${nx},${ny}`) || closed(x, y, facing) || lookAt(nx, ny).style !== look.style || lookAt(nx, ny).height !== look.height) continue;
        seen.add(`${nx},${ny}`);
        room.push([nx, ny]);
      }
    }
    const middle = [0, 1].map((axis) => Math.trunc((Math.min(...room.map((cell) => cell[axis])) + Math.max(...room.map((cell) => cell[axis]))) / 2));
    const { style } = look;
    if (!style) continue;
    for (const [x, y] of room) {
      const lay = (tiles: StyleSpec['floor'], question: number, own: string, level: number, out: 1 | -1) => {
        const piece = dressTile(kit, tiles, x - middle[0], y - middle[1], tileChance(seed + question, x, y));
        if (!piece) return;
        const place: LayOn['place'] = (right, up, away) => [margin + x * r + right, level + out * away, margin + (y + 1) * r - 1 - up];
        // Only where the floor is bare: not under a wall, a post or a door.
        const bare = (cube: Size3, under: Size3) => !grid.get(...cube) && grid.get(...under) > 0;
        const free = new Set<number>();
        for (let up = 0; up < r; up += 1) for (let right = 0; right < r; right += 1) if (bare(place(right, up, 0), place(right, up, -1))) free.add(up * r + right);
        const laid: Laid = { piece, left: 0, low: 0, width: r, height: r };
        for (let up = 0; up < Math.min(r, piece.height); up += 1) {
          for (let right = 0; right < Math.min(r, piece.width); right += 1) {
            if (!free.has(up * r + right)) continue;
            for (const layer of piece.at(right, up, r, r)) {
              const slot = layer.surface === undefined ? 0 : palette.slot(surfaceOfRole(kit, style, layer.surface, own));
              for (let away = Math.max(layer.from, 1 - margin); away < layer.to; away += 1) grid.set(...place(right, up, away), slot);
            }
          }
        }
        lamps.push(...lampsOf(laid, place));
      };
      lay(style.floor, 0, look.floor, margin, 1);
      if (options.ceiling) lay(style.ceiling, 1, look.ceiling, margin + look.height - 1, -1);
    }
  }
  if (options.worn ?? true) wearEdges(grid, palette, set);
  return {
    grid,
    surfaces: palette.names,
    cubeMetres: (options.cellMetres ?? CELL_METRES) / r,
    lamps: lamps.map((lamp) => ({ ...lamp, range: (lamp.range / CELL_METRES) * (options.cellMetres ?? CELL_METRES) })),
    focus: [grid.size[0] / 2, margin, grid.size[2] / 2],
    large: true,
    view: { azimuthDeg: 24, pitchDeg: 52 },
    resolution: r,
    corner: [margin, margin, margin],
  };
}

/** What the wall on a side of a cell looks like: rock of a style of its own, such as a pillar, shows that to the rooms about it. */
function ownOf(map: PlanMap, x: number, y: number, facing: Facing, lookAt: (x: number, y: number) => ZoneLook): ZoneLook {
  const [nx, ny] = stepFrom(x, y, facing);
  return map.zone(nx, ny) !== '#' && !map.isOpen(nx, ny) ? lookAt(nx, ny) : lookAt(x, y);
}

function placeSeed(seed: number, x: number, y: number, side: number): number {
  return (Math.imul(seed + 1, 7919) ^ Math.imul(x + 1, 104729) ^ Math.imul(y + 1, 1299709) ^ Math.imul(side + 1, 15485863)) >>> 0;
}

/** The middle of a cell at a height over its floor, in cubes from the scene's corner. */
export function cellMiddle(scene: RoomScene, x: number, y: number, up = 0): Size3 {
  return [scene.corner[0] + (x + 0.5) * scene.resolution, scene.corner[1] + up, scene.corner[2] + (y + 0.5) * scene.resolution];
}

/**
 * From where a cell is seen over the walls, in degrees, and how many cubes away that is above them all: as nearly from
 * where one looks to a side, half from above, as nothing stands in between.
 */
export function viewOfCell(scene: RoomScene, x: number, y: number, side: Facing): { azimuthDeg: number; pitchDeg: number; away: number } {
  const { size, cells } = scene.grid;
  const ahead = -FACINGS.indexOf(side) * 90;
  const spread = scene.resolution * 0.3;
  const clear = (azimuthDeg: number, pitchDeg: number): boolean => {
    const [azimuth, pitch] = [(azimuthDeg * Math.PI) / 180, (pitchDeg * Math.PI) / 180];
    const step = [Math.sin(azimuth) * Math.cos(pitch), Math.sin(pitch), Math.cos(azimuth) * Math.cos(pitch)];
    return [[0, 0], [spread, 0], [-spread, 0], [0, spread], [0, -spread]].every(([east, south]) => {
      const at = cellMiddle(scene, x, y, 2);
      at[0] += east;
      at[2] += south;
      for (; at[1] < size[1]; at.forEach((edge, axis) => (at[axis] = edge + step[axis]))) {
        const [i, j, k] = at.map(Math.floor);
        if (i < 0 || k < 0 || i >= size[0] || k >= size[2]) return true;
        if (cells[i + size[0] * (j + size[1] * k)]) return false;
      }
      return true;
    });
  };
  const views = [50, 58, 66, 74].flatMap((pitchDeg) => [24, -24, 8, -8, 40, -40].map((off) => ({ azimuthDeg: ahead + off, pitchDeg })));
  const view = views.find(({ azimuthDeg, pitchDeg }) => clear(azimuthDeg, pitchDeg)) ?? { azimuthDeg: ahead + 24, pitchDeg: 80 };
  return { ...view, away: (size[1] - scene.corner[1] + scene.resolution * 1.5) / Math.sin((view.pitchDeg * Math.PI) / 180) };
}
