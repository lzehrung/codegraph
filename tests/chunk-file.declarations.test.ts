import { describe, expect, it } from "vitest";

import { chunksOf, countWords, expectChunkInvariants, textOfChunkNamed } from "./helpers/chunks.js";

describe("chunk declarations without local noise", () => {
  it("chunks only module-level Python assignments", () => {
    const source = [
      "LIMIT = 10",
      "",
      "",
      "class Service:",
      "    retries = 3",
      "",
      "    def run(self):",
      "        count = 0",
      "        return count + LIMIT",
      "",
      "",
      'if __name__ == "__main__":',
      "    flag = True",
      "",
    ].join("\n");
    const chunks = chunksOf("python", source);
    const nested = chunksOf("python", source, 1, 400, undefined, "nested");

    // The class fits, so the partition keeps its method in it; the nested layout overlays the method.
    expect(chunks.map((chunk) => [chunk.type, chunk.name])).toEqual([
      ["module_var", "LIMIT"],
      ["class", "Service"],
      ["misc", undefined],
    ]);
    expect(nested.filter((chunk) => chunk.name).map((chunk) => [chunk.type, chunk.name])).toEqual([
      ["module_var", "LIMIT"],
      ["class", "Service"],
      ["function", "run"],
    ]);
    expect(textOfChunkNamed(chunks, "LIMIT")).toBe("LIMIT = 10\n\n\n");
    expect(textOfChunkNamed(nested, "run")).toBe(
      "    def run(self):\n        count = 0\n        return count + LIMIT\n\n\n",
    );
    expect(textOfChunkNamed(chunks, "Service")).toContain("    retries = 3\n");
    expect(chunks.find((chunk) => chunk.type === "misc")?.text).toBe('if __name__ == "__main__":\n    flag = True\n');
    expectChunkInvariants(source, chunks, "python assignments");
    expectChunkInvariants(source, nested, "python assignments nested", "nested");
  });

  it("chunks only top-level and member Swift properties", () => {
    const source = [
      "let top = 1",
      "",
      "class Cache {",
      "    var hits = 0",
      "",
      "    func lookup() -> Int {",
      "        let local = hits + top",
      "        return local",
      "    }",
      "",
      "    var total: Int {",
      "        let doubled = hits * 2",
      "        return doubled",
      "    }",
      "}",
      "",
    ].join("\n");
    const chunks = chunksOf("swift", source, 1, 400, undefined, "nested");
    const properties = chunks.filter((chunk) => chunk.type === "property");

    expect(properties.map((chunk) => [chunk.name, chunk.depth, chunk.text])).toEqual([
      ["top", 0, "let top = 1\n\n"],
      ["hits", 1, "    var hits = 0\n\n"],
      ["total", 1, "    var total: Int {\n        let doubled = hits * 2\n        return doubled\n    }\n}\n"],
    ]);
    expect(textOfChunkNamed(chunks, "lookup")).toContain("let local = hits + top");
    expect(chunksOf("swift", source).map((chunk) => [chunk.type, chunk.name])).toEqual([
      ["property", "top"],
      ["class", "Cache"],
    ]);
    expectChunkInvariants(source, chunks, "swift properties", "nested");
  });

  it("chunks only top-level and member Kotlin properties", () => {
    const source = [
      "val top = 1",
      "",
      "class Cache {",
      "    val hits = 0",
      "",
      "    fun lookup(): Int {",
      "        val local = hits + top",
      "        return local",
      "    }",
      "",
      "    companion object {",
      "        const val LIMIT = 10",
      "    }",
      "}",
      "",
    ].join("\n");
    const chunks = chunksOf("kotlin", source, 1, 400, undefined, "nested");
    const properties = chunks.filter((chunk) => chunk.type === "property");

    expect(properties.map((chunk) => [chunk.name, chunk.depth, chunk.text])).toEqual([
      ["top", 0, "val top = 1\n\n"],
      ["hits", 1, "    val hits = 0\n\n"],
      ["LIMIT", 1, "        const val LIMIT = 10\n"],
    ]);
    expect(textOfChunkNamed(chunks, "lookup")).toContain("val local = hits + top");
    expect(chunksOf("kotlin", source).map((chunk) => [chunk.type, chunk.name])).toEqual([
      ["property", "top"],
      ["class", "Cache"],
    ]);
    expectChunkInvariants(source, chunks, "kotlin properties", "nested");
  });

  it("gives TypeScript object literals no chunk of their own", () => {
    const source = [
      "const defaults = { retries: 3 };",
      "",
      "export function build(options: Options) {",
      "  const merged = { ...defaults, ...options };",
      "  return { merged, empty: {} };",
      "}",
      "",
    ].join("\n");
    const chunks = chunksOf("typescript", source);

    expect(chunks.map((chunk) => [chunk.type, chunk.name, chunk.text])).toEqual([
      ["module_var", "defaults", "const defaults = { retries: 3 };\n\n"],
      [
        "function",
        "build",
        "export function build(options: Options) {\n  const merged = { ...defaults, ...options };\n  return { merged, empty: {} };\n}\n",
      ],
    ]);
  });

  it("gives TSX elements no chunk of their own", () => {
    const source = [
      "export function List() {",
      "  return (",
      "    <ul>",
      "      <li>a</li>",
      "    </ul>",
      "  );",
      "}",
      "",
    ].join("\n");

    expect(chunksOf("tsx", source).map((chunk) => [chunk.type, chunk.name, chunk.text])).toEqual([
      ["function", "List", source],
    ]);
  });
});

describe("chunk declaration kinds", () => {
  it("chunks Rust traits and generic, scoped and reference impls whole", () => {
    const source = [
      "pub trait Shape {",
      "    fn area(&self) -> f64;",
      "}",
      "",
      "impl<T> Wrapper<T> {",
      "    pub fn new(value: T) -> Self {",
      "        Self { value }",
      "    }",
      "}",
      "",
      "impl fmt::Display for Point {",
      "    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {",
      '        write!(f, "point")',
      "    }",
      "}",
      "",
      "impl Shape for &Point {",
      "    fn area(&self) -> f64 {",
      "        0.0",
      "    }",
      "}",
      "",
    ].join("\n");
    const chunks = chunksOf("rust", source);
    const declarations = chunks.filter((chunk) => chunk.type === "trait" || chunk.type === "impl");

    expect(declarations.map((chunk) => [chunk.type, chunk.name, chunk.text])).toEqual([
      ["trait", "Shape", "pub trait Shape {\n    fn area(&self) -> f64;\n}\n\n"],
      [
        "impl",
        "Wrapper",
        "impl<T> Wrapper<T> {\n    pub fn new(value: T) -> Self {\n        Self { value }\n    }\n}\n\n",
      ],
      [
        "impl",
        "Point",
        'impl fmt::Display for Point {\n    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {\n        write!(f, "point")\n    }\n}\n\n',
      ],
      ["impl", undefined, "impl Shape for &Point {\n    fn area(&self) -> f64 {\n        0.0\n    }\n}\n"],
    ]);
    expect(chunks.filter((chunk) => chunk.type === "misc")).toEqual([]);
    expectChunkInvariants(source, chunks, "rust impls");
  });

  it("chunks C# constructors and properties", () => {
    const source = [
      "public class Thing",
      "{",
      "    public Thing(int size)",
      "    {",
      "        Size = size;",
      "    }",
      "",
      "    public int Size { get; set; }",
      "",
      "    public int Double() => Size * 2;",
      "}",
      "",
    ].join("\n");
    const chunks = chunksOf("csharp", source, 1, 400, undefined, "nested");
    const members = chunks.filter((chunk) => chunk.type !== "class");

    expect(members.map((chunk) => [chunk.type, chunk.name, chunk.depth, chunk.text])).toEqual([
      ["constructor", "Thing", 1, "    public Thing(int size)\n    {\n        Size = size;\n    }\n\n"],
      ["property", "Size", 1, "    public int Size { get; set; }\n\n"],
      ["method", "Double", 1, "    public int Double() => Size * 2;\n}\n"],
    ]);
    expect(chunksOf("csharp", source).map((chunk) => [chunk.type, chunk.text])).toEqual([["class", source]]);
    expectChunkInvariants(source, chunks, "csharp members", "nested");
  });

  it("chunks Ruby setter and operator methods", () => {
    const source = [
      "class Money",
      "  def amount=(value)",
      "    @amount = value",
      "  end",
      "",
      "  def ==(other)",
      "    amount == other.amount",
      "  end",
      "",
      "  def self.zero",
      "    new",
      "  end",
      "end",
      "",
    ].join("\n");
    const chunks = chunksOf("ruby", source, 1, 400, undefined, "nested");
    const methods = chunks.filter((chunk) => chunk.type === "method");

    expect(methods.map((chunk) => [chunk.name, chunk.text])).toEqual([
      ["amount=", "  def amount=(value)\n    @amount = value\n  end\n\n"],
      ["==", "  def ==(other)\n    amount == other.amount\n  end\n\n"],
      ["zero", "  def self.zero\n    new\n  end\nend\n"],
    ]);
    expectChunkInvariants(source, chunks, "ruby methods", "nested");
  });

  it("chunks Zig containers bound to a name", () => {
    const source = [
      'const std = @import("std");',
      "",
      "pub const Point = struct {",
      "    x: i32,",
      "",
      "    pub fn origin() Point {",
      "        return .{ .x = 0 };",
      "    }",
      "};",
      "",
      "const Color = enum { red, green };",
      "",
    ].join("\n");
    const chunks = chunksOf("zig", source);
    const point =
      "pub const Point = struct {\n    x: i32,\n\n    pub fn origin() Point {\n        return .{ .x = 0 };\n    }\n};\n\n";

    expect(chunks.map((chunk) => [chunk.type, chunk.name, chunk.text])).toEqual([
      ["misc", undefined, 'const std = @import("std");\n\n'],
      ["struct", "Point", point],
      ["enum", "Color", "const Color = enum { red, green };\n"],
    ]);
    const origin = chunksOf("zig", source, 1, 400, undefined, "nested").find((chunk) => chunk.name === "origin");
    expect(origin?.text).toBe("    pub fn origin() Point {\n        return .{ .x = 0 };\n    }\n};\n\n");
  });

  it("chunks Python decorated definitions with their decorators", () => {
    const source = [
      "import functools",
      "",
      "",
      "class Service:",
      "    @property",
      "    def name(self):",
      '        return "svc"',
      "",
      "",
      "@functools.cache",
      "@other",
      "def helper():",
      "    return 1",
      "",
    ].join("\n");
    const chunks = chunksOf("python", source, 1, 400, undefined, "nested");

    expect(textOfChunkNamed(chunks, "name")).toBe('    @property\n    def name(self):\n        return "svc"\n\n\n');
    expect(textOfChunkNamed(chunks, "helper")).toBe("@functools.cache\n@other\ndef helper():\n    return 1\n");
    expect(chunks.filter((chunk) => chunk.type === "misc")).toEqual([]);
    expectChunkInvariants(source, chunks, "python decorators", "nested");
  });

  it("chunks TypeScript abstract classes with `export`", () => {
    const source = "export abstract class Shape {\n  abstract area(): number;\n}\n";

    expect(chunksOf("typescript", source).map((chunk) => [chunk.type, chunk.name, chunk.text])).toEqual([
      ["class", "Shape", source],
    ]);
  });
});

describe("chunk leading comments, decorators and attributes", () => {
  const goSource = [
    "package main",
    "",
    "// Add returns the sum of a and b.",
    "// It never overflows in this example.",
    "func Add(a, b int) int {",
    "\treturn a + b",
    "}",
    "",
    "// Sub returns the difference of a and b.",
    "func Sub(a, b int) int {",
    "\treturn a - b",
    "}",
    "",
  ].join("\n");

  it("attaches a run of line comments to the function after it", () => {
    const chunks = chunksOf("go", goSource);

    expect(chunks.map((chunk) => [chunk.type, chunk.name, chunk.text])).toEqual([
      ["misc", undefined, "package main\n\n"],
      [
        "function",
        "Add",
        "// Add returns the sum of a and b.\n// It never overflows in this example.\nfunc Add(a, b int) int {\n\treturn a + b\n}\n\n",
      ],
      ["function", "Sub", "// Sub returns the difference of a and b.\nfunc Sub(a, b int) int {\n\treturn a - b\n}\n"],
    ]);
    expectChunkInvariants(goSource, chunks, "go doc comments");
  });

  it("never splits a comment run or merges a doc comment into the previous declaration", () => {
    const chunks = chunksOf("go", goSource, 10, 400, countWords);

    expect(chunks.map((chunk) => chunk.text)).toEqual([
      "package main\n\n// Add returns the sum of a and b.\n// It never overflows in this example.\nfunc Add(a, b int) int {\n\treturn a + b\n}\n\n",
      "// Sub returns the difference of a and b.\nfunc Sub(a, b int) int {\n\treturn a - b\n}\n",
    ]);
  });

  it("attaches comments and decorators to class members", () => {
    const source = [
      "export class Store {",
      "  /** Reads a value. */",
      "  get(key: string) {",
      "    return this.map.get(key);",
      "  }",
      "",
      "  // Writes a value.",
      "  // Overwrites any old value.",
      "  @Log()",
      "  set(key: string, value: string) {",
      "    this.map.set(key, value);",
      "  }",
      "}",
      "",
    ].join("\n");
    const get = "  /** Reads a value. */\n  get(key: string) {\n    return this.map.get(key);\n  }\n\n";
    const set =
      "  // Writes a value.\n  // Overwrites any old value.\n  @Log()\n  set(key: string, value: string) {\n    this.map.set(key, value);\n  }\n}\n";
    // At 45 tokens the class splits into its head and its members, each with its comments and decorator.
    const split = chunksOf("typescript", source, 1, 45);
    expect(split.map((chunk) => [chunk.type, chunk.name, chunk.depth, chunk.text])).toEqual([
      ["class", "Store", 0, "export class Store {\n"],
      ["method", "get", 1, get],
      ["method", "set", 1, set],
    ]);
    expect(split.slice(1).map((chunk) => chunk.parentId)).toEqual([split[0]?.id, split[0]?.id]);
    // The whole class fits the default budget; the nested layout overlays the same members on it.
    const nested = chunksOf("typescript", source, 1, 400, undefined, "nested");
    expect(nested.map((chunk) => [chunk.type, chunk.name, chunk.text])).toEqual([
      ["class", "Store", source],
      ["method", "get", get],
      ["method", "set", set],
    ]);
    expectChunkInvariants(source, split, "typescript members");
    expectChunkInvariants(source, nested, "typescript members nested", "nested");
  });

  it("attaches doc comments and attributes in Rust, Java, Python and SQL", () => {
    const rust = "/// A point.\n#[derive(Debug)]\npub struct Point {\n    x: i32,\n}\n";
    expect(textOfChunkNamed(chunksOf("rust", rust), "Point")).toBe(rust);

    const java = [
      "public class Greeter {",
      "    /** Greets someone. */",
      "    @Override",
      '    public String greet() { return "hi"; }',
      "}",
      "",
    ].join("\n");
    expect(textOfChunkNamed(chunksOf("java", java, 1, 400, undefined, "nested"), "greet")).toBe(
      '    /** Greets someone. */\n    @Override\n    public String greet() { return "hi"; }\n}\n',
    );

    const python = "# Builds the app.\n@cache\ndef build():\n    return 1\n";
    expect(textOfChunkNamed(chunksOf("python", python), "build")).toBe(python);

    const sql = "-- Orders.\n-- One row per order.\nCREATE TABLE orders (id INTEGER);\n";
    expect(chunksOf("sql", sql).map((chunk) => chunk.text)).toEqual([sql]);
  });

  it("joins a trailing comment to the statement before it and leaves out a comment set apart by a blank line", () => {
    const source = [
      "// Section: helpers",
      "",
      "const limit = 3; // retries",
      "// Retries the request.",
      "function retry() {",
      "  return limit;",
      "}",
      "",
    ].join("\n");
    const chunks = chunksOf("typescript", source);

    // A comment that starts on the line where a chunk ends belongs to that chunk.
    expect(chunks.map((chunk) => [chunk.type, chunk.name, chunk.text])).toEqual([
      ["comment", undefined, "// Section: helpers\n\n"],
      ["module_var", "limit", "const limit = 3; // retries\n"],
      ["function", "retry", "// Retries the request.\nfunction retry() {\n  return limit;\n}\n"],
    ]);
    expectChunkInvariants(source, chunks, "trailing comment");
  });

  it("keeps the doc comment of a method and of a function in their chunks", () => {
    const source = [
      "class Store {",
      "  /** Reads a value. */",
      "  get(key) {",
      "    return this.map.get(key);",
      "  }",
      "}",
      "",
      "/** Writes a value. */",
      "function put(key, value) {",
      "  return [key, value];",
      "}",
      "",
    ].join("\n");
    const chunks = chunksOf("javascript", source, 1, 400, undefined, "nested");

    expect(textOfChunkNamed(chunks, "get")).toBe(
      "  /** Reads a value. */\n  get(key) {\n    return this.map.get(key);\n  }\n}\n\n",
    );
    expect(textOfChunkNamed(chunks, "put")).toBe(
      "/** Writes a value. */\nfunction put(key, value) {\n  return [key, value];\n}\n",
    );
  });
});

describe("chunk anonymous callbacks", () => {
  const source = [
    'describe("store", () => {',
    '  it("reads", function () {',
    "    // Reads the first value.",
    "    expect(read(0)).toBe(1);",
    "  });",
    "});",
    "",
    "export const run = () => {",
    "  return items.map((item) => {",
    "    return item * 2;",
    "  });",
    "};",
    "",
  ].join("\n");

  it("gives callbacks no output chunk and keeps the comments inside them in the chunk around them", () => {
    const chunks = chunksOf("typescript", source);

    expect(chunks.map((chunk) => [chunk.type, chunk.name, chunk.startLine, chunk.endLine])).toEqual([
      ["misc", undefined, 1, 7],
      ["function", "run", 8, 12],
    ]);
    expect(chunks[0]?.text).toContain("    // Reads the first value.\n    expect(read(0)).toBe(1);\n");
    expectChunkInvariants(source, chunks, "callbacks");
  });
});
