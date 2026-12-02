---
section: Fixed
---

On a Windows ReFS volume, such as a Dev Drive, `codegraph index`, `codegraph graph`, `codegraph file`, `codegraph rename-preview`, the MCP workspace config, and the `buildProjectIndexFromFiles` and `getCodegraphFileView` library functions no longer fail on every file with `File changed between verification and open` under Node 22.16 and the other Node releases that bundle libuv 1.49 or 1.50 (Node 23.1 through 23.11 and Node 24.0 and 24.1). Those libuv versions report a wrong volume number for a path-based `stat` on ReFS, so the check took every file for a swapped one. The check still compares the inode and the creation time and rejects a file replaced after it was verified, and its error now lists the fields that changed with their values.
