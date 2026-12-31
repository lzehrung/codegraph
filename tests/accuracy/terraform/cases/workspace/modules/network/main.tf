terraform {
  required_providers {
    aws = { # @def child_aws=aws
      source                = "hashicorp/aws"
      configuration_aliases = [aws.peer] # @def peer @goto child_aws=aws
    }
  }
}

variable "vpc_id" {} # @def child_vpc=vpc_id

variable "zones" { # @def child_zones=zones
  default = []
}

resource "aws_subnet" "first" { # @def child_subnet=first
  provider = aws.peer # @goto child_aws=aws @goto peer
  vpc_id   = var.vpc_id # @goto child_vpc=vpc_id
  count    = length(var.zones) # @goto child_zones=zones
}

output "subnet_id" { # @def subnet_id
  value = one(aws_subnet.first[*].id) # @goto child_subnet=first
}
