---
section: Fixed
---

Go `goToDefinition` on the blank identifier `_` returns `not_found` instead of another `_` declaration in the package. `_` is no longer a symbol, a reference target, a rename handle, or a detailed graph node.
