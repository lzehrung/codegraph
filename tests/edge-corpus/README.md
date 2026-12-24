# Tree-sitter edge corpus

Edge fixtures live in `tests/edge-corpus/<language>/<scenario>/` as small multi-file projects. The shared `tests/edge-corpus.test.ts` indexes each scenario separately and reads markers only from Tree-sitter comment nodes for that language. The only language-specific marker parsing is the comment prefix list in `commentPrefixes` (for example `//` for TypeScript, `#` for Python and Ruby, and `/*` for C and SCSS). A block comment carries markers the same way as a line comment. The harness traverses the full syntax tree and fails when a parser comment contains marker-like text that was not extracted, so annotations cannot be silently skipped.

A marker goes in a line comment immediately above its code site or at the end of that site. IDs are unique within one scenario and are linked to a definition by `@def`.

- `@def <id>` identifies the definition site: the one identifier on that line spelled `<id>`. Use `@def <id>=<identifier>` when the id differs from the identifier or to pick one of several identifiers. When the declaring token is not an identifier, such as Ruby `:serial` in `attr_accessor :serial`, `@def <id>=<token>` binds to the one named leaf node spelled `<token>`. A line with zero or several matching identifiers fails.
- `@ref <id>` requires a reference to that definition on this line.
- `@not-ref <id>` requires no reference to that definition on this line. The checked source text must contain the definition spelling outside the marker comment.
- `@not-ref-block <id>` checks the full range of the outermost named syntax node (not the root) that starts on the site line. Put the marker in a comment above the opener of a multi-line string, heredoc, or nowdoc. The checked text must contain the definition spelling outside the marker comment.
- `@goto <id>` requires go-to-definition from the one identifier on this line spelled like the definition. Use `@goto <id>=<identifier>` when the site token has a different spelling, such as an import alias. When the line has no such identifier because the grammar left the name in an `ERROR` node, such as the member of an SCSS `@include ns.member;`, it binds to the one named leaf node spelled that way, as `@def` does. Zero or multiple matches fail.
- `@goto not_found=<identifier>` requires that the use remain unresolved, even with same-named decoys.
- `@coverage <id> complete|partial` checks `findReferences` coverage for the marked definition.
- `@rename <id> unsafe` requires an unsafe preview for the marked declaration. `@rename <id> safe` also requires that the preview edit the annotated line.
- `@known-gap <reason> observed=<value>` pins the failure of a paired assertion. Use `not_found` for a missing result, `none` for a missing reference, or the ID of the off-target definition for a wrong goto (`site` for a use mistaken for its own declaration). For coverage and rename, use the observed state or status. A fixed or changed result fails until the fixture is updated.

The harness requires at least 25 assertions per selected language. Use `EDGE_CORPUS_LANGS` to select a comma-separated set of languages or `EDGE_CORPUS_DIST` to replay against a built checkout. Markers are still parsed from the current fixture sources.

Multiple markers may share a comment. Example: `// @def value @coverage value complete`.

`tests/snapshots/graph-edges/edge-corpus-<language>.txt` records the resolved graph edges of every scenario. After changing a scenario, regenerate it with `npm run graph:snapshot` and review the diff.
