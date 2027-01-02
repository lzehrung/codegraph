import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { buildSymbolGraphDetailed, type DetailedSymbolGraph } from "../src/graphs/symbol-graph-detailed.js";
import {
  emitReceiverCallEdges,
  type MemberArityRange,
  type ReceiverCallCandidate,
} from "../src/graphs/symbol-graph-detailed/receiver-calls.js";
import type { ReceiverMemberScope } from "../src/graphs/symbol-graph-detailed/receiver-types.js";
import { defNodeId } from "../src/graphs/symbol-graph.js";
import type { SymbolGraph, SymbolNode } from "../src/graphs/symbol-graph.js";
import { findCallHierarchy } from "../src/indexer/call-hierarchy.js";
import { buildProjectIndex } from "../src/indexer/build-index.js";
import { findReferences, goToDefinition } from "../src/index.js";
import { SymbolKind } from "../src/indexer/types.js";
import { memberLookupPolicyFor } from "../src/indexer/member-lookup-policies/index.js";
import { fileIdentityKey } from "../src/util/paths.js";
import { extractCallableSignature } from "../src/impact/call-compatibility.js";
import * as filePrep from "../src/languages/file-prep.js";
import { ProjectedSyntaxTree } from "../src/native/projected-tree.js";
import { getNativeSyntaxTreeExecution, isNativeTreeSitterAvailable } from "../src/native/tree-sitter-native.js";
import { mkTmpDir } from "./helpers/filesystem.js";
import { byEngine, isInRust, useTypeScriptEngine } from "./helpers/engine.js";
import { cppCells } from "./call-form-matrix/languages/cpp.js";
import { goCells } from "./call-form-matrix/languages/go.js";
import { phpCells } from "./call-form-matrix/languages/php.js";
import { pythonCells } from "./call-form-matrix/languages/python.js";
import { rustCells } from "./call-form-matrix/languages/rust.js";
import { tsCells } from "./call-form-matrix/languages/ts.js";
import {
  assertConsumerAgreement,
  buildConsumerAgreementFixture,
  disposeConsumerAgreementFixture,
} from "./helpers/consumer-agreement.js";
import { CSHARP_ALIAS_CALL_SPELLINGS, csharpAliasCallFixture } from "./helpers/csharp-alias-call-fixture.js";

const nativeDescribe = isNativeTreeSitterAvailable() ? describe : describe.skip;
const roots: string[] = [];

afterAll(async () => {
  for (const root of roots) await fs.rm(root, { recursive: true, force: true });
});

async function buildFixture(prefix: string, files: Record<string, string>): Promise<DetailedSymbolGraph> {
  const root = await mkTmpDir(prefix);
  roots.push(root);
  for (const [file, source] of Object.entries(files)) {
    const target = path.join(root, file);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, source);
  }
  // Detailed graphs require native Tree-sitter. This helper is only called from
  // nativeDescribe suites, so it does not run when that runtime is unavailable.
  const index = await buildProjectIndex(root, { cache: "off" });
  return await buildSymbolGraphDetailed(index);
}

/** Function members named `memberName` owned by the type named `ownerName`. */
function membersOwnedBy(
  graph: DetailedSymbolGraph,
  ownerName: string,
  memberName: string,
  ownerFile?: string,
): string[] {
  const owners = [...graph.nodes.values()].filter(
    (node) =>
      node.name === ownerName &&
      node.kind !== "function" &&
      node.kind !== "variable" &&
      (ownerFile === undefined || path.basename(node.file) === ownerFile),
  );
  expect(owners, `expected exactly one ${ownerName} type`).toHaveLength(1);
  const ownerId = owners[0]!.id;
  return graph.edges
    .filter((edge) => edge.label === "member_of" && edge.to === ownerId)
    .map((edge) => edge.from)
    .filter((id) => {
      const node = graph.nodes.get(id);
      return node?.kind === "function" && node.name === memberName;
    });
}

/** Resolves the graph node for a declaration by name and declaring file basename. */
function nodeIn(graph: DetailedSymbolGraph, file: string, name: string): string {
  const matches = [...graph.nodes.values()].filter(
    (node) => node.name === name && path.basename(node.file) === file && node.kind === "function",
  );
  const preferred = matches.filter((node) => node.implementationTarget || node.memberArity !== undefined);
  const candidates = preferred.length ? preferred : matches;
  expect(candidates, `expected exactly one ${name} function in ${file}`).toHaveLength(1);
  return candidates[0]!.id;
}

/** Package-level function that is not a `member_of` any type. */
function freeFunctionIn(graph: DetailedSymbolGraph, file: string, name: string): string {
  const owned = new Set(graph.edges.filter((edge) => edge.label === "member_of").map((edge) => edge.from));
  const matches = [...graph.nodes.values()].filter(
    (node) =>
      node.name === name && path.basename(node.file) === file && node.kind === "function" && !owned.has(node.id),
  );
  expect(matches, `expected exactly one free ${name} function in ${file}`).toHaveLength(1);
  return matches[0]!.id;
}

function outgoingCallCount(graph: DetailedSymbolGraph, callerId: string): number {
  return graph.edges.filter((edge) => edge.label === "calls" && edge.from === callerId).length;
}

/** Callsite texts of `caller -> callee` from the resolved calls edges, or null when no edge exists. */
function callsiteTexts(
  graph: DetailedSymbolGraph,
  calleeId: string,
  callerId: string,
  sources: Record<string, string>,
): string[] | null {
  const result = findCallHierarchy(graph, calleeId, "incoming");
  expect(result.status).toBe("ok");
  if (result.status !== "ok") return null;
  const entry = result.entries.find((candidate) => candidate.symbolId === callerId);
  if (!entry) return null;
  return entry.callsites.map((site) => {
    const source = sources[path.basename(site.file)];
    expect(source, `no fixture source for ${site.file}`).toBeDefined();
    return (source ?? "").slice(site.range.start.index, site.range.end.index);
  });
}

const TS_REPORTER_FIXTURE: Record<string, string> = {
  "lib.ts": "export class Lib { target(): number { return 1; } }\n",
  "caller.ts": [
    'import { Lib } from "./lib";',
    "export class Caller {",
    "  plain(): number { const l = new Lib(); return l.target(); }",
    "  viaThis(): number { return this.plain(); }",
    "}",
  ].join("\n"),
  "lib2.ts": "export function targetFn(): number { return 1; }\n",
  "caller2.ts": ['import { targetFn } from "./lib2";', "export function callIt(): number { return targetFn(); }"].join(
    "\n",
  ),
};

nativeDescribe("receiver proof syntax-site isolation", () => {
  it.each([
    {
      language: "TypeScript",
      cells: tsCells,
      id: "ts/typed-local-receiver-block-shadow",
      innerLine: 9,
      innerDefinitionLine: 2,
    },
    {
      language: "Go",
      cells: goCells,
      id: "go/typed-local-receiver-closure-shadow",
      innerLine: 12,
      innerDefinitionLine: 5,
    },
    {
      language: "Rust",
      cells: rustCells,
      id: "rust/typed-local-receiver-closure-shadow",
      innerLine: 15,
      innerDefinitionLine: 7,
    },
    {
      language: "PHP",
      cells: phpCells,
      id: "php/typed-local-receiver-closure-shadow",
      innerLine: 10,
      innerDefinitionLine: 3,
    },
    {
      language: "C++",
      cells: cppCells,
      id: "cpp/typed-local-receiver-block-shadow",
      innerLine: 9,
      innerDefinitionLine: 2,
    },
  ])("keeps $language shadowed and enclosing receiver calls on their own types", async (testCase) => {
    const cell = testCase.cells.find((candidate) => candidate.id === testCase.id);
    if (!cell || cell.expected === "not_found") throw new Error(`missing resolved matrix cell ${testCase.id}`);
    const fixture = await buildConsumerAgreementFixture("cg-receiver-site-shadow-", cell.files);
    try {
      const outer = membersOwnedBy(fixture.graph, "A", "run");
      const inner = membersOwnedBy(fixture.graph, "B", "run");
      expect(outer).toHaveLength(1);
      expect(inner).toHaveLength(1);
      await assertConsumerAgreement(fixture, {
        file: cell.use.file,
        line: testCase.innerLine,
        token: "run",
        expected: { file: cell.use.file, line: testCase.innerDefinitionLine },
        requireCompleteCoverage: true,
      });
      await assertConsumerAgreement(fixture, {
        file: cell.use.file,
        line: cell.use.line,
        token: "run",
        expected: { file: cell.expected.file, line: cell.expected.line },
        requireCompleteCoverage: true,
      });
      // Both members legitimately have an incoming edge from the same enclosing function.
      // Match exact sites, not just the caller/target pair, to reject cross-site proof sharing.
      const calls = fixture.graph.edges
        .filter((edge) => edge.label === "calls" && fixture.graph.nodes.get(edge.to)?.name === "run")
        .sort((a, b) => (a.site?.range.start.index ?? 0) - (b.site?.range.start.index ?? 0))
        .map((edge) => ({ line: edge.site?.range.start.line, target: edge.to }));
      expect(calls).toEqual([
        { line: testCase.innerLine, target: inner[0] },
        { line: cell.use.line, target: outer[0] },
      ]);
    } finally {
      await disposeConsumerAgreementFixture(fixture);
    }
  });

  it("does not share proven or unproven receivers across blocks and preserves callable closure scopes", async () => {
    const fixture = await buildConsumerAgreementFixture("cg-receiver-site-unproven-", {
      "scope.ts": [
        "class A { run(): number { return 1; } }",
        "class B { run(): number { return 2; } }",
        "export function after(flag: boolean, value: { run(): number }): void {",
        "  const z = new A();",
        "  z.run();",
        "  if (flag) {",
        "    const z = value;",
        "    z.run();",
        "  }",
        "  z.run();",
        "}",
        "export function before(flag: boolean, value: { run(): number }): void {",
        "  const z = new A();",
        "  if (flag) {",
        "    const z = value;",
        "    z.run();",
        "  }",
        "  z.run();",
        "}",
        "export function closures(): number {",
        "  const z = new A();",
        "  const inner = () => {",
        "    const z = new B();",
        "    return z.run();",
        "  };",
        "  return inner() + z.run();",
        "}",
      ].join("\n"),
    });
    try {
      for (const [line, declared] of [
        [8, 3],
        [16, 12],
      ] as const) {
        // The parameter says in its type which member it has.
        const expected = { file: "scope.ts", line: declared };
        await assertConsumerAgreement(fixture, { file: "scope.ts", line, token: "run", expected });
      }
      for (const line of [5, 10, 18, 26]) {
        await assertConsumerAgreement(fixture, {
          file: "scope.ts",
          line,
          token: "run",
          expected: { file: "scope.ts", line: 1 },
        });
      }
      await assertConsumerAgreement(fixture, {
        file: "scope.ts",
        line: 24,
        token: "run",
        expected: { file: "scope.ts", line: 2 },
      });
      const outer = membersOwnedBy(fixture.graph, "A", "run");
      const inner = membersOwnedBy(fixture.graph, "B", "run");
      expect(outer).toHaveLength(1);
      expect(inner).toHaveLength(1);
      const calls = fixture.graph.edges
        .filter((edge) => edge.label === "calls" && fixture.graph.nodes.get(edge.to)?.name === "run")
        .sort((a, b) => (a.site?.range.start.index ?? 0) - (b.site?.range.start.index ?? 0))
        .map((edge) => ({ line: edge.site?.range.start.line, target: edge.to }));
      const inline = calls.filter(({ target }) => target !== outer[0] && target !== inner[0]);
      expect(inline.map(({ line }) => line)).toEqual([8, 16]);
      expect(calls.filter((call) => !inline.includes(call))).toEqual([
        { line: 5, target: outer[0] },
        { line: 10, target: outer[0] },
        { line: 18, target: outer[0] },
        { line: 24, target: inner[0] },
        { line: 26, target: outer[0] },
      ]);
    } finally {
      await disposeConsumerAgreementFixture(fixture);
    }
  });

  it("keeps Python default-expression proof out of a same-named keyword-only parameter's body", async () => {
    const cell = pythonCells.find((candidate) => candidate.id === "python/static-receiver-keyword-only-shadow");
    if (!cell) throw new Error("missing Python keyword-only receiver matrix cell");
    const fixture = await buildConsumerAgreementFixture("cg-receiver-site-default-", cell.files);
    try {
      await assertConsumerAgreement(fixture, {
        file: "scope.py",
        line: 8,
        token: "target",
        expected: { file: "scope.py", line: 2 },
      });
      await assertConsumerAgreement(fixture, {
        file: "scope.py",
        line: 9,
        token: "target",
        expected: "not_found",
      });
      await assertConsumerAgreement(fixture, {
        file: "scope.py",
        line: 12,
        token: "target",
        expected: { file: "scope.py", line: 2 },
      });
      const target = membersOwnedBy(fixture.graph, "Box", "target");
      expect(target).toHaveLength(1);
      const calls = fixture.graph.edges
        .filter((edge) => edge.label === "calls" && fixture.graph.nodes.get(edge.to)?.name === "target")
        .sort((a, b) => (a.site?.range.start.index ?? 0) - (b.site?.range.start.index ?? 0))
        .map((edge) => ({ line: edge.site?.range.start.line, target: edge.to }));
      expect(calls).toEqual([
        { line: 8, target: target[0] },
        { line: 12, target: target[0] },
      ]);
    } finally {
      await disposeConsumerAgreementFixture(fixture);
    }
  });
});

nativeDescribe("receiver method call edges", () => {
  it("records a calls edge for a TypeScript instance method invoked on a constructed receiver", async () => {
    const graph = await buildFixture("cg-receiver-ts-", TS_REPORTER_FIXTURE);
    const target = nodeIn(graph, "lib.ts", "target");
    const plain = nodeIn(graph, "caller.ts", "plain");
    expect(callsiteTexts(graph, target, plain, TS_REPORTER_FIXTURE)).toEqual(["target"]);
  });

  it("records a calls edge for a TypeScript this-receiver method invocation", async () => {
    const graph = await buildFixture("cg-receiver-ts-this-", TS_REPORTER_FIXTURE);
    const plain = nodeIn(graph, "caller.ts", "plain");
    const viaThis = nodeIn(graph, "caller.ts", "viaThis");
    expect(callsiteTexts(graph, plain, viaThis, TS_REPORTER_FIXTURE)).toEqual(["plain"]);
  });

  it("keeps JavaScript arrow this calls on the class while rejecting nested dynamic this", async () => {
    const files: Record<string, string> = {
      "box.js": [
        "export class Box {",
        "  helper() {}",
        "  run() {",
        "    function nested() { this.helper(); }",
        "    const arrow = () => this.helper();",
        "    arrow();",
        "  }",
        "}",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-js-this-boundary-", files);
    const helper = nodeIn(graph, "box.js", "helper");
    const arrow = [...graph.nodes.values()].find((node) => node.name === "arrow")?.id;
    expect(arrow).toBeDefined();
    const sites = graph.edges
      .filter((edge) => edge.label === "calls" && edge.from === arrow && edge.to === helper)
      .map((edge) => edge.site?.range.start.line);
    expect(sites).toEqual([5]);
  });

  it("walks TypeScript inheritance when this names no member on the derived class", async () => {
    const files: Record<string, string> = {
      "base.ts": "export class Base { helper(): void {} }\n",
      "derived.ts": [
        'import { Base } from "./base";',
        "export class Derived extends Base { run(): void { this.helper(); } }",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-ts-inherited-", files);
    const helper = nodeIn(graph, "base.ts", "helper");
    const run = nodeIn(graph, "derived.ts", "run");
    expect(callsiteTexts(graph, helper, run, files)).toEqual(["helper"]);
  });

  it("selects TypeScript callable fields by instance and static scope, never through instance super", async () => {
    const fixture = await buildConsumerAgreementFixture("cg-ts-callable-field-scopes-", {
      "api.ts": "export interface Router { match(value: string): string; }",
      "router.ts": [
        'import type { Router } from "./api";',
        "function route<T>(value: T): T { return value; }",
        "export class Plain implements Router {",
        "  match: typeof route<string> = route;",
        "  static match: typeof route<string> = route;",
        "  static onlyStatic: typeof route<string> = route;",
        "  onlyInstance: typeof route<string> = route;",
        "  arrow = (value: string) => value;",
        "  expression = function (value: string) { return value; };",
        "  method(value: string) { return value; }",
        "}",
        "export class Sub extends Plain {",
        '  viaSuper() { return super.match("super"); }',
        '  viaThis() { return this.match("this"); }',
        '  viaArrow() { return super.arrow("super"); }',
        '  viaExpression() { return super.expression("super"); }',
        '  viaMethod() { return super.method("super"); }',
        "}",
      ].join("\n"),
      "use.ts": [
        'import { Plain, Sub } from "./router";',
        'export function inherited() { return new Sub().match("inherited"); }',
        'export function viaClass() { return Plain.match("static"); }',
        'export function wrongInstance() { return new Plain().onlyStatic("instance"); }',
        'export function wrongClass() { return Plain.onlyInstance("static"); }',
      ].join("\n"),
    });
    try {
      const router = fixture.index.byFile.get(fileIdentityKey(fixture.paths["router.ts"]!));
      const memberId = (name: string, line: number) => {
        const field = router?.locals.find((def) => def.localName === name && def.range.start.line === line);
        if (!field) throw new Error(`Expected ${name} on line ${line}`);
        return defNodeId(field);
      };
      const { graph } = fixture;
      const calls = graph.edges
        .filter((edge) => edge.label === "calls")
        .map((edge) => [graph.nodes.get(edge.from)?.name, edge.to, edge.site?.range.start.line])
        .sort();
      const throughFields = [
        ["inherited", memberId("match", 4), 2],
        ["viaClass", memberId("match", 5), 3],
        ["viaMethod", memberId("method", 10), 17],
        ["viaThis", memberId("match", 4), 14],
      ];
      expect(calls).toEqual(throughFields);
    } finally {
      await disposeConsumerAgreementFixture(fixture);
    }
  });

  it("keeps TypeScript derived-name hiding when only a base overload accepts the call", async () => {
    const files: Record<string, string> = {
      "base.ts": "export class Base { shared(): void {} }\n",
      "derived.ts": [
        'import { Base } from "./base";',
        "export class Derived extends Base {",
        "  shared(value: number): void {}",
        "  run(): void { this.shared(); }",
        "}",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-ts-derived-hide-", files);
    const base = nodeIn(graph, "base.ts", "shared");
    const derived = nodeIn(graph, "derived.ts", "shared");
    const run = nodeIn(graph, "derived.ts", "run");
    expect(callsiteTexts(graph, base, run, files)).toBeNull();
    const found = ["shared"];
    expect(callsiteTexts(graph, derived, run, files)).toEqual(found);
  });

  it("does not turn names inside a computed TypeScript extends expression into inheritance", async () => {
    const files: Record<string, string> = {
      "box.ts": [
        "class Base { helper(): void {} }",
        "function mixin<T>(base: T): T { return base; }",
        "class Derived extends mixin(Base) { run(): void { super.helper(); } }",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-ts-computed-base-", files);
    const helper = nodeIn(graph, "box.ts", "helper");
    const run = nodeIn(graph, "box.ts", "run");
    const base = [...graph.nodes.values()].find((node) => node.name === "Base" && node.kind === "class");
    const derived = [...graph.nodes.values()].find((node) => node.name === "Derived" && node.kind === "class");
    expect(base).toBeDefined();
    expect(derived).toBeDefined();
    expect(
      graph.edges.some((edge) => edge.label === "extends" && edge.from === derived?.id && edge.to === base?.id),
    ).toBe(false);
    expect(callsiteTexts(graph, helper, run, files)).toBeNull();
  });

  it("uses the enclosing TypeScript and Swift member to scope keyword receivers", async () => {
    const cases = [
      {
        prefix: "cg-receiver-ts-static-this-",
        file: "box.ts",
        source: [
          "class Box {",
          "  static load(): void {}",
          "  static boot(): void { this.load(); }",
          "  run(): void { this.load(); }",
          "}",
        ].join("\n"),
        target: "load",
        staticCaller: "boot",
        instanceCaller: "run",
      },
      {
        prefix: "cg-receiver-swift-static-self-",
        file: "Box.swift",
        source: [
          "class Box {",
          "  class func load() {}",
          "  class func boot() { self.load() }",
          "  func run() { self.load() }",
          "}",
        ].join("\n"),
        target: "load",
        staticCaller: "boot",
        instanceCaller: "run",
      },
    ];
    const failures: string[] = [];
    for (const testCase of cases) {
      const files = { [testCase.file]: testCase.source };
      const graph = await buildFixture(testCase.prefix, files);
      const target = nodeIn(graph, testCase.file, testCase.target);
      const staticCaller = nodeIn(graph, testCase.file, testCase.staticCaller);
      const instanceCaller = nodeIn(graph, testCase.file, testCase.instanceCaller);
      if (!callsiteTexts(graph, target, staticCaller, files)) failures.push(`${testCase.file}:static`);
      if (callsiteTexts(graph, target, instanceCaller, files)) failures.push(`${testCase.file}:instance`);
    }
    expect(failures).toEqual([]);
  });

  it("keeps the free-function control case resolved", async () => {
    const graph = await buildFixture("cg-receiver-ts-free-", TS_REPORTER_FIXTURE);
    const targetFn = nodeIn(graph, "lib2.ts", "targetFn");
    const callIt = nodeIn(graph, "caller2.ts", "callIt");
    expect(callsiteTexts(graph, targetFn, callIt, TS_REPORTER_FIXTURE)).toEqual(["targetFn"]);
  });

  it("resolves each same-named method to the class of its own receiver", async () => {
    const files: Record<string, string> = {
      "a.ts": "export class A { run(): number { return 1; } }\n",
      "b.ts": "export class B { run(): number { return 2; } }\n",
      "use.ts": [
        'import { A } from "./a";',
        'import { B } from "./b";',
        "export function useA(): number { const a = new A(); return a.run(); }",
        "export function useB(): number { const b = new B(); return b.run(); }",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-ts-distinct-", files);
    const aRun = nodeIn(graph, "a.ts", "run");
    const bRun = nodeIn(graph, "b.ts", "run");
    const useA = nodeIn(graph, "use.ts", "useA");
    const useB = nodeIn(graph, "use.ts", "useB");
    expect(callsiteTexts(graph, aRun, useA, files)).toEqual(["run"]);
    expect(callsiteTexts(graph, aRun, useB, files)).toBeNull();
    expect(callsiteTexts(graph, bRun, useB, files)).toEqual(["run"]);
    expect(callsiteTexts(graph, bRun, useA, files)).toBeNull();
  });

  it("leaves a structurally typed receiver unresolved instead of guessing by name", async () => {
    const files: Record<string, string> = {
      "svc.ts": "export class Svc { run(): number { return 1; } }\n",
      "dynamic.ts": ["export function callDynamic(value: { run(): number }): number { return value.run(); }"].join(
        "\n",
      ),
    };
    const graph = await buildFixture("cg-receiver-ts-dynamic-", files);
    const svcRun = nodeIn(graph, "svc.ts", "run");
    const callDynamic = nodeIn(graph, "dynamic.ts", "callDynamic");
    expect(callsiteTexts(graph, svcRun, callDynamic, files)).toBeNull();
  });

  it("records the TypeScript method edge from the factory's written return type", async () => {
    const files: Record<string, string> = {
      "svc.ts": [
        "export class Svc { run(): number { return 1; } }",
        "export function getSvc(): Svc { return new Svc(); }",
      ].join("\n"),
      "decoy.ts": "export class Other { run(): number { return 2; } }\n",
      "dyn.ts": [
        'import { getSvc } from "./svc";',
        "export function callIt(): number { const value = getSvc(); return value.run(); }",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-ts-factory-", files);
    const svcRun = nodeIn(graph, "svc.ts", "run");
    const decoyRun = nodeIn(graph, "decoy.ts", "run");
    const callIt = nodeIn(graph, "dyn.ts", "callIt");
    expect(callsiteTexts(graph, svcRun, callIt, files)).toEqual(["run"]);
    expect(callsiteTexts(graph, decoyRun, callIt, files)).toBeNull();
  });

  it("leaves a local whose name collides with a class in the same module unresolved", async () => {
    const files: Record<string, string> = {
      "collide.ts": [
        "export class Lib { libTarget(): number { return 1; } }",
        "export class Other { otherTarget(): number { return 2; } }",
        "export function makeOther(): Other { return new Other(); }",
        "export function run(): number { const Lib = makeOther(); return Lib.libTarget(); }",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-ts-name-collision-", files);
    const run = nodeIn(graph, "collide.ts", "run");
    const libTarget = nodeIn(graph, "collide.ts", "libTarget");
    expect(callsiteTexts(graph, libTarget, run, files)).toBeNull();
  });

  it("leaves a parameter whose name collides with a class in the same module unresolved", async () => {
    const files: Record<string, string> = {
      "param.ts": [
        "export class Lib { libTarget(): number { return 1; } }",
        "export class Registry { registryTarget(): number { return 2; } }",
        "export function run(Lib: Registry): number { return Lib.libTarget(); }",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-ts-param-collision-", files);
    const run = nodeIn(graph, "param.ts", "run");
    const libTarget = nodeIn(graph, "param.ts", "libTarget");
    expect(callsiteTexts(graph, libTarget, run, files)).toBeNull();
  });

  it("records a TypeScript dotted static call through a capitalized type-name receiver", async () => {
    const files: Record<string, string> = {
      "cfg.ts": "export class Cfg { static load(): number { return 1; } }\n",
      "boot.ts": ['import { Cfg } from "./cfg";', "export function boot(): number { return Cfg.load(); }"].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-ts-static-", files);
    const load = nodeIn(graph, "cfg.ts", "load");
    const boot = nodeIn(graph, "boot.ts", "boot");
    expect(callsiteTexts(graph, load, boot, files)).toEqual(["load"]);
  });

  it("records type-scoped static calls that use :: syntax", async () => {
    const cases: { prefix: string; file: string; source: string; member: string; caller: string }[] = [
      {
        prefix: "cg-static-cpp-",
        file: "boot.cpp",
        member: "load",
        caller: "boot",
        source: ["class Cfg { public: static int load() { return 1; } };", "int boot() { return Cfg::load(); }"].join(
          "\n",
        ),
      },
      {
        prefix: "cg-static-rb-",
        file: "boot.rb",
        member: "load",
        caller: "boot",
        source: ["class Cfg", "  def self.load", "    1", "  end", "end", "def boot", "  Cfg::load()", "end"].join(
          "\n",
        ),
      },
    ];
    const missing: string[] = [];
    for (const testCase of cases) {
      const files: Record<string, string> = { [testCase.file]: testCase.source };
      const graph = await buildFixture(testCase.prefix, files);
      const caller = nodeIn(graph, testCase.file, testCase.caller);
      const member = nodeIn(graph, testCase.file, testCase.member);
      if (!callsiteTexts(graph, member, caller, files)) missing.push(testCase.file);
    }
    expect(missing, "type-scoped :: static calls must resolve").toEqual([]);
  });

  it("records calls edges for PHP instance, self, static, class-qualified, and free calls", async () => {
    const files: Record<string, string> = {
      "example.php": [
        "<?php",
        "function php_free() {}",
        "class Example {",
        "    function helper() {}",
        "    static function shared() {}",
        "    function run() {",
        "        php_free();",
        "        $this->HELPER();",
        "        self::HeLpEr();",
        "        static::SHARED();",
        "        Example::ShArEd();",
        "    }",
        "}",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-php-", files);
    const helper = nodeIn(graph, "example.php", "helper");
    const shared = nodeIn(graph, "example.php", "shared");
    const free = nodeIn(graph, "example.php", "php_free");
    const run = nodeIn(graph, "example.php", "run");
    expect(callsiteTexts(graph, helper, run, files)).toEqual(["HELPER", "HeLpEr"]);
    expect(callsiteTexts(graph, shared, run, files)).toEqual(["SHARED", "ShArEd"]);
    expect(callsiteTexts(graph, free, run, files)).toEqual(["php_free"]);
  });

  it("records PHP static calls through case-variant imported aliases", async () => {
    const files: Record<string, string> = {
      "source.php": ["<?php", "namespace App;", "class Service { public static function run() {} }"].join("\n"),
      "consumer.php": ["<?php", "use aPp\\sErViCe as Foo;", "function boot() { fOo::run(); }"].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-php-alias-case-", files);
    const run = nodeIn(graph, "source.php", "run");
    const boot = nodeIn(graph, "consumer.php", "boot");
    expect(callsiteTexts(graph, run, boot, files)).toEqual(["run"]);
  });

  it("records PHP nullsafe receiver calls", async () => {
    const files: Record<string, string> = {
      "ns.php": [
        "<?php",
        "class Box {",
        "    function helper() {}",
        "    function run() { $this?->helper(); }",
        "}",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-php-nullsafe-", files);
    const helper = nodeIn(graph, "ns.php", "helper");
    const run = nodeIn(graph, "ns.php", "run");
    expect(callsiteTexts(graph, helper, run, files)).toEqual(["helper"]);
  });

  it("records a PHP class-qualified call when a function import uses the same name", async () => {
    const files: Record<string, string> = {
      "lib.php": ["<?php", "namespace Imported;", "function Example() {}"].join("\n"),
      "host.php": [
        "<?php",
        "use function Imported\\Example;",
        "class Example {",
        "    static function shared() {}",
        "    function run() { Example::shared(); }",
        "}",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-php-type-ns-", files);
    const shared = nodeIn(graph, "host.php", "shared");
    const run = nodeIn(graph, "host.php", "run");
    expect(callsiteTexts(graph, shared, run, files)).toEqual(["shared"]);
  });

  it("resolves PHP inherited and parent-qualified receiver calls to the base declaration", async () => {
    const files: Record<string, string> = {
      "inherit.php": [
        "<?php",
        "class Base {",
        "    function shared() {}",
        "}",
        "class Child extends Base {",
        "    function run() {",
        "        $this->shared();",
        "        parent::shared();",
        "    }",
        "}",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-php-inherit-", files);
    const shared = nodeIn(graph, "inherit.php", "shared");
    const run = nodeIn(graph, "inherit.php", "run");
    expect(callsiteTexts(graph, shared, run, files)).toEqual(["shared", "shared"]);
  });

  it("records a PHP trait method invoked on $this", async () => {
    const files: Record<string, string> = {
      "trait.php": [
        "<?php",
        "trait Greeter { function greet() {} }",
        "class Host {",
        "    use Greeter;",
        "    function run() { $this->greet(); }",
        "}",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-php-trait-", files);
    const greet = nodeIn(graph, "trait.php", "greet");
    const run = nodeIn(graph, "trait.php", "run");
    expect(callsiteTexts(graph, greet, run, files)).toEqual(["greet"]);
  });

  it("records PHP parent:: on the class ancestor when a trait declares the same name", async () => {
    const files: Record<string, string> = {
      "parent.php": [
        "<?php",
        "trait Greeter { function shared() {} }",
        "class Base { function shared() {} }",
        "class Child extends Base {",
        "    use Greeter;",
        "    function run() {",
        "        $this->shared();",
        "        parent::shared();",
        "    }",
        "}",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-php-parent-trait-", files);
    const run = nodeIn(graph, "parent.php", "run");
    const baseShared = membersOwnedBy(graph, "Base", "shared");
    const traitShared = membersOwnedBy(graph, "Greeter", "shared");
    expect(baseShared).toHaveLength(1);
    expect(traitShared).toHaveLength(1);
    expect(callsiteTexts(graph, baseShared[0]!, run, files)).toEqual(["shared"]);
    expect(callsiteTexts(graph, traitShared[0]!, run, files)).toEqual(["shared"]);
    const callsiteLines = (callee: string): number[] =>
      graph.edges
        .filter((edge) => edge.label === "calls" && edge.from === run && edge.to === callee)
        .map((edge) => edge.site?.range.start.line ?? -1);
    expect(callsiteLines(traitShared[0]!)).toEqual([7]);
    expect(callsiteLines(baseShared[0]!)).toEqual([8]);
  });
});

nativeDescribe("receiver method call edge language parity", () => {
  it("records calls edges for Python self receivers", async () => {
    const files: Record<string, string> = {
      "pyexample.py": [
        "class PyExample:",
        "    def py_helper(self):",
        "        return 1",
        "    def py_run(self):",
        "        return self.py_helper()",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-py-", files);
    const helper = nodeIn(graph, "pyexample.py", "py_helper");
    const run = nodeIn(graph, "pyexample.py", "py_run");
    expect(callsiteTexts(graph, helper, run, files)).toEqual(["py_helper"]);
  });
  it("reuses one parsed Python owner for repeated self calls", async () => {
    const root = await mkTmpDir("cg-receiver-py-repeated-calls-");
    roots.push(root);
    const file = path.join(root, "many.py").replace(/\\/g, "/");
    const source = [
      "class Repeated:",
      "    def m(self):",
      "        return 1",
      "    def run(self):",
      ...Array.from({ length: 200 }, () => "        self.m()"),
    ].join("\n");
    await fs.writeFile(file, source, "utf8");
    const index = await buildProjectIndex(root, { cache: "off" });
    const prepareSpy = vi.spyOn(filePrep, "prepareSourceInput");
    try {
      const graph = await buildSymbolGraphDetailed(index);
      const normalizedFile = path.resolve(file).replace(/\\/g, "/");
      const ownerExtractions = prepareSpy.mock.calls.filter(
        ([filePath]) => path.resolve(String(filePath)).replace(/\\/g, "/") === normalizedFile,
      ).length;
      expect(ownerExtractions).toBeLessThanOrEqual(1);
      const target = nodeIn(graph, "many.py", "m");
      const caller = nodeIn(graph, "many.py", "run");
      expect(callsiteTexts(graph, target, caller, { "many.py": source })).toContain("m");
    } finally {
      prepareSpy.mockRestore();
    }
  });
  it("leads a call of a method that the instance replaces to its declaration in Python", async () => {
    const files: Record<string, string> = {
      "pyexample.py": [
        "class PyExample:",
        "    def py_helper(self):",
        "        return 1",
        "    def py_run(self, callback):",
        "        self.py_helper = callback",
        "        return self.py_helper()",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-py-instance-shadow-", files);
    const helper = nodeIn(graph, "pyexample.py", "py_helper");
    const run = nodeIn(graph, "pyexample.py", "py_run");
    expect(callsiteTexts(graph, helper, run, files)).toEqual(["py_helper"]);
    expect(outgoingCallCount(graph, run)).toBe(1);
  });

  it("records calls edges for C# this receivers", async () => {
    const files: Record<string, string> = {
      "Csx.cs": ["class Csx {", "  void CsHelper() {}", "  void CsRun() { this.CsHelper(); }", "}"].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-cs-", files);
    const helper = nodeIn(graph, "Csx.cs", "CsHelper");
    const run = nodeIn(graph, "Csx.cs", "CsRun");
    expect(callsiteTexts(graph, helper, run, files)).toEqual(["CsHelper"]);
  });

  it("records a C# base call on the class ancestor when an interface declares the same name", async () => {
    const files: Record<string, string> = {
      "CsBase.cs": [
        "interface CsFace { void Shared(); }",
        "class CsBase { public void Shared() {} }",
        "class CsLeaf : CsBase, CsFace { public void Go() { base.Shared(); } }",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-cs-base-", files);
    const go = nodeIn(graph, "CsBase.cs", "Go");
    const baseShared = membersOwnedBy(graph, "CsBase", "Shared");
    const faceShared = membersOwnedBy(graph, "CsFace", "Shared");
    expect(baseShared).toHaveLength(1);
    expect(faceShared).toHaveLength(1);
    expect(callsiteTexts(graph, baseShared[0]!, go, files)).toEqual(["Shared"]);
    expect(callsiteTexts(graph, faceShared[0]!, go, files)).toBeNull();
  });

  it("records calls edges for Go value-receiver calls while keeping free Go calls resolved", async () => {
    const files: Record<string, string> = {
      "gox.go": [
        "package gox",
        "type GoBox struct{}",
        "func (b GoBox) GoHelper() {}",
        "func goFree() {}",
        "func GoRun() { b := GoBox{}; b.GoHelper(); goFree() }",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-go-", files);
    const helper = membersOwnedBy(graph, "GoBox", "GoHelper");
    expect(helper).toHaveLength(1);
    const free = nodeIn(graph, "gox.go", "goFree");
    const run = nodeIn(graph, "gox.go", "GoRun");
    expect(callsiteTexts(graph, helper[0]!, run, files)).toEqual(["GoHelper"]);
    expect(callsiteTexts(graph, free, run, files)).toEqual(["goFree"]);
    expect(outgoingCallCount(graph, run)).toBe(2);
  });

  it("records calls edges for Rust self receivers", async () => {
    const files: Record<string, string> = {
      "rsx.rs": [
        "pub struct RsBox;",
        "impl RsBox {",
        "  pub fn rs_helper(&self) {}",
        "  pub fn rs_run(&self) { self.rs_helper(); }",
        "}",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-rs-", files);
    const helper = nodeIn(graph, "rsx.rs", "rs_helper");
    const run = nodeIn(graph, "rsx.rs", "rs_run");
    expect(callsiteTexts(graph, helper, run, files)).toEqual(["rs_helper"]);
  });

  it("records calls edges for Java this receivers", async () => {
    const files: Record<string, string> = {
      "Jav.java": ["class Jav {", "  void javHelper() {}", "  void javRun() { this.javHelper(); }", "}"].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-java-", files);
    const helper = nodeIn(graph, "Jav.java", "javHelper");
    const run = nodeIn(graph, "Jav.java", "javRun");
    expect(callsiteTexts(graph, helper, run, files)).toEqual(["javHelper"]);
  });

  it("records calls edges for Kotlin this receivers", async () => {
    const files: Record<string, string> = {
      "ktx.kt": ["class KtBox {", "  fun ktHelper() {}", "  fun ktRun() { this.ktHelper() }", "}"].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-kt-", files);
    const helper = nodeIn(graph, "ktx.kt", "ktHelper");
    const run = nodeIn(graph, "ktx.kt", "ktRun");
    expect(callsiteTexts(graph, helper, run, files)).toEqual(["ktHelper"]);
  });

  it("records calls edges for Swift self receivers", async () => {
    const files: Record<string, string> = {
      "swx.swift": ["class SwBox {", "  func swHelper() {}", "  func swRun() { self.swHelper() }", "}"].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-swift-", files);
    const helper = nodeIn(graph, "swx.swift", "swHelper");
    const run = nodeIn(graph, "swx.swift", "swRun");
    expect(callsiteTexts(graph, helper, run, files)).toEqual(["swHelper"]);
  });

  it("reaches a grandparent when the middle class's overloads reject the call", async () => {
    const files: Record<string, string> = {
      "amb.java": [
        "class GrandAmb { void shared() {} }",
        "class MidAmb extends GrandAmb { void shared(String value) {} void shared(int value) {} }",
        "class LeafAmb extends MidAmb { void go() { this.shared(); } }",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-java-amb-", files);
    const go = nodeIn(graph, "amb.java", "go");
    const midShared = membersOwnedBy(graph, "MidAmb", "shared");
    const grandShared = membersOwnedBy(graph, "GrandAmb", "shared");
    expect(midShared.length).toBeGreaterThan(1);
    expect(grandShared).toHaveLength(1);
    for (const memberId of midShared) expect(callsiteTexts(graph, memberId, go, files)).toBeNull();
    expect(callsiteTexts(graph, grandShared[0]!, go, files)).toEqual(["shared"]);
  });

  it("reaches a grandparent when the middle class's sole overload rejects the call", async () => {
    const files: Record<string, string> = {
      "single.java": [
        "class GrandSingle { void shared() {} }",
        "class MidSingle extends GrandSingle { void shared(int value) {} }",
        "class LeafSingle extends MidSingle { void go() { this.shared(); } }",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-java-single-", files);
    const go = nodeIn(graph, "single.java", "go");
    const midShared = membersOwnedBy(graph, "MidSingle", "shared");
    const grandShared = membersOwnedBy(graph, "GrandSingle", "shared");
    expect(midShared).toHaveLength(1);
    expect(grandShared).toHaveLength(1);
    expect(callsiteTexts(graph, midShared[0]!, go, files)).toBeNull();
    expect(callsiteTexts(graph, grandShared[0]!, go, files)).toEqual(["shared"]);
  });

  it("records the arity-unique overload at the shallowest type instead of a deeper unique member", async () => {
    const files: Record<string, string> = {
      "uni.java": [
        "class GrandUni { void shared() {} }",
        "class MidUni extends GrandUni { void shared() {} void shared(int value) {} }",
        "class LeafUni extends MidUni { void go() { this.shared(); } }",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-java-uni-", files);
    const go = nodeIn(graph, "uni.java", "go");
    const midShared = membersOwnedBy(graph, "MidUni", "shared");
    const grandShared = membersOwnedBy(graph, "GrandUni", "shared");
    const zeroArity = midShared.filter((id) => graph.nodes.get(id)?.memberArity === 0);
    expect(zeroArity).toHaveLength(1);
    expect(grandShared).toHaveLength(1);
    expect(callsiteTexts(graph, zeroArity[0]!, go, files)).toEqual(["shared"]);
    expect(callsiteTexts(graph, grandShared[0]!, go, files)).toBeNull();
  });

  it("keeps distinct same-arity ancestor overloads ambiguous while retaining another inherited call", async () => {
    const cases = [
      {
        file: "Amb.java",
        grand: "GrandAmb",
        base: "BaseAmb",
        caller: "run",
        hit: "hit",
        only: "only",
        source: [
          "class GrandAmb { void hit(int value) {} void only() {} }",
          "class BaseAmb extends GrandAmb { void hit(String value) {} }",
          "class DerivedAmb extends BaseAmb { void run() { this.hit(1); this.only(); } }",
        ].join("\n"),
      },
      {
        file: "Amb.cs",
        grand: "GrandAmb",
        base: "BaseAmb",
        caller: "Run",
        hit: "Hit",
        only: "Only",
        source: [
          "public class GrandAmb { public void Hit(int value) {} public void Only() {} }",
          "public class BaseAmb : GrandAmb { public void Hit(string value) {} }",
          "public class DerivedAmb : BaseAmb { public void Run() { this.Hit(1); this.Only(); } }",
        ].join("\n"),
      },
    ];
    for (const fixture of cases) {
      const files = { [fixture.file]: fixture.source };
      const graph = await buildFixture("cg-receiver-distinct-arity-", files);
      const caller = nodeIn(graph, fixture.file, fixture.caller);
      const grandHit = membersOwnedBy(graph, fixture.grand, fixture.hit);
      const baseHit = membersOwnedBy(graph, fixture.base, fixture.hit);
      const inheritedOnly = membersOwnedBy(graph, fixture.grand, fixture.only);
      expect(grandHit).toHaveLength(1);
      expect(baseHit).toHaveLength(1);
      expect(inheritedOnly).toHaveLength(1);
      expect(callsiteTexts(graph, grandHit[0]!, caller, files)).toBeNull();
      expect(callsiteTexts(graph, baseHit[0]!, caller, files)).toBeNull();
      expect(callsiteTexts(graph, inheritedOnly[0]!, caller, files)).toEqual([fixture.only]);
    }
  });

  it("records a Java super call on the class ancestor when an interface declares the same name", async () => {
    const files: Record<string, string> = {
      "sup.java": [
        "interface SupFace { void shared(); }",
        "class SupBase { void shared() {} }",
        "class SupLeaf extends SupBase implements SupFace { void go() { super.shared(); } }",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-java-super-", files);
    const go = nodeIn(graph, "sup.java", "go");
    const baseShared = membersOwnedBy(graph, "SupBase", "shared");
    const faceShared = membersOwnedBy(graph, "SupFace", "shared");
    expect(baseShared).toHaveLength(1);
    expect(faceShared).toHaveLength(1);
    expect(callsiteTexts(graph, baseShared[0]!, go, files)).toEqual(["shared"]);
    expect(callsiteTexts(graph, faceShared[0]!, go, files)).toBeNull();
  });

  it("records this through an implemented interface but not super when there is no class ancestor", async () => {
    const files: Record<string, string> = {
      "only.java": [
        "interface OnlyFace { void shared(); }",
        "class OnlyLeaf implements OnlyFace { void go() { super.shared(); this.shared(); } }",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-java-iface-only-", files);
    const go = nodeIn(graph, "only.java", "go");
    const faceShared = membersOwnedBy(graph, "OnlyFace", "shared");
    expect(faceShared).toHaveLength(1);
    expect(callsiteTexts(graph, faceShared[0]!, go, files)).toEqual(["shared"]);
  });

  it("records calls edges for JavaScript this receivers", async () => {
    const files: Record<string, string> = {
      "box.js": ["class JsBox {", "  helper() {}", "  run() { this.helper(); }", "}"].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-js-", files);
    const helper = nodeIn(graph, "box.js", "helper");
    const run = nodeIn(graph, "box.js", "run");
    expect(callsiteTexts(graph, helper, run, files)).toEqual(["helper"]);
  });

  it("records a TypeScript super call on the class ancestor when an interface declares the same name", async () => {
    const files: Record<string, string> = {
      "sup.ts": [
        "interface SupFace { shared(): void }",
        "class SupBase { shared(): void {} }",
        "class SupLeaf extends SupBase implements SupFace { go(): void { super.shared(); } }",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-ts-super-", files);
    const go = nodeIn(graph, "sup.ts", "go");
    const baseShared = membersOwnedBy(graph, "SupBase", "shared");
    const faceShared = membersOwnedBy(graph, "SupFace", "shared");
    expect(baseShared).toHaveLength(1);
    expect(faceShared).toHaveLength(1);
    expect(callsiteTexts(graph, baseShared[0]!, go, files)).toEqual(["shared"]);
    expect(callsiteTexts(graph, faceShared[0]!, go, files)).toBeNull();
  });

  it("records Python inherited self and cls receivers", async () => {
    const files: Record<string, string> = {
      "pyinherit.py": [
        "class PyBase:",
        "    def py_helper(self):",
        "        return 1",
        "    @classmethod",
        "    def py_shared(cls):",
        "        return 2",
        "class PyChild(PyBase):",
        "    def py_run(self):",
        "        return self.py_helper()",
        "    @classmethod",
        "    def py_cls_run(cls):",
        "        return cls.py_shared()",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-py-inherit-", files);
    const helper = nodeIn(graph, "pyinherit.py", "py_helper");
    const shared = nodeIn(graph, "pyinherit.py", "py_shared");
    const run = nodeIn(graph, "pyinherit.py", "py_run");
    const clsRun = nodeIn(graph, "pyinherit.py", "py_cls_run");
    expect(callsiteTexts(graph, helper, run, files)).toEqual(["py_helper"]);
    expect(callsiteTexts(graph, shared, clsRun, files)).toEqual(["py_shared"]);
  });

  it("resolves Python super() through a proven base class and leaves an unproven base unresolved", async () => {
    const files: Record<string, string> = {
      "pysuper.py": [
        "class PyBase:",
        "    def py_helper(self):",
        "        return 1",
        "class PyChild(PyBase):",
        "    def py_run(self):",
        "        return super().py_helper()",
        "class PyStandalone:",
        "    def py_only(self):",
        "        return super().py_helper()",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-py-super-", files);
    const helper = nodeIn(graph, "pysuper.py", "py_helper");
    const run = nodeIn(graph, "pysuper.py", "py_run");
    const standaloneOnly = nodeIn(graph, "pysuper.py", "py_only");
    expect(callsiteTexts(graph, helper, run, files)).toEqual(["py_helper"]);
    expect(outgoingCallCount(graph, standaloneOnly)).toBe(0);
  });

  it("records calls edges for C++ this receivers, including inherited members", async () => {
    const files: Record<string, string> = {
      "box.cpp": [
        "class CppBase { public: void cpp_helper() {} };",
        "class CppChild : public CppBase { public: void cpp_run(); };",
        "void CppChild::cpp_run() { this->cpp_helper(); }",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-cpp-", files);
    const helper = nodeIn(graph, "box.cpp", "cpp_helper");
    const run = nodeIn(graph, "box.cpp", "cpp_run");
    expect(callsiteTexts(graph, helper, run, files)).toEqual(["cpp_helper"]);
  });

  it("keeps qualified C++ base paths separate from same-named decoys", async () => {
    const files: Record<string, string> = {
      "base.hpp": "namespace ns { struct Base { int run() { return 1; } }; }",
      "decoy.hpp": [
        "namespace other { struct Base { int run() { return 2; } }; }",
        "struct Base { int run() { return 3; } };",
      ].join("\n"),
      "main.cpp": [
        '#include "base.hpp"',
        '#include "decoy.hpp"',
        "struct Derived : public ns::Base { int relay() { return this->run(); } };",
        "struct Global : public ::ns::Base { int relay_global() { return this->run(); } };",
        "struct Missing : public absent::Base { int reject() { return this->run(); } };",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-cpp-qualified-base-", files);
    const base = [...graph.nodes.values()].find(
      (node) => node.name === "Base" && path.basename(node.file) === "base.hpp",
    );
    expect(base).toBeDefined();
    expect(
      graph.edges
        .filter((edge) => edge.label === "extends")
        .map((edge) => [graph.nodes.get(edge.from)?.name, edge.to])
        .sort(),
    ).toEqual([
      ["Derived", base!.id],
      ["Global", base!.id],
    ]);
    const run = nodeIn(graph, "base.hpp", "run");
    expect(
      graph.edges
        .filter((edge) => edge.label === "calls")
        .map((edge) => [graph.nodes.get(edge.from)?.name, edge.to])
        .sort(),
    ).toEqual([
      ["relay", run],
      ["relay_global", run],
    ]);
  });

  it("uses one graph node for C and C++ function declarations with definitions", async () => {
    const files: Record<string, string> = {
      "probe.c": [
        "int c_run(int value);",
        "int c_run(int value) { return value; }",
        "int c_call() { return c_run(1); }",
      ].join("\n"),
      "probe.cpp": [
        "int cpp_run(int value);",
        "int cpp_run(int value) { return value; }",
        "int cpp_call() { return cpp_run(1); }",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-function-declaration-graph-", files);
    const cRun = nodeIn(graph, "probe.c", "c_run");
    const cCall = nodeIn(graph, "probe.c", "c_call");
    const cppRun = nodeIn(graph, "probe.cpp", "cpp_run");
    const cppCall = nodeIn(graph, "probe.cpp", "cpp_call");

    expect(callsiteTexts(graph, cRun, cCall, files)).toEqual(["c_run"]);
    expect(callsiteTexts(graph, cppRun, cppCall, files)).toEqual(["cpp_run"]);
  });

  it("uses one graph node for C++ declarations with adjusted parameter shapes", async () => {
    const files: Record<string, string> = {
      "probe.cpp": [
        "int pick(int values[]);",
        "int pick(int* values) { return values ? 1 : 0; }",
        "int relay(void handler(int));",
        "int relay(void (*handler)(int)) { return handler ? 1 : 0; }",
        "int total(const int sum);",
        "int total(int sum) { return sum; }",
        "int exact(const int* values);",
        "int exact(int* values) { return values ? 1 : 0; }",
        "int use_pick(int* buf) { return pick(buf); }",
        "int use_relay() { return relay(nullptr); }",
        "int use_total() { return total(3); }",
        "int use_exact(int* buf) { return exact(buf); }",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-adjusted-shape-graph-", files);
    const functionCount = (name: string) =>
      [...graph.nodes.values()].filter((node) => node.name === name && node.kind === "function").length;
    expect(functionCount("pick")).toBe(1);
    expect(functionCount("relay")).toBe(1);
    expect(functionCount("total")).toBe(1);
    expect(functionCount("exact")).toBe(2);

    const pick = nodeIn(graph, "probe.cpp", "pick");
    const relay = nodeIn(graph, "probe.cpp", "relay");
    const total = nodeIn(graph, "probe.cpp", "total");
    const usePick = nodeIn(graph, "probe.cpp", "use_pick");
    const useRelay = nodeIn(graph, "probe.cpp", "use_relay");
    const useTotal = nodeIn(graph, "probe.cpp", "use_total");

    expect(callsiteTexts(graph, pick, usePick, files)).toEqual(["pick"]);
    expect(callsiteTexts(graph, relay, useRelay, files)).toEqual(["relay"]);
    expect(callsiteTexts(graph, total, useTotal, files)).toEqual(["total"]);

    const useExact = [...graph.nodes.values()].find((node) => node.name === "use_exact" && node.kind === "function");
    expect(useExact).toBeDefined();
    expect(outgoingCallCount(graph, useExact!.id)).toBe(0);
  });

  it("owns C++ out-of-line definitions and preserves declaration scope", async () => {
    useTypeScriptEngine("a C or C++ function that several files declare");
    const files: Record<string, string> = {
      "box.hpp": [
        "class Box {",
        "public:",
        "  static int make(int value);",
        "  virtual int run(int value);",
        "  virtual ~Box();",
        "  virtual int operator()(int value);",
        "  virtual Box& operator+=(int value);",
        "};",
      ].join("\n"),
      "box.cpp": [
        '#include "box.hpp"',
        "int Box::make(int value) { return value; }",
        "int Box::run(int value) { return make(value); }",
        "Box::~Box() {}",
        "int Box::operator()(int value) { return value; }",
        "Box& Box::operator+=(int value) { return *this; }",
      ].join("\n"),
      "use.cpp": [
        '#include "box.hpp"',
        "int use_static() { return Box::make(1); }",
        "int invalid_instance() { return Box::run(1); }",
      ].join("\n"),
      "decoy.cpp": "int make(int value) { return -1; }",
    };
    const graph = await buildFixture("cg-receiver-cpp-out-of-line-", files);
    const make = nodeIn(graph, "box.hpp", "make");
    const run = nodeIn(graph, "box.hpp", "run");
    const destructor = nodeIn(graph, "box.hpp", "~Box");
    const callOperator = nodeIn(graph, "box.cpp", "operator()");
    const addOperator = nodeIn(graph, "box.hpp", "operator+=");
    const useStatic = nodeIn(graph, "use.cpp", "use_static");
    const invalidInstance = nodeIn(graph, "use.cpp", "invalid_instance");
    expect(membersOwnedBy(graph, "Box", "make", "box.hpp")).toEqual([make]);
    expect(membersOwnedBy(graph, "Box", "run", "box.hpp")).toEqual([run]);
    expect(membersOwnedBy(graph, "Box", "~Box", "box.hpp")).toEqual([destructor]);
    expect(membersOwnedBy(graph, "Box", "operator()", "box.hpp")).toEqual([callOperator]);
    expect(membersOwnedBy(graph, "Box", "operator+=", "box.hpp")).toEqual([addOperator]);
    expect(graph.nodes.get(make)?.memberArity).toBe(1);
    expect(graph.nodes.get(run)?.memberArity).toBe(1);
    expect(graph.nodes.get(run)?.implementationTarget).toBe(true);
    expect(graph.nodes.get(destructor)?.implementationTarget).toBe(true);
    expect(graph.nodes.get(callOperator)?.implementationTarget).toBe(true);
    expect(graph.nodes.get(addOperator)?.implementationTarget).toBe(true);
    expect(callsiteTexts(graph, make, useStatic, files)).toEqual(["make"]);
    expect(callsiteTexts(graph, make, run, files)).toEqual(["make"]);
    expect(callsiteTexts(graph, nodeIn(graph, "decoy.cpp", "make"), run, files)).toBeNull();
    const root = roots.at(-1)!;
    const index = await buildProjectIndex(root, { cache: "off" });
    const sourceCall = files["box.cpp"]!.split("\n")[2]!;
    const navigation = await goToDefinition(index, {
      file: path.join(root, "box.cpp"),
      line: 3,
      column: sourceCall.indexOf("make") + 1,
    });
    expect(navigation.status).toBe("ok");
    if (navigation.status === "ok") {
      expect(path.basename(navigation.definition.file)).toBe("box.hpp");
    }
    const references = await findReferences(index, {
      file: path.join(root, "box.hpp"),
      line: 3,
      column: files["box.hpp"]!.split("\n")[2]!.indexOf("make") + 1,
    });
    expect(references.status).toBe("ok");
    if (references.status === "ok") {
      expect(
        references.references.some((ref) => path.basename(ref.file) === "box.cpp" && ref.range.start.line === 3),
      ).toBe(true);
      expect(references.references.some((ref) => path.basename(ref.file) === "decoy.cpp")).toBe(false);
    }
    expect(outgoingCallCount(graph, invalidInstance)).toBe(0);
    expect(
      [...graph.nodes.values()].filter(
        (node) => path.basename(node.file) === "box.cpp" && ["make", "run", "~Box", "operator+="].includes(node.name),
      ),
    ).toHaveLength(0);
  });

  it("records one canonical C++ target for this and typed out-of-line receivers", async () => {
    useTypeScriptEngine("a C or C++ function that several files declare");
    const files: Record<string, string> = {
      "box.hpp": ["class Box {", "public:", "  int run();", "  int relay();", "};"].join("\n"),
      "box.cpp": [
        '#include "box.hpp"',
        "int Box::run() { return 1; }",
        "int Box::relay() { return this->run(); }",
      ].join("\n"),
      "use.cpp": ['#include "box.hpp"', "int call(Box& box) { return box.run(); }"].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-cpp-canonical-run-", files);
    const run = nodeIn(graph, "box.hpp", "run");
    const relay = nodeIn(graph, "box.hpp", "relay");
    const call = nodeIn(graph, "use.cpp", "call");
    expect(membersOwnedBy(graph, "Box", "run", "box.hpp")).toEqual([run]);
    expect(membersOwnedBy(graph, "Box", "relay", "box.hpp")).toEqual([relay]);
    expect(callsiteTexts(graph, run, relay, files)).toEqual(["run"]);
    expect(callsiteTexts(graph, run, call, files)).toEqual(["run"]);
    expect(
      [...graph.nodes.values()].filter(
        (node) => path.basename(node.file) === "box.cpp" && ["run", "relay"].includes(node.name),
      ),
    ).toHaveLength(0);
  });

  it("selects a unique C++ default-argument member and keeps overlapping defaults unresolved", async () => {
    const uniqueFiles: Record<string, string> = {
      "unique.cpp": [
        "class UniqueBox {",
        "public:",
        "  int run(int value = 0);",
        "};",
        "int UniqueBox::run(int value) { return value; }",
        "int callZero(UniqueBox& box) { return box.run(); }",
        "int callOne(UniqueBox& box) { return box.run(1); }",
      ].join("\n"),
    };
    const uniqueGraph = await buildFixture("cg-receiver-cpp-default-unique-", uniqueFiles);
    const uniqueRun = nodeIn(uniqueGraph, "unique.cpp", "run");
    const callZero = nodeIn(uniqueGraph, "unique.cpp", "callZero");
    const callOne = nodeIn(uniqueGraph, "unique.cpp", "callOne");
    expect(membersOwnedBy(uniqueGraph, "UniqueBox", "run")).toEqual([uniqueRun]);
    expect(callsiteTexts(uniqueGraph, uniqueRun, callZero, uniqueFiles)).toEqual(["run"]);
    expect(callsiteTexts(uniqueGraph, uniqueRun, callOne, uniqueFiles)).toEqual(["run"]);

    const overlapFiles: Record<string, string> = {
      "overlap.cpp": [
        "class OverlapBox {",
        "public:",
        "  int run();",
        "  int run(int value = 0);",
        "};",
        "int OverlapBox::run() { return 0; }",
        "int OverlapBox::run(int value) { return value; }",
        "int call(OverlapBox& box) { return box.run(); }",
      ].join("\n"),
    };
    const overlapGraph = await buildFixture("cg-receiver-cpp-default-overlap-", overlapFiles);
    const caller = nodeIn(overlapGraph, "overlap.cpp", "call");
    expect(outgoingCallCount(overlapGraph, caller)).toBe(0);
  });

  it("accepts a unique C++ variadic member across extra arguments", async () => {
    const files: Record<string, string> = {
      "variadic.cpp": [
        "class VarBox {",
        "public:",
        "  int run(int first, ...);",
        "};",
        "int VarBox::run(int first, ...) { return first; }",
        "int callOne(VarBox& box) { return box.run(1); }",
        "int callTwo(VarBox& box) { return box.run(1, 2); }",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-cpp-variadic-", files);
    const run = nodeIn(graph, "variadic.cpp", "run");
    const callOne = nodeIn(graph, "variadic.cpp", "callOne");
    const callTwo = nodeIn(graph, "variadic.cpp", "callTwo");
    expect(callsiteTexts(graph, run, callOne, files)).toEqual(["run"]);
    expect(callsiteTexts(graph, run, callTwo, files)).toEqual(["run"]);
  });

  it("groups named and anonymous C++ pointer members and keeps reference-qualifier overloads distinct", async () => {
    const files: Record<string, string> = {
      "shape.cpp": [
        "class ShapeBox {",
        "public:",
        "  int pointer(int*);",
        "  int refs(int&);",
        "  int refs(int&&);",
        "};",
        "int ShapeBox::pointer(int* value) { return 0; }",
        "int ShapeBox::refs(int& value) { return 1; }",
        "int ShapeBox::refs(int&& value) { return 2; }",
        "int callPtr(ShapeBox& box) { return box.pointer(nullptr); }",
        "int callRefs(ShapeBox& box) { return box.refs(1); }",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-cpp-shape-fingerprint-", files);
    const pointer = nodeIn(graph, "shape.cpp", "pointer");
    const callPtr = nodeIn(graph, "shape.cpp", "callPtr");
    const callRefs = nodeIn(graph, "shape.cpp", "callRefs");
    expect(membersOwnedBy(graph, "ShapeBox", "pointer")).toEqual([pointer]);
    expect(membersOwnedBy(graph, "ShapeBox", "refs")).toHaveLength(2);
    expect(callsiteTexts(graph, pointer, callPtr, files)).toEqual(["pointer"]);
    expect(outgoingCallCount(graph, callRefs)).toBe(0);
  });

  it("uses the full namespace path for C++ out-of-line ownership", async () => {
    useTypeScriptEngine("a C or C++ function that several files declare");
    const files: Record<string, string> = {
      "a.hpp": "namespace a { class Box { public: int run(); }; }",
      "b.hpp": "namespace b { class Box { public: int run(); }; }",
      "b.cpp": ['#include "a.hpp"', '#include "b.hpp"', "int b::Box::run() { return 1; }"].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-cpp-qualified-owner-", files);
    const run = nodeIn(graph, "b.hpp", "run");
    expect(membersOwnedBy(graph, "Box", "run", "a.hpp")).toEqual([]);
    expect(membersOwnedBy(graph, "Box", "run", "b.hpp")).toEqual([run]);
  });

  it("keeps namespace-qualified C++ free functions out of class ownership", async () => {
    const files: Record<string, string> = {
      "free.cpp": [
        "class Holder { public: using tools = int; };",
        "namespace tools { int run(); }",
        "int tools::run() { return 1; }",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-cpp-namespace-owner-", files);
    const ownershipEdges = graph.edges.filter(
      (edge) =>
        edge.label === "member_of" &&
        graph.nodes.get(edge.from)?.name === "run" &&
        graph.nodes.get(edge.to)?.name === "tools",
    );
    expect(ownershipEdges).toEqual([]);
  });

  it("does not record a C++ calls edge for a bare name imported from a namespace", async () => {
    const files: Record<string, string> = {
      "api.hpp": "namespace tools { int run(); }",
      "main.cpp": ['#include "api.hpp"', "int f() { return run(); }", "int g() { return tools::run(); }"].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-cpp-namespace-bare-", files);
    const run = nodeIn(graph, "api.hpp", "run");
    const f = nodeIn(graph, "main.cpp", "f");
    const g = nodeIn(graph, "main.cpp", "g");
    expect(callsiteTexts(graph, run, f, files)).toBeNull();
    expect(outgoingCallCount(graph, f)).toBe(0);
    expect(callsiteTexts(graph, run, g, files)).toEqual(["run"]);
  });

  it("records calls edges for Ruby self receivers, including unique mixins", async () => {
    const files: Record<string, string> = {
      "box.rb": [
        "module RbGreets",
        "  def greet",
        "  end",
        "end",
        "class RbHost",
        "  include RbGreets",
        "  def helper",
        "  end",
        "  def run",
        "    self.helper",
        "    self.greet",
        "  end",
        "end",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-rb-", files);
    const helper = nodeIn(graph, "box.rb", "helper");
    const greet = nodeIn(graph, "box.rb", "greet");
    const run = nodeIn(graph, "box.rb", "run");
    expect(callsiteTexts(graph, helper, run, files)).toEqual(["helper"]);
    expect(callsiteTexts(graph, greet, run, files)).toEqual(["greet"]);
  });

  it("records Ruby super through a project superclass without a require, but not through an unknown owner", async () => {
    const files: Record<string, string> = {
      "base.rb": ["class RbBase", "  def helper", "  end", "end"].join("\n"),
      "child.rb": ["class RbChild < RbBase", "  def helper", "    super", "  end", "end"].join("\n"),
      "unknown.rb": ["class RbOther < Unknown::RbBase", "  def helper", "    super", "  end", "end"].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-rb-super-", files);
    const childHelper = membersOwnedBy(graph, "RbChild", "helper");
    const baseHelper = membersOwnedBy(graph, "RbBase", "helper");
    expect(childHelper).toHaveLength(1);
    expect(baseHelper).toHaveLength(1);
    const unknown = membersOwnedBy(graph, "RbOther", "helper");
    expect(unknown).toHaveLength(1);
    expect(callsiteTexts(graph, baseHelper[0]!, childHelper[0]!, files)).toEqual(["super"]);
    expect(callsiteTexts(graph, baseHelper[0]!, unknown[0]!, files)).toBeNull();
  });

  it("records a Ruby super call on the proven superclass, not a mixin of the same name", async () => {
    useTypeScriptEngine("a Ruby method above or below");
    const files: Record<string, string> = {
      "same.rb": [
        "module RbGreets",
        "  def helper",
        "  end",
        "end",
        "class RbBase",
        "  def helper",
        "  end",
        "end",
        "class RbChild < RbBase",
        "  include RbGreets",
        "  def helper",
        "    super",
        "  end",
        "end",
        "class RbOrphan",
        "  def helper",
        "    super",
        "  end",
        "end",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-rb-super-proven-", files);
    const childHelper = membersOwnedBy(graph, "RbChild", "helper");
    const baseHelper = membersOwnedBy(graph, "RbBase", "helper");
    const mixinHelper = membersOwnedBy(graph, "RbGreets", "helper");
    const orphanHelper = membersOwnedBy(graph, "RbOrphan", "helper");
    expect(childHelper).toHaveLength(1);
    expect(baseHelper).toHaveLength(1);
    expect(mixinHelper).toHaveLength(1);
    expect(orphanHelper).toHaveLength(1);
    expect(callsiteTexts(graph, baseHelper[0]!, childHelper[0]!, files)).toEqual(["super"]);
    expect(callsiteTexts(graph, mixinHelper[0]!, childHelper[0]!, files)).toBeNull();
    expect(callsiteTexts(graph, baseHelper[0]!, orphanHelper[0]!, files)).toBeNull();
  });

  it("records a Kotlin super call on the class ancestor when an interface declares the same name", async () => {
    const files: Record<string, string> = {
      "sup.kt": [
        "interface KtFace {",
        "  fun shared()",
        "}",
        "open class KtBase {",
        "  open fun shared() {}",
        "}",
        "class KtLeaf : KtBase(), KtFace {",
        "  fun go() { super.shared() }",
        "}",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-kt-super-", files);
    const go = nodeIn(graph, "sup.kt", "go");
    const baseShared = membersOwnedBy(graph, "KtBase", "shared");
    const faceShared = membersOwnedBy(graph, "KtFace", "shared");
    expect(baseShared).toHaveLength(1);
    expect(faceShared).toHaveLength(1);
    expect(callsiteTexts(graph, baseShared[0]!, go, files)).toEqual(["shared"]);
    expect(callsiteTexts(graph, faceShared[0]!, go, files)).toBeNull();
  });

  it("keeps an imported Kotlin interface out of the plain-super class chain", async () => {
    useTypeScriptEngine("a super call in an interface");
    const files: Record<string, string> = {
      "face.kt": ["package sample", "interface Face {", "  fun helper(): Int { return 1 }", "}"].join("\n"),
      "child.kt": [
        "package sample",
        "import sample.Face",
        "class Child : Face {",
        "  fun own(): Int { return this.helper() }",
        "  fun parent(): Int { return super.helper() }",
        "}",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-kt-imported-interface-", files);
    const face = [...graph.nodes.values()].find(
      (node) => node.name === "Face" && path.basename(node.file) === "face.kt",
    );
    const child = [...graph.nodes.values()].find((node) => node.name === "Child");
    expect(face).toBeDefined();
    expect(child).toBeDefined();
    const ancestry = graph.edges.filter((edge) => edge.from === child!.id && edge.to === face!.id);
    expect(ancestry.map((edge) => edge.label)).toEqual(["implements"]);

    const helper = graph.edges
      .filter((edge) => edge.label === "member_of" && edge.to === face!.id)
      .map((edge) => edge.from)
      .filter((id) => graph.nodes.get(id)?.name === "helper");
    expect(helper).toHaveLength(1);
    expect(callsiteTexts(graph, helper[0]!, nodeIn(graph, "child.kt", "own"), files)).toEqual(["helper"]);
    expect(callsiteTexts(graph, helper[0]!, nodeIn(graph, "child.kt", "parent"), files)).toBeNull();
  });

  it("records a Swift super call on the class ancestor when a protocol declares the same name", async () => {
    const files: Record<string, string> = {
      "sup.swift": [
        "protocol SwFace { func shared() }",
        "class SwBase { func shared() {} }",
        "class SwLeaf: SwBase, SwFace { func go() { super.shared() } }",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-sw-super-", files);
    const go = nodeIn(graph, "sup.swift", "go");
    const baseShared = membersOwnedBy(graph, "SwBase", "shared");
    const faceShared = membersOwnedBy(graph, "SwFace", "shared");
    expect(baseShared).toHaveLength(1);
    expect(faceShared).toHaveLength(1);
    expect(callsiteTexts(graph, baseShared[0]!, go, files)).toEqual(["shared"]);
    expect(callsiteTexts(graph, faceShared[0]!, go, files)).toBeNull();
  });

  it("leaves colliding local and parameter receivers unresolved in every language with methods", async () => {
    const cases: { prefix: string; file: string; source: string; member: string; caller: string }[] = [
      {
        prefix: "cg-collide-cs-",
        file: "Host.cs",
        member: "LibTarget",
        caller: "Run",
        source: [
          "class Lib { public void LibTarget() {} }",
          "class Registry { public void RegistryTarget() {} }",
          "class Host { void Run(Registry Lib) { Lib.LibTarget(); } }",
        ].join("\n"),
      },
      {
        prefix: "cg-collide-kt-",
        file: "host.kt",
        member: "libTarget",
        caller: "run",
        source: [
          "class Lib {",
          "  fun libTarget() {}",
          "}",
          "class Registry {",
          "  fun registryTarget() {}",
          "}",
          "fun run(Lib: Registry) {",
          "  Lib.libTarget()",
          "}",
        ].join("\n"),
      },
      {
        prefix: "cg-collide-sw-",
        file: "host.swift",
        member: "libTarget",
        caller: "run",
        source: [
          "class Lib { func libTarget() {} }",
          "class Registry { func registryTarget() {} }",
          "func run(Lib: Registry) { Lib.libTarget() }",
        ].join("\n"),
      },
      {
        prefix: "cg-collide-rs-",
        file: "host.rs",
        member: "lib_target",
        caller: "run",
        source: [
          "struct Lib;",
          "impl Lib { fn lib_target(&self) {} }",
          "struct Registry;",
          "impl Registry { fn registry_target(&self) {} }",
          "fn run(Lib: Registry) { Lib.lib_target(); }",
        ].join("\n"),
      },
      {
        prefix: "cg-collide-py-",
        file: "host.py",
        member: "lib_target",
        caller: "run",
        source: [
          "class Lib:",
          "    def lib_target(self):",
          "        return 1",
          "class Registry:",
          "    def registry_target(self):",
          "        return 2",
          "def run():",
          "    Lib = Registry()",
          "    return Lib.lib_target()",
        ].join("\n"),
      },
      {
        prefix: "cg-collide-go-",
        file: "host.go",
        member: "LibTarget",
        caller: "run",
        source: [
          "package main",
          "type Lib struct{}",
          "func (l Lib) LibTarget() int { return 1 }",
          "type Registry struct{}",
          "func (r Registry) RegistryTarget() int { return 2 }",
          "func run() int {",
          "\tLib := Registry{}",
          "\treturn Lib.LibTarget()",
          "}",
        ].join("\n"),
      },
      {
        prefix: "cg-collide-cpp-",
        file: "host.cpp",
        member: "libTarget",
        caller: "run",
        source: [
          "class Lib { public: void libTarget() {} };",
          "class Registry { public: void registryTarget() {} };",
          "void run(Registry Lib) { Lib.libTarget(); }",
        ].join("\n"),
      },
      {
        prefix: "cg-collide-cpp-scope-",
        file: "scoped.cpp",
        member: "libTarget",
        caller: "run",
        source: [
          "class Lib { public: static void libTarget() {} };",
          "class Registry { public: static void registryTarget() {} };",
          "void run(Registry Lib) { Lib::libTarget(); }",
        ].join("\n"),
      },
      {
        prefix: "cg-collide-rb-",
        file: "host.rb",
        member: "lib_target",
        caller: "run",
        source: [
          "class Lib",
          "  def lib_target",
          "  end",
          "end",
          "class Registry",
          "  def registry_target",
          "  end",
          "end",
          "def run(Lib)",
          "  Lib.lib_target",
          "end",
        ].join("\n"),
      },
      {
        prefix: "cg-collide-rb-scope-",
        file: "scoped.rb",
        member: "lib_target",
        caller: "run",
        source: [
          "class Lib",
          "  def self.lib_target",
          "  end",
          "end",
          "class Registry",
          "  def self.registry_target",
          "  end",
          "end",
          "def run(Lib)",
          "  Lib::lib_target",
          "end",
        ].join("\n"),
      },
      {
        prefix: "cg-collide-java-",
        file: "Host.java",
        member: "libTarget",
        caller: "run",
        source: [
          "class Lib { void libTarget() {} }",
          "class Registry { void registryTarget() {} }",
          "class Host { void run(Registry Lib) { Lib.libTarget(); } }",
        ].join("\n"),
      },
      {
        prefix: "cg-collide-js-",
        file: "host.js",
        member: "target",
        caller: "run",
        source: [
          "class Lib { target() { return 1; } }",
          "class Registry { registryTarget() { return 2; } }",
          "function makeRegistry() { return new Registry(); }",
          "function run() { Lib = makeRegistry(); return Lib.target(); }",
        ].join("\n"),
      },
    ];

    const invented: string[] = [];
    for (const testCase of cases) {
      const files: Record<string, string> = { [testCase.file]: testCase.source };
      const graph = await buildFixture(testCase.prefix, files);
      const caller = nodeIn(graph, testCase.file, testCase.caller);
      const member = nodeIn(graph, testCase.file, testCase.member);
      if (callsiteTexts(graph, member, caller, files)) invented.push(testCase.file);
    }
    expect(invented, "a colliding receiver name must never resolve to the same-named type").toEqual([]);
  });

  it("records calls edges for Zig self receivers", async () => {
    const files: Record<string, string> = {
      "box.zig": [
        "const Box = struct {",
        "    fn helper(self: Box) void {}",
        "    fn run(self: Box) void { self.helper(); }",
        "};",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-zig-", files);
    const helper = nodeIn(graph, "box.zig", "helper");
    const run = nodeIn(graph, "box.zig", "run");
    expect(callsiteTexts(graph, helper, run, files)).toEqual(["helper"]);
  });

  it("records calls edges for Go pointer-receiver calls", async () => {
    const files: Record<string, string> = {
      "ptr.go": [
        "package ptr",
        "type GoBox struct{}",
        "func (b *GoBox) GoHelper() {}",
        "func GoRun() { b := &GoBox{}; b.GoHelper() }",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-go-ptr-", files);
    const helper = membersOwnedBy(graph, "GoBox", "GoHelper");
    expect(helper).toHaveLength(1);
    const run = nodeIn(graph, "ptr.go", "GoRun");
    expect(callsiteTexts(graph, helper[0]!, run, files)).toEqual(["GoHelper"]);
    expect(outgoingCallCount(graph, run)).toBe(1);
  });

  it("records calls edges for Go var-declared receivers", async () => {
    const files: Record<string, string> = {
      "var.go": [
        "package vargo",
        "type GoBox struct{}",
        "func (b GoBox) GoHelper() {}",
        "func GoRun() { var b GoBox; b.GoHelper() }",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-go-var-", files);
    const helper = membersOwnedBy(graph, "GoBox", "GoHelper");
    expect(helper).toHaveLength(1);
    const run = nodeIn(graph, "var.go", "GoRun");
    expect(callsiteTexts(graph, helper[0]!, run, files)).toEqual(["GoHelper"]);
    expect(outgoingCallCount(graph, run)).toBe(1);
  });

  it("does not attribute a Go package-level function to a same-named method", async () => {
    const files: Record<string, string> = {
      "same.go": [
        "package same",
        "type GoBox struct{}",
        "func (b *GoBox) GoHelper() {}",
        "func GoHelper() {}",
        "func CallMethod() { b := &GoBox{}; b.GoHelper() }",
        "func CallFree() { GoHelper() }",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-go-free-name-", files);
    const method = membersOwnedBy(graph, "GoBox", "GoHelper");
    expect(method).toHaveLength(1);
    const free = freeFunctionIn(graph, "same.go", "GoHelper");
    const callMethod = nodeIn(graph, "same.go", "CallMethod");
    const callFree = nodeIn(graph, "same.go", "CallFree");
    expect(callsiteTexts(graph, method[0]!, callMethod, files)).toEqual(["GoHelper"]);
    expect(callsiteTexts(graph, free, callMethod, files)).toBeNull();
    expect(callsiteTexts(graph, free, callFree, files)).toEqual(["GoHelper"]);
    expect(callsiteTexts(graph, method[0]!, callFree, files)).toBeNull();
  });

  it("resolves same-named Go methods to the receiver's own type", async () => {
    const files: Record<string, string> = {
      "own.go": [
        "package own",
        "type BoxA struct{}",
        "func (b BoxA) Shared() {}",
        "type BoxB struct{}",
        "func (b BoxB) Shared() {}",
        "func RunA() { a := BoxA{}; a.Shared() }",
        "func RunB() { b := BoxB{}; b.Shared() }",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-go-own-", files);
    const aShared = membersOwnedBy(graph, "BoxA", "Shared");
    const bShared = membersOwnedBy(graph, "BoxB", "Shared");
    expect(aShared).toHaveLength(1);
    expect(bShared).toHaveLength(1);
    const runA = nodeIn(graph, "own.go", "RunA");
    const runB = nodeIn(graph, "own.go", "RunB");
    expect(callsiteTexts(graph, aShared[0]!, runA, files)).toEqual(["Shared"]);
    expect(callsiteTexts(graph, aShared[0]!, runB, files)).toBeNull();
    expect(callsiteTexts(graph, bShared[0]!, runB, files)).toEqual(["Shared"]);
    expect(callsiteTexts(graph, bShared[0]!, runA, files)).toBeNull();
  });

  it("targets the Go factory result and interface requirement separately", async () => {
    const files: Record<string, string> = {
      "factory.go": [
        "package factory",
        "type GoBox struct{}",
        "func (b GoBox) GoHelper() {}",
        "type Face interface { GoHelper() }",
        "func makeBox() GoBox { return GoBox{} }",
        "func CallFactory() { b := makeBox(); b.GoHelper() }",
        "func CallIface(b Face) { b.GoHelper() }",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-go-factory-", files);
    const helper = membersOwnedBy(graph, "GoBox", "GoHelper");
    const requirement = membersOwnedBy(graph, "Face", "GoHelper");
    expect(helper).toHaveLength(1);
    expect(requirement).toHaveLength(1);
    const makeBox = nodeIn(graph, "factory.go", "makeBox");
    const callFactory = nodeIn(graph, "factory.go", "CallFactory");
    const callIface = nodeIn(graph, "factory.go", "CallIface");
    expect(callsiteTexts(graph, helper[0]!, callFactory, files)).toEqual(["GoHelper"]);
    expect(callsiteTexts(graph, requirement[0]!, callFactory, files)).toBeNull();
    expect(callsiteTexts(graph, helper[0]!, callIface, files)).toBeNull();
    expect(callsiteTexts(graph, requirement[0]!, callIface, files)).toEqual(["GoHelper"]);
    expect(callsiteTexts(graph, makeBox, callFactory, files)).toEqual(["makeBox"]);
    expect(outgoingCallCount(graph, callFactory)).toBe(2);
  });

  it("keeps C function-pointer table designators and reads separate from a same-named free function", async () => {
    const files: Record<string, string> = {
      "ops.h": ["void run(void);", "struct Ops { void (*run)(void); };"].join("\n"),
      "ops.c": [
        '#include "ops.h"',
        "static const struct Ops table = { .run = run };",
        "void go(struct Ops ops) { ops.run(); }",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-c-ops-", files);
    const caller = nodeIn(graph, "ops.c", "go");
    const root = roots.at(-1)!;
    const file = path.join(root, "ops.c");
    const index = await buildProjectIndex(root, { cache: "off" });
    const navigation = await goToDefinition(index, { file, line: 3, column: 31 });
    const field = {
      kind: "variable",
      file: expect.stringMatching(/\/ops\.h$/u),
      range: { start: { line: 2, column: 21 } },
    };
    expect(navigation).toMatchObject({ status: "ok", definition: field });
    expect(await goToDefinition(index, { file, line: 2, column: 36 })).toMatchObject({
      status: "ok",
      definition: field,
    });
    expect(await goToDefinition(index, { file, line: 2, column: 42 })).toMatchObject({
      status: "ok",
      definition: { ...field, kind: "function", range: { start: { line: 1, column: 6 } } },
    });
    const header = path.join(root, "ops.h");
    const declarations = [
      [1, 6, ["ops.c:2:42", "ops.h:1:6"]],
      [2, 21, ["ops.c:2:36", "ops.c:3:31", "ops.h:2:21"]],
    ] as const;
    for (const [line, column, sites] of declarations) {
      const references = await findReferences(index, { file: header, line, column });
      expect(references).toMatchObject({ status: "ok", referenceCoverage: { state: "complete" } });
      if (references.status !== "ok") throw new Error("Expected references for run");
      expect(
        references.references
          .map(({ file, range: { start } }) => `${path.basename(file)}:${start.line}:${start.column}`)
          .sort(),
      ).toEqual(sites);
    }
    const freeRun = nodeIn(graph, "ops.h", "run");
    if (navigation.status !== "ok") throw new Error("Expected the field declaration");
    const uses = graph.edges.filter((edge) => edge.from === caller && edge.label === "uses").map((edge) => edge.to);
    expect(uses).toContain(defNodeId(navigation.definition));
    expect(uses).not.toContain(freeRun);
    expect(outgoingCallCount(graph, caller)).toBe(0);
  });
});

nativeDescribe("receiver construction, reassignment, typed parameters, and static scope", () => {
  it("records a PHP named receiver assigned from new", async () => {
    const files: Record<string, string> = {
      "box.php": [
        "<?php",
        "class Box { function helper() {} }",
        "function run() { $box = new Box(); $box->helper(); }",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-php-named-", files);
    const helper = nodeIn(graph, "box.php", "helper");
    const run = nodeIn(graph, "box.php", "run");
    expect(callsiteTexts(graph, helper, run, files)).toEqual(["helper"]);
  });

  it("does not attribute an unproven PHP receiver to an imported function of the same name", async () => {
    const files: Record<string, string> = {
      "lib.php": ["<?php", "namespace Imported;", "function helper() {}"].join("\n"),
      "host.php": [
        "<?php",
        "use function Imported\\helper;",
        "class Box { function helper() {} }",
        "function run() { $unknown->helper(); }",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-php-misattr-", files);
    const imported = nodeIn(graph, "lib.php", "helper");
    const method = nodeIn(graph, "host.php", "helper");
    const run = nodeIn(graph, "host.php", "run");
    expect(callsiteTexts(graph, imported, run, files)).toBeNull();
    expect(callsiteTexts(graph, method, run, files)).toBeNull();
    expect(outgoingCallCount(graph, run)).toBe(0);
  });

  it("records a Zig struct-literal receiver", async () => {
    const files: Record<string, string> = {
      "box.zig": [
        "const Box = struct {",
        "    fn helper(self: Box) void {}",
        "};",
        "fn run() void { var box = Box{}; box.helper(); }",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-zig-literal-", files);
    const helper = nodeIn(graph, "box.zig", "helper");
    const run = nodeIn(graph, "box.zig", "run");
    expect(callsiteTexts(graph, helper, run, files)).toEqual(["helper"]);
  });

  it("records a Ruby instance-variable receiver assigned from .new", async () => {
    const files: Record<string, string> = {
      "box.rb": [
        "class Box",
        "  def helper",
        "  end",
        "end",
        "def run",
        "  @box = Box.new",
        "  @box.helper",
        "end",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-rb-ivar-", files);
    const helper = nodeIn(graph, "box.rb", "helper");
    const run = nodeIn(graph, "box.rb", "run");
    expect(callsiteTexts(graph, helper, run, files)).toEqual(["helper"]);
  });

  it("records typed-parameter receivers in languages that expose a parameter type", async () => {
    const cases: { prefix: string; file: string; source: string; member: string; caller: string }[] = [
      {
        prefix: "cg-typed-ts-",
        file: "run.ts",
        member: "target",
        caller: "run",
        source: [
          "export class Lib { target(): number { return 1; } }",
          "export function run(box: Lib): number { return box.target(); }",
        ].join("\n"),
      },
      {
        prefix: "cg-typed-java-",
        file: "Run.java",
        member: "target",
        caller: "run",
        source: ["class Lib { void target() {} }", "class Host { void run(Lib box) { box.target(); } }"].join("\n"),
      },
      {
        prefix: "cg-typed-php-",
        file: "run.php",
        member: "helper",
        caller: "run",
        source: ["<?php", "class Box { function helper() {} }", "function run(Box $box) { $box->helper(); }"].join(
          "\n",
        ),
      },
    ];
    const missing: string[] = [];
    for (const testCase of cases) {
      const files: Record<string, string> = { [testCase.file]: testCase.source };
      const graph = await buildFixture(testCase.prefix, files);
      const caller = nodeIn(graph, testCase.file, testCase.caller);
      const member = nodeIn(graph, testCase.file, testCase.member);
      if (!callsiteTexts(graph, member, caller, files)) missing.push(testCase.file);
    }
    expect(missing, "typed-parameter receivers must resolve").toEqual([]);
  });

  it("keeps fixed Java and Go receiver types and a TypeScript one only if every value is known", async () => {
    const cases: { prefix: string; file: string; source: string; member: string; caller: string }[] = [
      {
        prefix: "cg-reassign-ts-",
        file: "run.ts",
        member: "target",
        caller: "run",
        source: [
          "export class Lib { target(): number { return 1; } }",
          "export function other(): Lib { return new Lib(); }",
          "export function run(): number { let l = new Lib(); l = other(); return l.target(); }",
        ].join("\n"),
      },
      {
        prefix: "cg-reassign-java-",
        file: "Run.java",
        member: "target",
        caller: "run",
        source: [
          "class Lib { void target() {} }",
          "class Host {",
          "  Lib other() { return new Lib(); }",
          "  void run() { Lib l = new Lib(); l = other(); l.target(); }",
          "}",
        ].join("\n"),
      },
      {
        prefix: "cg-reassign-go-",
        file: "run.go",
        member: "Target",
        caller: "Run",
        source: [
          "package run",
          "type Lib struct{}",
          "func (l Lib) Target() {}",
          "func other() Lib { return Lib{} }",
          "func Run() { l := Lib{}; l = other(); l.Target() }",
        ].join("\n"),
      },
    ];
    const resolved: string[] = [];
    for (const testCase of cases) {
      const files: Record<string, string> = { [testCase.file]: testCase.source };
      const graph = await buildFixture(testCase.prefix, files);
      const caller = nodeIn(graph, testCase.file, testCase.caller);
      const member = nodeIn(graph, testCase.file, testCase.member);
      if (callsiteTexts(graph, member, caller, files)) resolved.push(testCase.file);
    }
    expect(resolved).toEqual([...["run.ts"], "Run.java", "run.go"]);
  });

  it("records static calls through Java values without crossing C# or PHP member scopes", async () => {
    const cases: {
      prefix: string;
      file: string;
      source: string;
      staticMember: string;
      instanceMember: string;
      caller: string;
    }[] = [
      {
        prefix: "cg-static-cs-",
        file: "Cfg.cs",
        staticMember: "StaticMethod",
        instanceMember: "InstanceMethod",
        caller: "Run",
        source: [
          "class Cfg {",
          "  public void InstanceMethod() {}",
          "  public static void StaticMethod() {}",
          "  public void Run() { var c = new Cfg(); c.StaticMethod(); Cfg.InstanceMethod(); }",
          "}",
        ].join("\n"),
      },
      {
        prefix: "cg-static-java-",
        file: "Cfg.java",
        staticMember: "staticMethod",
        instanceMember: "instanceMethod",
        caller: "run",
        source: [
          "class Cfg {",
          "  void instanceMethod() {}",
          "  static void staticMethod() {}",
          "  void run() { Cfg c = new Cfg(); c.staticMethod(); }",
          "}",
        ].join("\n"),
      },
      {
        prefix: "cg-static-php-",
        file: "cfg.php",
        staticMember: "staticMethod",
        instanceMember: "instanceMethod",
        caller: "run",
        source: [
          "<?php",
          "class Cfg {",
          "    function instanceMethod() {}",
          "    static function staticMethod() {}",
          "    function run() { $c = new Cfg(); $c->staticMethod(); Cfg::instanceMethod(); }",
          "}",
        ].join("\n"),
      },
    ];
    const targets: string[] = [];
    for (const testCase of cases) {
      const files: Record<string, string> = { [testCase.file]: testCase.source };
      const graph = await buildFixture(testCase.prefix, files);
      const caller = nodeIn(graph, testCase.file, testCase.caller);
      const staticMember = nodeIn(graph, testCase.file, testCase.staticMember);
      const instanceMember = nodeIn(graph, testCase.file, testCase.instanceMember);
      if (callsiteTexts(graph, staticMember, caller, files)) targets.push(`${testCase.file}:static`);
      if (callsiteTexts(graph, instanceMember, caller, files)) targets.push(`${testCase.file}:instance`);
    }
    expect(targets).toEqual(["Cfg.java:static"]);
  });

  it("keeps PHP self and static calls in a static method on static members", async () => {
    const files: Record<string, string> = {
      "scope.php": [
        "<?php",
        "class Scope {",
        "    function instanceOnly() {}",
        "    static function staticOnly() {}",
        "    static function run() { self::instanceOnly(); static::staticOnly(); }",
        "}",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-php-static-keywords-", files);
    const run = nodeIn(graph, "scope.php", "run");
    const instanceOnly = nodeIn(graph, "scope.php", "instanceOnly");
    const staticOnly = nodeIn(graph, "scope.php", "staticOnly");
    // PHP finds the method first, and then says that it needs an object.
    const isFound = byEngine("a PHP class by `self`", false, true);
    expect(callsiteTexts(graph, instanceOnly, run, files)).toEqual(isFound ? ["instanceOnly"] : null);
    expect(callsiteTexts(graph, staticOnly, run, files)).toEqual(["staticOnly"]);
    expect(outgoingCallCount(graph, run)).toBe(isFound ? 2 : 1);
  });
});

describe("emitReceiverCallEdges hierarchy walk", () => {
  const memberPolicies = new Map([[fileIdentityKey("leaf.ts"), memberLookupPolicyFor("ts")]]);
  const site = {
    file: "leaf.ts",
    range: { start: { line: 1, column: 1, index: 0 }, end: { line: 1, column: 4, index: 3 } },
  };

  function node(id: string, name: string, extra: Partial<SymbolNode> = {}): SymbolNode {
    return { id, file: "leaf.ts", name, kind: extra.kind ?? "function", ...extra };
  }

  function recordedCalls(
    graph: SymbolGraph,
    candidate: ReceiverCallCandidate,
    arities?: ReadonlyMap<string, MemberArityRange>,
  ): Array<{ from: string; to: string }> {
    const recorded: Array<{ from: string; to: string }> = [];
    emitReceiverCallEdges(
      graph,
      [candidate],
      (from, to, label) => {
        if (label === "calls") recorded.push({ from, to });
        return true;
      },
      memberPolicies,
      undefined,
      undefined,
      arities,
    );
    return recorded;
  }

  function childExtendsBaseImplementsIface(): SymbolGraph {
    return {
      nodes: new Map([
        ["Child", node("Child", "Child", { kind: "class" })],
        ["Base", node("Base", "Base", { kind: "class" })],
        ["Iface", node("Iface", "Iface", { kind: "interface" })],
        ["leaf.go", node("leaf.go", "go")],
        ["base.run", node("base.run", "run", { memberArity: 0 })],
        ["iface.run", node("iface.run", "run", { memberArity: 0 })],
      ]),
      edges: [
        { from: "leaf.go", to: "Child", label: "member_of" },
        { from: "base.run", to: "Base", label: "member_of" },
        { from: "iface.run", to: "Iface", label: "member_of" },
        { from: "Child", to: "Base", label: "extends" },
        { from: "Child", to: "Iface", label: "implements" },
      ],
    };
  }

  function candidate(overrides: Partial<ReceiverCallCandidate> = {}): ReceiverCallCandidate {
    return {
      callerId: "leaf.go",
      ownerId: "Mid",
      viaSupertypes: false,
      memberName: "run",
      argumentCount: 0,
      site,
      ...overrides,
    };
  }

  it("collapses aliased declaration and definition members to one receiver target", () => {
    const graph: SymbolGraph = {
      nodes: new Map([
        ["Box", node("Box", "Box", { kind: "class" })],
        ["caller", node("caller", "call")],
        ["run.decl", node("run.decl", "run", { memberArity: 0 })],
        ["run.def", node("run.def", "run", { memberArity: 0 })],
      ]),
      edges: [
        { from: "caller", to: "Box", label: "member_of" },
        { from: "run.decl", to: "Box", label: "member_of" },
        { from: "run.def", to: "Box", label: "member_of" },
      ],
    };
    const aliases = new Map([["run.def", "run.decl"]]);
    const scopes = new Map<string, ReceiverMemberScope>([
      ["run.decl", "instance"],
      ["run.def", "instance"],
    ]);
    const recorded: Array<{ from: string; to: string }> = [];
    emitReceiverCallEdges(
      graph,
      [
        {
          callerId: "caller",
          ownerId: "Box",
          viaSupertypes: false,
          memberName: "run",
          argumentCount: 0,
          site,
          memberScope: "instance",
        },
      ],
      (from, to, label) => {
        if (label === "calls") recorded.push({ from, to });
        return true;
      },
      memberPolicies,
      scopes,
      aliases,
    );
    expect(recorded).toEqual([{ from: "caller", to: "run.decl" }]);
  });

  it("matches aliased members through accepted arity ranges instead of fixed memberArity", () => {
    // The fixed counts here reject a zero-argument call; the accepted range proves
    // the default-parameter member reachable at zero arguments through its alias.
    const graph: SymbolGraph = {
      nodes: new Map([
        ["Box", node("Box", "Box", { kind: "class" })],
        ["caller", node("caller", "call")],
        ["run.decl", node("run.decl", "run", { memberArity: 2 })],
        ["run.def", node("run.def", "run", { memberArity: 2 })],
      ]),
      edges: [
        { from: "caller", to: "Box", label: "member_of" },
        { from: "run.decl", to: "Box", label: "member_of" },
        { from: "run.def", to: "Box", label: "member_of" },
      ],
    };
    const aliases = new Map([["run.def", "run.decl"]]);
    const scopes = new Map<string, ReceiverMemberScope>([
      ["run.decl", "instance"],
      ["run.def", "instance"],
    ]);
    const arities = new Map<string, MemberArityRange>([
      ["run.decl", { min: 0, max: 1 }],
      ["run.def", { min: 0, max: 1 }],
    ]);
    const recorded: Array<{ from: string; to: string }> = [];
    emitReceiverCallEdges(
      graph,
      [
        {
          callerId: "caller",
          ownerId: "Box",
          viaSupertypes: false,
          memberName: "run",
          argumentCount: 0,
          site,
          memberScope: "instance",
        },
      ],
      (from, to, label) => {
        if (label === "calls") recorded.push({ from, to });
        return true;
      },
      memberPolicies,
      scopes,
      aliases,
      arities,
    );
    expect(recorded).toEqual([{ from: "caller", to: "run.decl" }]);
  });

  it("does not infer accepted call ranges from declaration parameter counts", () => {
    const graph: SymbolGraph = {
      nodes: new Map([
        ["Mid", node("Mid", "Mid", { kind: "class" })],
        ["leaf.go", node("leaf.go", "go")],
        ["mid.run", node("mid.run", "run", { memberArity: 1 })],
      ]),
      edges: [
        { from: "leaf.go", to: "Mid", label: "member_of" },
        { from: "mid.run", to: "Mid", label: "member_of" },
      ],
    };
    // One declared parameter does not establish whether a default permits this call.
    expect(recordedCalls(graph, candidate())).toEqual([{ from: "leaf.go", to: "mid.run" }]);

    // Counts alone must not choose one overload when neither accepted range is known.
    graph.nodes.set("mid.run.zero", node("mid.run.zero", "run", { memberArity: 0 }));
    graph.edges.push({ from: "mid.run.zero", to: "Mid", label: "member_of" });
    expect(recordedCalls(graph, candidate())).toEqual([]);
  });

  it("does not record a deeper unique member when the shallowest level is ambiguous", () => {
    const graph: SymbolGraph = {
      nodes: new Map([
        ["Mid", node("Mid", "Mid", { kind: "class" })],
        ["Base", node("Base", "Base", { kind: "class" })],
        ["leaf.go", node("leaf.go", "go")],
        ["mid.run.a", node("mid.run.a", "run", { memberArity: 0 })],
        ["mid.run.b", node("mid.run.b", "run", { memberArity: 0 })],
        ["base.run", node("base.run", "run", { memberArity: 0 })],
      ]),
      edges: [
        { from: "leaf.go", to: "Mid", label: "member_of" },
        { from: "mid.run.a", to: "Mid", label: "member_of" },
        { from: "mid.run.b", to: "Mid", label: "member_of" },
        { from: "base.run", to: "Base", label: "member_of" },
        { from: "Mid", to: "Base", label: "extends" },
      ],
    };
    expect(recordedCalls(graph, candidate())).toEqual([]);
  });

  it("does not walk past same-named members whose arity does not single one out", () => {
    const graph: SymbolGraph = {
      nodes: new Map([
        ["Mid", node("Mid", "Mid", { kind: "class" })],
        ["Base", node("Base", "Base", { kind: "class" })],
        ["leaf.go", node("leaf.go", "go")],
        ["mid.run.1", node("mid.run.1", "run", { memberArity: 1 })],
        ["mid.run.2", node("mid.run.2", "run", { memberArity: 2 })],
        ["base.run", node("base.run", "run", { memberArity: 0 })],
      ]),
      edges: [
        { from: "leaf.go", to: "Mid", label: "member_of" },
        { from: "mid.run.1", to: "Mid", label: "member_of" },
        { from: "mid.run.2", to: "Mid", label: "member_of" },
        { from: "base.run", to: "Base", label: "member_of" },
        { from: "Mid", to: "Base", label: "extends" },
      ],
    };
    const arities = new Map([
      ["mid.run.1", { min: 1, max: 1 }],
      ["mid.run.2", { min: 2, max: 2 }],
      ["base.run", { min: 0, max: 0 }],
    ]);
    expect(recordedCalls(graph, candidate(), arities)).toEqual([]);
  });

  it("records the arity-unique member at the shallowest level instead of a deeper unique member", () => {
    const graph: SymbolGraph = {
      nodes: new Map([
        ["Mid", node("Mid", "Mid", { kind: "class" })],
        ["Base", node("Base", "Base", { kind: "class" })],
        ["leaf.go", node("leaf.go", "go")],
        ["mid.run.0", node("mid.run.0", "run", { memberArity: 0 })],
        ["mid.run.1", node("mid.run.1", "run", { memberArity: 1 })],
        ["base.run", node("base.run", "run", { memberArity: 0 })],
      ]),
      edges: [
        { from: "leaf.go", to: "Mid", label: "member_of" },
        { from: "mid.run.0", to: "Mid", label: "member_of" },
        { from: "mid.run.1", to: "Mid", label: "member_of" },
        { from: "base.run", to: "Base", label: "member_of" },
        { from: "Mid", to: "Base", label: "extends" },
      ],
    };
    const arities = new Map([
      ["mid.run.0", { min: 0, max: 0 }],
      ["mid.run.1", { min: 1, max: 1 }],
      ["base.run", { min: 0, max: 0 }],
    ]);
    expect(recordedCalls(graph, candidate(), arities)).toEqual([{ from: "leaf.go", to: "mid.run.0" }]);
  });

  it("still records a unique inherited member when the declaring type has no match", () => {
    const graph: SymbolGraph = {
      nodes: new Map([
        ["Mid", node("Mid", "Mid", { kind: "class" })],
        ["Base", node("Base", "Base", { kind: "class" })],
        ["leaf.go", node("leaf.go", "go")],
        ["base.run", node("base.run", "run", { memberArity: 0 })],
      ]),
      edges: [
        { from: "leaf.go", to: "Mid", label: "member_of" },
        { from: "base.run", to: "Base", label: "member_of" },
        { from: "Mid", to: "Base", label: "extends" },
      ],
    };
    expect(recordedCalls(graph, candidate())).toEqual([{ from: "leaf.go", to: "base.run" }]);
  });

  it("leaves a diamond of same-named members unresolved", () => {
    const graph: SymbolGraph = {
      nodes: new Map([
        ["Child", node("Child", "Child", { kind: "class" })],
        ["Left", node("Left", "Left", { kind: "interface" })],
        ["Right", node("Right", "Right", { kind: "interface" })],
        ["leaf.go", node("leaf.go", "go")],
        ["left.run", node("left.run", "run", { memberArity: 0 })],
        ["right.run", node("right.run", "run", { memberArity: 0 })],
      ]),
      edges: [
        { from: "leaf.go", to: "Child", label: "member_of" },
        { from: "left.run", to: "Left", label: "member_of" },
        { from: "right.run", to: "Right", label: "member_of" },
        { from: "Child", to: "Left", label: "implements" },
        { from: "Child", to: "Right", label: "implements" },
      ],
    };
    expect(recordedCalls(graph, candidate({ ownerId: "Child" }))).toEqual([]);
  });

  it("starts a parent-qualified call at the supertype and ignores own-type members", () => {
    const graph: SymbolGraph = {
      nodes: new Map([
        ["Child", node("Child", "Child", { kind: "class" })],
        ["Base", node("Base", "Base", { kind: "class" })],
        ["leaf.go", node("leaf.go", "go")],
        ["child.run", node("child.run", "run", { memberArity: 0 })],
        ["base.run", node("base.run", "run", { memberArity: 0 })],
      ]),
      edges: [
        { from: "leaf.go", to: "Child", label: "member_of" },
        { from: "child.run", to: "Child", label: "member_of" },
        { from: "base.run", to: "Base", label: "member_of" },
        { from: "Child", to: "Base", label: "extends" },
      ],
    };
    expect(recordedCalls(graph, candidate({ ownerId: "Child", viaSupertypes: true }))).toEqual([
      { from: "leaf.go", to: "base.run" },
    ]);
  });

  it("records super/base/parent calls on the class ancestor when an interface declares the same name", () => {
    expect(
      recordedCalls(childExtendsBaseImplementsIface(), candidate({ ownerId: "Child", viaSupertypes: true })),
    ).toEqual([{ from: "leaf.go", to: "base.run" }]);
  });

  it("still treats this-receiver inheritance as ambiguous when a class and interface both match", () => {
    expect(recordedCalls(childExtendsBaseImplementsIface(), candidate({ ownerId: "Child" }))).toEqual([]);
  });

  it("ignores implements, trait, and mixin targets for super/base/parent even when those nodes are classes", () => {
    const graph: SymbolGraph = {
      nodes: new Map([
        ["Child", node("Child", "Child", { kind: "class" })],
        ["Base", node("Base", "Base", { kind: "class" })],
        ["Iface", node("Iface", "Iface", { kind: "class" })],
        ["Mixin", node("Mixin", "Mixin", { kind: "class" })],
        ["leaf.go", node("leaf.go", "go")],
        ["base.run", node("base.run", "run", { memberArity: 0 })],
        ["iface.run", node("iface.run", "run", { memberArity: 0 })],
        ["mixin.run", node("mixin.run", "run", { memberArity: 0 })],
      ]),
      edges: [
        { from: "leaf.go", to: "Child", label: "member_of" },
        { from: "base.run", to: "Base", label: "member_of" },
        { from: "iface.run", to: "Iface", label: "member_of" },
        { from: "mixin.run", to: "Mixin", label: "member_of" },
        { from: "Child", to: "Base", label: "extends" },
        { from: "Child", to: "Iface", label: "implements" },
        { from: "Child", to: "Mixin", label: "trait" },
      ],
    };
    expect(recordedCalls(graph, candidate({ ownerId: "Child", viaSupertypes: true }))).toEqual([
      { from: "leaf.go", to: "base.run" },
    ]);
  });

  it("does not record super/base/parent calls when only a non-extends hierarchy exists", () => {
    const graph: SymbolGraph = {
      nodes: new Map([
        ["Child", node("Child", "Child", { kind: "class" })],
        ["Iface", node("Iface", "Iface", { kind: "interface" })],
        ["leaf.go", node("leaf.go", "go")],
        ["iface.run", node("iface.run", "run", { memberArity: 0 })],
      ]),
      edges: [
        { from: "leaf.go", to: "Child", label: "member_of" },
        { from: "iface.run", to: "Iface", label: "member_of" },
        { from: "Child", to: "Iface", label: "implements" },
      ],
    };
    expect(recordedCalls(graph, candidate({ ownerId: "Child", viaSupertypes: true }))).toEqual([]);
  });

  it("continues a super walk to a class ancestor past an implemented interface", () => {
    const graph: SymbolGraph = {
      nodes: new Map([
        ["Child", node("Child", "Child", { kind: "class" })],
        ["Mid", node("Mid", "Mid", { kind: "class" })],
        ["Base", node("Base", "Base", { kind: "class" })],
        ["Iface", node("Iface", "Iface", { kind: "interface" })],
        ["leaf.go", node("leaf.go", "go")],
        ["base.run", node("base.run", "run", { memberArity: 0 })],
        ["iface.run", node("iface.run", "run", { memberArity: 0 })],
      ]),
      edges: [
        { from: "leaf.go", to: "Child", label: "member_of" },
        { from: "base.run", to: "Base", label: "member_of" },
        { from: "iface.run", to: "Iface", label: "member_of" },
        { from: "Child", to: "Mid", label: "extends" },
        { from: "Child", to: "Iface", label: "implements" },
        { from: "Mid", to: "Base", label: "extends" },
      ],
    };
    expect(recordedCalls(graph, candidate({ ownerId: "Child", viaSupertypes: true }))).toEqual([
      { from: "leaf.go", to: "base.run" },
    ]);
  });
  it("removes rejected exact edges from the caller's shared edge array", () => {
    const nodes = new Map([
      ["Mid", node("Mid", "Mid", { kind: "class" })],
      ["leaf.go", node("leaf.go", "go")],
      ["mid.run", node("mid.run", "run", { memberArity: 0 })],
      ["wrong.run", node("wrong.run", "run", { memberArity: 0 })],
    ]);
    const edges: SymbolGraph["edges"] = [
      { from: "leaf.go", to: "Mid", label: "member_of" },
      { from: "mid.run", to: "Mid", label: "member_of" },
      { from: "leaf.go", to: "wrong.run", label: "calls", site },
    ];
    const removed = emitReceiverCallEdges({ nodes, edges }, [candidate()], () => true, memberPolicies);
    expect(edges.some((edge) => edge.label === "calls" && edge.from === "leaf.go")).toBe(false);
    expect(removed.map((edge) => edge.to)).toEqual(["wrong.run"]);
  });

  it("removes all pre-existing exact edges when the call site is ambiguous", () => {
    const nodes = new Map([
      ["Mid", node("Mid", "Mid", { kind: "class" })],
      ["leaf.go", node("leaf.go", "go")],
      ["mid.run", node("mid.run", "run", { memberArity: 0 })],
      ["wrong.first", node("wrong.first", "run", { memberArity: 0 })],
      ["wrong.second", node("wrong.second", "run", { memberArity: 0 })],
    ]);
    const edges: SymbolGraph["edges"] = [
      { from: "leaf.go", to: "Mid", label: "member_of" },
      { from: "mid.run", to: "Mid", label: "member_of" },
      { from: "leaf.go", to: "wrong.first", label: "calls", site },
      { from: "leaf.go", to: "wrong.second", label: "calls", site },
    ];

    const removed = emitReceiverCallEdges({ nodes, edges }, [candidate()], () => true, memberPolicies);

    expect(edges.some((edge) => edge.label === "calls" && edge.from === "leaf.go")).toBe(false);
    expect(removed.map((edge) => edge.to).sort()).toEqual(["wrong.first", "wrong.second"]);
  });
});

nativeDescribe("receiver call arity and callable metadata regressions", () => {
  /** Every function node named `name` in `file`, ordered by member arity. */
  const overloadMembers = (graph: DetailedSymbolGraph, file: string, name: string) =>
    [...graph.nodes.values()]
      .filter((node) => node.name === name && path.basename(node.file) === file && node.kind === "function")
      .sort((left, right) => (left.memberArity ?? -1) - (right.memberArity ?? -1));

  /** The single graph node named `name` in `file`, whatever its kind. */
  const anyNodeIn = (graph: DetailedSymbolGraph, file: string, name: string): string => {
    const matches = [...graph.nodes.values()].filter((node) => node.name === name && path.basename(node.file) === file);
    expect(matches, `expected exactly one ${name} node in ${file}`).toHaveLength(1);
    return matches[0]!.id;
  };

  it("selects same-scope C++ free-function overloads by call argument count", async () => {
    const files: Record<string, string> = {
      "free.cpp": [
        "int pick(void) { return 0; }",
        "int pick(int value) { return value; }",
        "int callZero() { return pick(); }",
        "int callOne() { return pick(1); }",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-cpp-free-overload-call-", files);
    const overloads = overloadMembers(graph, "free.cpp", "pick");
    const callZero = nodeIn(graph, "free.cpp", "callZero");
    const callOne = nodeIn(graph, "free.cpp", "callOne");
    const overloadIds = new Set(overloads.map((node) => node.id));
    const targetsFor = (callerId: string): string[] =>
      graph.edges
        .filter((edge) => edge.label === "calls" && edge.from === callerId && overloadIds.has(edge.to))
        .map((edge) => edge.to);
    const zeroTargets = targetsFor(callZero);
    const oneTargets = targetsFor(callOne);
    expect(zeroTargets).toHaveLength(1);
    expect(oneTargets).toHaveLength(1);
    expect(new Set([...zeroTargets, ...oneTargets])).toEqual(overloadIds);
  });
  it("rejects invalid C++ arity for unique free functions and included using-alias overloads", async () => {
    const files: Record<string, string> = {
      "api.hpp": [
        "namespace left {",
        "int run(int*);",
        "int pick();",
        "int pick(int);",
        "}",
        "namespace alias { using left::pick; }",
      ].join("\n"),
      "use.cpp": [
        '#include "api.hpp"',
        "int invalid_zero() { return left::run(); }",
        "int invalid_two() { return left::run(nullptr, nullptr); }",
        "int zero() { return alias::pick(); }",
        "int one() { return alias::pick(1); }",
        "int too_many() { return alias::pick(1, 2); }",
      ].join("\n"),
      "unique.cpp": [
        "int f(int value = 0);",
        "int f(int value) { return value; }",
        "int zero() { return f(); }",
        "int one() { return f(1); }",
        "int two() { return f(1, 2); }",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-cpp-unique-alias-arity-call-", files);
    const run = nodeIn(graph, "api.hpp", "run");
    const picks = overloadMembers(graph, "api.hpp", "pick");
    const invalidZero = nodeIn(graph, "use.cpp", "invalid_zero");
    const invalidTwo = nodeIn(graph, "use.cpp", "invalid_two");
    const zero = nodeIn(graph, "use.cpp", "zero");
    const one = nodeIn(graph, "use.cpp", "one");
    const tooMany = nodeIn(graph, "use.cpp", "too_many");
    expect(outgoingCallCount(graph, invalidZero)).toBe(0);
    expect(outgoingCallCount(graph, invalidTwo)).toBe(0);
    expect(outgoingCallCount(graph, tooMany)).toBe(0);
    expect(callsiteTexts(graph, run, invalidZero, files)).toBeNull();
    expect(picks).toHaveLength(2);
    const zeroPick = picks.filter((node) => callsiteTexts(graph, node.id, zero, files));
    const onePick = picks.filter((node) => callsiteTexts(graph, node.id, one, files));
    expect(zeroPick).toHaveLength(1);
    expect(onePick).toHaveLength(1);
    expect(zeroPick[0]!.id).not.toBe(onePick[0]!.id);
    const unique = nodeIn(graph, "unique.cpp", "f");
    const uniqueZero = nodeIn(graph, "unique.cpp", "zero");
    const uniqueOne = nodeIn(graph, "unique.cpp", "one");
    const uniqueTwo = nodeIn(graph, "unique.cpp", "two");
    expect(outgoingCallCount(graph, uniqueTwo)).toBe(0);
    expect(callsiteTexts(graph, unique, uniqueZero, files)).toEqual(["f"]);
    expect(callsiteTexts(graph, unique, uniqueOne, files)).toEqual(["f"]);
  });

  it("records the two-parameter Kotlin overload for a this-receiver call", async () => {
    const files: Record<string, string> = {
      "ktover.kt": [
        "class KtOver {",
        "  fun pick(a: Int): Int = a",
        "  fun pick(a: Int, b: Int): Int = a + b",
        "  fun caller(): Int { return this.pick(1, 2) }",
        "}",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-kt-overload-", files);
    const caller = nodeIn(graph, "ktover.kt", "caller");
    const overloads = overloadMembers(graph, "ktover.kt", "pick");
    expect(overloads.map((node) => node.memberArity)).toEqual([1, 2]);
    expect(callsiteTexts(graph, overloads[1]!.id, caller, files)).toEqual(["pick"]);
    expect(callsiteTexts(graph, overloads[0]!.id, caller, files)).toBeNull();
  });

  it("records the two-parameter Swift overload for a self-receiver call", async () => {
    const files: Record<string, string> = {
      "swover.swift": [
        "class SwOver {",
        "  func pick(_ a: Int) -> Int { return a }",
        "  func pick(_ a: Int, _ b: Int) -> Int { return a + b }",
        "  func caller() -> Int { self.pick(1, 2) }",
        "}",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-swift-overload-", files);
    const caller = nodeIn(graph, "swover.swift", "caller");
    const overloads = overloadMembers(graph, "swover.swift", "pick");
    expect(overloads.map((node) => node.memberArity)).toEqual([1, 2]);
    expect(callsiteTexts(graph, overloads[1]!.id, caller, files)).toEqual(["pick"]);
    expect(callsiteTexts(graph, overloads[0]!.id, caller, files)).toBeNull();
  });

  it("records the zero-parameter Swift overload for a self-receiver call", async () => {
    const files: Record<string, string> = {
      "swzero.swift": [
        "class SwZero {",
        "  func pick() -> Int { return 0 }",
        "  func pick(_ value: Int) -> Int { return value }",
        "  func caller() -> Int { return self.pick() }",
        "}",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-swift-zero-overload-", files);
    const caller = nodeIn(graph, "swzero.swift", "caller");
    const overloads = overloadMembers(graph, "swzero.swift", "pick");
    expect(overloads.map((node) => node.memberArity)).toEqual([0, 1]);
    expect(callsiteTexts(graph, overloads[0]!.id, caller, files)).toEqual(["pick"]);
    expect(callsiteTexts(graph, overloads[1]!.id, caller, files)).toBeNull();
  });

  it("counts a Swift trailing closure as a call argument", async () => {
    const files: Record<string, string> = {
      "swtrail.swift": [
        "class SwTrail {",
        "  func pick(_ a: Int) -> Int { return a }",
        "  func pick(_ a: Int, _ b: Int) -> Int { return a + b }",
        "  func caller() -> Int { self.pick(1) { x in x } }",
        "}",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-swift-trailing-", files);
    const caller = nodeIn(graph, "swtrail.swift", "caller");
    const overloads = overloadMembers(graph, "swtrail.swift", "pick");
    expect(overloads.map((node) => node.memberArity)).toEqual([1, 2]);
    expect(callsiteTexts(graph, overloads[1]!.id, caller, files)).toEqual(["pick"]);
    expect(callsiteTexts(graph, overloads[0]!.id, caller, files)).toBeNull();
  });

  it("counts labeled Swift trailing closures as call arguments", async () => {
    const files: Record<string, string> = {
      "swtrail-labeled.swift": [
        "class SwTrailLabeled {",
        "  func pick(_ value: Int, _ first: () -> Int) -> Int { return value }",
        "  func pick(_ value: Int, _ first: () -> Int, second: () -> Int) -> Int { return value }",
        '  func caller() -> Int { return self.pick(1) { let text = "}"; /* { */ return text.count } second: { 3 } }',
        "}",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-swift-labeled-trailing-", files);
    const caller = nodeIn(graph, "swtrail-labeled.swift", "caller");
    const overloads = overloadMembers(graph, "swtrail-labeled.swift", "pick");
    expect(overloads.map((node) => node.memberArity)).toEqual([2, 3]);
    expect(callsiteTexts(graph, overloads[1]!.id, caller, files)).toEqual(["pick"]);
    expect(callsiteTexts(graph, overloads[0]!.id, caller, files)).toBeNull();
  });

  it("counts a Kotlin trailing lambda as a call argument", async () => {
    const files: Record<string, string> = {
      "kttrail.kt": [
        "class KtTrail {",
        "  fun pick(a: Int): Int = a",
        "  fun pick(a: Int, block: () -> Int): Int = a + block()",
        "  fun caller(): Int { return this.pick(1) { 2 } }",
        "}",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-kt-trailing-", files);
    const caller = nodeIn(graph, "kttrail.kt", "caller");
    const overloads = overloadMembers(graph, "kttrail.kt", "pick");
    expect(overloads.map((node) => node.memberArity)).toEqual([1, 2]);
    expect(callsiteTexts(graph, overloads[1]!.id, caller, files)).toEqual(["pick"]);
    expect(callsiteTexts(graph, overloads[0]!.id, caller, files)).toBeNull();
  });

  it("counts a comment-separated labeled trailing-closure run from the call shape", async () => {
    // The shared callable-arity leaf reads the trailing-closure run from the call's syntax
    // shape, so a comment between the labeled closures does not hide them: `pick(1) { 2 }
    // /* mid */ second: { 3 }` passes three positional arguments. Only the arity-3 member
    // may match; a parenthesized-only count of 1 would wrongly pick the arity-1 member.
    const files: Record<string, string> = {
      "swtrail-labeled-comment.swift": [
        "class SwTrailLabeledComment {",
        "  func pick(_ value: Int) -> Int { return value }",
        "  func pick(_ value: Int, _ first: () -> Int, second: () -> Int) -> Int { return value }",
        "  func caller() -> Int { return self.pick(1) { 2 } /* mid */ second: { 3 } }",
        "}",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-swift-labeled-comment-trailing-", files);
    const caller = nodeIn(graph, "swtrail-labeled-comment.swift", "caller");
    const overloads = overloadMembers(graph, "swtrail-labeled-comment.swift", "pick");
    expect(overloads.map((node) => node.memberArity)).toEqual([1, 3]);
    expect(callsiteTexts(graph, overloads[0]!.id, caller, files)).toBeNull();
    expect(callsiteTexts(graph, overloads[1]!.id, caller, files)).toEqual(["pick"]);
  });

  it("records union member ownership and receiver calls in C++", async () => {
    const files: Record<string, string> = {
      "union.cpp": [
        "union Packet {",
        "    int read(int offset) { return offset; }",
        "};",
        "int use(Packet p) { return p.read(1); }",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-cpp-union-", files);
    const read = nodeIn(graph, "union.cpp", "read");
    expect(graph.nodes.get(read)?.memberArity).toBe(1);
    expect(membersOwnedBy(graph, "Packet", "read")).toEqual([read]);
    const use = nodeIn(graph, "union.cpp", "use");
    expect(callsiteTexts(graph, read, use, files)).toEqual(["read"]);
  });

  it("signs C# local functions with their own arity and keeps them out of the class", async () => {
    const root = await mkTmpDir("cg-receiver-cs-local-");
    roots.push(root);
    const source = [
      "class Local {",
      "    public int Outer() {",
      "        int Inner(int a) { return a; }",
      "        return Inner(1);",
      "    }",
      "}",
    ].join("\n");
    await fs.writeFile(path.join(root, "Local.cs"), source);
    const index = await buildProjectIndex(root, { cache: "off" });
    const prep = await filePrep.prepareSourceInput(path.join(root, "Local.cs"), {});
    const nativeExecution = getNativeSyntaxTreeExecution(prep.source, prep.sup);
    expect(nativeExecution.tree).toBeDefined();
    const tree = new ProjectedSyntaxTree(prep.source, nativeExecution.tree!);

    const signature = extractCallableSignature({
      languageId: "csharp",
      source,
      symbolStartIndex: source.indexOf("Inner"),
      tree,
    });
    expect(signature).toEqual({ minArgs: 1, maxArgs: 1, confidence: "high" });

    const graph = await buildSymbolGraphDetailed(index);
    const inner = nodeIn(graph, "Local.cs", "Inner");
    const memberOfTargets = graph.edges.filter((edge) => edge.label === "member_of" && edge.from === inner);
    expect(memberOfTargets).toEqual([]);
  });

  it("keeps a static C# local function's instance call unresolved across consumers", async () => {
    const files = {
      "StaticLocal.cs": [
        "class StaticLocal {",
        "  void Instance() {}",
        "  static void Shared() {}",
        "  static void Run() { void Local() { Instance(); Shared(); } Local(); }",
        "}",
      ].join("\n"),
    };
    const root = await mkTmpDir("cg-receiver-cs-static-local-");
    roots.push(root);
    const file = path.join(root, "StaticLocal.cs");
    await fs.writeFile(file, files["StaticLocal.cs"]);
    const index = await buildProjectIndex(root, { cache: "off" });
    const graph = await buildSymbolGraphDetailed(index);
    const invalidCall = files["StaticLocal.cs"].split("\n")[3]!;
    const navigation = await goToDefinition(index, {
      file,
      line: 4,
      column: invalidCall.indexOf("Instance") + 1,
    });
    expect(navigation.status).toBe("not_found");

    const references = await findReferences(index, { file, line: 2, column: 8 });
    expect(references.status).toBe("ok");
    if (references.status === "ok") {
      expect(references.references).toHaveLength(1);
      expect(references.references[0]?.range.start.line).toBe(2);
    }

    const local = nodeIn(graph, "StaticLocal.cs", "Local");
    const run = nodeIn(graph, "StaticLocal.cs", "Run");
    const shared = nodeIn(graph, "StaticLocal.cs", "Shared");
    const instance = nodeIn(graph, "StaticLocal.cs", "Instance");
    expect(callsiteTexts(graph, local, run, files)).toEqual(["Local"]);
    expect(callsiteTexts(graph, shared, local, files)).toEqual(["Shared"]);
    expect(callsiteTexts(graph, instance, local, files)).toBeNull();
  });

  it("counts a C# extension receiver as an argument of static-class and bare calls", async () => {
    const files = {
      "Ext.cs": [
        "class Box {}",
        "static class Ext {",
        "  public static int M(this Box value, int n = 1) { return n; }",
        "  static int Inside(Box b) { return M(b, 2); }",
        "  static int TooMany(Box b) { return M(b, 2, 3); }",
        "}",
        "class Use {",
        "  int Qualified(Box b) { return Ext.M(b, 2); }",
        "  int Missing() { return Ext.M(); }",
        "}",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-cs-extension-", files);
    const target = nodeIn(graph, "Ext.cs", "M");
    expect(callsiteTexts(graph, target, nodeIn(graph, "Ext.cs", "Inside"), files)).toEqual(["M"]);
    expect(callsiteTexts(graph, target, nodeIn(graph, "Ext.cs", "Qualified"), files)).toEqual(["M"]);
    expect(callsiteTexts(graph, target, nodeIn(graph, "Ext.cs", "TooMany"), files)).toBeNull();
    expect(callsiteTexts(graph, target, nodeIn(graph, "Ext.cs", "Missing"), files)).toBeNull();
  });

  it("resolves a C# this receiver to a member instead of a same-named local function", async () => {
    const files: Record<string, string> = {
      "LocalMember.cs": [
        "class LocalMember {",
        "    public int Inner() { return 0; }",
        "    public int Outer() {",
        "        int Inner(int value) { return value; }",
        "        return this.Inner();",
        "    }",
        "    public int Invalid() {",
        "        int OnlyLocal() { return 0; }",
        "        return this.OnlyLocal();",
        "    }",
        "}",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-cs-local-member-", files);
    const outer = nodeIn(graph, "LocalMember.cs", "Outer");
    const invalid = nodeIn(graph, "LocalMember.cs", "Invalid");
    const members = membersOwnedBy(graph, "LocalMember", "Inner");
    expect(members).toHaveLength(1);
    const member = members[0]!;
    const local = overloadMembers(graph, "LocalMember.cs", "Inner").find((node) => node.id !== member);
    expect(local).toBeDefined();
    expect(graph.edges.filter((edge) => edge.label === "member_of" && edge.from === local?.id)).toEqual([]);
    expect(callsiteTexts(graph, member, outer, files)).toEqual(["Inner"]);
    expect(callsiteTexts(graph, local!.id, outer, files)).toBeNull();
    expect(outgoingCallCount(graph, invalid)).toBe(0);
  });

  it("treats function-valued variables as callable targets in call hierarchy", async () => {
    const files: Record<string, string> = {
      "arrow.js": ["const helper = () => 1;", "function caller() { return helper(); }"].join("\n"),
      "arrow.ts": ["const helper = (): number => 1;", "function caller(): number { return helper(); }"].join("\n"),
      "arrow.tsx": ["const helper = (): number => 1;", "export function Caller(): number { return helper(); }"].join(
        "\n",
      ),
      "assign.js": ["let helper;", "helper = () => 1;", "function caller() { return helper(); }"].join("\n"),
      "plain.js": ["const data = 1;", "function reader() { return data; }"].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-arrow-", files);
    for (const file of ["arrow.js", "arrow.ts", "arrow.tsx", "assign.js"]) {
      const helper = anyNodeIn(graph, file, "helper");
      expect(graph.nodes.get(helper)?.kind).toBe("variable");
      expect(graph.nodes.get(helper)?.callable).toBe(true);
      const caller = nodeIn(graph, file, path.basename(file) === "arrow.tsx" ? "Caller" : "caller");
      expect(callsiteTexts(graph, helper, caller, files)).toEqual(["helper"]);
    }
    const data = anyNodeIn(graph, "plain.js", "data");
    expect(graph.nodes.get(data)?.callable).toBeUndefined();
    expect(findCallHierarchy(graph, data, "incoming").status).toBe("invalid_target");
    expect(findCallHierarchy(graph, data, "outgoing").status).toBe("invalid_target");
  });

  it("resolves receiver calls to function-valued fields declared in later files", async () => {
    const files: Record<string, string> = {
      "a-consumer.ts": [
        'import { Box } from "./z-box";',
        "export function caller(box: Box): number { return box.helper(); }",
      ].join("\n"),
      "z-box.ts": [
        "export class Box {",
        "  helper = (): number => 1;",
        "  static shared = (): number => 2;",
        "  static staticCaller(): number { return this.shared(); }",
        "}",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-callable-field-order-", files);
    const helper = anyNodeIn(graph, "z-box.ts", "helper");
    expect(graph.nodes.get(helper)?.callable).toBe(true);
    const caller = nodeIn(graph, "a-consumer.ts", "caller");
    expect(callsiteTexts(graph, helper, caller, files)).toEqual(["helper"]);
    const shared = anyNodeIn(graph, "z-box.ts", "shared");
    expect(graph.nodes.get(shared)?.callable).toBe(true);
    const staticCaller = nodeIn(graph, "z-box.ts", "staticCaller");
    expect(callsiteTexts(graph, shared, staticCaller, files)).toEqual(["shared"]);
  });
  it("does not mark a scalar binding callable from a same-named member assignment", async () => {
    const files: Record<string, string> = {
      "collide.js": [
        "const helper = 1;",
        "const bound = () => 1;",
        "const obj = {};",
        "obj.helper = () => 1;",
        "function caller() { return bound(); }",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-receiver-member-assign-scalar-", files);
    const helper = anyNodeIn(graph, "collide.js", "helper");
    expect(graph.nodes.get(helper)?.kind).toBe("variable");
    expect(graph.nodes.get(helper)?.callable).toBeUndefined();
    expect(findCallHierarchy(graph, helper, "incoming").status).toBe("invalid_target");
    expect(findCallHierarchy(graph, helper, "outgoing").status).toBe("invalid_target");
    const bound = anyNodeIn(graph, "collide.js", "bound");
    expect(graph.nodes.get(bound)?.kind).toBe("variable");
    expect(graph.nodes.get(bound)?.callable).toBe(true);
    const caller = nodeIn(graph, "collide.js", "caller");
    expect(callsiteTexts(graph, bound, caller, files)).toEqual(["bound"]);
  });
  it("emits receiver call edges across default-parameter arity ranges", async () => {
    const cases: {
      prefix: string;
      file: string;
      source: string;
      member: string;
      zeroCaller: string;
      oneCaller: string;
      badCaller: string;
    }[] = [
      {
        prefix: "cg-arity-ts-default-",
        file: "box.ts",
        member: "target",
        zeroCaller: "caller",
        oneCaller: "callerOne",
        badCaller: "callerBad",
        source: [
          "class Box {",
          "  target(value = 1) { return value; }",
          "  caller() { return this.target(); }",
          "  callerOne() { return this.target(1); }",
          "  callerBad() { return this.target(1, 2); }",
          "}",
        ].join("\n"),
      },
      {
        prefix: "cg-arity-tsx-default-",
        file: "box.tsx",
        member: "target",
        zeroCaller: "caller",
        oneCaller: "callerOne",
        badCaller: "callerBad",
        source: [
          "class Box {",
          "  target(value = 1) { return value; }",
          "  caller() { return this.target(); }",
          "  callerOne() { return this.target(1); }",
          "  callerBad() { return this.target(1, 2); }",
          "}",
        ].join("\n"),
      },
      {
        prefix: "cg-arity-cs-default-",
        file: "Box.cs",
        member: "Target",
        zeroCaller: "Caller",
        oneCaller: "CallerOne",
        badCaller: "CallerBad",
        source: [
          "class Box {",
          "  int Target(int value = 1) { return value; }",
          "  int Caller() { return this.Target(); }",
          "  int CallerOne() { return this.Target(1); }",
          "  int CallerBad() { return this.Target(1, 2); }",
          "}",
        ].join("\n"),
      },
      {
        prefix: "cg-arity-kt-default-",
        file: "box.kt",
        member: "target",
        zeroCaller: "caller",
        oneCaller: "callerOne",
        badCaller: "callerBad",
        source: [
          "class Box {",
          "  fun target(value: Int = 1): Int { return value }",
          "  fun caller(): Int { return this.target() }",
          "  fun callerOne(): Int { return this.target(1) }",
          "  fun callerBad(): Int { return this.target(1, 2) }",
          "}",
        ].join("\n"),
      },
      {
        prefix: "cg-arity-sw-default-",
        file: "box.swift",
        member: "target",
        zeroCaller: "caller",
        oneCaller: "callerOne",
        badCaller: "callerBad",
        source: [
          "class Box {",
          "  func target(_ value: Int = 1) -> Int { return value }",
          "  func caller() -> Int { return self.target() }",
          "  func callerOne() -> Int { return self.target(1) }",
          "  func callerBad() -> Int { return self.target(1, 2) }",
          "}",
        ].join("\n"),
      },
    ];
    for (const testCase of cases) {
      const files = { [testCase.file]: testCase.source };
      const graph = await buildFixture(testCase.prefix, files);
      const member = nodeIn(graph, testCase.file, testCase.member);
      expect(
        callsiteTexts(graph, member, nodeIn(graph, testCase.file, testCase.zeroCaller), files),
        `${testCase.file} zero-argument default call`,
      ).toEqual([testCase.member]);
      expect(
        callsiteTexts(graph, member, nodeIn(graph, testCase.file, testCase.oneCaller), files),
        `${testCase.file} one-argument control call`,
      ).toEqual([testCase.member]);
      const isCounted = /\.[jt]sx?$/.test(testCase.file);
      expect(
        callsiteTexts(graph, member, nodeIn(graph, testCase.file, testCase.badCaller), files),
        `${testCase.file} over-arity call`,
      ).toEqual(isCounted ? [testCase.member] : null);
    }
  });
  it("reports fixed positional member arity without default, modifier, or explicit-receiver noise", async () => {
    // Verified shapes: kotlin-ng keeps a default value as a bare `expression`
    // sibling and `vararg` as `parameter_modifiers` beside its `parameter`; the
    // Java explicit receiver is a `receiver_parameter` sibling of the value
    // parameter. None of them may inflate the public fixed positional count.
    const files = {
      "meta.kt": [
        "class Meta {",
        "  fun defaulted(value: Int = 1): Int { return value }",
        "  fun variadic(vararg values: Int): Int { return 1 }",
        "}",
      ].join("\n"),
      "Meta.java": ["class Meta {", "  int explicitReceiver(Meta this, int value) { return value; }", "}"].join("\n"),
    };
    const graph = await buildFixture("cg-member-arity-metadata-", files);
    expect(graph.nodes.get(nodeIn(graph, "meta.kt", "defaulted"))?.memberArity).toBe(1);
    expect(graph.nodes.get(nodeIn(graph, "meta.kt", "variadic"))?.memberArity).toBe(1);
    expect(graph.nodes.get(nodeIn(graph, "Meta.java", "explicitReceiver"))?.memberArity).toBe(1);
  });
  it("accepts Java variadic calls at every count and excludes explicit receivers from the count", async () => {
    const variadicFiles = {
      "Var.java": [
        "class Var {",
        "  int target(int... values) { return 1; }",
        "  int callerZero() { return this.target(); }",
        "  int callerOne() { return this.target(1); }",
        "  int callerTwo() { return this.target(1, 2); }",
        "}",
      ].join("\n"),
    };
    const variadicGraph = await buildFixture("cg-arity-java-variadic-", variadicFiles);
    const variadicTarget = nodeIn(variadicGraph, "Var.java", "target");
    for (const caller of ["callerZero", "callerOne", "callerTwo"]) {
      expect(
        callsiteTexts(variadicGraph, variadicTarget, nodeIn(variadicGraph, "Var.java", caller), variadicFiles),
        `variadic ${caller}`,
      ).toEqual(["target"]);
    }

    const receiverFiles = {
      "Box.java": [
        "class Box {",
        "  int target(Box this, int value) { return value; }",
        "  int callerOne() { return this.target(1); }",
        "  int callerBad() { return this.target(1, 2); }",
        "}",
      ].join("\n"),
    };
    const receiverGraph = await buildFixture("cg-arity-java-receiver-param-", receiverFiles);
    const receiverTarget = nodeIn(receiverGraph, "Box.java", "target");
    expect(
      callsiteTexts(receiverGraph, receiverTarget, nodeIn(receiverGraph, "Box.java", "callerOne"), receiverFiles),
    ).toEqual(["target"]);
    expect(
      callsiteTexts(receiverGraph, receiverTarget, nodeIn(receiverGraph, "Box.java", "callerBad"), receiverFiles),
    ).toBeNull();
  });
  it("records Python static, class, and unbound instance calls through type-named receivers", async () => {
    const files = {
      "box.py": [
        "class Box:",
        "    @staticmethod",
        "    def target(self):",
        "        return self",
        "    @classmethod",
        "    def make(cls):",
        "        return cls()",
        "    def instance_target(self):",
        "        return 1",
        "    def caller(self):",
        "        return Box.target(1)",
        "    def callerCls(self):",
        "        return Box.make()",
        "    def callerUnbound(self):",
        "        return Box.instance_target(1)",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-arity-py-static-", files);
    expect(callsiteTexts(graph, nodeIn(graph, "box.py", "target"), nodeIn(graph, "box.py", "caller"), files)).toEqual([
      "target",
    ]);
    expect(callsiteTexts(graph, nodeIn(graph, "box.py", "make"), nodeIn(graph, "box.py", "callerCls"), files)).toEqual([
      "make",
    ]);
    expect(
      callsiteTexts(graph, nodeIn(graph, "box.py", "instance_target"), nodeIn(graph, "box.py", "callerUnbound"), files),
    ).toEqual(["instance_target"]);

    // Parameter spelling is a signature concern; graph resolution must not depend on it.
    const renamedFiles = {
      "box.py": [
        "class Box:",
        "    @staticmethod",
        "    def target(value):",
        "        return value",
        "    def caller(self):",
        "        return Box.target(1)",
      ].join("\n"),
    };
    const renamedGraph = await buildFixture("cg-arity-py-static-rename-", renamedFiles);
    expect(
      callsiteTexts(
        renamedGraph,
        nodeIn(renamedGraph, "box.py", "target"),
        nodeIn(renamedGraph, "box.py", "caller"),
        renamedFiles,
      ),
    ).toEqual(["target"]);
  });
  it("keeps overlapping default-parameter overload ranges ambiguous and selects arity-unique members", async () => {
    useTypeScriptEngine("a Java or Kotlin call among overloads");
    const kotlinFiles = {
      "over.kt": [
        "class Over {",
        "  fun pick(a: Int = 1): Int { return a }",
        "  fun pick(a: Int, b: Int = 2): Int { return a + b }",
        "  fun callZero(): Int { return this.pick() }",
        "  fun callOne(): Int { return this.pick(1) }",
        "  fun callTwo(): Int { return this.pick(1, 2) }",
        "}",
      ].join("\n"),
    };
    const kotlinGraph = await buildFixture("cg-arity-kt-overload-overlap-", kotlinFiles);
    // Identify each overload by its declaration position (defNodeId carries the
    // name start index), never by arity counts.
    const kotlinSource = kotlinFiles["over.kt"]!;
    const oneParamPick = [...kotlinGraph.nodes.values()].find((node) =>
      node.id.endsWith(`::pick::${kotlinSource.indexOf("pick(a: Int = 1)")}`),
    );
    const twoParamPick = [...kotlinGraph.nodes.values()].find((node) =>
      node.id.endsWith(`::pick::${kotlinSource.indexOf("pick(a: Int, b: Int = 2)")}`),
    );
    expect(oneParamPick, "one-parameter pick declaration").toBeDefined();
    expect(twoParamPick, "two-parameter pick declaration").toBeDefined();
    expect(
      callsiteTexts(kotlinGraph, oneParamPick!.id, nodeIn(kotlinGraph, "over.kt", "callZero"), kotlinFiles),
    ).toEqual(["pick"]);
    expect(
      callsiteTexts(kotlinGraph, twoParamPick!.id, nodeIn(kotlinGraph, "over.kt", "callZero"), kotlinFiles),
    ).toBeNull();
    expect(
      callsiteTexts(kotlinGraph, oneParamPick!.id, nodeIn(kotlinGraph, "over.kt", "callTwo"), kotlinFiles),
    ).toBeNull();
    expect(
      callsiteTexts(kotlinGraph, twoParamPick!.id, nodeIn(kotlinGraph, "over.kt", "callTwo"), kotlinFiles),
    ).toEqual(["pick"]);
    // `pick(1)` satisfies both accepted ranges, so no overload may be chosen.
    expect(
      callsiteTexts(kotlinGraph, oneParamPick!.id, nodeIn(kotlinGraph, "over.kt", "callOne"), kotlinFiles),
    ).toBeNull();
    expect(
      callsiteTexts(kotlinGraph, twoParamPick!.id, nodeIn(kotlinGraph, "over.kt", "callOne"), kotlinFiles),
    ).toBeNull();

    const swiftFiles = {
      "over.swift": [
        "class Over {",
        "  func pick(_ a: Int = 1) -> Int { return a }",
        "  func pick(_ a: Int, _ b: Int) -> Int { return a + b }",
        "  func callZero() -> Int { return self.pick() }",
        "  func callOne() -> Int { return self.pick(1) }",
        "  func callTwo() -> Int { return self.pick(1, 2) }",
        "}",
      ].join("\n"),
    };
    const swiftGraph = await buildFixture("cg-arity-sw-overload-select-", swiftFiles);
    const swiftPicks = overloadMembers(swiftGraph, "over.swift", "pick");
    expect(swiftPicks.map((node) => node.memberArity)).toEqual([1, 2]);
    expect(
      callsiteTexts(swiftGraph, swiftPicks[0]!.id, nodeIn(swiftGraph, "over.swift", "callZero"), swiftFiles),
    ).toEqual(["pick"]);
    expect(
      callsiteTexts(swiftGraph, swiftPicks[0]!.id, nodeIn(swiftGraph, "over.swift", "callOne"), swiftFiles),
    ).toEqual(["pick"]);
    expect(
      callsiteTexts(swiftGraph, swiftPicks[1]!.id, nodeIn(swiftGraph, "over.swift", "callTwo"), swiftFiles),
    ).toEqual(["pick"]);
    expect(
      callsiteTexts(swiftGraph, swiftPicks[1]!.id, nodeIn(swiftGraph, "over.swift", "callOne"), swiftFiles),
    ).toBeNull();
  });
  it("leaves type-named receivers unresolved when a local shadows the type name", async () => {
    const pyFiles = {
      "shadow.py": [
        "class Box:",
        "    def target(self):",
        "        return 1",
        "def caller():",
        "    Box = make_box()",
        "    return Box.target(1)",
      ].join("\n"),
    };
    const pyGraph = await buildFixture("cg-shadow-py-type-name-", pyFiles);
    expect(
      callsiteTexts(pyGraph, nodeIn(pyGraph, "shadow.py", "target"), nodeIn(pyGraph, "shadow.py", "caller"), pyFiles),
    ).toBeNull();

    const ktFiles = {
      "shadow.kt": [
        "class Box { fun target(): Int { return 1 } }",
        "fun caller(): Int { val Box = makeBox(); return Box.target() }",
      ].join("\n"),
    };
    const ktGraph = await buildFixture("cg-shadow-kt-type-name-", ktFiles);
    expect(
      callsiteTexts(ktGraph, nodeIn(ktGraph, "shadow.kt", "target"), nodeIn(ktGraph, "shadow.kt", "caller"), ktFiles),
    ).toBeNull();
  });
  it("matches type-named receivers only to statically declared members", async () => {
    const swiftFiles = {
      "box.swift": [
        "class Box {",
        "  static func staticHelper() {}",
        "  func instanceHelper() {}",
        "  func caller() { Box.staticHelper() }",
        "  func badCaller() { Box.instanceHelper() }",
        "}",
      ].join("\n"),
    };
    const swiftGraph = await buildFixture("cg-static-instance-sw-type-", swiftFiles);
    expect(
      callsiteTexts(
        swiftGraph,
        nodeIn(swiftGraph, "box.swift", "staticHelper"),
        nodeIn(swiftGraph, "box.swift", "caller"),
        swiftFiles,
      ),
    ).toEqual(["staticHelper"]);
    expect(
      callsiteTexts(
        swiftGraph,
        nodeIn(swiftGraph, "box.swift", "instanceHelper"),
        nodeIn(swiftGraph, "box.swift", "badCaller"),
        swiftFiles,
      ),
    ).toBeNull();

    const kotlinFiles = {
      "box.kt": ["class Box {", "  fun instanceHelper() {}", "  fun badCaller() { Box.instanceHelper() }", "}"].join(
        "\n",
      ),
    };
    const kotlinGraph = await buildFixture("cg-static-instance-kt-type-", kotlinFiles);
    expect(
      callsiteTexts(
        kotlinGraph,
        nodeIn(kotlinGraph, "box.kt", "instanceHelper"),
        nodeIn(kotlinGraph, "box.kt", "badCaller"),
        kotlinFiles,
      ),
    ).toBeNull();
  });
  it("does not call non-callable members or attribute them to same-named free functions", async () => {
    const tsFiles = {
      "box.ts": [
        "function helper(): number { return 1; }",
        "class Box {",
        "  helper = 2;",
        "  caller(): number { return this.helper(); }",
        "}",
      ].join("\n"),
    };
    const tsGraph = await buildFixture("cg-noncallable-ts-field-", tsFiles);
    expect(outgoingCallCount(tsGraph, nodeIn(tsGraph, "box.ts", "caller"))).toBe(0);

    const pyFiles = {
      "box.py": [
        "def count():",
        "    return 0",
        "class Box:",
        "    count = 1",
        "    def caller(self):",
        "        return Box.count()",
      ].join("\n"),
    };
    const pyGraph = await buildFixture("cg-noncallable-py-attr-", pyFiles);
    expect(outgoingCallCount(pyGraph, nodeIn(pyGraph, "box.py", "caller"))).toBe(0);
  });
  it("resolves Python non-callable callees to their bindings without call edges", async () => {
    const source = [
      "class Box:",
      "    count = 1",
      "",
      "    @classmethod",
      "    def make(cls):",
      "        return cls()",
      "",
      "    def caller(self):",
      "        return Box.count()",
    ].join("\n");
    const root = await mkTmpDir("cg-py-noncallable-goto-");
    roots.push(root);
    await fs.writeFile(path.join(root, "box.py"), source);
    const index = await buildProjectIndex(root, { cache: "off" });
    const graph = await buildSymbolGraphDetailed(index);
    // `cls` is the classmethod parameter and `count` the class attribute: goto resolves each
    // callee name to its binding, and neither binding is callable, so the graph must not
    // record a call edge for either site.
    const clsGoto = await goToDefinition(index, {
      file: path.join(root, "box.py"),
      line: 6,
      column: source.split("\n")[5]!.indexOf("cls") + 1,
    });
    expect(clsGoto.status).toBe("ok");
    if (clsGoto.status === "ok") {
      expect(clsGoto.definition.localName).toBe("cls");
      expect(clsGoto.definition.kind).toBe(SymbolKind.Variable);
      expect(clsGoto.definition.range.start.line).toBe(5);
    }
    const countGoto = await goToDefinition(index, {
      file: path.join(root, "box.py"),
      line: 9,
      column: source.split("\n")[8]!.indexOf("count") + 1,
    });
    expect(countGoto.status).toBe("ok");
    if (countGoto.status === "ok") {
      expect(countGoto.definition.localName).toBe("count");
      expect(countGoto.definition.kind).toBe(SymbolKind.Variable);
      expect(countGoto.definition.range.start.line).toBe(2);
    }
    expect(outgoingCallCount(graph, nodeIn(graph, "box.py", "make"))).toBe(1);
    expect(outgoingCallCount(graph, nodeIn(graph, "box.py", "caller"))).toBe(0);
  });
  it("records C# partial and Swift extension receiver calls across shared owners", async () => {
    const csFiles = {
      "Box.A.cs": [
        "namespace P;",
        "partial class Box {",
        "  public void Helper() {}",
        "  public static void Left() {}",
        "}",
      ].join("\n"),
      "Box.B.cs": [
        "namespace P;",
        "partial class Box {",
        "  public void Other() {}",
        "  public static void Right() {}",
        "  void Use() { this.Helper(); }",
        "}",
      ].join("\n"),
      "Caller.cs": [
        "namespace P;",
        "class Caller {",
        "  void Run() {",
        "    var box = new Box();",
        "    box.Helper();",
        "    box.Other();",
        "    Box.Left();",
        "    Box.Right();",
        "  }",
        "}",
      ].join("\n"),
      "Q/Box.Decoy.cs": ["namespace Q;", "partial class Box {", "  public void Helper() {}", "}"].join("\n"),
      "Decoy.NonPartial.cs": ["namespace R;", "public class Box {", "  public void Helper() {}", "}"].join("\n"),
    };
    const csGraph = await buildFixture("cg-shared-owner-cs-partial-", csFiles);
    const csHelper = nodeIn(csGraph, "Box.A.cs", "Helper");
    const csOther = nodeIn(csGraph, "Box.B.cs", "Other");
    const csLeft = nodeIn(csGraph, "Box.A.cs", "Left");
    const csRight = nodeIn(csGraph, "Box.B.cs", "Right");
    const csUse = nodeIn(csGraph, "Box.B.cs", "Use");
    const csCaller = nodeIn(csGraph, "Caller.cs", "Run");
    expect(callsiteTexts(csGraph, csHelper, csUse, csFiles)).toEqual(["Helper"]);
    expect(callsiteTexts(csGraph, csHelper, csCaller, csFiles)).toEqual(["Helper"]);
    expect(callsiteTexts(csGraph, csOther, csCaller, csFiles)).toEqual(["Other"]);
    expect(callsiteTexts(csGraph, csLeft, csCaller, csFiles)).toEqual(["Left"]);
    expect(callsiteTexts(csGraph, csRight, csCaller, csFiles)).toEqual(["Right"]);
    const csDecoyHelper = nodeIn(csGraph, "Box.Decoy.cs", "Helper");
    expect(callsiteTexts(csGraph, csDecoyHelper, csUse, csFiles)).toBeNull();
    expect(callsiteTexts(csGraph, csDecoyHelper, csCaller, csFiles)).toBeNull();
    const csNonPartialHelper = nodeIn(csGraph, "Decoy.NonPartial.cs", "Helper");
    expect(callsiteTexts(csGraph, csNonPartialHelper, csCaller, csFiles)).toBeNull();

    const swiftFiles = {
      "A.swift": ["struct Box {", "  func helper() {}", "}"].join("\n"),
      "B.swift": ["extension Box {", "  func use() { self.helper() }", "}"].join("\n"),
      "Q/Decoy.swift": ["enum Q {", "  struct Box {", "    func helper() {}", "  }", "}"].join("\n"),
    };
    const swiftGraph = await buildFixture("cg-shared-owner-sw-extension-", swiftFiles);
    const swiftHelper = nodeIn(swiftGraph, "A.swift", "helper");
    const swiftUse = nodeIn(swiftGraph, "B.swift", "use");
    expect(callsiteTexts(swiftGraph, swiftHelper, swiftUse, swiftFiles)).toEqual(["helper"]);
    const swiftDecoyHelper = nodeIn(swiftGraph, "Decoy.swift", "helper");
    expect(callsiteTexts(swiftGraph, swiftDecoyHelper, swiftUse, swiftFiles)).toBeNull();
  });

  it("filters Swift private extension members across files and keeps visible members", async () => {
    const files = {
      "A.swift": "struct Box {\n  func use() { self.hidden(); self.shown(); self.masked() }\n}\n",
      "B.swift": [
        "extension Box {",
        "  fileprivate func hidden() {}",
        "  func shown() {}",
        "  func sameFile() { self.hidden() }",
        "}",
        "private extension Box {",
        "  func masked() {}",
        "  func samePrivateExtension() { self.masked() }",
        "}",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-swift-extension-hidden-members-", files);
    expect(membersOwnedBy(graph, "Box", "hidden", "A.swift")).toEqual([]);
    expect(membersOwnedBy(graph, "Box", "masked", "A.swift")).toEqual([]);
    expect(membersOwnedBy(graph, "Box", "shown", "A.swift")).toHaveLength(1);
    const hidden = nodeIn(graph, "B.swift", "hidden");
    const shown = nodeIn(graph, "B.swift", "shown");
    const masked = nodeIn(graph, "B.swift", "masked");
    const use = nodeIn(graph, "A.swift", "use");
    const sameFile = nodeIn(graph, "B.swift", "sameFile");
    const samePrivateExtension = nodeIn(graph, "B.swift", "samePrivateExtension");
    expect(callsiteTexts(graph, hidden, use, files)).toBeNull();
    expect(callsiteTexts(graph, shown, use, files)).toEqual(["shown"]);
    expect(callsiteTexts(graph, masked, use, files)).toBeNull();
    expect(callsiteTexts(graph, hidden, sameFile, files)).toEqual(["hidden"]);
    expect(callsiteTexts(graph, masked, samePrivateExtension, files)).toEqual(["masked"]);
  });

  it("keeps Zig imported calls inside alias scope and public export visibility", async () => {
    const files = {
      "first.zig": "pub fn target() i32 { return 1; }\nfn hidden() i32 { return 0; }",
      "second.zig": "pub fn target() i32 { return 2; }",
      "use.zig": [
        'const api = @import("first.zig");',
        "pub fn first() i32 {",
        '  const dep = @import("first.zig");',
        "  return dep.target();",
        "}",
        "pub fn second() i32 {",
        '  const dep = @import("second.zig");',
        "  return dep.target();",
        "}",
        "pub fn rejectedPrivate() i32 { return api.hidden(); }",
        "pub fn rejectedScope() i32 { return dep.target(); }",
      ].join("\n"),
    };
    const graph = await buildFixture("cg-zig-import-call-boundaries-", files);
    const firstTarget = nodeIn(graph, "first.zig", "target");
    const secondTarget = nodeIn(graph, "second.zig", "target");
    const first = nodeIn(graph, "use.zig", "first");
    const second = nodeIn(graph, "use.zig", "second");
    // The local import alias is a separate declaration. Its selector is the call site.
    const site = isInRust("zig") ? "target" : "dep.target";
    expect(callsiteTexts(graph, firstTarget, first, files)).toEqual([site]);
    expect(callsiteTexts(graph, secondTarget, second, files)).toEqual([site]);
    expect(callsiteTexts(graph, secondTarget, first, files)).toBeNull();
    expect(callsiteTexts(graph, firstTarget, second, files)).toBeNull();
    expect(outgoingCallCount(graph, nodeIn(graph, "use.zig", "rejectedPrivate"))).toBe(0);
    expect(outgoingCallCount(graph, nodeIn(graph, "use.zig", "rejectedScope"))).toBe(0);
  });
});

nativeDescribe("C# lowercase and keyword-verbatim static alias calls", () => {
  it.each(CSHARP_ALIAS_CALL_SPELLINGS)("records %s alias calls and preserves value-shadowed calls", async (alias) => {
    const fixture = csharpAliasCallFixture(alias);
    const graph = await buildFixture("cg-csharp-lowercase-alias-edges-", fixture.files);
    const calls = graph.edges
      .filter((edge) => edge.label === "calls" && graph.nodes.get(edge.to)?.name === "Run")
      .map((edge) => ({
        line: edge.site!.range.start.line,
        caller: graph.nodes.get(edge.from)?.name,
        target: path.basename(graph.nodes.get(edge.to)!.file),
      }));
    expect(calls.sort((left, right) => left.line - right.line)).toEqual(fixture.sites);
  });
});
