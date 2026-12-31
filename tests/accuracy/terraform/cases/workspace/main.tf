terraform {
  required_providers {
    aws = { # @def aws
      source                = "hashicorp/aws"
      configuration_aliases = [aws.audit] # @def audit @goto aws
    }
  }
}

provider "aws" { # @goto aws
  region = var.region # @goto region
}

provider "aws" { # @goto aws
  alias  = "west" # @def west
  region = local.regions["west"] # @goto regions
}

# The same name stands for a resource, a data source, a module and an output.
resource "aws_vpc" "main" { # @def vpc=main
  for_each   = toset(var.zones) # @goto zones
  cidr_block = each.value
  provider   = aws.west # @goto aws @goto west
  tags       = { main = var.main } # @goto main_variable=main

  lifecycle {
    ignore_changes = [tags]
    postcondition {
      condition     = self.cidr_block != "" # @goto vpc=self
      error_message = "The network ${each.key} has no range."
    }
  }
}

data "aws_vpc" "main" { # @def vpc_data=main
  id = aws_vpc.main["a"].id # @goto vpc=main
}

module "main" { # @def network=main
  source    = "./modules/network"
  count     = 2
  vpc_id    = data.aws_vpc.main.id # @goto vpc_data=main @goto child_vpc=vpc_id
  zones = [ # @goto child_zones=zones
    for zone in var.zones : upper(zone) # @def loop_zone=zone @goto zones @goto loop_zone=zone
  ]
  providers = {
    aws      = aws
    aws.peer = aws.west # @goto west @goto peer
  }
}

module "dns" { # @def dns
  source     = "./modules/dns"
  for_each   = toset(["a"])
  name       = each.key # @goto dns_name=name
  depends_on = [
    module.main, # @goto network=main
    aws_vpc.main, # @goto vpc=main
  ]
}

module "far" { # @def far
  source  = "terraform-aws-modules/s3-bucket/aws"
  version = "4.1.0"
  bucket  = var.region # @goto region
}

locals {
  regions = { west = "us-west-2" } # @def regions
  # A `for` hides nothing of the module, and a name in it means the inner one.
  names    = { for region, zone in local.regions : region => zone } # @def names @def inner_region=region @def inner_zone=zone @goto regions @goto inner_region=region @goto inner_zone=zone
  subnets  = module.main[*].subnet_id # @def subnets @goto network=main @goto subnet_id
  first    = module.main[0].subnet_id # @def first @goto network=main @goto subnet_id
  zone     = module.dns["a"].zone # @def local_zone=zone @goto dns @goto dns_zone=zone
  far_id   = module.far.s3_bucket_id # @def far_id @goto far
  template = templatefile("${path.module}/templates/user-data.tftpl", { region = var.region }) # @def template @def template_region=region @goto region
  text     = <<-EOT
    %{for item in var.zones~} # @def text_item=item @goto zones
    ${item} ${local.first} # @goto text_item=item @goto first
    %{endfor~}
  EOT
  quoted   = "var.region" # @def quoted @not-ref region
}

resource "aws_security_group" "web" { # @def web
  vpc_id = aws_vpc.main["a"].id # @goto vpc=main

  dynamic "ingress" { # @def ingress
    for_each = var.zones # @goto zones
    content {
      cidr_blocks = [ingress.value] # @goto ingress
      dynamic "rule" {
        for_each = ingress.value # @goto ingress
        iterator = part # @def part
        content {
          name = "${part.key}-${ingress.key}" # @goto part @goto ingress
        }
      }
    }
  }
}
