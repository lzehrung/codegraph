---
section: Fixed
---

Swift and PHP rename previews no longer mark a method safe to rename on its own when it overrides or implements a same-named method in the project. PHP references are also marked incomplete when a string may name the function, method, or class at runtime, so the rename preview does not silently leave it behind.
