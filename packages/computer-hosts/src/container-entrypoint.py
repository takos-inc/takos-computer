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

import ctypes
import http.server
import json
import os
import pwd
import re
import signal
import socket
import socketserver
import stat
import struct
import sys
import threading
import time

PR_SET_DUMPABLE = 4
SO_PEERCRED = 17  # Linux x86_64 / aarch64

SEGMENT_PATTERN = re.compile(r"^s-[A-Za-z0-9_-]{1,250}$")
SANDBOX_UID_MIN = 20000
SANDBOX_UID_MAX = 59999
MAX_BROKER_BODY_BYTES = 64 * 1024
SESSION_START_TIMEOUT_SECONDS = 15.0
SESSION_KILL_GRACE_SECONDS = 1.0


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


def safe_chown_tree(root_path, uid, gid):
    """Chown an existing workspace tree without ever following symlinks."""
    st = os.lstat(root_path)
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
        raise RuntimeError(f"Invalid workspace directory: {root_path}")
    os.lchown(root_path, uid, gid)
    stack = [root_path]
    while stack:
        current = stack.pop()
        with os.scandir(current) as entries:
            for entry in entries:
                entry_path = entry.path
                entry_stat = os.lstat(entry_path)
                os.lchown(entry_path, uid, gid)
                if stat.S_ISDIR(entry_stat.st_mode) and not stat.S_ISLNK(entry_stat.st_mode):
                    stack.append(entry_path)


def safe_rmtree(root_path):
    if not os.path.lexists(root_path):
        return
    st = os.lstat(root_path)
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
        os.unlink(root_path)
        return
    for current, dirs, files in os.walk(root_path, topdown=False, followlinks=False):
        for name in files:
            os.unlink(os.path.join(current, name))
        for name in dirs:
            path = os.path.join(current, name)
            if os.path.islink(path):
                os.unlink(path)
            else:
                os.rmdir(path)
    os.rmdir(root_path)


def pids_owned_by_uid(target_uid):
    if target_uid < SANDBOX_UID_MIN or target_uid > SANDBOX_UID_MAX:
        return []
    found = []
    try:
        entries = os.listdir("/proc")
    except OSError:
        return []
    for entry in entries:
        if not entry.isdigit():
            continue
        pid = int(entry)
        if pid <= 1:
            continue
        try:
            with open(f"/proc/{pid}/status", "r", encoding="ascii", errors="ignore") as f:
                for line in f:
                    if line.startswith("Uid:"):
                        parts = line.split()
                        if len(parts) >= 2 and int(parts[1]) == target_uid:
                            found.append(pid)
                        break
        except OSError:
            continue
    return found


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
            return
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
            if (
                SANDBOX_UID_MIN <= st.st_uid <= SANDBOX_UID_MAX
                and st.st_uid not in self.used_uids
            ):
                self.segment_uids[name] = st.st_uid
                self.used_uids.add(st.st_uid)

    def _allocate_uid_locked(self, segment):
        if segment in self.segment_uids:
            return self.segment_uids[segment]
        while self.next_uid <= SANDBOX_UID_MAX:
            candidate = self.next_uid
            self.next_uid += 1
            if candidate not in self.used_uids:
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
        record = self.sessions.pop(segment, None)
        uid = record["uid"] if record else self.segment_uids.get(segment)
        pid = record["pid"] if record else None

        if pid is not None:
            try:
                os.killpg(pid, signal.SIGTERM)
            except OSError:
                pass
        if uid is not None:
            for proc_pid in pids_owned_by_uid(uid):
                try:
                    os.kill(proc_pid, signal.SIGTERM)
                except OSError:
                    pass

        deadline = time.monotonic() + SESSION_KILL_GRACE_SECONDS
        while time.monotonic() < deadline:
            alive = (pid is not None and self._is_pid_alive(pid)) or (
                uid is not None and bool(pids_owned_by_uid(uid))
            )
            if not alive:
                break
            time.sleep(0.025)

        if pid is not None:
            try:
                os.killpg(pid, signal.SIGKILL)
            except OSError:
                pass
        if uid is not None:
            for proc_pid in pids_owned_by_uid(uid):
                try:
                    os.kill(proc_pid, signal.SIGKILL)
                except OSError:
                    pass
        if pid is not None:
            try:
                os.waitpid(pid, 0)
            except ChildProcessError:
                pass

        safe_rmtree(os.path.join(self.sockets_root, segment))
        safe_rmtree(os.path.join(self.tmp_root, segment))

    def ensure_session(self, segment, mcp_auth_token, takos_api_url=None, takos_space_id=None):
        if not isinstance(segment, str) or not SEGMENT_PATTERN.fullmatch(segment):
            raise ValueError("Invalid session workspace segment")
        if not isinstance(mcp_auth_token, str) or not mcp_auth_token.strip():
            raise ValueError("mcpAuthToken is required")

        with self.lock:
            existing = self.sessions.get(segment)
            if (
                existing
                and existing["token"] == mcp_auth_token
                and self._is_pid_alive(existing["pid"])
                and os.path.exists(existing["socket"])
            ):
                return {"ok": True, "socketPath": existing["socket"], "uid": existing["uid"]}

            if existing:
                self._stop_session_locked(segment)

            uid = self._allocate_uid_locked(segment)
            workspace_dir = os.path.join(self.workspace_root, segment)
            if not os.path.lexists(workspace_dir):
                os.mkdir(workspace_dir, 0o700)
                os.chown(workspace_dir, uid, uid)
                os.chmod(workspace_dir, 0o700)
            else:
                st = os.lstat(workspace_dir)
                if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
                    raise RuntimeError(f"Invalid session workspace path: {workspace_dir}")
                if st.st_uid != uid or st.st_gid != uid:
                    safe_chown_tree(workspace_dir, uid, uid)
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
            except BaseException:
                self.sessions[segment] = {
                    "pid": pid,
                    "uid": uid,
                    "socket": socket_path,
                    "token": mcp_auth_token,
                }
                self._stop_session_locked(segment)
                raise

            self.sessions[segment] = {
                "pid": pid,
                "uid": uid,
                "socket": socket_path,
                "token": mcp_auth_token,
            }
            return {"ok": True, "socketPath": socket_path, "uid": uid}

    def destroy_session(self, segment):
        if not isinstance(segment, str) or not SEGMENT_PATTERN.fullmatch(segment):
            raise ValueError("Invalid session workspace segment")
        with self.lock:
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
                        takos_api_url=body.get("takosApiUrl"),
                        takos_space_id=body.get("takosSpaceId"),
                    )
                    self._send_json(200, result)
                elif self.path == "/destroy-session":
                    result = broker.destroy_session(segment=body.get("segment"))
                    self._send_json(200, result)
                else:
                    self._send_json(404, {"error": "Not found"})
            except ValueError as err:
                self._send_json(400, {"error": str(err)})
            except BaseException as err:
                self._send_json(500, {"error": str(err)})

    return Handler


def main():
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
