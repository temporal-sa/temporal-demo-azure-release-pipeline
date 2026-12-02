output "subscription_id" { value = var.subscription_id }
output "location" { value = var.location }
output "core_resource_group" { value = azurerm_resource_group.core.name }
output "build_resource_group" { value = azurerm_resource_group.build.name }
output "acr_name" { value = azurerm_container_registry.acr.name }
output "acr_login_server" { value = azurerm_container_registry.acr.login_server }
output "service_repository" { value = var.service_repository }
output "key_vault_name" { value = azurerm_key_vault.kv.name }
output "key_vault_uri" { value = azurerm_key_vault.kv.vault_uri }
output "signing_key_id" {
  description = "Signing certificate ID for the notation azure-kv plugin (versionless: always the current version)."
  value       = azurerm_key_vault_certificate.signing.versionless_id
}
output "signing_cert_subject" { value = "C=US, ST=WA, L=Seattle, O=Release Pipeline Demo, CN=release-pipeline-demo" }
output "staging_app" { value = azurerm_container_app.app["staging"].name }
output "prod_app" { value = azurerm_container_app.app["prod"].name }
output "staging_url" { value = "https://${azurerm_container_app.app["staging"].ingress[0].fqdn}" }
output "prod_url" { value = "https://${azurerm_container_app.app["prod"].ingress[0].fqdn}" }
