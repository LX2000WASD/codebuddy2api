#!/usr/bin/env python3
"""Preserve upstream HTTP errors before streaming starts and report midstream failures in-band."""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))  # Allow direct execution.

import asyncio
import json
import unittest
from unittest.mock import patch

import anyio
import httpx
from fastapi.testclient import TestClient

import converter
from app import upstream_io
from app.inbound_limits import ConcurrencyLimitMiddleware
from app.response_lifecycle import close_stream

ROUTES = ("/v1/chat/completions", "/v1/responses", "/v1/messages")
LIVE_STREAMS = tuple((mode, route) for mode in ("compatible", "realtime") for route in ROUTES)
TOOLS = [{"type": "function", "function": {"name": "synthetic_tool", "parameters": {"type": "object"}}}]
# Retry pre-send connection failures once; ambiguous post-send failures do not replay by default.
REPLAYABLE = (httpx.ConnectError, httpx.ConnectTimeout)
AMBIGUOUS = (httpx.ReadError, httpx.ReadTimeout, httpx.RemoteProtocolError, httpx.WriteError,
             httpx.WriteTimeout)
HTTP_STATUSES = (400, 403, 429, 503)
TERMINALS = ("data: [DONE]", '"response.completed"', '"message_stop"')
DONE = b"data: [DONE]\n\n"


def chat_frame(delta, finish=None, **fields):
    chunk = {"choices": [{"index": 0, "delta": delta, "finish_reason": finish}], "model": "auto", **fields}
    return ("data: " + json.dumps(chunk) + "\n\n").encode()


def sse_body(text="ok"):
    usage = {"prompt_tokens": 1, "completion_tokens": 2, "total_tokens": 3}
    return chat_frame({"content": text}) + chat_frame({}, "stop", usage=usage) + DONE


def decoded_events(response):
    return [json.loads(line[5:]) for line in response.iter_lines()
            if line.startswith("data:") and line[5:].strip() != "[DONE]"]


def visible_text(route, events):
    if route == "/v1/responses":
        return "".join(e["delta"] for e in events if e["type"] == "response.output_text.delta")
    if route == "/v1/messages":
        return "".join(e["delta"]["text"] for e in events
                       if e["type"] == "content_block_delta" and e["delta"]["type"] == "text_delta")
    return "".join(c["delta"].get("content") or "" for e in events for c in e.get("choices", []))


def decoded_calls(route, stream, response):
    if stream:
        events = decoded_events(response)
    if route == "/v1/responses":
        body = next(e["response"] for e in events if e["type"] == "response.completed") if stream else response.json()
        return [(item["call_id"], item["name"], json.loads(item["arguments"]))
                for item in body["output"] if item["type"] == "function_call"]
    if route == "/v1/messages":
        if not stream:
            return [(b["id"], b["name"], b["input"]) for b in response.json()["content"] if b["type"] == "tool_use"]
        blocks = {}
        for e in events:
            if e["type"] == "content_block_start" and e["content_block"]["type"] == "tool_use":
                block = e["content_block"]
                blocks[e["index"]] = [block["id"], block["name"], ""]
            elif e["type"] == "content_block_delta" and e["delta"]["type"] == "input_json_delta":
                blocks[e["index"]][2] += e["delta"]["partial_json"]
        return [(call_id, name, json.loads(args)) for _, (call_id, name, args) in sorted(blocks.items())]
    if not stream:
        return [(t["id"], t["function"]["name"], json.loads(t["function"]["arguments"]))
                for t in response.json()["choices"][0]["message"]["tool_calls"]]
    slots = {}
    for e in events:
        for choice in e["choices"]:
            for t in choice["delta"].get("tool_calls", []):
                slot = slots.setdefault(t["index"], ["", "", ""])
                slot[0] += t.get("id") or ""
                slot[1] += t["function"].get("name") or ""
                slot[2] += t["function"].get("arguments") or ""
    return [(call_id, name, json.loads(args)) for _, (call_id, name, args) in sorted(slots.items())]


class StreamStatusTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(converter.CONFIG, {
            "api_key": "", "cred": None, "cred_pool": None, "model_guard": False,
            "max_images": 16, "image_policy": "truncate", "max_request_bytes": 32 * 1024 * 1024,
            "log_body_limit": 65536, "log_path": None, "desensitize": False, "no_compact": False}))
        self.enterContext(patch.object(converter, "_cred_for", return_value=(None, {})))
        self.enterContext(patch.object(converter, "_log"))
        self.enterContext(patch.object(converter, "_note_cred_status"))
        self.requests = []
        self.respond = lambda request: httpx.Response(200, content=sse_body())
        real_client = httpx.AsyncClient
        transport = httpx.MockTransport(self.handle)
        self.enterContext(patch.object(upstream_io.httpx, "AsyncClient",
                                       side_effect=lambda **kw: real_client(transport=transport, **kw)))
        self.client = self.enterContext(TestClient(converter.app))

    def handle(self, request):
        self.requests.append(request)
        return self.respond(request)

    def post(self, route, *, stream, tools=False, model="auto"):
        if route == "/v1/responses":
            payload = {"model": model, "stream": stream, "input": [{"role": "user", "content": "hi"}]}
            if tools:
                payload["tools"] = [{"type": "function", **TOOLS[0]["function"]}]
        elif route == "/v1/messages":
            payload = {"model": model, "max_tokens": 16,
                       "messages": [{"role": "user", "content": "hi"}]}
            if stream is False:
                payload["stream"] = False
            else:
                payload["stream"] = True
            if tools:
                payload["tools"] = [{"name": "synthetic_tool", "input_schema": {"type": "object"}}]
        else:
            payload = {"model": model, "stream": stream, "messages": [{"role": "user", "content": "hi"}]}
            if tools:
                payload["tools"] = TOOLS
        return self.client.post(route, json=payload)

    def test_complete_message_calls_reach_all_aggregate_routes(self):
        expected = [("call_1", "lookup", {"query": "one"}), ("call_2", "count", {"limit": 2})]
        calls = [{"id": call_id, "type": "function", "function": {"name": name, "arguments": json.dumps(args)}}
                 for call_id, name, args in expected]
        choice = {"message": {"role": "assistant", "tool_calls": calls}, "finish_reason": "tool_calls"}
        wire = "data: " + json.dumps({"choices": [choice]}) + "\n\ndata: [DONE]\n\n"
        self.respond = lambda request: httpx.Response(200, text=wire)
        for route in ROUTES:
            for stream in (False, True):
                with self.subTest(route=route, stream=stream):
                    self.requests.clear()
                    schema = {"type": "object"}
                    body = {"model": "auto", "stream": stream, "messages": [{"role": "user", "content": "hi"}]}
                    if route == "/v1/responses":
                        body["input"] = body.pop("messages")
                        body["tools"] = [{"type": "function", "name": n, "parameters": schema} for _, n, _ in expected]
                    elif route == "/v1/messages":
                        body.update(max_tokens=32, tools=[{"name": n, "input_schema": schema} for _, n, _ in expected])
                    else:
                        body["tools"] = [{"type": "function", "function": {"name": n, "parameters": schema}}
                                         for _, n, _ in expected]
                    response = self.client.post(route, json=body)
                    self.assertEqual(response.status_code, 200, response.text)
                    self.assertEqual(len(self.requests), 1)
                    self.assertEqual(decoded_calls(route, stream, response), expected)

    def test_indexed_identity_and_arguments_can_arrive_in_the_same_fragments(self):
        parts = [("call_", "look", "{"), ("A", "up", '"x":"A"}')]
        choices = [{"delta": {"tool_calls": [{"index": 0, "id": call_id, "function": {
            "name": name, "arguments": args}}]}} for call_id, name, args in parts]
        choices.append({"delta": {}, "finish_reason": "tool_calls"})
        wire = "".join("data: " + json.dumps({"choices": [c]}) + "\n\n" for c in choices) + "data: [DONE]\n\n"
        self.respond = lambda request: httpx.Response(200, text=wire)
        body = {"model": "auto", "messages": [{"role": "user", "content": "hi"}], "tools": [
            {"type": "function", "function": {"name": "lookup", "parameters": {"type": "object"}}}]}
        response = self.client.post(ROUTES[0], json=body)
        self.assertEqual(response.status_code, 200, response.text)
        choice, = response.json()["choices"]
        self.assertEqual(choice["finish_reason"], "tool_calls")
        self.assertEqual(choice["message"]["tool_calls"], [{"id": "call_A", "type": "function",
                         "function": {"name": "lookup", "arguments": '{"x":"A"}'}}])
        self.assertEqual(len(self.requests), 1)

    def test_aggregate_resolves_repeated_name_from_request_declarations(self):
        for name, names, expected in (("lookup", ["lookup"], "lookup"), ("ha", ["haha"], "haha"),
                                      ("ha", ["ha", "haha"], None)):
            with self.subTest(names=names):
                self.requests.clear()
                first = {"index": 0, "id": "a", "function": {"name": name, "arguments": "{"}}
                last = {"index": 0, "function": {"name": name, "arguments": "}"}}
                choices = [{"delta": {"tool_calls": [first]}},
                           {"delta": {"tool_calls": [last]}, "finish_reason": "tool_calls"}]
                wire = "".join("data: " + json.dumps({"choices": [c]}) + "\n\n" for c in choices) + "data: [DONE]\n\n"
                self.respond = lambda request: httpx.Response(200, text=wire)
                body = {"model": "auto", "messages": [{"role": "user", "content": "hi"}], "tools": [
                    {"type": "function", "function": {"name": n, "parameters": {"type": "object"}}} for n in names]}
                response = self.client.post(ROUTES[0], json=body)
                self.assertEqual(len(self.requests), 1)
                self.assertEqual(response.status_code, 200 if expected else 502, response.text)
                if expected:
                    self.assertEqual(decoded_calls(ROUTES[0], False, response), [("a", expected, {})])

    def test_declared_doubled_syllable_can_share_frames_with_split_id(self):
        chunks = [
            {"index": 0, "id": "call_", "function": {"name": "ha", "arguments": "{"}},
            {"index": 0, "id": "1", "function": {"name": "ha", "arguments": "}"}},
        ]
        steps = [{"delta": {"tool_calls": [item]}} for item in chunks]
        steps.append({"delta": {}, "finish_reason": "tool_calls"})
        wire = "".join("data: " + json.dumps({"choices": [c]}) + "\n\n" for c in steps) + "data: [DONE]\n\n"
        self.respond = lambda request: httpx.Response(200, text=wire)
        body = {"model": "auto", "messages": [{"role": "user", "content": "hi"}], "tools": [
            {"type": "function", "function": {"name": "haha", "parameters": {"type": "object"}}}]}
        for stream in (False, True):
            with self.subTest(stream=stream), patch.dict(converter.CONFIG, {"stream_tools": True}):
                self.requests.clear()
                response = self.client.post(ROUTES[0], json={**body, "stream": stream})
                self.assertEqual(response.status_code, 200, response.text)
                self.assertEqual(decoded_calls(ROUTES[0], stream, response), [("call_1", "haha", {})])
                self.assertEqual(len(self.requests), 1)

    def _enable_audit(self):
        from tempfile import TemporaryDirectory
        from app.audit_store import AuditStore
        from app.observability import AuditMiddleware

        directory = self.enterContext(TemporaryDirectory())
        store = AuditStore(Path(directory) / "logs.sqlite3")
        self.addCleanup(store.close)
        self.client = self.enterContext(TestClient(AuditMiddleware(converter.app, {"audit_store": store})))
        return store

    def _audited_text_stream(self, store, mode, route, wire, *, tools=False):
        store.clear("all")
        self.requests.clear()
        self.respond = lambda request: httpx.Response(200, content=wire, headers={"content-type": "text/event-stream"})
        # The direct compatible path forwards reasoning as it arrives, even without tools.
        with patch.dict(converter.CONFIG, {"stream_mode": mode, "stream_tools": True, "coalesce_reasoning": False}):
            response = self.post(route, stream=True, tools=tools)
        self.assertEqual(len(self.requests), 1)
        events = decoded_events(response)
        if route == "/v1/chat/completions":
            # Realtime can pass through null/[] decorations, but never a tool call.
            for event in events:
                for choice in event.get("choices", []):
                    self.assertIsNone(choice["delta"].get("function_call"))
                    self.assertIn(choice["delta"].get("tool_calls"), (None, []))
        else:
            for marker in ('"function_call"', '"tool_calls"', '"tool_use"', "response.function_call_arguments."):
                self.assertNotIn(marker, response.text)
        record, = store.list_records()["items"]
        self.assertEqual(record["status_code"], response.status_code)
        self.assertEqual(record["stream_mode"], mode)
        return response, record, events

    def test_live_tool_failures_are_partial_only_after_visible_text(self):
        store = self._enable_audit()
        text = chat_frame({"content": "private-answer"})
        thinking = (chat_frame({"content": "", "reasoning_content": "private-thought"})
                    + b'data: {"choices":[],"usage":{"completion_tokens":9}}\n\n')
        function = {"name": "synthetic_tool", "arguments": '{"key":"private-argument"}'}
        call = {"index": 0, "type": "function", "function": function}
        missing_id = chat_frame({"tool_calls": [call]}) + chat_frame({}, "tool_calls") + DONE
        legacy = chat_frame({"function_call": function}, "stop") + DONE
        cases = (
            (text + missing_id, True, 200, "partial", "missing_id"),
            (missing_id, True, 502, "failed", "missing_id"),
            (thinking + missing_id, True, 200, "failed", "missing_id"),
            (text + legacy, False, 200, "partial", "unsupported_function_call"),
        )
        for mode, route in LIVE_STREAMS:
            for wire, tools, status, state, reason in cases:
                with self.subTest(mode=mode, route=route, status=status, state=state, reason=reason):
                    response, record, events = self._audited_text_stream(store, mode, route, wire, tools=tools)
                    self.assertEqual(response.status_code, status, response.text)
                    self.assertEqual(record["streaming"], status == 200)
                    self.assertEqual((record["outcome"], record["response_state"]), ("error", state))
                    fault = ("invalid_tool_identity", reason)
                    self.assertEqual((record["error_code"], record["tool_reason"]), fault)
                    self.assertEqual([(a["code"], a["tool_reason"]) for a in record["attempts"]
                                      if a["stage"] == "upstream_sse"], [fault])
                    for marker in (*TERMINALS, '"response.incomplete"', "synthetic_tool", "private-argument"):
                        self.assertNotIn(marker, response.text)
                    for private in ("private-", "synthetic_tool"):
                        self.assertNotIn(private, json.dumps(record))
                    if status == 502:
                        self.assertNotIn("text/event-stream", response.headers["content-type"])
                        self.assertIsNone(record["first_token_ms"])
                        continue
                    self.assertFalse(any(c.get("finish_reason") for e in events for c in e.get("choices", [])))
                    self.assertEqual(events[-1]["error"]["code"], 502)
                    self.assertEqual(sum("error" in event for event in events), 1)
                    self.assertEqual(visible_text(route, events[:-1]), "private-answer" if state == "partial" else "")
                    self.assertIsNotNone(record["first_token_ms"])
                    if state == "failed":
                        self.assertIn("private-thought", response.text)
                        self.assertEqual(record["output_tokens"], 9)

    def test_plain_stream_ignores_empty_legacy_function_call_at_stop_or_length(self):
        store = self._enable_audit()
        decorations = {"function_call": None, "tool_calls": []}
        prefix = (chat_frame({"role": "assistant", "content": "", **decorations})
                  + chat_frame({"content": "answer", **decorations}))
        placeholder = {"role": "assistant", "content": "", "reasoning_content": "", "tool_calls": [],
                       "function_call": {"name": "", "arguments": ""}}
        usage = {"prompt_tokens": 2, "completion_tokens": 3, "total_tokens": 5}
        for mode, route in LIVE_STREAMS:
            for finish, state in (("stop", "complete"), ("length", "truncated")):
                with self.subTest(mode=mode, route=route, finish=finish):
                    wire = prefix + chat_frame(placeholder, finish, usage=usage) + DONE
                    response, record, events = self._audited_text_stream(store, mode, route, wire)
                    self.assertEqual(response.status_code, 200, response.text)
                    self.assertEqual(visible_text(route, events), "answer")
                    self.assertFalse(any(e.get("error") for e in events))
                    self.assertEqual(record["total_tokens"], usage["total_tokens"])
                    self.assertEqual((record["outcome"], record["response_state"]), ("success", state))
                    self.assertIsNone(record.get("error_code"))
                    self.assertIsNone(record.get("tool_reason"))
                    if route == "/v1/responses":
                        terminal = "response.completed" if finish == "stop" else "response.incomplete"
                        self.assertEqual(events[-1]["type"], terminal)
                        if finish == "length":
                            self.assertEqual(events[-1]["response"]["incomplete_details"]["reason"], "max_output_tokens")
                    elif route == "/v1/messages":
                        self.assertEqual(events[-1]["type"], "message_stop")
                        self.assertEqual(events[-2]["delta"]["stop_reason"], "end_turn" if finish == "stop" else "max_tokens")
                    else:
                        self.assertEqual(events[-1]["choices"][0]["finish_reason"], finish)
                        self.assertEqual(response.text.count("data: [DONE]"), 1)

    def test_large_aggregate_envelopes_keep_validated_finish_and_usage(self):
        store = self._enable_audit()
        text = "answer" * 3000
        for route in ROUTES:
            for stream in (False, True):
                for finish, state in (("stop", "complete"), ("length", "truncated")):
                    with self.subTest(route=route, stream=stream, finish=finish), patch.dict(
                            converter.CONFIG, {"stream_mode": "compatible", "stream_tools": False}):
                        store.clear("all")
                        self.requests.clear()
                        wire = (chat_frame({"content": text}) + chat_frame(
                            {"function_call": {"name": "", "arguments": ""}}, finish,
                            usage={"prompt_tokens": 2, "completion_tokens": 5000, "total_tokens": 5002}) + DONE)
                        self.respond = lambda request: httpx.Response(200, content=wire)
                        result = self.post(route, stream=stream, tools=True)
                        self.assertEqual((result.status_code, len(self.requests)), (200, 1))
                        if stream:
                            self.assertEqual(visible_text(route, decoded_events(result)), text)
                        else:
                            self.assertIn(text, result.text)
                        record, = store.list_records()["items"]
                        self.assertEqual((record["outcome"], record["response_state"], record["total_tokens"]),
                                         ("success", state, 5002))
                        self.assertFalse(record.get("error_code"))
                        self.assertNotIn(text[:60], json.dumps(record))

    def test_length_cannot_commit_or_regenerate_a_tool_call(self):
        store = self._enable_audit()
        for direct in (True, False):
            for args in ('{"key":"v"}', '{"key":'):
                with self.subTest(direct=direct, args=args), patch.dict(converter.CONFIG, {
                        "stream_mode": "compatible", "stream_tools": direct, "tool_call_max_retry": 2}):
                    store.clear("all")
                    self.requests.clear()
                    call = {"index": 0, "id": "call", "type": "function",
                            "function": {"name": "synthetic_tool", "arguments": args}}
                    wire = (chat_frame({"content": "first"}) + chat_frame({"tool_calls": [call]})
                            + chat_frame({}, "length", usage={"total_tokens": 19}) + DONE)
                    self.respond = lambda request: httpx.Response(200, content=wire)
                    result = self.post(ROUTES[0], stream=True, tools=True)
                    self.assertEqual((result.status_code, len(self.requests)), (200 if direct else 502, 1))
                    self.assertNotIn("[DONE]", result.text)
                    self.assertNotIn(r'\"v\"}', result.text)
                    record, = store.list_records()["items"]
                    self.assertEqual((record["outcome"], record["response_state"], record["error_code"],
                                      record["tool_reason"], record["total_tokens"]),
                                     ("error", "partial" if direct else "failed",
                                      "invalid_tool_arguments", "truncated_call", 19))
                    self.assertFalse(any(e["stage"] in ("upstream_http_error", "tool_args_retry")
                                         for e in record["attempts"]))

    def test_chat_length_cannot_mask_a_later_stream_error(self):
        store = self._enable_audit()
        wire = chat_frame({"content": "answer"}) + chat_frame({}, "length") + b"data: not-json\n\n" + DONE
        response, record, events = self._audited_text_stream(store, "compatible", ROUTES[0], wire)
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(events[-2]["choices"][0]["finish_reason"], "length")
        self.assertIn("error", events[-1])
        self.assertNotIn("data: [DONE]", response.text)
        self.assertEqual((record["outcome"], record["response_state"]), ("error", "partial"))

    def test_collected_failure_attempts_in_sqlite(self):
        class Broken(httpx.AsyncByteStream):
            async def __aiter__(self):
                yield b'data: {"choices":[{"delta":{"content":"private-text"}}]}\n\n'
                raise httpx.RemoteProtocolError("private-read-error")

        def before_headers(request):
            raise httpx.ReadTimeout("private-open-error")

        def frame(*calls):
            return ("data: " + json.dumps({"choices": [{"delta": {"tool_calls": calls}}]}) + "\n\n").encode()

        def message(**fields):
            return ("data: " + json.dumps({"choices": [{"message": {"role": "assistant", **fields}}]}) + "\n\n").encode()

        def response(data):
            return lambda request: httpx.Response(200, content=data)

        call = {"index": 0, "id": "private-id", "function": {"name": "WebSearch", "arguments": "{"}}
        second = {**call, "index": 1, "id": "other-id"}
        valid = {**call, "function": {"name": "WebSearch", "arguments": '{"query":"private-query"}'}}
        sibling = {**valid, "index": 1, "id": "other-id"}
        done = b"data: [DONE]\n\n"
        cases = [
            (before_headers, "transport", "before_headers", 1),
            (lambda req: httpx.Response(200, stream=Broken()), "transport", "read_interrupted", 1),
            (response(frame(call)), "transport", "read_interrupted", 1),
            (response(b"data: not-json\n\n"), "upstream_sse", "invalid_sse", 1),
            (response(frame(call, second) + frame({"function": {"arguments": "}"}}) + done),
             "upstream_sse", "invalid_tool_identity", 1),
            (response(frame(call) + frame({**second, "index": 0}) + done), "upstream_sse", "invalid_tool_identity", 1),
            (response(frame(valid, sibling) + frame({"index": 0, "id": "other-id"}) + done),
             "upstream_sse", "invalid_tool_identity", 1),
            (response(frame(valid, {**valid, "index": 1}) + done), "upstream_sse", "invalid_tool_identity", 1),
            (response(frame(valid) + frame({"id": "private-id"}) + frame({"index": 0, "id": "changed"}) + done),
             "upstream_sse", "invalid_tool_identity", 1),
            (response(frame({"index": 0, "function": valid["function"]}) + done),
             "tool_args_exhausted", "invalid_tool_identity", 2),
            (response(frame({**valid, "function": {"arguments": "{}"}}) + done),
             "tool_args_exhausted", "invalid_tool_identity", 2),
            (response(frame({"index": 0, "type": "function"}) + done), "upstream_sse", "invalid_tool_identity", 1),
            (response(frame(valid) + message(content="final") + done), "upstream_sse", "invalid_tool_identity", 1),
            (response(frame(valid) + message(tool_calls=[{**valid, "function": {"name": "WebSearch"}}]) + done),
             "upstream_sse", "invalid_tool_arguments", 1),
            (response(frame({"id": "private-id", "function": call["function"]},
                            {"id": "private-id", "function": {"arguments": '"query":"private-query"}'}}) + done),
             "upstream_sse", "invalid_tool_identity", 1),
            (response(frame({"id": "private-id", "function": call["function"]}) +
                      frame({"index": 4, "function": {"arguments": '"query":"private-query"}'}}) + done),
             "upstream_sse", "invalid_tool_identity", 1),
            (response(b'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n' + done),
             "upstream_sse", "invalid_sse", 1),
            (response(frame({**valid, "function": {"name": "WebSearch", "arguments": []}}) + done),
             "upstream_sse", "invalid_tool_arguments", 1),
            (response(frame(call) + done), "tool_args_exhausted", "invalid_tool_arguments", 2),
        ]
        payload = {"model": "auto", "messages": [{"role": "user", "content": "hi"}], "tools": [{"type": "web_search"}]}
        store = self._enable_audit()
        search = self.enterContext(patch.object(converter, "_web_search"))
        converter.CONFIG["tool_call_max_retry"] = 1
        for responder, stage, code, expected in cases:
            with self.subTest(stage=stage, code=code, responder=responder):
                store.clear("all")
                self.respond = responder
                self.requests.clear()
                result = self.client.post(ROUTES[0], json=payload)
                self.assertEqual(result.status_code, 502, result.text)
                self.assertEqual(len(self.requests), expected)
                search.assert_not_called()
                record, = store.list_records()["items"]
                entries = record["attempts"]
                self.assertEqual([(e["stage"], e.get("code")) for e in entries if e["stage"] in
                                  ("transport", "upstream_sse", "tool_args_exhausted")], [(stage, code)])
                self.assertEqual(any(e["stage"] == "upstream_http" for e in entries), code != "before_headers")
                if expected == 2:
                    self.assertIn(("tool_args_retry", code), [(e["stage"], e.get("code")) for e in entries])
                    self.assertEqual((record["response_state"], record["error_code"]), ("failed", code))
                    self.assertEqual([e["tool_reason"] for e in entries if e["stage"].startswith("tool_args_")],
                                     [record["tool_reason"]] * 2)
                for private in ("private-", "other-id", "WebSearch", '"arguments":'):
                    self.assertNotIn(private, json.dumps(entries))

    def test_parallel_live_calls_bind_ids_and_release_snapshot_suffixes_once(self):
        def call(call_id, args, *, name=None, **extra):
            function = {"arguments": args}
            if name:
                function["name"] = name
            return {"id": call_id, "function": function, **extra}

        expected = [("a", "synthetic_tool", {"x": 1}), ("b", "synthetic_tool", {"x": 2})]
        steps = [
            {"delta": {"tool_calls": [call("a", '{"x":', name="synthetic_tool"),
                                      call("b", '{"x":', name="synthetic_tool")]}},
            {"delta": {"tool_calls": [call("b", "2"), call("a", "1")]}},
            {"message": {"role": "assistant", "tool_calls": [
                call("b", '{"x":2}', name="synthetic_tool", index=4),
                call("a", '{"x":1}', name="synthetic_tool", index=3)]}, "finish_reason": "tool_calls"},
        ]
        wire = "".join("data: " + json.dumps({"choices": [step]}) + "\n\n" for step in steps)
        wire += 'data: {"choices":[],"usage":{"total_tokens":19}}\n\ndata: [DONE]\n\n'
        self.respond = lambda request: httpx.Response(200, text=wire)
        for mode in ("compatible", "realtime"):
            for route in ROUTES:
                with self.subTest(mode=mode, route=route), patch.dict(converter.CONFIG, {
                        "stream_mode": mode, "stream_tools": True}):
                    self.requests.clear()
                    response = self.post(route, stream=True, tools=True)
                    self.assertEqual(response.status_code, 200, response.text)
                    self.assertEqual(decoded_calls(route, True, response), expected)
                    self.assertEqual(len(self.requests), 1)
                    if route == ROUTES[0]:
                        frames = [json.loads(line[5:]) for line in response.iter_lines()
                                  if line.startswith("data:") and "[DONE]" not in line]
                        self.assertEqual(frames[-2]["choices"][0]["finish_reason"], "tool_calls")
                        self.assertEqual(frames[-1]["usage"]["total_tokens"], 19)

    def test_live_shared_prefix_waits_for_distinct_ids_on_all_protocols(self):
        first = [{"index": i, "id": "call_", "function": {"name": "synthetic_tool", "arguments": "{"}}
                 for i in (0, 1)]
        tails = [{"index": 0, "id": "A", "function": {"arguments": '"x":1}'}},
                 {"index": 1, "function": {"arguments": '"x":'}},
                 {"index": 1, "id": "B", "function": {"arguments": "2}"}}]
        steps = [{"delta": {"tool_calls": row}} for row in (first, *([tail] for tail in tails))]
        steps.append({"delta": {}, "finish_reason": "tool_calls"})
        wire = "".join("data: " + json.dumps({"choices": [step]}) + "\n\n" for step in steps) + "data: [DONE]\n\n"
        self.respond = lambda request: httpx.Response(200, text=wire)
        for mode in ("compatible", "realtime"):
            for route in ROUTES:
                with self.subTest(mode=mode, route=route), patch.dict(converter.CONFIG, {
                        "stream_mode": mode, "stream_tools": True}):
                    self.requests.clear()
                    response = self.post(route, stream=True, tools=True)
                    self.assertEqual(response.status_code, 200, response.text)
                    self.assertEqual(decoded_calls(route, True, response), [
                        ("call_A", "synthetic_tool", {"x": 1}), ("call_B", "synthetic_tool", {"x": 2})])
                    self.assertEqual(len(self.requests), 1)

    def test_compatible_done_only_preserves_tool_envelope_before_usage(self):
        meta = {"id": "chatcmpl-fixture", "object": "chat.completion.chunk", "created": 1234}
        call = {"index": 0, "id": "a", "function": {"name": "synthetic_tool", "arguments": "{}"}}
        first = {**meta, "choices": [{"index": 0, "delta": {"tool_calls": [call]}}]}
        trailer = {**meta, "choices": [], "usage": {"total_tokens": 19}}
        wire = "".join("data: " + json.dumps(c) + "\n\n" for c in (first, trailer)) + "data: [DONE]\n\n"
        self.respond = lambda request: httpx.Response(200, text=wire)
        with patch.dict(converter.CONFIG, {"stream_mode": "compatible", "stream_tools": True}):
            response = self.post(ROUTES[0], stream=True, tools=True)
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(decoded_calls(ROUTES[0], True, response), [("a", "synthetic_tool", {})])
        frames = [json.loads(line[5:]) for line in response.iter_lines()
                  if line.startswith("data:") and "[DONE]" not in line]
        self.assertTrue(all(meta.items() <= frame.items() for frame in frames))
        self.assertEqual(frames[-1]["usage"], trailer["usage"])
        self.assertEqual(frames[-1]["choices"], [])
        self.assertEqual(frames[-2]["choices"][0]["delta"]["tool_calls"][0]["function"]["arguments"], "}")
        self.assertEqual(len(self.requests), 1)

    def test_live_identity_waits_for_matching_index_without_committing_http(self):
        first = {"index": 4, "function": {"arguments": "{}"}}
        for late in ({"id": "late", "function": {"name": "synthetic_tool"}},
                     {"index": 4, "id": "late", "function": {"name": "synthetic_tool"}}):
            choices = [{"delta": {"tool_calls": [first]}},
                       {"delta": {"tool_calls": [late]}, "finish_reason": "tool_calls"}]
            wire = "".join("data: " + json.dumps({"choices": [c]}) + "\n\n" for c in choices) + "data: [DONE]\n\n"
            self.respond = lambda request: httpx.Response(200, text=wire)
            for route in ROUTES:
                with self.subTest(route=route, late=late), patch.dict(converter.CONFIG, {"stream_mode": "realtime"}):
                    self.requests.clear()
                    response = self.post(route, stream=True, tools=True)
                    self.assertEqual(len(self.requests), 1)
                    if "index" in late:
                        self.assertEqual(response.status_code, 200, response.text)
                        self.assertEqual(decoded_calls(route, True, response), [("late", "synthetic_tool", {})])
                    else:
                        self.assertEqual(response.status_code, 502, response.text)
                        self.assertNotIn("text/event-stream", response.headers["content-type"])

    def test_conflict_or_cutoff_never_completes_an_executable_tool(self):
        call = {"id": "a", "index": 0, "function": {"name": "synthetic_tool", "arguments": '{"x":1}'}}
        initial = {"delta": {"content": "visible", "tool_calls": [call]}}
        other = {**call, "function": {**call["function"], "arguments": '{"x":2}'}}
        conflict = {"message": {"content": "visible", "tool_calls": [other]}, "finish_reason": "tool_calls"}
        late_output = {"delta": {"tool_calls": [other]}}
        for tail in ([], [conflict], [{"delta": {}, "finish_reason": "tool_calls"}, late_output]):
            wire = "".join("data: " + json.dumps({"choices": [choice]}) + "\n\n" for choice in [initial, *tail])
            if tail:
                wire += "data: [DONE]\n\n"
            self.respond = lambda request: httpx.Response(200, text=wire)
            for route in ROUTES:
                for mode, stream, direct in (("compatible", False, False), ("compatible", True, False),
                                             ("compatible", True, True), ("realtime", True, False)):
                    with self.subTest(route=route, mode=mode, stream=stream, direct=direct, tail=tail), \
                         patch.dict(converter.CONFIG, {"stream_mode": mode, "stream_tools": direct}):
                        self.requests.clear()
                        response = self.post(route, stream=stream, tools=True)
                        self.assertEqual(len(self.requests), 1)
                        self.assertEqual(response.status_code, 200 if direct or mode == "realtime" else 502,
                                         response.text)
                        if response.status_code == 200:
                            self.assertIn("visible", response.text)
                        self.assertIn('"error"', response.text)
                        for terminal in (*TERMINALS, "response.function_call_arguments.done"):
                            self.assertNotIn(terminal, response.text)
                        self.assertNotIn(r'\"x\":1}', response.text)
                        self.assertNotIn(r'\"x\":2}', response.text)

    # Preserve upstream rejection status before streaming starts.
    def test_upstream_http_status_is_not_swallowed_by_streaming(self):
        for route in ROUTES:
            for status in HTTP_STATUSES:
                for tools in (False, True):
                    with self.subTest(route=route, status=status, tools=tools):
                        self.respond = lambda request: httpx.Response(
                            status, json={"error": {"message": "synthetic rejection", "code": "rate_limit"}})
                        self.requests.clear()
                        streamed = self.post(route, stream=True, tools=tools)
                        self.requests.clear()
                        plain = self.post(route, stream=False, tools=tools)
                        self.assertEqual(streamed.status_code, status, streamed.text)
                        self.assertEqual(plain.status_code, status, plain.text)
                        self.assertEqual(len(self.requests), 1, "失败不得重放上游")

    def test_aggregated_429_preserves_retry_after_without_replay(self):
        self.respond = lambda request: httpx.Response(429, headers={"Retry-After": "17"}, json={"error": "limited"})
        for route in ROUTES:
            for stream in (True, False):
                with self.subTest(route=route, stream=stream):
                    self.requests.clear()
                    response = self.post(route, stream=stream, tools=True)
                    self.assertEqual((response.status_code, response.headers.get("Retry-After")), (429, "17"))
                    self.assertEqual(len(self.requests), 1)

    # Surface transport failures consistently across response modes.
    def test_transport_failure_is_502_on_both_stream_modes(self):
        for route in ROUTES:
            for error_type in REPLAYABLE + AMBIGUOUS:
                expected = 2 if error_type in REPLAYABLE else 1
                with self.subTest(route=route, error=error_type.__name__):
                    def raise_transport(request):
                        raise error_type("synthetic transport failure")
                    self.respond = raise_transport
                    for stream in (True, False):
                        with self.subTest(stream=stream):
                            self.requests.clear()
                            response = self.post(route, stream=stream)
                            self.assertEqual(response.status_code, 502, response.text)
                            self.assertIn(error_type.__name__, response.text, response.text)
                            self.assertEqual(len(self.requests), expected, response.text)

    # Pre-response failures must not produce a successful stream.
    def test_failed_stream_never_carries_a_success_terminal(self):
        self.respond = lambda request: httpx.Response(429, json={"error": {"message": "slow down"}})
        for route in ROUTES:
            for tools in (False, True):
                with self.subTest(route=route, tools=tools):
                    response = self.post(route, stream=True, tools=tools)
                    self.assertEqual(response.status_code, 429, response.text)
                    self.assertNotEqual(response.headers.get("content-type", "").split(";")[0],
                                        "text/event-stream")
                    for marker in TERMINALS:
                        self.assertNotIn(marker, response.text)

    # Midstream failures remain in-band because headers are already committed.
    def test_break_after_first_byte_stays_in_band(self):
        class Partial(httpx.AsyncByteStream):
            async def __aiter__(self):
                yield b'data: {"choices":[{"index":0,"delta":{"content":"partial"},"finish_reason":null}]}\n\n'
                raise httpx.ReadError("synthetic mid-stream reset")

        for route in ROUTES:
            if route == "/v1/responses":
                continue   # Responses aggregation fails before sending bytes and returns HTTP 502.
            with self.subTest(route=route):
                self.respond = lambda request: httpx.Response(200, stream=Partial(),
                                                              headers={"content-type": "text/event-stream"})
                response = self.post(route, stream=True)
                self.assertEqual(response.status_code, 200, response.text)
                self.assertIn("ReadError", response.text)
                self.assertIn("partial", response.text)
                self.assertNotIn("data: [DONE]", response.text)
                self.assertNotIn('"message_stop"', response.text)

    # Preflight must retain the first successful segment.
    def test_happy_stream_still_delivers_every_event_once(self):
        for route in ROUTES:
            for tools in (False, True):
                with self.subTest(route=route, tools=tools):
                    self.requests.clear()
                    response = self.post(route, stream=True, tools=tools)
                    self.assertEqual(response.status_code, 200, response.text)
                    self.assertEqual(response.headers["content-type"].split(";")[0], "text/event-stream")
                    self.assertEqual(len(self.requests), 1)
                    if route == "/v1/responses":
                        self.assertEqual(response.text.count('"response.created"'), 1)
                        self.assertEqual(response.text.count('"response.completed"'), 1)
                    elif route == "/v1/messages":
                        self.assertEqual(response.text.count("event: message_start"), 1)
                        self.assertEqual(response.text.count("event: message_stop"), 1)
                    else:
                        self.assertIn("ok", response.text)
                        self.assertIn("data: [DONE]", response.text)


class PreflightDisconnectTests(unittest.IsolatedAsyncioTestCase):
    """Cancel preflight reads and release concurrency slots on downstream disconnect."""

    PAYLOAD = {"model": "auto", "stream": True, "messages": [{"role": "user", "content": "hi"}]}

    def setUp(self):
        self.enterContext(patch.dict(converter.CONFIG, {
            "api_key": "", "cred": None, "cred_pool": None, "model_guard": False,
            "max_images": 16, "image_policy": "truncate", "max_request_bytes": 32 * 1024 * 1024,
            "log_body_limit": 65536, "log_path": None, "desensitize": False, "no_compact": False,
            "max_concurrent": 1, "max_collect_bytes": 0}))
        self.enterContext(patch.object(converter, "_cred_for", return_value=(None, {})))
        self.enterContext(patch.object(converter, "_log"))
        self.enterContext(patch.object(converter, "_note_cred_status"))
        self.enterContext(patch.object(converter, "_note_cred_model_ok"))
        # Match production middleware order with a private concurrency gate for each test.
        self.app = ConcurrencyLimitMiddleware(converter.app.build_middleware_stack(),
                                              converter.CONFIG)
        self.stuck = asyncio.Event()
        self.closed = 0
        self.mode = "before-first-segment"

    async def upstream(self, url, headers, body, model_name="?", t0=0.0, rid="", cred=None):
        """Block synthetic upstream reads before or after the first segment with async cleanup."""
        try:
            if self.mode != "before-first-segment":
                yield "data: " + json.dumps({"choices": [{"index": 0, "delta": {"content": "ok"}}],
                                             "model": model_name}) + "\n\n"
            self.stuck.set()      # Signal that the upstream is pending.
            if self.mode == "done":
                yield "data: [DONE]\n\n"
                return
            await asyncio.Event().wait()
        finally:
            await asyncio.sleep(0.01)
            self.closed += 1

    async def drive(self, *, disconnect):
        """Return response status and whether disconnect cleanup completed within the deadline."""
        sent, queue = [], asyncio.Queue()

        async def receive():
            return await queue.get()

        async def send(message):
            sent.append(message)

        scope = {"type": "http", "method": "POST", "path": "/v1/chat/completions",
                 "raw_path": b"/v1/chat/completions", "query_string": b"", "headers": [],
                 "scheme": "http", "http_version": "1.1", "server": ("test", 80),
                 "client": ("127.0.0.1", 1234), "asgi": {"version": "3.0", "spec_version": "2.3"}}
        await queue.put({"type": "http.request", "body": json.dumps(self.PAYLOAD).encode(),
                         "more_body": False})
        with patch.object(converter, "_stream_upstream", new=self.upstream):
            task = asyncio.create_task(self.app(scope, receive, send))
            try:
                await asyncio.wait_for(self.stuck.wait(), 2)
                if self.mode == "after-first-segment":   # Wait until headers are sent.
                    for _ in range(400):
                        if any(m["type"] == "http.response.start" for m in sent):
                            break
                        await asyncio.sleep(0.005)
                if disconnect:
                    await queue.put({"type": "http.disconnect"})
                await asyncio.wait_for(task, 2)          # Cleanup must release capacity promptly.
            finally:
                task.cancel()
        start = next((m for m in sent if m["type"] == "http.response.start"), None)
        return start["status"] if start else None, sent

    async def test_disconnect_before_first_segment_aborts_without_a_response(self):
        """Close upstream work without emitting bytes when preflight is cancelled."""
        status, sent = await self.drive(disconnect=True)
        self.assertIsNone(status, f"客户端已经走了， yet 发出了响应头：{sent}")
        self.assertEqual(self.closed, 1)

    async def test_slot_is_returned_so_the_next_request_still_runs(self):
        """Release admission capacity so a request after disconnect can succeed."""
        await self.drive(disconnect=True)
        self.stuck = asyncio.Event()
        self.mode = "done"
        status, _ = await self.drive(disconnect=False)
        self.assertEqual(status, 200)

    async def test_disconnect_after_streaming_started_closes_the_upstream(self):
        """Cancel pending reads and close generators after streaming has begun."""
        self.mode = "after-first-segment"
        status, sent = await self.drive(disconnect=True)
        self.assertEqual(status, 200, sent)
        self.assertEqual(self.closed, 1)


class TeardownCloseTests(unittest.IsolatedAsyncioTestCase):
    """Complete isolated generator cleanup despite repeated cancellation of the calling task."""

    async def test_cleanup_await_completes_inside_a_cancelled_scope(self):
        done = []

        async def upstream():
            try:
                yield "data: x\n\n"          # Pause between segments before closure.
            finally:
                await asyncio.sleep(0.01)
                done.append("closed")

        agen = upstream()
        await agen.__anext__()

        async def worker():
            try:
                await asyncio.Event().wait()
            finally:
                await close_stream(agen)
                done.append("cleanup-survived")

        async with anyio.create_task_group() as group:
            group.start_soon(worker)
            await asyncio.sleep(0)
            group.cancel_scope.cancel()
        self.assertEqual(done, ["closed", "cleanup-survived"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
