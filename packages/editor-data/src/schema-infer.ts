import type { DataFieldHint, DataFieldWidget, FieldDescriptor } from './types.js';

const UNIT_SUFFIXES: Array<[RegExp, string]> = [
  [/Metres$|Meters$|_metres$|_meters$|_m$/i, 'm'],
  [/Kilometres$|Kilometers$|Km$|_km$/i, 'km'],
  [/Millimetres$|Millimeters$|Mm$|_mm$/i, 'mm'],
  [/Milliseconds$|Ms$|_ms$/i, 'ms'],
  [/Seconds$|Sec$|_sec$|_s$/i, 's'],
  [/Minutes$|Min$|_min$/i, 'min'],
  [/Hours$|_hours$|_hr$/i, 'h'],
  [/Degrees$|Deg$|_deg$/i, '°'],
  [/Radians$|Rad$|_rad$/i, 'rad'],
  [/Percent$|Pct$|_pct$/i, '%'],
  [/Kilograms$|Kg$|_kg$/i, 'kg'],
];

/** Infers a compact display unit from conventional field name suffixes (e.g. `speedMetres` -> `m`). */
export function inferUnitFromName(fieldName: string): string | undefined {
  const leaf = fieldName.includes('.') ? fieldName.slice(fieldName.lastIndexOf('.') + 1) : fieldName;
  if (leaf.length < 3) return undefined;
  for (const [re, unit] of UNIT_SUFFIXES) {
    if (re.test(leaf)) return unit;
  }
  return undefined;
}

/** Converts camelCase / snake_case / kebab-case field keys into readable Unity-style labels. */
export function formatFieldLabel(key: string): string {
  const leaf = key.includes('.') ? key.slice(key.lastIndexOf('.') + 1) : key;
  if (!leaf) return key;
  const spaced = leaf
    .replace(/[_-]+/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .trim();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

export function isHexColorString(v: unknown): boolean {
  return typeof v === 'string' && /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(v.trim());
}

export function inferFieldWidget(key: string, value: unknown, hint?: DataFieldHint): DataFieldWidget {
  if (hint?.widget) return hint.widget;
  if (hint?.drawer) return 'drawer';
  if (hint?.options && hint.options.length > 0) return 'select';
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'number') {
    if (hint?.min !== undefined && hint?.max !== undefined) return 'slider';
    return 'number';
  }
  if (typeof value === 'string') {
    if (isHexColorString(value)) return 'color';
    if (value.includes('\n') || value.length > 90) return 'multiline';
    return 'text';
  }
  if (Array.isArray(value)) {
    if (value.length > 0 && value.every((x) => typeof x === 'string') && /(tag|flag|biome|season|habitat|role|label)s?$/i.test(key)) {
      return 'tags';
    }
    return 'array';
  }
  if (value !== null && typeof value === 'object') {
    return 'object';
  }
  return 'text';
}

/**
 * Builds ordered Unity-inspector field descriptors from an object record + optional UI hints
 * + optional `fieldOrigins` map (e.g. C#-resolved template inheritance breadcrumbs).
 */
export function buildFieldDescriptors(
  record: Record<string, unknown>,
  hints: DataFieldHint[] = [],
  fieldOrigins?: Record<string, string>,
  prefix = '',
): FieldDescriptor[] {
  const hintByPath = new Map<string, DataFieldHint>();
  for (const h of hints) {
    hintByPath.set(h.path, h);
  }
  const descriptors: FieldDescriptor[] = [];
  const seen = new Set<string>();

  for (const key of Object.keys(record)) {
    const path = prefix ? `${prefix}.${key}` : key;
    const hint = hintByPath.get(path) ?? (!prefix ? hintByPath.get(key) : undefined);
    const val = record[key];
    const widget = inferFieldWidget(key, val, hint);
    const unit = hint?.unit ?? (widget === 'number' || widget === 'slider' ? inferUnitFromName(key) : undefined);
    descriptors.push({
      key,
      path,
      label: hint?.label || formatFieldLabel(key),
      widget,
      unit,
      readOnly: Boolean(hint?.readOnly),
      hint,
      origin: fieldOrigins?.[path] ?? (!prefix ? fieldOrigins?.[key] : undefined),
    });
    seen.add(path);
  }

  // Include top-level hinted fields that aren't currently present on the record (e.g. optional refs)
  if (!prefix) {
    for (const h of hints) {
      if (h.path.includes('.') || seen.has(h.path)) continue;
      const widget = h.widget ?? (h.drawer ? 'drawer' : h.options?.length ? 'select' : 'text');
      descriptors.push({
        key: h.path,
        path: h.path,
        label: h.label || formatFieldLabel(h.path),
        widget,
        unit: h.unit ?? (widget === 'number' || widget === 'slider' ? inferUnitFromName(h.path) : undefined),
        readOnly: Boolean(h.readOnly),
        hint: h,
        origin: fieldOrigins?.[h.path],
      });
    }
  }

  return descriptors;
}

export function extractDocHeader(obj: unknown): Record<string, string> {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
  const rec = obj as Record<string, unknown>;
  const out: Record<string, string> = {};
  for (const k of ['$comment', 'about', 'purpose']) {
    const v = rec[k];
    if (typeof v === 'string' && v.trim()) {
      out[k] = v.trim();
    }
  }
  return out;
}

/** Detects // or /* comments outside double-quoted JSON strings. */
export function detectJsoncString(raw: string): boolean {
  let inStr = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (inStr) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (c === '\\') {
        escaped = true;
        continue;
      }
      if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') {
      inStr = true;
      continue;
    }
    if (c === '/' && i + 1 < raw.length) {
      const next = raw[i + 1];
      if (next === '/' || next === '*') return true;
    }
  }
  return false;
}

export function getValueAtPath(root: unknown, path: string): unknown {
  if (!path) return root;
  let cur: unknown = root;
  for (const seg of path.split('.')) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

export function setValueAtPath(root: Record<string, unknown>, path: string, nextVal: unknown): Record<string, unknown> {
  const segs = path.split('.');
  if (segs.length === 1) {
    return { ...root, [segs[0]]: nextVal };
  }
  const [head, ...rest] = segs;
  const curChild = root[head];
  const childObj =
    curChild && typeof curChild === 'object' && !Array.isArray(curChild)
      ? (curChild as Record<string, unknown>)
      : {};
  return {
    ...root,
    [head]: setValueAtPath(childObj, rest.join('.'), nextVal),
  };
}
