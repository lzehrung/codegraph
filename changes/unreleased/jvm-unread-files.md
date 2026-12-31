---
section: Fixed
---

If Codegraph cannot read a Java or Kotlin file, names that this file can declare are no longer reported as external. For example, `import store.Repo` counted as a library import when `store/Repo.java` could not be read. In Kotlin, a missing `actual` declaration no longer makes the one of another platform a certain answer; it is a low-confidence suggestion.
