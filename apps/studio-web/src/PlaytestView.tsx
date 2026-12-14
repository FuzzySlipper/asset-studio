import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  apiJson,
  type PlaytestCommandResult,
  type PlaytestSessionSummary,
  type PlaytestStartResult,
  type PlaytestStatusPayload,
  type ProjectSummary,
} from './api.js';

interface PlaytestViewProps {
  project: ProjectSummary;
  onToast: (msg: string) => void;
}

interface ConsoleEntry {
  id: number;
  ts: string;
  command: string;
  ok: boolean;
  output: string;
}

const QUICK_COMMANDS = [
  'tales.state',
  'tales.observe',
  'tales.campaigns',
  'tales.workspace status',
  'tales.reload',
];

function formatOutput(val: unknown): string {
  if (val === undefined || val === null) return '';
  if (typeof val === 'string') return val;
  try {
    return JSON.stringify(val, null, 2);
  } catch {
    return String(val);
  }
}

function sourceIcon(source: PlaytestSessionSummary['source']): string {
  switch (source) {
    case 'hub-warm':
      return '⚡';
    case 'hub-isolated':
      return '🧩';
    case 'staged':
      return '🤖';
    case 'rusty-dev':
      return '🔧';
    default:
      return '●';
  }
}

export function PlaytestView({ project, onToast }: PlaytestViewProps) {
  const [status, setStatus] = useState<PlaytestStatusPayload | null>(null);
  const [loadingStatus, setLoadingStatus] = useState<boolean>(true);
  const [busy, setBusy] = useState<string>('');
  const [error, setError] = useState<string>('');
  const [selectedCampaign, setSelectedCampaign] = useState<string>(project.playtestDefaultCampaign ?? '');
  const [seed, setSeed] = useState<string>('42');
  const [activeInstance, setActiveInstance] = useState<string>('');
  const [streamUrl, setStreamUrl] = useState<string>('');
  const [iframeNonce, setIframeNonce] = useState<number>(1);
  const [lastElapsedMs, setLastElapsedMs] = useState<number | null>(null);
  const [reusedWarm, setReusedWarm] = useState<boolean>(false);
  const [consoleOpen, setConsoleOpen] = useState<boolean>(false);
  const [cmdInput, setCmdInput] = useState<string>('');
  const [consoleLog, setConsoleLog] = useState<ConsoleEntry[]>([]);
  const nextLogId = useRef<number>(1);

  // Sync default campaign when switching projects in Hub.
  useEffect(() => {
    setSelectedCampaign(project.playtestDefaultCampaign ?? project.playtestCampaigns?.[0]?.id ?? '');
    setError('');
  }, [project.id, project.playtestDefaultCampaign]);

  const appendLog = useCallback((command: string, ok: boolean, output: string) => {
    const id = nextLogId.current++;
    const ts = new Date().toLocaleTimeString([], { hour12: false });
    setConsoleLog((prev) => [{ id, ts, command, ok, output }, ...prev].slice(0, 40));
  }, []);

  const refreshStatus = useCallback(
    async (inspectInst?: string) => {
      try {
        const qs = new URLSearchParams({ project: project.id });
        if (inspectInst) qs.set('instance', inspectInst);
        const data = await apiJson<PlaytestStatusPayload>(`/api/v1/playtest/status?${qs.toString()}`);
        setStatus(data);
        setError('');
        // If we already have a warm session matching this project's workspace, show it immediately.
        setActiveInstance((prev) => {
          if (prev && data.sessions.some((s) => s.instance === prev)) return prev;
          const matchingWarm =
            data.warmSession &&
            ((data.warmSession.projectId && data.warmSession.projectId === project.id) ||
              (project.playtestWorkspace &&
                (data.warmSession.workspaces ?? []).includes(project.playtestWorkspace)));
          if (matchingWarm && data.warmSession) {
            setStreamUrl(data.warmSession.streamUrl);
            return data.warmSession.instance;
          }
          if (prev && !data.sessions.some((s) => s.instance === prev)) {
            setStreamUrl('');
            return '';
          }
          return prev;
        });
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setLoadingStatus(false);
      }
    },
    [project.id, project.playtestWorkspace],
  );

  useEffect(() => {
    setLoadingStatus(true);
    void refreshStatus(activeInstance || undefined);
    const timer = window.setInterval(() => {
      void refreshStatus(activeInstance || undefined);
    }, 6000);
    return () => window.clearInterval(timer);
  }, [refreshStatus, activeInstance]);

  const campaignOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of project.playtestCampaigns ?? []) {
      map.set(c.id, c.name && c.name !== c.id ? `${c.name} (${c.id})` : c.id);
    }
    for (const c of status?.project?.campaigns ?? []) {
      if (!map.has(c.id)) {
        map.set(c.id, c.name && c.name !== c.id ? `${c.name} (${c.id})` : c.id);
      }
    }
    for (const id of status?.activeCampaigns ?? []) {
      if (!map.has(id)) map.set(id, id);
    }
    return Array.from(map.entries()).map(([id, label]) => ({ id, label }));
  }, [project.playtestCampaigns, status?.project?.campaigns, status?.activeCampaigns]);

  const activeSession = useMemo(
    () => status?.sessions.find((s) => s.instance === activeInstance) ?? null,
    [status?.sessions, activeInstance],
  );

  const handleStart = async (opts?: { isolated?: boolean; reload?: boolean }) => {
    const isolated = Boolean(opts?.isolated);
    setBusy(isolated ? 'Spawning isolated host…' : 'Starting playtest…');
    setError('');
    try {
      const parsedSeed = Number.parseInt(seed, 10);
      const res = await apiJson<PlaytestStartResult>('/api/v1/playtest/start', {
        method: 'POST',
        body: JSON.stringify({
          projectId: project.id,
          projectTitle: project.title,
          workspaceRoot: project.playtestWorkspace || project.rootDir,
          campaign: selectedCampaign || undefined,
          seed: Number.isFinite(parsedSeed) && parsedSeed > 0 ? parsedSeed : 42,
          isolated,
          reload: Boolean(opts?.reload),
        }),
      });
      setActiveInstance(res.session.instance);
      setStreamUrl(res.streamUrl);
      setIframeNonce((n) => n + 1);
      setLastElapsedMs(res.elapsedMs);
      setReusedWarm(res.reusedWarmHost);
      if (res.activeCampaign) {
        setSelectedCampaign(res.activeCampaign);
      }
      if (res.warning) {
        setError(res.warning);
      }
      const modeLabel = isolated
        ? `isolated (${res.session.instance})`
        : res.reusedWarmHost
          ? 'hot-switched warm host'
          : 'cold-started staged host';
      onToast(`Playtest ready in ${res.elapsedMs}ms (${modeLabel})`);
      appendLog(
        `start ${project.id}${selectedCampaign ? ` ${selectedCampaign}` : ''}`,
        !res.warning,
        formatOutput({ instance: res.session.instance, elapsedMs: res.elapsedMs, reusedWarmHost: res.reusedWarmHost, warning: res.warning }),
      );
      await refreshStatus(res.session.instance);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setError(msg);
      appendLog(`start ${project.id}`, false, msg);
    } finally {
      setBusy('');
    }
  };

  const handleAttach = async (instance: string) => {
    setBusy(`Attaching to ${instance}…`);
    setError('');
    try {
      const res = await apiJson<PlaytestStartResult>('/api/v1/playtest/start', {
        method: 'POST',
        body: JSON.stringify({ attachInstance: instance }),
      });
      setActiveInstance(res.session.instance);
      setStreamUrl(res.streamUrl);
      setIframeNonce((n) => n + 1);
      setLastElapsedMs(res.elapsedMs);
      setReusedWarm(true);
      onToast(`Attached to ${res.session.instance}`);
      await refreshStatus(res.session.instance);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy('');
    }
  };

  const handleReload = async () => {
    if (!activeInstance) return;
    setBusy('Reloading modules…');
    setError('');
    try {
      const res = await apiJson<PlaytestCommandResult>('/api/v1/playtest/reload', {
        method: 'POST',
        body: JSON.stringify({ instance: activeInstance }),
      });
      appendLog('tales.reload', res.ok, formatOutput(res.output ?? res.raw));
      onToast('Reloaded modules in playtest host');
      await refreshStatus(activeInstance);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setError(msg);
      appendLog('tales.reload', false, msg);
    } finally {
      setBusy('');
    }
  };

  const handleStop = async (instanceToStop?: string) => {
    const target = instanceToStop || activeInstance;
    if (!target) return;
    setBusy(`Stopping ${target}…`);
    setError('');
    try {
      await apiJson('/api/v1/playtest/stop', {
        method: 'POST',
        body: JSON.stringify({ instance: target }),
      });
      if (target === activeInstance) {
        setActiveInstance('');
        setStreamUrl('');
      }
      onToast(`Stopped ${target}`);
      appendLog(`stop ${target}`, true, 'stopped');
      await refreshStatus();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy('');
    }
  };

  const handleRefreshStage = async () => {
    setBusy('Rebuilding staged RustyTales.Game host (Release)…');
    setError('');
    try {
      const res = await apiJson<{ ok: boolean; output?: string; error?: string }>('/api/v1/playtest/stage', {
        method: 'POST',
      });
      setActiveInstance('');
      setStreamUrl('');
      appendLog('tales playtest stage', res.ok, res.output || res.error || 'ok');
      onToast('Staged RustyTales.Game host refreshed');
      await refreshStatus();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setError(msg);
      appendLog('tales playtest stage', false, msg);
    } finally {
      setBusy('');
    }
  };

  const handleSendCommand = async (rawCmd?: string) => {
    const cmd = (rawCmd ?? cmdInput).trim();
    if (!cmd) return;
    const target = activeInstance || status?.warmSession?.instance || 'hub-playtest';
    try {
      const res = await apiJson<PlaytestCommandResult>('/api/v1/playtest/cmd', {
        method: 'POST',
        body: JSON.stringify({ instance: target, command: cmd }),
      });
      appendLog(cmd, res.ok, formatOutput(res.output ?? res.raw));
      if (!rawCmd) setCmdInput('');
      await refreshStatus(target);
    } catch (e) {
      appendLog(cmd, false, e instanceof Error ? e.message : String(e));
    }
  };

  const stage = status?.stage;
  const sessions = status?.sessions ?? [];
  const iframeSrc = streamUrl || '';

  return (
    <section class="as-playtest-root">
      <div class="as-playtest-bar">
        <div class="as-playtest-bar-group">
          <span class={`as-pill ${activeSession ? 'as-pill-ok' : stage?.ready ? 'as-pill-muted' : 'as-pill-warn'}`}>
            {activeSession ? `● ${activeSession.instance}` : stage?.ready ? 'Idle' : 'Stage Missing'}
          </span>
          {stage?.metadata?.GitCommit && (
            <span
              class="as-pill as-pill-muted as-mono"
              title={`Staged ${stage.metadata.Configuration} build from ${stage.metadata.StagedAtUtc}`}
            >
              host {stage.metadata.GitCommit}
            </span>
          )}
          {lastElapsedMs !== null && activeSession && (
            <span class="as-muted as-mono" style="font-size:11px">
              {reusedWarm ? 'switched' : 'spawned'} in {lastElapsedMs}ms
            </span>
          )}
        </div>

        <div class="as-playtest-bar-group">
          <label class="as-playtest-field">
            <span>Campaign</span>
            <select
              class="as-select"
              value={selectedCampaign}
              disabled={Boolean(busy)}
              onChange={(e) => setSelectedCampaign((e.target as HTMLSelectElement).value)}
            >
              {campaignOptions.length === 0 && <option value="">(workspace default)</option>}
              {campaignOptions.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.label}
                </option>
              ))}
            </select>
          </label>
          <label class="as-playtest-field">
            <span>Seed</span>
            <input
              type="number"
              class="as-input as-playtest-seed"
              value={seed}
              disabled={Boolean(busy)}
              onInput={(e) => setSeed((e.target as HTMLInputElement).value)}
            />
          </label>
          <button
            type="button"
            class="as-btn as-btn-sm as-btn-primary"
            disabled={Boolean(busy) || (stage !== undefined && !stage.ready)}
            onClick={() => void handleStart()}
          >
            {busy ? busy : activeSession ? '▶ Switch' : '▶ Play'}
          </button>
          <button
            type="button"
            class="as-btn as-btn-sm"
            disabled={Boolean(busy) || !activeSession}
            title="Hot-reload modified Tales modules without restarting the host"
            onClick={() => void handleReload()}
          >
            ↻ Reload
          </button>
          <button
            type="button"
            class="as-btn as-btn-sm"
            disabled={Boolean(busy) || !activeSession}
            title="Stop active playtest host"
            onClick={() => void handleStop()}
          >
            ■ Stop
          </button>
          <button
            type="button"
            class="as-btn as-btn-sm"
            disabled={Boolean(busy) || (stage !== undefined && !stage.ready)}
            title="Spawn a separate isolated host alongside the warm slot"
            onClick={() => void handleStart({ isolated: true })}
          >
            ＋ Isolated
          </button>
        </div>

        <div class="as-playtest-bar-group">
          {streamUrl && (
            <a
              class="as-btn as-btn-sm"
              href={streamUrl}
              target="_blank"
              rel="noopener noreferrer"
              title="Open same-origin game stream in a dedicated browser tab"
            >
              ↗ Pop Out
            </a>
          )}
          <button
            type="button"
            class={`as-btn as-btn-sm ${consoleOpen ? 'active' : ''}`}
            onClick={() => setConsoleOpen((v) => !v)}
          >
            &gt;_ Console
          </button>
          {stage?.canRefresh && (
            <button
              type="button"
              class="as-btn as-btn-sm"
              disabled={Boolean(busy) || status?.refreshingStage}
              title={`Rebuild staged host (${stage.refreshSource ?? 'tales playtest stage'})`}
              onClick={() => void handleRefreshStage()}
            >
              ⚙ Refresh Host
            </button>
          )}
        </div>
      </div>

      {sessions.length > 0 && (
        <div class="as-playtest-sessions">
          <span class="as-muted" style="font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:0.05em">
            Active Hosts ({sessions.length}):
          </span>
          {sessions.map((s) => {
            const isActive = s.instance === activeInstance;
            return (
              <div key={s.instance} class={`as-playtest-session-chip ${isActive ? 'active' : ''}`}>
                <button
                  type="button"
                  class="as-playtest-session-btn"
                  title={`Attach / Spectate ${s.instance} (port ${s.port}, source: ${s.source})`}
                  onClick={() => void handleAttach(s.instance)}
                >
                  <span>{sourceIcon(s.source)}</span>
                  <strong>{s.instance}</strong>
                  {s.label && s.label !== s.instance && <span class="as-muted">· {s.label}</span>}
                  <span class="as-muted as-mono">:{s.port}</span>
                </button>
                {s.source !== 'rusty-dev' && (
                  <button
                    type="button"
                    class="as-playtest-session-kill"
                    title={`Stop ${s.instance}`}
                    onClick={() => void handleStop(s.instance)}
                  >
                    ×
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}

      {error && <div class="as-error" style="margin:8px 14px 0">{error}</div>}

      <div class="as-playtest-body">
        <div class="as-playtest-stage">
          {iframeSrc ? (
            <iframe
              key={`${activeInstance}-${iframeNonce}`}
              class="as-playtest-iframe"
              src={iframeSrc}
              title={`Rusty Tales Playtest (${activeInstance})`}
              allow="autoplay; fullscreen; pointer-lock"
            />
          ) : (
            <div class="as-playtest-empty">
              <div class="as-playtest-empty-card">
                <div class="as-playtest-empty-icon">🎮</div>
                <h2 style="margin:0 0 6px">{project.title} — Staged Playtest</h2>
                <p class="as-muted" style="margin:0 0 14px;line-height:1.5">
                  Runs via the shared Hub staged <code>RustyTales.Game</code> binary and streams same-origin over HTTPS.
                  Switching projects hot-swaps the workspace in under a second with zero MSBuild wait.
                </p>
                <div class="as-playtest-meta-grid">
                  <div>
                    <span class="as-muted">Workspace</span>
                    <div class="as-mono">{project.playtestWorkspace || project.rootDir}</div>
                  </div>
                  <div>
                    <span class="as-muted">Default Campaign</span>
                    <div class="as-mono">{selectedCampaign || '(select on start)'}</div>
                  </div>
                  <div>
                    <span class="as-muted">Staged Host</span>
                    <div class="as-mono">
                      {loadingStatus
                        ? 'Checking…'
                        : stage?.ready
                          ? `${stage.metadata?.Configuration ?? 'Release'} · ${stage.metadata?.GitCommit ?? 'ready'}`
                          : stage?.error || 'Not staged'}
                    </div>
                  </div>
                </div>
                <div style="display:flex;gap:10px;flex-wrap:wrap;justify-content:center;margin-top:16px">
                  <button
                    type="button"
                    class="as-btn as-btn-primary"
                    disabled={Boolean(busy) || !stage?.ready}
                    onClick={() => void handleStart()}
                  >
                    {busy || `▶ Launch ${selectedCampaign || project.title}`}
                  </button>
                  {!stage?.ready && stage?.canRefresh && (
                    <button
                      type="button"
                      class="as-btn"
                      disabled={Boolean(busy)}
                      onClick={() => void handleRefreshStage()}
                    >
                      ⚙ Stage Host Now
                    </button>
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
              <span class="as-muted as-mono">{activeInstance || 'hub-playtest'}</span>
            </div>
            <div class="as-playtest-quick-cmds">
              {QUICK_COMMANDS.map((cmd) => (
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
                placeholder="tales.play move n"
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
                  Run any live-debug command (e.g. <code>tales.state</code>, <code>tales.play look</code>, <code>tales.event ...</code>).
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
