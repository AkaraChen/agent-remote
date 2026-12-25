import * as React from "react";
import { zodResolver } from "@hookform/resolvers/zod";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  CaretDownIcon as ChevronDownIcon,
  CircleNotchIcon as Loader2Icon,
} from "@phosphor-icons/react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";
import { extractErrorMessage, getApiClient, queryKeys } from "@/api";
import { AgentIcon } from "@/components/agent-icon";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";

const hostSettingsSchema = z.object({
  publicSshHost: z.string().trim().min(1, "请输入对外 SSH 地址").max(255),
});

type HostSettingsValues = z.infer<typeof hostSettingsSchema>;

export function AdminAgentsPage() {
  const queryClient = useQueryClient();
  const [uninstalledOpen, setUninstalledOpen] = React.useState(false);

  const { data: settingsData, isLoading: settingsLoading } = useQuery({
    queryKey: queryKeys.adminSettings,
    queryFn: async () => {
      const res = await getApiClient().api.admin.settings.$get();
      if (!res.ok) throw await extractErrorMessage(res);
      return await res.json();
    },
  });

  const { data: agentsData, isLoading: agentsLoading } = useQuery({
    queryKey: queryKeys.adminAgents,
    queryFn: async () => {
      const res = await getApiClient().api.admin.agents.$get();
      if (!res.ok) throw await extractErrorMessage(res);
      return await res.json();
    },
  });

  const hostForm = useForm<HostSettingsValues>({
    resolver: zodResolver(hostSettingsSchema),
    defaultValues: { publicSshHost: "" },
  });

  React.useEffect(() => {
    if (settingsData?.settings.publicSshHost !== undefined) {
      hostForm.reset({ publicSshHost: settingsData.settings.publicSshHost });
    }
  }, [settingsData?.settings.publicSshHost, hostForm]);

  const patchSettingsMutation = useMutation({
    mutationFn: async (patch: {
      publicSshHost?: string;
      globalDisabledAgents?: string[];
    }) => {
      const res = await getApiClient().api.admin.settings.$patch({
        json: patch,
      });
      if (!res.ok) throw await extractErrorMessage(res);
      return await res.json();
    },
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.adminSettings }),
        queryClient.invalidateQueries({ queryKey: queryKeys.adminAgents }),
        queryClient.invalidateQueries({ queryKey: queryKeys.me }),
        queryClient.invalidateQueries({ queryKey: queryKeys.mySnippets }),
      ]);
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : "保存设置失败");
    },
  });

  const handleSaveHost = async (values: HostSettingsValues) => {
    await patchSettingsMutation.mutateAsync({ publicSshHost: values.publicSshHost });
    toast.success("对外 SSH 地址已保存");
  };

  const handleToggleGlobalAgent = async (agentId: string, enabled: boolean) => {
    const current = agentsData?.globalDisabledAgents ?? [];
    const next = enabled
      ? current.filter((id) => id !== agentId)
      : [...new Set([...current, agentId])];
    await patchSettingsMutation.mutateAsync({ globalDisabledAgents: next });
    toast.success(enabled ? `已启用 ${agentId}` : `已禁用 ${agentId}`);
  };

  const agents = agentsData?.agents ?? [];
  const installedAgents = agents.filter((a) => a.installed);
  const uninstalledAgents = agents.filter((a) => !a.installed);

  return (
    <div className="space-y-10">
      {/* Section 1: Public SSH Host */}
      <section className="grid gap-4 md:grid-cols-[240px_1fr] md:items-start">
        <div>
          <h2 className="text-sm font-semibold">对外 SSH 地址</h2>
          <p className="mt-1 text-xs text-muted-foreground">
            用于生成成员的连接命令，支持域名、公网 IP 或 Tailscale 地址。
          </p>
        </div>

        <form
          onSubmit={hostForm.handleSubmit(handleSaveHost)}
          className="flex max-w-lg flex-col gap-2 sm:flex-row sm:items-start"
          noValidate
        >
          <div className="flex-1 space-y-1">
            <Label htmlFor="public-ssh-host" className="sr-only">
              对外 SSH 地址
            </Label>
            <Input
              id="public-ssh-host"
              className="font-mono text-sm"
              placeholder="例如 ssh.example.com:2222 或 wss://example.com/api/ws-ssh"
              disabled={settingsLoading}
              {...hostForm.register("publicSshHost")}
            />
            {hostForm.formState.errors.publicSshHost && (
              <p className="text-xs text-destructive">
                {hostForm.formState.errors.publicSshHost.message}
              </p>
            )}
          </div>
          <Button type="submit" disabled={patchSettingsMutation.isPending || settingsLoading}>
            {patchSettingsMutation.isPending && <Loader2Icon className="size-4 animate-spin" />}
            保存地址
          </Button>
        </form>
      </section>

      {/* Section 2: Installed Agents (flat hairline-divided list) */}
      <section className="space-y-4">
        <div>
          <h2 className="text-sm font-semibold">
            已安装的 Agent <span className="font-mono text-muted-foreground">({installedAgents.length})</span>
          </h2>
          <p className="mt-0.5 text-xs text-muted-foreground">
            关闭开关将对所有成员隐藏对应的 Agent。
          </p>
        </div>

        {agentsLoading ? (
          <div className="flex items-center py-8 text-sm text-muted-foreground">
            <Loader2Icon className="mr-2 size-4 animate-spin" />
            正在探测本机 Agent…
          </div>
        ) : installedAgents.length === 0 ? (
          <div className="bg-muted/30 py-10 text-center text-sm text-muted-foreground">
            本机尚未安装任何受支持的 Agent。
          </div>
        ) : (
          <div className="grid gap-3 sm:grid-cols-2">
            {installedAgents.map((agent) => (
              <div
                key={agent.id}
                data-testid={`admin-agent-row-${agent.id}`}
                className="flex items-center justify-between gap-3 border bg-card p-4 transition-colors duration-150 hover:border-foreground/30"
              >
                <div className="flex min-w-0 items-center gap-3">
                  <div className="flex size-10 shrink-0 items-center justify-center border bg-muted/40">
                    <AgentIcon agentId={agent.id} name={agent.name} className="size-5" />
                  </div>
                  <div className="min-w-0">
                    <div className="truncate font-medium text-foreground">{agent.name}</div>
                    <p className="truncate font-mono text-xs text-muted-foreground">
                      {agent.version ? `${agent.id} · v${agent.version}` : agent.id}
                    </p>
                  </div>
                </div>

                <Switch
                  checked={!agent.globallyDisabled}
                  onCheckedChange={(checked) =>
                    void handleToggleGlobalAgent(agent.id, checked)
                  }
                  aria-label={`全局启用 ${agent.id}`}
                />
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Section 3: Uninstalled Agents (progressive disclosure) */}
      {!agentsLoading && uninstalledAgents.length > 0 && (
        <section>
          <button
            type="button"
            onClick={() => setUninstalledOpen((prev) => !prev)}
            className="-mx-3 flex w-[calc(100%+1.5rem)] items-center justify-between px-3 py-2.5 text-left text-xs font-medium text-muted-foreground transition-colors hover:bg-muted/40 hover:text-foreground"
          >
            <span>未安装的 Agent（{uninstalledAgents.length}）</span>
            <ChevronDownIcon
              className={`size-4 transition-transform ${uninstalledOpen ? "rotate-180" : ""}`}
            />
          </button>
          {uninstalledOpen && (
            <div className="mt-1 space-y-1">
              {uninstalledAgents.map((agent) => (
                <div
                  key={agent.id}
                  data-testid={`admin-agent-row-${agent.id}`}
                  className="-mx-3 flex items-center justify-between gap-3 px-3 py-2 text-sm"
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <AgentIcon agentId={agent.id} name={agent.name} className="size-4 opacity-60" />
                    <span className="text-muted-foreground">{agent.name}</span>
                    <span className="font-mono text-xs text-muted-foreground/70">
                      {agent.id}
                    </span>
                  </div>
                  <Badge variant="outline" className="text-[11px] font-normal">
                    {agent.installationKind === "unsupported" ? "不支持" : "未安装"}
                  </Badge>
                </div>
              ))}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
