---
section: Fixed
---

Swift optional, pattern, loop, and catch bindings now resolve to the correct local declaration instead of a same-named outer declaration. Bindings inside accessors no longer shadow names in sibling accessors or later type members. Implicit member names such as `.image` do not count as references to a same-named local.
