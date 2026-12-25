import type { SessionSandboxState } from "../shared/types.ts";

type SandboxStateListener = (state: SessionSandboxState) => void;
type SandboxFeatureListener = (enabled: boolean) => void;
type SandboxBinaryReadyListener = (ready: boolean) => void;

const listeners = new Set<SandboxStateListener>();
const featureListeners = new Set<SandboxFeatureListener>();
const binaryReadyListeners = new Set<SandboxBinaryReadyListener>();
let currentFeatureEnabled = false;
let currentBinaryReady = false;

export function emitSessionSandboxState(state: SessionSandboxState): void {
  for (const fn of listeners) {
    try {
      fn(state);
    } catch {
      // Ignore listener errors
    }
  }
}

export function subscribeSessionSandboxState(
  listener: SandboxStateListener,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getSandboxFeatureEnabled(): boolean {
  return currentFeatureEnabled;
}

export function emitSandboxFeatureEnabled(enabled: boolean): void {
  const next = Boolean(enabled);
  if (currentFeatureEnabled === next) {
    return;
  }
  currentFeatureEnabled = next;
  for (const fn of featureListeners) {
    try {
      fn(next);
    } catch {
      // Ignore listener errors
    }
  }
}

export function subscribeSandboxFeatureEnabled(
  listener: SandboxFeatureListener,
): () => void {
  featureListeners.add(listener);
  return () => {
    featureListeners.delete(listener);
  };
}

export function getSandboxBinaryReady(): boolean {
  return currentBinaryReady;
}

export function emitSandboxBinaryReady(ready: boolean): void {
  const next = Boolean(ready);
  if (currentBinaryReady === next) {
    return;
  }
  currentBinaryReady = next;
  for (const fn of binaryReadyListeners) {
    try {
      fn(next);
    } catch {
      // Ignore listener errors
    }
  }
}

export function subscribeSandboxBinaryReady(
  listener: SandboxBinaryReadyListener,
): () => void {
  binaryReadyListeners.add(listener);
  return () => {
    binaryReadyListeners.delete(listener);
  };
}
