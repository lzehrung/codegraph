---
section: Fixed
---

Resolve Python parameter and return annotations in the enclosing scope, including type parameters and unambiguous forward references. Reference and rename results include proven annotation uses without changing a same-named value parameter, and calls on the annotated class keep their call edges. Class and instance attribute renames stay unsafe when either can supply the same name and the initializer does not provably replace the class default.
