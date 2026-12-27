---
section: Fixed
---

With `CODEGRAPH_ENGINE=rust`, `exports.name = require("./other").name` declares a name of its own module, as it does for the TypeScript compiler, and the right side is a use of the other one. Definitions, references and renames no longer take the two for one.
