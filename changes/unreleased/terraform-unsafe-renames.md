---
section: Fixed
---

`codegraph rename-preview` could call a Terraform rename safe although it causes damage. Three cases now report `safe: false`:

- **A resource or a module.** Terraform finds what it created by its name. After a rename it deletes the old resource, such as a database, and creates a new one. The preview now reports the conflict `recreates_resource` and names the two addresses for the `moved` block that prevents this.
- **A variable that a `.tfvars`, `.tfvars.json` or `terragrunt.hcl` file sets.** Codegraph did not look at these files. References of such a variable are now `partial` and name the file.
- **A variable or an output whose name stands in a file of another language**, such as a test that reads the output.

References also include `resource.aws_vpc.main` and `depends_on = ["aws_vpc.main"]`, which were missing.

`.tfvars`, `.tfvars.json` and `terragrunt.hcl` files are part of the index from now on, and `codegraph search` finds them by the names that they set. Their values can be secrets, so search neither stores nor shows them. Codegraph does not see files that `.gitignore` excludes, and cannot warn about them.
