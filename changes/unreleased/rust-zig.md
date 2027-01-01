---
section: Changed
---

Codegraph now finds more Zig loop variables and names after a dot, including fields and struct methods: in `row.area()`, `row` leads to the loop variable and `area` to the method on `Row`. On the Zig Language Server (ZLS) project, indexing was three times as fast and building the graph took 0.08 seconds instead of 1.8. With `anytype`, Codegraph may not know which method you mean, and a rename can change names your program reads while it runs. To get the old answers back, set `CODEGRAPH_ENGINE=typescript`, as in `CODEGRAPH_ENGINE=typescript codegraph goto rows.zig:7:31`.
