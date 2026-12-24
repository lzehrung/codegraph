---
section: Fixed
---

Python star imports honor static `__all__` lists and otherwise exclude underscore-prefixed names unless the export list is dynamic. Explicit imports can still name a declaration outside the list. Package initializers expose the submodules they directly load unless later bindings shadow them. `findReferences` and `previewRename` include uses through an alias of the file's own module.
