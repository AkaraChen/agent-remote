import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Link, useLocation, useNavigate } from "@tanstack/react-router";
import {
  BotIcon,
  ChevronRightIcon,
  KeyRoundIcon,
  LogOutIcon,
  ShieldIcon,
  TerminalIcon,
  UsersIcon,
} from "lucide-react";
import { toast } from "sonner";
import { signOut } from "@/api";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarTrigger,
} from "@/components/ui/sidebar";

export interface ShellUser {
  id: string;
  username: string | null;
  displayUsername: string | null;
  name: string;
  role: string;
}

const ROUTE_BREADCRUMBS: Record<string, { group: string; title: string }> = {
  "/connect": { group: "工作台", title: "接入指南与可用 Agent" },
  "/security": { group: "工作台", title: "账号安全与 SSH 公钥" },
  "/admin/users": { group: "系统管理", title: "用户管理" },
  "/admin/agents": { group: "系统管理", title: "Agent 与全局设置" },
};

export function AppShell({
  currentUser,
  children,
}: {
  currentUser: ShellUser;
  children: React.ReactNode;
}) {
  const location = useLocation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [loggingOut, setLoggingOut] = React.useState(false);

  const isAdmin = currentUser.role === "admin";
  const pathname = location.pathname;
  const breadcrumb = ROUTE_BREADCRUMBS[pathname] ?? {
    group: "工作台",
    title: "接入指南与可用 Agent",
  };

  const handleSignOut = async () => {
    setLoggingOut(true);
    try {
      await signOut();
      queryClient.clear();
      toast.success("已退出登录");
      await navigate({ to: "/login", replace: true });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "退出登录失败");
    } finally {
      setLoggingOut(false);
    }
  };

  return (
    <SidebarProvider>
      <Sidebar variant="inset" collapsible="icon">
        <SidebarHeader>
          <SidebarMenu>
            <SidebarMenuItem>
              <SidebarMenuButton size="lg" asChild>
                <Link to="/connect">
                  <div className="flex aspect-square size-8 items-center justify-center rounded-lg bg-primary text-primary-foreground">
                    <TerminalIcon className="size-4" />
                  </div>
                  <div className="grid flex-1 text-left text-sm leading-tight">
                    <span className="truncate font-semibold">agent-remote</span>
                    <span className="truncate text-xs text-muted-foreground">
                      Remote ACP Gateway
                    </span>
                  </div>
                </Link>
              </SidebarMenuButton>
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarHeader>

        <SidebarContent>
          <SidebarGroup>
            <SidebarGroupLabel>工作台</SidebarGroupLabel>
            <SidebarGroupContent>
              <SidebarMenu>
                <SidebarMenuItem>
                  <SidebarMenuButton
                    asChild
                    isActive={pathname === "/connect" || pathname === "/"}
                    tooltip="接入指南与可用 Agent"
                  >
                    <Link to="/connect">
                      <TerminalIcon />
                      <span>接入指南与可用 Agent</span>
                    </Link>
                  </SidebarMenuButton>
                </SidebarMenuItem>
                <SidebarMenuItem>
                  <SidebarMenuButton
                    asChild
                    isActive={pathname === "/security"}
                    tooltip="账号安全与 SSH 公钥"
                  >
                    <Link to="/security">
                      <KeyRoundIcon />
                      <span>账号安全与 SSH 公钥</span>
                    </Link>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>

          {isAdmin && (
            <SidebarGroup data-testid="admin-sidebar-group">
              <SidebarGroupLabel>系统管理</SidebarGroupLabel>
              <SidebarGroupContent>
                <SidebarMenu>
                  <SidebarMenuItem>
                    <SidebarMenuButton
                      asChild
                      isActive={pathname === "/admin/users"}
                      tooltip="用户管理"
                    >
                      <Link to="/admin/users">
                        <UsersIcon />
                        <span>用户管理</span>
                      </Link>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                  <SidebarMenuItem>
                    <SidebarMenuButton
                      asChild
                      isActive={pathname === "/admin/agents"}
                      tooltip="Agent 与全局设置"
                    >
                      <Link to="/admin/agents">
                        <BotIcon />
                        <span>Agent 与全局设置</span>
                      </Link>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                </SidebarMenu>
              </SidebarGroupContent>
            </SidebarGroup>
          )}
        </SidebarContent>

        <SidebarFooter>
          <div className="flex items-center justify-between gap-2 rounded-lg border bg-background p-2">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <span className="truncate text-sm font-medium">
                  {currentUser.displayUsername ?? currentUser.username ?? currentUser.name}
                </span>
                {isAdmin && (
                  <Badge variant="secondary" className="px-1.5 py-0 text-[10px]">
                    <ShieldIcon className="size-2.5" />
                    Admin
                  </Badge>
                )}
              </div>
              <p className="truncate text-xs text-muted-foreground">{currentUser.name}</p>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-8 shrink-0"
              onClick={handleSignOut}
              disabled={loggingOut}
              aria-label="退出登录"
              title="退出登录"
            >
              <LogOutIcon className="size-4" />
            </Button>
          </div>
        </SidebarFooter>
      </Sidebar>

      <SidebarInset>
        <header className="flex h-14 shrink-0 items-center gap-2 border-b px-4">
          <SidebarTrigger className="-ml-1" />
          <Separator orientation="vertical" className="mr-2 h-4" />
          <nav aria-label="Breadcrumb" className="flex items-center gap-1.5 text-sm">
            <span className="text-muted-foreground">{breadcrumb.group}</span>
            <ChevronRightIcon className="size-3.5 text-muted-foreground" />
            <span className="font-medium text-foreground">{breadcrumb.title}</span>
          </nav>
        </header>
        <div className="flex-1 overflow-auto p-4 md:p-6">
          <div className="mx-auto w-full max-w-6xl space-y-6">{children}</div>
        </div>
      </SidebarInset>
    </SidebarProvider>
  );
}
