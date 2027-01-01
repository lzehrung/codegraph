---
section: Fixed
---

Zig assignments now refer to the original variable instead of creating a new symbol. For example, renaming `total` also changes `total += 2` and the assignment target in `const first, total = pair()`, but not a field key such as `.total`. Rename previews warn when a selector or label could receive the wrong edit, or an import alias has unlisted uses.
