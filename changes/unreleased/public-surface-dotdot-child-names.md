---
section: Fixed
---

A child directory whose name starts with two dots, such as `..helpers`, is no longer treated as outside the project. A file that re-exports from it keeps the same public surface at every checkout location, and the same name no longer drops a Git blob hash, a doctor artifact, a Rust crate scope, or a nested package manifest for external imports. `buildDeletedFileSnapshots` reads a deleted file in such a directory from a Git revision. The MCP `query_sqlite` freshness check now excludes a file under such a child of the artifact output directory, as it does for any other child of that directory, instead of reporting it as a changed source file.
