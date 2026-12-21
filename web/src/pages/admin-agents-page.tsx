import * as React from "react";
import { zodResolver } from "@hookform/resolvers/zod";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  BotIcon,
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
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";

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
    toast.success(enabled ? `已全局启用 ${agentId}` : `已全局禁用 ${agentId}`);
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
    toast.success(`已更新 ${configuringAgent.name} 的静态 API Key 配置`);
    setConfiguringAgent(null);
  };

  const handleClearApiKey = async () => {
    if (!configuringAgent) return;
    await patchSettingsMutation.mutateAsync({
      agentApiConfigs: {
        [configuringAgent.id]: { apiKey: null },
      },
    });
    toast.success(`已清除 ${configuringAgent.name} 的静态 API Key（已回退订阅态）`);
    setConfiguringAgent(null);
  };

  const agents = agentsData?.agents ?? [];
  const apiConfigs = settingsData?.settings.agentApiConfigs ?? {};

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Agent 与全局设置</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          配置对外 SSH 入口地址、控制本机 Agent 全局启停，以及配置沙盒模式所需的静态 API Key。
        </p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <GlobeIcon className="size-4 text-muted-foreground" />
            <span>对外 SSH 地址</span>
          </CardTitle>
          <CardDescription>
            用于生成所有用户的{" "}
            <code className="rounded bg-muted px-1 py-0.5 text-xs">acpc</code>{" "}
            连接命令与登录命令，支持公网 <code className="rounded bg-muted px-1 py-0.5 text-xs">host:port</code>、Tailscale 域名或 Cloudflare Tunnel 地址。
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form
            onSubmit={hostForm.handleSubmit(handleSaveHost)}
            className="flex max-w-lg flex-col gap-3 sm:flex-row sm:items-start"
            noValidate
          >
            <div className="flex-1 space-y-1.5">
              <Label htmlFor="public-ssh-host" className="sr-only">
                对外 SSH 地址
              </Label>
              <Input
                id="public-ssh-host"
                placeholder="例如 ssh.example.com:2222 或 100.64.0.1:2222"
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

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <BotIcon className="size-4 text-muted-foreground" />
            <span>本机 Agent 矩阵与静态 API Key</span>
          </CardTitle>
          <CardDescription>
            安全不变量：仅配置了静态 API Key 的 Agent 允许在禁内网沙盒（<code className="rounded bg-muted px-1 py-0.5 text-xs">inside</code>）中运行；未配置时仅允许宿主机订阅态（<code className="rounded bg-muted px-1 py-0.5 text-xs">outside</code>）。
          </CardDescription>
        </CardHeader>
        <CardContent>
          {agentsLoading ? (
            <div className="flex items-center py-8 text-sm text-muted-foreground">
              <Loader2Icon className="mr-2 size-4 animate-spin" />
              正在探测本机 Agent Runtime…
            </div>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Agent</TableHead>
                  <TableHead>安装状态</TableHead>
                  <TableHead>全局启用</TableHead>
                  <TableHead>放置模式</TableHead>
                  <TableHead>静态 API Key</TableHead>
                  <TableHead className="text-right">操作</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {agents.map((agent) => {
                  const cfg = apiConfigs[agent.id];
                  const hasKey = agent.hasStaticApiKey || Boolean(cfg?.hasApiKey);
                  const last4 = cfg?.apiKeyLast4;
                  return (
                    <TableRow key={agent.id} data-testid={`admin-agent-row-${agent.id}`}>
                      <TableCell>
                        <div className="font-medium">{agent.name}</div>
                        <div className="font-mono text-xs text-muted-foreground">{agent.id}</div>
                      </TableCell>
                      <TableCell>
                        {agent.installed ? (
                          <div className="space-y-0.5">
                            <Badge variant="success">已安装</Badge>
                            <div className="font-mono text-[11px] text-muted-foreground">
                              {[agent.version ? `v${agent.version}` : null, agent.via ? `via ${agent.via}` : null]
                                .filter(Boolean)
                                .join(" · ") || "available"}
                            </div>
                          </div>
                        ) : agent.installationKind === "unsupported" ? (
                          <Badge variant="warning" title={agent.reason ?? undefined}>
                            不支持
                          </Badge>
                        ) : (
                          <Badge variant="outline">未安装</Badge>
                        )}
                      </TableCell>
                      <TableCell>
                        <Switch
                          checked={!agent.globallyDisabled}
                          onCheckedChange={(checked) =>
                            void handleToggleGlobalAgent(agent.id, checked)
                          }
                          aria-label={`全局启用 ${agent.id}`}
                        />
                      </TableCell>
                      <TableCell>
                        {agent.agentPlacement.includes("inside") ? (
                          <Badge variant="success">
                            <ShieldCheckIcon className="size-3" />
                            宿主机 + 沙盒 inside
                          </Badge>
                        ) : (
                          <Badge variant="secondary">仅宿主机 outside</Badge>
                        )}
                      </TableCell>
                      <TableCell>
                        {hasKey ? (
                          <div className="space-y-0.5">
                            <Badge variant="outline" className="font-mono">
                              已配置 ••••{last4 ?? "****"}
                            </Badge>
                            {cfg?.provider && (
                              <div className="text-[11px] text-muted-foreground">
                                {cfg.provider}
                                {cfg.baseUrl ? ` · ${cfg.baseUrl}` : ""}
                              </div>
                            )}
                          </div>
                        ) : (
                          <span className="text-xs text-muted-foreground">未配置（订阅态）</span>
                        )}
                      </TableCell>
                      <TableCell className="text-right">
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
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      <Dialog
        open={configuringAgent !== null}
        onOpenChange={(open) => {
          if (!open) setConfiguringAgent(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>配置静态 API Key — {configuringAgent?.name}</DialogTitle>
            <DialogDescription>
              密钥只写不回显。配置后允许该 Agent 在服务端禁内网沙盒（inside）模式下经本地反代调用模型 API。
            </DialogDescription>
          </DialogHeader>
          <form
            onSubmit={apiKeyForm.handleSubmit(handleSaveApiKey)}
            className="space-y-4"
            noValidate
          >
            <div className="space-y-2">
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
              <div className="space-y-2">
                <Label htmlFor="api-key-custom-provider">自定义 Provider 名称</Label>
                <Input
                  id="api-key-custom-provider"
                  placeholder="例如 openrouter"
                  {...apiKeyForm.register("customProvider")}
                />
              </div>
            )}

            <div className="space-y-2">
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

            <div className="space-y-2">
              <Label htmlFor="api-key-secret">API Key（只写不回显）</Label>
              <Input
                id="api-key-secret"
                type="password"
                autoComplete="off"
                placeholder={
                  configuringAgent?.hasStaticApiKey
                    ? "留空保留当前已配置的密钥，输入新值将覆盖"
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
                  清除静态 API Key（回退订阅态）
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
