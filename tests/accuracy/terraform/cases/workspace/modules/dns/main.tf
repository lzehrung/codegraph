variable "name" {} # @def dns_name=name

resource "aws_route53_zone" "main" { # @def dns_main=main
  name = var.name # @goto dns_name=name
}

output "zone" { # @def dns_zone=zone
  value = aws_route53_zone.main.id # @goto dns_main=main
}
