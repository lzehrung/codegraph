---
section: Fixed
---

Index and CLI reports now count Rust extraction, cache reuse, and source failures. Reopening a disk index can reuse Rust facts after a file is staged in Git, without retaining those facts if the source changed.
