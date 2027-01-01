---
section: Fixed
---

Zig assignments now refer to the original variable instead of creating a new symbol. For example, renaming `total` also changes `total += 2` and the assignment target in `const first, total = pair()`, but not a field key such as `.total`. Repeated or commented import aliases keep their references, and `_ = @import("api.zig").name` refers to the imported `name`. Rename previews keep proven method calls such as `self.area()` with `self: *const Self`, but warn when a selector's owner is unclear or different containers in one file declare the same name.
