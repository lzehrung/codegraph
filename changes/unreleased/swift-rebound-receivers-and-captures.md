---
section: Fixed
---

Swift member lookup uses the binding in scope instead of a same-named outer binding. Closure bodies use their own capture bindings, while capture initializers read outer bindings. For `[x]` and `[weak x]`, references to the outer binding are now partial, and rename previews that were safe are now unsafe.
