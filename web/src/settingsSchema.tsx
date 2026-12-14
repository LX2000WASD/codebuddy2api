import { useSyncExternalStore } from "react";
import { t, type MessageKey } from "./i18n";

// The API owns types, choices, bounds and locks. This index controls presentation only.
export const GROUPS = [
  "access",
  "accounts",
  "request",
  "limits",
  "models",
  "storage",
  "alerts",
  "other",
] as const;
export type GroupKey = (typeof GROUPS)[number];
export type Risk = "p0" | "p1" | "p2";
export type Unit = "bytes" | "seconds" | "days";
export type SettingMeta = {
  group: GroupKey;
  section?: Extract<MessageKey, `cfg.section.${string}`>;
  risk: Risk;
  unit?: Unit;
  aliases?: string[];
  /** Still editable while the parent is off: users can prepare both in one batch. */
  requires?: string;
  retired?: boolean;
};

export const RISK_LABEL: Record<Risk, MessageKey> = {
  p0: "cfg.highRisk",
  p1: "cfg.scheduling",
  p2: "cfg.routine",
};
export const RISK_TONE: Record<Risk, "bad" | "warn" | "neutral"> = {
  p0: "bad",
  p1: "warn",
  p2: "neutral",
};

export const CONFIRM_PHRASE = "修改线上配置";
export const RESTART_COMMAND = "docker compose restart";
export const RESTART_HINT = "cfg.restartHint";

// Model guards have one writer, even when discovered through settings search.
export const MANAGED_ELSEWHERE: Record<string, { href: string; label: MessageKey }> = {
  model_guard: { href: "/dashboard/routing", label: "cfg.manageModels" },
  model_capability_guard: { href: "/dashboard/routing", label: "cfg.manageModels" },
};

const section =
  (group: GroupKey, section: SettingMeta["section"]) =>
  (risk: Risk, options?: Omit<SettingMeta, "group" | "section" | "risk">): SettingMeta => ({
    group,
    section,
    risk,
    ...options,
  });

const listen = section("access", "cfg.section.listen");
const trust = section("access", "cfg.section.trust");
const paths = section("access", "cfg.section.paths");
const consoleSettings = section("access", "cfg.section.console");
const scheduling = section("accounts", "cfg.section.scheduling");
const cooldown = section("accounts", "cfg.section.cooldown");
const probing = section("accounts", "cfg.section.probing");
const credits = section("accounts", "cfg.section.credits");
const runtime = section("accounts", "cfg.section.runtime");
const content = section("request", "cfg.section.content");
const stream = section("request", "cfg.section.stream");
const retry = section("request", "cfg.section.retry");
const concurrency = section("limits", "cfg.section.concurrency");
const timeout = section("limits", "cfg.section.timeout");
const catalog = section("models", "cfg.section.catalog");
const pricing = section("models", "cfg.section.pricing");
const audit = section("storage", "cfg.section.audit");
const backup = section("storage", "cfg.section.backup");
const media = section("storage", "cfg.section.media");
const alerts = section("alerts", "cfg.section.alerts");
const delivery = section("alerts", "cfg.section.delivery");

export const SETTINGS_META: Record<string, SettingMeta> = {
  host: listen("p1", { aliases: ["bind", "监听", "地址"] }),
  port: listen("p0", { aliases: ["端口", "listen"] }),
  admin_allowed_origins: trust("p2", { aliases: ["cors", "跨域", "来源"] }),
  trusted_proxies: trust("p0", { aliases: ["代理", "proxy", "xff", "ip"] }),
  health_service_name: trust("p2", { aliases: ["健康检查", "health"] }),
  skip_check: trust("p2", { aliases: ["预检", "check"] }),
  api_key: paths("p2", { aliases: ["密钥", "key", "token"] }),
  auth_file: paths("p2", { aliases: ["凭证", "凭据", "credential"] }),
  auth_dir: paths("p2", { aliases: ["凭证", "凭据", "credential"] }),
  import_dir: paths("p2", { aliases: ["导入", "import"] }),
  language: consoleSettings("p2", { aliases: ["语言", "locale"] }),
  update_mirror: consoleSettings("p2", { aliases: ["代理", "下载", "github"] }),

  routing_scheduler: scheduling("p1", { aliases: ["路由", "选号"] }),
  account_pause: scheduling("p1", { aliases: ["暂停", "pause"] }),
  housekeep_concurrency: scheduling("p2", { aliases: ["并发", "维护"] }),
  maintenance_account_gap_s: scheduling("p2", { unit: "seconds", aliases: ["保号", "维护"] }),
  model_soft_cooldown: cooldown("p1", { aliases: ["冷却", "429"] }),
  model_cooldown_s: cooldown("p1", { unit: "seconds", requires: "model_soft_cooldown" }),
  model_cooldown_max_s: cooldown("p1", { unit: "seconds", requires: "model_soft_cooldown" }),
  model_cooldown_no_stack: cooldown("p1", { requires: "model_soft_cooldown" }),
  auth_fail_threshold: cooldown("p1", { aliases: ["熔断", "401", "403", "认证失败"] }),
  auth_disable_seconds: cooldown("p1", { unit: "seconds", aliases: ["熔断", "禁用"] }),
  transport_fail_threshold: cooldown("p1", { aliases: ["传输", "出池"] }),
  transport_penalty_seconds: cooldown("p1", { unit: "seconds", aliases: ["传输", "出池"] }),
  request_illegal_cooldown_s: cooldown("p1", { unit: "seconds", aliases: ["11140", "403"] }),
  restricted_probe: probing("p1", { aliases: ["11140", "受限", "探活"] }),
  restricted_probe_interval_s: probing("p1", {
    unit: "seconds",
    requires: "restricted_probe",
    aliases: ["11140", "受限", "探活", "间隔"],
  }),
  credit_floor: credits("p1", { aliases: ["积分", "余额", "保底"] }),
  credit_floor_cost_alpha: credits("p2", { aliases: ["积分", "扣费", "ema"] }),
  credit_floor_cost_ttl_s: credits("p2", { unit: "seconds", aliases: ["积分", "扣费"] }),
  expiring_credit_window_s: credits("p2", { unit: "seconds", aliases: ["积分", "过期"] }),
  expiring_credit_weight: credits("p1", { requires: "expiring_credit_window_s" }),
  cred_cooldown: runtime("p2", { unit: "seconds", aliases: ["熔断", "运行时"] }),
  model_cooldown: runtime("p2", { unit: "seconds", aliases: ["冷却", "运行时"] }),
  model_cooldown_max: runtime("p2", { unit: "seconds", aliases: ["冷却", "运行时"] }),
  sticky_ttl: runtime("p2", { unit: "seconds", aliases: ["黏绑", "运行时"] }),
  auto_accept_buddy: runtime("p2", { aliases: ["领猫", "启动"] }),

  desensitize: content("p0", { aliases: ["脱敏", "隐私", "prompt"] }),
  identity_normalize: content("p2", { aliases: ["身份", "11128", "渠道"] }),
  prompt_mode: content("p2", { aliases: ["系统提示词"] }),
  no_compact: content("p0", { aliases: ["压缩", "token", "费用"] }),
  max_images: content("p2", { aliases: ["图片"] }),
  image_policy: content("p0", { aliases: ["图片"] }),
  max_request_bytes: content("p0", { unit: "bytes", aliases: ["请求体", "大小"] }),
  stream_tools: stream("p2"),
  coalesce_reasoning: stream("p2", { aliases: ["思考", "流式"] }),
  thinking_pin_models: stream("p2", { aliases: ["思考", "模型"] }),
  request_context_mode: stream("p0", { aliases: ["上下文"] }),
  responses_projection_mode: stream("p0", { aliases: ["投影"] }),
  responses_projection_max_bytes: stream("p2", { unit: "bytes", aliases: ["投影"] }),
  stream_mode: stream("p0"),
  prompt_cache_key_enabled: retry("p0", { aliases: ["缓存", "费用"] }),
  failover_max: retry("p0", { aliases: ["重放", "重试"] }),
  retry_write_timeout: retry("p0", { requires: "failover_max", aliases: ["重放", "超时"] }),

  max_concurrent: concurrency("p0", { aliases: ["并发", "concurrency", "inflight", "限流"] }),
  max_inflight_per_account: concurrency("p1", { aliases: ["并发", "账号"] }),
  max_inflight_per_account_cn: concurrency("p1", { aliases: ["并发", "账号", "国内", "CN"] }),
  max_inflight_per_account_intl: concurrency("p1", { aliases: ["并发", "账号", "国际", "Intl"] }),
  read_timeout: timeout("p1", { unit: "seconds", aliases: ["读取"] }),
  ttfb_timeout: timeout("p1", { unit: "seconds", aliases: ["首字节"] }),
  stream_idle_timeout: timeout("p1", { unit: "seconds", aliases: ["空闲"] }),
  write_timeout: timeout("p1", { unit: "seconds", aliases: ["写入"] }),
  upstream_keepalive: timeout("p2", { aliases: ["连接", "复用"] }),

  model_guard: catalog("p0", { aliases: ["守卫", "拦截", "模型"] }),
  model_capability_guard: catalog("p0", { aliases: ["守卫", "能力"] }),
  model_catalog_ttl: catalog("p2", { unit: "seconds", aliases: ["目录", "缓存"] }),
  catalog_probe_mode: catalog("p2", { aliases: ["目录", "探测"] }),
  credit_price_cny: pricing("p2", { aliases: ["积分", "单价", "人民币"] }),
  credit_price_usd: pricing("p2", { aliases: ["积分", "单价", "美元"] }),
  usd_rate: pricing("p2", { aliases: ["汇率"] }),

  audit_max_bytes: audit("p2", { unit: "bytes", aliases: ["审计", "预算", "磁盘"] }),
  audit_retention_days: audit("p0", { unit: "days", aliases: ["审计", "保留", "过期", "删除"] }),
  audit_diagnostic_bytes: audit("p2", { unit: "bytes", aliases: ["诊断"] }),
  backup_auto: backup("p2"),
  backup_interval_hours: backup("p2", { requires: "backup_auto" }),
  backup_keep: backup("p2", { requires: "backup_auto" }),
  media_public_base_url: media("p2"),
  media_max_total_mb: media("p2"),
  media_ttl_hours: media("p2"),

  alert_enabled: alerts("p2"),
  alert_credits_expiry_days: alerts("p2", { unit: "days", aliases: ["积分", "到期", "提醒"] }),
  alert_history_limit: alerts("p2", { aliases: ["历史"] }),
  alert_evaluator_interval_seconds: alerts("p2", { unit: "seconds", aliases: ["评估", "周期"] }),
  alert_throttle_seconds: alerts("p2", { unit: "seconds", aliases: ["去重", "节流"] }),
  alert_timeout_seconds: delivery("p2", { unit: "seconds", requires: "alert_enabled" }),
  alert_retry_count: delivery("p2", { requires: "alert_enabled" }),
  // Stored for compatibility but have no runtime consumer.
  alert_credits_burn_days: alerts("p2", { retired: true }),
  stats_tokens_rate_ttfb_ms: alerts("p2", { retired: true }),
};

export function metaFor(key: string): SettingMeta {
  return Object.hasOwn(SETTINGS_META, key) ? SETTINGS_META[key]! : { group: "other", risk: "p2" };
}

export function isRetired(key: string): boolean {
  return SETTINGS_META[key]?.retired === true;
}

export function humanValue(unit: Unit | undefined, value: unknown): string | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  if (unit === "bytes") {
    const units = ["B", "KiB", "MiB", "GiB", "TiB"];
    let size = value;
    let index = 0;
    while (size >= 1024 && index < units.length - 1) {
      size /= 1024;
      index += 1;
    }
    return `${index === 0 ? size : Number(size.toFixed(size >= 100 ? 0 : 1))} ${units[index]}`;
  }
  if (unit === "seconds") {
    if (value % 86400 === 0) return t("cfg.days", { n: value / 86400 });
    if (value % 3600 === 0) return t("cfg.hours", { n: value / 3600 });
    if (value % 60 === 0) return t("cfg.minutes", { n: value / 60 });
    if (value < 1) return t("cfg.seconds", { n: value });
  }
  return unit === "days" ? t("cfg.days", { n: value }) : null;
}

// A higher-priority startup source continues to override the saved value after a restart.
export function pendingRestart(
  items: { key: string; mode: string; value: unknown; stored: unknown; locked?: boolean }[],
): string[] {
  return items
    .filter(
      (item) =>
        item.mode === "restart" &&
        !item.locked &&
        item.stored != null &&
        item.stored !== item.value,
    )
    .map((item) => item.key);
}

let pendingKeys: string[] = [];
const pendingListeners = new Set<() => void>();

function subscribePending(listener: () => void) {
  pendingListeners.add(listener);
  return () => {
    pendingListeners.delete(listener);
  };
}

function readPending() {
  return pendingKeys;
}

export function publishPendingRestart(keys: string[]) {
  if (keys.length === pendingKeys.length && keys.every((key, i) => key === pendingKeys[i])) return;
  pendingKeys = keys;
  for (const listener of pendingListeners) listener();
}

export function usePendingRestart(): string[] {
  return useSyncExternalStore(subscribePending, readPending, readPending);
}
