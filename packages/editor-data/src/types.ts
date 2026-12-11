export type DataSourceKind = 'pack' | 'glob' | 'plugin';

export type DataFieldWidget =
  | 'text'
  | 'multiline'
  | 'number'
  | 'slider'
  | 'boolean'
  | 'select'
  | 'tags'
  | 'color'
  | 'json'
  | 'object'
  | 'array'
  | 'assetRef'
  | 'conceptRef'
  | 'pipelineRef'
  | 'editorRef'
  | 'recordRef'
  | 'pluginRef'
  | 'drawer';

export interface LinkifierRule {
  name?: string;
  pattern: string;
  url: string;
  label?: string;
}

export interface DataCollectionSource {
  kind: DataSourceKind;
  path?: string;
  collectionPath?: string;
  settingsKeys?: string[];
  glob?: string;
  plugin?: string;
  service?: string;
  endpoint?: string;
}

export interface DataFieldHint {
  path: string;
  label?: string;
  widget?: DataFieldWidget;
  drawer?: string;
  readOnly?: boolean;
  unit?: string;
  options?: string[];
  min?: number;
  max?: number;
  step?: number;
  category?: string;
  target?: string;
  routePrefix?: string;
  help?: string;
}

export interface DataValidateConfig {
  plugin?: string;
  service?: string;
  endpoint: string;
}

export interface DataCollectionConfig {
  id: string;
  label: string;
  description?: string;
  icon?: string;
  group?: string;
  sidebar?: boolean;
  source: DataCollectionSource;
  idField?: string;
  titleField?: string;
  listColumns?: string[];
  writable?: boolean;
  generatedBy?: string;
  saveWarning?: string;
  wiki?: string[];
  editorPlugin?: string;
  validate?: DataValidateConfig;
  fields?: DataFieldHint[];
}

export interface DataCollectionInfo extends DataCollectionConfig {
  effectiveWritable: boolean;
  readOnlyReason?: string;
  isWorktree: boolean;
  mainReadOnlyGuard: boolean;
  jsonc?: boolean;
  docHeader?: Record<string, string>;
  recordCount: number;
  hasSettings?: boolean;
  storageMode?: 'array' | 'map' | 'glob' | 'plugin';
}

export interface DataListItem {
  id: string;
  title: string;
  summary?: Record<string, unknown>;
  file?: string;
  pack?: string;
}

export interface DataUsedByRef {
  collectionId: string;
  collectionLabel?: string;
  recordId: string;
  recordTitle?: string;
  field: string;
}

export interface DataValidationIssue {
  path?: string;
  message: string;
}

export interface DataValidationResult {
  ok: boolean;
  errors?: DataValidationIssue[];
  warnings?: DataValidationIssue[];
}

export interface DataRecordDetail {
  id: string;
  title?: string;
  file?: string;
  record: unknown;
  raw?: string;
  docHeader?: Record<string, string>;
  jsonc?: boolean;
  readOnly?: boolean;
  readOnlyReason?: string;
  mainReadOnlyGuard?: boolean;
  pack?: string;
  layerOverrides?: string[];
  fieldOrigins?: Record<string, string>;
  usedBy?: DataUsedByRef[];
}

export interface DataEditorContext {
  projectId: string;
  collectionId: string;
  recordId: string;
  apiBase: string;
  readOnly: boolean;
  openAsset: (assetId: string) => void;
  openConcept: (subject: string) => void;
  openPipeline: (dir: string) => void;
  openEditor: (editorId: string) => void;
  openPlugin: (pluginId: string, route?: string) => void;
  openDataRecord: (collectionId: string, recordId?: string) => void;
  runAction: (action: string, payload?: unknown) => Promise<unknown>;
  reload: () => Promise<void>;
  toast: (msg: string) => void;
}

export type PropertyDrawerCleanup = void | (() => void);

/**
 * Unity-style `[CustomPropertyDrawer]` hook for rendering/editing a specialized field inside
 * the generated Data Inspector.
 */
export type PropertyDrawer = (
  container: HTMLElement,
  props: {
    path: string;
    value: unknown;
    record: unknown;
    hint?: DataFieldHint;
    readOnly: boolean;
    onChange: (nextValue: unknown) => void;
    ctx: DataEditorContext;
  },
) => PropertyDrawerCleanup | Promise<PropertyDrawerCleanup>;

/**
 * Unity-style `[CustomEditor]` slot hooks for augmenting a specific collection's inspector
 * without rebuilding list/search/routing/form/PackStore infrastructure.
 */
export interface CollectionEditorHooks {
  renderHeaderStrip?: (
    container: HTMLElement,
    record: DataRecordDetail,
    ctx: DataEditorContext,
  ) => PropertyDrawerCleanup | Promise<PropertyDrawerCleanup>;
  renderHeaderActions?: (
    container: HTMLElement,
    record: DataRecordDetail,
    ctx: DataEditorContext,
  ) => PropertyDrawerCleanup | Promise<PropertyDrawerCleanup>;
  renderExtraSections?: (
    container: HTMLElement,
    record: DataRecordDetail,
    ctx: DataEditorContext,
  ) => PropertyDrawerCleanup | Promise<PropertyDrawerCleanup>;
}

export interface FieldDescriptor {
  key: string;
  path: string;
  label: string;
  widget: DataFieldWidget;
  unit?: string;
  readOnly: boolean;
  hint?: DataFieldHint;
  origin?: string;
}
