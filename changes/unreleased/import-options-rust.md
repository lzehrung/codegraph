---
section: Changed
---

`--resolve-node-modules`, `--resolution-hint` and `--dynamic-import-heuristics` no longer switch a whole project to the older TypeScript rules. All answers are now the ones without the option, except that an import which nothing in the project explains goes where the option leads it. A resolution hint no longer applies to Go: with the hint `.`, `import "errors"` led to a file `errors.go` in the project, although it always means the package of the standard library.
