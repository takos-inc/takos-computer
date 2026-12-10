terraform {
  required_version = ">= 1.11.0"

  required_providers {
    edge = {
      source  = "registry.opentofu.org/takos-inc/edge"
      version = "~> 1.0"
    }
    random = {
      source  = "registry.opentofu.org/hashicorp/random"
      version = "= 3.9.0"
    }
  }
}

locals {
  worker_artifact = {
    url    = var.worker_manifest_url
    sha256 = var.worker_manifest_sha256
  }

  custom_domain    = trimspace(var.custom_domain)
  canonical_origin = var.public_url != "" ? var.public_url : (local.custom_domain != "" ? "https://${local.custom_domain}" : "")

  accounts_issuer = trimsuffix(trimspace(var.takosumi_accounts_issuer_url), "/")
  capsule_id      = trimspace(var.takosumi_capsule_id)
  workspace_id    = trimspace(var.takosumi_workspace_id)
  oidc_client_id  = trimspace(var.oidc_client_id)
  oidc_redirect   = trimspace(var.oidc_redirect_uri)
  takos_api_url   = trimspace(var.takos_api_url)
  container_image = trimspace(var.container_image)

  app_oidc_enabled        = var.enable_app_oidc != null ? var.enable_app_oidc : local.oidc_client_id != ""
  interface_oauth_enabled = local.accounts_issuer != "" && local.capsule_id != ""

  has_host_token_var          = nonsensitive(trimspace(var.sandbox_host_auth_token) != "")
  has_container_mcp_token_var = nonsensitive(trimspace(var.container_mcp_auth_token) != "")
  has_published_mcp_token_var = nonsensitive(trimspace(var.published_mcp_auth_token) != "")
  has_session_secret_var      = nonsensitive(trimspace(var.app_session_secret) != "")
  has_oidc_client_secret_var  = nonsensitive(trimspace(var.oidc_client_secret) != "")
  has_takos_token_var         = nonsensitive(trimspace(var.takos_token) != "")

  allocate_host_token          = !local.has_host_token_var
  allocate_container_mcp_token = !local.has_container_mcp_token_var
  allocate_session_secret      = local.app_oidc_enabled && !local.has_session_secret_var

  effective_host_token          = local.has_host_token_var ? trimspace(var.sandbox_host_auth_token) : random_bytes.sandbox_host_auth[0].hex
  effective_container_mcp_token = local.has_container_mcp_token_var ? trimspace(var.container_mcp_auth_token) : random_bytes.container_mcp_auth[0].hex
  effective_session_secret      = local.has_session_secret_var ? trimspace(var.app_session_secret) : (local.allocate_session_secret ? random_bytes.app_session_secret[0].hex : "")
  effective_oidc_redirect       = local.oidc_redirect != "" ? local.oidc_redirect : (local.canonical_origin != "" ? "${local.canonical_origin}/gui/api/auth/callback" : "")

  worker_handlers = ["fetch"]

  worker_vars = merge(
    {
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
    local.app_oidc_enabled && coalesce(var.allow_public_sandbox_creation, false) ? { APP_ALLOW_PUBLIC_SANDBOX_CREATION = "true" } : {},
    local.takos_api_url != "" ? { TAKOS_API_URL = local.takos_api_url } : {},
  )

  worker_private_names = sort(concat(
    ["SANDBOX_HOST_AUTH_TOKEN", "MCP_AUTH_TOKEN"],
    local.has_published_mcp_token_var ? ["PUBLISHED_MCP_AUTH_TOKEN"] : [],
    local.app_oidc_enabled ? ["APP_SESSION_SECRET"] : [],
    local.app_oidc_enabled && local.has_oidc_client_secret_var ? ["OIDC_CLIENT_SECRET"] : [],
    local.has_takos_token_var ? ["TAKOS_TOKEN"] : [],
  ))

  worker_private_inputs = merge(
    {
      SANDBOX_HOST_AUTH_TOKEN = local.effective_host_token
      MCP_AUTH_TOKEN          = local.effective_container_mcp_token
    },
    local.has_published_mcp_token_var ? { PUBLISHED_MCP_AUTH_TOKEN = trimspace(var.published_mcp_auth_token) } : {},
    local.app_oidc_enabled ? { APP_SESSION_SECRET = local.effective_session_secret } : {},
    local.app_oidc_enabled && local.has_oidc_client_secret_var ? { OIDC_CLIENT_SECRET = trimspace(var.oidc_client_secret) } : {},
    local.has_takos_token_var ? { TAKOS_TOKEN = trimspace(var.takos_token) } : {},
  )

  bindings_fingerprint = {
    session_index = "${var.project_name}-sessions"
    container     = "${var.project_name}-sandbox:${local.container_image}:${var.container_revision}"
    actors        = ["SandboxSessionContainer", "SessionQuotaCoordinator"]
  }

  worker_bundle_revision = substr(sha256(jsonencode(local.worker_artifact)), 0, 16)

  worker_version_name = "${var.project_name}-ver-${substr(sha256(jsonencode({
    bundle                 = local.worker_bundle_revision
    handlers               = local.worker_handlers
    vars                   = local.worker_vars
    private_names          = local.worker_private_names
    private_inputs_version = var.private_inputs_version
    bindings               = local.bindings_fingerprint
  })), 0, 16)}"
}

resource "random_bytes" "sandbox_host_auth" {
  count  = local.allocate_host_token ? 1 : 0
  length = 32
}

resource "random_bytes" "container_mcp_auth" {
  count  = local.allocate_container_mcp_token ? 1 : 0
  length = 32
}

resource "random_bytes" "app_session_secret" {
  count  = local.allocate_session_secret ? 1 : 0
  length = 32
}

resource "edge_module_worker" "worker" {
  name = var.project_name
}

resource "edge_kv_namespace" "session_index" {
  name = "${var.project_name}-sessions"
}

resource "edge_actor_namespace" "sandbox_container" {
  name = "${var.project_name}-sandbox-container"
  spec = {
    worker     = { resource_uid = edge_module_worker.worker.id }
    class_name = "SandboxSessionContainer"
  }
}

resource "edge_actor_namespace" "sandbox_quota" {
  name = "${var.project_name}-sandbox-quota"
  spec = {
    worker     = { resource_uid = edge_module_worker.worker.id }
    class_name = "SessionQuotaCoordinator"
  }
}

resource "edge_container" "sandbox" {
  name = "${var.project_name}-sandbox"
  spec = {
    image             = local.container_image
    http_port         = 8080
    health_path       = "/healthz"
    workload_revision = var.container_revision
    environment = merge(
      { PORT = "8080" },
      local.takos_api_url != "" ? { TAKOS_API_URL = local.takos_api_url } : {},
    )
    required_sensitive_vars = ["MCP_AUTH_TOKEN"]
    outbound_internet       = var.sandbox_outbound_internet
  }

  private_inputs_wo = {
    MCP_AUTH_TOKEN = local.effective_container_mcp_token
  }
  private_inputs_wo_version = var.private_inputs_version
}

resource "edge_worker_bundle" "worker" {
  name = "${var.project_name}-bundle-${local.worker_bundle_revision}"
  spec = {
    artifact = local.worker_artifact
  }

  lifecycle {
    create_before_destroy = true
  }
}

resource "edge_worker_version" "worker" {
  name                      = local.worker_version_name
  private_inputs_wo         = local.worker_private_inputs
  private_inputs_wo_version = var.private_inputs_version

  spec = {
    worker = {
      resource_uid = edge_module_worker.worker.id
    }
    bundle = {
      resource_uid = edge_worker_bundle.worker.id
    }
    handlers                = local.worker_handlers
    vars_json               = jsonencode(local.worker_vars)
    required_sensitive_vars = local.worker_private_names

    kv_bindings = [
      {
        name     = "SESSION_INDEX"
        resource = { resource_uid = edge_kv_namespace.session_index.id }
      },
    ]

    actor_bindings = [
      {
        name     = "SANDBOX_CONTAINER"
        resource = { resource_uid = edge_actor_namespace.sandbox_container.id }
      },
      {
        name     = "SANDBOX_QUOTA"
        resource = { resource_uid = edge_actor_namespace.sandbox_quota.id }
      },
    ]

    container_bindings = [
      {
        name     = "SANDBOX_RUNTIME"
        resource = { resource_uid = edge_container.sandbox.id }
      },
    ]
  }

  lifecycle {
    create_before_destroy = true

    precondition {
      condition     = local.has_published_mcp_token_var || local.interface_oauth_enabled
      error_message = "Configure either published_mcp_auth_token for direct/self-host MCP or takosumi_accounts_issuer_url + takosumi_capsule_id for Interface OAuth."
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
      error_message = "Direct MCP, host-admin, and Worker-to-Container bearers must be distinct."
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

resource "edge_worker_deployment" "worker" {
  name = "${var.project_name}-deployment"
  spec = {
    worker = {
      resource_uid = edge_module_worker.worker.id
    }
    versions = [
      {
        worker_version = {
          resource_uid = edge_worker_version.worker.id
        }
        weight = 10000
      },
    ]
  }
}

resource "edge_worker_endpoint" "worker" {
  name = "${var.project_name}-endpoint"
  spec = {
    worker = {
      resource_uid = edge_module_worker.worker.id
    }
  }

  depends_on = [edge_worker_deployment.worker]
}

resource "edge_worker_custom_domain" "worker" {
  count = local.custom_domain != "" ? 1 : 0
  name  = "${var.project_name}-domain"
  spec = {
    worker   = { resource_uid = edge_module_worker.worker.id }
    hostname = local.custom_domain
  }

  depends_on = [edge_worker_deployment.worker]
}
