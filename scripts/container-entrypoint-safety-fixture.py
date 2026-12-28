"""Synthetic, no-service checks for the privileged Docker broker boundary."""

import importlib.util
import io
import json
import os
import pathlib
import signal
import stat
import tempfile
import unittest
from unittest import mock

ENTRYPOINT = pathlib.Path(__file__).resolve().parents[1] / "packages/computer-hosts/src/container-entrypoint.py"
SPEC = importlib.util.spec_from_file_location("container_entrypoint", ENTRYPOINT)
entrypoint = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(entrypoint)


class BrokerSafetyTests(unittest.TestCase):
    def setUp(self):
        self.fixture = tempfile.TemporaryDirectory(prefix="computer-entrypoint-", dir="/root/dev/tmp")
        self.addCleanup(self.fixture.cleanup)
        self.root = pathlib.Path(self.fixture.name)

    def make_broker(self):
        broker = entrypoint.SessionBroker.__new__(entrypoint.SessionBroker)
        broker.workspace_root = str(self.root / "workspaces")
        broker.sockets_root = str(self.root / "sockets")
        broker.tmp_root = str(self.root / "tmp")
        broker.host_uid = os.getuid()
        broker.host_gid = os.getgid()
        broker.sessions = {}
        broker.segment_uids = {}
        broker.used_uids = set()
        broker.next_uid = entrypoint.SANDBOX_UID_MIN
        import threading
        broker.lock = threading.Lock()
        for path in (broker.workspace_root, broker.sockets_root, broker.tmp_root):
            os.mkdir(path)
        return broker

    def test_owner_metadata_requires_private_directory_and_exact_record(self):
        workspace = self.root / "workspaces"
        workspace.mkdir()
        entrypoint.ensure_host_metadata_dir(str(workspace), os.getuid(), os.getgid())
        meta = workspace / ".takos-host-meta"
        self.assertEqual(stat.S_IMODE(meta.stat().st_mode), 0o700)
        name = "fixture-session"
        segment = "s-Zml4dHVyZS1zZXNzaW9u"
        record = meta / (segment + ".json")
        record.write_text(json.dumps({
            "version": 1, "name": name, "sessionId": "logical-id",
            "spaceId": "space", "userId": "user", "status": "starting",
            "runId": "fixture-run", "createdAt": "fixture",
        }))
        record.chmod(0o600)
        self.assertEqual(
            entrypoint.owner_record_principal(str(workspace), segment, os.getuid(), os.getgid()),
            (("space", "user"), "starting", "fixture-run"),
        )
        record.write_text(json.dumps({
            "version": 1, "name": name, "sessionId": "logical-id",
            "spaceId": "", "userId": "user", "status": "starting",
            "runId": "fixture-run", "createdAt": "fixture",
        }))
        self.assertEqual(
            entrypoint.owner_record_principal(str(workspace), segment, os.getuid(), os.getgid()),
            (("", "user"), "starting", "fixture-run"),
        )
        record.chmod(0o644)
        with self.assertRaises(RuntimeError):
            entrypoint.owner_record_principal(str(workspace), segment, os.getuid(), os.getgid())
        record.unlink()
        record.symlink_to(self.root / "unrelated")
        with self.assertRaises(OSError):
            entrypoint.owner_record_principal(str(workspace), segment, os.getuid(), os.getgid())
        record.unlink()
        meta.rmdir()
        meta.symlink_to(self.root)
        with self.assertRaises(RuntimeError):
            entrypoint.ensure_host_metadata_dir(str(workspace), os.getuid(), os.getgid())

    def test_fd_safe_cleanup_does_not_follow_nested_symlink(self):
        outside = self.root / "outside"
        outside.mkdir()
        sentinel = outside / "sentinel"
        sentinel.write_text("preserve")
        scratch = self.root / "scratch"
        scratch.mkdir()
        (scratch / "nested").mkdir()
        (scratch / "nested" / "link").symlink_to(outside, target_is_directory=True)
        entrypoint.safe_rmtree(str(scratch))
        self.assertFalse(scratch.exists())
        self.assertEqual(sentinel.read_text(), "preserve")

    def test_fd_safe_cleanup_rejects_root_swapped_to_symlink(self):
        outside = self.root / "outside"
        outside.mkdir()
        sentinel = outside / "sentinel"
        sentinel.write_text("preserve")
        scratch = self.root / "scratch"
        scratch.mkdir()
        (scratch / "file").write_text("fixture")
        real_stat = os.stat
        swapped = False

        def race_stat(path, *args, **kwargs):
            nonlocal swapped
            result = real_stat(path, *args, **kwargs)
            if path == "scratch" and kwargs.get("dir_fd") is not None and not swapped:
                swapped = True
                scratch.rename(self.root / "moved")
                scratch.symlink_to(outside, target_is_directory=True)
            return result

        with mock.patch.object(entrypoint.os, "stat", side_effect=race_stat):
            with self.assertRaises(OSError):
                entrypoint.safe_rmtree(str(scratch))
        self.assertTrue(swapped)
        self.assertEqual(sentinel.read_text(), "preserve")

    def test_pinned_uid_scan_signals_only_matching_process(self):
        status = {
            123: "State:\tS (sleeping)\nUid:\t20000\t20000\t20000\t20000\n",
            124: "State:\tS (sleeping)\nUid:\t20001\t20001\t20001\t20001\n",
        }
        closed = []
        signaled = []
        real_open = open

        def fake_open(path, *args, **kwargs):
            if path.startswith("/proc/") and path.endswith("/status"):
                return io.StringIO(status[int(path.split("/")[2])])
            return real_open(path, *args, **kwargs)

        with mock.patch.object(entrypoint.os, "listdir", return_value=["123", "124"]), \
            mock.patch.object(entrypoint.os, "pidfd_open", side_effect=lambda pid: pid + 1000), \
            mock.patch.object(entrypoint.os, "close", side_effect=closed.append), \
            mock.patch.object(entrypoint.signal, "pidfd_send_signal", side_effect=lambda fd, sig: signaled.append((fd, sig))), \
            mock.patch("builtins.open", side_effect=fake_open):
            self.assertEqual(entrypoint.signal_uid_processes(20000, signal.SIGTERM), 1)
        self.assertEqual(signaled, [(1123, signal.SIGTERM)])
        self.assertEqual(sorted(closed), [1123, 1124])

    def test_stop_rescans_before_removing_own_scratch(self):
        broker = self.make_broker()
        segment = "s-fixture"
        for base in (broker.sockets_root, broker.tmp_root):
            os.mkdir(os.path.join(base, segment))
        broker.sessions[segment] = {"uid": 20000, "pid": 123, "principal": ("space", "user")}
        calls = []

        def fake_signal(uid, sig):
            calls.append(sig)
            return 1 if len(calls) <= 2 else 0

        with mock.patch.object(entrypoint, "signal_uid_processes", side_effect=fake_signal), \
            mock.patch.object(entrypoint, "has_uid_processes", side_effect=[False, False]), \
            mock.patch.object(entrypoint.os, "waitpid", return_value=(123, 0)):
            broker._stop_session_locked(segment)
        self.assertEqual(calls, [signal.SIGTERM, signal.SIGKILL, signal.SIGKILL])
        self.assertNotIn(segment, broker.sessions)
        self.assertFalse((pathlib.Path(broker.tmp_root) / segment).exists())

    def test_stop_failure_keeps_scratch_and_session_for_retry(self):
        broker = self.make_broker()
        segment = "s-fixture"
        os.mkdir(os.path.join(broker.tmp_root, segment))
        broker.sessions[segment] = {"uid": 20000, "pid": 123, "principal": ("space", "user")}
        with mock.patch.object(entrypoint, "signal_uid_processes", return_value=1), \
            mock.patch.object(entrypoint, "has_uid_processes", return_value=False), \
            mock.patch.object(entrypoint, "SESSION_KILL_DEADLINE_SECONDS", 0):
            with self.assertRaisesRegex(RuntimeError, "refusing scratch cleanup"):
                broker._stop_session_locked(segment)
        self.assertIn(segment, broker.sessions)
        self.assertTrue((pathlib.Path(broker.tmp_root) / segment).exists())

    def test_other_principal_cannot_share_live_pid_namespace(self):
        broker = self.make_broker()
        broker.sessions["s-existing"] = {"uid": 20000, "pid": 123, "principal": ("space-a", "user-a")}
        with mock.patch.object(entrypoint, "owner_record_principal", return_value=(("space-b", "user-b"), "starting", "run")):
            with self.assertRaisesRegex(entrypoint.HostBusyError, "Sandbox host is busy"):
                broker.ensure_session("s-Zml4dHVyZQ", "fixture-token", '["space-b","user-b"]', "run")

    def test_same_principal_can_keep_multiple_sessions(self):
        broker = self.make_broker()
        broker.app_root = str(self.root)
        broker.search_path = "/usr/bin"
        broker.bun_path = "/usr/bin/false"
        broker.sessions["s-existing"] = {
            "uid": 20000, "pid": 123, "principal": ("space", "user"),
            "run_id": "existing-run",
        }
        with mock.patch.object(entrypoint, "owner_record_principal", return_value=(("space", "user"), "starting", "new-run")), \
            mock.patch.object(broker, "_allocate_uid_locked", return_value=20001), \
            mock.patch.object(entrypoint.os, "chown"), \
            mock.patch.object(entrypoint, "spawn_with_config_pipe", return_value=124), \
            mock.patch.object(entrypoint, "wait_for_unix_socket"):
            result = broker.ensure_session("s-Zml4dHVyZQ", "fixture-token", '["space","user"]', "new-run")
        self.assertEqual(result["uid"], 20001)
        self.assertEqual(len(broker.sessions), 2)

    def test_orphan_workspace_is_not_taken_over(self):
        broker = self.make_broker()
        segment = "s-Zml4dHVyZQ"
        os.mkdir(os.path.join(broker.workspace_root, segment))
        with mock.patch.object(entrypoint, "owner_record_principal", return_value=(("space", "user"), "starting", "run")):
            with self.assertRaisesRegex(RuntimeError, "orphan"):
                broker.ensure_session(segment, "fixture-token", '["space","user"]', "run")

    def test_stopped_or_stale_generation_never_starts(self):
        broker = self.make_broker()
        segment = "s-Zml4dHVyZQ"
        with mock.patch.object(entrypoint, "owner_record_principal", return_value=(("space", "user"), "stopped", "run")):
            with self.assertRaisesRegex(RuntimeError, "stopped"):
                broker.ensure_session(segment, "fixture-token", '["space","user"]', "run")
        with mock.patch.object(entrypoint, "owner_record_principal", return_value=(("space", "user"), "starting", "new-run")):
            with self.assertRaisesRegex(RuntimeError, "generation mismatch"):
                broker.ensure_session(segment, "fixture-token", '["space","user"]', "old-run")

    def test_generation_change_during_spawn_stops_new_child(self):
        broker = self.make_broker()
        broker.app_root = str(self.root)
        broker.search_path = "/usr/bin"
        broker.bun_path = "/usr/bin/false"
        segment = "s-Zml4dHVyZQ"
        with mock.patch.object(entrypoint, "owner_record_principal", side_effect=[
            (("space", "user"), "starting", "old-run"),
            (("space", "user"), "starting", "new-run"),
        ]), mock.patch.object(broker, "_allocate_uid_locked", return_value=20000), \
            mock.patch.object(entrypoint.os, "chown"), \
            mock.patch.object(entrypoint, "spawn_with_config_pipe", return_value=123), \
            mock.patch.object(entrypoint, "wait_for_unix_socket"), \
            mock.patch.object(broker, "_stop_session_locked") as stop:
            with self.assertRaisesRegex(RuntimeError, "changed during startup"):
                broker.ensure_session(segment, "fixture-token", '["space","user"]', "old-run")
        stop.assert_called_once_with(segment)

    def test_stale_destroy_cannot_stop_new_generation(self):
        broker = self.make_broker()
        segment = "s-Zml4dHVyZQ"
        broker.sessions[segment] = {
            "uid": 20000, "pid": 123, "principal": ("space", "user"),
            "run_id": "new-run",
        }
        with mock.patch.object(broker, "_stop_session_locked") as stop:
            with self.assertRaisesRegex(RuntimeError, "generation mismatch"):
                broker.destroy_session(segment, '["space","user"]', "old-run")
            stop.assert_not_called()
            self.assertEqual(broker.destroy_session(segment, '["space","user"]', "new-run"), {"ok": True})
            stop.assert_called_once_with(segment)

    def test_stale_destroy_without_live_record_checks_owner_record(self):
        broker = self.make_broker()
        segment = "s-Zml4dHVyZQ"
        with mock.patch.object(entrypoint, "owner_record_principal", return_value=(("space", "user"), "starting", "new-run")), \
            mock.patch.object(broker, "_stop_session_locked") as stop:
            with self.assertRaisesRegex(RuntimeError, "generation mismatch"):
                broker.destroy_session(segment, '["space","user"]', "old-run")
            stop.assert_not_called()

    def test_shared_host_pid_namespace_is_refused_before_bootstrap(self):
        with mock.patch.object(entrypoint.os, "getpid", return_value=42), \
            mock.patch.object(entrypoint, "bootstrap_scrub_proc_environ") as bootstrap:
            with self.assertRaisesRegex(RuntimeError, "PID 1"):
                entrypoint.main()
            bootstrap.assert_not_called()


if __name__ == "__main__":
    unittest.main()
