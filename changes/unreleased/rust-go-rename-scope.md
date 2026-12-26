---
section: Fixed
---

Go rename preview with the Rust engine now checks when a name comes into scope. It catches a binding change in any clause of a type switch, even if the clause did not previously use the switch variable, and no longer reports conflicts with a declaration that is not in scope yet or belongs to a mutually exclusive build.
