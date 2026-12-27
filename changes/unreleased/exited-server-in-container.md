---
section: Fixed
---

In a Linux container without an init process (plain `docker run`), `codegraph server stop` no longer fails after 5 seconds although the server has stopped, and a server that crashed there is replaced instead of being reported as unavailable. On Alpine, loading the native addon no longer prints the help text of `ldd`.
