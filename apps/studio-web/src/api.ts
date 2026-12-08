export interface PluginSummary {
  id: string;
  label: string;
  tabLabel?: string;
  icon?: string;
  uiModule?: string;
  slots?: string[];
}

export interface ProjectSummary {
  id: string;
  title: string;
  rootDir: string;
  style?: string;
  hasFeed: boolean;
  readOnlyMounts?: string[];
  externalCms?: {
    baseUrl: string;
    label?: string;
    reviewsEndpoint?: string;
    conceptsEndpoint?: string;
    readOnly?: boolean;
  };
  plugins?: PluginSummary[];
}

export interface ReviewBatchItem {
  batchId: string;
  name: string;
  relPath: string;
  mediaKind: 'image' | 'video' | 'splat' | 'mesh' | 'vdtm' | 'audio' | 'file';
  bytes: number;
  rating?: '' | 'good' | 'maybe' | 'bad';
  marked: boolean;
  note?: string;
  sortOrder: number;
  updatedAt: string;
}

export interface ReviewBatch {
  id: string;
  project?: string;
  kind: 'batch' | 'feed';
  title: string;
  description?: string;
  mode: 'single' | 'side_by_side' | 'swipe';
  status: 'open' | 'approved' | 'needs-fix' | 'archived';
  sourceDir?: string;
  items?: ReviewBatchItem[];
  createdAt: string;
  updatedAt: string;
  itemCount?: number;
  goodCount?: number;
  badCount?: number;
  maybeCount?: number;
  markedCount?: number;
  thumbName?: string;
  thumbKind?: string;
}

export interface ProjectsResponse {
  hubMode: boolean;
  defaultProject: string;
  projects: ProjectSummary[];
}

export interface AssetFile {
  path: string;
  mount: string;
  mountPath: string;
  kind: string;
  bytes: number;
  sha256: string;
}

export interface AssetRecord {
  id: string;
  category: string;
  kind: string;
  name: string;
  primaryFile?: AssetFile;
  thumbnailFile?: AssetFile;
  runtimeFiles: AssetFile[];
  authoringFiles?: AssetFile[];
  contentHash: string;
  totalBytes: number;
  provenanceRefs?: string[];
}

export interface CategorySummary {
  id: string;
  label: string;
  count: number;
  totalBytes: number;
  unprovenanced: number;
}

export interface ReviewItem {
  scope: string;
  assetId: string;
  status: string;
  rating?: string;
  previousRating?: string;
  marked: boolean;
  note: string;
  contentHash: string;
  stale: boolean;
  updatedAt: string;
}

export interface StyleDocument {
  id?: string;
  title?: string;
  description?: string;
  sampling?: string;
  palette?: {
    colors?: Record<string, string>;
    ramps?: Record<string, string[]>;
  };
  lighting?: {
    mood?: string;
    temperature?: string;
  };
}

export interface CatalogPayload {
  catalog: {
    project: string;
    title: string;
    categories: CategorySummary[];
    records: AssetRecord[];
    unclaimedFiles?: string[];
    provenance: {
      sourceFiles: string[];
      danglingPaths: string[];
      unprovenanced: string[];
    };
  };
  reviews: Record<string, ReviewItem>;
  style?: string;
  styleDoc?: StyleDocument;
}

export interface AnnotationItem {
  id: string;
  assetId: string;
  stage?: string;
  kind: string;
  tag: string;
  note: string;
  status: 'open' | 'resolved';
  createdAt: string;
}

export interface DiskReviewFlag {
  id: string;
  assetId: string;
  sourceFile: string;
  kind: string;
  tag: string;
  note: string;
  status: string;
  author?: string;
  createdAt?: string;
}

export interface IconAuditResult {
  path: string;
  width: number;
  height: number;
  fillRatio: number;
  minMarginPx48: number;
  contrastDark: number;
  contrastLight: number;
  edgeSharpness: number;
  pass: boolean;
  warnings?: string[];
}

export interface ConceptCandidate {
  id: number;
  subject: string;
  batch: string;
  name: string;
  file: string;
  sha256: string;
  details: Record<string, unknown>;
  createdAt: string;
}

export interface ConceptApproval {
  subject: string;
  view: string;
  candidateId: number;
  approvedAt: string;
}

export interface PipelineStageDef {
  id: string;
  order: number;
  label: string;
  track: string;
  summary: string;
  depends_on?: string[];
}

export interface PipelineAssetSummary {
  id: string;
  name: string;
  kind: string;
  dir: string;
  tracks: string[];
  has_manifest: boolean;
  thumbnail_path?: string;
  rvdtm_path?: string;
  stage_counts: Record<string, number>;
  stale_count: number;
  updated_at?: string;
}

export interface PipelineArtifact {
  key: string;
  label: string;
  path: string;
  kind: string;
  sha256?: string;
  bytes?: number;
  exists: boolean;
}

export interface PipelineRunRecord {
  run_id: string;
  started_at: string;
  finished_at?: string;
  duration_s?: number;
  status: string;
  host?: string;
  command?: string[];
  error?: string;
}

export interface PipelineStageState {
  status: string;
  stale?: boolean;
  stale_why?: string;
  host?: string;
  duration_s?: number;
  command?: string[];
  args?: Record<string, unknown>;
  input_hash?: string;
  outputs?: PipelineArtifact[];
  metrics?: Record<string, unknown>;
  gate?: string;
  error?: string;
  history?: PipelineRunRecord[];
}

export interface PipelineConcept {
  prompt?: string;
  negative_prompt?: string;
  style?: string;
  template?: string;
  rig?: string;
  seed?: number;
  model?: string;
  cloth?: string[];
}

export interface PipelineManifest {
  id: string;
  name: string;
  kind: string;
  tracks: string[];
  concept?: PipelineConcept;
  recipe?: Record<string, unknown>;
  stages: Record<string, PipelineStageState>;
}

export interface SplatToolSpec {
  id: string;
  order: number;
  kind: 'normal' | 'optional' | 'check' | 'fix';
  label: string;
  applies_to: string;
  host: string;
  stage_map: string;
  script: string;
  summary: string;
  when_to_use?: string;
}

export interface JobRecord {
  id: string;
  project: string;
  assetId?: string;
  stage?: string;
  label: string;
  host: string;
  status: 'queued' | 'running' | 'done' | 'failed' | 'canceled';
  progress: number;
  error?: string;
  createdAt: string;
}

export function apiBase(projectId: string): string {
  return `/api/v1/p/${encodeURIComponent(projectId)}`;
}

export function mediaUrl(projectId: string, file: AssetFile): string {
  return `${apiBase(projectId)}/media/${encodeURIComponent(file.mount)}/${file.mountPath}`;
}

export async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
    ...init,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error((data as { error?: string }).error || `HTTP ${res.status}`);
  }
  return data as T;
}
