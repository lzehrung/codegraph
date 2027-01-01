import { describe, it, expect } from "vitest";
import { buildProjectIndex, analyzeImpactFromDiff } from "../src/index.js";
import { extractCallableSignature, extractCallsiteArguments } from "../src/impact/call-compatibility.js";
import {
  CALLABLE_DECLARATION_NODE_TYPES,
  getCallableArity,
  getCallArgumentCount,
  getCallableDeclarationKind,
} from "../src/languages/callable-arity.js";
import { supportForFile } from "../src/languages.js";
import type { SyntaxNodeLike, SyntaxTreeLike } from "../src/languages/types.js";
import { ProjectedSyntaxTree } from "../src/native/projected-tree.js";
import { getNativeSyntaxTreeExecution } from "../src/native/tree-sitter-native.js";
import type { CallCompatibilityHint, CompactImpactReport, ImpactReport } from "../src/impact/types.js";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  BLOCK_COMMENT,
  itemsAt,
  LINE_COMMENT,
  listWithComment,
  type CommentPlace,
} from "./helpers/comment-placement.js";
import { useTypeScriptEngine } from "./helpers/engine.js";

describe("impact signature hint", () => {
  const expectImpactReport = (report: ImpactReport | CompactImpactReport): ImpactReport => {
    if ("files" in report) {
      throw new Error("Expected non-compact impact report");
    }
    return report;
  };

  it("models conservative call compatibility hints", () => {
    const hint: CallCompatibilityHint = {
      status: "likely_mismatch",
      reason: "argument_count_below_minimum",
      changedSymbolId: "src/api.ts#helper",
      callsiteFile: "src/main.ts",
      callsiteRange: {
        start: { line: 3, column: 10, index: 42 },
        end: { line: 3, column: 21, index: 53 },
      },
      callerSymbolId: "src/main.ts#run",
      expected: { minArgs: 2, maxArgs: 2, confidence: "high" },
      actual: { argCount: 1, confidence: "high" },
    };

    expect(hint.status).toBe("likely_mismatch");
    expect(hint.expected.maxArgs).toBe(2);
  });

  it("extracts fixed arity for simple TypeScript functions", () => {
    const source = "export function helper(a: string, b: number) { return a + b; }";
    const signature = extractCallableSignature({
      languageId: "ts",
      source,
      symbolStartIndex: source.indexOf("helper"),
    });

    expect(signature).toEqual({ minArgs: 2, maxArgs: 2, confidence: "high" });
  });

  it("does not split commas inside TypeScript parameter type arguments", () => {
    const source = "export function helper(a: Map<string, number>, b: Set<string>) { return a; }";
    const signature = extractCallableSignature({
      languageId: "ts",
      source,
      symbolStartIndex: source.indexOf("helper"),
    });

    expect(signature).toEqual({ minArgs: 2, maxArgs: 2, confidence: "high" });
  });

  it("does not split function type commas or arrows inside TypeScript parameter type arguments", () => {
    const source = "export function helper(a: Transform<(x: Array<string>) => U, V>, b: string) { return b; }";
    const signature = extractCallableSignature({
      languageId: "ts",
      source,
      symbolStartIndex: source.indexOf("helper"),
    });

    expect(signature).toEqual({ minArgs: 2, maxArgs: 2, confidence: "high" });
  });

  it("skips generic constraints before TypeScript function parameters", () => {
    const source = "export function helper<T extends (x: string) => void>(a: string, b: number) { return b; }";
    const signature = extractCallableSignature({
      languageId: "ts",
      source,
      symbolStartIndex: source.indexOf("helper"),
    });

    expect(signature).toEqual({ minArgs: 2, maxArgs: 2, confidence: "high" });
  });

  it("skips variable function type annotations before arrow parameters", () => {
    const source = "export const helper: (x: string) => void = (a: string, b: number) => b;";
    const signature = extractCallableSignature({
      languageId: "ts",
      source,
      symbolStartIndex: source.indexOf("helper"),
    });

    expect(signature).toEqual({ minArgs: 2, maxArgs: 2, confidence: "high" });
  });

  it("does not treat destructuring defaults as optional object parameters", () => {
    const source = "export function helper({ a = 1 }: Options, b: string) { return b; }";
    const signature = extractCallableSignature({
      languageId: "ts",
      source,
      symbolStartIndex: source.indexOf("helper"),
    });

    expect(signature).toEqual({ minArgs: 2, maxArgs: 2, confidence: "high" });
  });

  it("ignores TypeScript this parameters in callable signatures", () => {
    const source = "export function helper(this: Console, a: string) { return a; }";
    const signature = extractCallableSignature({
      languageId: "ts",
      source,
      symbolStartIndex: source.indexOf("helper"),
    });

    expect(signature).toEqual({ minArgs: 1, maxArgs: 1, confidence: "high" });
  });

  it("does not count trailing parameter commas as parameters", () => {
    const source = "export function helper(a: string, b: number,) { return a + b; }";
    const signature = extractCallableSignature({
      languageId: "ts",
      source,
      symbolStartIndex: source.indexOf("helper"),
    });

    expect(signature).toEqual({ minArgs: 2, maxArgs: 2, confidence: "high" });
  });

  it("extracts minimum arity for optional and defaulted parameters", () => {
    const source = "export function helper(a: string, b = 1, c?: boolean) { return a; }";
    const signature = extractCallableSignature({
      languageId: "ts",
      source,
      symbolStartIndex: source.indexOf("helper"),
    });

    expect(signature).toEqual({ minArgs: 1, maxArgs: 3, confidence: "high" });
  });

  it("requires arguments through the last required parameter", () => {
    const source = "export function helper(a = 1, b: string) { return b; }";
    const signature = extractCallableSignature({
      languageId: "ts",
      source,
      symbolStartIndex: source.indexOf("helper"),
    });

    expect(signature).toEqual({ minArgs: 2, maxArgs: 2, confidence: "high" });
  });

  it("does not treat default comparison operators as TypeScript parameter type arguments", () => {
    const source = "export function helper(a = x < y, b = c > d) { return [a, b]; }";
    const signature = extractCallableSignature({
      languageId: "ts",
      source,
      symbolStartIndex: source.indexOf("helper"),
    });

    expect(signature).toEqual({ minArgs: 0, maxArgs: 2, confidence: "high" });
  });

  it("does not treat typed default comparisons as TypeScript parameter type arguments", () => {
    const source = "export function helper(a: Box<string> = x < y, b = c > d) { return [a, b]; }";
    const signature = extractCallableSignature({
      languageId: "ts",
      source,
      symbolStartIndex: source.indexOf("helper"),
    });

    expect(signature).toEqual({ minArgs: 0, maxArgs: 2, confidence: "high" });
  });

  it("marks rest signatures as unbounded", () => {
    const source = "export function helper(a: string, ...rest: string[]) { return rest; }";
    const signature = extractCallableSignature({
      languageId: "ts",
      source,
      symbolStartIndex: source.indexOf("helper"),
    });

    expect(signature).toEqual({ minArgs: 1, maxArgs: null, confidence: "high" });
  });

  it("returns null for unsupported languages", () => {
    const source = "def helper(a, b):\n    return a";
    const signature = extractCallableSignature({
      languageId: "python",
      source,
      symbolStartIndex: source.indexOf("helper"),
    });

    expect(signature).toBeNull();
  });

  it("counts fixed callsite arguments", () => {
    const source = "helper(one, two, three);";
    const call = extractCallsiteArguments({
      languageId: "ts",
      source,
      calleeStartIndex: source.indexOf("helper"),
    });

    expect(call).toEqual({ argCount: 3, confidence: "high" });
  });

  it("counts nested expressions as one argument each", () => {
    const source = "helper(fn(a, b), { x: [1, 2] });";
    const call = extractCallsiteArguments({
      languageId: "ts",
      source,
      calleeStartIndex: source.indexOf("helper"),
    });

    expect(call).toEqual({ argCount: 2, confidence: "high" });
  });

  it("does not split commas inside TypeScript callsite type arguments", () => {
    const source = "helper(value as Map<string, number>, other);";
    const call = extractCallsiteArguments({
      languageId: "ts",
      source,
      calleeStartIndex: source.indexOf("helper"),
    });

    expect(call).toEqual({ argCount: 2, confidence: "high" });
  });

  it("does not split commas inside nested TypeScript callsite type arguments", () => {
    const source = "helper(value as Foo<Bar<Baz, Qux>, Quux>, other);";
    const call = extractCallsiteArguments({
      languageId: "ts",
      source,
      calleeStartIndex: source.indexOf("helper"),
    });

    expect(call).toEqual({ argCount: 2, confidence: "high" });
  });

  it("does not split commas inside JavaScript regex literal arguments", () => {
    const source = "helper(/[/,]/, other);";
    const call = extractCallsiteArguments({
      languageId: "ts",
      source,
      calleeStartIndex: source.indexOf("helper"),
    });

    expect(call).toEqual({ argCount: 2, confidence: "high" });
  });

  it("counts a single JavaScript regex literal argument with a comma", () => {
    const source = "helper(/,/);";
    const call = extractCallsiteArguments({
      languageId: "ts",
      source,
      calleeStartIndex: source.indexOf("helper"),
    });

    expect(call).toEqual({ argCount: 1, confidence: "high" });
  });

  it("does not split commas inside regex literals returned by arrow arguments", () => {
    const source = "helper(() => /,/);";
    const call = extractCallsiteArguments({
      languageId: "ts",
      source,
      calleeStartIndex: source.indexOf("helper"),
    });

    expect(call).toEqual({ argCount: 1, confidence: "high" });
  });

  it("counts comparison expression callsite arguments separately", () => {
    const source = "helper(a < b, c > d);";
    const call = extractCallsiteArguments({
      languageId: "ts",
      source,
      calleeStartIndex: source.indexOf("helper"),
    });

    expect(call).toEqual({ argCount: 2, confidence: "high" });
  });

  it("counts callsite arguments with apostrophes in comments", () => {
    const source = "helper(a /* user's value */, b);";
    const call = extractCallsiteArguments({
      languageId: "ts",
      source,
      calleeStartIndex: source.indexOf("helper"),
    });

    expect(call).toEqual({ argCount: 2, confidence: "high" });
  });

  it("does not count trailing argument commas as arguments", () => {
    const source = 'helper("x",);';
    const call = extractCallsiteArguments({
      languageId: "ts",
      source,
      calleeStartIndex: source.indexOf("helper"),
    });

    expect(call).toEqual({ argCount: 1, confidence: "high" });
  });

  it("counts nested generic TypeScript calls with resolved callee ranges", () => {
    const source = "helper<Map<string, Array<number>>>(value);";
    const calleeStartIndex = source.indexOf("helper");
    const call = extractCallsiteArguments({
      languageId: "ts",
      source,
      calleeStartIndex,
      calleeEndIndex: calleeStartIndex + "helper".length,
    });

    expect(call).toEqual({ argCount: 1, confidence: "high" });
  });

  it("does not treat spaced comparison syntax as a generic call", () => {
    const source = "helper < value > (arg);";
    const calleeStartIndex = source.indexOf("helper");
    const call = extractCallsiteArguments({
      languageId: "ts",
      source,
      calleeStartIndex,
      calleeEndIndex: calleeStartIndex + "helper".length,
    });

    expect(call).toBeNull();
  });

  it("counts generic calls with function type constraints", () => {
    const source = "helper<T extends (x: Array<string>) => number>(value);";
    const calleeStartIndex = source.indexOf("helper");
    const call = extractCallsiteArguments({
      languageId: "ts",
      source,
      calleeStartIndex,
      calleeEndIndex: calleeStartIndex + "helper".length,
    });

    expect(call).toEqual({ argCount: 1, confidence: "high" });
  });

  it("counts generic TypeScript calls with resolved callee ranges", () => {
    const source = "helper<string>(value);";
    const calleeStartIndex = source.indexOf("helper");
    const call = extractCallsiteArguments({
      languageId: "ts",
      source,
      calleeStartIndex,
      calleeEndIndex: calleeStartIndex + "helper".length,
    });

    expect(call).toEqual({ argCount: 1, confidence: "high" });
  });

  it("returns null for spread arguments", () => {
    const source = "helper(...values);";
    const call = extractCallsiteArguments({
      languageId: "ts",
      source,
      calleeStartIndex: source.indexOf("helper"),
    });

    expect(call).toBeNull();
  });

  it("does not treat a non-call reference as a later call expression", () => {
    const source = "const value = helper;\nother();";
    const calleeStartIndex = source.indexOf("helper");
    const call = extractCallsiteArguments({
      languageId: "ts",
      source,
      calleeStartIndex,
      calleeEndIndex: calleeStartIndex + "helper".length,
    });

    expect(call).toBeNull();
  });

  it("should identify signature changes using AST", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "codegraph-impact-signature-"));

    try {
      const file = path.join(root, "test.ts").replace(/\\/g, "/");
      await fsp.writeFile(file, `export function foo(a: number) { return a; }`);

      const consumer = path.join(root, "consumer.ts").replace(/\\/g, "/");
      await fsp.writeFile(consumer, `import { foo } from "./test"; console.log(foo(1));`);

      const index = await buildProjectIndex(root);

      const diffText = `diff --git a/test.ts b/test.ts
--- a/test.ts
+++ b/test.ts
@@ -1,1 +1,1 @@
-export function foo(a: number) { return a; }
+export function foo(a: number, b: string) { return a; }
`;

      const result = await analyzeImpactFromDiff(root, index, {
        provider: "raw",
        diffText,
        includeTests: true,
      });

      const report = expectImpactReport(result);
      expect(report.impacted.length).toBeGreaterThan(0);
      const impact = report.impacted.find((item) => item.file === "consumer.ts");
      expect(impact).toBeDefined();
      expect(impact?.explain?.hints).toContain("signatureChanged");
    } finally {
      await fsp.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

const CALL_NODE_TYPES: Record<string, true> = {
  call: true,
  call_expression: true,
  function_call_expression: true,
  invocation_expression: true,
  method_invocation: true,
  object_creation_expression: true,
  scoped_call_expression: true,
  member_call_expression: true,
};

function parseFixture(fileName: string, source: string): { languageId: string; tree: SyntaxTreeLike } {
  const support = supportForFile(fileName);
  if (!support) {
    throw new Error(`No language support for ${fileName}`);
  }
  const execution = getNativeSyntaxTreeExecution(source, support);
  if (!execution.tree) {
    throw new Error(`Native parse failed for ${fileName}: ${execution.error ?? "unknown error"}`);
  }
  return { languageId: support.id, tree: new ProjectedSyntaxTree(source, execution.tree) };
}

function findAncestorOfType(node: SyntaxNodeLike | null, types: Record<string, true>): SyntaxNodeLike | null {
  let current = node;
  while (current) {
    if (types[current.type]) {
      return current;
    }
    current = current.parent;
  }
  return null;
}

/** First occurrence of `marker` whose ancestor matches `types`, so class-name hits never win. */
function findTypedNodeAt(
  tree: SyntaxTreeLike,
  source: string,
  marker: string,
  types: Record<string, true>,
): SyntaxNodeLike {
  let at = source.indexOf(marker);
  while (at >= 0) {
    const node = tree.rootNode.descendantForIndex(at, at);
    const match = findAncestorOfType(node, types);
    if (match) {
      return match;
    }
    at = source.indexOf(marker, at + 1);
  }
  throw new Error(`No ${Object.keys(types).join("/")} node at ${marker}`);
}

describe("shared callable arity facts (#378 signature rows)", () => {
  type ArityRow = [string, string, string, [number, number | null], [number, number | null], string];
  const arityRows: ArityRow[] = [
    // file, source, marker, bound, unbound, kind
    [
      "box.py",
      "class Box:\n    @staticmethod\n    def target(self):\n        return 1\n",
      "target",
      [1, 1],
      [1, 1],
      "static-method",
    ],
    [
      "box.py",
      "class Box:\n    def target(receiver, value):\n        return value\n",
      "target",
      [1, 1],
      [2, 2],
      "instance-method",
    ],
    [
      "box.py",
      "class Box:\n    @classmethod\n    def target(cls, value):\n        return value\n",
      "target",
      [1, 1],
      [2, 2],
      "class-method",
    ],
    ["mod.py", "def target(self, a, b):\n    return a\n", "target", [3, 3], [3, 3], "function"],
    ["box.rb", "def target(cls)\nend\n", "target", [1, 1], [1, 1], "function"],
    ["box.rb", "def target(&block)\nend\n", "target", [0, 0], [0, 0], "function"],
    ["box.rb", "def target(value, &block)\nend\n", "target", [1, 1], [1, 1], "function"],
    ["box.swift", "func target(_ value: Int = 1) -> Int { return value }\n", "target", [0, 1], [0, 1], "function"],
    // Argument labels and a trailing closure skip defaults before a required parameter; `...` is unbounded.
    ["box.swift", "func target(a: Int = 1, b: Int) {}\n", "target", [1, 2], [1, 2], "function"],
    [
      "box.swift",
      'func target(_ items: Int..., separator: String = " ") {}\n',
      "target",
      [0, null],
      [0, null],
      "function",
    ],
    [
      "box.swift",
      "func target(_ a: Int, scale: Int? = nil, draw: () -> Void) {}\n",
      "target",
      [2, 3],
      [2, 3],
      "function",
    ],
    [
      "Box.java",
      "class Box { int target(Map<String, Integer> value) { return 1; } }",
      "target",
      [1, 1],
      [1, 1],
      "function",
    ],
    [
      "Box.java",
      "class Box { int target(Map<String, Integer> first, int second) { return 1; } }",
      "target",
      [2, 2],
      [2, 2],
      "function",
    ],
    [
      "Box.java",
      "class Box { int target(Box this, int value) { return value; } }",
      "target",
      [1, 1],
      [2, 2],
      "instance-method",
    ],
    [
      "Box.cs",
      "class Box { int Target(Dictionary<string, int> value) { return 1; } }",
      "Target",
      [1, 1],
      [1, 1],
      "function",
    ],
    // A C# extension method's `this` parameter is the receiver of `value.M()` and an explicit
    // argument of `Ext.M(value)`; an ordinary static method has no receiver either way.
    [
      "Ext.cs",
      "static class Ext { public static int Target(this string value, int n = 1) { return n; } }",
      "Target",
      [0, 1],
      [1, 2],
      "instance-method",
    ],
    [
      "Ext.cs",
      "static class Ext { public static int Target(string value, int n = 1) { return n; } }",
      "Target",
      [1, 2],
      [1, 2],
      "function",
    ],
    ["lib.rs", "trait Runner { fn target(&self, value: i32); }\n", "target", [1, 1], [2, 2], "instance-method"],
    ["box.kt", "fun target(value: Int = 1): Int { return value }\n", "target", [0, 1], [0, 1], "function"],
    ["a.go", "package p\nfunc target(a, b string) {}\n", "target", [2, 2], [2, 2], "function"],
  ];
  it.each(arityRows)("measures %s %s with bound %s", (fileName, source, marker, bound, unbound, kind) => {
    const parsed = parseFixture(fileName, source);
    const declaration = findTypedNodeAt(parsed.tree, source, marker, CALLABLE_DECLARATION_NODE_TYPES);

    const boundArity = getCallableArity({
      languageId: parsed.languageId,
      source,
      declaration,
      binding: "bound",
    });
    expect(boundArity ? [boundArity.minArgs, boundArity.maxArgs] : null).toEqual(bound);

    const unboundArity = getCallableArity({
      languageId: parsed.languageId,
      source,
      declaration,
      binding: "unbound",
    });
    expect(unboundArity ? [unboundArity.minArgs, unboundArity.maxArgs] : null).toEqual(unbound);

    expect(getCallableDeclarationKind({ languageId: parsed.languageId, source, declaration })).toBe(kind);

    const publicSignature = extractCallableSignature({
      languageId: parsed.languageId,
      source,
      symbolStartIndex: source.indexOf(marker),
      tree: parsed.tree,
    });
    expect(publicSignature ? [publicSignature.minArgs, publicSignature.maxArgs] : null).toEqual(bound);
  });
});

describe("shared callsite argument facts (#378 rows)", () => {
  type CallRow = [string, string, string, number | null];
  const callRows: CallRow[] = [
    // file, source, marker, expected count (null = unknown)
    ["call.kt", "class Box { fun caller(): Int = this.target(*values) }\n", "this.target", null],
    ["call.kt", "fun run(){ helper(1) { } }\n", "helper", 2],
    ["call.kt", "fun run(){ helper() }\n", "helper", 0],
    ["call.swift", "func run(){ helper(1) { } }\n", "helper", 2],
    // A trailing closure body holds other calls, whose arguments are not the callee's.
    ["call.swift", "func run(){ helper { other(1, 2, 3) } }\n", "helper", 1],
    ["call.swift", "func run(){ helper(a: 1, b: 2) { } }\n", "helper", 3],
    ["call.swift", "func run(){ helper { } second: { } }\n", "helper", 2],
    // `await` puts the call under the call that holds the trailing closure; `try await` keeps one call.
    ["call.swift", "func run() async { let x = await helper(1) { } }\n", "helper", 2],
    ["call.swift", "func run() async { let x = await helper(a: 1, b: 2) { } }\n", "helper", 3],
    ["call.swift", "func run() async throws { let x = try await helper(1) { } }\n", "helper", 2],
    ["call.rb", "helper()\n", "helper", 0],
    ["call.rb", "helper(1) { }\n", "helper", 1],
    [
      "Call.java",
      "class Call { int target(Box this, int value) { return value; } int caller() { return this.target(1, 2); } }",
      "this.target",
      2,
    ],
  ];
  it.each(callRows)("counts %s %s as %s", (fileName, source, marker, expected) => {
    const parsed = parseFixture(fileName, source);
    const call = findTypedNodeAt(parsed.tree, source, marker, CALL_NODE_TYPES);
    const count = getCallArgumentCount({ languageId: parsed.languageId, source, call });
    expect(count).toBe(expected);
  });
});

describe("impact call-form binding (#378 consumer behavior)", () => {
  it.each([
    {
      label: "accepts bound instance calls without counting the receiver",
      fileName: "box.py",
      after:
        "class Box:\n    def target(self, value):\n        return value\n    def caller(self):\n        return self.target(1)\n",
      beforeSignature: "    def target(self, value, extra):",
      afterSignature: "    def target(self, value):",
      callsiteNeedle: "self.target(1)",
      expectedStatus: "compatible",
    },
    {
      label: "accepts unbound instance calls that pass the receiver",
      fileName: "box.py",
      after:
        "class Box:\n    def target(self, value):\n        return value\n    def caller(self):\n        return Box.target(self, 1)\n",
      beforeSignature: "    def target(self, value, extra):",
      afterSignature: "    def target(self, value):",
      callsiteNeedle: "Box.target(self, 1)",
      expectedStatus: "compatible",
    },
    {
      label: "still flags bound calls below the minimum",
      fileName: "box.py",
      after:
        "class Box:\n    def target(self, value):\n        return value\n    def caller(self):\n        return self.target()\n",
      beforeSignature: "    def target(self, value, extra):",
      afterSignature: "    def target(self, value):",
      callsiteNeedle: "self.target()",
      expectedStatus: "likely_mismatch",
    },
    {
      label: "never drops a static method receiver parameter",
      fileName: "box.py",
      after:
        "class Box:\n    @staticmethod\n    def target(self, value):\n        return value\n    def caller(self):\n        return Box.target(1, 2)\n",
      beforeSignature: "    def target(self):",
      afterSignature: "    def target(self, value):",
      callsiteNeedle: "Box.target(1, 2)",
      expectedStatus: "compatible",
    },
    {
      label: "binds the class receiver at classmethod calls",
      fileName: "box.py",
      after:
        "class Box:\n    @classmethod\n    def target(cls, value):\n        return value\n    def caller(self):\n        return Box.target(1)\n",
      beforeSignature: "    def target(cls):",
      afterSignature: "    def target(cls, value):",
      callsiteNeedle: "Box.target(1)",
      expectedStatus: "compatible",
    },
    {
      label: "does not count a Java explicit receiver as an argument",
      fileName: "Box.java",
      after:
        "class Box { int target(Box this, int value) { return value; } int caller() { return this.target(1); } }\n",
      beforeSignature: "class Box { int target(Box this) { return 1; } int caller() { return this.target(1); } }",
      afterSignature:
        "class Box { int target(Box this, int value) { return value; } int caller() { return this.target(1); } }",
      callsiteNeedle: "this.target(1)",
      expectedStatus: "compatible",
    },
    {
      label: "still flags Java calls above the maximum",
      fileName: "Box.java",
      after:
        "class Box { int target(Box this, int value) { return value; } int caller() { return this.target(1, 2); } }\n",
      beforeSignature: "class Box { int target(Box this) { return 1; } int caller() { return this.target(1, 2); } }",
      afterSignature:
        "class Box { int target(Box this, int value) { return value; } int caller() { return this.target(1, 2); } }",
      callsiteNeedle: "this.target(1, 2)",
      expectedStatus: "likely_mismatch",
    },
    {
      label: "counts a C# extension receiver passed through its static class",
      fileName: "Ext.cs",
      after:
        "static class Ext {\n  public static int target(this string value, int n) { return n; }\n  static int caller(string s) { return Ext.target(s, 2); }\n}\n",
      beforeSignature: "  public static int target(this string value) { return 0; }",
      afterSignature: "  public static int target(this string value, int n) { return n; }",
      callsiteNeedle: "Ext.target(s, 2)",
      expectedStatus: "compatible",
    },
    {
      label: "still flags C# static-class extension calls missing the receiver",
      fileName: "Ext.cs",
      after:
        "static class Ext {\n  public static int target(this string value, int n) { return n; }\n  static int caller(string s) { return Ext.target(2); }\n}\n",
      beforeSignature: "  public static int target(this string value) { return 0; }",
      afterSignature: "  public static int target(this string value, int n) { return n; }",
      callsiteNeedle: "Ext.target(2)",
      expectedStatus: "likely_mismatch",
    },
    {
      label: "counts a C# extension receiver at a bare call inside its static class",
      fileName: "Ext.cs",
      after:
        "static class Ext {\n  public static int target(this string value, int n = 1) { return n; }\n  static int caller(string s) { return target(s, 2); }\n}\n",
      beforeSignature: "  public static int target(this string value) { return 0; }",
      afterSignature: "  public static int target(this string value, int n = 1) { return n; }",
      callsiteNeedle: "target(s, 2)",
      expectedStatus: "compatible",
    },
    {
      label: "does not count Ruby block capture as a positional slot",
      fileName: "box.rb",
      after: "def target(*args, &block)\n  1\nend\n\ndef caller\n  target()\nend\n",
      beforeSignature: "def target(&block)",
      afterSignature: "def target(*args, &block)",
      callsiteNeedle: "target()",
      expectedStatus: "compatible",
    },
    {
      label: "reports unknown for Kotlin spread calls instead of a mismatch",
      fileName: "box.kt",
      after: "fun target(value: Int, extra: Int) { }\n\nfun caller(values: IntArray) { target(*values) }\n",
      beforeSignature: "fun target(value: Int) { }",
      afterSignature: "fun target(value: Int, extra: Int) { }",
      callsiteNeedle: "target(*values)",
      expectedStatus: null,
    },
  ])("$label", async ({ fileName, after, beforeSignature, afterSignature, callsiteNeedle, expectedStatus }) => {
    useTypeScriptEngine("a Java or Kotlin call among overloads", /'still flags Java calls above the maxi…'/);
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "dg-impact-call-form-"));
    try {
      const targetFile = path.join(root, fileName).replace(/\\/g, "/");
      await fsp.writeFile(targetFile, after, "utf8");
      const index = await buildProjectIndex(root, { cache: "memory" });
      const changedLine = after.split("\n").findIndex((line) => line === afterSignature) + 1;
      expect(changedLine).toBeGreaterThan(0);
      const diffText = `diff --git a/${fileName} b/${fileName}
--- a/${fileName}
+++ b/${fileName}
@@ -${changedLine},1 +${changedLine},1 @@
-${beforeSignature}
+${afterSignature}
`;

      const result = await analyzeImpactFromDiff(root, index, {
        provider: "raw",
        diffText,
        includeTests: true,
      });

      if ("files" in result) {
        throw new Error("Expected non-compact impact report");
      }
      const changed = result.changedSymbols.find((symbol) => symbol.name === "target");
      expect(changed).toBeDefined();
      const callsiteLine = after.split("\n").findIndex((line) => line.includes(callsiteNeedle)) + 1;
      const hint = changed?.callCompatibility?.find((item) => item.callsiteRange.start.line === callsiteLine);
      expect(hint ? hint.status : null).toBe(expectedStatus);
    } finally {
      await fsp.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

describe("impact of changing a Zig method", () => {
  it("counts the receiver only for a call through the type", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "dg-impact-zig-"));
    try {
      const signature = "    pub fn add(self: *Store, a: i32, b: i32) void {}";
      await fsp.writeFile(path.join(root, "store.zig"), ["pub const Store = struct {", signature, "};"].join("\n"));
      await fsp.writeFile(
        path.join(root, "user.zig"),
        [
          'const Store = @import("store.zig").Store;',
          "fn run(s: *Store) void {",
          "    s.add(1, 2);",
          "    Store.add(s, 1, 2);",
          "    s.add(1);",
          "    Store.add(s, 1);",
          "}",
        ].join("\n"),
      );
      const index = await buildProjectIndex(root, { cache: "memory" });
      const diffText = `diff --git a/store.zig b/store.zig
--- a/store.zig
+++ b/store.zig
@@ -2,1 +2,1 @@
-    pub fn add(self: *Store, a: i32) void {}
+${signature}
`;
      const report = await analyzeImpactFromDiff(root, index, { provider: "raw", diffText, includeTests: true });
      if ("files" in report) throw new Error("Expected non-compact impact report");
      const hints = report.changedSymbols.find((s) => s.name === "add")?.callCompatibility ?? [];
      const calls = hints.map((h) => [h.callsiteRange.start.line, h.expected.minArgs, h.status]).sort();
      expect(calls).toEqual([
        [3, 2, "compatible"],
        [4, 3, "compatible"],
        [5, 2, "likely_mismatch"],
        [6, 3, "likely_mismatch"],
      ]);
    } finally {
      await fsp.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

describe("impact call-form binding for alias-qualified C# extension calls", () => {
  it.each([
    ["Alias.Ext.target(s, 2)", "compatible"],
    ["Alias.Ext.target()", "likely_mismatch"],
  ])("classifies %s against the receiver-inclusive range", async (call, expectedStatus) => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "dg-impact-cs-alias-"));
    try {
      const extLines = [
        "namespace N;",
        "public static class Ext {",
        "  public static int target(this string value, int n = 1) { return n; }",
        "}",
      ];
      const useLines = ["using Alias = N;", `class Use { int Go(string s) { return ${call}; } }`];
      await fsp.writeFile(path.join(root, "Ext.cs"), `${extLines.join("\n")}\n`, "utf8");
      await fsp.writeFile(path.join(root, "Use.cs"), `${useLines.join("\n")}\n`, "utf8");
      const index = await buildProjectIndex(root, { cache: "memory" });
      const diffText = `diff --git a/Ext.cs b/Ext.cs
--- a/Ext.cs
+++ b/Ext.cs
@@ -3,1 +3,1 @@
-  public static int target(this string value) { return 0; }
+${extLines[2]}
`;
      const result = await analyzeImpactFromDiff(root, index, { provider: "raw", diffText, includeTests: true });
      if ("files" in result) throw new Error("Expected non-compact impact report");
      const hints = result.changedSymbols.find((symbol) => symbol.name === "target")?.callCompatibility ?? [];
      const hint = hints.find((item) => path.basename(item.callsiteFile) === "Use.cs");
      expect(hint?.expected).toMatchObject({ minArgs: 1, maxArgs: 2 });
      expect(hint?.status).toBe(expectedStatus);
    } finally {
      await fsp.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

describe("impact call compatibility with comments in parameter and argument lists", () => {
  const LANGUAGES = [
    {
      file: "A.java",
      declare: (params: string) => `class A { int f(${params}) { return 1; } }`,
      param: (position: number) => `int p${position}`,
      call: (args: string) => `class A { int run() { return f(${args}); } }`,
    },
    {
      file: "A.kt",
      declare: (params: string) => `fun f(${params}): Int = 1`,
      param: (position: number) => `p${position}: Int`,
      call: (args: string) => `fun run(): Int = f(${args})`,
    },
    {
      file: "A.swift",
      declare: (params: string) => `func f(${params}) -> Int { return 1 }`,
      param: (position: number) => `_ p${position}: Int`,
      call: (args: string) => `func run() -> Int { return f(${args}) }`,
    },
    {
      file: "a.rs",
      declare: (params: string) => `fn f(${params}) -> i32 { 1 }`,
      param: (position: number) => `p${position}: i32`,
      call: (args: string) => `fn run() -> i32 { f(${args}) }`,
    },
  ];
  const PLACES: CommentPlace[] = ["first", "middle", "last", "only"];

  describe.each(LANGUAGES)("$file", ({ file, declare, param, call }) => {
    it.each(PLACES.flatMap((place) => [BLOCK_COMMENT, LINE_COMMENT].map((comment) => [place, comment] as const)))(
      "counts the parameters and arguments around a comment at %s (%j)",
      (place, comment) => {
        const count = place === "only" ? 0 : 2;
        const declared = declare(listWithComment(itemsAt(place, param), place, comment));
        const wider = declare(Array.from({ length: count + 1 }, (_, at) => param(at + 1)).join(", "));
        const signature = (source: string) => {
          const { languageId, tree } = parseFixture(file, source);
          return extractCallableSignature({ languageId, source, symbolStartIndex: source.indexOf("f("), tree });
        };
        expect(signature(declared)).toEqual({ minArgs: count, maxArgs: count, confidence: "high" });
        expect(signature(wider)).toEqual({ minArgs: count + 1, maxArgs: count + 1, confidence: "high" });

        const source = call(
          listWithComment(
            itemsAt(place, (position) => `${position}`),
            place,
            comment,
          ),
        );
        const { languageId, tree } = parseFixture(file, source);
        const callsite = extractCallsiteArguments({ languageId, source, calleeStartIndex: source.indexOf("f("), tree });
        expect(callsite).toEqual({ argCount: count, confidence: "high" });
      },
    );
  });
});
