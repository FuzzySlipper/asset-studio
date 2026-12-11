import type { CollectionEditorHooks, PropertyDrawer } from './types.js';

const propertyDrawers = new Map<string, PropertyDrawer>();
const collectionEditors = new Map<string, CollectionEditorHooks>();
const registryListeners = new Set<() => void>();

function notifyRegistryChange(): void {
  for (const cb of registryListeners) {
    try {
      cb();
    } catch {
      // ignore listener errors
    }
  }
}

export function subscribeDataEditorRegistry(cb: () => void): () => void {
  registryListeners.add(cb);
  return () => {
    registryListeners.delete(cb);
  };
}

export function registerPropertyDrawer(name: string, drawer: PropertyDrawer): void {
  const key = name.trim();
  if (!key || typeof drawer !== 'function') return;
  propertyDrawers.set(key, drawer);
  notifyRegistryChange();
}

export function getPropertyDrawer(name: string): PropertyDrawer | undefined {
  return propertyDrawers.get(name.trim());
}

export function listRegisteredDrawers(): string[] {
  return Array.from(propertyDrawers.keys()).sort();
}

export function registerCollectionEditor(collectionId: string, hooks: CollectionEditorHooks): void {
  const key = collectionId.trim();
  if (!key || !hooks || typeof hooks !== 'object') return;
  const existing = collectionEditors.get(key) ?? {};
  collectionEditors.set(key, { ...existing, ...hooks });
  notifyRegistryChange();
}

export function getCollectionEditor(collectionId: string): CollectionEditorHooks | undefined {
  return collectionEditors.get(collectionId.trim());
}

export function listRegisteredCollectionEditors(): string[] {
  return Array.from(collectionEditors.keys()).sort();
}

export function resetDataEditorRegistry(): void {
  propertyDrawers.clear();
  collectionEditors.clear();
  notifyRegistryChange();
}
