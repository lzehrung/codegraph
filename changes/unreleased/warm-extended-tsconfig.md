---
section: Fixed
---

Agent sessions and cached builds now notice an edit to a TypeScript config that another config extends, through a chain of configs or a package-style `extends`, so a changed `paths` or `baseUrl` no longer serves a stale graph, import targets, or answers until the next full rebuild. A package-style `extends` target that is installed, deleted, or restored after the session started is noticed too. An agent session counts a changed config that it reads once against its automatic refresh limits, by its file count and its size, however the config's path is spelled. The disk caches of projects with a TypeScript config rebuild once after the upgrade.
