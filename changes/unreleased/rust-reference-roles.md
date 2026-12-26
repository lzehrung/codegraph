---
section: Fixed
---

With `CODEGRAPH_ENGINE=rust`, a reference list is no longer called complete where a string can name the member and its type does not say which one: `User["id" | "label"]`, `Pick<User, "id">`, `user[flag ? "id" : "label"]`. Such a list is `partial`, and a rename of the member is refused.
