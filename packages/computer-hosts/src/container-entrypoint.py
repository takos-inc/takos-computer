"""Privilege-separated PID 1 supervisor and sandbox session broker.

Used by `deploy/docker/Dockerfile` (Docker Compose and Takoform Edge Container/2.0.0)
so the HTTP control plane and untrusted `shell_exec` commands never share an OS UID,
filesystem write boundary, or environment containing control-plane secrets:

1. PID 1 bootstraps from root, moves initial environment secrets into an anonymous
   closed-after-read FD, re-execs itself with a secret-free environment, and sets
   `PR_SET_DUMPABLE=0`.
2. PID 1 launches `local-dev-simulator.ts` as dedicated non-root user `takos-host`
   (delivering config/secrets over a one-shot pipe FD, never in `envp`).
3. A private Unix-socket broker accessible only to `takos-host` (`0750`/`0660` plus
   `SO_PEERCRED` UID verification) spawns each sandbox session's `sandbox-service`
   under its own dedicated non-root UID (`20000..59999`), with a `0700` workspace,
   private `TMPDIR`, `02750` socket dir owned by `<uid>:takos-host`, and a unique
   per-session `MCP_AUTH_TOKEN` passed via one-shot pipe FD — zero control-plane
   secrets ever enter any sandbox process.
"""

import base64
import ctypes
import http.server
import json
import os
import pwd
import re
import shutil
import signal
import socket
import socketserver
import stat
import struct
import sys
import threading
import time

PR_SET_DUMPABLE = 4
PR_SET_NO_NEW_PRIVS = 38
SO_PEERCRED = 17  # Linux x86_64 / aarch64

SEGMENT_PATTERN = re.compile(r"^s-[A-Za-z0-9_-]{1,250}$")
SANDBOX_UID_MIN = 20000
SANDBOX_UID_MAX = 59999
MAX_BROKER_BODY_BYTES = 64 * 1024
SESSION_START_TIMEOUT_SECONDS = 15.0
SESSION_KILL_GRACE_SECONDS = 1.0
SESSION_KILL_DEADLINE_SECONDS = 3.0
MAX_OWNER_RECORD_BYTES = 4096


class HostBusyError(RuntimeError):
    """A separate principal currently owns the shared process namespace."""


def set_non_dumpable():
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(PR_SET_DUMPABLE, 0, 0, 0, 0) != 0:
        raise RuntimeError("Failed to set PR_SET_DUMPABLE=0")


def create_secret_fd(payload_bytes, fallback_dir):
    """Store payload in an unlinked anonymous FD readable after exec."""
    if hasattr(os, "memfd_create"):
        try:
            fd = os.memfd_create("takos-cfg", 0)
            os.write(fd, payload_bytes)
            os.lseek(fd, 0, os.SEEK_SET)
            os.set_inheritable(fd, True)
            return fd
        except OSError:
            pass
    os.makedirs(fallback_dir, mode=0o700, exist_ok=True)
    path = os.path.join(
        fallback_dir, f".takos-cfg-{os.getpid()}-{os.urandom(8).hex()}"
    )
    fd = os.open(path, os.O_RDWR | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        os.unlink(path)
        view = memoryview(payload_bytes)
        written = 0
        while written < len(view):
            written += os.write(fd, view[written:])
        os.lseek(fd, 0, os.SEEK_SET)
        os.set_inheritable(fd, True)
        return fd
    except BaseException:
        os.close(fd)
        raise


def read_and_close_fd(fd):
    chunks = []
    try:
        while True:
            part = os.read(fd, 65536)
            if not part:
                break
            chunks.append(part)
    finally:
        os.close(fd)
    return b"".join(chunks)


def bootstrap_scrub_proc_environ():
    """Re-exec PID 1 with a secret-free environ so /proc/1/environ holds no secrets."""
    if "TAKOS_COMPUTER_ENTRYPOINT_FD" in os.environ:
        set_non_dumpable()
        fd = int(os.environ.pop("TAKOS_COMPUTER_ENTRYPOINT_FD"))
        raw = read_and_close_fd(fd)
        return json.loads(raw.decode("utf-8"))

    if os.geteuid() != 0:
        sys.stderr.write(
            "takos-computer container entrypoint requires root startup to isolate "
            "takos-host from per-session sandbox UIDs.\n"
        )
        sys.exit(1)

    initial_env = dict(os.environ)
    payload = json.dumps(initial_env, separators=(",", ":")).encode("utf-8")
    run_dir = initial_env.get("TAKOS_COMPUTER_RUN_DIR", "/run/takos-computer")
    fd = create_secret_fd(payload, run_dir)
    clean_env = {
        "PATH": initial_env.get(
            "PATH", "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
        ),
        "LANG": "C.UTF-8",
        "LC_ALL": "C.UTF-8",
        "TAKOS_COMPUTER_ENTRYPOINT_FD": str(fd),
    }
    os.execve(
        sys.executable,
        [sys.executable, "-I", "-S", "-u", os.path.abspath(__file__)],
        clean_env,
    )


def find_executable(name, search_path):
    for directory in search_path.split(":"):
        if not directory:
            continue
        candidate = os.path.join(directory, name)
        if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            return candidate
    raise RuntimeError(f"Required executable not found on PATH: {name}")


def ensure_owned_dir(path, uid, gid, mode):
    if os.path.lexists(path):
        st = os.lstat(path)
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
            raise RuntimeError(f"Refusing non-directory path: {path}")
    else:
        os.mkdir(path, mode)
    os.chown(path, uid, gid)
    os.chmod(path, mode)


def safe_rmtree(root_path):
    """Delete a session scratch tree through a pinned parent, never path-walk as root."""
    if not shutil.rmtree.avoids_symlink_attacks:
        raise RuntimeError("FD-safe directory removal is unavailable")
    parent, name = os.path.split(root_path)
    if not name or name in (".", ".."):
        raise RuntimeError("Invalid scratch directory name")
    parent_fd = os.open(parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        try:
            st = os.stat(name, dir_fd=parent_fd, follow_symlinks=False)
        except FileNotFoundError:
            return
        if stat.S_ISDIR(st.st_mode):
            shutil.rmtree(name, dir_fd=parent_fd)
        else:
            os.unlink(name, dir_fd=parent_fd)
    finally:
        os.close(parent_fd)


def uid_process_handles(target_uid):
    """Pin matching processes before inspection so a recycled PID is never killed."""
    if target_uid < SANDBOX_UID_MIN or target_uid > SANDBOX_UID_MAX:
        raise RuntimeError("Invalid sandbox UID")
    if not hasattr(os, "pidfd_open") or not hasattr(signal, "pidfd_send_signal"):
        raise RuntimeError("PID-safe process supervision is unavailable")
    found = []
    try:
        for entry in os.listdir("/proc"):
            if not entry.isdigit() or int(entry) <= 1:
                continue
            pid = int(entry)
            try:
                fd = os.pidfd_open(pid)
            except ProcessLookupError:
                continue
            try:
                try:
                    with open(f"/proc/{pid}/status", "r", encoding="ascii") as proc:
                        status = proc.read()
                except (FileNotFoundError, ProcessLookupError):
                    continue
                state = next((line.split()[1] for line in status.splitlines() if line.startswith("State:")), None)
                uid_line = next((line.split() for line in status.splitlines() if line.startswith("Uid:")), None)
                if uid_line is None or len(uid_line) != 5:
                    raise RuntimeError("Cannot verify process UID")
                if state != "Z" and all(int(value) == target_uid for value in uid_line[1:]):
                    found.append((pid, fd))
                    fd = None
            finally:
                if fd is not None:
                    os.close(fd)
        return found
    except BaseException:
        for _, fd in found:
            os.close(fd)
        raise


def signal_uid_processes(target_uid, signum):
    handles = uid_process_handles(target_uid)
    try:
        for _, fd in handles:
            try:
                signal.pidfd_send_signal(fd, signum)
            except ProcessLookupError:
                pass
        return len(handles)
    finally:
        for _, fd in handles:
            os.close(fd)


def has_uid_processes(target_uid):
    handles = uid_process_handles(target_uid)
    try:
        return bool(handles)
    finally:
        for _, fd in handles:
            os.close(fd)


def owner_record_principal(workspace_root, segment, host_uid, host_gid):
    """Read only a host-owned record, never an untrusted workspace file."""
    path = os.path.join(workspace_root, ".takos-host-meta", segment + ".json")
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        st = os.fstat(fd)
        if (
            not stat.S_ISREG(st.st_mode)
            or st.st_uid != host_uid
            or st.st_gid != host_gid
            or stat.S_IMODE(st.st_mode) != 0o600
            or st.st_nlink != 1
            or st.st_size > MAX_OWNER_RECORD_BYTES
        ):
            raise RuntimeError("Invalid session owner record")
        raw = os.read(fd, MAX_OWNER_RECORD_BYTES + 1)
        if len(raw) > MAX_OWNER_RECORD_BYTES:
            raise RuntimeError("Session owner record too large")
        record = json.loads(raw)
        if not isinstance(record, dict) or record.get("version") != 1:
            raise RuntimeError("Invalid session owner record")
        name = record.get("name")
        if not isinstance(name, str) or not name:
            raise RuntimeError("Invalid session owner record")
        encoded = base64.urlsafe_b64encode(name.encode("utf-8")).decode("ascii").rstrip("=")
        if segment != "s-" + encoded:
            raise RuntimeError("Session owner record does not match workspace")
        space_id, user_id = record.get("spaceId"), record.get("userId")
        if not isinstance(space_id, str) or not isinstance(user_id, str) or not user_id:
            raise RuntimeError("Invalid session owner principal")
        status = record.get("status")
        if status not in ("starting", "active", "stopped"):
            raise RuntimeError("Invalid session owner status")
        run_id = record.get("runId")
        if not isinstance(run_id, str) or not run_id or len(run_id) > 128:
            raise RuntimeError("Invalid session owner generation")
        return (space_id, user_id), status, run_id
    finally:
        os.close(fd)


def ensure_host_metadata_dir(workspace_root, host_uid, host_gid):
    path = os.path.join(workspace_root, ".takos-host-meta")
    if os.path.lexists(path):
        st = os.lstat(path)
        if (
            not stat.S_ISDIR(st.st_mode)
            or st.st_uid != host_uid
            or st.st_gid != host_gid
            or stat.S_IMODE(st.st_mode) != 0o700
        ):
            raise RuntimeError("Unsafe session owner metadata directory")
    else:
        os.mkdir(path, 0o700)
        os.chown(path, host_uid, host_gid)
        os.chmod(path, 0o700)


def parse_principal_id(principal_id):
    try:
        principal = json.loads(principal_id)
    except (TypeError, ValueError):
        raise ValueError("Valid principalId is required")
    if (
        not isinstance(principal, list)
        or len(principal) != 2
        or not isinstance(principal[0], str)
        or not isinstance(principal[1], str)
        or not principal[1]
    ):
        raise ValueError("Valid principalId is required")
    return tuple(principal)


def validate_run_id(run_id):
    if not isinstance(run_id, str) or not run_id or len(run_id) > 128:
        raise ValueError("Valid runId is required")


def spawn_with_config_pipe(argv, cwd, env, uid, gid, groups, config_bytes, config_env_key, new_session):
    """Fork and exec a non-root child, feeding JSON config via a private pipe FD."""
    if uid <= 0 or gid <= 0:
        raise RuntimeError("Refusing to spawn service as root")

    read_fd, write_fd = os.pipe()
    os.set_inheritable(read_fd, True)
    os.set_inheritable(write_fd, False)

    child_env = dict(env)
    child_env[config_env_key] = str(read_fd)

    pid = os.fork()
    if pid == 0:
        try:
            os.close(write_fd)
            if new_session:
                os.setsid()
            for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGPIPE, signal.SIGCHLD):
                signal.signal(sig, signal.SIG_DFL)
            os.setgroups(groups)
            os.setgid(gid)
            os.setuid(uid)
            if (
                os.getuid() != uid
                or os.geteuid() != uid
                or os.getgid() != gid
                or os.getegid() != gid
            ):
                os._exit(126)
            if config_env_key == "SANDBOX_CONFIG_FD":
                libc = ctypes.CDLL(None, use_errno=True)
                if libc.prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0:
                    os._exit(126)
            for fd_name in os.listdir("/proc/self/fd"):
                fd_num = int(fd_name)
                if fd_num > 2 and fd_num != read_fd:
                    try:
                        os.close(fd_num)
                    except OSError:
                        pass
            os.chdir(cwd)
            os.execve(argv[0], argv, child_env)
        except BaseException:
            os._exit(127)

    os.close(read_fd)

    def feed_pipe():
        try:
            view = memoryview(config_bytes)
            written = 0
            while written < len(view):
                written += os.write(write_fd, view[written:])
        except OSError:
            pass
        finally:
            try:
                os.close(write_fd)
            except OSError:
                pass

    writer = threading.Thread(target=feed_pipe, daemon=True)
    writer.start()
    return pid


def wait_for_unix_socket(socket_path, pid, timeout_seconds):
    deadline = time.monotonic() + timeout_seconds
    while time.monotonic() < deadline:
        try:
            waited_pid, status = os.waitpid(pid, os.WNOHANG)
            if waited_pid == pid:
                raise RuntimeError(
                    f"Sandbox service exited early (status={status})"
                )
        except ChildProcessError:
            raise RuntimeError("Sandbox service exited early")

        try:
            st = os.lstat(socket_path)
        except OSError:
            st = None
        if st is not None and stat.S_ISSOCK(st.st_mode) and (st.st_mode & 0o060) == 0o060:
            sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            try:
                sock.settimeout(0.5)
                sock.connect(socket_path)
                return
            except OSError:
                pass
            finally:
                sock.close()
        time.sleep(0.025)
    raise RuntimeError(f"Timed out waiting for sandbox socket {socket_path}")


class SessionBroker:
    def __init__(self, *, app_root, workspace_root, run_dir, tmp_root, bun_path, search_path, host_uid, host_gid):
        self.app_root = app_root
        self.workspace_root = workspace_root
        self.sockets_root = os.path.join(run_dir, "sockets")
        self.tmp_root = tmp_root
        self.bun_path = bun_path
        self.search_path = search_path
        self.host_uid = host_uid
        self.host_gid = host_gid
        self.lock = threading.Lock()
        self.sessions = {}  # segment -> {"pid": int, "uid": int, "socket": str, "token": str}
        self.segment_uids = {}
        self.used_uids = set()
        self.next_uid = SANDBOX_UID_MIN
        self._scan_existing_workspaces()

    def _scan_existing_workspaces(self):
        try:
            entries = sorted(os.listdir(self.workspace_root))
        except OSError:
            raise RuntimeError("Cannot scan existing session workspaces")
        candidates = {}
        uid_counts = {}
        duplicate_uids = set()
        for name in entries:
            if not SEGMENT_PATTERN.fullmatch(name):
                continue
            path = os.path.join(self.workspace_root, name)
            try:
                st = os.lstat(path)
            except OSError:
                continue
            if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
                continue
            if SANDBOX_UID_MIN <= st.st_uid <= SANDBOX_UID_MAX:
                # Reserve even orphan UIDs. Never chown an orphan into a new session.
                self.used_uids.add(st.st_uid)
                uid_counts[st.st_uid] = uid_counts.get(st.st_uid, 0) + 1
                try:
                    owner_record_principal(self.workspace_root, name, self.host_uid, self.host_gid)
                except (OSError, ValueError, RuntimeError):
                    continue
                if st.st_uid in candidates:
                    duplicate_uids.add(st.st_uid)
                candidates[st.st_uid] = name
        self.segment_uids = {
            name: uid for uid, name in candidates.items()
            if uid not in duplicate_uids and uid_counts[uid] == 1
        }

    def _allocate_uid_locked(self, segment):
        if segment in self.segment_uids:
            return self.segment_uids[segment]
        while self.next_uid <= SANDBOX_UID_MAX:
            candidate = self.next_uid
            self.next_uid += 1
            if candidate not in self.used_uids and not has_uid_processes(candidate):
                self.segment_uids[segment] = candidate
                self.used_uids.add(candidate)
                return candidate
        raise RuntimeError("No isolated sandbox UIDs available")

    def _is_pid_alive(self, pid):
        try:
            waited, _ = os.waitpid(pid, os.WNOHANG)
            if waited == pid:
                return False
        except ChildProcessError:
            return False
        try:
            os.kill(pid, 0)
            return True
        except OSError:
            return False

    def _stop_session_locked(self, segment):
        record = self.sessions.get(segment)
        uid = record["uid"] if record else self.segment_uids.get(segment)
        pid = record["pid"] if record else None
        if uid is None:
            if any(os.path.lexists(os.path.join(root, segment)) for root in (self.workspace_root, self.sockets_root, self.tmp_root)):
                raise RuntimeError("Cannot verify orphan session UID; refusing cleanup")
            return
        signal_uid_processes(uid, signal.SIGTERM)
        grace_deadline = time.monotonic() + SESSION_KILL_GRACE_SECONDS
        while time.monotonic() < grace_deadline:
            if not has_uid_processes(uid):
                break
            time.sleep(0.025)
        kill_deadline = time.monotonic() + SESSION_KILL_DEADLINE_SECONDS
        while True:
            if not signal_uid_processes(uid, signal.SIGKILL):
                # A second scan catches children spawned during the first.
                if not has_uid_processes(uid):
                    break
            if time.monotonic() >= kill_deadline:
                raise RuntimeError("Session processes remain; refusing scratch cleanup")
            time.sleep(0.025)
        if pid is not None:
            try:
                os.waitpid(pid, os.WNOHANG)
            except ChildProcessError:
                pass

        safe_rmtree(os.path.join(self.sockets_root, segment))
        safe_rmtree(os.path.join(self.tmp_root, segment))
        self.sessions.pop(segment, None)

    def ensure_session(self, segment, mcp_auth_token, principal_id, run_id, takos_api_url=None, takos_space_id=None):
        if not isinstance(segment, str) or not SEGMENT_PATTERN.fullmatch(segment):
            raise ValueError("Invalid session workspace segment")
        if not isinstance(mcp_auth_token, str) or not mcp_auth_token.strip():
            raise ValueError("mcpAuthToken is required")
        validate_run_id(run_id)
        principal = parse_principal_id(principal_id)

        with self.lock:
            try:
                recorded_principal, owner_status, recorded_run_id = owner_record_principal(
                    self.workspace_root, segment, self.host_uid, self.host_gid
                )
            except (OSError, ValueError, RuntimeError):
                raise RuntimeError("Session owner record is missing or invalid")
            if principal != recorded_principal:
                raise RuntimeError("Session owner principal mismatch")
            if run_id != recorded_run_id:
                raise RuntimeError("Session owner generation mismatch")
            if owner_status == "stopped":
                raise RuntimeError("Session owner record is stopped")
            if any(
                other_segment != segment and item["principal"] != principal
                for other_segment, item in self.sessions.items()
            ):
                raise HostBusyError("Sandbox host is busy")
            existing = self.sessions.get(segment)
            if (
                existing
                and existing["token"] == mcp_auth_token
                and existing["run_id"] == run_id
                and self._is_pid_alive(existing["pid"])
                and os.path.exists(existing["socket"])
            ):
                return {"ok": True, "socketPath": existing["socket"], "uid": existing["uid"]}

            if existing:
                self._stop_session_locked(segment)

            workspace_dir = os.path.join(self.workspace_root, segment)
            if os.path.lexists(workspace_dir) and segment not in self.segment_uids:
                raise RuntimeError("Refusing orphan session workspace")
            uid = self._allocate_uid_locked(segment)
            if not os.path.lexists(workspace_dir):
                os.mkdir(workspace_dir, 0o700)
                os.chown(workspace_dir, uid, uid)
                os.chmod(workspace_dir, 0o700)
            else:
                st = os.lstat(workspace_dir)
                if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
                    raise RuntimeError(f"Invalid session workspace path: {workspace_dir}")
                if st.st_uid != uid or st.st_gid != uid:
                    raise RuntimeError("Session workspace UID changed")
                os.chmod(workspace_dir, 0o700)

            session_tmp = os.path.join(self.tmp_root, segment)
            ensure_owned_dir(session_tmp, uid, uid, 0o700)

            socket_dir = os.path.join(self.sockets_root, segment)
            ensure_owned_dir(socket_dir, uid, self.host_gid, 0o2750)
            socket_path = os.path.join(socket_dir, "sandbox.sock")
            if os.path.lexists(socket_path):
                os.unlink(socket_path)

            sandbox_config = {
                "MCP_AUTH_TOKEN": mcp_auth_token,
                "SANDBOX_WORKSPACE_ROOT": workspace_dir,
                "SANDBOX_UNIX_SOCKET": socket_path,
            }
            if isinstance(takos_api_url, str) and takos_api_url.strip():
                sandbox_config["TAKOS_API_URL"] = takos_api_url.strip()
            if isinstance(takos_space_id, str) and takos_space_id.strip():
                sandbox_config["TAKOS_SPACE_ID"] = takos_space_id.strip()

            sandbox_env = {
                "PATH": self.search_path,
                "HOME": workspace_dir,
                "USER": "sandbox",
                "SHELL": "/bin/bash",
                "LANG": "C.UTF-8",
                "LC_ALL": "C.UTF-8",
                "TMPDIR": session_tmp,
                "TMP": session_tmp,
                "TEMP": session_tmp,
            }
            entry_script = os.path.join(self.app_root, "apps/sandbox/src/index.ts")
            pid = spawn_with_config_pipe(
                argv=[self.bun_path, entry_script],
                cwd=self.app_root,
                env=sandbox_env,
                uid=uid,
                gid=uid,
                groups=[],
                config_bytes=json.dumps(sandbox_config, separators=(",", ":")).encode("utf-8"),
                config_env_key="SANDBOX_CONFIG_FD",
                new_session=True,
            )

            try:
                wait_for_unix_socket(socket_path, pid, SESSION_START_TIMEOUT_SECONDS)
                current_principal, current_status, current_run_id = owner_record_principal(
                    self.workspace_root, segment, self.host_uid, self.host_gid
                )
                if current_principal != principal or current_status == "stopped" or current_run_id != run_id:
                    raise RuntimeError("Session owner changed during startup")
            except BaseException:
                self.sessions[segment] = {
                    "pid": pid,
                    "uid": uid,
                    "socket": socket_path,
                    "token": mcp_auth_token,
                    "principal": principal,
                    "run_id": run_id,
                }
                self._stop_session_locked(segment)
                raise

            self.sessions[segment] = {
                "pid": pid,
                "uid": uid,
                "socket": socket_path,
                "token": mcp_auth_token,
                "principal": principal,
                "run_id": run_id,
            }
            return {"ok": True, "socketPath": socket_path, "uid": uid}

    def destroy_session(self, segment, principal_id, run_id):
        if not isinstance(segment, str) or not SEGMENT_PATTERN.fullmatch(segment):
            raise ValueError("Invalid session workspace segment")
        validate_run_id(run_id)
        principal = parse_principal_id(principal_id)
        with self.lock:
            live = self.sessions.get(segment)
            if live is not None:
                recorded_principal, recorded_run_id = live["principal"], live["run_id"]
            else:
                try:
                    recorded_principal, _, recorded_run_id = owner_record_principal(
                        self.workspace_root, segment, self.host_uid, self.host_gid
                    )
                except (OSError, ValueError, RuntimeError):
                    raise RuntimeError("Session owner record is missing or invalid")
            if principal != recorded_principal or run_id != recorded_run_id:
                raise RuntimeError("Session owner generation mismatch; refusing stop")
            self._stop_session_locked(segment)
            return {"ok": True}

    def shutdown_all(self):
        with self.lock:
            for segment in list(self.sessions.keys()):
                self._stop_session_locked(segment)


class BrokerUnixServer(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True
    allow_reuse_address = True


def make_broker_handler(broker):
    class Handler(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, _format, *_args):
            return

        def _send_json(self, status, payload):
            raw = json.dumps(payload, separators=(",", ":")).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(raw)

        def _verify_peer(self):
            cred = self.connection.getsockopt(
                socket.SOL_SOCKET, SO_PEERCRED, struct.calcsize("3i")
            )
            _peer_pid, peer_uid, _peer_gid = struct.unpack("3i", cred)
            return peer_uid == broker.host_uid

        def do_POST(self):
            if not self._verify_peer():
                self._send_json(403, {"error": "Forbidden peer UID"})
                return
            try:
                length = int(self.headers.get("Content-Length", "0"))
            except ValueError:
                self._send_json(400, {"error": "Invalid Content-Length"})
                return
            if length < 0 or length > MAX_BROKER_BODY_BYTES:
                self._send_json(413, {"error": "Request body too large"})
                return
            raw = self.rfile.read(length) if length > 0 else b"{}"
            try:
                body = json.loads(raw.decode("utf-8"))
                if not isinstance(body, dict):
                    raise ValueError("JSON body must be an object")
            except (ValueError, UnicodeDecodeError) as err:
                self._send_json(400, {"error": str(err)})
                return

            try:
                if self.path == "/ensure-session":
                    result = broker.ensure_session(
                        segment=body.get("segment"),
                        mcp_auth_token=body.get("mcpAuthToken"),
                        principal_id=body.get("principalId"),
                        run_id=body.get("runId"),
                        takos_api_url=body.get("takosApiUrl"),
                        takos_space_id=body.get("takosSpaceId"),
                    )
                    self._send_json(200, result)
                elif self.path == "/destroy-session":
                    result = broker.destroy_session(
                        segment=body.get("segment"),
                        principal_id=body.get("principalId"),
                        run_id=body.get("runId"),
                    )
                    self._send_json(200, result)
                else:
                    self._send_json(404, {"error": "Not found"})
            except ValueError as err:
                self._send_json(400, {"error": str(err)})
            except HostBusyError:
                self._send_json(409, {"code": "HOST_BUSY", "error": "Sandbox host is busy"})
            except BaseException as err:
                self._send_json(500, {"error": str(err)})

    return Handler


def main():
    if os.getpid() != 1:
        raise RuntimeError("Docker broker requires its own PID namespace and PID 1")
    initial_env = bootstrap_scrub_proc_environ()

    host_user = initial_env.get("TAKOS_COMPUTER_HOST_USER", "takos-host")
    host_pw = pwd.getpwnam(host_user)
    if host_pw.pw_uid <= 0 or host_pw.pw_gid <= 0:
        raise RuntimeError(f"Host user {host_user} must be non-root")

    app_root = os.path.abspath(
        initial_env.get(
            "TAKOS_COMPUTER_APP_ROOT",
            os.path.join(os.path.dirname(os.path.abspath(__file__)), "../../.."),
        )
    )
    workspace_root = os.path.abspath(
        initial_env.get("TAKOS_COMPUTER_LOCAL_WORKSPACE", "/data/workspaces")
    )
    run_dir = os.path.abspath(
        initial_env.get("TAKOS_COMPUTER_RUN_DIR", "/run/takos-computer")
    )
    tmp_root = os.path.abspath(
        initial_env.get("TAKOS_COMPUTER_SESSION_TMP_ROOT", "/tmp/takos-sessions")
    )
    search_path = initial_env.get(
        "PATH", "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
    )
    bun_path = find_executable("bun", search_path)

    os.makedirs(os.path.dirname(workspace_root), mode=0o755, exist_ok=True)
    ensure_owned_dir(workspace_root, 0, 0, 0o711)
    ensure_host_metadata_dir(workspace_root, host_pw.pw_uid, host_pw.pw_gid)
    ensure_owned_dir(run_dir, 0, 0, 0o711)
    broker_dir = os.path.join(run_dir, "broker")
    ensure_owned_dir(broker_dir, 0, host_pw.pw_gid, 0o750)
    ensure_owned_dir(os.path.join(run_dir, "sockets"), 0, 0, 0o711)
    ensure_owned_dir(tmp_root, 0, 0, 0o711)
    host_home = os.path.join(run_dir, "host-home")
    ensure_owned_dir(host_home, host_pw.pw_uid, host_pw.pw_gid, 0o700)

    broker_socket = os.path.join(broker_dir, "broker.sock")
    if os.path.lexists(broker_socket):
        os.unlink(broker_socket)

    broker = SessionBroker(
        app_root=app_root,
        workspace_root=workspace_root,
        run_dir=run_dir,
        tmp_root=tmp_root,
        bun_path=bun_path,
        search_path=search_path,
        host_uid=host_pw.pw_uid,
        host_gid=host_pw.pw_gid,
    )
    server = BrokerUnixServer(broker_socket, make_broker_handler(broker))
    os.chown(broker_socket, 0, host_pw.pw_gid)
    os.chmod(broker_socket, 0o660)

    server_thread = threading.Thread(target=server.serve_forever, daemon=True)
    server_thread.start()

    host_config = dict(initial_env)
    host_config["TAKOS_COMPUTER_LOCAL_WORKSPACE"] = workspace_root
    host_config["TAKOS_COMPUTER_SANDBOX_BROKER_SOCKET"] = broker_socket

    host_clean_env = {
        "PATH": search_path,
        "HOME": host_home,
        "USER": host_user,
        "LANG": "C.UTF-8",
        "LC_ALL": "C.UTF-8",
    }
    host_entry = os.path.join(
        app_root, "packages/computer-hosts/src/local-dev-simulator.ts"
    )
    host_pid = spawn_with_config_pipe(
        argv=[bun_path, host_entry],
        cwd=app_root,
        env=host_clean_env,
        uid=host_pw.pw_uid,
        gid=host_pw.pw_gid,
        groups=[host_pw.pw_gid],
        config_bytes=json.dumps(host_config, separators=(",", ":")).encode("utf-8"),
        config_env_key="TAKOS_COMPUTER_CONFIG_FD",
        new_session=False,
    )

    stopping = False

    def handle_stop(signum, _frame):
        nonlocal stopping
        if stopping:
            return
        stopping = True
        try:
            os.kill(host_pid, signum)
        except OSError:
            pass

    signal.signal(signal.SIGTERM, handle_stop)
    signal.signal(signal.SIGINT, handle_stop)

    exit_code = 0
    try:
        while True:
            try:
                waited_pid, status = os.waitpid(-1, 0)
            except InterruptedError:
                continue
            except ChildProcessError:
                break
            if waited_pid == host_pid:
                if os.WIFEXITED(status):
                    exit_code = os.WEXITSTATUS(status)
                elif os.WIFSIGNALED(status):
                    exit_code = 128 + os.WTERMSIG(status)
                else:
                    exit_code = 1
                break
    finally:
        server.shutdown()
        server.server_close()
        broker.shutdown_all()
        if os.path.lexists(broker_socket):
            try:
                os.unlink(broker_socket)
            except OSError:
                pass

    sys.exit(exit_code)


if __name__ == "__main__":
    main()
