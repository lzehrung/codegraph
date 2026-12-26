---
section: Changed
---

With `CODEGRAPH_ENGINE=rust`, the rename of a JavaScript or TypeScript member edits the members of all types that `extends` and `implements` tie together. It is refused where another type with the same members, a string, a derived name or a type from outside the project can need the old name.
