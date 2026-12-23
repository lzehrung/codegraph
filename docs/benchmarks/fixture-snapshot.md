# Fixture test matrix

This page shows, for each language, how many of its dedicated fixture tests pass, so a contributor can see which languages have a smoke suite and whether it is green. The table is generated directly from running `tests/languages/*.test.ts` with Vitest. There is no hand-curated corpus behind it: every row is a real test file, and every count is a real pass/fail result from the run that produced this file. It is not a capability matrix; for what each language supports, see the [Language coverage parity matrix](../language-parity.md).

Scope: this counts only the dedicated per-language smoke files, not a language's total coverage. Every native-runtime language is also exercised by shared cross-language suites (for example `tests/goto.test.ts`, `tests/references.test.ts`, `tests/native-semantic-parity.test.ts`, `tests/type-hierarchy-language-parity.test.ts`, `tests/call-hierarchy-language-parity.test.ts`, `tests/impact-call-compatibility/cross-language.test.ts`) that are not reflected in the counts below. TypeScript/JavaScript are undercounted the most: they are codegraph's own implementation language and default fixture, so most of the non-language-specific tests in this repo exercise them too.

Regenerate with `npm run bench:fixtures`. Verify it is current with `npm run bench:fixtures:check`.

Generated: 2026-12-23T07:40:59.975Z (Node v24.22.2)

Total across the 29 language suites: 1782 tests, 0 failed.
The tests/languages run also executed 123 tests in cross-language files that are not attributed to a language: `tests/languages/callable-consumer-matrix.test.ts`, `tests/languages/chunk-sfc.test.ts`, `tests/languages/cpp-module-incremental.test.ts`, `tests/languages/graph-captures.test.ts`, `tests/languages/import-from-captures.test.ts`, `tests/languages/query-hygiene.test.ts`.

| Language         | Status  | Tests | Test file(s)                         |
| ---------------- | ------- | ----- | ------------------------------------ |
| AsciiDoc         | passing | 9     | `tests/languages/adoc.test.ts`       |
| Astro            | passing | 6     | `tests/languages/astro.test.ts`      |
| C                | passing | 52    | `tests/languages/c.test.ts`          |
| C#               | passing | 400   | `tests/languages/csharp.test.ts`     |
| C++              | passing | 108   | `tests/languages/cpp.test.ts`        |
| CSS              | passing | 7     | `tests/languages/css.test.ts`        |
| Go               | passing | 52    | `tests/languages/go.test.ts`         |
| Handlebars       | passing | 3     | `tests/languages/hbs.test.ts`        |
| HTML             | passing | 8     | `tests/languages/html.test.ts`       |
| Java             | passing | 92    | `tests/languages/java.test.ts`       |
| JavaScript       | passing | 16    | `tests/languages/javascript.test.ts` |
| Kotlin           | passing | 93    | `tests/languages/kotlin.test.ts`     |
| Less             | passing | 7     | `tests/languages/less.test.ts`       |
| Markdown         | passing | 16    | `tests/languages/markdown.test.ts`   |
| MDX              | passing | 5     | `tests/languages/mdx.test.ts`        |
| PHP              | passing | 201   | `tests/languages/php.test.ts`        |
| Python           | passing | 136   | `tests/languages/python.test.ts`     |
| reStructuredText | passing | 4     | `tests/languages/rst.test.ts`        |
| Ruby             | passing | 48    | `tests/languages/ruby.test.ts`       |
| Rust             | passing | 95    | `tests/languages/rust.test.ts`       |
| SCSS             | passing | 147   | `tests/languages/scss.test.ts`       |
| SQL              | passing | 89    | `tests/languages/sql.test.ts`        |
| Svelte           | passing | 14    | `tests/languages/svelte.test.ts`     |
| Swift            | passing | 40    | `tests/languages/swift.test.ts`      |
| Terraform        | passing | 53    | `tests/languages/terraform.test.ts`  |
| TSX              | passing | 16    | `tests/languages/tsx.test.ts`        |
| TypeScript       | passing | 32    | `tests/languages/typescript.test.ts` |
| Vue              | passing | 15    | `tests/languages/vue.test.ts`        |
| Zig              | passing | 18    | `tests/languages/zig.test.ts`        |

This is fixture pass/fail, not a claimed-capability matrix. For claimed capability support per language, see [Language coverage parity matrix](../language-parity.md). For the fixture behind each named scenario, see [Scenario catalog](../scenario-catalog.md).
