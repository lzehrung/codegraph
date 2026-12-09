---
section: Internal
---

The graph dependency audit now counts a module-level instance of any class that a function changes as module state, so a cache wrapped in its own class no longer escapes the registry.
