---
section: Changed
---

The Rust engine also reads the scripts of Vue and Svelte components, and it reads JavaScript and TypeScript in projects that have Vue, Svelte or Astro files. Such a project gets the same definitions, references, call edges and rename previews as any other. The name of an imported component opens the file of the component. A name that the markup or the styles of a component use keeps its references `partial` and its rename unsafe, as before. This now includes what a Svelte tag sets behind an arrow function, as in `<Card onclose={() => close()} {title} />`, Vue attributes with hyphens (`card-title` for `cardTitle`), a Vue binding without a value (`:card-title`), and names behind a brace in quotes (`{'}'}`). A rename in a component no longer accepts a reserved word. Of two scripts in one component, each has its own names: a rename in `<script setup>` no longer touches an export of the other script with the same name.
