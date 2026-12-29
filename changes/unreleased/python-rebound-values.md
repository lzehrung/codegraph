---
section: Fixed
---

Go-to-definition can now find `Headers.get` after a Python function replaces its `headers` parameter with `headers = Headers(headers)`. If different assignments can reach the call, Codegraph still does not choose a method unless the receiver's type is known.
