# Sass binding audit

The audit command orders positions by a stable hash of their file, position, and spelling. The first 25 from each Sass project and all nine Docusaurus positions were checked against their written source. This is a source audit of 84 sites, not an exhaustive second evaluator.

| Project    | Sampled | Decided | Undecided | Disagreed |
| ---------- | ------: | ------: | --------: | --------: |
| Bootstrap  |      25 |      25 |         0 |         0 |
| Bulma      |      25 |      22 |         3 |         0 |
| Docusaurus |       9 |       9 |         0 |         0 |
| Minima     |      25 |      25 |         0 |         0 |

Bootstrap's `$val` in the vendor mixin updates its earlier local. Bulma's `$name` in color helpers belongs to the `@each` header. Its unevaluated `meta`, `$dark`, and `channel` uses have no runtime verdict. The repeated `heroBanner` selector in Docusaurus contributes to the same exported key, and each TSX `styles` object belongs to its own import. Minima's guarded `$color-scheme-auto` can introduce a variable or use an earlier declaration depending on the selected skin.

The mutation gate catches a wrong CSS Module owner, a nonexistent export turned into a project binding, a lost Sass call, and an unevaluated branch marked outside. It also rejects a complete list that omits a known TSX class use and applies both a valid and an incomplete Sass rename to the compiler.
