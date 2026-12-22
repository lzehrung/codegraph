---
section: Fixed
---

Go `goToDefinition` no longer selects a method just because an unproven local receiver has the same name as its package type. An unresolved field selector no longer points to a same-named local. `findReferences` excludes those unproven sites and keeps coverage partial for the possible members.
