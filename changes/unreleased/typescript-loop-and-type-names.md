---
section: Fixed
---

JavaScript and TypeScript `let` and `const` variables of a plain `for` loop now belong to that loop. Two loops in one function no longer share one variable, and code after a loop, also at module level, no longer resolves to the loop variable, so renames of the outer name include those uses.
