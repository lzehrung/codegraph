variable "name" {
  type = string
}

variable "retention_days" {
  default = 30
}

resource "aws_s3_bucket" "this" {
  bucket = var.name
}
