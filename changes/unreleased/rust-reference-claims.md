---
section: Fixed
---

With `CODEGRAPH_ENGINE=rust`, the references of a member are no longer partial because of an unknown value in a file whose code cannot have a value of its type. A name in a `declare module "./other"` block that the other module exports is found without an import. A rename of a function in `module.exports = { name }` keeps the exported key. A rename of an exported Go method is refused, because an interface of another module can need it.
