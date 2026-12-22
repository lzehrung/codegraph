# Vectorless Search

`codegraph search` finds code by words when you do not know the exact name. It ranks files, symbols, text chunks, and SQL objects against your query, so a result is a declaration with a location and a reason, not a loose string match. The ranking is deterministic and lexical over a parsed symbol index and repository graph. Codegraph does not generate embeddings, call a model, or need a vector database. Use `search` to pick a starting point, then `goto`, `refs`, or `explore` for the exact answer.

## Try it on a sample project

These commands run on a small order service, described in the [CLI reference](./cli.md#sample-project). The word `tax` is in a function name, a constant, and some code text, but in no file path. Each mode ranks different evidence for the same word. The blocks leave out the `follow-up` lines that end each result.

<!-- example:search-modes:start -->

```console
$ codegraph search tax --limit 3
Analysis: native semantic
1. priceWithTax [symbol] src/pricing.ts:3:17 score=45 (code, semantic)
   symbol token match: tax
2. TAX_RATE [symbol] src/pricing.ts:1:14 score=33 (code, semantic)
   symbol token match: tax
3. OrderService (src/order-service.ts) [chunk] src/order-service.ts:12:0 score=10 (code, text)
   text token match: tax
$ codegraph search tax --mode symbol --limit 2
Analysis: native semantic
1. priceWithTax [symbol] src/pricing.ts:3:17 score=45 (code, semantic)
   symbol token match: tax
2. TAX_RATE [symbol] src/pricing.ts:1:14 score=33 (code, semantic)
   symbol token match: tax
$ codegraph search tax --mode path --limit 2
No matches for "tax"
Analysis: path-only
$ codegraph search tax --mode text --limit 2
Analysis: native semantic
1. OrderService (src/order-service.ts) [chunk] src/order-service.ts:12:0 score=10 (code, text)
   text token match: tax
2. priceWithTax (src/pricing.ts) [chunk] src/pricing.ts:3:0 score=10 (code, text)
   text token match: tax
$ codegraph search tax --mode graph --from src/invoice.ts --limit 2
Analysis: native semantic
1. priceWithTax [symbol] src/pricing.ts:3:17 score=56 (code, semantic)
   graph neighborhood match at depth 1; symbol token match: tax
2. TAX_RATE [symbol] src/pricing.ts:1:14 score=44 (code, semantic)
   graph neighborhood match at depth 1; symbol token match: tax
```

<!-- example:search-modes:end -->

- `hybrid` (the default) ranks symbols, paths, and text together. A symbol-name match outranks the same word in code text.
- `symbol` ranks declarations only, so the text matches drop out.
- `path` ranks file paths. No path contains `tax`, so the result is empty with exit status `0`.
- `text` ranks code chunks and prose by the words they contain.
- `graph` runs a bounded traversal from `--from` (`--depth`, default 1) and boosts closer matches. `invoice.ts` imports `pricing.ts`, so both declarations score 11 points above their `symbol` scores.
- `sql` ranks indexed SQL objects, for example `codegraph search "public users" --mode sql --json`.

### One result, line by line

<!-- example:search-result:start -->

```console
$ codegraph search "price with tax" --limit 1
Analysis: native semantic
1. priceWithTax [symbol] src/pricing.ts:3:17 score=293 (code, semantic)
   exact phrase match in symbol name; symbol token match: price, with, tax
   follow-up: codegraph chunk src/pricing.ts
   follow-up: codegraph deps src/pricing.ts --json
   follow-up: codegraph explain 'symbol:src%2Fpricing.ts:priceWithTax:3:17'
   follow-up: codegraph goto src/pricing.ts:3:17
   follow-up: codegraph rdeps src/pricing.ts --json
   follow-up: codegraph refs src/pricing.ts:3:17
```

<!-- example:search-result:end -->

- `Analysis: native semantic`: the native Tree-sitter parser indexed the project.
- `1. priceWithTax [symbol] src/pricing.ts:3:17`: rank, label, kind, and `file:line:column` of the declaration name.
- `score=293`: the ranking score. Compare scores within one run.
- `(code, semantic)`: the source surface (`code`, `docs`, or `config`) and the evidence kind (`semantic`, `graph`, or `text`). At equal scores, semantic results sort first.
- `exact phrase match in symbol name; ...`: why it ranks here. The words `price with tax` equal the camel-case split of `priceWithTax`, and each word matched.
- `follow-up:`: commands to run on this result. `goto` and `refs` take the printed location, and `explain` takes the handle.

## Why it feels semantic

The ranking is lexical, but the things being ranked are structural:

| Layer      | What codegraph knows                                                        |
| ---------- | --------------------------------------------------------------------------- |
| Syntax     | Symbols, definitions, exports, docstrings, and source ranges                |
| Repository | Resolved imports, dependencies, reverse dependencies, and graph distance    |
| Text       | Normalized identifiers, paths, prose chunks, SQL objects, and exact phrases |

That is why `priceWithTax` above is more than a matching string: Codegraph knows where it is defined, which files depend on it, and which commands can inspect it. "Semantic" means syntax- and symbol-aware analysis from the repository, not embedding similarity.

## How ranking works

Search follows a compact pipeline:

1. Normalize the query by splitting camel case, lowercasing with JavaScript `toLowerCase()`, and removing punctuation while preserving Unicode letters, numbers, combining marks, and `_`. Diacritics are preserved, so `cafe` and `café` remain distinct terms.
2. For natural-language queries, exclude a small syntax-term set from ranking. An identifier, a path that resolves to a discovered file, and a query that would lose every term keep all terms.
3. Gather candidates from the selected surfaces. For indexed text, retrieve exact phrases and complete-term matches before capped partial matches.
4. Score lexical evidence. Exact words and phrases beat ordered-token and substring matches.
5. Apply structural weights. Symbol-name matches outrank incidental prose; exports and nearby graph nodes can receive additional weight.
6. Sort deterministically by score, capability (semantic, then graph, then text), distinct matched rank terms, ASCII label, ASCII file path, and stable handle.

Hybrid mode is code-first by default. A direct implementation or symbol match normally outranks documentation, while `--mode text` intentionally favors prose-heavy retrieval.

With `--json`, each result also carries a stable handle, evidence, neighbors, and omission counts. For indexed text, `limits.indexedTextChunks` caps the candidates that reach final scoring, and `candidateCounts.indexedTextChunks` and `omittedCounts.indexedTextChunks` report that stage apart from `omittedCounts.results`. When `candidateCounts.indexedTextChunksLowerBound` is true, those counts are lower bounds.

## Search versus explore

`search` finds and ranks anchors. Use it when the next step needs a file, symbol, SQL object, or stable handle.

`explore` runs search and adds bounded source packets, dependency paths, reverse-dependency blast radius, candidate tests, next commands, and omission counts. Use `explore` for a concrete repository question, such as `codegraph explore "how does auth reach the database?"`, and `search` when you only need the best starting targets.

## Strengths and limits

Vectorless search is local, deterministic, explainable, and does not require embedding regeneration when the repository changes. Exact identifiers, source locations, and graph relationships remain first-class evidence rather than metadata attached after retrieval.

The tradeoff is conceptual recall. If a query and implementation share no words, docstrings, paths, SQL names, or graph bridge, codegraph may miss a synonym that embedding search would connect. Use repository terminology, add a structural `--from` anchor, or start with `explore` when the question needs several retrieval steps.
