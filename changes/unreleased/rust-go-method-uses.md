---
section: Fixed
---

In the Rust engine, Go method calls no longer count as imports of package-level names in the detailed symbol graph. Calls to an imported package function still produce both edges.
