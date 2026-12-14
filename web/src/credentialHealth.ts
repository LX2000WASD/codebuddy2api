import { t, type MessageKey } from "./i18n";

const causeKeys: Record<string, MessageKey> = {
  restriction: "cred.cause.restriction",
  channel: "cred.cause.channel",
  access_denied: "cred.cause.access_denied",
  shared_outage: "cred.cause.shared_outage",
  queue_full: "cred.cause.queue_full",
  model_busy: "cred.cause.model_busy",
  rate_limit: "cred.cause.rate_limit",
  quota: "cred.cause.quota",
  auth: "cred.cause.auth",
  model: "cred.cause.model",
  request: "cred.cause.request",
  server: "cred.cause.server",
};

// A status (especially 403) alone does not establish an account restriction.
export function healthCauseLabel(cause: unknown) {
  return t(
    typeof cause === "string" && Object.hasOwn(causeKeys, cause)
      ? causeKeys[cause]
      : "cred.cause.unknown",
  );
}

type Account = Record<string, unknown>;

// The inventory exposes fail_until and cooldowns, diagnostics nests the breaker
// under cooldown and calls its per-model entries model_cooldowns.
export function authDeadline(row: Account): number | null {
  const until =
    row.fail_until ?? row.cooldown_until ?? (row.cooldown as Account | null)?.fail_until;
  return typeof until === "number" && Number.isFinite(until) ? until : null;
}

export function activeModelCooldown(item: unknown, now: number): item is Account {
  if (!item || typeof item !== "object") return false;
  const { until, remaining_seconds: left } = item as Account;
  return typeof until === "number" ? until > now : typeof left === "number" && left > 0;
}

// A server health verdict describes authentication, not whether a request for
// any particular model can be routed. More specific blocking facts win even if
// the server's summary field still says "ready".
export function credentialState(row: Account, now = Date.now() / 1000) {
  const health = row.health;
  if (row.restricted === true || health === "restricted") return "restricted";
  if (row.auto_disabled === true || health === "auto_disabled") return "autoDisabled";
  if (row.enabled === false || health === "disabled") return "disabled";
  const until = authDeadline(row);
  if (until !== null ? until > now : health === "circuit_open") return "circuit";
  if (row.token_expired === true || health === "expired") return "expired";
  if (row.auth_broken === true || health === "error") return "error";
  if (typeof row.sync_error === "string" && row.sync_error.trim()) return "syncError";
  const cooldowns = row.cooldowns ?? row.model_cooldowns;
  if (Array.isArray(cooldowns) && cooldowns.some((item) => activeModelCooldown(item, now)))
    return "cooldown";
  if (row.paused === true) return "paused";
  if (row.catalog_ready === false) return row.sync_pending === true ? "syncing" : "noCatalog";
  if (row.enabled !== true || health !== "ready") return "unknown";
  return "ready";
}

export function credentialHealthLabel(row: Account): string {
  return t(`cred.health.${credentialState(row)}`);
}

export function needsAttention(row: Account): boolean {
  return credentialState(row) !== "ready";
}
