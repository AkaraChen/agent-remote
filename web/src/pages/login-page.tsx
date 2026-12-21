import * as React from "react";
import { zodResolver } from "@hookform/resolvers/zod";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { AlertCircleIcon, Loader2Icon, LockIcon, TerminalIcon } from "lucide-react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";
import { ApiError, getApiClient, queryKeys, signInWithUsername } from "@/api";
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
import { useCurrentUser } from "@/hooks/use-current-user";

const loginSchema = z.object({
  username: z.string().trim().min(1, "请输入用户名"),
  password: z.string().min(1, "请输入密码"),
});

type LoginFormValues = z.infer<typeof loginSchema>;

export function LoginPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { data: meData, isLoading: meLoading } = useCurrentUser();
  const [submitError, setSubmitError] = React.useState<{
    message: string;
    retryAfterSeconds?: number;
    status?: number;
  } | null>(null);

  const form = useForm<LoginFormValues>({
    resolver: zodResolver(loginSchema),
    defaultValues: {
      username: "",
      password: "",
    },
  });

  React.useEffect(() => {
    if (!meLoading && meData) {
      void navigate({ to: "/connect", replace: true });
    }
  }, [meData, meLoading, navigate]);

  const onSubmit = async (values: LoginFormValues) => {
    setSubmitError(null);
    try {
      await signInWithUsername({
        username: values.username,
        password: values.password,
      });
      await queryClient.invalidateQueries({ queryKey: queryKeys.me });
      const refreshed = await queryClient.fetchQuery({
        queryKey: queryKeys.me,
        queryFn: async () => {
          const res = await getApiClient().api.me.$get();
          if (!res.ok) return null;
          return await res.json();
        },
      });
      if (refreshed) {
        toast.success(`欢迎回来，${refreshed.user.displayUsername ?? refreshed.user.name}`);
        await navigate({ to: "/connect", replace: true });
      }
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.status === 429) {
          const seconds = err.retryAfterSeconds;
          setSubmitError({
            status: 429,
            retryAfterSeconds: seconds,
            message: seconds
              ? `登录尝试过于频繁，请在 ${seconds} 秒后重试。`
              : "登录尝试过于频繁，请稍后重试。",
          });
        } else if (err.status === 401 || err.status === 403) {
          setSubmitError({
            status: err.status,
            message:
              err.message && err.message !== "Request failed (401)"
                ? `用户名或密码错误（${err.message}）`
                : "用户名或密码错误，请检查后重试。",
          });
        } else {
          setSubmitError({
            status: err.status,
            message: err.message,
          });
        }
      } else {
        setSubmitError({
          message: err instanceof Error ? err.message : "登录失败，请稍后重试。",
        });
      }
    }
  };

  return (
    <div className="flex min-h-svh items-center justify-center bg-muted/30 p-4">
      <div className="w-full max-w-sm">
        <div className="mb-6 flex flex-col items-center gap-2 text-center">
          <div className="flex size-11 items-center justify-center rounded-xl bg-primary text-primary-foreground shadow-sm">
            <TerminalIcon className="size-5" />
          </div>
          <h1 className="text-xl font-semibold tracking-tight">agent-remote</h1>
          <p className="text-sm text-muted-foreground">
            远程 Coding Agent 控制面板与接入中心
          </p>
        </div>

        <Card>
          <CardHeader>
            <CardTitle>登录账号</CardTitle>
            <CardDescription>使用管理员分配的用户名和密码登录</CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4" noValidate>
              {submitError && (
                <div
                  role="alert"
                  className="flex items-start gap-2.5 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2.5 text-sm text-destructive"
                >
                  <AlertCircleIcon className="mt-0.5 size-4 shrink-0" />
                  <div className="space-y-0.5">
                    <p className="font-medium">
                      {submitError.status === 429 ? "请求已限流 (429)" : "登录失败"}
                    </p>
                    <p className="text-xs opacity-90">{submitError.message}</p>
                    {submitError.retryAfterSeconds !== undefined && (
                      <p className="text-xs font-mono opacity-80">
                        Retry-After: {submitError.retryAfterSeconds}s
                      </p>
                    )}
                  </div>
                </div>
              )}

              <div className="space-y-2">
                <Label htmlFor="login-username">用户名</Label>
                <Input
                  id="login-username"
                  type="text"
                  autoComplete="username"
                  placeholder="例如 admin"
                  disabled={form.formState.isSubmitting}
                  {...form.register("username")}
                />
                {form.formState.errors.username && (
                  <p className="text-xs text-destructive">
                    {form.formState.errors.username.message}
                  </p>
                )}
              </div>

              <div className="space-y-2">
                <Label htmlFor="login-password">密码</Label>
                <Input
                  id="login-password"
                  type="password"
                  autoComplete="current-password"
                  placeholder="请输入密码"
                  disabled={form.formState.isSubmitting}
                  {...form.register("password")}
                />
                {form.formState.errors.password && (
                  <p className="text-xs text-destructive">
                    {form.formState.errors.password.message}
                  </p>
                )}
              </div>

              <Button
                type="submit"
                className="w-full"
                disabled={form.formState.isSubmitting}
              >
                {form.formState.isSubmitting ? (
                  <>
                    <Loader2Icon className="size-4 animate-spin" />
                    正在登录…
                  </>
                ) : (
                  <>
                    <LockIcon className="size-4" />
                    登录
                  </>
                )}
              </Button>
            </form>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
