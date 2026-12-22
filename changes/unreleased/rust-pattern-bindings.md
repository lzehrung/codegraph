---
section: Fixed
---

Resolve Rust pattern bindings in `if let`, `while let`, `let ... else`, match arms, and closure parameters. Navigation, references, rename previews, and call edges use the binding in scope rather than a same-named outer declaration. A bare pattern that names a constant or unit variant imported through a glob remains `not_found`, with partial references and an unsafe rename preview.
