---
section: Changed
---

`.tfvars`, `.tfvars.json` and `terragrunt.hcl` files are now part of the index. References of a Terraform variable are `partial` and name these files when they hold its name. `codegraph search` finds the files by the names that they set, but neither stores nor shows the values, because they can be secrets. Codegraph does not open files that `.gitignore` excludes. If such a `.tfvars` file is in the folder of a variable, a rename of the variable is not safe, and the preview names the file so that you can check it.
