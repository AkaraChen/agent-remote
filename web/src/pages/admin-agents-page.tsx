import * as React from "react";
import { zodResolver } from "@hookform/resolvers/zod";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDownIcon, GlobeIcon, Loader2Icon } from "lucide-react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";
import { extractErrorMessage, getApiClient, queryKeys } from "@/api";
import { AgentIcon } from "@/components/agent-icon";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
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
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Agent 设置</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          控制对外连接地址与本机 Agent 的全局启停。
        </p>
      </div>

      {/* Compact Public SSH Host setting */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="flex items-center gap-2 text-base">
            <GlobeIcon className="size-4 text-muted-foreground" />
            <span>对外 SSH 地址</span>
          </CardTitle>
          <CardDescription>
            用于生成成员的连接命令，支持域名、公网 IP 或 Tailscale 地址。
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form
            onSubmit={hostForm.handleSubmit(handleSaveHost)}
            className="flex max-w-lg flex-col gap-2.5 sm:flex-row sm:items-start"
            noValidate
          >
            <div className="flex-1 space-y-1">
              <Label htmlFor="public-ssh-host" className="sr-only">
                对外 SSH 地址
              </Label>
              <Input
                id="public-ssh-host"
                placeholder="例如 ssh.example.com:2222"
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
        </CardContent>
      </Card>

      {/* Primary Focus: Installed Agents only */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base">
            已安装的 Agent（{installedAgents.length}）
          </CardTitle>
          <CardDescription>关闭开关将对所有成员隐藏对应的 Agent。</CardDescription>
        </CardHeader>
        <CardContent className="p-0">
          {agentsLoading ? (
            <div className="flex items-center px-6 py-8 text-sm text-muted-foreground">
              <Loader2Icon className="mr-2 size-4 animate-spin" />
              正在探测本机 Agent…
            </div>
          ) : installedAgents.length === 0 ? (
            <div className="px-6 py-10 text-center text-sm text-muted-foreground">
              本机尚未安装任何受支持的 Agent。
            </div>
          ) : (
            <div className="divide-y border-t">
              {installedAgents.map((agent) => (
                <div
                  key={agent.id}
                  data-testid={`admin-agent-row-${agent.id}`}
                  className="flex items-center justify-between gap-3 px-6 py-3.5"
                >
                  <div className="flex min-w-0 items-center gap-3">
                    <div className="flex size-8 shrink-0 items-center justify-center rounded-md border bg-muted/40">
                      <AgentIcon agentId={agent.id} name={agent.name} className="size-4" />
                    </div>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium text-foreground">{agent.name}</span>
                        <span className="font-mono text-xs text-muted-foreground">
                          {agent.version ? `${agent.id} · v${agent.version}` : agent.id}
                        </span>
                      </div>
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
        </CardContent>
      </Card>

      {/* Progressive Disclosure: Uninstalled Agents */}
      {!agentsLoading && uninstalledAgents.length > 0 && (
        <div className="rounded-xl border bg-card">
          <button
            type="button"
            onClick={() => setUninstalledOpen((prev) => !prev)}
            className="flex w-full items-center justify-between px-5 py-3 text-left text-sm text-muted-foreground transition-colors hover:text-foreground"
          >
            <span>未安装的 Agent（{uninstalledAgents.length}）</span>
            <ChevronDownIcon
              className={`size-4 transition-transform ${uninstalledOpen ? "rotate-180" : ""}`}
            />
          </button>
          {uninstalledOpen && (
            <div className="divide-y border-t">
              {uninstalledAgents.map((agent) => (
                <div
                  key={agent.id}
                  data-testid={`admin-agent-row-${agent.id}`}
                  className="flex items-center justify-between gap-3 px-5 py-2.5 text-sm"
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <AgentIcon agentId={agent.id} name={agent.name} className="size-4 opacity-70" />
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
        </div>
      )}
    </div>
  );
}
