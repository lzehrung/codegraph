---
section: Fixed
---

PHP qualified class, function, and constant names resolve through a `use` alias only in their first segment. Rooted names no longer bind unrelated imports with the same last segment, even when the rooted name is not indexed.
