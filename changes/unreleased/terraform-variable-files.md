---
section: Changed
---

`.tfvars`, `.tfvars.json` and `terragrunt.hcl` files are now part of the index. References of a Terraform variable are `partial` and name these files when they hold its name. `codegraph search` finds the files by the names that they set, but neither stores nor shows the values, because they can be secrets. Files that `.gitignore` excludes are still not seen, so Codegraph cannot warn about them.
