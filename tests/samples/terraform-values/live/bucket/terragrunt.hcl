terraform {
  source = "../../modules/bucket"
}

inputs = {
  retention_days = 90
}
