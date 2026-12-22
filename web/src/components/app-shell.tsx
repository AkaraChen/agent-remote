import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Link, useLocation, useNavigate } from "@tanstack/react-router";
import {
  BotIcon,
  KeyRoundIcon,
  LogOutIcon,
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
  const avatarInitial = displayName.slice(0, 1).toUpperCase();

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
                    <span className="truncate font-semibold tracking-tight">
                      agent-remote
                    </span>
                  </div>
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

        <SidebarFooter>
          <div className="flex items-center justify-between gap-2 rounded-lg px-2 py-1.5">
            <div className="flex min-w-0 flex-1 items-center gap-2.5">
              <div className="flex size-7 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-medium text-foreground">
                {avatarInitial}
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <span className="truncate text-sm font-medium">{displayName}</span>
                  {isAdmin && (
                    <Badge variant="secondary" className="px-1.5 py-0 text-[10px]">
                      Admin
                    </Badge>
                  )}
                </div>
              </div>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-8 shrink-0 text-muted-foreground hover:text-foreground"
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
          <span className="text-sm font-medium text-foreground">{pageTitle}</span>
        </header>
        <main className="flex-1 overflow-auto px-4 py-6 md:px-8 md:py-8">
          <div className="mx-auto w-full max-w-4xl space-y-6">{children}</div>
        </main>
      </SidebarInset>
    </SidebarProvider>
  );
}
