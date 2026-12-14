"""Store metadata-only SQLite audits with bounded waits; detail eviction preserves aggregates.
ASGI callers must offload synchronous methods; capacity limits cover logical detail storage only.
"""
from __future__ import annotations

import json
import math
import os
from pathlib import Path
import re
import sqlite3
import stat
import threading
import time
import uuid
from typing import Any
from urllib.parse import quote

SCHEMA_VERSION = 5
_CLEANUP_BATCH = 128
_CLEANUP_SECONDS = 0.05
METRICS = ("input_tokens", "output_tokens", "cache_read_tokens", "cache_creation_tokens",
           "reasoning_tokens", "total_tokens", "credit")
_IDENTIFIER = re.compile(r"^[A-Za-z0-9_.:/@-]{1,160}$")
# "://" used to be listed here, which silently discarded every User-Agent containing a
# URL — including the DeepSeek Harness client ("... (+https://...)"), so the audit store
# could not tell that client apart from anything else (measured: 0 rows out of 13,292
# requests in 7 days). A URL is not a secret; the credential-shaped markers below are.
_SECRET = re.compile(r"(?i)(bearer|sk-|cb-|access[_-]?token|refresh[_-]?token|api[_-]?key|eyJ)")

_RESPONSE_STATES = {"success": ("complete", "truncated"), "error": ("partial", "failed"),
                    "cancelled": ("cancelled",)}
_TOOL_ERRORS = ("invalid_tool_identity", "invalid_tool_arguments")
_TOOL_REASONS = frozenset((
    "missing_id", "missing_name", "duplicate_id", "conflicting_id", "conflicting_name",
    "conflicting_index", "ambiguous_fragment", "invalid_shape", "unsupported_function_call",
    "undeclared_name", "missing_calls", "invalid_arguments", "conflicting_arguments", "truncated_call",
))

_HEALTH_STAGES = ("upstream_error", "upstream_sse_error", "upstream_circuit_open")
_HEALTH_CAUSES = ("restriction", "channel", "access_denied", "shared_outage", "queue_full",
                  "model_busy", "rate_limit", "quota", "auth", "model", "request", "server", "unknown")
_HEALTH_ACTIONS = (
    "credential.enabled", "credential.paused", "credential.reset-cooldown", "credential.restricted_probe",
    "credential.refresh", "credential.sync", "credential.checkin", "credential.daily-chat", "credential.trial",
    "credential.travel", "credential.travel-status", "credential.auto_checkin", "credential.auto_travel",
    "credential.auto_daily_chat", "credential.auto_growth", "credential.growth_auto", "credential.growth_auto_all",
)
# A sparse time index narrows failover lookups without duplicating attempts or
# adding a second write. These literals only select candidates, never evidence.
_HAS_FAILURE = " OR ".join(f"""instr(payload, '"{stage}"')""" for stage in _HEALTH_STAGES)
_EVENT_CREDENTIAL = "CASE WHEN json_valid(payload) THEN json_extract(payload,'$.details.credential') END"
_HEALTH_HISTORY_SQL = f"""
    SELECT id,started_at,credential,model,outcome,status_code,NULL AS action,payload
    FROM requests WHERE credential=? AND started_at>=?
    UNION ALL
    SELECT id,started_at,credential,model,outcome,status_code,NULL,payload
    FROM requests INDEXED BY requests_failures
    WHERE started_at>=? AND credential IS NOT ? AND ({_HAS_FAILURE}) AND instr(payload,?)
      AND EXISTS (
        SELECT 1 FROM json_each(CASE WHEN json_valid(payload) THEN payload END,'$.attempts') a
        WHERE a.type='object' AND json_extract(a.value,'$.credential')=?
          AND json_extract(a.value,'$.stage') IN ({','.join('?' for _ in _HEALTH_STAGES)})
      )
    UNION ALL
    SELECT id,started_at,NULL,NULL,NULL,NULL,action,payload
    FROM events WHERE kind IN ('admin','runtime') AND {_EVENT_CREDENTIAL}=? AND started_at>=?
      AND action IN ({','.join('?' for _ in _HEALTH_ACTIONS)})
    ORDER BY started_at DESC,id DESC LIMIT 20
"""

# -- 融合层：延迟分位数与生成速率（tokens/s）的聚合口径 ----------------------
# 固定延迟直方图桶边界（毫秒）：bucket i 覆盖 [edges[i-1], edges[i])，最后一个桶
# 覆盖 [51200, +inf)。分位数在桶内线性插值；该口径随聚合持久化，明细清理不
# 影响结果。桶边界固定，避免热配置改变历史聚合的语义。
LATENCY_EDGES = (100, 200, 400, 800, 1600, 3200, 6400, 12800, 25600, 51200)
BUCKET_COUNT = len(LATENCY_EDGES) + 1
# 生成速率口径：流式请求且首字节延迟 >= 该阈值时，扣除 TTFB 后再计算 tokens/s；
# 更小的 TTFB（如上游缓存命中）说明首字节几乎即达，扣除反而让除数过小，回退
# 为端到端口径。阈值固定，理由同桶边界。
RATE_TTFB_THRESHOLD_MS = 200.0
PERCENTILE_MIN_SAMPLES = 5
# P95 from request details is exact, but the detail rows can be pruned, archived
# or cleared independently of the daily aggregates. Report it whenever the
# retained sample covers at least this share of the aggregate count, and always
# publish the coverage so a shrinking sample stays visible instead of silently
# turning the whole percentile into null over a single missing row.
P95_COVERAGE_FLOOR = 0.99
DIMENSIONS = ("global", "model", "profile", "credential")


def resolve_granularity(days, granularity):
    """Resolve a requested granularity into "hour" or "day".

    The dashboard and the fusion dimension queries must agree on what "auto"
    means, otherwise the same window renders at two different resolutions. The
    contract (docs/fusion-api.md section 4.2) fixes the meaning: a one-day
    window is hourly, every longer window is daily. Both callers go through
    here so the policy has exactly one definition.
    """
    if granularity != "auto":
        return granularity
    return "hour" if int(days) == 1 else "day"


def latency_bucket_index(value):
    """Map a duration in milliseconds to its fixed histogram bucket."""
    if value is None or value < 0:
        return None
    for index, edge in enumerate(LATENCY_EDGES):
        if value < edge:
            return index
    return BUCKET_COUNT - 1


def empty_buckets():
    """A fresh per-bucket latency histogram with zero counts."""
    return [0] * BUCKET_COUNT


def merge_buckets(target, source):
    """Element-wise merge of two latency histograms; unequal shapes keep the wider."""
    if not isinstance(target, list) or not isinstance(source, list):
        return target if isinstance(target, list) else source
    if len(target) < len(source):
        target, source = source, target
    for index, value in enumerate(source):
        if isinstance(value, int):
            target[index] = int(target[index]) + value
    return target


def latency_percentiles(buckets, fractions=(0.5, 0.95, 0.99)):
    """Interpolate P50/P95/P99 from the fixed latency histogram.

    Returns a dict keyed by the fraction; each value is None when the sample
    count is below the confidence floor or the histogram is unusable.
    """
    result = {fraction: None for fraction in fractions}
    if not isinstance(buckets, list) or len(buckets) != BUCKET_COUNT:
        return result
    try:
        counts = [int(value) for value in buckets]
    except (TypeError, ValueError):
        return result
    total = sum(counts)
    if total < PERCENTILE_MIN_SAMPLES:
        return result
    for fraction in fractions:
        target = fraction * total
        cumulative = 0.0
        for index, count in enumerate(counts):
            previous = cumulative
            cumulative += count
            if cumulative < target or count <= 0:
                continue
            low = LATENCY_EDGES[index - 1] if index > 0 else 0
            if index >= len(LATENCY_EDGES):
                # The open-ended tail has no upper edge: report its lower bound.
                result[fraction] = float(low)
                break
            high = LATENCY_EDGES[index]
            position = (target - previous) / count
            result[fraction] = float(low + position * (high - low))
            break
    return result


def stats_view(stats):
    """Project a merged stats payload into the fusion readout (averages, percentiles, rate).

    Sum fields are accumulated by the aggregator; this function derives the
    display values and never invents data for unknown metrics.
    """
    if not isinstance(stats, dict):
        return {}
    view = {key: stats.get(key) for key in ("requests", "success", "error", "cancelled")}
    for key in METRICS:
        view[key] = stats.get(key)
        view[key + "_known"] = stats.get(key + "_known")
    duration_sum = stats.get("duration_ms_sum")
    duration_known = stats.get("duration_ms_known") or 0
    first_sum = stats.get("first_token_ms_sum")
    first_known = stats.get("first_token_ms_known") or 0
    view["duration_avg_ms"] = round(duration_sum / duration_known, 2) if duration_sum and duration_known else None
    view["first_token_avg_ms"] = round(first_sum / first_known, 2) if first_sum and first_known else None
    view["latency_known"] = duration_known
    percentiles = latency_percentiles(stats.get("latency_buckets"))
    view["latency_p50_ms"] = percentiles[0.5]
    view["latency_p95_ms"] = percentiles[0.95]
    view["latency_p99_ms"] = percentiles[0.99]
    # These percentiles are interpolated from the fixed latency histogram, so they
    # survive detail cleanup but are an approximation. The dashboard reports an
    # exact nearest-rank P95 from the detail rows; the label keeps the two
    # definitions distinguishable instead of silently reconciling them.
    view["p95_source"] = "histogram_approx"
    effective = stats.get("effective_ms_sum")
    rate_known = stats.get("tokens_rate_known") or 0
    rate_output = stats.get("tokens_rate_output_sum")
    if isinstance(rate_output, (int, float)) and isinstance(effective, (int, float)) and effective > 0:
        view["tokens_per_s"] = round(rate_output / (effective / 1000.0), 2)
    else:
        view["tokens_per_s"] = None
    view["tokens_per_s_known"] = rate_known
    return view


def safe_label(value: Any, limit: int = 160) -> str | None:
    """Accept identifiers, never free-form diagnostics, headers or bodies."""
    if not isinstance(value, str) or len(value) > limit:
        return None
    if not _IDENTIFIER.fullmatch(value) or _SECRET.search(value):
        return None
    return value



def safe_agent(value: Any) -> str | None:
    """Single-line printable User-Agent snippet; never header-shaped secrets."""
    if not isinstance(value, str):
        return None
    cleaned = " ".join(value.split())[:200]
    if not cleaned or not all(0x20 <= ord(char) <= 0x7E for char in cleaned):
        return None
    return None if _SECRET.search(cleaned) else cleaned


def safe_diagnostic(value: Any, limit: int = 256) -> str | None:
    """Short printable upstream diagnostic text; collapsed to one line and secret-checked."""
    if not isinstance(value, str):
        return None
    cleaned = " ".join(value.split())[:limit]
    if not cleaned or not cleaned.isprintable() or _SECRET.search(cleaned):
        return None
    return cleaned


_UPSTREAM_BODY_LIMIT = 256 * 1024
_JWT = re.compile(r"eyJ[A-Za-z0-9_-]{10,}")


def safe_body(value: Any, limit: int = _UPSTREAM_BODY_LIMIT) -> str | None:
    """Bounded upstream error JSON; redacted upstream, re-checked here for token leakage."""
    if not isinstance(value, str) or not value:
        return None
    if len(value) > limit:
        value = value[:limit] + "...[truncated]"
    if _JWT.search(value):
        return None
    return value


def number(value: Any) -> int | float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    try:
        return value if math.isfinite(value) and 0 <= value <= 1e18 else None
    except OverflowError:
        return None


def safe_tool_reason(value: Any) -> str | None:
    """A tool name or argument can look like a safe identifier; only accept known reasons."""
    return value if isinstance(value, str) and value in _TOOL_REASONS else None


def safe_attempt(value: Any) -> dict:
    if not isinstance(value, dict):
        return {}
    result = {}
    for key in ("stage", "code", "error_code", "model", "upstream_model", "profile",
                "credential", "usage_source", "outcome", "consent_source", "agreement_revision", "conversation_id", "request_id",
                "attempt_id", "upstream_request_id", "session_source", "upstream_code"):
        clean = safe_label(value.get(key))
        if clean is not None:
            result[key] = clean
    if (reason := safe_tool_reason(value.get("tool_reason"))) is not None:
        result["tool_reason"] = reason
    # Tool diagnostics are structural only, never free-form frames or arguments.
    if result.get("code") not in _TOOL_ERRORS and "tool_reason" not in result:
        if (message := safe_diagnostic(value.get("upstream_msg"))) is not None:
            result["upstream_msg"] = message
        if (body := safe_body(value.get("upstream_body"))) is not None:
            result["upstream_body"] = body
    for key in ("status_code", "duration_ms", "attempt", "retry_after", "max_attempts", "total_tokens",
                "attempt_index", "dropped", "merged_runs", "merged_messages"):
        clean = number(value.get(key))
        if clean is not None:
            result[key] = clean
    return result


def terminal_tool_failure(attempts, credential=None) -> dict | None:
    """Only the terminal attempt can explain a generic error, never a recovered generation."""
    if not isinstance(attempts, (list, tuple)) or not attempts:
        return None
    prior = reversed(attempts)
    last = next(prior)
    # The observer appends a local parsing note after the upstream trace.
    if (isinstance(last, dict) and last.get("stage") == "observer"
            and last.get("code") == "bounded_parse_skipped"):
        last = next(prior, None)
    # Local validation may wrap the SSE error in a synthetic 502. No other
    # trailing event is transparent, including retries and overflow markers.
    wrapper = None
    if (isinstance(last, dict) and last.get("stage") == "upstream_http_error"
            and last.get("status_code", 502) == 502 and last.get("error_code") == "invalid_tool_calls"):
        wrapper = last
        last = next(prior, None)
    if (not isinstance(last, dict) or last.get("stage") not in ("upstream_sse", "tool_args_exhausted")
            or last.get("code") not in _TOOL_ERRORS or last.get("outcome") not in (None, "error")
            or (wrapper and last["stage"] != "upstream_sse")):
        return None

    # Legacy SSE entries often lack a credential. The opening dial can veto
    # attribution, but an older dial must never supply a missing failure.
    identity = {"credential": credential}
    for entry in reversed(attempts):
        if not isinstance(entry, dict):
            return None
        stage = entry.get("stage")
        if entry is not last and entry is not wrapper and stage not in ("upstream_http", "upstream_attempt"):
            continue
        for key in ("credential", "attempt_id", "attempt_index"):
            value = entry.get(key)
            if value is not None:
                if identity.get(key) not in (None, value):
                    return None
                identity[key] = value
        if stage == "upstream_attempt":
            break
    return last


def _project_response(payload, target, row):
    """Use the indexed verdict and account even when the legacy JSON lacks them."""
    outcome = row["outcome"]
    state = payload.get("response_state")
    if state in _RESPONSE_STATES.get(outcome, ()):
        target["response_state"] = state
    else:
        target.pop("response_state", None)
    reason = safe_tool_reason(payload.get("tool_reason"))
    target.pop("tool_reason", None)
    if outcome != "error":
        return
    code = payload.get("error_code")
    if code in (None, "upstream_error") or (code in _TOOL_ERRORS and reason is None):
        failure = terminal_tool_failure(payload.get("attempts"), row["credential"])
        if failure and code in (None, "upstream_error", failure["code"]):
            code = failure["code"]
            reason = reason or safe_tool_reason(failure.get("tool_reason"))
    if code in _TOOL_ERRORS:
        target["error_code"] = code
        if reason is not None:
            target["tool_reason"] = reason


def _request_view(row):
    payload = json.loads(row["payload"])
    if isinstance(payload, dict):
        _project_response(payload, payload, row)
        attempts = payload.get("attempts")
        if isinstance(attempts, list):
            for attempt in attempts:
                if isinstance(attempt, dict) and "tool_reason" in attempt and not safe_tool_reason(attempt["tool_reason"]):
                    del attempt["tool_reason"]
    return payload


def _health_item(row, credential):
    """Project one retained detail. Never reuse another attempt's failure or usage."""
    try:
        payload = json.loads(row["payload"])
    except (ValueError, RecursionError):
        payload = None
    if not isinstance(payload, dict):
        payload = {}
    action = row["action"]
    item = {"id": row["id"], "started_at": row["started_at"], "kind": "event" if action else "request"}
    if action:
        item["action"] = action
        details = payload.get("details")
        if not isinstance(details, dict):
            return item
        outcome = details.get("outcome")
    else:
        final = row["credential"] == credential
        outcome = row["outcome"] if final else "error"
        if final:
            _project_response(payload, item, row)
            for key in ("total_tokens", "credit"):
                if (value := number(payload.get(key))) is not None:
                    item[key] = value
        # A recovered error is not the final account's verdict. Older errors
        # lacking a credential cannot be paired by adjacency across concurrent retries.
        details = {}
        attempts = payload.get("attempts")
        if outcome == "error" and "error_code" not in item and isinstance(attempts, list):
            for attempt in reversed(attempts):
                if (isinstance(attempt, dict) and attempt.get("stage") in _HEALTH_STAGES
                        and attempt.get("credential") == credential):
                    details = attempt
                    break
        if not final and not details:
            return None
    if outcome in ("success", "error", "cancelled"):
        item["outcome"] = outcome
    model = safe_label(row["model"] or details.get("model"))
    if model and "@" not in model and not model.endswith(".info") and not model.startswith("/"):
        item["model"] = model
    status = number(details.get("status_code"))
    if status is None and row["credential"] == credential:
        status = number(row["status_code"])
    if status is not None:
        item["status_code"] = status
    if (retry := number(details.get("retry_after"))) is not None:
        item["retry_after"] = retry
    code = details.get("upstream_code")
    if action == "credential.restricted_probe" and code is None:
        # New probes use code for both business codes and local error labels.
        code = details.get("code")
    if isinstance(code, (str, int)) and re.fullmatch(r"-?[0-9]{1,10}(?:-[0-9]{1,10})?|queue\.full", str(code)):
        item["upstream_code"] = str(code)
    if not action and details.get("code") in _HEALTH_CAUSES:
        item["cause"] = details["code"]
    return item


CREDIT_CHANGES = ("income", "consume", "expire", "adjust")


def safe_credit_change(value: Any) -> dict:
    """Signed credit deltas plus the upstream package label; never account names or tokens."""
    if not isinstance(value, dict):
        return {}
    result = {}
    for key in ("credential", "package_code"):
        clean = safe_label(value.get(key))
        if clean is not None:
            result[key] = clean
    source = value.get("source")
    # Package labels are short upstream display text, often Chinese, so they cannot be identifiers.
    if (isinstance(source, str) and 0 < len(source) <= 60 and source.isprintable()
            and not _SECRET.search(source)):
        result["source"] = source
    delta = value.get("delta")
    if not isinstance(delta, bool) and isinstance(delta, (int, float)) and math.isfinite(delta) \
            and abs(delta) <= 1e12:
        result["delta"] = delta
    for key in ("balance", "expires_at"):
        clean = number(value.get(key))
        if clean is not None:
            result[key] = clean
    return result


def _secure_path(path: str | os.PathLike) -> Path:
    path = Path(os.path.abspath(os.fspath(path)))
    for ancestor in (*reversed(path.parents), path):
        try:
            info = ancestor.lstat()
        except FileNotFoundError:
            if ancestor != path:
                ancestor.mkdir(mode=0o700)
            continue
        if stat.S_ISLNK(info.st_mode):
            raise ValueError("audit path must not contain symlinks")
        if ancestor != path and not stat.S_ISDIR(info.st_mode):
            raise ValueError("audit parent is not a directory")
    os.chmod(path.parent, 0o700)
    for candidate in (path, Path(str(path) + "-wal"), Path(str(path) + "-shm")):
        try:
            info = candidate.lstat()
        except FileNotFoundError:
            continue
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ValueError("audit files must be regular, unlinked files")
        if candidate != path:
            os.chmod(candidate, 0o600)
    fd = os.open(path, os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0), 0o600)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ValueError("invalid audit database file")
        if hasattr(os, "fchmod"):
            os.fchmod(fd, 0o600)
        else:
            os.chmod(path, 0o600)
    finally:
        os.close(fd)
    return path


class AuditStore:
    # 一次瞬时写失败只让降级标记保持一天；终身计数仍如实上报，不随时间消失。
    DEGRADED_WINDOW_SECONDS = 24 * 3600
    TRANSIENT_WINDOW_SECONDS = 3600

    def __init__(self, path, max_bytes=256 * 1024 * 1024, retention_days=30,
                 preview_limit=1536 * 1024):
        self._validate(max_bytes, retention_days, preview_limit)
        self.max_bytes, self.retention_days, self.preview_limit = max_bytes, retention_days, preview_limit
        self._lock = threading.Lock()
        self._archive_lock = threading.Lock()
        self._health_lock = threading.Lock()
        self.failure_count = self.dropped_records = self.transient_count = 0
        self.failure_events: list[float] = []
        self.transient_events: list[float] = []
        self.last_failure_at: float | None = None
        self.last_error = None
        self._closed = False
        self._epoch = 0
        self.path = _secure_path(path)
        self._db = sqlite3.connect(str(self.path), timeout=0.25, check_same_thread=False,
                                   isolation_level=None)
        self._db.row_factory = sqlite3.Row
        try:
            self._db.execute("PRAGMA busy_timeout=250")
            self._db.execute("PRAGMA journal_mode=WAL")
            self._db.execute("PRAGMA synchronous=FULL")
            self._db.execute("BEGIN IMMEDIATE")
            version = self._db.execute("PRAGMA user_version").fetchone()[0]
            tables = self._db.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
            if version not in (0, 1, 2, 3, 4, SCHEMA_VERSION) or (version == 0 and tables):
                raise ValueError("unsupported audit schema")
            self._db.execute("CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY CHECK(id=1), epoch INTEGER NOT NULL, detail_generation INTEGER NOT NULL, cleared_at REAL NOT NULL)")
            self._db.execute("INSERT OR IGNORE INTO state VALUES(1,0,0,0)")
            self._db.execute("CREATE TABLE IF NOT EXISTS ingest (id TEXT PRIMARY KEY, kind TEXT NOT NULL, created_at REAL NOT NULL)")
            self._db.execute("CREATE TABLE IF NOT EXISTS requests (id TEXT PRIMARY KEY, started_at REAL NOT NULL, model TEXT, profile TEXT, credential TEXT, outcome TEXT, status_code INTEGER, payload TEXT NOT NULL, logical_bytes INTEGER NOT NULL)")
            self._db.execute("CREATE INDEX IF NOT EXISTS requests_time ON requests(started_at,id)")
            self._db.execute("CREATE INDEX IF NOT EXISTS requests_credential ON requests(credential,started_at,id)")
            self._db.execute(f"CREATE INDEX IF NOT EXISTS requests_failures ON requests(started_at,id) WHERE {_HAS_FAILURE}")
            self._db.execute("CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, started_at REAL NOT NULL, kind TEXT NOT NULL, action TEXT, payload TEXT NOT NULL, logical_bytes INTEGER NOT NULL)")
            self._db.execute("CREATE INDEX IF NOT EXISTS events_time ON events(started_at,id)")
            self._db.execute(f"CREATE INDEX IF NOT EXISTS events_credential ON events({_EVENT_CREDENTIAL},started_at,id) "
                             "WHERE kind IN ('admin','runtime')")
            self._init_accounting()
            self._migrate_attempts()
            for table in ("stats_hourly", "stats_daily", "stats_totals"):
                self._db.execute(f"CREATE TABLE IF NOT EXISTS {table} (bucket INTEGER NOT NULL, dimension TEXT NOT NULL, dimension_key TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(bucket,dimension,dimension_key))")
            self._migrate_ingest_time()
            self._migrate_client_ip()
            self._migrate_duration()
            self._migrate_api_key()
            self._db.execute(f"PRAGMA user_version={SCHEMA_VERSION}")
            self._epoch = self._db.execute("SELECT epoch FROM state").fetchone()[0]
            self._db.execute("COMMIT")
        except Exception:
            self._db.close()
            raise

    def _migrate_ingest_time(self):
        # Backfill dedup timestamps so retention can expire them alongside request details.
        columns = [row[1] for row in self._db.execute("PRAGMA table_info(ingest)").fetchall()]
        if "created_at" not in columns:
            self._db.execute("ALTER TABLE ingest ADD COLUMN created_at REAL")
            self._db.execute("""UPDATE ingest SET created_at=COALESCE(
                (SELECT started_at FROM requests WHERE requests.id=ingest.id),
                (SELECT started_at FROM events WHERE events.id=ingest.id), ?)""", (time.time(),))
        self._db.execute("CREATE INDEX IF NOT EXISTS ingest_time ON ingest(created_at)")

    def _migrate_client_ip(self):
        # Additive v3 migration: record the audit-visible client address per request.
        columns = [row[1] for row in self._db.execute("PRAGMA table_info(requests)").fetchall()]
        if "client_ip" not in columns:
            self._db.execute("ALTER TABLE requests ADD COLUMN client_ip TEXT")
        # Exact-match client filters must not scan the retained time range.
        self._db.execute(
            "CREATE INDEX IF NOT EXISTS requests_client ON requests(client_ip, started_at)")

    def _migrate_duration(self):
        # Additive v4 migration: a covered (started_at, duration_ms) index keeps
        # the dashboard P95 scan off per-row json_extract payload parsing.
        columns = [row[1] for row in self._db.execute("PRAGMA table_info(requests)").fetchall()]
        if "duration_ms" not in columns:
            self._db.execute("ALTER TABLE requests ADD COLUMN duration_ms REAL")
            self._db.execute("UPDATE requests SET duration_ms=json_extract(payload,'$.duration_ms')")
        self._db.execute("CREATE INDEX IF NOT EXISTS requests_duration ON requests(started_at,duration_ms)")

    def _migrate_api_key(self):
        columns = [row[1] for row in self._db.execute("PRAGMA table_info(requests)").fetchall()]
        if "api_key" not in columns:
            self._db.execute("ALTER TABLE requests ADD COLUMN api_key TEXT")
        self._db.execute("CREATE INDEX IF NOT EXISTS requests_api_key ON requests(api_key, started_at)")

    def _migrate_attempts(self):
        # Attempts live only in the request payload; the per-row copy was never read.
        if not self._db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='attempts'").fetchone():
            return
        # Recount without the duplicated attempts; audit_requests_update keeps detail_accounting in step.
        self._db.execute("UPDATE requests SET logical_bytes=length(CAST(payload AS BLOB))+256")
        # The old delete trigger cascades into the table dropped below.
        self._db.execute("DROP TRIGGER IF EXISTS audit_requests_delete")
        self._init_accounting()
        self._db.execute("DROP TABLE attempts")

    def _open_read(self):
        """Fresh read-only WAL snapshot per call; None falls back to the write path."""
        try:
            conn = sqlite3.connect(f"file:{quote(str(self.path))}?mode=ro", uri=True, timeout=5,
                                   check_same_thread=False, isolation_level=None)
            conn.row_factory = sqlite3.Row
            conn.execute("PRAGMA busy_timeout=5000")
            return conn
        except sqlite3.Error:
            return None

    def _init_accounting(self):
        # Additive v1 migration: scan legacy details only once, under the same
        # write transaction that installs triggers. Reopening never recounts.
        self._db.execute("CREATE TABLE IF NOT EXISTS detail_accounting (id INTEGER PRIMARY KEY CHECK(id=1), logical_bytes INTEGER NOT NULL, request_count INTEGER NOT NULL, event_count INTEGER NOT NULL, ingest_count INTEGER NOT NULL, cleanup_target INTEGER)")
        if not self._db.execute("SELECT 1 FROM detail_accounting WHERE id=1").fetchone():
            self._db.execute("INSERT INTO detail_accounting SELECT 1,COALESCE((SELECT SUM(logical_bytes) FROM requests),0)+COALESCE((SELECT SUM(logical_bytes) FROM events),0),(SELECT COUNT(*) FROM requests),(SELECT COUNT(*) FROM events),(SELECT COUNT(*) FROM ingest),NULL")
        for table, counter in (("requests", "request_count"), ("events", "event_count")):
            self._db.execute(f"CREATE TRIGGER IF NOT EXISTS audit_{table}_insert AFTER INSERT ON {table} BEGIN UPDATE detail_accounting SET logical_bytes=logical_bytes+NEW.logical_bytes,{counter}={counter}+1 WHERE id=1; END")
            self._db.execute(f"CREATE TRIGGER IF NOT EXISTS audit_{table}_delete AFTER DELETE ON {table} BEGIN UPDATE detail_accounting SET logical_bytes=logical_bytes-OLD.logical_bytes,{counter}={counter}-1 WHERE id=1; END")
            self._db.execute(f"CREATE TRIGGER IF NOT EXISTS audit_{table}_update AFTER UPDATE OF logical_bytes ON {table} BEGIN UPDATE detail_accounting SET logical_bytes=logical_bytes+NEW.logical_bytes-OLD.logical_bytes WHERE id=1; END")
        for operation, delta in (("INSERT", "+1"), ("DELETE", "-1")):
            self._db.execute(f"CREATE TRIGGER IF NOT EXISTS audit_ingest_{operation.lower()} AFTER {operation} ON ingest BEGIN UPDATE detail_accounting SET ingest_count=ingest_count{delta} WHERE id=1; END")

    @staticmethod
    def _validate(max_bytes, retention_days, preview_limit):
        if isinstance(max_bytes, bool) or not isinstance(max_bytes, int) or not 0 <= max_bytes <= 2**40:
            raise ValueError("invalid max_bytes")
        if isinstance(retention_days, bool) or not isinstance(retention_days, int) or not 1 <= retention_days <= 36500:
            raise ValueError("invalid retention_days")
        if isinstance(preview_limit, bool) or not isinstance(preview_limit, int) or not 0 <= preview_limit <= 4 * 1024 * 1024:
            raise ValueError("invalid preview_limit")

    def _fault(self, exc, dropped=False):
        # Lock contention is expected under load and never latches the degraded
        # banner; only real storage errors do. Lifetime counters stay honest.
        with self._health_lock:
            self.failure_count += 1
            self.dropped_records += int(dropped)
            self.last_failure_at = time.time()
            if isinstance(exc, TimeoutError):
                self.transient_count += 1
                self.transient_events.append(time.monotonic())
                return
            # Exception messages may include SQL or user data; retain only type.
            self.failure_events.append(time.monotonic())
            self.last_error = type(exc).__name__

    def _recent_failures(self):
        # 只统计降级窗口内的失败，瞬时抖动过后横幅自动消失；计数不丢历史。
        with self._health_lock:
            deadline = time.monotonic() - self.DEGRADED_WINDOW_SECONDS
            while self.failure_events and self.failure_events[0] <= deadline:
                self.failure_events.pop(0)
            return len(self.failure_events)

    def _recent_transients(self):
        # Contention is reported for a shorter window; it is visibility, not alarm.
        with self._health_lock:
            deadline = time.monotonic() - self.TRANSIENT_WINDOW_SECONDS
            while self.transient_events and self.transient_events[0] <= deadline:
                self.transient_events.pop(0)
            return len(self.transient_events)

    def note_failure(self, code="ObservationError"):
        self._fault(RuntimeError(), dropped=True)

    def _run(self, callback, fallback=None, write=False, dropped=False, on_commit=None):
        if not self._lock.acquire(timeout=0.25):
            self._fault(TimeoutError(), dropped=dropped)
            return fallback
        try:
            if self._closed:
                raise RuntimeError("closed")
            deadline = time.monotonic() + 1
            self._sql_deadline = deadline
            self._db.set_progress_handler(lambda: int(time.monotonic() > deadline), 1000)
            if write:
                self._db.execute("BEGIN IMMEDIATE")
            result = callback(self._db)
            if write:
                self._db.execute("COMMIT")
            if on_commit is not None:
                on_commit(result)
            return result
        except Exception as exc:
            if not self._closed:
                self._db.set_progress_handler(None, 0)
                try:
                    if self._db.in_transaction:
                        self._db.execute("ROLLBACK")
                except sqlite3.Error:
                    pass
            self._fault(exc, dropped=dropped)
            return fallback
        finally:
            if not self._closed:
                self._db.set_progress_handler(None, 0)
            self._lock.release()

    def _read_run(self, callback, fallback=None):
        """Each read takes a fresh read-only WAL snapshot: dashboards and log
        listings never queue behind write transactions or each other."""
        conn = self._open_read()
        if conn is None:
            return self._run(callback, fallback)
        try:
            if self._closed:
                raise RuntimeError("closed")
            deadline = time.monotonic() + 5
            conn.set_progress_handler(lambda: int(time.monotonic() > deadline), 1000)
            return callback(conn)
        except Exception as exc:
            self._fault(exc)
            return fallback
        finally:
            try:
                conn.close()
            except sqlite3.Error:
                pass

    @property
    def epoch(self):
        return self.ticket()["epoch"]

    def ticket(self):
        def fetch(db):
            row = db.execute("SELECT epoch,detail_generation FROM state").fetchone()
            self._epoch = row["epoch"]
            return dict(row)
        return self._read_run(fetch, {"epoch": self._epoch, "detail_generation": -1})

    @staticmethod
    def _empty_stats():
        return {"requests": 0, "success": 0, "error": 0, "cancelled": 0,
                **{key: None for key in METRICS},
                **{key + "_known": 0 for key in METRICS},
                "duration_ms_sum": 0, "duration_ms_known": 0,
                "first_token_ms_sum": 0, "first_token_ms_known": 0,
                # Fusion readouts: latency histogram buckets, the TTFB-deducted
                # effective time for generation-rate math, and the count of
                # records that contribute to that rate.
                "latency_buckets": empty_buckets(),
                "effective_ms_sum": 0, "tokens_rate_known": 0, "tokens_rate_output_sum": 0}

    @staticmethod
    def _merge(target, source):
        for key, value in source.items():
            if isinstance(value, (int, float)):
                target[key] = (target.get(key) or 0) + value
            elif isinstance(value, list) and key == "latency_buckets":
                # Histogram payloads merge element-wise; legacy rows without the
                # key leave the target histogram untouched.
                current = target.get(key)
                target[key] = merge_buckets(current if isinstance(current, list) else value, value)
        return target

    def _aggregate(self, db, record):
        increment = self._empty_stats()
        increment["requests"] = 1
        increment[record["outcome"]] = 1
        for key in METRICS:
            increment[key] = record[key]
            increment[key + "_known"] = int(record[key] is not None)
        for key in ("duration_ms", "first_token_ms"):
            increment[key + "_sum"] = record[key] or 0
            increment[key + "_known"] = int(record[key] is not None)
        # Latency histogram over the end-to-end duration; a missing or negative
        # duration leaves every bucket at zero rather than corrupting the shape.
        duration = record.get("duration_ms")
        bucket_index = latency_bucket_index(duration)
        if bucket_index is not None:
            increment["latency_buckets"][bucket_index] = 1
        # Generation-rate accounting: when the request streamed and its first
        # byte arrived after the fixed threshold, subtract the first-byte wait
        # before accumulating the effective generation time. Records whose
        # first-byte wait exceeds their own duration are inconsistent and drop
        # out of the rate entirely; both the numerator and the denominator move
        # together so the ratio can never be inflated by partial observations.
        output = record.get("output_tokens")
        if duration is not None and output is not None:
            first_token = record.get("first_token_ms")
            if (record.get("streaming") and isinstance(first_token, (int, float))
                    and first_token >= RATE_TTFB_THRESHOLD_MS):
                effective = duration - first_token
            else:
                effective = duration
            if effective >= 0:
                increment["effective_ms_sum"] = effective
                increment["tokens_rate_output_sum"] = output
                increment["tokens_rate_known"] = 1
        dimensions = [("global", "")]
        # Unknown model/profile/credential values get no bucket of their own: the global
        # row still counts the request, and an empty key would rank as "未识别模型".
        dimensions += [(key, value)
                       for key in ("model", "profile", "credential", "api_key")
                       if (value := record.get("public_model" if key == "model" else key))]
        for table, seconds in (("stats_hourly", 3600), ("stats_daily", 86400), ("stats_totals", 0)):
            bucket = int(record["started_at"] // seconds) * seconds if seconds else 0
            for dimension, key in dimensions:
                old = db.execute(f"SELECT payload FROM {table} WHERE bucket=? AND dimension=? AND dimension_key=?", (bucket, dimension, key)).fetchone()
                stats = self._merge(json.loads(old[0]) if old else self._empty_stats(), increment)
                db.execute(f"INSERT OR REPLACE INTO {table} VALUES(?,?,?,?)", (bucket, dimension, key, json.dumps(stats)))

    def _sanitize_record(self, source):
        result = {key: safe_label(source.get(key)) for key in
                  ("upstream_model", "profile", "credential", "protocol", "error_code", "usage_source")}
        result["client_ip"] = safe_label(source.get("client_ip"))
        api_key = source.get("api_key")
        result["api_key"] = api_key if isinstance(api_key, str) and (
            re.fullmatch(r"k_[A-Za-z0-9_-]{12}", api_key)
            or api_key in ("admin-external", "anonymous")) else None
        result["user_agent"] = safe_agent(source.get("user_agent"))
        result["stream_mode"] = (source.get("stream_mode")
                                 if source.get("stream_mode") in ("compatible", "realtime") else None)
        projection_mode = source.get("responses_projection_mode")
        if projection_mode in ("balanced", "passthrough"):
            result["responses_projection_mode"] = projection_mode
            result["responses_projection_max_bytes"] = number(source.get("responses_projection_max_bytes"))
            result["responses_truncated_items"] = number(source.get("responses_truncated_items"))
        result["public_model"] = safe_label(source.get("public_model", source.get("model")))
        result["model"] = result["public_model"]
        result["id"] = safe_label(source.get("id", source.get("event_id"))) or uuid.uuid4().hex
        result["event_id"] = result["id"]
        result["epoch"] = source.get("epoch", self._epoch)
        result["started_at"] = number(source.get("started_at"))
        if result["started_at"] is None:
            result["started_at"] = time.time()
        result["outcome"] = source.get("outcome") if source.get("outcome") in ("success", "error", "cancelled") else "error"
        if (state := source.get("response_state")) in _RESPONSE_STATES[result["outcome"]]:
            result["response_state"] = state
        if result["outcome"] == "error" and (reason := safe_tool_reason(source.get("tool_reason"))):
            result["tool_reason"] = reason
        result["streaming"] = source.get("streaming") is True
        for key in (*METRICS, "duration_ms", "first_token_ms", "status_code"):
            result[key] = number(source.get(key))
        if result["cache_read_tokens"] is None:
            result["cache_read_tokens"] = number(source.get("cache", source.get("cached_tokens")))
        if result["reasoning_tokens"] is None:
            result["reasoning_tokens"] = number(source.get("reasoning"))
        sources = source.get("usage_sources")
        result["usage_sources"] = {key: safe_label(sources.get(key)) for key in METRICS
                                   if safe_label(sources.get(key)) is not None} if isinstance(sources, dict) else {}
        result["attempts"] = []
        used = 0
        attempts = source.get("attempts", [])
        if isinstance(attempts, (tuple, list)):
            retained = result["attempts"]
            through = 0
            for index, item in enumerate(attempts):
                if index == 32:
                    break
                attempt = safe_attempt(item)
                size = len(json.dumps(attempt))  # ensure_ascii=True, so one byte per character
                if used + size > self.preview_limit:
                    break
                if attempt:
                    used += size
                    retained.append(attempt)
                    through = index + 1
            # A bounded preview must not turn a discarded generation into the
            # apparent terminal failure. Use the existing trace overflow marker.
            if through < len(attempts) and terminal_tool_failure(retained, result["credential"]):
                marker = {"stage": "attempts_truncated"}
                if len(retained) < 32 and used + len(json.dumps(marker)) <= self.preview_limit:
                    retained.append(marker)
                else:
                    retained[-1] = marker
        return result

    def record_request(self, record):
        def commit(db):
            data = self._sanitize_record(record)
            state = db.execute("SELECT * FROM state").fetchone()
            if data["epoch"] != state["epoch"]:
                return {"ok": True, "recorded": False, "reason": "stale_epoch"}
            if not db.execute("INSERT OR IGNORE INTO ingest VALUES(?, 'request', ?)", (data["id"], data["started_at"])).rowcount:
                return {"ok": True, "recorded": False, "reason": "duplicate"}
            self._aggregate(db, data)
            generation = record.get("detail_generation")
            keep = (data["started_at"] > state["cleared_at"] and
                    (generation is None or generation == state["detail_generation"]))
            if keep:
                payload = json.dumps(data, separators=(",", ":"))
                db.execute(
                    "INSERT INTO requests(id,started_at,model,profile,credential,outcome,status_code,payload,logical_bytes,client_ip,duration_ms,api_key) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
                    (data["id"], data["started_at"], data["model"], data["profile"], data["credential"],
                     data["outcome"], data["status_code"], payload,
                     len(payload.encode()) + 256, data["client_ip"], data["duration_ms"], data["api_key"]))
            self._prune()
            return {"ok": True, "recorded": True, "details": bool(keep and db.execute("SELECT 1 FROM requests WHERE id=?", (data["id"],)).fetchone())}
        return self._run(commit, {"ok": False, "recorded": False, "reason": "storage_failure"}, write=True, dropped=True)

    def _oldest(self, cutoff=None):
        # Each branch walks its time index, never sorts/scans the full union.
        rows = []
        for table in ("requests", "events"):
            where, params = (" WHERE started_at<?", (cutoff,)) if cutoff is not None else ("", ())
            rows.extend((row[0], row[1], table, row[2]) for row in self._db.execute(
                f"SELECT started_at,id,logical_bytes FROM {table}{where} ORDER BY started_at,id LIMIT ?",
                (*params, _CLEANUP_BATCH)))
        return sorted(rows)[:_CLEANUP_BATCH]

    def _cleanup_deadline(self):
        # Reserve time for the rest of the transaction/commit. The SQL progress
        # handler remains the final 1s guard, including a single slow statement.
        return min(time.monotonic() + _CLEANUP_SECONDS, self._sql_deadline - 0.1)

    def _expire(self, retention_days=None, deadline=None):
        cutoff = time.time() - (self.retention_days if retention_days is None else retention_days) * 86400
        deadline = self._cleanup_deadline() if deadline is None else deadline
        for _, record_id, table, _ in self._oldest(cutoff):
            if time.monotonic() >= deadline:
                break
            self._db.execute(f"DELETE FROM {table} WHERE id=?", (record_id,))
        # Expire dedup records with request details to bound retention growth.
        for row in self._db.execute("SELECT id FROM ingest WHERE created_at<? ORDER BY created_at LIMIT ?",
                                    (cutoff, _CLEANUP_BATCH)):
            if time.monotonic() >= deadline:
                break
            self._db.execute("DELETE FROM ingest WHERE id=?", (row[0],))

    def _cleanup_pending(self, budget=None, retention_days=None, db=None):
        budget = self.max_bytes if budget is None else budget
        cutoff = time.time() - (self.retention_days if retention_days is None else retention_days) * 86400
        db = self._db if db is None else db
        accounting = db.execute("SELECT logical_bytes,cleanup_target FROM detail_accounting WHERE id=1").fetchone()
        ingest_expired = db.execute(
            "SELECT 1 FROM ingest WHERE created_at<? LIMIT 1", (cutoff,)).fetchone()
        return (accounting[0] > budget or accounting[1] is not None or ingest_expired or any(
            db.execute(f"SELECT 1 FROM {table} WHERE started_at<? LIMIT 1", (cutoff,)).fetchone()
            for table in ("requests", "events")))

    def _prune(self, max_bytes=None, retention_days=None):
        deadline = self._cleanup_deadline()
        self._expire(retention_days, deadline)
        budget = self.max_bytes if max_bytes is None else max_bytes
        used, target = self._db.execute("SELECT logical_bytes,cleanup_target FROM detail_accounting WHERE id=1").fetchone()
        if max_bytes is not None:
            target = None  # A new budget supersedes any prior headroom target.
        if used > budget and target is None:
            target = budget * 9 // 10
        if target is not None:
            target = min(target, budget)
            for _, record_id, table, cost in self._oldest():
                # Headroom is best effort: don't discard the last fitting large
                # detail just to reach 90%. Mandatory eviction still fits budget.
                if used <= target or (used <= budget and used - cost < target):
                    target = None
                    break
                if time.monotonic() >= deadline:
                    break
                self._db.execute(f"DELETE FROM {table} WHERE id=?", (record_id,))
                used -= cost
            if used <= (target if target is not None else budget):
                target = None
        self._db.execute("UPDATE detail_accounting SET cleanup_target=? WHERE id=1", (target,))

    def event(self, kind, action, details=None):
        if kind not in ("runtime", "admin", "credit"):
            raise ValueError("invalid event kind")
        started_at = time.time()
        def commit(db):
            source = details if isinstance(details, dict) else {}
            state = db.execute("SELECT * FROM state").fetchone()
            if source.get("epoch", state["epoch"]) != state["epoch"]:
                return {"ok": True, "recorded": False, "reason": "stale_epoch"}
            event_id = safe_label(source.get("event_id", source.get("id"))) or uuid.uuid4().hex
            if not db.execute("INSERT OR IGNORE INTO ingest VALUES(?,?,?)", (event_id, kind, started_at)).rowcount:
                return {"ok": True, "recorded": False, "reason": "duplicate"}
            if (started_at <= state["cleared_at"] or
                    source.get("detail_generation", state["detail_generation"]) != state["detail_generation"]):
                return {"ok": True, "recorded": False, "reason": "details_cleared"}
            data = {"id": event_id, "kind": kind, "action": safe_label(action),
                    "started_at": started_at,
                    "details": safe_credit_change(source) if kind == "credit" else safe_attempt(source)}
            if kind == "admin" and action in _HEALTH_ACTIONS and type(source.get("ok")) is bool:
                data["details"].setdefault("outcome", "success" if source["ok"] else "error")
            payload = json.dumps(data)
            db.execute("INSERT INTO events VALUES(?,?,?,?,?,?)", (event_id, data["started_at"], kind, data["action"], payload, len(payload.encode()) + 128))
            self._prune()
            return {"ok": True, "recorded": True, "id": event_id}
        return self._run(commit, {"ok": False, "recorded": False}, write=True, dropped=True)

    def list_records(self, kind="request", limit=50, cursor=None, **filters):
        if kind not in ("request", "runtime", "admin", "credit"):
            raise ValueError("invalid record kind")
        limit = max(1, min(int(limit), 200))
        # Expiry cleanup is incremental, but expired details are never visible.
        clauses, params = ["started_at>=?"], [None]
        table = "requests" if kind == "request" else "events"
        if kind != "request":
            clauses.append("kind=?")
            params.append(kind)
        if cursor:
            try:
                stamp, record_id = json.loads(cursor)
                if number(stamp) is None or not safe_label(record_id):
                    raise ValueError()
            except (ValueError, TypeError):
                raise ValueError("invalid cursor") from None
            clauses.append("(started_at<? OR (started_at=? AND id<?))")
            params.extend((stamp, stamp, record_id))
        if kind == "request":
            for key in ("model", "profile", "credential", "outcome", "status_code", "client_ip", "api_key"):
                value = filters.get(key)
                if value is not None and value != "":
                    clauses.append(f"{key}=?")
                    params.append(value)
            status = filters.get("status")
            if status is not None and status != "":
                column = "outcome" if status in ("success", "error", "cancelled") else "status_code"
                clauses.append(f"{column}=?")
                params.append(status)
        if kind == "credit":
            if filters.get("credential"):
                clauses.append("json_extract(payload,'$.details.credential')=?")
                params.append(filters["credential"])
            change = filters.get("type")
            if change:
                if change not in CREDIT_CHANGES:
                    raise ValueError("invalid credit change type")
                clauses.append("action=?")
                params.append("credit." + change)
        for key, op in (("since", ">="), ("until", "<=")):
            if filters.get(key) is not None:
                clauses.append(f"started_at{op}?")
                params.append(float(filters[key]))
        if filters.get("search"):
            # Literal identifier search, not full-body diagnostics.
            term = str(filters["search"])[:160].replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
            columns = ("id", "model", "profile", "credential") if kind == "request" else ("id", "action")
            clauses.append("(" + " OR ".join(f"{col} LIKE ? ESCAPE '\\'" for col in columns) + ")")
            params.extend(["%" + term + "%"] * len(columns))
        where = " WHERE " + " AND ".join(clauses) if clauses else ""
        def fetch(db):
            params[0] = time.time() - self.retention_days * 86400
            columns = "payload,started_at,id,outcome,credential" if kind == "request" else "payload,started_at,id"
            rows = db.execute(f"SELECT {columns} FROM {table}{where} ORDER BY started_at DESC,id DESC LIMIT ?", (*params, limit + 1)).fetchall()
            more = len(rows) > limit
            if more:
                rows.pop()
            items = [_request_view(row) for row in rows] if kind == "request" else [json.loads(row["payload"]) for row in rows]
            return {"items": items,
                    "next_cursor": json.dumps([rows[-1]["started_at"], rows[-1]["id"]]) if more else None,
                    "has_more": more}
        return self._read_run(fetch, {"items": [], "next_cursor": None, "has_more": False, "degraded": True})

    def credential_health_history(self, credential):
        """One bounded WAL snapshot of a credential's requests, failovers and management events."""
        def fetch(db):
            since = time.time() - self.retention_days * 86400
            rows = db.execute(_HEALTH_HISTORY_SQL, (
                credential, since, since, credential, json.dumps(credential), credential, *_HEALTH_STAGES,
                credential, since, *_HEALTH_ACTIONS))
            return {"items": [item for row in rows if (item := _health_item(row, credential)) is not None]}
        return self._read_run(fetch, {"items": [], "degraded": True})

    def get_request(self, id):
        def fetch(db):
            row = db.execute("SELECT payload,outcome,credential FROM requests WHERE id=? AND started_at>=?",
                             (id, time.time() - self.retention_days * 86400)).fetchone()
            return _request_view(row) if row else None
        return self._read_run(fetch)

    def dashboard(self, days=30, granularity="auto"):
        days = int(days)
        if not 1 <= days <= 36500 or granularity not in ("auto", "hour", "day"):
            raise ValueError("invalid dashboard range or granularity")
        grain = resolve_granularity(days, granularity)
        if grain == "hour" and days > 90:
            raise ValueError("hourly range exceeds 90 days")
        now = time.time()
        start = int(now // 86400) * 86400 - (days - 1) * 86400
        period = {"days": days, "start": start, "end": now, "timezone": "UTC", "granularity": grain}
        def fetch(db):
            summary = self._empty_stats()
            series, models, profiles = [], {}, {}
            rows = db.execute("SELECT * FROM stats_daily WHERE bucket>=? AND bucket<=? ORDER BY bucket", (start, now)).fetchall()
            for row in rows:
                stats = json.loads(row["payload"])
                if row["dimension"] == "global":
                    self._merge(summary, stats)
                    if grain == "day":
                        series.append({"bucket": row["bucket"], **stats})
                elif row["dimension"] in ("model", "profile"):
                    # Legacy rows recorded an empty key for unidentified models; skip
                    # them instead of surfacing an anonymous bucket in the ranking.
                    if not row["dimension_key"]:
                        continue
                    target = models if row["dimension"] == "model" else profiles
                    self._merge(target.setdefault(row["dimension_key"], self._empty_stats()), stats)
            if grain == "hour":
                rows = db.execute("SELECT bucket,payload FROM stats_hourly WHERE dimension='global' AND bucket>=? AND bucket<=? ORDER BY bucket", (start, now)).fetchall()
                series = [{"bucket": row["bucket"], **json.loads(row["payload"])} for row in rows]
            partial = grain == "hour" and sum(row["requests"] for row in series) != summary["requests"]
            step = 3600 if grain == "hour" else 86400
            if days <= 90 and not partial:
                recorded = {row["bucket"]: row for row in series}
                series = [recorded.get(bucket, {"bucket": bucket, **self._empty_stats()})
                          for bucket in range(start, int(now // step) * step + 1, step)]
            for row in series:
                row["date"] = time.strftime("%Y-%m-%d %H:00" if grain == "hour" else "%Y-%m-%d", time.gmtime(row["bucket"]))
            summary["success_rate"] = summary["success"] / summary["requests"] if summary["requests"] else None
            previous = self._empty_stats()
            for row in db.execute(
                    "SELECT payload FROM stats_daily WHERE dimension='global' AND bucket>=? AND bucket<?",
                    (start - days * 86400, start)).fetchall():
                self._merge(previous, json.loads(row["payload"]))
            previous["success_rate"] = previous["success"] / previous["requests"] if previous["requests"] else None
            known = db.execute(
                "SELECT COUNT(*) FROM requests WHERE started_at>=? AND started_at<=? AND duration_ms IS NOT NULL",
                (start, now)).fetchone()[0]
            # Detail rows can be pruned, archived, or cleared independently of daily
            # aggregates. Requiring the retained sample to cover the aggregate count
            # exactly made a single evicted row collapse the whole percentile to null
            # (measured: 88189 retained vs 88190 aggregated hid P95 for 30 days), so
            # report it from the coverage floor upwards and publish that coverage.
            expected = summary["duration_ms_known"] or 0
            coverage = known / expected if expected else 0.0
            summary["p95_duration_ms"] = (
                db.execute(
                    "SELECT duration_ms FROM requests WHERE started_at>=? AND started_at<=? AND duration_ms IS NOT NULL"
                    " ORDER BY duration_ms LIMIT 1 OFFSET ?",
                    (start, now, max(0, math.ceil(known * 0.95) - 1))).fetchone()[0]
                if known and coverage >= P95_COVERAGE_FLOOR
                else None)
            # Always publish how much of the period the exact sample covers, so a
            # shrinking detail table reads as "approximate sample" rather than as a
            # silently missing metric. "source" keeps the two P95 definitions apart:
            # this one is exact, the fusion histogram one is interpolated.
            summary["p95_coverage"] = round(coverage, 4)
            summary["p95_source"] = "detail_exact"
            return {"summary": summary, "previous": previous, "series": series,
                    "models": [{"model": key, **value} for key, value in models.items()],
                    "profiles": [{"profile": key, **value} for key, value in profiles.items()],
                    "generated_at": now, "range": {**period, "partial": partial}}
        return self._read_run(fetch, {"summary": {**self._empty_stats(), "p95_duration_ms": None,
                                       "p95_coverage": None, "p95_source": "detail_exact"},
                                 "previous": None, "series": [], "models": [], "profiles": [],
                                 "generated_at": now, "range": period, "degraded": True})

    # -- 融合层：按维度切分的聚合查询 -------------------------------------

    def _validate_dimension(self, dimension, key, days, granularity):
        """Validate the fusion stats query shape shared by the dimension methods."""
        if dimension not in DIMENSIONS:
            raise ValueError("invalid dimension")
        if dimension == "global":
            if key not in (None, ""):
                raise ValueError("global dimension takes no key")
            dimension_key = ""
        else:
            # Keys share the identifier rules of log filters: never free-form text.
            if not safe_label(key):
                raise ValueError("invalid dimension key")
            dimension_key = key
        days = int(days)
        if not 1 <= days <= 36500:
            raise ValueError("invalid stats range")
        granularity = resolve_granularity(days, granularity)
        if granularity not in ("hour", "day"):
            raise ValueError("invalid granularity")
        if granularity == "hour" and days > 90:
            raise ValueError("hourly range exceeds 90 days")
        return dimension, dimension_key, days, granularity

    @staticmethod
    def _dimension_period(days, now):
        start = int(now // 86400) * 86400 - (days - 1) * 86400
        return start

    def dimension_query(self, dimension="global", key=None, days=30, granularity="day"):
        """Windowed aggregation for one dimension key (or global), feeding the fusion stats endpoints."""
        dimension, dimension_key, days, granularity = self._validate_dimension(dimension, key, days, granularity)
        now = time.time()
        start = self._dimension_period(days, now)

        def fetch(db):
            summary = self._empty_stats()
            rows = db.execute(
                "SELECT bucket,payload FROM stats_daily WHERE dimension=? AND dimension_key=? "
                "AND bucket>=? AND bucket<=? ORDER BY bucket",
                (dimension, dimension_key, start, now)).fetchall()
            series = []
            for row in rows:
                stats = json.loads(row["payload"])
                self._merge(summary, stats)
                if granularity == "day":
                    series.append({"bucket": row["bucket"], **stats})
            if granularity == "hour":
                rows = db.execute(
                    "SELECT bucket,payload FROM stats_hourly WHERE dimension=? AND dimension_key=? "
                    "AND bucket>=? AND bucket<=? ORDER BY bucket",
                    (dimension, dimension_key, start, now)).fetchall()
                series = [{"bucket": row["bucket"], **json.loads(row["payload"])} for row in rows]
            partial = granularity == "hour" and sum(row.get("requests") or 0 for row in series) != (summary.get("requests") or 0)
            step = 3600 if granularity == "hour" else 86400
            if days <= 90 and not partial:
                recorded = {row["bucket"]: row for row in series}
                series = [recorded.get(bucket, {"bucket": bucket, **self._empty_stats()})
                          for bucket in range(start, int(now // step) * step + 1, step)]
            for row in series:
                row["date"] = time.strftime("%Y-%m-%d %H:00" if granularity == "hour" else "%Y-%m-%d",
                                            time.gmtime(row["bucket"]))
            return {"summary": summary, "series": series,
                    "range": {"days": days, "start": start, "end": now, "granularity": granularity,
                              "dimension": dimension, "key": dimension_key or None, "partial": partial}}

        fallback = {"summary": self._empty_stats(), "series": [],
                    "range": {"days": days, "start": start, "end": now, "granularity": granularity,
                              "dimension": dimension, "key": dimension_key or None},
                    "degraded": True}
        return self._read_run(fetch, fallback)

    def dimension_keys(self, dimension, days=30):
        """Per-key aggregation for one dimension, bounded and ordered by traffic."""
        if dimension not in ("model", "profile", "credential"):
            raise ValueError("invalid dimension")
        days = int(days)
        if not 1 <= days <= 36500:
            raise ValueError("invalid stats range")
        now = time.time()
        start = self._dimension_period(days, now)

        def fetch(db):
            merged = {}
            rows = db.execute(
                "SELECT dimension_key,payload FROM stats_daily WHERE dimension=? "
                "AND bucket>=? AND bucket<=? ORDER BY bucket",
                (dimension, start, now)).fetchall()
            for row in rows:
                # Legacy rows recorded an empty key for unidentified models; skip
                # them here exactly like dashboard() does, otherwise an anonymous
                # "" entry reaches the picker and the trends page rejects it.
                if not row["dimension_key"]:
                    continue
                self._merge(merged.setdefault(row["dimension_key"], self._empty_stats()),
                            json.loads(row["payload"]))
            ordered = sorted(merged.items(), key=lambda item: item[1].get("requests") or 0, reverse=True)
            return {"dimension": dimension, "days": days, "keys": dict(ordered[:200])}

        fallback = {"dimension": dimension, "days": days, "keys": {}, "degraded": True}
        return self._read_run(fetch, fallback)

    def credential_stats(self):
        def fetch(db):
            out = {}
            for row in db.execute(
                    "SELECT dimension_key,payload FROM stats_totals WHERE dimension='credential' AND dimension_key!=''").fetchall():
                stats = json.loads(row["payload"])
                reqs = stats.get("requests") or 0
                dur_known = stats.get("duration_ms_known") or 0
                out[row["dimension_key"]] = {
                    "requests": reqs,
                    "success": stats.get("success") or 0,
                    "error": stats.get("error") or 0,
                    "success_rate": (stats.get("success") or 0) / reqs if reqs else None,
                    "input_tokens": stats.get("input_tokens"),
                    "output_tokens": stats.get("output_tokens"),
                    "cache_read_tokens": stats.get("cache_read_tokens"),
                    "total_tokens": stats.get("total_tokens"),
                    "credit": stats.get("credit"),
                    "avg_duration_ms": round((stats.get("duration_ms_sum") or 0) / dur_known, 1) if dur_known else None,
                }
            for row in db.execute(
                    "SELECT credential,MAX(started_at) AS last_at,model,outcome,status_code "
                    "FROM requests WHERE credential IS NOT NULL AND credential!='' GROUP BY credential").fetchall():
                entry = out.setdefault(row["credential"], {
                    "requests": 0, "success": 0, "error": 0, "success_rate": None,
                    "input_tokens": None, "output_tokens": None, "cache_read_tokens": None,
                    "total_tokens": None, "credit": None, "avg_duration_ms": None,
                })
                entry["last_request_at"] = row["last_at"]
                entry["last_model"] = row["model"]
                entry["last_outcome"] = row["outcome"]
                entry["last_status_code"] = row["status_code"]
            return out
        return self._read_run(fetch, {})

    def api_key_stats(self, now=None):
        """Return approximate rolling-24-hour aggregates keyed by API key id."""
        now = time.time() if now is None else float(now)
        start = int(now // 3600) * 3600 - 23 * 3600

        def fetch(db):
            result = {}
            rows = db.execute(
                "SELECT dimension_key,payload FROM stats_hourly "
                "WHERE dimension='api_key' AND bucket>=?", (start,)).fetchall()
            for row in rows:
                target = result.setdefault(row[0], {"requests": 0, "success": 0, "error": 0,
                                                     "total_tokens": None, "credit": None})
                stats = json.loads(row[1])
                for key in ("requests", "success", "error"):
                    target[key] += stats.get(key) or 0
                for key in ("total_tokens", "credit"):
                    value = stats.get(key)
                    if isinstance(value, (int, float)):
                        target[key] = (target[key] or 0) + value
            return {"degraded": False, "items": result}

        return self._read_run(fetch, {"degraded": True, "items": {}})

    def credit_samples(self, since):
        """Per-request upstream charges with their token counts, oldest first.

        Only requests whose upstream usage reported a credit figure are returned; the
        model is the upstream one, since billing follows what was actually sent.
        """
        def fetch(db):
            rows = db.execute(
                "SELECT started_at, profile, COALESCE(json_extract(payload,'$.upstream_model'), model) AS model, "
                "json_extract(payload,'$.credit') AS credit, "
                "COALESCE(json_extract(payload,'$.input_tokens'),0) AS input_tokens, "
                "COALESCE(json_extract(payload,'$.cache_read_tokens'),0) AS cache_read_tokens, "
                "COALESCE(json_extract(payload,'$.output_tokens'),0) AS output_tokens "
                "FROM requests WHERE started_at>=? AND json_extract(payload,'$.credit') IS NOT NULL "
                "AND profile IS NOT NULL "
                # Probes are logged too, but their calibrated samples come from the probe table.
                "AND COALESCE(json_extract(payload,'$.protocol'),'')!='rate_probe' "
                "ORDER BY started_at", (since,)).fetchall()
            return [dict(row) for row in rows if row["model"]]
        return self._read_run(fetch, [])

    def storage(self):
        # Opening the storage/dashboard page keeps incremental cleanup moving
        # with the same bounded write slice; heavy scans stay read-only.
        self._run(lambda db: self._prune(), write=True)

        def fetch(db):
            self._epoch = db.execute("SELECT epoch FROM state").fetchone()[0]
            page_size = db.execute("PRAGMA page_size").fetchone()[0]
            freelist = db.execute("PRAGMA freelist_count").fetchone()[0]
            return {**dict(db.execute("SELECT logical_bytes,request_count,event_count,ingest_count FROM detail_accounting WHERE id=1").fetchone()),
                    "pending_cleanup": self._cleanup_pending(db=db),
                    "page_count": db.execute("PRAGMA page_count").fetchone()[0],
                    "freelist_pages": freelist, "reclaimable_bytes": freelist * page_size}
        result = self._read_run(fetch, {"logical_bytes": None, "pending_cleanup": None,
                                        "reclaimable_bytes": None})
        sizes = {}
        for key, suffix in (("db_bytes", ""), ("wal_bytes", "-wal"), ("shm_bytes", "-shm")):
            try:
                sizes[key] = Path(str(self.path) + suffix).lstat().st_size
            except FileNotFoundError:
                sizes[key] = 0
            except OSError as exc:
                self._fault(exc)
                sizes[key] = None
        recent = self._recent_failures()
        return {**result, **sizes, "max_bytes": self.max_bytes, "retention_days": self.retention_days,
                "preview_limit": self.preview_limit, "schema_version": SCHEMA_VERSION, "epoch": self._epoch,
                "degraded": bool(recent), "recent_failures": recent, "failure_count": self.failure_count,
                "transient_contention": self._recent_transients(), "transient_count": self.transient_count,
                "dropped_records": self.dropped_records, "last_error": self.last_error,
                "last_failure_at": self.last_failure_at,
                "closed": self._closed, "budget_scope": "details_logical_bytes",
                "fault_counter_scope": "process_lifetime", "automatic_vacuum": False,
                "lock_timeout_ms": 250, "sql_deadline_ms": 1000}

    def clear(self, scope="details"):
        if scope not in ("details", "all"):
            raise ValueError("invalid clear scope")
        def commit(db):
            for table in ("requests", "events"):
                db.execute(f"DELETE FROM {table}")
            db.execute("UPDATE detail_accounting SET cleanup_target=NULL WHERE id=1")
            db.execute("UPDATE state SET detail_generation=detail_generation+1,cleared_at=? WHERE id=1", (time.time(),))
            if scope == "all":
                for table in ("stats_hourly", "stats_daily", "stats_totals", "ingest"):
                    db.execute(f"DELETE FROM {table}")
                db.execute("UPDATE state SET epoch=epoch+1 WHERE id=1")
            epoch = db.execute("SELECT epoch FROM state").fetchone()[0]
            return {"ok": True, "scope": scope, "epoch": epoch, "aggregates_preserved": scope == "details"}
        return self._run(commit, {"ok": False, "scope": scope}, write=True,
                         on_commit=lambda result: setattr(self, "_epoch", result["epoch"]))

    def archive(self, days):
        if not isinstance(days, int) or isinstance(days, bool) or not 1 <= days <= 3650:
            raise ValueError("invalid archive window")
        cutoff = time.time() - days * 86400
        if not self._archive_lock.acquire(timeout=0.25):
            self._fault(TimeoutError())
            return {"ok": False}
        def step(callback, write=False):
            if not self._lock.acquire(timeout=0.25):
                raise TimeoutError()
            try:
                if self._closed:
                    raise RuntimeError("closed")
                deadline = time.monotonic() + 1
                self._sql_deadline = deadline
                self._db.set_progress_handler(lambda: int(time.monotonic() > deadline), 1000)
                if write:
                    self._db.execute("BEGIN IMMEDIATE")
                result = callback()
                if write:
                    self._db.execute("COMMIT")
                return result
            except Exception:
                if not self._closed:
                    try:
                        if self._db.in_transaction:
                            self._db.execute("ROLLBACK")
                    except sqlite3.Error:
                        pass
                raise
            finally:
                if not self._closed:
                    self._db.set_progress_handler(None, 0)
                self._lock.release()
        target = None
        try:
            has_old = step(lambda: (
                self._db.execute("SELECT 1 FROM requests WHERE started_at<? LIMIT 1", (cutoff,)).fetchone()
                or self._db.execute("SELECT 1 FROM events WHERE started_at<? LIMIT 1", (cutoff,)).fetchone()))
            if not has_old:
                return {"ok": True, "archived_requests": 0, "archived_events": 0, "file": None}
            directory = Path(str(self.path)).parent / "archives"
            directory.mkdir(mode=0o700, exist_ok=True)
            name = f"audit-{time.strftime('%Y%m%d-%H%M%S', time.gmtime(cutoff))}-{uuid.uuid4().hex[:8]}.jsonl"
            target = directory / name
            tmp = target.with_suffix(".tmp")
            request_ids: list[str] = []
            event_ids: list[str] = []
            try:
                with open(tmp, "x", encoding="utf-8") as handle:
                    # Short per-batch lock holds let live record_request/event calls
                    # interleave within their 250ms lock budget while file I/O runs unlocked.
                    last = (0.0, "")
                    while True:
                        rows = step(lambda last=last: self._db.execute(
                            "SELECT id,started_at,model,profile,credential,outcome,status_code,payload,client_ip,api_key "
                            "FROM requests WHERE started_at<? AND (started_at,id)>(?,?) "
                            "ORDER BY started_at,id LIMIT 2000",
                            (cutoff, *last)).fetchall())
                        if not rows:
                            break
                        for row in rows:
                            handle.write(json.dumps(
                                {"kind": "request", "id": row[0], "started_at": row[1], "model": row[2],
                                 "profile": row[3], "credential": row[4], "outcome": row[5],
                                 "status_code": row[6], "payload": json.loads(row[7]), "client_ip": row[8],
                                 "api_key": row[9]},
                                ensure_ascii=False) + "\n")
                            request_ids.append(row[0])
                        last = (rows[-1][1], rows[-1][0])
                    last = (0.0, "")
                    while True:
                        rows = step(lambda last=last: self._db.execute(
                            "SELECT id,started_at,kind,action,payload FROM events "
                            "WHERE started_at<? AND (started_at,id)>(?,?) ORDER BY started_at,id LIMIT 2000",
                            (cutoff, *last)).fetchall())
                        if not rows:
                            break
                        for row in rows:
                            handle.write(json.dumps(
                                {"kind": "event", "id": row[0], "started_at": row[1], "event_kind": row[2],
                                 "action": row[3], "payload": json.loads(row[4])},
                                ensure_ascii=False) + "\n")
                            event_ids.append(row[0])
                        last = (rows[-1][1], rows[-1][0])
                    handle.flush()
                    os.fsync(handle.fileno())
                os.chmod(tmp, 0o600)
                os.replace(tmp, target)
                dir_fd = os.open(directory, os.O_RDONLY)
                try:
                    os.fsync(dir_fd)
                finally:
                    os.close(dir_fd)
            except Exception:
                try:
                    tmp.unlink()
                except OSError:
                    pass
                raise
            # Delete only the exact exported detail rows in short slices; ingest dedup
            # keys stay until _expire() prunes them at retention_days.
            for sql, ids in (("DELETE FROM requests WHERE id=?", request_ids),
                             ("DELETE FROM events WHERE id=?", event_ids)):
                for i in range(0, len(ids), 500):
                    params = [(item,) for item in ids[i:i + 500]]
                    step(lambda sql=sql, params=params: self._db.executemany(sql, params), write=True)
            return {"ok": True, "archived_requests": len(request_ids),
                    "archived_events": len(event_ids), "file": name}
        except Exception as exc:
            if target is not None:
                try:
                    target.unlink()
                except OSError:
                    pass
            self._fault(exc)
            return {"ok": False}
        finally:
            self._archive_lock.release()

    def configure(self, max_bytes=None, retention_days=None, preview_limit=None):
        values = (self.max_bytes if max_bytes is None else max_bytes,
                  self.retention_days if retention_days is None else retention_days,
                  self.preview_limit if preview_limit is None else preview_limit)
        self._validate(*values)
        def commit(db):
            # Resolve unspecified settings under the lock, not from a stale
            # snapshot taken before another configure() completed.
            current = (self.max_bytes if max_bytes is None else max_bytes,
                       self.retention_days if retention_days is None else retention_days,
                       self.preview_limit if preview_limit is None else preview_limit)
            self._prune(max_bytes=current[0], retention_days=current[1])
            return {"ok": True, "max_bytes": current[0], "retention_days": current[1], "preview_limit": current[2],
                    "pending_cleanup": self._cleanup_pending(current[0], current[1], db=db)}
        def publish(result):
            self.max_bytes, self.retention_days, self.preview_limit = (
                result["max_bytes"], result["retention_days"], result["preview_limit"])
        return self._run(commit, {"ok": False}, write=True, on_commit=publish)

    def close(self):
        if self._closed:
            return
        def finish(db):
            db.execute("PRAGMA wal_checkpoint(PASSIVE)")
            db.close()
            self._closed = True
        self._run(finish)
