---
section: Fixed
---

`import lib from "./lib.js"` of a CommonJS file leads to that file, and `lib.run` to its export `run`. A rename of an export is no longer called safe where `lib` itself is used as a value.
