output "service_url" {
  description = "Stable public HTTPS URL assigned by the Host when ingress is \"public\", or null when \"private\"."
  value       = edge_container_service.computer.url
}

output "public_url" {
  description = "Canonical public HTTPS origin for Takos Computer (explicit public_url or Host-assigned service_url)."
  value       = local.effective_origin
}

output "launch_url" {
  description = "Dashboard GUI URL (/gui), or null for private ingress without public_url."
  value       = local.effective_origin != null ? "${local.effective_origin}/gui" : null
}

output "mcp_url" {
  description = "Published Streamable HTTP MCP endpoint (/mcp), or null for private ingress without public_url."
  value       = local.effective_origin != null ? "${local.effective_origin}/mcp" : null
}

output "service_name" {
  description = "Portable Takoform Resource name of the ContainerService."
  value       = edge_container_service.computer.name
}

output "service_uid" {
  description = "Host-issued Resource UID of the ContainerService."
  value       = edge_container_service.computer.id
}

output "ingress" {
  description = "Configured ContainerService ingress mode (\"public\" or \"private\")."
  value       = edge_container_service.computer.spec.ingress
}
