---
section: Fixed
---

Go: a name declared in a `var ( ... )` block resolves from every file of its package, and a local `var` block hides a package name. Before, go-to-definition found nothing, and a rename called safe left the uses in other files unchanged.
