---
section: Changed
---

Codegraph now follows more names after a dot in Zig, including fields and struct methods: in a loop over `[]const Row`, `row.area()` leads to `Row.area` and `row` leads to the loop variable. On the Zig Language Server (ZLS) project, indexing was three times as fast and building the graph took 0.08 seconds instead of 1.8. With `anytype`, Codegraph may not know which method you mean, and a rename can change names your program reads while it runs. To get the old answers back, set `CODEGRAPH_ENGINE=typescript`, for example `CODEGRAPH_ENGINE=typescript codegraph goto rows.zig:7:35`.
