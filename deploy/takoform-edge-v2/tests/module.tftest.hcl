mock_provider "edge" {
  mock_resource "edge_container" {
    defaults = {
      id  = "uid-cnt-computer"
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
    condition     = edge_container.computer.name == "acme-computer"
    error_message = "Expected edge_container name to match project_name."
  }

  assert {
    condition     = edge_container.computer.spec.port == 8788 && edge_container.computer.spec.health_check.path == "/healthz"
    error_message = "Expected Container on port 8788 with /healthz health probe."
  }

  assert {
    condition     = edge_container.computer.spec.exposure == "public" && edge_container.computer.spec.egress == "internet"
    error_message = "Expected public exposure and internet egress by default."
  }

  assert {
    condition     = edge_container.computer.spec.scaling.min_instances == 0 && edge_container.computer.spec.scaling.max_instances == 1 && edge_container.computer.spec.cpu == 1 && edge_container.computer.spec.memory_mb == 1024 && edge_container.computer.spec.disk_mb == 2048
    error_message = "Expected scale-to-zero single-instance defaults."
  }

  assert {
    condition     = !contains(keys(edge_container.computer.spec.env), "PORT")
    error_message = "Container spec.env must never declare reserved PORT."
  }

  assert {
    condition     = edge_container.computer.spec.env["HOST"] == "0.0.0.0" && edge_container.computer.spec.env["APP_AUTH_REQUIRED"] == "1" && edge_container.computer.spec.env["OIDC_OWNER_SUB"] == "tsub_owner_01"
    error_message = "Expected HOST=0.0.0.0, APP_AUTH_REQUIRED=1, and OIDC_OWNER_SUB when OIDC is enabled."
  }

  assert {
    condition     = contains(edge_container.computer.spec.required_secrets, "SANDBOX_HOST_AUTH_TOKEN") && contains(edge_container.computer.spec.required_secrets, "MCP_AUTH_TOKEN") && contains(edge_container.computer.spec.required_secrets, "PUBLISHED_MCP_AUTH_TOKEN") && contains(edge_container.computer.spec.required_secrets, "APP_SESSION_SECRET")
    error_message = "Expected host, internal MCP, published MCP, and session secrets in required_secrets."
  }

  assert {
    condition     = output.public_url == "https://takos-computer.takoserver.app" && output.launch_url == "https://takos-computer.takoserver.app/gui" && output.mcp_url == "https://takos-computer.takoserver.app/mcp"
    error_message = "Expected public_url, launch_url, and mcp_url derived from Host-assigned Container URL."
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
    cpu                      = 2
    memory_mb                = 4096
    shutdown_grace_seconds   = 60
  }

  assert {
    condition     = edge_container.computer.spec.scaling.min_instances == 1 && edge_container.computer.spec.scaling.max_instances == 4 && edge_container.computer.spec.cpu == 2 && edge_container.computer.spec.memory_mb == 4096 && edge_container.computer.spec.shutdown_grace_seconds == 60
    error_message = "Expected custom scale and resource settings to flow into Container spec."
  }

  assert {
    condition     = output.public_url == "https://computer.acme.org" && output.launch_url == "https://computer.acme.org/gui" && output.mcp_url == "https://computer.acme.org/mcp"
    error_message = "Expected explicit public_url to derive launch_url and mcp_url."
  }
}

run "private_exposure_service" {
  command = plan

  variables {
    project_name              = "acme-computer"
    ingress                   = "private"
    sandbox_outbound_internet = false
  }

  assert {
    condition     = edge_container.computer.spec.exposure == "private" && edge_container.computer.spec.egress == "none"
    error_message = "Expected private exposure and none egress."
  }
}

run "rejects_unpinned_container_image" {
  command = plan

  variables {
    container_image = "ghcr.io/takos-inc/takos-computer:latest"
  }

  expect_failures = [var.container_image]
}

run "rejects_non_public_registry_image" {
  command = plan

  variables {
    container_image = "localhost:5000/takos-computer@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
  }

  expect_failures = [var.container_image]
}

run "rejects_disk_mb_above_container_v2_limit" {
  command = plan

  variables {
    disk_mb = 20481
  }

  expect_failures = [var.disk_mb]
}

run "rejects_min_instances_above_container_v2_limit" {
  command = plan

  variables {
    min_instances = 11
    max_instances = 11
  }

  expect_failures = [var.min_instances]
}

run "rejects_max_instances_above_container_v2_limit" {
  command = plan

  variables {
    max_instances = 101
  }

  expect_failures = [var.max_instances]
}

run "rejects_scale_max_below_min" {
  command = plan

  variables {
    min_instances = 5
    max_instances = 2
  }

  expect_failures = [edge_container.computer]
}

run "rejects_reused_bearer_tokens" {
  command = plan

  variables {
    published_mcp_auth_token = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    sandbox_host_auth_token  = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  }

  expect_failures = [edge_container.computer]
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

  expect_failures = [edge_container.computer]
}
