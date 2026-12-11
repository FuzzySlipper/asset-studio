import { useEffect, useMemo, useState } from 'preact/hooks';

const MAX_INITIAL_CHARS = 180_000;

function isJsonPath(path: string): boolean {
  const lower = path.toLowerCase();
  return lower.endsWith('.json') || lower.endsWith('.geojson') || lower.endsWith('.gltf');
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

export function TextFileView({
  url,
  path,
  bytes,
  onToast,
}: {
  url: string;
  path: string;
  bytes?: number;
  onToast?: (msg: string) => void;
}) {
  const [raw, setRaw] = useState<string>('');
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [errMsg, setErrMsg] = useState<string>('');
  const [pretty, setPretty] = useState<boolean>(true);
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
    if (!isJsonPath(path) || !raw) return { valid: false, formatted: raw, parseError: '' };
    try {
      const parsed = JSON.parse(raw);
      return { valid: true, formatted: JSON.stringify(parsed, null, 2), parseError: '' };
    } catch (err) {
      return {
        valid: false,
        formatted: raw,
        parseError: err instanceof Error ? err.message : String(err),
      };
    }
  }, [path, raw]);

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
          {isJsonPath(path) && status === 'ready' && !jsonInfo.valid && (
            <span class="as-pill as-pill-warn" title={jsonInfo.parseError}>
              Invalid JSON
            </span>
          )}
        </div>
        <div class="as-text-viewer-actions">
          <input
            type="search"
            class="as-search"
            style="width:180px;padding:3px 8px;font-size:11.5px"
            placeholder="Filter lines…"
            value={query}
            onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
          />
          {jsonInfo.valid && (
            <button
              type="button"
              class={`as-btn as-btn-sm ${pretty ? 'active' : ''}`}
              onClick={() => setPretty((v) => !v)}
            >
              {pretty ? 'Pretty' : 'Raw'}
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
