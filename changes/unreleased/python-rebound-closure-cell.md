---
section: Fixed
---

Python closure reads no longer jump to a nested function definition when an assignment also binds that name in the enclosing function. Eager reads after the assignment use the local variable when the write is proven, and the wrapper input still reads the original definition. References to either declaration are partial and rename previews are unsafe; the decorator form still has a single binding.
