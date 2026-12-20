---
section: Fixed
---

Calls through closure parameters no longer count as calls to same-named functions or methods in Rust, Swift, C#, JavaScript, TypeScript, and TSX. Navigation resolves the call to the parameter, references to the outer declaration exclude it, and rename previews keep the two bindings separate.
