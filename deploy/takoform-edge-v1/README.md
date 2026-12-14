# Takos Computer — Takoform Edge v1 (`ContainerService/1.0.0`)

OpenTofu module deploying Takos Computer as a standalone serverless OCI HTTP service on any Takoform Edge Forms `ContainerService/1.0.0` host using `registry.opentofu.org/takos-inc/edge` (`>= 1.1.0, < 2.0.0`).

## Resource Provisioned

- `edge_container_service.computer` — digest-pinned Linux sandbox + dashboard (`/gui`) + Streamable HTTP MCP (`/mcp`) container built from [`deploy/docker/Dockerfile`](../docker/Dockerfile):
  - **Scale-to-zero by default**: `min_instances = 0`, `max_instances = 1`, `concurrency = 8`, `request_timeout_seconds = 300`.
  - **Single-instance session model**: In standalone `ContainerService/1.0.0` mode, active session state and per-principal quotas live in process memory inside the running container instance (and `/data/workspaces` is ephemeral container storage). Keeping `max_instances = 1` prevents cross-instance session mismatch, while scaling down to `0` on idle resets live sessions. Set `min_instances = 1` when warm session continuity across idle periods is required.
  - **Health probe**: `GET /healthz` on `service_port` (default `8788`; the Host injects `PORT` automatically and the process binds `0.0.0.0`).
  - **Ingress**: `"public"` by default (exposes a stable Host-assigned HTTPS URL in `service_url` / `public_url` / `launch_url` / `mcp_url`), or `"private"` for internal-only deployments.
  - **Write-only secrets (`private_inputs_wo`)**: `SANDBOX_HOST_AUTH_TOKEN`, `MCP_AUTH_TOKEN`, `PUBLISHED_MCP_AUTH_TOKEN`, and optional `APP_SESSION_SECRET`, `OIDC_CLIENT_SECRET`, and `TAKOS_TOKEN` are delivered write-only on `edge_container_service` and never stored in `spec` or the `edge_container_service` resource state.

## Usage

```sh
export TAKOFORM_ENDPOINT="https://api.takoserver.com"
export TAKOFORM_TOKEN="<bearer-token>"
export TAKOFORM_ALLOWANCE_ID="<allowance-id>"

tofu -chdir=deploy/takoform-edge-v1 init
tofu -chdir=deploy/takoform-edge-v1 apply \
  -var container_image="ghcr.io/takos-inc/takos-computer:2.2.0@sha256:<64-hex-digest>" \
  -var takosumi_capsule_id="<capsule-id>" \
  -var takosumi_accounts_issuer_url="https://accounts.example.com" \
  -var oidc_client_id="<oidc-client-id>"
```

When omitted, `sandbox_host_auth_token`, `container_mcp_auth_token`, `published_mcp_auth_token`, and (when OIDC is enabled) `app_session_secret` are generated once via `random_bytes` (note that OpenTofu stores `random_bytes` resource values in sensitive state; supply explicit values via `-var` or ephemeral variables if you require zero generated secrets in state). Bump `private_inputs_version` whenever rotating any write-only secret in place.

## Verification

```sh
tofu -chdir=deploy/takoform-edge-v1 init -backend=false -lockfile=readonly
tofu -chdir=deploy/takoform-edge-v1 validate
tofu -chdir=deploy/takoform-edge-v1 test
```
