"""Bound upstream retries and prohibit replay after a response has opened."""

import asyncio
import gzip
import hashlib
from contextlib import asynccontextmanager, contextmanager
from datetime import timezone
from email.utils import parsedate_to_datetime
from io import StringIO
import math
import re
import time

import json
import httpx

from app.content_filter import ContentFilterDetector
from app.upstream_errors import classify
from app.upstream_compat import should_channel_fallback
from app.site_routing import profile_for_headers


class UpstreamResponseError(Exception):
    """Preserve upstream HTTP status and error bytes for protocol-specific mapping."""

    def __init__(self, status, raw, *, retry_after=None, verdict=None):
        self.status = status
        self.raw = raw
        self.verdict = verdict
        self.retry_after = retry_after
        self.headers = {"Retry-After": str(retry_after)} if retry_after is not None else {}
        super().__init__(f"upstream HTTP {status}")


class UpstreamFrameError(UpstreamResponseError):
    """A business error delivered inside a successful HTTP response; never replay."""


class UpstreamProtocolError(httpx.RemoteProtocolError):
    """Upstream SSE content is malformed or incomplete; replaying it cannot help."""

    code = "invalid_sse"


class EmptyResponseError(UpstreamResponseError):
    """Keep the existing empty_response wire payload and a separate safe audit category."""

    def __init__(self, *, tool_output=False, truncated=False):
        self.code = "invalid_tool_identity" if tool_output else "invalid_sse"
        if tool_output:
            self.tool_reason = "truncated_call" if truncated else "missing_calls"
        raw = {"error": {"type": "upstream_error", "code": "empty_response",
                         "message": "Upstream SSE ended without output"}}
        super().__init__(502, json.dumps(raw).encode("utf-8"))


class UpstreamTimeout(httpx.ReadTimeout):
    """Upstream sent nothing within the TTFB window or the stream went idle.

    Subclasses httpx.ReadTimeout so existing ``except httpx.HTTPError`` handlers
    keep working; callers opt into failover by matching this type explicitly.
    """


class UpstreamHTTPError(UpstreamResponseError):
    """Distinguish actual upstream HTTP errors from failures synthesized while collecting a response."""

    def __init__(self, status, raw, *, retry_after=None, from_channel_fallback=False, verdict=None):
        super().__init__(status, raw, retry_after=retry_after, verdict=verdict or classify(status, raw))
        self.from_channel_fallback = from_channel_fallback


MAX_RETRY_AFTER = 86400
MAX_TOOL_CALLS = 256


class StreamOutputBudget:
    """Bound retained output and deferred protocol events across validators and adapters."""

    def __init__(self, max_bytes: int = 0):
        self.max_bytes = max(0, int(max_bytes or 0))
        self.used_bytes = 0

    def charge(self, size: int) -> None:
        if not self.max_bytes:
            return
        used = self.used_bytes + max(0, int(size))
        if used > self.max_bytes:
            raise UpstreamResponseError(502, json.dumps({"error": {
                "message": f"upstream response exceeds the {self.max_bytes}-byte collection budget",
                "type": "upstream_error", "code": "response_too_large"}}).encode())
        self.used_bytes = used

    def charge_text(self, value: str) -> None:
        self.charge(len(value) if value.isascii() else len(value.encode("utf-8")))


def new_tool_state() -> dict:
    """Return the state shared by the accumulator and protocol adapters."""
    return {
        "id": None,
        "name": None,
        "arguments": "",
        "identity_complete": False,
        "identity_emitted": False,
        "_argument_phase": False,
    }


def _tool_identity_ready(state: dict, declared_names=None, *, terminal: bool = False) -> bool:
    """Use the argument phase or terminal marker as the metadata boundary, not string shapes."""
    identity = (state.get("id"), state.get("name"))
    if not all(isinstance(value, str) and value for value in identity):
        return False
    if not terminal and not state.get("_argument_phase"):
        return False
    return not declared_names or identity[1] in declared_names


def tool_identity_complete(state: dict, declared_names=None, *, terminal: bool = False) -> bool:
    """Refresh and return whether a tool identity is safe to expose."""
    ready = _tool_identity_ready(state, declared_names, terminal=terminal)
    state["identity_complete"] = ready
    return ready


def seal_tool_identity(state: dict, declared_names=None) -> bool:
    """Seal all currently retained identity fields at a terminal boundary."""
    state["_terminal"] = True
    return tool_identity_complete(state, declared_names, terminal=True)


def merge_tool_call_delta(state: dict, tool: dict, *, declared_names=None, charge=None) -> dict:
    """Append Chat metadata fragments without deduplication; keep emitted identities stable."""
    if not isinstance(state, dict):
        raise ValueError("tool state")
    if not isinstance(tool, dict):
        raise ValueError("tool")
    state.setdefault("id", None)
    state.setdefault("name", None)
    state.setdefault("arguments", "")
    state.setdefault("identity_complete", False)
    state.setdefault("identity_emitted", False)
    state.setdefault("_argument_phase", False)
    function = tool.get("function", {})
    if not isinstance(function, dict):
        raise ValueError("function")

    def merge_field(key: str, piece) -> None:
        if piece is None:
            return
        if not isinstance(piece, str):
            raise ValueError(key)
        if not piece:
            return
        current = state.get(key) or ""
        if state.get("identity_emitted"):
            if piece == current:
                return
            raise ValueError("conflicting tool identity")
        # A repeated prefix can be a real delta ("tes" + "t"), not a retransmission.
        if charge is not None:
            charge(piece)
        state[key] = current + piece

    merge_field("id", tool.get("id"))
    merge_field("name", function.get("name"))
    piece = function.get("arguments") or ""
    if not isinstance(piece, str):
        raise ValueError("arguments")
    if piece:
        if charge is not None:
            charge(piece)
        state["arguments"] = (state.get("arguments") or "") + piece
        state["_argument_phase"] = True
    tool_identity_complete(state, declared_names, terminal=bool(state.get("_terminal")))
    return state


def seal_tool_identities(states, declared_names=None) -> None:
    """Seal every state in a tracker at the upstream terminal boundary."""
    for state in (states or {}).values():
        if isinstance(state, dict):
            seal_tool_identity(state, declared_names)


# The email parser alone accepts trailing junk, including a second, conflicting date.
_HTTP_DATE_RE = re.compile(
    r"(?:(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} [a-z]{3} \d{4}"
    r"|(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), \d{2}-[a-z]{3}-\d{2})"
    r" \d{2}:\d{2}:\d{2} GMT"
    r"|(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) [a-z]{3} [ \d]\d \d{2}:\d{2}:\d{2} \d{4})",
    re.IGNORECASE,
)


def _retry_text(value) -> str:
    if not isinstance(value, str) or len(value) > 128 or not value.isascii() or not value.isprintable():
        return ""
    return value.strip()


def _retry_delay(seconds) -> int | None:
    return math.ceil(seconds) if 0 <= seconds <= MAX_RETRY_AFTER else None


def parse_retry_after(value, *, now=None) -> int | None:
    """Normalize bounded Retry-After seconds or HTTP dates; ignore invalid or expired values."""
    value = _retry_text(value)
    if value.isdecimal():
        return _retry_delay(int(value))
    if not _HTTP_DATE_RE.fullmatch(value):
        return None
    try:
        deadline = parsedate_to_datetime(value)
        if deadline.tzinfo is None:
            deadline = deadline.replace(tzinfo=timezone.utc)  # Obsolete HTTP asctime uses GMT.
        return _retry_delay(deadline.timestamp() - (time.time() if now is None else now))
    except (TypeError, ValueError, OverflowError):
        return None


def parse_retry_headers(headers, *, now=None) -> int | None:
    """Prefer Retry-After, then relative milliseconds, then an absolute reset epoch."""
    if not headers:
        return None
    milliseconds = reset = None
    for name, value in headers.items():
        if not isinstance(name, str):
            continue
        name = name.lower()
        if name == "retry-after":
            delay = parse_retry_after(value, now=now)
            if delay is not None:
                return delay
        elif name == "retry-after-ms":
            milliseconds = value
        elif name == "x-ratelimit-reset":
            reset = value

    milliseconds = _retry_text(milliseconds)
    if milliseconds.isdecimal():
        delay = _retry_delay(int(milliseconds) / 1000)
        if delay is not None:
            return delay
    reset = _retry_text(reset)
    if not reset.isdecimal():
        return None
    now = time.time() if now is None else now
    deadline = int(reset)
    # Only try epoch milliseconds when epoch seconds cannot fit the allowed window.
    if deadline > now + MAX_RETRY_AFTER:
        deadline /= 1000
    return _retry_delay(deadline - now)


class _InvalidTool(UpstreamProtocolError):
    def __init__(self, tool_reason):
        self.tool_reason = tool_reason
        super().__init__(f"{self.code}: {tool_reason}")


class _InvalidToolIdentity(_InvalidTool):
    code = "invalid_tool_identity"


class _InvalidToolArguments(_InvalidTool):
    code = "invalid_tool_arguments"


def _strip_legacy_call(fields):
    """Discard only an empty legacy envelope. A real function_call has no safe call ID."""
    if not isinstance(fields, dict) or "function_call" not in fields:
        return False
    call = fields.pop("function_call")
    if call in (None, "") or (isinstance(call, dict) and all(
            key in ("name", "arguments") and value in (None, "") for key, value in call.items())):
        return True
    raise _InvalidToolIdentity("unsupported_function_call")


def _append_field(buffer, value, charge, *, snapshot, conflict=UpstreamProtocolError, reason="conflicting snapshot"):
    """Append a delta or the missing suffix of a cumulative field."""
    if value is None:
        return ""
    if snapshot:
        length = buffer.tell()
        if length > len(value) or not value.startswith(buffer.getvalue()):
            raise conflict(reason)
        value = value[length:]
    if value:
        if charge is not None:
            charge(value)
        buffer.write(value)
    return value


def _matches(buffer, value):
    return bool(value) and buffer.tell() == len(value) and buffer.getvalue() == value


def _extends(buffer, value):
    value = value or ""
    return buffer.tell() <= len(value) and value.startswith(buffer.getvalue())


class _CollectedCall:
    def __init__(self):
        self.index = None
        self.wire_index = None
        self.state = None
        self.id = StringIO()
        self.name = StringIO()
        self.arguments = StringIO()
        self.sealed = False
        self.confirmed = False
        self.withheld = False
        self.shared_prefix = False

    def snapshot_row(self, available):
        # A complete snapshot must account for every previous slot. Only its
        # last unmatched row can supply an ID without an index or ID anchor.
        if len(available) == 1:
            i, (index, call_id, name, _) = available[0]
            if index is not None and self.index not in (None, index):
                raise _InvalidToolIdentity("conflicting_index")
            if not self.id.tell():
                if not (self.name.tell() or self.arguments.tell()):
                    raise _InvalidToolIdentity("ambiguous_fragment")
                if not call_id:
                    raise _InvalidToolIdentity("missing_id")
                if not name:
                    raise _InvalidToolIdentity("missing_name")
            return i  # snapshot() still checks every populated field, including sealed identities.
        if self.sealed:
            raise _InvalidToolIdentity("missing_calls")
        if not self.id.tell():
            raise _InvalidToolIdentity("ambiguous_fragment")
        prefixes = [(i, name, args) for i, (index, call_id, name, args) in available
                    if (index is None or self.index in (None, index)) and _extends(self.id, call_id)]
        matches = [i for i, name, args in prefixes
                   if _extends(self.name, name) and _extends(self.arguments, args)]
        if not matches and len(prefixes) == 1:
            if _extends(self.name, prefixes[0][1]):
                raise _InvalidToolArguments("conflicting_arguments")
            raise _InvalidToolIdentity("conflicting_name")
        if len(matches) != 1:
            raise _InvalidToolIdentity("ambiguous_fragment" if matches else "missing_calls")
        return matches[0]

    def snapshot(self, call_id, name, arguments, charge):
        for buffer, value, missing, conflict in (
                (self.id, call_id, "missing_id", "conflicting_id"),
                (self.name, name, "missing_name", "conflicting_name")):
            if buffer.tell():
                if not value:
                    raise _InvalidToolIdentity(missing)
                if self.sealed and not _matches(buffer, value):
                    raise _InvalidToolIdentity(conflict)
            _append_field(buffer, value or "", charge, snapshot=True, conflict=_InvalidToolIdentity, reason=conflict)
        _append_field(self.arguments, arguments or "", charge, snapshot=True,
                      conflict=_InvalidToolArguments, reason="conflicting_arguments")

    def delta(self, call_id, name, arguments, charge, declared_names):
        """Append fragments and report whether the sender repeated the current ID."""
        repeated_id = _matches(self.id, call_id)
        # Decide whether a matching syllable is a reference before locking the ID.
        # With only "haha" declared, both "ha" and the ID may still be fragments.
        name_reference = _matches(self.name, name) and (
            self.confirmed or _name_reference(name, declared_names, repeated_id))
        if call_id and not repeated_id:
            if self.id.tell() and (self.sealed or name_reference):
                raise _InvalidToolIdentity("conflicting_id")
            _append_field(self.id, call_id, charge, snapshot=False)
            self.shared_prefix = False
        if name and not name_reference:
            if self.sealed and self.name.tell():
                raise _InvalidToolIdentity("conflicting_name")
            _append_field(self.name, name, charge, snapshot=False)
        _append_field(self.arguments, arguments, charge, snapshot=False)
        return repeated_id

    def publish(self, declared_names, *, final=False):
        """Publish an append-only prefix, never a complete JSON object before validation."""
        if not final and (self.withheld or (self.shared_prefix and not self.sealed)):
            return None
        state = self.state
        if not state["identity_emitted"]:
            state["id"] = self.id.getvalue()
            state["name"] = self.name.getvalue()
            state["_argument_phase"] = bool(self.arguments.tell())
            if not tool_identity_complete(state, declared_names, terminal=final):
                return None
        start = len(state["arguments"])
        if start == self.arguments.tell():
            return None
        arguments = self.arguments.getvalue()
        # Even a complete-looking call may be contradicted by a later snapshot.
        # Keep the first closing brace and everything after it until the round is safe.
        end = -1 if final else arguments.find("}", start)
        self.withheld = end >= 0
        if end == start:
            return None
        state["arguments"] = arguments[:end] if self.withheld else arguments
        tool = {"index": self.wire_index, "function": {"arguments": state["arguments"][start:]}}
        if not state["identity_emitted"]:
            tool.update(id=state["id"], type="function")
            tool["function"]["name"] = state["name"]
            state["identity_emitted"] = True
        return tool

    def result(self):
        return {"type": "function", "id": self.id.getvalue() or None,
                "function": {"name": self.name.getvalue() or None, "arguments": self.arguments.getvalue()}}


def _name_reference(piece, declared_names, repeated_id):
    """Distinguish a repeated full name from a repeated syllable in a declared name."""
    if not declared_names:
        if repeated_id:
            return True
        raise _InvalidToolIdentity("ambiguous_fragment")
    if piece not in declared_names:
        return False
    doubled = piece + piece
    if any(name.startswith(doubled) for name in declared_names):
        raise _InvalidToolIdentity("ambiguous_fragment")
    return True


class _CollectedTools:
    """Keep upstream attribution separate from stable downstream stream positions."""

    def __init__(self, charge, declared_names, states):
        self.states = states
        self.touched = {} if states is not None else None
        self.charge = charge
        self.declared_names = declared_names
        self.calls = []
        self.by_index = {}
        self.sealed_ids = {}
        self.unsealed = set()

    def _exact(self, index, call_id):
        indexed = self.by_index.get(index)
        if not call_id:
            return indexed
        named = self.sealed_ids.get(call_id)
        if indexed is not None and _matches(indexed.id, call_id):
            if named is not None and named is not indexed:
                raise _InvalidToolIdentity("conflicting_index")
            return indexed
        for slot in self.unsealed:
            # A new explicit index can initially share an ID fragment with another explicit index.
            if index is not None and indexed is None and slot.index is not None:
                continue
            if _matches(slot.id, call_id):
                if named is not None:
                    raise _InvalidToolIdentity("ambiguous_fragment")
                named = slot
        if named is not None and index is not None:
            if named.index not in (None, index) or (indexed is not None and named is not indexed):
                raise _InvalidToolIdentity("conflicting_index")
        return indexed or named

    def _delta_slot(self, index, call_id, name):
        slot = self._exact(index, call_id)
        if slot is not None:
            return slot
        if index is None and not call_id:
            if len(self.calls) > 1:
                raise _InvalidToolIdentity("ambiguous_fragment")
            slot = next(iter(self.calls), None)
            # Another invocation can have the same name. A repeated full
            # name alone is not an anchor, even across single-row frames.
            if slot and _matches(slot.name, name) and (slot.confirmed or name in self.declared_names):
                raise _InvalidToolIdentity("ambiguous_fragment")
            return slot
        if index is None and any(not s.id.tell() for s in self.calls):
            raise _InvalidToolIdentity("ambiguous_fragment")
        if not call_id and any(s.index is None for s in self.calls):
            raise _InvalidToolIdentity("ambiguous_fragment")
        return None

    def snapshot_slots(self, rows):
        """Match all old calls before applying any part of the new snapshot."""
        if len(rows) < len(self.calls):
            raise _InvalidToolIdentity("missing_calls")
        # Indexed snapshots confirm their own slot, even when its full ID
        # equals a sibling's unfinished prefix. Never do this for a delta.
        slots = [self.by_index.get(index) or self._exact(index, call_id) for index, call_id, _, _ in rows]
        matched = [s for s in slots if s is not None]
        known = set(matched)
        if len(known) != len(matched):
            raise _InvalidToolIdentity("conflicting_index")
        available = [(i, row) for i, row in enumerate(rows) if slots[i] is None]
        for old in self.calls:
            if old in known:
                continue
            i = old.snapshot_row(available)
            if slots[i] is not None:
                raise _InvalidToolIdentity("ambiguous_fragment")
            slots[i] = old
        return slots

    def _bind(self, index, slot):
        if slot is None:
            if len(self.calls) >= MAX_TOOL_CALLS:
                raise _InvalidToolIdentity("invalid_shape")
            slot = _CollectedCall()
            self.calls.append(slot)
            self.unsealed.add(slot)
            if self.states is not None:
                # A later explicit index may already have been assigned to an anonymous call.
                wire = index if index is not None else len(self.states)
                while wire in self.states:
                    wire += 1
                slot.wire_index = wire
                self.states[wire] = slot.state = new_tool_state()
        if self.states is not None:
            self.touched[slot] = None
            if slot.state["identity_emitted"] and not slot.sealed:
                self._seal(slot, published=True)
        if index is not None:
            if self.by_index.get(index, slot) is not slot:
                raise _InvalidToolIdentity("conflicting_index")
            slot.index = index
            self.by_index[index] = slot
        return slot

    def delta(self, index, call_id, name, arguments):
        slot = self._bind(index, self._delta_slot(index, call_id, name))
        repeated = slot.delta(call_id, name, arguments, self.charge, self.declared_names)
        if repeated or (slot.sealed and call_id):
            self._seal(slot)

    def snapshot(self, rows):
        for (index, call_id, name, arguments), slot in zip(rows, self.snapshot_slots(rows)):
            slot = self._bind(index, slot)
            slot.snapshot(call_id, name, arguments, self.charge)
            self._seal(slot)

    def _seal(self, slot, *, published=False):
        if not published:
            slot.confirmed = True
        if slot.id.tell():
            key = slot.id.getvalue()
            if self.sealed_ids.setdefault(key, slot) is not slot:
                raise _InvalidToolIdentity("duplicate_id")
        slot.sealed = True
        self.unsealed.discard(slot)

    def project(self, *, stream, final=False):
        """Expose raw shared states to direct adapter callers, or canonical wire deltas."""
        output = []
        if stream and not final and len(self.unsealed) > 1:
            # Distinct indexes can start with the same ID fragment. Neither is
            # publishable until its own ID grows or a snapshot confirms it.
            seen = {}
            for slot in self.unsealed:
                if slot.id.tell():
                    other = seen.setdefault(slot.id.getvalue(), slot)
                    if other is not slot:
                        slot.shared_prefix = other.shared_prefix = True
        for slot in self.calls if final else self.touched:
            if not stream:
                state = slot.state
                state.update(id=slot.id.getvalue() or None, name=slot.name.getvalue() or None,
                             arguments=slot.arguments.getvalue(), _argument_phase=bool(slot.arguments.tell()))
                tool_identity_complete(state, self.declared_names)
                continue
            tool = slot.publish(self.declared_names, final=final)
            if tool is not None:
                if not slot.sealed:
                    self._seal(slot, published=True)
                output.append(tool)
        self.touched.clear()
        return output

    def result(self):
        if not self.calls:
            return []
        # Fill gaps in explicit upstream order with unindexed calls in arrival order.
        if self.states is not None:
            calls = [slot.result() for slot in sorted(self.calls, key=lambda s: s.wire_index)]
        else:
            ordered = self.by_index.copy()
            index = 0
            for slot in self.calls:
                if slot.index is None:
                    while index in ordered:
                        index += 1
                    ordered[index] = slot
            calls = [slot.result() for _, slot in sorted(ordered.items())]
        ids = [call["id"] for call in calls if call["id"]]
        if len(set(ids)) != len(ids):
            raise _InvalidToolIdentity("duplicate_id")
        return calls


class _StreamPrefix:
    """Verify cumulative text snapshots without retaining another copy of live output."""

    def __init__(self):
        self.length = 0
        self.digest = hashlib.sha256()

    def append(self, value, *, snapshot):
        if snapshot:
            if len(value) < self.length or hashlib.sha256(value[:self.length].encode()).digest() != self.digest.digest():
                raise UpstreamProtocolError("Conflicting upstream text snapshot")
            value = value[self.length:]
        if value:
            self.length += len(value)
            self.digest.update(value.encode())
        return value


class ChatSSEAccumulator:
    """Collect Chat SSE and reject error events, empty output and incomplete streams."""

    def __init__(self, *, collect=True, max_collect_bytes: int = 0, retain_tools=None,
                 budget: StreamOutputBudget | None = None, declared_names=None):
        self.collect = collect
        self.retain_tools = collect if retain_tools is None else bool(retain_tools)
        self.budget = budget if budget is not None else StreamOutputBudget(max_collect_bytes)
        self.max_collect_bytes = self.budget.max_bytes
        self.declared_names = frozenset(
            value for value in (declared_names or ()) if isinstance(value, str) and value)
        self.content = StringIO() if collect else []
        self.reasoning = StringIO() if collect else []
        self.refusal = StringIO() if collect else []
        self._prefixes = {} if not collect else None
        self.tools = {}
        charge = self.budget.charge_text if collect or self.retain_tools else None
        self.collected_tools = _CollectedTools(charge, self.declared_names, None if collect else self.tools)
        self._terminal_chunk = None
        self._completion_meta = None
        self.usage_trailer = None
        self.model = self.finish_reason = self.usage = None
        self.done = self.saw_choice = self.saw_output = False
        self.filter_detector = ContentFilterDetector()

    @property
    def collected_bytes(self):
        return self.budget.used_bytes

    def feed_line(self, line, *, stream=False):
        """Consume one line and optionally return its safe, normalized live representation."""
        original = line
        line = line.strip()
        bare = line.startswith("{")
        if not bare and not line.startswith("data:"):
            return line
        data = line if bare else line[5:].strip()
        if data == "[DONE]":
            self.done = True
            return
        try:
            chunk = json.loads(data)
        except (ValueError, RecursionError):
            if self.done:
                return
            raise UpstreamProtocolError("Invalid JSON in upstream SSE") from None
        if not isinstance(chunk, dict):
            raise UpstreamProtocolError("Invalid upstream SSE object")
        # Some upstreams answer a streaming request with a single JSON business error.
        code = chunk.get("code", chunk.get("errCode", chunk.get("error_code")))
        if chunk.get("error") is not None or code not in (None, 0, "0", 200, "200", "success", ""):
            raise UpstreamFrameError(502, data.encode("utf-8"))
        if bare:
            raise UpstreamProtocolError("Expected an upstream SSE event")
        if self.done:
            if "choices" not in chunk and not any(chunk.get(key) for key in (
                    "content", "reasoning_content", "refusal", "tool_calls", "function_call")):
                return
            raise UpstreamProtocolError("output after [DONE]")
        try:
            pending_terminal = stream and self._terminal_chunk is not None
            changed = self._consume_chunk(chunk, stream=stream)
            if pending_terminal or (stream and self.collected_tools.calls
                                    and not chunk.get("choices") and chunk.get("usage") is not None):
                # Even without finish_reason, [DONE] can release deferred tool
                # bytes in compatible mode. Usage must follow those bytes.
                if chunk.get("usage") is not None:
                    chunk["choices"] = []
                    self.usage_trailer = "data: " + json.dumps(chunk, ensure_ascii=False)
                return None
            if stream:
                if changed is None:
                    return None
                if changed:
                    suffix = "\n\n" if original.endswith(("\n", "\r")) else ""
                    return "data: " + json.dumps(chunk, ensure_ascii=False) + suffix
                return original
        except (AttributeError, TypeError, ValueError):
            raise UpstreamProtocolError("Invalid upstream SSE fields") from None

    def _consume_chunk(self, chunk, *, stream):
        changed = _strip_legacy_call(chunk)
        usage = chunk.get("usage")
        if usage is not None:
            if not isinstance(usage, dict):
                raise ValueError("usage")
            changed |= _strip_legacy_call(usage)
            for key in ("prompt_tokens", "completion_tokens", "total_tokens", "input_tokens",
                        "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"):
                if key in usage and (type(usage[key]) is not int or usage[key] < 0):
                    raise ValueError(key)
            for key in ("prompt_tokens_details", "completion_tokens_details"):
                details = usage.get(key)
                if details is not None:
                    if not isinstance(details, dict):
                        raise ValueError(key)
                    for count in details.values():
                        if count is not None and (type(count) is not int or count < 0):
                            raise ValueError(key)
        if chunk.get("model") is not None and not isinstance(chunk["model"], str):
            raise ValueError("model")
        if "choices" in chunk and not isinstance(chunk["choices"], list):
            raise ValueError("choices")
        self.model = chunk.get("model") or self.model
        self.usage = chunk.get("usage") or self.usage
        choices = chunk.get("choices") or []
        if len(choices) > 1:
            raise ValueError("unexpected choice count")
        if not choices:
            return changed
        choice = choices[0]
        if not isinstance(choice, dict):
            raise ValueError("choice")
        changed |= _strip_legacy_call(choice)
        if choice.get("finish_reason") is not None and not isinstance(choice["finish_reason"], str):
            raise ValueError("finish_reason")
        self.saw_choice = True
        if stream and self._completion_meta is None and "id" in chunk:
            # Keep the envelope, never a copy of the initial delta or its usage.
            self._completion_meta = {
                key: chunk[key] for key in ("id", "object", "created", "model", "system_fingerprint", "service_tier")
                if key in chunk}
        finish = choice.get("finish_reason") or None
        if finish == "function_call":
            raise _InvalidToolIdentity("unsupported_function_call")
        if type(choice.get("index", 0)) is not int or choice.get("index", 0) != 0:
            raise ValueError("unexpected choice index")
        message = choice.get("message")
        delta = choice.get("delta", {})
        # Validate before the post-finish output check, including usage trailers.
        changed |= _strip_legacy_call(delta)
        changed |= _strip_legacy_call(message)
        if delta is not None or message is None:
            self._consume_output(delta, snapshot=False)
        if message is not None:
            additions = self._consume_output(message, snapshot=True)
            if stream:
                choice.pop("message")
                choice["delta"] = delta = delta or {}
                for key, value in additions.items():
                    delta[key] = (delta.get(key) or "") + value
        if finish is not None:
            if self.finish_reason is not None and self.finish_reason != finish:
                raise ValueError("changed finish_reason")
            self.finish_reason = finish
            self.filter_detector.feed({}, finish)
        if self.collect:
            return False
        if not stream:
            if self.collected_tools.touched:
                self.collected_tools.project(stream=False)
            if finish:
                seal_tool_identities(self.tools, self.declared_names)
            return False
        if finish and self.collected_tools.calls:
            # Never commit the tool finish marker before inspecting the trailer.
            choice["delta"] = delta
            delta.pop("tool_calls", None)
            self.collected_tools.touched.clear()
            if self._terminal_chunk is None:
                self._terminal_chunk = chunk
            return None
        if self.collected_tools.touched:
            delta.pop("tool_calls", None)
            calls = self.collected_tools.project(stream=True)
            if calls:
                delta["tool_calls"] = calls
            if not delta and not finish and not usage:
                return None
            return True
        if changed and not delta and not finish and not usage:
            return None
        return changed or message is not None

    def stream_terminal(self):
        """Release remaining tool bytes only after caller validation, before [DONE]."""
        if not self.collected_tools.calls:
            return None
        chunk = self._terminal_chunk or {"choices": [{"index": 0, "delta": {},
                                                     "finish_reason": self.finish_reason}]}
        if self._completion_meta:
            for key, value in self._completion_meta.items():
                chunk.setdefault(key, value)
        calls = self.collected_tools.project(stream=True, final=True)
        if calls:
            chunk["choices"][0]["delta"]["tool_calls"] = calls
        return "data: " + json.dumps(chunk, ensure_ascii=False)

    def _consume_output(self, output, *, snapshot):
        if not isinstance(output, dict):
            raise ValueError("invalid output")
        fields = ("content", "reasoning_content", "refusal", "tool_calls")
        if self.finish_reason is not None and any(output.get(key) for key in fields):
            raise ValueError("output after finish_reason")
        if output.get("role") not in (None, "assistant"):
            raise ValueError("invalid assistant role")
        additions = {}
        for key, buffer in (("content", self.content), ("reasoning_content", self.reasoning), ("refusal", self.refusal)):
            value = output.get(key)
            if value is None:
                if not snapshot:
                    continue
                value = ""
            if not isinstance(value, str):
                raise ValueError(key)
            if self.collect:
                value = _append_field(buffer, value, self.budget.charge_text, snapshot=snapshot)
            elif value or key in self._prefixes:
                if key not in self._prefixes:
                    self._prefixes[key] = _StreamPrefix()
                value = self._prefixes[key].append(value, snapshot=snapshot)
            if value:
                self.saw_output = True
                additions[key] = value
        calls = output.get("tool_calls", [])
        if snapshot and calls is None:
            calls = []
        if not isinstance(calls, list) or len(calls) > MAX_TOOL_CALLS:
            raise _InvalidToolIdentity("invalid_shape")
        snapshot_rows = [] if snapshot else None
        frame_ids = {} if len(calls) > 1 else None
        frame_indexes = set() if len(calls) > 1 else None
        for tool in calls:
            if not isinstance(tool, dict):
                raise _InvalidToolIdentity("invalid_shape")
            index = tool.get("index")
            if "index" in tool and (type(index) is not int or index < 0):
                raise _InvalidToolIdentity("invalid_shape")
            if tool.get("type") not in (None, "function"):
                raise _InvalidToolIdentity("invalid_shape")
            function = tool.get("function", {})
            if not isinstance(function, dict):
                raise _InvalidToolIdentity("invalid_shape")
            call_id, name, args = tool.get("id"), function.get("name"), function.get("arguments")
            if any(v is not None and not isinstance(v, str) for v in (call_id, name)):
                raise _InvalidToolIdentity("invalid_shape")
            if args is not None and not isinstance(args, str):
                raise _InvalidToolArguments("invalid_arguments")
            if call_id or name or args:
                self.saw_output = True
            if not self.retain_tools and not self.collect:
                args = None
            if frame_ids is not None:
                if index is None and not call_id:
                    raise _InvalidToolIdentity("ambiguous_fragment")
                if call_id:
                    # Explicit delta indexes may share an initial fragment,
                    # but a snapshot or unindexed sibling must have a unique ID.
                    if call_id in frame_ids and (snapshot or index is None or frame_ids[call_id] is None):
                        raise _InvalidToolIdentity("duplicate_id")
                    frame_ids[call_id] = index
                if index is not None:
                    if index in frame_indexes:
                        raise _InvalidToolIdentity("conflicting_index")
                    frame_indexes.add(index)
            if snapshot:
                snapshot_rows.append((index, call_id, name, args))
            else:
                self.collected_tools.delta(index, call_id, name, args)
        if snapshot:
            self.collected_tools.snapshot(snapshot_rows)
        if calls:
            additions["tool_calls"] = calls
        self.filter_detector.feed(additions, None)
        additions.pop("tool_calls", None)
        return additions

    def validated_tool_calls(self):
        return self.collected_tools.result()

    def result(self, *, allow_empty_filter=False):
        if not (self.done or self.finish_reason is not None):
            raise httpx.RemoteProtocolError("Upstream SSE ended without a completion marker")
        if not self.saw_choice:
            raise UpstreamProtocolError("Missing upstream SSE choice")
        if not self.collect:
            seal_tool_identities(self.tools, self.declared_names)
        filter_terminal = self.finish_reason in ("content_filter", "content-filter", "refusal")
        if not self.saw_output and not (allow_empty_filter and filter_terminal):
            if filter_terminal:
                raw = {"error": {"type": "upstream_error", "code": self.finish_reason,
                                 "message": "Upstream rejected the response without output"}}
                raise UpstreamResponseError(502, json.dumps(raw).encode("utf-8"))
            raise EmptyResponseError(tool_output=bool(self.collected_tools.calls) or self.finish_reason == "tool_calls",
                                     truncated=self.finish_reason == "length")
        tools = self.validated_tool_calls() or None
        return {"content": self.content.getvalue() if self.collect else "",
                "reasoning_content": (self.reasoning.getvalue() or None) if self.collect else None,
                "refusal": (self.refusal.getvalue() or None) if self.collect else None,
                "tool_calls": tools, "finish_reason": self.finish_reason,
                "usage": self.usage, "model": self.model}


ERROR_BODY_LIMIT = 4 * 1024 * 1024  # Bound error-body memory usage.


class _BoundedBuffer:
    """Accumulate upstream error bytes until a fixed memory budget is reached."""

    def __init__(self, limit: int):
        self.limit = limit
        self.buf = bytearray()

    def extend(self, chunk: bytes) -> bool:
        """Add one chunk and report whether the budget is exhausted."""
        self.buf.extend(chunk[:self.limit - len(self.buf)])
        return len(self.buf) >= self.limit

    def bytes(self) -> bytes:
        return bytes(self.buf)


async def read_bounded_error(response, limit: int = ERROR_BODY_LIMIT) -> bytes:
    """Read and truncate upstream error bytes within a fixed budget."""
    if limit <= 0:
        return b""
    buffer = _BoundedBuffer(limit)
    async for chunk in response.aiter_bytes():
        if buffer.extend(chunk):
            break
    return buffer.bytes()


def read_bounded_sync_error(response, limit: int = ERROR_BODY_LIMIT) -> bytes:
    """Read and truncate a synchronous upstream error body within a fixed budget."""
    if limit <= 0:
        return b""
    buffer = _BoundedBuffer(limit)
    for chunk in response.iter_bytes():
        if buffer.extend(chunk):
            break
    return buffer.bytes()


def _json_request_kwargs(headers, body, url):
    """Serialize replay-safe chat bytes using the profile's gzip contract."""
    if httpx.URL(url).path not in ("/v2/chat/completions", "/console/chat/completions"):
        return {"headers": dict(headers), "json": body}
    # A client that compresses its request body still advertises the encodings it accepts;
    # the shipped WorkBuddy clients send this exact list, never "identity".
    request_headers = {**headers, "Accept-Encoding": "gzip, compress, deflate, br"}
    names = {str(name).lower() for name in headers}
    if not names.intersection({"x-domain", "x-ide-type"}):
        return {"headers": request_headers, "json": body}
    profile = profile_for_headers(headers)
    raw = json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    compressed = (profile in ("cn-cli", "intl-cli", "intl-work") or
                  (profile == "cn-work" and len(raw) >= 1024))
    if not compressed:
        return {"headers": request_headers, "json": body}
    if not any(str(name).lower() == "content-type" for name in request_headers):
        request_headers["Content-Type"] = "application/json"
    request_headers["Content-Encoding"] = "gzip"
    return {"headers": request_headers, "content": gzip.compress(raw, compresslevel=6, mtime=0)}


@contextmanager
def open_backend_stream_sync(client, url, headers, body, *, timeout=None, fallback_url=None):
    """Open a sync upstream stream, retrying once on the console endpoint after a channel rejection.

    Yields the final response with its error bytes when they were already consumed, otherwise None.
    The body is read only for a 400 that could still be retried, so slow non-400 failures never block
    background work.
    """
    while True:
        raw = None
        with client.stream("POST", url, timeout=timeout, **_json_request_kwargs(headers, body, url)) as response:
            if fallback_url and response.status_code == 400:
                raw = read_bounded_sync_error(response)
                if should_channel_fallback(fallback_url, response.status_code, raw):
                    url, fallback_url = fallback_url, None
                    continue
            yield response, raw
            return


# Connection failures occur before any request body is sent.
BODY_NOT_ACCEPTED = (httpx.ConnectError, httpx.ConnectTimeout)
# Write-timeout replay is opt-in because partial requests may already have been processed.
WRITE_TIMEOUT = (httpx.WriteTimeout,)

# One dial is always allowed; the legacy retry adds exactly one more. Without an explicit
# per-request budget both stay as they were so existing callers keep their behaviour.
LEGACY_MAX_ATTEMPTS = 2


_PENDING = object()
_EOF = object()


class BoundedStream:
    """Timed view over one upstream response: TTFB for the first line, idle for the rest.

    The upstream speaks SSE, so "first data line" is the TTFB boundary: before it
    only ``ttfb_timeout`` applies, after it each subsequent read is bounded by
    ``idle_timeout``. A stalled upstream fails fast instead of parking on the
    transport read timeout, and the raised :class:`UpstreamTimeout` lets callers
    fail over to another credential while the client has seen no bytes.
    Passing ``None`` disables either bound (restoring unbounded behaviour).
    """

    def __init__(self, response, *, ttfb_timeout=None, started=None, idle_timeout=None, clock=time.monotonic):
        self._response = response
        self._ttfb_timeout = ttfb_timeout
        self._idle_timeout = idle_timeout
        self._clock = clock
        deadline = None
        if ttfb_timeout is not None:
            deadline = (time.monotonic() if started is None else started) + ttfb_timeout
        self._ttfb_deadline = deadline
        self._lines = None
        self._bytes = None
        self._first = _PENDING
        self._content = None

    def __getattr__(self, name):
        # status_code / headers / url and friends pass through to the real response.
        response = self.__dict__.get("_response")
        if response is None:  # Avoid recursion during interrupted construction.
            raise AttributeError(name)
        return getattr(response, name)

    @property
    def response(self):
        return self._response

    @property
    def ttfb_timeout(self):
        return self._ttfb_timeout

    def _line_iterator(self):
        if self._lines is None:
            self._lines = self._response.aiter_lines()
        return self._lines

    async def _next_line(self, timeout, label):
        """Read the next SSE line; _EOF marks stream end, timeouts raise UpstreamTimeout."""
        iterator = self._line_iterator()
        try:
            if timeout is None:
                return await iterator.__anext__()
            return await asyncio.wait_for(iterator.__anext__(), max(0.0, timeout))
        except StopAsyncIteration:
            return _EOF
        except (asyncio.TimeoutError, TimeoutError):
            raise UpstreamTimeout(label()) from None

    async def read_first_line(self):
        """Read the first SSE line under the TTFB bound; None for an empty stream."""
        if self._first is _PENDING:
            budget = None
            if self._ttfb_deadline is not None:
                budget = self._ttfb_deadline - self._clock()
                if budget <= 0:
                    raise UpstreamTimeout(f"上游 {self._ttfb_timeout:g}s 内未返回任何数据")
            line = await self._next_line(budget, lambda: f"上游 {self._ttfb_timeout:g}s 内未返回任何数据")
            self._first = None if line is _EOF else line
        return self._first

    async def aiter_lines(self):
        """Yield lines: the TTFB-read first line first, then idle-bounded reads."""
        first = await self.read_first_line()
        if first is not None:
            yield first
        while True:
            line = await self._next_line(self._idle_timeout, lambda: f"上游流空闲超过 {self._idle_timeout:g}s")
            if line is _EOF:
                return
            yield line

    async def _next_bytes(self, timeout, label):
        iterator = self._bytes
        if iterator is None:
            iterator = self._bytes = self._response.aiter_bytes()
        try:
            if timeout is None:
                return await iterator.__anext__()
            return await asyncio.wait_for(iterator.__anext__(), max(0.0, timeout))
        except StopAsyncIteration:
            return _EOF
        except (asyncio.TimeoutError, TimeoutError):
            raise UpstreamTimeout(label()) from None

    async def aiter_bytes(self):
        """Idle-bounded byte iteration for bounded error-body reads."""
        while True:
            chunk = await self._next_bytes(self._idle_timeout, lambda: f"上游响应体读取超过 {self._idle_timeout:g}s")
            if chunk is _EOF:
                return
            yield chunk

    async def aread(self):
        """Read the whole body (non-200 error bodies) under the idle bound."""
        if self._content is None:
            try:
                if self._idle_timeout is None:
                    self._content = await self._response.aread()
                else:
                    self._content = await asyncio.wait_for(self._response.aread(), self._idle_timeout)
            except (asyncio.TimeoutError, TimeoutError):
                raise UpstreamTimeout(f"上游响应体读取超过 {self._idle_timeout:g}s") from None
        return self._content


@asynccontextmanager
async def _attempt_client(url, timeout, clients):
    client = clients.get(url) if clients is not None else None
    if client is not None:
        yield client
    else:
        async with httpx.AsyncClient(timeout=timeout) as client:
            yield client


@asynccontextmanager
async def open_backend_stream(url, headers, body, *, read_timeout=300, on_retry=None,
                              retry_write_timeout=False, clients=None, headers_for_attempt=None,
                              ttfb_timeout=None, idle_timeout=None, write_timeout=20,
                              max_attempts=None, on_attempt=None):
    """Retry connection failures on a fresh client, bounded by a shared per-request budget.

    Never replay after the upstream response opens. When either timeout bound is set the
    yielded response is a :class:`BoundedStream` that fails fast on TTFB or idle stalls.

    ``max_attempts`` caps the dials this call may make; a connection retry spends budget
    instead of adding a free attempt on top of the caller's failover allowance. Callers that
    own the request-wide budget pass the remaining dials and charge them through ``on_attempt``
    (invoked with the 1-based dial index just before each dial). ``None`` keeps the legacy
    single retry; a budget of zero or less is refused without dialing.
    """
    if max_attempts is not None:
        max_attempts = int(max_attempts)
        if max_attempts < 1:
            raise ValueError("max_attempts must be at least 1; the request attempt budget is exhausted")
    budget = LEGACY_MAX_ATTEMPTS if max_attempts is None else max_attempts
    retryable = BODY_NOT_ACCEPTED + (WRITE_TIMEOUT if retry_write_timeout else ())
    # write bound: an upstream that accepts the TCP connection but never reads the
    # request body stalls here; 0/None disables the separate write bound.
    timeout = httpx.Timeout(read_timeout, connect=15, write=write_timeout or None, pool=15)
    bounded = ttfb_timeout is not None or idle_timeout is not None
    for attempt in range(budget):
        if on_attempt is not None:
            on_attempt(attempt + 1)
        opened = False
        try:
            async with _attempt_client(url, timeout, clients if attempt == 0 else None) as client:
                attempt_headers = headers_for_attempt() if headers_for_attempt is not None else headers
                started = time.monotonic()
                async with client.stream("POST", url, timeout=timeout,
                                         **_json_request_kwargs(attempt_headers, body, url)) as response:
                    opened = True
                    if bounded:
                        response = BoundedStream(response, ttfb_timeout=ttfb_timeout, started=started,
                                                 idle_timeout=idle_timeout)
                    yield response
                    return
        except retryable as error:
            if opened or attempt == budget - 1:
                raise
            if on_retry is not None:
                on_retry(error)
            await asyncio.sleep(0.25)
