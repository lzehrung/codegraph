---
section: Fixed
---

With `CODEGRAPH_ENGINE=rust`, imports follow `moduleSuffixes` of the nearest `tsconfig.json` and the configs it extends. `./kit` leads to `kit.web.ts` where the compiler takes that file, and a `package.json` that names `./kit.ts` means exactly that one. The use is also in the list of `kit.ts`, which a build for another platform takes, and no rename of either one is called safe.
