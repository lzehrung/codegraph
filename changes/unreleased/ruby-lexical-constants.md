---
section: Fixed
---

Ruby constant lookup now follows the written class and module nesting across indexed files, even without `require`. Superclasses, inherited calls, references and rename previews use the same declarations instead of picking a same-named constant from another scope.
