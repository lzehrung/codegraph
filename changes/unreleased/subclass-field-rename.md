---
section: Fixed
---

Rename previews no longer mark a JavaScript method rename safe when a base class reaches it through a field that a subclass may set. For example, if an `EventEmitter` subclass supplies `this.store`, a call to `this.store.add()` in its base class can block a rename of `add` until the call's target is known.
