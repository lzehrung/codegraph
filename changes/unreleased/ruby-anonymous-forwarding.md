---
section: Fixed
---

Ruby navigation can now find a class and its methods when one method forwards an anonymous block with a call such as `tag.div class: "card", &`. Ruby symbols that name punctuation globals, such as `:$'`, also parse without losing nearby declarations.
