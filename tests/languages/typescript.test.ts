import {
  expectTypeScriptSplitMethods,
  typescriptSplitMethodSources,
} from "../helpers/typescript-split-method-fixture.js";
import { byEngine } from "../helpers/engine.js";
import {
  TYPESCRIPT_MEMBER_CALL_CASES,
  TYPESCRIPT_MEMBER_CALL_SOURCES,
} from "../helpers/typescript-member-calls-fixture.js";
import {
  PARAMETER_PROPERTY_CALLS,
  PARAMETER_PROPERTY_SOURCES,
} from "../helpers/typescript-parameter-properties-fixture.js";
import { exportAssignmentReceiverFixture } from "../helpers/typescript-interface-properties-fixture.js";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { describeTypeParameterReceiverRows } from "../helpers/type-parameter-receiver-fixture.js";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runQuery } from "@lzehrung/codegraph-native";
import {
  buildProjectIndex,
  buildSymbolGraphDetailed,
  findReferences,
  goToDefinition,
  listSymbols,
} from "../../src/index.js";
import type { SymbolGraph } from "../../src/graphs/symbol-graph.js";
import { defNodeId } from "../../src/graphs/symbol-graph.js";
import { findImplementations } from "../../src/indexer/type-hierarchy.js";
import { chunkFile } from "../../src/chunking/chunk-file.js";
import { LANG_CONFIGS } from "../../src/bootstrap/tree-sitter-languages.js";
import { collectLocalsAndExportsFromSource } from "../../src/indexer/locals-and-exports.js";
import { collectImportsForFile } from "../../src/indexer/imports.js";
import { getNativeQueryExecution } from "../../src/native/tree-sitter-native.js";
import { TS_SUPPORT } from "../../src/languages.js";
import { createTestIndex, createTestIndexFromFiles } from "../test-utils.js";
import { columnOf, writeFixtureFiles } from "./callable-consumer-fixtures.js";
import { fileIdentityKey } from "../../src/util/paths.js";
import { runLanguageTests } from "./runner.js";
import type { LanguageTestDefinition } from "./types.js";
import { expectGoto, placeOf, withBatch3Fixture } from "../helpers/csharp-java-batch3-fixture.js";

const definition: LanguageTestDefinition = {
  id: "typescript",
  samples: [
    {
      name: "chunks basic TypeScript structures",
      sourceFile: "typescript.sample.ts",
      exactChunks: [
        { type: "imports", kind: "import", startLine: 1, endLine: 2 },
        { type: "interface", kind: "interface", name: "User", startLine: 3, endLine: 7 },
        { type: "enum", kind: "enum", name: "Role", startLine: 8, endLine: 12 },
        { type: "type_alias", kind: "type", name: "UserId", startLine: 13, endLine: 14 },
        { type: "class", kind: "class", name: "Service", startLine: 15, endLine: 22 },
        { type: "method", kind: "method", name: "constructor", startLine: 16, endLine: 17 },
        { type: "method", kind: "method", name: "getRole", startLine: 18, endLine: 22 },
        { type: "function", kind: "function", name: "helper", startLine: 23, endLine: 25 },
      ],
    },
  ],
  parity: {
    sampleDir: "typescript",
    exact: {
      dependencyGraph: [
        {
          from: "dynamic-import.ts",
          to: { type: "file", path: "helpers.ts" },
        },
        {
          from: "triple-slash-reference.ts",
          to: { type: "file", path: "triple-slash-globals.d.ts" },
          typeOnly: true,
        },
        {
          from: "main.ts",
          to: { type: "file", path: "utils.ts" },
        },
        {
          from: "utils.ts",
          to: { type: "file", path: "helpers.ts" },
        },
      ],
      symbols: [
        {
          file: "abstract-implementation.ts",
          symbols: [
            { name: "AbstractJob", kind: "class" },
            { name: "ConcreteJob", kind: "class" },
            { name: "execute", kind: "function" },
            { name: "execute", kind: "function" },
          ],
        },
      ],
      references: [
        {
          name: "find references for UtilityClass resolves namespace and named import constructions",
          file: "utils.ts",
          line: 5,
          column: 14,
          references: [
            { file: "main.ts", line: 1 },
            { file: "main.ts", line: 8 },
            { file: "main.ts", line: 12 },
            { file: "utils.ts", line: 5 },
          ],
        },
        {
          name: "find references for UtilityClass.getValue resolves through the receiver",
          file: "utils.ts",
          line: 12,
          column: 3,
          references: [
            { file: "main.ts", line: 13 },
            { file: "utils.ts", line: 12 },
          ],
        },
      ],
    },
  },
};

runLanguageTests(definition);

describe("TypeScript symbol extraction", () => {
  it("retains cross-file split method signatures and class methods", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-ts-split-methods-"));
    try {
      const files = await writeFixtureFiles(root, typescriptSplitMethodSources("ts"));
      const index = await createTestIndexFromFiles(root, Object.values(files));
      await expectTypeScriptSplitMethods(index, root, "ts");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("extracts type aliases with the type kind", async () => {
    const index = await createTestIndex("typescript");
    const file = path.resolve(process.cwd(), "tests", "samples", "typescript", "utils.ts");
    const utilityType = listSymbols(index, { file }).find((symbol) => symbol.name === "UtilityType");

    expect(utilityType).toMatchObject({ name: "UtilityType", kind: "type" });
  });

  it("links a receiver annotation to the interface reached through import equals", async () => {
    const { sources, property } = exportAssignmentReceiverFixture("ts", "interface");
    await withBatch3Fixture("cg-ts-export-assignment-graph-", sources, async (fixture) => {
      const index = await createTestIndexFromFiles(fixture.root, Object.values(fixture.files));
      const { line, column } = placeOf(sources, { ...property, line: 1, token: "Service" });
      const target = await goToDefinition(index, { file: fixture.files[property.file]!, line, column });
      if (target.status !== "ok") throw new Error("Missing interface definition");
      const graph = await buildSymbolGraphDetailed(index);
      const uses = graph.edges.filter(
        (edge) => edge.label === "uses" && graph.nodes.get(edge.from)?.name === "parameter",
      );
      expect(uses.map((edge) => edge.to)).toEqual([defNodeId(target.definition)]);
    });
  });

  it("exposes direct type properties as symbols without exporting them or a nested type's keys", async () => {
    const sources = {
      "api.ts": [
        "export type Shape = { count: number; nested: { hidden: number } };",
        "interface Factory { new",
        "  (): Shape; }",
        "export const stable = 1;",
        "export { count };",
      ].join("\n"),
      "use.ts": 'import type { Shape } from "./api";\nexport const countOf = (shape: Shape) => shape.count;',
    };
    await withBatch3Fixture("cg-ts-object-property-", sources, async (fixture) => {
      const index = await createTestIndexFromFiles(fixture.root, Object.values(fixture.files));
      const api = fixture.files["api.ts"]!;
      expect(
        listSymbols(index, { file: api })
          .map(({ name }) => name)
          .sort(),
      ).toEqual([
        "Factory",
        "Shape",
        "count",
        ...byEngine("a key of a nested type", [], ["hidden"]),
        "nested",
        "stable",
      ]);
      expect(index.byFile.get(fileIdentityKey(api))?.exports).toEqual([
        expect.objectContaining({ type: "local", exportedAs: "stable" }),
      ]);
      await expectGoto(
        fixture,
        index,
        { file: "use.ts", line: 2, token: "count" },
        {
          file: "api.ts",
          line: 1,
          token: "count",
        },
      );
    });
  });
});

describe("TypeScript declaration-only symbols", () => {
  it("indexes function signatures and namespace declarations", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-ts-declaration-symbols-"));
    const file = path.join(root, "api.d.ts");
    const source = [
      "declare function overloaded(value: string): string;",
      "declare namespace Toolkit {}",
      "declare module NamespaceModule {}",
      'declare module "ambient" {}',
    ].join("\n");
    try {
      await writeFile(file, source, "utf8");
      const index = await createTestIndexFromFiles(root, [file]);
      const symbols = listSymbols(index, { file });
      const chunks = chunkFile({
        language: LANG_CONFIGS.typescript!,
        source,
        filePath: file,
        minTokens: 1,
      });

      expect(symbols).toContainEqual(expect.objectContaining({ name: "overloaded", kind: "function" }));
      expect(symbols).toContainEqual(expect.objectContaining({ name: "Toolkit", kind: "type" }));
      expect(symbols).toContainEqual(expect.objectContaining({ name: "NamespaceModule", kind: "type" }));
      expect(chunks).toContainEqual(expect.objectContaining({ type: "namespace", name: '"ambient"' }));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("resolves exported declaration-only functions and namespaces from a consumer import", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-ts-declaration-exports-"));
    const apiFile = path.join(root, "api.d.ts").replace(/\\/g, "/");
    const consumerFile = path.join(root, "consumer.ts").replace(/\\/g, "/");
    const apiSource = [
      "export declare function overloaded(value: string): string;",
      "export function bareSig(value: number): number;",
      "export namespace Toolkit {}",
      "export module NamespaceModule {}",
      "export declare namespace ExportedNS {}",
      'declare module "ambient" {}',
      'export declare module "ambient-export" {}',
    ].join("\n");
    const consumerSource = [
      'import { overloaded, bareSig, Toolkit, NamespaceModule, ExportedNS } from "./api";',
      "overloaded;",
      "bareSig;",
      "Toolkit;",
      "NamespaceModule;",
      "ExportedNS;",
    ].join("\n");
    try {
      await writeFile(apiFile, apiSource, "utf8");
      await writeFile(consumerFile, consumerSource, "utf8");
      const index = await createTestIndexFromFiles(root, [apiFile, consumerFile]);
      const api = index.byFile.get(fileIdentityKey(apiFile));
      const exported = api?.exports.flatMap((entry) => ("exportedAs" in entry ? [entry.exportedAs] : [])) ?? [];

      expect(exported).toEqual(
        expect.arrayContaining(["overloaded", "bareSig", "Toolkit", "NamespaceModule", "ExportedNS"]),
      );
      expect(exported).not.toContain("ambient");
      expect(exported).not.toContain("ambient-export");
      expect(exported).not.toContain('"ambient"');
      expect(exported).not.toContain('"ambient-export"');

      const cases = [
        { line: 2, name: "overloaded", expectedLine: 1 },
        { line: 3, name: "bareSig", expectedLine: 2 },
        { line: 4, name: "Toolkit", expectedLine: 3 },
        { line: 5, name: "NamespaceModule", expectedLine: 4 },
        { line: 6, name: "ExportedNS", expectedLine: 5 },
      ];
      for (const testCase of cases) {
        const imported = await goToDefinition(index, {
          file: consumerFile,
          line: 1,
          column: consumerSource.indexOf(testCase.name) + 1,
        });
        expect(imported.status === "ok" && imported.definition.range.start.line, testCase.name).toBe(
          testCase.expectedLine,
        );
        const isValue = testCase.line < 4 || byEngine("a namespace without a value", true, false);
        const result = await goToDefinition(index, { file: consumerFile, line: testCase.line, column: 1 });
        expect(result.status, testCase.name).toBe(isValue ? "ok" : "not_found");
        if (result.status === "ok") {
          expect(result.definition.file).toBe(apiFile);
          expect(result.definition.range.start.line).toBe(testCase.expectedLine);
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

it("keeps TypeScript methods partial for object literals with a visible return or parameter type", async () => {
  const sources = {
    "Api.ts": [
      "export interface Returned { returned(): void; }",
      "export interface Passed { passed(): void; }",
      "export interface Keyed { keyed(): void; }",
      "export interface Decoy { untyped(): void; }",
    ].join("\n"),
    "Use.ts": [
      'import type { Returned, Passed, Keyed } from "./Api";',
      "export function make(): Returned { return { returned() {} }; }",
      "function consume(input: Passed) { return input; }",
      "export const x = consume({ passed() {} });",
      "export const y = { keyed: () => {} } satisfies Keyed;",
      "export const z = { untyped() {} };",
    ].join("\n"),
  };
  await withBatch3Fixture("cg-ts-explicit-object-type-", sources, async ({ root, files }) => {
    const index = await buildProjectIndex(root, { cache: "off" });
    for (const token of ["returned", "passed", "keyed", "untyped"]) {
      const at = placeOf(sources, { file: "Api.ts", token });
      const refs = await findReferences(index, { file: files["Api.ts"]!, ...at });
      expect(refs.status, token).toBe("ok");
      if (refs.status !== "ok") continue;
      const isKnown = token === "keyed" && byEngine("a member behind a known type", false, true);
      if (token === "untyped" || isKnown) {
        expect(refs.referenceCoverage.state, token).toBe("complete");
      } else {
        const reason = byEngine("the place of a doubt", "strategy_unavailable", "unaccounted_occurrence");
        expect(refs.referenceCoverage.state, token).toBe("partial");
        expect(refs.referenceCoverage.reasons, token).toContain(reason);
      }
      expect(
        refs.references.map((ref) => ref.file),
        token,
      ).toEqual([files["Api.ts"], ...(isKnown ? [files["Use.ts"]] : [])]);
    }
  });
});

describe("TypeScript inherited instance methods", () => {
  it("resolves inherited instance calls in TS and TSX without selecting an unrelated owner", async () => {
    for (const extension of ["ts", "tsx"]) {
      const root = await mkdtemp(path.join(os.tmpdir(), "cg-ts-inherited-member-"));
      const shapes = path.join(root, `shapes.${extension}`);
      const decoy = path.join(root, `decoy.${extension}`);
      const use = path.join(root, `use.${extension}`);
      try {
        await Promise.all([
          writeFile(
            shapes,
            "export class Base { run(): number { return 1; } }\nexport class Derived extends Base {}\n",
          ),
          writeFile(decoy, "export class Other { run(): number { return 2; } }\n"),
          writeFile(use, 'import { Derived } from "./shapes";\nconst d = new Derived();\nd.run();\n'),
        ]);
        const index = await createTestIndexFromFiles(root, [shapes, decoy, use]);
        const result = await goToDefinition(index, { file: use, line: 3, column: 3 });
        expect(result.status).toBe("ok");
        if (result.status === "ok") {
          expect(fileIdentityKey(result.definition.file)).toBe(fileIdentityKey(shapes));
          expect(result.definition.range.start.line).toBe(1);
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  });

  it("resolves super and this calls into a class that a later same-named namespace merges with", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-ts-class-namespace-merge-"));
    const shapes = path.join(root, "shapes.ts");
    const decoy = path.join(root, "decoy.ts");
    const source = [
      "export class Shape {",
      "  area(): number {",
      "    return 1;",
      "  }",
      "}",
      "export namespace Shape {",
      "  export const unit = 1;",
      "}",
      "export class Square extends Shape {",
      "  size(): number {",
      "    return super.area() + this.area() + Shape.unit;",
      "  }",
      "}",
      "",
    ].join("\n");
    const lines = source.split("\n");
    try {
      await Promise.all([
        writeFile(shapes, source),
        writeFile(decoy, "export class Shape { area(): number { return 2; } }\n"),
      ]);
      const index = await createTestIndexFromFiles(root, [shapes, decoy]);
      // The first declaration of the merged name owns the members a subclass inherits.
      for (const [use, token, expectedLine] of [
        ["super.area()", "area() + this", 2],
        ["this.area()", "area() + Shape", 2],
        ["Shape.unit", "unit;", 7],
      ] as const) {
        const result = await goToDefinition(index, { file: shapes, line: 11, column: columnOf(lines, 11, token) });
        expect(result.status, use).toBe("ok");
        if (result.status === "ok") {
          expect(fileIdentityKey(result.definition.file), use).toBe(fileIdentityKey(shapes));
          expect(result.definition.range.start.line, use).toBe(expectedLine);
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("TypeScript enum and field member navigation", () => {
  it("resolves enum members and class fields without treating initializer reads as declarations", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-ts-members-"));
    const apiFile = path.join(root, "api.ts").replace(/\\/g, "/");
    const consumerFile = path.join(root, "consumer.ts").replace(/\\/g, "/");
    const apiSource = [
      "export enum Mode {",
      "  Light,",
      "  Heavy = Light,",
      "}",
      "export class Box {",
      "  static probe(): number { const value = 99; return value; }",
      "  static value = Mode.Light;",
      "  instanceValue = 1;",
      "  static create(): Box { return new Box(); }",
      "  instanceMethod(): number { return this.instanceValue; }",
      "}",
      "",
    ].join("\n");
    const consumerSource = [
      'import { Mode, Box } from "./api";',
      "const selected = Mode.Light;",
      "const copy = Box.value;",
      "const made = Box.create();",
      "const invalidField = Box.instanceValue;",
      "const invalidMethod = Box.instanceMethod();",
      "",
    ].join("\n");
    try {
      await Promise.all([writeFile(apiFile, apiSource, "utf8"), writeFile(consumerFile, consumerSource, "utf8")]);
      const index = await createTestIndexFromFiles(root, [apiFile, consumerFile]);

      const enumMember = await goToDefinition(index, {
        file: consumerFile,
        line: 2,
        column: consumerSource.split("\n")[1]!.indexOf("Light") + 1,
      });
      expect(enumMember.status).toBe("ok");
      if (enumMember.status === "ok") {
        expect(enumMember.definition.file).toBe(apiFile);
        expect(enumMember.definition.range.start.line).toBe(2);
      }

      const classField = await goToDefinition(index, {
        file: consumerFile,
        line: 3,
        column: consumerSource.split("\n")[2]!.indexOf("value") + 1,
      });
      expect(classField.status).toBe("ok");
      if (classField.status === "ok") {
        expect(classField.definition.file).toBe(apiFile);
        expect(classField.definition.range.start.line).toBe(7);
      }
      const staticMethod = await goToDefinition(index, {
        file: consumerFile,
        line: 4,
        column: consumerSource.split("\n")[3]!.indexOf("create") + 1,
      });
      expect(staticMethod.status).toBe("ok");
      if (staticMethod.status === "ok") {
        expect(staticMethod.definition.file).toBe(apiFile);
        expect(staticMethod.definition.range.start.line).toBe(9);
      }

      for (const testCase of [
        { line: 5, member: "instanceValue" },
        { line: 6, member: "instanceMethod" },
      ]) {
        const result = await goToDefinition(index, {
          file: consumerFile,
          line: testCase.line,
          column: consumerSource.split("\n")[testCase.line - 1]!.indexOf(testCase.member) + 1,
        });
        expect(result.status, testCase.member).toBe("not_found");
      }

      const references = await findReferences(index, { file: apiFile, line: 2, column: 3 });
      expect(references.status).toBe("ok");
      if (references.status === "ok") {
        expect(references.references.map((reference) => [reference.file, reference.range.start.line])).toEqual(
          expect.arrayContaining([
            [apiFile, 3],
            [apiFile, 7],
            [consumerFile, 2],
          ]),
        );
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("attributes TypeScript parameter-property calls to the exact methods and caller contexts", async () => {
    await withBatch3Fixture("cg-ts-parameter-property-graph-", PARAMETER_PROPERTY_SOURCES, async (fixture) => {
      const { root, files, sources } = fixture;
      const index = await buildProjectIndex(root, { cache: "off", threads: 1 });
      const graph = await buildSymbolGraphDetailed(index);
      for (const { use, target, caller } of PARAMETER_PROPERTY_CALLS) {
        const at = placeOf(sources, use);
        const useFile = files[use.file]!;
        const declarationAt = placeOf(sources, target);
        const declaration = index.byFile
          .get(fileIdentityKey(files[target.file]!))
          ?.locals.find(
            (def) => def.range.start.line === declarationAt.line && def.range.start.column === declarationAt.column,
          );
        if (!declaration) throw new Error(`Missing ${target.file}:${target.line} declaration`);
        const calls = graph.edges.filter(
          (edge) =>
            edge.label === "calls" &&
            edge.site?.file === useFile &&
            edge.site.range.start.line === at.line &&
            edge.site.range.start.column === at.column,
        );
        const contexts = (graph.callerContextCalls ?? []).filter(
          (edge) =>
            edge.origin.file === useFile && edge.range.start.line === at.line && edge.range.start.column === at.column,
        );
        if (caller === "module") {
          expect(contexts.map((edge) => [edge.origin.kind, edge.to])).toEqual([["module", defNodeId(declaration)]]);
          expect(calls).toEqual([]);
        } else {
          expect(calls.map((edge) => [graph.nodes.get(edge.from)?.name, edge.to])).toEqual([
            [caller, defNodeId(declaration)],
          ]);
          expect(contexts).toEqual([]);
        }
      }
    });
  });

  it.each(["ts", "tsx"])("applies the ordinary field type limits to %s constructor properties", async (extension) => {
    const file = `host.${extension}`;
    const declarations = [
      ["readonly repo?: Repo", true],
      ["protected repo: Repo<string>", true],
      ["public repo = new Repo<string>()", false],
      ["public repo = supplied", false],
      ["private repo: Repo<string> | Decoy", false],
      ["private repo: T", false],
      ["private repo: () => Repo<string>", false],
    ] as const;
    const lines = [
      "class Repo<S = number> { save() {} }",
      "class Decoy { save() {} }",
      "class Parent { repo: Decoy = new Decoy(); }",
      "class Override extends Parent {",
      "  constructor(override repo: Repo) { super(); }",
      "  run() { this.repo.save(); }",
      "}",
      "class Plain { constructor(repo: Repo) {} run() { this.repo.save(); } }",
      "class Static { static constructor(readonly repo: Repo) {} run() { this.repo.save(); } }",
      "class Method { method(readonly repo: Repo) {} run() { this.repo.save(); } }",
    ];
    for (const [parameter, target] of declarations) {
      const suffix = lines.length;
      const access = target ? "this.repo?.save()" : "this.repo.save()";
      lines.push(
        `class Parameter${suffix}<T extends Repo> { constructor(${parameter}) {} run() { ${access}; } }`,
        `class Field${suffix}<T extends Repo> { ${parameter}; run() { ${access}; } }`,
      );
    }
    // The parameter name and its default value are both identifiers, but neither writes a type.
    lines.push("class repo { save() {} }", "const supplied = new Repo();");
    await withBatch3Fixture("cg-ts-parameter-property-types-", { [file]: lines.join("\n") }, async (fixture) => {
      const index = await buildProjectIndex(fixture.root, { cache: "off", threads: 1 });
      const graph = await buildSymbolGraphDetailed(index);
      const repo = { file, line: 1, token: "save" };
      await expectGoto(fixture, index, { file, line: 6, token: "save" }, repo);
      // The compiler reports the `static` before a constructor and still declares the field.
      const isField = byEngine("a member behind a known type", false, true);
      for (const line of [8, 9, 10]) {
        const isFound = line === 9 && isField;
        const field = { file, line, token: "repo" };
        await expectGoto(fixture, index, { ...field, nth: 2 }, isFound ? field : "not_found");
        await expectGoto(fixture, index, { file, line, token: "save" }, isFound ? repo : "not_found");
      }
      const isKnown = ([parameter, target]: (typeof declarations)[number]) =>
        target || (isField && !parameter.includes("|") && !parameter.includes("=>"));
      for (const [caseIndex, declaration] of declarations.entries()) {
        const line = 11 + caseIndex * 2;
        await expectGoto(fixture, index, { file, line, token: "repo", nth: 2 }, { file, line, token: "repo" });
        for (const at of [line, line + 1]) {
          await expectGoto(
            fixture,
            index,
            { file, line: at, token: "save" },
            isKnown(declaration) ? repo : "not_found",
          );
        }
      }
      expect(
        graph.edges
          .filter((edge) => edge.label === "calls" && edge.site && edge.site.range.start.line >= 6)
          .map((edge) => [edge.site?.range.start.line, graph.nodes.get(edge.to)?.name])
          .sort(([left], [right]) => Number(left) - Number(right)),
      ).toEqual(
        [
          6,
          ...(isField ? [9] : []),
          ...declarations.flatMap((each, at) => (isKnown(each) ? [11 + at * 2, 12 + at * 2] : [])),
        ].map((line) => [line, "save"]),
      );
    });
  });

  it("does not treat ordinary type aliases as runtime member receivers", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-ts-type-receiver-"));
    const file = path.join(root, "types.ts").replace(/\\/g, "/");
    const source = ["type Shape = { run(): void };", "Shape.run();", ""].join("\n");
    try {
      await writeFile(file, source, "utf8");
      const index = await createTestIndexFromFiles(root, [file]);

      const result = await goToDefinition(index, {
        file,
        line: 2,
        column: source.split("\n")[1]!.indexOf("run") + 1,
      });

      expect(result.status).toBe("not_found");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("resolves only direct namespace members", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-ts-namespace-members-"));
    const file = path.join(root, "namespace.ts").replace(/\\/g, "/");
    const source = [
      "namespace Tools {",
      "  export const visible = 1;",
      "  export function build() { const hidden = 2; return hidden; }",
      "}",
      "const valid = Tools.visible;",
      "const invalid = Tools.hidden;",
      "",
    ].join("\n");
    try {
      await writeFile(file, source, "utf8");
      const index = await createTestIndexFromFiles(root, [file]);

      const visible = await goToDefinition(index, {
        file,
        line: 5,
        column: source.split("\n")[4]!.indexOf("visible") + 1,
      });
      expect(visible.status).toBe("ok");
      if (visible.status === "ok") {
        expect(visible.definition.range.start.line).toBe(2);
      }

      const hidden = await goToDefinition(index, {
        file,
        line: 6,
        column: source.split("\n")[5]!.indexOf("hidden") + 1,
      });
      expect(hidden.status).toBe("not_found");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("TypeScript per-specifier type-only bindings", () => {
  it("captures the inline type token on mixed named imports", () => {
    const source = 'import { type Inline, b } from "./m";\n';
    const matches = runQuery(source, "ts", TS_SUPPORT.queries.importBindings).matches.map((match) => {
      const byName = Object.fromEntries(match.captures.map((capture) => [capture.name, capture.text]));
      return { iname: byName.iname, type_kw: byName.type_kw };
    });
    expect(matches).toEqual(
      expect.arrayContaining([
        { iname: "Inline", type_kw: "type" },
        { iname: "b", type_kw: undefined },
      ]),
    );
  });

  it("records mixed inline type imports per specifier and keeps import type on the statement", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-ts-type-only-"));
    try {
      await writeFile(path.join(root, "m.ts"), "export type Inline = number;\nexport const b = 1;\n", "utf8");
      await writeFile(
        path.join(root, "consumer.ts"),
        [
          'import { type Inline, b } from "./m";',
          'import type { Inline as Whole } from "./m";',
          'export { type Inline, b } from "./m";',
        ].join("\n"),
        "utf8",
      );
      const bindings = await collectImportsForFile(path.join(root, "consumer.ts"), root);
      const named = bindings.filter((binding) => binding.kind === "named");
      expect(named).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ imported: "Inline", local: "Inline", typeOnly: true }),
          expect.objectContaining({ imported: "b", local: "b", typeOnly: false }),
          expect.objectContaining({ imported: "Inline", local: "Whole", typeOnly: true }),
        ]),
      );

      const source = [
        'import { type Inline, b } from "./m";',
        'import type { Inline as Whole } from "./m";',
        'export { type Inline, b } from "./m";',
      ].join("\n");
      const native = getNativeQueryExecution(source, TS_SUPPORT);
      const mod = collectLocalsAndExportsFromSource(path.join(root, "consumer.ts"), source, TS_SUPPORT, [], {
        nativeQueries: native.results,
      });
      const reexports = mod.exports.filter((entry) => entry.type === "reexport");
      expect(reexports).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ exportedAs: "Inline", typeOnly: true }),
          expect.objectContaining({ exportedAs: "b", typeOnly: false }),
        ]),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps a default import named type as a runtime edge and binding", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-ts-type-binding-"));
    const mod = path.join(root, "mod.ts");
    const types = path.join(root, "types.ts");
    const consumer = path.join(root, "consumer.ts");
    try {
      await writeFile(mod, "export default 1;\n", "utf8");
      await writeFile(types, "export class Widget {}\n", "utf8");
      await writeFile(
        consumer,
        [
          'import type from "./mod";',
          'import type { Widget } from "./types";',
          'import foo from "import type";',
          "",
        ].join("\n"),
        "utf8",
      );
      const index = await createTestIndexFromFiles(root, [mod, types, consumer]);
      const module = index.byFile.get(fileIdentityKey(consumer));
      const typeOnlyImports = (module?.imports ?? []).filter((binding) => binding.typeOnly);
      expect(typeOnlyImports).toEqual([expect.objectContaining({ from: "./types", typeOnly: true })]);
      // Assert the binding exists and is runtime: `find(...)?.typeOnly` with `toBeFalsy` also
      // passes when the default binding is missing entirely.
      expect((module?.imports ?? []).filter((binding) => binding.from === "./mod")).toEqual([
        expect.objectContaining({ from: "./mod", kind: "default", local: "type", typeOnly: false }),
      ]);

      const fromConsumer = index.graph.edges.filter((edge) => fileIdentityKey(edge.from) === fileIdentityKey(consumer));
      const typeOnlyTargets = fromConsumer
        .filter((edge) => edge.typeOnly)
        .map((edge) => (edge.to.type === "file" ? edge.to.path : edge.to.name));
      expect(typeOnlyTargets).toEqual([types.replace(/\\/g, "/")]);
      expect(
        fromConsumer.some(
          (edge) => !edge.typeOnly && edge.to.type === "file" && fileIdentityKey(edge.to.path) === fileIdentityKey(mod),
        ),
      ).toBeTruthy();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("records `export type *` stars and namespaces as type-only, unlike `export * as`", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-ts-type-star-"));
    const shapes = path.join(root, "shapes.ts");
    const barrel = path.join(root, "barrel.ts");
    try {
      await writeFile(shapes, "export class Square {}\n", "utf8");
      await writeFile(
        barrel,
        [
          'export type * from "./shapes";',
          'export type * as Types from "./shapes";',
          'export * as Values from "./shapes";',
          "",
        ].join("\n"),
        "utf8",
      );
      const index = await createTestIndexFromFiles(root, [shapes, barrel]);
      const module = index.byFile.get(fileIdentityKey(barrel));
      const exported = (module?.exports ?? []).map((entry) => [
        entry.type === "exportStar" ? "*" : entry.exportedAs,
        "typeOnly" in entry && !!entry.typeOnly,
      ]);
      expect(exported.sort()).toEqual([
        ["*", true],
        ["Types", true],
        ["Values", false],
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
describe("TypeScript declaration header tokens", () => {
  it("does not read a type-literal property or a predefined type in a header as the declaration", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-ts-header-token-"));
    const file = path.join(root, "pick.ts").replace(/\\/g, "/");
    const source = "export function pick(p: { x: number }) {\n  return p;\n}\n";
    try {
      await writeFile(file, source, "utf8");
      const index = await createTestIndexFromFiles(root, [file]);
      const at = (token: string) => ({ file, line: 1, column: source.indexOf(token) + 1 });
      const key = await goToDefinition(index, at("x:"));
      const column = byEngine("a key of a nested type", "not_found", at("x:").column);
      expect(key.status === "ok" ? key.definition.range.start.column : key.status).toBe(column);
      expect((await goToDefinition(index, at("number"))).status).toBe("not_found");
      const own = await goToDefinition(index, at("pick"));
      expect(own.status === "ok" && own.definition.localName).toBe("pick");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("TypeScript named function expression self-binding", () => {
  it("binds the function expression name inside its own body only", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-ts-fn-expr-self-binding-"));
    const file = path.join(root, "scope.ts").replace(/\\/g, "/");
    const source = [
      "export const visible = 1;",
      "const outer = function inner(value: number): number {",
      "  return value <= 0 ? 0 : inner(value - 1);",
      "};",
      "const sibling = inner;",
      "const anonymous = function () { return 1; };",
      "const arrow = () => 1;",
      "const scope: { refresh?: () => void } = {};",
      "scope.refresh = function refresh() {",
      "  refresh();",
      "};",
      "const counter = function* gen(value: number): number {",
      "  return yield* gen(value - 1);",
      "};",
      "const outsideGen = gen;",
      "",
    ].join("\n");
    try {
      await writeFile(file, source, "utf8");
      const index = await createTestIndexFromFiles(root, [file]);
      const lines = source.split("\n");

      const recursiveInner = await goToDefinition(index, {
        file,
        line: 3,
        column: lines[2]!.indexOf("inner") + 1,
      });
      expect(recursiveInner.status).toBe("ok");
      if (recursiveInner.status === "ok") {
        expect(recursiveInner.definition.localName).toBe("inner");
        expect(recursiveInner.definition.kind).toBe("function");
        expect(recursiveInner.definition.range.start.line).toBe(2);
      }

      const siblingInner = await goToDefinition(index, {
        file,
        line: 5,
        column: lines[4]!.indexOf("inner") + 1,
      });
      expect(siblingInner.status).toBe("not_found");

      const recursiveRefresh = await goToDefinition(index, {
        file,
        line: 10,
        column: lines[9]!.indexOf("refresh") + 1,
      });
      expect(recursiveRefresh.status).toBe("ok");
      if (recursiveRefresh.status === "ok") {
        expect(recursiveRefresh.definition.localName).toBe("refresh");
        expect(recursiveRefresh.definition.range.start.line).toBe(9);
      }

      const recursiveGen = await goToDefinition(index, {
        file,
        line: 13,
        column: lines[12]!.indexOf("gen") + 1,
      });
      expect(recursiveGen.status).toBe("ok");
      if (recursiveGen.status === "ok") {
        expect(recursiveGen.definition.localName).toBe("gen");
        expect(recursiveGen.definition.range.start.line).toBe(12);
      }

      const siblingGen = await goToDefinition(index, {
        file,
        line: 15,
        column: lines[14]!.indexOf("gen") + 1,
      });
      expect(siblingGen.status).toBe("not_found");

      const references = await findReferences(index, {
        file,
        line: 2,
        column: lines[1]!.indexOf("inner") + 1,
      });
      expect(references.status).toBe("ok");
      if (references.status === "ok") {
        expect(
          references.references.map((reference) => reference.range.start.line).sort((left, right) => left - right),
        ).toEqual([2, 3]);
      }

      const apiModule = index.byFile.get(fileIdentityKey(file));
      const exported = apiModule?.exports.flatMap((entry) => ("exportedAs" in entry ? [entry.exportedAs] : [])) ?? [];
      expect(exported).toContain("visible");
      expect(exported).not.toContain("inner");
      expect(exported).not.toContain("refresh");
      expect(exported).not.toContain("gen");

      const selfBindingNames = listSymbols(index, { file })
        .map((symbol) => symbol.name)
        .filter((name) => ["inner", "gen", "refresh", "anonymous", "arrow"].includes(name))
        .sort();
      const ownNames = byEngine("a name for a value", [], ["refresh"]);
      expect(selfBindingNames).toEqual(["anonymous", "arrow", "gen", "inner", "refresh", ...ownNames]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("TypeScript cyclic barrel consumers", () => {
  it("keeps a named alias above a star cycle ahead of a same-named star decoy", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-ts-cyclic-barrel-alias-"));
    const at = (name: string): string => path.join(root, name).replace(/\\/g, "/");
    try {
      const sources = {
        "a.ts": "export * from './b';\n",
        "b.ts": "export * from './a';\nexport * from './def';\n",
        "def.ts": "export function target() { return 1; }\n",
        "facade.ts": "export { target as forwarded } from './a';\nexport * from './decoy';\n",
        "decoy.ts": "export function forwarded() { return 2; }\n",
        "consumer.ts": "import { forwarded } from './facade';\nexport function use() { return forwarded(); }\n",
      };
      for (const [file, source] of Object.entries(sources)) await writeFile(at(file), source, "utf8");
      const index = await createTestIndexFromFiles(
        root,
        ["consumer.ts", "def.ts", "b.ts", "a.ts", "facade.ts", "decoy.ts"].map(at),
      );
      const goto = await goToDefinition(index, {
        file: at("consumer.ts"),
        line: 2,
        column: sources["consumer.ts"].split("\n")[1]!.indexOf("forwarded") + 1,
      });
      expect(goto.status).toBe("ok");
      if (goto.status === "ok") {
        expect(goto.definition.file).toBe(at("def.ts"));
        expect(goto.definition.localName).toBe("target");
      }
      for (const file of ["def.ts", "decoy.ts"]) {
        const references = await findReferences(index, { file: at(file), line: 1, column: 17 });
        expect(references.status).toBe("ok");
        if (references.status !== "ok") throw new Error(`Expected references for ${file}`);
        expect(
          references.references
            .filter((reference) => reference.file === at("consumer.ts"))
            .map((reference) => reference.range.start.line)
            .sort(),
        ).toEqual(file === "def.ts" ? [1, 2] : []);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("TypeScript interface inheritance", () => {
  const relationsOf = (graph: SymbolGraph): string[] =>
    graph.edges
      .filter((edge) => edge.label === "extends" || edge.label === "implements")
      .map((edge) => `${graph.nodes.get(edge.from)?.name}:${edge.label}:${graph.nodes.get(edge.to)?.name}`)
      .sort();

  it("records a list of parents, a class parent, and a generic parent as extends and finds implementers through them", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-ts-interface-inheritance-"));
    try {
      await writeFixtureFiles(root, {
        "all.ts": [
          "export interface A {",
          "  a(): void;",
          "}",
          "export interface B {",
          "  b(): void;",
          "}",
          "export class K {",
          "  k(): void {}",
          "}",
          "export interface C extends A, B, K {}",
          "export interface G<T> {",
          "  g(): T;",
          "}",
          "export interface H extends G<number> {}",
          "export class W implements C {",
          "  a(): void {}",
          "  b(): void {}",
          "  k(): void {}",
          "}",
          "export class V implements H {",
          "  g(): number {",
          "    return 1;",
          "  }",
          "}",
          "",
        ].join("\n"),
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      const graph = await buildSymbolGraphDetailed(index);
      expect(relationsOf(graph)).toEqual([
        "C:extends:A",
        "C:extends:B",
        "C:extends:K",
        "H:extends:G",
        "V:implements:H",
        "W:implements:C",
      ]);
      const implementationsOf = (name: string): string[] => {
        const target = [...graph.nodes.values()].find((node) => node.name === name && node.kind === "type");
        if (!target) throw new Error(`Expected the ${name} interface`);
        const result = findImplementations(index, graph, target.id);
        if (result.status !== "ok") throw new Error(`Expected implementations of ${name}`);
        return result.implementations.map((match) => graph.nodes.get(match.symbolId)?.name ?? "").sort();
      };
      expect(implementationsOf("A")).toEqual(["W"]);
      expect(implementationsOf("B")).toEqual(["W"]);
      expect(implementationsOf("C")).toEqual(["W"]);
      expect(implementationsOf("G")).toEqual(["V"]);
      expect(implementationsOf("H")).toEqual(["V"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("resolves a member a child interface inherits for navigation, references, and call edges alike", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-ts-interface-members-"));
    try {
      const parent = ["export interface Parent {", "  run(): number;", "}", ""];
      const use = [
        'import { Child } from "./child";',
        "",
        "export function f(c: Child): number {",
        "  return c.run();",
        "}",
        "",
      ];
      const files = await writeFixtureFiles(root, {
        "parent.ts": parent.join("\n"),
        "child.ts": ['import { Parent } from "./parent";', "", "export interface Child extends Parent {}", ""].join(
          "\n",
        ),
        "use.ts": use.join("\n"),
        "decoy.ts": ["export class Decoy {", "  run(): number {", "    return 0;", "  }", "}", ""].join("\n"),
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      const graph = await buildSymbolGraphDetailed(index);

      const call = await goToDefinition(index, {
        file: files["use.ts"]!,
        line: 4,
        column: columnOf(use, 4, "run"),
      });
      expect(call.status).toBe("ok");
      if (call.status !== "ok") return;
      expect(call.definition.file).toBe(files["parent.ts"]);
      expect(call.definition.range.start.line).toBe(2);

      const refs = await findReferences(index, {
        file: files["parent.ts"]!,
        line: 2,
        column: columnOf(parent, 2, "run"),
      });
      if (refs.status !== "ok") throw new Error("Expected references to Parent.run");
      expect(refs.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
      expect(
        refs.references.map((reference) => `${path.basename(reference.file)}:${reference.range.start.line}`).sort(),
      ).toEqual(["parent.ts:2", "use.ts:4"]);

      const calls = graph.edges
        .filter((edge) => edge.label === "calls")
        .map((edge) => `${graph.nodes.get(edge.from)?.name}->${path.basename(graph.nodes.get(edge.to)?.file ?? "")}`);
      expect(calls).toEqual(["f->parent.ts"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("records TypeScript generic superclass and callable field edges without targeting same-name decoys", async () => {
    await withBatch3Fixture("cg-ts-member-call-edges-", TYPESCRIPT_MEMBER_CALL_SOURCES, async ({ root, files }) => {
      const index = await buildProjectIndex(root, { cache: "off", threads: 1 });
      const graph = await buildSymbolGraphDetailed(index);
      expect(relationsOf(graph)).toEqual([
        "Child:extends:Base",
        "Child:implements:Ready",
        "Concrete:implements:Router",
      ]);
      for (const { use, target } of TYPESCRIPT_MEMBER_CALL_CASES) {
        const module = index.byFile.get(fileIdentityKey(files[target.file]!));
        const declaration = module?.locals.find(
          (def) => def.localName === target.token && def.range.start.line === target.line,
        );
        if (!declaration) throw new Error(`Expected the declaration at ${target.file}:${target.line}`);
        const named = graph.edges
          .filter(
            (edge) =>
              edge.label === "calls" && edge.site?.file === files[use.file] && edge.site?.range.start.line === use.line,
          )
          .map((edge) => edge.to);
        const contexts = (graph.callerContextCalls ?? [])
          .filter((edge) => edge.origin.file === files[use.file] && edge.range.start.line === use.line)
          .map((edge) => edge.to);
        const isMethod = !declaration.kind.includes("variable");
        const called = isMethod || byEngine("a call through a property", true, false) ? [defNodeId(declaration)] : [];
        expect(contexts).toEqual(use.line === 10 ? called : []);
        expect(named).toEqual(use.line === 10 ? [] : called);
      }
    });
  });

  it("keeps a qualified type argument in a heritage clause from making the inherited members' references partial", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-ts-heritage-type-argument-"));
    try {
      const base = ["export class Gen<T> {", "  run(): void {}", "}", ""];
      const files = await writeFixtureFiles(root, {
        "contracts.ts": "export interface Opts {}\n",
        "base.ts": base.join("\n"),
        "use.ts": [
          'import * as ns from "./contracts";',
          'import { Gen } from "./base";',
          "export class Widget extends Gen<ns.Opts> {}",
          "export function f(w: Widget): void {",
          "  w.run();",
          "}",
          "",
        ].join("\n"),
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      // `ns.Opts` is a type argument: it never decides which base the clause names, so `Gen` stays proven.
      const refs = await findReferences(index, { file: files["base.ts"]!, line: 2, column: columnOf(base, 2, "run") });
      if (refs.status !== "ok") throw new Error("Expected references to Gen.run");
      expect(refs.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
      expect(
        refs.references.map((reference) => `${path.basename(reference.file)}:${reference.range.start.line}`).sort(),
      ).toEqual(["base.ts:2", "use.ts:5"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("never reports an interface that extends an abstract class as an implementation of it", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-ts-interface-extends-class-"));
    try {
      await writeFixtureFiles(root, {
        "all.ts": [
          "export abstract class Abs {",
          "  abstract go(): void;",
          "}",
          "export class Impl extends Abs {",
          "  go(): void {}",
          "}",
          "export interface IAbs extends Abs {}",
          "export class ViaInterface implements IAbs {",
          "  go(): void {}",
          "}",
          "",
        ].join("\n"),
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      const graph = await buildSymbolGraphDetailed(index);
      expect(relationsOf(graph)).toEqual(["IAbs:extends:Abs", "Impl:extends:Abs", "ViaInterface:implements:IAbs"]);
      const target = [...graph.nodes.values()].find((node) => node.name === "Abs" && node.kind === "class");
      if (!target) throw new Error("Expected the Abs class");
      const result = findImplementations(index, graph, target.id);
      if (result.status !== "ok") throw new Error("Expected implementations of Abs");
      // The interface is no subclass, and the class implementing it is not one either.
      expect(result.implementations.map((match) => graph.nodes.get(match.symbolId)?.name)).toEqual(["Impl"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
describeTypeParameterReceiverRows("ts", "TypeScript type parameter beside a same-named class");
