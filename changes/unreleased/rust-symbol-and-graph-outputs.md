---
section: Fixed
---

Several lists for TypeScript, JavaScript and Go were wrong since 3.14.0. `codegraph implementations` left out class fields initialized with arrow functions or function expressions. `codegraph callers` failed for fields with a proven function type. `codegraph subtypes` treated a `declare module` block, which only adds members to a type, as a type of its own. File outlines listed function-type parameters and unnamed type members, crowding out other declarations; you can still look those names up directly. `codegraph graph --symbols-detailed` now shows imported names used by computed method keys and no longer records the same Go receiver call as both a call and a use.
