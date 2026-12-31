---
section: Fixed
---

`codegraph rename-preview` could call a Terraform rename safe although it causes damage. Terraform finds what it created by its name, so after the rename of a resource or a module it deletes the old one, such as a database, and creates a new one. The preview now says `safe: false` with the conflict `recreates_resource`, and names both addresses for the `moved` block that prevents this. A rename is also no longer safe when a `.tfvars`, `.tfvars.json` or `terragrunt.hcl` file sets the variable, or when a file of another programming language, such as a test, holds the name of a variable or an output.
