---
section: Fixed
---

`codegraph implementations` now includes class fields initialized with arrow functions or function expressions, and `codegraph callers` accepts a class field with a proven function type. `codegraph subtypes` no longer treats a `declare module` block, which adds members to an existing type, as its own type. File outlines leave out function-type parameters and unnamed type members, but you can still find them by name. `codegraph graph --symbols-detailed` now shows imported names used by computed method keys and no longer records a Go receiver call as both a call and a use.
