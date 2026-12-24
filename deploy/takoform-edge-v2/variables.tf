variable "project_name" {
  description = "Portable Takoform Resource name for this Takos Computer Container in the target Edge Space."
  type        = string
  default     = "takos-computer"
  nullable    = false

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,50}[a-z0-9]$", var.project_name))
    error_message = "project_name must be 3-52 lowercase letters, numbers, or hyphens, starting with a letter and ending with an alphanumeric character."
  }
}

variable "container_image" {
  description = "Digest-pinned OCI image reference with explicit public registry built from deploy/docker/Dockerfile (e.g. ghcr.io/takos-inc/takos-computer:2.2.0@sha256:<64-hex-digest>)."
  type        = string
  nullable    = false

  validation {
    condition = (
      length(trimspace(var.container_image)) <= 512 &&
      can(regex("^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+(:[1-9][0-9]{0,4})?/[a-z0-9]+([._-][a-z0-9]+)*(/[a-z0-9]+([._-][a-z0-9]+)*)*(:[A-Za-z0-9_][A-Za-z0-9._-]{0,127})?@sha256:[0-9a-f]{64}$", trimspace(var.container_image))) &&
      !can(regex("^[0-9]+(\\.[0-9]+){3}(:|/)", trimspace(var.container_image))) &&
      !can(regex("^[^/:]+\\.(localhost|local|internal|lan|home\\.arpa|test|invalid|example)(:|/)", trimspace(var.container_image)))
    )
    error_message = "container_image must be an immutable digest-pinned OCI image reference with an explicit public registry (<registry>/<repository>[:tag]@sha256:<64-lowercase-hex>)."
  }
}

variable "service_port" {
  description = "Container HTTP listening port (1..65535). The Container/2.0.0 runtime supplies PORT automatically and the container binds 0.0.0.0."
  type        = number
  default     = 8788
  nullable    = false

  validation {
    condition     = floor(var.service_port) == var.service_port && var.service_port >= 1 && var.service_port <= 65535
    error_message = "service_port must be an integer from 1 through 65535."
  }
}

variable "ingress" {
  description = "Container/2.0.0 exposure mode: \"public\" exposes a Host-assigned HTTPS URL; \"private\" omits public ingress."
  type        = string
  default     = "public"
  nullable    = false

  validation {
    condition     = contains(["public", "private"], var.ingress)
    error_message = "ingress must be \"public\" or \"private\"."
  }
}

variable "cpu" {
  description = "vCPU allocation per Container instance (0.25, 0.5, 1, 2, or 4)."
  type        = number
  default     = 1
  nullable    = false

  validation {
    condition     = contains([0.25, 0.5, 1, 2, 4], var.cpu)
    error_message = "cpu must be one of 0.25, 0.5, 1, 2, or 4."
  }
}

variable "memory_mb" {
  description = "Memory limit in MiB per Container instance (128..16384)."
  type        = number
  default     = 1024
  nullable    = false

  validation {
    condition     = floor(var.memory_mb) == var.memory_mb && var.memory_mb >= 128 && var.memory_mb <= 16384
    error_message = "memory_mb must be an integer from 128 through 16384."
  }
}

variable "disk_mb" {
  description = "Ephemeral disk allocation in MiB per Container instance (512..20480)."
  type        = number
  default     = 2048
  nullable    = false

  validation {
    condition     = floor(var.disk_mb) == var.disk_mb && var.disk_mb >= 512 && var.disk_mb <= 20480
    error_message = "disk_mb must be an integer from 512 through 20480."
  }
}

variable "shutdown_grace_seconds" {
  description = "Graceful SIGTERM drain window in seconds (5..900)."
  type        = number
  default     = 30
  nullable    = false

  validation {
    condition     = floor(var.shutdown_grace_seconds) == var.shutdown_grace_seconds && var.shutdown_grace_seconds >= 5 && var.shutdown_grace_seconds <= 900
    error_message = "shutdown_grace_seconds must be an integer from 5 through 900."
  }
}

variable "sandbox_outbound_internet" {
  description = "Allow outbound public internet egress from the Linux sandbox Container."
  type        = bool
  default     = true
  nullable    = false
}

variable "min_instances" {
  description = "Minimum warm instances (0..10). Defaults to 0 for scale-to-zero."
  type        = number
  default     = 0
  nullable    = false

  validation {
    condition     = floor(var.min_instances) == var.min_instances && var.min_instances >= 0 && var.min_instances <= 10
    error_message = "min_instances must be an integer from 0 through 10."
  }
}

variable "max_instances" {
  description = "Maximum concurrent instances (1..100; must be >= min_instances). Defaults to 1 because standalone Container sessions live in single-instance memory."
  type        = number
  default     = 1
  nullable    = false

  validation {
    condition     = floor(var.max_instances) == var.max_instances && var.max_instances >= 1 && var.max_instances <= 100
    error_message = "max_instances must be an integer from 1 through 100."
  }
}

variable "public_url" {
  description = "Optional canonical HTTPS origin (no trailing slash). Leave empty to use the Host-assigned Container URL."
  type        = string
  default     = ""
  nullable    = false

  validation {
    condition     = var.public_url == "" || can(regex("^https://[a-z0-9]([a-z0-9-]*[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$", var.public_url))
    error_message = "public_url must be empty or a lowercase https origin with no port, path, query, fragment, or trailing slash."
  }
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

variable "takosumi_accounts_owner_sub" {
  description = "Optional pairwise owner subject metadata from Takosumi Accounts OIDC registration."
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
  description = "Optional internal sandbox MCP bearer token (>= 32 chars). Generated once when empty. Delivered write-only."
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
  description = "Optional direct/self-host bearer token (>= 32 chars, must not start with taksrv_) protecting /mcp. Generated once when empty. Delivered write-only."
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
  description = "Opaque rotation marker bound to private_inputs_wo_version. Bump whenever rotating any write-only secret in place."
  type        = string
  default     = "1"
  nullable    = false

  validation {
    condition     = trimspace(var.private_inputs_version) != "" && length(var.private_inputs_version) <= 128
    error_message = "private_inputs_version must be a non-empty string of at most 128 characters."
  }
}
