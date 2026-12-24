import * as fs from "node:fs";
import * as path from "node:path";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  mock,
} from "bun:test";
import { Window } from "happy-dom";
import * as React from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import type {
  AgentRemoteRpcApi,
  DshRemoteDeviceInfo,
  PluginStateSnapshot,
  RemoteServerInput,
  SessionSandboxState,
  UpdateSessionSandboxInput,
} from "../src/shared/types.ts";
import type { RemoteResult } from "../src/typert/contract.ts";

const PKG_DIR = path.resolve(import.meta.dirname, "..");
const CLIENT_BUNDLE_PATH = path.join(PKG_DIR, "dist/client.js");

function createMockDshPrimitives() {
  const Button = React.forwardRef<
    HTMLButtonElement,
    {
      variant?: string;
      size?: string;
      icon?: React.ReactNode;
      children?: React.ReactNode;
    } & React.ButtonHTMLAttributes<HTMLButtonElement>
  >(({ variant = "ghost", size = "md", icon, children, ...rest }, ref) =>
    React.createElement(
      "button",
      {
        ref,
        "data-dsh-primitive": "Button",
        "data-variant": variant,
        "data-size": size,
        ...rest,
      },
      icon,
      children,
    ),
  );
  Button.displayName = "MockDshButton";

  function Switch({
    checked,
    onChange,
    label,
    disabled,
    title,
    className,
  }: {
    checked: boolean;
    onChange: (next: boolean) => void;
    label: string;
    disabled?: boolean;
    title?: string;
    className?: string;
  }) {
    return React.createElement("button", {
      type: "button",
      role: "switch",
      "aria-checked": checked,
      "aria-label": label,
      "data-dsh-primitive": "Switch",
      disabled,
      title,
      className,
      onClick: () => onChange(!checked),
    });
  }

  const Input = React.forwardRef<
    HTMLInputElement,
    {
      icon?: React.ReactNode;
    } & React.InputHTMLAttributes<HTMLInputElement>
  >(({ icon, ...rest }, ref) =>
    React.createElement(
      "span",
      { "data-dsh-primitive": "Input" },
      icon,
      React.createElement("input", { ref, ...rest }),
    ),
  );
  Input.displayName = "MockDshInput";

  function SegmentedControl<Value extends string>({
    id,
    value,
    options,
    onChange,
    label,
    disabled,
    className,
  }: {
    id: string;
    value: Value;
    options: readonly {
      value: Value;
      label: string;
      disabled?: boolean;
      title?: string;
    }[];
    onChange: (next: Value) => void;
    label: string;
    disabled?: boolean;
    className?: string;
  }) {
    return React.createElement(
      "div",
      {
        role: "tablist",
        "aria-label": label,
        "data-dsh-primitive": "SegmentedControl",
        className,
      },
      options.map((opt) =>
        React.createElement(
          "button",
          {
            key: opt.value,
            id: `${id}-${opt.value}`,
            type: "button",
            role: "tab",
            "aria-selected": value === opt.value,
            disabled: disabled || opt.disabled,
            title: opt.title,
            onClick: () => {
              if (opt.value !== value) onChange(opt.value);
            },
          },
          opt.label,
        ),
      ),
    );
  }

  function Tag({
    tone = "outline",
    className,
    children,
  }: {
    tone?: string;
    className?: string;
    children?: React.ReactNode;
  }) {
    return React.createElement(
      "span",
      {
        "data-dsh-primitive": "Tag",
        "data-tone": tone,
        className,
      },
      children,
    );
  }

  function Modal({
    open,
    onClose,
    title,
    closeLabel,
    description,
    children,
    footer,
  }: {
    open: boolean;
    onClose: () => void;
    title: string;
    closeLabel?: string;
    description?: string;
    children?: React.ReactNode;
    footer?: React.ReactNode;
  }) {
    React.useEffect(() => {
      if (!open) return;
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.key === "Escape") {
          event.preventDefault();
          onClose();
        }
      };
      window.addEventListener("keydown", onKeyDown);
      return () => window.removeEventListener("keydown", onKeyDown);
    }, [open, onClose]);

    if (!open) return null;
    return React.createElement(
      "div",
      {
        role: "dialog",
        "aria-modal": "true",
        "aria-label": title,
        "data-dsh-primitive": "Modal",
      },
      React.createElement(
        "div",
        null,
        React.createElement("h3", null, title),
        description ? React.createElement("p", null, description) : null,
        closeLabel
          ? React.createElement(
              "button",
              { type: "button", "aria-label": closeLabel, onClick: onClose },
              closeLabel,
            )
          : null,
      ),
      children,
      footer,
    );
  }

  function StateDot({
    state,
    size,
    className,
    appearance,
  }: {
    state: string;
    size?: number;
    className?: string;
    appearance?: string;
  }) {
    return React.createElement("span", {
      "aria-hidden": "true",
      "data-dsh-primitive": "StateDot",
      "data-state": state,
      "data-size": size,
      "data-appearance": appearance,
      className,
    });
  }

  /**
   * Strict mock of real `@deepseek-ai/dsh-client-ui-primitives/client` controlled `<Menu>`:
   * accepts `open`, `onClose`, `anchor`, `items`, `selectedIds`, `onSelect`, `portal`, `side`, `align`.
   */
  function Menu({
    open,
    onClose,
    anchor,
    items,
    selectedIds,
    onSelect,
  }: {
    open: boolean;
    onClose: () => void;
    anchor: React.ReactNode;
    items: readonly (
      | {
          id: string;
          label: React.ReactNode;
          icon?: React.ReactNode;
          disabled?: boolean;
          danger?: boolean;
        }
      | { type: "separator"; id: string }
      | { type: "label"; id: string; text: string }
    )[];
    selectedIds?: readonly string[];
    onSelect?: (id: string) => void;
    portal?: boolean;
    side?: "top" | "bottom";
    align?: "start" | "end";
  }) {
    if (anchor === undefined) {
      throw new Error("Real DSH Menu requires `anchor` prop (no `trigger` prop)");
    }
    const selectedSet = new Set(selectedIds ?? []);
    return React.createElement(
      "div",
      { "data-dsh-primitive": "Menu", "data-open": open ? "true" : "false" },
      anchor,
      open
        ? React.createElement(
            "div",
            { role: "menu", "data-testid": "mock-menu-content" },
            items.map((item) => {
              if ("kind" in item || "key" in item) {
                throw new Error("Real DSH MenuEntry does not use `kind` or `key`");
              }
              if ("type" in item && item.type === "separator") {
                return React.createElement("hr", { key: item.id });
              }
              if ("type" in item && item.type === "label") {
                return React.createElement(
                  "div",
                  { key: item.id, "data-menu-label": "true" },
                  item.text,
                );
              }
              return React.createElement(
                "button",
                {
                  key: item.id,
                  type: "button",
                  role: "menuitem",
                  "data-menu-id": item.id,
                  "data-selected": selectedSet.has(item.id) ? "true" : "false",
                  disabled: item.disabled,
                  onClick: () => {
                    if (item.disabled) return;
                    onSelect?.(item.id);
                    onClose();
                  },
                },
                item.label,
              );
            }),
          )
        : null,
    );
  }

  const makeMockIcon = (iconName: string) =>
    function MockIcon({ size = 14 }: { size?: number | string }) {
      return React.createElement("svg", {
        "data-dsh-icon": iconName,
        width: size,
        height: size,
      });
    };

  return {
    Button,
    Switch,
    Input,
    SegmentedControl,
    Tag,
    Modal,
    StateDot,
    Menu,
    IconChevronDownOutlineRegular: makeMockIcon("ChevronDown"),
    IconGlobeOutlineRegular: makeMockIcon("Globe"),
    IconCopyOutlineRegular: makeMockIcon("Copy"),
    IconLinkOutlineRegular: makeMockIcon("Link"),
    IconCheckOutlineRegular: makeMockIcon("Check"),
    IconShieldOutlineRegular: makeMockIcon("Shield"),
  };
}

const mockDshPrimitives = createMockDshPrimitives();

mock.module("@deepseek-ai/dsh-client-ui-primitives/client", () => mockDshPrimitives);

beforeAll(() => {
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
  const sessionSandboxes = new Map<string, SessionSandboxState>();

  const getOrCreateSandbox = (sessionId: string): SessionSandboxState => {
    let s = sessionSandboxes.get(sessionId);
    if (!s) {
      s = {
        sessionId,
        enabled: false,
        networkMode: "none",
        effectiveNetworkMode: "none",
        workspacePath: "/workspace/demo",
        workerStatus: "idle",
        workerError: null,
        backend: "bubblewrap",
        canEnforceNoneNetwork: true,
        canEnforcePublicOnlyNetwork: Boolean(
          state.sandboxCapabilities?.canEnforcePublicOnlyNetwork,
        ),
        publicOnlyUnavailableReason:
          state.sandboxCapabilities?.publicOnlyUnavailableReason ??
          "slirp4netns is required",
        auditEvents: [
          {
            id: "ev-1",
            timestamp: new Date().toISOString(),
            tool: "sandbox_bash",
            summary: "ls -la",
            durationMs: 14,
            status: "ok",
          },
        ],
        updatedAt: new Date().toISOString(),
      };
      sessionSandboxes.set(sessionId, s);
    }
    return s;
  };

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
        ...(input.transport ? { transport: input.transport } : {}),
        host: input.host,
        ...(input.dshRemoteDeviceId
          ? { dshRemoteDeviceId: input.dshRemoteDeviceId }
          : {}),
        ...(input.dshRemoteWebPort !== undefined
          ? { dshRemoteWebPort: input.dshRemoteWebPort }
          : {}),
        username: input.username,
        authMode: input.authMode,
        ...(input.fingerprint ? { fingerprint: input.fingerprint } : {}),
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
    async allowLocalPortInDshRemote(): Promise<RemoteResult<PluginStateSnapshot>> {
      calls.push("allowLocalPortInDshRemote");
      state = {
        ...state,
        dshRemoteHost: {
          ...state.dshRemoteHost,
          loopbackPortAllowed: true,
        },
      };
      return ok(structuredClone(state));
    },
    async listDshRemoteDevices(): Promise<RemoteResult<DshRemoteDeviceInfo[]>> {
      calls.push("listDshRemoteDevices");
      return ok([
        {
          id: "dev-p2p-1",
          name: "Office GPU",
          online: true,
          platform: "linux",
          allowedPorts: [3000, 3100],
        },
      ]);
    },
    async installAcpAdapter(): Promise<RemoteResult<PluginStateSnapshot>> {
      calls.push("installAcpAdapter");
      state = {
        ...state,
        acpAdapterInstalled: true,
      };
      return ok(structuredClone(state));
    },
    async getSessionSandbox(
      sessionId: string,
    ): Promise<RemoteResult<SessionSandboxState>> {
      calls.push(`getSessionSandbox:${sessionId}`);
      return ok(structuredClone(getOrCreateSandbox(sessionId)));
    },
    async setSessionSandbox(
      sessionId: string,
      patch: UpdateSessionSandboxInput,
    ): Promise<RemoteResult<SessionSandboxState>> {
      calls.push(`setSessionSandbox:${sessionId}:${JSON.stringify(patch)}`);
      const cur = getOrCreateSandbox(sessionId);
      const nextMode = patch.networkMode ?? cur.networkMode;
      const effectiveMode =
        nextMode === "public-only" && !cur.canEnforcePublicOnlyNetwork
          ? "none"
          : nextMode;
      const next: SessionSandboxState = {
        ...cur,
        enabled: patch.enabled ?? cur.enabled,
        networkMode: nextMode,
        effectiveNetworkMode: effectiveMode,
        updatedAt: new Date().toISOString(),
      };
      sessionSandboxes.set(sessionId, next);
      return ok(structuredClone(next));
    },
    async clearSessionSandboxAudit(
      sessionId: string,
    ): Promise<RemoteResult<SessionSandboxState>> {
      calls.push(`clearSessionSandboxAudit:${sessionId}`);
      const cur = getOrCreateSandbox(sessionId);
      const next: SessionSandboxState = {
        ...cur,
        auditEvents: [],
        updatedAt: new Date().toISOString(),
      };
      sessionSandboxes.set(sessionId, next);
      return ok(structuredClone(next));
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

function setInputValue(input: HTMLInputElement, value: string): void {
  const nativeSetter = Object.getOwnPropertyDescriptor(
    domWindow!.HTMLInputElement.prototype,
    "value",
  )?.set;
  if (nativeSetter) {
    nativeSetter.call(input, value);
  } else {
    input.value = value;
  }
  input.dispatchEvent(
    new domWindow!.Event("input", { bubbles: true }) as unknown as Event,
  );
  input.dispatchEvent(
    new domWindow!.Event("change", { bubbles: true }) as unknown as Event,
  );
}

describe("dist/client.js ModuleLoader bundle & native DSH UI contracts", () => {
  it("loads dist/client.js with ONLY react + dsh-client-ui-primitives/client, zero fabricated tokens or light hex fallbacks, and enforces progressive disclosure", async () => {
    expect(fs.existsSync(CLIENT_BUNDLE_PATH)).toBe(true);
    const bundleSource = fs.readFileSync(CLIENT_BUNDLE_PATH, "utf8");

    // Static guard 1: ONLY require("react") and require("@deepseek-ai/dsh-client-ui-primitives/client")
    const allowedRequires = new Set([
      "react",
      "@deepseek-ai/dsh-client-ui-primitives/client",
    ]);
    const requires = [
      ...bundleSource.matchAll(/\brequire\s*\(\s*["']([^"']+)["']\s*\)/g),
    ].map((m) => m[1]!);
    expect(requires.length).toBeGreaterThan(0);
    for (const spec of requires) {
      expect(allowedRequires.has(spec)).toBe(true);
    }
    expect(requires).toContain("react");
    expect(requires).toContain("@deepseek-ai/dsh-client-ui-primitives/client");

    // Static guard 2: zero fabricated DSH CSS variables and zero hardcoded light hex colors
    expect(bundleSource).not.toContain("--dsw-alias-bg-surface");
    expect(bundleSource).not.toContain("--dsw-alias-text-primary");
    expect(bundleSource).not.toContain("--dsw-alias-text-on-brand");
    expect(bundleSource).not.toMatch(/#(?:fff|ffffff|f8fafc|0f172a)\b/i);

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
            if (dep === "@deepseek-ai/dsh-client-ui-primitives/client") {
              return mockDshPrimitives;
            }
            throw new Error(`Unexpected browser require("${dep}")`);
          }) as typeof loadedModule;
        },
      };

      const runner = new Function("window", bundleSource);
      runner(domWindow);

      expect(registeredId).toBe("dsh-plugin-agent-remote");
      expect(loadedModule).toBeTruthy();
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
            exposeLocalRuntime: false,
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
          sshFingerprint: "SHA256:localgatewayfp",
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
        dshRemoteHost: {
          installed: true,
          loopbackPortAllowed: false,
        },
        dshRemoteClient: {
          available: true,
        },
        networkInterfaces: [
          {
            address: "127.0.0.1",
            label: "127.0.0.1",
            interfaceName: "lo",
            kind: "loopback",
          },
          {
            address: "0.0.0.0",
            label: "0.0.0.0",
            interfaceName: "any",
            kind: "any",
          },
          {
            address: "100.100.10.20",
            label: "Tailscale (100.100.10.20 · my-box.ts.net)",
            interfaceName: "tailscale0",
            kind: "tailscale",
            dnsName: "my-box.ts.net",
          },
          {
            address: "192.168.1.88",
            label: "eth0 (192.168.1.88)",
            interfaceName: "eth0",
            kind: "lan",
          },
        ],
        sandboxCapabilities: {
          canEnforceNoneNetwork: true,
          canEnforcePublicOnlyNetwork: false,
          backends: [{ backend: "bubblewrap" }],
          publicOnlyUnavailableReason: "slirp4netns is required",
        },
      });

      let remoteMounted = false;
      let remoteDisposed = false;
      const registeredLocaleDicts: Array<{
        ns: string;
        locale: string;
        dict: Record<string, string>;
      }> = [];
      let activeLocale = "zh";
      const localeSubscribers = new Set<() => void>();
      const activeSlots = new Map<
        string,
        {
          options: Record<string, unknown>;
          component: React.ComponentType<Record<string, unknown>>;
        }
      >();
      const effectCleanups: Array<() => void | Promise<void>> = [];

      let remoteNamespaceService: unknown;
      const remoteObj = new Proxy(
        {
          async $mount(descriptor: { package: string; descriptors: unknown[] }) {
            expect(descriptor.package).toBe("dsh-plugin-agent-remote");
            expect(descriptor.descriptors.length).toBe(15);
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

      const openedSidebarTabs: Array<{ kind: string; target?: unknown }> = [];
      const registeredSidebarTabs: Array<Record<string, unknown>> = [];
      const copiedClipboard: string[] = [];
      let clipboardReadValue = "";
      let injectCalledForSidebarTabs = false;
      Object.defineProperty(domWindow!.navigator, "clipboard", {
        configurable: true,
        value: {
          async writeText(text: string) {
            copiedClipboard.push(text);
          },
          async readText() {
            return clipboardReadValue;
          },
        },
      });

      const mockSidebarRightTabs = {
        register(tab: Record<string, unknown>) {
          registeredSidebarTabs.push(tab);
          return () => {
            const idx = registeredSidebarTabs.indexOf(tab);
            if (idx >= 0) registeredSidebarTabs.splice(idx, 1);
          };
        },
      };

      const applyCleanup = await loadedModule!.apply({
        get(name: string) {
          if (name === "remote.agentRemote") return remoteNamespaceService;
          if (name === "sidebarRight") {
            return {
              commandTarget() {
                return { paneId: "right-pane-1" };
              },
              openTabFromTarget(kind: string, target: unknown) {
                openedSidebarTabs.push({ kind, target });
              },
              openTab(kind: string) {
                openedSidebarTabs.push({ kind });
              },
            };
          }
          if (name === "sidebarRightTabs") {
            return mockSidebarRightTabs;
          }
          return undefined;
        },
        inject(deps: readonly string[], cb: (subCtx: Record<string, unknown>) => (() => void) | void) {
          if (deps.includes("sidebarRightTabs")) {
            injectCalledForSidebarTabs = true;
            return cb({
              get(name: string) {
                return name === "sidebarRightTabs" ? mockSidebarRightTabs : undefined;
              },
            });
          }
          return undefined;
        },
        locale: {
          register(ns: string, locale: string, dict: Record<string, string>) {
            registeredLocaleDicts.push({ ns, locale, dict });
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
          const cleanup = setup();
          if (typeof cleanup === "function") {
            effectCleanups.push(cleanup);
          }
        },
      });

      expect(remoteMounted).toBe(true);
      expect(remoteDisposed).toBe(false);
      expect(registeredLocaleDicts.map((d) => d.locale).sort()).toEqual(["en", "zh"]);
      expect(activeSlots.has("plugins.bundle.config")).toBe(true);
      expect(activeSlots.has("conversation.input.left")).toBe(true);
      expect(activeSlots.has("sidebar.right.pane.tab")).toBe(true);
      expect(activeSlots.has("plugins.item")).toBe(false);

      // Strict DSH slot registration contracts:
      // 1) conversation.input.left is a `list` slot -> requires `id` (NOT `key`)
      expect(activeSlots.get("conversation.input.left")!.options).toEqual({
        name: "conversation.input.left",
        id: "dsh-plugin-agent-remote#sandbox-pill",
        order: 50,
      });
      // 2) sidebar.right.pane.tab is a `keyed` slot -> `key === tabDef.id`, NO extra `kind`
      expect(activeSlots.get("sidebar.right.pane.tab")!.options).toEqual({
        name: "sidebar.right.pane.tab",
        key: "dsh-plugin-agent-remote#sandbox",
      });
      expect(injectCalledForSidebarTabs).toBe(true);
      expect(registeredSidebarTabs).toHaveLength(1);
      expect(registeredSidebarTabs[0]?.id).toBe("dsh-plugin-agent-remote#sandbox");
      expect(registeredSidebarTabs[0]?.kind).toBe("agent-remote-sandbox");
      const guide = (
        registeredSidebarTabs[0]?.guide as Array<{
          icon?: React.ComponentType<{ size?: number }>;
          title?: () => string;
          description?: () => string;
        }>
      )?.[0];
      expect(typeof guide?.icon).toBe("function");
      expect(guide?.icon).toBe(mockDshPrimitives.IconShieldOutlineRegular);
      expect(guide?.title?.()).toBe("沙盒");
      expect(guide?.description?.()).toBe("隔离当前会话的文件读写与命令执行");
      expect(React.createElement(guide!.icon!, { size: 26 })).toBeTruthy();

      const { createRoot } = await import("react-dom/client");
      const SlotComponent = activeSlots.get("plugins.bundle.config")!.component;
      root = createRoot(container!);

      // 1. `view: "summary"` renders ONLY single-line description
      await act(async () => {
        root!.render(React.createElement(SlotComponent, { view: "summary" }));
      });
      expect(container!.querySelector('[data-testid="agent-remote-summary"]')).toBeTruthy();
      expect(container!.querySelector('[data-testid="agent-remote-settings"]')).toBeNull();

      // 2. `view: "page"` renders refactored progressive-disclosure layout
      await act(async () => {
        root!.render(React.createElement(SlotComponent, { view: "page" }));
      });

      const banner = container!.querySelector('[data-testid="acp-adapter-missing-banner"]');
      expect(banner).toBeTruthy();
      expect(banner!.textContent).toContain("dsh plugin add @zaimokuza/dsh-acp-adapter");
      const installAcpBtn = container!.querySelector(
        '[data-testid="install-acp-adapter-btn"]',
      ) as HTMLButtonElement;
      expect(installAcpBtn).toBeTruthy();
      await act(async () => {
        installAcpBtn.click();
      });
      expect(calls).toContain("installAcpAdapter");
      expect(container!.querySelector('[data-testid="acp-adapter-missing-banner"]')).toBeNull();

      // Binary is ready -> no top alert bar, and footer details collapsed by default
      expect(container!.querySelector('[data-testid="binary-alert-bar"]')).toBeNull();
      expect(container!.querySelector('[data-testid="binary-details"]')).toBeNull();
      expect(
        container!.querySelector('[data-testid="binary-status-summary"]')?.textContent,
      ).toContain("就绪");

      // Expand binary footer row -> reveals custom path input & recheck button
      const binaryExpandBtn = container!.querySelector(
        '[data-testid="binary-expand-btn"]',
      ) as HTMLButtonElement;
      await act(async () => {
        binaryExpandBtn.click();
      });
      expect(container!.querySelector('[data-testid="binary-details"]')).toBeTruthy();
      expect(container!.querySelector('[data-testid="binary-resolved-path"]')?.textContent).toBe(
        "/opt/agent-remote",
      );

      // 3. Dynamic locale switch ("zh" -> "en")
      await act(async () => {
        activeLocale = "en";
        for (const fn of localeSubscribers) fn();
      });
      expect(
        container!.querySelector('[data-testid="binary-status-summary"]')?.textContent,
      ).toContain("Ready");

      // 4. Local Shared Gateway: collapsed when OFF, expands IP/ports/P2P when ON
      expect(container!.querySelector('[data-testid="local-gateway-details"]')).toBeNull();
      expect(container!.querySelector('[data-testid="local-ip-input"]')).toBeNull();
      expect(container!.querySelector('[data-testid="local-web-url"]')).toBeNull();

      const localSwitch = container!.querySelector(
        '[data-testid="local-enabled-switch"] button[role="switch"]',
      ) as HTMLButtonElement;
      expect(localSwitch.getAttribute("aria-checked")).toBe("false");

      await act(async () => {
        localSwitch.click();
      });
      expect(localSwitch.getAttribute("aria-checked")).toBe("true");
      expect(container!.querySelector('[data-testid="local-gateway-details"]')).toBeTruthy();
      expect(container!.querySelector('[data-testid="local-web-url"]')).toBeTruthy();
      // Bind interface selector includes Tailscale & LAN options
      const ipSelect = container!.querySelector(
        '[data-testid="local-ip-select"]',
      ) as HTMLSelectElement;
      expect(ipSelect).toBeTruthy();
      expect(ipSelect.textContent).toContain("100.100.10.20");
      expect(ipSelect.textContent).toContain("192.168.1.88");

      // Copy share link button works on running gateway
      const copyShareBtn = container!.querySelector(
        '[data-testid="copy-share-link-btn"]',
      ) as HTMLButtonElement;
      expect(copyShareBtn).toBeTruthy();
      await act(async () => {
        copyShareBtn.click();
      });
      expect(copiedClipboard.at(-1)).toBe(
        "agent-remote://admin@127.0.0.1:2222?fp=SHA256%3Alocalgatewayfp",
      );

      // Apply ports button hidden until draft differs
      expect(container!.querySelector('[data-testid="local-apply-ports-btn"]')).toBeNull();

      const webPortInput = container!.querySelector(
        '[data-testid="local-web-port-input"]',
      ) as HTMLInputElement;
      await act(async () => {
        setInputValue(webPortInput, "3100");
      });
      const applyPortsBtn = container!.querySelector(
        '[data-testid="local-apply-ports-btn"]',
      ) as HTMLButtonElement;
      expect(applyPortsBtn).toBeTruthy();
      await act(async () => {
        applyPortsBtn.click();
      });
      expect(calls).toContain(
        'updateLocalServer:{"baseIp":"127.0.0.1","sshPort":2222,"webPort":3100}',
      );

      // Host one-click allowLocalPortInDshRemote button inside expanded gateway card
      const allowPortBtn = container!.querySelector(
        '[data-testid="dsh-remote-allow-port-btn"]',
      ) as HTMLButtonElement;
      expect(allowPortBtn).toBeTruthy();
      await act(async () => {
        allowPortBtn.click();
      });
      expect(calls).toContain("allowLocalPortInDshRemote");
      expect(
        container!.querySelector('[data-testid="dsh-remote-port-allowed-badge"]'),
      ).toBeTruthy();

      // 5. Local Sandboxed Runtime: collapsed when OFF, expands & auto-saves on change when ON
      expect(container!.querySelector('[data-testid="local-runtime-details"]')).toBeNull();
      const exposeSwitch = container!.querySelector(
        '[data-testid="local-expose-switch"] button[role="switch"]',
      ) as HTMLButtonElement;
      await act(async () => {
        exposeSwitch.click();
      });
      expect(container!.querySelector('[data-testid="local-runtime-details"]')).toBeTruthy();
      const localAgentTag = container!.querySelector(
        '[data-testid="local-agent-badges"] [data-dsh-primitive="Tag"]',
      );
      expect(localAgentTag?.getAttribute("data-tone")).toBe("outline");
      const toolsSandboxTab = container!.querySelector(
        "#ar-local-tools-sandbox",
      ) as HTMLButtonElement;
      expect(toolsSandboxTab).toBeTruthy();
      await act(async () => {
        toolsSandboxTab.click();
      });
      expect(calls).toContain('updateLocalServer:{"localTools":"sandbox"}');

      // 6. Fingerprint mismatch prompt & explicit Trust New Fingerprint
      expect(container!.querySelector('[data-testid="remote-mismatch-gpu-1"]')).toBeTruthy();
      const trustBtn = container!.querySelector(
        '[data-testid="remote-trust-btn-gpu-1"]',
      ) as HTMLButtonElement;
      await act(async () => {
        trustBtn.click();
      });
      expect(calls).toContain("probeRemoteServer:gpu-1:true");
      expect(container!.querySelector('[data-testid="remote-mismatch-gpu-1"]')).toBeNull();

      // 7. Add Remote Server native Modal: advanced options collapsed by default, P2P SegmentedControl & Escape close
      const addBtn = container!.querySelector(
        '[data-testid="add-remote-server-btn"]',
      ) as HTMLButtonElement;
      await act(async () => {
        addBtn.click();
      });
      expect(container!.querySelector('[data-dsh-primitive="Modal"]')).toBeTruthy();
      expect(container!.querySelector('[data-testid="remote-server-modal"]')).toBeTruthy();
      expect(container!.querySelector('[data-testid="remote-advanced-panel"]')).toBeNull();

      // Expand advanced options
      const advToggle = container!.querySelector(
        '[data-testid="remote-advanced-toggle"]',
      ) as HTMLButtonElement;
      await act(async () => {
        advToggle.click();
      });
      expect(container!.querySelector('[data-testid="remote-advanced-panel"]')).toBeTruthy();

      // Switch to P2P transport via SegmentedControl
      const p2pTab = container!.querySelector(
        "#ar-remote-transport-dsh-remote-p2p",
      ) as HTMLButtonElement;
      await act(async () => {
        p2pTab.click();
      });
      expect(calls).toContain("listDshRemoteDevices");
      const deviceSelect = container!.querySelector(
        '[data-testid="remote-select-dsh-device"]',
      ) as HTMLSelectElement;
      expect(deviceSelect.value).toBe("dev-p2p-1");

      const portChip3100 = container!.querySelector(
        '[data-testid="remote-port-chip-3100"]',
      ) as HTMLButtonElement;
      await act(async () => {
        portChip3100.click();
      });
      const portInput = container!.querySelector(
        '[data-testid="remote-input-dsh-web-port"]',
      ) as HTMLInputElement;
      expect(portInput.value).toBe("3100");

      const directTab = container!.querySelector(
        "#ar-remote-transport-direct",
      ) as HTMLButtonElement;
      await act(async () => {
        directTab.click();
      });
      const hostInput = container!.querySelector(
        '[data-testid="remote-input-host"]',
      ) as HTMLInputElement;
      expect(hostInput).toBeTruthy();

      // Paste agent-remote:// URI auto-fills host, username, name, and preset fingerprint
      clipboardReadValue =
        "agent-remote://alice@100.100.10.20:2222?fp=SHA256:pastedfp&name=Tailscale+GPU";
      const pasteBtn = container!.querySelector(
        '[data-testid="remote-paste-uri-btn"]',
      ) as HTMLButtonElement;
      await act(async () => {
        pasteBtn.click();
      });
      expect(hostInput.value).toBe("100.100.10.20:2222");
      const userInput = container!.querySelector(
        '[data-testid="remote-input-username"]',
      ) as HTMLInputElement;
      expect(userInput.value).toBe("alice");
      expect(
        container!.querySelector('[data-testid="remote-preset-fingerprint"]')?.textContent,
      ).toContain("SHA256:pastedfp");

      await act(async () => {
        domWindow!.dispatchEvent(
          new domWindow!.KeyboardEvent("keydown", { key: "Escape" }),
        );
      });
      expect(container!.querySelector('[data-testid="remote-server-modal"]')).toBeNull();

      // 8. Delete remote card
      const deleteBtn = container!.querySelector(
        '[data-testid="remote-delete-gpu-1"]',
      ) as HTMLButtonElement;
      await act(async () => {
        deleteBtn.click();
      });
      expect(calls).toContain("deleteRemoteServer:gpu-1");
      expect(container!.querySelector('[data-testid="remote-card-gpu-1"]')).toBeNull();

      // 9. Input Sandbox Pill (`conversation.input.left`) & Right Sidebar Sandbox Panel (`sidebar.right.pane.tab`)
      const SandboxPillSlot = activeSlots.get("conversation.input.left")!.component;
      const SidebarTabSlot = activeSlots.get("sidebar.right.pane.tab")!.component;

      await act(async () => {
        root!.render(
          React.createElement(
            "div",
            null,
            React.createElement(SandboxPillSlot, { sessionId: "sess-ui-1" }),
            React.createElement(SidebarTabSlot, {
              sessionId: "sess-ui-1",
              tab: { kind: "agent-remote-sandbox", sessionId: "sess-ui-1" },
            }),
          ),
        );
      });

      const pill = container!.querySelector('[data-testid="sandbox-pill"]') as HTMLElement;
      expect(pill).toBeTruthy();
      expect(pill.getAttribute("data-enabled")).toBe("false");
      expect(pill.style.borderRadius).toBe("var(--dsw-radius-sm, 6px)");
      expect(pill.style.background).toBe("transparent");
      expect(pill.style.color).toBe("var(--dsw-alias-label-secondary)");
      expect(pill.querySelector('[data-dsh-icon="Shield"]')).toBeTruthy();
      expect(pill.querySelector('[data-dsh-primitive="StateDot"]')).toBeNull();
      expect(pill.textContent?.trim()).toBe("Sandbox");

      // Click main button to toggle sandbox ON -> stays clean "Sandbox" with native business tokens
      const pillToggle = container!.querySelector(
        '[data-testid="sandbox-pill-toggle"]',
      ) as HTMLButtonElement;
      await act(async () => {
        pillToggle.click();
      });
      expect(pill.getAttribute("data-enabled")).toBe("true");
      expect(pill.style.color).toBe("var(--dsw-alias-state-business-primary)");
      expect(pill.style.background).toBe("var(--dsw-alias-state-business-tertiary)");
      expect(pill.querySelector('[data-dsh-primitive="StateDot"]')).toBeNull();
      expect(pill.textContent?.trim()).toBe("Sandbox");
      expect(pill.textContent).not.toContain("Offline");

      // Open pull-up menu: flat single-level items, no toggle-sandbox/label/raw English stack
      const menuTrigger = container!.querySelector(
        '[data-testid="sandbox-pill-menu-trigger"]',
      ) as HTMLButtonElement;
      expect(menuTrigger.getAttribute("aria-haspopup")).toBe("menu");
      expect(menuTrigger.getAttribute("aria-expanded")).toBe("false");
      await act(async () => {
        menuTrigger.click();
      });
      expect(menuTrigger.getAttribute("aria-expanded")).toBe("true");
      const menuContent = container!.querySelector('[data-testid="mock-menu-content"]')!;
      const menuItemIds = [...menuContent.querySelectorAll('[role="menuitem"]')].map((el) =>
        el.getAttribute("data-menu-id"),
      );
      expect(menuItemIds).toEqual([
        "off",
        "policy-public-only",
        "policy-none",
        "open-sandbox-panel",
      ]);
      expect(menuContent.querySelector('[data-menu-label="true"]')).toBeNull();

      const publicOnlyItem = container!.querySelector(
        '[data-menu-id="policy-public-only"]',
      ) as HTMLButtonElement;
      expect(publicOnlyItem.disabled).toBe(true);
      expect(publicOnlyItem.textContent).not.toContain("slirp4netns");

      const offlineItem = container!.querySelector(
        '[data-menu-id="policy-none"]',
      ) as HTMLButtonElement;
      expect(offlineItem.getAttribute("data-selected")).toBe("true");

      // Select "off" from menu -> disables sandbox
      const offItem = container!.querySelector('[data-menu-id="off"]') as HTMLButtonElement;
      await act(async () => {
        offItem.click();
      });
      expect(pill.getAttribute("data-enabled")).toBe("false");

      // Re-open menu -> "off" is selected, then click "open-sandbox-panel"
      await act(async () => {
        menuTrigger.click();
      });
      expect(
        container!.querySelector('[data-menu-id="off"]')?.getAttribute("data-selected"),
      ).toBe("true");
      const openPanelItem = container!.querySelector(
        '[data-menu-id="open-sandbox-panel"]',
      ) as HTMLButtonElement;
      await act(async () => {
        openPanelItem.click();
      });
      expect(openedSidebarTabs).toEqual([
        { kind: "agent-remote-sandbox", target: { paneId: "right-pane-1" } },
      ]);

      // Right sidebar panel: flat layout, no Bubblewrap tag, no protection summary, no raw error stack, no Tag boxes
      const sidebarPanel = container!.querySelector('[data-testid="sandbox-sidebar-panel"]')!;
      expect(sidebarPanel).toBeTruthy();
      expect(sidebarPanel.textContent).not.toContain("Bubblewrap");
      expect(sidebarPanel.textContent).not.toContain("slirp4netns");
      expect(container!.querySelector('[data-testid="sandbox-backend-tag"]')).toBeNull();
      expect(container!.querySelector('[data-testid="sandbox-protection-summary"]')).toBeNull();
      expect(sidebarPanel.querySelector('[data-dsh-primitive="Tag"]')).toBeNull();
      expect(
        container!.querySelector('[data-testid="sandbox-public-only-hint"]')?.textContent,
      ).toBe("Public-only mode is unavailable on this host; using offline mode.");
      expect(
        container!.querySelector('[data-testid="sandbox-workspace-path"]')?.textContent,
      ).toBe("/workspace/demo");

      const auditItem = container!.querySelector(
        '[data-testid="sandbox-audit-item-sandbox_bash"]',
      )!;
      expect(auditItem).toBeTruthy();
      expect(auditItem.textContent).toContain("bash");
      expect(auditItem.textContent).not.toContain("sandbox_bash");
      expect(
        auditItem.querySelector('[data-dsh-primitive="StateDot"]')?.getAttribute("data-size"),
      ).toBe("6");

      // Clear audit log button visible only when non-empty, disappears once cleared
      const clearAuditBtn = container!.querySelector(
        '[data-testid="sandbox-clear-audit-btn"]',
      ) as HTMLButtonElement;
      expect(clearAuditBtn).toBeTruthy();
      await act(async () => {
        clearAuditBtn.click();
      });
      expect(calls).toContain("clearSessionSandboxAudit:sess-ui-1");
      expect(container!.querySelector('[data-testid="sandbox-activity-empty"]')).toBeTruthy();
      expect(container!.querySelector('[data-testid="sandbox-clear-audit-btn"]')).toBeNull();

      // 10. Unload via returned cleanup disposes slots + sidebar tab + Typert remote
      await applyCleanup();
      expect(activeSlots.size).toBe(0);
      expect(registeredSidebarTabs).toHaveLength(0);
      expect(remoteDisposed).toBe(true);

      // Zero act(...) warnings!
      const actWarnings = consoleErrors.filter((msg) => msg.includes("act("));
      expect(actWarnings).toEqual([]);
    } finally {
      console.error = origError;
    }
  });
});
