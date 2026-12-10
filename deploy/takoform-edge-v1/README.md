# Takos Computer — Takoform Edge v1 Deployment

OpenTofu module deploying Takos Computer on any compatible Takoform Edge Forms `1.0.0` host (including Takoserver) using `registry.opentofu.org/takos-inc/edge` `~> 1.0`.

## Resources Provisioned

- `edge_module_worker` — Sandbox host Worker (`takos-computer` by default)
- `edge_kv_namespace` (`SESSION_INDEX`) — session metadata index for `/gui`
- `edge_actor_namespace` (`SANDBOX_CONTAINER` -> `SandboxSessionContainer`, `SANDBOX_QUOTA` -> `SessionQuotaCoordinator`) — per-session container orchestration and atomic quota coordination
- `edge_container` (`SANDBOX_RUNTIME`) — digest-pinned Linux sandbox image built from `apps/sandbox/Dockerfile` (`http_port = 8080`, `health_path = "/healthz"`)
- `edge_worker_bundle` + `edge_worker_version` + `edge_worker_deployment` — Worker bundle with write-only secrets (`private_inputs_wo`)
- `edge_worker_endpoint` (+ optional `edge_worker_custom_domain`) — public HTTPS entry

## Usage

```sh
export TAKOFORM_ENDPOINT="https://api.takoserver.com"
export TAKOFORM_TOKEN="<bearer-token>"
export TAKOFORM_ALLOWANCE_ID="<allowance-id>"

tofu -chdir=deploy/takoform-edge-v1 init
tofu -chdir=deploy/takoform-edge-v1 apply \
  -var worker_manifest_url="https://artifacts.example.com/takos-computer/worker-manifest.json" \
  -var worker_manifest_sha256="<64-hex-sha256>" \
  -var container_image="ghcr.io/takos-inc/takos-sandbox:2.1.4@sha256:<64-hex-digest>" \
  -var takosumi_capsule_id="<capsule-id>" \
  -var takosumi_accounts_issuer_url="https://accounts.example.com" \
  -var oidc_client_id="<oidc-client-id>"
```

For direct/self-host MCP without Interface OAuth, supply `published_mcp_auth_token` (32+ characters, must not start with `taksrv_`). Bump `private_inputs_version` whenever rotating any write-only secret.

## Verification

```sh
tofu -chdir=deploy/takoform-edge-v1 init -backend=false -lockfile=readonly
tofu -chdir=deploy/takoform-edge-v1 validate
tofu -chdir=deploy/takoform-edge-v1 test
```
