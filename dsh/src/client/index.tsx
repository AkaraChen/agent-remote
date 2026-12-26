import { installNativePermission, type PermissionEntry } from "./native-permission.tsx";
import * as React from "react";
import { IconShieldOutlineRegular } from "@deepseek-ai/dsh-client-ui-primitives/client";
import {
  ACP_ADAPTER_PACKAGE,
  PLUGIN_ID,
  TYPERT_NAMESPACE,
  type AgentRemoteRpcApi,
  type CreateSharedMemberInput,
  type DshRemoteDeviceInfo,
  type LocalServerConfig,
  type PluginStateSnapshot,
  type RemoteServerInput,
  type SessionSandboxState,
  type SuggestLocalPortsInput,
  type SuggestedLocalPorts,
  type UpdateSessionSandboxInput,
  type UpdateSharedMemberInput,
} from "../shared/types.ts";
import {
  TYPERT_REMOTE,
  unwrapRemoteResult,
  type RemoteResult,
} from "../typert/contract.ts";
import {
  FLAT_LOCALE_BUNDLES,
  LOCALE_BUNDLES,
  getLocaleBundle,
} from "./i18n.ts";
import {
  emitSandboxFeatureEnabled,
  getSandboxFeatureEnabled,
  subscribeSandboxFeatureEnabled,
} from "./sandbox-bus.ts";
import {
  SANDBOX_SIDEBAR_TAB_KIND,
  SandboxPill,
  type DshSidebarRightServiceLike,
} from "./sandbox-pill.tsx";
import { SandboxSidebarPanel } from "./sandbox-sidebar.tsx";
import {
  AgentRemoteSettingsPage,
  type AgentRemoteSettingsPageProps,
} from "./settings-page.tsx";

export interface DshLocaleSnapshot {
  active: string;
  locales?: string[];
  revision?: number;
}

export interface DshClientLocaleService {
  register?(
    ns: string,
    locale: string,
    dict: Record<string, string>,
  ): (() => void) | void;
  getLocale?(): DshLocaleSnapshot | string;
  subscribe?(listener: () => void): (() => void) | void;
}

export type RawRemoteNamespace = {
  [K in keyof AgentRemoteRpcApi]: (
    ...args: Parameters<AgentRemoteRpcApi[K]>
  ) => Promise<
    | Awaited<ReturnType<AgentRemoteRpcApi[K]>>
    | RemoteResult<Awaited<ReturnType<AgentRemoteRpcApi[K]>>>
  >;
};

export interface DshModelDirectorySnapshot {
  current?: { provider?: string; model?: string } | null;
  pending?: { provider?: string; model?: string } | null;
  status?: "idle" | "loading" | "selecting" | "ready" | "error";
}

export interface DshModelDirectoryLike {
  store: {
    getSnapshot(): DshModelDirectorySnapshot;
    subscribe(listener: () => void): () => void;
  };
  load?(): Promise<unknown> | void;
}

export interface DshModelDirectoriesServiceLike {
  directoryFor?(sessionId: string): DshModelDirectoryLike;
}

export interface DshLlmConfigurableProviderLike {
  provider: string;
  settingsNs: string;
}

export interface DshRemoteLlmNamespaceLike {
  listConfigurableProviders?(): Promise<
    | DshLlmConfigurableProviderLike[]
    | RemoteResult<DshLlmConfigurableProviderLike[]>
  >;
}

const BUILTIN_DSH_LLM_SETTINGS_NAMESPACES = new Set([
  "llm-deepseek-account",
  "llm-deepseek-api-key",
  "llm-pi-ai",
]);

const FALLBACK_BUILTIN_DSH_PROVIDERS = new Set([
  "deepseek-account",
  "deepseek-official",
  "deepseek",
  "anthropic",
  "openai",
  "openai-codex",
  "google",
  "google-gemini-cli",
  "google-vertex",
  "openrouter",
  "xai",
  "groq",
  "mistral",
  "cerebras",
  "bedrock",
  "azure-openai-responses",
  "github-copilot",
  "minimax",
  "kimi-coding",
  "zai",
]);

export interface DshClientRemoteService {
  $mount?(
    descriptor: typeof TYPERT_REMOTE,
  ): Promise<(() => void | Promise<void>) | void> | (() => void | Promise<void>) | void;
  $on?(event: string, listener: (...args: any[]) => void): (() => void) | void;
  agentRemote?: RawRemoteNamespace;
  llm?: DshRemoteLlmNamespaceLike;
  [key: string]: unknown;
}

export interface DshSidebarRightTabsServiceLike {
  register?(tab: Record<string, unknown>): (() => void) | void;
}

export interface DshClientSlotsService {
  entries?(name: string): readonly PermissionEntry[];
  entriesOfSlot?(name: string): readonly PermissionEntry[];
  subscribe?(name: string, listener: () => void): () => void;
  inject(
    slotName: string,
    factory: () => (() => void) | void,
  ): (() => void) | void;
  register(
    options: Record<string, unknown>,
    component: React.ComponentType<any>,
  ): (() => void) | void;
}

export interface DshClientContext {
  locale?: DshClientLocaleService;
  remote?: DshClientRemoteService;
  slots?: DshClientSlotsService;
  sidebarRight?: DshSidebarRightServiceLike;
  sidebarRightTabs?: DshSidebarRightTabsServiceLike;
  modelDirectories?: DshModelDirectoriesServiceLike;
  get?(name: string): unknown;
  on?(event: string, listener: (...args: any[]) => void): (() => void) | void;
  inject?(
    deps: readonly string[],
    callback: (subCtx: DshClientContext) => (() => void) | void,
  ): (() => void) | void;
  /** Real Cordis `ctx.effect(setup)`: runs `setup()` immediately and invokes returned disposer on unload. */
  effect?(setup: () => (() => void | Promise<void>) | void): void;
}

export const SANDBOX_TAB_DEFINITION_ID = `${PLUGIN_ID}#sandbox`;
export const ACP_TRIGGER_BUSY_STYLE_ID = `${PLUGIN_ID}-acp-busy-style`;
export const ACP_TRIGGER_BUSY_CSS = `
button:is([data-acp-agent-menu-trigger], [data-acp-expanded-setting]):is(:disabled, [aria-disabled="true"], [aria-busy="true"]),
button:is([data-acp-agent-menu-trigger], [data-acp-expanded-setting]):is(:disabled, [aria-disabled="true"], [aria-busy="true"]) * {
  color: var(--dsw-alias-label-dimmed) !important;
}
[data-agent-share-command-hint] {
  display: none !important;
}
`.trim();

const commandHints = new Set([
  "Agent 连接并公布命令后，可在这里查看。",
  "Commands appear here when the connected Agent advertises them.",
]);

// DSH portals menus directly into body. The adapter's commands-pending key
// isn't rendered, so match only its exact label in the workspace menu footer.
function watchWorkspaceMenu(doc: Document) {
  const Observer = doc.defaultView?.MutationObserver;
  if (!Observer || !doc.body) return;
  const marked = new Set<Element>();
  const reset = () => {
    observer.disconnect();
    for (const el of marked) el.removeAttribute("data-agent-share-command-hint");
    marked.clear();
  };
  const observer = new Observer(sync);
  function sync() {
    reset();
    observer.observe(doc.body, { childList: true });
    for (const menu of doc.body.children) {
      if (menu.getAttribute("role") !== "menu") continue;
      const settings = menu.querySelectorAll(`[data-plugin="${ACP_ADAPTER_PACKAGE}"]`);
      if (![...settings].some(row => row.firstElementChild?.textContent === "工作位置")) continue;
      observer.observe(menu, { childList: true, characterData: true, subtree: true });
      const footer = menu.querySelector(':scope > [role="presentation"] + [role="presentation"]');
      if (!footer) continue;
      for (const row of footer.children) {
        if (row.getAttribute("role") !== "presentation" || !commandHints.has(row.textContent ?? "")) continue;
        const target = footer.childElementCount === 1 ? footer : row;
        target.setAttribute("data-agent-share-command-hint", "");
        marked.add(target);
      }
    }
  }
  sync();
  return reset;
}

const styleMounts = new WeakMap<Document, { count: number; stop?: () => void }>();

export function mountAcpTriggerBusyStyle(
  doc: Document | null | undefined,
): (() => void) | undefined {
  if (!doc?.head || typeof doc.createElement !== "function") {
    return undefined;
  }
  const mount = styleMounts.get(doc) ?? { count: 0, stop: watchWorkspaceMenu(doc) };
  mount.count++;
  styleMounts.set(doc, mount);
  if (!doc.getElementById(ACP_TRIGGER_BUSY_STYLE_ID)) {
    const styleEl = doc.createElement("style");
    styleEl.id = ACP_TRIGGER_BUSY_STYLE_ID;
    styleEl.textContent = ACP_TRIGGER_BUSY_CSS;
    doc.head.appendChild(styleEl);
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--mount.count === 0) {
      mount.stop?.();
      styleMounts.delete(doc);
      doc.getElementById(ACP_TRIGGER_BUSY_STYLE_ID)?.remove();
    }
  };
}

export interface SlotViewProps extends Partial<AgentRemoteSettingsPageProps> {
  view?: "summary" | "page";
  sessionId?: string;
  tab?: { kind?: string; sessionId?: string };
  kind?: string;
  useProjection?: <T = unknown>(name: string) => T;
}

export const name = PLUGIN_ID;
export const inject = ["remote", "slots", "locale"];

function readActiveLocale(ctx: DshClientContext): string {
  const raw = ctx.locale?.getLocale?.();
  if (typeof raw === "string") {
    return raw;
  }
  if (raw && typeof raw === "object" && typeof raw.active === "string") {
    return raw.active;
  }
  return typeof navigator !== "undefined" ? navigator.language : "en";
}

function wrapRemoteNamespace(raw: RawRemoteNamespace): AgentRemoteRpcApi {
  return {
    async getState(): Promise<PluginStateSnapshot> {
      return unwrapRemoteResult(await raw.getState());
    },
    async setBinaryPath(binaryPath: string): Promise<PluginStateSnapshot> {
      return unwrapRemoteResult(await raw.setBinaryPath(binaryPath));
    },
    async ensureBinary(): Promise<PluginStateSnapshot> {
      return unwrapRemoteResult(await raw.ensureBinary());
    },
    async updateLocalServer(
      patch: Partial<LocalServerConfig>,
    ): Promise<PluginStateSnapshot> {
      return unwrapRemoteResult(await raw.updateLocalServer(patch));
    },
    async suggestLocalPorts(
      input: SuggestLocalPortsInput,
    ): Promise<SuggestedLocalPorts> {
      return unwrapRemoteResult(await raw.suggestLocalPorts(input));
    },
    async probeLocalAgents(): Promise<PluginStateSnapshot> {
      return unwrapRemoteResult(await raw.probeLocalAgents());
    },
    async saveRemoteServer(input: RemoteServerInput): Promise<PluginStateSnapshot> {
      return unwrapRemoteResult(await raw.saveRemoteServer(input));
    },
    async deleteRemoteServer(id: string): Promise<PluginStateSnapshot> {
      return unwrapRemoteResult(await raw.deleteRemoteServer(id));
    },
    async toggleRemoteServer(
      id: string,
      enabled: boolean,
    ): Promise<PluginStateSnapshot> {
      return unwrapRemoteResult(await raw.toggleRemoteServer(id, enabled));
    },
    async probeRemoteServer(
      id: string,
      options?: { trustNewFingerprint?: boolean },
    ): Promise<PluginStateSnapshot> {
      return unwrapRemoteResult(await raw.probeRemoteServer(id, options));
    },
    async createAgentShareInvite() {
      return unwrapRemoteResult(await raw.createAgentShareInvite());
    },
    async acceptAgentShareInvite(code) {
      return unwrapRemoteResult(await raw.acceptAgentShareInvite(code));
    },
    async listDshRemoteDevices(): Promise<DshRemoteDeviceInfo[]> {
      return unwrapRemoteResult(await raw.listDshRemoteDevices());
    },
    async installAcpAdapter(): Promise<PluginStateSnapshot> {
      return unwrapRemoteResult(await raw.installAcpAdapter());
    },
    async setSandboxFeatureEnabled(enabled: boolean): Promise<PluginStateSnapshot> {
      return unwrapRemoteResult(await raw.setSandboxFeatureEnabled(enabled));
    },
    async getSessionSandbox(sessionId: string): Promise<SessionSandboxState> {
      return unwrapRemoteResult(await raw.getSessionSandbox(sessionId));
    },
    async setSessionSandbox(
      sessionId: string,
      patch: UpdateSessionSandboxInput,
    ): Promise<SessionSandboxState> {
      return unwrapRemoteResult(await raw.setSessionSandbox(sessionId, patch));
    },
    async clearSessionSandboxAudit(sessionId: string): Promise<SessionSandboxState> {
      return unwrapRemoteResult(await raw.clearSessionSandboxAudit(sessionId));
    },
    async createSharedMember(
      input: CreateSharedMemberInput,
    ): Promise<PluginStateSnapshot> {
      return unwrapRemoteResult(await raw.createSharedMember(input));
    },
    async updateSharedMember(
      input: UpdateSharedMemberInput,
    ): Promise<PluginStateSnapshot> {
      return unwrapRemoteResult(await raw.updateSharedMember(input));
    },
    async deleteSharedMember(userId: string): Promise<PluginStateSnapshot> {
      return unwrapRemoteResult(await raw.deleteSharedMember(userId));
    },
  };
}

function resolveRemoteApi(ctx: DshClientContext): AgentRemoteRpcApi | null {
  let raw: RawRemoteNamespace | undefined;
  if (typeof ctx.get === "function") {
    raw = ctx.get(`remote.${TYPERT_NAMESPACE}`) as RawRemoteNamespace | undefined;
  }
  if (
    !raw &&
    ctx.remote &&
    Object.prototype.hasOwnProperty.call(ctx.remote, TYPERT_NAMESPACE)
  ) {
    raw = ctx.remote[TYPERT_NAMESPACE] as RawRemoteNamespace | undefined;
  }
  if (!raw) return null;
  return wrapRemoteNamespace(raw);
}

function readOptionalClientService<T>(
  ctx: DshClientContext,
  key: string,
): T | undefined {
  if (typeof ctx.get === "function") {
    const val = ctx.get(key) as T | undefined;
    if (val !== undefined) return val;
  }
  if (Object.prototype.hasOwnProperty.call(ctx, key)) {
    return (ctx as Record<string, unknown>)[key] as T | undefined;
  }
  return undefined;
}

function useActiveLocale(ctx: DshClientContext, override?: string): string {
  const [activeLocale, setActiveLocale] = React.useState<string>(() =>
    override ?? readActiveLocale(ctx),
  );

  React.useEffect(() => {
    if (override) {
      setActiveLocale(override);
      return;
    }
    setActiveLocale(readActiveLocale(ctx));
    if (typeof ctx.locale?.subscribe !== "function") {
      return;
    }
    const unsub = ctx.locale.subscribe(() => {
      setActiveLocale(readActiveLocale(ctx));
    });
    return () => {
      if (typeof unsub === "function") unsub();
    };
  }, [ctx, override]);

  return activeLocale;
}

export async function apply(
  ctx: DshClientContext,
): Promise<() => Promise<void>> {
  const disposers: Array<() => void | Promise<void>> = [];

  if (typeof ctx.locale?.register === "function") {
    const dEn = ctx.locale.register(PLUGIN_ID, "en", FLAT_LOCALE_BUNDLES.en);
    const dZh = ctx.locale.register(PLUGIN_ID, "zh", FLAT_LOCALE_BUNDLES.zh);
    if (typeof dEn === "function") disposers.push(dEn);
    if (typeof dZh === "function") disposers.push(dZh);
  }

  let disposeRemote: (() => void | Promise<void>) | undefined;
  if (typeof ctx.remote?.$mount === "function") {
    const maybeDispose = await ctx.remote.$mount(TYPERT_REMOTE);
    if (typeof maybeDispose === "function") {
      disposeRemote = maybeDispose;
    }
  }

  let cleanedUp = false;

  const disposeMainBusyStyle = mountAcpTriggerBusyStyle(
    typeof document !== "undefined" ? document : undefined,
  );
  if (disposeMainBusyStyle) {
    disposers.push(disposeMainBusyStyle);
  }
  const mountedOwnerDocs = new Set<Document>();
  const ensureOwnerDocBusyStyle = (doc: Document | null | undefined) => {
    if (
      !doc ||
      (typeof document !== "undefined" && doc === document) ||
      mountedOwnerDocs.has(doc) ||
      cleanedUp
    ) {
      return;
    }
    const dispose = mountAcpTriggerBusyStyle(doc);
    if (dispose) {
      mountedOwnerDocs.add(doc);
      disposers.push(() => {
        mountedOwnerDocs.delete(doc);
        dispose();
      });
    }
  };

  const remoteLlm =
    readOptionalClientService<DshRemoteLlmNamespaceLike>(ctx, "remote.llm") ??
    (ctx.remote?.llm as DshRemoteLlmNamespaceLike | undefined);
  const hasRemoteLlmList =
    typeof remoteLlm?.listConfigurableProviders === "function";
  let dynamicBuiltinProviders: Set<string> | null = null;
  const providerListeners = new Set<() => void>();
  const notifyProviderListeners = () => {
    for (const fn of providerListeners) {
      fn();
    }
  };
  const refreshBuiltinProviders = async (): Promise<void> => {
    if (!hasRemoteLlmList || !remoteLlm?.listConfigurableProviders) return;
    try {
      const rawList = await remoteLlm.listConfigurableProviders();
      const entries = unwrapRemoteResult(rawList);
      if (cleanedUp) return;
      const next = new Set<string>(["deepseek-account", "deepseek-official"]);
      if (Array.isArray(entries)) {
        for (const entry of entries) {
          if (
            entry &&
            typeof entry.provider === "string" &&
            typeof entry.settingsNs === "string" &&
            BUILTIN_DSH_LLM_SETTINGS_NAMESPACES.has(entry.settingsNs)
          ) {
            next.add(entry.provider);
          }
        }
      }
      dynamicBuiltinProviders = next;
      notifyProviderListeners();
    } catch {
      if (cleanedUp) return;
      if (dynamicBuiltinProviders === null) {
        dynamicBuiltinProviders = new Set(FALLBACK_BUILTIN_DSH_PROVIDERS);
        notifyProviderListeners();
      }
    }
  };
  if (hasRemoteLlmList) {
    void refreshBuiltinProviders();
  }
  if (typeof ctx.remote?.$on === "function") {
    const offAdapters = ctx.remote.$on("llm/adapters-updated", () => {
      void refreshBuiltinProviders();
    });
    if (typeof offAdapters === "function") disposers.push(offAdapters);
    const offSettings = ctx.remote.$on(
      "settings/document-updated",
      (ns?: unknown) => {
        if (
          typeof ns !== "string" ||
          BUILTIN_DSH_LLM_SETTINGS_NAMESPACES.has(ns)
        ) {
          void refreshBuiltinProviders();
        }
      },
    );
    if (typeof offSettings === "function") disposers.push(offSettings);
  }
  if (typeof ctx.on === "function") {
    const offReset = ctx.on("connection/reset", () => {
      void refreshBuiltinProviders();
    });
    if (typeof offReset === "function") disposers.push(offReset);
  }

  const isBuiltinDshProvider = (provider: string): boolean => {
    if (!provider || provider.startsWith("acp-")) {
      return false;
    }
    if (dynamicBuiltinProviders !== null) {
      return dynamicBuiltinProviders.has(provider);
    }
    if (hasRemoteLlmList) {
      return false;
    }
    return FALLBACK_BUILTIN_DSH_PROVIDERS.has(provider);
  };

  let modelDirectoriesSvc = readOptionalClientService<DshModelDirectoriesServiceLike>(
    ctx,
    "modelDirectories",
  );
  const modelDirListeners = new Set<() => void>();
  const notifyModelDirListeners = () => {
    for (const fn of modelDirListeners) {
      fn();
    }
  };
  if (typeof ctx.inject === "function") {
    const disposeModelDirsInject = ctx.inject(["modelDirectories"], (subCtx) => {
      modelDirectoriesSvc =
        readOptionalClientService<DshModelDirectoriesServiceLike>(
          subCtx,
          "modelDirectories",
        ) ??
        readOptionalClientService<DshModelDirectoriesServiceLike>(
          ctx,
          "modelDirectories",
        );
      notifyModelDirListeners();
      return () => {
        modelDirectoriesSvc = readOptionalClientService<DshModelDirectoriesServiceLike>(
          ctx,
          "modelDirectories",
        );
        notifyModelDirListeners();
      };
    });
    if (typeof disposeModelDirsInject === "function") {
      disposers.push(disposeModelDirsInject);
    }
  }

  const SlotComponent = (props: SlotViewProps) => {
    const activeLocale = useActiveLocale(ctx, props.locale);

    const api = React.useMemo(
      () => props.api ?? resolveRemoteApi(ctx),
      [props.api],
    );

    const bundle = getLocaleBundle(activeLocale);

    // When plugin manager renders a card subtitle (`view: "summary"`),
    // return ONLY a single-line description — never the full settings form.
    if (props.view === "summary") {
      return React.createElement(
        "span",
        { "data-testid": "agent-remote-summary" },
        bundle.meta.description,
      );
    }

    if (!api) {
      return React.createElement(
        "div",
        { "data-testid": "agent-remote-no-rpc" },
        "Agent Share host RPC is unavailable.",
      );
    }

    const navigation = ctx.get?.("pluginNavigation") as { openBundle?(name: string): void } | undefined;
    return React.createElement(AgentRemoteSettingsPage, {
      onOpenRemoteSettings: navigation?.openBundle
        ? () => navigation.openBundle?.("ds-harness-remote")
        : undefined,
      api,
      locale: activeLocale,
    });
  };

  const SandboxPillSlot = (props: SlotViewProps) => {
    const activeLocale = useActiveLocale(ctx, props.locale);
    const [featureEnabled, setFeatureEnabled] = React.useState<boolean>(() =>
      getSandboxFeatureEnabled(),
    );
    const [, setProviderRev] = React.useState(0);
    const [modelDirRev, setModelDirRev] = React.useState(0);
    const api = React.useMemo(
      () => props.api ?? resolveRemoteApi(ctx),
      [props.api],
    );
    const sidebarRight = readOptionalClientService<DshSidebarRightServiceLike>(
      ctx,
      "sidebarRight",
    );

    React.useEffect(() => {
      setFeatureEnabled(getSandboxFeatureEnabled());
      return subscribeSandboxFeatureEnabled((next) => setFeatureEnabled(next));
    }, []);

    React.useEffect(() => {
      const listener = () => setProviderRev((v) => v + 1);
      providerListeners.add(listener);
      return () => {
        providerListeners.delete(listener);
      };
    }, []);

    React.useEffect(() => {
      const listener = () => setModelDirRev((v) => v + 1);
      modelDirListeners.add(listener);
      return () => {
        modelDirListeners.delete(listener);
      };
    }, []);

    const directory = React.useMemo(() => {
      if (
        typeof modelDirectoriesSvc?.directoryFor !== "function" ||
        typeof props.sessionId !== "string" ||
        props.sessionId.length === 0
      ) {
        return undefined;
      }
      try {
        return modelDirectoriesSvc.directoryFor(props.sessionId);
      } catch {
        return undefined;
      }
    }, [props.sessionId, modelDirRev]);

    const [dirState, setDirState] = React.useState<{
      dir: DshModelDirectoryLike | undefined;
      snapshot: DshModelDirectorySnapshot | undefined;
    }>(() => ({
      dir: directory,
      snapshot: directory?.store?.getSnapshot(),
    }));

    React.useEffect(() => {
      if (!directory?.store) {
        setDirState({ dir: undefined, snapshot: undefined });
        return;
      }
      const initialSnap = directory.store.getSnapshot();
      setDirState({ dir: directory, snapshot: initialSnap });
      if (initialSnap?.status === "idle" && typeof directory.load === "function") {
        void Promise.resolve(directory.load()).catch(() => {});
      }
      return directory.store.subscribe(() => {
        setDirState({
          dir: directory,
          snapshot: directory.store.getSnapshot(),
        });
      });
    }, [directory]);

    const currentDirSnapshot =
      dirState.dir === directory
        ? dirState.snapshot
        : directory?.store?.getSnapshot();
    const dirSelection =
      currentDirSnapshot?.pending ?? currentDirSnapshot?.current;
    const dirProvider = dirSelection?.provider;
    const modelSelection = props.useProjection?.("modelSelection") as
      | {
          next?: { provider?: string } | null;
          lastUsed?: { provider?: string } | null;
        }
      | undefined;
    const projProvider =
      modelSelection?.next !== undefined
        ? modelSelection.next?.provider
        : modelSelection?.lastUsed?.provider;
    const effectiveProvider =
      typeof dirProvider === "string" && dirProvider.length > 0
        ? dirProvider
        : projProvider;
    const hasProviderContext =
      Boolean(modelDirectoriesSvc?.directoryFor) ||
      typeof props.useProjection === "function";

    const isCrossFrame =
      typeof window !== "undefined" &&
      Boolean(window.parent) &&
      window.parent !== window;
    const iframeStyleProbe = isCrossFrame
      ? React.createElement("span", {
          hidden: true,
          ref: (node: HTMLSpanElement | null) => {
            if (node?.ownerDocument) {
              ensureOwnerDocBusyStyle(node.ownerDocument);
            }
          },
        })
      : null;

    if (!api || !featureEnabled) return iframeStyleProbe;
    if (
      hasProviderContext &&
      (typeof effectiveProvider !== "string" ||
        !isBuiltinDshProvider(effectiveProvider))
    ) {
      return iframeStyleProbe;
    }

    const pillEl = React.createElement(SandboxPill, {
      api,
      sessionId: props.sessionId,
      locale: activeLocale,
      sidebarRight,
    });
    return iframeStyleProbe
      ? React.createElement(React.Fragment, null, iframeStyleProbe, pillEl)
      : pillEl;
  };

  const SandboxSidebarTabSlot = (props: SlotViewProps) => {
    const tabKind = props.tab?.kind ?? props.kind;
    if (tabKind && tabKind !== SANDBOX_SIDEBAR_TAB_KIND) {
      return null;
    }
    const activeLocale = useActiveLocale(ctx, props.locale);
    const api = React.useMemo(
      () => props.api ?? resolveRemoteApi(ctx),
      [props.api],
    );
    if (!api) {
      return React.createElement(
        "div",
        { "data-testid": "sandbox-sidebar-no-rpc" },
        "Agent Share host RPC is unavailable.",
      );
    }
    return React.createElement(SandboxSidebarPanel, {
      api,
      sessionId: props.sessionId ?? props.tab?.sessionId,
      locale: activeLocale,
    });
  };

  const registerSidebarTab = (targetCtx: DshClientContext): (() => void) | void => {
    const sidebarRightTabs = readOptionalClientService<DshSidebarRightTabsServiceLike>(
      targetCtx,
      "sidebarRightTabs",
    );
    if (typeof sidebarRightTabs?.register !== "function") {
      return undefined;
    }
    return sidebarRightTabs.register({
      id: SANDBOX_TAB_DEFINITION_ID,
      kind: SANDBOX_SIDEBAR_TAB_KIND,
      multiple: false,
      priority: "builtin",
      title: () => getLocaleBundle(readActiveLocale(ctx)).sandbox.panelTitle,
      guide: [
        {
          id: "sandbox",
          order: 30,
          title: () => getLocaleBundle(readActiveLocale(ctx)).sandbox.guideTitle,
          description: () =>
            getLocaleBundle(readActiveLocale(ctx)).sandbox.guideDescription,
          icon: IconShieldOutlineRegular,
        },
      ],
    });
  };

  let sidebarTabDisposer: (() => void) | null = null;
  let sidebarTabTargetCtx: DshClientContext | null = null;

  const syncSidebarTabRegistration = (enabled: boolean): void => {
    if (enabled) {
      if (!sidebarTabDisposer && sidebarTabTargetCtx) {
        const dispose = registerSidebarTab(sidebarTabTargetCtx);
        if (typeof dispose === "function") {
          sidebarTabDisposer = dispose;
        }
      }
    } else if (sidebarTabDisposer) {
      const dispose = sidebarTabDisposer;
      sidebarTabDisposer = null;
      try {
        dispose();
      } catch {
        // Ignore
      }
    }
  };

  const unsubFeatureTab = subscribeSandboxFeatureEnabled((enabled) => {
    syncSidebarTabRegistration(enabled);
  });
  disposers.push(unsubFeatureTab);

  if (typeof ctx.inject === "function") {
    const disposeInject = ctx.inject(["sidebarRightTabs"], (subCtx) => {
      sidebarTabTargetCtx = subCtx;
      if (getSandboxFeatureEnabled()) {
        syncSidebarTabRegistration(true);
      }
      return () => {
        syncSidebarTabRegistration(false);
        if (sidebarTabTargetCtx === subCtx) {
          sidebarTabTargetCtx = null;
        }
      };
    });
    if (typeof disposeInject === "function") {
      disposers.push(disposeInject);
    }
  } else {
    sidebarTabTargetCtx = ctx;
    if (getSandboxFeatureEnabled()) {
      syncSidebarTabRegistration(true);
    }
    disposers.push(() => {
      syncSidebarTabRegistration(false);
      sidebarTabTargetCtx = null;
    });
  }

  const initialApi = resolveRemoteApi(ctx);
  if (initialApi) {
    void initialApi
      .getState()
      .then((snap) => {
        if (!cleanedUp) {
          emitSandboxFeatureEnabled(Boolean(snap.settings.sandboxFeatureEnabled));
        }
      })
      .catch(() => {});
  }

  if (ctx.slots) {
    const disposePermission = installNativePermission(
      ctx.slots,
      async () => (await resolveRemoteApi(ctx)?.getState())?.syncedEntryIds ?? [],
      sessionId => modelDirectoriesSvc?.directoryFor?.(sessionId),
    );
    if (disposePermission) disposers.push(disposePermission);

    const disposeBundleConfig = ctx.slots.inject("plugins.bundle.config", () =>
      ctx.slots!.register(
        {
          name: "plugins.bundle.config",
          key: PLUGIN_ID,
        },
        SlotComponent,
      ),
    );
    if (typeof disposeBundleConfig === "function") {
      disposers.push(disposeBundleConfig);
    }

    const disposeInputLeft = ctx.slots.inject("conversation.input.left", () =>
      ctx.slots!.register(
        {
          name: "conversation.input.left",
          id: `${PLUGIN_ID}#sandbox-pill`,
          order: 50,
        },
        SandboxPillSlot,
      ),
    );
    if (typeof disposeInputLeft === "function") {
      disposers.push(disposeInputLeft);
    }

    const disposeSidebarTab = ctx.slots.inject("sidebar.right.pane.tab", () =>
      ctx.slots!.register(
        {
          name: "sidebar.right.pane.tab",
          key: SANDBOX_TAB_DEFINITION_ID,
        },
        SandboxSidebarTabSlot,
      ),
    );
    if (typeof disposeSidebarTab === "function") {
      disposers.push(disposeSidebarTab);
    }
  }

  const cleanup = async () => {
    if (cleanedUp) return;
    cleanedUp = true;
    while (disposers.length > 0) {
      const fn = disposers.pop()!;
      try {
        await fn();
      } catch {
        // Ignore
      }
    }
    if (disposeRemote) {
      try {
        await disposeRemote();
      } catch {
        // Ignore
      }
    }
  };

  // Real Cordis `ctx.effect(setup)` runs `setup()` immediately and invokes returned cleanup on unload!
  if (typeof ctx.effect === "function") {
    ctx.effect(() => () => cleanup());
  }

  return cleanup;
}

export {
  AgentRemoteSettingsPage,
  FLAT_LOCALE_BUNDLES,
  LOCALE_BUNDLES,
  SANDBOX_SIDEBAR_TAB_KIND,
  SandboxPill,
  SandboxSidebarPanel,
  TYPERT_REMOTE,
  getLocaleBundle,
};
