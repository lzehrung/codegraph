---
section: Fixed
---

Extensionless source imports no longer resolve to unrelated same-named files, such as a Swift import resolving to JSON or a TypeScript import resolving to Ruby. This also applies to opt-in dynamic import heuristics, and warm Astro and MDX indexes now refresh relative JSON imports when their targets disappear or return.
