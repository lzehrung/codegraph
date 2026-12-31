variable "region" { # @def region
  type = string
}

variable "zones" { # @def zones
  type    = list(string)
  default = []

  validation {
    condition     = length(var.zones) > 0 # @goto zones
    error_message = "No zone."
  }
}

variable "main" {} # @def main_variable=main
