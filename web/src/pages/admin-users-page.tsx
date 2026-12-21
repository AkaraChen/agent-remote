import * as React from "react";
import { zodResolver } from "@hookform/resolvers/zod";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  BanIcon,
  BotIcon,
  CheckCircle2Icon,
  KeyRoundIcon,
  Loader2Icon,
  MoreHorizontalIcon,
  PlusIcon,
  ShieldIcon,
  Trash2Icon,
  UserPlusIcon,
} from "lucide-react";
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
import { Badge } from "@/components/ui/badge";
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
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Switch } from "@/components/ui/switch";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { useCurrentUser } from "@/hooks/use-current-user";

interface AdminUserItem {
  id: string;
  username: string | null;
  displayUsername: string | null;
  name: string;
  email: string;
  role: string;
  banned: boolean;
  banReason: string | null;
  disabledAgents: string[];
  createdAt: string;
}

const createUserSchema = z.object({
  username: z
    .string()
    .trim()
    .min(2, "用户名至少 2 位")
    .max(64)
    .regex(/^[a-zA-Z0-9._-]+$/, "仅允许字母、数字、.、_、-"),
  name: z.string().trim().max(120).optional(),
  password: z.string().min(8, "密码至少 8 位").max(128),
  role: z.enum(["user", "admin"]),
});

type CreateUserValues = z.infer<typeof createUserSchema>;

const resetPasswordSchema = z.object({
  password: z.string().min(8, "新密码至少 8 位").max(128),
});

type ResetPasswordValues = z.infer<typeof resetPasswordSchema>;

const addUserSshKeySchema = z.object({
  label: z.string().trim().min(1, "请输入名称").max(100),
  publicKey: z
    .string()
    .trim()
    .min(1, "请粘贴 OpenSSH 公钥")
    .refine(
      (val) => /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521))\s+\S+/.test(val),
      "无效的 OpenSSH 公钥格式",
    ),
});

type AddUserSshKeyValues = z.infer<typeof addUserSshKeySchema>;

function formatDate(iso: string): string {
  try {
    return new Date(iso).toLocaleDateString();
  } catch {
    return iso;
  }
}

export function AdminUsersPage() {
  const queryClient = useQueryClient();
  const { data: meData } = useCurrentUser();
  const currentUserId = meData?.user.id;

  const [createOpen, setCreateOpen] = React.useState(false);
  const [createDisabledAgents, setCreateDisabledAgents] = React.useState<string[]>([]);
  const [agentsUser, setAgentsUser] = React.useState<AdminUserItem | null>(null);
  const [editingDisabledAgents, setEditingDisabledAgents] = React.useState<string[]>([]);
  const [sshKeysUser, setSshKeysUser] = React.useState<AdminUserItem | null>(null);
  const [resetPwUser, setResetPwUser] = React.useState<AdminUserItem | null>(null);
  const [deleteUser, setDeleteUser] = React.useState<AdminUserItem | null>(null);

  const { data: usersData, isLoading: usersLoading } = useQuery({
    queryKey: queryKeys.adminUsers,
    queryFn: async () => {
      const res = await getApiClient().api.admin.users.$get();
      if (!res.ok) throw await extractErrorMessage(res);
      return await res.json();
    },
  });

  const { data: agentsData } = useQuery({
    queryKey: queryKeys.adminAgents,
    queryFn: async () => {
      const res = await getApiClient().api.admin.agents.$get();
      if (!res.ok) throw await extractErrorMessage(res);
      return await res.json();
    },
  });

  const { data: selectedUserKeysData, isLoading: selectedKeysLoading } = useQuery({
    queryKey: queryKeys.adminUserSshKeys(sshKeysUser?.id ?? ""),
    enabled: sshKeysUser !== null,
    queryFn: async () => {
      const res = await getApiClient().api.admin.users[":userId"]["ssh-keys"].$get({
        param: { userId: sshKeysUser!.id },
      });
      if (!res.ok) throw await extractErrorMessage(res);
      return await res.json();
    },
  });

  const createForm = useForm<CreateUserValues>({
    resolver: zodResolver(createUserSchema),
    defaultValues: {
      username: "",
      name: "",
      password: "",
      role: "user",
    },
  });

  const resetPwForm = useForm<ResetPasswordValues>({
    resolver: zodResolver(resetPasswordSchema),
    defaultValues: { password: "" },
  });

  const sshKeyForm = useForm<AddUserSshKeyValues>({
    resolver: zodResolver(addUserSshKeySchema),
    defaultValues: { label: "", publicKey: "" },
  });

  const createUserMutation = useMutation({
    mutationFn: async (values: CreateUserValues) => {
      const res = await getApiClient().api.admin.users.$post({
        json: {
          username: values.username,
          password: values.password,
          role: values.role,
          ...(values.name && values.name.length > 0 ? { name: values.name } : {}),
          disabledAgents: createDisabledAgents,
        },
      });
      if (!res.ok) throw await extractErrorMessage(res);
      const data = await res.json();
      if (!("user" in data)) throw new Error(data.error);
      return data;
    },
    onSuccess: async (data) => {
      toast.success(`已创建用户 ${data.user.displayUsername ?? data.user.username}`);
      createForm.reset();
      setCreateDisabledAgents([]);
      setCreateOpen(false);
      await queryClient.invalidateQueries({ queryKey: queryKeys.adminUsers });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : "创建用户失败");
    },
  });

  const updateDisabledAgentsMutation = useMutation({
    mutationFn: async (params: { userId: string; disabledAgents: string[] }) => {
      const res = await getApiClient().api.admin.users[":userId"]["disabled-agents"].$put({
        param: { userId: params.userId },
        json: { disabledAgents: params.disabledAgents },
      });
      if (!res.ok) throw await extractErrorMessage(res);
      return await res.json();
    },
    onSuccess: async () => {
      toast.success("用户 Agent 权限已保存");
      setAgentsUser(null);
      await queryClient.invalidateQueries({ queryKey: queryKeys.adminUsers });
      await queryClient.invalidateQueries({ queryKey: queryKeys.me });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : "保存失败");
    },
  });

  const resetPasswordMutation = useMutation({
    mutationFn: async (params: { userId: string; password: string }) => {
      const res = await getApiClient().api.admin.users[":userId"].password.$post({
        param: { userId: params.userId },
        json: { password: params.password },
      });
      if (!res.ok) throw await extractErrorMessage(res);
      return await res.json();
    },
    onSuccess: () => {
      toast.success("用户密码已重置");
      resetPwForm.reset();
      setResetPwUser(null);
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : "重置密码失败");
    },
  });

  const toggleBanMutation = useMutation({
    mutationFn: async (params: { userId: string; banned: boolean }) => {
      const res = await getApiClient().api.admin.users[":userId"].ban.$patch({
        param: { userId: params.userId },
        json: { banned: params.banned },
      });
      if (!res.ok) throw await extractErrorMessage(res);
      const data = await res.json();
      if (!("user" in data)) throw new Error(data.error);
      return data;
    },
    onSuccess: async (data) => {
      toast.success(data.user.banned ? "用户已封禁" : "用户已解封");
      await queryClient.invalidateQueries({ queryKey: queryKeys.adminUsers });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : "操作失败");
    },
  });

  const deleteUserMutation = useMutation({
    mutationFn: async (userId: string) => {
      const res = await getApiClient().api.admin.users[":userId"].$delete({
        param: { userId },
      });
      if (!res.ok) throw await extractErrorMessage(res);
      return await res.json();
    },
    onSuccess: async () => {
      toast.success("用户已删除");
      setDeleteUser(null);
      await queryClient.invalidateQueries({ queryKey: queryKeys.adminUsers });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : "删除失败");
    },
  });

  const addUserSshKeyMutation = useMutation({
    mutationFn: async (params: { userId: string; label: string; publicKey: string }) => {
      const res = await getApiClient().api.admin.users[":userId"]["ssh-keys"].$post({
        param: { userId: params.userId },
        json: { label: params.label, publicKey: params.publicKey },
      });
      if (!res.ok) throw await extractErrorMessage(res);
      return await res.json();
    },
    onSuccess: async () => {
      toast.success("已为用户添加 SSH 公钥");
      sshKeyForm.reset();
      if (sshKeysUser) {
        await queryClient.invalidateQueries({
          queryKey: queryKeys.adminUserSshKeys(sshKeysUser.id),
        });
      }
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : "添加公钥失败");
    },
  });

  const deleteUserSshKeyMutation = useMutation({
    mutationFn: async (params: { userId: string; keyId: string }) => {
      const res = await getApiClient().api.admin.users[":userId"]["ssh-keys"][":keyId"].$delete({
        param: { userId: params.userId, keyId: params.keyId },
      });
      if (!res.ok) throw await extractErrorMessage(res);
      return await res.json();
    },
    onSuccess: async () => {
      toast.success("已删除该 SSH 公钥");
      if (sshKeysUser) {
        await queryClient.invalidateQueries({
          queryKey: queryKeys.adminUserSshKeys(sshKeysUser.id),
        });
      }
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : "删除公钥失败");
    },
  });

  const users = usersData?.users ?? [];
  const allAgents = agentsData?.agents ?? [];
  const globalDisabledSet = new Set(agentsData?.globalDisabledAgents ?? []);

  const openAgentPermissions = (u: AdminUserItem) => {
    setAgentsUser(u);
    setEditingDisabledAgents([...u.disabledAgents]);
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">用户管理</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            管理可访问本机 Agent 网关的成员账号、Agent 权限与 SSH 公钥。
          </p>
        </div>
        <Button onClick={() => setCreateOpen(true)}>
          <UserPlusIcon className="size-4" />
          创建用户
        </Button>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>用户列表</CardTitle>
          <CardDescription>共 {users.length} 个账号</CardDescription>
          <CardAction>
            <Badge variant="outline">{users.length} 用户</Badge>
          </CardAction>
        </CardHeader>
        <CardContent>
          {usersLoading ? (
            <div className="flex items-center py-8 text-sm text-muted-foreground">
              <Loader2Icon className="mr-2 size-4 animate-spin" />
              正在加载用户列表…
            </div>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>用户名</TableHead>
                  <TableHead>显示名</TableHead>
                  <TableHead>角色</TableHead>
                  <TableHead>状态</TableHead>
                  <TableHead>已禁用 Agent</TableHead>
                  <TableHead>创建时间</TableHead>
                  <TableHead className="w-[100px] text-right">操作</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {users.map((u) => {
                  const isSelf = u.id === currentUserId;
                  return (
                    <TableRow key={u.id} data-testid={`user-row-${u.username ?? u.id}`}>
                      <TableCell className="font-mono text-xs font-medium">
                        {u.displayUsername ?? u.username ?? "—"}
                        {isSelf && (
                          <Badge variant="outline" className="ml-2 text-[10px]">
                            当前账号
                          </Badge>
                        )}
                      </TableCell>
                      <TableCell>{u.name}</TableCell>
                      <TableCell>
                        {u.role === "admin" ? (
                          <Badge variant="default">
                            <ShieldIcon className="size-3" />
                            admin
                          </Badge>
                        ) : (
                          <Badge variant="secondary">user</Badge>
                        )}
                      </TableCell>
                      <TableCell>
                        {u.banned ? (
                          <Badge variant="destructive">已封禁</Badge>
                        ) : (
                          <Badge variant="success">正常</Badge>
                        )}
                      </TableCell>
                      <TableCell>
                        {u.disabledAgents.length === 0 ? (
                          <span className="text-xs text-muted-foreground">无</span>
                        ) : (
                          <div className="flex flex-wrap gap-1">
                            {u.disabledAgents.map((aid) => (
                              <Badge key={aid} variant="warning" className="font-mono text-[11px]">
                                {aid}
                              </Badge>
                            ))}
                          </div>
                        )}
                      </TableCell>
                      <TableCell className="text-xs text-muted-foreground">
                        {formatDate(u.createdAt)}
                      </TableCell>
                      <TableCell className="text-right">
                        <div className="inline-flex items-center gap-1">
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() => openAgentPermissions(u)}
                          >
                            <BotIcon className="size-3.5" />
                            Agent 权限
                          </Button>
                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon"
                                className="size-8"
                                aria-label={`更多操作 ${u.username ?? u.name}`}
                              >
                                <MoreHorizontalIcon className="size-4" />
                              </Button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end">
                              <DropdownMenuItem onSelect={() => setSshKeysUser(u)}>
                                <KeyRoundIcon className="size-4" />
                                管理 SSH 公钥
                              </DropdownMenuItem>
                              <DropdownMenuItem onSelect={() => setResetPwUser(u)}>
                                重置密码
                              </DropdownMenuItem>
                              <DropdownMenuSeparator />
                              <DropdownMenuItem
                                disabled={isSelf}
                                onSelect={() =>
                                  toggleBanMutation.mutate({ userId: u.id, banned: !u.banned })
                                }
                              >
                                {u.banned ? (
                                  <>
                                    <CheckCircle2Icon className="size-4" />
                                    解封账号
                                  </>
                                ) : (
                                  <>
                                    <BanIcon className="size-4" />
                                    封禁账号
                                  </>
                                )}
                              </DropdownMenuItem>
                              <DropdownMenuItem
                                variant="destructive"
                                disabled={isSelf}
                                onSelect={() => setDeleteUser(u)}
                              >
                                <Trash2Icon className="size-4" />
                                删除用户
                              </DropdownMenuItem>
                            </DropdownMenuContent>
                          </DropdownMenu>
                        </div>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      {/* Create User Dialog */}
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>创建用户</DialogTitle>
            <DialogDescription>创建新的普通用户或管理员账号</DialogDescription>
          </DialogHeader>
          <form
            onSubmit={createForm.handleSubmit((v) => createUserMutation.mutate(v))}
            className="space-y-4"
            noValidate
          >
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="create-username">用户名</Label>
                <Input
                  id="create-username"
                  placeholder="例如 friend1"
                  {...createForm.register("username")}
                />
                {createForm.formState.errors.username && (
                  <p className="text-xs text-destructive">
                    {createForm.formState.errors.username.message}
                  </p>
                )}
              </div>
              <div className="space-y-2">
                <Label htmlFor="create-name">显示名（可选）</Label>
                <Input
                  id="create-name"
                  placeholder="留空默认同用户名"
                  {...createForm.register("name")}
                />
              </div>
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="create-password">初始密码</Label>
                <Input
                  id="create-password"
                  type="password"
                  placeholder="至少 8 位"
                  {...createForm.register("password")}
                />
                {createForm.formState.errors.password && (
                  <p className="text-xs text-destructive">
                    {createForm.formState.errors.password.message}
                  </p>
                )}
              </div>
              <div className="space-y-2">
                <Label htmlFor="create-role">角色</Label>
                <Select
                  value={createForm.watch("role")}
                  onValueChange={(val) =>
                    createForm.setValue("role", val as "user" | "admin", {
                      shouldValidate: true,
                    })
                  }
                >
                  <SelectTrigger id="create-role">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="user">普通用户 (user)</SelectItem>
                    <SelectItem value="admin">管理员 (admin)</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>

            {allAgents.length > 0 && (
              <div className="space-y-2">
                <Label>初始允许的 Agent（关闭即加入禁用列表）</Label>
                <div className="max-h-40 space-y-2 overflow-y-auto rounded-lg border p-3">
                  {allAgents.map((agent) => {
                    const isDisabled = createDisabledAgents.includes(agent.id);
                    return (
                      <div key={agent.id} className="flex items-center justify-between gap-2">
                        <div className="min-w-0">
                          <p className="text-sm font-medium">{agent.name}</p>
                          <p className="font-mono text-xs text-muted-foreground">{agent.id}</p>
                        </div>
                        <Switch
                          checked={!isDisabled}
                          onCheckedChange={(checked) => {
                            setCreateDisabledAgents((prev) =>
                              checked
                                ? prev.filter((id) => id !== agent.id)
                                : [...new Set([...prev, agent.id])],
                            );
                          }}
                          aria-label={`初始启用 ${agent.name}`}
                        />
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setCreateOpen(false)}>
                取消
              </Button>
              <Button type="submit" disabled={createUserMutation.isPending}>
                {createUserMutation.isPending && <Loader2Icon className="size-4 animate-spin" />}
                创建账号
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Per-user Agent Permissions Sheet */}
      <Sheet
        open={agentsUser !== null}
        onOpenChange={(open) => {
          if (!open) setAgentsUser(null);
        }}
      >
        <SheetContent>
          <SheetHeader>
            <SheetTitle>
              Agent 权限 — {agentsUser?.displayUsername ?? agentsUser?.username}
            </SheetTitle>
            <SheetDescription>
              用户实际可用的 Agent 为「本机已安装 − 全局已禁用 − 用户级禁用」的交集。
            </SheetDescription>
          </SheetHeader>
          <div className="flex-1 space-y-3 overflow-y-auto px-4">
            {allAgents.length === 0 ? (
              <p className="text-sm text-muted-foreground">未探测到任何 Agent Runtime。</p>
            ) : (
              allAgents.map((agent) => {
                const isGloballyDisabled = globalDisabledSet.has(agent.id);
                const isUserDisabled = editingDisabledAgents.includes(agent.id);
                const isEffective = agent.installed && !isGloballyDisabled && !isUserDisabled;
                return (
                  <div
                    key={agent.id}
                    className="flex items-center justify-between gap-3 rounded-lg border p-3"
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-sm font-medium">{agent.name}</span>
                        <span className="font-mono text-xs text-muted-foreground">
                          ({agent.id})
                        </span>
                      </div>
                      <div className="flex flex-wrap gap-1">
                        {!agent.installed && <Badge variant="outline">未安装</Badge>}
                        {isGloballyDisabled && <Badge variant="destructive">全局已禁用</Badge>}
                        {isUserDisabled && <Badge variant="warning">用户级禁用</Badge>}
                        {isEffective && <Badge variant="success">交集生效</Badge>}
                      </div>
                    </div>
                    <Switch
                      checked={!isUserDisabled}
                      onCheckedChange={(checked) => {
                        setEditingDisabledAgents((prev) =>
                          checked
                            ? prev.filter((id) => id !== agent.id)
                            : [...new Set([...prev, agent.id])],
                        );
                      }}
                      aria-label={`允许用户使用 ${agent.id}`}
                    />
                  </div>
                );
              })
            )}
          </div>
          <SheetFooter>
            <Button
              type="button"
              onClick={() => {
                if (agentsUser) {
                  updateDisabledAgentsMutation.mutate({
                    userId: agentsUser.id,
                    disabledAgents: editingDisabledAgents,
                  });
                }
              }}
              disabled={updateDisabledAgentsMutation.isPending}
            >
              {updateDisabledAgentsMutation.isPending && (
                <Loader2Icon className="size-4 animate-spin" />
              )}
              保存权限
            </Button>
          </SheetFooter>
        </SheetContent>
      </Sheet>

      {/* User SSH Keys Sheet */}
      <Sheet
        open={sshKeysUser !== null}
        onOpenChange={(open) => {
          if (!open) setSshKeysUser(null);
        }}
      >
        <SheetContent className="sm:max-w-lg">
          <SheetHeader>
            <SheetTitle>
              SSH 公钥 — {sshKeysUser?.displayUsername ?? sshKeysUser?.username}
            </SheetTitle>
            <SheetDescription>查看或代管该用户的 SSH 公钥</SheetDescription>
          </SheetHeader>
          <div className="flex-1 space-y-4 overflow-y-auto px-4">
            <form
              onSubmit={sshKeyForm.handleSubmit((v) => {
                if (sshKeysUser) {
                  addUserSshKeyMutation.mutate({
                    userId: sshKeysUser.id,
                    label: v.label,
                    publicKey: v.publicKey,
                  });
                }
              })}
              className="space-y-3 rounded-lg border p-3"
              noValidate
            >
              <div className="space-y-1.5">
                <Label htmlFor="admin-ssh-label">公钥名称</Label>
                <Input
                  id="admin-ssh-label"
                  placeholder="例如 laptop"
                  {...sshKeyForm.register("label")}
                />
                {sshKeyForm.formState.errors.label && (
                  <p className="text-xs text-destructive">
                    {sshKeyForm.formState.errors.label.message}
                  </p>
                )}
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="admin-ssh-pub">OpenSSH 公钥</Label>
                <Textarea
                  id="admin-ssh-pub"
                  rows={3}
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
              <Button type="submit" size="sm" disabled={addUserSshKeyMutation.isPending}>
                <PlusIcon className="size-3.5" />
                添加公钥
              </Button>
            </form>

            {selectedKeysLoading ? (
              <div className="flex items-center py-4 text-sm text-muted-foreground">
                <Loader2Icon className="mr-2 size-4 animate-spin" />
                加载中…
              </div>
            ) : (selectedUserKeysData?.sshKeys ?? []).length === 0 ? (
              <p className="py-4 text-center text-sm text-muted-foreground">暂无 SSH 公钥</p>
            ) : (
              <div className="space-y-2">
                {(selectedUserKeysData?.sshKeys ?? []).map((k) => (
                  <div
                    key={k.id}
                    className="flex items-center justify-between gap-2 rounded-lg border p-2.5"
                  >
                    <div className="min-w-0">
                      <p className="text-sm font-medium">{k.label}</p>
                      <p className="truncate font-mono text-xs text-muted-foreground">
                        {k.fingerprint}
                      </p>
                    </div>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="size-8 shrink-0 text-destructive hover:text-destructive"
                      aria-label={`删除 ${k.label}`}
                      onClick={() => {
                        if (sshKeysUser) {
                          deleteUserSshKeyMutation.mutate({
                            userId: sshKeysUser.id,
                            keyId: k.id,
                          });
                        }
                      }}
                    >
                      <Trash2Icon className="size-4" />
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </SheetContent>
      </Sheet>

      {/* Reset Password Dialog */}
      <Dialog
        open={resetPwUser !== null}
        onOpenChange={(open) => {
          if (!open) setResetPwUser(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              重置密码 — {resetPwUser?.displayUsername ?? resetPwUser?.username}
            </DialogTitle>
            <DialogDescription>设置新的登录密码（至少 8 位）</DialogDescription>
          </DialogHeader>
          <form
            onSubmit={resetPwForm.handleSubmit((v) => {
              if (resetPwUser) {
                resetPasswordMutation.mutate({ userId: resetPwUser.id, password: v.password });
              }
            })}
            className="space-y-4"
            noValidate
          >
            <div className="space-y-2">
              <Label htmlFor="reset-password-input">新密码</Label>
              <Input
                id="reset-password-input"
                type="password"
                {...resetPwForm.register("password")}
              />
              {resetPwForm.formState.errors.password && (
                <p className="text-xs text-destructive">
                  {resetPwForm.formState.errors.password.message}
                </p>
              )}
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setResetPwUser(null)}>
                取消
              </Button>
              <Button type="submit" disabled={resetPasswordMutation.isPending}>
                确认重置
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Delete User AlertDialog */}
      <AlertDialog
        open={deleteUser !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteUser(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>删除用户</AlertDialogTitle>
            <AlertDialogDescription>
              确定要永久删除用户「{deleteUser?.displayUsername ?? deleteUser?.username}」吗？该操作不可恢复。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              onClick={() => {
                if (deleteUser) {
                  deleteUserMutation.mutate(deleteUser.id);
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
