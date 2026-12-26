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
  SuggestLocalPortsInput,
  SuggestedLocalPorts,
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

const noInvites = {
  async createAgentShareInvite(): Promise<never> { throw new Error("Unsupported"); },
  async acceptAgentShareInvite(): Promise<never> { throw new Error("Unsupported"); },
};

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
        binaryReady: true,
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
      const running = (patch.enabled ?? state.settings.localServer.enabled) ||
        (patch.remoteEnabled ?? state.settings.localServer.remoteEnabled);
      state = {
        ...state,
        settings: {
          ...state.settings,
          localServer: { ...state.settings.localServer, ...patch },
        },
        localServer: {
          ...state.localServer,
          status: running
            ? "running"
            : "stopped",
          webUrl: running
            ? `http://${patch.baseIp ?? state.settings.localServer.baseIp}:${patch.webPort ?? state.settings.localServer.webPort}`
            : null,
        },
      };
      return ok(structuredClone(state));
    },
    async suggestLocalPorts(
      input: SuggestLocalPortsInput,
    ): Promise<RemoteResult<SuggestedLocalPorts>> {
      calls.push(`suggestLocalPorts:${JSON.stringify(input)}`);
      const preferredSsh = input.preferredSshPort ?? 2222;
      const preferredWeb = input.preferredWebPort ?? 3000;
      // Simulate default SSH port 2222 being occupied so auto-shift is exercised
      const sshPort = preferredSsh === 2222 ? 2223 : preferredSsh;
      const webPort = preferredWeb === sshPort ? preferredWeb + 1 : preferredWeb;
      return ok({
        baseIp: input.baseIp,
        ipBindable: true,
        sshPort,
        webPort,
        sshPortChanged: sshPort !== preferredSsh,
        webPortChanged: webPort !== preferredWeb,
      });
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
        username: input.username ?? "",
        authMode: input.authMode ?? ("password" as const),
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
    async createAgentShareInvite() {
      return ok({ code: "invite-test", expiresAt: Date.now() + 600000 });
    },
    async acceptAgentShareInvite(code: string) {
      if (code !== "invite-test") throw new Error("Invalid");
      return ok({ hostDeviceId: "friend", hostName: "Shared GPU" });
    },
    async listDshRemoteDevices(): Promise<RemoteResult<DshRemoteDeviceInfo[]>> {
      calls.push("listDshRemoteDevices");
      return ok([
        {
          id: "dev-p2p-1",
          name: "Office GPU",
          online: true,
          platform: "linux",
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
    async setSandboxFeatureEnabled(
      enabled: boolean,
    ): Promise<RemoteResult<PluginStateSnapshot>> {
      calls.push(`setSandboxFeatureEnabled:${enabled}`);
      state = {
        ...state,
        settings: {
          ...state.settings,
          sandboxFeatureEnabled: enabled,
        },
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
    async createSharedMember(
      input: Parameters<AgentRemoteRpcApi["createSharedMember"]>[0],
    ): Promise<RemoteResult<PluginStateSnapshot>> {
      calls.push(`createSharedMember:${input.username}`);
      if (state.sharedMembers.some(member => member.username === input.username)) throw new Error("Duplicate member");
      const newMember = {
        id: `member-${state.sharedMembers.length + 1}`,
        username: input.username,
        banned: false,
        disabledAgents: input.disabledAgents ?? [],
        shareSecret: `secret-${input.username}-123456789012`,
      };
      state = {
        ...state,
        sharedMembers: [...state.sharedMembers, newMember],
      };
      return ok(structuredClone(state));
    },
    async updateSharedMember(
      input: Parameters<AgentRemoteRpcApi["updateSharedMember"]>[0],
    ): Promise<RemoteResult<PluginStateSnapshot>> {
      calls.push(`updateSharedMember:${JSON.stringify(input)}`);
      state = {
        ...state,
        sharedMembers: state.sharedMembers.map((m) =>
          m.id === input.userId
            ? {
                ...m,
                ...(input.disabledAgents !== undefined
                  ? { disabledAgents: [...input.disabledAgents] }
                  : {}),
                ...(input.enabled !== undefined ? { banned: !input.enabled } : {}),
                ...(input.rotateSecret
                  ? { shareSecret: `rotated-${m.username}-987654321098` }
                  : {}),
              }
            : m,
        ),
      };
      return ok(structuredClone(state));
    },
    async deleteSharedMember(
      userId: string,
    ): Promise<RemoteResult<PluginStateSnapshot>> {
      calls.push(`deleteSharedMember:${userId}`);
      state = {
        ...state,
        sharedMembers: state.sharedMembers.filter((m) => m.id !== userId),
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

      expect(registeredId).toBe("dsh-agent-share");
      expect(loadedModule).toBeTruthy();
      expect(loadedModule!.inject).toEqual(["remote", "slots", "locale"]);

      const { namespace, calls } = createMockTypertRemoteNamespace({
        hostname: "67010581079e",
        settings: {
          binaryPath: "/opt/agent-remote",
          binaryVersion: "0.1.0",
          sandboxFeatureEnabled: true,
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
            {
              id: "paired",
              name: "haru-local",
              fingerprint: "SHA256:paired",
              transport: "dsh-remote-p2p",
              dshRemoteDeviceId: "01a0ab0e-974b-7001-b970-1d2c511e8ea2",
              host: "dsh-remote://01a0ab0e-974b-7001-b970-1d2c511e8ea2",
              enabled: true,
              username: "",
              authMode: "password",
              tools: "client",
              placement: "outside",
              agents: [],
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
        acpAdapterRecommendedSpec: "@zaimokuza/dsh-acp-adapter",
        syncedEntryIds: ["ar-local-claude", "ar-gpu-1-claude"],
        dshRemoteHost: {
          installed: true,
          registered: true,
          deviceId: "this-host",
          canInvite: true,
        },
        dshRemoteClient: {
          canAcceptInvite: true,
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
        sharedMembers: [
          {
            id: "mem-alice",
            username: "alice",
            banned: false,
            disabledAgents: [],
            shareSecret: "aliceSecretToken24Chars1",
          },
          {
            id: "dsh-test-device",
            username: "DSH abcdef123456",
            deviceName: "Office Mac",
            devicePlatform: "macOS",
            isDevice: true,
            banned: false,
            disabledAgents: [],
            shareSecret: null,
          },
        ],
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
            expect(descriptor.package).toBe("dsh-agent-share");
            expect(descriptor.descriptors.length).toBe(21);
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
      let clipboardReadValue: string | null = "";
      let injectCalledForSidebarTabs = false;
      Object.defineProperty(domWindow!.navigator, "clipboard", {
        configurable: true,
        value: {
          async writeText(text: string) {
            copiedClipboard.push(text);
          },
          async readText() {
            if (clipboardReadValue === null) throw new Error("NotAllowedError");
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

      const openedBundles: string[] = [];
      const applyCleanup = await loadedModule!.apply({
        get(name: string) {
          if (name === "pluginNavigation") return { openBundle: (name: string) => openedBundles.push(name) };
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
        id: "dsh-agent-share#sandbox-pill",
        order: 50,
      });
      // 2) sidebar.right.pane.tab is a `keyed` slot -> `key === tabDef.id`, NO extra `kind`
      expect(activeSlots.get("sidebar.right.pane.tab")!.options).toEqual({
        name: "sidebar.right.pane.tab",
        key: "dsh-agent-share#sandbox",
      });
      expect(injectCalledForSidebarTabs).toBe(true);
      await new Promise((r) => setTimeout(r, 0));
      expect(registeredSidebarTabs).toHaveLength(1);
      expect(registeredSidebarTabs[0]?.id).toBe("dsh-agent-share#sandbox");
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
      expect(guide?.description?.()).toBe("隔离文件读写与命令执行");
      expect(React.createElement(guide!.icon!, { size: 26 })).toBeTruthy();

      const { createRoot } = await import("react-dom/client");
      const SlotComponent = activeSlots.get("plugins.bundle.config")!.component;
      root = createRoot(container!);

      // 1. `view: "summary"` renders ONLY single-line description
      await act(async () => {
        root!.render(React.createElement(SlotComponent, { view: "summary" }));
      });
      expect(container!.querySelector('[data-testid="agent-remote-summary"]')?.textContent).toContain("会话沙箱");
      expect(container!.querySelector('[data-testid="agent-remote-settings"]')).toBeNull();

      // 2. `view: "page"` renders refactored progressive-disclosure layout
      await act(async () => {
        root!.render(React.createElement(SlotComponent, { view: "page" }));
      });

      const banner = container!.querySelector('[data-testid="optional-acp-adapter"]');
      expect(banner?.querySelector('[data-testid="acp-adapter-package"]')?.textContent).toBe("@zaimokuza/dsh-acp-adapter");
      expect(banner?.querySelector('[data-testid="acp-adapter-status"]')?.textContent).toBe("未安装");
      expect(banner?.textContent).not.toContain("dsh plugin add");
      expect(banner?.querySelector('[data-testid="install-acp-adapter-btn"]')).toBeNull();
      expect(banner?.querySelector('[data-testid="copy-acp-package"]')).toBeTruthy();
      expect(calls).not.toContain("installAcpAdapter");

      // Zero explanatory subtitle <p> elements inside settings cards
      expect(
        container!.querySelectorAll('[data-testid="agent-remote-settings"] section p').length,
      ).toBe(0);

      // Binary is ready with custom binaryPath -> no top alert bar, footer visible & collapsed by default
      expect(container!.querySelector('[data-testid="binary-progress-bar"]')).toBeNull();
      expect(container!.querySelector('[data-testid="binary-details"]')).toBeNull();
      expect(
        container!.querySelector('[data-testid="binary-status-summary"]')?.textContent,
      ).toContain("就绪");

      const footer = container!.querySelector('[data-testid="binary-footer-section"]')!;
      expect(footer.querySelector('[data-testid="binary-package"]')?.textContent).toBe("agent-remote");
      expect(footer.textContent).not.toContain("/opt/agent-remote");
      expect(footer.querySelector("input, button")).toBeNull();

      // Sharing and remote connections have separate, localized headings.
      const local = container!.querySelector('[data-testid="local-sharing-section"]')!;
      const remote = container!.querySelector('[data-testid="remote-servers-section"]')!;
      const settingsLink = local.querySelector<HTMLButtonElement>('[data-testid="open-remote-settings"]')!;
      settingsLink.click();
      expect(openedBundles).toEqual(["ds-harness-remote"]);
      expect(local.querySelector(".ar-inline-editor")).toBeNull();
      expect(local.querySelector("h2")?.textContent).toBe("本地共享");
      expect(remote.querySelector("h2")?.textContent).toBe("远程接入");
      expect(local.querySelector('[data-testid="add-remote-server-btn"]')).toBeNull();
      expect(remote.querySelector('[data-testid="add-remote-server-btn"]')?.textContent).toBe("添加连接");
      expect(local.querySelector('[data-tone="info"]')).toBeNull();
      const paired = remote.querySelector('[data-testid="remote-card-paired"]')!;
      expect(paired.textContent).toContain("haru-local");
      expect(paired.textContent).toContain("DS Harness Remote");
      expect(paired.textContent).not.toContain("01a0ab0e-974b-7001-b970-1d2c511e8ea2");

      await act(async () => {
        activeLocale = "en";
        for (const fn of localeSubscribers) fn();
      });
      expect(local.querySelector("h2")?.textContent).toBe("Share Local Agents");
      expect(remote.querySelector("h2")?.textContent).toBe("Remote Agents");

      expect(container!.querySelector('[data-testid="local-gateway-card"]')).toBeNull();
      expect(container!.querySelector('[data-testid="local-runtime-card"]')).toBeNull();
      expect(container!.querySelector('[data-testid="local-expose-runtime-section"]')).toBeTruthy();
      expect(container!.querySelector('[data-testid="local-expose-switch"]')).toBeTruthy();
      expect(container!.querySelector('[data-testid="remote-servers-empty"]')).toBeNull();

      const serversSection = container!.querySelector(
        '[data-testid="remote-servers-section"]',
      ) as HTMLElement;
      const localRow = container!.querySelector(
        '[data-testid="local-server-row"]',
      ) as HTMLElement;
      const remoteRow = container!.querySelector(
        '[data-testid="remote-card-gpu-1"]',
      ) as HTMLElement;
      expect(localRow.parentElement?.classList.contains("ar-settings-list")).toBe(true);
      expect(remoteRow.parentElement?.classList.contains("ar-settings-list")).toBe(true);
      expect(serversSection.contains(banner)).toBe(false);
      const components = container!.querySelector('[data-testid="components-section"]')!;
      expect(components.querySelector("h2")?.textContent).toBe("Components");
      expect(components.querySelector('[data-testid="acp-adapter-status"]')?.textContent).toBe("Not installed");
      const rows = components.querySelectorAll(".ar-component-row");
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect(row.querySelector("h3 + .ar-component-package + .ar-component-status")).toBeTruthy();
      }
      expect(components.contains(banner)).toBe(true);
      expect(components.querySelector('[data-testid="binary-footer-section"]')).toBeTruthy();
      const features = container!.querySelector('[data-testid="local-features-section"]')!;
      expect(features.querySelector("h2")?.textContent).toBe("Local Features");
      expect(features.querySelector('[data-testid="local-expose-switch"]')).toBeTruthy();
      expect(features.querySelector('[data-testid="sandbox-feature-switch"]')).toBeTruthy();
      expect(features.querySelector('[data-testid="local-agent-badges"]')?.textContent).toContain("Claude Code");
      expect(features.querySelector('[data-testid="local-refresh-agents-btn"]')).toBeTruthy();
      expect(local.hasAttribute("open")).toBe(true);
      expect(remote.hasAttribute("open")).toBe(true);
      expect(features.hasAttribute("open")).toBe(false);
      expect(components.hasAttribute("open")).toBe(false);
      expect(local.contains(localRow)).toBe(true);
      expect(remote.contains(remoteRow)).toBe(true);
      expect(
        Boolean(localRow.compareDocumentPosition(remoteRow) & 4),
      ).toBe(true);

      // Both transports stay visible without the hostname or local agent list.
      expect(localRow.querySelector('[data-testid="local-host-name"]')).toBeNull();
      expect(localRow.querySelector('[data-testid="local-agent-badges"]')).toBeNull();
      expect(localRow.querySelectorAll('button[role="switch"]')).toHaveLength(2);
      expect(container!.querySelector('[data-testid="local-address-summary"]')).toBeNull();
      expect(container!.querySelector('[data-testid="copy-share-link-btn"]')).toBeNull();
      expect(container!.querySelector('[data-testid="local-server-modal"]')).toBeNull();

      // First-time toggle ON (!configured && !enabled) -> opens LocalServerEditor in "first-enable" mode
      // instead of starting immediately, preselects Tailscale (1st), auto-scans ports, and Escape keeps switch OFF
      const localSwitch = container!.querySelector(
        '[data-testid="local-enabled-switch"] button[role="switch"]',
      ) as HTMLButtonElement;
      expect(localSwitch.getAttribute("aria-checked")).toBe("false");

      await act(async () => {
        localSwitch.click();
      });
      expect(localSwitch.getAttribute("aria-checked")).toBe("false");
      const firstEnableModal = container!.querySelector(
        '[data-testid="local-server-modal"]',
      ) as HTMLElement;
      expect(firstEnableModal.closest(".ar-inline-editor")).toBeTruthy();
      expect(local.querySelector('[role="dialog"]')).toBeNull();
      expect(firstEnableModal.getAttribute("data-mode")).toBe("first-enable");

      // Verify strict dropdown order & semantic labels: Tailscale first, localhost last before Custom IP
      const firstIpSelect = container!.querySelector(
        '[data-testid="local-ip-select"]',
      ) as HTMLSelectElement;
      expect(firstIpSelect.value).toBe("100.100.10.20");
      const optionLabels = [...firstIpSelect.options].map((o) => o.textContent);
      expect(optionLabels).toEqual([
        "Tailscale · 100.100.10.20 (my-box.ts.net)",
        "LAN · 192.168.1.88",
        "All Interfaces · 0.0.0.0",
        "Localhost · 127.0.0.1",
        "Custom IP...",
      ]);

      expect(container!.querySelector("#ar-local-transport-dsh-remote-p2p")).toBeNull();
      const remoteSwitch = local.querySelector<HTMLButtonElement>(
        '[data-testid="local-remote-enabled-switch"] button[role="switch"]',
      )!;
      expect(remoteSwitch.getAttribute("aria-checked")).toBe("false");

      // Auto-assigned free ports (2222 -> 2223) with subtle hint
      expect(calls).toContain(
        'suggestLocalPorts:{"baseIp":"100.100.10.20","preferredSshPort":2222,"preferredWebPort":3000}',
      );
      expect(
        (
          container!.querySelector(
            '[data-testid="local-ssh-port-input"]',
          ) as HTMLInputElement
        ).value,
      ).toBe("2223");
      expect(
        container!.querySelector('[data-testid="local-ports-auto-hint"]'),
      ).toBeTruthy();

      // Inline validation: equal ports and < 1024 disable submit button
      const firstWebInput = container!.querySelector(
        '[data-testid="local-web-port-input"]',
      ) as HTMLInputElement;
      const firstSubmitBtn = container!.querySelector(
        '[data-testid="local-apply-ports-btn"]',
      ) as HTMLButtonElement;
      await act(async () => {
        setInputValue(firstWebInput, "2223");
      });
      expect(firstSubmitBtn.disabled).toBe(true);
      expect(
        container!.querySelector('[data-testid="local-modal-validation-error"]'),
      ).toBeTruthy();

      await act(async () => {
        setInputValue(firstWebInput, "80");
      });
      expect(firstSubmitBtn.disabled).toBe(true);

      // Click one-click auto-assign button -> restores valid ports
      const autoPortsBtn = container!.querySelector(
        '[data-testid="local-auto-ports-btn"]',
      ) as HTMLButtonElement;
      await act(async () => {
        autoPortsBtn.click();
      });
      expect(firstSubmitBtn.disabled).toBe(false);
      expect(
        container!.querySelector('[data-testid="local-modal-validation-error"]'),
      ).toBeNull();

      // Cancel keeps switch OFF and configured=false
      await act(async () => {
        (
          container!.querySelector(
            '[data-testid="local-modal-cancel"]',
          ) as HTMLButtonElement
        ).click();
      });
      expect(container!.querySelector('[data-testid="local-server-modal"]')).toBeNull();
      expect(localSwitch.getAttribute("aria-checked")).toBe("false");

      // Re-click switch -> opens first-enable modal again; confirm Enable submits configured: true, enabled: true
      await act(async () => {
        localSwitch.click();
      });
      expect(container!.querySelector('[data-testid="local-server-modal"]')).toBeTruthy();
      await act(async () => {
        (
          container!.querySelector(
            '[data-testid="local-apply-ports-btn"]',
          ) as HTMLButtonElement
        ).click();
      });
      expect(container!.querySelector('[data-testid="local-server-modal"]')).toBeNull();
      expect(calls).toContain(
        'updateLocalServer:{"configured":true,"enabled":true,"baseIp":"100.100.10.20","sshPort":2223,"webPort":3000}',
      );
      expect(localSwitch.getAttribute("aria-checked")).toBe("true");
      expect(
        container!.querySelector('[data-testid="local-address-summary"]')?.textContent,
      ).toBe("100.100.10.20:2223");

      // Once configured=true, toggling switch OFF and back ON works directly without modal!
      await act(async () => {
        localSwitch.click();
      });
      expect(localSwitch.getAttribute("aria-checked")).toBe("false");
      expect(container!.querySelector('[data-testid="local-server-modal"]')).toBeNull();
      await act(async () => {
        localSwitch.click();
      });
      expect(localSwitch.getAttribute("aria-checked")).toBe("true");
      expect(container!.querySelector('[data-testid="local-server-modal"]')).toBeNull();

      // Admin share link button is intentionally removed from local-server-row;
      // sharing is done via personal shared member rows instead
      expect(container!.querySelector('[data-testid="copy-share-link-btn"]')).toBeNull();
      expect(local.querySelector('[data-testid="shared-members-section"]')).toBeTruthy();

      await act(async () => {
        local.querySelector<HTMLButtonElement>('[data-testid="add-shared-member-btn"]')!.click();
      });
      const memberFields = local.querySelector(".ar-member-fields")!;
      expect(memberFields.querySelector("#ar-member-username")).toBeTruthy();
      const permission = memberFields.querySelector<HTMLElement>('[data-testid="member-agent-toggle-claude"]')!;
      expect(permission.closest(".ar-inline-editor")).toBeTruthy();
      expect(local.querySelector('[role="dialog"]')).toBeNull();
      expect(permission.style.flexWrap).toBe("nowrap");
      const permissionSwitch = permission.querySelector<HTMLButtonElement>('[role="switch"]')!;
      expect(permissionSwitch.getAttribute("aria-checked")).toBe("true");
      await act(async () => { permissionSwitch.click(); });
      expect(permissionSwitch.getAttribute("aria-checked")).toBe("false");
      await act(async () => {
        local.querySelector<HTMLButtonElement>('[data-testid="member-modal-cancel"]')!.click();
      });

      const deviceRow = local.querySelector('[data-testid="shared-member-row-dsh-test-device"]')!;
      expect(local.querySelectorAll(".ar-access-list > .ar-access-row")).toHaveLength(2);
      expect(local.querySelector(".ar-access-row .ar-transport-tag")?.textContent).toBe("Direct SSH");
      expect(deviceRow.querySelector('.ar-access-actions [data-testid="member-edit-dsh-test-device"]')).toBeTruthy();
      expect(deviceRow.querySelector("strong")?.textContent).toBe("Office Mac");
      expect(deviceRow.querySelector("strong")?.title).toBe("DSH abcdef123456");
      expect(deviceRow.querySelector(".ar-access-name .ar-agent-tags")?.textContent).toContain("Claude Code");
      expect(deviceRow.textContent).toContain("macOS");
      expect(deviceRow.textContent).toContain("DS Harness Remote");
      await act(async () => {
        deviceRow.querySelector<HTMLButtonElement>('[data-testid="member-edit-dsh-test-device"]')!.click();
      });
      const deviceLabel = local.querySelector('[data-testid="member-modal-username-readonly"]');
      expect(deviceLabel?.textContent).toContain("Office Mac");
      expect(deviceLabel?.textContent).toContain("DSH abcdef123456");
      await act(async () => {
        local.querySelector<HTMLButtonElement>('[data-testid="member-modal-cancel"]')!.click();
      });

      const copyMemberBtn = container!.querySelector(
        '[data-testid="member-copy-uri-mem-alice"]',
      ) as HTMLButtonElement;
      expect(copyMemberBtn).toBeTruthy();
      await act(async () => {
        copyMemberBtn.click();
      });
      expect(copiedClipboard.at(-1)).toBe(
        "agent-remote://alice:aliceSecretToken24Chars1@100.100.10.20:2223?fp=SHA256%3Alocalgatewayfp",
      );

      // Click Settings button on local row -> expands the SSH editor in "edit" mode
      const localSettingsBtn = container!.querySelector(
        '[data-testid="local-settings-btn"]',
      ) as HTMLButtonElement;
      expect(localSettingsBtn).toBeTruthy();
      await act(async () => {
        localSettingsBtn.click();
      });
      expect(container!.querySelector('[data-testid="local-server-modal"]')).toBeTruthy();
      await act(async () => { remoteSwitch.click(); });
      expect(remoteSwitch.getAttribute("aria-checked")).toBe("true");
      expect(localSwitch.getAttribute("aria-checked")).toBe("true");
      expect(calls).toContain('updateLocalServer:{"remoteEnabled":true}');
      const sshRow = local.querySelector('[data-testid="local-ssh-row"]')!;
      const localRemoteRow = local.querySelector<HTMLElement>('[data-testid="local-remote-row"]')!;
      expect(sshRow.nextElementSibling?.querySelector('[data-testid="local-server-modal"]')).toBeTruthy();
      expect(sshRow.nextElementSibling?.nextElementSibling).toBe(localRemoteRow);
      // External dashboard link and initialAdminPassword are removed to forbid sharing admin
      expect(container!.querySelector('[data-testid="local-web-url"]')).toBeNull();
      expect(
        container!.querySelector('[data-testid="local-initial-password-box"]'),
      ).toBeNull();

      expect(sshRow.nextElementSibling?.querySelector("h3")).toBeNull();
      expect(local.querySelector('[data-testid="local-refresh-agents-btn"]')).toBeNull();

      await act(async () => {
        container!.querySelector<HTMLButtonElement>('[data-testid="local-remote-settings-btn"]')!.click();
      });
      expect(container!.querySelector('[data-testid="local-ip-select"]')).toBeNull();
      expect(sshRow.nextElementSibling).toBe(localRemoteRow);
      expect(localRemoteRow.nextElementSibling?.querySelector("h3")).toBeNull();
      expect(localRemoteRow.nextElementSibling?.querySelector('[data-testid="dsh-remote-host-bar"]')).toBeTruthy();
      expect(container!.querySelector('[data-testid="copy-p2p-share-link-btn"]')).toBeNull();
      expect(container!.querySelector('[data-testid="stream-host-instructions"]')).toBeTruthy();
      expect(localRemoteRow.querySelector('[data-testid="open-remote-settings"]')).toBeTruthy();
      expect(localRemoteRow.querySelector('[data-testid="create-invite"]')).toBeNull();

      await act(async () => local.querySelector<HTMLButtonElement>('[data-testid="add-shared-member-btn"]')!.click());
      const memberDirectTab = local.querySelector<HTMLButtonElement>("#ar-member-transport-direct")!;
      const remoteTab = local.querySelector<HTMLButtonElement>("#ar-member-transport-dsh-remote-p2p")!;
      expect(memberDirectTab.getAttribute("aria-selected")).toBe("true");
      await act(async () => remoteTab.click());
      expect(remoteTab.getAttribute("aria-selected")).toBe("true");
      const createInvite = local.querySelector<HTMLButtonElement>('[data-testid="member-create-invite"]')!;
      expect(createInvite.previousElementSibling?.getAttribute("data-testid")).toBe("member-modal-cancel");
      await act(async () => createInvite.click());
      expect(local.querySelector('[data-testid="member-modal-save"]')).toBeNull();
      expect(local.querySelector("#ar-member-username")).toBeNull();
      const beforeCopy = copiedClipboard.length;
      await act(async () => local.querySelector<HTMLButtonElement>('[data-testid="member-copy-invite"]')!.click());
      expect(copiedClipboard.slice(beforeCopy)).toEqual(["invite-test"]);
      await act(async () => memberDirectTab.click());
      expect(local.querySelector("#ar-member-username")).toBeTruthy();
      await act(async () => local.querySelector<HTMLButtonElement>('[data-testid="member-modal-cancel"]')!.click());
      expect(container!.querySelector('[data-testid="dsh-remote-allow-port-btn"]')).toBeNull();

      await act(async () => {
        localSettingsBtn.click();
      });
      const ipSelect = container!.querySelector(
        '[data-testid="local-ip-select"]',
      ) as HTMLSelectElement;
      expect(ipSelect).toBeTruthy();
      expect(ipSelect.textContent).toContain("100.100.10.20");
      expect(ipSelect.textContent).toContain("192.168.1.88");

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
        'updateLocalServer:{"configured":true,"baseIp":"100.100.10.20","sshPort":2223,"webPort":3100}',
      );
      // Saving closes local settings modal
      expect(container!.querySelector('[data-testid="local-server-modal"]')).toBeNull();

      // Re-open local settings modal, modify draft, cancel -> does not pollute next open
      await act(async () => {
        localSettingsBtn.click();
      });
      const sshPortInput = container!.querySelector(
        '[data-testid="local-ssh-port-input"]',
      ) as HTMLInputElement;
      expect(sshPortInput.value).toBe("2223");
      await act(async () => {
        setInputValue(sshPortInput, "2299");
      });
      const localCancelBtn = container!.querySelector(
        '[data-testid="local-modal-cancel"]',
      ) as HTMLButtonElement;
      await act(async () => {
        localCancelBtn.click();
      });
      expect(container!.querySelector('[data-testid="local-server-modal"]')).toBeNull();
      await act(async () => {
        localSettingsBtn.click();
      });
      expect(
        (
          container!.querySelector(
            '[data-testid="local-ssh-port-input"]',
          ) as HTMLInputElement
        ).value,
      ).toBe("2223");
      await act(async () => {
        domWindow!.dispatchEvent(
          new domWindow!.KeyboardEvent("keydown", { key: "Escape" }),
        );
      });
      expect(container!.querySelector('[data-testid="local-server-modal"]')).toBeNull();

      // Switch bind IP to 0.0.0.0 -> share-target-select appears in modal and drives main-row copy-share-link-btn
      await act(async () => {
        localSettingsBtn.click();
      });
      const ipSelectForAny = container!.querySelector(
        '[data-testid="local-ip-select"]',
      ) as HTMLSelectElement;
      await act(async () => {
        ipSelectForAny.value = "0.0.0.0";
        ipSelectForAny.dispatchEvent(
          new domWindow!.Event("change", { bubbles: true }) as unknown as Event,
        );
      });
      await act(async () => {
        (
          container!.querySelector(
            '[data-testid="local-apply-ports-btn"]',
          ) as HTMLButtonElement
        ).click();
      });
      expect(container!.querySelector('[data-testid="local-server-modal"]')).toBeNull();
      await act(async () => {
        localSettingsBtn.click();
      });
      const shareTargetSelect = container!.querySelector(
        '[data-testid="share-target-select"]',
      ) as HTMLSelectElement;
      expect(shareTargetSelect).toBeTruthy();
      expect(shareTargetSelect.textContent).not.toContain("this-host");
      expect(shareTargetSelect.textContent).not.toContain("dev-p2p-1");
      await act(async () => {
        shareTargetSelect.value = "192.168.1.88";
        shareTargetSelect.dispatchEvent(
          new domWindow!.Event("change", { bubbles: true }) as unknown as Event,
        );
      });
      await act(async () => {
        (
          container!.querySelector(
            '[data-testid="local-modal-cancel"]',
          ) as HTMLButtonElement
        ).click();
      });
      await act(async () => {
        (
          container!.querySelector(
            '[data-testid="member-copy-uri-mem-alice"]',
          ) as HTMLButtonElement
        ).click();
      });
      expect(copiedClipboard.at(-1)).toBe(
        "agent-remote://alice:aliceSecretToken24Chars1@192.168.1.88:2223?fp=SHA256%3Alocalgatewayfp",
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

      const editPaired = paired.querySelector<HTMLButtonElement>('[data-testid="remote-edit-paired"]')!;
      await act(async () => { editPaired.click(); });
      expect(paired.querySelector('[data-testid="remote-transport-section"]')).toBeNull();
      expect(paired.querySelector('[data-testid="remote-select-dsh-device"]')).toBeTruthy();
      const fields = paired.querySelector(".ar-host-alias")!;
      expect(fields.querySelector("#ar-remote-dsh-device")).toBeTruthy();
      expect(fields.querySelector("#ar-remote-name")).toBeTruthy();
      for (const id of ["local-sharing", "remote-servers", "local-features", "components"]) {
        expect(container!.querySelector(`details[data-testid="${id}-section"] > summary`)).toBeTruthy();
      }
      clipboardReadValue = "agent-remote://alice@100.100.10.20:2222?fp=SHA256:other";
      await act(async () => {
        paired.querySelector<HTMLButtonElement>('[data-testid="remote-paste-uri-btn"]')!.click();
      });
      expect(paired.querySelector('[data-testid="remote-input-host"]')).toBeNull();
      expect(paired.querySelector('[data-testid="remote-select-dsh-device"]')).toBeTruthy();
      expect(paired.querySelector('details [data-testid="remote-preset-fingerprint"]')?.textContent).toBe("SHA256:paired");
      await act(async () => { editPaired.click(); });

      // Finish a toggle before an older probe to exercise out-of-order responses.
      const probeGate = Promise.withResolvers<void>();
      const toggleGate = Promise.withResolvers<void>();
      const probe = namespace.probeRemoteServer;
      const toggle = namespace.toggleRemoteServer;
      namespace.probeRemoteServer = async (...args) => {
        const result = await probe(...args);
        await probeGate.promise;
        return result;
      };
      namespace.toggleRemoteServer = async (...args) => {
        const result = await toggle(...args);
        await toggleGate.promise;
        return result;
      };
      const probeBtn = remote.querySelector<HTMLButtonElement>('[data-testid="remote-probe-gpu-1"]')!;
      const pairedSwitch = paired.querySelector<HTMLButtonElement>('[role="switch"]')!;
      await act(async () => { probeBtn.click(); });
      expect(probeBtn.disabled).toBe(true);
      expect(remote.querySelector('.ar-agent-tags [data-tone="neutral"]')).toBeTruthy();
      expect(paired.querySelector('.ar-transport-tag [data-tone="info"]')).toBeTruthy();
      expect(paired.querySelector('.ar-access-name > [data-dsh-primitive="StateDot"]')).toBeTruthy();
      expect(remoteRow.querySelector(".ar-access-name .ar-agent-tags")?.textContent).toContain("Claude Code");
      expect(remoteRow.querySelector(".ar-transport-tag")?.textContent).toBe("Direct SSH");
      expect(remoteRow.querySelector(".ar-access-actions")?.contains(probeBtn)).toBe(true);
      expect(pairedSwitch.disabled).toBe(false);
      expect(localSettingsBtn.disabled).toBe(false);
      await act(async () => { pairedSwitch.click(); });
      expect(pairedSwitch.disabled).toBe(true);
      expect(localSwitch.disabled).toBe(false);
      await act(async () => { toggleGate.resolve(); });
      expect(pairedSwitch.disabled).toBe(false);
      expect(probeBtn.disabled).toBe(true);
      await act(async () => { probeGate.resolve(); });
      expect(probeBtn.disabled).toBe(false);
      expect(pairedSwitch.getAttribute("aria-checked")).toBe("false");

      // 7. Add Remote Server inline editor: name/tools/placement collapsed, auth mode toggled inline, P2P SegmentedControl & Escape close
      const addBtn = container!.querySelector(
        '[data-testid="add-remote-server-btn"]',
      ) as HTMLButtonElement;
      await act(async () => {
        addBtn.click();
      });
      expect(container!.querySelector('[data-dsh-primitive="Modal"]')).toBeNull();
      expect(container!.querySelector('[data-testid="remote-server-modal"]')).toBeTruthy();
      expect(container!.querySelector('[data-testid="remote-advanced-panel"]')).toBeNull();
      expect(container!.querySelector('[data-testid="remote-input-name"]')).toBeTruthy();
      expect(container!.querySelector("#ar-remote-auth-password")).toBeNull();

      expect(container!.querySelector<HTMLButtonElement>('[data-testid="remote-modal-save"]')!.disabled).toBe(true);
      const sshFields = container!.querySelectorAll(".ar-host-alias > div input");
      expect(Array.from(sshFields, input => input.id)).toEqual([
        "ar-remote-host", "ar-remote-name", "ar-remote-user", "ar-remote-password",
      ]);
      // Inline auth mode toggle switches between password and SSH key in-place
      expect(container!.querySelector('[data-testid="remote-input-password"]')).toBeTruthy();
      const authToggleBtn = container!.querySelector(
        '[data-testid="remote-auth-mode-toggle"]',
      ) as HTMLButtonElement;
      await act(async () => {
        authToggleBtn.click();
      });
      expect(Array.from(container!.querySelectorAll(".ar-host-alias > div input"), input => input.id)).toEqual([
        "ar-remote-host", "ar-remote-name", "ar-remote-user", "ar-remote-identity",
      ]);
      expect(container!.querySelector('[data-testid="remote-input-password"]')).toBeNull();
      await act(async () => {
        authToggleBtn.click();
      });
      expect(container!.querySelector('[data-testid="remote-input-password"]')).toBeTruthy();

      // Stage 18: remote modal removes tools/placement/advanced toggle and shows optional Name directly
      expect(container!.querySelector('[data-testid="remote-advanced-toggle"]')).toBeNull();
      expect(container!.querySelector('[data-testid="remote-advanced-panel"]')).toBeNull();
      expect(container!.querySelector("#ar-remote-tools")).toBeNull();
      expect(container!.querySelector("#ar-remote-placement")).toBeNull();
      expect(container!.querySelector('[data-testid="remote-input-name"]')).toBeTruthy();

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
      expect(container!.querySelector("#ar-remote-transport-dsh-remote-p2p")?.textContent).toContain("DS Harness Remote");
      expect(deviceSelect.closest(".ar-host-alias")?.querySelector("#ar-remote-name")).toBeTruthy();
      expect(deviceSelect.value).toBe("dev-p2p-1");
      expect(container!.querySelector('[data-testid="remote-device-id"]')?.textContent).toBe("dev-p2p-1");

      expect(container!.querySelector('[data-testid="remote-input-dsh-web-port"]')).toBeNull();
      const remoteHelp = container!.querySelector('[data-testid="stream-auth-help"]')?.textContent;
      expect(remoteHelp).toContain("Share Local Agents");
      expect(remoteHelp).toContain("Third-party plugin access");
      expect(remoteHelp).toContain("dsh-agent-share");
      expect(remoteHelp).toContain("sshDevice");

      const clickAction = async (id: string) => {
        await act(async () => container!.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!.click());
      };
      expect(container!.querySelector("#ar-friend-code")).toBeNull();
      expect(container!.querySelector('[data-testid="remote-paste-uri-btn"]')).toBeNull();
      clipboardReadValue = "  invite-test  ";
      await clickAction("use-invite");
      expect(container!.querySelector<HTMLInputElement>("#ar-friend-code")!.value).toBe("invite-test");
      expect(container!.querySelector("#ar-remote-dsh-device")).toBeNull();
      expect(container!.querySelector("#ar-remote-name")).toBeNull();
      expect(container!.querySelector('[data-testid="remote-modal-save"]')).toBeNull();
      await clickAction("choose-device");
      expect(container!.querySelector<HTMLSelectElement>("#ar-remote-dsh-device")!.value).toBe("dev-p2p-1");
      clipboardReadValue = null;
      await clickAction("use-invite");
      const code = container!.querySelector<HTMLInputElement>('[data-testid="invite-code"]')!;
      const accept = container!.querySelector<HTMLButtonElement>('[data-testid="accept-invite"]')!;
      expect(code.value).toBe("invite-test");
      await act(async () => setInputValue(code, "bad"));
      await act(async () => accept.click());
      expect(container!.querySelector("#ar-friend-code")).toBe(code);
      await act(async () => setInputValue(code, "  invite-test  "));
      await act(async () => accept.click());
      expect(container!.querySelector("#ar-friend-code")).toBeNull();
      const acceptedDevice = container!.querySelector<HTMLSelectElement>("#ar-remote-dsh-device")!;
      expect(acceptedDevice.value).toBe("friend");
      expect(Array.from(acceptedDevice.querySelectorAll("optgroup"), group => group.label))
        .toEqual(["My devices", "Shared with me"]);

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

      // SSH can stop while Remote stays on.
      await act(async () => { localSwitch.click(); });
      expect(localSwitch.getAttribute("aria-checked")).toBe("false");
      expect(remoteSwitch.getAttribute("aria-checked")).toBe("true");
      expect(local.querySelector('[data-testid="local-address-summary"]')).toBeNull();
      await act(async () => { local.querySelector<HTMLButtonElement>('[data-testid="local-remote-settings-btn"]')!.click(); });
      expect(local.querySelector('[data-testid="dsh-remote-host-bar"]')).toBeTruthy();
      expect(local.querySelector("#ar-local-ssh-port")).toBeNull();
      expect(local.querySelector('[data-testid="copy-p2p-share-link-btn"]')).toBeNull();

      expect(local.querySelector('[data-testid^="member-copy-uri-"]')).toBeNull();

      // Both layouts use the same settings and editors. Keep drafts safe while editing.
      const layoutTab = (value: string) => container!.querySelector<HTMLButtonElement>(`#ar-layout-${value}`)!;
      expect(layoutTab("tabs").disabled).toBe(true);
      await clickAction("local-remote-settings-btn");
      expect(layoutTab("inline").getAttribute("aria-selected")).toBe("true");
      await act(async () => layoutTab("tabs").click());
      expect(container!.querySelector('[data-testid="settings-layout"] [data-testid="settings-tabs"]')).toBeNull();
      expect(container!.querySelector("#ar-tab-sharing")?.getAttribute("aria-selected")).toBe("true");
      expect(container!.querySelector(".ar-settings-group > summary")).toBeNull();
      await clickAction("add-shared-member-btn");
      expect(container!.querySelector('[role="dialog"] #ar-member-transport-dsh-remote-p2p')).toBeTruthy();
      await act(async () => setInputValue(container!.querySelector<HTMLInputElement>("#ar-member-username")!, "alice"));
      await clickAction("member-modal-save");
      expect(container!.querySelector('[role="dialog"] [role="alert"]')?.textContent).toContain("Duplicate member");
      await clickAction("member-modal-cancel");
      await act(async () => container!.querySelector<HTMLButtonElement>("#ar-tab-remote")!.click());
      expect(container!.querySelectorAll(".ar-tab-panels > [role=tabpanel]")).toHaveLength(3);
      expect(container!.querySelectorAll('.ar-tab-panel[aria-hidden="true"]')).toHaveLength(2);
      expect(container!.querySelector("#ar-tab-remote-panel")?.getAttribute("aria-hidden")).toBe("false");
      await clickAction("add-remote-server-btn");
      expect(container!.querySelector('[role="dialog"] #ar-remote-transport-dsh-remote-p2p')).toBeTruthy();
      await clickAction("remote-modal-cancel");
      await act(async () => container!.querySelector<HTMLButtonElement>("#ar-tab-general")!.click());
      expect(container!.querySelector('[data-testid="sandbox-feature-switch"]')).toBeTruthy();
      expect(container!.querySelector('[data-testid="copy-acp-package"]')).toBeTruthy();
      await act(async () => root!.render(null));
      await act(async () => root!.render(React.createElement(SlotComponent, { view: "page" })));
      expect(layoutTab("tabs").getAttribute("aria-selected")).toBe("true");
      await act(async () => layoutTab("inline").click());
      expect(container!.querySelector('[data-testid="settings-tabs"]')).toBeNull();
      expect(container!.querySelectorAll("details.ar-settings-group > summary").length).toBeGreaterThanOrEqual(4);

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
      // Progressive disclosure: OFF state hides chevron & Menu completely
      expect(container!.querySelector('[data-testid="sandbox-pill-menu-trigger"]')).toBeNull();

      // Click main button to toggle sandbox ON -> chevron appears, clean "Sandbox" with native business tokens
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

      // Open pull-up menu when !canPublicOnly: shows purpose + status labels, open-sandbox-panel, turn-off-sandbox (no disabled toggle-network, no raw error stack)
      const menuTrigger = container!.querySelector(
        '[data-testid="sandbox-pill-menu-trigger"]',
      ) as HTMLButtonElement;
      expect(menuTrigger).toBeTruthy();
      expect(menuTrigger.getAttribute("aria-haspopup")).toBe("menu");
      expect(menuTrigger.getAttribute("aria-expanded")).toBe("false");
      await act(async () => {
        menuTrigger.click();
      });
      expect(menuTrigger.getAttribute("aria-expanded")).toBe("true");
      const menuContent = container!.querySelector('[data-testid="mock-menu-content"]')!;
      const menuLabels = [...menuContent.querySelectorAll('[data-menu-label="true"]')].map(
        (el) => el.textContent ?? "",
      );
      expect(menuLabels.length).toBe(2);
      expect(menuLabels[0]).toContain("~/.ssh");
      expect(menuLabels[1]).toContain("Bubblewrap");
      const menuItemIds = [...menuContent.querySelectorAll('[role="menuitem"]')].map((el) =>
        el.getAttribute("data-menu-id"),
      );
      expect(menuItemIds).toEqual(["open-sandbox-panel", "turn-off-sandbox"]);
      expect(menuContent.textContent).not.toContain("slirp4netns");

      const openPanelItem = container!.querySelector(
        '[data-menu-id="open-sandbox-panel"]',
      ) as HTMLButtonElement;
      await act(async () => {
        openPanelItem.click();
      });
      expect(openedSidebarTabs).toEqual([
        { kind: "agent-remote-sandbox", target: { paneId: "right-pane-1" } },
      ]);

      // Right sidebar panel: flat layout with purpose description + workspace & static Offline policy (never exposes raw slirp4netns error stack)
      const sidebarPanel = container!.querySelector('[data-testid="sandbox-sidebar-panel"]')!;
      expect(sidebarPanel).toBeTruthy();
      expect(sidebarPanel.textContent).not.toContain("slirp4netns");
      expect(container!.querySelector('[data-testid="sandbox-purpose-text"]')?.textContent).toContain(
        "~/.ssh",
      );
      expect(container!.querySelector('[data-testid="sandbox-basic-facts"]')).toBeTruthy();
      expect(container!.querySelector('[data-testid="sandbox-workspace-path"]')?.textContent).toBe(
        "/workspace/demo",
      );
      expect(container!.querySelector('[data-testid="sandbox-network-static"]')?.textContent).toBe(
        "Offline",
      );
      expect(container!.querySelector('[data-testid="sandbox-network-switch"]')).toBeNull();
      expect(sidebarPanel.querySelector('[data-dsh-primitive="Tag"]')).toBeNull();

      const auditItem = container!.querySelector(
        '[data-testid="sandbox-audit-item-sandbox_bash"]',
      )!;
      expect(auditItem).toBeTruthy();
      expect(auditItem.textContent).toContain("bash");
      expect(auditItem.textContent).not.toContain("sandbox_bash");
      expect(
        auditItem.querySelector('[data-dsh-primitive="StateDot"]')?.getAttribute("data-size"),
      ).toBe("6");

      // Clear audit log -> shows empty state while enabled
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

      // Turn sandbox OFF when auditEvents is empty -> chevron disappears AND sidebar renders nothing below row 1
      await act(async () => {
        pillToggle.click();
      });
      expect(pill.getAttribute("data-enabled")).toBe("false");
      expect(container!.querySelector('[data-testid="sandbox-pill-menu-trigger"]')).toBeNull();
      expect(container!.querySelector('[data-testid="sandbox-activity-section"]')).toBeNull();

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

  it("shows Allow network toggle when canEnforcePublicOnlyNetwork=true, hides P2P transport when unavailable, and filters dsh from local ACP entries", async () => {
    const { SandboxPill } = await import("../src/client/sandbox-pill.tsx");
    const { SandboxSidebarPanel } = await import("../src/client/sandbox-sidebar.tsx");
    const { AgentRemoteSettingsPage } = await import(
      "../src/client/settings-page.tsx"
    );
    const { buildManagedAcpEntries } = await import("../src/host/acp-sync.ts");
    const { DEFAULT_LOCAL_SERVER_CONFIG } = await import("../src/shared/types.ts");

    expect(DEFAULT_LOCAL_SERVER_CONFIG.preferSandboxPlacement).toBe(true);

    const entries = buildManagedAcpEntries({
      binaryPath: "/opt/agent-remote",
      localConfig: { ...DEFAULT_LOCAL_SERVER_CONFIG, exposeLocalRuntime: true },
      localState: {
        status: "stopped",
        pid: null,
        webUrl: null,
        sshAddress: null,
        sshFingerprint: null,
        initialAdminPassword: null,
        error: null,
        sandboxAvailable: true,
        agents: [
          {
            id: "dsh",
            name: "DSH",
            via: "executable",
            version: "0.3.0",
            agentPlacement: ["inside", "outside"],
          },
          {
            id: "claude",
            name: "Claude Code",
            via: "executable",
            version: "2.0.0",
            agentPlacement: ["inside", "outside"],
          },
        ],
      },
      localDataDir: "/tmp/ar-data",
      remoteCards: [],
      getCardClientConfigPath: (id) => `/tmp/${id}.json`,
    });
    expect(Object.keys(entries)).toEqual(["ar-local-claude"]);

    let sandboxState: SessionSandboxState = {
      sessionId: "sess-net-1",
      enabled: true,
      binaryReady: true,
      networkMode: "public-only",
      effectiveNetworkMode: "public-only",
      workspacePath: "/workspace/demo",
      workerStatus: "idle",
      workerError: null,
      backend: "bubblewrap",
      canEnforceNoneNetwork: true,
      canEnforcePublicOnlyNetwork: true,
      publicOnlyUnavailableReason: null,
      auditEvents: [],
      updatedAt: new Date().toISOString(),
    };

    const mockApi: AgentRemoteRpcApi = {
      ...noInvites,
      async getState() {
        return {
          hostname: "dev-mac.local",
          settings: {
            sandboxFeatureEnabled: true,
            localServer: { ...DEFAULT_LOCAL_SERVER_CONFIG, enabled: false, exposeLocalRuntime: false },
            remoteServers: [],
          },
          binary: {
            state: "ready",
            binaryPath: "/cache/agent-remote",
            version: "0.1.0",
            source: "cache",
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
            initialAdminPassword: null,
            error: null,
            agents: [],
            sandboxAvailable: true,
          },
          acpAdapterInstalled: true,
          acpAdapterRecommendedSpec: "@zaimokuza/dsh-acp-adapter",
          syncedEntryIds: [],
          dshRemoteHost: { installed: false, registered: false },
          dshRemoteClient: { available: false },
          networkInterfaces: [
            {
              address: "127.0.0.1",
              label: "Localhost · 127.0.0.1",
              interfaceName: "lo",
              kind: "loopback",
            },
            {
              address: "0.0.0.0",
              label: "All Interfaces · 0.0.0.0",
              interfaceName: "any",
              kind: "any",
            },
            {
              address: "203.0.113.9",
              label: "Public · 203.0.113.9",
              interfaceName: "eth1",
              kind: "wan",
            },
            {
              address: "192.168.1.10",
              label: "LAN · 192.168.1.10",
              interfaceName: "eth0",
              kind: "lan",
            },
            {
              address: "10.0.0.5",
              label: "LAN · 10.0.0.5",
              interfaceName: "wlan0",
              kind: "lan",
            },
            {
              address: "100.64.1.2",
              label: "Tailscale · 100.64.1.2",
              interfaceName: "tailscale0",
              kind: "tailscale",
            },
          ],
          sandboxCapabilities: {
            canEnforceNoneNetwork: true,
            canEnforcePublicOnlyNetwork: true,
          },
          sharedMembers: [],
        };
      },
      async setBinaryPath() {
        return this.getState();
      },
      async ensureBinary() {
        return this.getState();
      },
      async updateLocalServer() {
        return this.getState();
      },
      async suggestLocalPorts(input) {
        return {
          baseIp: input.baseIp,
          ipBindable: true,
          sshPort: input.preferredSshPort ?? 2222,
          webPort: input.preferredWebPort ?? 3000,
          sshPortChanged: false,
          webPortChanged: false,
        };
      },
      async probeLocalAgents() {
        return this.getState();
      },
      async saveRemoteServer() {
        return this.getState();
      },
      async deleteRemoteServer() {
        return this.getState();
      },
      async toggleRemoteServer() {
        return this.getState();
      },
      async probeRemoteServer() {
        return this.getState();
      },
      async listDshRemoteDevices() {
        return [];
      },
      async installAcpAdapter() {
        return this.getState();
      },
      async setSandboxFeatureEnabled() {
        return this.getState();
      },
      async getSessionSandbox() {
        return structuredClone(sandboxState);
      },
      async setSessionSandbox(_sessionId, patch) {
        const nextMode = patch.networkMode ?? sandboxState.networkMode;
        sandboxState = {
          ...sandboxState,
          enabled: patch.enabled ?? sandboxState.enabled,
          networkMode: nextMode,
          effectiveNetworkMode: nextMode,
        };
        return structuredClone(sandboxState);
      },
      async clearSessionSandboxAudit() {
        return structuredClone(sandboxState);
      },
      async createSharedMember() {
        return this.getState();
      },
      async updateSharedMember() {
        return this.getState();
      },
      async deleteSharedMember() {
        return this.getState();
      },
    };

    const { createRoot } = await import("react-dom/client");
    const sandboxBus = await import("../src/client/sandbox-bus.ts");
    sandboxBus.emitSandboxFeatureEnabled(true);
    root = createRoot(container!);

    await act(async () => {
      root!.render(
        React.createElement(
          "div",
          null,
          React.createElement(SandboxPill, {
            api: mockApi,
            sessionId: "sess-net-1",
            locale: "zh",
          }),
          React.createElement(SandboxSidebarPanel, {
            api: mockApi,
            sessionId: "sess-net-1",
            locale: "zh",
          }),
          React.createElement(AgentRemoteSettingsPage, {
            api: mockApi,
            locale: "zh",
          }),
        ),
      );
    });

    // Installed adapters still show the package name and copy action.
    const adapter = container!.querySelector('[data-testid="optional-acp-adapter"]')!;
    expect(adapter.querySelector('[data-testid="acp-adapter-package"]')?.textContent).toBe("@zaimokuza/dsh-acp-adapter");
    expect(adapter.querySelector('[data-testid="acp-adapter-status"]')?.textContent).toBe("已安装");
    expect(adapter.querySelector('[data-testid="copy-acp-package"]')).toBeTruthy();
    // The runtime remains accessible when no custom path is set
    expect(container!.querySelector('[data-testid="binary-footer-section"]')).toBeTruthy();
    // The remote empty state explains both available transports.
    expect(container!.querySelector('[data-testid="remote-servers-empty"]')?.textContent).toContain("SSH");
    expect(container!.querySelector('[data-testid="local-agent-badges"]')).toBeNull();

    // First-enable modal in zh locale shows Chinese title/button & strict NIC order with semantic prefixes
    const zhLocalSwitch = container!.querySelector(
      '[data-testid="local-enabled-switch"] button[role="switch"]',
    ) as HTMLButtonElement;
    await act(async () => {
      zhLocalSwitch.click();
    });
    const zhModal = container!.querySelector(
      '[data-testid="local-sharing-section"] .ar-inline-editor',
    ) as HTMLElement;
    expect(zhModal?.getAttribute("aria-label")).toBe("开启 SSH 直连");
    expect(
      container!.querySelector('[data-testid="local-apply-ports-btn"]')?.textContent,
    ).toBe("开启");
    const zhIpSelect = container!.querySelector(
      '[data-testid="local-ip-select"]',
    ) as HTMLSelectElement;
    expect([...zhIpSelect.options].map((o) => o.textContent)).toEqual([
      "Tailscale · 100.64.1.2",
      "局域网 · 10.0.0.5 (wlan0)",
      "局域网 · 192.168.1.10 (eth0)",
      "公网 · 203.0.113.9",
      "所有网卡 · 0.0.0.0",
      "本机 (localhost) · 127.0.0.1",
      "自定义 IP...",
    ]);
    await act(async () => {
      (
        container!.querySelector(
          '[data-testid="local-modal-cancel"]',
        ) as HTMLButtonElement
      ).click();
    });

    // Open add server modal with dshRemoteClient.available=false -> no transport SegmentedControl
    const addBtn = container!.querySelector(
      '[data-testid="add-remote-server-btn"]',
    ) as HTMLButtonElement;
    await act(async () => {
      addBtn.click();
    });
    expect(container!.querySelector('[data-testid="remote-transport-section"]')).toBeNull();

    // SandboxPill menu includes toggle-network + open-sandbox-panel when canPublicOnly=true
    const menuTrigger = container!.querySelector(
      '[data-testid="sandbox-pill-menu-trigger"]',
    ) as HTMLButtonElement;
    await act(async () => {
      menuTrigger.click();
    });
    const menuItemIds = [
      ...container!.querySelectorAll('[data-testid="mock-menu-content"] [role="menuitem"]'),
    ].map((el) => el.getAttribute("data-menu-id"));
    expect(menuItemIds).toEqual([
      "toggle-network",
      "open-sandbox-panel",
      "turn-off-sandbox",
    ]);

    // Sidebar renders Allow network switch when enabled && canPublicOnly
    const netSwitch = container!.querySelector(
      '[data-testid="sandbox-network-switch"] button[role="switch"]',
    ) as HTMLButtonElement;
    expect(netSwitch).toBeTruthy();
    expect(netSwitch.getAttribute("aria-checked")).toBe("true");
    await act(async () => {
      netSwitch.click();
    });
    expect(netSwitch.getAttribute("aria-checked")).toBe("false");
    expect(sandboxState.effectiveNetworkMode).toBe("none");
  });

  it("falls back synchronously to execCommand copy in non-HTTPS contexts, respects modal focus trap, never fakes Copied on failure, and degrades paste UI safely", async () => {
    const { AgentRemoteSettingsPage } = await import(
      "../src/client/settings-page.tsx"
    );
    const { DEFAULT_LOCAL_SERVER_CONFIG } = await import(
      "../src/shared/types.ts"
    );

    // Simulate non-HTTPS IP access (e.g. http://159.195.245.151:3080)
    Object.defineProperty(domWindow!, "isSecureContext", {
      configurable: true,
      value: false,
    });
    Object.defineProperty(domWindow!.navigator, "clipboard", {
      configurable: true,
      value: undefined,
    });

    interface CopyCapture {
      value: string;
      parentRole: string | null;
      inDialog: boolean;
      readOnly: boolean;
      ariaHidden: string | null;
      syncDuringClick: boolean;
    }

    const captures: CopyCapture[] = [];
    let execCommandResult = true;
    let inClickHandler = false;

    const origExecCommand = (
      domWindow!.document as unknown as {
        execCommand?: (cmd: string) => boolean;
      }
    ).execCommand;

    Object.defineProperty(domWindow!.document, "execCommand", {
      configurable: true,
      writable: true,
      value: (cmd: string) => {
        if (cmd !== "copy") return false;
        const active = domWindow!.document.activeElement as unknown as
          | HTMLTextAreaElement
          | null;
        const parent = active?.parentElement ?? null;
        captures.push({
          value: active?.value ?? "",
          parentRole: parent?.getAttribute("role") ?? null,
          inDialog: Boolean(active?.closest('[role="dialog"]')),
          readOnly: Boolean(active?.readOnly),
          ariaHidden: active?.getAttribute("aria-hidden") ?? null,
          syncDuringClick: inClickHandler,
        });
        return execCommandResult;
      },
    });

    try {
      const mockApi: AgentRemoteRpcApi = {
        ...noInvites,
        async getState() {
          return {
            hostname: "prod-http-box",
            settings: {
              localServer: {
                ...DEFAULT_LOCAL_SERVER_CONFIG,
                configured: true,
                enabled: true,
                baseIp: "159.195.245.151",
                sshPort: 2222,
                webPort: 3000,
              },
              remoteServers: [],
            },
            binary: {
              state: "ready",
              binaryPath: "/cache/agent-remote",
              version: "0.1.0",
              source: "cache",
              downloadedBytes: 100,
              totalBytes: 100,
              percent: 100,
              error: null,
            },
            localServer: {
              status: "running",
              pid: 4321,
              webUrl: "http://159.195.245.151:3000",
              sshAddress: "159.195.245.151:2222",
              sshFingerprint: "SHA256:httpboxfp",
              initialAdminPassword: "init-secret-pw-999",
              error: null,
              agents: [],
              sandboxAvailable: true,
            },
            acpAdapterInstalled: false,
            acpAdapterRecommendedSpec: "@zaimokuza/dsh-acp-adapter@0.3.0-rc.4.6",
            syncedEntryIds: [],
            dshRemoteHost: { installed: false, registered: false },
            dshRemoteClient: { available: true },
            networkInterfaces: [
              {
                address: "159.195.245.151",
                label: "Public · 159.195.245.151",
                interfaceName: "eth0",
                kind: "wan",
              },
            ],
            sandboxCapabilities: {
              canEnforceNoneNetwork: true,
              canEnforcePublicOnlyNetwork: false,
            },
            sharedMembers: [
              {
                id: "mem-bob",
                username: "bob",
                banned: false,
                disabledAgents: [],
                shareSecret: "bobSecret24CharsToken123",
              },
            ],
          };
        },
        async setBinaryPath() {
          return this.getState();
        },
        async ensureBinary() {
          return this.getState();
        },
        async updateLocalServer() {
          return this.getState();
        },
        async suggestLocalPorts(input) {
          return {
            baseIp: input.baseIp,
            ipBindable: true,
            sshPort: input.preferredSshPort ?? 2222,
            webPort: input.preferredWebPort ?? 3000,
            sshPortChanged: false,
            webPortChanged: false,
          };
        },
        async probeLocalAgents() {
          return this.getState();
        },
        async saveRemoteServer() {
          return this.getState();
        },
        async deleteRemoteServer() {
          return this.getState();
        },
        async toggleRemoteServer() {
          return this.getState();
        },
        async probeRemoteServer() {
          return this.getState();
        },
        async listDshRemoteDevices() {
          return [
            {
              id: "dev-p2p-1",
              name: "Office GPU",
              online: true,
              platform: "linux",
            },
          ];
        },
        async installAcpAdapter() {
          return this.getState();
        },
        async setSandboxFeatureEnabled() {
          return this.getState();
        },
        async getSessionSandbox() {
          throw new Error("not used");
        },
        async setSessionSandbox() {
          throw new Error("not used");
        },
        async clearSessionSandboxAudit() {
          throw new Error("not used");
        },
        async createSharedMember() {
          return this.getState();
        },
        async updateSharedMember() {
          return this.getState();
        },
        async deleteSharedMember() {
          return this.getState();
        },
      };

      const { createRoot } = await import("react-dom/client");
      root = createRoot(container!);

      await act(async () => {
        root!.render(
          React.createElement(AgentRemoteSettingsPage, {
            api: mockApi,
            locale: "zh",
          }),
        );
      });

      const expectedShareUri =
        "agent-remote://bob:bobSecret24CharsToken123@159.195.245.151:2222?fp=SHA256%3Ahttpboxfp";

      // 1. Click member-copy-uri-mem-bob in non-HTTPS context -> synchronous execCommand("copy") & shows "已复制"
      expect(container!.querySelector('[data-testid="copy-share-link-btn"]')).toBeNull();
      const copyShareBtn = container!.querySelector(
        '[data-testid="member-copy-uri-mem-bob"]',
      ) as HTMLButtonElement;
      expect(copyShareBtn).toBeTruthy();
      await act(async () => {
        inClickHandler = true;
        copyShareBtn.click();
        inClickHandler = false;
      });
      expect(captures).toHaveLength(1);
      expect(captures[0]!.value).toBe(expectedShareUri);
      expect(captures[0]!.syncDuringClick).toBe(true);
      expect(captures[0]!.readOnly).toBe(true);
      expect(captures[0]!.ariaHidden).toBe("true");
      expect(domWindow!.document.querySelectorAll("textarea")).toHaveLength(0);
      expect(copyShareBtn.textContent).toContain("已复制");

      // 2. Copy only the versioned package name, including in non-HTTPS contexts.
      const copyPackage = container!.querySelector('[data-testid="copy-acp-package"]') as HTMLButtonElement;
      expect(copyPackage.getAttribute("aria-label")).toBe("复制包名和版本号");
      await act(async () => {
        inClickHandler = true;
        copyPackage.click();
        inClickHandler = false;
      });
      expect(captures[1]?.value).toBe("@zaimokuza/dsh-acp-adapter@0.3.0-rc.4.6");
      expect(captures[1]?.value).toBe(container!.querySelector('[data-testid="acp-adapter-package"]')?.textContent);
      expect(captures[1]?.syncDuringClick).toBe(true);
      expect(copyPackage.getAttribute("aria-label")).toBe("已复制");

      // 3. When execCommand("copy") returns false -> button does NOT say "已复制" & error banner shows manual copy text
      execCommandResult = false;
      const copyShareBtnAfter = container!.querySelector(
        '[data-testid="member-copy-uri-mem-bob"]',
      ) as HTMLButtonElement;
      await act(async () => {
        copyShareBtnAfter.click();
      });
      expect(copyShareBtnAfter.textContent).not.toContain("已复制");
      expect(copyShareBtnAfter.textContent).toContain("复制连接串");
      const errorBanner = container!.querySelector(
        '[data-testid="agent-remote-error"]',
      ) as HTMLElement;
      expect(errorBanner).toBeTruthy();
      expect(errorBanner.textContent).toContain("复制失败，请手动复制：");
      expect(errorBanner.textContent).toContain(expectedShareUri);

      // 4. Open RemoteServerEditor in !canReadClipboard -> hides remote-paste-uri-btn, host input paste still auto-fills
      const addRemoteBtn = container!.querySelector(
        '[data-testid="add-remote-server-btn"]',
      ) as HTMLButtonElement;
      await act(async () => {
        addRemoteBtn.click();
      });
      expect(
        container!.querySelector('[data-testid="remote-paste-uri-btn"]'),
      ).toBeNull();
      const hostInput = container!.querySelector(
        '[data-testid="remote-input-host"]',
      ) as HTMLInputElement;
      expect(hostInput).toBeTruthy();
      await act(async () => {
        setInputValue(
          hostInput,
          "agent-remote://alice@159.195.245.151:2222?fp=SHA256:httpfp&name=HTTP+Box",
        );
      });
      expect(hostInput.value).toBe("159.195.245.151:2222");
      expect(
        (
          container!.querySelector(
            '[data-testid="remote-input-username"]',
          ) as HTMLInputElement
        ).value,
      ).toBe("alice");
      expect(
        container!.querySelector('[data-testid="remote-preset-fingerprint"]')
          ?.textContent,
      ).toContain("SHA256:httpfp");

      // Adding a Remote device never offers SSH link paste, even without clipboard access.
      const p2pTab = container!.querySelector(
        "#ar-remote-transport-dsh-remote-p2p",
      ) as HTMLButtonElement;
      await act(async () => {
        p2pTab.click();
      });
      expect(
        container!.querySelector('[data-testid="remote-paste-uri-btn"]'),
      ).toBeNull();
      expect(container!.querySelector('[data-testid="remote-p2p-paste-input"]')).toBeNull();
      expect(container!.querySelector('[data-testid="remote-input-username"]')).toBeNull();
      expect(container!.querySelector('[data-testid="remote-input-password"]')).toBeNull();
      expect(container!.querySelector('[data-testid="stream-auth-help"]')?.textContent).toContain("dsh-agent-share");

      await act(async () => {
        (
          container!.querySelector(
            '[data-testid="remote-modal-cancel"]',
          ) as HTMLButtonElement
        ).click();
      });

      // 6. Secure context: readText() throws NotAllowedError -> focuses #ar-remote-host & shows permission hint (not pasteInvalid); writeText() reject falls back to execCommand
      Object.defineProperty(domWindow!, "isSecureContext", {
        configurable: true,
        value: true,
      });
      Object.defineProperty(domWindow!.navigator, "clipboard", {
        configurable: true,
        value: {
          async writeText() {
            throw new DOMException("Write denied", "NotAllowedError");
          },
          async readText() {
            throw new DOMException("Read denied", "NotAllowedError");
          },
        },
      });
      execCommandResult = true;

      await act(async () => {
        copyShareBtnAfter.click();
      });
      expect(copyShareBtnAfter.textContent).toContain("已复制");

      await act(async () => {
        addRemoteBtn.click();
      });
      const pasteBtn = container!.querySelector(
        '[data-testid="remote-paste-uri-btn"]',
      ) as HTMLButtonElement;
      expect(pasteBtn).toBeTruthy();
      await act(async () => {
        pasteBtn.click();
      });
      const secureHostInput = container!.querySelector(
        '[data-testid="remote-input-host"]',
      ) as HTMLInputElement;
      expect(domWindow!.document.activeElement as unknown).toBe(secureHostInput);
      const modalForm = container!.querySelector(
        '[data-testid="remote-server-modal"]',
      ) as HTMLElement;
      expect(modalForm.textContent).toContain("Ctrl+V / ⌘V");
      expect(modalForm.textContent).not.toContain("未检测到有效的");
    } finally {
      Object.defineProperty(domWindow!.document, "execCommand", {
        configurable: true,
        writable: true,
        value: origExecCommand,
      });
    }
  });

  it("hot-hides SandboxPill & unregisters sidebarRightTabs when global Session Sandbox switch is turned off, and auto-hides SandboxPill for acp-* providers", async () => {
    const clientMod = await import("../src/client/index.tsx");
    const sandboxBus = await import("../src/client/sandbox-bus.ts");
    const { DEFAULT_LOCAL_SERVER_CONFIG } = await import("../src/shared/types.ts");

    // Ensure clean starting state
    sandboxBus.emitSandboxFeatureEnabled(true);

    let featureEnabled = true;
    let sandboxState: SessionSandboxState = {
      sessionId: "sess-stage18",
      enabled: true,
      binaryReady: true,
      networkMode: "none",
      effectiveNetworkMode: "none",
      workspacePath: "/home/dev/projects/my-app",
      workerStatus: "running",
      workerError: null,
      backend: "bubblewrap",
      canEnforceNoneNetwork: true,
      canEnforcePublicOnlyNetwork: false,
      publicOnlyUnavailableReason: null,
      auditEvents: [],
      updatedAt: new Date().toISOString(),
    };

    const { namespace } = createMockTypertRemoteNamespace({
      hostname: "stage18-box",
      settings: {
        sandboxFeatureEnabled: true,
        localServer: { ...DEFAULT_LOCAL_SERVER_CONFIG },
        remoteServers: [],
      },
      binary: {
        state: "ready",
        binaryPath: "/opt/agent-remote",
        version: "0.1.0",
        source: "cache",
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
        initialAdminPassword: null,
        error: null,
        agents: [],
        sandboxAvailable: true,
      },
      acpAdapterInstalled: true,
      acpAdapterRecommendedSpec: "@zaimokuza/dsh-acp-adapter",
      syncedEntryIds: [],
      dshRemoteHost: { installed: false, registered: false },
      dshRemoteClient: { available: false },
      networkInterfaces: [],
      sandboxCapabilities: {
        canEnforceNoneNetwork: true,
        canEnforcePublicOnlyNetwork: false,
      },
      sharedMembers: [],
    });

    const origSetFeature = namespace.setSandboxFeatureEnabled;
    namespace.setSandboxFeatureEnabled = async (enabled: boolean) => {
      featureEnabled = enabled;
      if (!enabled) {
        sandboxState = { ...sandboxState, enabled: false };
      }
      return origSetFeature(enabled);
    };
    namespace.getSessionSandbox = async () => ({
      ok: true,
      value: structuredClone(sandboxState),
    });
    namespace.setSessionSandbox = async (_id, patch) => {
      sandboxState = {
        ...sandboxState,
        enabled: patch.enabled ?? sandboxState.enabled,
      };
      return { ok: true, value: structuredClone(sandboxState) };
    };

    const registeredTabs = new Map<string, Record<string, unknown>>();
    const activeSlots = new Map<
      string,
      React.ComponentType<Record<string, unknown>>
    >();

    const ctx: Record<string, unknown> = {
      locale: { getLocale: () => ({ active: "zh" }) },
      remote: {
        $mount: async () => () => {},
        agentRemote: namespace,
      },
      sidebarRightTabs: {
        register(tab: Record<string, unknown>) {
          const id = String(tab.id);
          registeredTabs.set(id, tab);
          return () => {
            registeredTabs.delete(id);
          };
        },
      },
      slots: {
        inject(_name: string, factory: () => (() => void) | void) {
          return factory();
        },
        register(
          options: { name: string },
          comp: React.ComponentType<Record<string, unknown>>,
        ) {
          activeSlots.set(options.name, comp);
          return () => {
            activeSlots.delete(options.name);
          };
        },
      },
    };

    const cleanup = await clientMod.apply(ctx as unknown as Parameters<typeof clientMod.apply>[0]);
    try {
      expect(registeredTabs.has(clientMod.SANDBOX_TAB_DEFINITION_ID)).toBe(true);

      const SettingsSlot = activeSlots.get("plugins.bundle.config")!;
      const PillSlot = activeSlots.get("conversation.input.left")!;

      let currentSelection: {
        next?: { provider?: string } | null;
        lastUsed?: { provider?: string } | null;
      } = { next: { provider: "deepseek" } };

      const useProjection = (name: string) =>
        name === "modelSelection" ? currentSelection : undefined;

      function Harness() {
        return React.createElement(
          "div",
          null,
          React.createElement(SettingsSlot, { locale: "zh" }),
          React.createElement(PillSlot, {
            sessionId: "sess-stage18",
            locale: "zh",
            useProjection,
          }),
        );
      }

      const { createRoot } = await import("react-dom/client");
      root = createRoot(container!);
      await act(async () => {
        root!.render(React.createElement(Harness));
      });

      // Initially visible for non-acp provider, settings shows Session Sandbox switch ON
      expect(container!.querySelector('[data-testid="sandbox-feature-section"]')).toBeTruthy();
      const featureSwitch = container!.querySelector(
        '[data-testid="sandbox-feature-switch"] button[role="switch"]',
      ) as HTMLButtonElement;
      expect(featureSwitch.getAttribute("aria-checked")).toBe("true");
      expect(container!.querySelector('[data-testid="sandbox-pill"]')).toBeTruthy();

      // Clicking turn-off-sandbox in menu turns off current session sandbox
      const menuTrigger = container!.querySelector(
        '[data-testid="sandbox-pill-menu-trigger"]',
      ) as HTMLButtonElement;
      await act(async () => {
        menuTrigger.click();
      });
      const turnOffItem = container!.querySelector(
        '[data-menu-id="turn-off-sandbox"]',
      ) as HTMLButtonElement;
      expect(turnOffItem).toBeTruthy();
      await act(async () => {
        turnOffItem.click();
      });
      expect(sandboxState.enabled).toBe(false);

      // Toggle global Session Sandbox switch OFF -> pill immediately disappears & sidebar tab unregistered
      await act(async () => {
        featureSwitch.click();
      });
      expect(featureEnabled).toBe(false);
      expect(featureSwitch.getAttribute("aria-checked")).toBe("false");
      expect(container!.querySelector('[data-testid="sandbox-pill"]')).toBeNull();
      expect(registeredTabs.has(clientMod.SANDBOX_TAB_DEFINITION_ID)).toBe(false);

      // Toggle global switch back ON -> pill & sidebar tab immediately restored
      await act(async () => {
        featureSwitch.click();
      });
      expect(featureEnabled).toBe(true);
      expect(container!.querySelector('[data-testid="sandbox-pill"]')).toBeTruthy();
      expect(registeredTabs.has(clientMod.SANDBOX_TAB_DEFINITION_ID)).toBe(true);

      // Switch active provider to acp-* via next -> SandboxPill automatically returns null
      currentSelection = { next: { provider: "acp-ar-gpu-claude" } };
      await act(async () => {
        root!.render(React.createElement(Harness));
      });
      expect(container!.querySelector('[data-testid="sandbox-pill"]')).toBeNull();

      // Switch active provider to acp-* via lastUsed (next undefined) -> still hidden
      currentSelection = { lastUsed: { provider: "acp-codex" } };
      await act(async () => {
        root!.render(React.createElement(Harness));
      });
      expect(container!.querySelector('[data-testid="sandbox-pill"]')).toBeNull();

      // Switch back to native provider -> SandboxPill reappears
      currentSelection = { next: { provider: "anthropic" } };
      await act(async () => {
        root!.render(React.createElement(Harness));
      });
      expect(container!.querySelector('[data-testid="sandbox-pill"]')).toBeTruthy();
    } finally {
      sandboxBus.emitSandboxFeatureEnabled(true);
      await cleanup();
    }
  });

  it("SandboxPillSlot uses modelDirectories + remote.llm allowlist and hides on blank acp-* defaults, loading, and non-builtin providers", async () => {
    const clientMod = await import("../src/client/index.tsx");
    const sandboxBus = await import("../src/client/sandbox-bus.ts");
    const { DEFAULT_LOCAL_SERVER_CONFIG } = await import("../src/shared/types.ts");
    const { namespace } = createMockTypertRemoteNamespace({
      hostname: "builtin-test-box",
      settings: {
        sandboxFeatureEnabled: true,
        localServer: { ...DEFAULT_LOCAL_SERVER_CONFIG },
        remoteServers: [],
      },
      binary: {
        state: "ready",
        binaryPath: "/opt/agent-remote",
        version: "0.1.0",
        source: "cache",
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
        initialAdminPassword: null,
        error: null,
        agents: [],
        sandboxAvailable: true,
      },
      acpAdapterInstalled: true,
      acpAdapterRecommendedSpec: "@zaimokuza/dsh-acp-adapter",
      syncedEntryIds: [],
      dshRemoteHost: { installed: false, registered: false },
      dshRemoteClient: { available: false },
      networkInterfaces: [],
      sandboxCapabilities: {
        canEnforceNoneNetwork: true,
        canEnforcePublicOnlyNetwork: false,
      },
      sharedMembers: [],
    });
    sandboxBus.emitSandboxFeatureEnabled(true);

    namespace.getSessionSandbox = async (sessionId: string) => ({
      ok: true,
      value: {
        sessionId,
        enabled: true,
        binaryReady: true,
        networkMode: "none",
        effectiveNetworkMode: "none",
        canEnforceNoneNetwork: true,
        canEnforcePublicOnlyNetwork: false,
        publicOnlyUnavailableReason: null,
        backend: "bubblewrap",
        workspacePath: "/tmp/ws",
        workerStatus: "idle",
        workerError: null,
        auditEvents: [],
        updatedAt: new Date().toISOString(),
      },
    });

    type DirSnap = {
      current?: { provider?: string; model?: string } | null;
      pending?: { provider?: string; model?: string } | null;
      status?: "idle" | "loading" | "selecting" | "ready" | "error";
    };
    let dirSnapshot: DirSnap = { current: null, pending: null, status: "idle" };
    const dirListeners = new Set<() => void>();
    let loadCalls = 0;
    let resolveLoad: (() => void) | null = null;
    const setDirSnapshot = (next: DirSnap) => {
      dirSnapshot = next;
      for (const fn of dirListeners) fn();
    };

    const directory = {
      store: {
        getSnapshot: () => dirSnapshot,
        subscribe: (fn: () => void) => {
          dirListeners.add(fn);
          return () => {
            dirListeners.delete(fn);
          };
        },
      },
      load: () => {
        loadCalls += 1;
        setDirSnapshot({ current: null, pending: null, status: "loading" });
        return new Promise<void>((resolve) => {
          resolveLoad = resolve;
        });
      },
    };

    let resolveProviders!: (val: {
      ok: true;
      value: Array<{ provider: string; settingsNs: string }>;
    }) => void;
    const activeSlots = new Map<
      string,
      React.ComponentType<Record<string, unknown>>
    >();
    const remoteEventListeners = new Map<string, () => void>();

    const ctx: Record<string, unknown> = {
      locale: { getLocale: () => ({ active: "zh" }) },
      remote: {
        $mount: async () => () => {},
        $on: (event: string, listener: () => void) => {
          remoteEventListeners.set(event, listener);
          return () => {
            remoteEventListeners.delete(event);
          };
        },
        agentRemote: namespace,
        llm: {
          listConfigurableProviders: () =>
            new Promise((resolve) => {
              resolveProviders = resolve;
            }),
        },
      },
      inject: (
        deps: readonly string[],
        cb: (subCtx: Record<string, unknown>) => (() => void) | void,
      ) => {
        if (deps.includes("modelDirectories")) {
          return cb({
            modelDirectories: {
              directoryFor: (sessionId: string) => {
                expect(sessionId).toBe("sess-blank");
                return directory;
              },
            },
          });
        }
        return undefined;
      },
      slots: {
        inject(_name: string, factory: () => (() => void) | void) {
          return factory();
        },
        register(
          options: { name: string },
          comp: React.ComponentType<Record<string, unknown>>,
        ) {
          activeSlots.set(options.name, comp);
          return () => {
            activeSlots.delete(options.name);
          };
        },
      },
    };

    const cleanup = await clientMod.apply(ctx as unknown as Parameters<typeof clientMod.apply>[0]);
    try {
      const PillSlot = activeSlots.get("conversation.input.left")!;
      // Blank draft session: projection has neither next nor lastUsed
      const useProjection = (name: string) =>
        name === "modelSelection"
          ? { next: undefined, lastUsed: undefined }
          : undefined;

      const { createRoot } = await import("react-dom/client");
      root = createRoot(container!);
      await act(async () => {
        root!.render(
          React.createElement(PillSlot, {
            sessionId: "sess-blank",
            locale: "zh",
            useProjection,
          }),
        );
      });

      // Triggered directory.load() from idle and stays hidden while loading (no flash)
      expect(loadCalls).toBe(1);
      expect(container!.querySelector('[data-testid="sandbox-pill"]')).toBeNull();

      // Resolve directory to blank default acp-* agent AND resolve configurable providers
      await act(async () => {
        resolveProviders({
          ok: true,
          value: [
            { provider: "deepseek-account", settingsNs: "llm-deepseek-account" },
            { provider: "deepseek-official", settingsNs: "llm-deepseek-api-key" },
            { provider: "my-vllm-gateway", settingsNs: "llm-pi-ai" },
            { provider: "third-party-plugin-llm", settingsNs: "some-third-party-ns" },
          ],
        });
        setDirSnapshot({
          current: { provider: "acp-ar-host-gateway-antigravity", model: "default" },
          pending: null,
          status: "ready",
        });
        resolveLoad?.();
      });
      expect(container!.querySelector('[data-testid="sandbox-pill"]')).toBeNull();

      // Non-builtin 3rd-party provider (not in builtin settings namespaces) -> hidden
      await act(async () => {
        setDirSnapshot({
          current: { provider: "external-custom-agent", model: "v1" },
          pending: null,
          status: "ready",
        });
      });
      expect(container!.querySelector('[data-testid="sandbox-pill"]')).toBeNull();

      await act(async () => {
        setDirSnapshot({
          current: { provider: "third-party-plugin-llm", model: "m1" },
          pending: null,
          status: "ready",
        });
      });
      expect(container!.querySelector('[data-testid="sandbox-pill"]')).toBeNull();

      // Built-in deepseek-account -> visible
      await act(async () => {
        setDirSnapshot({
          current: { provider: "deepseek-account", model: "deepseek-chat" },
          pending: null,
          status: "ready",
        });
      });
      expect(container!.querySelector('[data-testid="sandbox-pill"]')).toBeTruthy();

      // Live transition to acp-claude -> hidden immediately
      await act(async () => {
        setDirSnapshot({
          current: { provider: "deepseek-account", model: "deepseek-chat" },
          pending: { provider: "acp-claude", model: "default" },
          status: "selecting",
        });
      });
      expect(container!.querySelector('[data-testid="sandbox-pill"]')).toBeNull();

      // Live transition to custom llm-pi-ai provider -> visible again
      await act(async () => {
        setDirSnapshot({
          current: { provider: "my-vllm-gateway", model: "qwen-coder" },
          pending: null,
          status: "ready",
        });
      });
      expect(container!.querySelector('[data-testid="sandbox-pill"]')).toBeTruthy();

      // Built-in deepseek-official -> visible
      await act(async () => {
        setDirSnapshot({
          current: { provider: "deepseek-official", model: "deepseek-reasoner" },
          pending: null,
          status: "ready",
        });
      });
      expect(container!.querySelector('[data-testid="sandbox-pill"]')).toBeTruthy();
    } finally {
      sandboxBus.emitSandboxFeatureEnabled(true);
      await cleanup();
    }
  });

  it("mounts ACP trigger busy uniform-dimming style on apply and removes it on cleanup", async () => {
    const clientMod = await import("../src/client/index.tsx");
    const { DEFAULT_LOCAL_SERVER_CONFIG } = await import("../src/shared/types.ts");
    const { namespace } = createMockTypertRemoteNamespace({
      hostname: "busy-style-box",
      settings: {
        sandboxFeatureEnabled: true,
        localServer: { ...DEFAULT_LOCAL_SERVER_CONFIG },
        remoteServers: [],
      },
      binary: {
        state: "ready",
        binaryPath: "/opt/agent-remote",
        version: "0.1.0",
        source: "cache",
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
        initialAdminPassword: null,
        error: null,
        agents: [],
        sandboxAvailable: true,
      },
      acpAdapterInstalled: true,
      acpAdapterRecommendedSpec: "@zaimokuza/dsh-acp-adapter",
      syncedEntryIds: [],
      dshRemoteHost: { installed: false, registered: false },
      dshRemoteClient: { available: false },
      networkInterfaces: [],
      sandboxCapabilities: {
        canEnforceNoneNetwork: true,
        canEnforcePublicOnlyNetwork: false,
      },
      sharedMembers: [],
    });

    const ctx: Record<string, unknown> = {
      locale: { getLocale: () => ({ active: "zh" }) },
      remote: {
        $mount: async () => () => {},
        agentRemote: namespace,
      },
    };

    expect(
      domWindow!.document.getElementById(clientMod.ACP_TRIGGER_BUSY_STYLE_ID),
    ).toBeNull();
    const cleanup = await clientMod.apply(
      ctx as unknown as Parameters<typeof clientMod.apply>[0],
    );
    try {
      const styleEl = domWindow!.document.getElementById(
        clientMod.ACP_TRIGGER_BUSY_STYLE_ID,
      );
      expect(styleEl).toBeTruthy();
      expect(styleEl!.textContent).toContain(
        'button:is([data-acp-agent-menu-trigger], [data-acp-expanded-setting]):is(:disabled, [aria-disabled="true"], [aria-busy="true"]) *',
      );
      expect(styleEl!.textContent).toContain(
        "color: var(--dsw-alias-label-dimmed) !important;",
      );
    } finally {
      await cleanup();
    }
    expect(
      domWindow!.document.getElementById(clientMod.ACP_TRIGGER_BUSY_STYLE_ID),
    ).toBeNull();
  });

  it("hides only the ACP workspace command hint and collapses an otherwise empty footer", async () => {
    const { mountAcpTriggerBusyStyle } = await import("../src/client/index.tsx");
    const doc = document;
    const release = mountAcpTriggerBusyStyle(doc);
    const menu = doc.createElement("div");
    menu.setAttribute("role", "menu");
    menu.innerHTML = `
      <div role="presentation">
        <button><span data-plugin="@zaimokuza/dsh-acp-adapter"><span>工作位置</span> <span>本机目录</span></span></button>
      </div>
      <div role="presentation"><div role="presentation">Agent 连接并公布命令后，可在这里查看。</div></div>`;
    const other = menu.cloneNode(true) as HTMLElement;
    other.querySelector("span span")!.textContent = "其他设置";
    doc.body.append(menu, other);
    const footer = menu.lastElementChild!;
    const hint = footer.firstElementChild!;
    const display = (el: Element) => doc.defaultView!.getComputedStyle(el).display;
    const settle = () => new Promise(resolve => setTimeout(resolve, 0));
    await settle();
    expect(display(footer)).toBe("none");
    expect(display(menu.firstElementChild!)).not.toBe("none");
    expect(display(other.lastElementChild!)).not.toBe("none");

    hint.textContent = "Commands appear here when the connected Agent advertises them.";
    const status = doc.createElement("div");
    status.setAttribute("role", "presentation");
    status.textContent = "只读";
    footer.append(status);
    await settle();
    expect(display(footer)).not.toBe("none");
    expect(display(hint)).toBe("none");
    expect(display(status)).not.toBe("none");

    hint.textContent = "连接失败";
    const commands = doc.createElement("button");
    commands.textContent = "Agent 命令";
    menu.firstElementChild!.append(commands);
    await settle();
    expect(display(hint)).not.toBe("none");
    expect(display(commands)).not.toBe("none");
    hint.textContent = "Agent 连接并公布命令后，可在这里查看。";
    await settle();
    expect(display(hint)).toBe("none");
    release?.();
    expect(menu.querySelector("[data-agent-share-command-hint]")).toBeNull();
    expect(display(hint)).not.toBe("none");
  });

  it("Stage 19 UI: SandboxPill shows guidance when !binaryReady, SettingsPage polls download progress & renders local-expose-runtime-section, and RemoteServerEditor auto-fills password from member URI", async () => {
    const { SandboxPill } = await import("../src/client/sandbox-pill.tsx");
    const { AgentRemoteSettingsPage } = await import("../src/client/settings-page.tsx");
    const sandboxBus = await import("../src/client/sandbox-bus.ts");
    const { DEFAULT_LOCAL_SERVER_CONFIG } = await import("../src/shared/types.ts");
    const { createRoot } = await import("react-dom/client");

    sandboxBus.emitSandboxFeatureEnabled(true);

    let setSessionSandboxCalls = 0;
    let pollCount = 0;
    const savedRemoteInputs: Array<{ username?: string; password?: string }> = [];
    let binaryState: "idle" | "checking" | "downloading" | "ready" = "idle";
    let binaryPercent: number | null = null;
    let sandboxEnabled = false;
    let exposeLocalRuntime = true;

    const mockApi: AgentRemoteRpcApi = {
      ...noInvites,
      async getState() {
        if (binaryState === "checking") {
          pollCount += 1;
          binaryState = "downloading";
          binaryPercent = 50;
        } else if (binaryState === "downloading") {
          pollCount += 1;
          binaryState = "ready";
          binaryPercent = 100;
        }
        return {
          hostname: "stage19-ui-box",
          settings: {
            sandboxFeatureEnabled: sandboxEnabled,
            localServer: {
              ...DEFAULT_LOCAL_SERVER_CONFIG,
              exposeLocalRuntime,
            },
            remoteServers: [],
          },
          binary: {
            state: binaryState,
            binaryPath: binaryState === "ready" ? "/cache/agent-remote" : null,
            version: "0.1.0",
            source: binaryState === "ready" ? "download" : null,
            downloadedBytes: binaryPercent ?? 0,
            totalBytes: 100,
            percent: binaryPercent,
            error: null,
          },
          localServer: {
            status: "stopped",
            pid: null,
            webUrl: null,
            sshAddress: null,
            sshFingerprint: null,
            initialAdminPassword: null,
            error: null,
            agents: [],
            sandboxAvailable: false,
          },
          acpAdapterInstalled: false,
          acpAdapterRecommendedSpec: "@zaimokuza/dsh-acp-adapter@0.3.0-rc.4.6",
          syncedEntryIds: [],
          dshRemoteHost: { installed: false, registered: false },
          dshRemoteClient: { available: false },
          networkInterfaces: [],
          sandboxCapabilities: {
            canEnforceNoneNetwork: false,
            canEnforcePublicOnlyNetwork: false,
          },
          sharedMembers: [],
        };
      },
      async setBinaryPath() {
        return this.getState();
      },
      async ensureBinary() {
        binaryState = "ready";
        binaryPercent = 100;
        return this.getState();
      },
      async updateLocalServer(patch) {
        if (patch.exposeLocalRuntime !== undefined) {
          exposeLocalRuntime = patch.exposeLocalRuntime;
        }
        return this.getState();
      },
      async suggestLocalPorts(input) {
        return {
          baseIp: input.baseIp,
          ipBindable: true,
          sshPort: input.preferredSshPort ?? 2222,
          webPort: input.preferredWebPort ?? 3000,
          sshPortChanged: false,
          webPortChanged: false,
        };
      },
      async probeLocalAgents() {
        return this.getState();
      },
      async saveRemoteServer(input) {
        savedRemoteInputs.push({ username: input.username, password: input.password });
        return this.getState();
      },
      async deleteRemoteServer() {
        return this.getState();
      },
      async toggleRemoteServer() {
        return this.getState();
      },
      async probeRemoteServer() {
        return this.getState();
      },
      async listDshRemoteDevices() {
        return [];
      },
      async installAcpAdapter() {
        return this.getState();
      },
      async setSandboxFeatureEnabled(enabled) {
        sandboxEnabled = enabled;
        if (enabled && binaryState === "idle") {
          binaryState = "checking";
          binaryPercent = 0;
        }
        return {
          ...(await this.getState()),
          binary: {
            state: "checking",
            binaryPath: null,
            version: "0.1.0",
            source: null,
            downloadedBytes: 0,
            totalBytes: 100,
            percent: 0,
            error: null,
          },
        };
      },
      async getSessionSandbox(sessionId) {
        return {
          sessionId,
          enabled: false,
          binaryReady: false,
          networkMode: "none",
          effectiveNetworkMode: "none",
          workspacePath: "/tmp/ws",
          workerStatus: "idle",
          workerError: null,
          backend: null,
          canEnforceNoneNetwork: false,
          canEnforcePublicOnlyNetwork: false,
          publicOnlyUnavailableReason: null,
          auditEvents: [],
          updatedAt: new Date().toISOString(),
        };
      },
      async setSessionSandbox() {
        setSessionSandboxCalls += 1;
        throw new Error("Should not be called when !binaryReady");
      },
      async clearSessionSandboxAudit() {
        throw new Error("not used");
      },
      async createSharedMember() {
        return this.getState();
      },
      async updateSharedMember() {
        return this.getState();
      },
      async deleteSharedMember() {
        return this.getState();
      },
    };

    root = createRoot(container!);

    // 1. SandboxPill with !binaryReady opens guidance menu and NEVER calls setSessionSandbox
    await act(async () => {
      root!.render(
        React.createElement(SandboxPill, {
          api: mockApi,
          sessionId: "sess-not-ready",
          locale: "zh",
        }),
      );
    });

    const pillToggle = container!.querySelector(
      '[data-testid="sandbox-pill-toggle"]',
    ) as HTMLButtonElement;
    expect(pillToggle).toBeTruthy();
    await act(async () => {
      pillToggle.click();
    });
    expect(setSessionSandboxCalls).toBe(0);
    expect(container!.textContent).toContain("请先前往「设置 → 插件 → Agent Share」完成沙盒组件下载");

    // 2. SettingsPage renders local-expose-runtime-section + download button when !ready,
    //    and polls every 400ms until ready when sandbox switch is toggled on
    await act(async () => {
      root!.render(
        React.createElement(AgentRemoteSettingsPage, {
          api: mockApi,
          locale: "zh",
        }),
      );
    });

    expect(container!.querySelector('[data-testid="local-expose-runtime-section"]')).toBeTruthy();
    expect(container!.querySelector('[data-testid="local-expose-switch"]')).toBeTruthy();
    expect(container!.querySelector('[data-testid="local-runtime-download-btn"]')).toBeTruthy();
    const packageName = container!.querySelector('[data-testid="acp-adapter-package"]')!;
    expect(packageName.textContent).toBe("@zaimokuza/dsh-acp-adapter@0.3.0-rc.4.6");
    expect(packageName.getAttribute("title")).toBe("@zaimokuza/dsh-acp-adapter@0.3.0-rc.4.6");

    const sandboxSwitch = container!.querySelector(
      '[data-testid="sandbox-feature-switch"] [role="switch"]',
    ) as HTMLButtonElement;
    expect(sandboxSwitch.getAttribute("aria-checked")).toBe("false");
    await act(async () => {
      sandboxSwitch.click();
    });

    // Wait for 400ms polling ticks to advance checking -> downloading -> ready
    await act(async () => {
      await new Promise((r) => setTimeout(r, 950));
    });
    expect(pollCount).toBeGreaterThanOrEqual(2);
    expect(container!.querySelector('[data-testid="local-runtime-download-btn"]')).toBeNull();

    // 3. RemoteServerEditor pasting member URI with password auto-fills password and passes it to saveRemoteServer
    const addRemoteBtn = container!.querySelector(
      '[data-testid="add-remote-server-btn"]',
    ) as HTMLButtonElement;
    await act(async () => {
      addRemoteBtn.click();
    });
    const hostInput = container!.querySelector(
      '[data-testid="remote-input-host"]',
    ) as HTMLInputElement;
    await act(async () => {
      setInputValue(
        hostInput,
        "agent-remote://alice:mySecret24CharsToken1234@10.0.0.2:2222?fp=SHA256:fp1",
      );
    });
    const pwdInput = container!.querySelector(
      '[data-testid="remote-input-password"]',
    ) as HTMLInputElement;
    expect(pwdInput.value).toBe("mySecret24CharsToken1234");
    const saveRemoteBtn = container!.querySelector(
      '[data-testid="remote-modal-save"]',
    ) as HTMLButtonElement;
    await act(async () => {
      saveRemoteBtn.click();
    });
    expect(savedRemoteInputs.at(-1)?.username).toBe("alice");
    expect(savedRemoteInputs.at(-1)?.password).toBe("mySecret24CharsToken1234");
  });

  it("Stage 19 review regressions: SandboxPill recovers from stale !binaryReady via bus & click re-fetch, SandboxSidebarPanel disables switch & catches errors, and manual download does not lock SettingsPage", async () => {
    const { SandboxPill } = await import("../src/client/sandbox-pill.tsx");
    const { SandboxSidebarPanel } = await import("../src/client/sandbox-sidebar.tsx");
    const { AgentRemoteSettingsPage } = await import("../src/client/settings-page.tsx");
    const sandboxBus = await import("../src/client/sandbox-bus.ts");
    const { DEFAULT_LOCAL_SERVER_CONFIG } = await import("../src/shared/types.ts");
    const { createRoot } = await import("react-dom/client");

    sandboxBus.emitSandboxFeatureEnabled(true);
    sandboxBus.emitSandboxBinaryReady(false);

    let backendBinaryReady = false;
    let sandboxEnabled = false;
    let setSessionSandboxCalls = 0;
    let failSetSessionSandbox = false;
    let releaseEnsureBinary: (() => void) | null = null;

    const makeSandboxState = (sessionId: string): SessionSandboxState => ({
      sessionId,
      enabled: sandboxEnabled,
      binaryReady: backendBinaryReady,
      networkMode: "none",
      effectiveNetworkMode: "none",
      workspacePath: "/tmp/ws",
      workerStatus: "idle",
      workerError: null,
      backend: backendBinaryReady ? "bubblewrap" : null,
      canEnforceNoneNetwork: backendBinaryReady,
      canEnforcePublicOnlyNetwork: false,
      publicOnlyUnavailableReason: null,
      auditEvents: [],
      updatedAt: new Date().toISOString(),
    });

    const mockApi: AgentRemoteRpcApi = {
      ...noInvites,
      async getState() {
        return {
          hostname: "stage19-reg-box",
          settings: {
            sandboxFeatureEnabled: false,
            localServer: {
              ...DEFAULT_LOCAL_SERVER_CONFIG,
              exposeLocalRuntime: true,
            },
            remoteServers: [],
          },
          binary: {
            state: backendBinaryReady ? "ready" : "idle",
            binaryPath: backendBinaryReady ? "/cache/agent-remote" : null,
            version: "0.1.0",
            source: backendBinaryReady ? "download" : null,
            downloadedBytes: backendBinaryReady ? 100 : 0,
            totalBytes: 100,
            percent: backendBinaryReady ? 100 : null,
            error: null,
          },
          localServer: {
            status: "stopped",
            pid: null,
            webUrl: null,
            sshAddress: null,
            sshFingerprint: null,
            initialAdminPassword: null,
            error: null,
            agents: [],
            sandboxAvailable: backendBinaryReady,
          },
          acpAdapterInstalled: true,
          acpAdapterRecommendedSpec: "@zaimokuza/dsh-acp-adapter",
          syncedEntryIds: [],
          dshRemoteHost: { installed: false, registered: false },
          dshRemoteClient: { available: false },
          networkInterfaces: [],
          sandboxCapabilities: {
            canEnforceNoneNetwork: backendBinaryReady,
            canEnforcePublicOnlyNetwork: false,
          },
          sharedMembers: [],
        };
      },
      async setBinaryPath() {
        return this.getState();
      },
      async ensureBinary() {
        await new Promise<void>((resolve) => {
          releaseEnsureBinary = resolve;
        });
        backendBinaryReady = true;
        return this.getState();
      },
      async updateLocalServer() {
        return this.getState();
      },
      async suggestLocalPorts(input) {
        return {
          baseIp: input.baseIp,
          ipBindable: true,
          sshPort: input.preferredSshPort ?? 2222,
          webPort: input.preferredWebPort ?? 3000,
          sshPortChanged: false,
          webPortChanged: false,
        };
      },
      async probeLocalAgents() {
        return this.getState();
      },
      async saveRemoteServer() {
        return this.getState();
      },
      async deleteRemoteServer() {
        return this.getState();
      },
      async toggleRemoteServer() {
        return this.getState();
      },
      async probeRemoteServer() {
        return this.getState();
      },
      async listDshRemoteDevices() {
        return [];
      },
      async installAcpAdapter() {
        return this.getState();
      },
      async setSandboxFeatureEnabled() {
        return this.getState();
      },
      async getSessionSandbox(sessionId) {
        return makeSandboxState(sessionId);
      },
      async setSessionSandbox(sessionId, patch) {
        setSessionSandboxCalls += 1;
        if (failSetSessionSandbox) {
          throw new Error("Simulated sandbox toggle failure");
        }
        sandboxEnabled = patch.enabled ?? sandboxEnabled;
        return makeSandboxState(sessionId);
      },
      async clearSessionSandboxAudit(sessionId) {
        return makeSandboxState(sessionId);
      },
      async createSharedMember() {
        return this.getState();
      },
      async updateSharedMember() {
        return this.getState();
      },
      async deleteSharedMember() {
        return this.getState();
      },
    };

    root = createRoot(container!);

    // 1. SandboxPill starts !binaryReady -> first click shows guidance menu -> close menu ->
    //    background becomes ready -> next click re-fetches and directly enables sandbox
    await act(async () => {
      root!.render(
        React.createElement(SandboxPill, {
          api: mockApi,
          sessionId: "sess-stale",
          locale: "zh",
        }),
      );
    });
    expect(
      container!.querySelector('[data-testid="sandbox-pill"]')?.getAttribute("data-binary-ready"),
    ).toBe("false");

    await act(async () => {
      (container!.querySelector('[data-testid="sandbox-pill-toggle"]') as HTMLButtonElement).click();
    });
    expect(setSessionSandboxCalls).toBe(0);
    expect(container!.textContent).toContain("请先前往「设置 → 插件 → Agent Share」完成沙盒组件下载");

    // Close menu, then backend finishes downloading without any bus event
    await act(async () => {
      (container!.querySelector('[data-testid="sandbox-pill-toggle"]') as HTMLButtonElement).click();
    });
    backendBinaryReady = true;

    // Clicking again re-fetches getSessionSandbox, sees binaryReady=true, and enables sandbox immediately
    await act(async () => {
      (container!.querySelector('[data-testid="sandbox-pill-toggle"]') as HTMLButtonElement).click();
    });
    expect(setSessionSandboxCalls).toBe(1);
    expect(
      container!.querySelector('[data-testid="sandbox-pill"]')?.getAttribute("data-enabled"),
    ).toBe("true");
    expect(
      container!.querySelector('[data-testid="sandbox-pill"]')?.getAttribute("data-binary-ready"),
    ).toBe("true");

    // 1b. Bus notification emitSandboxBinaryReady(true) auto-refreshes mounted SandboxPill
    backendBinaryReady = false;
    sandboxEnabled = false;
    await act(async () => {
      root!.render(
        React.createElement(SandboxPill, {
          api: mockApi,
          sessionId: "sess-bus",
          locale: "zh",
        }),
      );
    });
    expect(
      container!.querySelector('[data-testid="sandbox-pill"]')?.getAttribute("data-binary-ready"),
    ).toBe("false");
    backendBinaryReady = true;
    await act(async () => {
      sandboxBus.emitSandboxBinaryReady(true);
    });
    expect(
      container!.querySelector('[data-testid="sandbox-pill"]')?.getAttribute("data-binary-ready"),
    ).toBe("true");

    // 2. SandboxSidebarPanel disables switch & shows guidance when !binaryReady, and catches errors cleanly
    backendBinaryReady = false;
    await act(async () => {
      root!.render(
        React.createElement(SandboxSidebarPanel, {
          api: mockApi,
          sessionId: "sess-sidebar",
          locale: "zh",
        }),
      );
    });
    const sidebarSwitch = container!.querySelector(
      '[data-testid="sandbox-sidebar-switch"] [role="switch"]',
    ) as HTMLButtonElement;
    expect(sidebarSwitch.disabled).toBe(true);
    expect(
      container!.querySelector('[data-testid="sandbox-sidebar-binary-hint"]')?.textContent,
    ).toContain("请先前往「设置 → 插件 → Agent Share」完成沙盒组件下载");

    // When ready and setSessionSandbox rejects, error is caught and shown (no unhandled rejection)
    backendBinaryReady = true;
    failSetSessionSandbox = true;
    sandboxBus.emitSandboxBinaryReady(false);
    await act(async () => {
      sandboxBus.emitSandboxBinaryReady(true);
    });
    expect(sidebarSwitch.disabled).toBe(false);
    await act(async () => {
      sidebarSwitch.click();
    });
    expect(
      container!.querySelector('[data-testid="sandbox-sidebar-error"]')?.textContent,
    ).toContain("Simulated sandbox toggle failure");

    // 3. SettingsPage triggerManualBinaryDownload disables ONLY the download button, NOT the whole page
    backendBinaryReady = false;
    await act(async () => {
      root!.render(
        React.createElement(AgentRemoteSettingsPage, {
          api: mockApi,
          locale: "zh",
        }),
      );
    });
    const downloadBtn = container!.querySelector(
      '[data-testid="local-runtime-download-btn"]',
    ) as HTMLButtonElement;
    const sandboxFeatureSwitch = container!.querySelector(
      '[data-testid="sandbox-feature-switch"] [role="switch"]',
    ) as HTMLButtonElement;
    expect(downloadBtn.disabled).toBe(false);
    expect(sandboxFeatureSwitch.disabled).toBe(false);

    await act(async () => {
      downloadBtn.click();
    });
    // While ensureBinary() is in-flight: download button is disabled, other switches stay interactive!
    expect(downloadBtn.disabled).toBe(true);
    expect(sandboxFeatureSwitch.disabled).toBe(false);

    await act(async () => {
      releaseEnsureBinary?.();
    });
    expect(container!.querySelector('[data-testid="local-runtime-download-btn"]')).toBeNull();
  });
});

it("restores the stock DSH picker only for synced ACP routes and releases it on adapter unload", async () => {
  const { installNativePermission } = await import("../src/client/native-permission.tsx");
  const { createRoot } = await import("react-dom/client");
  const select = mock(() => {});
  const inject = () => ({ select });
  const native = {
    module: "@deepseek-ai/dsh-client-ui-permission-presets",
    locale: "permission.access", inject,
    component: ({ select }: { select: () => void }) => <button onClick={select}>Full access</button>,
  };
  let wrapped = true;
  let update!: () => void;
  let Picker!: React.ComponentType<any>;
  const release = mock(() => {});
  const stop = mock(() => {});
  const dispose = installNativePermission({
    inject: (_slot, setup) => setup(),
    subscribe: (_slot, listener) => { update = listener; return stop; },
    entries: () => [native],
    entriesOfSlot: () => wrapped ? [{ ...native, registrant: "acp-native-permission" }] : [native],
    register(options, component) {
      expect(options.inject).toBe(inject);
      expect(options.locale).toBe(native.locale);
      Picker = component;
      return release;
    },
  }, async () => ["ar-office-codex"], () => undefined);
  root = createRoot(container!);
  const render = async (provider: string) => {
    await act(async () => {
      root!.render(<Picker sessionId="s" {...inject()} useProjection={() => ({ next: { provider } })} />);
    });
  };
  await render("acp-ar-office-codex");
  expect(container!.textContent).toBe("Full access");
  container!.querySelector("button")!.click();
  expect(select).toHaveBeenCalledTimes(1);
  for (const provider of ["acp-ar-other", "acp-codex", "deepseek"]) {
    await render(provider);
    expect(container!.textContent).toBe("");
  }
  wrapped = false;
  update();
  expect(release).toHaveBeenCalledTimes(1);
  dispose?.();
  expect(stop).toHaveBeenCalledTimes(1);
});
