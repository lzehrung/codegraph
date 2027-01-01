# Swift answer audit

The `audit.mjs` command in the [README](README.md) selected 20 written names per public pin by a stable hash of their file, position and spelling. I read each selected source line and its reported declaration or undecided reason. None of the 66 decided answers contradicted the source in this sample; this does not independently prove every compiler binding.

| Pin                  | Project | Outside | Undecided | Disagreed |
| -------------------- | ------: | ------: | --------: | --------: |
| SwiftLog             |      11 |       1 |         8 |         0 |
| Swift ArgumentParser |      15 |       4 |         1 |         0 |
| Swift Numerics       |      12 |       6 |         2 |         0 |
| Swift Algorithms     |      13 |       3 |         4 |         0 |
| Kingfisher           |       1 |       0 |        19 |         0 |

- SwiftLog: `Logger.Message` in `InMemoryLogHandler.swift` opens `Message` in the other module, not the module import. `self` in a method, labels of external calls and a freestanding `#line` are undecided.
- ArgumentParser: the `key:` argument in `UsageGenerator.swift` opens that overload's written label, whereas the `command` passed to `.helpRequest` opens its local parameter. Interpolation still has a written reference: `completionFunctionPrefix` opens its declaration in `CompletionsGenerator.swift`.
- Numerics: the `cosh(z)` call reaches the static member of `Complex`, while `Float80`, `Double` and `FloatingPoint` come from the standard library. The declaration of `Complex` is shared across its extension files.
- Algorithms: `inner.index(before:)` in `Joined.swift` reaches the method in `FlattenCollection.swift`; the written `Inner` alias establishes that receiver. The same word `Index` through `Base1` in `Product.swift` is the external collection's associated type.
- Kingfisher: `Box`'s field type reaches the generic parameter in its declaration. The other sampled names are outside the six-file Linux subset, so no binding verdict was made.

The planted controls also reject a wrong method owner, a lost argument label, an inactive name marked outside, a complete list missing a written use, an incorrect call edge, a rename missing an edit, and a rename that compiles but captures a parameter. The correct rename compiles and preserves the program's output.
