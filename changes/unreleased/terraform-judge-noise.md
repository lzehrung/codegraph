---
section: Internal
---

Repaired the Terraform answer checker: a project whose providers are configured elsewhere no longer makes every rename look unsafe. Terraform then reports one error that names another resource each time.
