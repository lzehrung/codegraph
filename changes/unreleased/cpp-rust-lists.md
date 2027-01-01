---
section: Internal
---

The Rust rules for C and C++ now say which reference lists are complete and which renames are safe, and list every `#include`. They stay switched off, so answers for C and C++ files do not change. With these rules the symbol graph no longer has an import node for every name that an `#include` brings; calls and dependencies between files are still in it.
