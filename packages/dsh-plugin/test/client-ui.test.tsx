import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { Window } from "happy-dom";
import * as React from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import type {
  AgentRemoteRpcApi,
  PluginStateSnapshot,
  RemoteServerInput,
} from "../src/shared/types.ts";
import type { RemoteResult } from "../src/typert/contract.ts";

const PKG_DIR = path.resolve(import.meta.dirname, "..");
const CLIENT_BUNDLE_PATH = path.join(PKG_DIR, "dist/client.js");

beforeAll(() => {
  const requiredDistFiles = [
    path.join(PKG_DIR, "dist/index.js"),
    path.join(PKG_DIR, "dist/typert.host.js"),
    path.join(PKG_DIR, "dist/client.js"),
  ];
  if (requiredDistFiles.some((f) => !fs.existsSync(f))) {
    const proc = Bun.spawnSync(["bun", "run", "scripts/build.ts"], {
      cwd: PKG_DIR,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (proc.exitCode !== 0) {
      throw new Error(
        `dsh-plugin build failed (exit ${proc.exitCode}):\n${proc.stderr.toString("utf8")}`,
      );
    }
  }
});

let domWindow: Window | null = null;
let root: Root | null = null;
let container: HTMLDivElement | null = null;

function ok<T>(value: T): RemoteResult<T> {
  return { ok: true, value };
}

function createMockTypertRemoteNamespace(initial: PluginStateSnapshot) {
  let state: PluginStateSnapshot = structuredClone(initial);
  const calls: string[] = [];

  const namespace = {
    async getState(): Promise<RemoteResult<PluginStateSnapshot>> {
      calls.push("getState");
      return ok(structuredClone(state));
    },
    async setBinaryPath(binaryPath: string): Promise<RemoteResult<PluginStateSnapshot>> {
      calls.push(`setBinaryPath:${binaryPath}`);
      state = {
        ...state,
        settings: { ...state.settings, binaryPath },
        binary: { ...state.binary, binaryPath, state: "ready", source: "custom" },
      };
      return ok(structuredClone(state));
    },
    async ensureBinary(): Promise<RemoteResult<PluginStateSnapshot>> {
      calls.push("ensureBinary");
      state = {
        ...state,
        binary: { ...state.binary, state: "ready", percent: 100 },
      };
      return ok(structuredClone(state));
    },
    async updateLocalServer(
      patch: Parameters<AgentRemoteRpcApi["updateLocalServer"]>[0],
    ): Promise<RemoteResult<PluginStateSnapshot>> {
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
      return ok(structuredClone(state));
    },
    async probeLocalAgents(): Promise<RemoteResult<PluginStateSnapshot>> {
      calls.push("probeLocalAgents");
      return ok(structuredClone(state));
    },
    async saveRemoteServer(
      input: RemoteServerInput,
    ): Promise<RemoteResult<PluginStateSnapshot>> {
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
      return ok(structuredClone(state));
    },
    async deleteRemoteServer(id: string): Promise<RemoteResult<PluginStateSnapshot>> {
      calls.push(`deleteRemoteServer:${id}`);
      state = {
        ...state,
        settings: {
          ...state.settings,
          remoteServers: state.settings.remoteServers.filter((c) => c.id !== id),
        },
      };
      return ok(structuredClone(state));
    },
    async toggleRemoteServer(
      id: string,
      enabled: boolean,
    ): Promise<RemoteResult<PluginStateSnapshot>> {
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
      return ok(structuredClone(state));
    },
    async probeRemoteServer(
      id: string,
      opts?: { trustNewFingerprint?: boolean },
    ): Promise<RemoteResult<PluginStateSnapshot>> {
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
      return ok(structuredClone(state));
    },
  };

  return { namespace, calls };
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

describe("dist/client.js ModuleLoader bundle & real DSH Client contracts", () => {
  it("loads dist/client.js with ONLY require('react'), mounts Typert remote + ctx.slots + ctx.locale + Cordis ctx.effect, distinguishes summary vs page view, and handles interactions without act() warnings", async () => {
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

    const consoleErrors: string[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => {
      consoleErrors.push(args.map(String).join(" "));
    };

    try {
      let registeredId = "";
      let loadedModule: {
        name: string;
        inject: string[];
        apply: (ctx: Record<string, unknown>) => Promise<() => Promise<void>>;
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

      const runner = new Function("window", bundleSource);
      runner(domWindow);

      expect(registeredId).toBe("dsh-plugin-agent-remote");
      expect(loadedModule).toBeTruthy();
      // Cordis service names, NOT npm package names
      expect(loadedModule!.inject).toEqual(["remote", "slots", "locale"]);

      const { namespace, calls } = createMockTypertRemoteNamespace({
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

      // Mock REAL DSH Client services: ctx.remote ($mount), ctx.slots (inject + register), ctx.locale (register/getLocale/subscribe), ctx.effect (immediate setup!)
      let remoteMounted = false;
      let remoteDisposed = false;
      const registeredLocaleDicts: Array<{ ns: string; locale: string; dict: Record<string, string> }> = [];
      let activeLocale = "zh";
      const localeSubscribers = new Set<() => void>();
      const activeSlots = new Map<
        string,
        { options: Record<string, unknown>; component: React.ComponentType<Record<string, unknown>> }
      >();
      const effectCleanups: Array<() => void | Promise<void>> = [];

      let remoteNamespaceService: unknown;
      const remoteObj = new Proxy(
        {
          async $mount(descriptor: { package: string; descriptors: unknown[] }) {
            expect(descriptor.package).toBe("dsh-plugin-agent-remote");
            expect(descriptor.descriptors.length).toBe(9);
            remoteMounted = true;
            remoteNamespaceService = namespace;
            return async () => {
              remoteDisposed = true;
              remoteNamespaceService = undefined;
            };
          },
        } as Record<string, unknown>,
        {
          get(target, prop, receiver) {
            if (prop === "agentRemote") {
              throw new Error('cannot get property "remote.agentRemote" without inject');
            }
            return Reflect.get(target, prop, receiver);
          },
          has(target, prop) {
            if (prop === "agentRemote") return false;
            return Reflect.has(target, prop);
          },
          getOwnPropertyDescriptor(target, prop) {
            if (prop === "agentRemote") return undefined;
            return Reflect.getOwnPropertyDescriptor(target, prop);
          },
        },
      );

      const applyCleanup = await loadedModule!.apply({
        get(name: string) {
          return name === "remote.agentRemote" ? remoteNamespaceService : undefined;
        },
        locale: {
          register(ns: string, locale: string, dict: Record<string, string>) {
            registeredLocaleDicts.push({ ns, locale, dict });
            // Verify flat dictionary (all values are strings)
            for (const val of Object.values(dict)) {
              expect(typeof val).toBe("string");
            }
            return () => {};
          },
          getLocale() {
            return { active: activeLocale, locales: ["en", "zh"], revision: 1 };
          },
          subscribe(listener: () => void) {
            localeSubscribers.add(listener);
            return () => localeSubscribers.delete(listener);
          },
        },
        remote: remoteObj,
        slots: {
          inject(slotName: string, factory: () => (() => void) | void) {
            const dispose = factory();
            return () => {
              dispose?.();
              activeSlots.delete(slotName);
            };
          },
          register(
            options: Record<string, unknown>,
            component: React.ComponentType<Record<string, unknown>>,
          ) {
            const name = String(options.name);
            activeSlots.set(name, { options, component });
            return () => {
              activeSlots.delete(name);
            };
          },
        },
        effect(setup: () => (() => void | Promise<void>) | void) {
          // Real Cordis semantics: execute setup immediately, save returned cleanup for unload!
          const cleanup = setup();
          if (typeof cleanup === "function") {
            effectCleanups.push(cleanup);
          }
        },
      });

      expect(remoteMounted).toBe(true);
      expect(remoteDisposed).toBe(false);
      expect(registeredLocaleDicts.map((d) => d.locale).sort()).toEqual(["en", "zh"]);

      // Only `plugins.bundle.config` is registered (`plugins.item` is reserved for official built-in items)
      expect(activeSlots.has("plugins.bundle.config")).toBe(true);
      expect(activeSlots.has("plugins.item")).toBe(false);
      expect(activeSlots.get("plugins.bundle.config")!.options.key).toBe(
        "dsh-plugin-agent-remote",
      );

      const { createRoot } = await import("react-dom/client");
      const SlotComponent = activeSlots.get("plugins.bundle.config")!.component;
      root = createRoot(container!);

      // 1. `view: "summary"` renders ONLY single-line description — NOT full settings form!
      await act(async () => {
        root!.render(React.createElement(SlotComponent, { view: "summary" }));
      });
      expect(container!.querySelector('[data-testid="agent-remote-summary"]')).toBeTruthy();
      expect(container!.querySelector('[data-testid="agent-remote-settings"]')).toBeNull();

      // 2. `view: "page"` renders full settings page & unwraps RemoteResult<T>
      await act(async () => {
        root!.render(React.createElement(SlotComponent, { view: "page" }));
      });

      const banner = container!.querySelector('[data-testid="acp-adapter-missing-banner"]');
      expect(banner).toBeTruthy();
      expect(banner!.textContent).toContain("dsh plugin add @zaimokuza/dsh-acp-adapter");
      expect(
        container!.querySelector('[data-testid="binary-status-badge"]')?.textContent,
      ).toContain("就绪");

      // 3. Dynamic locale switch via ctx.locale.subscribe ("zh" -> "en")
      await act(async () => {
        activeLocale = "en";
        for (const fn of localeSubscribers) fn();
      });
      expect(
        container!.querySelector('[data-testid="binary-status-badge"]')?.textContent,
      ).toContain("Ready");

      // 4. Toggle local server accessible switch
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

      // 5. Fingerprint mismatch prompt & explicit Trust New Fingerprint
      expect(container!.querySelector('[data-testid="remote-mismatch-gpu-1"]')).toBeTruthy();
      const trustBtn = container!.querySelector(
        '[data-testid="remote-trust-btn-gpu-1"]',
      ) as HTMLButtonElement;
      await act(async () => {
        trustBtn.click();
      });
      expect(calls).toContain("probeRemoteServer:gpu-1:true");
      expect(container!.querySelector('[data-testid="remote-mismatch-gpu-1"]')).toBeNull();

      // 6. Open Add Remote Server modal and close via Escape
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

      // 7. Delete remote card
      const deleteBtn = container!.querySelector(
        '[data-testid="remote-delete-gpu-1"]',
      ) as HTMLButtonElement;
      await act(async () => {
        deleteBtn.click();
      });
      expect(calls).toContain("deleteRemoteServer:gpu-1");
      expect(container!.querySelector('[data-testid="remote-card-gpu-1"]')).toBeNull();

      // 8. Unload via returned cleanup disposes slots + Typert remote
      await applyCleanup();
      expect(activeSlots.size).toBe(0);
      expect(remoteDisposed).toBe(true);

      // Zero act(...) warnings!
      const actWarnings = consoleErrors.filter((msg) => msg.includes("act("));
      expect(actWarnings).toEqual([]);
    } finally {
      console.error = origError;
    }
  });
});
