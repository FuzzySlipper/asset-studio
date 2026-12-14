export interface StudioPluginAssetInfo {
  id: string;
  name: string;
  category: string;
  kind: string;
  path: string;
  contentHash: string;
}

export interface StudioPluginContext {
  projectId: string;
  pluginId: string;
  label: string;
  apiBase: string;
  extBase: string;
  route: string;
  navigate: (path: string, opts?: { replace?: boolean }) => void;
  onRouteChange: (cb: (path: string) => void) => () => void;
  openAsset: (assetId: string) => void;
  openPlugin: (pluginId: string, route?: string, opts?: { replace?: boolean }) => void;
  openConcept?: (subject: string) => void;
  openPipeline?: (dir: string) => void;
  openDataRecord?: (collectionId: string, recordId?: string) => void;
  toast: (msg: string) => void;
}

export interface StudioPluginInspectorContext extends StudioPluginContext {
  asset: StudioPluginAssetInfo;
}

export interface ApiIssue {
  path?: string;
  message: string;
}

export class ApiError extends Error {
  readonly status: number;
  readonly issues: ApiIssue[];

  constructor(message: string, status: number, issues: ApiIssue[] = []) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.issues = issues;
  }
}

export function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

let activeExtBase = '';
let activeStudioApiBase = '';
let mountPrefixes: string[] = [];

function trimTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

/**
 * Recursively prepends `extBase` to any string value starting with one of the
 * registered sidecar mount prefixes (avoiding double-rebasing if already prefixed).
 */
export function rebaseMountStrings<T>(value: T, extBase: string, prefixes: readonly string[]): T {
  if (!extBase || prefixes.length === 0 || value === null || value === undefined) return value;
  if (typeof value === 'string') {
    if (value.startsWith(extBase + '/')) return value;
    for (const p of prefixes) {
      if (p && value.startsWith(p)) {
        return `${extBase}${value}` as unknown as T;
      }
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((v) => rebaseMountStrings(v, extBase, prefixes)) as unknown as T;
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      out[k] = rebaseMountStrings(v, extBase, prefixes);
    }
    return out as T;
  }
  return value;
}

/**
 * Configures the active plugin's sidecar `extBase` and Studio `apiBase`, then probes
 * `${extBase}/api/mounts` (raw fetch, never rebased) to discover mount prefixes.
 */
export async function attachApiBase(
  extBase: string,
  studioApiBase: string,
  opts?: { fetchImpl?: typeof fetch; probeMounts?: boolean },
): Promise<string[]> {
  activeExtBase = trimTrailingSlash(extBase || '');
  activeStudioApiBase = trimTrailingSlash(studioApiBase || '');
  mountPrefixes = [];
  if (opts?.probeMounts === false || !activeExtBase) {
    return mountPrefixes;
  }
  const f = opts?.fetchImpl ?? fetch;
  try {
    const res = await f(`${activeExtBase}/api/mounts`, { headers: { Accept: 'application/json' } });
    if (res.ok) {
      const data = (await res.json()) as { mounts?: unknown; prefixes?: unknown } | string[];
      const list = Array.isArray(data)
        ? data
        : Array.isArray(data?.mounts)
          ? data.mounts
          : Array.isArray(data?.prefixes)
            ? data.prefixes
            : [];
      mountPrefixes = list
        .map((m) => (typeof m === 'string' ? m : typeof (m as { prefix?: unknown })?.prefix === 'string' ? (m as { prefix: string }).prefix : ''))
        .filter((s) => s.startsWith('/'));
    }
  } catch {
    // Optional endpoint; plugins without /api/mounts simply skip rebasing.
  }
  return mountPrefixes;
}

export function setMountPrefixes(prefixes: string[]): void {
  mountPrefixes = prefixes.filter((p) => p.startsWith('/'));
}

export function getMountPrefixes(): readonly string[] {
  return mountPrefixes;
}

export function serverUrl(path: string): string {
  if (!path) return activeExtBase;
  if (path.startsWith('http://') || path.startsWith('https://')) return path;
  if (activeExtBase && path.startsWith(activeExtBase + '/')) return path;
  const rel = path.startsWith('/') ? path : `/${path}`;
  return `${activeExtBase}${rel}`;
}

export function studioUrl(path: string): string {
  if (!path) return activeStudioApiBase;
  if (path.startsWith('http://') || path.startsWith('https://')) return path;
  if (activeStudioApiBase && path.startsWith(activeStudioApiBase + '/')) return path;
  const rel = path.startsWith('/') ? path : `/${path}`;
  return `${activeStudioApiBase}${rel}`;
}

async function rawJsonRequest<T>(
  url: string,
  opts?: { method?: string; body?: unknown; signal?: AbortSignal; headers?: Record<string, string> },
): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json', ...(opts?.headers ?? {}) };
  let body: BodyInit | undefined;
  if (opts?.body !== undefined) {
    if (typeof opts.body === 'string' || opts.body instanceof FormData || opts.body instanceof Blob) {
      body = opts.body;
    } else {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(opts.body);
    }
  }
  const res = await fetch(url, { method: opts?.method ?? 'GET', headers, body, signal: opts?.signal });
  const text = await res.text();
  let parsed: unknown = undefined;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }
  if (!res.ok) {
    const obj = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
    const msg =
      (typeof obj?.error === 'string' && obj.error) ||
      (typeof obj?.message === 'string' && obj.message) ||
      `HTTP ${res.status}`;
    const issues = Array.isArray(obj?.errors)
      ? (obj!.errors as ApiIssue[])
      : Array.isArray(obj?.issues)
        ? (obj!.issues as ApiIssue[])
        : [];
    throw new ApiError(msg, res.status, issues);
  }
  return parsed as T;
}

/** Calls the plugin's own sidecar API (`extBase + path`) and rebases mount-prefixed URLs. */
export async function apiRequest<T>(
  path: string,
  opts?: { method?: string; body?: unknown; signal?: AbortSignal; headers?: Record<string, string> },
): Promise<T> {
  const data = await rawJsonRequest<T>(serverUrl(path), opts);
  return rebaseMountStrings(data, activeExtBase, mountPrefixes);
}

/** Calls Studio's native project API (`studioApiBase + path`) without sidecar mount rebasing. */
export async function studioRequest<T>(
  path: string,
  opts?: { method?: string; body?: unknown; signal?: AbortSignal; headers?: Record<string, string> },
): Promise<T> {
  return rawJsonRequest<T>(studioUrl(path), opts);
}

export interface StudioJobRecord {
  id: string;
  project: string;
  stage?: string;
  label: string;
  host: string;
  status: 'queued' | 'running' | 'done' | 'failed' | 'canceled';
  progress: number;
  error?: string;
}

/** Launches a whitelisted serialized project tool job via Studio's internal/jobs scheduler. */
export async function runStudioToolJob(
  toolId: string,
  args?: Record<string, unknown>,
  label?: string,
): Promise<StudioJobRecord> {
  const res = await studioRequest<{ ok: boolean; job: StudioJobRecord }>(
    `/tools/${encodeURIComponent(toolId)}/run`,
    { method: 'POST', body: { args: args ?? {}, label } },
  );
  return res.job;
}

export interface MountUploadRuleInfo {
  path: string;
  extensions?: string[];
  maxSizeMB: number;
  allowSubdir?: boolean;
}

export interface MountUploadStatus {
  mount: string;
  canWrite: boolean;
  writeReason?: string;
  mainCheckoutGuard: boolean;
  worktreeId?: string;
  uploadDirs: MountUploadRuleInfo[];
}

export interface UploadMountFileOptions {
  /** Allow replacing an existing file at `relPath` (default false -> HTTP 409 Conflict). */
  overwrite?: boolean;
  /** Explicitly opt into writing on the shared main checkout when worktrees are enabled. */
  allowMainEdit?: boolean;
  /** Optional filename hint when uploading a plain `Blob` (defaults to basename of `relPath`). */
  fileName?: string;
  signal?: AbortSignal;
}

export interface UploadMountFileResult {
  ok: boolean;
  mount: string;
  path: string;
  size: number;
  sha256: string;
  overwritten: boolean;
  mediaUrl: string;
  worktreeId?: string;
}

/** Queries upload allowlist rules and worktree write-guard status for a named project mount. */
export async function getMountUploadStatus(
  mount: string,
  opts?: { allowMainEdit?: boolean; signal?: AbortSignal },
): Promise<MountUploadStatus> {
  const headers: Record<string, string> = {};
  if (opts?.allowMainEdit) headers['X-Studio-Allow-Main-Edit'] = 'true';
  return studioRequest<MountUploadStatus>(
    `/mounts/${encodeURIComponent(mount)}/upload`,
    { method: 'GET', headers, signal: opts?.signal },
  );
}

/**
 * Uploads a browser `File` or `Blob` into an explicitly allowlisted `uploadDirs` path
 * under a project's named mount via `POST /api/v1/p/:project/mounts/:mount/upload`.
 */
export async function uploadMountFile(
  mount: string,
  relPath: string,
  file: Blob | File,
  opts?: UploadMountFileOptions,
): Promise<UploadMountFileResult> {
  const form = new FormData();
  form.append('path', relPath);
  if (opts?.overwrite) form.append('overwrite', 'true');
  const fallbackName = relPath.split('/').pop() || 'upload.bin';
  const name = opts?.fileName || (typeof File !== 'undefined' && file instanceof File && file.name ? file.name : fallbackName);
  form.append('file', file, name);

  const headers: Record<string, string> = {};
  if (opts?.allowMainEdit) headers['X-Studio-Allow-Main-Edit'] = 'true';

  return studioRequest<UploadMountFileResult>(
    `/mounts/${encodeURIComponent(mount)}/upload`,
    { method: 'POST', body: form, headers, signal: opts?.signal },
  );
}
