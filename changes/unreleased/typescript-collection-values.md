---
section: Fixed
---

In TypeScript, `goToDefinition` can now offer a likely definition for a member reached through an array, map, set, promise, tuple or dictionary. For example, with `rows: Row[]`, `visit` in `rows.map(row => row.visit())` can open `Row.visit`. The suggestion does not count as a reference or make a rename safe.
