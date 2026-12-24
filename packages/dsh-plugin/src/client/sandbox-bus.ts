import type { SessionSandboxState } from "../shared/types.ts";

type SandboxStateListener = (state: SessionSandboxState) => void;

const listeners = new Set<SandboxStateListener>();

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
