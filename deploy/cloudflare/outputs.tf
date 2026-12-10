output "public_url" {
  description = "Canonical public HTTPS origin for Takos Computer, when derivable."
  value       = local.public_origin != "" ? local.public_origin : null
}

output "launch_url" {
  description = "Dashboard GUI URL (/gui), when derivable."
  value       = local.public_origin != "" ? "${local.public_origin}/gui" : null
}

output "mcp_url" {
  description = "Published Streamable HTTP MCP endpoint (/mcp), when derivable."
  value       = local.public_origin != "" ? "${local.public_origin}/mcp" : null
}

output "worker_name" {
  description = "Target Cloudflare Worker service name."
  value       = var.project_name
}

output "session_index_kv_namespace_id" {
  description = "Provisioned Cloudflare KV namespace ID to bind as SESSION_INDEX in deploy/wrangler.sandbox-host.toml."
  value       = cloudflare_workers_kv_namespace.session_index.id
}

output "wrangler_config_path" {
  description = "Checked-in Wrangler configuration template that deploys the Worker, Durable Objects, and sandbox Container."
  value       = "deploy/wrangler.sandbox-host.toml"
}

output "container_class_name" {
  description = "Cloudflare Container Durable Object class exported by the Worker."
  value       = "SandboxSessionContainer"
}

output "container_max_instances" {
  description = "Configured maximum concurrent Container instances."
  value       = var.container_max_instances
}
