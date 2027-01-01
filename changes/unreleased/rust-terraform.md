---
section: Changed
---

Terraform answers are more accurate and faster, because the code behind them is now written in Rust. For example, go-to-definition opens the loop for `zone` in `[for zone in var.zones : zone.id]` and the output for `module.net["a"].id`, and an `override.tf` that changes the `source` of a module counts. Only the keys of a `.tfvars` file count as uses of a variable, not words inside its values. A `.tf.json` file beside a declaration or a listed use makes a rename unsafe, without reading the JSON file. To get the older answers, set `CODEGRAPH_ENGINE=typescript`.
