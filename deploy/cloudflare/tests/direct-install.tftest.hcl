mock_provider "cloudflare" {
  mock_resource "cloudflare_workers_kv_namespace" {
    defaults = {
      id = "kv-00000000000000000000000000000001"
    }
  }
}

variables {
  cloudflare_account_id = "0123456789abcdef0123456789abcdef"
}

run "default_kv_plan" {
  command = plan

  variables {
    project_name                 = "acme-computer"
    cloudflare_workers_subdomain = "acme"
  }

  assert {
    condition     = cloudflare_workers_kv_namespace.session_index.title == "acme-computer-sessions"
    error_message = "Expected SESSION_INDEX KV namespace."
  }

  assert {
    condition     = output.launch_url == "https://acme-computer.acme.workers.dev/gui" && output.mcp_url == "https://acme-computer.acme.workers.dev/mcp"
    error_message = "Expected workers.dev launch_url and mcp_url."
  }
}

run "custom_domain_attachment" {
  command = plan

  variables {
    project_name         = "acme-computer"
    custom_domain        = "computer.acme.org"
    cloudflare_zone_id   = "zone-1234567890"
    attach_custom_domain = true
  }

  assert {
    condition     = length(cloudflare_workers_custom_domain.worker) == 1
    error_message = "Expected custom domain resource."
  }

  assert {
    condition     = output.launch_url == "https://computer.acme.org/gui"
    error_message = "Expected custom domain launch_url."
  }
}

run "rejects_partial_custom_domain" {
  command = plan

  variables {
    custom_domain = "computer.acme.org"
  }

  expect_failures = [cloudflare_workers_kv_namespace.session_index]
}

run "rejects_attach_without_domain" {
  command = plan

  variables {
    attach_custom_domain = true
  }

  expect_failures = [cloudflare_workers_kv_namespace.session_index]
}
