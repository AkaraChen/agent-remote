import * as React from "react";
import { zodResolver } from "@hookform/resolvers/zod";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ChevronDownIcon,
  GlobeIcon,
  KeyIcon,
  Loader2Icon,
  ShieldCheckIcon,
  Trash2Icon,
} from "lucide-react";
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
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";

const hostSettingsSchema = z.object({
  publicSshHost: z.string().trim().min(1, "请输入对外 SSH 地址").max(255),
});

type HostSettingsValues = z.infer<typeof hostSettingsSchema>;

const apiKeyFormSchema = z.object({
  providerPreset: z.enum(["anthropic", "openai", "custom"]),
  customProvider: z.string().trim().max(100).optional(),
  baseUrl: z
    .string()
    .trim()
    .refine((v) => v === "" || /^https?:\/\/.+/.test(v), "请输入有效的 http(s):// URL"),
  apiKey: z.string().trim().max(512),
});

type ApiKeyFormValues = z.infer<typeof apiKeyFormSchema>;

export function AdminAgentsPage() {
  const queryClient = useQueryClient();
  const [uninstalledOpen, setUninstalledOpen] = React.useState(false);
  const [configuringAgent, setConfiguringAgent] = React.useState<{
    id: string;
    name: string;
    hasStaticApiKey: boolean;
  } | null>(null);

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

  const apiKeyForm = useForm<ApiKeyFormValues>({
    resolver: zodResolver(apiKeyFormSchema),
    defaultValues: {
      providerPreset: "anthropic",
      customProvider: "",
      baseUrl: "",
      apiKey: "",
    },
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
      agentApiConfigs?: Record<
        string,
        { provider?: string | null; baseUrl?: string | null; apiKey?: string | null }
      >;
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

  const openApiKeyDialog = (agent: { id: string; name: string; hasStaticApiKey: boolean }) => {
    const existing = settingsData?.settings.agentApiConfigs[agent.id];
    const existingProvider = existing?.provider ?? "";
    let preset: "anthropic" | "openai" | "custom" = "anthropic";
    let customProvider = "";
    if (existingProvider === "openai") {
      preset = "openai";
    } else if (existingProvider === "anthropic" || existingProvider === "") {
      preset = "anthropic";
    } else {
      preset = "custom";
      customProvider = existingProvider;
    }

    apiKeyForm.reset({
      providerPreset: preset,
      customProvider,
      baseUrl: existing?.baseUrl ?? "",
      apiKey: "",
    });
    setConfiguringAgent(agent);
  };

  const handleSaveApiKey = async (values: ApiKeyFormValues) => {
    if (!configuringAgent) return;
    if (!configuringAgent.hasStaticApiKey && values.apiKey.trim().length === 0) {
      apiKeyForm.setError("apiKey", { message: "首次配置请输入静态 API Key" });
      return;
    }

    const provider =
      values.providerPreset === "custom"
        ? values.customProvider?.trim() || null
        : values.providerPreset;
    const baseUrl = values.baseUrl.trim() || null;

    const payload: {
      provider?: string | null;
      baseUrl?: string | null;
      apiKey?: string | null;
    } = {
      provider,
      baseUrl,
    };
    if (values.apiKey.trim().length > 0) {
      payload.apiKey = values.apiKey.trim();
    }

    await patchSettingsMutation.mutateAsync({
      agentApiConfigs: {
        [configuringAgent.id]: payload,
      },
    });
    toast.success(`已保存 ${configuringAgent.name} 的 API Key`);
    setConfiguringAgent(null);
  };

  const handleClearApiKey = async () => {
    if (!configuringAgent) return;
    await patchSettingsMutation.mutateAsync({
      agentApiConfigs: {
        [configuringAgent.id]: { apiKey: null },
      },
    });
    toast.success(`已清除 ${configuringAgent.name} 的 API Key`);
    setConfiguringAgent(null);
  };

  const agents = agentsData?.agents ?? [];
  const installedAgents = agents.filter((a) => a.installed);
  const uninstalledAgents = agents.filter((a) => !a.installed);
  const apiConfigs = settingsData?.settings.agentApiConfigs ?? {};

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
          <CardDescription>
            关闭开关将对所有成员隐藏该 Agent；配置静态 API Key 后可启用沙盒隔离。
          </CardDescription>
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
              {installedAgents.map((agent) => {
                const cfg = apiConfigs[agent.id];
                const hasKey = agent.hasStaticApiKey || Boolean(cfg?.hasApiKey);
                const last4 = cfg?.apiKeyLast4;
                return (
                  <div
                    key={agent.id}
                    data-testid={`admin-agent-row-${agent.id}`}
                    className="flex flex-wrap items-center justify-between gap-3 px-6 py-3.5"
                  >
                    <div className="flex min-w-0 items-center gap-3">
                      <div className="flex size-8 shrink-0 items-center justify-center rounded-md border bg-muted/40">
                        <AgentIcon agentId={agent.id} name={agent.name} className="size-4" />
                      </div>
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-medium text-foreground">{agent.name}</span>
                          <span className="font-mono text-xs text-muted-foreground">
                            {agent.version ? `${agent.id} · v${agent.version}` : agent.id}
                          </span>
                          {hasKey && (
                            <Badge variant="success" className="gap-1 px-1.5 py-0 text-[10px]">
                              <ShieldCheckIcon className="size-2.5" />
                              沙盒可用 · ••••{last4 ?? "****"}
                            </Badge>
                          )}
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center gap-3">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() =>
                          openApiKeyDialog({
                            id: agent.id,
                            name: agent.name,
                            hasStaticApiKey: hasKey,
                          })
                        }
                      >
                        <KeyIcon className="size-3.5" />
                        配置 API Key
                      </Button>
                      <Switch
                        checked={!agent.globallyDisabled}
                        onCheckedChange={(checked) =>
                          void handleToggleGlobalAgent(agent.id, checked)
                        }
                        aria-label={`全局启用 ${agent.id}`}
                      />
                    </div>
                  </div>
                );
              })}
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

      {/* API Key Dialog */}
      <Dialog
        open={configuringAgent !== null}
        onOpenChange={(open) => {
          if (!open) setConfiguringAgent(null);
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>配置 API Key — {configuringAgent?.name}</DialogTitle>
            <DialogDescription>
              密钥只写不回显。配置后允许该 Agent 在服务器沙盒中运行。
            </DialogDescription>
          </DialogHeader>
          <form
            onSubmit={apiKeyForm.handleSubmit(handleSaveApiKey)}
            className="space-y-4"
            noValidate
          >
            <div className="space-y-1.5">
              <Label htmlFor="api-key-provider">Provider</Label>
              <Select
                value={apiKeyForm.watch("providerPreset")}
                onValueChange={(val) =>
                  apiKeyForm.setValue(
                    "providerPreset",
                    val as "anthropic" | "openai" | "custom",
                    { shouldValidate: true },
                  )
                }
              >
                <SelectTrigger id="api-key-provider">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="anthropic">anthropic</SelectItem>
                  <SelectItem value="openai">openai</SelectItem>
                  <SelectItem value="custom">自定义</SelectItem>
                </SelectContent>
              </Select>
            </div>

            {apiKeyForm.watch("providerPreset") === "custom" && (
              <div className="space-y-1.5">
                <Label htmlFor="api-key-custom-provider">自定义 Provider</Label>
                <Input
                  id="api-key-custom-provider"
                  placeholder="例如 openrouter"
                  {...apiKeyForm.register("customProvider")}
                />
              </div>
            )}

            <div className="space-y-1.5">
              <Label htmlFor="api-key-secret">API Key（只写不回显）</Label>
              <Input
                id="api-key-secret"
                type="password"
                autoComplete="off"
                placeholder={
                  configuringAgent?.hasStaticApiKey
                    ? "留空保留当前密钥，输入新值将覆盖"
                    : "例如 sk-ant-..."
                }
                {...apiKeyForm.register("apiKey")}
              />
              {apiKeyForm.formState.errors.apiKey && (
                <p className="text-xs text-destructive">
                  {apiKeyForm.formState.errors.apiKey.message}
                </p>
              )}
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="api-key-baseurl">Base URL（可选）</Label>
              <Input
                id="api-key-baseurl"
                placeholder="https://api.anthropic.com"
                {...apiKeyForm.register("baseUrl")}
              />
              {apiKeyForm.formState.errors.baseUrl && (
                <p className="text-xs text-destructive">
                  {apiKeyForm.formState.errors.baseUrl.message}
                </p>
              )}
            </div>

            <DialogFooter className="flex-col gap-2 sm:flex-row sm:justify-between">
              {configuringAgent?.hasStaticApiKey ? (
                <Button
                  type="button"
                  variant="destructive"
                  size="sm"
                  onClick={() => void handleClearApiKey()}
                  disabled={patchSettingsMutation.isPending}
                >
                  <Trash2Icon className="size-3.5" />
                  清除密钥
                </Button>
              ) : (
                <div />
              )}
              <div className="flex gap-2">
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setConfiguringAgent(null)}
                >
                  取消
                </Button>
                <Button type="submit" disabled={patchSettingsMutation.isPending}>
                  {patchSettingsMutation.isPending && (
                    <Loader2Icon className="size-4 animate-spin" />
                  )}
                  保存配置
                </Button>
              </div>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
