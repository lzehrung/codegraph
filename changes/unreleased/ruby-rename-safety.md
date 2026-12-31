---
section: Fixed
---

`codegraph rename-preview` warns when a Ruby rename would leave behind a use such as `private_constant :Limit`, an unplaced call, or a local binding. It also warns about related method declarations, unread bases or mixins, fixed callbacks, and classes named after files an autoloader might load. Listed inherited calls and reassignments no longer trigger those warnings. `codegraph refs` can still show a complete list when only the runtime contract or an autoloaded file name blocks a rename.
