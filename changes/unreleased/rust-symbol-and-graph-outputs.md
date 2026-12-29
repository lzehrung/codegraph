---
section: Fixed
---

Several lists for TypeScript, JavaScript and Go were wrong since 3.14.0. `codegraph implementations` left out methods written as arrow functions, such as `run = (a) => a` in a class. `codegraph callers` failed for a class field that holds a function. `codegraph subtypes` listed a `declare module` block, which only adds members to a type, as a type of its own. File outlines listed parameters of function types and members of unnamed types, which could push real declarations out of the outline of a large file. `codegraph graph --symbols-detailed` recorded a call of a Go method twice, as a call and as a use.
