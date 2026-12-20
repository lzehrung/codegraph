---
section: Internal
---

Make waiters for the heavy lock take it in arrival order through ticket files next to the lock, so a short job queued early is no longer starved by newer jobs that happen to poll first, and list the queue in `--who-holds`.
