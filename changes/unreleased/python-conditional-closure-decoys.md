---
section: Fixed
---

A nested Python function no longer points to a same-named import or module declaration when an enclosing conditional `def` binds the name. References report partial coverage and rename previews are unsafe when the closure's target cannot be proven.
