---
section: Fixed
---

Codegraph finds the exports of a clause that is written over several lines, such as `export { run }` with `from "./kit"` on the next line. JavaScript and TypeScript files with such a clause looked as if they did not export the name.
