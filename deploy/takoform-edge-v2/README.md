# Takos Computer on `takos-inc/edge` `~> 2.0` (`Container/2.0.0`)

OpenTofu module deploying Takos Computer as a standalone OCI HTTP service on any Takoform Edge Forms `2.0.0` host implementing `Container/2.0.0/` using `registry.opentofu.org/takos-inc/edge` `~> 2.0`.

## Resource Provisioned

- `edge_container.computer` (`Container/2.0.0/`): digest-pinned Linux sandbox, dashboard (`/gui`), and Streamable HTTP MCP (`/mcp`) container built from [`deploy/docker/Dockerfile`](../docker/Dockerfile):
  - **Scale-to-zero by default**: `scaling = { min_instances = 0, max_instances = 1 }`, `cpu = 1`, `memory_mb = 1024`, `disk_mb = 2048`, `shutdown_grace_seconds = 30`.
  - **Single-instance privilege-separated session boundary**: In standalone `Container/2.0.0/` mode, the container entrypoint scrubs control-plane secrets from `/proc/1/environ`, runs the HTTP control plane as non-root `takos-host` with `PR_SET_DUMPABLE=0`, keeps `/workspace` read-only (`root:root`), and spawns each session's `sandbox-service` under an isolated per-session UID with a mode-`0700` workspace under `/data/workspaces`. Active session metadata lives in process memory; keeping `max_instances = 1` prevents cross-instance session mismatch and scaling to `0` resets live sessions. Per-session microVM isolation requires the Cloudflare Durable Object + Containers topology (`main.tf`).
  - **Health probe**: `GET /healthz` on `service_port` (default `8788`; the Host injects `PORT` automatically and the container binds `0.0.0.0`).
  - **Exposure**: `"public"` by default (exposes a Host-assigned HTTPS URL in `service_url` / `public_url` / `launch_url` / `mcp_url`), or `"private"` for internal-only deployments.
  - **Write-only secrets (`private_inputs_wo`)**: `SANDBOX_HOST_AUTH_TOKEN`, `MCP_AUTH_TOKEN`, `PUBLISHED_MCP_AUTH_TOKEN`, and optional `APP_SESSION_SECRET`, `OIDC_CLIENT_SECRET`, and `TAKOS_TOKEN` are delivered write-only and never stored in `spec`.

## Usage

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

## Verification

```sh
tofu -chdir=deploy/takoform-edge-v2 init -backend=false
tofu -chdir=deploy/takoform-edge-v2 validate
tofu -chdir=deploy/takoform-edge-v2 test
```
