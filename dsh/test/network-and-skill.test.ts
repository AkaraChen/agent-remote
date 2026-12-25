import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "bun:test";
import {
  ACP_ADAPTER_PACKAGE,
  AGENT_REMOTE_MANAGE_TOOL_NAME,
  AGENT_REMOTE_SKILL_NAME,
  AGENT_REMOTE_SKILL_RANK,
  buildDirectShareUri,
  buildP2pShareUri,
  createAgentRemotePlugin,
  detectNetworkInterfaces,
  isPrivateLanIp,
  isTailscaleIp,
  isVirtualContainerInterface,
  parseAgentRemoteShareUri,
  parseTailscaleStatusJson,
  type DshPluginContext,
  type DshSkillProvider,
  type DshToolDefinition,
} from "../src/index.ts";

const ALLOWED_DSH_JSON_SCHEMA_KEYS = new Set([
  "type",
  "oneOf",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "enum",
  "const",
  "description",
  "title",
  "default",
  "examples",
]);

function assertSupportedDshJsonSchema(schema: unknown, label: string): void {
  expect(schema && typeof schema === "object" && !Array.isArray(schema)).toBe(true);
  const obj = schema as Record<string, unknown>;
  expect("_zod" in obj).toBe(false);
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_DSH_JSON_SCHEMA_KEYS.has(key)) {
      throw new Error(`Unsupported JSON Schema keyword "${key}" in ${label}`);
    }
  }
  if (obj.properties && typeof obj.properties === "object") {
    for (const [k, v] of Object.entries(obj.properties as Record<string, unknown>)) {
      assertSupportedDshJsonSchema(v, `${label}.properties.${k}`);
    }
  }
  if (obj.items !== undefined) {
    assertSupportedDshJsonSchema(obj.items, `${label}.items`);
  }
}

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Network interfaces & Tailscale detection", () => {
  it("detects Tailscale 100.64.0.0/10 IP + MagicDNS, LAN, WAN, loopback, and wildcard interfaces", async () => {
    expect(isTailscaleIp("100.64.0.1")).toBe(true);
    expect(isTailscaleIp("100.127.255.254")).toBe(true);
    expect(isTailscaleIp("100.128.0.1")).toBe(false);
    expect(isPrivateLanIp("192.168.1.50")).toBe(true);
    expect(isPrivateLanIp("10.0.0.5")).toBe(true);
    expect(isPrivateLanIp("8.8.8.8")).toBe(false);

    const parsedTs = parseTailscaleStatusJson(
      JSON.stringify({
        Self: {
          TailscaleIPs: ["100.101.20.30", "fd7a:115c:a1e0::1"],
          DNSName: "gpu-workstation.tailnet.ts.net.",
        },
      }),
    );
    expect(parsedTs).toEqual({
      ips: ["100.101.20.30"],
      dnsName: "gpu-workstation.tailnet.ts.net",
    });

    expect(isVirtualContainerInterface("docker0")).toBe(true);
    expect(isVirtualContainerInterface("br-1a2b3c4d5e6f")).toBe(true);
    expect(isVirtualContainerInterface("veth9a8b7c")).toBe(true);
    expect(isVirtualContainerInterface("virbr0")).toBe(true);
    expect(isVirtualContainerInterface("cni0")).toBe(true);
    expect(isVirtualContainerInterface("flannel.1")).toBe(true);
    expect(isVirtualContainerInterface("cali1234abcd")).toBe(true);
    expect(isVirtualContainerInterface("kube-ipvs0")).toBe(true);
    expect(isVirtualContainerInterface("eth0")).toBe(false);
    expect(isVirtualContainerInterface("en0")).toBe(false);
    expect(isVirtualContainerInterface("tailscale0")).toBe(false);

    const interfaces = await detectNetworkInterfaces({
      execTailscaleFn: async () =>
        JSON.stringify({
          Self: {
            TailscaleIPs: ["100.101.20.30"],
            DNSName: "gpu-workstation.tailnet.ts.net.",
          },
        }),
      networkInterfacesFn: () =>
        ({
          lo: [
            {
              address: "127.0.0.1",
              netmask: "255.0.0.0",
              family: "IPv4",
              mac: "00:00:00:00:00:00",
              internal: true,
              cidr: "127.0.0.1/8",
            },
          ],
          docker0: [
            {
              address: "172.17.0.1",
              netmask: "255.255.0.0",
              family: "IPv4",
              mac: "02:42:ac:11:00:01",
              internal: false,
              cidr: "172.17.0.1/16",
            },
          ],
          "br-a1b2c3d4e5f6": [
            {
              address: "172.18.0.1",
              netmask: "255.255.0.0",
              family: "IPv4",
              mac: "02:42:ac:12:00:01",
              internal: false,
              cidr: "172.18.0.1/16",
            },
          ],
          veth1234abcd: [
            {
              address: "169.254.1.2",
              netmask: "255.255.0.0",
              family: "IPv4",
              mac: "02:42:ac:12:00:02",
              internal: false,
              cidr: "169.254.1.2/16",
            },
          ],
          virbr0: [
            {
              address: "192.168.122.1",
              netmask: "255.255.255.0",
              family: "IPv4",
              mac: "52:54:00:00:00:01",
              internal: false,
              cidr: "192.168.122.1/24",
            },
          ],
          "flannel.1": [
            {
              address: "10.244.0.1",
              netmask: "255.255.255.0",
              family: "IPv4",
              mac: "02:42:0a:f4:00:01",
              internal: false,
              cidr: "10.244.0.1/24",
            },
          ],
          utun4: [
            {
              address: "100.77.2.6",
              netmask: "255.255.255.255",
              family: "IPv4",
              mac: "00:00:00:00:00:00",
              internal: false,
              cidr: "100.77.2.6/32",
            },
          ],
          tailscale0: [
            {
              address: "100.101.20.30",
              netmask: "255.255.255.255",
              family: "IPv4",
              mac: "00:00:00:00:00:00",
              internal: false,
              cidr: "100.101.20.30/32",
            },
          ],
          eth0: [
            {
              address: "192.168.1.42",
              netmask: "255.255.255.0",
              family: "IPv4",
              mac: "aa:bb:cc:dd:ee:ff",
              internal: false,
              cidr: "192.168.1.42/24",
            },
            {
              address: "203.0.113.10",
              netmask: "255.255.255.0",
              family: "IPv4",
              mac: "aa:bb:cc:dd:ee:ff",
              internal: false,
              cidr: "203.0.113.10/24",
            },
          ],
        }) as ReturnType<typeof os.networkInterfaces>,
    });

    // Strict order: tailscale -> lan -> wan -> any (0.0.0.0) -> loopback (127.0.0.1)
    // Virtual container bridges (docker0, br-*, veth*, virbr0, flannel.1) are filtered out
    expect(interfaces.map((i) => i.address)).toEqual([
      "100.101.20.30",
      "100.77.2.6",
      "192.168.1.42",
      "203.0.113.10",
      "0.0.0.0",
      "127.0.0.1",
    ]);
    const ts = interfaces.find((i) => i.address === "100.101.20.30")!;
    expect(ts.kind).toBe("tailscale");
    expect(ts.dnsName).toBe("gpu-workstation.tailnet.ts.net");
    expect(ts.label).toBe("Tailscale · 100.101.20.30 (gpu-workstation.tailnet.ts.net)");
    expect(interfaces.find((i) => i.address === "100.77.2.6")?.kind).toBe("tailscale");
    expect(interfaces.find((i) => i.address === "192.168.1.42")?.kind).toBe("lan");
    expect(interfaces.find((i) => i.address === "203.0.113.10")?.kind).toBe("wan");
    expect(interfaces[interfaces.length - 1]?.kind).toBe("loopback");
  });
});

describe("agent-remote:// share URI build & parse", () => {
  it("builds and parses direct and P2P share URIs with fingerprint while ignoring passwords", () => {
    const directUri = buildDirectShareUri({
      host: "100.101.20.30",
      sshPort: 2222,
      username: "admin",
      fingerprint: "SHA256:abc123XYZ",
      name: "Lab GPU",
    });
    expect(directUri).toBe(
      "agent-remote://admin@100.101.20.30:2222?fp=SHA256%3Aabc123XYZ&name=Lab+GPU",
    );

    const parsedDirect = parseAgentRemoteShareUri(directUri);
    expect(parsedDirect).toEqual({
      transport: "direct",
      host: "100.101.20.30:2222",
      port: 2222,
      username: "admin",
      name: "Lab GPU",
      fingerprint: "SHA256:abc123XYZ",
    });

    // Passwords in direct and P2P URIs are encoded and parsed cleanly
    const directWithPwd = buildDirectShareUri({
      host: "192.168.1.10",
      sshPort: 2200,
      username: "alice",
      password: "supersecret",
      fingerprint: "SHA256:fp1",
    });
    expect(directWithPwd).toBe(
      "agent-remote://alice:supersecret@192.168.1.10:2200?fp=SHA256%3Afp1",
    );
    const withPassword = parseAgentRemoteShareUri(directWithPwd);
    expect(withPassword).toEqual({
      transport: "direct",
      host: "192.168.1.10:2200",
      port: 2200,
      username: "alice",
      password: "supersecret",
      fingerprint: "SHA256:fp1",
    });

    const p2pWithPwd = buildP2pShareUri({
      deviceId: "dev-xyz",
      username: "alice",
      password: "p2p-secret-value",
      fingerprint: "SHA256:p2pfp",
    });
    expect(p2pWithPwd).toBe(
      "agent-remote://alice:p2p-secret-value@p2p/dev-xyz?fp=SHA256%3Ap2pfp",
    );
    expect(parseAgentRemoteShareUri(p2pWithPwd)).toEqual({
      transport: "dsh-remote-p2p",
      host: "dsh-remote://dev-xyz",
      dshRemoteDeviceId: "dev-xyz",
      username: "alice",
      password: "p2p-secret-value",
      fingerprint: "SHA256:p2pfp",
    });

    const p2pUri = buildP2pShareUri({
      deviceId: "dev-office-1",
      username: "admin",
      fingerprint: "SHA256:p2pfp",
    });
    expect(p2pUri).toBe(
      "agent-remote://p2p/dev-office-1?fp=SHA256%3Ap2pfp",
    );

    expect(parseAgentRemoteShareUri("agent-remote://p2p/dev-office-1:3100?user=bob"))
      .toMatchObject({ legacyP2p: true, dshRemoteDeviceId: "dev-office-1" });
    expect(parseAgentRemoteShareUri("agent-remote://p2p/%ZZ")).toBeNull();
    const parsedP2p = parseAgentRemoteShareUri(p2pUri);
    expect(parsedP2p).toEqual({
      transport: "dsh-remote-p2p",
      host: "dsh-remote://dev-office-1",
      dshRemoteDeviceId: "dev-office-1",
      username: "dsh-device",
      fingerprint: "SHA256:p2pfp",
    });
  });
});

describe("installAcpAdapter RPC, built-in /agent-remote skill, and agent_remote_manage tool", () => {
  it("installs ACP adapter via pluginManager.installBundle, registers skill provider (rank 600), and executes agent_remote_manage safely", async () => {
    const dshHome = createTempDir("dsh-skill-home-");
    const installedBundles: string[] = [];
    const registeredSkills: DshSkillProvider[] = [];
    const registeredTools = new Map<string, DshToolDefinition>();
    let acpInstalled = false;

    const ctx: DshPluginContext = {
      dshHomePath: () => dshHome,
      pluginManager: {
        async installBundle(spec: string) {
          installedBundles.push(spec);
          if (spec === ACP_ADAPTER_PACKAGE) {
            acpInstalled = true;
          }
        },
      },
      plugins: {
        has: (name: string) => acpInstalled && name === ACP_ADAPTER_PACKAGE,
      },
      skills: {
        registerProvider(create) {
          // Real `@deepseek-ai/dsh-skill` immediately invokes factory `create(control)`!
          expect(typeof create).toBe("function");
          const provider = create({});
          registeredSkills.push(provider);
          return () => {
            const idx = registeredSkills.indexOf(provider);
            if (idx >= 0) registeredSkills.splice(idx, 1);
          };
        },
      },
      tools: {
        register(def) {
          assertSupportedDshJsonSchema(def.parameters, `${def.name}.parameters`);
          assertSupportedDshJsonSchema(def.output.schema, `${def.name}.output.schema`);
          registeredTools.set(def.name, def);
          return () => {
            registeredTools.delete(def.name);
          };
        },
      },
    };

    const plugin = await createAgentRemotePlugin(ctx, {
      autoStart: true,
      initialConfig: {
        localServer: {
          enabled: false,
          configured: false,
          baseIp: "127.0.0.1",
          sshPort: 2222,
          webPort: 3000,
          exposeLocalRuntime: false,
          localTools: "client",
          preferSandboxPlacement: true,
        },
        remoteServers: [],
      },
      sandboxCapabilitiesOverride: { canEnforceNoneNetwork: false },
      detectNetworkInterfacesFn: async () => [
        { address: "127.0.0.1", label: "127.0.0.1", interfaceName: "lo", kind: "loopback" },
        { address: "0.0.0.0", label: "0.0.0.0", interfaceName: "any", kind: "any" },
        {
          address: "100.88.1.2",
          label: "Tailscale (100.88.1.2 · devbox.ts.net)",
          interfaceName: "tailscale0",
          kind: "tailscale",
          dnsName: "devbox.ts.net",
        },
      ],
    });

    try {
      // 1. One-click ACP adapter install RPC
      const beforeInstall = await plugin.rpc.getState();
      expect(beforeInstall.acpAdapterInstalled).toBe(false);
      const afterInstall = await plugin.rpc.installAcpAdapter();
      expect(installedBundles).toEqual([ACP_ADAPTER_PACKAGE]);
      expect(afterInstall.acpAdapterInstalled).toBe(true);

      // 2. Built-in /agent-remote skill registered via factory with real SkillCandidate / SkillDefinition
      expect(registeredSkills).toHaveLength(1);
      const skillProvider = registeredSkills[0]!;
      expect(skillProvider.name).toBe("dsh-agent-share");
      const candidates = await skillProvider.list();
      expect(candidates).toHaveLength(1);
      const candidate = candidates[0]!;
      expect(candidate.name).toBe(AGENT_REMOTE_SKILL_NAME);
      expect(candidate.rank).toBe(AGENT_REMOTE_SKILL_RANK);
      expect(candidate.provider).toBe("dsh-agent-share");
      expect(candidate.source).toBe("bundled");
      expect(candidate.invocation).toEqual({
        modelInvocable: true,
        userInvocable: true,
      });
      expect(candidate.locator).toBeTruthy();
      expect(candidate.resourceBase?.kind).toBe("directory");

      const skillDef = await skillProvider.get(candidate);
      expect(skillDef.name).toBe("agent-remote");
      expect(skillDef.content.startsWith("---")).toBe(false);
      expect(skillDef.content).toContain("agent_remote_manage");

      // 3. agent_remote_manage tool registered with host="independent", strict JSON Schema, and 2-arg render
      const manageTool = registeredTools.get(AGENT_REMOTE_MANAGE_TOOL_NAME)!;
      expect(manageTool).toBeDefined();
      expect(manageTool.host).toBe("independent");
      expect(manageTool.output.render({}, { text: "hello" })).toEqual([
        { type: "text", text: "hello" },
      ]);

      const ifacesRes = await manageTool.execute({ action: "list_interfaces" });
      expect(ifacesRes.isError).toBeUndefined();
      expect(ifacesRes.text).toContain("100.88.1.2");

      const statusRes = await manageTool.execute({ action: "status" });
      expect(statusRes.text).not.toContain("initialAdminPassword");

      const shareRes = await manageTool.execute({
        action: "share_uri",
        host: "100.88.1.2",
      });
      expect(shareRes.text).toBe("agent-remote://admin@100.88.1.2:2222");

      const p2pShareRes = await manageTool.execute({
        action: "share_uri",
        transport: "dsh-remote-p2p",
        deviceId: "dev-1",
      });
      expect(p2pShareRes.isError).toBe(true);

      const importRes = await manageTool.execute({
        action: "import_uri",
        uri: "agent-remote://alice@100.88.1.9:2222?fp=SHA256:importedfp&name=Imported+Box",
      });
      expect(importRes.isError).toBeUndefined();
      const stateAfterImport = await plugin.rpc.getState();
      expect(stateAfterImport.settings.remoteServers).toHaveLength(1);
      expect(stateAfterImport.settings.remoteServers[0]?.name).toBe("Imported Box");
      expect(stateAfterImport.settings.remoteServers[0]?.fingerprint).toBe("SHA256:importedfp");
      expect(stateAfterImport.settings.remoteServers[0]?.username).toBe("alice");
      expect(stateAfterImport.settings.remoteServers[0]?.lastError).toBeFalsy();
      expect(stateAfterImport.settings.remoteServers[0]?.lastProbedAt).toBeFalsy();
    } finally {
      await plugin.dispose();
    }

    // Disposing cleans up skill provider and tool
    expect(registeredSkills).toHaveLength(0);
    expect(registeredTools.size).toBe(0);
  });
});
