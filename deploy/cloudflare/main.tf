terraform {
  required_version = ">= 1.5"

  required_providers {
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = "= 5.19.1"
    }
    random = {
      source  = "hashicorp/random"
      version = "= 3.9.0"
    }
  }
}

variable "cloudflare_account_id" {
  description = "Cloudflare account ID receiving the Takos Computer KV namespace and Worker."
  type        = string

  validation {
    condition     = can(regex("^[a-f0-9]{32}$", trimspace(var.cloudflare_account_id)))
    error_message = "cloudflare_account_id must be a lowercase 32-character Cloudflare account ID."
  }
}

variable "project_name" {
  description = "Prefix for Takos Computer resource names and Worker service name."
  type        = string
  default     = "takos-sandbox-host"

  validation {
    condition     = can(regex("^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$", var.project_name))
    error_message = "project_name must be a 1-63 character lowercase DNS label."
  }
}

variable "public_url" {
  description = "Optional canonical HTTPS origin. Derived from custom_domain or cloudflare_workers_subdomain when omitted."
  type        = string
  default     = ""

  validation {
    condition     = trimspace(var.public_url) == "" || can(regex("^https://[^/?#@[:space:]]+/?$", trimspace(var.public_url)))
    error_message = "public_url must be empty or a bare-origin HTTPS URL."
  }
}

variable "cloudflare_workers_subdomain" {
  description = "Cloudflare workers.dev account subdomain used when public_url and custom_domain are unset."
  type        = string
  default     = ""
}

variable "custom_domain" {
  description = "Optional custom hostname attached after the Worker is deployed via Wrangler (requires cloudflare_zone_id and attach_custom_domain = true)."
  type        = string
  default     = ""
}

variable "cloudflare_zone_id" {
  description = "Cloudflare zone ID owning custom_domain."
  type        = string
  default     = ""
}

variable "attach_custom_domain" {
  description = "Create cloudflare_workers_custom_domain once the Worker has been deployed with deploy/wrangler.sandbox-host.toml."
  type        = bool
  default     = false
}

variable "container_max_instances" {
  description = "Target maximum concurrent Cloudflare Container instances (basic: 0.25 vCPU / 1 GiB)."
  type        = number
  default     = 100

  validation {
    condition     = floor(var.container_max_instances) == var.container_max_instances && var.container_max_instances >= 1 && var.container_max_instances <= 1000
    error_message = "container_max_instances must be an integer from 1 through 1000."
  }
}

locals {
  custom_domain_configured = trimspace(var.custom_domain) != "" && trimspace(var.cloudflare_zone_id) != ""
  workers_dev_origin       = trimspace(var.cloudflare_workers_subdomain) != "" ? "https://${var.project_name}.${trimspace(var.cloudflare_workers_subdomain)}.workers.dev" : ""
  custom_domain_origin     = trimspace(var.custom_domain) != "" ? "https://${trimspace(var.custom_domain)}" : ""
  configured_origin        = trimsuffix(trimspace(var.public_url), "/")
  public_origin            = local.configured_origin != "" ? local.configured_origin : (local.custom_domain_origin != "" ? local.custom_domain_origin : local.workers_dev_origin)
}

resource "cloudflare_workers_kv_namespace" "session_index" {
  account_id = trimspace(var.cloudflare_account_id)
  title      = "${var.project_name}-sessions"

  lifecycle {
    precondition {
      condition     = (trimspace(var.custom_domain) == "") == (trimspace(var.cloudflare_zone_id) == "")
      error_message = "custom_domain and cloudflare_zone_id must be supplied together."
    }

    precondition {
      condition     = !var.attach_custom_domain || local.custom_domain_configured
      error_message = "attach_custom_domain = true requires both custom_domain and cloudflare_zone_id."
    }
  }
}

# Cloudflare provider 5.19.1 does not expose a `containers` schema attribute on
# cloudflare_workers_script; deploy the Worker, Durable Objects, and sandbox
# Container image with `wrangler deploy -c deploy/wrangler.sandbox-host.toml`
# using `session_index_kv_namespace_id` from this module's outputs, then set
# `attach_custom_domain = true` if binding a custom hostname.
resource "cloudflare_workers_custom_domain" "worker" {
  count      = var.attach_custom_domain && local.custom_domain_configured ? 1 : 0
  account_id = trimspace(var.cloudflare_account_id)
  zone_id    = trimspace(var.cloudflare_zone_id)
  hostname   = trimspace(var.custom_domain)
  service    = var.project_name
}
