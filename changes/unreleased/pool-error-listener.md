---
section: Fixed
---

A query-index or raw-query worker pool that a stopped batch or a cancelled query destroyed no longer ends the process when a worker result arrives after the destroy. The two pools now handle that late result as the native worker pool does.
