import { useSyncExternalStore } from 'react';

export type ComposerEditorMode = 'rich' | 'plain';

export const DEFAULT_COMPOSER_EDITOR_MODE: ComposerEditorMode = 'rich';
export const COMPOSER_EDITOR_MODE_STORAGE_KEY = 'agentdock:composer-editor-mode';
const BROADCAST_CHANNEL_NAME = 'agentdock:composer-prefs';

export function isComposerEditorMode(value: unknown): value is ComposerEditorMode {
  return value === 'rich' || value === 'plain';
}

function readStoredEditorMode(): ComposerEditorMode {
  try {
    if (typeof localStorage === 'undefined') return DEFAULT_COMPOSER_EDITOR_MODE;
    const raw = localStorage.getItem(COMPOSER_EDITOR_MODE_STORAGE_KEY);
    return isComposerEditorMode(raw) ? raw : DEFAULT_COMPOSER_EDITOR_MODE;
  } catch {
    return DEFAULT_COMPOSER_EDITOR_MODE;
  }
}

let currentEditorMode: ComposerEditorMode = readStoredEditorMode();
const listeners = new Set<() => void>();
let broadcastChannel: BroadcastChannel | null = null;
let crossTabBound = false;

function notify(): void {
  for (const listener of listeners) listener();
}

function applyEditorMode(next: ComposerEditorMode, options: { persist?: boolean; broadcast?: boolean } = {}): void {
  if (!isComposerEditorMode(next)) return;
  const changed = currentEditorMode !== next;
  currentEditorMode = next;
  if (options.persist !== false) {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(COMPOSER_EDITOR_MODE_STORAGE_KEY, next);
      }
    } catch {
      /* ignore storage errors in private mode */
    }
  }
  if (options.broadcast && typeof BroadcastChannel !== 'undefined') {
    try {
      broadcastChannel ??= new BroadcastChannel(BROADCAST_CHANNEL_NAME);
      broadcastChannel.postMessage({ editorMode: next });
    } catch {
      /* ignore */
    }
  }
  if (changed) notify();
}

function ensureCrossTabSync(): void {
  if (crossTabBound || typeof window === 'undefined') return;
  crossTabBound = true;
  window.addEventListener('storage', event => {
    if (event.key !== COMPOSER_EDITOR_MODE_STORAGE_KEY) return;
    const next = isComposerEditorMode(event.newValue) ? event.newValue : DEFAULT_COMPOSER_EDITOR_MODE;
    applyEditorMode(next, { persist: false, broadcast: false });
  });
  if (typeof BroadcastChannel !== 'undefined') {
    try {
      broadcastChannel ??= new BroadcastChannel(BROADCAST_CHANNEL_NAME);
      broadcastChannel.addEventListener('message', event => {
        const data = event.data as { editorMode?: unknown } | null;
        if (data && isComposerEditorMode(data.editorMode)) {
          applyEditorMode(data.editorMode, { persist: false, broadcast: false });
        }
      });
    } catch {
      /* ignore */
    }
  }
}

export function getComposerEditorMode(): ComposerEditorMode {
  return currentEditorMode;
}

export function setComposerEditorMode(mode: ComposerEditorMode): void {
  applyEditorMode(mode, { persist: true, broadcast: true });
}

export function subscribeComposerEditorMode(listener: () => void): () => void {
  ensureCrossTabSync();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useComposerEditorMode(): ComposerEditorMode {
  return useSyncExternalStore(
    subscribeComposerEditorMode,
    getComposerEditorMode,
    () => DEFAULT_COMPOSER_EDITOR_MODE
  );
}

/** 仅用于单测重置内存与 localStorage 状态。 */
export function resetComposerPrefsForTest(mode: ComposerEditorMode = DEFAULT_COMPOSER_EDITOR_MODE): void {
  currentEditorMode = mode;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(COMPOSER_EDITOR_MODE_STORAGE_KEY);
    }
  } catch {
    /* ignore */
  }
  notify();
}
