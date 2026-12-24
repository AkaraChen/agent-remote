import * as React from "react";
import {
  PLUGIN_ID,
  REMOTE_RPC_NAMESPACE,
  type AgentRemoteRpcApi,
} from "../shared/types.ts";
import { LOCALE_BUNDLES, getLocaleBundle } from "./i18n.ts";
import {
  AgentRemoteSettingsPage,
  type AgentRemoteSettingsPageProps,
} from "./settings-page.tsx";

export interface DshClientContext {
  locale?: {
    current?: string;
    language?: string;
    getLocale?: () => string;
    define?: (lang: string, messages: Record<string, unknown>) => void;
    register?: (lang: string, messages: Record<string, unknown>) => void;
  };
  remote?: Record<string, unknown> & {
    get?: <T = unknown>(namespace: string) => T | undefined;
    use?: <T = unknown>(namespace: string) => T | undefined;
  };
  settingsUi?: {
    slot?: (slotName: string, entry: Record<string, unknown>) => (() => void) | void;
    register?: (slotName: string, entry: Record<string, unknown>) => (() => void) | void;
  };
  slot?: (slotName: string, entry: Record<string, unknown>) => (() => void) | void;
  effect?: (disposer: () => void) => void;
}

export const name = PLUGIN_ID;
export const inject = [
  "@deepseek-ai/dsh-api-remotes",
  "@deepseek-ai/dsh-client-locale",
  "@deepseek-ai/dsh-client-ui-settings",
  "@deepseek-ai/dsh-client-ui-plugin-manager",
];

function resolveRemoteApi(ctx: DshClientContext): AgentRemoteRpcApi | null {
  const remote = ctx.remote;
  if (!remote) return null;
  const viaGetter =
    remote.get?.<AgentRemoteRpcApi>(REMOTE_RPC_NAMESPACE) ??
    remote.use?.<AgentRemoteRpcApi>(REMOTE_RPC_NAMESPACE);
  if (viaGetter) return viaGetter;
  const direct = remote[REMOTE_RPC_NAMESPACE] as AgentRemoteRpcApi | undefined;
  return direct ?? null;
}

function resolveCurrentLocale(ctx: DshClientContext): string {
  return (
    ctx.locale?.getLocale?.() ??
    ctx.locale?.current ??
    ctx.locale?.language ??
    (typeof navigator !== "undefined" ? navigator.language : "en")
  );
}

export function apply(ctx: DshClientContext): void {
  const registerLocale = ctx.locale?.define ?? ctx.locale?.register;
  if (registerLocale) {
    registerLocale("en", { [PLUGIN_ID]: LOCALE_BUNDLES.en });
    registerLocale("zh", { [PLUGIN_ID]: LOCALE_BUNDLES.zh });
  }

  const slotRegister =
    ctx.settingsUi?.slot ?? ctx.settingsUi?.register ?? ctx.slot;
  if (!slotRegister) {
    return;
  }

  const currentLocale = resolveCurrentLocale(ctx);
  const bundle = getLocaleBundle(currentLocale);

  const Component = (props: Partial<AgentRemoteSettingsPageProps>) => {
    const api = props.api ?? resolveRemoteApi(ctx);
    if (!api) {
      return React.createElement(
        "div",
        { "data-testid": "agent-remote-no-rpc" },
        "Agent Remote host RPC is unavailable.",
      );
    }
    return React.createElement(AgentRemoteSettingsPage, {
      api,
      locale: props.locale ?? resolveCurrentLocale(ctx),
    });
  };

  const dispose = slotRegister("plugins.item", {
    id: PLUGIN_ID,
    name: bundle.nav.title,
    title: bundle.meta.title,
    description: bundle.meta.description,
    component: Component,
  });

  if (typeof dispose === "function" && typeof ctx.effect === "function") {
    ctx.effect(dispose);
  }
}

export { AgentRemoteSettingsPage, LOCALE_BUNDLES, getLocaleBundle };

export default {
  name,
  inject,
  apply,
  AgentRemoteSettingsPage,
};
