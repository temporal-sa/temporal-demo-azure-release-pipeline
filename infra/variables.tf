variable "subscription_id" {
  description = "Azure subscription to deploy into."
  type        = string
}

variable "location" {
  description = "Azure region for every resource (closest to Temporal Cloud aws-us-west-2)."
  type        = string
  default     = "westus2"
}

variable "prefix" {
  description = "Short lowercase name prefix for all resources."
  type        = string
  default     = "relpipe"
}

variable "service_repository" {
  description = "ACR repository the release pipeline pushes the demo service to."
  type        = string
  default     = "demo-service"
}

variable "placeholder_image" {
  description = "Image the apps start on before the first release (must listen on 8080)."
  type        = string
  default     = "mcr.microsoft.com/dotnet/samples:aspnetapp"
}

variable "temporal_api_key" {
  description = "Temporal Cloud API key. Write-only: stored in Key Vault, never in Terraform state."
  type        = string
  default     = null
  sensitive   = true
  ephemeral   = true
}

variable "temporal_api_key_version" {
  description = "Bump to rotate the Temporal API key secret; 0 means don't manage the secret yet."
  type        = number
  default     = 0
}
