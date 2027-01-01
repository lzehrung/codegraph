---
section: Internal
---

Prepared the Rust engine for Terraform: it finds variables, locals, outputs, module calls, resources, data sources and the variables of `for` and `dynamic`. These files are still read by the existing rules unless a developer sets `CODEGRAPH_RUST_TERRAFORM=1`; with the switch set, no list of references is complete and no rename is safe.
