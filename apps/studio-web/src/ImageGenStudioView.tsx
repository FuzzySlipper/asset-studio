import { useEffect, useMemo, useState } from 'preact/hooks';
import { arrayBufferToBase64 } from '@asset-studio/core';
import {
  apiBase,
  apiJson,
  type AssetRecord,
  type ConceptIndexEntry,
  type ConceptRef,
  type DocListResponse,
  type ImageGenDataset,
  type ImageGenDatasetValidation,
  type ImageGenDatasetVersion,
  type ImageGenHostStatus,
  type ImageGenLink,
  type ImageGenPromptSection,
  type ImageGenPromptVariable,
  type ImageGenRun,
  type ImageGenTrainingModel,
  type ImageGenTrainingRun,
  type ImageGenVersionDiff,
  type ImageGenWorkflow,
  type ImageGenWorkflowListItem,
  type ImageGenWorkflowUsageRef,
  type ImageGenWorkflowVersion,
} from './api.js';
import type { ImageGenSubTab } from './history.js';

function downloadJson(filename: string, data: unknown): void {
  const blob = new Blob([JSON.stringify(data, null, 2) + '\n'], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function formatDuration(sec?: number): string {
  if (!sec || sec <= 0) return '—';
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  if (m < 60) return `${m}m ${s}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

function buildCliRunSnippet(wfId: string, ver: ImageGenWorkflowVersion, boundConcept?: string): string {
  const vars = (ver.promptTemplate.variables ?? [])
    .map((v) => `--var ${v.name}=${JSON.stringify(v.example || v.default || '...')}`)
    .join(' ');
  const conceptArg = boundConcept ? ` --concept ${JSON.stringify(boundConcept)}` : '';
  const host = ver.preferredHosts?.[0] ? ` --host ${ver.preferredHosts[0]}` : '';
  return `studio imggen run ${wfId}@v${ver.version}${conceptArg}${vars ? ' ' + vars : ''} --seeds 1-4${host} --out-dir ./out --link`;
}

export function ImageGenStudioView({
  projectId,
  records,
  subTab,
  selectedWorkflowId,
  selectedVersionNum,
  selectedTrainingId,
  onNavigateSub,
  onOpenAsset,
  onOpenBatch,
  onOpenDoc,
  onToast,
}: {
  projectId: string;
  records: AssetRecord[];
  subTab: ImageGenSubTab;
  selectedWorkflowId: string;
  selectedVersionNum?: number;
  selectedTrainingId: string;
  onNavigateSub: (patch: { igTab?: ImageGenSubTab; wf?: string; wfv?: number; tr?: string }) => void;
  onOpenAsset: (assetId: string) => void;
  onOpenBatch: (batchId: string) => void;
  onOpenDoc?: (docPath: string) => void;
  onToast: (msg: string) => void;
}) {
  const [dirLabel, setDirLabel] = useState('');
  const [workflows, setWorkflows] = useState<ImageGenWorkflowListItem[]>([]);
  const [sharedWorkflows, setSharedWorkflows] = useState<ImageGenWorkflowListItem[]>([]);
  const [wfQuery, setWfQuery] = useState('');
  const [loadingList, setLoadingList] = useState(false);

  // Workflow Detail state
  const [wfDetail, setWfDetail] = useState<{
    workflow: ImageGenWorkflow;
    versions: ImageGenWorkflowVersion[];
    selectedVersion: number;
    apiGraph?: Record<string, unknown>;
    uiGraph?: Record<string, unknown>;
    examples: ImageGenLink[];
  } | null>(null);
  const [detailPane, setDetailPane] = useState<'overview' | 'examples' | 'graph'>('overview');
  const [exampleVersionFilter, setExampleVersionFilter] = useState<number>(0); // 0 = all
  const [exampleFeaturedOnly, setExampleFeaturedOnly] = useState(false);
  const [compareMode, setCompareMode] = useState(false);
  const [compareV1, setCompareV1] = useState<number>(1);
  const [compareV2, setCompareV2] = useState<number>(2);
  const [inspectedLink, setInspectedLink] = useState<ImageGenLink | null>(null);
  const [lightbox, setLightbox] = useState<{ items: ImageGenLink[]; index: number } | null>(null);
  const [lightboxPixel, setLightboxPixel] = useState(false);

  const openExampleLightbox = (ex: ImageGenLink, list?: ImageGenLink[]) => {
    setInspectedLink(ex);
    if (!ex.imageUrl) return;
    const pool = (list && list.length > 0 ? list : [ex]).filter((item) => Boolean(item.imageUrl));
    const idx = Math.max(0, pool.findIndex((item) => item.id === ex.id));
    setLightbox({ items: pool.length > 0 ? pool : [ex], index: idx });
  };

  useEffect(() => {
    if (!lightbox) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setLightbox(null);
      } else if (e.key === 'ArrowLeft' && lightbox.items.length > 1) {
        e.preventDefault();
        setLightbox((cur) =>
          cur ? { ...cur, index: (cur.index - 1 + cur.items.length) % cur.items.length } : null,
        );
      } else if (e.key === 'ArrowRight' && lightbox.items.length > 1) {
        e.preventDefault();
        setLightbox((cur) => (cur ? { ...cur, index: (cur.index + 1) % cur.items.length } : null));
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [lightbox]);

  // Prompt previewer state
  const [wikiConcepts, setWikiConcepts] = useState<ConceptIndexEntry[]>([]);
  const [previewConcept, setPreviewConcept] = useState('');
  const [previewVars, setPreviewVars] = useState<Record<string, string>>({});
  const [previewResult, setPreviewResult] = useState<{
    renderedPrompt: string;
    negativePrompt?: string;
    missingVars?: string[];
    conceptRefs?: ConceptRef[];
    unresolvedConcepts?: string[];
  } | null>(null);

  useEffect(() => {
    let cancelled = false;
    apiJson<DocListResponse>(`${apiBase(projectId)}/docs`)
      .then((res) => {
        if (!cancelled) setWikiConcepts(res.concepts ?? []);
      })
      .catch(() => {
        if (!cancelled) setWikiConcepts([]);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  // Diff state
  const [diffFrom, setDiffFrom] = useState<number>(1);
  const [diffTo, setDiffTo] = useState<number>(2);
  const [versionDiff, setVersionDiff] = useState<ImageGenVersionDiff | null>(null);

  // Create Workflow / New Version modal state
  const [modalMode, setModalMode] = useState<'none' | 'create-wf' | 'new-version' | 'link-asset'>('none');
  const [formSlug, setFormSlug] = useState('');
  const [formName, setFormName] = useState('');
  const [formCategory, setFormCategory] = useState('character-concept');
  const [formEngine, setFormEngine] = useState<'comfyui' | 'external'>('comfyui');
  const [formTags, setFormTags] = useState('');
  const [formLabel, setFormLabel] = useState('');
  const [formChangelog, setFormChangelog] = useState('');
  const [formStylePrompt, setFormStylePrompt] = useState('');
  const [formSubjectSlot, setFormSubjectSlot] = useState('{{brief}}');
  const [formNegative, setFormNegative] = useState('');
  const [formNotes, setFormNotes] = useState('');
  const [formApiGraphText, setFormApiGraphText] = useState('');
  const [formUiGraphText, setFormUiGraphText] = useState('');
  const [formPngB64, setFormPngB64] = useState('');
  const [formPngName, setFormPngName] = useState('');
  const [formSetActive, setFormSetActive] = useState(true);
  const [linkCatalogAssetId, setLinkCatalogAssetId] = useState('');
  const [linkSeed, setLinkSeed] = useState('');
  const [linkNote, setLinkNote] = useState('');
  const [linkFeatured, setLinkFeatured] = useState(false);

  // Runs & Hosts (Observability) state
  const [runs, setRuns] = useState<ImageGenRun[]>([]);
  const [hosts, setHosts] = useState<ImageGenHostStatus[]>([]);
  const [loadingHosts, setLoadingHosts] = useState(false);
  const [sseConnected, setSseConnected] = useState(false);
  const [expandedRunId, setExpandedRunId] = useState('');

  // Training state
  const [trainingSection, setTrainingSection] = useState<'models' | 'datasets'>('models');
  const [models, setModels] = useState<ImageGenTrainingModel[]>([]);
  const [datasets, setDatasets] = useState<ImageGenDataset[]>([]);
  const [selectedModelDetail, setSelectedModelDetail] = useState<{
    model: ImageGenTrainingModel;
    runs: ImageGenTrainingRun[];
    usedBy?: ImageGenWorkflowUsageRef[];
  } | null>(null);
  const [selectedDatasetDetail, setSelectedDatasetDetail] = useState<{
    dataset: ImageGenDataset;
    versions: ImageGenDatasetVersion[];
  } | null>(null);
  const [selectedDatasetVersion, setSelectedDatasetVersion] = useState<number>(1);
  const [datasetValidation, setDatasetValidation] = useState<ImageGenDatasetValidation | null>(null);
  const [validatingDataset, setValidatingDataset] = useState(false);
  const [datasetBucketFilter, setDatasetBucketFilter] = useState('all');

  // Training creation / JSONL import modals
  const [trModal, setTrModal] = useState<'none' | 'new-model' | 'new-dataset' | 'import-jsonl' | 'promote'>('none');
  const [trId, setTrId] = useState('');
  const [trName, setTrName] = useState('');
  const [trFamily, setTrFamily] = useState('');
  const [trBaseModel, setTrBaseModel] = useState('krea2-raw');
  const [trTrigger, setTrTrigger] = useState('');
  const [trDir, setTrDir] = useState('');
  const [trCaptionInstr, setTrCaptionInstr] = useState('');
  const [trBannedTerms, setTrBannedTerms] = useState('');
  const [jsonlText, setJsonlText] = useState('');
  const [jsonlRunId, setJsonlRunId] = useState('');
  const [jsonlDatasetRef, setJsonlDatasetRef] = useState('');
  const [promoRunId, setPromoRunId] = useState('');
  const [promoStep, setPromoStep] = useState(2000);
  const [promoPubName, setPromoPubName] = useState('');
  const [promoStrMin, setPromoStrMin] = useState('0.55');
  const [promoStrMax, setPromoStrMax] = useState('0.65');
  const [promoStrDef, setPromoStrDef] = useState('0.60');
  const [promoGotchas, setPromoGotchas] = useState('');
  const [promoHosts, setPromoHosts] = useState('');

  const loadWorkflows = async () => {
    if (!projectId) return;
    setLoadingList(true);
    try {
      const res = await apiJson<{
        dir: string;
        workflows: ImageGenWorkflowListItem[];
        shared?: ImageGenWorkflowListItem[];
      }>(`${apiBase(projectId)}/imggen/workflows`);
      setDirLabel(res.dir ?? '');
      setWorkflows(res.workflows ?? []);
      setSharedWorkflows(res.shared ?? []);
      if (!selectedWorkflowId && (res.workflows?.length ?? 0) > 0) {
        onNavigateSub({ wf: res.workflows[0].id, wfv: res.workflows[0].activeVersion });
      }
    } catch (e) {
      onToast(`Failed to load Image Gen workflows: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setLoadingList(false);
    }
  };

  const loadWorkflowDetail = async (wfId: string, version?: number) => {
    if (!projectId || !wfId) {
      setWfDetail(null);
      return;
    }
    try {
      const qs = version && version > 0 ? `?version=${version}` : '';
      const res = await apiJson<{
        workflow: ImageGenWorkflow;
        versions: ImageGenWorkflowVersion[];
        selectedVersion: number;
        apiGraph?: Record<string, unknown>;
        uiGraph?: Record<string, unknown>;
        examples: ImageGenLink[];
      }>(`${apiBase(projectId)}/imggen/workflows/${encodeURIComponent(wfId)}${qs}`);
      setWfDetail(res);
      setPreviewResult(null);
      // Seed preview variable defaults
      const activeV = res.versions.find((v) => v.version === res.selectedVersion) ?? res.versions[0];
      if (activeV) {
        const initVars: Record<string, string> = {};
        for (const v of activeV.promptTemplate.variables ?? []) {
          initVars[v.name] = String(v.example ?? v.default ?? '');
        }
        setPreviewVars(initVars);
      }
      if (res.versions.length >= 2) {
        setDiffTo(res.versions[0].version);
        setDiffFrom(res.versions[1].version);
        setCompareV2(res.versions[0].version);
        setCompareV1(res.versions[1].version);
      }
    } catch (e) {
      onToast(`Load workflow failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const loadRuns = async () => {
    if (!projectId) return;
    try {
      const res = await apiJson<{ runs: ImageGenRun[] }>(`${apiBase(projectId)}/imggen/runs?limit=100`);
      setRuns(res.runs ?? []);
    } catch (e) {
      onToast(`Load runs failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const loadHosts = async (wfId?: string, ver?: number) => {
    if (!projectId) return;
    setLoadingHosts(true);
    try {
      const qs = wfId ? `?workflowId=${encodeURIComponent(wfId)}${ver ? `&version=${ver}` : ''}` : '';
      const res = await apiJson<{ hosts: ImageGenHostStatus[] }>(`${apiBase(projectId)}/imggen/hosts${qs}`);
      setHosts(res.hosts ?? []);
    } catch {
      setHosts([]);
    } finally {
      setLoadingHosts(false);
    }
  };

  const loadTrainingLists = async () => {
    if (!projectId) return;
    try {
      const [mRes, dRes] = await Promise.all([
        apiJson<{ models: ImageGenTrainingModel[] }>(`${apiBase(projectId)}/imggen/training/models`),
        apiJson<{ datasets: ImageGenDataset[] }>(`${apiBase(projectId)}/imggen/training/datasets`),
      ]);
      setModels(mRes.models ?? []);
      setDatasets(dRes.datasets ?? []);
    } catch (e) {
      onToast(`Load training registry failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const loadModelDetail = async (id: string) => {
    if (!projectId || !id) return;
    try {
      const res = await apiJson<{
        model: ImageGenTrainingModel;
        runs: ImageGenTrainingRun[];
        usedBy?: ImageGenWorkflowUsageRef[];
      }>(`${apiBase(projectId)}/imggen/training/models/${encodeURIComponent(id)}`);
      setSelectedModelDetail(res);
    } catch (e) {
      onToast(`Load model failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const loadDatasetDetail = async (id: string) => {
    if (!projectId || !id) return;
    try {
      const res = await apiJson<{ dataset: ImageGenDataset; versions: ImageGenDatasetVersion[] }>(
        `${apiBase(projectId)}/imggen/training/datasets/${encodeURIComponent(id)}`,
      );
      setSelectedDatasetDetail(res);
      setSelectedDatasetVersion(res.dataset.activeVersion || res.versions[0]?.version || 1);
      setDatasetValidation(null);
    } catch (e) {
      onToast(`Load dataset failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  // Initial load + SSE live updates
  useEffect(() => {
    if (!projectId) return;
    void loadWorkflows();
    void loadRuns();
    void loadTrainingLists();

    const es = new EventSource(`${apiBase(projectId)}/imggen/events`);
    es.addEventListener('ready', () => setSseConnected(true));
    es.addEventListener('imggen', () => {
      void loadWorkflows();
      void loadRuns();
      void loadTrainingLists();
      if (selectedWorkflowId) {
        void loadWorkflowDetail(selectedWorkflowId, selectedVersionNum);
      }
    });
    es.onerror = () => setSseConnected(false);
    return () => {
      es.close();
      setSseConnected(false);
    };
  }, [projectId]);

  useEffect(() => {
    if (subTab === 'workflows' && selectedWorkflowId) {
      void loadWorkflowDetail(selectedWorkflowId, selectedVersionNum);
    }
  }, [projectId, subTab, selectedWorkflowId, selectedVersionNum]);

  useEffect(() => {
    if (subTab === 'runs') {
      void loadRuns();
      void loadHosts();
    } else if (subTab === 'training') {
      void loadTrainingLists();
      if (selectedTrainingId) {
        if (trainingSection === 'models') void loadModelDetail(selectedTrainingId);
        else void loadDatasetDetail(selectedTrainingId);
      }
    }
  }, [projectId, subTab, selectedTrainingId, trainingSection]);

  const activeVersionObj = useMemo(() => {
    if (!wfDetail) return null;
    return wfDetail.versions.find((v) => v.version === wfDetail.selectedVersion) ?? wfDetail.versions[0] ?? null;
  }, [wfDetail]);

  const filteredWorkflows = useMemo(() => {
    const q = wfQuery.trim().toLowerCase();
    if (!q) return workflows;
    return workflows.filter(
      (w) =>
        w.id.toLowerCase().includes(q) ||
        w.name.toLowerCase().includes(q) ||
        (w.category ?? '').toLowerCase().includes(q) ||
        (w.tags ?? []).some((t) => t.toLowerCase().includes(q)),
    );
  }, [workflows, wfQuery]);

  const filteredExamples = useMemo(() => {
    const list = wfDetail?.examples ?? [];
    return list.filter((ex) => {
      if (exampleVersionFilter > 0 && ex.workflowVersion !== exampleVersionFilter) return false;
      if (exampleFeaturedOnly && !ex.featured) return false;
      return true;
    });
  }, [wfDetail?.examples, exampleVersionFilter, exampleFeaturedOnly]);

  const imageCatalogRecords = useMemo(
    () => records.filter((r) => r.primaryFile?.kind === 'image' || r.thumbnailFile?.kind === 'image'),
    [records],
  );

  // Actions
  const runPreviewRender = async () => {
    if (!wfDetail || !activeVersionObj) return;
    try {
      const res = await apiJson<{
        renderedPrompt: string;
        negativePrompt?: string;
        missingVars?: string[];
        conceptRefs?: ConceptRef[];
        unresolvedConcepts?: string[];
      }>(
        `${apiBase(projectId)}/imggen/workflows/${encodeURIComponent(wfDetail.workflow.id)}/versions/${activeVersionObj.version}/render`,
        {
          method: 'POST',
          body: JSON.stringify({
            vars: previewVars,
            concepts: previewConcept ? [previewConcept] : undefined,
            seed: 1,
          }),
        },
      );
      setPreviewResult(res);
    } catch (e) {
      onToast(`Preview render failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const runVersionDiff = async (fromV = diffFrom, toV = diffTo) => {
    if (!wfDetail || fromV <= 0 || toV <= 0) return;
    try {
      const res = await apiJson<{ diff: ImageGenVersionDiff }>(
        `${apiBase(projectId)}/imggen/workflows/${encodeURIComponent(wfDetail.workflow.id)}/diff?from=${fromV}&to=${toV}`,
      );
      setVersionDiff(res.diff);
    } catch (e) {
      onToast(`Diff failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const setActiveVersion = async (vNum: number) => {
    if (!wfDetail) return;
    try {
      await apiJson(`${apiBase(projectId)}/imggen/workflows/${encodeURIComponent(wfDetail.workflow.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ activeVersion: vNum }),
      });
      onToast(`Set ${wfDetail.workflow.id} active version to v${vNum}`);
      await loadWorkflows();
      await loadWorkflowDetail(wfDetail.workflow.id, vNum);
    } catch (e) {
      onToast(`Update failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const handleScanProject = async () => {
    try {
      const res = await apiJson<{ scanned: number; matched: number }>(`${apiBase(projectId)}/imggen/scan`, {
        method: 'POST',
        body: JSON.stringify({ apply: true }),
      });
      onToast(`Scanned ${res.scanned} PNGs, linked ${res.matched} matches`);
      await loadWorkflows();
      if (selectedWorkflowId) await loadWorkflowDetail(selectedWorkflowId, selectedVersionNum);
    } catch (e) {
      onToast(`Scan failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const handleForkShared = async (sharedId: string) => {
    try {
      const res = await apiJson<{ workflow: ImageGenWorkflow }>(`${apiBase(projectId)}/imggen/workflows/fork-shared`, {
        method: 'POST',
        body: JSON.stringify({ sharedId }),
      });
      onToast(`Forked shared/${sharedId} -> ${res.workflow.id}`);
      await loadWorkflows();
      onNavigateSub({ wf: res.workflow.id, wfv: res.workflow.activeVersion });
    } catch (e) {
      onToast(`Fork failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const openCreateWorkflowModal = () => {
    setFormSlug('');
    setFormName('');
    setFormCategory('character-concept');
    setFormEngine('comfyui');
    setFormTags('');
    setFormLabel('Initial v1');
    setFormChangelog('Initial version');
    setFormStylePrompt('');
    setFormSubjectSlot('{{brief}}');
    setFormNegative('');
    setFormNotes('');
    setFormApiGraphText('');
    setFormUiGraphText('');
    setFormPngB64('');
    setFormPngName('');
    setModalMode('create-wf');
  };

  const openNewVersionModal = () => {
    if (!wfDetail || !activeVersionObj) return;
    setFormLabel(`v${wfDetail.workflow.latestVersion + 1}`);
    setFormChangelog('');
    const genericText = (activeVersionObj.promptTemplate.sections ?? [])
      .filter((s) => s.role === 'generic')
      .map((s) => s.text)
      .join('\n\n');
    const varText = (activeVersionObj.promptTemplate.sections ?? [])
      .filter((s) => s.role === 'variable')
      .map((s) => s.text)
      .join('\n\n');
    setFormStylePrompt(genericText);
    setFormSubjectSlot(varText || '{{brief}}');
    setFormNegative(activeVersionObj.promptTemplate.negativePrompt ?? '');
    setFormNotes(activeVersionObj.notes ?? '');
    setFormApiGraphText(wfDetail.apiGraph ? JSON.stringify(wfDetail.apiGraph, null, 2) : '');
    setFormUiGraphText('');
    setFormPngB64('');
    setFormPngName('');
    setFormSetActive(true);
    setModalMode('new-version');
  };

  const onModalFilePick = async (file: File | null, target: 'api' | 'ui' | 'png') => {
    if (!file) return;
    if (target === 'png') {
      const buf = await file.arrayBuffer();
      setFormPngB64(arrayBufferToBase64(buf));
      setFormPngName(file.name);
      onToast(`Loaded ${file.name} — ComfyUI graph & prompt will be auto-extracted on save`);
      return;
    }
    const text = await file.text();
    if (target === 'api') setFormApiGraphText(text);
    else setFormUiGraphText(text);
  };

  const submitWorkflowOrVersion = async () => {
    try {
      const sections: ImageGenPromptSection[] = [];
      if (formStylePrompt.trim()) {
        sections.push({ id: 'style', label: 'Generic Style', role: 'generic', text: formStylePrompt.trim() });
      }
      if (formSubjectSlot.trim()) {
        sections.push({ id: 'subject', label: 'Subject Slot', role: 'variable', text: formSubjectSlot.trim() });
      }
      const varMatches = Array.from(new Set(Array.from((formStylePrompt + ' ' + formSubjectSlot).matchAll(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g), (m) => m[1])));
      const variables: ImageGenPromptVariable[] = varMatches.map((name) => ({ name, label: name, type: 'string', required: true }));

      let apiGraph: Record<string, unknown> | undefined;
      let uiGraph: Record<string, unknown> | undefined;
      if (formApiGraphText.trim()) apiGraph = JSON.parse(formApiGraphText) as Record<string, unknown>;
      if (formUiGraphText.trim()) uiGraph = JSON.parse(formUiGraphText) as Record<string, unknown>;

      if (modalMode === 'create-wf') {
        const res = await apiJson<{ workflow: ImageGenWorkflow; version: ImageGenWorkflowVersion }>(
          `${apiBase(projectId)}/imggen/workflows`,
          {
            method: 'POST',
            body: JSON.stringify({
              id: formSlug.trim() || undefined,
              name: formName.trim() || formSlug.trim(),
              category: formCategory.trim(),
              engine: formEngine,
              tags: formTags.split(',').map((s) => s.trim()).filter(Boolean),
              label: formLabel.trim(),
              changelog: formChangelog.trim(),
              promptTemplate: { sections, negativePrompt: formNegative.trim(), variables },
              apiGraph,
              uiGraph,
              pngBase64: formPngB64 || undefined,
              notes: formNotes.trim(),
            }),
          },
        );
        onToast(`Created workflow ${res.workflow.id} v1`);
        setModalMode('none');
        await loadWorkflows();
        onNavigateSub({ wf: res.workflow.id, wfv: 1 });
      } else if (modalMode === 'new-version' && wfDetail) {
        const res = await apiJson<{ workflow: ImageGenWorkflow; version: ImageGenWorkflowVersion }>(
          `${apiBase(projectId)}/imggen/workflows/${encodeURIComponent(wfDetail.workflow.id)}/versions`,
          {
            method: 'POST',
            body: JSON.stringify({
              label: formLabel.trim(),
              changelog: formChangelog.trim(),
              setActive: formSetActive,
              promptTemplate: sections.length > 0 ? { sections, negativePrompt: formNegative.trim(), variables } : undefined,
              apiGraph,
              uiGraph,
              pngBase64: formPngB64 || undefined,
              notes: formNotes.trim(),
            }),
          },
        );
        onToast(`Published ${res.workflow.id} v${res.version.version}`);
        setModalMode('none');
        await loadWorkflows();
        onNavigateSub({ wf: res.workflow.id, wfv: res.version.version });
      }
    } catch (e) {
      onToast(`Save failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const uploadExamplePNG = async (file: File | null) => {
    if (!file || !wfDetail || !activeVersionObj) return;
    try {
      const buf = await file.arrayBuffer();
      await apiJson(`${apiBase(projectId)}/imggen/links`, {
        method: 'POST',
        body: JSON.stringify({
          workflowId: wfDetail.workflow.id,
          workflowVersion: activeVersionObj.version,
          filename: file.name,
          imageBase64: arrayBufferToBase64(buf),
          featured: false,
        }),
      });
      onToast(`Linked ${file.name} to ${wfDetail.workflow.id}@v${activeVersionObj.version}`);
      await loadWorkflows();
      await loadWorkflowDetail(wfDetail.workflow.id, activeVersionObj.version);
    } catch (e) {
      onToast(`Upload failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const linkCatalogAsset = async () => {
    if (!wfDetail || !activeVersionObj || !linkCatalogAssetId) return;
    const rec = records.find((r) => r.id === linkCatalogAssetId);
    try {
      await apiJson(`${apiBase(projectId)}/imggen/links`, {
        method: 'POST',
        body: JSON.stringify({
          workflowId: wfDetail.workflow.id,
          workflowVersion: activeVersionObj.version,
          targetKind: 'catalog_asset',
          targetRef: linkCatalogAssetId,
          filePath: rec?.primaryFile?.path ?? rec?.thumbnailFile?.path ?? '',
          sha256: rec?.primaryFile?.sha256 ?? '',
          seed: linkSeed.trim(),
          note: linkNote.trim(),
          featured: linkFeatured,
          matchSource: 'manual',
        }),
      });
      onToast(`Linked ${linkCatalogAssetId} -> ${wfDetail.workflow.id}@v${activeVersionObj.version}`);
      setModalMode('none');
      await loadWorkflows();
      await loadWorkflowDetail(wfDetail.workflow.id, activeVersionObj.version);
    } catch (e) {
      onToast(`Link failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const toggleFeaturedLink = async (link: ImageGenLink) => {
    try {
      await apiJson(`${apiBase(projectId)}/imggen/links/${encodeURIComponent(link.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ featured: !link.featured }),
      });
      if (wfDetail) await loadWorkflowDetail(wfDetail.workflow.id, wfDetail.selectedVersion);
      await loadWorkflows();
    } catch (e) {
      onToast(`Toggle featured failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const deleteLink = async (link: ImageGenLink) => {
    try {
      await apiJson(`${apiBase(projectId)}/imggen/links/${encodeURIComponent(link.id)}`, { method: 'DELETE' });
      onToast('Unlinked example');
      if (inspectedLink?.id === link.id) setInspectedLink(null);
      if (wfDetail) await loadWorkflowDetail(wfDetail.workflow.id, wfDetail.selectedVersion);
      await loadWorkflows();
    } catch (e) {
      onToast(`Unlink failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  // Training actions
  const validateSelectedDataset = async () => {
    if (!selectedDatasetDetail) return;
    setValidatingDataset(true);
    try {
      const res = await apiJson<ImageGenDatasetValidation>(
        `${apiBase(projectId)}/imggen/training/datasets/${encodeURIComponent(selectedDatasetDetail.dataset.id)}/validate?version=${selectedDatasetVersion}`,
      );
      setDatasetValidation(res);
      setDatasetBucketFilter('all');
    } catch (e) {
      onToast(`Validation failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setValidatingDataset(false);
    }
  };

  const submitTrainingModal = async () => {
    try {
      if (trModal === 'new-model') {
        const res = await apiJson<{ model: ImageGenTrainingModel }>(`${apiBase(projectId)}/imggen/training/models`, {
          method: 'POST',
          body: JSON.stringify({
            id: trId.trim() || undefined,
            name: trName.trim() || trId.trim(),
            family: trFamily.trim(),
            baseModel: trBaseModel.trim(),
            triggerToken: trTrigger.trim(),
          }),
        });
        onToast(`Created LoRA model ${res.model.id}`);
        setTrModal('none');
        await loadTrainingLists();
        setTrainingSection('models');
        onNavigateSub({ igTab: 'training', tr: res.model.id });
      } else if (trModal === 'new-dataset') {
        const res = await apiJson<{ dataset: ImageGenDataset }>(`${apiBase(projectId)}/imggen/training/datasets`, {
          method: 'POST',
          body: JSON.stringify({
            id: trId.trim() || undefined,
            name: trName.trim() || trId.trim(),
            triggerToken: trTrigger.trim(),
            captionInstruction: trCaptionInstr.trim(),
            bannedCaptionTerms: trBannedTerms.split(',').map((s) => s.trim()).filter(Boolean),
            storage: { localDir: trDir.trim() },
          }),
        });
        onToast(`Created dataset ${res.dataset.id} v1`);
        setTrModal('none');
        await loadTrainingLists();
        setTrainingSection('datasets');
        onNavigateSub({ igTab: 'training', tr: res.dataset.id });
      } else if (trModal === 'import-jsonl' && selectedModelDetail) {
        const res = await apiJson<{ run: ImageGenTrainingRun }>(
          `${apiBase(projectId)}/imggen/training/models/${encodeURIComponent(selectedModelDetail.model.id)}/runs`,
          {
            method: 'POST',
            body: JSON.stringify({
              jsonl: jsonlText,
              runId: jsonlRunId.trim() || undefined,
              datasetRef: jsonlDatasetRef.trim() || undefined,
            }),
          },
        );
        onToast(`Imported training run ${res.run.id} (${res.run.segments?.length ?? 0} segments)`);
        setTrModal('none');
        await loadModelDetail(selectedModelDetail.model.id);
      } else if (trModal === 'promote' && selectedModelDetail) {
        await apiJson(`${apiBase(projectId)}/imggen/training/models/${encodeURIComponent(selectedModelDetail.model.id)}/promote`, {
          method: 'POST',
          body: JSON.stringify({
            runId: promoRunId,
            checkpointStep: promoStep,
            publishedFilename: promoPubName.trim() || undefined,
            recommendedStrength: {
              min: Number(promoStrMin) || 0.5,
              max: Number(promoStrMax) || 0.7,
              default: Number(promoStrDef) || 0.6,
            },
            gotchas: promoGotchas.trim(),
            syncedHosts: promoHosts.split(',').map((s) => s.trim()).filter(Boolean),
          }),
        });
        onToast(`Promoted step ${promoStep} for ${selectedModelDetail.model.id}`);
        setTrModal('none');
        await loadModelDetail(selectedModelDetail.model.id);
        await loadTrainingLists();
      }
    } catch (e) {
      onToast(`Error: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  return (
    <section class="as-page as-ig-root">
      <div class="as-row-head">
        <div>
          <h2 style="margin:0">Image Gen &amp; Training Studio</h2>
          <div class="as-muted as-mono" style="font-size:11px">
            {dirLabel || 'source/imggen'} · Versioned ComfyUI workflows, style prompts, image provenance &amp; LoRA training
          </div>
        </div>
        <div class="as-tabs" role="tablist">
          <button
            type="button"
            class={`as-tab ${subTab === 'workflows' ? 'active' : ''}`}
            onClick={() => onNavigateSub({ igTab: 'workflows' })}
          >
            Workflows <span class="as-badge">{workflows.length}</span>
          </button>
          <button
            type="button"
            class={`as-tab ${subTab === 'runs' ? 'active' : ''}`}
            onClick={() => onNavigateSub({ igTab: 'runs' })}
          >
            Runs &amp; Activity{' '}
            <span class={`as-badge ${sseConnected ? 'as-badge-ok' : ''}`}>{sseConnected ? '● live' : runs.length}</span>
          </button>
          <button
            type="button"
            class={`as-tab ${subTab === 'training' ? 'active' : ''}`}
            onClick={() => onNavigateSub({ igTab: 'training' })}
          >
            Training <span class="as-badge">{models.length + datasets.length}</span>
          </button>
        </div>
      </div>

      {/* ========================= WORKFLOWS TAB ========================= */}
      {subTab === 'workflows' && (
        <div class="as-ig-split">
          <aside class="as-ig-rail">
            <div class="as-row-head" style="gap:6px">
              <input
                class="as-search"
                style="width:100%"
                type="search"
                placeholder="Filter workflows or tags…"
                value={wfQuery}
                onInput={(e) => setWfQuery((e.target as HTMLInputElement).value)}
              />
            </div>
            <div class="as-btn-row" style="margin-top:6px">
              <button type="button" class="as-btn as-btn-primary as-btn-sm" onClick={openCreateWorkflowModal}>
                + New Workflow
              </button>
              <button type="button" class="as-btn as-btn-sm" onClick={() => void handleScanProject()} title="Scan project PNGs for asset_studio tags & ComfyUI graph fingerprints">
                Scan PNGs
              </button>
            </div>

            <div class="as-ig-list">
              {loadingList && workflows.length === 0 && <div class="as-muted">Loading workflows…</div>}
              {!loadingList && filteredWorkflows.length === 0 && (
                <div class="as-muted" style="padding:12px 4px">
                  No workflows yet. Create one from a ComfyUI JSON or PNG, or via <code class="as-mono">studio imggen workflow create</code>.
                </div>
              )}
              {filteredWorkflows.map((wf) => {
                const thumb = wf.previewLinks?.[0]?.imageUrl;
                const active = wf.id === selectedWorkflowId;
                return (
                  <button
                    key={wf.id}
                    type="button"
                    class={`as-ig-wf-card ${active ? 'active' : ''}`}
                    onClick={() => onNavigateSub({ wf: wf.id, wfv: wf.activeVersion })}
                  >
                    <div class="as-ig-wf-thumb">
                      {thumb ? <img src={thumb} alt="" loading="lazy" /> : <span>{wf.engine === 'comfyui' ? '🪄' : '📝'}</span>}
                    </div>
                    <div style="min-width:0;flex:1;text-align:left">
                      <div class="as-ig-wf-title">{wf.name}</div>
                      <div class="as-mono as-muted" style="font-size:10.5px;display:flex;gap:6px;flex-wrap:wrap">
                        <span>v{wf.activeVersion}{wf.latestVersion > wf.activeVersion ? `/v${wf.latestVersion}` : ''}</span>
                        <span>· {wf.exampleCount} ex</span>
                        {wf.activeSummary?.stages && wf.activeSummary.stages.length > 0 && (
                          <span>· {wf.activeSummary.stages.length}st</span>
                        )}
                      </div>
                      {wf.activeSummary?.loras && wf.activeSummary.loras.length > 0 && (
                        <div class="as-muted" style="font-size:10px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">
                          LoRA: {wf.activeSummary.loras.map((l) => l.name.replace(/\.safetensors$/i, '')).join(', ')}
                        </div>
                      )}
                    </div>
                  </button>
                );
              })}

              {sharedWorkflows.length > 0 && (
                <>
                  <div class="as-nav-section" style="margin-top:14px">Shared Hub Library</div>
                  {sharedWorkflows.map((sw) => (
                    <div key={sw.id} class="as-list-row" style="padding:6px 8px">
                      <div style="min-width:0">
                        <div style="font-weight:600;font-size:12px">{sw.name}</div>
                        <div class="as-muted as-mono" style="font-size:10px">{sw.id} · v{sw.activeVersion}</div>
                      </div>
                      <button type="button" class="as-btn as-btn-sm" onClick={() => void handleForkShared(sw.id)}>
                        Fork
                      </button>
                    </div>
                  ))}
                </>
              )}
            </div>
          </aside>

          <div class="as-ig-main">
            {!wfDetail || !activeVersionObj ? (
              <div class="as-panel" style="padding:28px;text-align:center">
                <div style="font-size:28px;margin-bottom:8px">🪄</div>
                <strong>Select or create an Image Gen Workflow</strong>
                <div class="as-muted" style="margin-top:6px;max-width:480px;margin-inline:auto">
                  Store named ComfyUI node graphs, LoRA stacks, and reusable generic style prompts. Every update creates a clean immutable version (v1 → v2 → v3) under the same entry and tracks every example image it produced.
                </div>
              </div>
            ) : (
              <>
                {/* Workflow Header */}
                <div class="as-panel">
                  <div class="as-row-head">
                    <div>
                      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                        <h3 style="margin:0;font-size:16px">{wfDetail.workflow.name}</h3>
                        <span class="as-pill as-pill-muted as-mono">{wfDetail.workflow.id}</span>
                        <span class="as-pill as-pill-gold">{wfDetail.workflow.engine}</span>
                        {wfDetail.workflow.category && <span class="as-pill as-pill-muted">{wfDetail.workflow.category}</span>}
                        {wfDetail.workflow.forkedFrom && (
                          <span class="as-muted as-mono" style="font-size:11px">forked from {wfDetail.workflow.forkedFrom}</span>
                        )}
                      </div>
                      {wfDetail.workflow.description && <div class="as-muted" style="margin-top:4px">{wfDetail.workflow.description}</div>}
                    </div>
                    <div class="as-btn-row">
                      <button type="button" class="as-btn as-btn-primary as-btn-sm" onClick={openNewVersionModal}>
                        + New Version (v{wfDetail.workflow.latestVersion + 1})
                      </button>
                      <button
                        type="button"
                        class="as-btn as-btn-sm"
                        onClick={() => {
                          const cmd = buildCliRunSnippet(wfDetail.workflow.id, activeVersionObj, previewConcept || undefined);
                          void navigator.clipboard?.writeText(cmd);
                          onToast('Copied CLI run command');
                        }}
                      >
                        Copy CLI Run
                      </button>
                      {wfDetail.apiGraph && (
                        <button
                          type="button"
                          class="as-btn as-btn-sm"
                          onClick={() => downloadJson(`${wfDetail.workflow.id}-v${activeVersionObj.version}.api.json`, wfDetail.apiGraph)}
                        >
                          ↓ API JSON
                        </button>
                      )}
                      {wfDetail.uiGraph && (
                        <button
                          type="button"
                          class="as-btn as-btn-sm"
                          onClick={() => downloadJson(`${wfDetail.workflow.id}-v${activeVersionObj.version}.ui.json`, wfDetail.uiGraph)}
                        >
                          ↓ UI JSON
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Version Timeline Strip */}
                  <div class="as-ig-ver-strip">
                    {wfDetail.versions.map((v) => {
                      const isSelected = v.version === activeVersionObj.version;
                      const isActive = v.version === wfDetail.workflow.activeVersion;
                      return (
                        <button
                          key={v.version}
                          type="button"
                          class={`as-ig-ver-pill ${isSelected ? 'selected' : ''} ${isActive ? 'current' : ''}`}
                          onClick={() => onNavigateSub({ wf: wfDetail.workflow.id, wfv: v.version })}
                        >
                          <strong>v{v.version}</strong>
                          {v.label && <span>· {v.label}</span>}
                          {isActive && <span class="as-pill as-pill-ok" style="padding:0 5px;font-size:10px">active</span>}
                        </button>
                      );
                    })}
                    {activeVersionObj.version !== wfDetail.workflow.activeVersion && (
                      <button
                        type="button"
                        class="as-btn as-btn-sm"
                        onClick={() => void setActiveVersion(activeVersionObj.version)}
                      >
                        Promote v{activeVersionObj.version} to Active
                      </button>
                    )}
                  </div>

                  {activeVersionObj.changelog && (
                    <div class="as-muted" style="font-size:12px;margin-top:6px">
                      <strong>v{activeVersionObj.version} Changelog:</strong> {activeVersionObj.changelog}{' '}
                      <span class="as-mono" style="font-size:10.5px">({activeVersionObj.contentHash})</span>
                    </div>
                  )}
                </div>

                {/* Detail Sub-tabs */}
                <div class="as-row-head">
                  <div class="as-tabs">
                    <button
                      type="button"
                      class={`as-tab ${detailPane === 'overview' ? 'active' : ''}`}
                      onClick={() => setDetailPane('overview')}
                    >
                      Overview &amp; Style Prompt
                    </button>
                    <button
                      type="button"
                      class={`as-tab ${detailPane === 'examples' ? 'active' : ''}`}
                      onClick={() => setDetailPane('examples')}
                    >
                      Examples <span class="as-badge">{wfDetail.examples.length}</span>
                    </button>
                    <button
                      type="button"
                      class={`as-tab ${detailPane === 'graph' ? 'active' : ''}`}
                      onClick={() => {
                        setDetailPane('graph');
                        if (wfDetail.versions.length >= 2 && !versionDiff) {
                          void runVersionDiff(wfDetail.versions[1].version, wfDetail.versions[0].version);
                        }
                      }}
                    >
                      Graph &amp; Diff
                    </button>
                  </div>
                  <div class="as-btn-row">
                    <button
                      type="button"
                      class="as-btn as-btn-sm"
                      onClick={() => {
                        setLinkCatalogAssetId(imageCatalogRecords[0]?.id ?? '');
                        setLinkSeed('');
                        setLinkNote('');
                        setLinkFeatured(false);
                        setModalMode('link-asset');
                      }}
                    >
                      + Link Catalog Image
                    </button>
                    <label class="as-btn as-btn-sm" style="cursor:pointer">
                      + Upload Example PNG
                      <input
                        type="file"
                        accept="image/png,image/webp,image/jpeg"
                        style="display:none"
                        onChange={(e) => void uploadExamplePNG((e.target as HTMLInputElement).files?.[0] ?? null)}
                      />
                    </label>
                  </div>
                </div>

                {/* --- Overview & Style Prompt --- */}
                {detailPane === 'overview' && (
                  <div class="as-ig-grid">
                    <div class="as-panel">
                      <div class="as-row-head">
                        <h4 style="margin:0">Prompt Template (Generic Style vs. Per-Image Slots)</h4>
                        <span class="as-muted as-mono" style="font-size:11px">
                          {(activeVersionObj.promptTemplate.variables ?? []).length} variable(s)
                        </span>
                      </div>
                      <div class="as-ig-sections">
                        {(activeVersionObj.promptTemplate.sections ?? []).length === 0 ? (
                          <div class="as-muted">No prompt sections defined on this version.</div>
                        ) : (
                          (activeVersionObj.promptTemplate.sections ?? []).map((sec) => (
                            <div key={sec.id} class={`as-ig-section role-${sec.role}`}>
                              <div class="as-ig-section-head">
                                <strong>{sec.label || sec.id}</strong>
                                <span class={`as-pill ${sec.role === 'variable' ? 'as-pill-gold' : 'as-pill-muted'}`}>
                                  {sec.role === 'variable' ? 'per-image slot' : 'generic style'}
                                </span>
                              </div>
                              <pre class="as-ig-pre">{sec.text}</pre>
                            </div>
                          ))
                        )}
                      </div>
                      {activeVersionObj.promptTemplate.negativePrompt && (
                        <div style="margin-top:8px">
                          <div class="as-muted" style="font-size:11px;font-weight:600">Negative Prompt</div>
                          <pre class="as-ig-pre">{activeVersionObj.promptTemplate.negativePrompt}</pre>
                        </div>
                      )}

                      {/* Live Dry-Run Prompt Previewer (Variables + Wiki Concepts) */}
                      {((activeVersionObj.promptTemplate.variables?.length ?? 0) > 0 ||
                        wikiConcepts.length > 0 ||
                        (activeVersionObj.promptTemplate.sections ?? []).some((s) => s.text.includes('{{concept.'))) && (
                        <div class="as-ig-previewer">
                          <div class="as-row-head">
                            <strong style="font-size:12px">Dry-Run Prompt Previewer</strong>
                            <button type="button" class="as-btn as-btn-primary as-btn-sm" onClick={() => void runPreviewRender()}>
                              Render Preview
                            </button>
                          </div>
                          <div style="display:grid;gap:6px;margin-top:6px">
                            {wikiConcepts.length > 0 && (
                              <label style="display:grid;gap:3px;font-size:11.5px">
                                <span class="as-mono">
                                  Bind Wiki Concept (<code>{'{{concept.title}}'}</code>, <code>{'{{concept.summary}}'}</code>, <code>{'{{concept.section.*}}'}</code>)
                                </span>
                                <select
                                  class="as-select"
                                  value={previewConcept}
                                  onChange={(e) => setPreviewConcept((e.target as HTMLSelectElement).value)}
                                >
                                  <option value="">(none — use explicit {'{{concept.<id>.*}}'} if any)</option>
                                  {wikiConcepts.map((c) => (
                                    <option key={c.path} value={c.id || c.path}>
                                      [{c.type}] {c.title} ({c.id || c.path})
                                    </option>
                                  ))}
                                </select>
                              </label>
                            )}
                            {(activeVersionObj.promptTemplate.variables ?? []).map((v) => (
                              <label key={v.name} style="display:grid;gap:3px;font-size:11.5px">
                                <span class="as-mono">
                                  {`{{${v.name}}}`} {v.required ? '*' : ''}
                                </span>
                                <input
                                  class="as-select"
                                  value={previewVars[v.name] ?? ''}
                                  placeholder={v.example || v.description || v.name}
                                  onInput={(e) =>
                                    setPreviewVars((prev) => ({ ...prev, [v.name]: (e.target as HTMLInputElement).value }))
                                  }
                                />
                              </label>
                            ))}
                          </div>
                          {previewResult && (
                            <div style="margin-top:8px">
                              {(previewResult.conceptRefs?.length ?? 0) > 0 && (
                                <div style="display:flex;flex-wrap:wrap;gap:5px;margin-bottom:6px;align-items:center">
                                  <span class="as-muted" style="font-size:11px">Canon refs:</span>
                                  {previewResult.conceptRefs!.map((cr) => (
                                    <button
                                      key={cr.path}
                                      type="button"
                                      class="as-md-ref-pill as-md-ref-doc"
                                      title={`${cr.path} (sha ${cr.sha256.slice(0, 10)})`}
                                      onClick={() => onOpenDoc?.(cr.path)}
                                    >
                                      concept:{cr.id || cr.title} · {cr.sha256.slice(0, 7)}
                                    </button>
                                  ))}
                                </div>
                              )}
                              {(previewResult.unresolvedConcepts?.length ?? 0) > 0 && (
                                <div class="as-pill as-pill-warn" style="margin-bottom:6px">
                                  ⚠ Unresolved concepts: {previewResult.unresolvedConcepts!.join(', ')}
                                </div>
                              )}
                              <div class="as-muted" style="font-size:11px">Assembled Prompt:</div>
                              <pre class="as-ig-pre">{previewResult.renderedPrompt}</pre>
                            </div>
                          )}
                        </div>
                      )}
                    </div>

                    <div style="display:flex;flex-direction:column;gap:12px">
                      <div class="as-panel">
                        <h4 style="margin:0 0 8px">Pipeline &amp; LoRA Stack</h4>
                        {activeVersionObj.summary.resolution && (
                          <div class="as-btn-row" style="margin-bottom:8px">
                            <span class="as-pill as-pill-muted as-mono">
                              {activeVersionObj.summary.resolution.width}×{activeVersionObj.summary.resolution.height}
                            </span>
                            {activeVersionObj.summary.nodeCount ? (
                              <span class="as-pill as-pill-muted">{activeVersionObj.summary.nodeCount} nodes</span>
                            ) : null}
                            {activeVersionObj.structureHash && (
                              <span class="as-pill as-pill-muted as-mono" title="Structural fingerprint for auto-matching PNGs">
                                fp:{activeVersionObj.structureHash.replace('sha256:', '').slice(0, 8)}
                              </span>
                            )}
                          </div>
                        )}

                        {(activeVersionObj.summary.stages ?? []).map((st, idx) => (
                          <div key={idx} class="as-ig-stage-card">
                            <div style="font-weight:600;font-size:12px">{st.name}</div>
                            {st.unet && <div class="as-mono" style="font-size:11px;color:var(--gold)">{st.unet}</div>}
                            <div class="as-muted as-mono" style="font-size:11px">
                              steps={st.steps ?? '—'} · cfg={st.cfg ?? '—'} · denoise={st.denoise ?? '—'} · {st.sampler || '—'}/{st.scheduler || '—'}
                            </div>
                          </div>
                        ))}

                        {(activeVersionObj.summary.loras ?? []).length > 0 && (
                          <div style="margin-top:10px">
                            <div class="as-muted" style="font-size:11px;font-weight:600;margin-bottom:4px">LoRAs</div>
                            {(activeVersionObj.summary.loras ?? []).map((l, idx) => {
                              const matchedModel = models.find(
                                (m) =>
                                  m.id === l.trainingModelId ||
                                  m.promoted?.publishedFilename === l.name ||
                                  m.promoted?.sourceFilename === l.name,
                              );
                              return (
                                <div key={idx} class="as-list-row" style="padding:5px 8px">
                                  <span class="as-mono" style="font-size:11.5px">{l.name}</span>
                                  <div style="display:flex;align-items:center;gap:6px">
                                    <span class="as-pill as-pill-gold as-mono">@ {l.strengthModel}</span>
                                    {matchedModel && (
                                      <button
                                        type="button"
                                        class="as-btn as-btn-sm"
                                        onClick={() => {
                                          setTrainingSection('models');
                                          onNavigateSub({ igTab: 'training', tr: matchedModel.id });
                                        }}
                                      >
                                        Training ↗
                                      </button>
                                    )}
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        )}

                        {(activeVersionObj.summary.controlnets ?? []).length > 0 && (
                          <div style="margin-top:8px">
                            <div class="as-muted" style="font-size:11px;font-weight:600">ControlNets / Patches</div>
                            <div class="as-mono" style="font-size:11px">
                              {activeVersionObj.summary.controlnets?.join(', ')}
                            </div>
                          </div>
                        )}

                        {(activeVersionObj.summary.customNodes ?? []).length > 0 && (
                          <div style="margin-top:8px">
                            <div class="as-muted" style="font-size:11px;font-weight:600">Custom Nodes Required</div>
                            <div style="display:flex;flex-wrap:wrap;gap:4px;margin-top:4px">
                              {activeVersionObj.summary.customNodes?.map((cn) => (
                                <span key={cn} class="as-pill as-pill-muted as-mono" style="font-size:10.5px">{cn}</span>
                              ))}
                            </div>
                          </div>
                        )}

                        {activeVersionObj.notes && (
                          <div class="as-stale-banner" style="margin-top:10px">
                            <strong>Notes / Gotchas:</strong> {activeVersionObj.notes}
                          </div>
                        )}
                      </div>

                      <div class="as-panel">
                        <div class="as-row-head">
                          <h4 style="margin:0">Recent Examples ({wfDetail.examples.length})</h4>
                          <button type="button" class="as-btn as-btn-sm" onClick={() => setDetailPane('examples')}>
                            View All →
                          </button>
                        </div>
                        {wfDetail.examples.length === 0 ? (
                          <div class="as-muted" style="margin-top:6px">
                            No examples linked yet. Run <code class="as-mono">studio imggen run --link</code>, click <strong>Scan PNGs</strong>, or upload/link an image above.
                          </div>
                        ) : (
                          <div class="as-ig-thumb-strip">
                            {wfDetail.examples.slice(0, 6).map((ex) => (
                              <button
                                key={ex.id}
                                type="button"
                                class="as-ig-mini-thumb"
                                title={`Click to view full screen — ${ex.targetRef}`}
                                onClick={() => openExampleLightbox(ex, wfDetail.examples)}
                              >
                                {ex.imageUrl ? <img src={ex.imageUrl} alt="" loading="lazy" /> : <span>🖼</span>}
                                <span class="as-ig-mini-tag">v{ex.workflowVersion}{ex.featured ? ' ★' : ''}</span>
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
                )}

                {/* --- Examples Gallery & Version Compare --- */}
                {detailPane === 'examples' && (
                  <div class="as-panel">
                    <div class="as-row-head" style="margin-bottom:10px">
                      <div class="as-btn-row">
                        <select
                          class="as-select"
                          value={String(exampleVersionFilter)}
                          onChange={(e) => setExampleVersionFilter(Number((e.target as HTMLSelectElement).value))}
                        >
                          <option value="0">All Versions ({wfDetail.examples.length})</option>
                          {wfDetail.versions.map((v) => (
                            <option key={v.version} value={String(v.version)}>
                              v{v.version} {v.label ? `— ${v.label}` : ''}
                            </option>
                          ))}
                        </select>
                        <label style="display:inline-flex;align-items:center;gap:5px;font-size:12px">
                          <input
                            type="checkbox"
                            checked={exampleFeaturedOnly}
                            onChange={(e) => setExampleFeaturedOnly((e.target as HTMLInputElement).checked)}
                          />
                          Featured only
                        </label>
                        {wfDetail.versions.length >= 2 && (
                          <button
                            type="button"
                            class={`as-btn as-btn-sm ${compareMode ? 'as-btn-primary' : ''}`}
                            onClick={() => setCompareMode((m) => !m)}
                          >
                            {compareMode ? 'Exit Compare' : 'Compare Versions'}
                          </button>
                        )}
                      </div>
                    </div>

                    {compareMode ? (
                      <div class="as-ig-compare">
                        {[
                          { label: 'Left Version', val: compareV1, set: setCompareV1 },
                          { label: 'Right Version', val: compareV2, set: setCompareV2 },
                        ].map((side, idx) => {
                          const list = wfDetail.examples.filter((ex) => ex.workflowVersion === side.val);
                          return (
                            <div key={idx} class="as-ig-compare-col">
                              <div class="as-row-head" style="margin-bottom:8px">
                                <strong>{side.label}</strong>
                                <select
                                  class="as-select"
                                  value={String(side.val)}
                                  onChange={(e) => side.set(Number((e.target as HTMLSelectElement).value))}
                                >
                                  {wfDetail.versions.map((v) => (
                                    <option key={v.version} value={String(v.version)}>v{v.version} {v.label ? `— ${v.label}` : ''}</option>
                                  ))}
                                </select>
                              </div>
                              <div class="as-gallery compact">
                                {list.length === 0 ? (
                                  <div class="as-muted">No linked images for v{side.val}.</div>
                                ) : (
                                  list.map((ex) => (
                                    <div key={ex.id} class="as-asset-card" onClick={() => openExampleLightbox(ex, list)}>
                                      <div class="as-card-stage">
                                        {ex.imageUrl ? <img src={ex.imageUrl} alt="" loading="lazy" /> : <span>🖼</span>}
                                      </div>
                                      <div class="as-card-body">
                                        <div class="as-card-title">{ex.targetRef}</div>
                                        <div class="as-card-meta">seed {ex.seed || '—'}</div>
                                      </div>
                                    </div>
                                  ))
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    ) : (
                      <div class="as-gallery compact">
                        {filteredExamples.length === 0 ? (
                          <div class="as-muted">No examples match the current filter.</div>
                        ) : (
                          filteredExamples.map((ex) => (
                            <div
                              key={ex.id}
                              class={`as-asset-card ${ex.featured ? 'pin-marked' : ''}`}
                              onClick={() => openExampleLightbox(ex, filteredExamples)}
                            >
                              <div class="as-card-stage">
                                <div class="as-stage-badges">
                                  <span class="as-chip">v{ex.workflowVersion}</span>
                                  <span class="as-chip">{ex.matchSource}</span>
                                  {ex.conceptStale && (
                                    <span class="as-chip" style="background:rgba(240,173,78,0.25);color:#f0ad4e">
                                      ⚠ stale canon
                                    </span>
                                  )}
                                </div>
                                {ex.imageUrl ? (
                                  <img src={ex.imageUrl} alt={ex.targetRef} loading="lazy" />
                                ) : (
                                  <div class="as-stage-glyph">🖼</div>
                                )}
                              </div>
                              <div class="as-card-body">
                                <div class="as-card-title" title={ex.targetRef}>{ex.targetRef}</div>
                                <div class="as-card-meta">
                                  seed: {ex.seed || '—'} · {ex.targetKind}
                                </div>
                              </div>
                              <div class="as-card-foot" onClick={(e) => e.stopPropagation()}>
                                <button
                                  type="button"
                                  class={`as-qpin ${ex.featured ? 'on-mark' : ''}`}
                                  title="Toggle Featured"
                                  onClick={() => void toggleFeaturedLink(ex)}
                                >
                                  ★
                                </button>
                                <div class="as-btn-row">
                                  {ex.targetKind === 'catalog_asset' && (
                                    <button type="button" class="as-btn as-btn-sm" onClick={() => onOpenAsset(ex.targetRef)}>
                                      Open
                                    </button>
                                  )}
                                  <button type="button" class="as-btn as-btn-sm" onClick={() => void deleteLink(ex)}>
                                    ✕
                                  </button>
                                </div>
                              </div>
                            </div>
                          ))
                        )}
                      </div>
                    )}

                    {inspectedLink && (
                      <div class="as-ig-drawer">
                        <div class="as-row-head">
                          <strong>
                            Provenance: {inspectedLink.targetRef} (v{inspectedLink.workflowVersion})
                          </strong>
                          <div class="as-btn-row">
                            {inspectedLink.imageUrl && (
                              <button
                                type="button"
                                class="as-btn as-btn-sm"
                                onClick={() => openExampleLightbox(inspectedLink, filteredExamples)}
                              >
                                ⛶ Full Screen
                              </button>
                            )}
                            <button type="button" class="as-btn as-btn-sm" onClick={() => setInspectedLink(null)}>
                              Close
                            </button>
                          </div>
                        </div>
                        <div class="as-muted as-mono" style="font-size:11px;margin:4px 0">
                          seed={inspectedLink.seed || '—'} · source={inspectedLink.matchSource} · sha={inspectedLink.sha256?.slice(0, 12) || '—'}
                          {inspectedLink.runId ? ` · run=${inspectedLink.runId}` : ''}
                        </div>
                        {(inspectedLink.conceptRefs?.length ?? 0) > 0 && (
                          <div style="display:flex;flex-wrap:wrap;gap:5px;margin:6px 0;align-items:center">
                            <span class="as-muted" style="font-size:11px">Wiki concepts:</span>
                            {inspectedLink.conceptRefs!.map((cr) => {
                              const isStale = (inspectedLink.staleConcepts ?? []).some(
                                (sc) => sc.path === cr.path || (sc.id && sc.id === cr.id),
                              );
                              return (
                                <button
                                  key={cr.path}
                                  type="button"
                                  class={`as-md-ref-pill ${isStale ? 'as-md-ref-broken' : 'as-md-ref-doc'}`}
                                  title={
                                    isStale
                                      ? `Stale: ${cr.path} changed since this image was generated (recorded sha ${cr.sha256.slice(0, 10)})`
                                      : `${cr.path} (sha ${cr.sha256.slice(0, 10)})`
                                  }
                                  onClick={() => onOpenDoc?.(cr.path)}
                                >
                                  {isStale ? '⚠ ' : ''}concept:{cr.id || cr.title}
                                </button>
                              );
                            })}
                          </div>
                        )}
                        {inspectedLink.vars && Object.keys(inspectedLink.vars).length > 0 && (
                          <pre class="as-ig-pre">{JSON.stringify(inspectedLink.vars, null, 2)}</pre>
                        )}
                        {inspectedLink.renderedPrompt && <pre class="as-ig-pre">{inspectedLink.renderedPrompt}</pre>}
                      </div>
                    )}
                  </div>
                )}

                {/* --- Graph & Semantic Diff --- */}
                {detailPane === 'graph' && (
                  <div style="display:flex;flex-direction:column;gap:12px">
                    {wfDetail.versions.length >= 2 && (
                      <div class="as-panel">
                        <div class="as-row-head">
                          <h4 style="margin:0">Semantic Version Diff</h4>
                          <div class="as-btn-row">
                            <select
                              class="as-select"
                              value={String(diffFrom)}
                              onChange={(e) => {
                                const v = Number((e.target as HTMLSelectElement).value);
                                setDiffFrom(v);
                                void runVersionDiff(v, diffTo);
                              }}
                            >
                              {wfDetail.versions.map((v) => (
                                <option key={v.version} value={String(v.version)}>From v{v.version}</option>
                              ))}
                            </select>
                            <span>→</span>
                            <select
                              class="as-select"
                              value={String(diffTo)}
                              onChange={(e) => {
                                const v = Number((e.target as HTMLSelectElement).value);
                                setDiffTo(v);
                                void runVersionDiff(diffFrom, v);
                              }}
                            >
                              {wfDetail.versions.map((v) => (
                                <option key={v.version} value={String(v.version)}>To v{v.version}</option>
                              ))}
                            </select>
                            <button type="button" class="as-btn as-btn-primary as-btn-sm" onClick={() => void runVersionDiff()}>
                              Compare
                            </button>
                          </div>
                        </div>

                        {versionDiff && (
                          <div style="margin-top:10px;display:grid;gap:8px">
                            <div class="as-btn-row">
                              <span class={`as-pill ${versionDiff.structureChanged ? 'as-pill-warn' : 'as-pill-ok'}`}>
                                {versionDiff.structureChanged ? 'Graph structure changed' : 'Same graph structure'}
                              </span>
                            </div>
                            {(versionDiff.loras ?? []).map((ld) => (
                              <div key={ld.name} class="as-list-row" style="padding:5px 8px">
                                <span class="as-mono">
                                  <strong>LoRA {ld.change}:</strong> {ld.name}
                                </span>
                                <span class="as-mono as-muted">
                                  {ld.fromStrengthModel ?? '—'} → {ld.toStrengthModel ?? '—'}
                                </span>
                              </div>
                            ))}
                            {(versionDiff.scalarChanges ?? []).map((sc) => (
                              <div key={sc.field} class="as-list-row" style="padding:5px 8px">
                                <span class="as-mono">{sc.field}</span>
                                <span class="as-mono">{String(sc.from ?? '—')} → {String(sc.to ?? '—')}</span>
                              </div>
                            ))}
                            {(versionDiff.promptSections ?? []).map((ps) => (
                              <div key={ps.id} class="as-ig-section">
                                <div class="as-ig-section-head">
                                  <strong>Prompt section “{ps.id}” ({ps.change})</strong>
                                </div>
                                {ps.fromText && <pre class="as-ig-pre as-ig-diff-del">- {ps.fromText}</pre>}
                                {ps.toText && <pre class="as-ig-pre as-ig-diff-add">+ {ps.toText}</pre>}
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )}

                    <div class="as-panel">
                      <h4 style="margin:0 0 8px">ComfyUI API Graph (v{activeVersionObj.version})</h4>
                      {wfDetail.apiGraph ? (
                        <pre class="as-ig-pre" style="max-height:420px;overflow:auto">
                          {JSON.stringify(wfDetail.apiGraph, null, 2)}
                        </pre>
                      ) : (
                        <div class="as-muted">No ComfyUI API graph attached to this version (external engine).</div>
                      )}
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      )}

      {/* ========================= RUNS & ACTIVITY TAB ========================= */}
      {subTab === 'runs' && (
        <div style="display:flex;flex-direction:column;gap:12px">
          <div class="as-panel">
            <div class="as-row-head">
              <div>
                <h3 style="margin:0">ComfyUI Host Watch (Read-Only Telemetry)</h3>
                <div class="as-muted" style="font-size:11.5px">
                  Observe live GPU availability and queue depth on configured hosts — execution happens via CLI or ComfyUI UI.
                </div>
              </div>
              <button type="button" class="as-btn as-btn-sm" disabled={loadingHosts} onClick={() => void loadHosts()}>
                {loadingHosts ? 'Polling…' : '↻ Poll Hosts'}
              </button>
            </div>
            <div class="as-ig-hosts-grid">
              {hosts.length === 0 ? (
                <div class="as-muted">
                  No ComfyUI hosts configured in <code class="as-mono">asset-studio.json</code> (<code class="as-mono">imggen.hosts</code> or <code class="as-mono">pipelines.comfyUrl</code>).
                </div>
              ) : (
                hosts.map((h) => (
                  <div key={h.id} class={`as-ig-host-card ${h.reachable ? 'online' : 'offline'}`}>
                    <div class="as-row-head">
                      <strong>{h.label}</strong>
                      <span class={`as-pill ${h.reachable ? 'as-pill-ok' : 'as-pill-err'}`}>
                        {h.reachable ? 'Online' : 'Offline'}
                      </span>
                    </div>
                    <div class="as-mono as-muted" style="font-size:11px">{h.url}</div>
                    {h.reachable ? (
                      <div class="as-mono" style="font-size:11.5px;margin-top:6px">
                        Queue: {h.runningCount} running / {h.pendingCount} pending · {h.loraCount ?? 0} LoRAs
                        {h.gpuName && <div class="as-muted">{h.gpuName} ({h.vramFreeMb ?? 0} / {h.vramTotalMb ?? 0} MB free)</div>}
                      </div>
                    ) : (
                      <div class="as-muted" style="font-size:11px;margin-top:4px">{h.error}</div>
                    )}
                  </div>
                ))
              )}
            </div>
          </div>

          <div class="as-panel">
            <div class="as-row-head" style="margin-bottom:8px">
              <h3 style="margin:0">Generation Run Ledger ({runs.length})</h3>
              <button type="button" class="as-btn as-btn-sm" onClick={() => void loadRuns()}>
                ↻ Refresh
              </button>
            </div>
            {runs.length === 0 ? (
              <div class="as-muted">
                No generation runs recorded yet. Execute via <code class="as-mono">studio imggen run &lt;workflow&gt;</code> or record external runs with <code class="as-mono">studio imggen runs record</code>.
              </div>
            ) : (
              <div class="as-list">
                {runs.map((r) => {
                  const expanded = expandedRunId === r.id;
                  return (
                    <div key={r.id} class="as-ig-run-row">
                      <div class="as-row-head" style="cursor:pointer" onClick={() => setExpandedRunId(expanded ? '' : r.id)}>
                        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                          <span
                            class={`as-pill ${
                              r.status === 'completed' || r.status === 'recorded'
                                ? 'as-pill-ok'
                                : r.status === 'failed'
                                  ? 'as-pill-err'
                                  : 'as-pill-gold'
                            }`}
                          >
                            {r.status}
                          </span>
                          <button
                            type="button"
                            class="as-crumb-btn as-mono"
                            onClick={(e) => {
                              e.stopPropagation();
                              onNavigateSub({ igTab: 'workflows', wf: r.workflowId, wfv: r.workflowVersion });
                            }}
                          >
                            {r.workflowId}@v{r.workflowVersion}
                          </button>
                          <span class="as-muted as-mono" style="font-size:11px">
                            {r.hostId || r.hostUrl || 'local'} · {r.outputs?.length ?? 0} outputs · {r.durationMs ? `${(r.durationMs / 1000).toFixed(1)}s` : '—'}
                          </span>
                        </div>
                        <span class="as-muted as-mono" style="font-size:11px">{r.startedAt}</span>
                      </div>
                      {expanded && (
                        <div style="margin-top:8px;display:grid;gap:6px">
                          {r.comfyPromptId && <div class="as-mono as-muted" style="font-size:11px">ComfyUI prompt_id: {r.comfyPromptId}</div>}
                          {r.renderedPrompt && <pre class="as-ig-pre">{r.renderedPrompt}</pre>}
                          {r.error && <div class="as-error">{r.error}</div>}
                          {(r.outputs ?? []).length > 0 && (
                            <div class="as-mono" style="font-size:11px">
                              Outputs: {r.outputs?.map((o) => `${o.path} (seed ${o.seed || '—'})`).join(', ')}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {/* ========================= TRAINING TAB ========================= */}
      {subTab === 'training' && (
        <div class="as-ig-split">
          <aside class="as-ig-rail">
            <div class="as-tabs" style="margin-bottom:8px">
              <button
                type="button"
                class={`as-tab ${trainingSection === 'models' ? 'active' : ''}`}
                style="flex:1"
                onClick={() => setTrainingSection('models')}
              >
                LoRAs ({models.length})
              </button>
              <button
                type="button"
                class={`as-tab ${trainingSection === 'datasets' ? 'active' : ''}`}
                style="flex:1"
                onClick={() => setTrainingSection('datasets')}
              >
                Datasets ({datasets.length})
              </button>
            </div>

            {trainingSection === 'models' ? (
              <>
                <button
                  type="button"
                  class="as-btn as-btn-primary as-btn-sm"
                  style="width:100%;margin-bottom:8px"
                  onClick={() => {
                    setTrId('');
                    setTrName('');
                    setTrFamily('');
                    setTrBaseModel('krea2-raw');
                    setTrTrigger('');
                    setTrModal('new-model');
                  }}
                >
                  + New LoRA Model
                </button>
                <div class="as-ig-list">
                  {models.length === 0 && <div class="as-muted">No trained LoRA models registered yet.</div>}
                  {models.map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      class={`as-ig-wf-card ${selectedModelDetail?.model.id === m.id ? 'active' : ''}`}
                      onClick={() => {
                        onNavigateSub({ igTab: 'training', tr: m.id });
                        void loadModelDetail(m.id);
                      }}
                    >
                      <div class="as-ig-wf-thumb">🧬</div>
                      <div style="min-width:0;flex:1;text-align:left">
                        <div class="as-ig-wf-title">{m.name}</div>
                        <div class="as-mono as-muted" style="font-size:10.5px">
                          {m.baseModel} {m.triggerToken ? `· ${m.triggerToken}` : ''}
                        </div>
                        {m.promoted && (
                          <div style="font-size:10px;color:var(--teal)">
                            ✓ step {m.promoted.checkpointStep} promoted
                          </div>
                        )}
                      </div>
                    </button>
                  ))}
                </div>
              </>
            ) : (
              <>
                <button
                  type="button"
                  class="as-btn as-btn-primary as-btn-sm"
                  style="width:100%;margin-bottom:8px"
                  onClick={() => {
                    setTrId('');
                    setTrName('');
                    setTrTrigger('');
                    setTrDir('');
                    setTrCaptionInstr('');
                    setTrBannedTerms('');
                    setTrModal('new-dataset');
                  }}
                >
                  + New Dataset
                </button>
                <div class="as-ig-list">
                  {datasets.length === 0 && <div class="as-muted">No training datasets registered yet.</div>}
                  {datasets.map((ds) => (
                    <button
                      key={ds.id}
                      type="button"
                      class={`as-ig-wf-card ${selectedDatasetDetail?.dataset.id === ds.id ? 'active' : ''}`}
                      onClick={() => {
                        onNavigateSub({ igTab: 'training', tr: ds.id });
                        void loadDatasetDetail(ds.id);
                      }}
                    >
                      <div class="as-ig-wf-thumb">📚</div>
                      <div style="min-width:0;flex:1;text-align:left">
                        <div class="as-ig-wf-title">{ds.name}</div>
                        <div class="as-mono as-muted" style="font-size:10.5px">
                          v{ds.activeVersion} {ds.triggerToken ? `· ${ds.triggerToken}` : ''}
                        </div>
                      </div>
                    </button>
                  ))}
                </div>
              </>
            )}
          </aside>

          <div class="as-ig-main">
            {trainingSection === 'models' ? (
              !selectedModelDetail ? (
                <div class="as-panel" style="padding:24px;text-align:center">
                  <strong>Select or create a LoRA Model</strong>
                  <div class="as-muted" style="margin-top:6px">
                    Track training runs, import <code class="as-mono">train.py --record *.jsonl</code> checkpoint chains, attach Review Batch evaluations, and promote winning checkpoints into workflows.
                  </div>
                </div>
              ) : (
                <div style="display:flex;flex-direction:column;gap:12px">
                  <div class="as-panel">
                    <div class="as-row-head">
                      <div>
                        <h3 style="margin:0">{selectedModelDetail.model.name}</h3>
                        <div class="as-muted as-mono" style="font-size:11.5px">
                          {selectedModelDetail.model.id} · base: {selectedModelDetail.model.baseModel}
                          {selectedModelDetail.model.triggerToken ? ` · trigger: ${selectedModelDetail.model.triggerToken}` : ''}
                        </div>
                      </div>
                      <button
                        type="button"
                        class="as-btn as-btn-primary as-btn-sm"
                        onClick={() => {
                          setJsonlText('');
                          setJsonlRunId('');
                          setJsonlDatasetRef('');
                          setTrModal('import-jsonl');
                        }}
                      >
                        + Import train.py JSONL
                      </button>
                    </div>

                    {selectedModelDetail.model.promoted && (
                      <div class="as-ig-promoted">
                        <div>
                          <span class="as-pill as-pill-ok">Promoted Checkpoint</span>{' '}
                          <strong class="as-mono">{selectedModelDetail.model.promoted.publishedFilename}</strong>{' '}
                          <span class="as-muted as-mono">
                            (run {selectedModelDetail.model.promoted.runId} @ step {selectedModelDetail.model.promoted.checkpointStep})
                          </span>
                        </div>
                        {selectedModelDetail.model.promoted.recommendedStrength && (
                          <div class="as-mono" style="font-size:11.5px;margin-top:4px">
                            Recommended strength: default {selectedModelDetail.model.promoted.recommendedStrength.default} (range{' '}
                            {selectedModelDetail.model.promoted.recommendedStrength.min}–{selectedModelDetail.model.promoted.recommendedStrength.max})
                          </div>
                        )}
                        {selectedModelDetail.model.promoted.gotchas && (
                          <div class="as-muted" style="font-size:12px;margin-top:4px">{selectedModelDetail.model.promoted.gotchas}</div>
                        )}
                        {(selectedModelDetail.model.promoted.syncedHosts ?? []).length > 0 && (
                          <div style="display:flex;gap:4px;margin-top:6px;flex-wrap:wrap">
                            {selectedModelDetail.model.promoted.syncedHosts?.map((h) => (
                              <span key={h} class="as-pill as-pill-muted as-mono">{h}</span>
                            ))}
                          </div>
                        )}
                      </div>
                    )}

                    {(selectedModelDetail.usedBy ?? []).length > 0 && (
                      <div style="margin-top:10px">
                        <div class="as-muted" style="font-size:11px;font-weight:600;margin-bottom:4px">
                          Workflows Using This LoRA ({selectedModelDetail.usedBy?.length})
                        </div>
                        <div class="as-btn-row">
                          {selectedModelDetail.usedBy?.map((u, idx) => (
                            <button
                              key={idx}
                              type="button"
                              class="as-btn as-btn-sm"
                              onClick={() => onNavigateSub({ igTab: 'workflows', wf: u.workflowId, wfv: u.version })}
                            >
                              {u.workflowId}@v{u.version} (@ {u.strengthModel}) ↗
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>

                  {selectedModelDetail.runs.map((run) => (
                    <div key={run.id} class="as-panel">
                      <div class="as-row-head">
                        <div>
                          <strong>Run: {run.id}</strong>{' '}
                          {run.datasetRef && <span class="as-pill as-pill-muted as-mono">{run.datasetRef}</span>}{' '}
                          <span class="as-pill as-pill-gold">{run.status}</span>
                        </div>
                        <div class="as-muted as-mono" style="font-size:11px">
                          rank={run.hyperparams.rank ?? '—'} · lr={run.hyperparams.learningRate ?? '—'} · {run.hyperparams.trainingDtype || '—'} · {run.host || '—'}
                        </div>
                      </div>

                      <div class="as-ig-ckpt-table">
                        {(run.segments ?? []).map((seg) => {
                          const isPromoted =
                            selectedModelDetail.model.promoted?.runId === run.id &&
                            selectedModelDetail.model.promoted?.checkpointStep === seg.totalSteps;
                          return (
                            <div key={seg.segment} class={`as-ig-ckpt-row ${isPromoted ? 'promoted' : ''}`}>
                              <div>
                                <strong class="as-mono">Step {seg.totalSteps}</strong>{' '}
                                <span class="as-muted as-mono" style="font-size:11px">({seg.saved})</span>
                                <div class="as-muted as-mono" style="font-size:10.5px">
                                  seg {seg.segment} · +{seg.steps} steps · {formatDuration(seg.durationSec)}
                                  {seg.from ? ` · from ${seg.from}` : ''}
                                </div>
                                {(seg.evals ?? []).map((ev, eIdx) => (
                                  <div key={eIdx} style="margin-top:4px;font-size:11.5px">
                                    <span class={`as-pill ${ev.verdict === 'winner' ? 'as-pill-ok' : 'as-pill-muted'}`}>{ev.verdict || 'eval'}</span>{' '}
                                    {ev.summary}{' '}
                                    {ev.reviewBatchId && (
                                      <button
                                        type="button"
                                        class="as-crumb-btn as-mono"
                                        onClick={() => onOpenBatch(ev.reviewBatchId!)}
                                      >
                                        [{ev.reviewBatchId} ↗]
                                      </button>
                                    )}
                                  </div>
                                ))}
                              </div>
                              <div>
                                {isPromoted ? (
                                  <span class="as-pill as-pill-ok">✓ Promoted</span>
                                ) : (
                                  <button
                                    type="button"
                                    class="as-btn as-btn-sm"
                                    onClick={() => {
                                      setPromoRunId(run.id);
                                      setPromoStep(seg.totalSteps);
                                      setPromoPubName(`${selectedModelDetail.model.id}.safetensors`);
                                      setTrModal('promote');
                                    }}
                                  >
                                    Promote
                                  </button>
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                </div>
              )
            ) : !selectedDatasetDetail ? (
              <div class="as-panel" style="padding:24px;text-align:center">
                <strong>Select or create a Training Dataset</strong>
                <div class="as-muted" style="margin-top:6px">
                  Organize versioned training image+caption sets, trigger tokens, captioning rules, holdout eval prompts, and run caption health checks.
                </div>
              </div>
            ) : (
              (() => {
                const ver =
                  selectedDatasetDetail.versions.find((v) => v.version === selectedDatasetVersion) ??
                  selectedDatasetDetail.versions[0];
                const items = (datasetValidation?.items ?? []).filter(
                  (it) => datasetBucketFilter === 'all' || it.bucket === datasetBucketFilter,
                );
                return (
                  <div style="display:flex;flex-direction:column;gap:12px">
                    <div class="as-panel">
                      <div class="as-row-head">
                        <div>
                          <h3 style="margin:0">{selectedDatasetDetail.dataset.name}</h3>
                          <div class="as-muted as-mono" style="font-size:11.5px">
                            {selectedDatasetDetail.dataset.id} · trigger: {ver?.triggerToken || '—'} · dir: {ver?.storage.localDir || 'unassigned'}
                          </div>
                        </div>
                        <div class="as-btn-row">
                          <select
                            class="as-select"
                            value={String(selectedDatasetVersion)}
                            onChange={(e) => {
                              setSelectedDatasetVersion(Number((e.target as HTMLSelectElement).value));
                              setDatasetValidation(null);
                            }}
                          >
                            {selectedDatasetDetail.versions.map((v) => (
                              <option key={v.version} value={String(v.version)}>v{v.version} {v.label ? `— ${v.label}` : ''}</option>
                            ))}
                          </select>
                          <button
                            type="button"
                            class="as-btn as-btn-primary as-btn-sm"
                            disabled={validatingDataset || !ver?.storage.localDir}
                            onClick={() => void validateSelectedDataset()}
                          >
                            {validatingDataset ? 'Scanning…' : 'Validate & Browse Pairs'}
                          </button>
                        </div>
                      </div>

                      {ver?.captionInstruction && (
                        <div style="margin-top:8px">
                          <div class="as-muted" style="font-size:11px;font-weight:600">Captioning Instruction</div>
                          <pre class="as-ig-pre">{ver.captionInstruction}</pre>
                        </div>
                      )}

                      {ver && (
                        <div class="as-stats-grid" style="margin-top:10px">
                          <div class="as-stat-card">
                            <div class="as-stat-val">{ver.stats.imageCount}</div>
                            <div class="as-stat-lbl">Images</div>
                          </div>
                          <div class="as-stat-card">
                            <div class="as-stat-val" style="color:var(--teal)">{ver.stats.captionedCount}</div>
                            <div class="as-stat-lbl">Captioned</div>
                          </div>
                          <div class="as-stat-card">
                            <div class="as-stat-val" style="color:var(--amber)">{ver.stats.missingTriggerCount}</div>
                            <div class="as-stat-lbl">Missing Trigger</div>
                          </div>
                          <div class="as-stat-card">
                            <div class="as-stat-val" style="color:var(--red)">{ver.stats.bannedTermHits}</div>
                            <div class="as-stat-lbl">Banned Terms</div>
                          </div>
                        </div>
                      )}
                    </div>

                    {datasetValidation && (
                      <div class="as-panel">
                        <div class="as-row-head" style="margin-bottom:8px">
                          <div class="as-btn-row">
                            <span class={`as-pill ${datasetValidation.ok ? 'as-pill-ok' : 'as-pill-warn'}`}>
                              {datasetValidation.ok ? 'All Captions Clean' : `${datasetValidation.issues?.length ?? 0} Issues`}
                            </span>
                            <select
                              class="as-select"
                              value={datasetBucketFilter}
                              onChange={(e) => setDatasetBucketFilter((e.target as HTMLSelectElement).value)}
                            >
                              <option value="all">All Buckets ({datasetValidation.items.length})</option>
                              {datasetValidation.buckets.map((b) => (
                                <option key={b.id} value={b.id}>{b.label} ({b.count})</option>
                              ))}
                            </select>
                          </div>
                        </div>
                        {(datasetValidation.issues ?? []).length > 0 && (
                          <div class="as-stale-banner" style="margin-bottom:8px">
                            {datasetValidation.issues?.join(' · ')}
                          </div>
                        )}
                        <div class="as-ig-dataset-grid">
                          {items.slice(0, 120).map((it) => (
                            <div key={it.relPath} class={`as-ig-ds-card ${it.missingTrigger || (it.bannedHits?.length ?? 0) > 0 || !it.hasCaption ? 'warn' : ''}`}>
                              <img src={it.imageUrl} alt={it.filename} loading="lazy" />
                              <div class="as-ig-ds-body">
                                <div class="as-mono" style="font-size:10.5px;font-weight:600">{it.filename}</div>
                                <div class="as-muted as-mono" style="font-size:10px">{it.width}×{it.height} · {it.bucket}</div>
                                <div style="font-size:11px;margin-top:4px">{it.caption || '(missing .txt caption)'}</div>
                                {(it.bannedHits?.length ?? 0) > 0 && (
                                  <div style="color:var(--red);font-size:10.5px;margin-top:2px">Banned: {it.bannedHits?.join(', ')}</div>
                                )}
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })()
            )}
          </div>
        </div>
      )}

      {/* ========================= WORKFLOW / LINK MODALS ========================= */}
      {modalMode !== 'none' && (
        <div class="as-ig-modal-bg" onClick={() => setModalMode('none')}>
          <div class="as-ig-modal" onClick={(e) => e.stopPropagation()}>
            <div class="as-row-head" style="margin-bottom:10px">
              <h3 style="margin:0">
                {modalMode === 'create-wf'
                  ? 'New Versioned Image Gen Workflow (v1)'
                  : modalMode === 'new-version'
                    ? `Publish New Version for ${wfDetail?.workflow.id} (v${(wfDetail?.workflow.latestVersion ?? 0) + 1})`
                    : `Link Catalog Image to ${wfDetail?.workflow.id}@v${activeVersionObj?.version}`}
              </h3>
              <button type="button" class="as-btn as-btn-sm" onClick={() => setModalMode('none')}>✕</button>
            </div>

            {modalMode === 'link-asset' ? (
              <div style="display:grid;gap:8px">
                <label style="display:grid;gap:3px">
                  <span>Catalog Image Asset</span>
                  <select class="as-select" value={linkCatalogAssetId} onChange={(e) => setLinkCatalogAssetId((e.target as HTMLSelectElement).value)}>
                    {imageCatalogRecords.map((r) => (
                      <option key={r.id} value={r.id}>{r.id} ({r.category})</option>
                    ))}
                  </select>
                </label>
                <label style="display:grid;gap:3px">
                  <span>Seed (optional)</span>
                  <input class="as-select" value={linkSeed} onInput={(e) => setLinkSeed((e.target as HTMLInputElement).value)} placeholder="e.g. 42" />
                </label>
                <label style="display:grid;gap:3px">
                  <span>Note (optional)</span>
                  <input class="as-select" value={linkNote} onInput={(e) => setLinkNote((e.target as HTMLInputElement).value)} placeholder="e.g. Approved hero front" />
                </label>
                <label style="display:inline-flex;align-items:center;gap:6px">
                  <input type="checkbox" checked={linkFeatured} onChange={(e) => setLinkFeatured((e.target as HTMLInputElement).checked)} />
                  Mark as Featured Example
                </label>
                <div class="as-btn-row" style="justify-content:flex-end;margin-top:6px">
                  <button type="button" class="as-btn" onClick={() => setModalMode('none')}>Cancel</button>
                  <button type="button" class="as-btn as-btn-primary" onClick={() => void linkCatalogAsset()}>Link Image</button>
                </div>
              </div>
            ) : (
              <div style="display:grid;gap:8px">
                {modalMode === 'create-wf' && (
                  <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
                    <label style="display:grid;gap:3px">
                      <span>Slug ID</span>
                      <input class="as-select" value={formSlug} onInput={(e) => setFormSlug((e.target as HTMLInputElement).value)} placeholder="rd-character-front" />
                    </label>
                    <label style="display:grid;gap:3px">
                      <span>Display Name</span>
                      <input class="as-select" value={formName} onInput={(e) => setFormName((e.target as HTMLInputElement).value)} placeholder="Character Concept Front" />
                    </label>
                    <label style="display:grid;gap:3px">
                      <span>Category</span>
                      <input class="as-select" value={formCategory} onInput={(e) => setFormCategory((e.target as HTMLInputElement).value)} placeholder="character-concept" />
                    </label>
                    <label style="display:grid;gap:3px">
                      <span>Engine</span>
                      <select class="as-select" value={formEngine} onChange={(e) => setFormEngine((e.target as HTMLSelectElement).value as 'comfyui' | 'external')}>
                        <option value="comfyui">ComfyUI</option>
                        <option value="external">External (Prompt Spec / GPT)</option>
                      </select>
                    </label>
                  </div>
                )}
                <div style="display:grid;grid-template-columns:1fr 2fr;gap:8px">
                  <label style="display:grid;gap:3px">
                    <span>Version Label</span>
                    <input class="as-select" value={formLabel} onInput={(e) => setFormLabel((e.target as HTMLInputElement).value)} placeholder="e.g. Dual RD 2-Stage" />
                  </label>
                  <label style="display:grid;gap:3px">
                    <span>Changelog</span>
                    <input class="as-select" value={formChangelog} onInput={(e) => setFormChangelog((e.target as HTMLInputElement).value)} placeholder="What changed in this revision?" />
                  </label>
                </div>
                {modalMode === 'create-wf' && (
                  <label style="display:grid;gap:3px">
                    <span>Tags (comma-separated)</span>
                    <input class="as-select" value={formTags} onInput={(e) => setFormTags((e.target as HTMLInputElement).value)} placeholder="characters, concept, gouache" />
                  </label>
                )}
                <label style="display:grid;gap:3px">
                  <span>Generic Style Prompt (reusable across images)</span>
                  <textarea class="as-textarea" rows={3} value={formStylePrompt} onInput={(e) => setFormStylePrompt((e.target as HTMLTextAreaElement).value)} placeholder="rd_gouache, painted in warm 1990s fantasy cover gouache..." />
                </label>
                <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
                  <label style="display:grid;gap:3px">
                    <span>Per-Image Slot Template</span>
                    <input class="as-select" value={formSubjectSlot} onInput={(e) => setFormSubjectSlot((e.target as HTMLInputElement).value)} placeholder="{{brief}}" />
                  </label>
                  <label style="display:grid;gap:3px">
                    <span>Negative Prompt</span>
                    <input class="as-select" value={formNegative} onInput={(e) => setFormNegative((e.target as HTMLInputElement).value)} placeholder="Optional negative prompt" />
                  </label>
                </div>
                <div class="as-btn-row" style="flex-wrap:wrap">
                  <label class="as-btn as-btn-sm" style="cursor:pointer">
                    Import ComfyUI PNG {formPngName ? `(${formPngName})` : ''}
                    <input type="file" accept="image/png" style="display:none" onChange={(e) => void onModalFilePick((e.target as HTMLInputElement).files?.[0] ?? null, 'png')} />
                  </label>
                  <label class="as-btn as-btn-sm" style="cursor:pointer">
                    Load API Graph JSON
                    <input type="file" accept="application/json" style="display:none" onChange={(e) => void onModalFilePick((e.target as HTMLInputElement).files?.[0] ?? null, 'api')} />
                  </label>
                  <label class="as-btn as-btn-sm" style="cursor:pointer">
                    Load UI Workflow JSON
                    <input type="file" accept="application/json" style="display:none" onChange={(e) => void onModalFilePick((e.target as HTMLInputElement).files?.[0] ?? null, 'ui')} />
                  </label>
                </div>
                <label style="display:grid;gap:3px">
                  <span>ComfyUI API Graph JSON (optional if importing PNG)</span>
                  <textarea class="as-textarea as-mono" rows={4} value={formApiGraphText} onInput={(e) => setFormApiGraphText((e.target as HTMLTextAreaElement).value)} placeholder='{"unet": {"class_type": "UNETLoader", ...}}' />
                </label>
                <label style="display:grid;gap:3px">
                  <span>Operational Notes / Gotchas</span>
                  <input class="as-select" value={formNotes} onInput={(e) => setFormNotes((e.target as HTMLInputElement).value)} placeholder="e.g. Keep LoRA 0.55-0.65 on krea2_turbo" />
                </label>
                {modalMode === 'new-version' && (
                  <label style="display:inline-flex;align-items:center;gap:6px">
                    <input type="checkbox" checked={formSetActive} onChange={(e) => setFormSetActive((e.target as HTMLInputElement).checked)} />
                    Set new version as Active
                  </label>
                )}
                <div class="as-btn-row" style="justify-content:flex-end;margin-top:6px">
                  <button type="button" class="as-btn" onClick={() => setModalMode('none')}>Cancel</button>
                  <button type="button" class="as-btn as-btn-primary" onClick={() => void submitWorkflowOrVersion()}>
                    {modalMode === 'create-wf' ? 'Create Workflow v1' : 'Publish Version'}
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ========================= TRAINING MODALS ========================= */}
      {trModal !== 'none' && (
        <div class="as-ig-modal-bg" onClick={() => setTrModal('none')}>
          <div class="as-ig-modal" onClick={(e) => e.stopPropagation()}>
            <div class="as-row-head" style="margin-bottom:10px">
              <h3 style="margin:0">
                {trModal === 'new-model'
                  ? 'Register LoRA / Training Model'
                  : trModal === 'new-dataset'
                    ? 'Register Versioned Training Dataset'
                    : trModal === 'import-jsonl'
                      ? `Import train.py JSONL -> ${selectedModelDetail?.model.id}`
                      : `Promote Step ${promoStep} (${promoRunId})`}
              </h3>
              <button type="button" class="as-btn as-btn-sm" onClick={() => setTrModal('none')}>✕</button>
            </div>
            <div style="display:grid;gap:8px">
              {(trModal === 'new-model' || trModal === 'new-dataset') && (
                <>
                  <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
                    <label style="display:grid;gap:3px">
                      <span>Slug ID</span>
                      <input class="as-select" value={trId} onInput={(e) => setTrId((e.target as HTMLInputElement).value)} placeholder={trModal === 'new-model' ? 'rd-style-krea2' : 'rd-style'} />
                    </label>
                    <label style="display:grid;gap:3px">
                      <span>Display Name</span>
                      <input class="as-select" value={trName} onInput={(e) => setTrName((e.target as HTMLInputElement).value)} placeholder="Rusty Dagger Style" />
                    </label>
                  </div>
                  <label style="display:grid;gap:3px">
                    <span>Trigger Token</span>
                    <input class="as-select" value={trTrigger} onInput={(e) => setTrTrigger((e.target as HTMLInputElement).value)} placeholder="rd_gouache" />
                  </label>
                </>
              )}
              {trModal === 'new-model' && (
                <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
                  <label style="display:grid;gap:3px">
                    <span>Base Model</span>
                    <input class="as-select" value={trBaseModel} onInput={(e) => setTrBaseModel((e.target as HTMLInputElement).value)} placeholder="krea2-raw | qwen21 | zimage" />
                  </label>
                  <label style="display:grid;gap:3px">
                    <span>Family Slug</span>
                    <input class="as-select" value={trFamily} onInput={(e) => setTrFamily((e.target as HTMLInputElement).value)} placeholder="rd-style" />
                  </label>
                </div>
              )}
              {trModal === 'new-dataset' && (
                <>
                  <label style="display:grid;gap:3px">
                    <span>Local Dataset Folder (images + .txt captions)</span>
                    <input class="as-select" value={trDir} onInput={(e) => setTrDir((e.target as HTMLInputElement).value)} placeholder="local/training/rd-style/v1" />
                  </label>
                  <label style="display:grid;gap:3px">
                    <span>Captioning Instruction</span>
                    <textarea class="as-textarea" rows={3} value={trCaptionInstr} onInput={(e) => setTrCaptionInstr((e.target as HTMLTextAreaElement).value)} placeholder="Describe subject concretely; omit style/brushwork words." />
                  </label>
                  <label style="display:grid;gap:3px">
                    <span>Banned Caption Terms (comma-separated)</span>
                    <input class="as-select" value={trBannedTerms} onInput={(e) => setTrBannedTerms((e.target as HTMLInputElement).value)} placeholder="gouache, brushwork, oil painting" />
                  </label>
                </>
              )}
              {trModal === 'import-jsonl' && (
                <>
                  <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
                    <label style="display:grid;gap:3px">
                      <span>Run ID</span>
                      <input class="as-select" value={jsonlRunId} onInput={(e) => setJsonlRunId((e.target as HTMLInputElement).value)} placeholder="2026-12-08-r1" />
                    </label>
                    <label style="display:grid;gap:3px">
                      <span>Dataset Ref</span>
                      <input class="as-select" value={jsonlDatasetRef} onInput={(e) => setJsonlDatasetRef((e.target as HTMLInputElement).value)} placeholder="rd-style@v1" />
                    </label>
                  </div>
                  <label class="as-btn as-btn-sm" style="cursor:pointer;width:fit-content">
                    Load *.jsonl File
                    <input
                      type="file"
                      accept=".jsonl,.txt"
                      style="display:none"
                      onChange={async (e) => {
                        const f = (e.target as HTMLInputElement).files?.[0];
                        if (f) setJsonlText(await f.text());
                      }}
                    />
                  </label>
                  <textarea class="as-textarea as-mono" rows={6} value={jsonlText} onInput={(e) => setJsonlText((e.target as HTMLTextAreaElement).value)} placeholder='Paste lines from train.py --record *.jsonl' />
                </>
              )}
              {trModal === 'promote' && (
                <>
                  <label style="display:grid;gap:3px">
                    <span>Published Filename</span>
                    <input class="as-select" value={promoPubName} onInput={(e) => setPromoPubName((e.target as HTMLInputElement).value)} />
                  </label>
                  <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px">
                    <label style="display:grid;gap:3px"><span>Min Strength</span><input class="as-select" value={promoStrMin} onInput={(e) => setPromoStrMin((e.target as HTMLInputElement).value)} /></label>
                    <label style="display:grid;gap:3px"><span>Default Strength</span><input class="as-select" value={promoStrDef} onInput={(e) => setPromoStrDef((e.target as HTMLInputElement).value)} /></label>
                    <label style="display:grid;gap:3px"><span>Max Strength</span><input class="as-select" value={promoStrMax} onInput={(e) => setPromoStrMax((e.target as HTMLInputElement).value)} /></label>
                  </div>
                  <label style="display:grid;gap:3px">
                    <span>Gotchas / Notes</span>
                    <input class="as-select" value={promoGotchas} onInput={(e) => setPromoGotchas((e.target as HTMLInputElement).value)} placeholder="e.g. Never run >= 0.80 on int8" />
                  </label>
                  <label style="display:grid;gap:3px">
                    <span>Synced Hosts (comma-separated)</span>
                    <input class="as-select" value={promoHosts} onInput={(e) => setPromoHosts((e.target as HTMLInputElement).value)} placeholder="nas, gpu-lab, den-m5, den-nimo" />
                  </label>
                </>
              )}
              <div class="as-btn-row" style="justify-content:flex-end;margin-top:6px">
                <button type="button" class="as-btn" onClick={() => setTrModal('none')}>Cancel</button>
                <button type="button" class="as-btn as-btn-primary" onClick={() => void submitTrainingModal()}>Save</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {lightbox && (() => {
        const cur = lightbox.items[lightbox.index] ?? lightbox.items[0];
        if (!cur) return null;
        const multi = lightbox.items.length > 1;
        return (
          <div
            class="as-ig-lightbox"
            role="dialog"
            aria-modal="true"
            aria-label={cur.targetRef}
            onClick={() => setLightbox(null)}
          >
            <div class="as-ig-lightbox-bar" onClick={(e) => e.stopPropagation()}>
              <div class="as-ig-lightbox-title">
                <strong>{cur.targetRef}</strong>
                <span class="as-chip">v{cur.workflowVersion}</span>
                {cur.seed ? <span class="as-muted as-mono">seed {cur.seed}</span> : null}
                {multi && (
                  <span class="as-muted as-mono">
                    {lightbox.index + 1} / {lightbox.items.length}
                  </span>
                )}
              </div>
              <div class="as-btn-row">
                <button
                  type="button"
                  class={`as-btn as-btn-sm ${cur.featured ? 'as-btn-primary' : ''}`}
                  title="Toggle Featured"
                  onClick={() => {
                    void toggleFeaturedLink(cur);
                    setLightbox((prev) =>
                      prev
                        ? {
                            ...prev,
                            items: prev.items.map((it) =>
                              it.id === cur.id ? { ...it, featured: !it.featured } : it,
                            ),
                          }
                        : null,
                    );
                  }}
                >
                  {cur.featured ? '★ Featured' : '☆ Feature'}
                </button>
                <button
                  type="button"
                  class={`as-btn as-btn-sm ${lightboxPixel ? 'as-btn-primary' : ''}`}
                  onClick={() => setLightboxPixel((p) => !p)}
                >
                  Pixel
                </button>
                {cur.imageUrl && (
                  <a
                    class="as-btn as-btn-sm"
                    href={cur.imageUrl}
                    target="_blank"
                    rel="noreferrer"
                  >
                    Open ↗
                  </a>
                )}
                <button type="button" class="as-btn as-btn-sm" onClick={() => setLightbox(null)}>
                  ✕ Close
                </button>
              </div>
            </div>

            <div class="as-ig-lightbox-stage" onClick={() => setLightbox(null)}>
              {multi && (
                <button
                  type="button"
                  class="as-ig-lightbox-nav prev"
                  aria-label="Previous image"
                  onClick={(e) => {
                    e.stopPropagation();
                    setLightbox((prev) =>
                      prev
                        ? { ...prev, index: (prev.index - 1 + prev.items.length) % prev.items.length }
                        : null,
                    );
                  }}
                >
                  ‹
                </button>
              )}
              {cur.imageUrl && (
                <img
                  src={cur.imageUrl}
                  alt={cur.targetRef}
                  class={`as-ig-lightbox-img ${lightboxPixel ? 'pixelated' : ''}`}
                  onClick={(e) => e.stopPropagation()}
                />
              )}
              {multi && (
                <button
                  type="button"
                  class="as-ig-lightbox-nav next"
                  aria-label="Next image"
                  onClick={(e) => {
                    e.stopPropagation();
                    setLightbox((prev) =>
                      prev ? { ...prev, index: (prev.index + 1) % prev.items.length } : null,
                    );
                  }}
                >
                  ›
                </button>
              )}
            </div>

            {cur.renderedPrompt && (
              <div class="as-ig-lightbox-caption" onClick={(e) => e.stopPropagation()}>
                {cur.renderedPrompt}
              </div>
            )}
          </div>
        );
      })()}
    </section>
  );
}
