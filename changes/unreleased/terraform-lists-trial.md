---
section: Internal
---

With `CODEGRAPH_RUST_TERRAFORM=1`, the Rust engine now gives complete lists of references and safe renames for Terraform. It reads only the keys of `.tfvars`, `.tfvars.json` and `terragrunt.hcl` files, so a word inside a value no longer counts as a use, and no value is stored.
