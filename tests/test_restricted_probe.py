#!/usr/bin/env python3
"""Test restricted-account probing: one real chat request decides whether upstream lifted 11140."""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))  # Allow direct execution.

import gzip
import json
import tempfile
import threading
import time
import unittest
from unittest.mock import Mock, patch

import httpx

import converter
from app import restricted_probe
from app.control_store import ControlStore

CATALOG = [{"id": "fast-model", "credits": "x0.00", "supportsToolCall": True},
           {"id": "paid-model", "credits": "x0.5", "supportsToolCall": True}]
ANSWER = b'data: {"choices":[{"delta":{"content":"OK"}}]}\n\n'
STOP = b'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'
DONE = b"data: [DONE]\n\n"
SUCCESS = ANSWER + STOP + DONE


class ProbeFixture(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.store = ControlStore(root / "control.sqlite3")
        self.addCleanup(self.store.close)
        self.audit = Mock()
        self.pool = Mock()
        self.pool.entries.return_value = [{"account_key": "acct", "cm": Mock(), "profile": "intl-work",
                                           "fail_until": 0.0}]
        self.gateway = Mock(CONFIG={
            "control_store": self.store, "audit_store": self.audit, "cred_pool": self.pool,
            "account_catalogs": {"acct": {"profile": "intl-work", "serves": CATALOG}},
            "restricted_probe": True, "restricted_probe_interval_s": 21600,
        })
        self.pool.access_circuit = converter.AccessCircuit()
        self.gateway._usable_models.side_effect = converter._usable_models
        self.gateway._catalog_account_scope.side_effect = lambda account, scope: account["serves"]
        self.gateway._upstream_model.side_effect = lambda model, profile: model
        self.gateway._dynamic_request_headers.return_value = {"X-Conversation-ID": "placeholder"}
        self.enterContext(patch.object(restricted_probe, "_state", {}))
        self.store.set_restricted("acct", reason="test", evidence="code=11140", at=time.time() - 40000)
        cm = self.entry()["cm"]
        cm._lock = threading.RLock()
        cm._generation = self.entry()["generation"] = 1
        cm.summary.return_value = {"account_key": "acct"}
        cm.get_headers.side_effect = lambda: {
            "Authorization": "Bearer t", "X-Domain": "www.workbuddy.cn", "X-User-Id": "acct",
            "X-IDE-Type": "WorkBuddy"}

    def restricted(self):
        return self.store.snapshot()["credentials"]["acct"].get("restricted") is True

    def enabled(self):
        return self.store.snapshot()["credentials"]["acct"].get("enabled") is True

    def entry(self):
        return self.pool.entries.return_value[0]

    def send(self, content=SUCCESS, *, status=200, mime="text/event-stream", manual=False):
        requests = []

        def upstream(request):
            requests.append(request)
            return httpx.Response(status, content=content, headers={"Content-Type": mime})

        client = httpx.Client(transport=httpx.MockTransport(upstream))
        with patch.object(httpx, "Client", return_value=client):
            result = (restricted_probe.probe_now(self.gateway, "acct") if manual
                      else restricted_probe.run_once(self.gateway))
        self.assertEqual(len(requests), 1, "a probe never replays the POST")
        self.request = requests[0]
        return result


class VerdictTests(ProbeFixture):
    def test_a_complete_answer_releases_the_account_and_records_the_event(self):
        result = self.send()
        self.assertTrue(result["ok"])
        self.assertTrue(result["released"])
        self.assertFalse(self.restricted())
        self.assertTrue(self.enabled())
        self.assertEqual(restricted_probe.state_of("acct")["fails"], 0)
        self.audit.event.assert_called_once()
        kind, action, details = self.audit.event.call_args.args
        self.assertEqual((kind, action), ("runtime", "credential.restricted_probe"))
        self.assertEqual(details, {"credential": "acct", "status_code": 200, "code": None, "outcome": "success"})

    def test_only_real_content_and_a_valid_terminal_marker_are_required(self):
        answer = 'data: {"choices":[{"delta":{"content":"你好"}}]}\r\n\r\n'.encode()
        pieces = [b": keepalive\n\nevent: message\n", answer[:-9], answer[-9:], DONE]
        self.assertTrue(self.send(iter(pieces), mime="Text/Event-Stream; charset=UTF-8")["released"])
        self.store.set_restricted("acct")
        self.assertTrue(self.send(ANSWER + STOP, manual=True)["released"])

    def test_false_200s_never_release_or_reset_backoff(self):
        filtered = "抱歉，系统检测到您当前输入的信息存在敏感内容，我无法响应您的请求，请检查后重新输入"
        invalid = {
            "empty": b"", "heartbeat": b": ping\n\n", "done_only": DONE,
            "role": b'data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n' + DONE,
            "usage": b'data: {"choices":[],"usage":{"total_tokens":12}}\n\n' + DONE,
            "whitespace": b'data: {"choices":[{"delta":{"content":"   "}}]}\n\n' + DONE,
            "reasoning": ANSWER.replace(b"content", b"reasoning_content") + DONE,
            "refusal": ANSWER.replace(b"content", b"refusal") + STOP + DONE,
            "filtered_text": ANSWER.replace(b"OK", filtered.encode()) + STOP + DONE,
            "filtered_terminal": ANSWER + STOP.replace(b"stop", b"content_filter") + DONE,
            "truncated": ANSWER, "length": ANSWER + STOP.replace(b"stop", b"length") + DONE,
            "invalid_json": ANSWER + b"data: {bad\n\n" + DONE,
            "invalid_utf8": ANSWER.replace(b"OK", b"\xff") + DONE,
            "invalid_delta": ANSWER.replace(b'"OK"', b'1') + DONE,
            "invalid_trailer": SUCCESS + b"data: broken\n\n",
            "extra_body": SUCCESS + b"<html>not an answer</html>",
            "event_error": b"event: error\n" + SUCCESS,
            "late_error": ANSWER + STOP + b'data: {"error":{"code":6004}}\n\n' + DONE,
            "past_done": SUCCESS + b'data: {"error":{"code":6004}}\n\n',
            "business_error": ANSWER + b'data: {"code":6004,"msg":"quota"}\n\n' + DONE,
            "oversize": SUCCESS + b":" + b"x" * restricted_probe.PROBE_MAX_BYTES,
        }
        restricted_probe._state["acct"] = {"fails": 3, "released_at": 1.0}
        for name, body in invalid.items():
            with self.subTest(name=name):
                result = self.send(body, manual=True)
                self.assertEqual((result["status"], result["ok"], result["released"]), (200, False, False))
                self.assertTrue(result["code"])
                self.assertTrue(result["message"])
                self.assertTrue(self.restricted())
                self.assertFalse(self.enabled())
                row = restricted_probe.view(self.gateway.CONFIG)["accounts"][0]
                self.assertEqual((row["fails"], row["released_at"]), (3, None))
                self.assertEqual(self.audit.event.call_args.args[2]["outcome"], "error")
        self.assertFalse(self.send(mime="application/json", manual=True)["ok"])
        self.assertTrue(self.restricted())

    def test_an_in_band_restriction_is_counted_but_the_message_is_not_exposed(self):
        result = self.send(ANSWER + b'data: {"error":{"code":11140,"message":"request illegal private"}}\n\n' + DONE)
        self.assertFalse(result["ok"])
        self.assertEqual(result["code"], "11140")
        self.assertEqual(restricted_probe.state_of("acct")["fails"], 1)
        self.assertEqual(self.audit.event.call_args.args[2], {
            "credential": "acct", "status_code": 200, "code": "11140", "outcome": "error"})
        self.assertNotIn("private", str((result, restricted_probe.view(self.gateway.CONFIG))))

    def test_a_broken_connection_after_valid_output_is_still_a_failure(self):
        def broken():
            yield SUCCESS
            raise httpx.ReadError("sensitive connection details")

        result = self.send(broken())
        self.assertEqual((result["ok"], result["code"]), (False, "ReadError"))
        self.assertNotIn("sensitive", str((result, self.audit.event.call_args)))
        self.assertTrue(self.restricted())

    def test_heartbeats_do_not_extend_the_read_deadline(self):
        clock = Mock(time=time.time)
        clock.monotonic.return_value = 0

        def slow():
            yield b": heartbeat\n\n"
            clock.monotonic.return_value = restricted_probe.PROBE_SECONDS + 1
            yield b": heartbeat\n\n"
            self.fail("the stream should have been closed")

        with patch.object(restricted_probe, "time", clock):
            result = self.send(slow())
        self.assertEqual((result["ok"], result["code"]), (False, "ReadTimeout"))
        self.assertTrue(self.restricted())

    def test_a_failed_release_is_not_a_success(self):
        restricted_probe._state["acct"] = {"fails": 2}
        with patch.object(self.store, "clear_restricted", side_effect=OSError("private path")):
            result = self.send()
        self.assertEqual((result["ok"], result["released"], result["code"]), (False, False, "release_failed"))
        self.assertNotIn("private", str(result))
        self.assertTrue(self.restricted())
        row = restricted_probe.state_of("acct")
        self.assertEqual((row["released_at"], row["fails"]), (None, 2))
        self.assertEqual(self.audit.event.call_args.args[2]["outcome"], "error")

    def test_a_probe_cannot_release_a_replacement_restriction(self):
        def replaced():
            yield SUCCESS
            self.store.clear_restricted("acct")
            self.store.set_restricted("acct", reason="new")

        result = self.send(replaced())
        self.assertEqual((result["ok"], result["code"]), (False, "release_failed"))
        self.assertEqual(self.store.snapshot()["credentials"]["acct"]["restricted_reason"], "new")

    def test_a_probe_cannot_release_an_account_whose_credential_changed(self):
        def replaced():
            yield SUCCESS
            self.entry()["cm"].summary.return_value = {"account_key": "other"}

        self.assertFalse(self.send(replaced())["released"])
        self.assertTrue(self.restricted())

    def test_11140_keeps_the_durable_restriction_and_counts_the_failure(self):
        before = dict(self.entry())
        result = self.send(b'{"code":11140,"msg":"request illegal"}', status=403)
        self.assertEqual((result["status"], result["code"]), (403, "11140"))
        self.assertFalse(result["released"])
        self.assertTrue(self.restricted())
        self.assertFalse(self.enabled())
        self.assertEqual(restricted_probe.state_of("acct")["fails"], 1)
        self.assertEqual(self.entry(), before, "a failed probe must not touch the pool entry")

    def test_other_statuses_leave_every_state_alone(self):
        for status in (401, 429, 500, 502):
            with self.subTest(status=status):
                restricted_probe.reset_state()
                result = self.send(b'{"code":6004,"msg":"quota"}', status=status)
                self.assertEqual(result["code"], "6004")
                self.assertFalse(result["released"])
                self.assertTrue(self.restricted())
                self.assertEqual(restricted_probe.state_of("acct")["fails"], 0)
                self.assertEqual(restricted_probe.state_of("acct")["last_status"], status)

    def test_an_ambiguous_code_does_not_count_as_repeated_restrictions(self):
        for status in (200, 403):
            with self.subTest(status=status):
                body = b'{"code":11140,"msg":"too many requests"}'
                if status == 200:
                    body = ANSWER + b"data: " + body + b"\n\n" + DONE
                result = self.send(body, status=status, manual=True)
                self.assertEqual((result["code"], result["ok"]), ("11140", False))
                self.assertEqual(restricted_probe.state_of("acct")["fails"], 0)
                self.assertTrue(self.restricted())

    def test_upstream_secrets_are_never_probe_diagnostics(self):
        result = self.send(b'{"code":"sk-private","msg":"Bearer private","body":"private"}', status=403)
        self.assertNotIn("private", str((result, self.audit.event.call_args, restricted_probe.state_of("acct"))))
        self.assertFalse(result["released"])

    def test_a_channel_refusal_is_not_replayed_on_another_endpoint(self):
        result = self.send(b'{"code":11128,"msg":"channel verification"}', status=400)
        self.assertEqual((result["status"], result["code"], result["released"]), (400, "11128", False))

    def test_an_open_site_circuit_blocks_even_a_manual_probe(self):
        for identity in ("one", "two"):
            self.pool.access_circuit.denied("https://www.workbuddy.cn/v2/chat/completions", identity)
        with patch.object(httpx, "Client") as client:
            result = restricted_probe.probe_now(self.gateway, "acct")
        self.assertEqual(result["code"], "shared_outage")
        self.assertTrue(self.restricted())
        client.assert_not_called()

    def test_a_transport_failure_is_not_evidence_about_the_restriction(self):
        with patch.object(restricted_probe, "_one_chat", side_effect=RuntimeError("connect")):
            result = restricted_probe.probe(self.gateway, self.entry())
        self.assertFalse(result["released"])
        self.assertTrue(self.restricted())
        self.assertEqual(restricted_probe.state_of("acct")["last_code"], "RuntimeError")

    def test_an_account_without_a_usable_catalog_model_is_skipped(self):
        self.gateway.CONFIG["account_catalogs"] = {}
        with patch.object(restricted_probe, "_one_chat") as chat:
            result = restricted_probe.probe(self.gateway, self.entry())
        chat.assert_not_called()
        self.assertEqual(result["code"], "no_model")
        self.assertTrue(self.restricted())


class ScheduleTests(ProbeFixture):
    def test_the_interval_floors_the_next_probe(self):
        now = time.time()
        restricted_probe._state["acct"] = {"last_at": now, "fails": 0}
        due = restricted_probe.due_at(self.gateway.CONFIG, "acct", restricted_at=now - 1)
        self.assertAlmostEqual(due, now + 21600, delta=1)

    def test_the_first_probe_waits_one_interval_after_the_restriction(self):
        restricted_at = time.time() - 3600
        due = restricted_probe.due_at(self.gateway.CONFIG, "acct", restricted_at=restricted_at)
        self.assertAlmostEqual(due, restricted_at + 21600, delta=1)

    def test_a_new_restriction_restarts_the_floor_even_after_an_older_probe(self):
        restricted_at = time.time()
        restricted_probe._state["acct"] = {"last_at": restricted_at - 40000, "fails": 0}
        self.assertEqual(restricted_probe.due_at(self.gateway.CONFIG, "acct", restricted_at), restricted_at + 21600)

    def test_three_consecutive_11140_answers_back_the_account_off_to_a_day(self):
        now = time.time()
        restricted_probe._state["acct"] = {"last_at": now, "fails": restricted_probe.PROBE_FAIL_THRESHOLD}
        self.assertAlmostEqual(restricted_probe.due_at(self.gateway.CONFIG, "acct", restricted_at=now),
                               now + restricted_probe.PROBE_BACKOFF_S, delta=1)

    def test_a_success_clears_the_failure_streak(self):
        restricted_probe._state["acct"] = {"last_at": time.time(), "fails": 2}
        self.send(manual=True)
        self.assertEqual(restricted_probe.state_of("acct")["fails"], 0)
        self.assertGreater(restricted_probe.state_of("acct")["released_at"], 0)


class LoopTests(ProbeFixture):
    def test_the_switch_off_sends_no_request(self):
        self.gateway.CONFIG["restricted_probe"] = False
        with patch.object(restricted_probe, "_one_chat") as chat:
            self.assertIsNone(restricted_probe.run_once(self.gateway))
        chat.assert_not_called()

    def test_a_probe_that_is_not_due_is_not_sent(self):
        restricted_probe._state["acct"] = {"last_at": time.time(), "fails": 0}
        with patch.object(restricted_probe, "_one_chat") as chat:
            self.assertIsNone(restricted_probe.run_once(self.gateway))
        chat.assert_not_called()

    def test_one_cycle_probes_at_most_one_account(self):
        self.pool.entries.return_value.append({"account_key": "acct2", "cm": Mock(), "profile": "intl-work"})
        self.gateway.CONFIG["account_catalogs"]["acct2"] = {"profile": "intl-work", "serves": CATALOG}
        self.store.set_restricted("acct2", reason="test", evidence="code=11140", at=time.time() - 40000)
        # Both accounts were restricted long enough ago to be due this cycle.
        for key in ("acct", "acct2"):
            restricted_probe._state[key] = {"last_at": time.time() - 40000, "fails": 0}
        self.send(b'{"code":11140,"msg":"request illegal"}', status=403)
        probed = [key for key, row in restricted_probe._state.items() if row.get("last_status") is not None]
        self.assertEqual(len(probed), 1, "one cycle must probe exactly one account")

    def test_only_restricted_accounts_are_probed(self):
        self.store.clear_restricted("acct")
        with patch.object(restricted_probe, "_one_chat") as chat:
            self.assertIsNone(restricted_probe.run_once(self.gateway))
        chat.assert_not_called()

    def test_the_manual_probe_ignores_the_switch_and_the_floor(self):
        self.gateway.CONFIG["restricted_probe"] = False
        restricted_probe._state["acct"] = {"last_at": time.time(), "fails": 0}
        result = self.send(manual=True)
        self.assertTrue(result["released"])
        self.assertEqual(restricted_probe.state_of("acct")["trigger"], "manual")

    def test_manual_and_scheduled_probes_must_not_overlap(self):
        def running():
            other = restricted_probe.probe_now(self.gateway, "acct")
            self.assertEqual((other["ok"], other["code"]), (False, "probe_busy"))
            self.assertIsNone(restricted_probe.run_once(self.gateway))
            self.assertEqual(restricted_probe.state_of("acct"), {})
            yield SUCCESS

        self.assertTrue(self.send(running())["released"])
        self.audit.event.assert_called_once()

    def test_manual_checks_skip_unrestricted_or_independently_disabled_accounts(self):
        self.store.clear_restricted("acct")
        with patch.object(restricted_probe, "_one_chat") as chat:
            self.assertFalse(restricted_probe.probe_now(self.gateway, "acct")["ok"])
            self.store.set_restricted("acct", at=time.time() - 40000)
            self.store.disable_credential_auto("acct", reason="revoked")
            self.assertFalse(restricted_probe.probe_now(self.gateway, "acct")["ok"])
            self.assertIsNone(restricted_probe.run_once(self.gateway))
        chat.assert_not_called()
        self.assertFalse(self.enabled())

    def test_the_manual_probe_reports_an_unknown_account(self):
        self.assertEqual(restricted_probe.probe_now(self.gateway, "missing")["message"], "账号不存在")


class RequestShapeTests(ProbeFixture):
    def test_the_probe_is_a_real_chat_turn_with_a_system_first_message(self):
        self.send()
        request = self.request
        body = json.loads(gzip.decompress(request.content) if request.headers.get("Content-Encoding") == "gzip"
                          else request.content)
        self.assertEqual(body["messages"][0]["role"], "system")
        self.assertEqual(body["messages"][1]["role"], "user")
        self.assertLessEqual(body["max_tokens"], 32, "the probe must not spend output tokens")
        self.assertEqual(body["model"], "fast-model", "prefer a free-rate model")
        self.assertEqual(request.method, "POST")
        self.assertEqual(request.url.path, "/v2/chat/completions")
        self.assertEqual(request.headers["X-CodeBuddy-Request"], "1")
        self.assertEqual(request.headers["X-Requested-With"], "XMLHttpRequest")
        self.assertTrue(request.headers["X-Conversation-ID"].startswith(restricted_probe.PROBE_CONVERSATION_PREFIX))
        self.assertIsNotNone(request.extensions["timeout"]["read"])


class ViewTests(ProbeFixture):
    def test_the_view_reports_the_schedule_and_the_last_outcome(self):
        self.send(b'{"code":11140,"msg":"request illegal"}', status=403)
        view = restricted_probe.view(self.gateway.CONFIG)
        self.assertTrue(view["enabled"])
        self.assertEqual((view["interval_s"], view["fail_threshold"], view["backoff_s"]), (21600.0, 3, 86400))
        self.assertEqual(view["accounts"][0]["account_key"], "acct")
        self.assertEqual(view["accounts"][0]["last_code"], "11140")


class ManagementSurfaceTests(unittest.TestCase):
    def test_the_management_surface_exposes_the_probe(self):
        # The manual path is independent of the switch, so it needs its own entry point.
        self.assertTrue(callable(converter.admin_probe_restricted_credential))
        self.assertTrue(callable(converter.admin_restricted_probes))
        source = (Path(__file__).resolve().parents[1] / "app" / "admin_api.py").read_text(encoding="utf-8")
        self.assertIn('@route("POST", "/admin/credentials/{id}/restricted-probe")', source)
        self.assertIn('@route("GET", "/admin/restricted-probes")', source)

    def test_the_manual_probe_route_wins_over_the_generic_action_dispatcher(self):
        # The legacy /admin/credentials/{identity}/{action} route answers 404 for unknown
        # actions, so the probe must be registered before it (same reason as {name}/enabled).
        paths = [getattr(route, "path", "") for route in converter.app.routes]
        probe = paths.index("/admin/credentials/{identity}/restricted-probe")
        generic = paths.index("/admin/credentials/{identity}/{action}")
        self.assertLess(probe, generic)


if __name__ == "__main__":
    unittest.main(verbosity=2)
