import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createAgentSession, findCallersWithSession } from "../src/agent.js";
import { buildSymbolGraphDetailed } from "../src/graphs/symbol-graph-detailed.js";
import { findCallHierarchy } from "../src/indexer/call-hierarchy.js";
import { buildProjectIndex } from "../src/indexer/build-index.js";
import * as nativeRuntime from "../src/native/tree-sitter-native.js";
import { mkTmpDir } from "./helpers/filesystem.js";
import { byEngine, useTypeScriptEngine } from "./helpers/engine.js";

const nativeDescribe = nativeRuntime.isNativeTreeSitterAvailable() ? describe : describe.skip;
const roots: string[] = [];

afterAll(async () => {
  for (const root of roots) await fs.rm(root, { recursive: true, force: true });
});

type ProvenCall = {
  file: string;
  caller: string;
  callee: string;
};

const PROVEN_CALLS: ProvenCall[] = [
  { file: "calls.ts", caller: "tsCaller", callee: "tsCallee" },
  { file: "calls.tsx", caller: "tsxCaller", callee: "tsxCallee" },
  { file: "calls.js", caller: "jsCaller", callee: "jsCallee" },
  { file: "calls.py", caller: "py_caller", callee: "py_callee" },
  { file: "Calls.php", caller: "phpCaller", callee: "phpCallee" },
  { file: "Calls.java", caller: "javaCaller", callee: "javaCallee" },
  { file: "Calls.cs", caller: "CsCaller", callee: "CsCallee" },
  { file: "calls.go", caller: "goCaller", callee: "goCallee" },
  { file: "calls.rs", caller: "rust_caller", callee: "rust_callee" },
  { file: "calls.rb", caller: "ruby_caller", callee: "ruby_callee" },
  { file: "Calls.kt", caller: "ktCaller", callee: "ktCallee" },
  { file: "Calls.swift", caller: "swiftCaller", callee: "swiftCallee" },
  { file: "calls.zig", caller: "zigCaller", callee: "zigCallee" },
  { file: "calls.c", caller: "c_caller", callee: "c_callee" },
  { file: "calls.cpp", caller: "cpp_caller", callee: "cpp_callee" },
  { file: "Calls.svelte", caller: "svelteCaller", callee: "svelteCallee" },
];

nativeDescribe("call hierarchy language parity", () => {
  it("returns exact proven call edges for the languages covered by existing detailed extraction", async () => {
    const root = await mkTmpDir("cg-call-parity-");
    roots.push(root);
    const fixtures: Record<string, string> = {
      "calls.ts": ["function tsCallee(): void {}", "function tsCaller(): void { tsCallee(); }"].join("\n"),
      "calls.tsx": ["function tsxCallee(): void {}", "function tsxCaller(): void { tsxCallee(); }"].join("\n"),
      "calls.js": ["function jsCallee() {}", "function jsCaller() { jsCallee(); }"].join("\n"),
      "calls.py": ["def py_callee():", "    pass", "def py_caller():", "    py_callee()"].join("\n"),
      "Calls.php": ["<?php", "function phpCallee() {}", "function phpCaller() { phpCallee(); }"].join("\n"),
      "Calls.java": ["class Calls {", "  void javaCallee() {}", "  void javaCaller() { javaCallee(); }", "}"].join(
        "\n",
      ),
      "Calls.cs": ["class Calls {", "  void CsCallee() {}", "  void CsCaller() { CsCallee(); }", "}"].join("\n"),
      "calls.go": ["package calls", "func goCallee() {}", "func goCaller() { goCallee() }"].join("\n"),
      "calls.rs": ["fn rust_callee() {}", "fn rust_caller() { rust_callee(); }"].join("\n"),
      "calls.rb": ["def ruby_callee", "end", "def ruby_caller", "  ruby_callee()", "end"].join("\n"),
      "Calls.kt": ["fun ktCallee() {}", "fun ktCaller() { ktCallee() }"].join("\n"),
      "Calls.swift": ["func swiftCallee() {}", "func swiftCaller() { swiftCallee() }"].join("\n"),
      "calls.zig": ["fn zigCallee() void {}", "fn zigCaller() void { zigCallee(); }"].join("\n"),
      "calls.c": ["void c_callee() {}", "void c_caller() { c_callee(); }"].join("\n"),
      "calls.cpp": ["void cpp_callee() {}", "void cpp_caller() { cpp_callee(); }"].join("\n"),
      "Calls.svelte": [
        "<script>",
        "function svelteCallee() {}",
        "function svelteCaller() { svelteCallee(); }",
        "</script>",
      ].join("\n"),
    };
    for (const [file, source] of Object.entries(fixtures)) await fs.writeFile(path.join(root, file), source);

    const index = await buildProjectIndex(root, { cache: "off" });
    const graph = await buildSymbolGraphDetailed(index);
    const nodesByName = new Map([...graph.nodes.values()].map((node) => [node.name, node]));

    for (const expected of PROVEN_CALLS) {
      const caller = nodesByName.get(expected.caller);
      const callee = nodesByName.get(expected.callee);
      expect(caller, `${expected.caller} was not indexed`).toBeDefined();
      expect(callee, `${expected.callee} was not indexed`).toBeDefined();
      const result = findCallHierarchy(graph, caller!.id, "outgoing");
      expect(result.status, `${expected.file} hierarchy status`).toBe("ok");
      if (result.status !== "ok") continue;
      const relation = result.entries.find((entry) => entry.symbolId === callee!.id);
      expect(relation, `${expected.caller} -> ${expected.callee} was not extracted`).toBeDefined();
      expect(relation?.depth).toBe(1);
      expect(relation?.callsites).toHaveLength(1);
      const callsite = relation?.callsites[0];
      expect(path.basename(callsite?.file ?? "")).toBe(expected.file);
      const source = fixtures[expected.file]!;
      expect(source.slice(callsite?.range.start.index, callsite?.range.end.index)).toBe(expected.callee);
    }
  });

  it("returns accepted-arity receiver calls through call hierarchy and keeps over-arity calls out", async () => {
    const root = await mkTmpDir("cg-call-arity-parity-");
    roots.push(root);
    const fixtures: Record<string, string> = {
      "arity.ts": [
        "class Box {",
        "  tsTarget(value = 1) { return value; }",
        "  tsCaller() { return this.tsTarget(); }",
        "  tsBad() { return this.tsTarget(1, 2); }",
        "}",
      ].join("\n"),
      "arity.tsx": [
        "class Box {",
        "  tsxTarget(value = 1) { return value; }",
        "  tsxCaller() { return this.tsxTarget(); }",
        "}",
      ].join("\n"),
      "Arity.cs": [
        "class Box {",
        "  int CsTarget(int value = 1) { return value; }",
        "  int CsCaller() { return this.CsTarget(); }",
        "}",
      ].join("\n"),
      "Arity.java": [
        "class Box {",
        "  int javaTarget(int... values) { return 1; }",
        "  int javaCaller() { return this.javaTarget(1, 2); }",
        "}",
      ].join("\n"),
      "ArityRecv.java": [
        "class Box {",
        "  int recvTarget(Box this, int value) { return value; }",
        "  int recvCaller() { return this.recvTarget(1); }",
        "}",
      ].join("\n"),
      "arity.kt": [
        "class Box {",
        "  fun ktTarget(value: Int = 1): Int { return value }",
        "  fun ktCaller(): Int { return this.ktTarget() }",
        "  fun ktBad(): Int { return this.ktTarget(1, 2) }",
        "}",
      ].join("\n"),
      "arity.swift": [
        "class Box {",
        "  func swiftTarget(_ value: Int = 1) -> Int { return value }",
        "  func swiftCaller() -> Int { return self.swiftTarget() }",
        "}",
      ].join("\n"),
      "arity.py": [
        "class Box:",
        "    @staticmethod",
        "    def py_target(self):",
        "        return self",
        "    def py_caller(self):",
        "        return Box.py_target(1)",
      ].join("\n"),
    };
    for (const [file, source] of Object.entries(fixtures)) await fs.writeFile(path.join(root, file), source);

    const index = await buildProjectIndex(root, { cache: "off" });
    const graph = await buildSymbolGraphDetailed(index);
    const nodesByName = new Map([...graph.nodes.values()].map((node) => [node.name, node]));

    const tsBad = { file: "arity.ts", caller: "tsBad", callee: "tsTarget" };
    const proven: ProvenCall[] = [
      { file: "arity.ts", caller: "tsCaller", callee: "tsTarget" },
      { file: "arity.tsx", caller: "tsxCaller", callee: "tsxTarget" },
      { file: "Arity.cs", caller: "CsCaller", callee: "CsTarget" },
      { file: "Arity.java", caller: "javaCaller", callee: "javaTarget" },
      { file: "ArityRecv.java", caller: "recvCaller", callee: "recvTarget" },
      { file: "arity.kt", caller: "ktCaller", callee: "ktTarget" },
      { file: "arity.swift", caller: "swiftCaller", callee: "swiftTarget" },
      { file: "arity.py", caller: "py_caller", callee: "py_target" },
      ...byEngine("a call with too many arguments", [], [tsBad]),
    ];
    for (const expected of proven) {
      const caller = nodesByName.get(expected.caller);
      const callee = nodesByName.get(expected.callee);
      expect(caller, `${expected.caller} was not indexed`).toBeDefined();
      expect(callee, `${expected.callee} was not indexed`).toBeDefined();
      const result = findCallHierarchy(graph, caller!.id, "outgoing");
      expect(result.status, `${expected.file} hierarchy status`).toBe("ok");
      if (result.status !== "ok") continue;
      const relation = result.entries.find((entry) => entry.symbolId === callee!.id);
      expect(relation, `${expected.caller} -> ${expected.callee} was not extracted`).toBeDefined();
      expect(relation?.depth).toBe(1);
    }

    const invalid: ProvenCall[] = [
      ...byEngine("a call with too many arguments", [tsBad], []),
      { file: "arity.kt", caller: "ktBad", callee: "ktTarget" },
    ];
    for (const expected of invalid) {
      const caller = nodesByName.get(expected.caller);
      const callee = nodesByName.get(expected.callee);
      const result = findCallHierarchy(graph, caller!.id, "outgoing");
      expect(result.status, `${expected.file} invalid-arity hierarchy status`).toBe("ok");
      if (result.status !== "ok") continue;
      const relation = result.entries.find((entry) => entry.symbolId === callee!.id);
      expect(relation, `${expected.caller} must not resolve an over-arity ${expected.callee}`).toBeUndefined();
    }
  });
});

type ContextCase = {
  language: string;
  file: string;
  target: string;
  otherFiles?: Record<string, string>;
  source: string[];
  moduleSites: number[];
  anonymous: Array<{ syntax: string; scopeLine: number; sites: number[] }>;
  named: number[];
  enclosing?: string;
};

const contextCases: ContextCase[] = [
  ...["ts", "js"].map((ext) => ({
    language: ext === "ts" ? "TypeScript" : "JavaScript",
    file: `calls.${ext}`,
    target: `target.${ext}::hit`,
    otherFiles: {
      [`target.${ext}`]: "export function hit(x) { return x; }\n",
      [`decoy.${ext}`]: "export function hit(x) { return x + 1; }\n",
    },
    source: [
      'import { hit } from "./target";',
      'import { hit as other } from "./decoy";',
      "hit(0);",
      "[1].map(() => {",
      "  hit(1);",
      "  [2].map(function () { hit(2); });",
      "  other(3);",
      "});",
      "[1].map((hit = other) => hit(4));",
      "function named() {",
      "  hit(5);",
      "  [1].map(() => hit(6));",
      "}",
      "[1].map(() => { { const hit = other; hit(7); } });",
      "class Caller {",
      "  value = hit(8);",
      "  static { hit(9); other(10); }",
      "}",
    ],
    moduleSites: [3, 16, 17],
    anonymous: [
      { syntax: "arrow", scopeLine: 4, sites: [5] },
      { syntax: "function", scopeLine: 6, sites: [6] },
    ],
    named: [11, 12],
  })),
  {
    language: "TypeScript with a syntax error",
    file: "calls.ts",
    target: "target.ts::hit",
    otherFiles: {
      "target.ts": "export function hit(x: number) { return x; }\n",
      "decoy.ts": "export function hit(x: number) { return -x; }\n",
    },
    source: [
      'import { hit } from "./target";',
      'import { hit as other } from "./decoy";',
      "hit(0);",
      "const broken = (;",
      "[1].map(() => { hit(1); other(2); });",
      "export function named() { hit(3); }",
    ],
    moduleSites: [3],
    anonymous: [{ syntax: "arrow", scopeLine: 5, sites: [5] }],
    named: [6],
  },
  {
    language: "TypeScript with a written factory result",
    file: "calls.ts",
    target: "target.ts::hit",
    otherFiles: {
      "target.ts": "export class Target { hit() {} }\nexport function make(): Target { return new Target(); }\n",
      "decoy.ts": "export class Other { hit() {} }\nexport function makeOther(): Other { return new Other(); }\n",
    },
    source: [
      'import { make } from "./target";',
      'import { makeOther } from "./decoy";',
      "const moduleValue = make();",
      "moduleValue.hit();",
      "[1].map(() => {",
      "  const nested = make();",
      "  nested.hit();",
      "  const decoy = makeOther();",
      "  decoy.hit();",
      "});",
      "function named() {",
      "  const value = make();",
      "  value.hit();",
      "}",
    ],
    moduleSites: [4],
    anonymous: [{ syntax: "arrow", scopeLine: 5, sites: [7] }],
    named: [13],
  },
  {
    language: "Python",
    file: "calls.py",
    target: "target.py::hit",
    otherFiles: { "target.py": "def hit(x): return x\n", "decoy.py": "def hit(x): return -x\n" },
    source: [
      "from target import hit",
      "from decoy import hit as other",
      "hit(0)",
      "value = (lambda: (hit(1), other(2)))",
      "def named():",
      "    return hit(3)",
      "(lambda hit: hit(4))(other)",
      "[hit(5) for hit in [other]]",
      "class Caller:",
      "    value = hit(6)",
      "    more = [hit(i) for i in [7]]",
      "    wrong = other(8)",
    ],
    moduleSites: [3, 10, 11],
    anonymous: [{ syntax: "lambda", scopeLine: 4, sites: [4] }],
    named: [6],
  },
  {
    language: "Go",
    file: "calls.go",
    target: "target.go::Hit",
    otherFiles: {
      "go.mod": "module example.test/calls\n\ngo 1.23\n",
      "target.go": "package calls\nfunc Hit(x int) int { return x }\n",
      "decoy/target.go": "package decoy\nfunc Hit(x int) int { return -x }\n",
    },
    source: [
      "package calls",
      'import "example.test/calls/decoy"',
      "var value = Hit(0)",
      "var callback = func() int { return Hit(decoy.Hit(1)) }",
      "func named() int { return Hit(2) }",
      "var paramShadow = func(Hit func(int) int) int { return Hit(3) }",
      "var localShadow = func() int { Hit := decoy.Hit; return Hit(4) }",
    ],
    moduleSites: [3],
    anonymous: [{ syntax: "function", scopeLine: 4, sites: [4] }],
    named: [5],
  },
  {
    language: "Go with a written factory result",
    file: "calls.go",
    target: "symbol:service/target.go:Hit:3:16",
    otherFiles: {
      "go.mod": "module example.test/calls\n\ngo 1.23\n",
      "service/target.go":
        "package service\ntype Target struct{}\nfunc (*Target) Hit() int { return 1 }\nfunc Make() *Target { return nil }\n",
      "decoy/target.go":
        "package decoy\ntype Target struct{}\nfunc (*Target) Hit() int { return 2 }\nfunc Make() *Target { return nil }\n",
    },
    source: [
      "package calls",
      'import "example.test/calls/service"',
      'import "example.test/calls/decoy"',
      "var v = service.Make()",
      "var value = v.Hit()",
      "var callback = func() int {",
      "  d := decoy.Make()",
      "  d.Hit()",
      "  a := service.Make()",
      "  return a.Hit()",
      "}",
      "func named() {",
      "  a := service.Make()",
      "  a.Hit()",
      "}",
    ],
    moduleSites: [5],
    anonymous: [{ syntax: "function", scopeLine: 6, sites: [10] }],
    named: [14],
  },
  {
    language: "Java",
    file: "Caller.java",
    target: "lib/Target.java::hit",
    otherFiles: {
      "lib/Target.java": "package lib; public class Target { public static int hit(int x) { return x; } }\n",
      "lib/Decoy.java": "package lib; public class Decoy { public static int hit(int x) { return -x; } }\n",
    },
    source: [
      "import java.util.function.IntSupplier; import lib.Target; import lib.Decoy;",
      "class Caller {",
      "  static int value = Target.hit(0);",
      "  static IntSupplier good = () -> Target.hit(1);",
      "  static IntSupplier wrongOwner = () -> Decoy.hit(1);",
      "  static IntSupplier wrongArity = () -> Target.hit(1, 2);",
      "  static int named() { return Target.hit(2); }",
      "}",
    ],
    moduleSites: [3],
    anonymous: [{ syntax: "lambda", scopeLine: 4, sites: [4] }],
    named: [7],
    enclosing: "symbol:Caller.java:Caller:2:7",
  },
  {
    language: "Ruby",
    file: "calls.rb",
    target: "calls.rb::hit",
    otherFiles: { "decoy.rb": "class Decoy\n  def self.hit(x); -x; end\nend\n" },
    source: [
      "require_relative 'decoy'",
      "def hit(x); x; end",
      "hit(0)",
      "[1].each { hit(1); Decoy.hit(2) }",
      "Decoy.instance_eval { hit(9); Decoy.hit(10) }",
      "callback = -> { hit(3) }",
      "def named; hit(4); end",
    ],
    moduleSites: [3],
    anonymous: [
      { syntax: "block", scopeLine: 4, sites: [4] },
      { syntax: "lambda", scopeLine: 6, sites: [6] },
    ],
    named: [7],
  },
  {
    language: "PHP",
    file: "calls.php",
    target: "calls.php::hit",
    source: [
      "<?php",
      "function hit(int $x): int { return $x; }",
      "$value = hit(0);",
      "$one = fn() => hit(1);",
      "$two = function () { return hit(2); };",
      "function named(): int { return hit(3); }",
    ],
    moduleSites: [3],
    anonymous: [
      { syntax: "arrow", scopeLine: 4, sites: [4] },
      { syntax: "function", scopeLine: 5, sites: [5] },
    ],
    named: [6],
  },
  {
    language: "C#",
    file: "Calls.cs",
    target: "symbol:Calls.cs:hit:2:14",
    source: [
      "class Calls {",
      "  static int hit(int x) { return x; }",
      "  static int value = hit(0);",
      "  static System.Func<int> callback = () => hit(1);",
      "  static System.Func<int> anonymous = delegate() { return hit(2); };",
      "  static System.Func<System.Func<int, int>, int> shadow = hit => hit(3);",
      "  static System.Func<System.Func<int, int>, int> other = delegate(System.Func<int, int> hit) { return hit(4); };",
      "  static int named() { return hit(5); }",
      "}",
    ],
    moduleSites: [3],
    anonymous: [
      { syntax: "lambda", scopeLine: 4, sites: [4] },
      { syntax: "function", scopeLine: 5, sites: [5] },
    ],
    named: [8],
  },
  {
    language: "Rust",
    file: "calls.rs",
    target: "symbol:calls.rs:hit:1:10",
    source: [
      "const fn hit(x: i32) -> i32 { x }",
      "const VALUE: i32 = hit(0);",
      "const CALLBACK: fn() -> i32 = || hit(1);",
      "const SHADOW: fn(fn(i32) -> i32) -> i32 = |hit| hit(2);",
      "fn named() -> i32 { hit(3) }",
    ],
    moduleSites: [2],
    anonymous: [{ syntax: "closure", scopeLine: 3, sites: [3] }],
    named: [5],
  },
  {
    language: "Swift",
    file: "Calls.swift",
    target: "symbol:Calls.swift:hit:1:6",
    source: [
      "func hit(_ x: Int) -> Int { x }",
      "let value = hit(0)",
      "let callback = { hit(1) }",
      "let shadow = { (hit: (Int) -> Int) in hit(2) }",
      "func named() -> Int { return hit(3) }",
    ],
    moduleSites: [2],
    anonymous: [{ syntax: "lambda", scopeLine: 3, sites: [3] }],
    named: [5],
  },
  {
    language: "Zig",
    file: "calls.zig",
    target: "calls.zig::hit",
    source: [
      "fn hit() i32 { return 1; }",
      "const value = hit();",
      'test "caller block" { _ = hit(); }',
      "fn named() i32 { return hit(); }",
    ],
    moduleSites: [2],
    anonymous: [{ syntax: "block", scopeLine: 3, sites: [3] }],
    named: [4],
  },
];

nativeDescribe("direct caller contexts", () => {
  it("omits unowned calls whose enclosing syntax is under parser recovery", async () => {
    const root = await mkTmpDir("cg-caller-context-recovery-");
    roots.push(root);
    await fs.writeFile(path.join(root, "Lib.swift"), "func helper() -> Int { 1 }\n");
    await fs.writeFile(
      path.join(root, "Calls.swift"),
      ["let good = helper()", "func broken( { helper()", "let shadow = { (helper: () -> Int) in helper() }", ""].join(
        "\n",
      ),
    );
    const session = createAgentSession({ root, buildOptions: { cache: "off" }, freshness: { policy: "manual" } });
    const response = await findCallersWithSession(session, { root, handle: "Lib.swift::helper" });
    expect(
      response.callerContexts?.map(({ kind, file, callsites }) => [
        kind,
        file,
        callsites.map((site) => site.range.start.line),
      ]),
    ).toEqual([["module", "Calls.swift", [1]]]);
  });

  it.each(contextCases)("separates source origins from named callers in $language", async (fixture) => {
    useTypeScriptEngine("the package of a Java or Kotlin file", /\bJava\b/);
    const root = await mkTmpDir("cg-caller-context-parity-");
    roots.push(root);
    const files = { ...fixture.otherFiles, [fixture.file]: fixture.source.join("\n") + "\n" };
    for (const [file, text] of Object.entries(files)) {
      const absolute = path.join(root, file);
      await fs.mkdir(path.dirname(absolute), { recursive: true });
      await fs.writeFile(absolute, text);
    }
    const session = createAgentSession({ root, buildOptions: { cache: "off" }, freshness: { policy: "manual" } });
    const response = await findCallersWithSession(session, { root, handle: fixture.target, depth: 2 });
    expect(
      response.entries.map(({ symbol, callsites }) => [symbol.localName, callsites.map((s) => s.range.start.line)]),
    ).toEqual([["named", fixture.named]]);
    expect(
      response.callerContexts?.map((entry) => [entry.kind, entry.file, entry.callsites.map((s) => s.range.start.line)]),
    ).toEqual([
      ["module", fixture.file, fixture.moduleSites],
      ...fixture.anonymous.map(({ sites }) => ["anonymous", fixture.file, sites]),
    ]);
    expect(
      response.callerContexts?.slice(1).map((entry) => ({
        syntax: entry.kind === "anonymous" ? entry.syntax : undefined,
        scopeLine: entry.range.start.line,
        sites: entry.callsites.map((site) => site.range.start.line),
      })),
    ).toEqual(fixture.anonymous);
    for (const entry of response.callerContexts ?? []) {
      expect(entry.provenance).toEqual(response.entries[0]?.provenance);
      expect(entry).not.toHaveProperty("handle");
      expect(entry).not.toHaveProperty("symbol");
      for (const site of entry.callsites) {
        const line = fixture.source[site.range.start.line - 1]!;
        expect(line.slice(site.range.start.column - 1, site.range.end.column - 1)).toBe(response.target.localName);
      }
    }
    if (fixture.enclosing) {
      const anonymous = response.callerContexts?.[1];
      if (anonymous?.kind !== "anonymous" || !anonymous.enclosingHandle) throw new Error("Missing enclosing handle");
      expect(anonymous.enclosingHandle).toBe(fixture.enclosing);
    }
  });
});
