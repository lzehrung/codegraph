---
section: Fixed
---

TypeScript code without semicolons is read right where a line starts with a name such as `in_use`, `in2` or `instanceof_x`. The parser took the start of the name for the operator `in` or `instanceof`, so definitions and references on that line and the one before it were missing.
