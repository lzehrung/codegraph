---
section: Fixed
---

With `CODEGRAPH_ENGINE=rust`, the references of a TypeScript type and of a value with the same name are one list, as in the compiler. Lists of exported names are no longer partial because of unknown values that cannot be the module. A rename of a function in `module.exports = { name }` keeps the exported key, and a rename is refused where a type from outside the project can ask for the member, also for Go methods.
