import axios from "axios";
import { installPublicDemoAdapter } from "./publicDemo";
import { create } from "zustand";
import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";

export type RecordValue = Record<string, unknown>;
export type Session = { authenticated: boolean; csrf_token: string | null; bootstrap?: boolean };
type AuthState = {
  status: "checking" | "authenticated" | "anonymous" | "error";
  csrf: string | null;
  bootstrap: boolean;
  error: string | null;
};
export const useSession = create<AuthState>(() => ({
  status: "checking",
  csrf: null,
  bootstrap: false,
  error: null,
}));
export const api = axios.create({ baseURL: "/admin", withCredentials: true, timeout: 20000 });
installPublicDemoAdapter(api);
function invalidateForWrite(
  { method, url }: { method?: string; url?: string },
  completed: boolean,
) {
  if (!method || method === "get" || method === "head") return;
  if (url === "/session") {
    clearSnapshots();
    return;
  }
  // Evict cached data immediately, but only interrupt live readers once the
  // write commits. Otherwise their replacement GET can race the same write.
  snapshots.clear();
  if (completed) {
    for (const [key, entry] of inflight) abortShared(key, entry, writeCancellation);
  }
}
api.interceptors.request.use((config) => {
  invalidateForWrite(config, false);
  const csrf = useSession.getState().csrf;
  if (csrf) config.headers.set("X-CSRF-Token", csrf);
  return config;
});
api.interceptors.response.use(
  (response) => {
    invalidateForWrite(response.config, true);
    return response;
  },
  (error: unknown) => {
    if (axios.isAxiosError(error) && error.response?.status === 401) {
      useSession.setState({ status: "anonymous", csrf: null, bootstrap: false, error: null });
    }
    return Promise.reject(error);
  },
);
export function object(value: unknown, context = "响应"): RecordValue {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error(`${context}格式不符合接口契约`);
  return value as RecordValue;
}
export function list(value: unknown, context = "列表"): RecordValue[] {
  if (!Array.isArray(value)) throw new Error(`${context}缺失或格式错误`);
  return value.map((item) => object(item, context));
}
export function text(value: unknown): string {
  if (value === undefined || value === null) return "—";
  if (typeof value === "object") return JSON.stringify(value);
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint")
    return `${value}`;
  return "—";
}
export function number(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
export function metric(value: unknown): string {
  const n = number(value);
  return n === null ? "—" : new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 }).format(n);
}
// Axis-scale abbreviation: 1234 → 1.2K, 429669080 → 429.7M; exact values stay in tooltips.
export function compact(value: unknown): string {
  const n = number(value);
  if (n === null) return "—";
  const abs = Math.abs(n);
  if (abs >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
  if (abs >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (abs >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  return new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 }).format(n);
}
/** HTTP status of a failed request, or null when the failure never reached the server. */
export function statusOf(error: unknown): number | null {
  return axios.isAxiosError(error) ? (error.response?.status ?? null) : null;
}
export function errorMessage(error: unknown): string {
  if (axios.isAxiosError(error)) {
    const bodyData: unknown = error.response?.data;
    const serverMessage =
      bodyData &&
      typeof bodyData === "object" &&
      "error" in bodyData &&
      bodyData.error &&
      typeof bodyData.error === "object" &&
      "message" in bodyData.error &&
      typeof bodyData.error.message === "string"
        ? bodyData.error.message
        : null;
    if (error.response?.status === 409) {
      if (serverMessage?.includes("凭证")) return serverMessage;
      const body: unknown = error.response.data;
      if (
        body &&
        typeof body === "object" &&
        "detail" in body &&
        body.detail &&
        typeof body.detail === "object" &&
        "models" in body.detail
      ) {
        const models = body.detail.models;
        return `凭证仍被模型规则引用，请先解除绑定：${Array.isArray(models) ? models.map(text).join("、") : text(models)}`;
      }
      return "保存冲突：配置已被其他操作更新。请关闭编辑并刷新后重新修改。";
    }
    if (error.response?.status === 401) return "会话已失效，请重新登录。";
    if (error.response?.status === 403)
      return serverMessage ?? "操作被拒绝：请检查管理锁定或重新登录刷新 CSRF。";
    if (serverMessage) return serverMessage;
    const data: unknown = error.response?.data;
    if (data && typeof data === "object" && "detail" in data) {
      const detail: unknown = data.detail;
      if (typeof detail === "string") return detail;
      if (
        detail &&
        typeof detail === "object" &&
        "message" in detail &&
        typeof detail.message === "string"
      )
        return detail.message;
      if (detail && typeof detail === "object" && "error" in detail) {
        const nested: unknown = detail.error;
        if (
          nested &&
          typeof nested === "object" &&
          "message" in nested &&
          typeof nested.message === "string"
        )
          return nested.message;
      }
    }
    return error.response
      ? `请求失败（HTTP ${error.response.status}），请检查服务状态。`
      : "无法连接管理 API，请检查网络或服务状态后重试。";
  }
  return error instanceof Error ? error.message : "操作失败，请重试。";
}
export async function establishSession(credentials?: {
  username: string;
  password: string;
  remember: boolean;
}) {
  try {
    const response =
      credentials === undefined
        ? await api.get<unknown>("/session")
        : await api.post<unknown>("/session", credentials);
    const data = object(response.data, "会话");
    if (data.authenticated === false) {
      useSession.setState({ status: "anonymous", csrf: null, bootstrap: false, error: null });
      return;
    }
    if (data.authenticated !== true || typeof data.csrf_token !== "string" || !data.csrf_token)
      throw new Error("会话响应缺少认证状态或 CSRF token");
    useSession.setState({
      status: "authenticated",
      csrf: data.csrf_token,
      bootstrap: data.bootstrap === true,
      error: null,
    });
  } catch (error) {
    if (axios.isAxiosError(error) && error.response?.status === 401) {
      useSession.setState({ status: "anonymous", csrf: null, bootstrap: false, error: null });
      if (credentials !== undefined) throw new Error("用户名或密码错误");
      return;
    }
    useSession.setState({
      status: "error",
      csrf: null,
      bootstrap: false,
      error: errorMessage(error),
    });
    if (credentials !== undefined) throw error;
  }
}
/**
 * Shared read-through snapshot layer.
 *
 * Every page used to own its GET: switching Models → Credentials → Models fetched
 * /models and /credentials again each time, even when the data was one second old.
 * This layer keys a snapshot by request path and reuses it for TTL_MS.
 *
 * Three rules keep it honest:
 *   1. Only GETs are cached. Every mutating verb invalidates the whole cache,
 *      so "batch-disable a model, go back to the list"
 *      can never show the pre-write snapshot.
 *   2. reload() always bypasses the TTL — every explicit refresh button is a
 *      forced fetch, never a cache hit.
 *   3. TTL_MS is deliberately small (5 s). A longer window would make the refresh
 *      button look broken rather than fast.
 */
export const SNAPSHOT_TTL_MS = 5000;
type Snapshot = { data: unknown; fetchedAt: number };
const snapshots = new Map<string, Snapshot>();

/**
 * One shared GET, with the callers that currently care about it.
 *
 * `controller` belongs to the *request*, never to a caller: two components asking for
 * the same key share one promise, so letting either one's unmount abort it would
 * reject the request the other caller is still waiting on. React StrictMode mounts,
 * cleans up and remounts every effect, which made that failure routine — the first
 * pass aborted the request the second pass had already joined, and the page rendered
 * "cannot reach the admin API" with the data one tick away.
 *
 * `refs` is what decides when the request really dies: the last caller releasing it
 * aborts the request, so an abandoned fetch never holds a connection open.
 */
type InflightEntry = {
  promise: Promise<unknown>;
  controller: AbortController;
  refs: number;
  /** Pending "nobody wants this any more" check, cancelled by a re-acquiring caller. */
  disposal?: number;
};
const inflight = new Map<string, InflightEntry>();

// Only a committed write can ask a mounted reader to replace an interrupted
// initial load. A session reset revokes even notifications already queued.
let writeCancellation = new axios.CanceledError();

export function interruptedByWrite(error: unknown) {
  return error === writeCancellation;
}

function abortShared(key: string, entry: InflightEntry, reason = new axios.CanceledError()) {
  inflight.delete(key);
  window.clearTimeout(entry.disposal);
  entry.controller.abort(reason);
}

/** Drop snapshots and retire matching reads before a new caller can join them. */
export function invalidateSnapshots(prefix?: string) {
  if (prefix === undefined) snapshots.clear();
  else {
    for (const key of snapshots.keys()) {
      if (key.startsWith(prefix)) snapshots.delete(key);
    }
  }
  for (const [key, entry] of inflight) {
    if (prefix === undefined || key.startsWith(prefix)) abortShared(key, entry);
  }
}

export function clearSnapshots() {
  writeCancellation = new axios.CanceledError();
  invalidateSnapshots();
}

/**
 * Freshness of a cached key in epoch ms, or null when it was never fetched.
 * Pages render "updated N seconds ago" from this instead of guessing.
 */
export function snapshotAge(key: string): { fetchedAt: number; ageMs: number } | null {
  const snapshot = snapshots.get(key);
  return snapshot
    ? { fetchedAt: snapshot.fetchedAt, ageMs: Date.now() - snapshot.fetchedAt }
    : null;
}

/** A fresh snapshot, or null when it is missing or older than ttlMs. */
export function sharedSnapshot(key: string, ttlMs = SNAPSHOT_TTL_MS): Snapshot | null {
  const snapshot = snapshots.get(key);
  if (!snapshot || ttlMs <= 0) return null;
  return Date.now() - snapshot.fetchedAt <= ttlMs ? snapshot : null;
}

export function rememberSnapshot(key: string, data: unknown) {
  snapshots.set(key, { data, fetchedAt: Date.now() });
}

/**
 * Joins (or starts) the shared GET for `key` and returns its promise.
 *
 * Every caller must pair this with `releaseShared(key, promise)` when it stops caring — on
 * unmount, or when a newer request supersedes it. The last release aborts the
 * underlying request after a short grace period, so a StrictMode remount (cleanup
 * then immediate remount) re-joins the same request instead of killing and refetching
 * it, while a genuinely abandoned fetch still gets cleaned up.
 */
export function acquireShared(
  key: string,
  start: (signal: AbortSignal) => Promise<unknown>,
): Promise<unknown> {
  const existing = inflight.get(key);
  if (existing) {
    // A remount that lands inside the grace period cancels the pending disposal:
    // this request is wanted again.
    if (existing.disposal !== undefined) {
      window.clearTimeout(existing.disposal);
      existing.disposal = undefined;
    }
    existing.refs += 1;
    return existing.promise;
  }
  const controller = new AbortController();
  // Adapters may finish after abort, even successfully. Commit exactly once,
  // here at the request boundary, never in an individual consumer's callback.
  const { signal } = controller;
  const promise = start(signal).then(
    (data) => {
      signal.throwIfAborted();
      rememberSnapshot(key, data);
      return data;
    },
    (error: unknown) => {
      // Axios and the fusion client wrap aborts in their own error classes.
      if (interruptedByWrite(signal.reason)) throw writeCancellation;
      throw error;
    },
  );
  const entry: InflightEntry = { promise, controller, refs: 1 };
  inflight.set(key, entry);
  const settled = () => {
    if (inflight.get(key) !== entry) return;
    window.clearTimeout(entry.disposal);
    inflight.delete(key);
  };
  void promise.then(settled, settled);
  return promise;
}

/** A late cleanup must never release the next request for the same key. */
export function releaseShared(key: string, request: Promise<unknown>) {
  const entry = inflight.get(key);
  if (entry?.promise !== request) return;
  entry.refs -= 1;
  if (entry.refs > 0 || entry.disposal !== undefined) return;
  // Grace period, not an immediate abort: React StrictMode unmounts and remounts the
  // same effect synchronously, and aborting here would kill the request the remount
  // is about to re-join (the exact bug this whole layer was rewritten to fix).
  entry.disposal = window.setTimeout(() => {
    if (inflight.get(key) === entry) abortShared(key, entry);
  }, 0);
}

/** True when a shared GET for `key` is already on the wire. */
export function sharedInflight(key: string): Promise<unknown> | null {
  return inflight.get(key)?.promise ?? null;
}

type ResourceState = {
  path: string;
  snapshot: Snapshot | null;
  refreshing: boolean;
  error: string | null;
};

function initialResource(path: string, cache: boolean, ttlMs: number): ResourceState {
  const fresh = sharedSnapshot(path, ttlMs);
  // Only cache:true may paint a stale value while revalidating it.
  const snapshot = fresh ?? (cache ? snapshots.get(path) : null) ?? null;
  return { path, snapshot, refreshing: !fresh, error: null };
}

// A new session means new data: never serve the previous user's snapshot.
useSession.subscribe((state, prev) => {
  if (state.status !== "authenticated" || state.csrf !== prev.csrf) clearSnapshots();
});
export function useResource<T>(
  path: string,
  normalize: (value: unknown) => T,
  options?: { cache?: boolean; ttlMs?: number },
) {
  const cache = options?.cache ?? false;
  const ttlMs = options?.ttlMs ?? SNAPSHOT_TTL_MS;
  const [state, setState] = useState(() => initialResource(path, cache, ttlMs));
  const [revision, setRevision] = useState(0);
  const [interruption, setInterruption] = useState(0);
  const lastRevision = useRef(revision);
  const reload = useCallback(() => setRevision((v) => v + 1), []);
  const onFailure = useEffectEvent((error: unknown) => {
    if (interruptedByWrite(error) && (state.path !== path || !state.snapshot)) {
      // Unlike a manual reload, recovery can reuse another reader's new data.
      setInterruption((value) => value + 1);
      return;
    }
    const cancelled =
      axios.isCancel(error) || (axios.isAxiosError(error) && error.code === "ERR_CANCELED");
    setState((prev) => ({
      ...prev,
      refreshing: false,
      error: cancelled ? null : errorMessage(error),
    }));
  });

  useEffect(() => {
    // A refresh forces this read only, not subsequent path or option changes.
    const force = revision !== lastRevision.current;
    lastRevision.current = revision;
    const fresh = force ? null : sharedSnapshot(path, ttlMs);
    if (fresh) {
      setState((prev) =>
        prev.path === path && prev.snapshot === fresh && !prev.refreshing && !prev.error
          ? prev
          : { path, snapshot: fresh, refreshing: false, error: null },
      );
      return;
    }
    setState((prev) => {
      if (prev.path === path && prev.refreshing) return prev;
      const snapshot = prev.path === path ? prev.snapshot : cache ? snapshots.get(path) : null;
      return { path, snapshot: snapshot ?? null, refreshing: true, error: null };
    });
    let active = true;
    const session = writeCancellation;
    const request = acquireShared(path, (signal) =>
      api.get<unknown>(path, { signal }).then((response) => response.data),
    );
    void request.then(
      () => {
        if (!active) return;
        const snapshot = snapshots.get(path);
        // A write can also evict the committed snapshot between the shared
        // promise settling and this subscriber's continuation running.
        if (!snapshot || session !== writeCancellation) {
          onFailure(session);
          return;
        }
        setState({ path, snapshot, refreshing: false, error: null });
      },
      (error: unknown) => {
        if (active) onFailure(error);
      },
    );
    return () => {
      active = false;
      releaseShared(path, request);
    };
  }, [path, revision, interruption, cache, ttlMs]);

  const current = state.path === path ? state : initialResource(path, cache, ttlMs);
  const { snapshot, refreshing } = current;
  // Parsers are consumer-specific (e.g. the credentials table and sidebar).
  // Re-projecting a snapshot never starts a GET, even with an inline parser.
  const parsed = useMemo(() => {
    if (!snapshot) return { data: null, error: null };
    try {
      return { data: normalize(snapshot.data), error: null };
    } catch (error) {
      return { data: null, error: errorMessage(error) };
    }
  }, [snapshot, normalize]);
  return {
    data: parsed.data,
    loading: refreshing && parsed.data === null,
    refreshing,
    error: refreshing ? null : (current.error ?? parsed.error),
    reload,
  };
}
export type ModelRoute = {
  upstream_id: string;
  weight: number | null;
  enabled: boolean;
  source: "builtin" | "cloud" | "manual";
};
export type ModelRule = {
  id: string;
  public_id: string;
  upstream_id?: string;
  routes?: ModelRoute[];
  custom?: boolean;
  available?: boolean;
  /** Live candidate accounts the backend would route to right now (preview.candidates). */
  available_credentials?: number;
  enabled: boolean;
  keep_original: boolean;
  region: string;
  profile: string;
  credential_ids: string[];
  credits?: unknown;
  credits_by_profile?: unknown;
  credits_override?: Record<string, number>;
  rate_details?: unknown;
  capabilities?: unknown;
  limits?: unknown;
  metadata_by_profile?: unknown;
  media_kinds?: string[];
  media_sources?: string[];
  media_defaults?: string[];
  embedding?: boolean;
  rerank?: boolean;
};
function rateOverride(value: unknown): Record<string, number> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const entries = Object.entries(value as RecordValue).filter(
    (entry): entry is [string, number] => typeof entry[1] === "number" && Number.isFinite(entry[1]),
  );
  return entries.length ? Object.fromEntries(entries) : undefined;
}
export function modelResponse(value: unknown): {
  revision: number;
  models: ModelRule[];
  model_guard?: boolean;
  model_guard_locked?: boolean;
  model_capability_guard?: boolean;
  model_capability_guard_locked?: boolean;
} {
  const data = object(value);
  if (typeof data.revision !== "number") throw new Error("模型响应缺少 revision");
  const models = list(data.models).map((m) => {
    if (
      typeof m.id !== "string" ||
      typeof m.enabled !== "boolean" ||
      typeof m.keep_original !== "boolean" ||
      (m.upstream_id !== undefined && typeof m.upstream_id !== "string") ||
      (m.custom !== undefined && typeof m.custom !== "boolean") ||
      !Array.isArray(m.credential_ids) ||
      !m.credential_ids.every((id) => typeof id === "string")
    )
      throw new Error("模型规则字段不完整");
    return {
      ...m,
      id: m.id,
      public_id: typeof m.public_id === "string" ? m.public_id : m.id,
      upstream_id: typeof m.upstream_id === "string" ? m.upstream_id : m.id,
      custom: m.custom === true,
      available: typeof m.available === "boolean" ? m.available : undefined,
      available_credentials:
        typeof m.available_credentials === "number" && Number.isFinite(m.available_credentials)
          ? m.available_credentials
          : undefined,
      enabled: m.enabled,
      keep_original: m.keep_original,
      region: typeof m.region === "string" ? m.region : "",
      profile: typeof m.profile === "string" ? m.profile : "",
      credential_ids: m.credential_ids as string[],
      routes: Array.isArray(m.routes)
        ? (m.routes.filter(
            (route): route is RecordValue =>
              !!route &&
              typeof route === "object" &&
              !Array.isArray(route) &&
              typeof route.upstream_id === "string" &&
              typeof route.enabled === "boolean" &&
              (route.weight === null || typeof route.weight === "number"),
          ) as ModelRoute[])
        : undefined,
      credits_override: rateOverride(m.credits_override),
    };
  });
  return {
    revision: data.revision,
    models,
    model_guard: typeof data.model_guard === "boolean" ? data.model_guard : undefined,
    model_guard_locked:
      typeof data.model_guard_locked === "boolean" ? data.model_guard_locked : undefined,
    model_capability_guard:
      typeof data.model_capability_guard === "boolean" ? data.model_capability_guard : undefined,
    model_capability_guard_locked:
      typeof data.model_capability_guard_locked === "boolean"
        ? data.model_capability_guard_locked
        : undefined,
  };
}
/**
 * Model lock aggregation from /admin/diagnostic (app/diagnostic.py:93-150). Locks are
 * grouped by (profile, model), so one model can appear several times — the model page
 * ranks them instead of assuming a single entry.
 */
export type ModelLock = {
  profile: string;
  model: string;
  locked_accounts: number;
  account_ids: string[];
  earliest_unlock_at: number | null;
  latest_unlock_at: number | null;
  all_unlock_in_seconds: number | null;
  kind: "rate_limit" | "model_block";
  reason: string;
  /** Backend model blocks are advisory: they describe an upstream outage, not a quota. */
  advisory?: boolean;
};
export type ModelLocks = {
  generated_at: number;
  model_locks: ModelLock[];
};
export function normalizeModelLocks(value: unknown): ModelLocks {
  const data = object(value, "诊断");
  if (!Array.isArray(data.model_locks)) throw new Error("诊断响应缺少 model_locks");
  const locks: ModelLock[] = [];
  for (const raw of data.model_locks) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) continue;
    const row = raw as RecordValue;
    if (typeof row.model !== "string") continue;
    const kind = row.kind === "model_block" ? "model_block" : "rate_limit";
    const ids = Array.isArray(row.account_ids)
      ? row.account_ids.filter((id): id is string => typeof id === "string")
      : [];
    const seconds = number(row.all_unlock_in_seconds);
    locks.push({
      profile: typeof row.profile === "string" ? row.profile : "unknown",
      model: row.model,
      locked_accounts: number(row.locked_accounts) ?? ids.length,
      account_ids: ids,
      earliest_unlock_at: number(row.earliest_unlock_at),
      latest_unlock_at: number(row.latest_unlock_at),
      all_unlock_in_seconds: seconds,
      kind,
      reason: typeof row.reason === "string" ? row.reason : "",
      advisory: row.advisory === true ? true : undefined,
    });
  }
  return { generated_at: number(data.generated_at) ?? 0, model_locks: locks };
}
export type Credential = RecordValue & {
  id: string;
  name: string | null;
  /** Orthogonal to enabled: paused leaves the account in the pool for check-in/travel. */
  paused?: boolean;
};
function healthHistoryResponse(value: unknown) {
  const { items } = object(value);
  if (!Array.isArray(items)) throw new Error("Missing health history");
  return items.map((item: unknown) => {
    const row = object(item);
    const { id, kind, outcome } = row;
    const at = new Date((number(row.started_at) ?? NaN) * 1000);
    if (
      typeof id !== "string" ||
      !id ||
      (kind !== "request" && kind !== "event") ||
      Number.isNaN(at.getTime())
    )
      throw new Error("Invalid health record");
    return {
      id,
      kind,
      at,
      outcome:
        outcome === "success" || outcome === "error" || outcome === "cancelled" ? outcome : null,
      responseState:
        kind === "request" && typeof row.response_state === "string" ? row.response_state : null,
      errorCode: kind === "request" && typeof row.error_code === "string" ? row.error_code : null,
      toolReason:
        kind === "request" && typeof row.tool_reason === "string" ? row.tool_reason : null,
      action: typeof row.action === "string" ? row.action : null,
      model: typeof row.model === "string" ? row.model : null,
      status: number(row.status_code),
      upstreamCode: typeof row.upstream_code === "string" ? row.upstream_code : null,
      cause: typeof row.cause === "string" ? row.cause : null,
      retryAfter: number(row.retry_after),
      tokens: number(row.total_tokens),
      credit: number(row.credit),
    };
  });
}

// Share in-flight reads (including StrictMode remounts), but start a fresh snapshot
// on each visit: a new attempt may have changed the verdict since the last one.
export function useCredentialHistory(id: string) {
  return useResource(
    `/credentials/${encodeURIComponent(id)}/health-history`,
    healthHistoryResponse,
    {
      ttlMs: 0,
    },
  );
}
export type CatalogProfileVersions = {
  accounts: number;
  distinct: number;
  versions: { models: number; accounts: number }[];
};
export type CatalogScan = {
  status: "idle" | "running" | "completed" | "failed";
  total: number;
  completed: number;
  success: number;
  failed: number;
  differences: number;
  started_at: number | null;
  finished_at: number | null;
  error: string | null;
  profiles: Record<string, CatalogProfileVersions>;
  accounts: RecordValue[];
};
export function catalogScanResponse(value: unknown): CatalogScan {
  const data = object(value, "目录扫描");
  const count = (field: string) => {
    const parsed = number(data[field]);
    if (parsed === null || parsed < 0) throw new Error(`目录扫描缺少 ${field}`);
    return parsed;
  };
  const status = data.status;
  if (status !== "idle" && status !== "running" && status !== "completed" && status !== "failed")
    throw new Error("目录扫描状态无效");
  return {
    status,
    total: count("total"),
    completed: count("completed"),
    success: count("success"),
    failed: count("failed"),
    differences: count("differences"),
    started_at: number(data.started_at),
    finished_at: number(data.finished_at),
    error: typeof data.error === "string" && data.error ? data.error : null,
    profiles: parseCatalogProfiles(data.profiles),
    accounts: Array.isArray(data.accounts) ? list(data.accounts, "目录扫描账号") : [],
  };
}
function parseCatalogProfiles(value: unknown): Record<string, CatalogProfileVersions> {
  if (!value || typeof value !== "object") return {};
  const profiles: Record<string, CatalogProfileVersions> = {};
  for (const [name, row] of Object.entries(value as Record<string, unknown>)) {
    const item = object(row, "目录版本");
    profiles[name] = {
      accounts: number(item.accounts) ?? 0,
      distinct: number(item.distinct) ?? 0,
      versions: list(item.versions, "目录版本列表").map((entry) => {
        const version = object(entry, "目录版本条目");
        return { models: number(version.models) ?? 0, accounts: number(version.accounts) ?? 0 };
      }),
    };
  }
  return profiles;
}
export function credentialResponse(value: unknown): Credential[] {
  return list(object(value).credentials, "凭证").map((c) => {
    const id = c.account_key ?? c.id;
    if (typeof id !== "string" || !id) throw new Error("凭证缺少公开 account_key");
    const name = c.name ?? c.filename;
    for (const field of [
      "auto_checkin",
      "auto_travel",
      "auto_daily_chat",
      "auto_growth",
      "travel_supported",
      "trial_supported",
      "daily_chat_supported",
      "paused",
      "growth_supported",
    ])
      if (c[field] !== undefined && typeof c[field] !== "boolean")
        throw new Error("自动任务状态必须为布尔值");
    if (c.restricted !== undefined && typeof c.restricted !== "boolean")
      throw new Error("官方限制状态必须为布尔值");
    for (const field of ["checkin", "travel", "trial", "daily_chat"])
      if (c[field] !== undefined && c[field] !== null) object(c[field], "自动任务结果");
    if (c.growth_auto !== undefined && c.growth_auto !== null)
      object(c.growth_auto, "成长任务开关");
    return { ...c, id, name: typeof name === "string" && !/[\\/]/.test(name) ? name : null };
  });
}
