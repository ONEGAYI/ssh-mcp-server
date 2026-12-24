import { z } from "zod";
import { globalDefaults, globalPatchSchema } from "./inline-wait.js";
import { policyPatchSchema, resolvePolicy } from "./policy.js";
import { profileSchema, sessionStartDefaults, sessionStartSchema } from "./workspace.js";

// The first answer is a menu, not a dump of every field or the user's settings.
export const categories = {
  global: ["全局偏好", "命令等待时间、默认连接库"],
  connections: ["服务器连接", "连接名称、用途、地址与认证方式"],
  workspace: ["项目与绑定", "宿主、目录范围、Python 与项目身份"],
  search: ["搜索", "忽略规则、隐藏文件和扫描预算"],
  storage: ["存储与清理", "本机配额、日志、传输与结果保留期"],
  session: ["会话上下文", "远端规则、技能目录、读取时间与大小"],
  wake: ["通知与唤醒", "任务完成提醒与本人授权"],
  maintenance: ["维护与迁移", "维护周期、处理上限、迁移与解绑"],
} as const;
export type Category = keyof typeof categories;
export const categoryIds = Object.keys(categories) as [Category, ...Category[]];

const labels = {
  global: { inlineWaitMs: "命令启动后等首屏的毫秒数，0 直接后台" },
  limits: { localWorkspaceBytes: "本机工作区配额（字节）", remoteWorkspaceBytes: "远端工作区配额（字节）" },
  retention: {
    confirmedTaskLogMs: "已确认任务日志", confirmedResultMs: "已确认结果", unconfirmedResultMs: "未确认结果",
    unknownRecordMs: "未知状态记录", interruptedTransferDataMs: "中断传输临时数据", readTokenMs: "读取凭据有效期",
  },
  search: {
    respectGitignore: "遵循 .gitignore", includeHidden: "包含隐藏文件", scanBudgetBytes: "每页扫描字节数",
    timeBudgetMs: "每页扫描时间（毫秒）", pageSizeBytes: "每页返回字节数",
  },
  maintenance: { intervalMs: "在线维护间隔（毫秒）", maxItemsPerRun: "单次处理项数", timeBudgetMs: "单次耗时上限（毫秒）" },
  sessionStart: { enabled: "读取远端规则和技能目录", timeoutMs: "整批读取时限（毫秒）", maxBytes: "总字节上限，0 不限" },
};

type Preference = {
  key: string; label: string; category: Category; effect: string; default: unknown; schema: z.ZodType;
};
function group(category: Category, prefix: string, names: Record<string, string>, defaults: Record<string, unknown>,
  fields: z.ZodRawShape, effect: string): Preference[] {
  return Object.entries(names).map(([field, label]) => ({
    key: prefix + field, category, label, default: defaults[field], schema: fields[field] as z.ZodType, effect,
  }));
}

// Evaluate defaults in plugin mode, including respectGitignore=true. Constraints
// come from the write validators, not the more permissive legacy read schema.
const policy = resolvePolicy(undefined, "plugin");
const preferences = [
  ...group("global", "", labels.global, globalDefaults, globalPatchSchema.shape, "双端下次自动启动命令"),
  ...group("workspace", "", { pythonPath: "远端 Python 绝对路径", directoryScope: "文件访问范围，扩大须明确授权" },
    { pythonPath: profileSchema.shape.pythonPath.parse(undefined), directoryScope: "restricted" },
    profileSchema.shape, "重新加载绑定"),
  ...group("search", "policy.search.", labels.search, policy.search, policyPatchSchema.shape.search.unwrap().shape, "下次搜索"),
  ...group("storage", "policy.limits.", labels.limits, policy.limits, policyPatchSchema.shape.limits.unwrap().shape, "下次配额检查"),
  ...group("storage", "policy.retention.", labels.retention, policy.retention, policyPatchSchema.shape.retention.unwrap().shape,
    "维护按当前毫秒数判断，可能延长旧记录保留期；已有绑定不能缩短，含恢复默认"),
  ...group("maintenance", "policy.maintenance.", labels.maintenance, policy.maintenance,
    policyPatchSchema.shape.maintenance.unwrap().shape, "下次维护"),
  ...group("session", "sessionStart.", labels.sessionStart, sessionStartDefaults, sessionStartSchema.shape, "下次新会话"),
];

// Only these exact leaf paths can be reset. Identity, client membership and
// user-only permissions never become writable through a generic JSON path.
export function canReset(key: string, scope: "global" | "binding") {
  return preferences.some(p => p.key === key && (p.category === "global") === (scope === "global"));
}

// These legacy profile leaves round-trip, but are not read by the remote executor.
const storageNotes = new Map([
  ["policy.limits.remoteWorkspaceBytes", "仅保存；远端配额由远端 ledger/policy.json 的 spaceLimitBytes 决定"],
  ["policy.retention.readTokenMs", "仅保存；远端读取凭据有效期固定为 3 天"],
  ["policy.search.pageSizeBytes", "仅保存；远端结果页上限固定为 64 KiB"],
]);

export function storedOnlySettings(changed?: string[]) {
  const storedOnly = [...storageNotes.keys()].filter(key => !changed || changed.includes(key));
  return storedOnly.length ? { storedOnly } : {};
}

function describe({ category, schema, ...row }: Preference) {
  const { $schema, description, ...constraints } = z.toJSONSchema(schema, { io: "input" });
  const global = category === "global";
  const note = storageNotes.get(row.key);
  return { ...row, support: note ? "stored_only" : "runtime", effect: note ?? row.effect, constraints, scope: global ? "global" : "binding",
    inspect: global ? "inspect_global" : "inspect", update: global ? "update_global" : "update",
    reset: global ? "reset_global" : "reset" };
}

const targets = {
  workspaceId: "工作区标识", bindingName: "绑定名称", localRoot: "当前项目", remoteRoot: "远端工程目录",
  localStateDir: "本机状态目录", remoteStateDir: "远端状态目录",
};
const connection = {
  sshConfigFile: "连接库", connectionName: "连接名称", host: "主机", port: "端口", username: "用户名",
  privateKey: "私钥路径", sshAgent: "SSH agent",
};

export function settingsCatalog(host: "codex" | "zcode", category?: Category) {
  if (!category) return { status: "catalog", categories: categoryIds.map(id => ({
    id, title: categories[id][0], summary: categories[id][1],
  })) };
  const items: object[] = preferences.filter(row => row.category === category).map(describe);
  if (category === "workspace" || category === "connections") {
    for (const [key, label] of Object.entries(category === "workspace" ? targets : connection)) {
      items.push({ key, label, scope: "binding", access: "创建时确定；变更目标用新绑定，不就地改身份" });
    }
  }
  if (category === "workspace") items.push({ key: "clients", label: "启用的宿主", scope: "binding", default: [host],
    inspect: "inspect", update: "update", access: "明确确认后传完整列表；恢复为本宿主也须确认移除其他宿主" });
  if (category === "global") items.push({ key: "defaultLibrary", label: "默认连接库路径", scope: "global",
    access: "set-default-config.mjs：--show、指定路径或 --reset；仅影响以后接入" });
  if (category === "connections") items.push({ key: "description", label: "连接用途", scope: "library",
    access: "list_connections 查询；manage-connections.mjs 预览后确认" });
  if (category === "wake") items.push(host === "codex"
    ? { key: "codexWake", label: "完成后主动提醒", scope: "binding", default: false, access: "inspect 查看；仅本人用 CLI 授权或关闭" }
    : { key: "sessions.write", label: "空闲会话提醒", scope: "host", access: "由本人在 ZCode 审阅扩展权限" });
  if (category === "maintenance") items.push(
    { key: "codexIntegration", label: "旧项目迁移与回退", scope: "binding", access: "migrate_codex / migrate_zcode 先预览再确认" },
    { key: "remove", label: "解绑", scope: "binding", access: "明确授权并处理完未确认工作后才能移除" });
  return { status: "catalog", category, title: categories[category][0], items };
}
