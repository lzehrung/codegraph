---
section: Fixed
---

A call through a JavaScript, TypeScript, or TSX `catch` parameter or `for-in` or `for-of` variable (a loop body without braces too) no longer counts as a call of a same-named import or function. Navigation resolves the call to the variable, references and rename previews of the import leave the block out, and calls outside it still reach the import. A Rust local or parameter that a macro invocation in its scope spells as `name =` or as a `{name}` format capture now keeps `findReferences` partial and its rename preview unsafe, because the macro is not expanded. No reference is added or dropped. A capture inside the initializer of a `let` names the binding that the `let` shadows, and a function, type, constant, or static of that spelling stays complete.
