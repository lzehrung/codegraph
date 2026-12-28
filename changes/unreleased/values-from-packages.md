---
section: Fixed
---

In JavaScript and TypeScript, a value that a package gives back can be one that the project handed to it, as in `ctx.app.start()` or `this.props.store.save()`. Since 3.14.0 such a use was taken for a foreign one unless it came from a call, so the list of `start` was called complete and its rename safe. Renaming it then broke the program. This includes a value that a module of the project only passes on (`export { ctx } from "outside"`). The members of a package itself and of its classes stay foreign.
