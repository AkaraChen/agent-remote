import * as React from "react";
import { zodResolver } from "@hookform/resolvers/zod";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
  CircleNotchIcon as Loader2Icon,
  TerminalWindowIcon as TerminalIcon,
  WarningCircleIcon as AlertCircleIcon,
} from "@phosphor-icons/react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";
import { ApiError, getApiClient, queryKeys, signInWithUsername } from "@/api";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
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
            message: seconds
              ? `尝试次数过多，请在 ${seconds} 秒后再试。`
              : "尝试次数过多，请稍后再试。",
          });
        } else if (err.status === 401 || err.status === 403) {
          setSubmitError({
            status: err.status,
            message: "用户名或密码不正确，请重试。",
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
      <div className="w-full max-w-sm space-y-6">
        <div className="flex flex-col items-center gap-2 text-center">
          <div className="flex size-10 items-center justify-center rounded-xl bg-primary text-primary-foreground shadow-sm">
            <TerminalIcon weight="bold" className="size-5" />
          </div>
          <h1 className="text-lg font-semibold tracking-tight">agent-remote</h1>
        </div>

        <Card>
          <CardHeader className="pb-4">
            <CardTitle className="text-base">登录账号</CardTitle>
          </CardHeader>
          <CardContent>
            <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4" noValidate>
              {submitError && (
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2.5 text-sm text-destructive"
                >
                  <AlertCircleIcon className="mt-0.5 size-4 shrink-0" />
                  <div className="space-y-0.5">
                    <p className="font-medium">登录失败</p>
                    <p className="text-xs opacity-90">{submitError.message}</p>
                  </div>
                </div>
              )}

              <div className="space-y-1.5">
                <Label htmlFor="login-username">用户名</Label>
                <Input
                  id="login-username"
                  type="text"
                  autoComplete="username"
                  autoFocus
                  placeholder="输入用户名"
                  disabled={form.formState.isSubmitting}
                  {...form.register("username")}
                />
                {form.formState.errors.username && (
                  <p className="text-xs text-destructive">
                    {form.formState.errors.username.message}
                  </p>
                )}
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="login-password">密码</Label>
                <Input
                  id="login-password"
                  type="password"
                  autoComplete="current-password"
                  placeholder="输入密码"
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
                  "登录"
                )}
              </Button>
            </form>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
