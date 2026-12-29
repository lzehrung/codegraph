---
section: Fixed
---

Python rename previews now account for assignments that give an attribute a different kind of value, and for methods used with a different receiver. For example, if `rule` can hold either a project object or a string, a call to `rule.split()` no longer makes it safe to rename the project's `split` method.
