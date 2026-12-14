---
section: Fixed
---

Report `findReferences` as `partial` with `unresolved_import`, and `previewRename` as unsafe, for a C++ declaration that a module declared in two files exports, when a C++ file imports that module. A local, a parameter, a private member, and a declaration the module keeps to itself stay complete and safe to rename, and so does every declaration when only a file of another language spells the module. The import binds neither declarer, so the call stays unresolved, but its references were reported `complete` and the rename `safe`.
