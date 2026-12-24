---
section: Changed
---

One-shot CLI commands are faster. On Windows, `--version` and `--help` take less than a third of the time, and `goto`, `symbols`, `search` and `status` on an indexed project take about half. Standalone installs now start the same bundled CLI as the npm package. The CLI keeps its compiled code in `<user cache>/codegraph/compile-cache`, about 2 MB for each installed version and Node version, and keeps at most eight, removing only folders that it or Node named there. `NODE_DISABLE_COMPILE_CACHE=1` turns this off, and `NODE_COMPILE_CACHE` moves it. On Windows, one-shot commands exit without the former 100 ms wait on Node 22, 24.20 and later, and 26.7 and later. A session now notices an edit that lands while it loads.
