terraform {
  required_version = ">= 1.11.0"

  required_providers {
    edge = {
      source  = "registry.opentofu.org/takos-inc/edge"
      version = "~> 2.0"
    }
    random = {
      source  = "registry.opentofu.org/hashicorp/random"
      version = "= 3.9.0"
    }
  }
}

locals {
  canonical_origin = trimsuffix(trimspace(var.public_url), "/")
  service_origin   = edge_container.computer.url != null ? trimsuffix(edge_container.computer.url, "/") : null
  effective_origin = local.canonical_origin != "" ? local.canonical_origin : local.service_origin

  accounts_issuer    = trimsuffix(trimspace(var.takosumi_accounts_issuer_url), "/")
  accounts_owner_sub = trimspace(var.takosumi_accounts_owner_sub)
  capsule_id         = trimspace(var.takosumi_capsule_id)
  workspace_id       = trimspace(var.takosumi_workspace_id)
  oidc_client_id     = trimspace(var.oidc_client_id)
  oidc_redirect      = trimspace(var.oidc_redirect_uri)
  takos_api_url      = trimspace(var.takos_api_url)
  container_image    = trimspace(var.container_image)

  app_oidc_enabled = var.enable_app_oidc != null ? var.enable_app_oidc : local.oidc_client_id != ""

  has_host_token_var          = nonsensitive(trimspace(var.sandbox_host_auth_token) != "")
  has_container_mcp_token_var = nonsensitive(trimspace(var.container_mcp_auth_token) != "")
  has_published_mcp_token_var = nonsensitive(trimspace(var.published_mcp_auth_token) != "")
  has_session_secret_var      = nonsensitive(trimspace(var.app_session_secret) != "")
  has_oidc_client_secret_var  = nonsensitive(trimspace(var.oidc_client_secret) != "")
  has_takos_token_var         = nonsensitive(trimspace(var.takos_token) != "")

  allocate_host_token          = !local.has_host_token_var
  allocate_container_mcp_token = !local.has_container_mcp_token_var
  allocate_published_mcp_token = !local.has_published_mcp_token_var
  allocate_session_secret      = local.app_oidc_enabled && !local.has_session_secret_var

  effective_host_token          = local.has_host_token_var ? trimspace(var.sandbox_host_auth_token) : random_bytes.sandbox_host_auth[0].hex
  effective_container_mcp_token = local.has_container_mcp_token_var ? trimspace(var.container_mcp_auth_token) : random_bytes.container_mcp_auth[0].hex
  effective_published_mcp_token = local.has_published_mcp_token_var ? trimspace(var.published_mcp_auth_token) : random_bytes.published_mcp_auth[0].hex
  effective_session_secret      = local.has_session_secret_var ? trimspace(var.app_session_secret) : (local.allocate_session_secret ? random_bytes.app_session_secret[0].hex : "")
  effective_oidc_redirect       = local.oidc_redirect != "" ? local.oidc_redirect : (local.canonical_origin != "" ? "${local.canonical_origin}/gui/api/auth/callback" : "")

  # Container/2.0.0 supplies PORT from spec.port automatically; do not set PORT
  # in spec.env.
  service_environment = merge(
    {
      HOST                               = "0.0.0.0"
      TAKOS_COMPUTER_LOCAL_WORKSPACE     = "/data/workspaces"
      MAX_SANDBOX_SESSIONS_PER_PRINCIPAL = tostring(var.max_sandbox_sessions_per_principal)
    },
    local.canonical_origin != "" ? {
      BASE_URL = local.canonical_origin
      MCP_URL  = "${local.canonical_origin}/mcp"
    } : {},
    local.accounts_issuer != "" ? { OIDC_ISSUER_URL = local.accounts_issuer } : {},
    local.capsule_id != "" ? { APP_CAPSULE_ID = local.capsule_id } : {},
    local.workspace_id != "" ? { APP_WORKSPACE_ID = local.workspace_id } : {},
    local.app_oidc_enabled ? {
      APP_AUTH_REQUIRED = "1"
      OIDC_CLIENT_ID    = local.oidc_client_id
    } : {},
    local.app_oidc_enabled && local.effective_oidc_redirect != "" ? { OIDC_REDIRECT_URI = local.effective_oidc_redirect } : {},
    local.app_oidc_enabled && local.accounts_owner_sub != "" ? { OIDC_OWNER_SUB = local.accounts_owner_sub } : {},
    local.app_oidc_enabled && coalesce(var.allow_public_sandbox_creation, false) ? { APP_ALLOW_PUBLIC_SANDBOX_CREATION = "true" } : {},
    local.takos_api_url != "" ? { TAKOS_API_URL = local.takos_api_url } : {},
  )

  service_private_names = sort(concat(
    ["SANDBOX_HOST_AUTH_TOKEN", "MCP_AUTH_TOKEN", "PUBLISHED_MCP_AUTH_TOKEN"],
    local.app_oidc_enabled ? ["APP_SESSION_SECRET"] : [],
    local.app_oidc_enabled && local.has_oidc_client_secret_var ? ["OIDC_CLIENT_SECRET"] : [],
    local.has_takos_token_var ? ["TAKOS_TOKEN"] : [],
  ))

  service_private_inputs = merge(
    {
      SANDBOX_HOST_AUTH_TOKEN  = local.effective_host_token
      MCP_AUTH_TOKEN           = local.effective_container_mcp_token
      PUBLISHED_MCP_AUTH_TOKEN = local.effective_published_mcp_token
    },
    local.app_oidc_enabled ? { APP_SESSION_SECRET = local.effective_session_secret } : {},
    local.app_oidc_enabled && local.has_oidc_client_secret_var ? { OIDC_CLIENT_SECRET = trimspace(var.oidc_client_secret) } : {},
    local.has_takos_token_var ? { TAKOS_TOKEN = trimspace(var.takos_token) } : {},
  )
}

resource "random_bytes" "sandbox_host_auth" {
  count  = local.allocate_host_token ? 1 : 0
  length = 32
}

resource "random_bytes" "container_mcp_auth" {
  count  = local.allocate_container_mcp_token ? 1 : 0
  length = 32
}

resource "random_bytes" "published_mcp_auth" {
  count  = local.allocate_published_mcp_token ? 1 : 0
  length = 32
}

resource "random_bytes" "app_session_secret" {
  count  = local.allocate_session_secret ? 1 : 0
  length = 32
}

resource "edge_container" "computer" {
  name = var.project_name

  spec = {
    image     = local.container_image
    exposure  = var.ingress
    port      = var.service_port
    cpu       = var.cpu
    memory_mb = var.memory_mb
    disk_mb   = var.disk_mb

    health_check = {
      path                    = "/healthz"
      timeout_seconds         = 5
      startup_timeout_seconds = 30
    }

    scaling = {
      min_instances = var.min_instances
      max_instances = var.max_instances
    }

    shutdown_grace_seconds = var.shutdown_grace_seconds
    egress                 = var.sandbox_outbound_internet ? "internet" : "none"
    env                    = local.service_environment
    required_secrets       = local.service_private_names
  }

  private_inputs_wo         = local.service_private_inputs
  private_inputs_wo_version = var.private_inputs_version

  lifecycle {
    precondition {
      condition     = var.max_instances >= var.min_instances
      error_message = "max_instances must be greater than or equal to min_instances."
    }

    precondition {
      condition = length(distinct(compact([
        trimspace(var.published_mcp_auth_token),
        trimspace(var.sandbox_host_auth_token),
        trimspace(var.container_mcp_auth_token),
        ]))) == length(compact([
        trimspace(var.published_mcp_auth_token),
        trimspace(var.sandbox_host_auth_token),
        trimspace(var.container_mcp_auth_token),
      ]))
      error_message = "Direct MCP, host-admin, and internal sandbox MCP bearer tokens must be distinct."
    }

    precondition {
      condition     = !local.app_oidc_enabled || (local.accounts_issuer != "" && local.oidc_client_id != "")
      error_message = "enable_app_oidc requires takosumi_accounts_issuer_url and oidc_client_id."
    }

    precondition {
      condition     = !local.app_oidc_enabled || local.capsule_id != "" || local.workspace_id != "" || var.allow_public_sandbox_creation != null
      error_message = "enable_app_oidc without takosumi_capsule_id or takosumi_workspace_id requires explicitly setting allow_public_sandbox_creation (true or false)."
    }

    precondition {
      condition     = !local.app_oidc_enabled || local.oidc_redirect == "" || local.canonical_origin == "" || local.oidc_redirect == "${local.canonical_origin}/gui/api/auth/callback"
      error_message = "oidc_redirect_uri must equal <public_url>/gui/api/auth/callback when both are set."
    }
  }
}
