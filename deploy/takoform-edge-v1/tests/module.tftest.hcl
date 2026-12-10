mock_provider "edge" {
  mock_resource "edge_module_worker" {
    defaults = {
      id = "uid-worker-computer"
    }
  }
  mock_resource "edge_kv_namespace" {
    defaults = {
      id = "uid-kv-sessions"
    }
  }
  mock_resource "edge_actor_namespace" {
    defaults = {
      id = "uid-actor-computer"
    }
  }
  mock_resource "edge_container" {
    defaults = {
      id = "uid-container-sandbox"
    }
  }
  mock_resource "edge_worker_bundle" {
    defaults = {
      id = "uid-bundle-computer"
    }
  }
  mock_resource "edge_worker_version" {
    defaults = {
      id = "uid-version-computer"
    }
  }
  mock_resource "edge_worker_deployment" {
    defaults = {
      id = "uid-deployment-computer"
    }
  }
  mock_resource "edge_worker_endpoint" {
    defaults = {
      id       = "uid-endpoint-computer"
      hostname = "takos-computer.takoserver.app"
      url      = "https://takos-computer.takoserver.app"
    }
  }
  mock_resource "edge_worker_custom_domain" {
    defaults = {
      id       = "uid-domain-computer"
      hostname = "computer.acme.org"
      url      = "https://computer.acme.org"
    }
  }
}

variables {
  worker_manifest_url    = "https://artifacts.acme.org/takos-computer/worker-manifest.json"
  worker_manifest_sha256 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
  container_image        = "ghcr.io/takos-inc/takos-sandbox:2.1.4@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
}

run "interface_oauth_and_oidc_plan" {
  command = plan

  variables {
    project_name                 = "acme-computer"
    takosumi_capsule_id          = "cap-comp-01"
    takosumi_accounts_issuer_url = "https://accounts.acme.org"
    oidc_client_id               = "client-comp-01"
  }

  assert {
    condition     = edge_kv_namespace.session_index.name == "acme-computer-sessions"
    error_message = "Expected SESSION_INDEX KV namespace."
  }

  assert {
    condition     = edge_actor_namespace.sandbox_container.spec.class_name == "SandboxSessionContainer" && edge_actor_namespace.sandbox_quota.spec.class_name == "SessionQuotaCoordinator"
    error_message = "Expected SandboxSessionContainer and SessionQuotaCoordinator actor namespaces."
  }

  assert {
    condition     = edge_container.sandbox.spec.http_port == 8080 && edge_container.sandbox.spec.health_path == "/healthz"
    error_message = "Expected sandbox container on port 8080 with /healthz."
  }

  assert {
    condition     = contains(edge_worker_version.worker.spec.required_sensitive_vars, "SANDBOX_HOST_AUTH_TOKEN") && contains(edge_worker_version.worker.spec.required_sensitive_vars, "MCP_AUTH_TOKEN") && contains(edge_worker_version.worker.spec.required_sensitive_vars, "APP_SESSION_SECRET")
    error_message = "Expected host, container MCP, and session secrets in required_sensitive_vars."
  }
}

run "direct_bearer_and_custom_domain" {
  command = plan

  variables {
    project_name             = "acme-computer"
    custom_domain            = "computer.acme.org"
    published_mcp_auth_token = "0123456789abcdef0123456789abcdef"
  }

  assert {
    condition     = length(edge_worker_custom_domain.worker) == 1
    error_message = "Expected custom domain resource."
  }

  assert {
    condition     = output.launch_url == "https://computer.acme.org/gui" && output.mcp_url == "https://computer.acme.org/mcp"
    error_message = "Expected custom domain derived launch_url and mcp_url."
  }
}

run "rejects_missing_mcp_auth" {
  command = plan

  expect_failures = [edge_worker_version.worker]
}

run "rejects_reused_bearer_tokens" {
  command = plan

  variables {
    published_mcp_auth_token = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    sandbox_host_auth_token  = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  }

  expect_failures = [edge_worker_version.worker]
}

run "rejects_unbound_oidc_without_public_creation_choice" {
  command = plan

  variables {
    published_mcp_auth_token     = "0123456789abcdef0123456789abcdef"
    takosumi_accounts_issuer_url = "https://accounts.acme.org"
    oidc_client_id               = "client-comp-01"
  }

  expect_failures = [edge_worker_version.worker]
}
