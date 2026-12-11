import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { MESH_THUMBNAIL_VERSION, renderMeshThumbnail } from '@asset-studio/viewer-mesh';
import { mediaUrl, type AssetFile } from './api.js';
import { ensureProjectMeshLoaders } from './PluginTabView.js';

// Rendered mesh thumbnails, cached in IndexedDB by file content hash so a grid of meshes
// renders once per file version rather than on every visit.
const DB_NAME = 'asset-studio-thumbs';
const STORE = 'mesh';
const THUMB_SIZE = 256;

let dbPromise: Promise<IDBDatabase | null> | null = null;

function openDb(): Promise<IDBDatabase | null> {
  if (!dbPromise) {
    dbPromise = new Promise((resolve) => {
      if (typeof indexedDB === 'undefined') return resolve(null);
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    });
  }
  return dbPromise;
}

async function idbGet(key: string): Promise<Blob | null> {
  const db = await openDb();
  if (!db) return null;
  return new Promise((resolve) => {
    const req = db.transaction(STORE, 'readonly').objectStore(STORE).get(key);
    req.onsuccess = () => resolve(req.result instanceof Blob ? req.result : null);
    req.onerror = () => resolve(null);
  });
}

async function idbPut(key: string, blob: Blob): Promise<void> {
  const db = await openDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(blob, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => resolve();
    tx.onabort = () => resolve();
  });
}

/** Object URL per cache key; `null` marks a mesh that failed to render this session. */
const urlCache = new Map<string, Promise<string | null>>();

function thumbKey(file: AssetFile, textureBase?: string): string {
  return `${file.sha256 || `${file.mount}/${file.mountPath}:${file.bytes}`}:v${MESH_THUMBNAIL_VERSION}:${THUMB_SIZE}${textureBase ? `:${textureBase}` : ''}`;
}

function loadMeshThumbUrl(projectId: string, file: AssetFile, textureBase?: string): Promise<string | null> {
  const key = thumbKey(file, textureBase);
  let entry = urlCache.get(key);
  if (!entry) {
    entry = (async () => {
      const cached = await idbGet(key);
      if (cached) return URL.createObjectURL(cached);
      await ensureProjectMeshLoaders(projectId, file.path);
      try {
        const blob = await renderMeshThumbnail(mediaUrl(projectId, file), { size: THUMB_SIZE, textureBase });
        void idbPut(key, blob);
        return URL.createObjectURL(blob);
      } catch (err) {
        console.warn(`[mesh-thumb] ${file.path}:`, err);
        return null;
      }
    })();
    urlCache.set(key, entry);
  }
  return entry;
}

/**
 * Lazily rendered still of a mesh file. Rendering starts only once the element scrolls
 * near the viewport; until then (and if rendering fails) the `fallback` is shown.
 */
export function MeshThumb({
  projectId,
  file,
  textureBase,
  alt,
  fallback,
}: {
  projectId: string;
  file: AssetFile;
  textureBase?: string;
  alt: string;
  fallback: ComponentChildren;
}) {
  const hostRef = useRef<HTMLSpanElement>(null);
  const [url, setUrl] = useState<string | null>(null);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const el = hostRef.current;
    if (!el || visible) return;
    if (typeof IntersectionObserver === 'undefined') {
      setVisible(true);
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setVisible(true);
          io.disconnect();
        }
      },
      { rootMargin: '200px' },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [visible]);

  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    setUrl(null);
    void loadMeshThumbUrl(projectId, file, textureBase).then((u) => {
      if (!cancelled) setUrl(u);
    });
    return () => {
      cancelled = true;
    };
  }, [visible, projectId, file.sha256, file.mount, file.mountPath, textureBase]);

  return (
    <span ref={hostRef} class="as-mesh-thumb">
      {url ? <img src={url} alt={alt} loading="lazy" /> : fallback}
    </span>
  );
}

/** First mesh file of a record that a thumbnail can be rendered from. */
export function recordMeshFile(rec: { kind: string; primaryFile?: AssetFile }): AssetFile | undefined {
  return rec.kind === 'mesh' && rec.primaryFile?.kind === 'mesh' ? rec.primaryFile : undefined;
}
