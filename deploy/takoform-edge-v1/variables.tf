variable "project_name" {
  description = "Unique resource-name prefix for this Takos Computer installation in the target Edge Space."
  type        = string
  default     = "takos-computer"
  nullable    = false

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,50}[a-z0-9]$", var.project_name))
    error_message = "project_name must be 3-52 lowercase letters, numbers, or hyphens, starting with a letter and ending with an alphanumeric character."
  }
}

variable "public_url" {
  description = "Optional canonical HTTPS origin (no trailing slash). Leave empty to derive origin from custom_domain or the assigned WorkerEndpoint."
  type        = string
  default     = ""
  nullable    = false

  validation {
    condition     = var.public_url == "" || can(regex("^https://[a-z0-9]([a-z0-9-]*[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$", var.public_url))
    error_message = "public_url must be empty or a lowercase https origin with no port, path, query, fragment, or trailing slash."
  }
}

variable "custom_domain" {
  description = "Optional custom hostname attached to the Worker via edge_worker_custom_domain."
  type        = string
  default     = ""
  nullable    = false

  validation {
    condition     = var.custom_domain == "" || can(regex("^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$", var.custom_domain))
    error_message = "custom_domain must be empty or a lowercase DNS hostname."
  }
}

variable "worker_manifest_url" {
  description = "Public HTTPS URL of the WorkerBundle/1.0.0 JSON manifest (direct HTTP 200, zero redirects, identity encoding)."
  type        = string
  nullable    = false

  validation {
    condition = (
      length(var.worker_manifest_url) <= 8192 &&
      can(regex("^https://[A-Za-z0-9][A-Za-z0-9.-]*\\.[A-Za-z0-9-]+(/[^?#[:space:]]*)?$", var.worker_manifest_url)) &&
      !can(regex("^https://[0-9]+(\\.[0-9]+){3}(/|$)", var.worker_manifest_url)) &&
      !can(regex("^https://[^/:?#]+\\.(localhost|local|internal|lan|home\\.arpa|test|invalid|example)(/|$)", lower(var.worker_manifest_url)))
    )
    error_message = "worker_manifest_url must be a public-DNS https URL with no port, credentials, query, or fragment."
  }
}

variable "worker_manifest_sha256" {
  description = "Lowercase 64-hex SHA-256 digest of the WorkerBundle/1.0.0 JSON manifest bytes."
  type        = string
  nullable    = false

  validation {
    condition     = can(regex("^[0-9a-f]{64}$", var.worker_manifest_sha256))
    error_message = "worker_manifest_sha256 must be a 64-character lowercase hexadecimal SHA-256 digest."
  }
}

variable "container_image" {
  description = "Digest-pinned OCI image reference built from apps/sandbox/Dockerfile (e.g. ghcr.io/takos-inc/takos-sandbox:2.1.4@sha256:<digest>)."
  type        = string
  nullable    = false

  validation {
    condition     = can(regex("^[^[:space:]@]+@sha256:[a-f0-9]{64}$", trimspace(var.container_image)))
    error_message = "container_image must be an immutable OCI image reference pinned by sha256 digest."
  }
}

variable "container_revision" {
  description = "Workload revision label bumped when rolling out a new sandbox container configuration."
  type        = string
  default     = "rev-1"
  nullable    = false
}

variable "sandbox_outbound_internet" {
  description = "Allow outbound internet egress from the Linux sandbox Container."
  type        = bool
  default     = true
  nullable    = false
}

variable "max_sandbox_sessions_per_principal" {
  description = "Maximum live sandbox sessions per authenticated GUI user or published-MCP principal."
  type        = number
  default     = 10
  nullable    = false

  validation {
    condition     = floor(var.max_sandbox_sessions_per_principal) == var.max_sandbox_sessions_per_principal && var.max_sandbox_sessions_per_principal >= 1 && var.max_sandbox_sessions_per_principal <= 100
    error_message = "max_sandbox_sessions_per_principal must be an integer from 1 through 100."
  }
}

variable "takosumi_capsule_id" {
  description = "Owning Takosumi Capsule ID matched against GUI OIDC claims and Interface OAuth evidence."
  type        = string
  default     = ""
  nullable    = false
}

variable "takosumi_workspace_id" {
  description = "Optional legacy Takosumi Workspace ID for compatibility membership and Interface OAuth evidence."
  type        = string
  default     = ""
  nullable    = false
}

variable "takosumi_accounts_issuer_url" {
  description = "Optional bare HTTPS OIDC issuer origin for GUI sign-in and Interface OAuth verification."
  type        = string
  default     = ""
  nullable    = false

  validation {
    condition     = trimspace(var.takosumi_accounts_issuer_url) == "" || can(regex("^https://[^/?#@[:space:]]+/?$", trimspace(var.takosumi_accounts_issuer_url)))
    error_message = "takosumi_accounts_issuer_url must be empty or a bare-origin HTTPS URL."
  }
}

variable "enable_app_oidc" {
  description = "Protect /gui with OIDC. Null enables OIDC automatically when oidc_client_id is set."
  type        = bool
  default     = null
  nullable    = true
}

variable "allow_public_sandbox_creation" {
  description = "Explicit operator opt-in allowing authenticated nonmember GUI users to create funded sandboxes. Must be explicitly set (true or false) when OIDC is enabled without takosumi_capsule_id or takosumi_workspace_id."
  type        = bool
  default     = null
  nullable    = true
}

variable "oidc_client_id" {
  description = "OIDC client ID used when browser OIDC is enabled."
  type        = string
  default     = ""
  nullable    = false
}

variable "oidc_client_secret" {
  description = "Optional confidential OIDC client secret. Public PKCE clients leave this empty. Delivered write-only."
  type        = string
  default     = ""
  sensitive   = true
  nullable    = false
}

variable "oidc_redirect_uri" {
  description = "Optional registered OIDC callback URI (<public_url>/gui/api/auth/callback)."
  type        = string
  default     = ""
  nullable    = false

  validation {
    condition     = trimspace(var.oidc_redirect_uri) == "" || can(regex("^https://[^[:space:]]+/gui/api/auth/callback$", trimspace(var.oidc_redirect_uri)))
    error_message = "oidc_redirect_uri must be empty or an HTTPS /gui/api/auth/callback URL."
  }
}

variable "app_session_secret" {
  description = "Optional HMAC secret (>= 32 chars) sealing /gui OIDC session cookies. Generated once when OIDC is enabled and this is empty."
  type        = string
  default     = ""
  sensitive   = true
  nullable    = false

  validation {
    condition     = trimspace(var.app_session_secret) == "" || length(trimspace(var.app_session_secret)) >= 32
    error_message = "app_session_secret must be empty or at least 32 characters."
  }
}

variable "sandbox_host_auth_token" {
  description = "Optional host-admin bearer token (>= 32 chars). Generated once when empty. Delivered write-only."
  type        = string
  default     = ""
  sensitive   = true
  nullable    = false

  validation {
    condition     = trimspace(var.sandbox_host_auth_token) == "" || length(trimspace(var.sandbox_host_auth_token)) >= 32
    error_message = "sandbox_host_auth_token must be empty or at least 32 characters."
  }
}

variable "container_mcp_auth_token" {
  description = "Optional Worker-to-Container MCP bearer token (>= 32 chars). Generated once when empty. Delivered write-only to both Worker and Container."
  type        = string
  default     = ""
  sensitive   = true
  nullable    = false

  validation {
    condition     = trimspace(var.container_mcp_auth_token) == "" || length(trimspace(var.container_mcp_auth_token)) >= 32
    error_message = "container_mcp_auth_token must be empty or at least 32 characters."
  }
}

variable "published_mcp_auth_token" {
  description = "Optional direct/self-host bearer token (>= 32 chars, must not start with taksrv_) protecting /mcp. Delivered write-only."
  type        = string
  default     = ""
  sensitive   = true
  nullable    = false

  validation {
    condition = trimspace(var.published_mcp_auth_token) == "" || (
      length(trimspace(var.published_mcp_auth_token)) >= 32 &&
      !startswith(trimspace(var.published_mcp_auth_token), "taksrv_")
    )
    error_message = "published_mcp_auth_token must be empty or at least 32 characters and must not start with taksrv_."
  }
}

variable "takos_api_url" {
  description = "Optional Takos API origin advertised to sandbox sessions."
  type        = string
  default     = ""
  nullable    = false

  validation {
    condition     = trimspace(var.takos_api_url) == "" || can(regex("^https://[^[:space:]]+$", trimspace(var.takos_api_url)))
    error_message = "takos_api_url must be empty or an HTTPS URL."
  }
}

variable "takos_token" {
  description = "Optional Takos API bearer made available to the host (passed to child shell processes only when explicitly requested). Delivered write-only."
  type        = string
  default     = ""
  sensitive   = true
  nullable    = false
}

variable "private_inputs_version" {
  description = "Opaque rotation marker bound to private_inputs_wo_version. Bump whenever rotating any write-only secret."
  type        = string
  default     = "1"
  nullable    = false

  validation {
    condition     = trimspace(var.private_inputs_version) != "" && length(var.private_inputs_version) <= 128
    error_message = "private_inputs_version must be a non-empty string of at most 128 characters."
  }
}
