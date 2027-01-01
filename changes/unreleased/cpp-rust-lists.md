---
section: Changed
---

C and C++ now use the Rust reader by default. For example, `codegraph refs` can follow a function across its header declaration, implementation, and callers. Set `CODEGRAPH_ENGINE=typescript` to compare with the older reader, and use `codegraph doctor` to see which reader is active.
