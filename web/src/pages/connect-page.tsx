import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  CaretDownIcon as ChevronDownIcon,
  CaretRightIcon as ChevronRightIcon,
  CircleNotchIcon as Loader2Icon,
  CubeIcon as BoxIcon,
  LaptopIcon,
  ShieldCheckIcon,
  SlidersHorizontalIcon,
  TerminalWindowIcon as TerminalIcon,
} from "@phosphor-icons/react";
import { extractErrorMessage, getApiClient, queryKeys } from "@/api";
import { AgentIcon } from "@/components/agent-icon";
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
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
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

interface EffectiveAgent {
  id: string;
  name: string;
  via: "executable" | "bundled" | null;
  version: string | null;
  agentPlacement: Array<"outside" | "inside">;
}

function AgentConnectSheet({
  agent,
  slug,
  publicSshHost,
  username,
  onClose,
}: {
  agent: EffectiveAgent | null;
  slug: string;
  publicSshHost: string;
  username: string;
  onClose: () => void;
}) {
  const supportsInside = agent ? agent.agentPlacement.includes("inside") : false;
  const [tools, setTools] = React.useState<"client" | "sandbox">("client");
  const [placement, setPlacement] = React.useState<"outside" | "inside">("outside");
  const [advancedOpen, setAdvancedOpen] = React.useState(false);

  React.useEffect(() => {
    setTools("client");
    setPlacement("outside");
    setAdvancedOpen(false);
  }, [agent?.id]);

  React.useEffect(() => {
    if (!supportsInside && placement === "inside") {
      setPlacement("outside");
    }
  }, [supportsInside, placement]);

  if (!agent) {
    return null;
  }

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
    <Sheet
      open={agent !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <SheetContent
        className="sm:max-w-lg"
        data-testid={`agent-connect-sheet-${agent.id}`}
      >
        <SheetHeader>
          <SheetTitle className="flex items-center gap-2.5">
            <AgentIcon agentId={agent.id} name={agent.name} className="size-5" />
            <span>连接 {agent.name}</span>
          </SheetTitle>
          <SheetDescription>
            复制以下命令到本机终端即可开始使用。
          </SheetDescription>
        </SheetHeader>

        <div className="flex-1 space-y-5 overflow-y-auto px-4 pb-6">
          <div className="space-y-4">
            <CopyBlock
              label="1. 添加到 acpc"
              hint="仅首次需要"
              command={addCommand}
            />
            <CopyBlock label="2. 启动新会话" command={runCommand} />
            <CopyBlock label="继续上次会话" command={resumeCommand} />
          </div>

          <div className="space-y-3 pt-2">
            <button
              type="button"
              onClick={() => setAdvancedOpen((prev) => !prev)}
              className="flex w-full items-center justify-between rounded-md py-1 text-left text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
            >
              <span className="inline-flex items-center gap-1.5">
                <SlidersHorizontalIcon className="size-3.5" />
                高级选项
                {(tools !== "client" || placement !== "outside") && (
                  <Badge variant="secondary" className="ml-1 px-1.5 py-0 text-[10px]">
                    已自定义
                  </Badge>
                )}
              </span>
              <ChevronDownIcon
                className={`size-4 transition-transform ${advancedOpen ? "rotate-180" : ""}`}
              />
            </button>

            {advancedOpen && (
              <div className="space-y-4 rounded-lg border bg-muted/25 p-3.5">
                <div className="space-y-2">
                  <Label className="text-xs font-medium">文件与命令执行位置</Label>
                  <div className="grid grid-cols-2 gap-1.5">
                    <button
                      type="button"
                      onClick={() => setTools("client")}
                      className={`inline-flex items-center justify-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs font-medium transition-colors ${
                        tools === "client"
                          ? "border-primary bg-primary text-primary-foreground"
                          : "border-border bg-background text-foreground hover:bg-accent"
                      }`}
                    >
                      <LaptopIcon className="size-3.5" />
                      本机目录
                    </button>
                    <button
                      type="button"
                      onClick={() => setTools("sandbox")}
                      className={`inline-flex items-center justify-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs font-medium transition-colors ${
                        tools === "sandbox"
                          ? "border-primary bg-primary text-primary-foreground"
                          : "border-border bg-background text-foreground hover:bg-accent"
                      }`}
                    >
                      <BoxIcon className="size-3.5" />
                      远端沙盒
                    </button>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {tools === "client"
                      ? "Agent 直接读写你电脑当前目录下的项目文件。"
                      : "在服务器隔离工作区中执行，不访问你的本机文件。"}
                  </p>
                </div>

                {supportsInside && (
                  <div className="space-y-2">
                    <Label className="text-xs font-medium">Agent 运行环境</Label>
                    <div className="grid grid-cols-2 gap-1.5">
                      <button
                        type="button"
                        onClick={() => setPlacement("outside")}
                        className={`inline-flex items-center justify-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs font-medium transition-colors ${
                          placement === "outside"
                            ? "border-primary bg-primary text-primary-foreground"
                            : "border-border bg-background text-foreground hover:bg-accent"
                        }`}
                      >
                        默认模式
                      </button>
                      <button
                        type="button"
                        onClick={() => setPlacement("inside")}
                        className={`inline-flex items-center justify-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs font-medium transition-colors ${
                          placement === "inside"
                            ? "border-primary bg-primary text-primary-foreground"
                            : "border-border bg-background text-foreground hover:bg-accent"
                        }`}
                      >
                        沙盒隔离
                      </button>
                    </div>
                    <p className="text-xs text-muted-foreground">
                      {placement === "inside"
                        ? "Agent 进程运行在服务器独立沙盒中。"
                        : "Agent 进程直接运行在服务端宿主机环境中。"}
                    </p>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </SheetContent>
    </Sheet>
  );
}

export function ConnectPage() {
  const defaultOs = React.useMemo(() => detectDefaultOs(), []);
  const [selectedOs, setSelectedOs] = React.useState<"unix" | "windows">(defaultOs);
  const [setupOpen, setSetupOpen] = React.useState(false);
  const [activeAgent, setActiveAgent] = React.useState<EffectiveAgent | null>(null);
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
      <div className="flex items-center justify-center py-16 text-sm text-muted-foreground">
        <Loader2Icon className="mr-2 size-4 animate-spin" />
        正在加载…
      </div>
    );
  }

  if (error || !snippetsData) {
    return (
      <Card>
        <CardHeader>
          <CardTitle className="text-base">无法加载连接信息</CardTitle>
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

  const activeSlug = activeAgent
    ? (slugByAgentId.get(activeAgent.id) ??
      `remote-${activeAgent.id.toLowerCase().replace(/[^a-z0-9-]+/g, "-")}`)
    : "";

  return (
    <div className="space-y-6">
      {/* Progressive Disclosure: First-time setup bar */}
      <div className="rounded-xl border bg-card">
        <button
          type="button"
          onClick={() => setSetupOpen((prev) => !prev)}
          className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-muted/40"
        >
          <div className="flex items-center gap-2.5 text-sm">
            <TerminalIcon className="size-4 shrink-0 text-muted-foreground" />
            <span className="font-medium">首次使用？先在本机安装 acpc 并登录</span>
          </div>
          <span className="inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
            {setupOpen ? "收起" : "查看步骤"}
            <ChevronDownIcon
              className={`size-4 transition-transform ${setupOpen ? "rotate-180" : ""}`}
            />
          </span>
        </button>

        {setupOpen && (
          <div className="space-y-4 px-4 pb-4 pt-1">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs text-muted-foreground">
                安装完成后只需执行一次登录；也可在{" "}
                <Link
                  to="/security"
                  className="font-medium text-foreground underline underline-offset-4"
                >
                  账号安全
                </Link>{" "}
                绑定 SSH 公钥免密连接。
              </span>
              <div className="inline-flex shrink-0 rounded-md border bg-muted/50 p-0.5 text-xs">
                <button
                  type="button"
                  onClick={() => setSelectedOs("unix")}
                  className={`rounded-sm px-2 py-1 font-medium transition-colors ${
                    selectedOs === "unix"
                      ? "bg-background text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  macOS / Linux
                </button>
                <button
                  type="button"
                  onClick={() => setSelectedOs("windows")}
                  className={`rounded-sm px-2 py-1 font-medium transition-colors ${
                    selectedOs === "windows"
                      ? "bg-background text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  Windows
                </button>
              </div>
            </div>

            <CopyBlock
              label="1. 安装 acpc"
              command={
                selectedOs === "windows" ? snippets.install.windows : snippets.install.unix
              }
            />
            <CopyBlock label="2. 登录远程网关" command={loginCommand} />
          </div>
        )}
      </div>

      {/* Primary Focus: Clean selectable Agent list */}
      {effectiveAgents.length === 0 ? (
        <Card>
          <CardContent className="flex flex-col items-center justify-center py-14 text-center">
            <TerminalIcon className="mb-3 size-9 text-muted-foreground/50" />
            <p className="text-sm font-medium">暂无可用的 Agent</p>
            <p className="mt-1 max-w-sm text-xs text-muted-foreground">
              服务端尚未安装可用的 Agent，或管理员已暂停你的访问权限。
            </p>
          </CardContent>
        </Card>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2">
          {effectiveAgents.map((agent) => {
            const supportsInside = agent.agentPlacement.includes("inside");
            return (
              <button
                key={agent.id}
                type="button"
                data-testid={`agent-card-${agent.id}`}
                onClick={() => setActiveAgent(agent)}
                className="group flex cursor-pointer items-center justify-between gap-3 border bg-card p-4 text-left transition-colors duration-150 hover:border-sidebar-primary hover:bg-sidebar-primary hover:text-sidebar-primary-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <div className="flex min-w-0 items-center gap-3">
                  <div className="flex size-10 shrink-0 items-center justify-center border bg-muted/40 transition-colors duration-150 group-hover:border-white/25 group-hover:bg-white">
                    <AgentIcon agentId={agent.id} name={agent.name} className="size-5" />
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="truncate font-medium text-foreground transition-colors duration-150 group-hover:text-sidebar-primary-foreground">
                        {agent.name}
                      </span>
                      {supportsInside && (
                        <Badge
                          variant="secondary"
                          className="px-1.5 py-0 text-[10px] transition-colors duration-150 group-hover:bg-white/20 group-hover:text-white"
                        >
                          <ShieldCheckIcon className="size-2.5" />
                          支持沙盒
                        </Badge>
                      )}
                    </div>
                    <p className="truncate font-mono text-xs text-muted-foreground transition-colors duration-150 group-hover:text-sidebar-primary-foreground/80">
                      {agent.version ? `${agent.id} · v${agent.version}` : agent.id}
                    </p>
                  </div>
                </div>
                <span className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-muted-foreground transition-colors duration-150 group-hover:text-sidebar-primary-foreground">
                  连接
                  <ChevronRightIcon className="size-4 transition-transform duration-150 group-hover:translate-x-0.5" />
                </span>
              </button>
            );
          })}
        </div>
      )}

      <AgentConnectSheet
        agent={activeAgent}
        slug={activeSlug}
        publicSshHost={snippets.publicSshHost}
        username={snippets.username}
        onClose={() => setActiveAgent(null)}
      />
    </div>
  );
}
