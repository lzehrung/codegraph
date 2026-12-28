---
section: Fixed
---

In TypeScript, a `namespace App` whose `{` stands on the next line holds the names in its body. Before, a use such as `App.Box` was not found, and a rename of `Box` was called safe without it.
