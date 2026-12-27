---
section: Fixed
---

With `CODEGRAPH_ENGINE=rust`, a rename preview refuses a new name that is reserved, that a scope, a type or a module already has, or that another file already takes from the module. This also covers the variables that `const { name } = require(...)` and `import { name }` give a CommonJS export, names that an enum reads, and the names that Node gives to the top of a CommonJS file, such as `module`.
