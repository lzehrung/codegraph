---
section: Fixed
---

`codegraph rename-preview` warns when a Ruby rename would be incomplete, for example when renaming `Limit` leaves `private_constant :Limit` pointing at the old name. It also warns about shorthand and destructured locals, unplaced calls, related method declarations, unread bases or mixins, fixed callbacks, and classes named after files an autoloader might load. `codegraph refs` can still show a complete list when the problem is a declaration, a runtime contract, or a file name rather than a missing written use.
