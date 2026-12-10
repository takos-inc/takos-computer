output "public_url" {
  description = "Canonical public HTTPS origin for Takos Computer."
  value       = local.canonical_origin != "" ? local.canonical_origin : edge_worker_endpoint.worker.url
}

output "launch_url" {
  description = "Dashboard GUI URL (/gui)."
  value       = "${local.canonical_origin != "" ? local.canonical_origin : edge_worker_endpoint.worker.url}/gui"
}

output "mcp_url" {
  description = "Published Streamable HTTP MCP endpoint (/mcp)."
  value       = "${local.canonical_origin != "" ? local.canonical_origin : edge_worker_endpoint.worker.url}/mcp"
}

output "endpoint_url" {
  description = "Assigned Edge WorkerEndpoint URL."
  value       = edge_worker_endpoint.worker.url
}

output "custom_domain_url" {
  description = "Custom domain URL when custom_domain is set, otherwise null."
  value       = try(edge_worker_custom_domain.worker[0].url, null)
}

output "worker_name" {
  description = "Logical name of the Edge ModuleWorker."
  value       = edge_module_worker.worker.name
}

output "session_index_kv_name" {
  description = "Edge KV namespace name storing the GUI session index (SESSION_INDEX)."
  value       = edge_kv_namespace.session_index.name
}

output "sandbox_container_name" {
  description = "Edge Container logical name running the Linux sandbox runtime."
  value       = edge_container.sandbox.name
}
