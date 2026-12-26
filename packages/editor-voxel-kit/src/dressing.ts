/**
 * Which pieces of a kit go where on one straight wall, by a style's rules: as `RustyTales.Core/Campaigns/VoxelDressing.cs`
 * dresses it, without what needs a whole area (corners, floors at several heights, pieces placed by hand).
 */
import type { StyleSpec, TilesSpec, VoxelKitSpec } from './model.js';
import { DEFAULT_RESOLUTION } from './model.js';
import { VoxelPiece } from './piece.js';

/** A way through the wall, `head` rows high. */
export interface Way {
  from: number;
  to: number;
  head: number;
  /** Whether a door hangs in it, whose jambs end the bands; false for one that is merely open. */
  door?: boolean;
}

/** A piece laid on the wall: which of its columns and rows it covers, in cubes from its lower left. */
export interface Laid {
  piece: VoxelPiece;
  left: number;
  low: number;
  width: number;
  height: number;
  /** It ends at the ways through the wall. */
  stopsAtWays?: boolean;
  /** Its columns run from the right. */
  mirrored?: boolean;
  /** What stands out of the wall goes on round the wall's end. */
  turnsLeft?: boolean;
  turnsRight?: boolean;
}

/** Which ends of a wall something is true of. */
export interface Ends {
  left: boolean;
  right: boolean;
}

export interface WallPlan {
  length: number;
  height: number;
  ways: Way[];
  /** Where the wall ends at another wall, so that a post stands there. */
  meets?: Ends;
  /** Where the room goes on round the wall's end, so that an edge covers it and the bands turn the corner. */
  turns?: Ends;
  /** The end of a thin wall that stops in a room: only bands and edges go on it. */
  narrow?: boolean;
  /** Another seed is another choice of panels and inserts. */
  seed?: number;
}

interface Field {
  low: number;
  high: number;
  over?: string;
  under?: string;
}

interface Place {
  from: number;
  to: number;
  field: Field;
}

const INSERT_COUNT = 1;
const INSERT_PLACE = 2;
const INSERT_FIELD = 3;
const PANEL_CHOICE = 4;
const TILE_CHOICE = 5;

/** A number from 0 up to 1 that belongs to one question about one place. */
function chanceOf(seed: number, question: number, a = 0, b = 0): number {
  let h = Math.imul(seed + 1, 0x9e3779b1) ^ Math.imul(a, 0x85ebca77) ^ Math.imul(b, 0xc2b2ae3d) ^ Math.imul(question, 0x27d4eb2f);
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
  h = Math.imul(h ^ (h >>> 12), 0x297a2d39);
  return ((h ^ (h >>> 15)) >>> 0) / 0x100000000;
}

function pick<T extends { weight?: number }>(choices: readonly T[], chance: number): T | undefined {
  let left = chance * choices.reduce((sum, choice) => sum + (choice.weight ?? 1), 0);
  for (const choice of choices) {
    left -= choice.weight ?? 1;
    if (left < 0) return choice;
  }
  return choices[choices.length - 1];
}

/** The pieces a style lays on a wall, in the order they are laid: later ones over earlier ones. */
export function dressWall(kit: VoxelKitSpec, style: StyleSpec, wall: WallPlan): Laid[] {
  const resolution = kit.resolution ?? DEFAULT_RESOLUTION;
  const seed = wall.seed ?? 0;
  const laid: Laid[] = [];
  const read = new Map<string, VoxelPiece | null>();
  const pieceOf = (id: string | undefined): VoxelPiece | null => {
    if (id === undefined) return null;
    let piece = read.get(id);
    if (piece === undefined) {
      const spec = kit.pieces[id];
      piece = spec?.rows.length ? new VoxelPiece(id, spec) : null;
      read.set(id, piece);
    }
    return piece;
  };

  const bands: { id: string; piece: VoxelPiece; low: number }[] = [];
  for (const band of style.bands ?? []) {
    const piece = pieceOf(band.piece);
    if (!piece) continue;
    const at = band.at ?? 0;
    const low = at < 0 ? wall.height + at : at;
    const high = low + piece.height;
    const free = !bands.some((other) => low < other.low + other.piece.height && high > other.low);
    if (low >= 0 && high <= wall.height && free) bands.push({ id: band.id, piece, low });
  }
  bands.sort((a, b) => a.low - b.low);
  const fields: Field[] = [];
  let from = 0;
  let below: string | undefined;
  for (const band of bands) {
    if (band.low > from) fields.push({ low: from, high: band.low, over: below, under: band.id });
    from = band.low + band.piece.height;
    below = band.id;
  }
  if (from < wall.height) fields.push({ low: from, high: wall.height, over: below });

  // A band that has no room here bounds nothing: what belongs over or under it goes wherever there is room.
  const missing = new Set((style.bands ?? []).map((band) => band.id).filter((id) => !bands.some((band) => band.id === id)));
  const belongs = (field: Field, rule: { over?: string; under?: string }) =>
    (rule.over === undefined || rule.over === field.over || missing.has(rule.over)) &&
    (rule.under === undefined || rule.under === field.under || missing.has(rule.under));

  const frames: Laid[] = [];
  const framePiece = pieceOf(style.doorway?.frame);
  if (framePiece) {
    let taken = 0;
    wall.ways.forEach((way, index) => {
      const left = way.from - framePiece.columns.first;
      const width = way.to - way.from + framePiece.width - framePiece.columns.count;
      const height = way.head + framePiece.height - framePiece.rows.first - framePiece.rows.count;
      const free = wall.ways[index + 1]?.from ?? wall.length;
      if (left >= taken && left + width <= free && height <= wall.height) {
        frames.push({ piece: framePiece, left, low: 0, width, height });
        taken = left + width;
      } else {
        taken = way.to;
      }
    });
  }
  const lip = pieceOf(style.doorway?.lip);
  const lipOver = (way: Way): number =>
    !lip || frames.some((frame) => frame.left <= way.from && frame.left + frame.width >= way.to)
      ? 0
      : Math.min(lip.height, wall.height - way.head);

  const gone = [
    ...wall.ways.map((way) => ({ ...way, head: way.head + lipOver(way) })),
    ...frames.map((frame) => ({ from: frame.left, to: frame.left + frame.width, head: frame.height })),
  ].sort((a, b) => a.from - b.from || b.to - a.to);
  const { places, ribs, solid } = wall.narrow
    ? { places: [], ribs: [], solid: 0 }
    : placesOn(wall, style, fields, gone, pieceOf(style.rib)?.width ?? 0, resolution);

  const panels = (style.panels ?? []).flatMap((panel) => {
    const piece = pieceOf(panel.piece);
    return piece ? [{ ...panel, laid: piece }] : [];
  });
  const panelWidth = style.panel_width ?? panels[0]?.laid.width ?? resolution;
  for (const place of places) {
    const wide = place.to - place.from;
    if (!panels.length || wide <= 0) continue;
    const count = Math.max(1, Math.round(wide / panelWidth));
    for (let i = 0; i < count; i += 1) {
      const left = place.from + Math.trunc((wide * i) / count);
      const width = place.from + Math.trunc((wide * (i + 1)) / count) - left;
      const height = place.field.high - place.field.low;
      const fitting = panels.filter((panel) => belongs(place.field, panel) && panel.laid.fits(width, height));
      const chosen = pick(fitting, chanceOf(seed, PANEL_CHOICE, left, place.field.low));
      if (chosen) laid.push({ piece: chosen.laid, left, low: place.field.low, width, height });
    }
  }

  const taken: Place[] = [];
  (style.inserts ?? []).forEach((insert, rule) => {
    const piece = pieceOf(insert.piece);
    if (!piece) return;
    const free = (style.bay ?? 0) > 0 ? places : places.flatMap((place) => split(place, Math.max(resolution, piece.width)));
    const share = solid / resolution / insert.every;
    const count = Math.trunc(share) + (chanceOf(seed, INSERT_COUNT, rule) < share % 1 ? 1 : 0);
    for (let i = 0; i < count; i += 1) {
      const want = ((i + 0.25 + 0.5 * chanceOf(seed, INSERT_PLACE, rule, i)) * wall.length) / count;
      const fitting = free.filter((place) => {
        const [wide, high] = [place.to - place.from, place.field.high - place.field.low];
        const [width, height] = [piece.widthIn(wide), piece.heightIn(high)];
        return (
          !taken.some((other) => meet(place, other)) &&
          belongs(place.field, insert) &&
          piece.fits(width, height) &&
          width <= wide &&
          height <= high
        );
      });
      const away = (place: Place) => Math.abs(Math.trunc((place.from + place.to) / 2) - want);
      const tie = (place: Place) => chanceOf(seed, INSERT_FIELD, rule, place.field.low * 1000 + i);
      const place = fitting.sort((a, b) => away(a) - away(b) || tie(a) - tie(b))[0];
      if (!place) break;
      taken.push(place);
      const [wide, high] = [place.to - place.from, place.field.high - place.field.low];
      const [width, height] = [piece.widthIn(wide), piece.heightIn(high)];
      const above = high - height;
      const low = place.field.low + (insert.stand === 'bottom' ? 0 : insert.stand === 'top' ? above : Math.trunc(above / 2));
      laid.push({ piece, left: place.from + Math.trunc((wide - width) / 2), low, width, height });
    }
  });

  for (const { piece, low } of bands) {
    laid.push({ piece, left: 0, low, width: wall.length, height: piece.height, stopsAtWays: true, turnsLeft: wall.turns?.left, turnsRight: wall.turns?.right });
  }
  const rib = pieceOf(style.rib);
  if (rib?.fits(rib.width, wall.height)) {
    for (const middle of ribs) {
      laid.push({ piece: rib, left: middle - Math.trunc(rib.width / 2), low: 0, width: rib.width, height: wall.height });
    }
  }
  const isOpen = (column: number) => wall.ways.some((way) => column >= way.from && column < way.to);
  const atEnds = (id: string | undefined, ends: Ends | undefined, turning: boolean) => {
    const piece = pieceOf(id);
    if (!piece || !ends || !piece.fits(piece.width, wall.height) || piece.width > wall.length) return;
    const end = { piece, low: 0, width: piece.width, height: wall.height };
    if (ends.left && !isOpen(0)) laid.push({ ...end, left: 0, turnsLeft: turning });
    if (ends.right && !isOpen(wall.length - 1)) laid.push({ ...end, left: wall.length - piece.width, mirrored: true, turnsRight: turning });
  };
  atEnds(style.post, wall.meets, false);
  atEnds(style.edge, wall.turns, true);
  for (const way of wall.ways) {
    const height = lipOver(way);
    if (!lip || height <= 0) continue;
    laid.push({
      piece: lip,
      left: way.from,
      low: way.head,
      width: way.to - way.from,
      height,
      turnsLeft: wall.turns?.left && way.from === 0,
      turnsRight: wall.turns?.right && way.to === wall.length,
    });
  }
  laid.push(...frames);
  return laid;
}

/** The wall between its ways in bays, each bay's fields as places, and what of a field is left over a way. */
function placesOn(
  wall: WallPlan,
  style: StyleSpec,
  fields: Field[],
  gone: Way[],
  ribWide: number,
  resolution: number,
): { places: Place[]; ribs: number[]; solid: number } {
  const places: Place[] = [];
  const ribs: number[] = [];
  let solid = 0;
  const spans: Way[] = [];
  for (const span of gone) {
    const last = spans[spans.length - 1];
    if (last && span.from < last.to) {
      // A way lies inside its own frame.
      last.to = Math.max(last.to, span.to);
      last.head = Math.max(last.head, span.head);
    } else {
      spans.push({ ...span });
    }
  }
  const half = Math.trunc(ribWide / 2);
  const part = (from: number, to: number) => {
    const wide = to - from;
    if (wide <= 0) return;
    solid += wide;
    const bays = style.bay ? Math.max(1, Math.round(wide / (style.bay * resolution))) : 1;
    for (let bay = 0; bay < bays; bay += 1) {
      let left = from + Math.trunc((wide * bay) / bays);
      let right = from + Math.trunc((wide * (bay + 1)) / bays);
      if (bay > 0) {
        ribs.push(left);
        left += ribWide - half;
      }
      if (bay < bays - 1) right -= half;
      for (const field of fields) places.push({ from: left, to: right, field });
    }
  };
  let at = 0;
  for (const span of spans) {
    part(at, span.from);
    for (const field of fields) {
      if (field.high > span.head) {
        places.push({ from: span.from, to: span.to, field: { ...field, low: Math.max(field.low, span.head) } });
      }
    }
    at = span.to;
  }
  part(at, wall.length);
  return { places, ribs, solid };
}

function meet(a: Place, b: Place): boolean {
  return a.from < b.to && b.from < a.to && a.field.low < b.field.high && b.field.low < a.field.high;
}

function split(place: Place, width: number): Place[] {
  const wide = place.to - place.from;
  const count = Math.max(1, Math.trunc(wide / width));
  return Array.from({ length: count }, (_, i) => ({
    ...place,
    from: place.from + Math.trunc((wide * i) / count),
    to: place.from + Math.trunc((wide * (i + 1)) / count),
  }));
}

/** The piece of a pattern on the cell so many cells east and south of the middle of its room. */
export function dressTile(kit: VoxelKitSpec, tiles: TilesSpec | undefined, east: number, south: number, chance: number): VoxelPiece | null {
  if (!tiles?.rows.length) return null;
  const wrap = (at: number, size: number) => ((at % size) + size) % size;
  const row = tiles.rows[wrap(south + Math.trunc(tiles.rows.length / 2), tiles.rows.length)];
  if (!row) return null;
  const chosen = pick(tiles.tiles[row[wrap(east + Math.trunc(row.length / 2), row.length)]] ?? [], chance);
  const spec = chosen && kit.pieces[chosen.piece];
  return spec?.rows.length ? new VoxelPiece(chosen!.piece, spec) : null;
}

/** What decides which tile of several lies on a cell. */
export const tileChance = (seed: number, x: number, y: number): number => chanceOf(seed, TILE_CHOICE, x, y);

/** The piece on each cell of a floor or a ceiling `across` by `away` cells, its pattern's middle on the middle. */
export function dressTiles(
  kit: VoxelKitSpec,
  tiles: TilesSpec | undefined,
  across: number,
  away: number,
  seed = 0,
): (VoxelPiece | null)[][] {
  return Array.from({ length: away }, (_, y) =>
    Array.from({ length: across }, (_unused, x) =>
      dressTile(kit, tiles, x - Math.trunc((across - 1) / 2), y - Math.trunc((away - 1) / 2), tileChance(seed, x, y)),
    ),
  );
}
