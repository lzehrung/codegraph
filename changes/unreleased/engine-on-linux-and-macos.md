---
section: Fixed
---

On Linux and macOS, Codegraph installed from npm now answers with its Rust engine, as it always did on Windows. From 3.14.0 to 3.17.0 it silently kept using the older TypeScript rules there, which are slower and less accurate. To see which one reads a project, run `codegraph doctor`: the section "Engine" lists every language. The index is rebuilt once after the update.
