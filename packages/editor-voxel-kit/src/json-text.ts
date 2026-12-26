/**
 * Edits to a JSON file's text that leave every byte they do not name as it was. Kit files are laid out by hand (one
 * legend mark to a line, short objects on one), and a parse and a print would rewrite all of it.
 */

export type JsonPath = readonly (string | number)[];

export interface JsonEntry {
  key: string;
  keyStart: number;
  keyEnd: number;
  value: JsonNode;
}

export interface JsonNode {
  type: 'object' | 'array' | 'scalar';
  start: number;
  end: number;
  entries?: JsonEntry[];
  items?: JsonNode[];
}

/** Where everything in a JSON text stands. Throws with the line and column of what is not JSON. */
export function parseJsonText(text: string): JsonNode {
  let at = text.charCodeAt(0) === 0xfeff ? 1 : 0;

  function fail(message: string): never {
    const before = text.slice(0, at).split('\n');
    throw new SyntaxError(`${message} at line ${before.length}, column ${before[before.length - 1].length + 1}`);
  }
  function space(): void {
    while (at < text.length && ' \t\r\n'.includes(text[at])) at += 1;
  }
  function string(): string {
    if (text[at] !== '"') fail('expected a string');
    const from = at;
    at += 1;
    while (at < text.length && text[at] !== '"') at += text[at] === '\\' ? 2 : 1;
    if (at >= text.length) fail('a string is not closed');
    at += 1;
    try {
      return JSON.parse(text.slice(from, at)) as string;
    } catch {
      at = from;
      return fail('a string has a character JSON does not allow');
    }
  }
  function value(): JsonNode {
    space();
    const start = at;
    const open = text[at];
    if (open === '{') {
      const entries: JsonEntry[] = [];
      at += 1;
      space();
      if (text[at] === '}') {
        at += 1;
        return { type: 'object', start, end: at, entries };
      }
      for (;;) {
        space();
        const keyStart = at;
        const key = string();
        const keyEnd = at;
        space();
        if (text[at] !== ':') fail("expected ':'");
        at += 1;
        entries.push({ key, keyStart, keyEnd, value: value() });
        space();
        const next = text[at];
        if (next !== ',' && next !== '}') fail("expected ',' or '}'");
        at += 1;
        if (next === '}') return { type: 'object', start, end: at, entries };
      }
    }
    if (open === '[') {
      const items: JsonNode[] = [];
      at += 1;
      space();
      if (text[at] === ']') {
        at += 1;
        return { type: 'array', start, end: at, items };
      }
      for (;;) {
        items.push(value());
        space();
        const next = text[at];
        if (next !== ',' && next !== ']') fail("expected ',' or ']'");
        at += 1;
        if (next === ']') return { type: 'array', start, end: at, items };
      }
    }
    if (open === '"') {
      string();
      return { type: 'scalar', start, end: at };
    }
    const scalar = /^(?:-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/.exec(text.slice(at, at + 64));
    if (!scalar) fail(at >= text.length ? 'the text ends early' : `unexpected '${text[at]}'`);
    at += scalar[0].length;
    return { type: 'scalar', start, end: at };
  }

  const root = value();
  space();
  if (at < text.length) fail('unexpected text after the end');
  return root;
}

/** The node at a path, or null where nothing is. */
export function nodeAt(root: JsonNode, path: JsonPath): JsonNode | null {
  let node: JsonNode | undefined = root;
  for (const step of path) {
    node = typeof step === 'number' ? node.items?.[step] : node.entries?.find((entry) => entry.key === step)?.value;
    if (!node) return null;
  }
  return node;
}

function lineIndent(text: string, at: number): string {
  const line = text.lastIndexOf('\n', at - 1) + 1;
  return /^[ \t]*/.exec(text.slice(line, at))![0];
}

function newlineOf(text: string): string {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

/** The indent one level adds in this file, two spaces where it has none to go by. */
function indentUnit(text: string): string {
  return /\n([ \t]+)\S/.exec(text)?.[1] ?? '  ';
}

/** Lists of names, which read best on one line; other lists of text are rows of a drawing. */
const NAMES = new Set(['tags', 'extends', 'marks', 'files']);

/** A value as text. `indent` is what stands before the line it begins on; arrays of text go one row to a line. */
export function printJson(value: unknown, indent: string, unit = '  ', newline = '\n'): string {
  const inner = indent + unit;
  if (Array.isArray(value)) {
    if (!value.length) return '[]';
    if (value.every((item) => typeof item === 'number')) return `[${value.join(', ')}]`;
    const items = value.map((item) =>
      // A layer of a legend reads best on one line, as the files have them.
      isFlat(item) ? printFlat(item) : printJson(item, inner, unit, newline),
    );
    return `[${newline}${items.map((item) => inner + item).join(`,${newline}`)}${newline}${indent}]`;
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value).filter(([, item]) => item !== undefined);
    if (!entries.length) return '{}';
    const lines = entries.map(([key, item]) => `${inner}${JSON.stringify(key)}: ${NAMES.has(key) ? printFlat(item) : printJson(item, inner, unit, newline)}`);
    return `{${newline}${lines.join(`,${newline}`)}${newline}${indent}}`;
  }
  return JSON.stringify(value);
}

const isScalar = (value: unknown): boolean => !value || typeof value !== 'object';
const isPoint = (value: unknown): boolean => Array.isArray(value) && value.every((item) => typeof item === 'number');

/** Whether a value reads best on one line: a layer of a legend, a box of a prop with its corners. */
function isFlat(value: unknown): boolean {
  if (isScalar(value)) return true;
  return Object.values(value as object).every(
    (item) => isScalar(item) || isPoint(item) || (!Array.isArray(item) && !Array.isArray(value) && Object.values(item as object).every((one) => isScalar(one) || isPoint(one))),
  );
}

/** A value on one line, spaced as the kit files are. */
export function printFlat(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(printFlat).join(', ')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value).filter(([, item]) => item !== undefined);
    return entries.length ? `{${entries.map(([key, item]) => `${JSON.stringify(key)}: ${printFlat(item)}`).join(', ')}}` : '{}';
  }
  return JSON.stringify(value);
}

export interface SetOptions {
  /** Where the key is new, it goes before this one if that is there, and last otherwise. */
  before?: string;
  /** Write the value on one line. */
  flat?: boolean;
}

/** The text with `value` at `path`, whose parent is there. A value that is already the same leaves the text alone. */
export function setJson(text: string, path: JsonPath, value: unknown, options: SetOptions = {}): string {
  const root = parseJsonText(text);
  const print = (indent: string) =>
    options.flat ? printFlat(value) : printJson(value, indent, indentUnit(text), newlineOf(text));
  const there = nodeAt(root, path);
  if (there) {
    const was = JSON.parse(text.slice(there.start, there.end)) as unknown;
    if (JSON.stringify(was) === JSON.stringify(value)) return text;
    return text.slice(0, there.start) + print(lineIndent(text, there.start)) + text.slice(there.end);
  }
  const key = path[path.length - 1];
  const parent = nodeAt(root, path.slice(0, -1));
  if (!parent?.entries || typeof key !== 'string') throw new Error(`nothing at ${path.slice(0, -1).join('.')} takes "${key}"`);
  const name = `${JSON.stringify(key)}: `;
  const newline = newlineOf(text);
  if (!parent.entries.length) {
    const outer = lineIndent(text, parent.start);
    const inner = outer + indentUnit(text);
    const filled = options.flat ? `{${name}${print(inner)}}` : `{${newline}${inner}${name}${print(inner)}${newline}${outer}}`;
    return text.slice(0, parent.start) + filled + text.slice(parent.end);
  }
  const next = options.before === undefined ? undefined : parent.entries.find((entry) => entry.key === options.before);
  const beside = next ?? parent.entries[parent.entries.length - 1];
  const previousEnd = Math.max(
    parent.start + 1,
    ...parent.entries.filter((entry) => entry.keyStart < beside.keyStart).map((entry) => entry.value.end),
  );
  const ownLine = text.slice(previousEnd, beside.keyStart).includes('\n');
  const indent = lineIndent(text, beside.keyStart);
  const gap = ownLine ? newline + indent : ' ';
  if (next) return text.slice(0, next.keyStart) + name + print(indent) + ',' + gap + text.slice(next.keyStart);
  return text.slice(0, beside.value.end) + ',' + gap + name + print(indent) + text.slice(beside.value.end);
}

/** The text without the entry at `path`, or as it was where there is none. */
export function removeJson(text: string, path: JsonPath): string {
  const parent = nodeAt(parseJsonText(text), path.slice(0, -1));
  const entries = parent?.entries;
  const index = entries?.findIndex((entry) => entry.key === path[path.length - 1]) ?? -1;
  if (!parent || !entries || index < 0) return text;
  if (entries.length === 1) return `${text.slice(0, parent.start)}{}${text.slice(parent.end)}`;
  if (index < entries.length - 1) {
    return text.slice(0, entries[index].keyStart) + text.slice(entries[index + 1].keyStart);
  }
  return text.slice(0, entries[index - 1].value.end) + text.slice(entries[index].value.end);
}

/** The text with the key at `path` under another name, where it stood. */
export function renameJsonKey(text: string, path: JsonPath, name: string): string {
  const parent = nodeAt(parseJsonText(text), path.slice(0, -1));
  const entry = parent?.entries?.find((one) => one.key === path[path.length - 1]);
  if (!entry) throw new Error(`nothing at ${path.join('.')}`);
  return text.slice(0, entry.keyStart) + JSON.stringify(name) + text.slice(entry.keyEnd);
}

/**
 * The text with a list at `path` made of `items`. What the two lists have in common at their start and their end keeps
 * its text, so adding or changing one of many touches only that one.
 */
export function setJsonList(text: string, path: JsonPath, items: readonly unknown[], options: { flat?: boolean } = {}): string {
  const there = nodeAt(parseJsonText(text), path);
  if (!there?.items?.length || !items.length) return setJson(text, path, items);
  const nodes = there.items;
  const was = nodes.map((node) => JSON.stringify(JSON.parse(text.slice(node.start, node.end))));
  const now = items.map((item) => JSON.stringify(item));
  let head = 0;
  while (head < Math.min(was.length, now.length) && was[head] === now[head]) head += 1;
  let tail = 0;
  while (tail < Math.min(was.length, now.length) - head && was[was.length - 1 - tail] === now[now.length - 1 - tail]) tail += 1;
  const [oldEnd, newEnd] = [was.length - tail, now.length - tail];
  if (head === oldEnd && head === newEnd) return text;
  const newline = newlineOf(text);
  const ownLine = text.slice(there.start, nodes[0].start).includes('\n');
  const indent = lineIndent(text, nodes[0].start);
  const gap = ownLine ? `,${newline}${indent}` : ', ';
  const middle = items.slice(head, newEnd).map((item) => (options.flat || isFlat(item) ? printFlat(item) : printJson(item, indent, indentUnit(text), newline)));
  if (head === newEnd) {
    // Only taken away, with the comma on the side where something stays.
    return head ? text.slice(0, nodes[head - 1].end) + text.slice(nodes[oldEnd - 1].end) : text.slice(0, nodes[0].start) + text.slice(nodes[oldEnd].start);
  }
  if (head === oldEnd) {
    // Only added.
    if (!head) return text.slice(0, nodes[0].start) + middle.join(gap) + gap + text.slice(nodes[0].start);
    return text.slice(0, nodes[head - 1].end) + gap + middle.join(gap) + text.slice(nodes[head - 1].end);
  }
  return text.slice(0, nodes[head].start) + middle.join(gap) + text.slice(nodes[oldEnd - 1].end);
}
