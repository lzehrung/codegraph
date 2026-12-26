---
section: Fixed
---

With `CODEGRAPH_ENGINE=rust`, a member that `declare module "./other"` adds to a type of another module is found wherever a value of the type is used, and its references and renames cover every declaration that belongs to it. Where the module of such a block cannot be found, or comes from outside the project, the lists of what the block declares are reported as partial instead of complete. A JavaScript name that stands for another module in each build of a package is also followed through the clauses that re-export it.
