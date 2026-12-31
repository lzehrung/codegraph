---
section: Fixed
---

`codegraph rename-preview` no longer marks some incomplete Ruby renames safe. For example, renaming `Limit` would leave `private_constant :Limit` pointing at the old name, so the preview warns instead. It also warns about Ruby callbacks such as `inherited`, related methods (including those inherited from gems), and locals used in shorthand or rebound by destructuring. When the project shows an autoloader, the preview also warns about renaming a class that matches its file name, such as `Invoice` in `invoice.rb`.
