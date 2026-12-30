---
section: Added
---

Go-to-definition now opens the most likely declaration where nobody can prove what a name means, and says so: `codegraph goto` adds the line `note: likely definition, not certain`, and JSON has `confidence: "low"`. This goes for JavaScript, TypeScript, Python, Go and C#. Examples are a name in the template of a Vue or Svelte component, a method beside a file that could not be read, and a helper in a class whose base comes from a package. Before, these names had no definition. Reference lists stay `partial` there, and renames stay unsafe.
