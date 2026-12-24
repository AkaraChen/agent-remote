import * as React from "react";
import {
  PLUGIN_ID,
  TYPERT_NAMESPACE,
  type AgentRemoteRpcApi,
  type DshRemoteDeviceInfo,
  type LocalServerConfig,
  type PluginStateSnapshot,
  type RemoteServerInput,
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

export interface DshClientSlotsService {
  inject(
    slotName: string,
    factory: () => (() => void) | void,
  ): (() => void) | void;
  register(
    options: Record<string, unknown>,
    component: React.ComponentType<SlotViewProps>,
  ): (() => void) | void;
}

export interface DshClientContext {
  locale?: DshClientLocaleService;
  remote?: DshClientRemoteService;
  slots?: DshClientSlotsService;
  get?(name: string): unknown;
  /** Real Cordis `ctx.effect(setup)`: runs `setup()` immediately and invokes returned disposer on unload. */
  effect?(setup: () => (() => void | Promise<void>) | void): void;
}

export interface SlotViewProps extends Partial<AgentRemoteSettingsPageProps> {
  view?: "summary" | "page";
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
    const [activeLocale, setActiveLocale] = React.useState<string>(() =>
      props.locale ?? readActiveLocale(ctx),
    );

    React.useEffect(() => {
      if (props.locale) {
        setActiveLocale(props.locale);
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
    }, [props.locale]);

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
  }

  let cleanedUp = false;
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
  TYPERT_REMOTE,
  getLocaleBundle,
};
