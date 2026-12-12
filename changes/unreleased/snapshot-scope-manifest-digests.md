---
section: Fixed
---

A warm build no longer reuses a saved detailed symbol graph after a `composer.json`, `go.mod` or other scope manifest changes while its size and modification time stay the same. The project snapshot identity now includes the scope-manifest row digests.
