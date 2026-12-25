import { describe, expect, it } from "vitest";
import { supportForFile } from "../../src/languages.js";
import { ProjectedSyntaxTree } from "../../src/native/projected-tree.js";
import { getNativeSyntaxTreeExecution } from "../../src/native/tree-sitter-native.js";
import { extractCallableSignature, extractCallsiteArguments } from "../../src/impact/call-compatibility.js";
import type { SyntaxTreeLike } from "../../src/languages/types.js";

function parseFixture(fileName: string, source: string): { languageId: string; tree: SyntaxTreeLike } {
  const support = supportForFile(fileName);
  if (!support) {
    throw new Error(`No language support for ${fileName}`);
  }

  const execution = getNativeSyntaxTreeExecution(source, support);
  if (!execution.tree) {
    throw new Error(`Native parse failed for ${fileName}: ${execution.error ?? "unknown error"}`);
  }

  return {
    languageId: support.id,
    tree: new ProjectedSyntaxTree(source, execution.tree),
  };
}

describe("cross-language call compatibility extraction", () => {
  it.each([
    ["helper.ts", "export function helper(a: string, b = 1, ...rest: string[]) { return a; }", 1, null],
    ["helper.ts", "export function helper(value = /.../) { return value; }", 0, 1],
    ["helper.ts", "export const helper = a => a;\n", 1, 1],
    ["helper.tsx", "export const helper = a => a;\n", 1, 1],
    ["helper.js", "export const helper = a => a;\n", 1, 1],
    ["helper.jsx", "export const helper = a => a;\n", 1, 1],
    ["helper.py", "def helper(self, a, b):\n    return a\n", 3, 3],
    ["helper.py", "class Helper:\n    def helper(self, a, b=1, *args, **kwargs):\n        return a\n", 1, null],
    ["helper.py", "def helper(a, /, b):\n    return a\n", 2, 2],
    ["helper.py", "def helper(a, *, b):\n    return a\n", 2, 2],
    ["helper.go", "package main\nfunc helper(a string, b int, rest ...string) {}\n", 2, null],
    ["helper.rs", "fn helper(&self, a: i32, b: String) {}\n", 2, 2],
    ["Helper.java", "class Helper { void helper(String a, int b) {} }\n", 2, 2],
    ["Helper.java", "class Helper { void helper(String... args) {} }\n", 0, null],
    ["Helper.cs", "class Helper { void helper(string a, int b = 1, params string[] rest) {} }\n", 1, null],
    ["helper.kt", "fun helper(a: String, b: Int = 1, vararg rest: String) {}\n", 1, null],
    ["helper.swift", "func helper(_ a: String, b: Int = 1, rest: String...) {}\n", 1, null],
    ["helper.php", "<?php function helper($a, $b = 1, ...$rest) { }\n", 1, null],
    ["helper.rb", "def helper(a, b = 1, *rest, c:, d: 2, **kw)\nend\n", 2, null],
    ["helper.c", "void helper(char *a, int b, ...);\n", 2, null],
    ["helper.cpp", "void helper(const char* a, int b = 1) {}\n", 1, 2],
    ["helper.cpp", "template <typename... Ts> void helper(std::tuple<Ts...> values) {}\n", 1, 1],
    ["helper.zig", "fn helper(a: []const u8, b: i32) void {}\n", 2, 2],
    // #378 signature rows: node-structured parameters and sibling defaults.
    ["helper.py", "class Helper:\n    @staticmethod\n    def helper(self):\n        return 1\n", 1, 1],
    ["helper.py", "class Helper:\n    def helper(receiver, value):\n        return value\n", 1, 1],
    ["helper.py", "class Helper:\n    @classmethod\n    def helper(cls, value):\n        return value\n", 1, 1],
    ["helper.rb", "def helper(cls)\nend\n", 1, 1],
    ["helper.rb", "def helper(&block)\nend\n", 0, 0],
    ["helper.swift", "func helper(_ value: Int = 1) -> Int { return value }\n", 0, 1],
    // Argument labels skip the default before the required `b`, so one argument is enough.
    ["helper.swift", "func helper(a: Int = 1, b: Int) {}\n", 1, 2],
    ["Helper.java", "class Helper { int helper(Map<String, Integer> value) { return 1; } }\n", 1, 1],
    ["Box.java", "class Box { int helper(Box this, int value) { return value; } }\n", 1, 1],
    ["Helper.cs", "class Helper { void helper(Dictionary<string, int> value) {} }\n", 1, 1],
    ["lib.rs", "trait Runner { fn helper(&self, value: i32); }\n", 1, 1],
    ["helper.kt", "fun helper(value: Int = 1): Int { return value }\n", 0, 1],
    ["helper.go", "package main\nfunc helper(a, b string) {}\n", 2, 2],
  ])("extracts callable signatures for %s", (fileName, source, minArgs, maxArgs) => {
    const parsed = parseFixture(fileName, source);
    const signature = extractCallableSignature({
      languageId: parsed.languageId,
      source,
      symbolStartIndex: source.indexOf("helper"),
      tree: parsed.tree,
    });

    expect(signature).toEqual({ minArgs, maxArgs, confidence: "high" });
  });

  it.each([
    ["call.ts", "helper(one, two);", "helper", 2],
    ["call.py", "helper(1, b=2)\n", "helper", 2],
    ["call.go", 'package main\nfunc run(){ helper("x", 1) }\n', "helper", 2],
    ["call.rs", "fn run(){ helper(1, String::new()); }\n", "helper", 2],
    ["Call.java", 'class Call { void run(){ helper("x", 1); } }\n', "helper", 2],
    ["Call.cs", 'class Call { void Run(){ Helper("x", b: 2); } }\n', "Helper", 2],
    ["call.kt", 'fun run(){ helper("x", b = 2) }\n', "helper", 2],
    ["call.swift", 'func run(){ helper("x", b: 2) }\n', "helper", 2],
    ["call.kt", "fun run(){ helper(1) { } }\n", "helper", 2],
    ["call.swift", "func run(){ helper(1) { } }\n", "helper", 2],
    ["call.php", '<?php helper("x", b: 2);\n', "helper", 2],
    ["call.rb", "helper(1, c: 2)\n", "helper", 2],
    ["call.c", 'void run(){ helper("x", 1); }\n', "helper", 2],
    ["call.cpp", 'void run(){ helper<int>("x"); }\n', "helper", 1],
    ["call.zig", 'fn run() void { helper("x", 1); }\n', "helper", 2],
    // #378 callsite rows and boundaries.
    ["call.kt", "fun run(){ helper() }\n", "helper", 0],
    ["call.rb", "helper()\n", "helper", 0],
    ["call.py", "class Helper:\n    def caller(self):\n        return self.helper()\n", "helper", 0],
    ["Call.java", "class Call { void run(){ this.helper(1); } }\n", "helper", 1],
  ])("extracts callsite arguments for %s", (fileName, source, calleeName, argCount) => {
    const parsed = parseFixture(fileName, source);
    const calleeStartIndex = source.indexOf(calleeName);
    const call = extractCallsiteArguments({
      languageId: parsed.languageId,
      source,
      calleeStartIndex,
      calleeEndIndex: calleeStartIndex + calleeName.length,
      tree: parsed.tree,
    });

    expect(call).toEqual({ argCount, confidence: "high" });
  });

  it.each([
    ["call.py", "helper(*values)\n"],
    ["call.php", "<?php helper(...$values);\n"],
    ["call.rb", "helper(*values)\n"],
    ["call.ts", "helper(...values);\n"],
    ["call.kt", "fun run(){ helper(*values) }\n"],
  ])("returns null for uncountable spread callsites in %s", (fileName, source) => {
    const parsed = parseFixture(fileName, source);
    const call = extractCallsiteArguments({
      languageId: parsed.languageId,
      source,
      calleeStartIndex: source.indexOf("helper"),
      calleeEndIndex: source.indexOf("helper") + "helper".length,
      tree: parsed.tree,
    });

    expect(call).toBeNull();
  });

  it.each([
    ["a string", 'helper("a,b", other);', 2],
    ["a comment", "helper(a /* x, y */, b);", 2],
    ["a regular expression", "helper(/[/,]/, other);", 2],
    ["a template", "helper(`a,b`, other);", 2],
    ["a nested call and array", "helper(inner(a, b), [c, d], { e, f });", 3],
    ["CRLF", "helper(a,\r\nb);", 2],
    ["an unclosed list", "helper(a, b;", null],
    ["an unclosed string", 'helper("a,b, other);', null],
  ])("counts JavaScript arguments without a syntax tree around %s", (_label, source, argCount) => {
    const call = extractCallsiteArguments({
      languageId: "js",
      source,
      calleeStartIndex: 0,
      calleeEndIndex: "helper".length,
    });
    expect(call).toEqual(argCount === null ? null : { argCount, confidence: "high" });
  });

  it.each([
    ["a string", 'function helper(a = "x,y", b) { return b; }'],
    ["a comment", "function helper(a /* , */, b) { return a; }"],
    ["CRLF", "function helper(a,\r\nb) { return a; }"],
  ])("counts JavaScript parameters without a syntax tree around %s", (_label, source) => {
    const signature = extractCallableSignature({
      languageId: "js",
      source,
      symbolStartIndex: source.indexOf("helper"),
    });
    expect(signature).toMatchObject({ maxArgs: 2, confidence: "high" });
  });

  it.each([
    ["call.ts", "wrapper(helper);", "helper"],
    ["call.py", "wrapper(helper)\n", "helper"],
    ["call.go", "package main\nfunc run(){ wrapper(helper) }\n", "helper"],
    ["call.rs", "fn run(){ wrapper(helper); }\n", "helper"],
    ["Call.java", "class Call { void run(){ wrapper(helper); } }\n", "helper"],
    ["Call.cs", "class Call { void Run(){ Wrapper(Helper); } }\n", "Helper"],
    ["call.kt", "fun run(){ wrapper(::helper) }\n", "helper"],
    ["call.swift", "func run(){ wrapper(helper) }\n", "helper"],
    ["call.php", "<?php wrapper(helper);\n", "helper"],
    ["call.rb", "wrapper(helper)\n", "helper"],
    ["call.c", "void run(){ wrapper(helper); }\n", "helper"],
    ["call.cpp", "void run(){ wrapper(helper); }\n", "helper"],
    ["call.zig", "fn run() void { wrapper(helper); }\n", "helper"],
  ])("returns null for non-callee references inside calls in %s", (fileName, source, calleeName) => {
    const parsed = parseFixture(fileName, source);
    const calleeStartIndex = source.indexOf(calleeName);
    const call = extractCallsiteArguments({
      languageId: parsed.languageId,
      source,
      calleeStartIndex,
      calleeEndIndex: calleeStartIndex + calleeName.length,
      tree: parsed.tree,
    });

    expect(call).toBeNull();
  });
});
