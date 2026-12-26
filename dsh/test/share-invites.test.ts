import { expect, it } from "bun:test";
import {
  acceptAgentShareInvite,
  AgentShareStreamHost,
  createAgentShareInvite,
  getDshRemoteClientStatus,
  listDshRemoteDevices,
} from "../src/host/plugin-stream.ts";
import type { DshPluginContext } from "../src/shared/types.ts";

it("uses Remote for invitations and only returns connection details to settings", async () => {
  const invite = { code: "single-use", expiresAt: Date.now() + 60_000 };
  const host = {
    createAgentShareInvite: async () => invite,
    registerPluginStream: () => () => {},
  };
  const client = {
    async acceptAgentShareInvite(code: string) {
      expect(code).toBe(invite.code);
      return { hostDeviceId: "friend", hostName: "GPU", grantId: "private", hostIdentityKey: "private" };
    },
    openPluginStream() {},
    devices: async () => [
      { deviceId: "own", name: "My PC", online: true, authorization: "account" },
      { deviceId: "friend", name: "GPU", online: false, authorization: "agent-share", grantId: "private" },
    ],
  };
  const ctx: DshPluginContext = {
    get: key => key === "dsHarnessRemote" ? host : key === "dsHarnessRemoteClient" ? client : undefined,
  };
  const provider = new AgentShareStreamHost(ctx, () => null);
  try {
    expect(provider.status([]).canInvite).toBe(true);
    expect(getDshRemoteClientStatus(ctx).canAcceptInvite).toBe(true);
    expect(await createAgentShareInvite(ctx)).toEqual(invite);
    expect(await acceptAgentShareInvite(ctx, " single-use ")).toEqual({ hostDeviceId: "friend", hostName: "GPU" });
    expect(await listDshRemoteDevices(ctx)).toEqual([
      { id: "own", name: "My PC", online: true },
      { id: "friend", name: "GPU", online: false, authorization: "agent-share" },
    ]);
  } finally {
    provider.dispose();
  }
});

it("keeps older PluginStream services available without invitation controls", async () => {
  const ctx: DshPluginContext = { get: () => ({ openPluginStream() {}, devices: async () => [] }) };
  expect(getDshRemoteClientStatus(ctx)).toEqual({ installed: true, available: true });
  await expect(createAgentShareInvite(ctx)).rejects.toThrow();
  await expect(acceptAgentShareInvite(ctx, "code")).rejects.toThrow();
});
