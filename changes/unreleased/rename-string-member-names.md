---
section: Fixed
---

Outside C, C++ and Rust, renaming a member is no longer safe when a string equals its name, such as `getattr(x, "save")`, `obj["save"]` or a Go template field `{{.Title}}`. A rename does not edit strings, so the preview lists the string as an `unaccounted_occurrence`.
