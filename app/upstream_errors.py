"""Classify upstream evidence independently of routing and credential state."""

from dataclasses import dataclass
import json
import math
import re
import threading
import time
from urllib.parse import urlsplit

from app.content_filter import is_filter_payload
from app.safe_logging import format_log_body


MODEL_FORBIDDEN_CODES = frozenset({"11158"})
_MODEL_CODES = frozenset({"11102", "11129", "11134", "11148", "11150", "11158"})
_NOT_SERVABLE = re.compile(r"service info not found|model .{0,80}not (?:found|supported)", re.I)
_FORBIDDEN = re.compile(r"is not allowed for (?:user type|this account|your )", re.I)
_QUEUE_FULL = re.compile(rb"queue[\s._-]*full", re.I)
_RESTRICTED = re.compile(r"账号存在异常行为|restricted\s+due\s+to\s+unusual\s+activity", re.I)
_ILLEGAL = re.compile(r"\brequest\s+illegal\b", re.I)
_RATE_LIMIT = re.compile(r"rate[ _-]?limit|too many requests|请求过于频繁|请求频率|限流", re.I)
_AUTH = re.compile(r"\b(?:token (?:expired|invalid)|invalid token|unauthorized|authentication failed)\b", re.I)


def error_payload(raw: bytes) -> dict | None:
    if not raw:
        return None
    try:
        value = json.loads(raw.decode("utf-8", "replace"))
    except (ValueError, RecursionError):
        return None
    return value if isinstance(value, dict) else None


def _field(nodes, keys, limit, *, numeric=False):
    for node in nodes:
        for key in keys:
            value = node.get(key)
            if numeric and type(value) is int:
                value = str(value)
            if isinstance(value, str) and value.strip():
                return value.strip()[:limit]
    return None


def _nodes(payload):
    # The outer code can be the literal "error"; prefer the inner business verdict.
    inner = payload.get("error")
    return (inner, payload) if isinstance(inner, dict) else (payload,)


def diagnostic_from_payload(payload):
    if not isinstance(payload, dict):
        return None, None, None
    nodes = _nodes(payload)
    code = _field(nodes, ("code", "errCode", "error_code"), 64, numeric=True)
    message = _field(nodes, ("msg", "message"), 256)
    return code, message, format_log_body(payload, 256 * 1024) or None


def _display_matches(nodes, pattern):
    # Only the actual display fields are evidence, not actions, IDs or echoed input.
    for node in nodes:
        display = node.get("displayMsg")
        values = (display.get("zh"), display.get("en")) if isinstance(display, dict) else (display,)
        if any(isinstance(v, str) and pattern.search(v[:512]) for v in values):
            return True
    return False


@dataclass(frozen=True, slots=True)
class Verdict:
    kind: str
    code: str | None
    message: str | None
    body: str | None
    request_id: str | None
    model_code: str | None = None
    filtered: bool = False

    @property
    def terminal(self):
        """Never spread these refusals to another account, model or paid route."""
        return (self.filtered or self.kind in ("restriction", "channel", "access_denied", "queue_full",
                                               "model_busy", "quota")
                or self.code in ("11140", "6004")
                or (self.kind == "request" and bool(_ILLEGAL.search(self.message or ""))))


def classify(status: int, raw: bytes) -> Verdict:
    """HTTP 200 here denotes a failed stream frame or business envelope, not success."""
    payload = error_payload(raw)
    code, message, body = diagnostic_from_payload(payload)
    msg = message or ""
    nodes = _nodes(payload) if payload else ()
    request_id = _field((payload,), ("requestId", "request_id", "RequestId"), 64) if payload else None
    filtered = is_filter_payload(payload)
    model_code = None
    if filtered:
        kind = "request"
    elif code in ("11128", "11-128"):
        kind = "channel"
    elif status in (200, 429, 503) and (code == "6021" or _QUEUE_FULL.search(raw[:512])):
        kind = "queue_full"
    elif code == "14018":
        kind = "quota"
    elif code == "14003":
        kind = "model_busy"
    elif code == "6004" or (code == "11140" and (
            _RATE_LIMIT.search(msg) or _display_matches(nodes, _RATE_LIMIT))):
        kind = "rate_limit"
    elif code in _MODEL_CODES or (status in (400, 404) and (_FORBIDDEN.search(msg) or _NOT_SERVABLE.search(msg))):
        kind = "model"
        if status in (400, 404) and (code in ("11102", "11158") or code not in _MODEL_CODES):
            model_code = "11158" if code in MODEL_FORBIDDEN_CODES or _FORBIDDEN.search(msg) else "11102"
    elif ((code == "11140" and (_ILLEGAL.search(msg) or msg.casefold() == "restricted"))
          or ((code == "11140" or status in (200, 403))
              and (_RESTRICTED.search(msg) or _display_matches(nodes, _RESTRICTED)))):
        kind = "restriction"
    elif code == "11140" or _ILLEGAL.search(msg):
        kind = "request"
    elif status == 403 and not _AUTH.search(msg) and code in (None, "403", "error", "forbidden", "access_denied"):
        kind = "access_denied"
    elif status in (401, 403):
        kind = "auth"
    elif status == 429:
        kind = "rate_limit"
    elif 400 <= status < 500:
        kind = "request"
    elif status >= 500:
        kind = "server"
    else:
        kind = "unknown"
    return Verdict(kind, code, message, body, request_id, model_code, filtered)


class AccessCircuit:
    """Two independent opaque 403s on a fixed upstream host stop dials for one minute."""

    WINDOW = 60

    def __init__(self):
        self._lock = threading.Lock()
        # One witness per host suffices. None means open; in-flight responses never extend it.
        self._hosts: dict[str, tuple[str | None, float]] = {}

    def denied(self, url, identity) -> bool:
        if not identity:
            return False
        host = urlsplit(url).hostname
        with self._lock:
            now = time.monotonic()
            witness, until = self._hosts.get(host, (None, 0))
            if until > now and witness is None:
                return False
            opened = until > now and witness != identity
            self._hosts[host] = (None if opened else identity, now + self.WINDOW)
            return opened

    def remaining(self, url) -> int:
        if not self._hosts:
            return 0
        host = urlsplit(url).hostname
        with self._lock:
            state = self._hosts.get(host)
            if not state:
                return 0
            witness, until = state
            delay = until - time.monotonic()
            if delay <= 0:
                del self._hosts[host]
                return 0
            return math.ceil(delay) if witness is None else 0
