import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { apiBase, apiJson, type PluginSummary, type RustyWebBuildStatus } from './api.js';

interface RustyWebViewProps {
  projectId: string;
  plugin: PluginSummary;
  onToast: (msg: string) => void;
}

interface ConsoleEntry {
  id: number;
  ts: string;
  command: string;
  ok: boolean;
  output: string;
}

interface RustyBrowserWindow extends Window {
  rustyDebug?: {
    execute: (command: string) => Promise<unknown>;
  };
}

function formatOutput(val: unknown): string {
  if (val === undefined || val === null) return '';
  if (typeof val === 'string') return val;
  try {
    return JSON.stringify(val, null, 2);
  } catch {
    return String(val);
  }
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(2)}s`;
  const mins = Math.floor(ms / 60_000);
  const secs = Math.round((ms % 60_000) / 1000);
  return `${mins}m ${secs}s`;
}

function lastNonEmptyLine(text?: string): string {
  if (!text) return '';
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (line) return line;
  }
  return '';
}

function parseRustyDebugResult(raw: unknown): { ok: boolean; parsed: unknown; text: string } {
  if (raw && typeof raw === 'object' && 'succeeded' in raw) {
    const obj = raw as { succeeded?: unknown; message?: unknown; error?: unknown };
    const ok = obj.succeeded !== false;
    const rawMsg = obj.message ?? obj.error ?? raw;
    if (typeof rawMsg === 'string') {
      const trimmed = rawMsg.trim();
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        try {
          const parsed = JSON.parse(trimmed);
          return { ok, parsed, text: formatOutput(parsed) };
        } catch {
          // keep string
        }
      }
      return { ok, parsed: rawMsg, text: rawMsg };
    }
    return { ok, parsed: rawMsg, text: formatOutput(rawMsg) };
  }
  return { ok: true, parsed: raw, text: formatOutput(raw) };
}

export function RustyWebView({ projectId, plugin, onToast }: RustyWebViewProps) {
  const endpointBase = `${apiBase(projectId)}/rusty-web/${encodeURIComponent(plugin.id)}`;
  const cfg = (plugin.config ?? {}) as {
    quickCommands?: unknown;
    stateCommand?: unknown;
  };
  const quickCommands = useMemo(() => {
    if (Array.isArray(cfg.quickCommands)) {
      const list = cfg.quickCommands.filter((c): c is string => typeof c === 'string' && c.trim().length > 0);
      if (list.length > 0) return list;
    }
    return ['help'];
  }, [cfg.quickCommands]);
  const stateCommand = typeof cfg.stateCommand === 'string' ? cfg.stateCommand.trim() : '';

  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [status, setStatus] = useState<RustyWebBuildStatus | null>(null);
  const [loadingStatus, setLoadingStatus] = useState<boolean>(true);
  const [error, setError] = useState<string>('');
  const [running, setRunning] = useState<boolean>(false);
  const [bootState, setBootState] = useState<'idle' | 'booting' | 'ready'>('idle');
  const [iframeNonce, setIframeNonce] = useState<number>(1);
  const [loadMs, setLoadMs] = useState<number | null>(null);
  const [needsRefresh, setNeedsRefresh] = useState<boolean>(false);
  const [startingRebuild, setStartingRebuild] = useState<boolean>(false);
  const [buildLogOpen, setBuildLogOpen] = useState<boolean>(false);
  const prevRebuildingRef = useRef<boolean>(false);

  const [consoleOpen, setConsoleOpen] = useState<boolean>(false);
  const [cmdInput, setCmdInput] = useState<string>('');
  const [consoleLog, setConsoleLog] = useState<ConsoleEntry[]>([]);
  const [stateObj, setStateObj] = useState<unknown>(null);
  const nextLogId = useRef<number>(1);

  const [webGpuSupport, setWebGpuSupport] = useState<'checking' | 'supported' | 'unsupported'>('checking');

  const isSecureContext =
    typeof window !== 'undefined' &&
    (window.isSecureContext ||
      window.location.hostname === 'localhost' ||
      window.location.hostname === '127.0.0.1');

  useEffect(() => {
    let alive = true;
    const nav = navigator as Navigator & { gpu?: { requestAdapter?: () => Promise<unknown> } };
    if (!isSecureContext || !nav?.gpu || typeof nav.gpu.requestAdapter !== 'function') {
      setWebGpuSupport('unsupported');
      return;
    }
    nav.gpu
      .requestAdapter()
      .then((adapter) => {
        if (alive) setWebGpuSupport(adapter ? 'supported' : 'unsupported');
      })
      .catch(() => {
        if (alive) setWebGpuSupport('unsupported');
      });
    return () => {
      alive = false;
    };
  }, [isSecureContext]);

  const appendLog = useCallback((command: string, ok: boolean, output: string) => {
    const id = nextLogId.current++;
    const ts = new Date().toLocaleTimeString([], { hour12: false });
    setConsoleLog((prev) => [{ id, ts, command, ok, output }, ...prev].slice(0, 40));
  }, []);

  const refreshStatus = useCallback(async () => {
    try {
      const data = await apiJson<RustyWebBuildStatus>(`${endpointBase}/status`);
      setStatus(data);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoadingStatus(false);
    }
  }, [endpointBase]);

  // Reset per-project/plugin runtime state when switching projects or plugins.
  useEffect(() => {
    setRunning(false);
    setBootState('idle');
    setLoadMs(null);
    setNeedsRefresh(false);
    setError('');
    setStateObj(null);
    setLoadingStatus(true);
    prevRebuildingRef.current = false;
    void refreshStatus();
  }, [projectId, plugin.id, refreshStatus]);

  const isRebuilding = Boolean(status?.rebuilding) || startingRebuild;

  useEffect(() => {
    const intervalMs = status?.rebuilding || startingRebuild ? 2000 : 6000;
    const timer = window.setInterval(() => {
      void refreshStatus();
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [refreshStatus, status?.rebuilding, startingRebuild]);

  useEffect(() => {
    const nowRebuilding = Boolean(status?.rebuilding);
    if (nowRebuilding) {
      setStartingRebuild(false);
    }
    if (prevRebuildingRef.current && !nowRebuilding) {
      if (status?.lastBuildError) {
        setError(`Browser page rebuild failed: ${status.lastBuildError}`);
        setBuildLogOpen(true);
        appendLog('rusty build --web', false, status.lastBuildOutput || status.lastBuildError);
      } else {
        const dur = status?.lastBuildDurationMs ? ` in ${formatDuration(status.lastBuildDurationMs)}` : '';
        onToast(`${plugin.label || 'Browser page'} rebuilt${dur}`);
        appendLog('rusty build --web', true, status?.lastBuildOutput || 'ok');
        if (running) {
          setNeedsRefresh(true);
        }
      }
    }
    prevRebuildingRef.current = nowRebuilding;
  }, [
    status?.rebuilding,
    status?.lastBuildError,
    status?.lastBuildOutput,
    status?.lastBuildDurationMs,
    appendLog,
    onToast,
    plugin.label,
    running,
  ]);

  // Watch iframe boot lifecycle once mounted.
  useEffect(() => {
    if (!running) return;
    let alive = true;
    const started = performance.now();
    setBootState('booting');
    setLoadMs(null);

    const poll = window.setInterval(() => {
      if (!alive) return;
      const win = iframeRef.current?.contentWindow as RustyBrowserWindow | null;
      if (!win) return;
      try {
        const failText = win.document?.querySelector('#rusty-runtime-shell-failure')?.textContent?.trim();
        if (failText) {
          window.clearInterval(poll);
          setBootState('idle');
          setError(failText);
          appendLog('browser.boot', false, failText);
          return;
        }
        const hostState = win.document?.body?.dataset?.rustyProductHostState;
        if (hostState && hostState !== 'starting') {
          window.clearInterval(poll);
          const elapsed = Math.round(performance.now() - started);
          setBootState('ready');
          setLoadMs(elapsed);
          appendLog('browser.boot', true, `ready in ${formatDuration(elapsed)}`);
          if (stateCommand && win.rustyDebug) {
            void win.rustyDebug
              .execute(stateCommand)
              .then((raw) => {
                const parsed = parseRustyDebugResult(raw);
                if (parsed.ok) setStateObj(parsed.parsed);
              })
              .catch(() => {
                // Non-fatal
              });
          }
        }
      } catch {
        // Ignore transient cross-document state while navigating
      }
    }, 150);

    return () => {
      alive = false;
      window.clearInterval(poll);
    };
  }, [running, iframeNonce, appendLog, stateCommand]);

  const handlePlay = () => {
    if (!isSecureContext) {
      setError('In-browser play requires HTTPS or localhost for WebGPU and saved files.');
      return;
    }
    if (webGpuSupport === 'unsupported') {
      setError('WebGPU is unavailable in this browser. Use a Chromium browser (Chrome or Edge).');
      return;
    }
    if (!status?.ready) {
      setError(status?.error || 'Browser build is not ready yet.');
      return;
    }
    setError('');
    setNeedsRefresh(false);
    setRunning(true);
    setIframeNonce((n) => n + 1);
  };

  const handleStop = () => {
    setRunning(false);
    setBootState('idle');
    setLoadMs(null);
    setNeedsRefresh(false);
    setStateObj(null);
    appendLog('browser.stop', true, 'stopped');
    onToast('Closed in-browser session');
  };

  const handleRebuild = async () => {
    setError('');
    setStartingRebuild(true);
    try {
      const res = await apiJson<{ ok: boolean; started?: boolean; alreadyRunning?: boolean; error?: string }>(
        `${endpointBase}/rebuild`,
        { method: 'POST' },
      );
      if (!res.ok) {
        throw new Error(res.error || 'Failed to start browser page rebuild');
      }
      prevRebuildingRef.current = true;
      onToast(res.alreadyRunning ? 'Browser page rebuild is already running…' : 'Started rebuilding browser page…');
      appendLog('rusty build --web', true, res.alreadyRunning ? 'already running' : 'started background rebuild');
      await refreshStatus();
    } catch (e) {
      setStartingRebuild(false);
      const msg = e instanceof Error ? e.message : String(e);
      setError(msg);
      appendLog('rusty build --web', false, msg);
    }
  };

  const handleSendCommand = async (rawCmd?: string) => {
    const cmd = (rawCmd ?? cmdInput).trim();
    if (!cmd) return;
    const win = iframeRef.current?.contentWindow as RustyBrowserWindow | null;
    if (!running || !win?.rustyDebug) {
      appendLog(
        cmd,
        false,
        running
          ? 'This browser build does not expose window.rustyDebug (rebuild with liveDebug enabled).'
          : 'Start the browser session first.',
      );
      return;
    }
    try {
      const raw = await win.rustyDebug.execute(cmd);
      const parsed = parseRustyDebugResult(raw);
      appendLog(cmd, parsed.ok, parsed.text);
      if (!rawCmd) setCmdInput('');
      if (stateCommand && cmd === stateCommand && parsed.ok) {
        setStateObj(parsed.parsed);
      }
    } catch (e) {
      appendLog(cmd, false, e instanceof Error ? e.message : String(e));
    }
  };

  const blockedReason = !isSecureContext
    ? 'Browser play needs HTTPS or localhost for WebGPU and saved files. Plain HTTP LAN addresses cannot run WebGPU.'
    : webGpuSupport === 'unsupported'
      ? 'This browser does not expose WebGPU (only Chromium browsers such as Chrome or Edge are supported).'
      : status && !status.ready
        ? status.error || 'Browser build is not available yet.'
        : '';
  const canStart = !blockedReason && Boolean(status?.ready) && webGpuSupport === 'supported';
  const title = status?.productTitle || plugin.label || plugin.id;

  return (
    <section class="as-playtest-root">
      <div class="as-playtest-bar">
        <div class="as-playtest-bar-group">
          <strong>{title}</strong>
          <span
            class={`as-pill ${
              running && bootState === 'ready'
                ? 'as-pill-ok'
                : blockedReason
                  ? 'as-pill-warn'
                  : 'as-pill-muted'
            }`}
          >
            {running ? (bootState === 'ready' ? '● In Browser' : 'Booting…') : status?.ready ? 'Ready' : 'Not Built'}
          </span>
          {status?.builtCommit && (
            <span
              class={`as-pill as-mono ${status.stale ? 'as-pill-warn' : 'as-pill-muted'}`}
              title={status.stale ? `Stale: ${status.staleReason}` : `Built ${status.builtAtUtc ?? ''}`}
            >
              web {status.builtCommit.slice(0, 10)}
              {status.stale ? ' (stale)' : ''}
            </span>
          )}
          {status?.enginePair && (
            <span class="as-pill as-pill-muted as-mono" title="Pinned Rusty Engine pair">
              {status.enginePair}
            </span>
          )}
          {loadMs !== null && running && (
            <span class="as-muted as-mono" style="font-size:11px">
              load {formatDuration(loadMs)}
            </span>
          )}
        </div>

        <div class="as-playtest-bar-group">
          <button
            type="button"
            class="as-btn as-btn-sm as-btn-primary"
            disabled={!canStart}
            onClick={handlePlay}
          >
            {running ? '↻ Reload Page' : '▶ Play in Browser'}
          </button>
          <button
            type="button"
            class="as-btn as-btn-sm"
            disabled={!running}
            onClick={handleStop}
          >
            ■ Stop
          </button>
          {status?.ready && (
            <a
              class="as-btn as-btn-sm"
              href={status.pageUrl}
              target="_blank"
              rel="noopener noreferrer"
              title="Open static browser build in a dedicated tab"
            >
              ↗ Pop Out
            </a>
          )}
          <button
            type="button"
            class={`as-btn as-btn-sm ${consoleOpen ? 'active' : ''}`}
            onClick={() => setConsoleOpen((v) => !v)}
            title={status?.liveDebug ? 'Toggle live debug console' : 'Build with --live-debug to run debug commands'}
          >
            &gt;_ Console
          </button>
          {status?.canRebuild && (
            <button
              type="button"
              class="as-btn as-btn-sm"
              disabled={isRebuilding}
              title={`Rebuild browser page (${status.rebuildCommand ?? 'rusty build --web'})`}
              onClick={() => void handleRebuild()}
            >
              {isRebuilding ? '⚙ Rebuilding…' : '⚙ Rebuild Page'}
            </button>
          )}
        </div>
      </div>

      {/* Fixed wrapper keeps .as-playtest-body at a stable child index so toggling banners never reloads the iframe. */}
      <div class="as-playtest-banners">
        {isRebuilding && (
          <div class="as-playtest-banner info">
            <div style="flex:1;min-width:220px">
              <strong>Rebuilding {title} browser page…</strong>
              {status?.buildElapsedMs ? ` (${Math.round(status.buildElapsedMs / 1000)}s)` : ''}
              {lastNonEmptyLine(status?.lastBuildOutput) && (
                <span class="as-muted as-mono" style="margin-left:8px;font-size:11px">
                  {lastNonEmptyLine(status?.lastBuildOutput)}
                </span>
              )}
            </div>
            <div class="as-playtest-banner-actions">
              {status?.lastBuildOutput && (
                <button type="button" class="as-btn as-btn-sm" onClick={() => setBuildLogOpen((v) => !v)}>
                  {buildLogOpen ? 'Hide Log' : 'Show Log'}
                </button>
              )}
            </div>
            {buildLogOpen && status?.lastBuildOutput && (
              <pre class="as-playtest-build-log">{status.lastBuildOutput}</pre>
            )}
          </div>
        )}

        {!isRebuilding && status?.lastBuildError && (
          <div class="as-playtest-banner warn">
            <div style="flex:1;min-width:220px">
              <strong>Last browser page rebuild failed:</strong> {status.lastBuildError}
            </div>
            <div class="as-playtest-banner-actions">
              {status?.lastBuildOutput && (
                <button type="button" class="as-btn as-btn-sm" onClick={() => setBuildLogOpen((v) => !v)}>
                  {buildLogOpen ? 'Hide Log' : 'Show Log'}
                </button>
              )}
              {status?.canRebuild && (
                <button type="button" class="as-btn as-btn-sm as-btn-primary" onClick={() => void handleRebuild()}>
                  ⚙ Retry Rebuild
                </button>
              )}
            </div>
            {buildLogOpen && status?.lastBuildOutput && (
              <pre class="as-playtest-build-log">{status.lastBuildOutput}</pre>
            )}
          </div>
        )}

        {!isRebuilding && needsRefresh && running && (
          <div class="as-playtest-banner info">
            <div>
              <strong>Fresh browser page build is ready</strong>
              {status?.builtCommit ? ` (${status.builtCommit.slice(0, 10)})` : ''}. Reload to run the new build.
            </div>
            <div class="as-playtest-banner-actions">
              <button type="button" class="as-btn as-btn-sm as-btn-primary" onClick={handlePlay}>
                ↻ Reload Runtime
              </button>
            </div>
          </div>
        )}

        {!isRebuilding && status?.ready && status.stale && (
          <div class="as-playtest-banner warn">
            <div>
              <strong>Built browser page is older than repository HEAD</strong>
              {status.staleReason ? ` (${status.staleReason}). ` : '. '}
              {status.canRebuild ? (
                <>
                  Click Rebuild to update from Studio, or run: <code class="as-mono">{status.rebuildCommand}</code>
                </>
              ) : (
                <>
                  Rebuild with: <code class="as-mono">{status.rebuildCommand}</code>
                </>
              )}
            </div>
            <div class="as-playtest-banner-actions">
              {status.canRebuild && (
                <button
                  type="button"
                  class="as-btn as-btn-sm as-btn-primary"
                  disabled={isRebuilding}
                  onClick={() => void handleRebuild()}
                >
                  ⚙ Rebuild Now
                </button>
              )}
              {status.rebuildCommand && (
                <button
                  type="button"
                  class="as-btn as-btn-sm"
                  onClick={() => {
                    void navigator.clipboard?.writeText(status.rebuildCommand!);
                    onToast('Copied rebuild command');
                  }}
                >
                  Copy
                </button>
              )}
            </div>
          </div>
        )}

        {error && (
          <div class="as-error" style="margin:8px 14px 0">
            {error}
          </div>
        )}
      </div>

      <div class="as-playtest-body">
        <div class="as-playtest-stage">
          {running && status?.pageUrl ? (
            <iframe
              key={`rusty-web-${iframeNonce}`}
              ref={iframeRef}
              class="as-playtest-iframe"
              src={status.pageUrl}
              title={`${title} — Play in Browser`}
              allow="autoplay; fullscreen"
            />
          ) : (
            <div class="as-playtest-empty">
              <div class="as-playtest-empty-card">
                <div class="as-playtest-empty-icon">🌐</div>
                <h2 style="margin:0 0 6px">{title} — Play in Browser</h2>
                <p class="as-muted" style="margin:0 0 14px;line-height:1.5">
                  Runs this Rusty Engine product directly on your GPU via WebGPU in this tab — no game host process on
                  the server.
                </p>

                {blockedReason && (
                  <div class="as-error" style="margin:0 0 14px;text-align:left">
                    <div>{blockedReason}</div>
                    {status?.rebuildCommand && status && !status.ready && (
                      <div class="as-mono" style="margin-top:6px;font-size:11.5px">
                        {status.rebuildCommand}
                      </div>
                    )}
                    {status && !status.ready && status.canRebuild && (
                      <div style="margin-top:10px;display:flex;gap:8px;flex-wrap:wrap">
                        <button
                          type="button"
                          class="as-btn as-btn-sm as-btn-primary"
                          disabled={isRebuilding}
                          onClick={() => void handleRebuild()}
                        >
                          {isRebuilding ? '⚙ Building Browser Page…' : '⚙ Build Browser Page Now'}
                        </button>
                      </div>
                    )}
                  </div>
                )}

                <div class="as-playtest-meta-grid">
                  <div>
                    <span class="as-muted">Build Dir</span>
                    <div class="as-mono">{status?.webDir || '.runtime/web-preview'}</div>
                  </div>
                  <div>
                    <span class="as-muted">Browser Build</span>
                    <div class="as-mono">
                      {loadingStatus
                        ? 'Checking…'
                        : status?.ready
                          ? `${status.builtCommit?.slice(0, 10) || 'ready'}${status.stale ? ' (older than HEAD)' : ' (fresh)'}`
                          : 'Not built'}
                    </div>
                  </div>
                  <div>
                    <span class="as-muted">Browser Support</span>
                    <div class="as-mono">
                      {!isSecureContext
                        ? 'Needs HTTPS / localhost'
                        : webGpuSupport === 'checking'
                          ? 'Checking WebGPU…'
                          : webGpuSupport === 'supported'
                            ? 'WebGPU Ready'
                            : 'WebGPU Unavailable'}
                    </div>
                  </div>
                </div>

                <div style="display:flex;gap:10px;flex-wrap:wrap;justify-content:center;margin-top:16px">
                  <button
                    type="button"
                    class="as-btn as-btn-primary"
                    disabled={!canStart}
                    onClick={handlePlay}
                  >
                    ▶ Play {title} in Browser
                  </button>
                  {status?.ready && (
                    <a
                      class="as-btn"
                      href={status.pageUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      ↗ Open Direct Page
                    </a>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>

        {consoleOpen && (
          <aside class="as-playtest-console">
            <div class="as-playtest-console-hdr">
              <strong>Live Debug Console</strong>
              <span class="as-muted as-mono">{status?.liveDebug ? 'rustyDebug' : 'disabled'}</span>
            </div>
            {stateCommand && (
              <div class="as-playtest-state-box">
                <div class="as-playtest-state-hdr">
                  <span>State ({stateCommand})</span>
                  <button
                    type="button"
                    class="as-btn as-btn-sm"
                    style="padding:1px 6px;font-size:11px"
                    onClick={() => void handleSendCommand(stateCommand)}
                  >
                    ↻
                  </button>
                </div>
                <pre class="as-playtest-state-pre">
                  {stateObj ? formatOutput(stateObj) : `(no state yet — run ${stateCommand})`}
                </pre>
              </div>
            )}
            <div class="as-playtest-quick-cmds">
              {quickCommands.map((cmd) => (
                <button
                  key={cmd}
                  type="button"
                  class="as-btn as-btn-sm as-mono"
                  onClick={() => void handleSendCommand(cmd)}
                >
                  {cmd}
                </button>
              ))}
            </div>
            <form
              class="as-playtest-cmd-form"
              onSubmit={(e) => {
                e.preventDefault();
                void handleSendCommand();
              }}
            >
              <input
                type="text"
                class="as-input as-mono"
                placeholder={quickCommands[0] || 'help'}
                value={cmdInput}
                onInput={(e) => setCmdInput((e.target as HTMLInputElement).value)}
              />
              <button type="submit" class="as-btn as-btn-primary as-btn-sm">
                Run
              </button>
            </form>
            <div class="as-playtest-console-log">
              {consoleLog.length === 0 ? (
                <div class="as-muted" style="padding:12px;font-size:12px">
                  {status?.liveDebug
                    ? 'Run any live-debug command exposed by this Rusty Engine product.'
                    : 'This build does not have --live-debug enabled. Set liveDebug: true and rebuild to enable console commands.'}
                </div>
              ) : (
                consoleLog.map((entry) => (
                  <div key={entry.id} class={`as-playtest-log-item ${entry.ok ? '' : 'err'}`}>
                    <div class="as-playtest-log-head">
                      <span class="as-mono">&gt; {entry.command}</span>
                      <span class="as-muted">{entry.ts}</span>
                    </div>
                    {entry.output && <pre class="as-playtest-log-pre">{entry.output}</pre>}
                  </div>
                ))
              )}
            </div>
          </aside>
        )}
      </div>
    </section>
  );
}
