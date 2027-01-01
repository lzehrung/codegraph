---
section: Internal
---

Repaired the SQL answer checker: a rename of a name that is also a word of SQL, such as `name` or `key`, no longer looks unsafe. A rename that touches a place the database has not explained counts as undecided.
