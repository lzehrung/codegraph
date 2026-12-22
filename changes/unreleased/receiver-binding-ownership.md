---
section: Fixed
---

A receiver no longer borrows a type from a same-named outer variable when a closer binding shadows it. Unproven calls stay unresolved, and their possible references do not make a rename look safe.
