import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  BotIcon,
  BoxIcon,
  LaptopIcon,
  Loader2Icon,
  ShieldCheckIcon,
  TerminalIcon,
} from "lucide-react";
import { extractErrorMessage, getApiClient, queryKeys } from "@/api";
import { CopyBlock } from "@/components/copy-block";
import { Badge } from "@/components/ui/badge";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useCurrentUser } from "@/hooks/use-current-user";

function detectDefaultOs(): "unix" | "windows" {
  if (typeof navigator === "undefined") return "unix";
  const ua = `${navigator.platform ?? ""} ${navigator.userAgent ?? ""}`.toLowerCase();
  return ua.includes("win") ? "windows" : "unix";
}

function shellQuoteIfNeeded(value: string): string {
  if (/^[a-zA-Z0-9._:/@-]+$/.test(value)) {
    return value;
  }
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

interface AgentCardProps {
  agent: {
    id: string;
    name: string;
    via: "executable" | "bundled" | null;
    version: string | null;
    agentPlacement: Array<"outside" | "inside">;
  };
  slug: string;
  publicSshHost: string;
  username: string;
}

function AgentConnectCard({ agent, slug, publicSshHost, username }: AgentCardProps) {
  const supportsInside = agent.agentPlacement.includes("inside");
  const [tools, setTools] = React.useState<"client" | "sandbox">("client");
  const [placement, setPlacement] = React.useState<"outside" | "inside">("outside");

  React.useEffect(() => {
    if (!supportsInside && placement === "inside") {
      setPlacement("outside");
    }
  }, [supportsInside, placement]);

  const hostArg = shellQuoteIfNeeded(publicSshHost);
  const userArg = shellQuoteIfNeeded(username);
  const displayName = `${agent.name} (Remote)`;
  const extraFlags: string[] = [];
  if (tools !== "client") {
    extraFlags.push(`--tools ${tools}`);
  }
  if (placement === "inside" && supportsInside) {
    extraFlags.push("--placement inside");
  }
  const flagSuffix = extraFlags.length > 0 ? ` ${extraFlags.join(" ")}` : "";

  const addCommand = `acpc add --slug ${slug} --name ${shellQuoteIfNeeded(displayName)} agent-remote --host ${hostArg} --user ${userArg} --agent ${shellQuoteIfNeeded(agent.id)}${flagSuffix}`;
  const runCommand = `acpc -a ${slug}`;
  const resumeCommand = `acpc resume -a ${slug}`;

  return (
    <Card data-testid={`agent-card-${agent.id}`}>
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="space-y-1">
            <CardTitle className="flex items-center gap-2 text-base">
              <BotIcon className="size-4 text-muted-foreground" />
              <span>{agent.name}</span>
            </CardTitle>
            <CardDescription className="flex flex-wrap items-center gap-2 font-mono text-xs">
              <span>{agent.id}</span>
              {agent.version && <span>v{agent.version}</span>}
              {agent.via && <span>via {agent.via}</span>}
            </CardDescription>
          </div>
          {supportsInside ? (
            <Badge variant="success">
              <ShieldCheckIcon className="size-3" />
              支持沙盒 (outside + inside)
            </Badge>
          ) : (
            <Badge variant="secondary">宿主机订阅 (outside)</Badge>
          )}
        </div>
      </CardHeader>

      <CardContent className="space-y-4">
        <div className="grid gap-3 rounded-lg border bg-muted/30 p-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label className="text-xs text-muted-foreground">工具执行位置 (--tools)</Label>
            <div className="flex gap-1.5">
              <button
                type="button"
                onClick={() => setTools("client")}
                className={`inline-flex flex-1 items-center justify-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs font-medium transition-colors ${
                  tools === "client"
                    ? "border-primary bg-primary text-primary-foreground"
                    : "border-border bg-background text-foreground hover:bg-accent"
                }`}
              >
                <LaptopIcon className="size-3.5" />
                本机工作区 (client)
              </button>
              <button
                type="button"
                onClick={() => setTools("sandbox")}
                className={`inline-flex flex-1 items-center justify-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs font-medium transition-colors ${
                  tools === "sandbox"
                    ? "border-primary bg-primary text-primary-foreground"
                    : "border-border bg-background text-foreground hover:bg-accent"
                }`}
              >
                <BoxIcon className="size-3.5" />
                服务端沙盒 (sandbox)
              </button>
            </div>
          </div>

          <div className="space-y-1.5">
            <Label className="text-xs text-muted-foreground">Agent 运行位置 (--placement)</Label>
            <div className="flex gap-1.5">
              <button
                type="button"
                onClick={() => setPlacement("outside")}
                className={`inline-flex flex-1 items-center justify-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs font-medium transition-colors ${
                  placement === "outside"
                    ? "border-primary bg-primary text-primary-foreground"
                    : "border-border bg-background text-foreground hover:bg-accent"
                }`}
              >
                宿主机 (outside)
              </button>
              <button
                type="button"
                disabled={!supportsInside}
                title={
                  supportsInside
                    ? "在服务端禁内网沙盒中运行 Agent"
                    : "管理员尚未为该 Agent 配置静态 API Key，仅允许 outside 模式"
                }
                onClick={() => setPlacement("inside")}
                className={`inline-flex flex-1 items-center justify-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
                  placement === "inside"
                    ? "border-primary bg-primary text-primary-foreground"
                    : "border-border bg-background text-foreground hover:bg-accent"
                }`}
              >
                沙盒隔离 (inside)
              </button>
            </div>
          </div>
        </div>

        <div className="space-y-2.5">
          <CopyBlock label="1. 注册到 acpc（一次性）" command={addCommand} />
          <div className="grid gap-2.5 sm:grid-cols-2">
            <CopyBlock label="2. 启动新会话" command={runCommand} />
            <CopyBlock label="3. 恢复上次会话" command={resumeCommand} />
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

export function ConnectPage() {
  const defaultOs = React.useMemo(() => detectDefaultOs(), []);
  const { data: meData } = useCurrentUser();

  const {
    data: snippetsData,
    isLoading,
    error,
  } = useQuery({
    queryKey: queryKeys.mySnippets,
    queryFn: async () => {
      const res = await getApiClient().api.me["acpc-snippets"].$get();
      if (!res.ok) {
        throw await extractErrorMessage(res);
      }
      return await res.json();
    },
  });

  if (isLoading) {
    return (
      <div className="flex items-center justify-center py-16 text-muted-foreground">
        <Loader2Icon className="mr-2 size-4 animate-spin" />
        正在加载接入指南…
      </div>
    );
  }

  if (error || !snippetsData) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>无法加载接入指南</CardTitle>
          <CardDescription>
            {error instanceof Error ? error.message : "请刷新页面后重试。"}
          </CardDescription>
        </CardHeader>
      </Card>
    );
  }

  const { snippets } = snippetsData;
  const effectiveAgents = meData?.effectiveAgents ?? [];
  const slugByAgentId = new Map(snippets.agents.map((a) => [a.agentId, a.slug]));
  const loginCommand = `agent-remote login --host ${shellQuoteIfNeeded(snippets.publicSshHost)} --user ${shellQuoteIfNeeded(snippets.username)}`;

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">接入指南与可用 Agent</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          两步完成本地 <code className="rounded bg-muted px-1 py-0.5 text-xs">acpc</code> 接入，随时随地安全使用远端 Coding Agent。
        </p>
      </div>

      <Card>
        <CardHeader>
          <div className="flex items-center gap-2">
            <Badge variant="outline" className="font-mono">
              STEP 1
            </Badge>
            <CardTitle>安装 acpc 并完成登录准备</CardTitle>
          </div>
          <CardDescription>
            根据你的本机操作系统安装{" "}
            <code className="rounded bg-muted px-1 py-0.5 text-xs">acpc</code>，然后执行一次{" "}
            <code className="rounded bg-muted px-1 py-0.5 text-xs">agent-remote login</code>{" "}
            保存凭据，或前往{" "}
            <Link to="/security" className="font-medium text-primary underline underline-offset-4">
              账号安全
            </Link>{" "}
            绑定 SSH 公钥免密连接。
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <Tabs defaultValue={defaultOs}>
            <TabsList>
              <TabsTrigger value="unix">macOS / Linux</TabsTrigger>
              <TabsTrigger value="windows">Windows PowerShell</TabsTrigger>
            </TabsList>
            <TabsContent value="unix" className="mt-3">
              <CopyBlock label="安装 acpc (macOS / Linux)" command={snippets.install.unix} />
            </TabsContent>
            <TabsContent value="windows" className="mt-3">
              <CopyBlock
                label="安装 acpc (Windows PowerShell)"
                command={snippets.install.windows}
              />
            </TabsContent>
          </Tabs>

          <CopyBlock
            label="登录远程网关（一次性保存主机指纹与凭据）"
            command={loginCommand}
          />
        </CardContent>
      </Card>

      <section className="space-y-3">
        <div className="flex items-center gap-2">
          <Badge variant="outline" className="font-mono">
            STEP 2
          </Badge>
          <h2 className="text-lg font-semibold tracking-tight">我的可用 Agent</h2>
          <Badge variant="secondary">{effectiveAgents.length}</Badge>
        </div>

        {effectiveAgents.length === 0 ? (
          <Card>
            <CardContent className="flex flex-col items-center justify-center py-12 text-center">
              <TerminalIcon className="mb-3 size-10 text-muted-foreground/60" />
              <p className="text-base font-medium">当前没有可用的 Agent</p>
              <p className="mt-1 max-w-md text-sm text-muted-foreground">
                服务端尚未安装任何受支持的 Agent Runtime，或者管理员已暂时禁用你的访问权限。请联系管理员在「Agent 与全局设置」或「用户管理」中启用。
              </p>
            </CardContent>
          </Card>
        ) : (
          <div className="grid gap-4 lg:grid-cols-2">
            {effectiveAgents.map((agent) => {
              const slug =
                slugByAgentId.get(agent.id) ??
                `remote-${agent.id.toLowerCase().replace(/[^a-z0-9-]+/g, "-")}`;
              return (
                <AgentConnectCard
                  key={agent.id}
                  agent={agent}
                  slug={slug}
                  publicSshHost={snippets.publicSshHost}
                  username={snippets.username}
                />
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
