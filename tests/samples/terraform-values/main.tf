variable "region" {
  type = string
}

variable "owner" {
  type = string
}

module "bucket" {
  source = "./modules/bucket"
  name   = "${var.owner}-${var.region}"
}
