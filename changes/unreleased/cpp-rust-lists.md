---
section: Changed
---

C and C++ now use the Rust reader by default. For example, `codegraph refs` can follow a function across its header declaration, implementation, and callers. A function or class that is declared in several places is one entry in the symbol graph, which call and type hierarchies find from each of its places, and the graph has no import entry for every name that an `#include` brings; calls and dependencies between files are still in it. Set `CODEGRAPH_ENGINE=typescript` to compare with the older reader, and use `codegraph doctor` to see which reader is active.
