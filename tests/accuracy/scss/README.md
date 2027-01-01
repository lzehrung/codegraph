# SCSS and CSS Modules answer checker

The checker asks Dart Sass which declaration a written name reaches and PostCSS Modules which stylesheet exports a class. It compares both with Codegraph's go-to-definition, reference lists marked complete, and renames marked safe. It does not change how Codegraph answers.

## What decides a name

- **Dart Sass 2.3.0** executes the pinned entrypoints. The synchronous evaluator reports the actual variable slot, callable, argument, namespace, load, or matching extension. It distinguishes a variable update from a new local, and preserves different targets of one site across entrypoints. For example, a Minima layout may read the same variable from different skins. Only successful evaluations contribute runtime bindings.
- Sass's AST also inventories names that do not execute. Written parameters, function and mixin definitions, and literal selectors are visible without a run. An unevaluated use is undecided, not external. Sass maps are values, not symbol tables. Computed names, nonliteral path segments, and dynamically produced selectors do not become proven written bindings. Escaped spellings are supported where Sass supplies an exact range; loop and forward-list spans without a proven written token stay undecided.
- **PostCSS Modules 9.1.4** supplies the actual local class exports and composed class tokens. A CSS selector or Sass-emitted selector must map to a written class. TypeScript 6.0.3 binds an ES default import or unshadowed `require` in JS/TS to its own local receiver. The checker judges `styles.card`, `styles["card"]`, and literal `composes` separately from ordinary class and id selectors. It does not infer component props, arbitrary object flows, dynamic property keys, re-exports through JS, or HTML ownership. An ordinary selector can have uses outside Sass, so this checker cannot prove its list exhaustive.
- A safe preview is applied to a copy; Sass and the bundler run again. The checker compares proven bindings at their moved positions and the compiled CSS, allowing the requested literal selector spelling and its generated class token to change. A build error, changed binding, or other changed output is unsafe. Cases with incomplete evidence stay undecided. The hidden view leaves files on disk but out of the Codegraph index; a complete list still has to include their proven uses.

Dart Sass 1.97.3's deprecated `red()`, `green()`, and `blue()` rounded RGB channels. Dart Sass 2.3.0 removes these entry points, and `color.channel()` preserves fractions (for example, `red(rgb(207.6,0,0))` gave `208`; `color.channel()` gives `207.6`). The generated Bootstrap entrypoints provide those three legacy functions with the old rounding. They do not rewrite the pinned sources. Minima's generated entrypoints select each skin without running Jekyll. Sass's `@import` is deprecated but still evaluated; it is not a synonym for the isolated `@use` namespace.

## Codegraph 3.19.0 baseline

Full view first, then the view with some sources hidden from Codegraph. Unknown compiler bindings are not counted as wrong or missing.

| Project    |       Right |  Wrong |     Missing | False complete |
| ---------- | ----------: | -----: | ----------: | -------------: |
| Bootstrap  |   4,312/992 | 162/45 |   2,476/764 |          47/24 |
| Bulma      | 3,564/1,490 |  80/13 | 6,195/4,370 |            9/1 |
| Docusaurus |         0/0 |    0/0 |         9/7 |            0/0 |
| Minima     |     675/361 |  47/26 |     155/133 |            0/0 |

CSS Modules are a separate surface: 3.19.0 answered none of the nine Docusaurus export questions. In the generated SCSS Module program, it answered two of five questions, called one incomplete list complete, and offered a class rename that changed the meaning of a literal bracket read. The generated plain CSS Module program had no answers to its five questions. Results for ordinary selector names do not establish that other files or markup have no uses.

## Corpus and reproduction

The [pins](../../../scripts/accuracy/scss/corpus.json) cover Bootstrap's legacy imports, Bulma's forwarded modules, Minima's skins, and the Docusaurus TSX starter's CSS Modules. The checked-in projects also include the edge and sample trees, an annotated fixture, and 62 generated programs. The [audit](audit.md) records source checks and mutation controls.

Build the images from the repository root, and use an installed 3.19.0 distribution for release measurements. The Dockerfiles pin the Linux/amd64 Dart and Node images, the compiler source archive, and verifier dependency lock digests. Registry access is used only to build those images. Every judge and official release probe runs without network, host mounts, or a writable container root. No pinned project's build or application is run.

```sh
docker build --platform linux/amd64 -t codegraph-scss-judge:2.3.0 scripts/accuracy/scss
docker build --platform linux/amd64 -t codegraph-scss-release:3.19.0 - < scripts/accuracy/scss/Dockerfile.release
node scripts/accuracy/scss/generate.mjs <pinned> <answers> all --cache-dir <cache>
node scripts/accuracy/scss/prove-gate.mjs --mutants <answers>
node scripts/accuracy/scss/score.mjs <release-dist> <pinned> <report.json> all --released 3.19.0 --hidden --answers <answers> --cache-dir <cache>
```

Fetch each exact commit under `<pinned>/<id>` or `<pinned>/<id>.git>`, and use scratch directories for `<answers>` and `<cache>`. Use `-` instead of `<pinned>` for the small and generated projects. The compact manifest records source and answer digests. Only the annotated workspace's answers are bundled; each other answer is rebuilt and checked against its digest on a cache miss.
