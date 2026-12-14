import { useEffect, useMemo, useState } from 'preact/hooks';
import {
  detectJsoncString,
  extractDocHeader,
  formatFieldLabel,
  inferUnitFromName,
  type DataCollectionConfig,
  type LinkifierRule,
} from '@asset-studio/editor-data';
import { LinkifiedText } from './DataEditorView.js';
import { MarkdownView } from './MarkdownView.js';

const MAX_INITIAL_CHARS = 180_000;

function isJsonPath(path: string): boolean {
  const lower = path.toLowerCase();
  return lower.endsWith('.json') || lower.endsWith('.geojson') || lower.endsWith('.gltf');
}

function isMarkdownPath(path: string): boolean {
  return path.toLowerCase().endsWith('.md');
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Lightweight, zero-dependency syntax highlighter for pretty-printed JSON. */
function highlightJson(src: string): string {
  const escaped = escapeHtml(src);
  return escaped.replace(
    /("(\\u[a-zA-Z0-9]{4}|\\[^u]|[^\\"])*"(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d*)?(?:[eE][+\-]?\d+)?)/g,
    (match) => {
      if (match.startsWith('"')) {
        if (match.endsWith(':')) {
          return `<span class="as-json-key">${match.slice(0, -1)}</span>:`;
        }
        return `<span class="as-json-str">${match}</span>`;
      }
      if (match === 'true' || match === 'false') {
        return `<span class="as-json-bool">${match}</span>`;
      }
      if (match === 'null') {
        return `<span class="as-json-null">${match}</span>`;
      }
      return `<span class="as-json-num">${match}</span>`;
    },
  );
}

export function isTextPreviewable(path: string, kind: string): boolean {
  if (kind === 'text' || kind === 'definition') return true;
  const lower = path.toLowerCase();
  return (
    lower.endsWith('.json') ||
    lower.endsWith('.txt') ||
    lower.endsWith('.md') ||
    lower.endsWith('.yaml') ||
    lower.endsWith('.yml') ||
    lower.endsWith('.toml') ||
    lower.endsWith('.csv') ||
    lower.endsWith('.log') ||
    lower.endsWith('.xml') ||
    lower.endsWith('.glsl') ||
    lower.endsWith('.wgsl')
  );
}

function matchSimpleCollectionPath(filePath: string, col: DataCollectionConfig): boolean {
  const norm = filePath.replace(/\\/g, '/').replace(/^\.\//, '');
  if (col.source.kind === 'pack' && col.source.path) {
    return norm === col.source.path.replace(/\\/g, '/').replace(/^\.\//, '');
  }
  if (col.source.kind === 'glob' && col.source.glob) {
    const pat = col.source.glob.replace(/\\/g, '/').replace(/^\.\//, '');
    const re = new RegExp(
      '^' +
        pat
          .replace(/[.+^${}()|[\]\\]/g, '\\$&')
          .replace(/\*\*/g, '.*')
          .replace(/\*/g, '[^/]*') +
        '$',
    );
    return re.test(norm);
  }
  return false;
}

function JsonInspectorNode({
  label,
  value,
  depth,
  query,
  linkifiers,
}: {
  label: string;
  value: unknown;
  depth: number;
  query: string;
  linkifiers: LinkifierRule[];
}) {
  const [open, setOpen] = useState(depth < 2);
  const q = query.trim().toLowerCase();

  if (value === null || value === undefined) {
    return (
      <div class="as-json-tree-row">
        <span class="as-json-tree-key">{label}</span>
        <span class="as-json-null as-mono">null</span>
      </div>
    );
  }
  if (typeof value === 'boolean') {
    return (
      <div class="as-json-tree-row">
        <span class="as-json-tree-key">{label}</span>
        <span class="as-json-bool as-mono">{String(value)}</span>
      </div>
    );
  }
  if (typeof value === 'number') {
    const unit = inferUnitFromName(label);
    return (
      <div class="as-json-tree-row">
        <span class="as-json-tree-key">{formatFieldLabel(label)}</span>
        <span class="as-json-num as-mono">
          {value}
          {unit ? <span class="as-data-unit" style="margin-left:5px">{unit}</span> : null}
        </span>
      </div>
    );
  }
  if (typeof value === 'string') {
    return (
      <div class="as-json-tree-row">
        <span class="as-json-tree-key">{formatFieldLabel(label)}</span>
        <span class="as-json-tree-val">
          <LinkifiedText text={value} rules={linkifiers} />
        </span>
      </div>
    );
  }
  if (Array.isArray(value)) {
    const matched = q
      ? value
          .map((item, idx) => ({ item, idx }))
          .filter(({ item }) => JSON.stringify(item).toLowerCase().includes(q))
      : value.map((item, idx) => ({ item, idx }));
    return (
      <div class="as-json-tree-branch">
        <button type="button" class="as-json-tree-toggle" onClick={() => setOpen((v) => !v)}>
          <span>{open ? '▾' : '▸'}</span>
          <strong>{formatFieldLabel(label)}</strong>
          <span class="as-pill as-pill-muted as-mono" style="font-size:10px">
            {q ? `${matched.length}/${value.length}` : `${value.length} items`}
          </span>
        </button>
        {open && (
          <div class="as-json-tree-children">
            {matched.slice(0, 200).map(({ item, idx }) => {
              const title =
                item && typeof item === 'object' && !Array.isArray(item)
                  ? String(
                      (item as Record<string, unknown>).name ??
                        (item as Record<string, unknown>).title ??
                        (item as Record<string, unknown>).id ??
                        `[${idx}]`,
                    )
                  : `[${idx}]`;
              return (
                <JsonInspectorNode
                  key={idx}
                  label={title}
                  value={item}
                  depth={depth + 1}
                  query=""
                  linkifiers={linkifiers}
                />
              );
            })}
            {matched.length > 200 && (
              <div class="as-muted as-mono" style="font-size:11px;padding:4px 8px">
                … {matched.length - 200} more items (filter to narrow)
              </div>
            )}
          </div>
        )}
      </div>
    );
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).filter(
      ([k]) => !(depth === 0 && (k === '$comment' || k === 'about' || k === 'purpose')),
    );
    const matched = q
      ? entries.filter(([k, v]) => k.toLowerCase().includes(q) || JSON.stringify(v).toLowerCase().includes(q))
      : entries;
    if (depth === 0) {
      return (
        <div class="as-json-tree-root">
          {matched.slice(0, 250).map(([k, v]) => (
            <JsonInspectorNode key={k} label={k} value={v} depth={1} query={q} linkifiers={linkifiers} />
          ))}
        </div>
      );
    }
    return (
      <div class="as-json-tree-branch">
        <button type="button" class="as-json-tree-toggle" onClick={() => setOpen((v) => !v)}>
          <span>{open ? '▾' : '▸'}</span>
          <strong>{formatFieldLabel(label)}</strong>
          <span class="as-pill as-pill-muted as-mono" style="font-size:10px">
            {entries.length} keys
          </span>
        </button>
        {open && (
          <div class="as-json-tree-children">
            {matched.slice(0, 200).map(([k, v]) => (
              <JsonInspectorNode key={k} label={k} value={v} depth={depth + 1} query="" linkifiers={linkifiers} />
            ))}
          </div>
        )}
      </div>
    );
  }
  return null;
}

export function TextFileView({
  url,
  path,
  bytes,
  dataCollections,
  linkifiers,
  onOpenDataCollection,
  onToast,
}: {
  url: string;
  path: string;
  bytes?: number;
  dataCollections?: DataCollectionConfig[];
  linkifiers?: LinkifierRule[];
  onOpenDataCollection?: (collectionId: string) => void;
  onToast?: (msg: string) => void;
}) {
  const [raw, setRaw] = useState<string>('');
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [errMsg, setErrMsg] = useState<string>('');
  const [pretty, setPretty] = useState<boolean>(true);
  const [mode, setMode] = useState<'inspector' | 'raw'>('inspector');
  const [query, setQuery] = useState<string>('');
  const [showFull, setShowFull] = useState<boolean>(false);

  useEffect(() => {
    let cancelled = false;
    setStatus('loading');
    setErrMsg('');
    setShowFull(false);
    setQuery('');
    fetch(url)
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
        return res.text();
      })
      .then((text) => {
        if (cancelled) return;
        setRaw(text);
        setStatus('ready');
      })
      .catch((err) => {
        if (cancelled) return;
        setErrMsg(err instanceof Error ? err.message : String(err));
        setStatus('error');
      });
    return () => {
      cancelled = true;
    };
  }, [url]);

  const jsonInfo = useMemo(() => {
    if (!isJsonPath(path) || !raw) {
      return { valid: false, jsonc: false, parsed: null as unknown, docHeader: {} as Record<string, string>, formatted: raw, parseError: '' };
    }
    const jsonc = detectJsoncString(raw);
    if (jsonc) {
      return { valid: false, jsonc: true, parsed: null as unknown, docHeader: {} as Record<string, string>, formatted: raw, parseError: 'JSONC comments' };
    }
    try {
      const parsed = JSON.parse(raw);
      const docHeader = extractDocHeader(parsed);
      return { valid: true, jsonc: false, parsed, docHeader, formatted: JSON.stringify(parsed, null, 2), parseError: '' };
    } catch (err) {
      return {
        valid: false,
        jsonc: false,
        parsed: null as unknown,
        docHeader: {} as Record<string, string>,
        formatted: raw,
        parseError: err instanceof Error ? err.message : String(err),
      };
    }
  }, [path, raw]);

  const matchedCollection = useMemo(
    () => (dataCollections ?? []).find((c) => matchSimpleCollectionPath(path, c)) ?? null,
    [dataCollections, path],
  );

  const canInspect = jsonInfo.valid && jsonInfo.parsed !== null && typeof jsonInfo.parsed === 'object' && raw.length <= 450_000;
  const canPreviewMd = isMarkdownPath(path) && raw.length <= 450_000;
  const effectiveMode = canInspect ? mode : canPreviewMd ? (mode === 'raw' ? 'raw' : 'markdown') : 'raw';

  const activeText = pretty && jsonInfo.valid ? jsonInfo.formatted : raw;
  const totalLines = useMemo(() => (activeText ? activeText.split('\n').length : 0), [activeText]);

  const filteredText = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return activeText;
    const lines = activeText.split('\n');
    const matched = lines.filter((line) => line.toLowerCase().includes(q));
    return matched.length ? matched.join('\n') : `// No lines matching "${query}"`;
  }, [activeText, query]);

  const truncated = !showFull && !query.trim() && filteredText.length > MAX_INITIAL_CHARS;
  const displayText = truncated ? filteredText.slice(0, MAX_INITIAL_CHARS) : filteredText;

  const renderedHtml = useMemo(() => {
    if (jsonInfo.valid && pretty && displayText.length <= 250_000) {
      return highlightJson(displayText);
    }
    return null;
  }, [jsonInfo.valid, pretty, displayText]);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(activeText);
      onToast?.('Copied file contents');
    } catch {
      onToast?.('Copy failed (clipboard unavailable)');
    }
  };

  return (
    <div class="as-text-viewer">
      <div class="as-text-viewer-bar">
        <div class="as-text-viewer-title">
          <span class="as-mono">{path}</span>
          {status === 'ready' && (
            <span class="as-pill as-pill-muted">
              {totalLines.toLocaleString()} lines
              {typeof bytes === 'number' ? ` · ${(bytes / 1024).toFixed(bytes >= 10240 ? 0 : 1)} KB` : ''}
            </span>
          )}
          {jsonInfo.valid && <span class="as-pill as-pill-teal">JSON</span>}
          {canPreviewMd && <span class="as-pill as-pill-teal">Markdown</span>}
          {jsonInfo.jsonc && <span class="as-pill as-pill-warn">JSONC</span>}
          {isJsonPath(path) && status === 'ready' && !jsonInfo.valid && !jsonInfo.jsonc && (
            <span class="as-pill as-pill-warn" title={jsonInfo.parseError}>
              Invalid JSON
            </span>
          )}
        </div>
        <div class="as-text-viewer-actions">
          {matchedCollection && onOpenDataCollection && (
            <button
              type="button"
              class="as-btn as-btn-sm as-btn-primary"
              onClick={() => onOpenDataCollection(matchedCollection.id)}
            >
              Open in {matchedCollection.label} Editor ↗
            </button>
          )}
          <input
            type="search"
            class="as-search"
            style="width:180px;padding:3px 8px;font-size:11.5px"
            placeholder={effectiveMode === 'inspector' ? 'Filter fields…' : 'Filter lines…'}
            value={query}
            onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
          />
          {(canInspect || canPreviewMd) && (
            <>
              <button
                type="button"
                class={`as-btn as-btn-sm ${effectiveMode === 'inspector' || effectiveMode === 'markdown' ? 'active' : ''}`}
                onClick={() => setMode('inspector')}
              >
                {canPreviewMd ? 'Preview' : 'Inspector'}
              </button>
              <button
                type="button"
                class={`as-btn as-btn-sm ${effectiveMode === 'raw' ? 'active' : ''}`}
                onClick={() => setMode('raw')}
              >
                Raw
              </button>
            </>
          )}
          {jsonInfo.valid && effectiveMode === 'raw' && (
            <button
              type="button"
              class={`as-btn as-btn-sm ${pretty ? 'active' : ''}`}
              onClick={() => setPretty((v) => !v)}
            >
              {pretty ? 'Pretty' : 'Minified'}
            </button>
          )}
          <button type="button" class="as-btn as-btn-sm" onClick={() => void handleCopy()}>
            Copy
          </button>
          <a class="as-btn as-btn-sm" href={url} target="_blank" rel="noreferrer" style="text-decoration:none">
            Open Raw ↗
          </a>
        </div>
      </div>

      <div class="as-text-viewer-body">
        {status === 'loading' ? (
          <div class="as-muted as-mono" style="padding:18px">Loading {path}…</div>
        ) : status === 'error' ? (
          <div class="as-stale-banner" style="margin:14px">Failed to load file: {errMsg}</div>
        ) : effectiveMode === 'markdown' ? (
          <div style="padding:18px 22px;overflow:auto">
            <MarkdownView
              markdown={raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '')}
              docPath={path}
              linkifiers={linkifiers ?? []}
            />
          </div>
        ) : effectiveMode === 'inspector' ? (
          <div class="as-json-inspector-wrap">
            {Object.keys(jsonInfo.docHeader).length > 0 && (
              <div class="as-data-doc-header" style="margin-bottom:10px;border-radius:8px;border:1px solid var(--border)">
                {Object.entries(jsonInfo.docHeader).map(([k, v]) => (
                  <div key={k} class="as-data-doc-line">
                    <span class="as-data-doc-key">{k}</span>
                    <span>
                      <LinkifiedText text={v} rules={linkifiers ?? []} />
                    </span>
                  </div>
                ))}
              </div>
            )}
            <JsonInspectorNode
              label={path.split('/').pop() || path}
              value={jsonInfo.parsed}
              depth={0}
              query={query}
              linkifiers={linkifiers ?? []}
            />
          </div>
        ) : (
          <>
            {renderedHtml !== null ? (
              <pre
                class="as-text-viewer-pre"
                // Safe: highlightJson escapes &, <, > before inserting fixed span tags.
                dangerouslySetInnerHTML={{ __html: renderedHtml }}
              />
            ) : (
              <pre class="as-text-viewer-pre">{displayText}</pre>
            )}
            {truncated && (
              <div class="as-text-viewer-more">
                <span class="as-muted as-mono">
                  Showing first {(MAX_INITIAL_CHARS / 1024).toFixed(0)} KB of {(filteredText.length / 1024).toFixed(0)} KB
                </span>
                <button type="button" class="as-btn as-btn-sm" onClick={() => setShowFull(true)}>
                  Load full file
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
