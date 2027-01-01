# Source audit

The audit command in the [README](README.md) ranks written names by a stable hash of file, line, column and spelling. The first 34 per pinned project were read with their surrounding source and the reported declaration or the relevant language rule. Dependencies not available in the scored files are not project declarations.

| Project | Project binding | Outside | Undecided | Disagreed |
| ------- | --------------: | ------: | --------: | --------: |
| clap    |              21 |       6 |         7 |         0 |
| Zigup   |              25 |       8 |         1 |         0 |
| ZLS     |              27 |       6 |         1 |         0 |

- clap outside: 1, 2, 11, 15, 21, 30. Undecided: 6, 7, 17, 22, 23, 25, 27. These include inferred enum-like selectors, global error tags and selectors in `anytype` functions; the compiler token says where the name is, not which scope owns it.
- Zigup outside: 2, 4, 9, 13, 14, 17, 22, 26. Undecided: 23, a method on a value inside an `anytype` context.
- ZLS outside: 1, 11, 19, 22, 29, 34. Undecided: 17, an inferred switch tag. Row 20 is a destructured local, not a use of another `body` in the file. Row 33 is the literal import path, not an alias pointing at its own declaration.

An audit of the source and a language-server answer is not a compiler proof. The generated programs give a separate check: hide the method declaration and require compiler diagnostics at the marked calls. The marker gate separately plants mistakes in definitions, complete lists and renames.

## Primitive-name correction

The correction changed 353 existing ZLS sites and added five named underscore sites there and three in Zigup. No clap site changed. A deterministic sample from the changed ZLS sites, stratified by spelling, matched the surrounding source in all 20 cases: one named field use, 18 enum tag uses, and one enum tag declaration. The underscore sites without a ZLS binding are counted as undecided, not outside.

## Rename audit

A SHA-256 sample of 40 from the 471 unsafe previews in the visible ZLS view was replayed one preview at a time. Comparing Zig's `ast-check` diagnostics before and after confirmed 35 with new undeclared-name or missing-label errors. Five more edit the wrong written name: separate block labels (`insert_text` and `source`), a standard-library selector (`Allocator`), and literal field keys (`dependencies` and `msg`). None of the sampled findings was a checker error.
