---
section: Fixed
---

In TypeScript, a type behind three or more namespaces that only hold types is found, as in `row: App.Data.Rows.Row`. Before, the references of `Row` were called complete and its rename safe without that use.
