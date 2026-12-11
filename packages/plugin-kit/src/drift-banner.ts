import { studioRequest } from './studio.js';
import { AsReviewBarElement } from './review-bar.js';

export interface FreshnessReport {
  id: string;
  label: string;
  manifestPath: string;
  manifestFound: boolean;
  recordedCommit?: string;
  headCommit?: string;
  exportedAt?: string;
  fingerprint?: string;
  commitsSince: number;
  watchedCommitsSince: number;
  dirtyAtExport: boolean;
  dirtyNow: boolean;
  dirtyFiles?: string[];
  exporterBuilt?: boolean;
  configChanged: boolean;
  stale: boolean;
  generatorNote?: string;
  error?: string;
}

export interface FreshnessResponse {
  project: string;
  isWorktree: boolean;
  worktreeId?: string;
  checks: FreshnessReport[];
}

export async function fetchFreshness(): Promise<FreshnessResponse> {
  return studioRequest<FreshnessResponse>('/freshness');
}

export function mountDriftBanner(
  container: HTMLElement,
  report: FreshnessReport | null,
  opts?: { compact?: boolean },
): () => void {
  container.innerHTML = '';
  if (!report) return () => {};

  const wrap = document.createElement('div');
  wrap.className = 'as-pk-drift-banner';
  const stale = report.stale;
  wrap.style.cssText = `display:flex;flex-direction:column;gap:5px;padding:${
    opts?.compact ? '6px 10px' : '8px 12px'
  };border-radius:8px;border:1px solid ${
    stale ? 'rgba(240,164,59,0.45)' : 'rgba(61,196,171,0.35)'
  };background:${stale ? 'rgba(240,164,59,0.1)' : 'rgba(61,196,171,0.08)'};font-size:12px;`;

  const row = document.createElement('div');
  row.style.cssText = 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;';
  const title = document.createElement('strong');
  title.textContent = `${stale ? '⚠' : '✓'} ${report.label}`;
  row.appendChild(title);

  const addPill = (text: string, warn = false) => {
    const p = document.createElement('span');
    p.textContent = text;
    p.style.cssText = `font-size:10.5px;font-family:monospace;padding:1px 7px;border-radius:999px;border:1px solid ${
      warn ? 'rgba(240,164,59,0.5)' : 'rgba(255,255,255,0.16)'
    };color:${warn ? '#f0a43b' : 'inherit'};`;
    row.appendChild(p);
  };

  if (!report.manifestFound) {
    addPill('export missing', true);
  } else {
    if (report.fingerprint) addPill(report.fingerprint);
    if (report.watchedCommitsSince > 0) {
      addPill(`${report.watchedCommitsSince} generator commit${report.watchedCommitsSince === 1 ? '' : 's'} behind`, true);
    } else if (report.commitsSince > 0) {
      addPill(`${report.commitsSince} repo commits since export`);
    }
    if (report.dirtyNow) addPill(`${report.dirtyFiles?.length ?? 1} uncommitted`, true);
    if (report.dirtyAtExport) addPill('dirty at export', true);
    if (report.configChanged) addPill('config changed', true);
  }
  if (report.exporterBuilt === false) addPill('exporter not built', true);
  wrap.appendChild(row);

  if (stale && report.generatorNote) {
    const note = document.createElement('div');
    note.textContent = report.generatorNote;
    note.style.cssText = 'font-size:11.5px;opacity:0.85;';
    wrap.appendChild(note);
  }

  if ((report.dirtyFiles?.length ?? 0) > 0) {
    const det = document.createElement('details');
    const sum = document.createElement('summary');
    sum.textContent = `Uncommitted watched files (${report.dirtyFiles!.length})`;
    sum.style.cssText = 'cursor:pointer;font-size:11px;opacity:0.8;';
    det.appendChild(sum);
    const list = document.createElement('pre');
    list.textContent = report.dirtyFiles!.join('\n');
    list.style.cssText = 'margin:4px 0 0;font-size:11px;max-height:140px;overflow:auto;opacity:0.85;';
    det.appendChild(list);
    wrap.appendChild(det);
  }

  container.appendChild(wrap);
  return () => {
    container.innerHTML = '';
  };
}

const SafeHTMLElement: typeof HTMLElement =
  typeof HTMLElement !== 'undefined' ? HTMLElement : (class {} as unknown as typeof HTMLElement);

export class AsDriftBannerElement extends SafeHTMLElement {
  private report: FreshnessReport | null = null;
  private cleanup: (() => void) | null = null;

  set data(next: FreshnessReport | null) {
    this.report = next;
    this.render();
  }

  get data(): FreshnessReport | null {
    return this.report;
  }

  connectedCallback(): void {
    this.render();
  }

  disconnectedCallback(): void {
    this.cleanup?.();
    this.cleanup = null;
  }

  private render(): void {
    this.cleanup?.();
    this.cleanup = mountDriftBanner(this, this.report, {
      compact: this.hasAttribute('compact'),
    });
  }
}

export function registerPluginKitElements(): void {
  if (typeof customElements === 'undefined') return;
  if (!customElements.get('as-review-bar')) {
    customElements.define('as-review-bar', AsReviewBarElement);
  }
  if (!customElements.get('as-drift-banner')) {
    customElements.define('as-drift-banner', AsDriftBannerElement);
  }
}
