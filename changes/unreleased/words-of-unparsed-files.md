---
section: Fixed
---

With `cacheStrict: false`, an index that was opened again could keep the old words of an HTML, Markdown, Handlebars, or Razor file, a `.tfvars` file, or a Ruby template after an edit that kept its size and time. A rename that broke the new text then looked safe. Codegraph now compares the content of files that Git does not track, and reads such a file again.
