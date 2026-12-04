import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { chunkSFCFile } from "../src/chunking/chunk-sfc.js";
import type { Chunk } from "../src/chunking/types.js";
import { chunkTextFile } from "../src/chunking/chunk-text-file.js";
import { chunksOf, expectChunkInvariants, lastLineOfText, textOfChunkNamed } from "./helpers/chunks.js";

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
  it("keeps trailing blank lines with the outermost chunk, never past the parent", () => {
    const source = "class A:\n    def run(self):\n        return 1\n\n\ndef helper():\n    return 2\n";
    const chunks = chunksOf("python", source);
    const owner = chunks.find((chunk) => chunk.type === "class" && chunk.name === "A");
    const run = chunks.find((chunk) => chunk.name === "run");

    expect(owner?.text).toBe("class A:\n    def run(self):\n        return 1\n\n\n");
    expect(run?.text).toBe("def run(self):\n        return 1");
    expect([run?.startLine, run?.endLine]).toEqual([2, 3]);
    expect(owner?.endLine).toBe(5);
    expectChunkInvariants(source, chunks, "trailing python");
  });

  it("gives the whitespace after a nested declaration to its parent", () => {
    const source = "typedef struct Pair {\n  int left;\n} Pair;\n\n\nint first(Pair pair) {\n  return pair.left;\n}\n";
    const chunks = chunksOf("c", source);

    expect(chunks.find((chunk) => chunk.type === "type")?.text).toBe(
      "typedef struct Pair {\n  int left;\n} Pair;\n\n\n",
    );
    expect(chunks.find((chunk) => chunk.type === "struct")?.text).toBe("struct Pair {\n  int left;\n}");
    expectChunkInvariants(source, chunks, "c typedef");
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

  it("keeps the invariants for every language sample in both configurations", () => {
    for (const sampleFile of fs.readdirSync(samplesDir)) {
      const source = fs.readFileSync(path.join(samplesDir, sampleFile), "utf8");
      const extension = path.extname(sampleFile).slice(1);
      for (const [minTokens, maxTokens] of [
        [1, 120],
        [150, 400],
      ] as const) {
        const label = `${sampleFile} ${minTokens}/${maxTokens}`;
        if (extension === "vue" || extension === "svelte") {
          const chunks = chunkSFCFile({ source, filePath: sampleFile, framework: extension, minTokens, maxTokens });
          expectChunkInvariants(source, chunks, label);
          continue;
        }
        const languageKey = sampleFile.split(".")[0]!;
        expectChunkInvariants(source, chunksOf(languageKey, source, minTokens, maxTokens), label);
      }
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
    const chunks = chunksOf("typescript", source);

    expect(chunks.find((chunk) => chunk.name === "greet")?.text).toBe(
      "@Log()\n  public async greet(\n    name: string,\n  ): Promise<string> {\n    return `hi ${name}`;\n  }",
    );
    expect(chunks.find((chunk) => chunk.name === "Greeter")?.text.startsWith("export class Greeter {")).toBe(true);
    expect(chunks.filter((chunk) => chunk.text.startsWith("{")).map((chunk) => chunk.type)).toEqual([]);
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

    expect(chunks.find((chunk) => chunk.name === "open")?.text).toBe("open = () => {\n    this.visible = true;\n  }");
    expect(chunks.find((chunk) => chunk.name === "start")?.text).toBe("start: function () {\n    run();\n  }");
    const unnamedFunctions = chunks.filter((chunk) => /^(function|method)$/.test(chunk.type) && !chunk.name);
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

  it("gives a statement that binds several names no chunk of its own, as earlier versions did", () => {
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

      // The single-binding declarations keep their chunks; the comment between bindings is a chunk of its own.
      expect(chunks.map((chunk) => [chunk.type, chunk.name, chunk.startLine, chunk.endLine])).toEqual([
        ["function", "before", 1, 4],
        ["misc", undefined, 5, 13],
        ["comment", undefined, 13, 13],
        ["misc", undefined, 14, 15],
        ["function", "after", 16, 16],
      ]);
      expect(chunks[1]?.text).toContain('secondHandler = () => "b";');
      expect(chunks[1]?.text).toContain("  // explains first\n");
      expect(chunks[2]?.text).toBe("/** orbitalBeacon identifies this handler. */\n");
      expectChunkInvariants(source, chunks, languageKey);
    }
  });

  it("counts a destructured declarator as a bound name, so its statement gets no chunk of its own", () => {
    const patterns = ["{ zulu } = { zulu: 2 }", "[zulu] = [2]", "{ zulu = 3, ...rest } = other", "[, zulu = 4] = pair"];
    for (const languageKey of ["javascript", "typescript", "tsx"]) {
      for (const keyword of ["const", "var"]) {
        for (const pattern of patterns) {
          const label = `${languageKey} ${keyword} ${pattern}`;
          const source = [
            `export ${keyword} alpha = () => 1,`,
            "  /** orbitalBeacon identifies the destructured binding. */",
            `  ${pattern};`,
            "",
          ].join("\n");
          const chunks = chunksOf(languageKey, source);

          // The comment before the destructured binding is a chunk of its own, not part of `alpha`.
          expect(shapeOf(chunks), label).toEqual([
            ["misc", undefined, 1, 2],
            ["comment", undefined, 2, 2],
            ["misc", undefined, 3, 3],
          ]);
          expect(chunks[1]?.text, label).toBe("/** orbitalBeacon identifies the destructured binding. */\n");
          // A plain second binding chunks the same way.
          expect(shapeOf(chunks), label).toEqual(shapeOf(chunksOf(languageKey, source.replace(pattern, "zulu = 2"))));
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

      // A pattern before the identifier counts too; a statement of patterns only, or one pattern alone, never had a name.
      expect(shapeOf(chunks), languageKey).toEqual([
        ["misc", undefined, 1, 3],
        ["function", "keeper", 4, 4],
      ]);
      // A single declaration of the same name elsewhere keeps its name.
      expect(shapeOf(chunksOf(languageKey, "export const second = () => 3;\n")), languageKey).toEqual([
        ["function", "second", 1, 1],
      ]);
    }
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

      expect(chunks.filter((chunk) => chunk.name).map((chunk) => [chunk.type, chunk.name, chunk.text])).toEqual([
        ["module_var", "callbacks", source.slice(0, source.indexOf("app.get"))],
        ["function", "concise", "concise: () => 1"],
        ["function", "explicit", "explicit: () => {\n    return 1;\n  }"],
        ["function", "quoted", '"quoted": (value) => value'],
      ]);
      expect(chunks.filter((chunk) => !chunk.name).map((chunk) => [chunk.type, chunk.startLine])).toEqual([
        ["misc", 8],
      ]);
    }
  });
});
