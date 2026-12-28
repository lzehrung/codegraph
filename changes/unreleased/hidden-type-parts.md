---
section: Fixed
---

In TypeScript, a type from outside no longer hides one of the project beside it. With `type Props = Omit<Own, "x"> & HTMLAttributes<HTMLDivElement>`, the rename of a member of `Own` was called safe since 3.14.0, although a use such as `props.save()` kept the old name. A member that one part of such a type declares is now also found if another part cannot be worked out.
