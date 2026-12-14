"""Probe accounts the upstream parked with 403 / 11140, one real chat request at a time.

B1 treats that verdict as durable: the credential is disabled in the control store with no
expiry, and nothing in the gateway ever puts it back on its own. The consequence is that a
restricted account can only return by hand, even though the platform itself is documented
(and observed) to lift restrictions after one to three working days. This module is the one
automated way back, and it is deliberately the narrowest request that can carry the verdict:

* one real POST to /v2/chat/completions, the same endpoint the refusal came from — probing
  credits, catalogs, models or refresh returns 200 for a restricted account (report 30 A4),
  so those endpoints cannot answer the question at all;
* the first message is a system message, because the international gateway rejects a
  user-first conversation with 400 / 11128 and that would look like a dead account;
* a small output cap, since what is being tested is the credential, not the model.

The cost of a wrong "still restricted" is one request every six hours per account; the cost
of never probing is an account that can only be recovered by an operator who remembers it.
Report 21 recommends manual-only probes, and this module deliberately goes further: a switch
exists (restricted_probe), a floor exists (restricted_probe_interval_s), three consecutive
11140 answers back the account off to a day, and one cycle never probes more than one account.
"""
from __future__ import annotations

import sqlite3
import threading
import time
from typing import NamedTuple
import uuid

import httpx

from . import model_policy, model_rates, rate_measurement
from .audit_store import safe_label
from .client_profiles import chat_headers
from .site_routing import chat_url_for_headers, profile_for_headers
from .upstream_errors import classify
from .upstream_io import ChatSSEAccumulator, UpstreamResponseError, open_backend_stream_sync

# Same request shape as the rate probe, minus the billing calibration: a fixed nonce'd prompt
# so no earlier probe is a cache hit, and one small completion.
PROBE_SYSTEM_PROMPT = "You are a helpful assistant."
PROBE_MAX_OUTPUT_TOKENS = 16
PROBE_CONVERSATION_PREFIX = "restricted-probe-"
# Three consecutive 11140 answers back the account off to a day: the platform is not going to
# change its mind about a credential it has now refused four times.
PROBE_FAIL_THRESHOLD = 3
PROBE_BACKOFF_S = 24 * 3600
# How often the loop looks for a due account. The floor between two probes of one account is
# the setting, so this only bounds how late a due probe can run.
PROBE_TICK_S = 300
PROBE_MAX_BYTES = 64 * 1024
PROBE_SECONDS = 60
REQUEST_TIMEOUT = httpx.Timeout(PROBE_SECONDS, connect=10, write=15)

# Never queue another billable turn behind a manual or scheduled probe. Reading the
# management view must still be possible while upstream is sending its answer.
_probe_lock = threading.Lock()
_lock = threading.Lock()
# account_key -> {"last_at", "fails", "last_status", "last_code", "released_at"}
_state: dict[str, dict] = {}


def reset_state():
    """Forget every probe record (used by tests and by a manual reset)."""
    with _lock:
        _state.clear()


def state_of(account_key):
    with _lock:
        row = _state.get(account_key)
        return dict(row) if row else {}


def view(config):
    """Per-account probe records for the management views, newest attempt first."""
    rows = []
    with _lock:
        for key, row in _state.items():
            rows.append({"account_key": key, **{name: row.get(name) for name in
                                                ("last_at", "fails", "last_status", "last_code",
                                                 "released_at", "trigger", "message")}})
    rows.sort(key=lambda item: item.get("last_at") or 0, reverse=True)
    return {"enabled": config.get("restricted_probe") is True,
            "interval_s": _interval(config), "fail_threshold": PROBE_FAIL_THRESHOLD,
            "backoff_s": max(_interval(config), PROBE_BACKOFF_S), "accounts": rows}


def _interval(config):
    value = config.get("restricted_probe_interval_s")
    return float(value) if isinstance(value, (int, float)) and value > 0 else 21600.0


def _now():
    return time.time()


def restricted_entries(config, policy=None):
    """Pool entries whose control-store record carries the upstream restriction verdict."""
    pool = config.get("cred_pool")
    if pool is None:
        return []
    policy = policy or model_policy.view(config)
    out = []
    for entry in pool.entries():
        identity = entry.get("account_key")
        if not identity or policy.credential(entry).get("auto_disabled"):
            continue
        restriction = model_policy.credential_restriction(config, entry, policy)
        if restriction["restricted"]:
            out.append((entry, restriction))
    return out


def due_at(config, identity, restricted_at, record=None):
    """The next instant this account may be probed again."""
    record = record if record is not None else state_of(identity)
    # A previous release must not make a newly restricted account immediately due.
    base = max(record.get("last_at") or 0.0, restricted_at or 0.0)
    interval = _interval(config)
    if (record.get("fails") or 0) >= PROBE_FAIL_THRESHOLD:
        interval = max(interval, PROBE_BACKOFF_S)
    return base + interval


def _probe_model(gateway, entry):
    """A model this account's own catalog serves, free-rate ones first."""
    catalogs = gateway.CONFIG.get("account_catalogs") or {}
    account = catalogs.get(entry.get("account_key")) or {}
    scope = gateway._catalog_account_scope(account, "serves") if account else []
    items = gateway._usable_models(scope) if scope else []
    if not items:
        return None
    free = [item for item in items if model_rates.is_free_multiplier(item.get("credits"))]
    return (free or items)[0]["id"]


class _ChatVerdict(NamedTuple):
    status: int | None
    code: str | None
    message: str
    passed: bool = False
    restricted: bool = False


def _upstream_error(status, raw):
    verdict = classify(status, raw)
    code = safe_label(verdict.code, 64)
    if verdict.kind == "restriction":
        return _ChatVerdict(status, code, "上游仍判定账号受限", restricted=True)
    if status == 200:
        return _ChatVerdict(status, code or "sse_error", "推理流返回错误，未解除停权")
    return _ChatVerdict(status, code, f"上游探活请求失败（HTTP {status}）")


def _validate_sse(raw):
    """Only a complete, unfiltered answer to this plain-text prompt proves recovery."""
    invalid = _ChatVerdict(200, "invalid_sse", "推理流无效或不完整，未解除停权")
    chat = ChatSSEAccumulator(max_collect_bytes=PROBE_MAX_BYTES)
    try:
        for line in raw.decode("utf-8").splitlines():
            done = chat.done
            field = chat.feed_line(line)
            # The general Chat path tolerates unknown fields and malformed trailers.
            # A recovery verdict needs a clean stream, including everything after DONE.
            if done and line.strip() and not line.startswith(":"):
                return invalid
            if (field and not field.startswith((":", "id:", "retry:"))
                    and field not in ("event: message", "event:message")):
                return invalid
        result = chat.result()
    except UpstreamResponseError as error:
        return _upstream_error(200, error.raw)
    except (UnicodeError, RecursionError, httpx.RemoteProtocolError):
        return invalid
    if chat.filter_detector.detected or result["refusal"] or result["finish_reason"] == "refusal":
        return _ChatVerdict(200, "refusal", "上游拒绝回答，未解除停权")
    if result["finish_reason"] not in (None, "stop") or result["tool_calls"] or not result["content"].strip():
        return invalid
    return _ChatVerdict(200, None, "", passed=True)


def _one_chat(gateway, entry, model):
    """Issue exactly one POST, including for a channel refusal. Never retry a probe."""
    cm = entry["cm"]
    with cm._lock:
        headers = cm.get_headers()
        generation = cm._generation
        if entry.get("generation") != generation and (
                cm.summary().get("account_key") != entry["account_key"] or cm._generation != generation):
            return _ChatVerdict(None, "credential_changed", "凭证已变化，未发送探活请求")
    headers.update(gateway._dynamic_request_headers(None))
    headers["X-Conversation-ID"] = PROBE_CONVERSATION_PREFIX + uuid.uuid4().hex
    headers["Accept"] = "text/event-stream"
    headers = chat_headers(headers)
    profile = profile_for_headers(headers)
    routed = gateway._upstream_model(model, profile)
    body = {"model": routed, "stream": True, "stream_options": {"include_usage": True},
            "max_tokens": PROBE_MAX_OUTPUT_TOKENS,
            "messages": [{"role": "system", "content": PROBE_SYSTEM_PROMPT},
                         {"role": "user", "content": rate_measurement.probe_prompt()}]}
    url = chat_url_for_headers(headers)
    if gateway.CONFIG["cred_pool"].access_circuit.remaining(url):
        return _ChatVerdict(None, "shared_outage", "上游站点暂时不可用，本次未发送探活请求")
    started = time.monotonic()
    status = None
    try:
        with httpx.Client(follow_redirects=False) as client:
            with open_backend_stream_sync(client, url, headers=headers, body=body,
                                          timeout=REQUEST_TIMEOUT) as (response, raw):
                status = response.status_code
                if status == 200:
                    mime = response.headers.get("content-type", "").partition(";")[0].strip().lower()
                    if mime != "text/event-stream":
                        return _ChatVerdict(status, "invalid_sse", "上游未返回推理流，未解除停权")
                # Bound *all* decoded bytes, not just output tokens or complete SSE lines.
                # Non-200 bodies are normally still unread on the synchronous path.
                if raw is None:
                    raw = bytearray()
                    for chunk in response.iter_bytes():
                        if time.monotonic() - started > PROBE_SECONDS:
                            return _ChatVerdict(status, "ReadTimeout", "探活响应超时，未解除停权")
                        if len(raw) + len(chunk) > PROBE_MAX_BYTES:
                            return _ChatVerdict(status, "response_too_large", "探活响应过大，未解除停权")
                        raw.extend(chunk)
                if time.monotonic() - started > PROBE_SECONDS:
                    return _ChatVerdict(status, "ReadTimeout", "探活响应超时，未解除停权")
                return _validate_sse(raw) if status == 200 else _upstream_error(status, bytes(raw))
    except httpx.HTTPError as error:
        return _ChatVerdict(status, type(error).__name__, "探活请求传输失败，未解除停权")


def _skipped(code, message):
    return {"ok": False, "status": None, "code": code, "released": False, "message": message}


def probe(gateway, entry, *, trigger="auto"):
    """Reserve the one probe slot and recheck eligibility before sending anything."""
    if not _probe_lock.acquire(blocking=False):
        return _skipped("probe_busy", "已有探活请求正在进行") if trigger == "manual" else None
    try:
        return _probe(gateway, entry, trigger)
    finally:
        _probe_lock.release()


def _probe(gateway, entry, trigger):
    config = gateway.CONFIG
    identity = entry.get("account_key")
    if not identity:
        return _skipped(None, "账号指纹缺失")
    policy = model_policy.view(config)
    record = policy.credential(entry)
    if record.get("restricted") is not True or record.get("auto_disabled"):
        return _skipped("not_eligible", "账号不处于可探活的停权状态")
    started = _now()
    if trigger == "auto" and (config.get("restricted_probe") is not True
                              or due_at(config, identity, record.get("restricted_at")) > started):
        return None
    model = _probe_model(gateway, entry)
    if not model:
        result = _ChatVerdict(None, "no_model", "账号目录里没有可用模型，等下一次")
    else:
        try:
            result = _one_chat(gateway, entry, model)
        except (httpx.HTTPError, OSError, RuntimeError, ValueError) as error:
            result = _ChatVerdict(None, type(error).__name__, "探活请求失败，未解除停权")
    released = result.passed and _release(config, entry, policy.revision)
    if result.passed and not released:
        result = _ChatVerdict(200, "release_failed", "账号状态已变化或解除停权写入失败，请刷新后检查")
    _record(identity, started, result, trigger, released)
    if model:
        _event(gateway, identity, result, released)
    return {"ok": released, "status": result.status, "code": result.code, "released": released,
            "message": result.message, "model": model}


def _record(identity, started, result, trigger, released):
    with _lock:
        row = _state.setdefault(identity, {"fails": 0})
        row.update(last_at=started, last_status=result.status, last_code=result.code, trigger=trigger,
                   message=result.message, released_at=started if released else None)
        if released:
            row["fails"] = 0
        elif result.restricted:
            row["fails"] += 1


def _release(config, entry, revision):
    """Never use a good answer to override a newer restriction or a manual disable."""
    cm = entry["cm"]
    identity = entry["account_key"]
    try:
        with cm._lock:
            if cm.summary().get("account_key") != identity:
                return False
            return config["control_store"].clear_restricted(identity, revision=revision)
    except (sqlite3.Error, OSError, RuntimeError, ValueError):
        return False


def _event(gateway, identity, result, released):
    """One metadata-only audit row per attempted chat; no upstream text or response."""
    store = gateway.CONFIG.get("audit_store")
    action = getattr(store, "event", None)
    if not callable(action):
        return
    try:
        action("runtime", "credential.restricted_probe", {
            "credential": safe_label(identity), "status_code": result.status,
            "code": safe_label(result.code), "outcome": "success" if released else "error"})
    except Exception:
        pass  # Audit owns its own failure mode; a probe must not fail because of logging.


def run_once(gateway):
    """Probe at most one due restricted account; returns its result or None."""
    config = gateway.CONFIG
    if config.get("restricted_probe") is not True:
        return None
    now = _now()
    candidate = None
    for entry, restriction in restricted_entries(config):
        due = due_at(config, entry["account_key"], restriction.get("restricted_at"))
        if due <= now and (candidate is None or due < candidate[0]):
            candidate = due, entry
    if candidate is not None:
        return probe(gateway, candidate[1], trigger="auto")


def probe_now(gateway, identity):
    """An operator can bypass the automatic switch and floor, not another active probe."""
    pool = gateway.CONFIG.get("cred_pool")
    if pool is None:
        return _skipped(None, "账号池未就绪")
    entry = next((item for item in pool.entries() if item.get("account_key") == identity), None)
    if entry is None:
        return _skipped(None, "账号不存在")
    return probe(gateway, entry, trigger="manual")


def loop(gateway):
    """Background loop: one due probe per tick, skipped entirely while the switch is off."""
    while True:
        try:
            run_once(gateway)
        except Exception as error:
            gateway._log(f"[probe] 循环异常: {type(error).__name__}")
        time.sleep(PROBE_TICK_S)
