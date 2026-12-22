import * as React from "react";
import { zodResolver } from "@hookform/resolvers/zod";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { KeyRoundIcon, Loader2Icon, LockIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";
import { extractErrorMessage, getApiClient, queryKeys } from "@/api";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardAction,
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
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";

const changePasswordSchema = z
  .object({
    currentPassword: z.string().min(1, "请输入当前密码"),
    newPassword: z.string().min(8, "新密码至少 8 位").max(128, "新密码最多 128 位"),
    confirmPassword: z.string().min(1, "请再次输入新密码"),
  })
  .refine((data) => data.newPassword === data.confirmPassword, {
    path: ["confirmPassword"],
    message: "两次输入的新密码不一致",
  });

type ChangePasswordValues = z.infer<typeof changePasswordSchema>;

const addSshKeySchema = z.object({
  label: z.string().trim().min(1, "请输入公钥名称").max(100),
  publicKey: z
    .string()
    .trim()
    .min(1, "请粘贴 OpenSSH 公钥")
    .refine(
      (val) => /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521))\s+\S+/.test(val),
      "仅支持 ssh-ed25519 / ssh-rsa / ecdsa-* 格式的公钥",
    ),
});

type AddSshKeyValues = z.infer<typeof addSshKeySchema>;

function formatDate(iso: string): string {
  try {
    return new Date(iso).toLocaleDateString();
  } catch {
    return iso;
  }
}

export function SecurityPage() {
  const queryClient = useQueryClient();
  const [addDialogOpen, setAddDialogOpen] = React.useState(false);
  const [passwordDialogOpen, setPasswordDialogOpen] = React.useState(false);
  const [keyToDelete, setKeyToDelete] = React.useState<{
    id: string;
    label: string;
    fingerprint: string;
  } | null>(null);

  const passwordForm = useForm<ChangePasswordValues>({
    resolver: zodResolver(changePasswordSchema),
    defaultValues: {
      currentPassword: "",
      newPassword: "",
      confirmPassword: "",
    },
  });

  const sshKeyForm = useForm<AddSshKeyValues>({
    resolver: zodResolver(addSshKeySchema),
    defaultValues: {
      label: "",
      publicKey: "",
    },
  });

  const { data: sshKeysData, isLoading: keysLoading } = useQuery({
    queryKey: queryKeys.mySshKeys,
    queryFn: async () => {
      const res = await getApiClient().api.me["ssh-keys"].$get();
      if (!res.ok) {
        throw await extractErrorMessage(res);
      }
      return await res.json();
    },
  });

  const changePasswordMutation = useMutation({
    mutationFn: async (values: ChangePasswordValues) => {
      const res = await getApiClient().api.me.password.$post({
        json: {
          currentPassword: values.currentPassword,
          newPassword: values.newPassword,
        },
      });
      if (!res.ok) {
        throw await extractErrorMessage(res);
      }
      return await res.json();
    },
    onSuccess: () => {
      toast.success("密码已更新");
      passwordForm.reset();
      setPasswordDialogOpen(false);
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : "修改密码失败");
    },
  });

  const addSshKeyMutation = useMutation({
    mutationFn: async (values: AddSshKeyValues) => {
      const res = await getApiClient().api.me["ssh-keys"].$post({
        json: {
          label: values.label,
          publicKey: values.publicKey,
        },
      });
      if (!res.ok) {
        throw await extractErrorMessage(res);
      }
      return await res.json();
    },
    onSuccess: async () => {
      toast.success("SSH 公钥已添加");
      sshKeyForm.reset();
      setAddDialogOpen(false);
      await queryClient.invalidateQueries({ queryKey: queryKeys.mySshKeys });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : "添加 SSH 公钥失败");
    },
  });

  const deleteSshKeyMutation = useMutation({
    mutationFn: async (keyId: string) => {
      const res = await getApiClient().api.me["ssh-keys"][":keyId"].$delete({
        param: { keyId },
      });
      if (!res.ok) {
        throw await extractErrorMessage(res);
      }
      return await res.json();
    },
    onSuccess: async () => {
      toast.success("SSH 公钥已删除");
      setKeyToDelete(null);
      await queryClient.invalidateQueries({ queryKey: queryKeys.mySshKeys });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : "删除 SSH 公钥失败");
    },
  });

  const sshKeys = sshKeysData?.sshKeys ?? [];

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">账号安全</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          管理你的 SSH 免密公钥与登录密码。
        </p>
      </div>

      {/* Primary Focus: SSH Public Keys */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <KeyRoundIcon className="size-4 text-muted-foreground" />
            <span>SSH 公钥</span>
          </CardTitle>
          <CardDescription>添加本机公钥后，终端连接可免输密码。</CardDescription>
          <CardAction>
            <Dialog open={addDialogOpen} onOpenChange={setAddDialogOpen}>
              <DialogTrigger asChild>
                <Button size="sm">
                  <PlusIcon className="size-4" />
                  新增 SSH 公钥
                </Button>
              </DialogTrigger>
              <DialogContent>
                <DialogHeader>
                  <DialogTitle>新增 SSH 公钥</DialogTitle>
                  <DialogDescription>
                    粘贴本机 <code className="rounded bg-muted px-1 py-0.5 text-xs">~/.ssh/id_ed25519.pub</code> 的内容。
                  </DialogDescription>
                </DialogHeader>
                <form
                  onSubmit={sshKeyForm.handleSubmit((v) => addSshKeyMutation.mutate(v))}
                  className="space-y-4"
                  noValidate
                >
                  <div className="space-y-1.5">
                    <Label htmlFor="ssh-key-label">名称</Label>
                    <Input
                      id="ssh-key-label"
                      placeholder="例如 MacBook Pro"
                      {...sshKeyForm.register("label")}
                    />
                    {sshKeyForm.formState.errors.label && (
                      <p className="text-xs text-destructive">
                        {sshKeyForm.formState.errors.label.message}
                      </p>
                    )}
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="ssh-key-value">OpenSSH 公钥</Label>
                    <Textarea
                      id="ssh-key-value"
                      rows={4}
                      className="font-mono text-xs"
                      placeholder="ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI..."
                      {...sshKeyForm.register("publicKey")}
                    />
                    {sshKeyForm.formState.errors.publicKey && (
                      <p className="text-xs text-destructive">
                        {sshKeyForm.formState.errors.publicKey.message}
                      </p>
                    )}
                  </div>
                  <DialogFooter>
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => setAddDialogOpen(false)}
                    >
                      取消
                    </Button>
                    <Button type="submit" disabled={addSshKeyMutation.isPending}>
                      {addSshKeyMutation.isPending && (
                        <Loader2Icon className="size-4 animate-spin" />
                      )}
                      添加公钥
                    </Button>
                  </DialogFooter>
                </form>
              </DialogContent>
            </Dialog>
          </CardAction>
        </CardHeader>

        <CardContent>
          {keysLoading ? (
            <div className="flex items-center py-6 text-sm text-muted-foreground">
              <Loader2Icon className="mr-2 size-4 animate-spin" />
              正在加载…
            </div>
          ) : sshKeys.length === 0 ? (
            <div className="rounded-lg border border-dashed py-8 text-center text-sm text-muted-foreground">
              尚未添加任何 SSH 公钥
            </div>
          ) : (
            <div className="divide-y rounded-lg border">
              {sshKeys.map((key) => (
                <div
                  key={key.id}
                  className="flex items-center justify-between gap-3 px-4 py-3"
                >
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-sm font-medium">{key.label}</span>
                      <span className="text-xs text-muted-foreground">
                        {formatDate(key.createdAt)}
                      </span>
                    </div>
                    <p className="truncate font-mono text-xs text-muted-foreground">
                      {key.fingerprint}
                    </p>
                  </div>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="size-8 shrink-0 text-muted-foreground hover:text-destructive"
                    aria-label={`删除公钥 ${key.label}`}
                    onClick={() =>
                      setKeyToDelete({
                        id: key.id,
                        label: key.label,
                        fingerprint: key.fingerprint,
                      })
                    }
                  >
                    <Trash2Icon className="size-4" />
                  </Button>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Progressive Disclosure: Password change in dialog */}
      <Card>
        <CardContent className="flex flex-wrap items-center justify-between gap-4 py-5">
          <div className="flex items-center gap-3">
            <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
              <LockIcon className="size-4" />
            </div>
            <div>
              <p className="text-sm font-medium">登录密码</p>
              <p className="text-xs text-muted-foreground">
                用于登录本面板及终端密码连接。
              </p>
            </div>
          </div>

          <Dialog open={passwordDialogOpen} onOpenChange={setPasswordDialogOpen}>
            <DialogTrigger asChild>
              <Button variant="outline" size="sm">
                修改密码
              </Button>
            </DialogTrigger>
            <DialogContent className="sm:max-w-md">
              <DialogHeader>
                <DialogTitle>修改登录密码</DialogTitle>
                <DialogDescription>请输入当前密码并设置新密码（至少 8 位）。</DialogDescription>
              </DialogHeader>
              <form
                onSubmit={passwordForm.handleSubmit((v) => changePasswordMutation.mutate(v))}
                className="space-y-4"
                noValidate
              >
                <div className="space-y-1.5">
                  <Label htmlFor="current-password">当前密码</Label>
                  <Input
                    id="current-password"
                    type="password"
                    autoComplete="current-password"
                    {...passwordForm.register("currentPassword")}
                  />
                  {passwordForm.formState.errors.currentPassword && (
                    <p className="text-xs text-destructive">
                      {passwordForm.formState.errors.currentPassword.message}
                    </p>
                  )}
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="new-password">新密码</Label>
                  <Input
                    id="new-password"
                    type="password"
                    autoComplete="new-password"
                    {...passwordForm.register("newPassword")}
                  />
                  {passwordForm.formState.errors.newPassword && (
                    <p className="text-xs text-destructive">
                      {passwordForm.formState.errors.newPassword.message}
                    </p>
                  )}
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="confirm-password">确认新密码</Label>
                  <Input
                    id="confirm-password"
                    type="password"
                    autoComplete="new-password"
                    {...passwordForm.register("confirmPassword")}
                  />
                  {passwordForm.formState.errors.confirmPassword && (
                    <p className="text-xs text-destructive">
                      {passwordForm.formState.errors.confirmPassword.message}
                    </p>
                  )}
                </div>

                <DialogFooter>
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => setPasswordDialogOpen(false)}
                  >
                    取消
                  </Button>
                  <Button type="submit" disabled={changePasswordMutation.isPending}>
                    {changePasswordMutation.isPending && (
                      <Loader2Icon className="size-4 animate-spin" />
                    )}
                    保存新密码
                  </Button>
                </DialogFooter>
              </form>
            </DialogContent>
          </Dialog>
        </CardContent>
      </Card>

      <AlertDialog
        open={keyToDelete !== null}
        onOpenChange={(open) => {
          if (!open) setKeyToDelete(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>删除 SSH 公钥</AlertDialogTitle>
            <AlertDialogDescription>
              确定要删除公钥「{keyToDelete?.label}」吗？删除后该密钥将立即失效。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              onClick={() => {
                if (keyToDelete) {
                  deleteSshKeyMutation.mutate(keyToDelete.id);
                }
              }}
            >
              确认删除
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
