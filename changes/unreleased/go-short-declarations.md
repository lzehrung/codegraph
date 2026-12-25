---
section: Fixed
---

Go `value, err := read()` now assigns an `err` that its block already declares, including parameters and named results, so go-to-definition, references, rename preview, and the detailed graph treat it as one variable. A name received by a `select` clause (`case v := <-ch:`) is now an indexed local. Go and Kotlin locals start after their declaration, so `compute := compute(x)` and `val name = name ?: return` read the outer name. A Go import path now names a package directory rather than a same-named file, so `path/filepath` no longer matches a project `path.go`, and `./pkg` no longer matches `pkg.go` or a vendored package.
