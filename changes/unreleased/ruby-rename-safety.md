---
section: Fixed
---

`codegraph rename-preview` could call a Ruby rename safe although it breaks the program. This happened when a child class defines the same method again, when a parent class calls a method that each child defines, and when `private_constant :LIMIT` still names the old constant. The preview now says that these renames are not safe. It also refuses to rename a method of a class whose parent comes from a gem, because the gem may call it.
