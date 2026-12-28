---
section: Fixed
---

In TypeScript, code in `namespace App.Parts { ... }` finds the names of `App`, and `App` and `Parts` are symbols of their own. Before, a rename of `App.Box` was called safe although it left such a use behind, so the program no longer compiled. A name that a nested namespace keeps for itself is no longer taken for the one around it in another part of that namespace.
