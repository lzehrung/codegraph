---
section: Internal
---

The maintainer's heavy-job lock no longer waits for a holder whose process ID went to another process, as after a restart of the machine. It now compares when that process started, as it already did for waiting jobs.
