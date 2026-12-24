import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  ArrowSquareOutIcon,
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
import { Button } from "@/components/ui/button";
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

type ClientTab = "acpc" | "dsh" | "lody";

const DSH_INSTALL_WEB =
  "dsh plugin --profile web add @zaimokuza/dsh-acp-adapter dsh-plugin-agent-remote";
const DSH_INSTALL_DESKTOP =
  "dsh plugin --profile desktop add @zaimokuza/dsh-acp-adapter dsh-plugin-agent-remote";

const LODY_INSTALL_UNIX =
  "curl -fsSL 'https://api.lody.ai/install.sh' | sh -s -- --channel 'stable'";
const LODY_INSTALL_WINDOWS =
  "& ([scriptblock]::Create((irm 'https://api.lody.ai/install.ps1'))) -Channel 'stable'";
const LODY_CUSTOM_ACP_URL = "lody://settings/agents?create=custom";

const CLIENT_TABS: ReadonlyArray<{ id: ClientTab; label: string; hint: string }> = [
  { id: "acpc", label: "acpc", hint: "终端 CLI" },
  { id: "dsh", label: "dsh", hint: "DeepSeek Harness" },
  { id: "lody", label: "lody", hint: "LodyAI" },
];

function detectDefaultOs(): "unix" | "windows" {
  if (typeof navigator === "undefined") return "unix";
  const ua = `${navigator.platform ?? ""} ${navigator.userAgent ?? ""}`.toLowerCase();
  return ua.includes("win") ? "windows" : "unix";
}

function formatPublicSshHost(raw: string): string {
  const trimmed = raw.trim();
  if (/^wss?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  return trimmed;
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
  clientTab,
  agent,
  slug,
  publicSshHost,
  username,
  onClose,
}: {
  clientTab: ClientTab;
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
  }, [agent?.id, clientTab]);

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
  const agentArg = shellQuoteIfNeeded(agent.id);
  const displayName = `${agent.name} (Remote)`;
  const extraFlags: string[] = [];
  if (tools !== "client") {
    extraFlags.push(`--tools ${tools}`);
  }
  if (placement === "inside" && supportsInside) {
    extraFlags.push("--placement inside");
  }
  const flagSuffix = extraFlags.length > 0 ? ` ${extraFlags.join(" ")}` : "";

  const addCommand = `acpc add --slug ${slug} --name ${shellQuoteIfNeeded(displayName)} agent-remote --host ${hostArg} --user ${userArg} --agent ${agentArg}${flagSuffix}`;
  const runCommand = `acpc -a ${slug}`;
  const resumeCommand = `acpc resume -a ${slug}`;
  const dshStdioCommand = `agent-remote connect --host ${hostArg} --user ${userArg} --agent ${agentArg}${flagSuffix}`;
  const lodyCustomCommand = `agent-remote --host ${hostArg} --user ${userArg} --agent ${agentArg}${flagSuffix}`;

  const sheetDescription =
    clientTab === "acpc"
      ? "复制以下命令到本机终端即可开始使用。"
      : clientTab === "dsh"
        ? "在 DeepSeek Harness 插件或任意 ACP 适配器中接入此 Agent。"
        : "在 Lody Custom ACP 设置中填入以下名称与启动命令。";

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
          <SheetDescription>{sheetDescription}</SheetDescription>
        </SheetHeader>

        <div className="flex-1 space-y-5 overflow-y-auto px-4 pb-6">
          {clientTab === "acpc" && (
            <div className="space-y-4">
              <CopyBlock
                label="1. 添加到 acpc"
                hint="仅首次需要"
                command={addCommand}
              />
              <CopyBlock label="2. 启动新会话" command={runCommand} />
              <CopyBlock label="继续上次会话" command={resumeCommand} />
            </div>
          )}

          {clientTab === "dsh" && (
            <div className="space-y-4">
              <div className="space-y-2 rounded-lg border bg-muted/25 p-3.5 text-xs">
                <p className="font-medium text-foreground">DSH 插件连接参数</p>
                <div className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5 font-mono">
                  <span className="text-muted-foreground">服务器地址</span>
                  <span className="truncate text-foreground">{publicSshHost}</span>
                  <span className="text-muted-foreground">用户名</span>
                  <span className="truncate text-foreground">{username}</span>
                  <span className="text-muted-foreground">Agent ID</span>
                  <span className="truncate text-foreground">{agent.id}</span>
                </div>
              </div>
              <CopyBlock
                label="通用 DSH ACP 适配器 stdio 命令"
                hint="随高级选项联动"
                command={dshStdioCommand}
              />
            </div>
          )}

          {clientTab === "lody" && (
            <div className="space-y-4">
              <Button asChild className="w-full" variant="default">
                <a href={LODY_CUSTOM_ACP_URL}>
                  <ArrowSquareOutIcon className="size-4" />
                  在 Lody 中打开 Custom ACP 配置
                </a>
              </Button>
              <CopyBlock label="1. 名称" command={displayName} />
              <CopyBlock
                label="2. Custom ACP 启动命令"
                hint="随高级选项联动"
                command={lodyCustomCommand}
              />
            </div>
          )}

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
  const [clientTab, setClientTab] = React.useState<ClientTab>("acpc");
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
  const formattedPublicSshHost = formatPublicSshHost(snippets.publicSshHost);
  const effectiveAgents = meData?.effectiveAgents ?? [];
  const slugByAgentId = new Map(snippets.agents.map((a) => [a.agentId, a.slug]));
  const loginCommand = `agent-remote login --host ${shellQuoteIfNeeded(formattedPublicSshHost)} --user ${shellQuoteIfNeeded(snippets.username)}`;

  const activeSlug = activeAgent
    ? (slugByAgentId.get(activeAgent.id) ??
      `remote-${activeAgent.id.toLowerCase().replace(/[^a-z0-9-]+/g, "-")}`)
    : "";

  const setupBarTitle =
    clientTab === "acpc"
      ? "首次使用？先在本机安装 acpc 并登录"
      : clientTab === "dsh"
        ? "首次使用？在 DeepSeek Harness 中安装插件并连接服务器"
        : "首次使用？先安装 Lody 并登录远程网关";

  return (
    <div className="space-y-6">
      {/* Client Switcher Tabs: acpc / dsh / lody */}
      <div
        role="tablist"
        aria-label="选择客户端接入方式"
        className="inline-flex border bg-muted/40 p-0.5"
      >
        {CLIENT_TABS.map((tab) => {
          const active = clientTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={active}
              data-testid={`client-tab-${tab.id}`}
              onClick={() => setClientTab(tab.id)}
              className={`inline-flex cursor-pointer items-center gap-1.5 px-3 py-1.5 text-xs font-medium transition-colors ${
                active
                  ? "bg-background text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              <span className="font-mono">{tab.label}</span>
              <span className="hidden text-[11px] opacity-70 sm:inline">{tab.hint}</span>
            </button>
          );
        })}
      </div>

      {/* Progressive Disclosure: First-time setup bar */}
      <div className="rounded-xl border bg-card" data-testid={`setup-bar-${clientTab}`}>
        <button
          type="button"
          onClick={() => setSetupOpen((prev) => !prev)}
          className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-muted/40"
        >
          <div className="flex items-center gap-2.5 text-sm">
            <TerminalIcon className="size-4 shrink-0 text-muted-foreground" />
            <span className="font-medium">{setupBarTitle}</span>
          </div>
          <span className="inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
            {setupOpen ? "收起" : "查看步骤"}
            <ChevronDownIcon
              className={`size-4 transition-transform ${setupOpen ? "rotate-180" : ""}`}
            />
          </span>
        </button>

        {setupOpen && clientTab === "acpc" && (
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

        {setupOpen && clientTab === "dsh" && (
          <div className="space-y-4 px-4 pb-4 pt-1">
            <p className="text-xs text-muted-foreground">
              安装插件后，在 DSH 打开{" "}
              <span className="font-medium text-foreground">
                插件 → Agent Remote → 连接服务器
              </span>
              ，填入以下连接信息即可同步可用 Agent。
            </p>
            <CopyBlock label="1. 安装插件（Web）" command={DSH_INSTALL_WEB} />
            <CopyBlock label="或安装插件（Desktop）" command={DSH_INSTALL_DESKTOP} />
            <div className="grid gap-3 sm:grid-cols-2">
              <CopyBlock label="服务器地址" command={formattedPublicSshHost} />
              <CopyBlock label="用户名" command={snippets.username} />
            </div>
          </div>
        )}

        {setupOpen && clientTab === "lody" && (
          <div className="space-y-4 px-4 pb-4 pt-1">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs text-muted-foreground">
                安装 Lody 后执行一次登录，再点击下方 Agent 卡片添加 Custom ACP；也可在{" "}
                <Link
                  to="/security"
                  className="font-medium text-foreground underline underline-offset-4"
                >
                  账号安全
                </Link>{" "}
                绑定 SSH 公钥。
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
              label="1. 安装 Lody"
              command={
                selectedOs === "windows" ? LODY_INSTALL_WINDOWS : LODY_INSTALL_UNIX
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
        clientTab={clientTab}
        agent={activeAgent}
        slug={activeSlug}
        publicSshHost={formattedPublicSshHost}
        username={snippets.username}
        onClose={() => setActiveAgent(null)}
      />
    </div>
  );
}
