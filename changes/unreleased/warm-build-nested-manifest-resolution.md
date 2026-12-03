---
section: Fixed
---

A warm build (`codegraph index`, agent sessions, and the cached library builds) now re-resolves the PHP, Go, Java, and Kotlin files below a `composer.json`, `go.mod`, or `go.work` that is edited, added, or deleted, or below a Maven or Gradle build file that is added or deleted, as a cold build does. Before, those files kept resolving their imports through the old manifest, nested or at the project root, so go-to-definition, references, and the file graph still followed it. `codegraph graph-delta` reports `requiresFullGraph` for such a change to a nested manifest when the run does not name the files below it, as with `--include-glob`, because their edges move without an edit.
