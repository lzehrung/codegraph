---
section: Fixed
---

A rename preview is no longer safe when the new name is a reserved word, a name the language calls itself (`main`, `__init__`), an unexported Go name that another package reads, or a name that already has a meaning where the renamed one is visible: a local around an edited use, a use the renamed declaration would take over, a field of the same type, or a declaration in another file of the package, namespace or module. The preview lists the place as a conflict.
