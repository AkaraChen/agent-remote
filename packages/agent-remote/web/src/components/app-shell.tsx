import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Link, useLocation, useNavigate } from "@tanstack/react-router";
import {
  KeyIcon as KeyRoundIcon,
  RobotIcon as BotIcon,
  SignOutIcon as LogOutIcon,
  TerminalWindowIcon as TerminalIcon,
  UsersIcon,
} from "@phosphor-icons/react";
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

const ROUTE_TITLES: Record<string, string> = {
  "/connect": "连接 Agent",
  "/security": "账号安全",
  "/admin/users": "用户管理",
  "/admin/agents": "Agent 设置",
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
  const pageTitle = ROUTE_TITLES[pathname] ?? "连接 Agent";
  const displayName =
    currentUser.displayUsername ?? currentUser.username ?? currentUser.name;

  const handleSignOut = async () => {
    setLoggingOut(true);
    try {
      await signOut();
      queryClient.clear();
      toast.success("已退出登录");
      await navigate({ to: "/login", replace: true });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "退出登录失败");
      setLoggingOut(false);
    }
  };

  return (
    <SidebarProvider>
      <Sidebar variant="sidebar" collapsible="icon">
        <SidebarHeader className="h-12 justify-center border-b border-sidebar-border px-2 py-0">
          <SidebarMenu>
            <SidebarMenuItem>
              <SidebarMenuButton
                asChild
                className="h-9 group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:p-0!"
              >
                <Link to="/connect">
                  <div className="flex size-6 shrink-0 items-center justify-center bg-foreground text-background">
                    <TerminalIcon weight="bold" className="size-3.5" />
                  </div>
                  <span className="truncate font-mono text-sm font-semibold tracking-tight group-data-[collapsible=icon]:hidden">
                    agent-remote
                  </span>
                </Link>
              </SidebarMenuButton>
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarHeader>

        <SidebarContent>
          <SidebarGroup>
            <SidebarGroupContent>
              <SidebarMenu>
                <SidebarMenuItem>
                  <SidebarMenuButton
                    asChild
                    isActive={pathname === "/connect" || pathname === "/"}
                    tooltip="连接 Agent"
                  >
                    <Link to="/connect">
                      <TerminalIcon />
                      <span>连接 Agent</span>
                    </Link>
                  </SidebarMenuButton>
                </SidebarMenuItem>
                <SidebarMenuItem>
                  <SidebarMenuButton
                    asChild
                    isActive={pathname === "/security"}
                    tooltip="账号安全"
                  >
                    <Link to="/security">
                      <KeyRoundIcon />
                      <span>账号安全</span>
                    </Link>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>

          {isAdmin && (
            <SidebarGroup data-testid="admin-sidebar-group">
              <SidebarGroupLabel>管理</SidebarGroupLabel>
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
                      tooltip="Agent 设置"
                    >
                      <Link to="/admin/agents">
                        <BotIcon />
                        <span>Agent 设置</span>
                      </Link>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                </SidebarMenu>
              </SidebarGroupContent>
            </SidebarGroup>
          )}
        </SidebarContent>

        <SidebarFooter className="border-t border-sidebar-border">
          <div className="flex items-center justify-between gap-2 px-2 py-1 group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:px-0">
            <div className="flex min-w-0 flex-1 items-center gap-1.5 group-data-[collapsible=icon]:hidden">
              <span className="truncate text-sm font-medium text-sidebar-foreground">
                {displayName}
              </span>
              {isAdmin && (
                <Badge
                  variant="default"
                  className="px-1.5 py-0 font-mono text-[10px] uppercase"
                >
                  Admin
                </Badge>
              )}
            </div>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-8 shrink-0 text-sidebar-foreground/60 hover:bg-sidebar-accent hover:text-sidebar-foreground"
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
        <header className="flex h-12 shrink-0 items-center gap-2 border-b px-4">
          <SidebarTrigger className="-ml-1" />
          <Separator orientation="vertical" className="mr-1 h-4" />
          <h1 className="text-sm font-semibold tracking-tight text-foreground">{pageTitle}</h1>
        </header>
        <main className="flex-1 overflow-auto px-4 py-6 md:px-8 md:py-8">
          <div className="mx-auto w-full max-w-4xl space-y-6">{children}</div>
        </main>
      </SidebarInset>
    </SidebarProvider>
  );
}
