---
section: Fixed
---

A warm build (`codegraph index`, agent sessions, and the cached library builds) now binds an import like a cold build once the file it names is restored or added: an SCSS `@use`, `@forward`, or `@import` of a Sass partial, a `from "."` import of a directory's `index` file, and a link or import that spells the whole file name, such as a Markdown link to `docs/guide.md#top`. Before, the importer kept the target unresolved until it changed, so go-to-definition, references, and the file graph missed it.
