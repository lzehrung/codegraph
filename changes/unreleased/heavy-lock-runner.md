---
section: Internal
---

Add `npm run heavy -- <command>` to run any heavy local job under the same lock as `npm run merge:pr`, and report a lock file without a Codegraph holder record (such as one left by `flock`) instead of failing to parse it.
