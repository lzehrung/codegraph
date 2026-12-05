import { describe, expect, it } from "vitest";

import { LANG_CONFIGS } from "../src/bootstrap/tree-sitter-languages.js";
import { chunkSFCFile } from "../src/chunking/chunk-sfc.js";
import { chunkTextFile } from "../src/chunking/chunk-text-file.js";
import { CHUNK_KINDS, type Chunk } from "../src/chunking/types.js";
import { getAllLanguages } from "../src/languages/registry.js";
import { chunksOf, countWords, expectChunkInvariants } from "./helpers/chunks.js";

/** The name and kind of every chunk that has a name. */
const namedKinds = (chunks: readonly Chunk[]) =>
  chunks.filter((chunk) => chunk.name !== undefined).map((chunk) => [chunk.name, chunk.kind]);

/** The chunks of `source` in the nested layout, which lists every declaration the language captures. */
function nestedChunksOf(languageKey: string, source: string): Chunk[] {
  const chunks = chunksOf(languageKey, source, 1, 400, undefined, "nested");
  expectChunkInvariants(source, chunks, languageKey, "nested");
  return chunks;
}

describe("chunk kinds", () => {
  it("declares a kind from the vocabulary for every chunk block of every language", () => {
    const missing: string[] = [];
    for (const definition of getAllLanguages()) {
      for (const block of definition.structure.blocks) {
        const capturesBlock = block.isBlock ?? true;
        if (!capturesBlock) continue;
        const kind = block.kind;
        if (!kind || !CHUNK_KINDS.includes(kind)) missing.push(`${definition.id} ${block.captureId ?? block.type}`);
      }
    }
    expect(missing).toEqual([]);
    // Every chunking language has blocks to check.
    expect(Object.keys(LANG_CONFIGS).length).toBeGreaterThan(15);
  });

  it("makes a function or variable inside a class a method or property, and keeps top-level ones", () => {
    const python = [
      "LIMIT = 3",
      "",
      "class Greeter:",
      "    prefix = 'hi'",
      "",
      "    def greet(self, name):",
      "        def shout(text):",
      "            return text.upper()",
      "        return shout(name)",
      "",
      "def helper():",
      "    return LIMIT",
      "",
    ].join("\n");
    // A function nested in a method stays a function: its nearest declaration is the method, not the class.
    expect(namedKinds(nestedChunksOf("python", python))).toEqual([
      ["LIMIT", "variable"],
      ["Greeter", "class"],
      ["greet", "method"],
      ["shout", "function"],
      ["helper", "function"],
    ]);

    const kotlin = [
      "val topValue = 1",
      "",
      "class Counter {",
      "    val count = 0",
      "    fun increment() {}",
      "}",
      "",
      "fun topLevel() {}",
      "",
    ].join("\n");
    expect(namedKinds(nestedChunksOf("kotlin", kotlin))).toEqual([
      ["topValue", "variable"],
      ["Counter", "class"],
      ["count", "property"],
      ["increment", "method"],
      ["topLevel", "function"],
    ]);
  });

  it("makes a function or variable inside a struct, an enum or an impl a method or property", () => {
    const swift = [
      "let topValue = 1",
      "",
      "struct Point {",
      "    var x = 0",
      "    func moved() -> Point { return self }",
      "}",
      "",
      "enum Mode {",
      "    case on",
      '    var label: String { return "on" }',
      "    func toggled() -> Mode { return self }",
      "}",
      "",
      "extension Point {",
      "    var y: Int { return 0 }",
      "    func scaled() -> Point { return self }",
      "}",
      "",
      "func topLevel() {}",
      "",
    ].join("\n");
    expect(namedKinds(nestedChunksOf("swift", swift))).toEqual([
      ["topValue", "variable"],
      ["Point", "struct"],
      ["x", "property"],
      ["moved", "method"],
      ["Mode", "enum"],
      ["label", "property"],
      ["toggled", "method"],
      ["Point", "impl"],
      ["y", "property"],
      ["scaled", "method"],
      ["topLevel", "function"],
    ]);

    const zig = [
      "const Point = struct {",
      "    x: i32,",
      "    fn moved(self: Point) Point {",
      "        return self;",
      "    }",
      "};",
      "",
      "fn helper() void {}",
      "",
    ].join("\n");
    expect(namedKinds(nestedChunksOf("zig", zig))).toEqual([
      ["Point", "struct"],
      ["moved", "method"],
      ["helper", "function"],
    ]);
  });

  it("makes a function inside a trait or an impl a method, and keeps one in a module or another function", () => {
    const rust = [
      "trait Shape {",
      "    fn area(&self) -> f64 {",
      "        0.0",
      "    }",
      "}",
      "",
      "impl Shape for Square {",
      "    fn area(&self) -> f64 {",
      "        fn half(value: f64) -> f64 {",
      "            value / 2.0",
      "        }",
      "        half(self.side)",
      "    }",
      "}",
      "",
      "mod tools {",
      "    fn helper() {}",
      "}",
      "",
      "fn main() {}",
      "",
    ].join("\n");
    expect(namedKinds(nestedChunksOf("rust", rust))).toEqual([
      ["Shape", "interface"],
      ["area", "method"],
      ["Square", "impl"],
      ["area", "method"],
      ["half", "function"],
      ["tools", "module"],
      ["helper", "function"],
      ["main", "function"],
    ]);
  });

  it("makes a constant inside an interface or an enum a property, and keeps a top-level one a variable", () => {
    const php = [
      "<?php",
      "const LIMIT = 3;",
      "",
      "interface Shape {",
      "    const SIDES = 0;",
      "}",
      "",
      "enum Mode {",
      "    const DEFAULT = 'on';",
      "}",
      "",
    ].join("\n");
    expect(namedKinds(nestedChunksOf("php", php))).toEqual([
      ["LIMIT", "variable"],
      ["Shape", "interface"],
      ["SIDES", "property"],
      ["Mode", "enum"],
      ["DEFAULT", "property"],
    ]);
  });

  it("keeps a function in a namespace a function", () => {
    const typescript = ["namespace Tools {", "  export function build() {}", "}", ""].join("\n");
    expect(namedKinds(nestedChunksOf("typescript", typescript))).toEqual([
      ["Tools", "module"],
      ["build", "function"],
    ]);
  });

  it("gives code, comments, text and SFC tags their own kinds, and an SFC block chunk its inner kind", () => {
    const comments = chunksOf("typescript", "// first\n// second\n\nconsole.log(1);\n");
    expect(comments.map((chunk) => [chunk.type, chunk.kind, chunk.names])).toEqual([
      ["comment", "comment", []],
      ["misc", "code", []],
    ]);

    const text = chunkTextFile({ source: '{ "port": 3000 }\n', languageId: "json" });
    expect(text.map((chunk) => [chunk.type, chunk.kind, chunk.names])).toEqual([["text", "text", []]]);

    const vue = ["<template><p>hi</p></template>", "<script>", "export function hello() {}", "</script>", ""].join(
      "\n",
    );
    const sfc = chunkSFCFile({ source: vue, framework: "vue", minTokens: 1 });
    expect(sfc.map((chunk) => [chunk.type, chunk.kind, chunk.name])).toContainEqual([
      "script:function",
      "function",
      "hello",
    ]);
    expect(sfc.filter((chunk) => chunk.type === "misc").map((chunk) => chunk.kind)).toEqual(
      sfc.filter((chunk) => chunk.type === "misc").map(() => "code"),
    );
    expect(sfc.some((chunk) => chunk.type === "misc")).toBe(true);
  });
});

describe("chunk names", () => {
  it("lists the one name of a single declaration", () => {
    const chunks = chunksOf("typescript", "export function greet(name: string) {\n  return name;\n}\n");
    expect(chunks.map((chunk) => [chunk.name, chunk.names])).toEqual([["greet", ["greet"]]]);
  });

  it("lists every name of a declaration that binds several and gives it no name", () => {
    // A Python assignment to several targets, Go grouped types, PHP constants, Swift properties and a C typedef.
    const cases: Array<[string, string, string[]]> = [
      ["python", "first, second = 1, 2\n", ["first", "second"]],
      ["go", "package p\n\ntype (\n\tLeft struct{}\n\tRight int\n)\n", ["Left", "Right"]],
      ["php", "<?php\nconst LOW = 1, HIGH = 2;\n", ["LOW", "HIGH"]],
      ["swift", "let low = 1, high = 2\n", ["low", "high"]],
      ["c", "typedef int Width, Height;\n", ["Width", "Height"]],
    ];
    for (const [languageKey, source, names] of cases) {
      const declaration = chunksOf(languageKey, source).find((chunk) => chunk.names?.length);
      expect([declaration?.name, declaration?.names], languageKey).toEqual([undefined, names]);
    }
    // An extension of a nested type is one declaration with one name.
    const extension = chunksOf("swift", "extension Outer.Inner {\n}\n");
    expect(extension.map((chunk) => [chunk.kind, chunk.name, chunk.names])).toEqual([["impl", "Outer", ["Outer"]]]);
  });

  it("names every type a C or C++ typedef declares through its declarator chain, never a parameter", () => {
    const cases: Array<[string, string[]]> = [
      ["typedef int *Pointer, Value;\n", ["Pointer", "Value"]],
      ["typedef int Width, *WidthPtr, Widths[8];\n", ["Width", "WidthPtr", "Widths"]],
      // The parameter of a function pointer type is no name of the typedef.
      ["typedef int (*Mapper)(int unrelated), Result;\n", ["Mapper", "Result"]],
      ["typedef char **Argv, Matrix[3][3];\n", ["Argv", "Matrix"]],
      ["typedef struct Node { int value; } Node, *NodePtr;\n", ["Node", "NodePtr"]],
    ];
    const shape = (chunks: readonly Chunk[]) =>
      chunks.map((chunk) => [chunk.type, chunk.kind, chunk.name, chunk.names]);
    for (const languageKey of ["c", "cpp"]) {
      for (const [source, names] of cases) {
        expect(shape(chunksOf(languageKey, source)), `${languageKey} ${source}`).toEqual([
          ["type", "type", undefined, names],
        ]);
      }
      // One name behind four declarators (function, parenthesized, pointer, array), without the parameter's names.
      expect(shape(chunksOf(languageKey, "typedef int (*Table[4])(Size count);\n")), languageKey).toEqual([
        ["type", "type", "Table", ["Table"]],
      ]);
      // Limit: a name behind more than four declarators is not read, so its typedef stays code.
      expect(shape(chunksOf(languageKey, "typedef void (*(*Getter)(void))(int);\n")), languageKey).toEqual([
        ["misc", "code", undefined, []],
      ]);
      // Limit: parentheses that C does not need around a name (`(Plain)`) are not read either.
      expect(shape(chunksOf(languageKey, "typedef int (Plain), Other;\n")), languageKey).toEqual([
        ["type", "type", "Other", ["Other"]],
      ]);
    }
    // Limit: a C++ reference declarator is not read either.
    expect(shape(chunksOf("cpp", "typedef int &Ref, Value;\n"))).toEqual([["type", "type", "Value", ["Value"]]]);
  });

  it("names every type a Go type declaration binds, its aliases included, and never the aliased type", () => {
    const typeChunks = (source: string) =>
      chunksOf("go", source)
        .filter((chunk) => chunk.kind === "type")
        .map((chunk) => [chunk.name, chunk.names, chunk.startLine]);
    expect(typeChunks("package p\n\ntype (\n\tT struct{}\n\tAlias = T\n)\n")).toEqual([[undefined, ["T", "Alias"], 3]]);
    // An alias on its own, generic or not, is a type chunk of its name.
    expect(typeChunks("package p\n\ntype Alias = T\n\ntype Set[K comparable] = map[K]bool\n")).toEqual([
      ["Alias", ["Alias"], 3],
      ["Set", ["Set"], 5],
    ]);
  });

  it("names the starred target of a Python assignment, and no attribute target", () => {
    const cases: Array<[string, string | undefined, string[]]> = [
      ["head, *tail = [1, 2, 3]\n", undefined, ["head", "tail"]],
      ["*init, last = items\n", undefined, ["init", "last"]],
      ["(first, *rest) = items\n", undefined, ["first", "rest"]],
      ["head, obj.attr = 1, 2\n", "head", ["head"]],
    ];
    for (const [source, name, names] of cases) {
      const chunks = chunksOf("python", source);
      expect(
        chunks.map((chunk) => [chunk.type, chunk.kind, chunk.name, chunk.names]),
        source,
      ).toEqual([["module_var", "variable", name, names]]);
    }
  });

  it("lists every declaration of a merged chunk, with a name only when they share one", () => {
    const source = ["function first() {", "  return 1;", "}", "", "function second() {", "  return 2;", "}", ""].join(
      "\n",
    );
    const merged = chunksOf("javascript", source, 150, 400, countWords);
    expect(merged.map((chunk) => [chunk.type, chunk.kind, chunk.name, chunk.names])).toEqual([
      ["function", "function", undefined, ["first", "second"]],
    ]);
    expectChunkInvariants(source, merged, "merged functions");

    // Code merged with one declaration keeps its name, and takes the declaration's kind.
    const codeFirst = "console.log(1);\nfunction only() {\n  return 1;\n}\n";
    expect(
      chunksOf("javascript", codeFirst, 150, 400, countWords).map((chunk) => [
        chunk.type,
        chunk.kind,
        chunk.name,
        chunk.names,
      ]),
    ).toEqual([["misc+function", "function", "only", ["only"]]]);

    // Declarations of one name, such as overloads, merge into a chunk of that name.
    const overloads = [
      "@overload",
      "def parse(value: int) -> int: ...",
      "@overload",
      "def parse(value: str) -> str: ...",
      "def parse(value):",
      "    return value",
      "",
    ].join("\n");
    const parsed = chunksOf("python", overloads, 150, 400, countWords);
    expect(parsed.map((chunk) => [chunk.type, chunk.name, chunk.names])).toEqual([["function", "parse", ["parse"]]]);
  });
});
