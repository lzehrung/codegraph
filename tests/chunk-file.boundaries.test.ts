import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { LANG_CONFIGS } from "../src/bootstrap/tree-sitter-languages.js";
import { chunkFile } from "../src/chunking/chunk-file.js";
import { chunkSFCFile } from "../src/chunking/chunk-sfc.js";
import type { Chunk, ChunkLayout } from "../src/chunking/types.js";
import { chunkTextFile } from "../src/chunking/chunk-text-file.js";
import {
  chunksOf,
  countWords,
  expectChunkInvariants,
  expectLayoutsAgree,
  lastLineOfText,
  textOfChunkNamed,
} from "./helpers/chunks.js";

/** The type, name and line range of every chunk. */
const shapeOf = (chunks: readonly Chunk[]) =>
  chunks.map((chunk) => [chunk.type, chunk.name, chunk.startLine, chunk.endLine]);

const samplesDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "languages", "samples");

describe("chunk line ranges", () => {
  it("ends a node that includes its newline on its own line", () => {
    const chunks = chunksOf("c", "#define MAX_ITEMS 10\n#define MIN_ITEMS 1\n");
    const macros = chunks.filter((chunk) => chunk.type === "macro");

    expect(macros.map((chunk) => [chunk.name, chunk.startLine, chunk.endLine, chunk.text])).toEqual([
      ["MAX_ITEMS", 1, 1, "#define MAX_ITEMS 10\n"],
      ["MIN_ITEMS", 2, 2, "#define MIN_ITEMS 1\n"],
    ]);
  });

  it("keeps every chunk's endLine on the line its text ends", () => {
    const sources: Array<[string, string]> = [
      ["c", "#include <stdio.h>\n#define LIMIT 3\nint main(void) {\n  return LIMIT;\n}\n"],
      ["cpp", "#define SQUARE(x) ((x) * (x))\nint area(int side) {\n  return SQUARE(side);\n}\n"],
      ["rust", "/// A point.\n/// Second line.\npub struct Point {\n    x: i32,\n}\n\n/// Origin.\nfn origin() {}\n"],
    ];
    for (const [languageKey, source] of sources) {
      for (const chunk of chunksOf(languageKey, source)) {
        expect(chunk.endLine, `${languageKey} ${chunk.type} ${JSON.stringify(chunk.text)}`).toBe(lastLineOfText(chunk));
      }
    }
  });
});

describe("chunk whitespace and nesting", () => {
  it("gives the blank lines after a declaration to the chunk that ends it, its last member's when it splits", () => {
    const source = "class A:\n    def run(self):\n        return 1\n\n\ndef helper():\n    return 2\n";
    const run = "    def run(self):\n        return 1\n\n\n";
    const whole = chunksOf("python", source);
    const split = chunksOf("python", source, 1, 5, countWords);
    const nested = chunksOf("python", source, 1, 400, undefined, "nested");

    expect(shapeOf(whole)).toEqual([
      ["class", "A", 1, 5],
      ["function", "helper", 6, 7],
    ]);
    expect(whole[0]?.text).toBe("class A:\n    def run(self):\n        return 1\n\n\n");
    // At five words the class splits: its head ends at the line break before its member, which starts with its
    // indentation and ends with the blank lines after the class.
    expect(split.map((chunk) => [chunk.type, chunk.name, chunk.depth, chunk.text])).toEqual([
      ["class", "A", 0, "class A:\n"],
      ["function", "run", 1, run],
      ["function", "helper", 0, "def helper():\n    return 2\n"],
    ]);
    expect(split[1]?.parentId).toBe(split[0]?.id);
    // The nested layout adds the member as an overlay with that text, so its ID is the one the split gives it.
    expect(nested.map((chunk) => [chunk.type, chunk.name, chunk.depth, chunk.startLine, chunk.endLine])).toEqual([
      ["class", "A", 0, 1, 5],
      ["function", "run", 1, 2, 5],
      ["function", "helper", 0, 6, 7],
    ]);
    expect(nested[1]).toMatchObject({ id: split[1]?.id, text: run, parentId: nested[0]?.id });
    for (const [label, chunks, layout] of [
      ["whole", whole, "partition"],
      ["split", split, "partition"],
      ["nested", nested, "nested"],
    ] as const) {
      expectChunkInvariants(source, chunks, `trailing python ${label}`, layout);
    }
  });

  it("keeps a typedef whole with the blank lines after it, and overlays its struct with the text a split gives it", () => {
    const source = "typedef struct Pair {\n  int left;\n} Pair;\n\n\nint first(Pair pair) {\n  return pair.left;\n}\n";
    const partition = chunksOf("c", source);
    const nested = chunksOf("c", source, 1, 400, undefined, "nested");

    expect(partition.map((chunk) => [chunk.type, chunk.text])).toEqual([
      ["type", "typedef struct Pair {\n  int left;\n} Pair;\n\n\n"],
      ["function", "int first(Pair pair) {\n  return pair.left;\n}\n"],
    ]);
    // Split, the typedef's head is `typedef`: the space after it has no line break, so it joins the struct, and the
    // ` Pair;` on the struct's last line and the blank lines after the typedef join it too.
    expect(nested.map((chunk) => [chunk.type, chunk.depth, chunk.text])).toEqual([
      ["type", 0, "typedef struct Pair {\n  int left;\n} Pair;\n\n\n"],
      ["struct", 1, " struct Pair {\n  int left;\n} Pair;\n\n\n"],
      ["function", 0, "int first(Pair pair) {\n  return pair.left;\n}\n"],
    ]);
    expectChunkInvariants(source, partition, "c typedef");
    expectChunkInvariants(source, nested, "c typedef nested", "nested");
  });

  it("merges small chunks only with siblings under one parent, never a head, and never merges overlays", () => {
    const source = [
      "const small = 1;",
      "export class Box {",
      "  a() { return 1; }",
      "  b() { return 2; }",
      "  c() {",
      "    return [1, 2, 3, 4, 5, 6, 7, 8].map((value) => value * 2);",
      "  }",
      "}",
      "const after = 2;",
      "",
    ].join("\n");
    const c = "  c() {\n    return [1, 2, 3, 4, 5, 6, 7, 8].map((value) => value * 2);\n  }\n}\n";
    const merged = chunksOf("typescript", source, 20, 40);

    // The constant before the class stays apart from its head, the two short methods merge into a chunk that lists
    // both names and takes neither as its name, and the constant after the class stays apart from its last member,
    // whose parent differs.
    expect(merged.map((chunk) => [chunk.type, chunk.name, chunk.names, chunk.depth, chunk.text])).toEqual([
      ["module_var", "small", ["small"], 0, "const small = 1;\n"],
      ["class", "Box", ["Box"], 0, "export class Box {\n"],
      ["method", undefined, ["a", "b"], 1, "  a() { return 1; }\n  b() { return 2; }\n"],
      ["method", "c", ["c"], 1, c],
      ["module_var", "after", ["after"], 0, "const after = 2;\n"],
    ]);
    expectChunkInvariants(source, merged, "sibling merge");

    // At the default budget the whole file merges into one chunk, under which the overlays stay apart.
    const nested = chunksOf("typescript", source, 150, 400, undefined, "nested");
    expect(
      nested.map((chunk) => [chunk.type, chunk.name, chunk.names, chunk.depth, chunk.startLine, chunk.endLine]),
    ).toEqual([
      ["module_var+class+module_var", undefined, ["small", "Box", "after"], 0, 1, 9],
      ["method", "a", ["a"], 1, 3, 3],
      ["method", "b", ["b"], 1, 4, 4],
      ["method", "c", ["c"], 1, 5, 8],
    ]);
    expect(nested.slice(1).every((chunk) => chunk.parentId === nested[0]?.id)).toBe(true);
    expectChunkInvariants(source, nested, "sibling merge nested", "nested");
  });

  it("joins a byte-order mark and leading blank lines to the first chunk", () => {
    const source = "\uFEFF\n\nfunction first() {\n  return 1;\n}\n";
    const chunks = chunksOf("typescript", source);

    expect(chunks.map((chunk) => [chunk.type, chunk.startLine, chunk.endLine, chunk.text])).toEqual([
      ["function", 1, 5, "\uFEFF\n\nfunction first() {\n  return 1;\n}\n"],
    ]);
    expectChunkInvariants(source, chunks, "bom");
  });

  it("returns no chunks for empty or whitespace-only input", () => {
    for (const source of ["", "  \n\t\n", "\uFEFF\n"]) {
      expect(chunksOf("typescript", source)).toEqual([]);
      expect(chunkTextFile({ source, languageId: "text" })).toEqual([]);
    }
  });

  it("keeps the invariants for every language sample in both layouts, splitting declarations at small budgets", () => {
    let heads = 0;
    for (const sampleFile of fs.readdirSync(samplesDir)) {
      const source = fs.readFileSync(path.join(samplesDir, sampleFile), "utf8");
      const extension = path.extname(sampleFile).slice(1);
      for (const [minTokens, maxTokens] of [
        [1, 24],
        [1, 120],
        [20, 60],
        [150, 400],
      ] as const) {
        const chunkSample = (layout: ChunkLayout) => {
          if (extension === "vue" || extension === "svelte") {
            return chunkSFCFile({ source, filePath: sampleFile, framework: extension, minTokens, maxTokens, layout });
          }
          return chunksOf(sampleFile.split(".")[0]!, source, minTokens, maxTokens, undefined, layout);
        };
        const label = `${sampleFile} ${minTokens}/${maxTokens}`;
        const partition = chunkSample("partition");
        const nested = chunkSample("nested");
        expectChunkInvariants(source, partition, label);
        expectChunkInvariants(source, nested, `${label} nested`, "nested");
        expect(
          partition.every((chunk) => chunk.tokenCount <= maxTokens),
          `${label} maxTokens`,
        ).toBe(true);
        // The nested layout holds the partition chunks unchanged, matched by their source ranges.
        expectLayoutsAgree(partition, nested, label);
        heads += new Set(partition.flatMap((chunk) => (chunk.parentId ? [chunk.parentId] : []))).size;
      }
    }
    // The small budgets split declarations in several samples, so heads and their members are covered.
    expect(heads).toBeGreaterThan(10);
  });

  it("keeps each partition chunk's ID in the nested layout when an overlay repeats its text, and suffixes the overlay", () => {
    // Minimized from Flask's tests/test_appctx.py and Okio's Buffer.kt, and a smaller form: a declaration inside a
    // whole chunk repeats the type, name and text of a later member of a split declaration.
    const repeatsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "chunk-id-repeats");
    for (const [fileName, languageKey, maxTokens, name] of [
      ["flask-teardowns.py", "python", 120, "cleanup"],
      ["okio-streams.kt", "kotlin", 120, "close"],
      ["repeated-cleanups.py", "python", 30, "cleanup"],
    ] as const) {
      const source = fs.readFileSync(path.join(repeatsDir, fileName), "utf8");
      const partition = chunksOf(languageKey, source, 1, maxTokens);
      const nested = chunksOf(languageKey, source, 1, maxTokens, undefined, "nested");
      expectChunkInvariants(source, partition, fileName);
      expectChunkInvariants(source, nested, `${fileName} nested`, "nested");
      expectLayoutsAgree(partition, nested, fileName);
      const [repeated, ...others] = partition.filter((chunk) => chunk.name === name);
      expect(others, fileName).toEqual([]);
      expect(repeated?.id, fileName).toMatch(/:[0-9a-f]{64}$/);
      // The overlay with the same text before it gets the next occurrence suffix, not the partition chunk's ID.
      const overlays = nested.filter((chunk) => chunk.name === name && chunk.startOffset! < repeated!.startOffset!);
      expect(
        overlays.map((chunk) => [chunk.text, chunk.id]),
        fileName,
      ).toEqual([[repeated!.text, `${repeated!.id}:1`]]);
    }
  });

  it("tiles a text-chunked file and a file whose chunk query fails, at depth 0", () => {
    for (const sampleFile of fs.readdirSync(samplesDir)) {
      const source = fs.readFileSync(path.join(samplesDir, sampleFile), "utf8");
      for (const maxTokens of [24, 400]) {
        const text = chunkTextFile({ source, filePath: sampleFile, maxTokens });
        expectChunkInvariants(source, text, `${sampleFile} text ${maxTokens}`);
        expect(text.every((chunk) => chunk.depth === 0 && chunk.mode === "text")).toBe(true);
      }
    }
    const language = { ...LANG_CONFIGS.typescript!, queryText: "(no_such_node) @chunk.block.x" };
    const source = "export class Service {\n  run() {\n    return 1;\n  }\n}\n";
    for (const layout of ["partition", "nested"] as const) {
      const chunks = chunkFile({ language, source, filePath: "broken.ts", minTokens: 1, maxTokens: 6, layout });
      expectChunkInvariants(source, chunks, `query failure ${layout}`, layout);
      expect(chunks.map((chunk) => [chunk.text, chunk.depth, chunk.fallback?.kind])).toEqual([
        ["export class Service {\n", 0, "query-failure"],
        ["  run() {\n", 0, "query-failure"],
        ["    return 1;\n  }\n}\n", 0, "query-failure"],
      ]);
    }
  });
});

describe("JavaScript and TypeScript declarations", () => {
  it("chunks a method as its whole declaration with modifiers, decorators and a multi-line signature", () => {
    const source = [
      "export class Greeter {",
      "  @Log()",
      "  public async greet(",
      "    name: string,",
      "  ): Promise<string> {",
      "    return `hi ${name}`;",
      "  }",
      "}",
      "",
    ].join("\n");
    const nested = chunksOf("typescript", source, 1, 400, undefined, "nested");
    const split = chunksOf("typescript", source, 1, 30);
    const greet =
      "  @Log()\n  public async greet(\n    name: string,\n  ): Promise<string> {\n    return `hi ${name}`;\n  }\n}\n";

    // Split at 30 tokens, the method is a member chunk that starts with its indentation and holds the class's closing
    // brace; the nested layout overlays the same text on the whole class.
    expect(split.map((chunk) => [chunk.type, chunk.name, chunk.depth, chunk.text])).toEqual([
      ["class", "Greeter", 0, "export class Greeter {\n"],
      ["method", "greet", 1, greet],
    ]);
    expect(nested.map((chunk) => [chunk.type, chunk.name, chunk.depth, chunk.text])).toEqual([
      ["class", "Greeter", 0, source],
      ["method", "greet", 1, greet],
    ]);
    expect(nested[1]?.id).toBe(split[1]?.id);
    expect(chunksOf("typescript", source).map((chunk) => chunk.text)).toEqual([source]);
  });

  it("chunks exported functions and function-valued variables with `export`", () => {
    const source = [
      "export const handler = async (req: Request) => {",
      '  return new Response("ok");',
      "};",
      "",
      "export default function main() {",
      "  return 1;",
      "}",
      "",
      "export const double = (value: number) => value * 2;",
      "",
    ].join("\n");
    const functions = chunksOf("typescript", source)
      .filter((chunk) => chunk.type === "function")
      .map((chunk) => [chunk.name, chunk.text]);

    expect(functions).toEqual([
      ["handler", 'export const handler = async (req: Request) => {\n  return new Response("ok");\n};\n\n'],
      ["main", "export default function main() {\n  return 1;\n}\n\n"],
      ["double", "export const double = (value: number) => value * 2;\n"],
    ]);
  });

  it("names functions under object keys and class fields and gives anonymous callbacks no chunk", () => {
    const source = [
      "class Panel {",
      "  open = () => {",
      "    this.visible = true;",
      "  };",
      "}",
      "",
      "const handlers = {",
      "  start: function () {",
      "    run();",
      "  },",
      "};",
      "",
      'app.get("/", (c) => {',
      '  return c.text("ok");',
      "});",
      "",
    ].join("\n");
    const chunks = chunksOf("javascript", source);
    const nested = chunksOf("javascript", source, 1, 400, undefined, "nested");

    // The class and the object fit, so the partition keeps them whole and the nested layout overlays their named
    // functions, each with the punctuation on its last line and the closing text of the last member.
    expect(chunks.map((chunk) => [chunk.type, chunk.name, chunk.startLine, chunk.endLine])).toEqual([
      ["class", "Panel", 1, 6],
      ["module_var", "handlers", 7, 12],
      ["misc", undefined, 13, 15],
    ]);
    expect(textOfChunkNamed(nested, "open")).toBe("  open = () => {\n    this.visible = true;\n  };\n}\n\n");
    expect(textOfChunkNamed(nested, "start")).toBe("  start: function () {\n    run();\n  },\n};\n\n");
    const unnamedFunctions = nested.filter((chunk) => /^(function|method)$/.test(chunk.type) && !chunk.name);
    expect(unnamedFunctions).toEqual([]);
    expect(chunks.find((chunk) => chunk.text.includes("app.get"))?.type).toBe("misc");
  });

  it("chunks TSX components and declared namespaces as whole declarations", () => {
    const component = chunksOf("tsx", "export function Button({ label }: Props) {\n  return <b>{label}</b>;\n}\n");
    expect(component.find((chunk) => chunk.name === "Button")?.text).toBe(
      "export function Button({ label }: Props) {\n  return <b>{label}</b>;\n}\n",
    );

    const ambient = chunksOf("typescript", "declare namespace Tools {\n  function build(): void;\n}\n");
    expect(ambient.find((chunk) => chunk.name === "Tools")?.text).toBe(
      "declare namespace Tools {\n  function build(): void;\n}\n",
    );
  });

  it("chunks an anonymous default export of a function or arrow as its whole statement", () => {
    const functionSource = "const limit = 3;\n\nexport default function (value) {\n  return value * limit;\n}\n";
    const arrowSource = "export default async (value) => {\n  return value;\n};\n";
    for (const languageKey of ["javascript", "typescript", "tsx"]) {
      expect(chunksOf(languageKey, functionSource).map((chunk) => [chunk.type, chunk.name, chunk.text])).toEqual([
        ["module_var", "limit", "const limit = 3;\n\n"],
        ["function", undefined, "export default function (value) {\n  return value * limit;\n}\n"],
      ]);
      expect(chunksOf(languageKey, arrowSource).map((chunk) => [chunk.type, chunk.name, chunk.text])).toEqual([
        ["function", undefined, arrowSource],
      ]);
    }
  });

  it("chunks a statement that binds several names as one unnamed chunk that lists every name", () => {
    const source = [
      "export function before() {",
      "  return 0;",
      "}",
      "",
      'export const firstHandler = () => "a", secondHandler = () => "b";',
      "export const first = () => {",
      "  // explains first",
      "  return 1;",
      "}, second = (n) => n + 2;",
      "",
      "const LIMIT = 3, run = () => LIMIT;",
      "export const alpha = 1,",
      "  /** orbitalBeacon identifies this handler. */",
      "  zulu = () => 2;",
      "",
      "export const after = () => 3;",
      "",
    ].join("\n");
    for (const languageKey of ["javascript", "typescript", "tsx"]) {
      const chunks = chunksOf(languageKey, source);

      // Each statement is one `module_var` chunk with every binding in `names` and none as its `name`, and a comment
      // between its bindings stays in it; the single-binding declarations keep their names.
      expect(
        chunks.map((chunk) => [chunk.type, chunk.kind, chunk.name, chunk.names, chunk.startLine, chunk.endLine]),
      ).toEqual([
        ["function", "function", "before", ["before"], 1, 4],
        ["module_var", "variable", undefined, ["firstHandler", "secondHandler"], 5, 5],
        ["module_var", "variable", undefined, ["first", "second"], 6, 10],
        ["module_var", "variable", undefined, ["LIMIT", "run"], 11, 11],
        ["module_var", "variable", undefined, ["alpha", "zulu"], 12, 15],
        ["function", "function", "after", ["after"], 16, 16],
      ]);
      expect(chunks[1]?.text).toBe('export const firstHandler = () => "a", secondHandler = () => "b";\n');
      expect(chunks[2]?.text).toContain("  // explains first\n");
      expect(chunks[4]?.text).toContain("  /** orbitalBeacon identifies this handler. */\n");
      expectChunkInvariants(source, chunks, languageKey);
    }
  });

  it("lists the names a destructured declarator binds one level deep, so its statement is one chunk of them all", () => {
    const patterns: Array<[string, string[]]> = [
      ["{ zulu } = { zulu: 2 }", ["alpha", "zulu"]],
      ["[zulu] = [2]", ["alpha", "zulu"]],
      ["{ zulu = 3, ...rest } = other", ["alpha", "zulu", "rest"]],
      ["[, zulu = 4] = pair", ["alpha", "zulu"]],
      ["{ key: zulu, other: renamed = 5 } = pair", ["alpha", "zulu", "renamed"]],
      // A name nested deeper in a pattern is not listed, and the statement still takes no name.
      ["{ outer: { zulu } } = pair", ["alpha"]],
    ];
    for (const languageKey of ["javascript", "typescript", "tsx"]) {
      for (const keyword of ["const", "var"]) {
        for (const [pattern, names] of patterns) {
          const label = `${languageKey} ${keyword} ${pattern}`;
          const source = [
            `export ${keyword} alpha = () => 1,`,
            "  /** orbitalBeacon identifies the destructured binding. */",
            `  ${pattern};`,
            "",
          ].join("\n");
          const chunks = chunksOf(languageKey, source);

          // The comment before the destructured binding is part of the statement's chunk, not of `alpha`.
          expect(
            chunks.map((chunk) => [chunk.type, chunk.kind, chunk.name, chunk.names]),
            label,
          ).toEqual([["module_var", "variable", undefined, names]]);
          expect(chunks[0]?.text, label).toBe(source);
          expectChunkInvariants(source, chunks, label);
        }
      }
    }
  });

  it("counts a destructured declarator wherever it stands, and keeps single declarations named", () => {
    const multiple = [
      "export const { first } = source, second = () => 2;",
      "export const { left } = source, [right] = list;",
      "export const { lone } = source;",
      "",
    ].join("\n");
    for (const languageKey of ["javascript", "typescript", "tsx"]) {
      const chunks = chunksOf(languageKey, `${multiple}export const keeper = () => 4;\n`);

      // A pattern before the identifier counts too; one destructuring declarator alone is no chunk of its own.
      expect(chunks.map((chunk) => [chunk.type, chunk.name, chunk.names, chunk.startLine, chunk.endLine])).toEqual([
        ["module_var", undefined, ["first", "second"], 1, 1],
        ["module_var", undefined, ["left", "right"], 2, 2],
        ["misc", undefined, [], 3, 3],
        ["function", "keeper", ["keeper"], 4, 4],
      ]);
      // A single declaration of the same name elsewhere keeps its name.
      expect(shapeOf(chunksOf(languageKey, "export const second = () => 3;\n")), languageKey).toEqual([
        ["function", "second", 1, 1],
      ]);
    }
  });

  it("lists in each piece of a split statement the names whose tokens lie in it, and names every piece of one name", () => {
    const source = [
      "export const configureRoutes = () => {",
      "  return [",
      '    { channel: "first", supported: true },',
      '    { channel: "second", supported: true },',
      "  ];",
      "},",
      '  destinationBeacon = () => "uniqueCompass",',
      "  { zulu } = other;",
      "",
    ].join("\n");
    const tokens: Array<[number, string]> = [
      [source.indexOf("configureRoutes ="), "configureRoutes"],
      [source.indexOf("destinationBeacon ="), "destinationBeacon"],
      [source.indexOf("zulu }"), "zulu"],
    ];
    const startingIn = (chunk: Chunk) =>
      tokens.filter(([start]) => chunk.startOffset! <= start && start < chunk.endOffset!).map(([, name]) => name);
    for (const languageKey of ["javascript", "typescript", "tsx"]) {
      const chunks = chunksOf(languageKey, source, 1, 6, countWords);

      // Every piece has the statement's type and kind, and lists only the names whose tokens lie in it, so a
      // piece of the first binding's body lists none.
      expect(chunks.length, languageKey).toBeGreaterThan(3);
      expect(
        chunks.map((chunk) => [chunk.type, chunk.kind, chunk.names]),
        languageKey,
      ).toEqual(chunks.map((chunk) => ["module_var", "variable", startingIn(chunk)]));
      expect(
        chunks.flatMap((chunk) => chunk.names),
        languageKey,
      ).toEqual(["configureRoutes", "destinationBeacon", "zulu"]);
      // The one identifier declarator a piece holds names it; a destructuring pattern names no piece.
      expect(
        chunks.flatMap((chunk) => (chunk.name === undefined ? [] : [chunk.name])),
        languageKey,
      ).toEqual(["configureRoutes", "destinationBeacon"]);
      expect(chunks.find((chunk) => chunk.names?.includes("zulu"))?.name, languageKey).toBeUndefined();
      expectChunkInvariants(source, chunks, `split statement ${languageKey}`);
    }

    // A split declaration of one name gives it to every piece.
    const single = [
      "export function single() {",
      "  const first = 1;",
      "  const second = 2;",
      "  return first + second;",
      "}",
      "",
    ].join("\n");
    const pieces = chunksOf("typescript", single, 1, 6, countWords);
    expect(pieces.length).toBeGreaterThan(1);
    expect(pieces.map((chunk) => [chunk.type, chunk.name, chunk.names])).toEqual(
      pieces.map(() => ["function", "single", ["single"]]),
    );
    expectChunkInvariants(single, pieces, "split single declaration");

    // The names a typedef declares after the struct it splits at lie in the text that joins the struct's last chunk,
    // which lists them beside the struct's name; the typedef's head holds none of them.
    const typedef = ["typedef struct Node {", "  int first;", "  int second;", "} Node, *NodePtr;", ""].join("\n");
    const typedefChunks = chunksOf("c", typedef, 1, 4, countWords);
    expect(typedefChunks[0]).toMatchObject({ type: "type", text: "typedef", names: [], depth: 0 });
    expect(typedefChunks[0]?.name).toBeUndefined();
    expect(typedefChunks.length).toBeGreaterThan(2);
    expect(typedefChunks.slice(1, -1).map((chunk) => [chunk.type, chunk.name, chunk.names])).toEqual(
      typedefChunks.slice(1, -1).map(() => ["struct", "Node", ["Node"]]),
    );
    const last = typedefChunks.at(-1)!;
    expect([last.type, last.kind, last.name, last.names]).toEqual([
      "struct+type",
      "struct",
      undefined,
      ["Node", "NodePtr"],
    ]);
    expect(last.text).toContain("} Node, *NodePtr;");
    expectChunkInvariants(typedef, typedefChunks, "split typedef");
  });

  it("gives a name split from the start of its declarator to the piece that holds its token", () => {
    const piecesOf = (languageKey: string, source: string, maxChars: number) =>
      chunkFile({
        language: LANG_CONFIGS[languageKey]!,
        source,
        filePath: "sample",
        minTokens: 1,
        maxTokens: 35,
        maxChars,
      });
    const namesByToken = (chunks: readonly Chunk[], source: string, names: readonly string[]) =>
      chunks.map((chunk) =>
        names.filter((name) => chunk.startOffset! <= source.indexOf(name) && source.indexOf(name) < chunk.endOffset!),
      );
    // The function declarator starts at `(*` on line 2, and `Mapper` is on line 3; the parameter is no name.
    const typedef = "typedef int Value,\n  (*\n    Mapper)(int unused);\n";
    for (const languageKey of ["c", "cpp"]) {
      const chunks = piecesOf(languageKey, typedef, 21);
      expect(chunks.length, languageKey).toBeGreaterThan(2);
      expect(
        chunks.map((chunk) => chunk.names),
        languageKey,
      ).toEqual(namesByToken(chunks, typedef, ["Value", "Mapper"]));
      expect(chunks.find((chunk) => chunk.text.includes("(*"))?.names, languageKey).not.toContain("Mapper");
      expect(chunks.flatMap((chunk) => chunk.names)).toEqual(["Value", "Mapper"]);
      expectChunkInvariants(typedef, chunks, `${languageKey} wrapped typedef`);
    }
    // A starred target split after its `*` goes with its name.
    const starred = "(head, *\n    tail) = items\n";
    const starredChunks = piecesOf("python", starred, 18);
    expect(starredChunks.map((chunk) => [chunk.text.trim(), chunk.names])).toEqual([
      ["(head, *", ["head"]],
      ["tail) = items", ["tail"]],
    ]);
    expectChunkInvariants(starred, starredChunks, "split starred target");
  });

  it("keeps function-valued locals in the chunk of the function around them", () => {
    const source = [
      "export function outer() {",
      "  const nestedArrow = (n: number) => n * 2;",
      "  const nestedBlock = function () {",
      "    return 1;",
      "  };",
      "  const plainLocal = 2;",
      "  return nestedArrow(plainLocal) + nestedBlock();",
      "}",
      "export const topArrow = (n: number) => n + 1;",
      "",
    ].join("\n");
    const chunks = chunksOf("typescript", source);

    expect(chunks.map((chunk) => [chunk.type, chunk.name, chunk.startLine, chunk.endLine])).toEqual([
      ["function", "outer", 1, 8],
      ["function", "topArrow", 9, 9],
    ]);
    expect(textOfChunkNamed(chunks, "outer")).toContain("  const nestedArrow = (n: number) => n * 2;\n");
  });

  it("lists no names of locals or loop heads, though the destructured names pattern runs on every declarator", () => {
    const source = [
      "export function outer() {",
      "  const first = 1, second = 2;",
      "  const { left, right } = pair();",
      "  return first + second + left + right;",
      "}",
      "for (let index = 0, end = 3; index < end; index++) {}",
      "export const alpha = 1, { beta } = pair();",
      "",
    ].join("\n");
    for (const languageKey of ["javascript", "typescript", "tsx"]) {
      const chunks = chunksOf(languageKey, source);
      expect(
        chunks.map((chunk) => [chunk.type, chunk.name, chunk.names, chunk.startLine, chunk.endLine]),
        languageKey,
      ).toEqual([
        ["function", "outer", ["outer"], 1, 5],
        ["misc", undefined, [], 6, 6],
        ["module_var", undefined, ["alpha", "beta"], 7, 7],
      ]);
    }
  });

  it("names concise and block-bodied functions under object keys and gives a call's callback no chunk", () => {
    const source = [
      "export const callbacks = {",
      "  concise: () => 1,",
      "  explicit: () => {",
      "    return 1;",
      "  },",
      '  "quoted": (value) => value,',
      "};",
      'app.get("/", () => {',
      "  return 1;",
      "});",
      "",
    ].join("\n");
    for (const languageKey of ["javascript", "typescript", "tsx"]) {
      const chunks = chunksOf(languageKey, source);
      const nested = chunksOf(languageKey, source, 1, 400, undefined, "nested");

      // The object fits, so the partition keeps it whole; the nested layout overlays its named functions, each with
      // the comma on its last line, and the last one with the object's closing text.
      expect(chunks.map((chunk) => [chunk.type, chunk.name, chunk.startLine])).toEqual([
        ["module_var", "callbacks", 1],
        ["misc", undefined, 8],
      ]);
      expect(
        nested.filter((chunk) => chunk.name).map((chunk) => [chunk.type, chunk.name, chunk.depth, chunk.text]),
      ).toEqual([
        ["module_var", "callbacks", 0, source.slice(0, source.indexOf("app.get"))],
        ["function", "concise", 1, "  concise: () => 1,\n"],
        ["function", "explicit", 1, "  explicit: () => {\n    return 1;\n  },\n"],
        ["function", "quoted", 1, '  "quoted": (value) => value,\n};\n'],
      ]);
      expect(nested.filter((chunk) => !chunk.name).map((chunk) => [chunk.type, chunk.startLine])).toEqual([
        ["misc", 8],
      ]);
    }
  });
});
