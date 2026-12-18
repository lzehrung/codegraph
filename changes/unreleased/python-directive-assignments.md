---
section: Fixed
---

Python assignments, unpacking, `with` and `except` aliases, walrus targets, and `del` now stay on the variable named by `global` or `nonlocal`, so go-to-definition and rename previews do not split it into two variables. If a `global` write is the only way a variable is initialized, its first binding in source order serves as the declaration within that module.
