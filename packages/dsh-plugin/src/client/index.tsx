import * as React from "react";
import { IconShieldOutlineRegular } from "@deepseek-ai/dsh-client-ui-primitives/client";
import {
  PLUGIN_ID,
  TYPERT_NAMESPACE,
  type AgentRemoteRpcApi,
  type DshRemoteDeviceInfo,
  type LocalServerConfig,
  type PluginStateSnapshot,
  type RemoteServerInput,
  type SessionSandboxState,
  type SuggestLocalPortsInput,
  type SuggestedLocalPorts,
  type UpdateSessionSandboxInput,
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

export interface DshClientRemoteService {
  $mount?(
    descriptor: typeof TYPERT_REMOTE,
  ): Promise<(() => void | Promise<void>) | void> | (() => void | Promise<void>) | void;
  agentRemote?: RawRemoteNamespace;
  [key: string]: unknown;
}

export interface DshSidebarRightTabsServiceLike {
  register?(tab: Record<string, unknown>): (() => void) | void;
}

export interface DshClientSlotsService {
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
  get?(name: string): unknown;
  inject?(
    deps: readonly string[],
    callback: (subCtx: DshClientContext) => (() => void) | void,
  ): (() => void) | void;
  /** Real Cordis `ctx.effect(setup)`: runs `setup()` immediately and invokes returned disposer on unload. */
  effect?(setup: () => (() => void | Promise<void>) | void): void;
}

export const SANDBOX_TAB_DEFINITION_ID = `${PLUGIN_ID}#sandbox`;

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
    async allowLocalPortInDshRemote(): Promise<PluginStateSnapshot> {
      return unwrapRemoteResult(await raw.allowLocalPortInDshRemote());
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
        "Agent Remote host RPC is unavailable.",
      );
    }

    return React.createElement(AgentRemoteSettingsPage, {
      api,
      locale: activeLocale,
    });
  };

  const SandboxPillSlot = (props: SlotViewProps) => {
    const activeLocale = useActiveLocale(ctx, props.locale);
    const [featureEnabled, setFeatureEnabled] = React.useState<boolean>(() =>
      getSandboxFeatureEnabled(),
    );
    const modelSelection = props.useProjection?.("modelSelection") as
      | {
          next?: { provider?: string } | null;
          lastUsed?: { provider?: string } | null;
        }
      | undefined;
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

    if (!api || !featureEnabled) return null;

    const effectiveProvider =
      modelSelection?.next !== undefined
        ? modelSelection.next?.provider
        : modelSelection?.lastUsed?.provider;
    if (
      typeof effectiveProvider === "string" &&
      effectiveProvider.startsWith("acp-")
    ) {
      return null;
    }

    return React.createElement(SandboxPill, {
      api,
      sessionId: props.sessionId,
      locale: activeLocale,
      sidebarRight,
    });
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
        "Agent Remote host RPC is unavailable.",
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

  let cleanedUp = false;
  const initialApi = resolveRemoteApi(ctx);
  if (initialApi) {
    void initialApi
      .getState()
      .then((snap) => {
        if (!cleanedUp) {
          emitSandboxFeatureEnabled(snap.settings.sandboxFeatureEnabled !== false);
        }
      })
      .catch(() => {});
  }

  if (ctx.slots) {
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
