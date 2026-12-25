---
section: Fixed
---

TypeScript and TSX now parse four forms that were syntax errors: `using` as an ordinary name (and `for (using x of xs)`), `typeof import("x")` or `import("x").T[]` as a type argument, `export type * from "x"` and `export type * as ns from "x"`, and `in`/`out` variance modifiers. Go to definition, references, and rename now work in files that had these errors, and `f<typeof import("x")>(arg)` reads as a call instead of a comparison. `using x = v` and `await using x = v` now declare `x`, so navigation and rename no longer treat it as an outer name. Go to definition on a type-literal property or predefined type in a declaration header (`x` in `function pick(p: { x: number })`) now finds nothing instead of the function, so a rename from there no longer edits it.
