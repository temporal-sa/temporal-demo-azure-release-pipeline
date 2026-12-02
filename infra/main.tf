# Long-lived demo infrastructure. Short-lived resources (build container groups, Container App
# revisions, traffic weights) are created and removed by the releasePipeline workflow instead.
#
# No role assignments: the demo subscription grants Contributor only, so the worker runs as the
# operator (DefaultAzureCredential -> az login) and the apps pull with a pull-only registry token.

data "azurerm_client_config" "current" {}

resource "random_string" "suffix" {
  length  = 5
  upper   = false
  special = false
}

locals {
  suffix = random_string.suffix.result
  tags = {
    demo       = "temporal-demo-azure-release-pipeline"
    managed-by = "terraform"
  }
}

resource "azurerm_resource_group" "core" {
  name     = "rg-${var.prefix}-core"
  location = var.location
  tags     = local.tags
}

resource "azurerm_resource_group" "build" {
  name     = "rg-${var.prefix}-build"
  location = var.location
  tags     = merge(local.tags, { contents = "ephemeral build servers created by the releasePipeline workflow" })
}

# --- Registry --------------------------------------------------------------------------------

resource "azurerm_container_registry" "acr" {
  name                = "acr${var.prefix}${local.suffix}"
  resource_group_name = azurerm_resource_group.core.name
  location            = var.location
  sku                 = "Basic"
  admin_enabled       = false
  tags                = local.tags
}

resource "azurerm_container_registry_scope_map" "pull" {
  name                    = "${var.prefix}-apps-pull"
  container_registry_name = azurerm_container_registry.acr.name
  resource_group_name     = azurerm_resource_group.core.name
  actions                 = ["repositories/${var.service_repository}/content/read"]
}

resource "azurerm_container_registry_token" "pull" {
  name                    = "${var.prefix}-apps-pull"
  container_registry_name = azurerm_container_registry.acr.name
  resource_group_name     = azurerm_resource_group.core.name
  scope_map_id            = azurerm_container_registry_scope_map.pull.id
}

resource "azurerm_container_registry_token_password" "pull" {
  container_registry_token_id = azurerm_container_registry_token.pull.id
  password1 {}
}

# --- Key Vault (access-policy mode: no RBAC role assignments needed) ---------------------------

resource "azurerm_key_vault" "kv" {
  name                       = "kv-${var.prefix}-${local.suffix}"
  resource_group_name        = azurerm_resource_group.core.name
  location                   = var.location
  tenant_id                  = data.azurerm_client_config.current.tenant_id
  sku_name                   = "standard"
  rbac_authorization_enabled = false
  soft_delete_retention_days = 7
  purge_protection_enabled   = false
  tags                       = local.tags
}

resource "azurerm_key_vault_access_policy" "operator" {
  key_vault_id            = azurerm_key_vault.kv.id
  tenant_id               = data.azurerm_client_config.current.tenant_id
  object_id               = data.azurerm_client_config.current.object_id
  certificate_permissions = ["Get", "List", "Create", "Update", "Delete", "Purge", "Recover"]
  key_permissions         = ["Get", "List", "Sign", "Verify"]
  secret_permissions      = ["Get", "List", "Set", "Delete", "Purge", "Recover"]
}

# Notation signing certificate: self-signed, code-signing EKU, key never leaves Key Vault.
resource "azurerm_key_vault_certificate" "signing" {
  name         = "release-signing"
  key_vault_id = azurerm_key_vault.kv.id

  certificate_policy {
    issuer_parameters {
      name = "Self"
    }
    key_properties {
      exportable = false
      key_type   = "RSA"
      key_size   = 3072
      reuse_key  = true
    }
    secret_properties {
      content_type = "application/x-pem-file"
    }
    x509_certificate_properties {
      subject            = "C=US, ST=WA, L=Seattle, O=Release Pipeline Demo, CN=release-pipeline-demo"
      validity_in_months = 12
      key_usage          = ["digitalSignature"]
      extended_key_usage = ["1.3.6.1.5.5.7.3.3"]
    }
    lifetime_action {
      action {
        action_type = "AutoRenew"
      }
      trigger {
        days_before_expiry = 30
      }
    }
  }

  depends_on = [azurerm_key_vault_access_policy.operator]
}

resource "azurerm_key_vault_secret" "temporal_api_key" {
  count            = var.temporal_api_key_version > 0 ? 1 : 0
  name             = "temporal-api-key"
  key_vault_id     = azurerm_key_vault.kv.id
  value_wo         = var.temporal_api_key
  value_wo_version = var.temporal_api_key_version
  depends_on       = [azurerm_key_vault_access_policy.operator]
}

# --- Container Apps ----------------------------------------------------------------------------

resource "azurerm_log_analytics_workspace" "logs" {
  name                = "log-${var.prefix}"
  resource_group_name = azurerm_resource_group.core.name
  location            = var.location
  sku                 = "PerGB2018"
  retention_in_days   = 30
  tags                = local.tags
}

resource "azurerm_container_app_environment" "env" {
  name                       = "cae-${var.prefix}"
  resource_group_name        = azurerm_resource_group.core.name
  location                   = var.location
  log_analytics_workspace_id = azurerm_log_analytics_workspace.logs.id
  tags                       = local.tags

  # Azure adds this profile to every new environment; declaring it keeps the plan clean.
  workload_profile {
    name                  = "Consumption"
    workload_profile_type = "Consumption"
  }
}

locals {
  apps = {
    staging = { revision_mode = "Single", app_env = "staging", feature_flags = "" }
    # The prod-only flag is what makes the bad-change scenario pass staging and fail the canary.
    prod = { revision_mode = "Multiple", app_env = "prod", feature_flags = "fast-cache" }
  }
}

resource "azurerm_container_app" "app" {
  for_each                     = local.apps
  name                         = "ca-${var.prefix}-${each.key}"
  resource_group_name          = azurerm_resource_group.core.name
  container_app_environment_id = azurerm_container_app_environment.env.id
  revision_mode                = each.value.revision_mode
  workload_profile_name        = "Consumption"
  tags                         = merge(local.tags, { environment = each.key })

  secret {
    name  = "acr-pull"
    value = azurerm_container_registry_token_password.pull.password1[0].value
  }

  registry {
    server               = azurerm_container_registry.acr.login_server
    username             = azurerm_container_registry_token.pull.name
    password_secret_name = "acr-pull"
  }

  ingress {
    external_enabled = true
    target_port      = 8080
    traffic_weight {
      latest_revision = true
      percentage      = 100
    }
  }

  template {
    min_replicas = 1
    max_replicas = 2
    container {
      name   = "service"
      image  = var.placeholder_image
      cpu    = 0.25
      memory = "0.5Gi"
      env {
        name  = "APP_ENV"
        value = each.value.app_env
      }
      env {
        name  = "FEATURE_FLAGS"
        value = each.value.feature_flags
      }
    }
  }

  lifecycle {
    # The releasePipeline workflow owns the image, revisions and traffic split after bootstrap.
    ignore_changes = [template, ingress[0].traffic_weight]
  }
}
