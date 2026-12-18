---
section: Fixed
---

Python `goToDefinition` and `findReferences` now recognize loop, comprehension, starred and list targets, including names nested inside tuple targets. Comprehensions bind their own loop variables, but evaluate the first iterable and bind assignment expressions outside that scope; `global` and `nonlocal` still assign the outer name. Rebinding a variable or parameter keeps its reads and writes in one reference group, including module and class-body rebindings, `del`, proven imports, and proven recursive keyword labels; unproven uses still make rename unsafe. Module attributes, `from` imports, star imports and `__all__` reach module-level declarations rather than function locals or class members, and module path segments do not count as loop variable references.
