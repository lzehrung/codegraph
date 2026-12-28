---
section: Fixed
---

A `declare module "./app"` block can give a name of that module a value or a namespace that the module itself does not have. References of the name are now partial and its rename is unsafe. An interface that such a block declares for the first time no longer has an `extends` edge to itself.
