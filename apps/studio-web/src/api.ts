import type { DataCollectionConfig, LinkifierRule } from '@asset-studio/editor-data';

export interface PluginSummary {
  id: string;
  label: string;
  tabLabel?: string;
  icon?: string;
  group?: string;
  pinToTopBar?: boolean;
  preset?: string;
  config?: Record<string, unknown>;
  uiModule?: string;
  preload?: boolean;
  slots?: string[];
  apiProxy?: {
    service?: string;
    restartNote?: string;
  };
}

export interface WorktreeArgChoice {
  id: string;
  label?: string;
  path?: string;
}

export interface WorktreePathCandidate {
  path: string;
  label: string;
  source: 'worktree' | 'main';
}

export interface ResolvedWorktreeArg {
  key: string;
  flag: string;
  label: string;
  kind: 'path' | 'choice';
  service?: string;
  value: string;
  resolved: string;
  source: string;
  exists: boolean;
  choices?: WorktreeArgChoice[];
  candidates?: WorktreePathCandidate[];
}

export interface WorktreeStatus {
  id: string;
  path: string;
  branch?: string;
  head?: string;
  detached?: boolean;
  isMain: boolean;
  active: boolean;
  inFlight: number;
  lastActiveAt?: string;
  overrides?: Record<string, string>;
  resolvedArgs?: ResolvedWorktreeArg[];
}

export interface WorktreeListResponse {
  project: string;
  enabled: boolean;
  maxActive: number;
  idleTimeoutMinutes: number;
  worktrees: WorktreeStatus[];
}

export function effectiveProjectId(projectId: string, wt?: string): string {
  const cleanWt = (wt ?? '').trim();
  if (!projectId || !cleanWt || cleanWt === 'main') return projectId;
  return `${projectId}@${cleanWt}`;
}

export interface PlaytestCampaignInfo {
  id: string;
  name?: string;
  dir?: string;
  builtIn?: boolean;
}

export interface PlaytestStageMetadata {
  StagedAtUtc?: string;
  GitCommit?: string;
  GameProject?: string;
  BindHost?: string;
  Configuration?: string;
  HostBinary?: string;
}

export interface PlaytestStageStatus {
  ready: boolean;
  stageDir: string;
  productJson: string;
  hostBinary?: string;
  metadata?: PlaytestStageMetadata;
  error?: string;
  canRefresh?: boolean;
  refreshSource?: string;
}

export interface PlaytestSessionSummary {
  id: string;
  instance: string;
  label: string;
  source: 'hub-warm' | 'hub-isolated' | 'staged' | 'rusty-dev';
  hubManaged: boolean;
  pid: number;
  port: number;
  originUrl: string;
  streamUrl: string;
  workspaces?: string[];
  persistenceRoot?: string;
  logPath?: string;
  startedAtUtc?: string;
  projectId?: string;
  campaign?: string;
}

export interface PlaytestWebBuildStatus {
  ready: boolean;
  webDir?: string;
  pageUrl: string;
  liveDebug: boolean;
  builtCommit?: string;
  builtAtUtc?: string;
  enginePair?: string;
  repoRoot?: string;
  repoHeadCommit?: string;
  stale: boolean;
  staleReason?: string;
  rebuildCommand?: string;
  canRebuild?: boolean;
  rebuildSource?: string;
  canPack: boolean;
  packSource?: string;
  error?: string;
}

export interface PlaytestWebPackResult {
  ok: boolean;
  hasWarnings?: boolean;
  projectId: string;
  workspaceRoot: string;
  outDir: string;
  workspaceBaseUrl: string;
  modules: string[];
  dependencies?: string[];
  notes?: string[];
  elapsedMs: number;
  output?: string;
  error?: string;
}

export interface PlaytestStatusPayload {
  stage: PlaytestStageStatus;
  web?: PlaytestWebBuildStatus;
  warmSession?: PlaytestSessionSummary;
  sessions: PlaytestSessionSummary[];
  project?: {
    enabled: boolean;
    workspaceRoot?: string;
    defaultCampaign?: string;
    campaigns?: PlaytestCampaignInfo[];
  };
  activeCampaigns?: string[];
  activeState?: unknown;
  activeWorkspace?: unknown;
  refreshingStage?: boolean;
  lastStageOutput?: string;
  lastStageError?: string;
  rebuildingWeb?: boolean;
  webBuildStartedAtUtc?: string;
  webBuildElapsedMs?: number;
  lastWebBuildOutput?: string;
  lastWebBuildError?: string;
  lastWebBuildDurationMs?: number;
}

export interface PlaytestStartResult {
  session: PlaytestSessionSummary;
  streamUrl: string;
  reusedWarmHost: boolean;
  elapsedMs: number;
  campaigns?: string[];
  activeCampaign?: string;
  workspace?: unknown;
  state?: unknown;
  startOutput?: unknown;
  warning?: string;
}

export interface PlaytestCommandResult {
  ok: boolean;
  instance: string;
  command: string;
  output?: unknown;
  raw?: string;
  error?: string;
}

export interface RustyWebBuildStatus {
  ready: boolean;
  pageUrl: string;
  webDir?: string;
  workDir?: string;
  projectFile?: string;
  productId?: string;
  productTitle?: string;
  liveDebug: boolean;
  wantLiveDebug: boolean;
  builtCommit?: string;
  builtAtUtc?: string;
  enginePair?: string;
  repoHeadCommit?: string;
  stale: boolean;
  staleReason?: string;
  rebuildCommand?: string;
  canRebuild: boolean;
  rebuildSource?: string;
  rebuilding: boolean;
  buildStartedAtUtc?: string;
  buildElapsedMs?: number;
  lastBuildOutput?: string;
  lastBuildError?: string;
  lastBuildDurationMs?: number;
  error?: string;
}

export interface CrewBoardLinkInfo {
  board?: string;
  thread?: string;
  feedbackThread?: string;
  embedPath?: string;
  boardEmbedPath?: string;
  threadEmbedPath?: string;
  feedbackEmbedPath?: string;
  externalUrl?: string;
  boardExternalUrl?: string;
  threadExternalUrl?: string;
}

export interface ProjectSummary {
  id: string;
  title: string;
  shortTitle?: string;
  rootDir: string;
  style?: string;
  hasFeed: boolean;
  crewBoard?: CrewBoardLinkInfo | null;
  readOnlyMounts?: string[];
  mountTextureBases?: Record<string, string>;
  categoryTextureBases?: Record<string, string>;
  worktreesEnabled?: boolean;
  externalCms?: {
    baseUrl: string;
    label?: string;
    reviewsEndpoint?: string;
    conceptsEndpoint?: string;
    readOnly?: boolean;
  };
  plugins?: PluginSummary[];
  dataCollections?: DataCollectionConfig[];
  linkifiers?: LinkifierRule[];
  freshnessCount?: number;
  docsEnabled?: boolean;
  docsWritable?: boolean;
  tasksEnabled?: boolean;
  crewEnabled?: boolean;
  crewScope?: string;
  playtestEnabled?: boolean;
  playtestWorkspace?: string;
  playtestDefaultCampaign?: string;
  playtestCampaigns?: PlaytestCampaignInfo[];
  projectManagement?: {
    meta?: {
      description?: string;
      status?: string;
      tags?: string[];
      repoUrl?: string;
      externalDenUrl?: string;
    };
    docs?: {
      enabled?: boolean;
      roots?: string[];
      writable?: boolean;
    };
    tasks?: {
      enabled?: boolean;
      defaultReviewStatus?: boolean;
    };
    crew?: {
      enabled?: boolean;
      scope?: string;
    };
  };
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

export interface ReviewBatchNote {
  id: string;
  batchId: string;
  groupId?: string;
  takeId?: string;
  itemName?: string;
  songTime: number;
  loopStart?: number | null;
  loopEnd?: number | null;
  text: string;
  author?: string;
  replayUrl?: string;
  createdAt: string;
}

export interface ReviewBatchDefect {
  id: string;
  batchId: string;
  itemName?: string;
  kind: string;
  note?: string;
  status: 'open' | 'resolved';
  payload?: Record<string, unknown>;
  overlayRel?: string;
  beforeRel?: string;
  targetMaskRel?: string;
  sampleMaskRel?: string;
  overlayUrl?: string;
  beforeUrl?: string;
  targetMaskUrl?: string;
  sampleMaskUrl?: string;
  createdAt: string;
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
  metadata?: Record<string, unknown>;
  items?: ReviewBatchItem[];
  notes?: ReviewBatchNote[];
  defects?: ReviewBatchDefect[];
  createdAt: string;
  updatedAt: string;
  itemCount?: number;
  goodCount?: number;
  badCount?: number;
  maybeCount?: number;
  markedCount?: number;
  noteCount?: number;
  defectCount?: number;
  thumbName?: string;
  thumbKind?: string;
}

export interface HubThemeConfig {
  theme?: string;
  overrides?: Record<string, string>;
}

export interface ProjectsResponse {
  hubMode: boolean;
  defaultProject: string;
  projects: ProjectSummary[];
  hubTheme?: HubThemeConfig;
}

export interface HubSettingsResponse {
  hubMode: boolean;
  canRestart?: boolean;
  defaultProject: string;
  uptimeSec: number;
  startedAt: string;
  platform: string;
  goVersion: string;
  publicUrl: string;
  localApiUrl: string;
  hubFile: string;
  repoRoot: string;
  hubStoreDir: string;
  imageGenHubDir: string;
  parahumanPacks: string;
  motionPacks: string;
  theme: {
    defaultTheme: string;
    overrides?: Record<string, string>;
  };
  scanDirs: Array<{
    path: string;
    titlePrefix?: string;
    kinds?: string[];
    includeMediaModules: boolean;
    storeDir?: string;
  }>;
  projects: Array<{
    id: string;
    title: string;
    rootDir: string;
    configPath?: string;
    worktreesEnabled: boolean;
    activeWorktrees: number;
    pluginCount: number;
    dataCollectionCount: number;
    docsEnabled: boolean;
    tasksEnabled: boolean;
    crewEnabled: boolean;
    crewScope?: string;
    services?: string[];
  }>;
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
  editor?: string;
  editorItemId?: string;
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
  kind: 'normal' | 'optional' | 'check' | 'fix' | 'legacy';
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

// --- Image Gen & Training Studio Types ---

export interface ImageGenPromptSection {
  id: string;
  label?: string;
  role: 'generic' | 'variable';
  text: string;
}

export interface ImageGenPromptVariable {
  name: string;
  label?: string;
  type: 'string' | 'enum' | 'image' | 'number';
  default?: unknown;
  options?: string[];
  required?: boolean;
  example?: string;
  description?: string;
}

export interface ImageGenPromptTarget {
  nodeId: string;
  input: string;
  sectionIds?: string[];
  isNegative?: boolean;
}

export interface ImageGenPromptTemplate {
  joiner?: string;
  sections?: ImageGenPromptSection[];
  negativePrompt?: string;
  variables?: ImageGenPromptVariable[];
  targets?: ImageGenPromptTarget[];
}

export interface ImageGenStageSummary {
  name: string;
  nodeId?: string;
  unet?: string;
  steps?: number;
  cfg?: number;
  sampler?: string;
  scheduler?: string;
  denoise?: number;
}

export interface ImageGenLoRAUsage {
  name: string;
  strengthModel: number;
  strengthClip?: number;
  nodeId?: string;
  trainingModelId?: string;
}

export interface ImageGenGraphSummary {
  provider?: string;
  stages?: ImageGenStageSummary[];
  resolution?: { width: number; height: number };
  models?: string[];
  loras?: ImageGenLoRAUsage[];
  controlnets?: string[];
  customNodes?: string[];
  nodeCount?: number;
}

export interface ImageGenAuxAsset {
  name: string;
  path: string;
  role?: string;
  nodeId?: string;
  input?: string;
  sha256?: string;
}

export interface ImageGenWorkflow {
  id: string;
  name: string;
  description?: string;
  category?: string;
  engine: 'comfyui' | 'external';
  tags?: string[];
  status: string;
  activeVersion: number;
  recommendedVersion?: number;
  latestVersion: number;
  forkedFrom?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ImageGenWorkflowListItem extends ImageGenWorkflow {
  activeSummary?: ImageGenGraphSummary;
  activeLabel?: string;
  versionCount: number;
  exampleCount: number;
  byVersion?: Record<string, number>;
  previewLinks?: ImageGenLink[];
}

export interface ImageGenWorkflowVersion {
  workflowId: string;
  version: number;
  label?: string;
  parentVersion?: number;
  changelog?: string;
  status?: string;
  author?: string;
  createdAt: string;
  contentHash: string;
  structureHash?: string;
  promptTemplate: ImageGenPromptTemplate;
  graph?: {
    apiFile?: string;
    uiFile?: string;
    auxiliaryAssets?: ImageGenAuxAsset[];
  };
  summary: ImageGenGraphSummary;
  notes?: string;
  preferredHosts?: string[];
}

export interface ConceptRef {
  id: string;
  path: string;
  title?: string;
  sha256: string;
}

export interface StaleConceptInfo {
  id: string;
  path: string;
  title?: string;
  recordedSha256: string;
  currentSha256?: string;
  missing?: boolean;
}

export interface ImageGenLink {
  id: string;
  workflowId: string;
  workflowVersion: number;
  runId?: string;
  targetKind: 'catalog_asset' | 'concept_candidate' | 'review_batch_item' | 'example';
  targetRef: string;
  filePath?: string;
  sha256?: string;
  seed?: string;
  vars?: Record<string, unknown>;
  renderedPrompt?: string;
  inputRefs?: string[];
  conceptRefs?: ConceptRef[];
  matchSource: string;
  featured: boolean;
  note?: string;
  createdAt: string;
  imageUrl?: string;
  workflowName?: string;
  activeVersion?: number;
  isOutdated?: boolean;
  conceptStale?: boolean;
  staleConcepts?: StaleConceptInfo[];
}

export interface ImageGenVersionDiff {
  workflowId: string;
  fromVersion: number;
  toVersion: number;
  structureChanged: boolean;
  loras?: Array<{
    name: string;
    change: 'added' | 'removed' | 'modified';
    fromStrengthModel?: number;
    toStrengthModel?: number;
  }>;
  promptSections?: Array<{
    id: string;
    label?: string;
    change: 'added' | 'removed' | 'modified';
    fromText?: string;
    toText?: string;
  }>;
  negativeChanged?: boolean;
  fromNegative?: string;
  toNegative?: string;
  scalarChanges?: Array<{ field: string; from?: unknown; to?: unknown }>;
  addedModels?: string[];
  removedModels?: string[];
  addedControlNets?: string[];
  removedControlNets?: string[];
  addedCustomNodes?: string[];
  removedCustomNodes?: string[];
}

export interface ImageGenRun {
  id: string;
  workflowId: string;
  workflowVersion: number;
  status: string;
  hostId?: string;
  hostUrl?: string;
  comfyPromptId?: string;
  vars?: Record<string, unknown>;
  renderedPrompt?: string;
  seeds?: string[];
  inputs?: string[];
  outputs?: Array<{ path: string; sha256?: string; seed?: string; linkId?: string }>;
  conceptRefs?: ConceptRef[];
  reviewBatchId?: string;
  durationMs?: number;
  error?: string;
  triggeredBy?: string;
  startedAt: string;
  finishedAt?: string;
}

export interface ImageGenHostStatus {
  id: string;
  label: string;
  url: string;
  role?: string;
  reachable: boolean;
  error?: string;
  runningCount: number;
  pendingCount: number;
  runningIds?: string[];
  pendingIds?: string[];
  gpuName?: string;
  vramTotalMb?: number;
  vramFreeMb?: number;
  loraCount?: number;
  missingLoras?: string[];
  presentLoras?: string[];
  checkedAt: string;
}

export interface ImageGenDataset {
  id: string;
  name: string;
  description?: string;
  triggerToken?: string;
  captionInstruction?: string;
  bannedCaptionTerms?: string[];
  tags?: string[];
  activeVersion: number;
  latestVersion: number;
  createdAt: string;
  updatedAt: string;
}

export interface ImageGenDatasetVersion {
  datasetId: string;
  version: number;
  label?: string;
  parentVersion?: number;
  changelog?: string;
  createdAt: string;
  triggerToken?: string;
  captionInstruction?: string;
  bannedCaptionTerms?: string[];
  storage: { localDir?: string; cachedAliases?: Record<string, string> };
  sources?: Array<{ kind: string; workflowId?: string; version?: number; path?: string; note?: string }>;
  buckets?: Array<{ id: string; label: string; count: number }>;
  stats: {
    imageCount: number;
    captionedCount: number;
    missingCaptionCount: number;
    missingTriggerCount: number;
    bannedTermHits: number;
    resolutions?: Record<string, number>;
  };
  holdoutPrompts?: Array<{ id: string; label?: string; prompt: string; seeds?: number[]; note?: string }>;
  excludedFiles?: string[];
}

export interface ImageGenDatasetValidation {
  ok: boolean;
  dir: string;
  stats: ImageGenDatasetVersion['stats'];
  buckets: Array<{ id: string; label: string; count: number }>;
  issues?: string[];
  items: Array<{
    filename: string;
    relPath: string;
    bucket?: string;
    width?: number;
    height?: number;
    caption?: string;
    hasCaption: boolean;
    missingTrigger: boolean;
    bannedHits?: string[];
    excluded?: boolean;
    imageUrl: string;
  }>;
}

export interface ImageGenTrainingModel {
  id: string;
  name: string;
  family?: string;
  description?: string;
  baseModel: string;
  baseUnet?: string;
  inferenceTargets?: string[];
  triggerToken?: string;
  status: string;
  promoted?: {
    runId: string;
    checkpointStep: number;
    sourceFilename: string;
    publishedFilename: string;
    recommendedStrength?: { min: number; max: number; default: number };
    gotchas?: string;
    syncedHosts?: string[];
    promotedAt: string;
  };
  tags?: string[];
  createdAt: string;
  updatedAt: string;
}

export interface ImageGenTrainingRun {
  id: string;
  modelId: string;
  datasetRef?: string;
  status: string;
  host?: string;
  algorithm?: string;
  hyperparams: {
    rank?: number;
    learningRate?: number;
    batchSize?: number;
    trainingDtype?: string;
    checkpointDepth?: number;
    bucket?: boolean;
    offload?: boolean;
    totalSteps?: number;
    cachedDataset?: string;
  };
  segments?: Array<{
    segment: number;
    steps: number;
    totalSteps: number;
    from?: string;
    saved: string;
    promptId?: string;
    durationSec?: number;
    finishedAt?: string;
    evals?: Array<{
      reviewBatchId?: string;
      summary?: string;
      verdict?: string;
      createdAt?: string;
    }>;
  }>;
  notes?: string;
  createdAt: string;
}

export interface ImageGenWorkflowUsageRef {
  workflowId: string;
  workflowName: string;
  version: number;
  isActive: boolean;
  loraName: string;
  strengthModel: number;
}

export function findParahumanAssetDir(record: AssetRecord): string | null {
  const all = [...(record.runtimeFiles ?? []), ...(record.authoringFiles ?? [])];
  const dirs: string[] = [];
  for (const f of all) {
    if (f.path === 'parahuman.json' || f.path.endsWith('/parahuman.json')) {
      dirs.push(f.path.replace(/\/?parahuman\.json$/, ''));
    }
  }
  if (!dirs.length) return null;
  dirs.sort((a, b) => a.length - b.length);
  return dirs[0];
}

export async function fetchParahumanConfig(projectId: string, assetDir: string): Promise<Record<string, unknown>> {
  const url = `${apiBase(projectId)}/parahuman-config?asset=${encodeURIComponent(assetDir)}`;
  const res = await fetch(url, { cache: 'no-cache' });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(txt || `HTTP ${res.status}`);
  }
  return (await res.json()) as Record<string, unknown>;
}

export async function saveParahumanConfig(
  projectId: string,
  assetDir: string,
  config: Record<string, unknown>,
): Promise<{ ok: boolean; path: string; config: Record<string, unknown> }> {
  const url = `${apiBase(projectId)}/parahuman-config?asset=${encodeURIComponent(assetDir)}`;
  const res = await fetch(url, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(config),
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(txt || `HTTP ${res.status}`);
  }
  return (await res.json()) as { ok: boolean; path: string; config: Record<string, unknown> };
}

export async function fetchParahumanOverlays(
  projectId: string,
): Promise<{ wardrobeUrls: string[]; garmentsUrls: string[]; facesUrls: string[]; overlayDirs: string[] }> {
  const url = `${apiBase(projectId)}/parahuman-overlays`;
  const res = await fetch(url, { cache: 'no-cache' });
  if (!res.ok) return { wardrobeUrls: [], garmentsUrls: [], facesUrls: [], overlayDirs: [] };
  const doc = (await res.json()) as {
    wardrobeUrls?: string[];
    garmentsUrls?: string[];
    facesUrls?: string[];
    overlayDirs?: string[];
  };
  return {
    wardrobeUrls: Array.isArray(doc.wardrobeUrls) ? doc.wardrobeUrls : [],
    garmentsUrls: Array.isArray(doc.garmentsUrls) ? doc.garmentsUrls : [],
    facesUrls: Array.isArray(doc.facesUrls) ? doc.facesUrls : [],
    overlayDirs: Array.isArray(doc.overlayDirs) ? doc.overlayDirs : [],
  };
}

export async function fetchParahumanArchetypes(
  projectId: string,
): Promise<{ archetypes: Record<string, unknown>[]; dirs: string[] }> {
  const url = `${apiBase(projectId)}/parahuman-archetypes`;
  const res = await fetch(url, { cache: 'no-cache' });
  if (!res.ok) return { archetypes: [], dirs: [] };
  const doc = (await res.json()) as { archetypes?: Record<string, unknown>[]; dirs?: string[] };
  return {
    archetypes: Array.isArray(doc.archetypes) ? doc.archetypes : [],
    dirs: Array.isArray(doc.dirs) ? doc.dirs : [],
  };
}

export interface DocTaxonomyEntry {
  name: string;
  description?: string;
  parent?: string;
}

export interface DocTaxonomyTopic {
  name: string;
  description?: string;
  parent?: string;
  overview?: string;
}

export interface DocTaxonomy {
  path: string;
  version: number;
  types: DocTaxonomyEntry[];
  tags: DocTaxonomyEntry[];
  topics: DocTaxonomyTopic[];
}

export interface ConceptIndexEntry {
  id: string;
  path: string;
  title: string;
  type: string;
  topic?: string;
  summary?: string;
  aliases?: string[];
}

export interface DocStoryRefs {
  pov?: string;
  place?: string;
  present?: string[];
  startsAt?: string;
  parent?: string;
}

export interface DocFrontmatter {
  id?: string;
  title?: string;
  type?: string;
  status?: string;
  topic?: string;
  aliases?: string[];
  tags?: string[];
  summary?: string;
  pinned?: boolean;
  related?: string[];
  contradicts?: string[];
  assets?: string[];
  updated?: string;
  storyRefs?: DocStoryRefs;
  extra?: Record<string, string>;
}

export interface FrontmatterPatch {
  id?: string;
  title?: string;
  type?: string;
  status?: string;
  topic?: string;
  aliases?: string[];
  tags?: string[];
  summary?: string;
  pinned?: boolean;
  related?: string[];
  contradicts?: string[];
  assets?: string[];
}

export interface DocHeading {
  level: number;
  text: string;
  slug: string;
  line: number;
}

export interface DocLink {
  kind: 'doc' | 'asset' | 'task' | 'external' | 'anchor';
  target: string;
  raw: string;
  label?: string;
  line?: number;
}

export interface DocBacklink {
  path: string;
  title: string;
  type: string;
  label?: string;
}

export interface DocRelation {
  kind: 'related' | 'contradicts' | 'links_to' | 'pov' | 'place' | 'present' | 'starts_at' | 'parent';
  targetPath?: string;
  targetId?: string;
  targetTitle?: string;
  targetType?: string;
  raw: string;
  resolved: boolean;
}

export interface DocInboundRelation {
  sourcePath: string;
  sourceId?: string;
  sourceTitle: string;
  sourceType: string;
  kind: 'related' | 'contradicts' | 'links_to' | 'pov' | 'place' | 'present' | 'starts_at' | 'parent';
  label?: string;
}

export interface DocUnlinkedMention {
  sourcePath: string;
  sourceTitle: string;
  sourceType: string;
  matchedTerm: string;
  snippet: string;
}

export interface DocLintIssue {
  kind:
    | 'broken_link'
    | 'duplicate_id'
    | 'duplicate_alias'
    | 'missing_frontmatter'
    | 'missing_topic'
    | 'missing_summary'
    | 'taxonomy_type'
    | 'taxonomy_tag'
    | 'taxonomy_topic'
    | 'orphan';
  severity: 'warning' | 'info';
  path: string;
  title?: string;
  message: string;
  target?: string;
}

export interface DocLintReport {
  totalIssues: number;
  warnings: number;
  infos: number;
  issues: DocLintIssue[];
}

export interface DocSummary {
  id?: string;
  path: string;
  slug: string;
  folder: string;
  title: string;
  type: string;
  status: string;
  topic?: string;
  aliases?: string[];
  tags?: string[];
  summary?: string;
  pinned?: boolean;
  related?: string[];
  contradicts?: string[];
  assets?: string[];
  hasFrontmatter: boolean;
  wordCount: number;
  headingCount: number;
  linkCount: number;
  backlinkCount: number;
  sizeBytes: number;
  sha256: string;
  updatedAt: string;
  snippet?: string;
  score?: number;
}

export interface DocDetail extends DocSummary {
  frontmatter: DocFrontmatter;
  raw: string;
  body: string;
  headings?: DocHeading[];
  links?: DocLink[];
  backlinks?: DocBacklink[];
  relations?: DocRelation[];
  inbound?: DocInboundRelation[];
  unlinkedMentions?: DocUnlinkedMention[];
  taxonomy?: DocTaxonomy;
  linkedTasks?: TaskSummary[];
  generatedImages?: ImageGenLink[];
  writable: boolean;
}

export interface DocFacetCount {
  value: string;
  count: number;
}

export interface DocTemplateInfo {
  id: string;
  label: string;
  type: string;
  description: string;
  defaultDir: string;
  custom?: boolean;
}

export interface DocListResponse {
  enabled: boolean;
  writable: boolean;
  total: number;
  docs: DocSummary[];
  concepts?: ConceptIndexEntry[];
  taxonomy?: DocTaxonomy;
  lintCount?: number;
  facets: {
    types: DocFacetCount[];
    statuses: DocFacetCount[];
    topics?: DocFacetCount[];
    tags: DocFacetCount[];
    folders: DocFacetCount[];
  };
  templates: DocTemplateInfo[];
}

export type TaskStatus = 'backlog' | 'planned' | 'in_progress' | 'review' | 'blocked' | 'done' | 'cancelled';
export type TaskLinkKind = 'asset' | 'doc' | 'batch' | 'concept' | 'workflow' | 'data' | 'url';
export type ReviewVerdict = 'pending' | 'approved' | 'changes_requested' | 'comment';

export interface CrewNotifyTarget {
  address: string;
  policy?: 'no_wake' | 'next_turn';
  event?: string;
}

export interface MilestoneSummary {
  id: number;
  slug: string;
  title: string;
  description?: string;
  status: 'open' | 'done' | 'archived';
  dueDate?: string;
  docPath?: string;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
  totalTasks: number;
  doneTasks: number;
  inProgressTasks: number;
  reviewTasks: number;
  blockedTasks: number;
}

export interface TaskLink {
  id: number;
  taskId: number;
  targetKind: TaskLinkKind;
  targetRef: string;
  label?: string;
  createdAt: string;
}

export interface TaskDepInfo {
  taskId: number;
  title: string;
  status: TaskStatus;
  priority: number;
}

export interface TaskReview {
  id: number;
  taskId: number;
  requestedBy?: string;
  reviewer?: string;
  verdict: ReviewVerdict;
  summary?: string;
  batchId?: string;
  createdAt: string;
  decidedAt?: string;
}

export interface TaskEvent {
  id: number;
  taskId: number;
  kind: string;
  actor?: string;
  payload?: Record<string, unknown>;
  createdAt: string;
}

export interface TaskSummary {
  id: number;
  parentId?: number;
  milestoneId?: number;
  title: string;
  description?: string;
  status: TaskStatus;
  priority: number;
  assignee?: string;
  assigneeKind?: '' | 'seat' | 'session';
  tags?: string[];
  blockerNote?: string;
  notify?: CrewNotifyTarget[];
  createdBy?: string;
  createdAt: string;
  updatedAt: string;
  availability: 'available' | 'waiting_on_dependencies';
  dependencyCount: number;
  unfinishedDependencyCount: number;
  subtaskCount: number;
  doneSubtaskCount: number;
  pendingReviewCount: number;
  links?: TaskLink[];
}

export interface CrewDelivery {
  eventId: number;
  taskId?: number;
  eventKind?: string;
  targetAddress: string;
  policy: string;
  status: 'sending' | 'sent' | 'failed' | 'skipped';
  error?: string;
  sentAt: string;
}

export interface CrewSeatInfo {
  address: string;
  scope?: string;
  state?: string;
  holder?: string;
}

export interface CrewStatusResponse {
  enabled: boolean;
  available: boolean;
  scope?: string;
  sender?: string;
  defaultPolicy?: 'no_wake' | 'next_turn';
  seats: CrewSeatInfo[];
}

export interface TaskDetail extends TaskSummary {
  dependencies?: TaskDepInfo[];
  dependents?: TaskDepInfo[];
  subtasks?: TaskSummary[];
  reviews?: TaskReview[];
  events?: TaskEvent[];
  deliveries?: CrewDelivery[];
}

export interface TaskCounts {
  total: number;
  open: number;
  available: number;
  backlog: number;
  planned: number;
  inProgress: number;
  review: number;
  blocked: number;
  done: number;
  cancelled: number;
}

export interface TaskListResponse {
  enabled: boolean;
  counts: TaskCounts;
  milestones: MilestoneSummary[];
  tasks: TaskSummary[];
}

export interface ProjectMeta {
  description?: string;
  status?: string;
  tags?: string[];
  repoUrl?: string;
  externalDenUrl?: string;
}

export interface ProjectHandoff {
  content: string;
  updatedBy?: string;
  updatedAt?: string;
  writable?: boolean;
}

export interface ProjectPMOverview {
  project: string;
  title: string;
  meta?: ProjectMeta;
  handoff: ProjectHandoff;
  handoffWritable: boolean;
  docsEnabled: boolean;
  docsTotal: number;
  pinnedDocs: DocSummary[];
  recentDocs: DocSummary[];
  tasksEnabled: boolean;
  taskCounts: TaskCounts;
  milestones: MilestoneSummary[];
  inProgress: TaskSummary[];
  inReview: TaskSummary[];
  blocked: TaskSummary[];
  nextAvailable: TaskSummary[];
}

export interface HubProjectOverview {
  id: string;
  title: string;
  rootDir: string;
  meta?: ProjectMeta;
  docsEnabled: boolean;
  docsTotal: number;
  pinnedDocsCount: number;
  tasksEnabled: boolean;
  taskCounts: TaskCounts;
  milestones: MilestoneSummary[];
  handoffSnippet?: string;
  handoffUpdatedAt?: string;
  handoffUpdatedBy?: string;
}

export interface HubTaskItem {
  projectId: string;
  projectTitle: string;
  task: TaskSummary;
}

export interface HubOverviewResponse {
  hubMode: boolean;
  totals: {
    projects: number;
    tasksEnabledProjects: number;
    openTasks: number;
    inProgress: number;
    review: number;
    blocked: number;
    available: number;
    totalDocs: number;
  };
  projects: HubProjectOverview[];
  activeTasks: HubTaskItem[];
}

export interface NovelistBookInfo {
  name: string;
  title?: string;
  canon?: string;
  store?: string;
  error?: string;
}

export interface CouncilMember {
  name: string;
  runner: string;
  model?: string;
  settings?: Record<string, string>;
  prompt?: string;
}

export interface CouncilConfig {
  rounds?: number;
  scene?: string;
  runs?: string[];
  pages?: string[];
  files?: string[];
  topic?: string;
  members?: CouncilMember[];
  shepherd?: CouncilMember;
}

export interface CouncilSummary {
  id: string;
  book?: string;
  source?: 'book' | 'local';
  created?: string;
  config: CouncilConfig;
}

export interface CouncilActionItem {
  index: number;
  title: string;
  description?: string;
  section?: string;
}

export interface CouncilDetail extends CouncilSummary {
  brief?: string;
  transcript: string;
  actionItems?: CouncilActionItem[];
}

export interface CouncilJob {
  id: string;
  book?: string;
  source: 'book' | 'local';
  topic: string;
  files?: string[];
  pages?: string[];
  rounds: number;
  status: 'running' | 'completed' | 'failed';
  councilId?: string;
  startedAt: string;
  finishedAt?: string;
  output?: string;
  error?: string;
}

export interface CouncilListResponse {
  novelistAvailable: boolean;
  sidecarConfigured: boolean;
  sidecarPluginId?: string;
  books?: NovelistBookInfo[];
  councils: CouncilSummary[];
  jobs: CouncilJob[];
}
