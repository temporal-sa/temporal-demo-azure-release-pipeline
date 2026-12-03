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
