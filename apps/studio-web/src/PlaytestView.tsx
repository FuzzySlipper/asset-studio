import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  apiJson,
  type PlaytestCommandResult,
  type PlaytestSessionSummary,
  type PlaytestStartResult,
  type PlaytestStatusPayload,
  type PlaytestWebPackResult,
  type ProjectSummary,
} from './api.js';

interface PlaytestViewProps {
  project: ProjectSummary;
  onToast: (msg: string) => void;
}

type PlaytestMode = 'streamed' | 'browser';

interface ConsoleEntry {
  id: number;
  ts: string;
  command: string;
  ok: boolean;
  output: string;
}

interface TalesBrowserWindow extends Window {
  rustyDebug?: {
    execute: (command: string) => Promise<unknown>;
  };
  rustyContent?: {
    install: (url: string) => Promise<unknown>;
  };
  talesWorkspace?: {
    reload: (base?: string) => Promise<{
      installed?: string[];
      notes?: string[];
      milliseconds?: number;
      [key: string]: unknown;
    }>;
  };
}

const STREAMED_QUICK_COMMANDS = [
  'tales.state',
  'tales.observe',
  'tales.campaigns',
  'tales.workspace status',
  'tales.reload',
];

const BROWSER_QUICK_COMMANDS = [
  'tales.state',
  'tales.observe',
  'tales.campaigns',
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

interface ParsedDebugResult {
  ok: boolean;
  parsed: unknown;
  text: string;
}

function parseBrowserDebugResult(raw: unknown): ParsedDebugResult {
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
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        return { ok: true, parsed, text: formatOutput(parsed) };
      } catch {
        // keep string
      }
    }
    return { ok: true, parsed: raw, text: raw };
  }
  return { ok: true, parsed: raw, text: formatOutput(raw) };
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

function extractActiveCampaignFromState(state: unknown): { screen: string; campaign: string } {
  if (!state || typeof state !== 'object') return { screen: '', campaign: '' };
  const obj = state as Record<string, unknown>;
  const screen = typeof obj.screen === 'string' ? obj.screen.toLowerCase() : '';
  const rawCamp = typeof obj.campaign === 'string' ? obj.campaign : typeof obj.campaignId === 'string' ? obj.campaignId : '';
  // QualifiedId in tales.state looks like "module-id:campaign-id" (or "module-id@version"); extract the module/bundle ID.
  const campaign = rawCamp.split(/[:@]/)[0].trim();
  return { screen, campaign };
}

function extractCampaignIdsFromResult(val: unknown): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (id: unknown) => {
    if (typeof id === 'string' && id.trim() && !seen.has(id.trim())) {
      seen.add(id.trim());
      out.push(id.trim());
    }
  };
  const visit = (node: unknown) => {
    if (!node) return;
    if (typeof node === 'string') {
      try {
        visit(JSON.parse(node));
        return;
      } catch {
        for (const line of node.split(/\r?\n/)) {
          const m = line.trim().match(/^([a-zA-Z0-9._-]+)(?:\s|$)/);
          if (m && m[1] !== 'campaigns:' && m[1] !== 'id') add(m[1]);
        }
        return;
      }
    }
    if (Array.isArray(node)) {
      for (const item of node) {
        if (typeof item === 'string') add(item);
        else if (item && typeof item === 'object') {
          const obj = item as Record<string, unknown>;
          add(obj.id ?? obj.campaignId ?? obj.campaign);
        }
      }
      return;
    }
    if (typeof node === 'object') {
      const obj = node as Record<string, unknown>;
      if (Array.isArray(obj.campaigns)) visit(obj.campaigns);
      else if (Array.isArray(obj.items)) visit(obj.items);
      else if (obj.message !== undefined) visit(obj.message);
      else if (obj.output !== undefined) visit(obj.output);
      else if (obj.data !== undefined) visit(obj.data);
    }
  };
  visit(val);
  return out;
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

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

export function PlaytestView({ project, onToast }: PlaytestViewProps) {
  const [mode, setMode] = useState<PlaytestMode>('streamed');
  const [status, setStatus] = useState<PlaytestStatusPayload | null>(null);
  const [loadingStatus, setLoadingStatus] = useState<boolean>(true);
  const [busy, setBusy] = useState<string>('');
  const [error, setError] = useState<string>('');
  const [selectedCampaign, setSelectedCampaign] = useState<string>(project.playtestDefaultCampaign ?? '');
  const [seed, setSeed] = useState<string>('42');

  // Streamed mode state
  const [activeInstance, setActiveInstance] = useState<string>('');
  const [streamUrl, setStreamUrl] = useState<string>('');
  const [iframeNonce, setIframeNonce] = useState<number>(1);
  const [lastElapsedMs, setLastElapsedMs] = useState<number | null>(null);
  const [reusedWarm, setReusedWarm] = useState<boolean>(false);

  // Browser mode state
  const browserIframeRef = useRef<HTMLIFrameElement | null>(null);
  const [browserRunning, setBrowserRunning] = useState<boolean>(false);
  const [browserReady, setBrowserReady] = useState<boolean>(false);
  const [browserNonce, setBrowserNonce] = useState<number>(1);
  const [browserProjectId, setBrowserProjectId] = useState<string>('');
  const [browserLoadMs, setBrowserLoadMs] = useState<number | null>(null);
  const [browserPackMs, setBrowserPackMs] = useState<number | null>(null);
  const [browserState, setBrowserState] = useState<unknown>(null);
  const [browserCampaigns, setBrowserCampaigns] = useState<string[]>([]);
  const [browserNotes, setBrowserNotes] = useState<string[]>([]);
  const [browserNeedsRefresh, setBrowserNeedsRefresh] = useState<boolean>(false);
  const [webBuildLogOpen, setWebBuildLogOpen] = useState<boolean>(false);
  const [startingWebRebuild, setStartingWebRebuild] = useState<boolean>(false);
  const prevRebuildingWebRef = useRef<boolean>(false);
  const [webGpuSupport, setWebGpuSupport] = useState<'checking' | 'supported' | 'unsupported'>('checking');

  // Console & state drawer
  const [consoleOpen, setConsoleOpen] = useState<boolean>(false);
  const [cmdInput, setCmdInput] = useState<string>('');
  const [consoleLog, setConsoleLog] = useState<ConsoleEntry[]>([]);
  const nextLogId = useRef<number>(1);

  const isSecureContext =
    typeof window !== 'undefined' &&
    (window.isSecureContext ||
      window.location.hostname === 'localhost' ||
      window.location.hostname === '127.0.0.1');

  // Probe WebGPU availability once.
  useEffect(() => {
    let alive = true;
    const nav = navigator as Navigator & { gpu?: { requestAdapter?: () => Promise<unknown> } };
    if (!isSecureContext) {
      setWebGpuSupport('unsupported');
      return;
    }
    if (!nav?.gpu || typeof nav.gpu.requestAdapter !== 'function') {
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

  // Sync default campaign when switching projects in Hub.
  useEffect(() => {
    setSelectedCampaign(project.playtestDefaultCampaign ?? project.playtestCampaigns?.[0]?.id ?? '');
    setError('');
    setBrowserNotes([]);
    if (browserProjectId && browserProjectId !== project.id) {
      setBrowserCampaigns([]);
    }
  }, [project.id, project.playtestDefaultCampaign, browserProjectId]);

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

  const isRebuildingWeb = Boolean(status?.rebuildingWeb) || startingWebRebuild;

  useEffect(() => {
    setLoadingStatus(true);
    void refreshStatus(activeInstance || undefined);
    const intervalMs = status?.rebuildingWeb || startingWebRebuild ? 2000 : 6000;
    const timer = window.setInterval(() => {
      void refreshStatus(activeInstance || undefined);
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [refreshStatus, activeInstance, status?.rebuildingWeb, startingWebRebuild]);

  // Detect background web rebuild completion and report clearly.
  useEffect(() => {
    const nowRebuilding = Boolean(status?.rebuildingWeb);
    if (nowRebuilding) {
      setStartingWebRebuild(false);
    }
    if (prevRebuildingWebRef.current && !nowRebuilding) {
      if (status?.lastWebBuildError) {
        setError(`Browser page rebuild failed: ${status.lastWebBuildError}`);
        setWebBuildLogOpen(true);
        appendLog('rusty build --web', false, status.lastWebBuildOutput || status.lastWebBuildError);
      } else {
        const dur = status?.lastWebBuildDurationMs ? ` in ${formatDuration(status.lastWebBuildDurationMs)}` : '';
        onToast(`Browser page rebuilt${dur}`);
        appendLog('rusty build --web', true, status?.lastWebBuildOutput || 'ok');
        if (browserRunning) {
          setBrowserNeedsRefresh(true);
        }
      }
    }
    prevRebuildingWebRef.current = nowRebuilding;
  }, [
    status?.rebuildingWeb,
    status?.lastWebBuildError,
    status?.lastWebBuildOutput,
    status?.lastWebBuildDurationMs,
    appendLog,
    onToast,
    browserRunning,
  ]);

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
    const liveList = mode === 'browser' ? browserCampaigns : status?.activeCampaigns ?? [];
    for (const id of liveList) {
      if (!map.has(id)) map.set(id, id);
    }
    return Array.from(map.entries()).map(([id, label]) => ({ id, label }));
  }, [project.playtestCampaigns, status?.project?.campaigns, status?.activeCampaigns, browserCampaigns, mode]);

  const activeSession = useMemo(
    () => status?.sessions.find((s) => s.instance === activeInstance) ?? null,
    [status?.sessions, activeInstance],
  );

  // ---- Browser mode helpers ----
  const waitForBrowserBridge = useCallback(async (timeoutMs = 120_000): Promise<TalesBrowserWindow> => {
    const deadline = Date.now() + timeoutMs;
    let debugSeenAt: number | null = null;
    while (Date.now() < deadline) {
      const iframe = browserIframeRef.current;
      const win = iframe?.contentWindow as TalesBrowserWindow | null;
      if (win) {
        try {
          const failureEl = win.document?.querySelector('#rusty-runtime-shell-failure');
          if (failureEl && failureEl.textContent?.trim()) {
            throw new Error(failureEl.textContent.trim());
          }
          if (win.rustyDebug && win.talesWorkspace) {
            return win;
          }
          if (win.rustyDebug && !win.talesWorkspace) {
            if (debugSeenAt === null) debugSeenAt = Date.now();
            const hostState = win.document?.body?.dataset?.rustyProductHostState;
            const uiMounted = Boolean(hostState && hostState !== 'starting');
            if ((uiMounted && Date.now() - debugSeenAt > 1500) || Date.now() - debugSeenAt > 8000) {
              throw new Error(
                'Built browser page does not expose talesWorkspace (it was built before workspace-reload support). Click "Rebuild Page" to update it.',
              );
            }
          }
        } catch (err) {
          if (err instanceof Error && !err.message.includes('cross-origin')) {
            throw err;
          }
        }
      }
      await new Promise((r) => window.setTimeout(r, 120));
    }
    throw new Error('Timed out waiting for Rusty Tales browser page (rustyDebug / talesWorkspace) to initialize.');
  }, []);

  const packWorkspaceForBrowser = useCallback(async (): Promise<PlaytestWebPackResult> => {
    return apiJson<PlaytestWebPackResult>('/api/v1/playtest/web/pack', {
      method: 'POST',
      body: JSON.stringify({
        projectId: project.id,
        workspaceRoot: project.playtestWorkspace || project.rootDir,
      }),
    });
  }, [project.id, project.playtestWorkspace, project.rootDir]);

  const refreshBrowserStateAndCampaigns = useCallback(async (win: TalesBrowserWindow): Promise<unknown> => {
    try {
      const rawCamps = await win.rustyDebug?.execute('tales.campaigns');
      const parsedCamps = parseBrowserDebugResult(rawCamps);
      const ids = extractCampaignIdsFromResult(parsedCamps.parsed);
      if (ids.length > 0) setBrowserCampaigns(ids);
    } catch {
      // Non-fatal
    }
    try {
      const rawState = await win.rustyDebug?.execute('tales.state');
      const parsedState = parseBrowserDebugResult(rawState);
      setBrowserState(parsedState.parsed);
      return parsedState.parsed;
    } catch {
      // Non-fatal
      return null;
    }
  }, []);

  const handleBrowserStart = async (opts?: { forceReloadIframe?: boolean }) => {
    if (!isSecureContext) {
      setError('In-browser playtest requires HTTPS or localhost for WebGPU and saved files.');
      return;
    }
    if (webGpuSupport === 'unsupported') {
      setError('WebGPU is unavailable in this browser. Use Chrome or Edge, or switch to Streamed.');
      return;
    }
    if (!status?.web?.ready) {
      setError(status?.web?.error || 'Tales browser build is not ready yet.');
      return;
    }

    setError('');
    setBrowserNotes([]);
    setBrowserNeedsRefresh(false);
    const totalStart = performance.now();
    try {
      setBusy('Packing workspace modules…');
      const pack = await packWorkspaceForBrowser();
      setBrowserPackMs(pack.elapsedMs);
      if (pack.notes && pack.notes.length > 0) {
        setBrowserNotes(pack.notes);
      }
      appendLog(
        `pack ${project.id}`,
        !pack.hasWarnings,
        formatOutput({
          modules: pack.modules,
          dependencies: pack.dependencies,
          notes: pack.notes,
          elapsedMs: pack.elapsedMs,
        }),
      );

      let win: TalesBrowserWindow;
      let bootStart: number | null = null;
      const alreadyLoaded =
        !opts?.forceReloadIframe &&
        browserRunning &&
        browserReady &&
        browserIframeRef.current?.contentWindow;
      if (!alreadyLoaded) {
        setBusy('Loading browser runtime (WASM + WebGPU)…');
        bootStart = performance.now();
        setBrowserRunning(true);
        setBrowserReady(false);
        setBrowserNonce((n) => n + 1);
        // Yield a frame so Preact mounts the iframe before polling its contentWindow.
        await new Promise((r) => window.setTimeout(r, 80));
        win = await waitForBrowserBridge();
      } else {
        win = browserIframeRef.current!.contentWindow as TalesBrowserWindow;
      }

      setBusy('Installing packed modules & booting game…');
      const reloadRes = await win.talesWorkspace!.reload(pack.workspaceBaseUrl);
      if (bootStart !== null) {
        const loadMs = Math.round(performance.now() - bootStart);
        setBrowserLoadMs(loadMs);
        appendLog('browser.boot', true, `ready in ${formatDuration(loadMs)}`);
      }
      setBrowserReady(true);
      setBrowserProjectId(project.id);
      if (reloadRes?.notes && reloadRes.notes.length > 0) {
        setBrowserNotes(reloadRes.notes);
      }
      const reloadParsed = parseBrowserDebugResult(reloadRes);
      appendLog('talesWorkspace.reload', reloadParsed.ok, formatOutput(reloadRes));

      await refreshBrowserStateAndCampaigns(win);

      const campToRun = selectedCampaign || project.playtestDefaultCampaign || '';
      const parsedSeed = Number.parseInt(seed, 10);
      const effectiveSeed = Number.isFinite(parsedSeed) && parsedSeed > 0 ? parsedSeed : 42;
      if (campToRun) {
        setBusy(`Starting ${campToRun}…`);
        const startCmd = `tales.start ${campToRun} ${effectiveSeed}`;
        const rawStart = await win.rustyDebug!.execute(startCmd);
        const startParsed = parseBrowserDebugResult(rawStart);
        appendLog(startCmd, startParsed.ok, startParsed.text);
        if (!startParsed.ok) {
          setError(`${startCmd} failed: ${startParsed.text}`);
        }
        await refreshBrowserStateAndCampaigns(win);
      }

      const elapsed = Math.round(performance.now() - totalStart);
      onToast(
        pack.hasWarnings
          ? `Browser playtest loaded with module notes in ${formatDuration(elapsed)}`
          : `Browser playtest ready in ${formatDuration(elapsed)} (pack ${pack.elapsedMs}ms)`,
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setError(msg);
      appendLog('browser.start', false, msg);
    } finally {
      setBusy('');
    }
  };

  const handleBrowserReload = async () => {
    const win = browserIframeRef.current?.contentWindow as TalesBrowserWindow | null;
    if (!browserRunning || !win?.talesWorkspace || !win?.rustyDebug) {
      setError('Start the browser session first before reloading.');
      return;
    }
    setError('');
    setBrowserNotes([]);
    const t0 = performance.now();
    try {
      setBusy('Packing changed modules…');
      const pack = await packWorkspaceForBrowser();
      setBrowserPackMs(pack.elapsedMs);
      if (pack.notes && pack.notes.length > 0) {
        setBrowserNotes(pack.notes);
      }

      setBusy('Reloading modules in browser…');
      const reloadRes = await win.talesWorkspace.reload(pack.workspaceBaseUrl);
      if (reloadRes?.notes && reloadRes.notes.length > 0) {
        setBrowserNotes(reloadRes.notes);
      }
      const reloadParsed = parseBrowserDebugResult(reloadRes);
      appendLog(
        'talesWorkspace.reload',
        reloadParsed.ok && !pack.hasWarnings,
        formatOutput({ packMs: pack.elapsedMs, ...reloadRes }),
      );
      setBrowserProjectId(project.id);

      const latestState = await refreshBrowserStateAndCampaigns(win);
      const active = extractActiveCampaignFromState(latestState);
      const campToRestart = active.screen && active.screen !== 'title'
        ? active.campaign || selectedCampaign || project.playtestDefaultCampaign || ''
        : '';
      if (campToRestart) {
        setBusy(`Restarting ${campToRestart}…`);
        const parsedSeed = Number.parseInt(seed, 10);
        const effectiveSeed = Number.isFinite(parsedSeed) && parsedSeed > 0 ? parsedSeed : 42;
        const startCmd = `tales.start ${campToRestart} ${effectiveSeed}`;
        const rawStart = await win.rustyDebug.execute(startCmd);
        const startParsed = parseBrowserDebugResult(rawStart);
        appendLog(startCmd, startParsed.ok, startParsed.text);
        if (!startParsed.ok) {
          setError(`${startCmd} failed: ${startParsed.text}`);
        }
        await refreshBrowserStateAndCampaigns(win);
      }

      const totalMs = Math.round(performance.now() - t0);
      onToast(
        pack.hasWarnings
          ? `Reloaded with module notes (${formatDuration(totalMs)} · pack ${pack.elapsedMs}ms)`
          : `Reloaded in browser (${formatDuration(totalMs)} · pack ${pack.elapsedMs}ms)`,
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setError(msg);
      appendLog('talesWorkspace.reload', false, msg);
    } finally {
      setBusy('');
    }
  };

  const handleBrowserStop = () => {
    setBrowserRunning(false);
    setBrowserReady(false);
    setBrowserProjectId('');
    setBrowserState(null);
    setBrowserNotes([]);
    setBrowserNeedsRefresh(false);
    onToast('Closed in-browser playtest session');
    appendLog('browser.stop', true, 'stopped');
  };

  const handleRebuildWeb = async () => {
    setError('');
    setStartingWebRebuild(true);
    try {
      const res = await apiJson<{ ok: boolean; started?: boolean; alreadyRunning?: boolean; error?: string }>(
        '/api/v1/playtest/web/rebuild',
        { method: 'POST' },
      );
      if (!res.ok) {
        throw new Error(res.error || 'Failed to start browser page rebuild');
      }
      prevRebuildingWebRef.current = true;
      onToast(res.alreadyRunning ? 'Browser page rebuild is already running…' : 'Started rebuilding Rusty Tales browser page…');
      appendLog('rusty build --web', true, res.alreadyRunning ? 'already running' : 'started background rebuild');
      await refreshStatus();
    } catch (e) {
      setStartingWebRebuild(false);
      const msg = e instanceof Error ? e.message : String(e);
      setError(msg);
      appendLog('rusty build --web', false, msg);
    }
  };

  // ---- Streamed mode handlers ----
  const handleStart = async (opts?: { isolated?: boolean; reload?: boolean }) => {
    if (mode === 'browser') {
      await handleBrowserStart();
      return;
    }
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
    setMode('streamed');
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
    if (mode === 'browser') {
      await handleBrowserReload();
      return;
    }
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
    if (mode === 'browser' && !instanceToStop) {
      handleBrowserStop();
      return;
    }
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
    if (mode === 'browser') {
      const win = browserIframeRef.current?.contentWindow as TalesBrowserWindow | null;
      if (!browserRunning || !win?.rustyDebug) {
        appendLog(cmd, false, 'Browser playtest session is not running.');
        return;
      }
      try {
        const rawRes = await win.rustyDebug.execute(cmd);
        const parsed = parseBrowserDebugResult(rawRes);
        appendLog(cmd, parsed.ok, parsed.text);
        if (!rawCmd) setCmdInput('');
        if (cmd === 'tales.state') {
          setBrowserState(parsed.parsed);
        } else {
          await refreshBrowserStateAndCampaigns(win);
        }
      } catch (e) {
        appendLog(cmd, false, e instanceof Error ? e.message : String(e));
      }
      return;
    }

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
  const web = status?.web;
  const sessions = status?.sessions ?? [];
  const iframeSrc = streamUrl || '';
  const browserBlockedReason =
    !isSecureContext
      ? 'Browser playtest needs HTTPS or localhost for WebGPU and saved files. Plain HTTP LAN addresses cannot run WebGPU.'
      : webGpuSupport === 'unsupported'
        ? 'This browser does not expose WebGPU (only Chromium browsers such as Chrome or Edge are supported for in-browser playtest).'
        : web && !web.ready
          ? web.error || 'Tales browser build is not available.'
          : '';
  const canStartBrowser = !browserBlockedReason && Boolean(web?.ready) && webGpuSupport === 'supported';
  const currentStateObj = mode === 'browser' ? browserState : status?.activeState;
  const quickCommands = mode === 'browser' ? BROWSER_QUICK_COMMANDS : STREAMED_QUICK_COMMANDS;

  return (
    <section class="as-playtest-root">
      <div class="as-playtest-bar">
        <div class="as-playtest-bar-group">
          <div class="as-playtest-mode-toggle" role="tablist" aria-label="Playtest Mode">
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'streamed'}
              class={`as-btn as-btn-sm ${mode === 'streamed' ? 'as-btn-primary' : ''}`}
              onClick={() => {
                setMode('streamed');
                setError('');
              }}
              title="Run on the server's staged host and stream video/input (supports attach, tales live, and agent sessions)"
            >
              📡 Streamed
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'browser'}
              class={`as-btn as-btn-sm ${mode === 'browser' ? 'as-btn-primary' : ''}`}
              onClick={() => {
                setMode('browser');
                setError('');
              }}
              title="Run Rusty Tales locally in your browser via WebGPU (no host process on the server)"
            >
              🌐 Play in Browser
            </button>
          </div>

          {mode === 'streamed' ? (
            <>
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
            </>
          ) : (
            <>
              <span
                class={`as-pill ${
                  browserRunning && browserReady
                    ? 'as-pill-ok'
                    : browserBlockedReason
                      ? 'as-pill-warn'
                      : 'as-pill-muted'
                }`}
              >
                {browserRunning ? (browserReady ? '● In Browser' : 'Booting…') : web?.ready ? 'Ready' : 'Not Built'}
              </span>
              {web?.builtCommit && (
                <span
                  class={`as-pill as-mono ${web.stale ? 'as-pill-warn' : 'as-pill-muted'}`}
                  title={web.stale ? `Stale: ${web.staleReason}` : `Built ${web.builtAtUtc ?? ''}`}
                >
                  web {web.builtCommit.slice(0, 10)}{web.stale ? ' (stale)' : ''}
                </span>
              )}
              {browserLoadMs !== null && browserRunning && (
                <span class="as-muted as-mono" style="font-size:11px">
                  load {formatDuration(browserLoadMs)}
                  {browserPackMs !== null ? ` · pack ${browserPackMs}ms` : ''}
                </span>
              )}
            </>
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
            disabled={
              Boolean(busy) ||
              (mode === 'streamed' ? stage !== undefined && !stage.ready : !canStartBrowser)
            }
            onClick={() => void handleStart()}
          >
            {busy
              ? busy
              : mode === 'browser'
                ? browserRunning
                  ? '▶ Start / Switch'
                  : '▶ Play in Browser'
                : activeSession
                  ? '▶ Switch'
                  : '▶ Play'}
          </button>
          <button
            type="button"
            class="as-btn as-btn-sm"
            disabled={Boolean(busy) || (mode === 'browser' ? !browserRunning || !browserReady : !activeSession)}
            title={
              mode === 'browser'
                ? 'Pack changed modules on the server and hot-reload them into the browser page'
                : 'Hot-reload modified Tales modules without restarting the host'
            }
            onClick={() => void handleReload()}
          >
            ↻ Reload
          </button>
          <button
            type="button"
            class="as-btn as-btn-sm"
            disabled={Boolean(busy) || (mode === 'browser' ? !browserRunning : !activeSession)}
            title={mode === 'browser' ? 'Close in-browser session' : 'Stop active playtest host'}
            onClick={() => void handleStop()}
          >
            ■ Stop
          </button>
          {mode === 'streamed' && (
            <button
              type="button"
              class="as-btn as-btn-sm"
              disabled={Boolean(busy) || (stage !== undefined && !stage.ready)}
              title="Spawn a separate isolated host alongside the warm slot"
              onClick={() => void handleStart({ isolated: true })}
            >
              ＋ Isolated
            </button>
          )}
        </div>

        <div class="as-playtest-bar-group">
          {mode === 'streamed' && streamUrl && (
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
            &gt;_ Console &amp; State
          </button>
          {mode === 'streamed' && stage?.canRefresh && (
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
          {mode === 'browser' && web?.canRebuild && (
            <button
              type="button"
              class="as-btn as-btn-sm"
              disabled={Boolean(busy) || isRebuildingWeb}
              title={`Rebuild Tales browser page (${web.rebuildCommand ?? 'rusty build --web'})`}
              onClick={() => void handleRebuildWeb()}
            >
              {isRebuildingWeb ? '⚙ Rebuilding…' : '⚙ Rebuild Page'}
            </button>
          )}
        </div>
      </div>

      {/* Fixed wrapper keeps .as-playtest-body at a stable child index so toggling banners/errors never moves or reloads the iframe. */}
      <div class="as-playtest-banners">
      {mode === 'streamed' && sessions.length > 0 && (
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

      {mode === 'browser' && isRebuildingWeb && (
        <div class="as-playtest-banner info">
          <div style="flex:1;min-width:220px">
            <strong>Rebuilding Tales browser page…</strong>
            {status?.webBuildElapsedMs ? ` (${Math.round(status.webBuildElapsedMs / 1000)}s)` : ''}
            {lastNonEmptyLine(status?.lastWebBuildOutput) && (
              <span class="as-muted as-mono" style="margin-left:8px;font-size:11px">
                {lastNonEmptyLine(status?.lastWebBuildOutput)}
              </span>
            )}
          </div>
          <div class="as-playtest-banner-actions">
            {status?.lastWebBuildOutput && (
              <button
                type="button"
                class="as-btn as-btn-sm"
                onClick={() => setWebBuildLogOpen((v) => !v)}
              >
                {webBuildLogOpen ? 'Hide Log' : 'Show Log'}
              </button>
            )}
          </div>
          {webBuildLogOpen && status?.lastWebBuildOutput && (
            <pre class="as-playtest-build-log">{status.lastWebBuildOutput}</pre>
          )}
        </div>
      )}

      {mode === 'browser' && !isRebuildingWeb && status?.lastWebBuildError && (
        <div class="as-playtest-banner warn">
          <div style="flex:1;min-width:220px">
            <strong>Last browser page rebuild failed:</strong> {status.lastWebBuildError}
          </div>
          <div class="as-playtest-banner-actions">
            {status?.lastWebBuildOutput && (
              <button
                type="button"
                class="as-btn as-btn-sm"
                onClick={() => setWebBuildLogOpen((v) => !v)}
              >
                {webBuildLogOpen ? 'Hide Log' : 'Show Log'}
              </button>
            )}
            {web?.canRebuild && (
              <button
                type="button"
                class="as-btn as-btn-sm as-btn-primary"
                disabled={Boolean(busy)}
                onClick={() => void handleRebuildWeb()}
              >
                ⚙ Retry Rebuild
              </button>
            )}
          </div>
          {webBuildLogOpen && status?.lastWebBuildOutput && (
            <pre class="as-playtest-build-log">{status.lastWebBuildOutput}</pre>
          )}
        </div>
      )}

      {mode === 'browser' && !isRebuildingWeb && browserNeedsRefresh && browserRunning && (
        <div class="as-playtest-banner info">
          <div>
            <strong>Fresh browser page build is ready</strong>
            {web?.builtCommit ? ` (${web.builtCommit.slice(0, 10)})` : ''}. Reload the runtime to run the new build.
          </div>
          <div class="as-playtest-banner-actions">
            <button
              type="button"
              class="as-btn as-btn-sm as-btn-primary"
              disabled={Boolean(busy)}
              onClick={() => void handleBrowserStart({ forceReloadIframe: true })}
            >
              ↻ Reload Runtime
            </button>
          </div>
        </div>
      )}

      {mode === 'browser' && !isRebuildingWeb && web?.ready && web.stale && (
        <div class="as-playtest-banner warn">
          <div>
            <strong>Built browser page is older than Tales&apos; code</strong>
            {web.staleReason ? ` (${web.staleReason}). ` : '. '}
            {web.canRebuild ? (
              <>Click Rebuild to update from Studio, or run: <code class="as-mono">{web.rebuildCommand}</code></>
            ) : (
              <>Rebuild with: <code class="as-mono">{web.rebuildCommand}</code></>
            )}
          </div>
          <div class="as-playtest-banner-actions">
            {web.canRebuild && (
              <button
                type="button"
                class="as-btn as-btn-sm as-btn-primary"
                disabled={Boolean(busy) || isRebuildingWeb}
                onClick={() => void handleRebuildWeb()}
              >
                ⚙ Rebuild Now
              </button>
            )}
            {web.rebuildCommand && (
              <button
                type="button"
                class="as-btn as-btn-sm"
                onClick={() => {
                  void navigator.clipboard?.writeText(web.rebuildCommand!);
                  onToast('Copied rebuild command');
                }}
              >
                Copy
              </button>
            )}
          </div>
        </div>
      )}

      {mode === 'browser' && browserNotes.length > 0 && (
        <div class="as-playtest-banner info">
          <div>
            <strong>Workspace notes:</strong> {browserNotes.join(' · ')}
          </div>
        </div>
      )}

      {error && <div class="as-error" style="margin:8px 14px 0">{error}</div>}
      </div>

      <div class="as-playtest-body">
        <div class="as-playtest-stage">
          {mode === 'browser' ? (
            browserRunning ? (
              <iframe
                key={`browser-${browserNonce}`}
                ref={browserIframeRef}
                class="as-playtest-iframe"
                src={web?.pageUrl || '/playtest-web/'}
                title={`Rusty Tales In-Browser Playtest (${project.title})`}
                allow="autoplay; fullscreen"
              />
            ) : (
              <div class="as-playtest-empty">
                <div class="as-playtest-empty-card">
                  <div class="as-playtest-empty-icon">🌐</div>
                  <h2 style="margin:0 0 6px">{project.title} — Play in Browser</h2>
                  <p class="as-muted" style="margin:0 0 14px;line-height:1.5">
                    Runs Rusty Tales directly on your GPU via WebGPU in this tab — no game host process on the server.
                    Reload packs changed workspace modules on the server and hot-reloads them without refreshing the page.
                  </p>

                  {browserBlockedReason && (
                    <div class="as-error" style="margin:0 0 14px;text-align:left">
                      <div>{browserBlockedReason}</div>
                      {web?.rebuildCommand && web && !web.ready && (
                        <div class="as-mono" style="margin-top:6px;font-size:11.5px">
                          {web.rebuildCommand}
                        </div>
                      )}
                      <div style="margin-top:10px;display:flex;gap:8px;flex-wrap:wrap">
                        {web && !web.ready && web.canRebuild && (
                          <button
                            type="button"
                            class="as-btn as-btn-sm as-btn-primary"
                            disabled={Boolean(busy) || isRebuildingWeb}
                            onClick={() => void handleRebuildWeb()}
                          >
                            {isRebuildingWeb ? '⚙ Building Browser Page…' : '⚙ Build Browser Page Now'}
                          </button>
                        )}
                        <button
                          type="button"
                          class={`as-btn as-btn-sm ${web && !web.ready && web.canRebuild ? '' : 'as-btn-primary'}`}
                          onClick={() => {
                            setMode('streamed');
                            setError('');
                          }}
                        >
                          📡 Use Streamed Mode Instead
                        </button>
                      </div>
                    </div>
                  )}

                  <div class="as-playtest-meta-grid">
                    <div>
                      <span class="as-muted">Workspace</span>
                      <div class="as-mono">{project.playtestWorkspace || project.rootDir}</div>
                    </div>
                    <div>
                      <span class="as-muted">Browser Build</span>
                      <div class="as-mono">
                        {loadingStatus
                          ? 'Checking…'
                          : web?.ready
                            ? `${web.builtCommit?.slice(0, 10) || 'ready'}${web.stale ? ' (older than HEAD)' : ' (fresh)'}`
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
                      disabled={Boolean(busy) || !canStartBrowser}
                      onClick={() => void handleBrowserStart()}
                    >
                      {busy || `▶ Play ${selectedCampaign || project.title} in Browser`}
                    </button>
                    <button
                      type="button"
                      class="as-btn"
                      onClick={() => {
                        setMode('streamed');
                        setError('');
                      }}
                    >
                      📡 Switch to Streamed
                    </button>
                  </div>
                </div>
              </div>
            )
          ) : iframeSrc ? (
            <iframe
              key={`${activeInstance}-${iframeNonce}`}
              class="as-playtest-iframe"
              src={iframeSrc}
              title={`Rusty Tales Playtest (${activeInstance})`}
              allow="autoplay; fullscreen"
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
                  {web?.ready && (
                    <button
                      type="button"
                      class="as-btn"
                      onClick={() => {
                        setMode('browser');
                        setError('');
                      }}
                    >
                      🌐 Play in Browser
                    </button>
                  )}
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
              <span class="as-muted as-mono">
                {mode === 'browser' ? 'browser iframe' : activeInstance || 'hub-playtest'}
              </span>
            </div>
            <div class="as-playtest-state-box">
              <div class="as-playtest-state-hdr">
                <span>State</span>
                <button
                  type="button"
                  class="as-btn as-btn-sm"
                  style="padding:1px 6px;font-size:11px"
                  onClick={() => void handleSendCommand('tales.state')}
                >
                  ↻
                </button>
              </div>
              <pre class="as-playtest-state-pre">
                {currentStateObj ? formatOutput(currentStateObj) : '(no state yet — run tales.state or Start)'}
              </pre>
            </div>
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
