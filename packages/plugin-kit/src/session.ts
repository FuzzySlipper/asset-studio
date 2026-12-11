export type SessionUpdater<T> = T | ((prev: T) => T);

export interface SessionStore {
  get<T>(key: string, fallback: T): T;
  set<T>(key: string, next: SessionUpdater<T>, fallback: T): T;
  remove(key: string): void;
}

function safeStorage(): Storage | null {
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      return window.sessionStorage;
    }
  } catch {
    // Privacy mode / restricted iframe
  }
  return null;
}

export function readSession<T>(fullKey: string, fallback: T, storage: Storage | null = safeStorage()): T {
  if (!storage) return fallback;
  try {
    const raw = storage.getItem(fullKey);
    if (raw === null) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function writeSession<T>(fullKey: string, value: T, storage: Storage | null = safeStorage()): void {
  if (!storage) return;
  try {
    storage.setItem(fullKey, JSON.stringify(value));
  } catch {
    // Ignore QuotaExceededError / privacy mode errors
  }
}

export function updateSession<T>(
  fullKey: string,
  next: SessionUpdater<T>,
  fallback: T,
  storage: Storage | null = safeStorage(),
): T {
  const prev = readSession(fullKey, fallback, storage);
  const resolved = typeof next === 'function' ? (next as (p: T) => T)(prev) : next;
  writeSession(fullKey, resolved, storage);
  return resolved;
}

/** Creates a namespaced sessionStorage store safe against quota/privacy errors with functional updates. */
export function createSessionStore(namespace: string, storage?: Storage | null): SessionStore {
  const prefix = namespace.endsWith(':') ? namespace : `${namespace}:`;
  const resolveStorage = () => (storage !== undefined ? storage : safeStorage());
  return {
    get: <T>(key: string, fallback: T) => readSession(prefix + key, fallback, resolveStorage()),
    set: <T>(key: string, next: SessionUpdater<T>, fallback: T) =>
      updateSession(prefix + key, next, fallback, resolveStorage()),
    remove: (key: string) => {
      try {
        resolveStorage()?.removeItem(prefix + key);
      } catch {
        // ignore
      }
    },
  };
}
