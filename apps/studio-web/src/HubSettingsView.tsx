import { useCallback, useEffect, useState } from 'preact/hooks';
import { apiJson, type HubSettingsResponse } from './api.js';
import type { NavTab } from './history.js';
import {
  STUDIO_THEMES,
  applyStudioTheme,
  getThemePreset,
  loadThemeSelection,
  saveThemeSelection,
  type HubThemeDefaults,
  type ThemeSelection,
} from './themes.js';

export interface HubSettingsViewProps {
  hubThemeDefault?: HubThemeDefaults | null;
  onJumpProject: (projectId: string, tab?: NavTab) => void;
  onToast: (msg: string) => void;
}

function formatUptime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '—';
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

export function HubSettingsView({ hubThemeDefault, onJumpProject, onToast }: HubSettingsViewProps) {
  const [settings, setSettings] = useState<HubSettingsResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [restartStatus, setRestartStatus] = useState('');
  const [error, setError] = useState('');
  const [selection, setSelection] = useState<ThemeSelection>(() => loadThemeSelection());

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await apiJson<HubSettingsResponse>('/api/v1/hub/settings');
      setSettings(res);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const effectiveHubDefault: HubThemeDefaults = {
    theme: settings?.theme?.defaultTheme || hubThemeDefault?.theme || 'obsidian-gold',
    overrides: settings?.theme?.overrides ?? hubThemeDefault?.overrides,
  };
  const activePreset = getThemePreset(selection.themeId || effectiveHubDefault.theme);
  const usingHubDefault = !selection.themeId && !selection.accentOverride;

  const updateTheme = (next: ThemeSelection, toastMsg?: string) => {
    setSelection(next);
    saveThemeSelection(next);
    applyStudioTheme(effectiveHubDefault, next);
    if (toastMsg) onToast(toastMsg);
  };

  const hubJsonSnippet = JSON.stringify(
    {
      theme: activePreset.id,
      ...(selection.accentOverride ? { themeOverrides: { '--gold': selection.accentOverride } } : {}),
    },
    null,
    2,
  );

  const handleRestartHub = async () => {
    if (restarting) return;
    if (!window.confirm('Restart the Asset Studio Hub now? Open tabs will briefly reconnect and reload hub.json.')) {
      return;
    }
    const prevStartedAt = settings?.startedAt ?? '';
    setRestarting(true);
    setRestartStatus('Sending restart signal…');
    setError('');
    try {
      await apiJson<{ ok: boolean; restarting: boolean }>('/api/v1/hub/restart', { method: 'POST' });
    } catch {
      // Connection may drop immediately as the server shuts down; continue polling.
    }
    setRestartStatus('Waiting for Hub to come back online…');
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 600));
      try {
        const next = await apiJson<HubSettingsResponse>('/api/v1/hub/settings');
        if (!prevStartedAt || next.startedAt !== prevStartedAt) {
          setSettings(next);
          setRestarting(false);
          setRestartStatus('');
          onToast('Hub restarted and back online');
          return;
        }
      } catch {
        // Still restarting; keep polling.
      }
    }
    setRestarting(false);
    setRestartStatus('');
    setError('Hub did not respond within 20s after restart — try refreshing the page.');
  };

  return (
    <section class="as-page">
      <div class="as-row-head">
        <div>
          <h2 style="margin:0">⚙ Hub Settings &amp; Observability</h2>
          <div class="as-muted">
            Global appearance themes (saved per browser or defaulted in <code>hub.json</code>) and live read-only Hub runtime configuration.
          </div>
        </div>
        <div class="as-btn-row">
          {settings?.canRestart && (
            <button
              type="button"
              class="as-btn as-btn-sm"
              disabled={restarting}
              title="Gracefully restart the Asset Studio Hub process and reload hub.json"
              onClick={() => void handleRestartHub()}
            >
              {restarting ? '⟳ Restarting…' : '⟳ Restart Hub'}
            </button>
          )}
          <button type="button" class="as-btn as-btn-sm" disabled={loading || restarting} onClick={() => void load()}>
            {loading ? 'Refreshing…' : '↻ Refresh'}
          </button>
        </div>
      </div>

      {restartStatus && (
        <div class="as-panel" style="border-color:var(--gold);background:var(--gold-dim)">
          <strong>⟳ {restartStatus}</strong>
        </div>
      )}

      {error && <div class="as-error">{error}</div>}

      {/* Appearance & Themes */}
      <div class="as-panel">
        <div class="as-row-head">
          <div>
            <h3 style="margin:0">🎨 Appearance &amp; Theme</h3>
            <div class="as-muted" style="font-size:12px">
              Active: <strong>{activePreset.label}</strong>
              {usingHubDefault ? ' (Hub default)' : ' (saved in this browser)'}
              {' · '}Hub default: <code>{effectiveHubDefault.theme}</code>
            </div>
          </div>
          <div class="as-btn-row">
            <label class="as-btn as-btn-sm" style="cursor:pointer" title="Override primary accent color (--gold)">
              <span>Accent</span>
              <input
                type="color"
                value={selection.accentOverride || activePreset.vars['--gold'] || '#e4a94c'}
                onInput={(e) =>
                  updateTheme({
                    themeId: selection.themeId || activePreset.id,
                    accentOverride: (e.target as HTMLInputElement).value,
                  })
                }
                style="width:20px;height:18px;border:none;background:none;padding:0;cursor:pointer"
              />
            </label>
            {!usingHubDefault && (
              <button
                type="button"
                class="as-btn as-btn-sm"
                onClick={() => updateTheme({ themeId: '' }, `Reset to Hub default (${effectiveHubDefault.theme})`)}
              >
                Reset to Hub Default
              </button>
            )}
          </div>
        </div>

        <div class="as-theme-grid">
          {STUDIO_THEMES.map((t) => {
            const isSelected = activePreset.id === t.id;
            const isHubDefault = effectiveHubDefault.theme === t.id;
            return (
              <button
                key={t.id}
                type="button"
                class={`as-theme-card ${isSelected ? 'active' : ''}`}
                onClick={() => updateTheme({ themeId: t.id }, `Theme: ${t.label}`)}
              >
                <div class="as-theme-swatches" aria-hidden="true">
                  <span style={`background:${t.vars['--bg']}`} />
                  <span style={`background:${t.vars['--surface-2']}`} />
                  <span style={`background:${t.vars['--gold']}`} />
                  <span style={`background:${t.vars['--teal']}`} />
                  <span style={`background:${t.vars['--text']}`} />
                </div>
                <div class="as-theme-card-head">
                  <strong>{t.label}</strong>
                  <span class="as-pill as-pill-muted">{t.scheme}</span>
                </div>
                <div class="as-muted" style="font-size:11.5px;text-align:left">{t.description}</div>
                <div class="as-btn-row" style="margin-top:auto">
                  {isSelected && <span class="as-pill as-pill-gold">Active</span>}
                  {isHubDefault && <span class="as-pill as-pill-ok">Hub Default</span>}
                </div>
              </button>
            );
          })}
        </div>

        <details style="margin-top:4px">
          <summary class="as-muted" style="cursor:pointer;font-size:12px">
            Set this theme as the default for everyone on this Hub (<code>hub.json</code> snippet)
          </summary>
          <pre class="as-settings-code">{hubJsonSnippet}</pre>
        </details>
      </div>

      {/* Hub Runtime & Paths */}
      {settings && (
        <>
          <div class="as-panel">
            <h3 style="margin:0">🖥 Hub Runtime &amp; Configuration</h3>
            <div class="as-settings-kv">
              <div class="as-settings-row">
                <span class="as-settings-k">Mode</span>
                <span class="as-settings-v">
                  <span class={`as-pill ${settings.hubMode ? 'as-pill-gold' : 'as-pill-muted'}`}>
                    {settings.hubMode ? 'Multi-Project Hub' : 'Single Project'}
                  </span>
                  <span class="as-muted as-mono" style="margin-left:8px">
                    {settings.platform} · {settings.goVersion}
                  </span>
                </span>
              </div>
              <div class="as-settings-row">
                <span class="as-settings-k">Uptime</span>
                <span class="as-settings-v as-mono">
                  {formatUptime(settings.uptimeSec)} (started {new Date(settings.startedAt).toLocaleString()})
                </span>
              </div>
              <div class="as-settings-row">
                <span class="as-settings-k">Public URL</span>
                <span class="as-settings-v as-mono">{settings.publicUrl || '—'}</span>
              </div>
              <div class="as-settings-row">
                <span class="as-settings-k">Local API URL</span>
                <span class="as-settings-v as-mono">{settings.localApiUrl || '—'}</span>
              </div>
              <div class="as-settings-row">
                <span class="as-settings-k">Hub Config File</span>
                <span class="as-settings-v as-mono">{settings.hubFile || '—'}</span>
              </div>
              <div class="as-settings-row">
                <span class="as-settings-k">Hub Feed / Review Store</span>
                <span class="as-settings-v as-mono">{settings.hubStoreDir || '—'}</span>
              </div>
              <div class="as-settings-row">
                <span class="as-settings-k">ImageGen Hub Dir</span>
                <span class="as-settings-v as-mono">{settings.imageGenHubDir || '(default per-user hub)'}</span>
              </div>
              <div class="as-settings-row">
                <span class="as-settings-k">Parahuman Packs</span>
                <span class="as-settings-v as-mono">{settings.parahumanPacks || '—'}</span>
              </div>
              <div class="as-settings-row">
                <span class="as-settings-k">Motion Packs</span>
                <span class="as-settings-v as-mono">{settings.motionPacks || '—'}</span>
              </div>
              <div class="as-settings-row">
                <span class="as-settings-k">Default Project</span>
                <span class="as-settings-v as-mono">{settings.defaultProject || '—'}</span>
              </div>
            </div>
          </div>

          {settings.scanDirs.length > 0 && (
            <div class="as-panel">
              <h3 style="margin:0">📂 Auto-Discovery Scan Directories ({settings.scanDirs.length})</h3>
              <div class="as-settings-table-wrap">
                <table class="as-settings-table">
                  <thead>
                    <tr>
                      <th>Path</th>
                      <th>Prefix</th>
                      <th>Kinds</th>
                      <th>Store Dir</th>
                    </tr>
                  </thead>
                  <tbody>
                    {settings.scanDirs.map((sd) => (
                      <tr key={sd.path}>
                        <td class="as-mono">{sd.path}</td>
                        <td>{sd.titlePrefix || '—'}</td>
                        <td class="as-mono">{(sd.kinds ?? ['assets']).join(', ')}</td>
                        <td class="as-mono">{sd.storeDir || '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          <div class="as-panel">
            <h3 style="margin:0">📦 Registered Projects ({settings.projects.length})</h3>
            <div class="as-settings-table-wrap">
              <table class="as-settings-table">
                <thead>
                  <tr>
                    <th>Project</th>
                    <th>Root Path</th>
                    <th>Features</th>
                    <th>Services</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {settings.projects.map((p) => (
                    <tr key={p.id}>
                      <td>
                        <strong>{p.title}</strong>
                        <div class="as-muted as-mono" style="font-size:11px">{p.id}</div>
                      </td>
                      <td class="as-mono" style="font-size:11.5px">{p.rootDir}</td>
                      <td>
                        <div class="as-btn-row">
                          {p.pluginCount > 0 && <span class="as-pill as-pill-muted">{p.pluginCount} plugins</span>}
                          {p.dataCollectionCount > 0 && <span class="as-pill as-pill-muted">{p.dataCollectionCount} data</span>}
                          {p.worktreesEnabled && (
                            <span class="as-pill as-pill-ok">
                              wt{p.activeWorktrees > 0 ? ` (${p.activeWorktrees} active)` : ''}
                            </span>
                          )}
                          {p.tasksEnabled && <span class="as-pill as-pill-muted">tasks</span>}
                          {p.crewEnabled && (
                            <span class="as-pill as-pill-gold">crew:{p.crewScope || 'on'}</span>
                          )}
                        </div>
                      </td>
                      <td class="as-mono" style="font-size:11px">
                        {p.services?.length ? p.services.join(', ') : '—'}
                      </td>
                      <td>
                        <button
                          type="button"
                          class="as-btn as-btn-sm"
                          onClick={() => onJumpProject(p.id, 'overview')}
                        >
                          Open →
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}
    </section>
  );
}
