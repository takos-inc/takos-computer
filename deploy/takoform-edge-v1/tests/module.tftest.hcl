mock_provider "edge" {
  mock_resource "edge_container_service" {
    defaults = {
      id  = "uid-cs-computer"
      url = "https://takos-computer.takoserver.app"
    }
  }
}

variables {
  container_image = "ghcr.io/takos-inc/takos-computer:2.2.0@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
}

run "default_scale_to_zero_public_plan" {
  command = plan

  variables {
    project_name                 = "acme-computer"
    takosumi_capsule_id          = "cap-comp-01"
    takosumi_accounts_issuer_url = "https://accounts.acme.org"
    oidc_client_id               = "client-comp-01"
    takosumi_accounts_owner_sub  = "tsub_owner_01"
  }

  assert {
    condition     = edge_container_service.computer.name == "acme-computer"
    error_message = "Expected edge_container_service name to match project_name."
  }

  assert {
    condition     = edge_container_service.computer.spec.port == 8788 && edge_container_service.computer.spec.health_path == "/healthz"
    error_message = "Expected ContainerService on port 8788 with /healthz health probe."
  }

  assert {
    condition     = edge_container_service.computer.spec.ingress == "public" && edge_container_service.computer.spec.outbound_internet == true
    error_message = "Expected public ingress and outbound internet by default."
  }

  assert {
    condition     = edge_container_service.computer.spec.scale.min_instances == 0 && edge_container_service.computer.spec.scale.max_instances == 1 && edge_container_service.computer.spec.scale.concurrency == 8 && edge_container_service.computer.spec.scale.request_timeout_seconds == 300
    error_message = "Expected scale-to-zero single-instance defaults (min_instances = 0, max_instances = 1, concurrency = 8, request_timeout_seconds = 300)."
  }

  assert {
    condition     = !contains(keys(edge_container_service.computer.spec.environment), "PORT")
    error_message = "ContainerService spec.environment must never declare reserved PORT."
  }

  assert {
    condition     = edge_container_service.computer.spec.environment["HOST"] == "0.0.0.0" && edge_container_service.computer.spec.environment["APP_AUTH_REQUIRED"] == "1" && edge_container_service.computer.spec.environment["OIDC_OWNER_SUB"] == "tsub_owner_01"
    error_message = "Expected HOST=0.0.0.0, APP_AUTH_REQUIRED=1, and OIDC_OWNER_SUB when OIDC is enabled."
  }

  assert {
    condition     = contains(edge_container_service.computer.spec.required_sensitive_vars, "SANDBOX_HOST_AUTH_TOKEN") && contains(edge_container_service.computer.spec.required_sensitive_vars, "MCP_AUTH_TOKEN") && contains(edge_container_service.computer.spec.required_sensitive_vars, "PUBLISHED_MCP_AUTH_TOKEN") && contains(edge_container_service.computer.spec.required_sensitive_vars, "APP_SESSION_SECRET")
    error_message = "Expected host, internal MCP, published MCP, and session secrets in required_sensitive_vars."
  }

  assert {
    condition     = output.public_url == "https://takos-computer.takoserver.app" && output.launch_url == "https://takos-computer.takoserver.app/gui" && output.mcp_url == "https://takos-computer.takoserver.app/mcp"
    error_message = "Expected public_url, launch_url, and mcp_url derived from Host-assigned ContainerService URL."
  }
}

run "direct_bearer_with_explicit_public_url_and_custom_scale" {
  command = plan

  variables {
    project_name             = "acme-computer"
    public_url               = "https://computer.acme.org"
    published_mcp_auth_token = "0123456789abcdef0123456789abcdef"
    min_instances            = 1
    max_instances            = 4
    concurrency              = 16
    request_timeout_seconds  = 600
  }

  assert {
    condition     = edge_container_service.computer.spec.scale.min_instances == 1 && edge_container_service.computer.spec.scale.max_instances == 4 && edge_container_service.computer.spec.scale.concurrency == 16 && edge_container_service.computer.spec.scale.request_timeout_seconds == 600
    error_message = "Expected custom scale settings to flow into ContainerService spec.scale."
  }

  assert {
    condition     = output.public_url == "https://computer.acme.org" && output.launch_url == "https://computer.acme.org/gui" && output.mcp_url == "https://computer.acme.org/mcp"
    error_message = "Expected explicit public_url to derive launch_url and mcp_url."
  }
}

run "private_ingress_service" {
  command = plan

  variables {
    project_name              = "acme-computer"
    ingress                   = "private"
    sandbox_outbound_internet = false
  }

  assert {
    condition     = edge_container_service.computer.spec.ingress == "private" && edge_container_service.computer.spec.outbound_internet == false
    error_message = "Expected private ingress and disabled outbound internet."
  }
}

run "rejects_unpinned_container_image" {
  command = plan

  variables {
    container_image = "ghcr.io/takos-inc/takos-computer:latest"
  }

  expect_failures = [var.container_image]
}

run "rejects_scale_max_below_min" {
  command = plan

  variables {
    min_instances = 5
    max_instances = 2
  }

  expect_failures = [edge_container_service.computer]
}

run "rejects_reused_bearer_tokens" {
  command = plan

  variables {
    published_mcp_auth_token = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    sandbox_host_auth_token  = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  }

  expect_failures = [edge_container_service.computer]
}

run "rejects_taksrv_prefixed_published_token" {
  command = plan

  variables {
    published_mcp_auth_token = "taksrv_0123456789abcdef0123456789abcdef"
  }

  expect_failures = [var.published_mcp_auth_token]
}

run "rejects_unbound_oidc_without_public_creation_choice" {
  command = plan

  variables {
    takosumi_accounts_issuer_url = "https://accounts.acme.org"
    oidc_client_id               = "client-comp-01"
  }

  expect_failures = [edge_container_service.computer]
}
