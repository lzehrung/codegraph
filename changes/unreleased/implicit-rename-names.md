---
section: Fixed
---

Rename previews no longer call an edit safe when Swift or C++ uses a name without spelling it at the call site. For example, renaming a Swift builder's `buildBlock` or a C++ range's `begin` can break code even when every written reference is updated. Swift enum cases whose spelling supplies their string value are also protected.

Swift rename previews leave declaration labels and unrelated member selectors alone. Renaming `size` no longer changes the label in `func area(size s: Int)`.
