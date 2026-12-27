---
section: Fixed
---

With `CODEGRAPH_ENGINE=rust`, a rename preview is unsafe for a name in `jsxFactory`, `jsxFragmentFactory` or `reactNamespace` of a `tsconfig.json`. JSX elements call that function without spelling its name, so a new one would break them.
