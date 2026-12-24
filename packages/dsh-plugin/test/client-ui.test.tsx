import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Window } from "happy-dom";
import * as React from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import type {
  AgentRemoteRpcApi,
  PluginStateSnapshot,
  RemoteServerInput,
} from "../src/shared/types.ts";

const PKG_DIR = path.resolve(import.meta.dirname, "..");
const CLIENT_BUNDLE_PATH = path.join(PKG_DIR, "dist/client.js");

let domWindow: Window | null = null;
let root: Root | null = null;
let container: HTMLDivElement | null = null;

function createMockRpcApi(initial: PluginStateSnapshot) {
  let state: PluginStateSnapshot = structuredClone(initial);
  const calls: string[] = [];

  const api: AgentRemoteRpcApi = {
    async getState() {
      calls.push("getState");
      return structuredClone(state);
    },
    async setBinaryPath(binaryPath: string) {
      calls.push(`setBinaryPath:${binaryPath}`);
      state = {
        ...state,
        settings: { ...state.settings, binaryPath },
        binary: { ...state.binary, binaryPath, state: "ready", source: "custom" },
      };
      return structuredClone(state);
    },
    async ensureBinary() {
      calls.push("ensureBinary");
      state = {
        ...state,
        binary: { ...state.binary, state: "ready", percent: 100 },
      };
      return structuredClone(state);
    },
    async updateLocalServer(patch) {
      calls.push(`updateLocalServer:${JSON.stringify(patch)}`);
      state = {
        ...state,
        settings: {
          ...state.settings,
          localServer: { ...state.settings.localServer, ...patch },
        },
        localServer: {
          ...state.localServer,
          status: (patch.enabled ?? state.settings.localServer.enabled)
            ? "running"
            : "stopped",
          webUrl: (patch.enabled ?? state.settings.localServer.enabled)
            ? `http://${patch.baseIp ?? state.settings.localServer.baseIp}:${patch.webPort ?? state.settings.localServer.webPort}`
            : null,
        },
      };
      return structuredClone(state);
    },
    async probeLocalAgents() {
      calls.push("probeLocalAgents");
      return structuredClone(state);
    },
    async saveRemoteServer(input: RemoteServerInput) {
      calls.push(`saveRemoteServer:${input.name}`);
      const id = input.id ?? input.name.toLowerCase().replace(/[^a-z0-9-]+/g, "-");
      const nextCard = {
        id,
        name: input.name,
        enabled: input.enabled,
        host: input.host,
        username: input.username,
        authMode: input.authMode,
        tools: input.tools,
        placement: input.placement,
        agents: [],
      };
      const existing = state.settings.remoteServers.filter((c) => c.id !== id);
      state = {
        ...state,
        settings: {
          ...state.settings,
          remoteServers: [...existing, nextCard],
        },
      };
      return structuredClone(state);
    },
    async deleteRemoteServer(id: string) {
      calls.push(`deleteRemoteServer:${id}`);
      state = {
        ...state,
        settings: {
          ...state.settings,
          remoteServers: state.settings.remoteServers.filter((c) => c.id !== id),
        },
      };
      return structuredClone(state);
    },
    async toggleRemoteServer(id: string, enabled: boolean) {
      calls.push(`toggleRemoteServer:${id}:${enabled}`);
      state = {
        ...state,
        settings: {
          ...state.settings,
          remoteServers: state.settings.remoteServers.map((c) =>
            c.id === id ? { ...c, enabled } : c,
          ),
        },
      };
      return structuredClone(state);
    },
    async probeRemoteServer(id: string, opts) {
      calls.push(`probeRemoteServer:${id}:${Boolean(opts?.trustNewFingerprint)}`);
      state = {
        ...state,
        settings: {
          ...state.settings,
          remoteServers: state.settings.remoteServers.map((c) =>
            c.id === id
              ? {
                  ...c,
                  fingerprint: "SHA256:newtrustedfingerprint",
                  fingerprintMismatch: null,
                  lastError: null,
                }
              : c,
          ),
        },
      };
      return structuredClone(state);
    },
  };

  return { api, calls };
}

const PATCHED_GLOBAL_KEYS = [
  "window",
  "document",
  "navigator",
  "HTMLElement",
  "HTMLInputElement",
  "HTMLSelectElement",
  "HTMLButtonElement",
  "KeyboardEvent",
  "Event",
] as const;

let savedGlobals = new Map<string, { existed: boolean; value: unknown }>();

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  domWindow = new Window({ url: "http://localhost/" });
  const g = globalThis as Record<string, unknown>;
  savedGlobals = new Map();
  for (const key of PATCHED_GLOBAL_KEYS) {
    savedGlobals.set(key, { existed: key in g, value: g[key] });
  }
  Object.assign(globalThis, {
    window: domWindow,
    document: domWindow.document,
    navigator: domWindow.navigator,
    HTMLElement: domWindow.HTMLElement,
    HTMLInputElement: domWindow.HTMLInputElement,
    HTMLSelectElement: domWindow.HTMLSelectElement,
    HTMLButtonElement: domWindow.HTMLButtonElement,
    KeyboardEvent: domWindow.KeyboardEvent,
    Event: domWindow.Event,
  });
  const el = domWindow.document.createElement("div");
  domWindow.document.body.appendChild(el);
  container = el as unknown as HTMLDivElement;
});

afterEach(async () => {
  if (root) {
    await act(async () => {
      root!.unmount();
    });
    root = null;
  }
  if (domWindow) {
    await domWindow.happyDOM.close();
    domWindow = null;
  }
  container = null;
  const g = globalThis as Record<string, unknown>;
  for (const [key, prev] of savedGlobals.entries()) {
    if (prev.existed) {
      g[key] = prev.value;
    } else {
      delete g[key];
    }
  }
  savedGlobals.clear();
});

describe("dist/client.js ModuleLoader bundle & Settings UI", () => {
  it("loads dist/client.js via window.__ModuleLoader__.load with ONLY require('react') and supports all settings interactions without act() warnings", async () => {
    expect(fs.existsSync(CLIENT_BUNDLE_PATH)).toBe(true);
    const bundleSource = fs.readFileSync(CLIENT_BUNDLE_PATH, "utf8");

    // Static guard: ONLY require("react") is allowed
    const requires = [...bundleSource.matchAll(/\brequire\s*\(\s*["']([^"']+)["']\s*\)/g)].map(
      (m) => m[1]!,
    );
    expect(requires.length).toBeGreaterThan(0);
    for (const spec of requires) {
      expect(spec).toBe("react");
    }

    // Track console.error to ensure zero act(...) warnings
    const consoleErrors: string[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => {
      consoleErrors.push(args.map(String).join(" "));
    };

    try {
      // Simulate DSH browser ModuleLoader
      let registeredId = "";
      let loadedModule: {
        name: string;
        apply: (ctx: Record<string, unknown>) => void;
      } | null = null;

      (domWindow as unknown as Record<string, unknown>).__ModuleLoader__ = {
        load(spec: { id: string; factory: (req: (id: string) => unknown) => unknown }) {
          registeredId = spec.id;
          loadedModule = spec.factory((dep: string) => {
            if (dep === "react") return React;
            throw new Error(`Unexpected browser require("${dep}")`);
          }) as typeof loadedModule;
        },
      };

      // Evaluate dist/client.js in the simulated window context
      const runner = new Function("window", bundleSource);
      runner(domWindow);

      expect(registeredId).toBe("dsh-plugin-agent-remote");
      expect(loadedModule).toBeTruthy();

      const { api, calls } = createMockRpcApi({
        settings: {
          binaryPath: "/opt/agent-remote",
          binaryVersion: "0.1.0",
          localServer: {
            enabled: false,
            baseIp: "127.0.0.1",
            sshPort: 2222,
            webPort: 3000,
            exposeLocalRuntime: true,
            localTools: "client",
            preferSandboxPlacement: true,
          },
          remoteServers: [
            {
              id: "gpu-1",
              name: "GPU Box",
              enabled: true,
              host: "gpu.internal:2222",
              username: "dev",
              authMode: "password",
              fingerprint: "SHA256:oldfp",
              tools: "client",
              placement: "outside",
              agents: [
                {
                  id: "claude",
                  name: "Claude Code",
                  via: "executable",
                  version: "2.0.0",
                  agentPlacement: ["outside"],
                },
              ],
              fingerprintMismatch: {
                expected: "SHA256:oldfp",
                observed: "SHA256:newfp",
              },
            },
          ],
        },
        binary: {
          state: "ready",
          binaryPath: "/opt/agent-remote",
          version: "0.1.0",
          source: "custom",
          downloadedBytes: 100,
          totalBytes: 100,
          percent: 100,
          error: null,
        },
        localServer: {
          status: "stopped",
          pid: null,
          webUrl: null,
          sshAddress: null,
          sshFingerprint: null,
          initialAdminPassword: "secret-first-password",
          error: null,
          agents: [
            {
              id: "claude",
              name: "Claude Code",
              via: "executable",
              version: "2.0.0",
              agentPlacement: ["outside"],
            },
          ],
          sandboxAvailable: true,
        },
        acpAdapterInstalled: false,
        syncedEntryIds: ["ar-local-claude", "ar-gpu-1-claude"],
      });

      // Register plugin into mock DSH client context and capture `plugins.item` slot
      let slotEntry: {
        id: string;
        component: React.ComponentType<Record<string, unknown>>;
      } | null = null;

      loadedModule!.apply({
        locale: {
          current: "zh",
          define() {},
        },
        remote: {
          get(ns: string) {
            return ns === "agent-remote" ? api : undefined;
          },
        },
        settingsUi: {
          slot(slotName: string, entry: typeof slotEntry) {
            if (slotName === "plugins.item") {
              slotEntry = entry;
            }
          },
        },
      });

      expect(slotEntry).toBeTruthy();
      expect(slotEntry!.id).toBe("dsh-plugin-agent-remote");

      const { createRoot } = await import("react-dom/client");
      const SettingsComponent = slotEntry!.component;
      root = createRoot(container!);

      await act(async () => {
        root!.render(React.createElement(SettingsComponent, {}));
      });

      // 1. Verify gentle @zaimokuza/dsh-acp-adapter banner renders
      const banner = container!.querySelector('[data-testid="acp-adapter-missing-banner"]');
      expect(banner).toBeTruthy();
      expect(banner!.textContent).toContain("dsh plugin add @zaimokuza/dsh-acp-adapter");

      // 2. Verify binary status bar & local initial admin password & agent badge
      expect(
        container!.querySelector('[data-testid="binary-status-badge"]')?.textContent,
      ).toContain("就绪");
      expect(
        container!.querySelector('[data-testid="local-initial-password-box"]')?.textContent,
      ).toContain("secret-first-password");
      expect(
        container!.querySelector('[data-testid="local-agent-badges"]')?.textContent,
      ).toContain("Claude Code");

      // 3. Toggle local server accessible switch (role="switch", aria-checked)
      const localSwitch = container!.querySelector(
        '[data-testid="local-enabled-switch"]',
      ) as HTMLButtonElement;
      expect(localSwitch.getAttribute("role")).toBe("switch");
      expect(localSwitch.getAttribute("aria-checked")).toBe("false");

      await act(async () => {
        localSwitch.click();
      });
      expect(localSwitch.getAttribute("aria-checked")).toBe("true");
      expect(container!.querySelector('[data-testid="local-web-url"]')?.textContent).toContain(
        "http://127.0.0.1:3000",
      );

      // 4. Fingerprint mismatch prompt & explicit "Trust New Fingerprint" button
      expect(container!.querySelector('[data-testid="remote-mismatch-gpu-1"]')).toBeTruthy();
      const trustBtn = container!.querySelector(
        '[data-testid="remote-trust-btn-gpu-1"]',
      ) as HTMLButtonElement;
      await act(async () => {
        trustBtn.click();
      });
      expect(calls).toContain("probeRemoteServer:gpu-1:true");
      expect(container!.querySelector('[data-testid="remote-mismatch-gpu-1"]')).toBeNull();

      // 5. Open Add Remote Server modal and close it via Escape key
      const addBtn = container!.querySelector(
        '[data-testid="add-remote-server-btn"]',
      ) as HTMLButtonElement;
      await act(async () => {
        addBtn.click();
      });
      expect(container!.querySelector('[data-testid="remote-server-modal"]')).toBeTruthy();

      await act(async () => {
        domWindow!.dispatchEvent(new domWindow!.KeyboardEvent("keydown", { key: "Escape" }));
      });
      expect(container!.querySelector('[data-testid="remote-server-modal"]')).toBeNull();

      // 6. Delete remote card
      const deleteBtn = container!.querySelector(
        '[data-testid="remote-delete-gpu-1"]',
      ) as HTMLButtonElement;
      await act(async () => {
        deleteBtn.click();
      });
      expect(calls).toContain("deleteRemoteServer:gpu-1");
      expect(container!.querySelector('[data-testid="remote-card-gpu-1"]')).toBeNull();

      // Zero act(...) warnings!
      const actWarnings = consoleErrors.filter((msg) => msg.includes("act("));
      expect(actWarnings).toEqual([]);
    } finally {
      console.error = origError;
    }
  });
});
