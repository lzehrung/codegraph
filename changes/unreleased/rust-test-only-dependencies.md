---
section: Internal
---

The new Rust support leaves modules under `#[cfg(test)]` out of the file dependencies, as 3.17.0 does, so `codegraph cycles` does not report a cycle between a file and its tests.
