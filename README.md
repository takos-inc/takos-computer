# Takos Computer

Containerized Linux sandbox execution environment for AI agents, exposing a Streamable HTTP MCP server (`/mcp`) and a session dashboard (`/gui`). Built for Cloudflare Workers + Containers, Takoform Edge v1 hosts, Docker, and local Bun development.

Repository: <https://github.com/takos-inc/takos-computer>

## Architecture

```text
Internet / Service Bindings
  |
  v
Sandbox Host Worker (`packages/computer-hosts`)
  - Dashboard UI (`/gui`) + session lifecycle API
  - Published MCP endpoint (`/mcp`)
  - Durable Objects: `SandboxSessionContainer` (per-session container), `SessionQuotaCoordinator` (atomic per-principal cap)
  - KV (`SESSION_INDEX`): per-owner session metadata index
  |
  v
Linux Sandbox Container (`apps/sandbox/Dockerfile`, port 8080)
  - Bun + Hono MCP server (`packages/sandbox-service`)
  - `shell_exec`, `file_*`, `process_*` tools constrained to `/home/sandbox/workspace`
  - Linux child subreaper process supervision per command
```

### Packages

| Package | Path | Responsibility |
| --- | --- | --- |
| **sandbox** | `apps/sandbox/` | Non-root Bun Linux sandbox container image (`Dockerfile` pinned by digest) |
| **@takos-computer/sandbox-service** | `packages/sandbox-service/` | In-container Hono MCP server (`shell_exec`, `file_*`, `process_*`) |
| **@takos-computer/computer-hosts** | `packages/computer-hosts/` | Worker host, dashboard proxy, Durable Objects, and local dev simulator |
| **@takos-computer/dashboard** | `packages/dashboard/` | SolidJS + Vite session dashboard embedded into the Worker |
| **@takos-computer/common** | `packages/common/` | Shared crypto, logger, and runtime helpers |

## Launch Options

### 1. Local Development

Requires [Bun](https://bun.sh/) (`>= 1.3`) and Linux (`bash`, `setsid`, `python3` with child subreaper + `/proc` for local `shell_exec`).

```sh
bun install
cp .env.example .env

# Run the single-process local host + dashboard + sandbox MCP simulator on 127.0.0.1:8788
bun run dev:local
```

Default local endpoints (does not provide container isolation):

- Health / readiness: `GET http://127.0.0.1:8788/healthz` and `GET http://127.0.0.1:8788/readyz`
- Dashboard: `http://127.0.0.1:8788/gui?authToken=local-host-token`
- Published MCP: `POST http://127.0.0.1:8788/mcp` with `Authorization: Bearer local-published-mcp-token`

Override with `HOST`, `PORT`, `TAKOS_COMPUTER_LOCAL_WORKSPACE`, `SANDBOX_HOST_AUTH_TOKEN`, `PUBLISHED_MCP_AUTH_TOKEN`, and `MCP_AUTH_TOKEN`.

To run the standalone sandbox service only (port `8080`):

```sh
cd apps/sandbox && bun run start
```

### 2. Docker / Docker Compose (Self-Host)

Docker Compose binds published ports to loopback (`127.0.0.1`) by default and fails closed unless all three bearer tokens (`SANDBOX_HOST_AUTH_TOKEN`, `PUBLISHED_MCP_AUTH_TOKEN`, `MCP_AUTH_TOKEN`) are explicitly supplied as distinct secrets of at least 32 characters (and `PUBLISHED_MCP_AUTH_TOKEN` does not start with `taksrv_`). Non-loopback host binds refuse startup if any token is missing, short, duplicated, or matches local dev defaults, and bearer tokens are never logged to stdout.

```sh
cp deploy/docker/.env.example deploy/docker/.env
# Generate three distinct 48-char hex tokens (e.g. `openssl rand -hex 24`) and set
# SANDBOX_HOST_AUTH_TOKEN, PUBLISHED_MCP_AUTH_TOKEN, and MCP_AUTH_TOKEN in deploy/docker/.env

docker compose --env-file deploy/docker/.env -f deploy/docker/compose.yml up -d --build
```

- Default service (`takos-computer`): builds the dashboard and runs host + GUI + sandbox MCP on `127.0.0.1:8788` (override with `TAKOS_COMPUTER_BIND_HOST` / `TAKOS_COMPUTER_PORT`) with persistent workspaces under `/data/workspaces`.
- Standalone sandbox profile (`--profile standalone-sandbox`): builds `apps/sandbox/Dockerfile` directly and exposes `127.0.0.1:8080` (override with `SANDBOX_SERVICE_BIND_HOST` / `SANDBOX_SERVICE_PORT`).

#### Persistent sessions and upgrades

The combined Docker host shares a PID namespace. It can run multiple sessions
for one space and user at a time. A request for another owner while the host
is busy returns HTTP 409. Stop the current sessions before starting one for
a different space or user. For simultaneous use by different owners,
give each owner an isolated host with its own PID namespace, secrets and
volume, or use per-session containers. A failed process cleanup keeps the
session and its temporary files unavailable for reuse. The broker requires
Linux pidfds and a Python runtime with pidfd signal support. Keep the
default entrypoint as PID 1 in its own PID namespace. Host PID sharing,
shared PID namespaces and an extra `--init` wrapper are unsupported.

Before upgrading, stop active work and back up the entire workspace volume,
including the hidden `.takos-host-meta` directory. Restore the volume and
its host-owned metadata together, preserving numeric owners and permissions.
The host checks the space, user and session generation again after a restart.
Stopping a session retains its owner record.

A legacy workspace with no verifiable owner record stays on disk and cannot
be claimed by creating a session under the old name. Use a fresh session
name or a separate volume. Recover old files offline only after verifying
ownership from trusted records. Never copy a record between owners or
change an orphan directory's owner to make the check pass.

### 3. Cloudflare Direct

#### Option A — OpenTofu (`deploy/cloudflare/`) + Wrangler (`deploy/wrangler.sandbox-host.toml`)

Provision the `SESSION_INDEX` KV namespace with OpenTofu (zero `local-exec`), then deploy the Worker, Durable Objects, and Container via Wrangler:

```sh
bun install && bun run build:dashboard

export CLOUDFLARE_API_TOKEN="<token>"
tofu -chdir=deploy/cloudflare init
tofu -chdir=deploy/cloudflare apply \
  -var cloudflare_account_id="<32-hex-account-id>" \
  -var cloudflare_workers_subdomain="<workers-subdomain>"

# Paste session_index_kv_namespace_id into deploy/wrangler.sandbox-host.toml, set secrets:
wrangler secret put SANDBOX_HOST_AUTH_TOKEN -c deploy/wrangler.sandbox-host.toml
wrangler secret put MCP_AUTH_TOKEN -c deploy/wrangler.sandbox-host.toml
wrangler secret put PUBLISHED_MCP_AUTH_TOKEN -c deploy/wrangler.sandbox-host.toml
wrangler deploy -c deploy/wrangler.sandbox-host.toml
```

See [`deploy/cloudflare/README.md`](deploy/cloudflare/README.md) for custom domain attachment and OIDC settings.

#### Option B — All-in-One Root OpenTofu Module (`main.tf`)

The repository root `main.tf` provisions `SESSION_INDEX` KV and invokes pinned Wrangler `4.112.0` (`bun run deploy:opentofu` / `bun run destroy:opentofu`) in one `tofu apply` / `tofu destroy` lifecycle. Supply a digest-pinned `container_image` when Docker is unavailable on the runner.

### 4. Takoform Edge 2.0.0 (`Container/2.0.0`) / Takosumi

Deploy as a standalone scale-to-zero (`min_instances = 0`) OCI HTTP service on any Takoform Edge Forms `2.0.0` host using `registry.opentofu.org/takos-inc/edge` (`~> 2.0`) via [`deploy/takoform-edge-v2/`](deploy/takoform-edge-v2/README.md):

```sh
export TAKOFORM_ENDPOINT="https://api.takoserver.com"
export TAKOFORM_TOKEN="<bearer-token>"
export TAKOFORM_ALLOWANCE_ID="<allowance-id>"

tofu -chdir=deploy/takoform-edge-v2 init
tofu -chdir=deploy/takoform-edge-v2 apply \
  -var container_image="ghcr.io/takos-inc/takos-computer:2.2.0@sha256:<64-hex-digest>" \
  -var takosumi_capsule_id="<capsule-id>" \
  -var takosumi_accounts_issuer_url="https://accounts.example.com" \
  -var oidc_client_id="<oidc-client-id>"
```

For Takosumi catalog integration, `.well-known/takosumi.json`, `.well-known/tcs.json`, and `install-options.json` declare the root Cloudflare module and the `deploy/takoform-edge-v2` `Container/2.0.0` module, including the `/gui` launcher and `/mcp` interface blueprint.

## MCP Tools

Agents connect to `POST /mcp` using either a short-lived Takosumi Interface OAuth credential (`mcp.invoke`, exact `mcp_url` audience and Capsule/InterfaceBinding evidence) or an explicit direct `PUBLISHED_MCP_AUTH_TOKEN`. Non-`POST` methods (including `GET`) return `405 Method Not Allowed`.

### Published Host Tools (`/mcp`)

| Tool | Arguments | Description |
| --- | --- | --- |
| `computer_session_create` | `session_id?`, `space_id?`, `user_id?` | Create or reuse a sandbox session |
| `computer_session_status` | `session_id?` | Inspect session status |
| `computer_session_destroy` | `session_id?` | Stop and destroy a session |
| `computer_shell_exec` | `command`, `timeout_ms?`, `cwd?`, `env?`, `session_id?` | Run a bash command inside the sandbox |
| `computer_file_read` | `path`, `offset?`, `limit?`, `encoding?`, `session_id?` | Read a file under `/home/sandbox/workspace` |
| `computer_file_write` | `path`, `content`, `encoding?`, `create_dirs?`, `session_id?` | Write a file under `/home/sandbox/workspace` |
| `computer_file_list` | `path`, `recursive?`, `glob?`, `session_id?` | List workspace entries |
| `computer_file_info` | `path`, `session_id?` | Inspect file metadata |
| `computer_process_list` | `session_id?` | List managed child processes |
| `computer_process_kill` | `pid`, `signal?`, `session_id?` | Signal a managed process and reap descendants |

Direct session callers with a session proxy token can also call `POST /session/:id/mcp` using the unprefixed sandbox tool names (`shell_exec`, `file_read`, `file_write`, `file_list`, `file_info`, `process_list`, `process_kill`).

## HTTP Surface

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/healthz` | Bootstrap-safe liveness probe |
| `GET` | `/health`, `/readyz` | Strict readiness probe verifying required bindings and secrets |
| `POST` | `/mcp` | Published MCP endpoint (Interface OAuth or `PUBLISHED_MCP_AUTH_TOKEN`) |
| `POST` | `/create` | Create or recover a session (host-admin bearer; JSON body <= 16 KiB) |
| `GET` / `DELETE` | `/session/:id` | Inspect or destroy a session |
| `POST` | `/session/:id/mcp` | Proxy MCP call to a session (`Authorization: Bearer` or `X-Proxy-Token`) |
| `GET` | `/gui`, `/gui/*` | SolidJS session dashboard |
| `GET` / `POST` / `DELETE` | `/gui/api/sandbox-*` | Dashboard session management APIs |
| `GET` / `POST` | `/gui/api/auth/{login,callback,me,logout}` | PKCE OIDC browser sign-in flow |

## Auth and Isolation Notes

- **Tokens**: `SANDBOX_HOST_AUTH_TOKEN`, `MCP_AUTH_TOKEN`, and `PUBLISHED_MCP_AUTH_TOKEN` must be distinct. `MCP_AUTH_TOKEN` is stripped from `shell_exec` child processes; `TAKOS_TOKEN` is never inherited implicitly and is passed only when explicitly requested.
- **GUI OIDC**: Uses `state` + `nonce` + PKCE S256 and sets a `/gui`-scoped HttpOnly `SameSite=Strict` cookie (12-hour max lifetime). Funded sandbox creation requires app membership (`APP_CAPSULE_ID` / legacy `APP_WORKSPACE_ID`) unless the operator explicitly sets `APP_ALLOW_PUBLIC_SANDBOX_CREATION=true` (anonymous creation is never allowed).
- **Filesystem & process boundaries**: File tools resolve symlinks and confine access to `/home/sandbox/workspace`. `shell_exec` supervises descendants via a Linux child subreaper (escalating from `SIGTERM` to `SIGKILL` after 1 second); true multi-tenant isolation relies on per-session container boundaries.
- **Cloudflare Container sizing**: `basic` instance type (`0.25` vCPU, `1 GiB` RAM), up to `100` concurrent instances in production (`10` in staging).

## Verification and Source Releases

```sh
bun run check       # Format check, TypeScript, tests, portable build, Wrangler/Docker check
bun run check:dist  # Verify built bundle outputs
bun run test:all    # All tests plus Docker build-context check
```

Takosumi resolves stable SemVer installs from immutable annotated Git tags rather than GitHub Release assets. The local source-release candidate version in `package.json` is `v2.2.2`; this candidate has not been tagged or published.

```sh
bun run deploy -- --contract                                # Inspect deploy contract (read-only)
bun run deploy -- takos-computer-source-release             # Dry-run verification on clean origin/main
bun run deploy -- takos-computer-source-release --execute   # Create and verify annotated tag refs/tags/v2.2.2 after review
```

GitHub Actions never creates tags or releases. Existing tags are never overwritten or force-pushed; publish fixes under a higher SemVer version.

### Local OCI candidate and immutable readback

The image candidate command builds a linux/amd64 OCI archive from one clean
source commit. It passes the package version and full Git commit into OCI
labels and BuildKit SLSA provenance, then verifies those fields, the platform,
and all referenced content digests locally. The output path must be new and
outside this repository. The command does not start a container or publish an
image.

```sh
bun run deploy -- takos-computer-image-candidate \
  --output /root/dev/tmp/takos-computer-v2.2.2.oci.tar
```

After an immutable image upload has been separately authorized and completed,
the readback command checks the exact GHCR index digest, linux/amd64 config,
source/version labels, and provenance using anonymous pull access only. It
accepts no tag and performs no registry writes.

```sh
bun run deploy -- takos-computer-image-readback \
  --candidate /root/dev/tmp/takos-computer-v2.2.2.oci.tar \
  --digest sha256:<oci-index-digest> \
  --version 2.2.2 \
  --source-commit <full-git-commit>
```

The source tag release and image upload remain separate actions. A green local
candidate build does not publish the source tag, upload an image, or make the
image publicly installable.

## Security and License

Report vulnerabilities privately to **security@takos.jp** (see [`SECURITY.md`](SECURITY.md)). Licensed under MIT (see `LICENSE`).
