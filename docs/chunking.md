# Chunking

Chunking cuts a source file into pieces small enough for an embedding model or a model context. Codegraph cuts at declarations with Tree-sitter, so a chunk is a whole function or a whole method, not half of one. Each chunk stays within a token and character budget, and its ID stays the same while its text stays the same. Codegraph does not compute embeddings; it prepares the text for the model that you select.

A fixed-size split cuts wherever the count runs out, so a piece can start inside a name and end inside a body. It also shifts every later cut when you insert a line, so most pieces change after one edit. Semantic chunks keep their text and ID, so you embed again only the chunks that changed. The example below shows the difference on a real file.

- CLI: `codegraph chunk <file>` chunks one file ([CLI reference](./cli.md#chunking)).
- Library: `chunkPath()` chunks a project file as the CLI does, and `chunkIdAt()` finds the chunk at a position. `chunkFile()`, `chunkTextFile()` and `chunkSFCFile()` chunk a source string ([Library API](./library-api.md#semantic-chunking)).

## Try it on a sample project

The commands run on a small order service, described in the [CLI reference](./cli.md#sample-project). `codegraph chunk` shows how `src/handler.ts` splits with a budget of 60 tokens (the default is 400). Each line is a chunk: its lines, kind, name, and token count. An indented line is a chunk one level deeper.

<!-- example:chunking-cli:start -->

```console
$ codegraph chunk src/handler.ts --min-tokens 20 --max-tokens 60
7 chunk(s).
- src/handler.ts:1-2 import (30 tokens)
- src/handler.ts:3-9 import HttpResponse (30 tokens)
- src/handler.ts:10-18 class HttpError (28 tokens)
- src/handler.ts:19-20 function validateLine (35 tokens)
  - src/handler.ts:21-24 function validateLine (59 tokens)
- src/handler.ts:25-27 function handleCreateOrder (47 tokens)
  - src/handler.ts:28-29 function handleCreateOrder (16 tokens)
```

<!-- example:chunking-cli:end -->

The `validateLine` function is over the budget and has no members, so it splits at complete lines: its head, then a deeper chunk. The last import and the `HttpResponse` interface are small, so `minTokens` merges them into one chunk. Chunks never cut through a declaration unless the declaration itself is over the budget.

The next program uses the library, because only the library can chunk a source string, such as text that is not saved yet. Install [`@lzehrung/codegraph-core`](./library-api.md#install-and-quick-start) and save the program as `chunking.mts` in the project root. It adds a small function above `validateLine`, then counts the pieces whose text did not exist before the edit. Node.js 22.18 or newer runs the file as it is.

```ts
import { readFileSync } from "node:fs";
import { chunkPath } from "@lzehrung/codegraph-core";

const root = process.cwd();
const file = "src/handler.ts";
const before = readFileSync(`${root}/${file}`, "utf8");
// The edit adds one small function above `validateLine`.
const after = before.replace(
  "function validateLine",
  "function isBlank(text: string): boolean {\n  return !text.trim();\n}\n\nfunction validateLine",
);

// A fixed split cuts every 150 characters, wherever that falls.
const fixed = (text: string) => text.match(/[^]{1,150}/g) ?? [];
const fixedBefore = new Set(fixed(before));
const fixedNew = fixed(after).filter((piece) => !fixedBefore.has(piece));

// A semantic split cuts at declarations, and an ID covers a chunk's text.
const budget = { root, file, minTokens: 20, maxTokens: 60 };
const chunksBefore = await chunkPath({ ...budget, source: before });
const chunksAfter = await chunkPath({ ...budget, source: after });
const idsBefore = new Set(chunksBefore.map((chunk) => chunk.id));
const chunksNew = chunksAfter.filter((chunk) => !idsBefore.has(chunk.id));

console.log(`Fixed pieces:    ${fixedNew.length} of ${fixed(after).length} are new and need embedding`);
console.log(`Semantic chunks: ${chunksNew.length} of ${chunksAfter.length} are new and need embedding`);
for (const chunk of chunksNew) {
  console.log(`  lines ${chunk.startLine}-${chunk.endLine}: ${chunk.kind} ${chunk.name}`);
}
```

<!-- example:chunking-output:start -->

```console
$ node chunking.mts
Fixed pieces:    5 of 7 are new and need embedding
Semantic chunks: 1 of 8 are new and need embedding
  lines 19-22: function isBlank
```

<!-- example:chunking-output:end -->

The edit shifts every cut after it, so the fixed split has new pieces for most of the file. The semantic split has one new chunk, the new function. Every other chunk has the same text and so the same ID: nothing else needs embedding again. Pieces before an edit keep their text in both splits, so a fixed split does best when you append.

## Layouts

- `partition` (default): the chunks cut the file. Each character belongs to exactly one chunk and no two chunks overlap, so the chunks hold the file once.
- `nested`: the partition, and also each declaration inside a whole chunk as an overlapping chunk of its own, at all depths. An overlay holds the text that it would get if the declarations around it were split, so its ID is the ID of its chunk at a budget that splits them. The partition chunks get their IDs first, so each has the same ID in both layouts. Overlays never merge.

Use `nested` when each method of a small class must also have a chunk of its own. Select it with `codegraph chunk --layout nested` or the `layout` option. Text chunks are the same in both layouts.

## How a file becomes chunks

- A declaration chunk holds the whole declaration: `export`, `declare`, decorators or attributes, the signature, the body, and the comments that start their own line directly before it. A comment with a blank line after it stays out of the declaration.
- A declaration within the budget is one chunk. In the partition, the declarations inside it get no chunks of their own.
- A larger declaration with declarations inside it (its members) splits. Its head runs from its start to its first member: the signature, docs and fields. Its members, its comment runs and the code between them are chunks one level deeper, and its closing text on its last line (`}`, `end`) joins the chunk before it.
- A larger declaration without members, and an oversized head, code gap or comment run, splits at complete lines. Only a single line over the budget splits within the line. The first piece of a declaration is its head, and the other pieces are one level deeper with its type, kind and name.
- Code outside all declarations goes into `misc` chunks (kind `code`), and other comment runs into `comment` chunks. Text that starts on the line where a chunk ends, such as a trailing comment or a comma, joins that chunk.
- The whitespace between two chunks splits at its last line break. Up to and including the break, it joins the chunk before; the indentation after it joins the chunk after. Whitespace at the start of a file joins the first chunk, so no chunk holds only blank lines.
- `minTokens` merges a small chunk with the sibling chunks after it (the same parent) while the result fits the budget. A head never merges.
- A file without a chunking grammar, and a file that you chunk as text, is packed by complete lines up to the budget. `minTokens` has no effect on text.
- A Vue or Svelte component chunks block by block, each block with its own grammar. The block type comes before the chunk type (`script:function`), and the tags and the text between blocks are `code` chunks at depth 0.

## Budget

- `maxTokens` (default 400) and `maxChars` (default 16 times `maxTokens`, in UTF-16 code units) limit each chunk. `maxChars` limits text that has few tokens, such as a minified line. Oversized text splits after a line break when one fits, and else at a character boundary that never splits a surrogate pair.
- `minTokens` (default 150) sets the size below which a chunk merges with its siblings.
- The default token count is an estimate (`estimateTokens()`): a word of ASCII letters, digits and `_` counts 1 token for each 8 characters, and each other character except whitespace counts 1 token. A character outside ASCII counts as one token, so the estimate is high for words in alphabets such as Cyrillic. It estimates what model tokenizers count for source code; it is not an exact count for one model.

Each chunk stays within the budget. Only a very small `maxChars` can leave whitespace that fits in neither neighboring chunk as a chunk of its own.

## Chunk fields

| Field                      | Meaning                                                                                                                                                                                                                  |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `id`                       | The chunk ID; see [IDs](#ids).                                                                                                                                                                                           |
| `languageId`               | The chunk language, such as `typescript`, `python`, `json` or `text`.                                                                                                                                                    |
| `filePath`                 | The file path. `codegraph chunk` and `chunkPath()` give the `/`-separated path relative to the project root; `chunkFile()` and the other string chunkers give the `filePath` option as it is.                            |
| `type`                     | The label of the language: the block type (`function`, `module_var`, `type_alias`) or `misc`, `comment` and `text`. A merged chunk joins the labels with `+`.                                                            |
| `kind`                     | The normalized kind; see [Kinds](#kinds).                                                                                                                                                                                |
| `name`, `names`            | The names that the chunk declares; see [Names](#names).                                                                                                                                                                  |
| `startLine`, `endLine`     | 1-based and inclusive. `endLine` is the line where the text ends, so a chunk whose text ends with a line break does not count the empty line after it.                                                                   |
| `startOffset`, `endOffset` | UTF-16 code unit offsets into the source (JavaScript string indices; a byte order mark is offset 0), end exclusive: `source.slice(startOffset, endOffset)` is the text. A Vue or Svelte component counts from its start. |
| `text`, `tokenCount`       | The chunk text and its token count.                                                                                                                                                                                      |
| `mode`                     | `grammar` for a chunk cut from declarations, `text` for a chunk packed from lines.                                                                                                                                       |
| `fallback`                 | Present when the file did not chunk cleanly with its grammar; see [Fallbacks](#fallbacks).                                                                                                                               |
| `depth`                    | The number of declarations around the chunk, not counting the declaration that the chunk starts; 0 at file level. Text chunks are at depth 0.                                                                            |
| `parentId`                 | The ID of the chunk where the enclosing declaration starts: its head, or its whole chunk in `nested`. Absent at depth 0.                                                                                                 |

codegraph always sets `kind`, `names`, `mode`, the offsets and `depth`. This is the `HttpError` item of the JSON array that `codegraph chunk --json` prints for `src/handler.ts`, with the hash shortened to `<hash>` and `text` cut:

<!-- example:chunking-json:start -->

```console
$ codegraph chunk src/handler.ts --min-tokens 20 --max-tokens 60 --json
{
  "id": "typescript:src/handler.ts:<hash>",
  "languageId": "typescript",
  "filePath": "src/handler.ts",
  "type": "class",
  "kind": "class",
  "name": "HttpError",
  "names": ["HttpError"],
  "startLine": 10,
  "endLine": 18,
  // ...
  "tokenCount": 28,
  "mode": "grammar",
  "startOffset": 212,
  "endOffset": 349,
  "depth": 0
}
```

<!-- example:chunking-json:end -->

## Kinds

`kind` (type `ChunkKind`) is the same in all languages: `function`, `method`, `class`, `struct`, `interface`, `enum`, `type`, `impl`, `module`, `variable`, `property`, `macro`, `import`, `rule`, `element`, `statement`, `block`, `comment`, `code` or `text`.

- A `function` or `variable` declared directly inside a `class`, `struct`, `interface`, `enum` or `impl` is a `method` or `property`. A function in a function, module or namespace stays a `function`.
- Code outside declarations is `code`, comment runs are `comment`, and chunks packed from lines are `text`.
- A merged chunk takes the kind of its first declaration.

[Language parity](./language-parity.md#chunking) maps the types of each language to kinds.

## Names

`names` lists each name that the chunk's own declarations bind, in source order without repeats. Code, comment and text chunks list no names, and the declarations inside a whole chunk are not listed.

- `name` is set only when those declarations bind one name. A chunk that holds several declarations, such as a statement that binds several names or a chunk merged by `minTokens`, has no `name` and lists them all in `names`.
- Each piece of a split declaration of one name has that name. A piece of a split declaration that binds several names lists only the names whose token is in it, and has a `name` only when it holds one name that is a whole declarator, not a part of a destructuring pattern.
- Each name token is in exactly one piece, so the names that a typedef declares after the struct that it splits at (`typedef struct Node {...} Node, *NodePtr;`) go to the chunk that holds that closing text.

## IDs

An ID is `<languageId>:<filePath>:<sha256>`, and the second and later of identical chunks add `:1`, `:2` and so on. The hash covers the language, the file path, `type`, `name` and the text. Without a file path, the ID uses `unknown`.

The hash does not cover the position of the chunk, so text added or removed before a chunk does not by itself change the ID of the chunk. These changes alter IDs:

| Change                                                                | Effect on IDs                                                                                  |
| --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| An edit inside a chunk                                                | The ID of that chunk changes.                                                                  |
| A chunk is added, removed or changes size, and `minTokens` is above 1 | The merged siblings after it can group again.                                                  |
| An edit inside a declaration that splits at lines                     | Its later pieces can pack again.                                                               |
| An edit of a head                                                     | The ID of the head changes. The members keep their IDs, and their `parentId` follows the head. |
| A declaration crosses `maxTokens`                                     | It becomes a head and members, or one chunk again.                                             |
| An identical chunk is added before a repeated chunk                   | The suffixes of the later repeats change.                                                      |
| The file is renamed or moved                                          | All its IDs change.                                                                            |

`codegraph chunk` and `chunkPath()` give `filePath` relative to the project root (`--root`), so each checkout of a project gets the same IDs. IDs also depend on the layout and the budget: compare IDs only from runs with the same options. To find the ID of the chunk at a position, such as a changed line, call `chunkIdAt()` with the options that the IDs were built with.

## Fallbacks

`fallback` (`kind` and `reason`) is present only when a file did not chunk cleanly with its grammar:

- `parse-error`: the grammar parsed the file with syntax errors, so chunks near them can be missing or have wrong labels. `reason` gives the number of errors and the line of the first one.
- `query-failure`: the grammar or its chunk query could not run, so the file chunked as text. `reason` is the error message.
- `no-grammar`: the language has no chunking grammar, so the file chunked as text. This applies to Markdown, MDX, Astro, Handlebars, Razor, XAML, reStructuredText and AsciiDoc, and to a Vue or Svelte block in a language without a grammar.

JSON, YAML, unknown extensions, and text chunking that you request have `mode: "text"` and no `fallback`.

## Limits

[Language parity](./language-parity.md#chunking) gives the declarations that each language chunks and the known limits of the split, the kinds and the names. Duplicate detection cuts its units with its own chunker, so its units do not follow the rules on this page.
