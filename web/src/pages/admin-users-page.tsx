import * as React from "react";
import { zodResolver } from "@hookform/resolvers/zod";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  CaretDownIcon as ChevronDownIcon,
  CheckCircleIcon as CheckCircle2Icon,
  CircleNotchIcon as Loader2Icon,
  DotsThreeIcon as MoreHorizontalIcon,
  KeyIcon as KeyRoundIcon,
  PlusIcon,
  ProhibitIcon as BanIcon,
  RobotIcon as BotIcon,
  TrashIcon as Trash2Icon,
  UserPlusIcon,
} from "@phosphor-icons/react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";
import { extractErrorMessage, getApiClient, queryKeys } from "@/api";
import { AgentIcon } from "@/components/agent-icon";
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

export function AdminUsersPage() {
  const queryClient = useQueryClient();
  const { data: meData } = useCurrentUser();
  const currentUserId = meData?.user.id;

  const [createOpen, setCreateOpen] = React.useState(false);
  const [createMoreOpen, setCreateMoreOpen] = React.useState(false);
  const [createDisabledAgents, setCreateDisabledAgents] = React.useState<string[]>([]);
  const [agentsUser, setAgentsUser] = React.useState<AdminUserItem | null>(null);
  const [editingDisabledAgents, setEditingDisabledAgents] = React.useState<string[]>([]);
  const [showUninstalledInSheet, setShowUninstalledInSheet] = React.useState(false);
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
      setCreateMoreOpen(false);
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
      toast.success("Agent 权限已保存");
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
      toast.success("已添加 SSH 公钥");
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
  const installedAgents = allAgents.filter((a) => a.installed);
  const uninstalledAgents = allAgents.filter((a) => !a.installed);
  const globalDisabledSet = new Set(agentsData?.globalDisabledAgents ?? []);

  const openAgentPermissions = (u: AdminUserItem) => {
    setAgentsUser(u);
    setEditingDisabledAgents([...u.disabledAgents]);
    setShowUninstalledInSheet(false);
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-muted-foreground">
          共 <span className="font-mono font-medium text-foreground">{users.length}</span> 位成员
        </p>
        <Button size="sm" onClick={() => setCreateOpen(true)}>
          <UserPlusIcon className="size-4" />
          创建用户
        </Button>
      </div>

      {usersLoading ? (
        <div className="flex items-center py-10 text-sm text-muted-foreground">
          <Loader2Icon className="mr-2 size-4 animate-spin" />
          正在加载…
        </div>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>用户</TableHead>
              <TableHead>角色</TableHead>
              <TableHead>状态</TableHead>
              <TableHead>已禁用 Agent</TableHead>
              <TableHead className="text-right">操作</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {users.map((u) => {
              const isSelf = u.id === currentUserId;
              const handle = u.displayUsername ?? u.username ?? u.id;
              return (
                <TableRow key={u.id} data-testid={`user-row-${u.username ?? u.id}`}>
                  <TableCell>
                    <div className="flex items-center gap-2">
                      <span className="font-medium">{u.name}</span>
                      <span className="font-mono text-xs text-muted-foreground">@{handle}</span>
                      {isSelf && (
                        <Badge variant="outline" className="px-1.5 py-0 text-[10px]">
                          当前
                        </Badge>
                      )}
                    </div>
                  </TableCell>
                  <TableCell>
                    {u.role === "admin" ? (
                      <Badge variant="default" className="px-1.5 py-0 font-mono text-[10px] uppercase">
                        Admin
                      </Badge>
                    ) : (
                      <span className="text-xs text-muted-foreground">user</span>
                    )}
                  </TableCell>
                  <TableCell>
                    {u.banned ? (
                      <Badge variant="destructive" className="px-1.5 py-0 text-[10px]">
                        已封禁
                      </Badge>
                    ) : (
                      <span className="text-xs text-muted-foreground">正常</span>
                    )}
                  </TableCell>
                  <TableCell>
                    {u.disabledAgents.length === 0 ? (
                      <span className="text-xs text-muted-foreground">—</span>
                    ) : (
                      <div className="flex flex-wrap gap-1">
                        {u.disabledAgents.map((aid) => (
                          <Badge
                            key={aid}
                            variant="outline"
                            className="px-1.5 py-0 font-mono text-[10px]"
                          >
                            {aid}
                          </Badge>
                        ))}
                      </div>
                    )}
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
                            SSH 公钥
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

      {/* Create User Dialog — Progressive Disclosure: username + password first */}
      <Dialog
        open={createOpen}
        onOpenChange={(open) => {
          setCreateOpen(open);
          if (!open) setCreateMoreOpen(false);
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>创建用户</DialogTitle>
            <DialogDescription>填写用户名与初始密码即可创建账号。</DialogDescription>
          </DialogHeader>
          <form
            onSubmit={createForm.handleSubmit((v) => createUserMutation.mutate(v))}
            className="space-y-4"
            noValidate
          >
            <div className="space-y-1.5">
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

            <div className="space-y-1.5">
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

            <div className="pt-1">
              <button
                type="button"
                onClick={() => setCreateMoreOpen((prev) => !prev)}
                className="flex w-full items-center justify-between py-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
              >
                <span>更多选项（显示名、角色、Agent 权限）</span>
                <ChevronDownIcon
                  className={`size-4 transition-transform ${createMoreOpen ? "rotate-180" : ""}`}
                />
              </button>

              {createMoreOpen && (
                <div className="mt-3 space-y-4">
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <Label htmlFor="create-name">显示名（可选）</Label>
                      <Input
                        id="create-name"
                        placeholder="留空同用户名"
                        {...createForm.register("name")}
                      />
                    </div>
                    <div className="space-y-1.5">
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
                          <SelectItem value="user">普通用户</SelectItem>
                          <SelectItem value="admin">管理员</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                  </div>

                  {installedAgents.length > 0 && (
                    <div className="space-y-1.5">
                      <Label className="text-xs text-muted-foreground">允许使用的 Agent</Label>
                      <div className="max-h-36 space-y-2 overflow-y-auto rounded-lg border p-3">
                        {installedAgents.map((agent) => {
                          const isDisabled = createDisabledAgents.includes(agent.id);
                          return (
                            <div
                              key={agent.id}
                              className="flex items-center justify-between gap-2"
                            >
                              <div className="flex items-center gap-2">
                                <AgentIcon agentId={agent.id} name={agent.name} className="size-4" />
                                <span className="text-sm">{agent.name}</span>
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
                </div>
              )}
            </div>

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
            <SheetDescription>关闭开关即可禁止该用户使用对应的 Agent。</SheetDescription>
          </SheetHeader>
          <div className="flex-1 space-y-4 overflow-y-auto px-4">
            {installedAgents.length === 0 ? (
              <p className="text-sm text-muted-foreground">本机尚未安装任何 Agent。</p>
            ) : (
              <div className="space-y-1">
                {installedAgents.map((agent) => {
                  const isGloballyDisabled = globalDisabledSet.has(agent.id);
                  const isUserDisabled = editingDisabledAgents.includes(agent.id);
                  return (
                    <div
                      key={agent.id}
                      className="flex items-center justify-between gap-3 px-3.5 py-3"
                    >
                      <div className="flex min-w-0 items-center gap-2.5">
                        <AgentIcon agentId={agent.id} name={agent.name} className="size-4" />
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className="text-sm font-medium">{agent.name}</span>
                            {isGloballyDisabled && (
                              <Badge variant="outline" className="px-1.5 py-0 text-[10px]">
                                全局已关闭
                              </Badge>
                            )}
                          </div>
                          <p className="font-mono text-xs text-muted-foreground">{agent.id}</p>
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
                })}
              </div>
            )}

            {uninstalledAgents.length > 0 && (
              <div className="space-y-2">
                <button
                  type="button"
                  onClick={() => setShowUninstalledInSheet((prev) => !prev)}
                  className="flex w-full items-center justify-between py-1 text-xs text-muted-foreground hover:text-foreground"
                >
                  <span>未安装的 Agent（{uninstalledAgents.length}）</span>
                  <ChevronDownIcon
                    className={`size-4 transition-transform ${showUninstalledInSheet ? "rotate-180" : ""}`}
                  />
                </button>
                {showUninstalledInSheet && (
                  <div className="space-y-1 bg-muted/20 p-1">
                    {uninstalledAgents.map((agent) => {
                      const isUserDisabled = editingDisabledAgents.includes(agent.id);
                      return (
                        <div
                          key={agent.id}
                          className="flex items-center justify-between gap-3 px-3.5 py-2.5"
                        >
                          <div className="min-w-0">
                            <p className="text-sm text-muted-foreground">{agent.name}</p>
                            <p className="font-mono text-xs text-muted-foreground/70">
                              {agent.id}
                            </p>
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
                    })}
                  </div>
                )}
              </div>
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
            <SheetDescription>查看或代管该用户的 SSH 公钥。</SheetDescription>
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
              className="space-y-3 rounded-lg border p-3.5"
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
              <div className="space-y-1">
                {(selectedUserKeysData?.sshKeys ?? []).map((k) => (
                  <div
                    key={k.id}
                    className="flex items-center justify-between gap-2 px-3.5 py-2.5"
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
                      className="size-8 shrink-0 text-muted-foreground hover:text-destructive"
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
          if (!open) {
            setResetPwUser(null);
            resetPwForm.reset();
          }
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>
              重置密码 — {resetPwUser?.displayUsername ?? resetPwUser?.username}
            </DialogTitle>
            <DialogDescription>输入新密码后将立即生效。</DialogDescription>
          </DialogHeader>
          <form
            onSubmit={resetPwForm.handleSubmit((v) => {
              if (resetPwUser) {
                resetPasswordMutation.mutate({
                  userId: resetPwUser.id,
                  password: v.password,
                });
              }
            })}
            className="space-y-4"
            noValidate
          >
            <div className="space-y-1.5">
              <Label htmlFor="reset-password-input">新密码</Label>
              <Input
                id="reset-password-input"
                type="password"
                placeholder="至少 8 位"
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
                {resetPasswordMutation.isPending && <Loader2Icon className="size-4 animate-spin" />}
                确认重置
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Delete User Confirmation */}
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
              确定要永久删除账号「{deleteUser?.displayUsername ?? deleteUser?.username}」吗？该操作不可恢复。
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
