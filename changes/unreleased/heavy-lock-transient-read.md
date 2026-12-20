---
section: Internal
---

The maintainer heavy lock retries a holder or queue record read, and a stale-record rename, that fails with a brief Windows sharing violation (EPERM, EBUSY, EACCES), instead of failing the waiting job.
