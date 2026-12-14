"""Exercise exclusive startup across processes without opening a listener or calling upstream."""
import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import contextlib
import io
import os
import subprocess
import tempfile
import threading
import unittest
from unittest.mock import patch

from fastapi import FastAPI

import converter
from app import admin_account, config_migration
from app.startup import ServiceLock, ServiceLockError


# A successful child startup dies without running finally blocks. No sockets or real
# maintenance threads, even if a regression lets a competing process start.
CHILD = """
import os, converter
from unittest.mock import patch
with patch.object(converter.threading.Thread, 'start'), patch.object(
        converter, 'run_server', side_effect=lambda *a, **kw: os._exit(17)):
    raise SystemExit(converter.main())
"""


class ServiceLockTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.auth = self.root / "auth"
        self.db = self.auth / "control.sqlite3"
        self.env = {"CODEBUDDY_AUTH_DIR": str(self.auth), "CODEBUDDY2API_KEY": "synthetic-owner-key",
                    "HOME": str(self.root), "PYTHONPATH": str(Path(converter.__file__).parent),
                    "PYTHONIOENCODING": "utf-8", "PATH": os.defpath}
        if os.name == "nt":
            self.env["SystemRoot"] = os.environ["SystemRoot"]

    def child(self, *args):
        return subprocess.run([sys.executable, "-B", "-c", CHILD, "serve", "--skip-check", *args],
                              cwd=self.root, env=self.env, capture_output=True, encoding="utf-8", timeout=10)

    def boot(self, serve):
        with contextlib.chdir(self.root), patch.dict(os.environ, self.env, clear=True), \
             patch.object(sys, "argv", ["converter.py", "--skip-check"]), patch.dict(converter.CONFIG), \
             patch.object(converter, "app", FastAPI()), patch.object(threading.Thread, "start"), \
             patch.object(converter, "run_server", serve), contextlib.redirect_stderr(io.StringIO()):
            return converter.main()

    def test_contention_before_initialization_creates_no_databases(self):
        with ServiceLock(self.auth):
            self.assertEqual(self.boot(lambda *a, **kw: self.fail("second server started")), 2)
            self.assertFalse(self.db.exists())
            self.assertFalse((self.auth / "logs.sqlite3").exists())

    def test_live_instance_excludes_other_ports_even_with_stale_heartbeat(self):
        def serve(app, config, **kwargs):
            store = config["control_store"]
            store._db.execute("UPDATE service_lease SET heartbeat_at=0")
            lease = store.service_lease()
            self.assertEqual(lease["pid"], os.getpid())
            account = admin_account.load(store)
            revision = store.snapshot()["revision"]
            child = self.child("--port", "9988", "--force", "--lang", "en", "--api-key", "other-synthetic-key")
            self.assertEqual(child.returncode, 2, child.stderr)
            self.assertIn("数据目录已被其他服务实例", child.stderr)
            self.assertNotIn("other-synthetic-key", child.stderr)
            self.assertEqual(store.service_lease(), lease)
            self.assertEqual(admin_account.load(store), account)
            self.assertEqual(store.snapshot()["revision"], revision)

        self.boot(serve)
        self.assertIsNone(config_migration.inspect_database(self.db)["lease"])

    def test_crash_recovery_does_not_wait_for_heartbeat_expiry(self):
        child = self.child()
        self.assertEqual(child.returncode, 17, child.stderr)
        previous = config_migration.inspect_database(self.db)["lease"]
        self.assertTrue(config_migration.lease_is_fresh(previous))
        seen = []

        def fail_listener(app, config, **kwargs):
            seen.append(config["control_store"].service_lease()["pid"])
            raise SystemExit(3)

        with self.assertRaises(SystemExit):
            self.boot(fail_listener)
        self.assertEqual(seen, [os.getpid()])
        self.assertIsNone(config_migration.inspect_database(self.db)["lease"])
        result = config_migration.migrate(db=self.db, no_env=True, environ={}, language="zh")
        self.assertTrue(result["written"])

    def test_maintenance_still_owns_only_its_directory_after_server_returns(self):
        started, finish = threading.Event(), threading.Event()

        def work():
            started.set()
            finish.wait(10)

        with ServiceLock(self.auth) as service:
            worker = service.start_worker(work, name="isolated-maintenance")
            self.addCleanup(worker.join, 2)
            self.addCleanup(finish.set)
            self.assertTrue(started.wait(2))
        with ServiceLock(self.root / "another"), self.assertRaises(ServiceLockError), ServiceLock(self.auth):
            self.fail("maintenance lost exclusive ownership")
        finish.set()
        worker.join(2)
        self.assertFalse(worker.is_alive())
        with ServiceLock(self.auth), self.assertRaises(ServiceLockError), ServiceLock(self.auth):
            self.fail("duplicate ownership after clean shutdown")


if __name__ == "__main__":
    unittest.main(verbosity=2)
