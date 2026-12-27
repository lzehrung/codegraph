---
section: Changed
---

The Rust engine also reads the scripts of Vue and Svelte components, and it reads JavaScript and TypeScript in projects that have Vue, Svelte or Astro files. Such a project gets the same definitions, references, call edges and rename previews as any other. The name of an imported component opens the file of the component. A name that the markup or the styles of a component use keeps its references `partial` and its rename unsafe, as before. A rename in a component no longer accepts a reserved word.
