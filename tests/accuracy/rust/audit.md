# Source audit

`node scripts/accuracy/rust/audit.mjs <pinned-corpora>` ranks the answers by SHA-256 of a fixed seed, project, source path, line and column. The first 50 in each project were checked against the surrounding source and, for a cross-file binding, the target declaration. Identical spellings, such as the `caps` argument and the closure parameter in the same call, were checked separately.

| Corpus  | Source binding checked | Outside checked | Still undecided | Disagreed |
| ------- | ---------------------: | --------------: | --------------: | --------: |
| CSV     |                     34 |              15 |               1 |         0 |
| ripgrep |                     38 |              11 |               1 |         0 |

The undecided rows remain undecided after source reading: CSV row 42 is a call on the result of `Serialize::serialize`, and ripgrep row 9 calls `SerializeStruct::serialize_field`. Both depend on serde, which is not present in the view.

- CSV outside: 1, 4, 10, 14, 15, 16, 20, 23, 25, 29, 35, 38, 40, 43, 44. All other rows except 42 bind in source.
- ripgrep outside: 2, 8, 12, 26, 32, 34, 38, 40, 46, 47, 50. All other rows except 9 bind in source.

## Safe rename audit

Ten offers from the first 33 generated programs were read in source. Six renamed `type Target` inside `impl std::ops::Deref` (`local-field`, `local-trait`, `typed-method`, `typed-pattern`, `mutable-qualified`, `mutable-readClosure`). The standard library still requires `Deref::Target`; Cargo reported E0046 and E0437.

Four renamed `contents` only inside `impl Contents for Slot` (`literal-field`, `literal-trait`, `reference-method`, `reference-pattern`). The trait still declared `Contents::contents`; Cargo reported E0046 and E0407. These are unsafe offers from Codegraph, not disagreements with the judge.

The 32 local-only `entry` previews next to a dereference operator are safe and do not belong in those counts. In `&*entry`, the `*` is outside the name edit. A sealed control checks that the two bindings are compared separately.
