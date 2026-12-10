# Takos Computer — Cloudflare Direct Deployment

Cloudflare OpenTofu module paired with [`deploy/wrangler.sandbox-host.toml`](../wrangler.sandbox-host.toml) for direct deployment to your own Cloudflare account (`Workers Paid` with Containers + Durable Objects + KV).

Because `cloudflare/cloudflare` `5.19.1` cannot express `[[containers]]` image bindings on `cloudflare_workers_script`, this module provisions the `SESSION_INDEX` KV namespace (and optional custom domain) without `local-exec`, and Wrangler deploys the Worker + Durable Objects + `apps/sandbox/Dockerfile` Container. For single-command OpenTofu + Wrangler orchestration, see the repository root `main.tf`.

## Steps

1. Build the embedded dashboard assets:
   ```sh
   bun install
   bun run build:dashboard
   ```
2. Provision `SESSION_INDEX` KV:
   ```sh
   export CLOUDFLARE_API_TOKEN="<token>"
   tofu -chdir=deploy/cloudflare init
   tofu -chdir=deploy/cloudflare apply \
     -var cloudflare_account_id="<32-hex-account-id>" \
     -var cloudflare_workers_subdomain="<workers-subdomain>"
   ```
3. Copy `session_index_kv_namespace_id` into `deploy/wrangler.sandbox-host.toml` (replacing `REPLACE_WITH_KV_NAMESPACE_ID`), set secrets, and deploy:
   ```sh
   wrangler secret put SANDBOX_HOST_AUTH_TOKEN -c deploy/wrangler.sandbox-host.toml
   wrangler secret put MCP_AUTH_TOKEN -c deploy/wrangler.sandbox-host.toml
   wrangler secret put PUBLISHED_MCP_AUTH_TOKEN -c deploy/wrangler.sandbox-host.toml
   # If enabling OIDC on /gui, also set APP_SESSION_SECRET (and OIDC_* vars)
   wrangler deploy -c deploy/wrangler.sandbox-host.toml
   ```
4. (Optional) Bind a custom hostname after deployment:
   ```sh
   tofu -chdir=deploy/cloudflare apply \
     -var cloudflare_account_id="<32-hex-account-id>" \
     -var custom_domain="computer.example.com" \
     -var cloudflare_zone_id="<zone-id>" \
     -var attach_custom_domain=true
   ```

## Verification

```sh
tofu -chdir=deploy/cloudflare init -backend=false -lockfile=readonly
tofu -chdir=deploy/cloudflare validate
tofu -chdir=deploy/cloudflare test
```
