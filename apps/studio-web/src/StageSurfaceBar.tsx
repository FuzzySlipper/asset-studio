import type { ComponentChildren } from 'preact';

export interface StageSurfaceTab {
  id: string;
  label: string;
  badge?: string | number;
  content: ComponentChildren;
}

/**
 * Generic tabbed surface bar docked at the top of an asset preview stage.
 * Different tools (Render, Review, future Rig/Sockets/Materials) register tabs here
 * while the active tab and tool options persist in browser sessionStorage.
 */
export function StageSurfaceBar({
  tabs,
  activeTabId,
  onSelectTab,
  status,
}: {
  tabs: StageSurfaceTab[];
  activeTabId: string;
  onSelectTab: (id: string) => void;
  status?: string;
}) {
  if (tabs.length === 0) return null;
  const active = tabs.find((t) => t.id === activeTabId) ?? tabs[0];

  return (
    <div class="as-stage-surface" role="region" aria-label="Preview controls">
      <div class="as-stage-surface-tabs" role="tablist">
        {tabs.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={t.id === active.id}
            class={`as-stage-tab ${t.id === active.id ? 'active' : ''}`}
            onClick={() => onSelectTab(t.id)}
          >
            <span>{t.label}</span>
            {t.badge !== undefined && t.badge !== '' && t.badge !== 0 && (
              <span class="as-stage-tab-badge">{t.badge}</span>
            )}
          </button>
        ))}
      </div>
      <div class="as-stage-surface-body" role="tabpanel">
        {active.content}
      </div>
      {status && <span class="as-stage-surface-status as-mono">{status}</span>}
    </div>
  );
}
