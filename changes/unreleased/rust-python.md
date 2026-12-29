---
section: Changed
---

Python answers are more accurate and faster. The code that finds Python definitions, references and callers, and checks whether a rename is safe, is now written in Rust, as it is for Go, JavaScript and TypeScript since 3.14.0. After `self.repo = repo or Repo()`, for example, `self.repo.save()` now opens the method. The name of a module opens its file instead of the first function in it. `codegraph apisurface` follows `__all__` and says "partial" when a program computes that list. More renames are reported as not safe where Python can reach a name in a way that the code does not show, such as `getattr(obj, name)`. If an answer looks wrong, set the environment variable `CODEGRAPH_ENGINE=typescript` to use the older code.
