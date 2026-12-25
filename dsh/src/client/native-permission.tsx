import * as React from "react";
import type { DshClientSlotsService, DshModelDirectoryLike, SlotViewProps } from "./index.tsx";

const permissionSlot = "conversation.input.permission";
const nativeModule = "@deepseek-ai/dsh-client-ui-permission-presets";
const emptySubscribe = () => () => {};
const emptySnapshot = () => undefined;

export interface PermissionEntry {
  module: string;
  registrant?: string;
  component: React.ComponentType<any>;
  inject?: unknown;
  locale?: string;
  store?: unknown;
}

// The adapter shadows DSH's single permission slot for all ACP providers.
// Reuse the original registration in the adjacent list without competing
// with the adapter's slot election or changing third-party ACP controls.
export function installNativePermission(
  slots: DshClientSlotsService,
  entries: () => Promise<readonly string[]>,
  directory: (sessionId: string) => DshModelDirectoryLike | undefined,
) {
  if (!slots.entries || !slots.entriesOfSlot || !slots.subscribe) return;
  return slots.inject("conversation.input.left", () => {
    let mounted: PermissionEntry | undefined;
    let release: (() => void) | void;
    const sync = () => {
      const winner = slots.entriesOfSlot!(permissionSlot)[0];
      const native = winner?.registrant === "acp-native-permission"
        ? slots.entries!(permissionSlot).find(row => row.module === nativeModule)
        : undefined;
      if (native === mounted) return;
      mounted = native;
      release?.();
      release = undefined;
      if (!native) return;
      const Native = native.component;
      function ManagedPermission(props: SlotViewProps & { useSession?: (select: (s: { removed?: boolean }) => boolean) => boolean }) {
        const model = props.useProjection?.<{ next?: { provider?: string } | null; lastUsed?: { provider?: string } }>("modelSelection");
        const removed = props.useSession?.(s => Boolean(s.removed));
        const store = props.sessionId ? directory(props.sessionId)?.store : undefined;
        const snapshot = React.useSyncExternalStore(store?.subscribe ?? emptySubscribe, store?.getSnapshot ?? emptySnapshot);
        const provider = snapshot?.pending?.provider ?? snapshot?.current?.provider ??
          (model?.next === undefined ? model?.lastUsed : model.next)?.provider;
        const [verified, setVerified] = React.useState<string>();
        React.useEffect(() => {
          setVerified(undefined);
          if (!provider?.startsWith("acp-ar-")) return;
          let current = true;
          void entries().then(ids => {
            if (current && ids.includes(provider.slice(4))) setVerified(provider);
          }).catch(() => {});
          return () => { current = false; };
        }, [provider, props.sessionId]);
        if (!provider || provider !== verified || removed) return null;
        return <Native {...props} key={provider} locked={false} />;
      }
      release = slots.register({
        name: "conversation.input.left", id: "dsh-agent-share#permission", order: 49,
        inject: native.inject, locale: native.locale, store: native.store,
      }, ManagedPermission);
    };
    const stop = slots.subscribe!(permissionSlot, sync);
    sync();
    return () => { stop(); release?.(); };
  });
}
