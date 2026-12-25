import type { SessionSandboxState } from "../shared/types.ts";

type SandboxStateListener = (state: SessionSandboxState) => void;
type SandboxFeatureListener = (enabled: boolean) => void;

const listeners = new Set<SandboxStateListener>();
const featureListeners = new Set<SandboxFeatureListener>();
let currentFeatureEnabled = false;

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
