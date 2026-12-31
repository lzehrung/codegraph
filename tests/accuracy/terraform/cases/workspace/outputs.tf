output "main" { # @def main_output=main
  value = aws_security_group.web.id # @goto web
}

output "lost" { # @def lost
  value = var.lost
}

check "health" { # @def health
  data "aws_vpc" "probe" { # @def probe
    id = "x"
  }
  assert {
    condition     = data.aws_vpc.probe.id != "" # @goto probe
    error_message = local.template # @goto template
  }
}
