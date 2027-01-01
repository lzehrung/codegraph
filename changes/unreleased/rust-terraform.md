---
section: Changed
---

Terraform answers are more accurate. The code that finds Terraform definitions and references, and checks whether a rename is safe, is now written in Rust. For example, go-to-definition on `zone` in `[for zone in var.zones : zone.id]` opens the loop, `module.net["id"]` opens the output `id`, and `import { to = module.net.aws_vpc.main }` opens the resource in the module. If `override.tf` gives a module call another `source`, its outputs are those of the other module. `provider = aws.west` no longer opens a resource `aws.west`. Only the keys of a `.tfvars` file count as uses of a variable, not words inside its values. Files in Terraform's JSON syntax (`.tf.json`) are now part of the index: nothing reads them, so a name that stands in one has a partial list, and its rename is not safe. If an answer looks wrong, set the environment variable `CODEGRAPH_ENGINE=typescript` to use the older code.
