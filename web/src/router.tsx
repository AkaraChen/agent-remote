import * as React from "react";
import {
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  useNavigate,
  type RouterHistory,
} from "@tanstack/react-router";
import { CircleNotchIcon as Loader2Icon } from "@phosphor-icons/react";
import { AppShell } from "@/components/app-shell";
import { Toaster } from "@/components/ui/sonner";
import { useCurrentUser } from "@/hooks/use-current-user";
import { AdminAgentsPage } from "@/pages/admin-agents-page";
import { AdminUsersPage } from "@/pages/admin-users-page";
import { ConnectPage } from "@/pages/connect-page";
import { LoginPage } from "@/pages/login-page";
import { SecurityPage } from "@/pages/security-page";

function ProtectedLayout({ requireAdmin = false, children }: { requireAdmin?: boolean; children: React.ReactNode }) {
  const navigate = useNavigate();
  const { data: meData, isLoading } = useCurrentUser();

  React.useEffect(() => {
    if (isLoading) return;
    if (!meData) {
      void navigate({ to: "/login", replace: true });
      return;
    }
    if (requireAdmin && meData.user.role !== "admin") {
      void navigate({ to: "/connect", replace: true });
    }
  }, [isLoading, meData, navigate, requireAdmin]);

  if (isLoading) {
    return (
      <div className="flex min-h-svh items-center justify-center text-sm text-muted-foreground">
        <Loader2Icon className="mr-2 size-4 animate-spin" />
        正在加载…
      </div>
    );
  }

  if (!meData) {
    return null;
  }

  if (requireAdmin && meData.user.role !== "admin") {
    return null;
  }

  return <AppShell currentUser={meData.user}>{children}</AppShell>;
}

function IndexRedirect() {
  const navigate = useNavigate();
  const { data: meData, isLoading } = useCurrentUser();

  React.useEffect(() => {
    if (isLoading) return;
    if (meData) {
      void navigate({ to: "/connect", replace: true });
    } else {
      void navigate({ to: "/login", replace: true });
    }
  }, [isLoading, meData, navigate]);

  return (
    <div className="flex min-h-svh items-center justify-center text-sm text-muted-foreground">
      <Loader2Icon className="mr-2 size-4 animate-spin" />
      正在加载…
    </div>
  );
}

const rootRoute = createRootRoute({
  component: () => (
    <>
      <Outlet />
      <Toaster />
    </>
  ),
});

const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  component: IndexRedirect,
});

const loginRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/login",
  component: LoginPage,
});

const connectRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/connect",
  component: () => (
    <ProtectedLayout>
      <ConnectPage />
    </ProtectedLayout>
  ),
});

const securityRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/security",
  component: () => (
    <ProtectedLayout>
      <SecurityPage />
    </ProtectedLayout>
  ),
});

const adminUsersRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/admin/users",
  component: () => (
    <ProtectedLayout requireAdmin>
      <AdminUsersPage />
    </ProtectedLayout>
  ),
});

const adminAgentsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/admin/agents",
  component: () => (
    <ProtectedLayout requireAdmin>
      <AdminAgentsPage />
    </ProtectedLayout>
  ),
});

const routeTree = rootRoute.addChildren([
  indexRoute,
  loginRoute,
  connectRoute,
  securityRoute,
  adminUsersRoute,
  adminAgentsRoute,
]);

export function createAppRouter(history?: RouterHistory) {
  return createRouter({
    routeTree,
    history,
    defaultNotFoundComponent: IndexRedirect,
  });
}

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof createAppRouter>;
  }
}
