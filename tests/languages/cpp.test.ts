import fs from "node:fs/promises";
import { describeTypeParameterReceiverRows } from "../helpers/type-parameter-receiver-fixture.js";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createAgentSession, type AgentProjectSnapshot } from "../../src/agent/session.js";
import { previewRenameInSnapshot } from "../../src/agent/rename-preview.js";
import { listCandidateTestFiles } from "../../src/impact/context.js";
import { collectImpactContext } from "../../src/impact/index.js";
import { normalizePath } from "../../src/util/paths.js";
import { runLanguageTests } from "./runner.js";
import type { LanguageTestDefinition } from "./types.js";
import { expectUnicodeSymbolRangeIdentity } from "./unicode-symbol-range.js";
import { C_SUPPORT, CPP_SUPPORT, supportForFile, supportForFileWithSource } from "../../src/languages.js";
import { defNodeId } from "../../src/graphs/symbol-graph.js";
import { parseSyntaxTree, runQuery } from "@lzehrung/codegraph-native";
import { clearMemoryCache, closeDiskCacheDatabase } from "../../src/indexer/build-cache.js";
import { cppSelectCallableBinding } from "../../src/indexer/cpp-callables.js";
import { collectLocalsAndExportsFromSource } from "../../src/indexer.js";
import { ProjectedSyntaxTree } from "../../src/native/projected-tree.js";
import { getNativeQueryExecution, getNativeSyntaxTreeExecution } from "../../src/native/tree-sitter-native.js";
import type { LanguageSupport } from "../../src/languages.js";
import { byEngine, useTypeScriptEngine } from "../helpers/engine.js";
import {
  eachIndexMode,
  expectGoto,
  expectReferences,
  placeOf,
  withBatch3Fixture,
  type Place,
} from "../helpers/csharp-java-batch3-fixture.js";
import {
  coldSnapshot,
  detailedEdges,
  probeAnswers,
  snapshotOf,
  WARM_BUILDS,
  type Site,
} from "../helpers/warm-builds.js";
import {
  buildProjectIndex,
  type BuildReport,
  type ProjectIndex,
  buildProjectIndexIncremental,
  buildScopeIndexFromSource,
  buildSymbolGraph,
  buildSymbolGraphDetailed,
  findReferences,
  goToDefinition,
  goToDefinitionById,
  listSymbols,
  queryWorkspaceSymbols,
  queryTypeHierarchy,
  symbolId,
} from "../../src/index.js";
import { createTestIndexFromFiles } from "../test-utils.js";
import { fileIdentityKey } from "../../src/util/paths.js";

function collectCppNames(file: string, source: string, support: LanguageSupport = CPP_SUPPORT) {
  const nativeQueries = getNativeQueryExecution(source, support).results;
  const module = collectLocalsAndExportsFromSource(file, source, support, [], { nativeQueries });
  return {
    exports: module.exports.flatMap((entry) => (entry.type === "local" ? [entry.exportedAs] : [])),
    locals: module.locals.map((entry) => entry.localName),
  };
}

const moduleSelfImport = {
  from: "module-import.cpp",
  to: { type: "file", path: "module-import.cpp" },
} as const;

const definition: LanguageTestDefinition = {
  id: "cpp",
  samples: [
    {
      name: "chunks C++ structures",
      sourceFile: "cpp.sample.cpp",
      exactChunks: [
        { type: "misc", kind: "code", startLine: 1, endLine: 2 },
        { type: "namespace", kind: "module", name: "demo", startLine: 3, endLine: 18 },
        { type: "class", kind: "class", name: "MyClass", startLine: 4, endLine: 8 },
        // A function defined in a class is a method; one at file level stays a function.
        { type: "function", kind: "method", name: "method", startLine: 6, endLine: 8 },
        { type: "struct", kind: "struct", name: "MyStruct", startLine: 9, endLine: 12 },
        { type: "enum", kind: "enum", name: "MyMode", startLine: 13, endLine: 18 },
        { type: "misc", kind: "code", startLine: 19, endLine: 19 },
        { type: "function", kind: "function", name: "add", startLine: 20, endLine: 22 },
      ],
    },
  ],
  parity: {
    sampleDir: "cpp",
    absentDependencyGraph: byEngine("a C++ module that imports itself", [], [moduleSelfImport]),
    exact: {
      dependencyGraph: [
        {
          from: "main.cpp",
          to: { type: "file", path: "helpers.hpp" },
        },
        {
          from: "main.cpp",
          to: { type: "file", path: "utils.hpp" },
        },
        {
          from: "namespace-usage.cpp",
          to: { type: "file", path: "namespaces.hpp" },
        },
        ...byEngine("a C++ module that imports itself", [moduleSelfImport], []),
      ],
      symbols: [
        {
          file: "advanced.hpp",
          symbols: [
            { name: "demo", kind: "class" },
            { name: "Mode", kind: "type" },
            { name: "Fast", kind: "variable" },
            { name: "Slow", kind: "variable" },
            { name: "Count", kind: "type" },
            { name: "Engine", kind: "class" },
            { name: "run", kind: "function" },
            { name: "combine", kind: "function" },
            { name: "left", kind: "variable" },
            { name: "right", kind: "variable" },
          ],
        },
        {
          file: "namespaces.hpp",
          symbols: [
            { name: "toolkit", kind: "class" },
            { name: "Widget", kind: "class" },
            { name: "buildWidget", kind: "function" },
            { name: "aliases", kind: "class" },
            { name: "sizing", kind: "class" },
            { name: "model", kind: "class" },
            { name: "v1", kind: "class" },
            { name: "Node", kind: "class" },
            { name: "measure", kind: "function" },
            { name: "decoy", kind: "class" },
            { name: "Node", kind: "class" },
            { name: "measure", kind: "function" },
          ],
        },
        {
          file: "templates.hpp",
          symbols: [
            { name: "Holder", kind: "class" },
            { name: "Holder", kind: "function" },
            { name: "value", kind: "variable" },
            { name: "get", kind: "function" },
            { name: "value_", kind: "variable" },
            { name: "compute", kind: "function" },
            { name: "value", kind: "variable" },
            { name: "compute", kind: "function" },
            { name: "value", kind: "variable" },
          ],
        },
      ],
      references: [
        {
          name: "find references for Widget includes namespace alias usage",
          file: "namespaces.hpp",
          line: 4,
          column: 7,
          references: [
            { file: "namespaces.hpp", line: 4 },
            { file: "namespaces.hpp", line: 12 },
            { file: "namespace-usage.cpp", line: 4 },
          ],
        },
      ],
    },
    goToDefinition: [
      {
        name: "go to definition resolves namespace-qualified Widget alias target",
        file: "namespace-usage.cpp",
        line: 4,
        column: 12,
        expectedDefinition: { file: "namespaces.hpp", line: 4 },
      },
    ],
  },
};

runLanguageTests(definition);

it("does not index a directive operand as the name of a recovered C++ class", async () => {
  await withBatch3Fixture(
    "cg-cpp-conditional-base-",
    {
      "types.hpp": [
        "namespace detail {",
        "struct Base { int value; };",
        "template<typename T>",
        "struct Stream",
        "#ifndef NO_STREAM",
        "    : Base",
        "#else",
        "    : T",
        "#endif",
        "{};",
        "}",
        "namespace unrelated { struct NO_STREAM { int value; }; }",
      ].join("\n"),
      "use.cpp": '#include "types.hpp"\ndetail::Stream<int> stream;\nunrelated::NO_STREAM decoy;\n',
    },
    async (fixture) => {
      const index = await buildProjectIndex(fixture.root, { cache: "off" });
      const header = fixture.files["types.hpp"]!;
      const module = index.byFile.get(fileIdentityKey(header))!;
      const operandDefinitions = module.locals.filter((def) => def.localName === "NO_STREAM");
      expect(operandDefinitions.map((def) => def.range.start.line)).toEqual([12]);
      const exports = module.exports.flatMap((entry) => (entry.type === "local" ? [entry.exportedAs] : []));
      expect(exports).toContain("unrelated::NO_STREAM");
      expect(exports).not.toContain("detail::NO_STREAM");
      const scope = buildScopeIndexFromSource(header, fixture.sources["types.hpp"]!, CPP_SUPPORT);
      expect(
        scope.all.filter((binding) => binding.name === "NO_STREAM").map((binding) => binding.def?.start.line),
      ).toEqual([12]);
      await expectGoto(fixture, index, { file: "use.cpp", line: 2, token: "Stream" }, "not_found");
      await expectGoto(
        fixture,
        index,
        { file: "use.cpp", line: 3, token: "NO_STREAM" },
        { file: "types.hpp", line: 12, token: "NO_STREAM" },
      );
    },
  );
});

describe("C++ class macro limits", () => {
  const forward = "#define API\nclass API W;\nW* make();\n";
  const definition = "class API W { public: W() {} int a; };\n";
  const caller = "int get() { return make()->a; }\n";

  it.each<{
    label: string;
    sources: Record<string, string>;
    forwardFile: string;
    definitionFile: string;
    definitionLine: number;
  }>([
    {
      label: "in one file",
      sources: { "limit.cpp": forward + definition + caller },
      forwardFile: "limit.cpp",
      definitionFile: "limit.cpp",
      definitionLine: 4,
    },
    {
      label: "when the forward declaration includes the definition",
      sources: {
        "forward.hpp": forward + '#include "type.hpp"\n',
        "type.hpp": definition,
        "use.cpp": '#include "forward.hpp"\n' + caller,
      },
      forwardFile: "forward.hpp",
      definitionFile: "type.hpp",
      definitionLine: 1,
    },
    {
      label: "when the definition includes the forward declaration",
      sources: {
        "forward.hpp": forward,
        "type.hpp": '#include "forward.hpp"\n' + definition,
        "use.cpp": '#include "type.hpp"\n' + caller,
      },
      forwardFile: "forward.hpp",
      definitionFile: "type.hpp",
      definitionLine: 2,
    },
  ])("does not offer a safe independent rename $label", async (testCase) => {
    useTypeScriptEngine("a C or C++ name beside a macro");
    const { sources, forwardFile, definitionFile, definitionLine } = testCase;
    await withBatch3Fixture("cg-cpp-forward-class-api-", sources, async (fixture) => {
      const snapshot = await coldSnapshot(fixture.root);
      const forwardDecl = { file: forwardFile, line: 2, token: "W" };
      const typeDecl = { file: definitionFile, line: definitionLine, token: "W" };
      const typeUse = { file: forwardFile, line: 3, token: "W" };
      await expectGoto(fixture, snapshot.index, typeUse, forwardDecl);
      for (const site of [forwardDecl, typeDecl, typeUse]) {
        const request = { file: fixture.files[site.file]!, ...placeOf(sources, site) };
        const result = await goToDefinition(snapshot.index, request);
        if (result.status !== "ok") throw new Error(`Expected a declaration at ${site.file}:${site.line}`);
        const refs = await findReferences(snapshot.index, request);
        if (refs.status !== "ok") throw new Error(`Expected references at ${site.file}:${site.line}`);
        expect(refs.referenceCoverage.reasons).toContain("strategy_unavailable");
        expect(refs.referenceCoverage.state).toBe("partial");
        const rename = await previewRenameInSnapshot(snapshot, {
          root: fixture.root,
          handle: symbolId(result.definition),
          newName: "Renamed",
        });
        expect(rename.safe).toBe(false);
      }
    });
  });

  it("keeps the empty macro class's declarator answer without editing the macro", async () => {
    const file = "empty.cpp";
    const source = "#define API\nclass API Tag {};\nTag* make();\n";
    await withBatch3Fixture("cg-cpp-empty-class-api-", { [file]: source }, async (fixture) => {
      const snapshot = await coldSnapshot(fixture.root);
      const declaration = { file, line: 2, token: "Tag" };
      const usage = { file, line: 3, token: "Tag" };
      await expectGoto(fixture, snapshot.index, usage, declaration);
      const result = await goToDefinition(snapshot.index, {
        file: fixture.files[file]!,
        ...placeOf(fixture.sources, usage),
      });
      if (result.status !== "ok") throw new Error("Expected the empty declaration's name");
      // The older reader takes the empty braces for an initializer; the empty macro leaves a class declaration.
      expect(result.definition.kind).toBe(byEngine("a C++ class declaration with an empty macro", "variable", "class"));
      const rename = await previewRenameInSnapshot(snapshot, {
        root: fixture.root,
        handle: symbolId(result.definition),
        newName: "NewTag",
      });
      expect(rename.safe).toBe(true);
      expect(rename.edits.map((edit) => [edit.range.start.line, edit.oldText, edit.newText])).toEqual([
        [2, "Tag", "NewTag"],
        [3, "Tag", "NewTag"],
      ]);
    });
  });

  it("keeps ordinary declarations and an unrelated same-named class independent", async () => {
    useTypeScriptEngine("a C or C++ name beside a macro");
    const file = "plain.cpp";
    await withBatch3Fixture(
      "cg-cpp-forward-decoy-",
      {
        [file]: [
          "struct stat { int value; };",
          "struct stat stat;",
          "auto address() { return &stat; }",
          "struct foo { int value; };",
          "struct foo bar;",
          "auto read() { return &bar; }",
          "class A { int value; };",
          "class A b;",
          "auto readB() { return &b; }",
          "namespace protos {",
          "struct A { int value; };",
          "struct A f();",
          "auto readF() { return &f; }",
          "}",
          "",
        ].join("\n"),
        "unrelated.hpp": "class bar { int value; };\nnamespace unrelated { int b; int f(); }\n",
        "forward.hpp": forward,
        "disconnected.hpp": "class W { int a; };\n",
      },
      async (fixture) => {
        const snapshot = await coldSnapshot(fixture.root);
        for (const [token, line] of [
          ["stat", 2],
          ["bar", 5],
          ["b", 8],
          ["f", 12],
        ] as const) {
          const declaration = { file, line, token, nth: token === "stat" ? 2 : 1 };
          const use = { file, line: line + 1, token };
          await expectGoto(fixture, snapshot.index, use, declaration);
          await expectReferences(fixture, snapshot.index, declaration, [declaration, use], "complete");
          const at = placeOf(fixture.sources, declaration);
          const rename = await previewRenameInSnapshot(snapshot, {
            root: fixture.root,
            handle: `${file}:${at.line}:${at.column}`,
            newName: "renamed",
          });
          expect(rename.safe).toBe(true);
          expect(rename.edits.map((edit) => [edit.file, edit.range.start.line])).toEqual([
            [file, line],
            [file, line + 1],
          ]);
        }
        for (const site of [
          { file: "forward.hpp", line: 2, token: "W" },
          { file: "disconnected.hpp", line: 1, token: "W" },
        ]) {
          const at = placeOf(fixture.sources, site);
          const rename = await previewRenameInSnapshot(snapshot, {
            root: fixture.root,
            handle: `${site.file}:${at.line}:${at.column}`,
            newName: "Renamed",
          });
          expect(rename.safe).toBe(true);
          expect(rename.edits.map((edit) => edit.file)).toEqual(
            site.file === "forward.hpp" ? ["forward.hpp", "forward.hpp"] : ["disconnected.hpp"],
          );
        }
      },
    );
  });

  it("rechecks forward declaration uncertainty after edits and a disk reopen", async () => {
    useTypeScriptEngine("a C or C++ name beside a macro");
    const file = "type.cpp";
    const original = "#define API\nclass API W { public: int a; };\nint get(W& w) { return w.a; }\n";
    const withForward = original.replace("class API W", "class API W;\nclass API W");
    const options = { cacheLocation: "project", threads: 1, logLevel: "silent" } as const;
    await withBatch3Fixture("cg-cpp-forward-cache-", { [file]: original }, async ({ root, files }) => {
      const probe = (line: number) => ({
        uses: [{ file, line: line + 1, token: "W" }],
        declarations: [{ file, line, token: "W" }],
        rename: true,
      });
      try {
        for (const cache of ["memory", "disk"] as const) {
          await buildProjectIndexIncremental(root, { ...options, cache });
          for (const [source, line, coverage] of [
            [withForward, 3, "partial"],
            [original, 2, "complete"],
          ] as const) {
            await fs.writeFile(files[file]!, source);
            const cold = await probeAnswers(root, await coldSnapshot(root, options), probe(line));
            expect(cold.references[0]).toMatchObject({ coverage });
            expect(cold.renames[0]).toMatchObject({ safe: coverage === "complete" });
            const warm = await buildProjectIndexIncremental(root, { ...options, cache });
            expect(await probeAnswers(root, await snapshotOf(root, warm), probe(line))).toEqual(cold);
            if (cache === "disk") {
              closeDiskCacheDatabase(root, options);
              clearMemoryCache();
              const report: BuildReport = { timings: {} };
              const reopened = await buildProjectIndexIncremental(root, { ...options, cache, report });
              expect(report.files).toMatchObject({ cached: 1 });
              expect(await probeAnswers(root, await snapshotOf(root, reopened), probe(line))).toEqual(cold);
            }
          }
        }
      } finally {
        closeDiskCacheDatabase(root, options);
      }
    });
  });
});

it("keeps a static forward declaration's callable identity on its definition and out of other files", async () => {
  useTypeScriptEngine("a C or C++ function that several files declare");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cg-cpp-linkage-completion-"));
  const own = normalizePath(path.join(root, "own.cpp"));
  const decoy = normalizePath(path.join(root, "decoy.cpp"));
  try {
    await fs.writeFile(
      own,
      "static int run(int);\nint run(int value) { return value; }\nint use() { return run(1); }\n",
    );
    await fs.writeFile(decoy, "static int run(int value) { return value + 1; }\n");
    const index = await buildProjectIndex(root, { cache: "off" });
    const ownRun = index.byFile.get(fileIdentityKey(own))?.locals.filter((local) => local.localName === "run") ?? [];
    expect(ownRun).toHaveLength(2);
    expect(ownRun[0]?.callable?.key).toBe(ownRun[1]?.callable?.key);
    const otherRun = index.byFile.get(fileIdentityKey(decoy))?.locals.find((local) => local.localName === "run");
    expect(otherRun?.callable?.key).not.toBe(ownRun[0]?.callable?.key);
    const result = await goToDefinition(index, { file: own, line: 3, column: 20 });
    expect(result.status).toBe("ok");
    if (result.status !== "ok") throw new Error("Expected the file-local callable");
    expect(fileIdentityKey(result.definition.file)).toBe(fileIdentityKey(own));
    const refs = await findReferences(index, { file: own, line: 2, column: 5 });
    expect(refs.status).toBe("ok");
    if (refs.status !== "ok") throw new Error("Expected references to the file-local callable");
    expect(
      refs.references.some(
        (reference) => fileIdentityKey(reference.file) === fileIdentityKey(own) && reference.range.start.line === 3,
      ),
    ).toBe(true);
    expect(refs.references.some((reference) => fileIdentityKey(reference.file) === fileIdentityKey(decoy))).toBe(false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

describe("C++ language boundaries", () => {
  it("identifies .h headers with C++ syntax", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cg-cpp-header-language-"));
    const cppHeader = path.join(root, "widget.h");
    const cHeader = path.join(root, "widget_c.h");
    const commentHeader = path.join(root, "comment.h");
    const usingHeader = path.join(root, "using.h");
    try {
      await fs.writeFile(cppHeader, "namespace widgets { class Widget {}; }\n", "utf8");
      await fs.writeFile(cHeader, "struct Widget { int value; };\n", "utf8");
      await fs.writeFile(
        commentHeader,
        "/* This is a template for the audio driver. */ struct S { int x; };\n",
        "utf8",
      );
      await fs.writeFile(usingHeader, "using Foo = int;\n", "utf8");

      expect(supportForFile(cppHeader)).toBe(CPP_SUPPORT);
      expect(supportForFile(cHeader)).toBe(C_SUPPORT);
      expect(supportForFile(commentHeader)).toBe(C_SUPPORT);
      expect(supportForFile(usingHeader)).toBe(CPP_SUPPORT);
      expect(supportForFileWithSource("qualified.h", "void Widget::bar();\n")).toBe(CPP_SUPPORT);
      expect(supportForFileWithSource("constexpr.h", "constexpr int k = 1;\n")).toBe(CPP_SUPPORT);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("indexes C++20 module declarations without exporting the module keyword", () => {
    const source = "export module foo;\nimport foo;\n";
    const tree = parseSyntaxTree(source, "cpp");
    // The interned kind table is exactly the set of node kinds the projection produced.
    expect(tree.kinds).toContain("module_declaration");
    expect(tree.kinds).toContain("import_declaration");

    const exports = runQuery(source, "cpp", CPP_SUPPORT.queries.exports);
    const names = exports.matches.flatMap((match) =>
      match.captures.filter((capture) => capture.name === "name").map((capture) => capture.text),
    );
    expect(names).toContain("foo");
    expect(names).not.toContain("module");
  });
});

describe("C++ native queries", () => {
  it("captures qualified and in-class members and the module name without keyword tokens", () => {
    const source = `
      #define FOO(x) (x)
      namespace outer::inner {}
      union U { int value; };
      class A { void f(); ~A(); A& operator+=(const A&); };
      void A::f() {}
      A::~A() {}
      A& A::operator+=(const A&) { return *this; }
      export module foo;
      import std;
      void g() { int sum = 0; }
    `;
    const names = collectCppNames("probe.cpp", source);

    expect(names.exports).toEqual(
      expect.arrayContaining(["FOO", "outer", "outer::inner", "U", "A::f", "A::~A", "A::operator+=", "foo"]),
    );
    expect(names.exports).not.toContain("module");
    expect(names.exports).not.toContain("std");
    expect(names.exports).not.toContain("sum");
    expect(names.locals).toEqual(expect.arrayContaining(["sum"]));
  });
  it("exports file-scope declarations without leaking function-local types or static variables", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cg-cpp-static-storage-"));
    const file = path.join(root, "exports.cpp");
    const source = [
      "static int helper;",
      "int static_count = 1;",
      "int ready() { static int once = 0; class Local {}; enum Hidden { Secret }; return once; }",
      "namespace tools { int scoped_run(); }",
      "void local_alias() { using tools::scoped_run; }",
    ].join("\n");
    try {
      await fs.writeFile(file, source, "utf8");
      const index = await createTestIndexFromFiles(root, [file]);
      const module = index.byFile.get(fileIdentityKey(file));
      const exportedNames = module?.exports.flatMap((entry) => (entry.type === "local" ? [entry.exportedAs] : []));

      expect(exportedNames?.sort()).toEqual(["local_alias", "ready", "static_count", "tools", "tools::scoped_run"]);
      expect(module?.locals.map((entry) => entry.localName)).toEqual(
        expect.arrayContaining(["Local", "Hidden", "Secret"]),
      );
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("exports class and struct types while hiding file-scope static functions and in-class members", () => {
    const names = collectCppNames(
      "probe.cpp",
      [
        "static int helper() { return 0; }",
        "int visible() { return 1; }",
        "class Foo { public: static int member; static int method(); };",
        "struct Bar { static int field; };",
      ].join("\n"),
    );

    expect(names.exports).toEqual(expect.arrayContaining(["visible", "Foo", "Bar"]));
    expect(names.exports).not.toContain("helper");
    expect(names.exports).not.toContain("method");
    expect(names.exports).not.toContain("member");
    expect(names.exports).not.toContain("field");
    expect(names.locals).toEqual(
      expect.arrayContaining(["helper", "visible", "Foo", "member", "method", "Bar", "field"]),
    );
  });

  it("exports namespace, nested-namespace, and template declarations without leaking function-local names", () => {
    const namespaced = collectCppNames(
      "probe.cpp",
      [
        "namespace api {",
        "void nsDefined() {}",
        "void nsPrototype();",
        "int nsCounter;",
        "struct NsPair { int a; };",
        "class Widget { public: void method(); };",
        "static int hiddenHelper;",
        "namespace inner { void nestedFn(); }",
        "}",
        "namespace outer::leaf { void nestedFn17(); }",
        "template <class T> void tmplPrototype(T value);",
        "template <class T> void tmplDefined(T value) {}",
        "namespace api { template <class T> void nsTmpl(T value) {} }",
        "void container() { class Local { public: void hidden() {} }; enum Flags { HiddenFlag }; }",
      ].join("\n"),
    );

    expect(namespaced.exports).toEqual(
      expect.arrayContaining([
        "api",
        "api::nsDefined",
        "api::nsPrototype",
        "api::nsCounter",
        "api::NsPair",
        "api::Widget",
        "api::inner::nestedFn",
        "outer",
        "outer::leaf",
        "outer::leaf::nestedFn17",
        "tmplPrototype",
        "tmplDefined",
        "api::nsTmpl",
        "container",
      ]),
    );
    expect(
      namespaced.exports.filter((name) => ["nsDefined", "nsPrototype", "nestedFn", "nestedFn17"].includes(name)),
    ).toEqual([]);
    expect(namespaced.exports).not.toContain("method");
    expect(namespaced.exports).not.toContain("hiddenHelper");
    expect(namespaced.exports).not.toContain("Local");
    expect(namespaced.exports).not.toContain("hidden");
    expect(namespaced.exports).not.toContain("Flags");
    expect(namespaced.exports).not.toContain("HiddenFlag");

    expect(namespaced.locals).toEqual(
      expect.arrayContaining([
        "nsDefined",
        "nsPrototype",
        "nestedFn",
        "nestedFn17",
        "tmplPrototype",
        "tmplDefined",
        "nsTmpl",
        "Local",
        "hidden",
        "Flags",
        "HiddenFlag",
      ]),
    );

    const functionLocal = collectCppNames(
      "probe.cpp",
      "void outer() { class Local { public: void hidden() {} }; enum Flags { HiddenFlag }; }",
    );
    expect(functionLocal.exports).toEqual(["outer"]);
    expect(functionLocal.locals).toEqual(expect.arrayContaining(["outer", "Local", "hidden", "Flags", "HiddenFlag"]));
    expect(functionLocal.exports).not.toContain("Local");
    expect(functionLocal.exports).not.toContain("hidden");
    expect(functionLocal.exports).not.toContain("Flags");
    expect(functionLocal.exports).not.toContain("HiddenFlag");
  });

  it("exports include-guarded declarations", () => {
    const source = "struct Pair { int a; };\nenum Mode { ON };\n#ifndef GUARD_H\nint guarded;\n#endif";
    const names = collectCppNames("probe.hpp", source);

    expect(names.exports).toEqual(expect.arrayContaining(["Pair", "Mode", "ON", "guarded"]));
    expect(names.exports.filter((name) => name === "guarded")).toEqual(["guarded"]);
    expect(names.locals).toEqual(expect.arrayContaining(["Pair", "Mode", "ON", "guarded"]));
    expect(names.exports).not.toContain("a");
  });

  it("exports a C++ enum name once", () => {
    const names = collectCppNames("probe.hpp", "enum Mode { ON };");

    expect(names.exports.filter((name) => name === "Mode")).toEqual(["Mode"]);
    expect(names.exports).toEqual(expect.arrayContaining(["Mode", "ON"]));
    expect(names.locals).toEqual(expect.arrayContaining(["Mode", "ON"]));
  });

  it("keeps in-class members local while types, free functions, and out-of-line definitions stay exported", () => {
    const inClass = collectCppNames(
      "widget.cpp",
      ["class Widget { int field_; void method(); };", "void ready() { return; }", "struct Point { int x; };"].join(
        "\n",
      ),
    );
    expect(inClass.exports.sort()).toEqual(["Point", "Widget", "ready"]);
    expect(inClass.exports).not.toContain("field_");
    expect(inClass.exports).not.toContain("method");
    expect(inClass.exports).not.toContain("x");
    expect(inClass.locals).toEqual(expect.arrayContaining(["Widget", "field_", "method", "ready", "Point", "x"]));

    const namespaced = collectCppNames(
      "probe.cpp",
      [
        "namespace api { void nsFn(); class Widget { void method(); }; }",
        "template <class T> class Holder { void get(); };",
        "template <class T> void compute(T value) {}",
        "struct Outer { struct Inner { int x; }; };",
      ].join("\n"),
    );
    expect(namespaced.exports).toEqual(
      expect.arrayContaining(["api", "api::nsFn", "api::Widget", "Holder", "compute", "Outer"]),
    );
    expect(namespaced.exports).not.toContain("method");
    expect(namespaced.exports).not.toContain("get");
    expect(namespaced.exports).not.toContain("Inner");
    expect(namespaced.exports).not.toContain("x");
    expect(namespaced.locals).toEqual(expect.arrayContaining(["method", "get", "Inner", "x"]));

    const outlined = collectCppNames("probe.cpp", "class Widget { void method(); };\nvoid Widget::method() {}\n");
    expect(outlined.exports).toEqual(expect.arrayContaining(["Widget", "Widget::method"]));
    expect(outlined.locals).toEqual(expect.arrayContaining(["Widget", "method"]));
  });
});

describe("C++ classification and same-file navigation", () => {
  it("does not confuse an included overload declaration with a same-span call in another file", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cg-cpp-cross-file-callable-"));
    const header = path.join(root, "api.hpp");
    const file = path.join(root, "use.cpp");
    const callLine = "int caller() { return pick(1); }";
    const useBase = [`#include "api.hpp"`, callLine, ""].join("\n");
    const headerPrefix = " ".repeat(useBase.indexOf("pick") - "int ".length);
    const headerSource = [`${headerPrefix}int pick(int, int);`, "int pick(int);", ""].join("\n");
    const useSource = useBase.padEnd(headerSource.length, " ");
    const callOffset = useSource.indexOf("pick");
    expect(callOffset).toBe(headerSource.indexOf("pick"));
    expect(useSource.length).toBe(headerSource.length);
    try {
      await fs.writeFile(header, headerSource, "utf8");
      await fs.writeFile(file, useSource, "utf8");
      const bindings = buildScopeIndexFromSource(header, headerSource, CPP_SUPPORT).all.filter(
        (binding) => binding.kind === "function" && binding.name === "pick",
      );
      const parsed = getNativeSyntaxTreeExecution(useSource, CPP_SUPPORT);
      if (!parsed.tree) throw new Error("Expected a native C++ syntax tree");
      const call = new ProjectedSyntaxTree(useSource, parsed.tree).rootNode.descendantForIndex(
        callOffset,
        callOffset + "pick".length,
      );
      expect(call.text).toBe("pick");
      expect(cppSelectCallableBinding(bindings, call, useSource, file, header)?.def?.start.line).toBe(2);

      const index = await createTestIndexFromFiles(root, [header, file]);
      const navigation = await goToDefinition(index, { file, line: 2, column: callLine.indexOf("pick") + 1 });
      expect(navigation.status).toBe("ok");
      if (navigation.status !== "ok") throw new Error("Expected the one-argument overload");
      expect(navigation.definition.range.start.line).toBe(2);
      expect(fileIdentityKey(navigation.definition.file)).toBe(fileIdentityKey(header));
      const references = await findReferences(index, { file: header, line: 2, column: 5 });
      expect(references.status).toBe("ok");
      if (references.status === "ok") {
        expect(references.references.map((ref) => [fileIdentityKey(ref.file), ref.range.start.line])).toEqual([
          [fileIdentityKey(header), 2],
          [fileIdentityKey(file), 2],
        ]);
      }
      const otherReferences = await findReferences(index, { file: header, line: 1, column: headerPrefix.length + 5 });
      expect(otherReferences.status).toBe("ok");
      if (otherReferences.status === "ok") {
        expect(otherReferences.references.map((ref) => [fileIdentityKey(ref.file), ref.range.start.line])).toEqual([
          [fileIdentityKey(header), 1],
        ]);
      }
      const graph = await buildSymbolGraphDetailed(index);
      expect(
        graph.edges
          .filter((edge) => edge.label === "calls" && graph.nodes.get(edge.from)?.name === "caller")
          .map((edge) => edge.to),
      ).toEqual([defNodeId(navigation.definition)]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps callable identity consistent across navigation, references, and calls", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cg-cpp-callable-identity-"));
    const file = path.join(root, "probe.cpp");
    const lines = [
      "int pointer(int*);",
      "int pointer(int* value) { return 1; }",
      "int use_pointer() { return pointer(nullptr); }",
      "int reference(int& value);",
      "int reference(int&& value);",
      "int use_reference(int& value) { return reference(value); }",
      "namespace tools { int run(); int run() { return 1; } }",
      "namespace alias { using tools::run; }",
      "int via_alias() { return alias::run(); }",
    ];
    try {
      await fs.writeFile(file, lines.join("\n"), "utf8");
      const index = await createTestIndexFromFiles(root, [file]);
      const pointer = await goToDefinition(index, {
        file,
        line: 3,
        column: lines[2]!.lastIndexOf("pointer") + 1,
      });
      expect(pointer.status).toBe("ok");
      if (pointer.status !== "ok") throw new Error("Expected the pointer function definition");
      expect(pointer.definition.range.start.line).toBe(2);
      for (const [line, expectedLines] of [
        [1, [1, 2, 3]],
        [4, [4]],
        [5, [5]],
      ] as const) {
        const refs = await findReferences(index, { file, line, column: 5 });
        expect(refs.status).toBe("ok");
        if (refs.status !== "ok") throw new Error("Expected C++ declaration references");
        expect(refs.references.map((reference) => reference.range.start.line)).toEqual(expectedLines);
      }
      const alias = await goToDefinition(index, { file, line: 9, column: lines[8]!.indexOf("run") + 1 });
      expect(alias.status).toBe("ok");
      if (alias.status !== "ok") throw new Error("Expected the aliased callable definition");
      expect(alias.definition.range.start.line).toBe(7);
      const graph = await buildSymbolGraphDetailed(index);
      const nodes = [...graph.nodes.values()];
      expect(nodes.filter((node) => node.name === "pointer")).toHaveLength(1);
      expect(nodes.filter((node) => node.name === "reference")).toHaveLength(2);
      expect(
        graph.edges
          .filter((edge) => edge.label === "calls")
          .map((edge) => [graph.nodes.get(edge.from)?.name, graph.nodes.get(edge.to)?.name]),
      ).toEqual([
        ["use_pointer", "pointer"],
        ["via_alias", "run"],
      ]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
  it("keeps internal-linkage callable keys file-local and external declarations equivalent", async () => {
    useTypeScriptEngine("callable keys of C and C++");
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cg-cpp-internal-keys-"));
    const movedRoot = `${root}-moved`;
    const sources = {
      "api.hpp": "int run();\n",
      "a.cpp": [
        '#include "api.hpp"',
        "int run() { return 1; }",
        "static int local() { return 2; }",
        "namespace { int hidden() { return 3; } }",
        "namespace tools { namespace { int nested() { return 4; } } }",
        "namespace tools { static int scoped() { return 5; } }",
      ].join("\n"),
      "b.cpp": [
        "static int run() { return 10; }",
        "int use_local() { return run(); }",
        "static int local() { return 20; }",
        "namespace { int hidden() { return 30; } }",
        "namespace tools { namespace { int nested() { return 40; } } }",
        "namespace tools { static int scoped() { return 50; } }",
      ].join("\n"),
      "main.cpp": '#include "api.hpp"\nint use_external() { return run(); }\n',
    };
    try {
      for (const [name, source] of Object.entries(sources)) {
        await fs.writeFile(path.join(root, name), source, "utf8");
      }
      const index = await buildProjectIndex(root, { cache: "disk" });
      const key = (name: keyof typeof sources, symbol: string, projectIndex = index, projectRoot = root): string => {
        const callable = projectIndex.byFile
          .get(fileIdentityKey(path.join(projectRoot, name)))
          ?.locals.find((local) => local.localName === symbol && local.callable?.signature)?.callable;
        expect(callable).toBeDefined();
        return callable!.key;
      };
      expect(key("api.hpp", "run")).toBe(key("a.cpp", "run"));
      expect(key("api.hpp", "run")).not.toBe(key("b.cpp", "run"));
      for (const name of ["local", "hidden", "nested", "scoped"] as const) {
        expect(key("a.cpp", name)).not.toBe(key("b.cpp", name));
      }
      const refs = await findReferences(index, { file: path.join(root, "a.cpp"), line: 2, column: 5 });
      if (refs.status !== "ok") throw new Error("Expected references to the external function");
      expect(refs.referenceCoverage.state).toBe("complete");
      expect(refs.references.map(({ file, range }) => `${path.basename(file)}:${range.start.line}`).sort()).toEqual([
        "a.cpp:2",
        "api.hpp:1",
        "main.cpp:2",
      ]);
      const graph = await buildSymbolGraphDetailed(index);
      expect(
        graph.edges
          .filter(({ label }) => label === "calls")
          .map(({ from, to }) => `${graph.nodes.get(from)?.name}:${path.basename(graph.nodes.get(to)!.file)}`)
          .sort(),
      ).toEqual(["use_external:api.hpp", "use_local:b.cpp"]);
      closeDiskCacheDatabase(root, { cache: "disk" });
      await fs.cp(root, movedRoot, { recursive: true });
      const report: BuildReport = { timings: {} };
      const warm = await buildProjectIndexIncremental(movedRoot, { cache: "disk", report });
      expect(report.cache?.misses ?? 0).toBe(0);
      expect(key("api.hpp", "run", warm, movedRoot)).toBe(key("a.cpp", "run", warm, movedRoot));
      for (const name of ["run", "local", "hidden", "nested", "scoped"] as const) {
        const warmKey = key("b.cpp", name, warm, movedRoot);
        expect(warmKey).not.toBe(key("a.cpp", name, warm, movedRoot));
        expect(warmKey).not.toContain(normalizePath(root) + "/");
      }
    } finally {
      closeDiskCacheDatabase(root, { cache: "disk" });
      closeDiskCacheDatabase(movedRoot, { cache: "disk" });
      await fs.rm(root, { recursive: true, force: true });
      await fs.rm(movedRoot, { recursive: true, force: true });
    }
  });

  it("keeps a static prototype and its definition without static as one internal callable", async () => {
    useTypeScriptEngine("callable keys of C and C++");
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cg-cpp-static-prototype-"));
    const lines = ["static int run();", "int run() { return 1; }", "int use() { return run(); }"];
    const decoy = "int run() { return 2; }\n";
    try {
      const file = path.join(root, "a.cpp");
      await fs.writeFile(file, lines.join("\n"), "utf8");
      await fs.writeFile(path.join(root, "b.cpp"), decoy, "utf8");
      const index = await buildProjectIndex(root, { cache: "off" });
      const keys = (name: string) =>
        index.byFile
          .get(fileIdentityKey(path.join(root, name)))
          ?.locals.filter((local) => local.localName === "run" && local.callable?.signature)
          .map((local) => local.callable!.key) ?? [];
      const [prototypeKey, definitionKey] = keys("a.cpp");
      expect(keys("a.cpp")).toHaveLength(2);
      expect(prototypeKey).toBe(definitionKey);
      expect(keys("b.cpp")).not.toContain(prototypeKey);

      // References first: the scope it caches must carry the same propagated keys navigation uses.
      const references = await findReferences(index, { file, line: 1, column: lines[0]!.indexOf("run") + 1 });
      expect(references.status).toBe("ok");
      if (references.status === "ok") {
        expect(references.references.map((ref) => [path.basename(ref.file), ref.range.start.line])).toEqual([
          ["a.cpp", 1],
          ["a.cpp", 2],
          ["a.cpp", 3],
        ]);
      }
      const navigation = await goToDefinition(index, { file, line: 3, column: lines[2]!.lastIndexOf("run") + 1 });
      expect(navigation.status).toBe("ok");
      if (navigation.status !== "ok") throw new Error("Expected the internal definition");
      expect([fileIdentityKey(navigation.definition.file), navigation.definition.range.start.line]).toEqual([
        fileIdentityKey(file),
        2,
      ]);
      // Equivalent declarations share one graph node: the prototype, which the definition aliases.
      const graph = await buildSymbolGraphDetailed(index);
      const runNodes = [...graph.nodes.values()].filter(
        (node) => node.name === "run" && fileIdentityKey(node.file) === fileIdentityKey(file),
      );
      expect(runNodes).toHaveLength(1);
      expect(runNodes[0]!.id.endsWith(`::run::${lines[0]!.indexOf("run")}`)).toBe(true);
      expect(
        graph.edges
          .filter((edge) => edge.label === "calls" && graph.nodes.get(edge.from)?.name === "use")
          .map((edge) => edge.to),
      ).toEqual([runNodes[0]!.id]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps C++ prototype parameter bindings inside their own declarators", async () => {
    const sources = {
      "api.hpp": [
        "int query(int* value, int size = sizeof(value));",
        "void set(float value);",
        "struct Box {",
        "  int value;",
        "  int query(int* value, int size = sizeof(value)) const;",
        "  void set(float value);",
        "  Box(int* value);",
        "  Box& operator+=(const Box& value);",
        "  template<class T> auto get(T value) -> decltype(value);",
        "  int read() { return value; }",
        "};",
        "int (*callback)(int value);",
        "int nested(int value, int (*callback)(int value), decltype(value)* out);",
        "int defaulted(int value = 0) { return value; }",
        "int probe(Box* box = nullptr) { return box->read(); }",
      ].join("\n"),
      "decoy.cpp": "namespace decoy { struct Box { int value; int query(int* value); }; }\n",
    };
    await withBatch3Fixture("cg-cpp-prototype-scope-", sources, async (fixture) => {
      const snapshot = await coldSnapshot(fixture.root);
      const at = (line: number, nth = 1): Place => ({ file: "api.hpp", line, token: "value", nth });
      for (const line of [1, 5, 9]) {
        await expectGoto(fixture, snapshot.index, at(line, 2), at(line));
        await expectReferences(fixture, snapshot.index, at(line), [at(line), at(line, 2)], "complete");
      }
      for (const line of [2, 6, 7, 8, 12]) {
        await expectGoto(fixture, snapshot.index, at(line), at(line));
        await expectReferences(fixture, snapshot.index, at(line), [at(line)], "complete");
      }
      await expectGoto(fixture, snapshot.index, at(10), at(4));
      await expectGoto(fixture, snapshot.index, at(13, 2), at(13, 2));
      await expectGoto(fixture, snapshot.index, at(13, 3), at(13));
      await expectGoto(fixture, snapshot.index, at(14, 2), at(14));
      const read = (line: number): Place => ({ file: "api.hpp", line, token: "read" });
      await expectGoto(fixture, snapshot.index, read(15), read(10));
      const field = await goToDefinition(snapshot.index, {
        file: fixture.files["api.hpp"]!,
        ...placeOf(sources, at(4)),
      });
      if (field.status !== "ok") throw new Error("Expected the field declaration");
      const rename = await previewRenameInSnapshot(snapshot, {
        root: fixture.root,
        handle: symbolId(field.definition),
        newName: "storedValue",
      });
      expect(rename.safe).toBe(true);
      expect(rename.edits.map(({ file, range }) => [file, range.start.line, range.start.column])).toEqual(
        [at(4), at(10)].map((site) => {
          const { line, column } = placeOf(sources, site);
          return [site.file, line, column];
        }),
      );
    });
  });

  it("does not match an unresolved C++ selector by its bare spelling", async () => {
    useTypeScriptEngine("a likely definition");
    const sources = {
      "api.hpp": [
        "template<class T> struct Parent { void pick(); };",
        "template<class T> struct Child : Parent<T> {",
        "  using Base = Parent<T>;",
        "  void pick(int);",
        "  using Base::pick;",
        "};",
        "template<class T> int read(T& obj, int option = 0) { return obj.option + option; }",
      ].join("\n"),
    };
    await withBatch3Fixture("cg-cpp-selector-lexical-fallback-", sources, async (fixture) => {
      const snapshot = await coldSnapshot(fixture.root);
      const place = (line: number, token: string, nth = 1): Place => ({ file: "api.hpp", line, token, nth });
      await expectGoto(fixture, snapshot.index, place(5, "pick"), "not_found");
      await expectGoto(fixture, snapshot.index, place(7, "option", 2), "not_found");
      await expectGoto(fixture, snapshot.index, place(7, "option", 3), place(7, "option"));
      await expectReferences(
        fixture,
        snapshot.index,
        place(7, "option"),
        [place(7, "option"), place(7, "option", 3)],
        "complete",
      );
    });
  });

  it("separates constructor initializer fields from their same-named arguments", async () => {
    const sources = {
      "api.hpp": [
        "struct Inline {",
        "  int timeout;",
        "  Inline(int timeout) : timeout(timeout) {}",
        "};",
        "namespace model { struct Config { int timeout; Config(int timeout); }; }",
        "namespace decoy { struct Config { int timeout; }; }",
        "struct Parent {};",
        "using Base = Parent;",
        "struct Derived : Base { Derived() : Base{} {} };",
      ].join("\n"),
      "use.cpp": [
        '#include "api.hpp"',
        "model::Config::Config(int timeout) : timeout(timeout) {}",
        "int read(const model::Config& cfg) { return cfg.timeout; }",
      ].join("\n"),
    };
    await withBatch3Fixture("cg-cpp-member-initializer-", sources, async (fixture) => {
      const snapshot = await coldSnapshot(fixture.root);
      const at = (file: keyof typeof sources, line: number, nth = 1): Place => ({ file, line, token: "timeout", nth });
      const inlineField = at("api.hpp", 2);
      const outlineField = at("api.hpp", 5);
      for (const [field, parameter, name, argument, ...external] of [
        [inlineField, at("api.hpp", 3), at("api.hpp", 3, 2), at("api.hpp", 3, 3)],
        [outlineField, at("use.cpp", 2), at("use.cpp", 2, 2), at("use.cpp", 2, 3), at("use.cpp", 3)],
      ] as const) {
        await expectGoto(fixture, snapshot.index, name, field);
        await expectGoto(fixture, snapshot.index, argument, parameter);
        await expectReferences(fixture, snapshot.index, field, [field, name, ...external], "complete");
        await expectReferences(fixture, snapshot.index, parameter, [parameter, argument], "complete");
      }
      const decoy = at("api.hpp", 6);
      await expectReferences(fixture, snapshot.index, decoy, [decoy], "complete");
      await expectGoto(
        fixture,
        snapshot.index,
        { file: "api.hpp", line: 9, token: "Base", nth: 2 },
        { file: "api.hpp", line: 8, token: "Base" },
      );
      const field = await goToDefinition(snapshot.index, {
        file: fixture.files["api.hpp"]!,
        ...placeOf(sources, outlineField),
      });
      if (field.status !== "ok") throw new Error("Expected Config::timeout");
      const rename = await previewRenameInSnapshot(snapshot, {
        root: fixture.root,
        handle: symbolId(field.definition),
        newName: "delay",
      });
      expect(rename.safe).toBe(true);
      expect(rename.edits.map(({ file, range }) => [file, range.start.line, range.start.column])).toEqual(
        [outlineField, at("use.cpp", 2, 2), at("use.cpp", 3)].map((site) => {
          const { line, column } = placeOf(sources, site);
          return [site.file, line, column];
        }),
      );
    });
  });

  it("keeps parameter references in macro-prefixed definitions that are not prototypes", async () => {
    useTypeScriptEngine("a C or C++ name beside a macro");
    const sources = {
      "settings.hpp": [
        "#define LIB_INLINE inline",
        "#define LIB_NOEXCEPT noexcept",
        "namespace model {",
        "struct Settings {",
        "  Settings(int first, int limit);",
        "  Settings(const Settings& other);",
        "  int first_;",
        "  int limit_;",
        "};",
        "int first = 1;",
        "LIB_INLINE Settings::Settings(int first, int limit)",
        "    : first_(first),",
        "      limit_(limit) { limit_ += limit; }",
        "LIB_INLINE Settings::Settings(const Settings& other)",
        "    : first_(other.first_),",
        "      limit_(other.limit_) {}",
        "LIB_INLINE int twice(const int& first) LIB_NOEXCEPT {",
        "  return first * 2;",
        "}",
        "}",
        "int first = 2;",
        "int outside() { return first; }",
        "#define LIB_TAG",
        "LIB_INLINE int tagged(const int* ptr LIB_TAG) { return *ptr; }",
        "template<class T, int T::* Member> struct Carrier { int get(T& value) { return value.*Member; } };",
      ].join("\n"),
    };
    await withBatch3Fixture("cg-cpp-macro-body-parameters-", sources, async (fixture) => {
      const { index } = await coldSnapshot(fixture.root);
      const at = (line: number, token: string, nth = 1): Place => ({ file: "settings.hpp", line, token, nth });
      await expectGoto(fixture, index, at(12, "first"), at(11, "first"));
      await expectGoto(fixture, index, at(13, "limit", 2), at(11, "limit"));
      await expectGoto(fixture, index, at(15, "other"), at(14, "other"));
      await expectGoto(fixture, index, at(15, "first_", 2), at(7, "first_"));
      await expectGoto(fixture, index, at(16, "limit_", 2), at(8, "limit_"));
      await expectGoto(fixture, index, at(18, "first"), at(17, "first"));
      await expectGoto(fixture, index, at(22, "first"), at(21, "first"));
      await expectGoto(fixture, index, at(24, "ptr", 2), at(24, "ptr"));
      await expectGoto(fixture, index, at(25, "Member", 2), at(25, "Member"));
      await expectReferences(
        fixture,
        index,
        at(14, "other"),
        [at(14, "other"), at(15, "other"), at(16, "other")],
        "partial",
      );
    });
  });

  it("separates standard-library qualifiers from recovered declarations and same-named locals", async () => {
    useTypeScriptEngine("a name of an outside module");
    const sources = {
      "iterator.hpp": [
        "#include <iterator>",
        "struct Probe {};",
        "namespace std { template <> struct iterator_traits<Probe> { using value_type = int; }; }",
      ].join("\n"),
      "api.hpp": [
        '#include "iterator.hpp"',
        "#include <string>",
        "#define API",
        "namespace api {",
        "API std::string read();",
        "int probe() { int string = 0; std::string buffer; return string; }",
        "}",
        "namespace decoy { int read(); }",
      ].join("\n"),
    };
    await withBatch3Fixture("cg-cpp-recovered-qualified-return-", sources, async (fixture) => {
      const { index } = await coldSnapshot(fixture.root);
      const declaration = { file: "api.hpp", line: 5, token: "read" };
      await expectGoto(fixture, index, declaration, declaration);
      await expectGoto(
        fixture,
        index,
        { file: "api.hpp", line: 6, token: "std" },
        { file: "iterator.hpp", line: 3, token: "std" },
      );
      await expectGoto(fixture, index, { file: "api.hpp", line: 6, token: "string", nth: 2 }, "not_found");
    });
  });

  it("keeps parameters of a recovered C++ constructor visible in its body", async () => {
    useTypeScriptEngine("a C or C++ name beside a macro");
    // An unexpanded macro before a constructor with an initializer list parses as a member declaration whose
    // braced initializer is the body.
    const sources = {
      "api.hpp": [
        "namespace fmt { struct format_specs { int width; int align() const; }; }",
        "namespace decoy { struct format_specs { int width; int align() const; }; }",
        "namespace fmt {",
        "struct size_padding {",
        "  unsigned size;",
        "  FMT_CONSTEXPR size_padding(int digits, const format_specs& specs)",
        "      : size(digits) {",
        "    if (specs.align() == 1) size = specs.width;",
        "  }",
        "  int measure(const decoy::format_specs& specs);",
        "};",
        "}",
      ].join("\n"),
    };
    await withBatch3Fixture("cg-cpp-recovered-constructor-", sources, async (fixture) => {
      const snapshot = await coldSnapshot(fixture.root);
      const site = (line: number, token: string, nth = 1): Place => ({ file: "api.hpp", line, token, nth });
      await expectGoto(fixture, snapshot.index, site(8, "specs"), site(6, "specs"));
      await expectGoto(fixture, snapshot.index, site(8, "align"), site(1, "align"));
      await expectGoto(fixture, snapshot.index, site(8, "width"), site(1, "width"));
      // The file has a parse error, so reference coverage stays partial.
      await expectReferences(
        fixture,
        snapshot.index,
        site(6, "specs"),
        [site(6, "specs"), site(8, "specs"), site(8, "specs", 2)],
        "partial",
      );
      await expectReferences(fixture, snapshot.index, site(10, "specs"), [site(10, "specs")], "partial");
    });
  });

  it("keeps adjusted parameter shapes on one C++ callable identity", async () => {
    useTypeScriptEngine("a C or C++ function that several files declare");
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cg-cpp-adjusted-identity-"));
    const file = path.join(root, "probe.cpp");
    const lines = [
      "int pick(int values[]);",
      "int pick(int* values) { return values ? 1 : 0; }",
      "int relay(void handler(int));",
      "int relay(void (*handler)(int)) { return handler ? 1 : 0; }",
      "int total(const int sum);",
      "int total(int sum) { return sum; }",
      "int exact(const int* values);",
      "int exact(int* values) { return values ? 1 : 0; }",
      "int bind(int& value);",
      "int bind(int* value) { return value ? 1 : 0; }",
      "void paint(int tiles[][3]);",
      "void paint(int* tiles) { }",
      "int use_pick(int* buf) { return pick(buf); }",
      "int use_relay() { return relay(nullptr); }",
      "int use_total() { return total(3); }",
      "int use_exact(int* buf) { return exact(buf); }",
      "int use_bind(int boxed) { return bind(boxed); }",
      "int use_paint() { paint(nullptr); return 0; }",
      "int empty(int callback(void));",
      "int empty(int (*callback)()) { return callback ? 1 : 0; }",
      "int use_empty() { return empty(nullptr); }",
      "int grid(int tiles[][3]);",
      "int grid(int (*tiles)[3]) { return tiles ? 1 : 0; }",
      "int use_grid() { return grid(nullptr); }",
      "int hold(int* const value);",
      "int hold(int* value) { return value ? 1 : 0; }",
      "int use_hold() { return hold(nullptr); }",
      "using Alias = int[3];",
      "int opaque(const Alias value);",
      "int opaque(Alias value) { return value ? 1 : 0; }",
      "int use_opaque() { return opaque(nullptr); }",
    ];
    try {
      await fs.writeFile(file, lines.join("\n"), "utf8");
      const index = await createTestIndexFromFiles(root, [file]);
      for (const [callLine, callText, definitionLine] of [
        [13, "pick", 2],
        [14, "relay", 4],
        [15, "total", 6],
        [21, "empty", 20],
        [24, "grid", 23],
        [27, "hold", 26],
      ] as const) {
        const resolved = await goToDefinition(index, {
          file,
          line: callLine,
          column: lines[callLine - 1]!.lastIndexOf(callText) + 1,
        });
        expect(resolved.status).toBe("ok");
        if (resolved.status !== "ok") throw new Error("Expected the adjusted callable definition");
        expect(resolved.definition.range.start.line).toBe(definitionLine);
      }
      for (const [line, name, expectedLines] of [
        [2, "pick", [1, 2, 13]],
        [4, "relay", [3, 4, 14]],
        [6, "total", [5, 6, 15]],
        [20, "empty", [19, 20, 21]],
        [23, "grid", [22, 23, 24]],
        [26, "hold", [25, 26, 27]],
      ] as const) {
        const refs = await findReferences(index, {
          file,
          line,
          column: lines[line - 1]!.indexOf(name) + 1,
        });
        expect(refs.status).toBe("ok");
        if (refs.status !== "ok") throw new Error("Expected adjusted callable references");
        expect(refs.references.map((reference) => reference.range.start.line)).toEqual(expectedLines);
      }
      for (const [line, name, callLine] of [
        [7, "exact", 16],
        [9, "bind", 17],
        [11, "paint", 18],
        [29, "opaque", 31],
      ] as const) {
        const prototypeRefs = await findReferences(index, {
          file,
          line,
          column: lines[line - 1]!.indexOf(name) + 1,
        });
        expect(prototypeRefs.status).toBe("ok");
        if (prototypeRefs.status !== "ok") throw new Error("Expected a distinct overload declaration");
        expect(prototypeRefs.references.map((reference) => reference.range.start.line)).toEqual([line]);
        expect(
          await goToDefinition(index, {
            file,
            line: callLine,
            column: lines[callLine - 1]!.lastIndexOf(name) + 1,
          }),
        ).toMatchObject({ status: "not_found" });
      }
      const graph = await buildSymbolGraphDetailed(index);
      const nodes = [...graph.nodes.values()];
      for (const merged of ["pick", "relay", "total", "empty", "grid", "hold"]) {
        expect(nodes.filter((node) => node.name === merged)).toHaveLength(1);
      }
      for (const split of ["exact", "bind", "paint", "opaque"]) {
        expect(nodes.filter((node) => node.name === split)).toHaveLength(2);
      }
      expect(
        graph.edges
          .filter((edge) => edge.label === "calls")
          .map((edge) => [graph.nodes.get(edge.from)?.name, graph.nodes.get(edge.to)?.name])
          .sort(),
      ).toEqual([
        ["use_empty", "empty"],
        ["use_grid", "grid"],
        ["use_hold", "hold"],
        ["use_pick", "pick"],
        ["use_relay", "relay"],
        ["use_total", "total"],
      ]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("selects included using-alias overloads and rejects invalid C++ arity", async () => {
    useTypeScriptEngine("a likely definition");
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cg-cpp-included-alias-arity-"));
    const header = path.join(root, "api.hpp");
    const file = path.join(root, "use.cpp");
    const headerLines = [
      "namespace left {",
      "int run(int*);",
      "int pick();",
      "int pick(int);",
      "}",
      "namespace alias { inline namespace v1 { using left::pick; } }",
    ];
    const lines = [
      '#include "api.hpp"',
      "int invalid_zero() { return left::run(); }",
      "int invalid_two() { return left::run(nullptr, nullptr); }",
      "int zero() { return alias::pick(); }",
      "int one() { return alias::pick(1); }",
      "int too_many() { return alias::pick(1, 2); }",
      "using left::pick;",
      "int direct_zero() { return pick(); }",
      "int direct_one() { return pick(1); }",
      "int direct_invalid() { return pick(1, 2); }",
      "int shadow(int pick) { return pick; }",
      "namespace imported { using left::pick; }",
      "int qualified() { return imported::pick(1); }",
    ];
    try {
      await fs.writeFile(header, headerLines.join("\n"), "utf8");
      await fs.writeFile(file, lines.join("\n"), "utf8");
      for (const cache of ["off", "disk", "disk"] as const) {
        const index = await buildProjectIndexIncremental(root, { cache });
        const zero = await goToDefinition(index, { file, line: 4, column: lines[3]!.lastIndexOf("pick") + 1 });
        const one = await goToDefinition(index, { file, line: 5, column: lines[4]!.lastIndexOf("pick") + 1 });
        const tooMany = await goToDefinition(index, { file, line: 6, column: lines[5]!.lastIndexOf("pick") + 1 });
        const invalidZero = await goToDefinition(index, { file, line: 2, column: lines[1]!.lastIndexOf("run") + 1 });
        expect(zero.status).toBe("ok");
        if (zero.status === "ok") expect(zero.definition.range.start.line).toBe(3);
        expect(one.status).toBe("ok");
        if (one.status === "ok") expect(one.definition.range.start.line).toBe(4);
        expect(tooMany.status).toBe("not_found");
        expect(invalidZero.status).toBe("not_found");
        for (const [line, targetLine] of [
          [8, 3],
          [9, 4],
          [13, 4],
        ] as const) {
          const result = await goToDefinition(index, { file, line, column: lines[line - 1]!.lastIndexOf("pick") + 1 });
          expect(result.status).toBe("ok");
          if (result.status === "ok") {
            expect(normalizePath(result.definition.file)).toBe(normalizePath(header));
            expect(result.definition.range.start.line).toBe(targetLine);
          }
        }
        expect(
          await goToDefinition(index, { file, line: 10, column: lines[9]!.lastIndexOf("pick") + 1 }),
        ).toMatchObject({ status: "not_found" });
        expect(
          await goToDefinition(index, { file, line: 11, column: lines[10]!.lastIndexOf("pick") + 1 }),
        ).toMatchObject({ status: "ok", definition: { range: { start: { line: 11 } } } });
        const graph = await buildSymbolGraphDetailed(index);
        const callerTargets = (name: string) =>
          graph.edges
            .filter((edge) => edge.label === "calls" && graph.nodes.get(edge.from)?.name === name)
            .map((edge) => graph.nodes.get(edge.to)?.name);
        expect(callerTargets("zero")).toEqual(["pick"]);
        expect(callerTargets("one")).toEqual(["pick"]);
        expect(callerTargets("too_many")).toEqual([]);
        expect(callerTargets("invalid_zero")).toEqual([]);
        expect(callerTargets("invalid_two")).toEqual([]);
        expect(callerTargets("direct_zero")).toEqual(["pick"]);
        expect(callerTargets("direct_one")).toEqual(["pick"]);
        expect(callerTargets("direct_invalid")).toEqual([]);
        expect(callerTargets("shadow")).toEqual([]);
        expect(callerTargets("qualified")).toEqual(["pick"]);
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("preserves qualified bases through included headers and inherited calls", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cg-cpp-qualified-base-"));
    const header = path.join(root, "base.hpp");
    const file = path.join(root, "main.cpp");
    const call = "struct Derived : public ns::Base { int relay() { return this->run(); } };";
    try {
      await fs.writeFile(header, "namespace ns { struct Base { int run() { return 1; } }; }\n");
      await fs.writeFile(file, `#include "base.hpp"\n${call}\n`);
      const index = await createTestIndexFromFiles(root, [header, file]);
      const target = await goToDefinition(index, { file, line: 2, column: call.indexOf("run()") + 1 });
      expect(target.status).toBe("ok");
      if (target.status !== "ok") throw new Error("Expected the qualified base member");
      expect(normalizePath(target.definition.file)).toBe(normalizePath(header));
      const graph = await buildSymbolGraphDetailed(index);
      expect(
        graph.edges
          .filter((edge) => edge.label === "extends")
          .map((edge) => [graph.nodes.get(edge.from)?.name, graph.nodes.get(edge.to)?.name]),
      ).toEqual([["Derived", "Base"]]);
      expect(
        graph.edges
          .filter((edge) => edge.label === "calls")
          .map((edge) => [graph.nodes.get(edge.from)?.name, graph.nodes.get(edge.to)?.name]),
      ).toEqual([["relay", "run"]]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("accepts a C++ parameter pack that binds no trailing arguments", async () => {
    useTypeScriptEngine("a member of a known C or C++ value");
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cg-cpp-parameter-pack-"));
    const file = path.join(root, "probe.cpp");
    const lines = [
      "template<class T, class... Ts> int pack(T first, Ts... rest);",
      "template<class T, class... Ts> int pack(T first, Ts... rest) { return first; }",
      "int pick(int, int);",
      "int pick(int, ...);",
      "int use_pack_one() { return pack(1); }",
      "int use_pack_two() { return pack(1, 2); }",
      "int use_pack_zero() { return pack(); }",
      "int use_pick_one() { return pick(1); }",
      "int use_pick_two() { return pick(1, 2); }",
      "int use_pick_zero() { return pick(); }",
      "void arity(int);",
      "void arity(int, ...);",
      "void callbacks(void (*fn)(void));",
      "void callbacks(void (*fn)(...));",
    ];
    try {
      await fs.writeFile(file, lines.join("\n"), "utf8");
      const index = await createTestIndexFromFiles(root, [file]);
      // A pack may bind zero arguments, so only its fixed parameter sets the minimum.
      const one = await goToDefinition(index, { file, line: 5, column: lines[4]!.lastIndexOf("pack") + 1 });
      expect(one.status).toBe("ok");
      if (one.status !== "ok") throw new Error("Expected the pack definition for one fixed argument");
      expect(one.definition.range.start.line).toBe(2);
      const two = await goToDefinition(index, { file, line: 6, column: lines[5]!.lastIndexOf("pack") + 1 });
      expect(two.status).toBe("ok");
      if (two.status !== "ok") throw new Error("Expected the pack definition for extra arguments");
      expect(two.definition.range.start.line).toBe(2);
      // The fixed parameter is still required.
      expect(await goToDefinition(index, { file, line: 7, column: lines[6]!.lastIndexOf("pack") + 1 })).toMatchObject({
        status: "not_found",
      });
      // A bare ellipsis already accepts the fixed minimum and keeps its overload separate.
      const ellipsisOne = await goToDefinition(index, { file, line: 8, column: lines[7]!.lastIndexOf("pick") + 1 });
      expect(ellipsisOne.status).toBe("ok");
      if (ellipsisOne.status !== "ok") throw new Error("Expected the variadic overload for one argument");
      expect(ellipsisOne.definition.range.start.line).toBe(4);
      expect(await goToDefinition(index, { file, line: 9, column: lines[8]!.lastIndexOf("pick") + 1 })).toMatchObject({
        status: "not_found",
      });
      expect(await goToDefinition(index, { file, line: 10, column: lines[9]!.lastIndexOf("pick") + 1 })).toMatchObject({
        status: "not_found",
      });
      const references = await findReferences(index, { file, line: 1, column: lines[0]!.indexOf("pack") + 1 });
      expect(references.status).toBe("ok");
      if (references.status !== "ok") throw new Error("Expected parameter pack references");
      expect(references.references.map((reference) => reference.range.start.line)).toEqual([1, 2, 5, 6]);
      const graph = await buildSymbolGraphDetailed(index);
      const nodes = [...graph.nodes.values()];
      expect(nodes.filter((node) => node.name === "pack")).toHaveLength(1);
      expect(nodes.filter((node) => node.name === "pick")).toHaveLength(2);
      expect(nodes.filter((node) => node.name === "arity")).toHaveLength(2);
      expect(nodes.filter((node) => node.name === "callbacks")).toHaveLength(2);
      expect(
        graph.edges
          .filter((edge) => edge.label === "calls")
          .map((edge) => [graph.nodes.get(edge.from)?.name, graph.nodes.get(edge.to)?.name]),
      ).toEqual([
        ["use_pack_one", "pack"],
        ["use_pack_two", "pack"],
        ["use_pick_one", "pick"],
      ]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps same-signature functions from different namespaces ambiguous under one alias", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cg-cpp-alias-namespace-identity-"));
    const file = path.join(root, "probe.cpp");
    const lines = [
      "namespace a { int pick(int); }",
      "namespace b { int pick(int); }",
      "namespace alias { using a::pick; using b::pick; }",
      "int ambiguous() { return alias::pick(1); }",
      "int direct() { return a::pick(1); }",
    ];
    try {
      await fs.writeFile(file, lines.join("\n"), "utf8");
      const index = await createTestIndexFromFiles(root, [file]);
      const ambiguous = await goToDefinition(index, {
        file,
        line: 4,
        column: lines[3]!.indexOf("pick") + 1,
      });
      expect(ambiguous.status).toBe("not_found");
      const direct = await goToDefinition(index, {
        file,
        line: 5,
        column: lines[4]!.indexOf("pick") + 1,
      });
      expect(direct.status).toBe("ok");
      if (direct.status !== "ok") throw new Error("Expected the qualified namespace function");
      expect(direct.definition.range.start.line).toBe(1);
      const references = await findReferences(index, {
        file,
        line: 1,
        column: lines[0]!.indexOf("pick") + 1,
      });
      expect(references.status).toBe("ok");
      if (references.status !== "ok") throw new Error("Expected qualified namespace references");
      const referenceLines = references.references.map((reference) => reference.range.start.line);
      expect(referenceLines).toContain(5);
      expect(referenceLines).not.toContain(4);
      const graph = await buildSymbolGraphDetailed(index);
      const callers = graph.edges
        .filter((edge) => edge.label === "calls")
        .map((edge) => graph.nodes.get(edge.from)?.name);
      expect(callers).toEqual(["direct"]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("classifies nested namespaces and unions, and resolves concepts and macros", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cg-cpp-classify-"));
    const file = path.join(root, "probe.cpp");
    const source = [
      "namespace outer::leaf {}",
      "union U { int a; };",
      "template<typename T>",
      "concept Sortable = true;",
      "template<Sortable T>",
      "void sort(T);",
      "#define FOO 1",
      "int x = FOO;",
      "// FOO comment",
      "int y = 0;",
      "#define BAR(x) (x)",
      "int z = BAR(1);",
      "U value;",
      "",
    ].join("\n");
    try {
      await fs.writeFile(file, source, "utf8");
      const index = await createTestIndexFromFiles(root, [file]);
      const symbols = listSymbols(index, { file });
      const symbolAt = (name: string, line: number) =>
        symbols.find((symbol) => symbol.name === name && symbol.range?.start.line === line);

      expect(symbolAt("outer", 1)?.kind).toBe("class");
      expect(symbolAt("leaf", 1)?.kind).toBe("class");
      expect(symbolAt("U", 2)?.kind).toBe("class");
      expect(symbols.filter((symbol) => symbol.name === "FOO" && symbol.range?.start.line === 9)).toEqual([]);

      const conceptGoto = await goToDefinition(index, { file, line: 5, column: 10 });
      expect(conceptGoto.status).toBe("ok");
      if (conceptGoto.status === "ok") {
        expect(conceptGoto.definition.range.start.line).toBe(4);
        expect(conceptGoto.definition.range.start.column).toBe(9);
      }

      const conceptRefs = await findReferences(index, { file, line: 5, column: 10 });
      expect(conceptRefs.status).toBe("ok");
      if (conceptRefs.status === "ok") {
        expect(
          conceptRefs.references.map((reference) => ({
            line: reference.range.start.line,
            column: reference.range.start.column,
          })),
        ).toEqual(
          expect.arrayContaining([
            { line: 4, column: 9 },
            { line: 5, column: 10 },
          ]),
        );
      }

      const macroGoto = await goToDefinition(index, { file, line: 8, column: 9 });
      expect(macroGoto.status).toBe("ok");
      if (macroGoto.status === "ok") {
        expect(macroGoto.definition.range.start.line).toBe(7);
        expect(macroGoto.definition.range.start.column).toBe(9);
      }

      const functionMacroGoto = await goToDefinition(index, { file, line: 12, column: 9 });
      expect(functionMacroGoto.status).toBe("ok");
      if (functionMacroGoto.status === "ok") {
        expect(functionMacroGoto.definition.range.start.line).toBe(11);
        expect(functionMacroGoto.definition.range.start.column).toBe(9);
      }

      const commentGoto = await goToDefinition(index, { file, line: 9, column: 4 });
      expect(commentGoto.status).toBe("not_found");

      const macroRefs = await findReferences(index, { file, line: 8, column: 9 });
      expect(macroRefs.status).toBe("ok");
      if (macroRefs.status === "ok") {
        const sites = macroRefs.references.map((reference) => ({
          line: reference.range.start.line,
          column: reference.range.start.column,
        }));
        expect(sites).toEqual(
          expect.arrayContaining([
            { line: 7, column: 9 },
            { line: 8, column: 9 },
          ]),
        );
        expect(sites.some((site) => site.line === 9)).toBe(false);
      }

      const unionGoto = await goToDefinition(index, { file, line: 13, column: 1 });
      expect(unionGoto.status).toBe("ok");
      if (unionGoto.status === "ok") {
        expect(unionGoto.definition.range.start.line).toBe(2);
        expect(unionGoto.definition.range.start.column).toBe(7);
      }

      const unionRefs = await findReferences(index, { file, line: 13, column: 1 });
      expect(unionRefs.status).toBe("ok");
      if (unionRefs.status === "ok") {
        expect(
          unionRefs.references.map((reference) => ({
            line: reference.range.start.line,
            column: reference.range.start.column,
          })),
        ).toEqual(
          expect.arrayContaining([
            { line: 2, column: 7 },
            { line: 13, column: 1 },
          ]),
        );
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe("C++ quoted include resolution", () => {
  it("resolves bare and subdirectory quoted includes while preserving explicit and angle forms", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cg-cpp-quoted-includes-"));
    const siblingHeader = path.join(root, "lib.h");
    const nestedHeader = path.join(root, "inc", "lib.h");
    const bareFile = path.join(root, "main-bare.cpp");
    const nestedFile = path.join(root, "main-subdirectory.cpp");
    const relativeFile = path.join(root, "main-relative.cpp");
    const angleFile = path.join(root, "main-angle.cpp");
    const bareSource = '#include "lib.h"\nint main() { return helper(1); }\n';
    const nestedSource = '#include "inc/lib.h"\nint main() { return nested_helper(1); }\n';
    const relativeSource = '#include "./lib.h"\nint main() { return helper(1); }\n';
    try {
      await fs.mkdir(path.dirname(nestedHeader), { recursive: true });
      await Promise.all([
        fs.writeFile(siblingHeader, "int helper(int a);\n", "utf8"),
        fs.writeFile(nestedHeader, "int nested_helper(int a);\n", "utf8"),
        fs.writeFile(bareFile, bareSource, "utf8"),
        fs.writeFile(nestedFile, nestedSource, "utf8"),
        fs.writeFile(relativeFile, relativeSource, "utf8"),
        fs.writeFile(angleFile, "#include <lib.h>\nint main() { return 0; }\n", "utf8"),
      ]);

      const index = await buildProjectIndex(root, { cache: "off" });
      const importTarget = (file: string) => index.byFile.get(fileIdentityKey(file))?.imports[0]?.resolved;

      expect(importTarget(bareFile)).toBe(normalizePath(siblingHeader));
      expect(importTarget(nestedFile)).toBe(normalizePath(nestedHeader));
      expect(importTarget(relativeFile)).toBe(normalizePath(siblingHeader));
      expect(importTarget(angleFile)).toEqual({ external: "<lib.h>" });

      const bareCallColumn = bareSource.split("\n")[1]!.indexOf("helper") + 1;
      const bareGoto = await goToDefinition(index, { file: bareFile, line: 2, column: bareCallColumn });
      expect(bareGoto.status).toBe("ok");
      if (bareGoto.status === "ok") {
        expect(bareGoto.definition.file).toBe(normalizePath(siblingHeader));
        expect(bareGoto.definition.range.start.line).toBe(1);
      }

      const siblingRefs = await findReferences(index, { file: siblingHeader, line: 1, column: 5 });
      expect(siblingRefs.status).toBe("ok");
      if (siblingRefs.status === "ok") {
        expect(
          siblingRefs.references.map((reference) => ({
            file: normalizePath(reference.file),
            line: reference.range.start.line,
            column: reference.range.start.column,
          })),
        ).toEqual(
          expect.arrayContaining([
            { file: normalizePath(siblingHeader), line: 1, column: 5 },
            { file: normalizePath(bareFile), line: 2, column: bareCallColumn },
          ]),
        );
      }

      const nestedCallColumn = nestedSource.split("\n")[1]!.indexOf("nested_helper") + 1;
      const nestedGoto = await goToDefinition(index, { file: nestedFile, line: 2, column: nestedCallColumn });
      expect(nestedGoto.status).toBe("ok");
      if (nestedGoto.status === "ok") {
        expect(nestedGoto.definition.file).toBe(normalizePath(nestedHeader));
        expect(nestedGoto.definition.range.start.line).toBe(1);
      }

      const nestedRefs = await findReferences(index, { file: nestedHeader, line: 1, column: 5 });
      expect(nestedRefs.status).toBe("ok");
      if (nestedRefs.status === "ok") {
        expect(
          nestedRefs.references.map((reference) => ({
            file: normalizePath(reference.file),
            line: reference.range.start.line,
            column: reference.range.start.column,
          })),
        ).toEqual(
          expect.arrayContaining([
            { file: normalizePath(nestedHeader), line: 1, column: 5 },
            { file: normalizePath(nestedFile), line: 2, column: nestedCallColumn },
          ]),
        );
      }

      const relativeCallColumn = relativeSource.split("\n")[1]!.indexOf("helper") + 1;
      const relativeGoto = await goToDefinition(index, { file: relativeFile, line: 2, column: relativeCallColumn });
      expect(relativeGoto.status).toBe("ok");
      if (relativeGoto.status === "ok") {
        expect(relativeGoto.definition.file).toBe(normalizePath(siblingHeader));
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("does not resolve an identifier include macro to a sibling decoy file", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cg-cpp-include-macro-decoy-"));
    const decoy = path.join(root, "HEADER");
    const file = path.join(root, "main.cpp");
    const source = ['#define HEADER "x.h"', "#include HEADER", "int main() { return 0; }", ""].join("\n");
    try {
      await fs.writeFile(decoy, "int decoy();\n", "utf8");
      await fs.writeFile(file, source, "utf8");
      const index = await buildProjectIndex(root, { cache: "off" });
      const imports = index.byFile.get(fileIdentityKey(file))?.imports ?? [];
      expect(imports.map((entry) => entry.from)).toEqual(["HEADER"]);
      expect(imports.map((entry) => entry.resolved)).toEqual([{ external: "HEADER" }]);
      expect(imports.map((entry) => entry.resolved)).not.toContain(normalizePath(decoy));
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("classifies a quoted and a macro include of the same text per occurrence", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cg-cpp-include-form-per-occurrence-"));
    const header = path.join(root, "HEADER");
    const file = path.join(root, "main.cpp");
    const source = ['#include "HEADER"', "#include HEADER", "int main() { return 0; }", ""].join("\n");
    try {
      await fs.writeFile(header, "int decoy();\n", "utf8");
      await fs.writeFile(file, source, "utf8");
      const index = await buildProjectIndex(root, { cache: "off" });
      const imports = index.byFile.get(fileIdentityKey(file))?.imports ?? [];
      expect(imports.map((entry) => entry.from)).toEqual(["HEADER", "HEADER"]);
      expect(imports.map((entry) => entry.resolved)).toEqual([normalizePath(header), { external: "HEADER" }]);

      const fileEdges = index.graph.edges.filter((edge) => fileIdentityKey(edge.from) === fileIdentityKey(file));
      expect(fileEdges).toContainEqual(expect.objectContaining({ to: { type: "file", path: normalizePath(header) } }));
      expect(fileEdges).toContainEqual(expect.objectContaining({ to: { type: "external", name: "HEADER" } }));
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves an angle include through resolution hints and keeps it external without them", async () => {
    const hintRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cg-cpp-angle-hints-"));
    const plainRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cg-cpp-angle-no-hints-"));
    try {
      const hintDir = path.join(hintRoot, "include");
      const hintHeader = path.join(hintDir, "lib.h");
      const hintFile = path.join(hintRoot, "main.cpp");
      const source = "#include <lib.h>\nint main() { return helper(1); }\n";
      await fs.mkdir(hintDir, { recursive: true });
      await fs.writeFile(hintHeader, "int helper(int a);\n", "utf8");
      await fs.writeFile(hintFile, source, "utf8");

      const index = await buildProjectIndex(hintRoot, { cache: "off", graph: { resolutionHints: ["include"] } });
      expect(index.byFile.get(fileIdentityKey(hintFile))?.imports[0]?.resolved).toBe(normalizePath(hintHeader));
      expect(
        index.graph.edges.filter((edge) => fileIdentityKey(edge.from) === fileIdentityKey(hintFile)),
      ).toContainEqual(expect.objectContaining({ to: { type: "file", path: normalizePath(hintHeader) } }));

      const callColumn = source.split("\n")[1]!.indexOf("helper") + 1;
      const gotoResult = await goToDefinition(index, { file: hintFile, line: 2, column: callColumn });
      expect(gotoResult.status).toBe("ok");
      if (gotoResult.status === "ok") {
        expect(gotoResult.definition.file).toBe(normalizePath(hintHeader));
      }
      const refs = await findReferences(index, { file: hintHeader, line: 1, column: 5 });
      expect(refs.status).toBe("ok");
      if (refs.status === "ok") {
        expect(refs.references.map((reference) => normalizePath(reference.file))).toEqual(
          expect.arrayContaining([normalizePath(hintHeader), normalizePath(hintFile)]),
        );
      }

      const plainFile = path.join(plainRoot, "main.cpp");
      await fs.writeFile(plainFile, source, "utf8");
      const plainIndex = await buildProjectIndex(plainRoot, { cache: "off" });
      expect(plainIndex.byFile.get(fileIdentityKey(plainFile))?.imports[0]?.resolved).toEqual({ external: "<lib.h>" });
      expect(
        plainIndex.graph.edges.filter((edge) => fileIdentityKey(edge.from) === fileIdentityKey(plainFile)),
      ).toContainEqual(expect.objectContaining({ to: { type: "external", name: "<lib.h>" } }));
    } finally {
      await fs.rm(hintRoot, { recursive: true, force: true });
      await fs.rm(plainRoot, { recursive: true, force: true });
    }
  });

  it("resolves a quoted extensionless include to the exact sibling file and not a same-stem script", async () => {
    const hitRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cg-cpp-quoted-config-hit-"));
    const missRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cg-cpp-quoted-config-miss-"));
    try {
      const configFile = path.join(hitRoot, "config");
      const hitFile = path.join(hitRoot, "main.cpp");
      await fs.writeFile(configFile, "int cfg();\n", "utf8");
      await fs.writeFile(hitFile, '#include "config"\nint main() { return 0; }\n', "utf8");
      const hitIndex = await buildProjectIndex(hitRoot, { cache: "off" });
      expect(hitIndex.byFile.get(fileIdentityKey(hitFile))?.imports[0]?.resolved).toBe(normalizePath(configFile));

      const missFile = path.join(missRoot, "main.cpp");
      const tsDecoy = path.join(missRoot, "config.ts");
      const jsDecoy = path.join(missRoot, "config.js");
      await fs.writeFile(tsDecoy, "export const decoy = 1;\n", "utf8");
      await fs.writeFile(jsDecoy, "export const decoy = 2;\n", "utf8");
      await fs.writeFile(missFile, '#include "config"\nint main() { return 0; }\n', "utf8");
      const missIndex = await buildProjectIndex(missRoot, { cache: "off" });
      const resolved = missIndex.byFile.get(fileIdentityKey(missFile))?.imports[0]?.resolved;
      expect(resolved).toEqual({ external: "config" });
      expect(resolved).not.toBe(normalizePath(tsDecoy));
      expect(resolved).not.toBe(normalizePath(jsDecoy));
    } finally {
      await fs.rm(hitRoot, { recursive: true, force: true });
      await fs.rm(missRoot, { recursive: true, force: true });
    }
  });

  it("keeps an unresolved quoted include external when hints, workspace, and node_modules could bind decoys", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cg-cpp-quoted-config-decoys-"));
    try {
      const file = path.join(root, "main.cpp");
      await fs.writeFile(file, '#include "config"\nint main() { return 0; }\n', "utf8");
      await fs.writeFile(path.join(root, "config.ts"), "export const decoy = 1;\n", "utf8");
      await fs.mkdir(path.join(root, "config"), { recursive: true });
      await fs.writeFile(path.join(root, "config", "index.ts"), "export const decoy = 2;\n", "utf8");
      await fs.mkdir(path.join(root, "node_modules", "config"), { recursive: true });
      await fs.writeFile(
        path.join(root, "node_modules", "config", "package.json"),
        JSON.stringify({ name: "config", main: "index.ts" }),
        "utf8",
      );
      await fs.writeFile(path.join(root, "node_modules", "config", "index.ts"), "export const decoy = 3;\n", "utf8");
      await fs.writeFile(
        path.join(root, "package.json"),
        JSON.stringify({ private: true, workspaces: ["packages/*"] }),
        "utf8",
      );
      await fs.mkdir(path.join(root, "packages", "config"), { recursive: true });
      await fs.writeFile(
        path.join(root, "packages", "config", "package.json"),
        JSON.stringify({ name: "config", main: "index.ts" }),
        "utf8",
      );
      await fs.writeFile(path.join(root, "packages", "config", "index.ts"), "export const decoy = 4;\n", "utf8");

      const index = await buildProjectIndex(root, {
        cache: "off",
        graph: { resolutionHints: ["."], resolveNodeModules: true },
      });
      const resolved = index.byFile.get(fileIdentityKey(file))?.imports[0]?.resolved;
      expect(resolved).toEqual({ external: "config" });
      const fileEdges = index.graph.edges.filter((edge) => fileIdentityKey(edge.from) === fileIdentityKey(file));
      expect(fileEdges).toContainEqual(expect.objectContaining({ to: { type: "external", name: "config" } }));
      expect(fileEdges.some((edge) => edge.to.type === "file")).toBe(false);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves a quoted include through an exact file in a configured include root", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cg-cpp-quoted-config-hint-"));
    try {
      const includeDir = path.join(root, "include");
      const hintFile = path.join(includeDir, "config");
      const file = path.join(root, "main.cpp");
      await fs.mkdir(includeDir, { recursive: true });
      await fs.writeFile(hintFile, "int cfg();\n", "utf8");
      await fs.writeFile(file, '#include "config"\nint main() { return 0; }\n', "utf8");

      const index = await buildProjectIndex(root, { cache: "off", graph: { resolutionHints: ["include"] } });
      expect(index.byFile.get(fileIdentityKey(file))?.imports[0]?.resolved).toBe(normalizePath(hintFile));
      const fileEdges = index.graph.edges.filter((edge) => fileIdentityKey(edge.from) === fileIdentityKey(file));
      expect(fileEdges).toContainEqual(
        expect.objectContaining({ to: { type: "file", path: normalizePath(hintFile) } }),
      );
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("attaches C++ free, in-class, and out-of-line member calls exactly once", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cg-cpp-same-file-refs-"));
    const file = path.join(root, "main.cpp");
    const source = [
      "int free_helper() { return 1; }",
      "int use_free() { return free_helper(); }",
      "",
      "class A {",
      "public:",
      "  int member() { return 2; }",
      "  int use_member() { return this->member(); }",
      "  static void f();",
      "};",
      "void A::f() {}",
      "int use_f() { A::f(); return 0; }",
      "",
    ].join("\n");
    try {
      await fs.writeFile(file, source, "utf8");
      const index = await buildProjectIndex(root, { cache: "off" });
      const scope = buildScopeIndexFromSource(file, source, CPP_SUPPORT);
      const functionBindings = scope.all.filter((binding) => binding.kind === "function");
      const functionDefinitionIndexes = functionBindings.map((binding) => binding.def?.start.index);
      expect(
        functionDefinitionIndexes.filter(
          (definitionIndex, index) => functionDefinitionIndexes.indexOf(definitionIndex) !== index,
        ),
      ).toEqual([]);
      expect(
        functionBindings.filter((binding) => binding.def?.start.index === source.indexOf("A::f") + "A::".length),
      ).toHaveLength(1);

      const freeCallColumn = source.split("\n")[1]!.indexOf("free_helper") + 1;
      const freeRefs = await findReferences(index, { file, line: 1, column: 5 });
      expect(freeRefs.status).toBe("ok");
      if (freeRefs.status === "ok") {
        expect(
          freeRefs.references.map((reference) => ({
            line: reference.range.start.line,
            column: reference.range.start.column,
          })),
        ).toEqual([
          { line: 1, column: 5 },
          { line: 2, column: freeCallColumn },
        ]);
      }

      const memberDefinition = source.split("\n")[5]!;
      const memberCallColumn = source.split("\n")[6]!.lastIndexOf("member") + 1;
      const memberRefs = await findReferences(index, {
        file,
        line: 6,
        column: memberDefinition.indexOf("member") + 1,
      });
      expect(memberRefs.status).toBe("ok");
      if (memberRefs.status === "ok") {
        expect(
          memberRefs.references.map((reference) => ({
            line: reference.range.start.line,
            column: reference.range.start.column,
          })),
        ).toEqual(
          expect.arrayContaining([
            { line: 6, column: memberDefinition.indexOf("member") + 1 },
            { line: 7, column: memberCallColumn },
          ]),
        );
      }

      const outOfLineDefinition = source.split("\n")[9]!;
      const outOfLineRefs = await findReferences(index, {
        file,
        line: 10,
        column: outOfLineDefinition.lastIndexOf("f") + 1,
      });
      expect(outOfLineRefs.status).toBe("ok");
      if (outOfLineRefs.status === "ok") {
        expect(outOfLineRefs.references.map((reference) => reference.range.start.line)).toEqual(
          expect.arrayContaining([10, 11]),
        );
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps qualified out-of-line members out of free-function scope", async () => {
    useTypeScriptEngine("a C or C++ function that several files declare");
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cg-cpp-out-of-line-scope-"));
    const file = path.join(root, "main.cpp");
    const lines = [
      "int f() { return 1; }",
      "class A { public: static int f(); };",
      "int A::f() { return 2; }",
      "int use_free() { return f(); }",
      "int use_member() { return A::f(); }",
      "",
    ];
    try {
      await fs.writeFile(file, lines.join("\n"), "utf8");
      const index = await buildProjectIndex(root, { cache: "off" });

      const freeCall = await goToDefinition(index, {
        file,
        line: 4,
        column: lines[3]!.indexOf("f()") + 1,
      });
      expect(freeCall.status).toBe("ok");
      if (freeCall.status === "ok") {
        expect(freeCall.definition.range.start.line).toBe(1);
      }

      const memberCall = await goToDefinition(index, {
        file,
        line: 5,
        column: lines[4]!.lastIndexOf("f()") + 1,
      });
      expect(memberCall.status).toBe("ok");
      if (memberCall.status === "ok") {
        expect(memberCall.definition.range.start.line).toBe(2);
      }

      const freeReferences = await findReferences(index, { file, line: 1, column: lines[0]!.indexOf("f()") + 1 });
      expect(freeReferences.status).toBe("ok");
      if (freeReferences.status === "ok") {
        expect(freeReferences.references.map((reference) => reference.range.start.line)).toEqual([1, 4]);
      }

      const memberReferences = await findReferences(index, {
        file,
        line: 3,
        column: lines[2]!.lastIndexOf("f()") + 1,
      });
      expect(memberReferences.status).toBe("ok");
      if (memberReferences.status === "ok") {
        expect(memberReferences.references.map((reference) => reference.range.start.line)).toEqual(
          expect.arrayContaining([3, 5]),
        );
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe("C++ header include identity", () => {
  it("keeps a C++ .h include out of the C tag namespace across cache modes", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cg-cpp-header-include-namespace-"));
    const header = normalizePath(path.join(root, "api.h"));
    const consumer = normalizePath(path.join(root, "main.cpp"));
    // The extractor recognizes C++ syntax, but a filename-only `.h` lookup would choose C.
    const headerLines = [
      "namespace widgets {",
      "class Widget {",
      "public:",
      "  int value;",
      "};",
      "}",
      "",
      "int run(int amount) { return amount; }",
      "",
      "struct Point {",
      "  int x;",
      "};",
      "",
    ];
    const lines = [
      '#include "api.h"',
      "int main() {",
      "  widgets::Widget widget;",
      "  Point point;",
      "  return run(1);",
      "}",
      "",
    ];
    try {
      await fs.writeFile(header, headerLines.join("\n"), "utf8");
      await fs.writeFile(consumer, lines.join("\n"), "utf8");
      const callColumn = lines[4]!.indexOf("run(1)") + 1;
      const runDefinitionColumn = headerLines[7]!.indexOf("run(") + 1;
      for (const cache of ["off", "disk", "disk"] as const) {
        const index = await buildProjectIndexIncremental(root, { cache });
        const expectedNames = new Set(["widgets::Widget", "run", "Point"]);
        const oldIds = [...expectedNames].map((name) => `${consumer}::${name}::import`).sort();
        const expectedImportIds = byEngine("a synthetic C-family import symbol", oldIds, []);
        expect(
          listSymbols(index, { file: consumer, includeImports: true })
            .filter((symbol) => symbol.kind === "import" && expectedNames.has(symbol.name))
            .map((symbol) => symbol.id)
            .sort(),
        ).toEqual(expectedImportIds);
        expect(
          [...(await buildSymbolGraph(index)).nodes.values()]
            .filter((node) => node.kind === "import" && node.file === consumer && expectedNames.has(node.name))
            .map((node) => node.id)
            .sort(),
        ).toEqual(expectedImportIds);
        for (const [name, line] of [
          ["widgets::Widget", 2],
          ["run", 8],
          ["Point", 10],
        ] as const) {
          expect(goToDefinitionById(index, `${consumer}::${name}::import`)).toMatchObject(
            byEngine(
              "a synthetic C-family import symbol",
              { status: "ok", definition: { file: header, range: { start: { line } } } },
              { status: "not_found" },
            ),
          );
        }

        const workspaceImportIds = (await queryWorkspaceSymbols(index, { query: "run", includeImports: true })).symbols
          .filter((symbol) => symbol.imported)
          .map((symbol) => symbol.id);
        expect(workspaceImportIds).toEqual(
          byEngine("a synthetic C-family import symbol", ["main.cpp::run::import"], []),
        );

        for (const [line, token, declarationLine] of [
          [3, "Widget", 2],
          [4, "Point", 10],
        ] as const) {
          const column = lines[line - 1]!.indexOf(token) + 1;
          const result = await goToDefinition(index, { file: consumer, line, column });
          expect(result).toMatchObject({
            status: "ok",
            definition: { file: header, localName: token, range: { start: { line: declarationLine } } },
          });
        }

        const call = await goToDefinition(index, { file: consumer, line: 5, column: callColumn });
        expect(call.status).toBe("ok");
        if (call.status !== "ok") throw new Error("Expected the included C++ callable");
        expect(normalizePath(call.definition.file)).toBe(header);
        expect(call.definition.range.start.line).toBe(8);

        const references = await findReferences(index, {
          file: header,
          line: 8,
          column: runDefinitionColumn,
        });
        expect(references.status).toBe("ok");
        if (references.status !== "ok") throw new Error("Expected references for the included callable");
        expect(
          references.references.map((reference) => [normalizePath(reference.file), reference.range.start.line]),
        ).toContainEqual([consumer, 5]);

        const detailed = await buildSymbolGraphDetailed(index);
        expect(
          detailed.edges
            .filter((edge) => edge.label === "calls" && detailed.nodes.get(edge.from)?.name === "main")
            .map((edge) => detailed.nodes.get(edge.to)?.name),
        ).toEqual(["run"]);
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe("C++ reference-returning free functions", () => {
  it("resolves a sibling call to a free function with a reference return type", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cg-cpp-ref-return-free-"));
    const file = path.join(root, "main.cpp");
    const source = [
      "int& free_ref() { static int value = 1; return value; }",
      "int use_value() { return free_ref(); }",
      "",
    ].join("\n");
    try {
      await fs.writeFile(file, source, "utf8");
      const index = await buildProjectIndex(root, { cache: "off" });
      const defColumn = source.split("\n")[0]!.indexOf("free_ref") + 1;
      const callColumn = source.split("\n")[1]!.indexOf("free_ref") + 1;
      const gotoResult = await goToDefinition(index, { file, line: 2, column: callColumn });
      expect(gotoResult.status).toBe("ok");
      if (gotoResult.status === "ok") {
        expect(fileIdentityKey(gotoResult.definition.file)).toBe(fileIdentityKey(file));
        expect(gotoResult.definition.range.start.line).toBe(1);
        expect(gotoResult.definition.range.start.column).toBe(defColumn);
      }
      const refs = await findReferences(index, { file, line: 1, column: defColumn });
      expect(refs.status).toBe("ok");
      if (refs.status === "ok") {
        expect(
          refs.references.map((reference) => ({
            line: reference.range.start.line,
            column: reference.range.start.column,
          })),
        ).toEqual([
          { line: 1, column: defColumn },
          { line: 2, column: callColumn },
        ]);
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe("C++ configured include roots", () => {
  it("loads Gunship-shaped resolution hints and ranks linked and changed tests", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cg-cpp-gunship-"));
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), "cg-cpp-outside-"));
    const privateRoot = path.join(root, "Source", "Gunship", "Private");
    const model = path.join(privateRoot, "Damage", "Simulation", "GunshipDamageModel.h");
    const test = path.join(privateRoot, "Damage", "Tests", "DamageModelTests.cpp");
    const escapingTest = path.join(privateRoot, "Damage", "Tests", "EscapingHintTests.cpp");
    const outsideHeader = path.join(outside, "Secret.h");
    try {
      await fs.mkdir(path.dirname(model), { recursive: true });
      await fs.mkdir(path.dirname(test), { recursive: true });
      await fs.writeFile(model, "class GunshipDamageModel {};\n", "utf8");
      await fs.writeFile(test, '#include "Damage/Simulation/GunshipDamageModel.h"\nGunshipDamageModel model;\n');
      await fs.writeFile(escapingTest, '#include "Secret.h"\n', "utf8");
      await fs.writeFile(outsideHeader, "class Secret {};\n", "utf8");
      await fs.writeFile(
        path.join(root, "codegraph.config.json"),
        JSON.stringify({
          graph: {
            resolutionHints: ["Source/Gunship/Private", `../${path.basename(outside)}`],
          },
        }),
        "utf8",
      );

      const snapshot = await createAgentSession({
        root,
        buildOptions: { cache: "memory" },
      }).loadProject({ symbolGraph: "skip" });
      const normalizedModel = normalizePath(model);
      const normalizedTest = normalizePath(test);
      const normalizedOutside = normalizePath(outsideHeader);

      expect(snapshot.fileGraph.edges).toContainEqual(
        expect.objectContaining({
          from: normalizedTest,
          to: { type: "file", path: normalizedModel },
        }),
      );
      expect(
        snapshot.fileGraph.edges.some((edge) => edge.to.type === "file" && edge.to.path === normalizedOutside),
      ).toBe(false);

      expect(listCandidateTestFiles(snapshot.index, [normalizedTest], [], { projectRoot: root })).toContainEqual({
        file: normalizedTest,
        confidence: "high",
        reason: "changedTest",
      });
      expect(
        listCandidateTestFiles(snapshot.index, [normalizedModel], [`${normalizedModel}::GunshipDamageModel::0`], {
          projectRoot: root,
        }),
      ).toContainEqual({
        file: normalizedTest,
        confidence: "high",
        reason: "importsChanged",
      });

      // Drop the cached adjacency along with the edges; keeping it would let the
      // full-graph adjacency answer queries this sparse index is meant to lack.
      const { graphAdjacency: _graphAdjacency, ...baseIndex } = snapshot.index;
      const sparseIndex = {
        ...baseIndex,
        graph: { ...snapshot.index.graph, edges: [] },
      };
      expect(
        listCandidateTestFiles(sparseIndex, [normalizedModel], [`${normalizedModel}::GunshipDamageModel::0`], {
          projectRoot: root,
        }),
      ).toContainEqual({
        file: normalizedTest,
        confidence: "high",
        reason: "symbolReference",
      });
    } finally {
      await Promise.all([
        fs.rm(root, { recursive: true, force: true }),
        fs.rm(outside, { recursive: true, force: true }),
      ]);
    }
  });
});

describe("C++ Unicode symbol ranges (C11)", () => {
  it("publishes a UTF-16 string index for a function name preceded by multibyte text", async () => {
    await expectUnicodeSymbolRangeIdentity({
      fileName: "widget.cpp",
      source: "// café ☕ prüfung\n/* über */ int créer() {\n\treturn 1;\n}\n",
      symbolName: "créer",
    });
  });
});

describe("C++20 modules", () => {
  it("resolves import widget without resolutionHints and keeps import std external", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cg-cpp-modules-no-hints-"));
    const declaring = path.join(root, "widget.cpp");
    const importing = path.join(root, "main.cpp");
    try {
      await fs.writeFile(declaring, "export module widget;\n", "utf8");
      await fs.writeFile(importing, "import widget;\nimport std;\n", "utf8");

      const index = await createTestIndexFromFiles(root, [declaring, importing]);
      const fromMain = index.graph.edges.filter((edge) => fileIdentityKey(edge.from) === fileIdentityKey(importing));

      expect(fromMain).toContainEqual(
        expect.objectContaining({
          from: importing.replace(/\\/g, "/"),
          to: { type: "file", path: declaring.replace(/\\/g, "/") },
        }),
      );
      expect(fromMain).toContainEqual(
        expect.objectContaining({
          from: importing.replace(/\\/g, "/"),
          to: { type: "external", name: "std" },
        }),
      );
      expect(fromMain.some((edge) => edge.to.type === "external" && edge.to.name === "widget")).toBe(false);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("leaves a module declared in two files unresolved", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cg-cpp-modules-split-"));
    const first = path.join(root, "alpha.cpp");
    const second = path.join(root, "beta.cpp");
    const importing = path.join(root, "main.cpp");
    try {
      await fs.writeFile(first, "export module shared;\n", "utf8");
      await fs.writeFile(second, "export module shared;\n", "utf8");
      await fs.writeFile(importing, "import shared;\n", "utf8");

      const index = await createTestIndexFromFiles(root, [first, second, importing]);
      const fromMain = index.graph.edges.filter((edge) => fileIdentityKey(edge.from) === fileIdentityKey(importing));

      expect(fromMain.map((edge) => edge.to)).toEqual([{ type: "external", name: "shared" }]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("reports the ambiguous call without adding it to the decoy module's rename", async () => {
    useTypeScriptEngine("a C++ module that two files declare");
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cg-cpp-modules-split-rename-"));
    try {
      const sources: Record<string, string> = {
        "alpha.cpp": "export module shared;\nexport int greet() { return 1; }\n",
        "beta.cpp": "export module shared;\nexport int greet() { return 2; }\n",
        "decoy.cpp": "export module other;\nexport int greet() { return 3; }\n",
        "main.cpp": "import shared;\nint use() { return greet(); }\n",
      };
      for (const [name, text] of Object.entries(sources)) await fs.writeFile(path.join(root, name), text, "utf8");
      const snapshot = await createAgentSession({ root, buildOptions: { cache: "memory" } }).loadProject();
      const column = "export int greet() { return 1; }".indexOf("greet") + 1;

      const rename = async (name: string) => {
        const found = await findReferences(snapshot.index, { file: path.join(root, name), line: 2, column });
        if (found.status !== "ok") throw new Error(`${name}: ${found.reason}`);
        const preview = await previewRenameInSnapshot(snapshot, {
          root,
          handle: symbolId(found.definition),
          newName: "repaint",
        });
        return {
          safe: preview.safe,
          edits: preview.edits.map((edit) => edit.file),
          unsafe: preview.unsafeSites.map(({ reason, provenance, location }) =>
            reason === "unaccounted_occurrence"
              ? `${reason}:${location.file}:${location.range.start.line}:${location.range.start.column}`
              : `${reason}: ${provenance.reason}`,
          ),
        };
      };

      // The call in `main.cpp` may reach either declaration, so the preview cannot prove a rename of one is complete.
      for (const name of ["alpha.cpp", "beta.cpp"]) {
        expect(await rename(name), name).toEqual({
          safe: false,
          edits: [name],
          unsafe: ["unresolved_reference: Reference coverage is partial (unresolved_import)."],
        });
      }
      expect(await rename("decoy.cpp")).toEqual({
        safe: false,
        edits: ["decoy.cpp"],
        unsafe: ["unaccounted_occurrence:main.cpp:2:20"],
      });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("indexes a module declaration and binds first-party imports without treating std as in-repo", async () => {
    useTypeScriptEngine("a C++ module that two files declare");
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cg-cpp-modules-"));
    const declaring = path.join(root, "foo.cpp");
    const importing = path.join(root, "user.cpp");
    try {
      await fs.writeFile(declaring, "export module foo;\n", "utf8");
      await fs.writeFile(importing, "import foo;\nimport std;\n", "utf8");
      await fs.writeFile(
        path.join(root, "codegraph.config.json"),
        JSON.stringify({
          graph: {
            resolutionHints: ["."],
          },
        }),
        "utf8",
      );

      const snapshot = await createAgentSession({
        root,
        buildOptions: { cache: "memory" },
      }).loadProject();
      const normalizedDeclaring = normalizePath(declaring);
      const normalizedImporting = normalizePath(importing);
      const symbols = listSymbols(snapshot.index, { file: declaring });

      expect(symbols).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: "foo",
            kind: "class",
          }),
        ]),
      );
      expect(snapshot.fileGraph.edges).toContainEqual(
        expect.objectContaining({
          from: normalizedImporting,
          to: { type: "file", path: normalizedDeclaring },
        }),
      );
      expect(snapshot.fileGraph.edges).toContainEqual(
        expect.objectContaining({
          from: normalizedImporting,
          to: { type: "external", name: "std" },
        }),
      );
      expect(snapshot.fileGraph.edges.some((edge) => edge.to.type === "external" && edge.to.name === "foo")).toBe(
        false,
      );
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves a module declared in a module-interface file extension", async () => {
    for (const extension of [".cppm", ".ixx", ".mxx"]) {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), "cg-cpp-modules-interface-ext-"));
      try {
        const declaring = path.join(root, `widget${extension}`);
        const importing = path.join(root, "main.cpp");
        await fs.writeFile(declaring, "export module widget;\n", "utf8");
        await fs.writeFile(importing, "import widget;\n", "utf8");

        const index = await createTestIndexFromFiles(root, [declaring, importing]);
        const fromMain = index.graph.edges.filter((edge) => fileIdentityKey(edge.from) === fileIdentityKey(importing));

        expect(fromMain, extension).toContainEqual(
          expect.objectContaining({
            from: importing.replace(/\\/g, "/"),
            to: { type: "file", path: declaring.replace(/\\/g, "/") },
          }),
        );
        expect(
          fromMain.some((edge) => edge.to.type === "external" && edge.to.name === "widget"),
          extension,
        ).toBe(false);
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    }
  });

  it("keeps a named module import external when only an unindexed extension declares it", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cg-cpp-modules-unindexed-ext-"));
    const declaring = path.join(root, "widget.txt");
    const importing = path.join(root, "main.cpp");
    try {
      await fs.writeFile(declaring, "export module widget;\n", "utf8");
      await fs.writeFile(importing, "import widget;\n", "utf8");

      const index = await createTestIndexFromFiles(root, [declaring, importing]);
      const fromMain = index.graph.edges.filter((edge) => fileIdentityKey(edge.from) === fileIdentityKey(importing));

      expect(fromMain.map((edge) => edge.to)).toEqual([{ type: "external", name: "widget" }]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe("C++ implicit this in qualified and bare member calls", () => {
  it("navigates from an out-of-line definition's own name to that definition, including template owners", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cg-cpp-definition-name-"));
    try {
      const file = path.join(root, "c.cpp").replace(/\\/g, "/");
      const lines = [
        "template <class T> struct Box { int f(); };",
        "template <class T> int Box<T>::f() { return 0; }",
        "struct Plain { int g(); };",
        "int Plain::g() { return 1; }",
        "",
      ];
      await fs.writeFile(file, lines.join("\n"), "utf8");
      const index = await buildProjectIndex(root, { cache: "off" });
      for (const [line, name] of [
        [2, "::f"],
        [4, "::g"],
      ] as const) {
        const column = lines[line - 1]!.indexOf(name) + 3;
        const goto = await goToDefinition(index, { file, line, column });
        // The declarator names the definition itself; it is not a member call needing `this`.
        expect(goto.status).toBe("ok");
        if (goto.status === "ok") expect(goto.definition.range.start).toMatchObject({ line, column });
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("gives namespace-qualified and pointer-returning out-of-line definitions their own member identity", async () => {
    useTypeScriptEngine("a C or C++ function that several files declare");
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cg-cpp-nested-qualified-"));
    try {
      const file = path.join(root, "c.cpp").replace(/\\/g, "/");
      const lines = [
        "int one() { return 1; }",
        "int two() { return 2; }",
        "namespace a { struct C { int run(); int* make(); }; }",
        "namespace b { struct C { int run(); }; }",
        "int a::C::run() { return one(); }",
        "int b::C::run() { return two(); }",
        "int* a::C::make() { static int v = one(); return &v; }",
        "",
      ];
      await fs.writeFile(file, lines.join("\n"), "utf8");
      const index = await buildProjectIndex(root, { cache: "off" });
      const graph = await buildSymbolGraphDetailed(index);
      const label = (id: string): string => {
        const node = graph.nodes.get(id);
        const start = Number(id.slice(id.lastIndexOf("::") + 2));
        const line = lines.join("\n").slice(0, start).split("\n").length;
        return `${node?.name}@${line}`;
      };
      const edges = graph.edges
        .filter((edge) => edge.label === "calls" || edge.label === "member_of")
        .map((edge) => `${edge.label} ${label(edge.from)} -> ${label(edge.to)}`)
        .sort();
      // Each definition folds into its own class's declaration; neither borrows the other's.
      expect(edges).toEqual([
        "calls make@3 -> one@1",
        "calls run@3 -> one@1",
        "calls run@4 -> two@2",
        "member_of make@3 -> C@3",
        "member_of run@3 -> C@3",
        "member_of run@4 -> C@4",
      ]);
      const references = await findReferences(index, { file, line: 3, column: lines[2]!.indexOf("run") + 1 });
      expect(references.status).toBe("ok");
      if (references.status !== "ok") throw new Error("Expected a::C::run references");
      expect(references.references.map((reference) => reference.range.start.line).sort((l, r) => l - r)).toEqual([
        3, 5,
      ]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("lets an owner member hide a same-named global in out-of-line bodies across goto, references, and calls", async () => {
    useTypeScriptEngine("a C or C++ function that several files declare");
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cg-cpp-member-hides-global-"));
    try {
      const file = path.join(root, "c.cpp").replace(/\\/g, "/");
      const lines = [
        "int helper(int x) { return x; }",
        "struct Box {",
        "  int helper();",
        "  int run();",
        "  int ok();",
        "  static int shared();",
        "};",
        "int Box::helper() { return 0; }",
        "int Box::run() { return helper(1); }",
        "int Box::ok() { return helper(); }",
        "int outside() { return helper(2); }",
        "int Box::shared() { return helper(3); }",
        "",
      ];
      await fs.writeFile(file, lines.join("\n"), "utf8");
      const index = await buildProjectIndex(root, { cache: "off" });
      const gotoAt = (line: number) =>
        goToDefinition(index, { file, line, column: lines[line - 1]!.indexOf("helper(") + 1 });
      for (const line of [9, 10]) {
        const goto = await gotoAt(line);
        expect(goto.status).toBe("ok");
        if (goto.status === "ok") expect(goto.definition.range.start.line).toBe(3);
      }
      // A static member has no `this`, but the instance member still hides the global.
      expect((await gotoAt(12)).status).toBe("not_found");
      const free = await findReferences(index, { file, line: 1, column: 5 });
      expect(free.status).toBe("ok");
      if (free.status !== "ok") throw new Error("Expected free-function references");
      expect(free.references.map((reference) => reference.range.start.line).sort((a, b) => a - b)).toEqual([1, 11]);
      const graph = await buildSymbolGraphDetailed(index);
      const calls = graph.edges
        .filter((edge) => edge.label === "calls")
        .map(
          (edge) =>
            `${graph.nodes.get(edge.from)?.name}->${edge.to.endsWith("::4") ? "free" : "member"}:${edge.site?.range.start.line}`,
        )
        .sort();
      // `helper(1)` names the zero-parameter member, so it has no edge and no free-function fallback.
      expect(calls).toEqual(["ok->member:10", "outside->free:11"]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("classifies qualified owners by full path and reaches instance members only through the caller's own class or bases", async () => {
    useTypeScriptEngine("a C or C++ function that several files declare");
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cg-cpp-qualified-owner-"));
    const file = normalizePath(path.join(root, "q.cpp"));
    const source = [
      "namespace a { struct C { static int f(); }; }",
      "namespace b { namespace C { int f(); } }",
      "int a::C::f() { return 1; }",
      "int b::C::f() { return 2; }",
      "int free_call() { return b::C::f() + a::C::f(); }",
      "struct Base { int helper(); };",
      "int Base::helper() { return 3; }",
      "struct Derived : Base { int run(); };",
      "struct D { int instance(); };",
      "int D::instance() { return 4; }",
      "int Derived::run() { return Base::helper() + D::instance(); }",
      "",
    ].join("\n");
    try {
      await fs.writeFile(file, source, "utf8");
      const index = await buildProjectIndex(root, { cache: "off" });
      const lines = source.split("\n");
      const targetLine = async (line: number, qualified: string) => {
        const column = lines[line - 1]!.indexOf(qualified) + qualified.lastIndexOf(":") + 2;
        const result = await goToDefinition(index, { file, line, column });
        return result.status === "ok" ? result.definition.range.start.line : null;
      };
      // `b::C` is a namespace even though a class `a::C` is also reachable. A class member resolves
      // to its in-class declaration, as `Base::helper` does below.
      expect(await targetLine(5, "b::C::f")).toBe(4);
      expect(await targetLine(5, "a::C::f")).toBe(1);
      // A base-qualified call reaches the base's instance member; an unrelated class's does not.
      expect(await targetLine(11, "Base::helper")).toBe(6);
      expect(await targetLine(11, "D::instance")).toBeNull();

      const graph = await buildSymbolGraphDetailed(index);
      const callTargets = (caller: string) =>
        graph.edges
          .filter((edge) => edge.label === "calls" && graph.nodes.get(edge.from)?.name === caller)
          .map((edge) => graph.nodes.get(edge.to)?.name)
          .sort();
      expect(callTargets("free_call")).toEqual(["f", "f"]);
      expect(callTargets("run")).toEqual(["helper"]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves instance members only from non-static member functions", async () => {
    useTypeScriptEngine("a likely definition");
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cg-cpp-static-context-"));
    const file = normalizePath(path.join(root, "c.cpp"));
    const source = [
      "struct C {",
      "  int instance();",
      "  static int shared();",
      "  static int s();",
      "  int m();",
      "};",
      "int C::instance() { return 1; }",
      "int C::shared() { return 2; }",
      "int C::s() { return C::instance() + instance() + shared(); }",
      "int C::m() { return C::instance() + instance() + shared(); }",
      "namespace ns { int f(); }",
      "int ns::f() { return C::instance(); }",
      "",
    ].join("\n");
    try {
      await fs.writeFile(file, source, "utf8");
      const index = await buildProjectIndex(root, { cache: "off" });
      const lines = source.split("\n");
      const gotoLine = async (line: number, column: number) =>
        await goToDefinition(index, { file, line, column: column + 1 });
      // A static member function and a namespace-qualified free function have no `this`.
      expect((await gotoLine(9, lines[8]!.indexOf("C::instance") + 3)).status).toBe("not_found");
      expect((await gotoLine(9, lines[8]!.lastIndexOf("instance"))).status).toBe("not_found");
      expect((await gotoLine(12, lines[11]!.indexOf("C::instance") + 3)).status).toBe("not_found");
      const staticCall = await gotoLine(9, lines[8]!.indexOf("shared"));
      expect(staticCall.status === "ok" && staticCall.definition.range.start.line).toBe(3);
      // A non-static member function reaches instance members either way.
      for (const column of [lines[9]!.indexOf("C::instance") + 3, lines[9]!.lastIndexOf("instance")]) {
        const call = await gotoLine(10, column);
        expect(call.status === "ok" && call.definition.range.start.line).toBe(2);
      }

      const graph = await buildSymbolGraphDetailed(index);
      const callees = (caller: string) =>
        graph.edges
          .filter((edge) => edge.label === "calls" && graph.nodes.get(edge.from)?.name === caller)
          .map((edge) => graph.nodes.get(edge.to)?.name)
          .sort();
      expect(callees("s")).toEqual(["shared"]);
      expect(callees("m")).toEqual(["instance", "instance", "shared"]);
      expect(callees("f")).toEqual([]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

it("finds unscoped C++ enumerators in a reopened namespace without taking a scoped or unrelated name", async () => {
  const sources = {
    "api.hpp": [
      "#define API",
      "namespace sdk {",
      "class API Text { public: int mode(); };",
      "enum Whitespace { Collapse, Preserve };",
      "enum class Scoped { Hidden };",
      "}",
      "namespace decoy { enum Whitespace { Collapse, Preserve, Hidden }; }",
    ].join("\n"),
    "api.cpp": [
      '#include "api.hpp"',
      "namespace sdk {",
      "int Text::mode() { return Collapse; }",
      "int hidden() { return Hidden; }",
      "}",
    ].join("\n"),
    "using.cpp": '#include "api.hpp"\nusing namespace sdk;\nint mode() { return Collapse; }\n',
  };
  await withBatch3Fixture("cg-cpp-namespace-enumerator-", sources, async (fixture) => {
    const { index } = await coldSnapshot(fixture.root);
    const collapse = { file: "api.hpp", token: "Collapse", line: 4 };
    const reopened = { file: "api.cpp", token: "Collapse", line: 3 };
    const directed = { file: "using.cpp", token: "Collapse", line: 3 };
    await expectGoto(fixture, index, reopened, collapse);
    await expectGoto(fixture, index, directed, collapse);
    await expectGoto(fixture, index, { file: "api.cpp", token: "Hidden" }, "not_found");
    await expectReferences(fixture, index, collapse, [collapse, reopened, directed], "complete");
  });
});

it("does not select an inherited C++ overload by receiver constness alone", async () => {
  useTypeScriptEngine("a likely definition");
  for (const decoration of ["", "API "]) {
    const sources = {
      "api.hpp": [
        "#define API",
        "namespace sdk {",
        `class ${decoration}Base { public: int get() const; int get(); int unique(); };`,
        `class ${decoration}Derived : public Base { public: int run(); };`,
        "}",
        "namespace decoy { int get(); int unique(); }",
      ].join("\n"),
      "api.cpp": '#include "api.hpp"\nnamespace sdk { int Derived::run() { return get() + unique(); } }\n',
    };
    await withBatch3Fixture("cg-cpp-inherited-const-overloads-", sources, async (fixture) => {
      const { index } = await coldSnapshot(fixture.root);
      await expectGoto(fixture, index, { file: "api.cpp", token: "get" }, "not_found");
      await expectGoto(
        fixture,
        index,
        { file: "api.cpp", token: "unique" },
        { file: "api.hpp", token: "unique", line: 3 },
      );
    });
  }
});

it("opens the exact C++ definition without guessing at an overloaded call", async () => {
  useTypeScriptEngine("a likely definition");
  const sources = {
    "api.hpp": [
      "namespace api {",
      "#define API",
      "class API Counter {",
      "public:",
      "  static int count;",
      "  static void set(int value);",
      "  static void set(double value);",
      "};",
      "}",
      "",
    ].join("\n"),
    "api.cpp": [
      '#include "api.hpp"',
      "namespace api {",
      "int Counter::count = 0;",
      "void Counter::set(int value) { count = value; }",
      "void Counter::set(double value) { count = 1; }",
      "void run() { Counter::set(3); }",
      "template<bool A> int choose() { return A; }",
      "template<bool A, bool B> int choose() { return A && B; }",
      "}",
      "",
    ].join("\n"),
    "decoy.cpp": "namespace other { int count = 7; }\n",
  };
  await withBatch3Fixture("cg-cpp-qualified-declarations-", sources, async (fixture) => {
    const snapshot = await coldSnapshot(fixture.root);
    const { index } = snapshot;
    const at = (line: number, token: string): Place => ({ file: "api.cpp", line, token });
    for (const declaration of [at(4, "set"), at(5, "set"), at(7, "choose"), at(8, "choose")]) {
      await expectGoto(fixture, index, declaration, declaration);
    }
    const member = { file: "api.hpp", line: 5, token: "count" };
    await expectGoto(fixture, index, at(3, "count"), "not_found");
    await expectReferences(fixture, index, member, [member], "partial");
    const position = placeOf(sources, member);
    const rename = await previewRenameInSnapshot(snapshot, {
      root: fixture.root,
      handle: `${member.file}:${position.line}:${position.column}`,
      newName: "total",
    });
    expect(rename.safe).toBe(false);
    const references = await findReferences(index, { file: fixture.files[member.file]!, ...placeOf(sources, member) });
    expect(
      references.status === "ok" && references.referenceCoverage.affectedFiles?.map((file) => path.basename(file)),
    ).toContain("api.cpp");
    await expectGoto(fixture, index, at(6, "set"), "not_found");
  });
});

it("joins C++ static data and namespace variables with their out-of-line definitions", async () => {
  useTypeScriptEngine("a C or C++ function that several files declare");
  const sources = {
    "api.hpp": [
      "struct Counter { static int total; };",
      "template <typename T> struct Box { static T total; };",
      "namespace ns { extern int total; }",
      "struct Decoy { static int total; };",
      "",
    ].join("\n"),
    "api.cpp": [
      '#include "api.hpp"',
      "int Counter::total = 0;",
      "template <typename T> T Box<T>::total = 0;",
      "int ns::total = 0;",
      "int read() { return Counter::total; }",
      "int readNamespace() { return ns::total; }",
      "",
    ].join("\n"),
  };
  await withBatch3Fixture("cg-cpp-static-data-pairs-", sources, async (fixture) => {
    const at = (file: string, line: number): Place => ({ file, line, token: "total" });
    const pairs: [Place, Place[]][] = [
      [at("api.hpp", 1), [at("api.cpp", 2), at("api.cpp", 5)]],
      [at("api.hpp", 2), [at("api.cpp", 3)]],
      [at("api.hpp", 3), [at("api.cpp", 4), at("api.cpp", 6)]],
    ];
    await eachIndexMode(fixture, async (index) => {
      for (const [declaration, uses] of pairs) {
        for (const site of [declaration, ...uses]) {
          await expectGoto(fixture, index, site, declaration);
          await expectReferences(fixture, index, site, [declaration, ...uses], "complete");
        }
      }
      await expectReferences(fixture, index, at("api.hpp", 4), [at("api.hpp", 4)], "complete");
    });
  });
});

it("prefers a nearer C++ declaration over an enumerator of the reopened namespace", async () => {
  useTypeScriptEngine("a name behind a C++ using directive");
  const sources = {
    "api.hpp": "namespace sdk { enum Mode { Ready, Shared }; enum class Strict { Closed }; }\n",
    "other.hpp": "namespace sdk { enum Other { Shared }; }\n",
    "api.cpp": [
      '#include "api.hpp"',
      '#include "other.hpp"',
      "namespace sdk {",
      "int open() { return Ready; }",
      "int hidden(int Ready) { return Ready; }",
      "int twice() { return Shared; }",
      "int scoped() { return Closed; }",
      "}",
      "",
    ].join("\n"),
  };
  await withBatch3Fixture("cg-cpp-enclosing-enumerators-", sources, async (fixture) => {
    const { index } = await coldSnapshot(fixture.root);
    const at = (line: number, token: string, nth = 1): Place => ({ file: "api.cpp", line, token, nth });
    await expectGoto(fixture, index, at(4, "Ready"), { file: "api.hpp", token: "Ready" });
    await expectGoto(fixture, index, at(5, "Ready", 2), at(5, "Ready"));
    await expectGoto(fixture, index, at(6, "Shared"), "not_found");
    await expectGoto(fixture, index, at(7, "Closed"), "not_found");
  });
});

it("updates C++ static data coverage when the qualified definition changes files", async () => {
  useTypeScriptEngine("a C or C++ function that several files declare");
  const sources = {
    "api.hpp": "#define API\nnamespace api { class API Counter { public: static int count; }; }\n",
    "api.cpp": '#include "api.hpp"\nnamespace api { int Counter::count = 0; }\n',
  };
  for (const cache of ["memory", "disk"] as const) {
    await withBatch3Fixture(`cg-cpp-static-data-${cache}-`, sources, async (fixture) => {
      const options = { cache, threads: 1, logLevel: "silent" } as const;
      const definition = fixture.files["api.cpp"]!;
      const moved = path.join(fixture.root, "moved.cpp");
      const request = {
        file: fixture.files["api.hpp"]!,
        ...placeOf(sources, { file: "api.hpp", token: "count" }),
      };
      const coverage = async (index: ProjectIndex) => {
        const result = await findReferences(index, request);
        if (result.status !== "ok") throw new Error("Expected references for Counter::count");
        const { state, affectedFiles } = result.referenceCoverage;
        return { state, affected: affectedFiles?.map((file) => path.basename(file)) ?? [] };
      };
      const expectCoverage = async (affected: string[]) => {
        const actual = await coverage(await buildProjectIndexIncremental(fixture.root, options));
        expect(actual).toEqual({ state: affected.length ? "partial" : "complete", affected });
        expect(actual).toEqual(await coverage(await buildProjectIndex(fixture.root, { ...options, cache: "off" })));
        if (cache === "disk") {
          closeDiskCacheDatabase(fixture.root, options);
          expect(actual).toEqual(await coverage(await buildProjectIndex(fixture.root, options)));
        }
      };
      try {
        await expectCoverage(["api.cpp"]);
        await fs.writeFile(definition, '#include "api.hpp"\nint unrelated = 0;\n');
        await expectCoverage([]);
        await fs.unlink(definition);
        await expectCoverage([]);
        await fs.writeFile(moved, sources["api.cpp"]);
        await expectCoverage(["moved.cpp"]);
        await fs.rename(moved, definition);
        await expectCoverage(["api.cpp"]);
      } finally {
        if (cache === "disk") closeDiskCacheDatabase(fixture.root, options);
        clearMemoryCache();
      }
    });
  }
});

it("uses the same C++ namespace from goto, references and rename at a reopening", async () => {
  useTypeScriptEngine("a name behind a C++ using directive");
  const sources = {
    "api.h": "namespace sdk { namespace model { int run(); } }\n",
    "api.cpp": '#include "api.h"\nnamespace sdk::model { int run() { return 0; } }\n',
    "decoy.cpp": "namespace other::model { int run() { return -1; } }\n",
  };
  await withBatch3Fixture("cg-cpp-namespace-reopening-", sources, async (fixture) => {
    const snapshot = await coldSnapshot(fixture.root);
    for (const token of ["sdk", "model"]) {
      const declaration = { file: "api.h", line: 1, token };
      const reopening = { file: "api.cpp", line: 2, token };
      for (const site of [declaration, reopening]) {
        await expectGoto(fixture, snapshot.index, site, declaration);
        await expectReferences(fixture, snapshot.index, site, [declaration, reopening], "partial");
        const at = placeOf(sources, site);
        const rename = await previewRenameInSnapshot(snapshot, {
          root: fixture.root,
          handle: `${site.file}:${at.line}:${at.column}`,
          newName: "renamed",
        });
        expect(rename.safe).toBe(false);
        expect(rename.target.location.file).toBe("api.h");
        expect(rename.edits.map((edit) => edit.file).sort()).toEqual(["api.cpp", "api.h"]);
      }
    }
    await eachIndexMode(fixture, async (index) => {
      for (const token of ["sdk", "model"]) {
        const declaration = { file: "api.h", line: 1, token };
        const reopening = { file: "api.cpp", line: 2, token };
        await expectGoto(fixture, index, reopening, declaration);
        await expectReferences(fixture, index, reopening, [declaration, reopening], "partial");
      }
    });
  });
});

it("keeps C++ class, alias, enum and namespace renames unsafe when uses are unproven", async () => {
  useTypeScriptEngine("a name behind a C++ using directive");
  const sources = {
    "types.hpp": [
      "#define API",
      "namespace sdk {",
      "class API Widget { public: explicit Widget(int); ~Widget(); };",
      "using Count = int;",
      "enum class Mode { Ready };",
      "namespace nested { inline int value = 1; }",
      "}",
      "namespace decoy { using Count = long; }",
      "",
    ].join("\n"),
    "use.cpp": [
      '#include "types.hpp"',
      "#define FROM_SDK(Name) sdk::Name",
      "sdk::Widget* widget = nullptr;",
      "auto temporary = sdk::Widget(1);",
      "auto allocated = new sdk::Widget(1);",
      "sdk::Count count = 1;",
      "FROM_SDK(Count) opaqueCount = 1;",
      "sdk::Mode mode = sdk::Mode::Ready;",
      "auto opaqueMode = FROM_SDK(Mode)::Ready;",
      "int value = sdk::nested::value;",
      "int opaqueValue = FROM_SDK(nested)::value;",
      "decoy::Count unrelated = 0;",
      "",
    ].join("\n"),
  };
  await withBatch3Fixture("cg-cpp-type-rename-proof-", sources, async (fixture) => {
    const snapshot = await coldSnapshot(fixture.root);
    const use = (token: string, line: number, nth = 1): Place => ({ file: "use.cpp", line, token, nth });
    const entries: { target: Place; unproven: Place[]; found: Place[] }[] = [
      {
        target: { file: "types.hpp", line: 3, token: "Widget" },
        unproven: [use("Widget", 4), use("Widget", 5)],
        found: [use("Widget", 3)],
      },
      {
        target: { file: "types.hpp", line: 4, token: "Count" },
        unproven: [use("Count", 7)],
        found: [use("Count", 6)],
      },
      {
        target: { file: "types.hpp", line: 5, token: "Mode" },
        unproven: [use("Mode", 9)],
        found: [use("Mode", 8), use("Mode", 8, 2)],
      },
      {
        target: { file: "types.hpp", line: 6, token: "nested" },
        unproven: [use("nested", 11)],
        found: [use("nested", 10)],
      },
    ];
    for (const { target, unproven, found } of entries) {
      for (const site of unproven) await expectGoto(fixture, snapshot.index, site, "not_found");
      await expectReferences(fixture, snapshot.index, target, [target, ...found], "partial");
      const request = { file: fixture.files[target.file]!, ...placeOf(sources, target) };
      const hit = await goToDefinition(snapshot.index, request);
      if (hit.status !== "ok") throw new Error(`Missing ${target.token}`);
      const rename = await previewRenameInSnapshot(snapshot, {
        root: fixture.root,
        handle: symbolId(hit.definition),
        newName: `New${target.token}`,
      });
      expect(rename.safe).toBe(false);
      expect(rename.edits.map(({ file, range }) => `${file}:${range.start.line}:${range.start.column}`).sort()).toEqual(
        [target, ...found].map((site) => `${site.file}:${site.line}:${placeOf(sources, site).column}`).sort(),
      );
    }
    const decoy = { file: "types.hpp", line: 8, token: "Count" };
    // The macro's argument has no proven owner, but the explicit decoy spelling is separate.
    await expectReferences(fixture, snapshot.index, decoy, [decoy, use("Count", 12)], "partial");
  });
});

it("keeps C++ function rename unsafe when a block using-directive use is unproven", async () => {
  useTypeScriptEngine("a name behind a C++ using directive");
  const sources = {
    "api.hpp": "namespace toolkit { inline int measure() { return 1; } }\n",
    "use.cpp": [
      '#include "api.hpp"',
      "namespace toolkit { inline int answer = 42; }",
      "int exact() { return toolkit::measure(); }",
      "int broughtIntoScope() { using namespace toolkit; return measure(); }",
      "",
    ].join("\n"),
  };
  await withBatch3Fixture("cg-cpp-rename-using-", sources, async (fixture) => {
    const snapshot = await coldSnapshot(fixture.root);
    const use = (line: number, token: string): Place => ({ file: "use.cpp", line, token });
    const target = { file: "api.hpp", line: 1, token: "measure" };
    await expectGoto(fixture, snapshot.index, use(3, "measure"), target);
    await expectGoto(fixture, snapshot.index, use(4, "measure"), "not_found");
    await expectReferences(fixture, snapshot.index, target, [target, use(3, "measure")], "partial");
    const request = { file: fixture.files["api.hpp"]!, ...placeOf(sources, target) };
    const refs = await findReferences(snapshot.index, request);
    if (refs.status !== "ok") throw new Error("Missing measure references");
    expect(refs.referenceCoverage.affectedFiles).toEqual([fixture.files["use.cpp"]]);
    const rename = await previewRenameInSnapshot(snapshot, {
      root: fixture.root,
      handle: symbolId(refs.definition),
      newName: "RenamedMeasure",
    });
    expect(rename.safe).toBe(false);
    expect(rename.edits.map(({ file, range }) => [file, range.start.line])).toEqual([
      ["api.hpp", 1],
      ["use.cpp", 3],
    ]);
  });
});

it("keeps C++ type names equal when a macro, header, or enclosing namespace changes", async () => {
  const forward = "namespace lib { class Widget; }\n";
  const definition = (decorate: boolean) =>
    `#include "forward.hpp"\n#define API\nnamespace lib { class ${decorate ? "API " : ""}Widget { public: int value; }; }\n`;
  const noType = "namespace client {}\n";
  const hidingType = "namespace client { struct Widget { int other; }; }\n";
  const sources = {
    "forward.hpp": forward,
    "main.hpp": definition(false),
    "moved.hpp": "",
    "shadow.hpp": noType,
    "use.cpp": [
      '#include "main.hpp"',
      '#include "moved.hpp"',
      '#include "shadow.hpp"',
      "lib::Widget* direct;",
      "namespace client { using namespace lib; Widget* local; }",
      "",
    ].join("\n"),
  };
  await withBatch3Fixture("cg-cpp-type-name-cache-", sources, async ({ root, files }) => {
    const settings = { cacheLocation: "project", threads: 1, logLevel: "silent" } as const;
    const edits = [
      { main: definition(false), moved: "", shadow: noType, file: "main.hpp" },
      { main: definition(true), moved: "", shadow: noType, file: "main.hpp" },
      { main: "", moved: definition(true), shadow: noType, file: "moved.hpp" },
      { main: "", moved: definition(true), shadow: hidingType, file: "moved.hpp" },
      { main: definition(false), moved: "", shadow: noType, file: "main.hpp" },
    ];
    const uses = [4, 5].map((line): Site => ({ file: "use.cpp", line, token: "Widget" }));
    try {
      for (const cache of ["memory", "disk"] as const) {
        let previous: (typeof edits)[number] | undefined;
        for (const step of edits) {
          for (const [key, file] of [
            ["main", "main.hpp"],
            ["moved", "moved.hpp"],
            ["shadow", "shadow.hpp"],
          ] as const) {
            if (step[key] === previous?.[key]) continue;
            await fs.writeFile(files[file]!, step[key]);
          }
          previous = step;
          const declaration = { file: step.file, line: 3, token: "Widget" };
          const declarations = [declaration];
          if (step.shadow === hidingType) declarations.push({ file: "shadow.hpp", line: 1, token: "Widget" });
          const probes = { uses, declarations, rename: true, detail: true };
          const cold = await probeAnswers(root, await coldSnapshot(root, settings), probes);
          const text = { "main.hpp": step.main, "moved.hpp": step.moved, "shadow.hpp": step.shadow };
          expect(cold.gotos).toEqual(
            [declaration, declarations.at(-1)!].map(
              (site) => `${site.file}:${site.line}:${placeOf(text, site).column}`,
            ),
          );
          const warm = await buildProjectIndexIncremental(root, { ...settings, cache });
          expect(await probeAnswers(root, await snapshotOf(root, warm), probes)).toEqual(cold);
          if (cache === "disk") {
            closeDiskCacheDatabase(root, settings);
            clearMemoryCache();
            const reopened = await buildProjectIndexIncremental(root, { ...settings, cache });
            expect(await probeAnswers(root, await snapshotOf(root, reopened), probes)).toEqual(cold);
          }
        }
      }
    } finally {
      closeDiskCacheDatabase(root, settings);
    }
  });
});

describe("C++ namespace aliases", () => {
  it("prefers the visible namespace or type prefix over an unrelated global namespace", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cg-cpp-namespace-prefix-"));
    const file = path.join(root, "probe.cpp");
    const lines = [
      "namespace target { int add() { return 1; } }",
      "namespace dm { int add() { return 2; } int onlyGlobal() { return 3; } }",
      "namespace client { namespace dm = target; int f() { return dm::add(); } int bad() { return dm::onlyGlobal(); } }",
      "int g() { return dm::add(); }",
      "namespace outer { namespace dm { int add() { return 4; } } namespace inner { int nested() { return dm::add(); } int nestedBad() { return dm::onlyGlobal(); } } }",
      "namespace types { struct dm { static int add() { return 5; } }; namespace inner { int typed() { return dm::add(); } int typeBad() { return dm::onlyGlobal(); } } }",
      "namespace client { int explicitGlobal() { return ::dm::add(); } }",
    ];
    try {
      await fs.writeFile(file, lines.join("\n") + "\n");
      const index = await buildProjectIndex(root, { cache: "off" });
      const at = async (line: number, name: string, use = false) => {
        const source = lines[line - 1]!;
        const column = (use ? source.lastIndexOf(name) : source.indexOf(name)) + 1;
        return goToDefinition(index, { file, line, column });
      };
      const target = await at(1, "add");
      const global = await at(2, "add");
      const nested = await at(5, "add");
      const typed = await at(6, "add");
      for (const result of [target, global, nested, typed]) expect(result.status).toBe("ok");
      if (target.status !== "ok" || global.status !== "ok" || nested.status !== "ok" || typed.status !== "ok") {
        throw new Error("expected C++ declarations");
      }
      for (const [line, expected] of [
        [3, 1],
        [4, 2],
        [5, 5],
        [6, 6],
        [7, 2],
      ] as const) {
        const result = await at(line, "add", true);
        expect(result.status).toBe("ok");
        if (result.status !== "ok") throw new Error("expected qualified C++ call");
        expect(result.definition.range.start.line).toBe(expected);
      }
      expect((await at(3, "onlyGlobal", true)).status).toBe("not_found");
      expect((await at(5, "onlyGlobal", true)).status).toBe("not_found");
      expect((await at(6, "onlyGlobal", true)).status).toBe("not_found");

      const referencesAt = async (line: number) => {
        const refs = await findReferences(index, { file, line, column: lines[line - 1]!.indexOf("add") + 1 });
        expect(refs.status).toBe("ok");
        if (refs.status !== "ok") throw new Error("expected C++ references");
        return refs.references.map((ref) => ref.range.start.line);
      };
      expect(await referencesAt(1)).toContain(3);
      expect(await referencesAt(1)).not.toContain(4);
      expect(await referencesAt(1)).not.toContain(7);
      expect(await referencesAt(2)).toContain(4);
      expect(await referencesAt(2)).toContain(7);
      expect(await referencesAt(2)).not.toContain(3);
      expect(await referencesAt(2)).not.toContain(5);
      expect(await referencesAt(5)).toContain(5);
      expect(await referencesAt(6)).toContain(6);

      const graph = await buildSymbolGraphDetailed(index);
      const callsFrom = (name: string) =>
        graph.edges
          .filter((edge) => edge.label === "calls" && graph.nodes.get(edge.from)?.name === name)
          .map((edge) => edge.to);
      expect(callsFrom("f")).toEqual([defNodeId(target.definition)]);
      expect(callsFrom("f")).not.toContain(defNodeId(global.definition));
      expect(callsFrom("g")).toEqual([defNodeId(global.definition)]);
      expect(callsFrom("explicitGlobal")).toEqual([defNodeId(global.definition)]);
      expect(callsFrom("nested")).toEqual([defNodeId(nested.definition)]);
      expect(callsFrom("typed")).toEqual([defNodeId(typed.definition)]);
      expect(callsFrom("bad")).toEqual([]);
      expect(callsFrom("nestedBad")).toEqual([]);
      expect(callsFrom("typeBad")).toEqual([]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
  it("follows a namespace alias in goto, references, and calls", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cg-cpp-namespace-alias-"));
    const header = path.join(root, "math.hpp");
    const file = path.join(root, "use.cpp");
    const headerLines = [
      "namespace detailed_math {",
      "  int add(int a, int b) { return a + b; }",
      "}",
      "namespace a {",
      "  namespace b {",
      "    int add(int a, int b) { return a + b; }",
      "  }",
      "}",
      "namespace decoy_ns {",
      "  int add(int a, int b) { return -1; }",
      "}",
    ];
    const lines = [
      '#include "math.hpp"',
      "namespace dm = decoy_ns;",
      "namespace nested = a::b;",
      "namespace outer {",
      "  namespace dm = detailed_math;",
      "  int inside() { return dm::add(1, 2); }",
      "}",
      "int nestedSum() { return nested::add(1, 2); }",
      "int fileScope() { return dm::add(1, 2); }",
      "int qualifiedAlias() { return outer::dm::add(1, 2); }",
    ];
    const columnOf = (sourceLines: string[], line: number): number => sourceLines[line - 1]!.lastIndexOf("add") + 1;
    try {
      await fs.writeFile(header, headerLines.join("\n") + "\n");
      await fs.writeFile(file, lines.join("\n") + "\n");
      const index = await buildProjectIndex(root, { cache: "off" });
      const at = async (target: string, sourceLines: string[], line: number) =>
        goToDefinition(index, { file: target, line, column: columnOf(sourceLines, line) });
      const inside = await at(file, lines, 6);
      const nestedSum = await at(file, lines, 8);
      const fileScope = await at(file, lines, 9);
      const qualifiedAlias = await at(file, lines, 10);
      const decoy = await at(header, headerLines, 10);
      for (const result of [inside, nestedSum, fileScope, qualifiedAlias, decoy]) {
        expect(result.status).toBe("ok");
      }
      if (
        inside.status !== "ok" ||
        nestedSum.status !== "ok" ||
        fileScope.status !== "ok" ||
        qualifiedAlias.status !== "ok" ||
        decoy.status !== "ok"
      ) {
        throw new Error("expected namespace alias targets");
      }
      expect(normalizePath(inside.definition.file)).toBe(normalizePath(header));
      expect(inside.definition.range.start.line).toBe(2);
      expect(nestedSum.definition.range.start.line).toBe(6);
      expect(qualifiedAlias.definition.range.start.line).toBe(2);
      expect(fileScope.definition.range.start.line).toBe(10);
      expect(inside.definition.range.start.line).not.toBe(decoy.definition.range.start.line);
      expect(nestedSum.definition.range.start.line).not.toBe(decoy.definition.range.start.line);

      const useLines = async (target: string, sourceLines: string[], line: number) => {
        const refs = await findReferences(index, { file: target, line, column: columnOf(sourceLines, line) });
        expect(refs.status).toBe("ok");
        if (refs.status !== "ok") throw new Error("expected references");
        return refs.references
          .filter((ref) => fileIdentityKey(ref.file) === fileIdentityKey(file))
          .map((ref) => ref.range.start.line);
      };
      const detailedRefs = await useLines(header, headerLines, 2);
      const nestedRefs = await useLines(header, headerLines, 6);
      const decoyRefs = await useLines(header, headerLines, 10);
      expect(detailedRefs).toEqual(expect.arrayContaining([6, 10]));
      expect(detailedRefs).not.toContain(8);
      expect(detailedRefs).not.toContain(9);
      expect(nestedRefs).toContain(8);
      expect(nestedRefs).not.toContain(6);
      expect(decoyRefs).toContain(9);
      expect(decoyRefs).not.toContain(6);
      expect(decoyRefs).not.toContain(8);
      expect(decoyRefs).not.toContain(10);

      const graph = await buildSymbolGraphDetailed(index);
      const callsFrom = (name: string) =>
        graph.edges
          .filter((edge) => edge.label === "calls" && graph.nodes.get(edge.from)?.name === name)
          .map((edge) => edge.to);
      expect(callsFrom("inside")).toEqual([defNodeId(inside.definition)]);
      expect(callsFrom("nestedSum")).toEqual([defNodeId(nestedSum.definition)]);
      expect(callsFrom("qualifiedAlias")).toEqual([defNodeId(qualifiedAlias.definition)]);
      expect(callsFrom("fileScope")).toEqual([defNodeId(fileScope.definition)]);
      expect(callsFrom("inside")).not.toContain(defNodeId(decoy.definition));
      expect(callsFrom("nestedSum")).not.toContain(defNodeId(decoy.definition));
      expect(callsFrom("qualifiedAlias")).not.toContain(defNodeId(decoy.definition));
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe("C++ namespace receiver ownership", () => {
  const header = [
    "namespace model { struct Node { int measure() const { return 1; } }; }",
    "namespace decoy { struct Node { int measure() const { return -1; } }; }",
  ].join("\n");
  const target: Site = { file: "nodes.hpp", line: 1, token: "measure" };
  const decoy: Site = { ...target, line: 2 };

  it("follows positioned namespace and using declarations without choosing a decoy", async () => {
    const sources = {
      "nodes.hpp": header,
      "late.hpp": "using namespace decoy;\n",
      "use.cpp": [
        '#include "nodes.hpp"',
        "namespace model { int same(Node* p) { return p->measure(); } }",
        "namespace model::inner { int enclosing(Node& r) { return r.measure(); } }",
        "int qualified(model::Node n) { return n.measure(); }",
        "namespace nominated {",
        "using namespace model;",
        "int directive(Node* p) { return p->measure(); }",
        "}",
        "namespace imported {",
        "using model::Node;",
        "int declaration(Node* p) { return p->measure(); }",
        "}",
        "int block() { using namespace model; Node value; return value.measure(); }",
        "int ambiguous() { using namespace model; using namespace decoy; Node value; return value.measure(); }",
        "int unbound(Node* p) { return p->measure(); }",
        "model::Node global;",
        "int count = global.measure();",
        "using namespace model;",
        "int before(Node* p) { return p->measure(); }",
        '#include "late.hpp"',
        "int after(Node* p) { return p->measure(); }",
      ].join("\n"),
    };
    await withBatch3Fixture("cg-cpp-namespaced-owner-", sources, async (fixture) => {
      const snapshot = await coldSnapshot(fixture.root);
      const site = (line: number): Place => ({ file: "use.cpp", line, token: "measure" });
      const uses = [2, 3, 4, 7, 11, 13, 17, 19].map(site);
      for (const use of uses) await expectGoto(fixture, snapshot.index, use, target);
      for (const use of [site(14), site(15), site(21)]) await expectGoto(fixture, snapshot.index, use, "not_found");
      const definition = await goToDefinition(snapshot.index, {
        file: fixture.files["nodes.hpp"]!,
        ...placeOf(sources, target),
      });
      if (definition.status !== "ok") throw new Error("Missing Node::measure");
      const id = defNodeId(definition.definition);
      const calls = snapshot.symbolGraph.edges.filter((edge) => edge.label === "calls" && edge.to === id);
      expect(calls.map(({ site }) => site?.range.start.line).sort((a, b) => (a ?? 0) - (b ?? 0))).toEqual([
        2, 3, 4, 7, 11, 13, 19,
      ]);
      expect(
        snapshot.symbolGraph.callerContextCalls?.filter((call) => call.to === id).map(({ range }) => range.start.line),
      ).toEqual([17]);
      await expectReferences(fixture, snapshot.index, target, [target, ...uses], "partial");
      await expectReferences(fixture, snapshot.index, decoy, [decoy], "partial");
    });
  });

  it("does not nominate a fallback-branch type outside its branch through a block using-directive", async () => {
    useTypeScriptEngine("a likely definition");
    const file = "locale.cpp";
    const lines = [
      "#include <locale>",
      "#if ENABLE_PRIMARY",
      "namespace detail { using std::locale; }",
      "#else",
      "namespace detail { struct locale { int fallback; }; }",
      "void fallback() { using namespace detail; locale* value = nullptr; }",
      "#endif",
      "void read() {",
      "  using namespace detail;",
      "#if ENABLE_PRIMARY",
      "  (void)static_cast<const locale*>(nullptr);",
      "#endif",
      "}",
      "",
    ];
    await withBatch3Fixture("cg-cpp-conditional-type-", { [file]: lines.join("\n") }, async (fixture) => {
      const { index } = await coldSnapshot(fixture.root);
      const at = (line: number): Place => ({ file, line, token: "locale" });
      await expectGoto(fixture, index, at(6), at(5));
      await expectGoto(fixture, index, at(11), "not_found");
    });
  });

  it("finds a forward-declared template argument after a bare macro", async () => {
    const files = {
      "box.hpp": "template<class T> struct Box {};\n",
      "use.cpp": [
        '#include "box.hpp"',
        "#define OPEN namespace lib {",
        "#define CLOSE }",
        "OPEN",
        "class Item;",
        "Box<Item> slot;",
        "struct Known {};",
        "Box<Known> other;",
        "CLOSE",
        "",
      ].join("\n"),
    };
    await withBatch3Fixture("cg-cpp-recovered-type-", files, async (fixture) => {
      const { index } = await coldSnapshot(fixture.root);
      const at = (line: number, token: string): Place => ({ file: "use.cpp", line, token });
      await expectGoto(fixture, index, at(6, "Item"), at(5, "Item"));
      await expectGoto(fixture, index, at(8, "Known"), at(7, "Known"));
    });
  });

  it("does not use an incomplete qualified callable as a type argument", async () => {
    useTypeScriptEngine("a member of a known C or C++ value");
    const files = {
      "api.hpp": [
        "#include <memory>",
        "#define OPEN namespace lib {",
        "#define CLOSE }",
        "#define INLINE",
        "#define NOEXCEPT noexcept",
        "namespace lib {",
        "struct Item { Item(const Item&); Item(Item&&) noexcept; std::shared_ptr<Item> clone(); int value; };",
        "}",
      ].join("\n"),
      "use.cpp": [
        '#include "api.hpp"',
        "template<class T> struct Box {};",
        "OPEN",
        "INLINE Item::Item(const Item& other) : value(other.value) {}",
        "INLINE Item::Item(Item&& other) NOEXCEPT : value(other.value) {}",
        "INLINE std::shared_ptr<Item> Item::clone() { return {}; }",
        "Box<Item> box;",
        "struct Known {};",
        "Box<Known> other;",
        "CLOSE",
      ].join("\n"),
    };
    await withBatch3Fixture("cg-cpp-recovered-constructor-", files, async (fixture) => {
      const { index } = await coldSnapshot(fixture.root);
      const at = (line: number, token: string): Place => ({ file: "use.cpp", line, token });
      await expectGoto(fixture, index, at(6, "Item"), "not_found");
      await expectGoto(fixture, index, at(7, "Item"), "not_found");
      await expectGoto(fixture, index, at(9, "Known"), at(8, "Known"));
    });
  });

  it("preserves template class bindings after a bare macro", async () => {
    const file = "view.hpp";
    const lines = [
      "#include <type_traits>",
      "#define EXPOSE",
      "#define INLINE",
      "#define ATTRIBUTE",
      "namespace detail { inline bool ready() { return false; } }",
      "EXPOSE",
      "/**",
      " * A view of a fixed buffer.",
      " * The default view has no data.",
      " * The other constructors take a buffer pointer.",
      " * The view does not own the buffer.",
      " */",
      "template <typename Item> class View {",
      " private:",
      "  const Item* data_;",
      "  unsigned size_;",
      "",
      " public:",
      "  using value_type = Item;",
      "  using iterator = const Item*;",
      "",
      "  constexpr View() noexcept : data_(nullptr), size_(0) {}",
      "  constexpr View(const Item* value, unsigned count) noexcept",
      "      : data_(value), size_(count) {}",
      "",
      "#if USE_INLINE",
      "  ATTRIBUTE",
      "#endif",
      "  INLINE View(const Item* value) : data_(value) {",
      "#if CHECK",
      "    if (std::is_same<Item, char>::value && !detail::ready()) {",
      "      size_ = 3;",
      "      return;",
      "    }",
      "#endif",
      "    unsigned n = 0;",
      "    while (value[n]) ++n;",
      "    size_ = n;",
      "  }",
      "};",
      "inline bool untouched() { return detail::ready(); }",
    ];
    await withBatch3Fixture("cg-cpp-recovered-template-", { [file]: lines.join("\n") }, async (fixture) => {
      const { index } = await coldSnapshot(fixture.root);
      await expectGoto(fixture, index, { file, line: 15, token: "Item" }, { file, line: 13, token: "Item" });
      await expectGoto(fixture, index, { file, line: 22, token: "data_" }, { file, line: 15, token: "data_" });
      await expectGoto(fixture, index, { file, line: 41, token: "ready" }, { file, line: 5, token: "ready" });
    });
  });

  it("keeps receiver answers equal after namespace and include edits in warm indexes", async () => {
    useTypeScriptEngine("a member of a known C or C++ value");
    const sources = {
      "nodes.hpp": header,
      "entry.hpp": '#include "nodes.hpp"\n#include "late.hpp"\n',
      "late.hpp": "inline void unrelated() { using namespace model; }\n",
      "use.cpp": '#include "entry.hpp"\nnamespace model {\nint read(Node* p) { return p->measure(); }\n}\n',
    };
    await withBatch3Fixture("cg-cpp-namespace-receivers-warm-", sources, async ({ root, files }) => {
      const settings = { threads: 1, logLevel: "silent" } as const;
      const use: Site = { file: "use.cpp", line: 3, token: "measure" };
      const plainUse = sources["use.cpp"].replace("namespace model {", "namespace absent {");
      const absentInclude = sources["use.cpp"].replace('#include "entry.hpp"', "");
      const resolved = `nodes.hpp:1:${placeOf(sources, target).column}`;
      const directedUse = (before: string, after = ""): string =>
        ['#include "nodes.hpp"', before, "int read(Node* p) { return p->measure(); }", after].join("\n");
      const entry = '#include "entry.hpp"';
      const directive = "using namespace model;";
      const positionedCall = `use.cpp:read -> nodes.hpp:measure @use.cpp:3:${placeOf(sources, use).column}`;
      const steps = [
        { file: "use.cpp", source: plainUse, goto: "not_found" },
        { file: "use.cpp", source: sources["use.cpp"], goto: resolved },
        { file: "nodes.hpp", source: header.replace("namespace model {", "namespace moved {"), goto: "not_found" },
        { file: "nodes.hpp", source: header, goto: resolved },
        { file: "entry.hpp", source: "", goto: "not_found" },
        { file: "entry.hpp", source: sources["entry.hpp"], goto: resolved },
        { file: "use.cpp", source: absentInclude, goto: "not_found" },
        { file: "use.cpp", source: directedUse(entry), goto: "not_found" },
        { file: "late.hpp", source: directive, goto: resolved },
        { file: "use.cpp", source: directedUse("", entry), goto: "not_found" },
        { file: "use.cpp", source: directedUse(entry), goto: resolved },
        { file: "late.hpp", source: null, goto: "not_found" },
        { file: "late.hpp", source: directive, goto: resolved },
        { file: "late.hpp", source: sources["late.hpp"], goto: "not_found" },
        { file: "use.cpp", source: directedUse(directive), goto: resolved },
        { file: "use.cpp", source: directedUse("", directive), goto: "not_found" },
        { file: "use.cpp", source: directedUse(directive), goto: resolved },
        { file: "use.cpp", source: sources["use.cpp"], goto: resolved },
      ] as const;
      const probe = { uses: [use], declarations: [target, decoy], rename: true };
      for (const cache of ["memory", "disk"] as const) {
        await fs.writeFile(files["use.cpp"]!, sources["use.cpp"]);
        await buildProjectIndexIncremental(root, { ...settings, cache });
        for (const step of steps) {
          if (step.source === null) await fs.unlink(files[step.file]!);
          else await fs.writeFile(files[step.file]!, step.source);
          const expected = await probeAnswers(root, await coldSnapshot(root), probe);
          const warm = await buildProjectIndexIncremental(root, { ...settings, cache });
          expect(await probeAnswers(root, await snapshotOf(root, warm), probe)).toEqual(expected);
          expect(expected.gotos).toEqual([step.goto]);
          expect(expected.calls).toEqual(step.goto === resolved ? [positionedCall] : []);
          if (cache === "disk") {
            closeDiskCacheDatabase(root, { cache });
            const reopened = await buildProjectIndexIncremental(root, { ...settings, cache });
            expect(await probeAnswers(root, await snapshotOf(root, reopened), probe)).toEqual(expected);
          }
        }
      }
    });
  });
});

it("keeps the C++ receiver definition through warm forward declaration edits", async () => {
  useTypeScriptEngine("a C or C++ function that several files declare");
  const forward = "namespace model { struct Node; }\n";
  const sources = {
    "forward.hpp": forward,
    "nodes.hpp": [
      "namespace model { struct Node { int height() const { return 1; } }; }",
      "namespace decoy { struct Node { int height() const { return -1; } }; }",
    ].join("\n"),
    "use.cpp": [
      '#include "forward.hpp"',
      '#include "nodes.hpp"',
      "namespace other {}",
      "using namespace other;",
      "using namespace model;",
      "int directed(Node* node) { return node->height(); }",
      "int qualified(model::Node& node) { return node.height(); }",
    ].join("\n"),
  };
  await withBatch3Fixture("cg-cpp-forward-receivers-", sources, async ({ root, files }) => {
    const target: Site = { file: "nodes.hpp", line: 1, token: "height" };
    const probe = {
      uses: [6, 7].map((line): Site => ({ file: "use.cpp", line, token: "height" })),
      declarations: [target, { ...target, line: 2 }],
      rename: true,
    };
    const resolved = `nodes.hpp:1:${placeOf(sources, target).column}`;
    const settings = { threads: 1, logLevel: "silent" } as const;
    const steps = [
      { header: forward, gotos: [resolved, resolved] },
      { header: "", gotos: [resolved, resolved] },
      { header: "namespace other { struct Node; }\n", gotos: ["not_found", resolved] },
      { header: "namespace model { struct Node {}; }\n", gotos: ["not_found", "not_found"] },
      { header: forward, gotos: [resolved, resolved] },
    ];
    for (const cache of ["memory", "disk"] as const) {
      for (const { header, gotos } of steps) {
        await fs.writeFile(files["forward.hpp"]!, header);
        const expected = await probeAnswers(root, await coldSnapshot(root), probe);
        expect(expected.gotos).toEqual(gotos);
        const warm = await buildProjectIndexIncremental(root, { ...settings, cache });
        expect(await probeAnswers(root, await snapshotOf(root, warm), probe)).toEqual(expected);
        if (cache === "disk") {
          closeDiskCacheDatabase(root, { cache });
          const reopened = await buildProjectIndexIncremental(root, { ...settings, cache });
          expect(await probeAnswers(root, await snapshotOf(root, reopened), probe)).toEqual(expected);
        }
      }
    }
  });
});

it("uses written C++ loop receiver types without leaking their bindings", async () => {
  useTypeScriptEngine("a member of a known C or C++ value");
  const sources = {
    "nodes.hpp": [
      "namespace model {",
      "struct Node { const Node* next() const; int height() const; };",
      "struct Batch { Node items[2]; };",
      "}",
    ].join("\n"),
    "decoy.hpp": "namespace decoy { struct Node { int height() const; }; }\n",
    "use.cpp": [
      '#include "nodes.hpp"',
      '#include "decoy.hpp"',
      "namespace model {",
      "int traverse(const Node* start, const Batch& batch, decoy::Node* node) {",
      "  int total = 0;",
      "  for (const Node* node = start; node; node = node->next()) total += node->height();",
      "  for (const Node& batch : batch.items) total += batch.height();",
      "  for (Node value : batch.items) total += value.height();",
      "  for (auto value : batch.items) total += value.height();",
      "  return total + node->height();",
      "}",
      "}",
    ].join("\n"),
  };
  await withBatch3Fixture("cg-cpp-loop-receivers-", sources, async (fixture) => {
    const snapshot = await coldSnapshot(fixture.root);
    const site = (line: number, token: string, nth = 1): Place => ({ file: "use.cpp", line, token, nth });
    const height: Place = { file: "nodes.hpp", line: 2, token: "height" };
    const decoy: Place = { file: "decoy.hpp", line: 1, token: "height" };
    await expectGoto(fixture, snapshot.index, site(6, "next"), { ...height, token: "next" });
    for (const line of [6, 7, 8]) await expectGoto(fixture, snapshot.index, site(line, "height"), height);
    await expectGoto(fixture, snapshot.index, site(9, "height"), "not_found");
    await expectGoto(fixture, snapshot.index, site(10, "height"), decoy);
    await expectGoto(fixture, snapshot.index, site(6, "node", 5), site(6, "node"));
    await expectGoto(fixture, snapshot.index, site(7, "batch", 2), site(4, "batch"));
    await expectGoto(fixture, snapshot.index, site(7, "batch", 3), site(7, "batch"));
    await expectGoto(fixture, snapshot.index, site(10, "node"), site(4, "node"));
    await expectReferences(
      fixture,
      snapshot.index,
      site(7, "batch"),
      [site(7, "batch"), site(7, "batch", 3)],
      "complete",
    );
    // A reference or value range-for variable is a function local, never a type.
    const loopLocals = [...snapshot.index.byFile.values()]
      .flatMap((module) => (module.file.endsWith("use.cpp") ? module.locals : []))
      .filter((local) => local.range.start.line === 7 || local.range.start.line === 8)
      .map((local) => `${local.localName}:${local.kind}`);
    expect(loopLocals.sort()).toEqual(["batch:variable", "value:variable"]);
    const callsTo = async (target: Place): Promise<number[]> => {
      const result = await goToDefinition(snapshot.index, {
        file: fixture.files[target.file]!,
        ...placeOf(sources, target),
      });
      if (result.status !== "ok") throw new Error(`Missing ${target.file} ${target.token}`);
      const id = defNodeId(result.definition);
      return snapshot.symbolGraph.edges.flatMap((edge) =>
        edge.label === "calls" && edge.to === id && edge.site ? [edge.site.range.start.line] : [],
      );
    };
    expect((await callsTo(height)).sort((a, b) => a - b)).toEqual([6, 7, 8]);
    expect(await callsTo(decoy)).toEqual([10]);
  });
});

it("keeps C++ loop receiver answers equal in warm and cold builds after loop edits", async () => {
  useTypeScriptEngine("a member of a known C or C++ value");
  const loop = (type: string): string =>
    [
      '#include "nodes.hpp"',
      "int run(const model::Node (&nodes)[2]) {",
      "  int total = 0;",
      `  for (${type} node : nodes) total += node.height();`,
      "  return total;",
      "}",
    ].join("\n");
  const sources = {
    "nodes.hpp": [
      "namespace model { struct Node { int height() const { return 1; } }; }",
      "namespace decoy { struct Node { int height() const { return -1; } }; }",
    ].join("\n"),
    "use.cpp": loop("const model::Node&"),
  };
  await withBatch3Fixture("cg-cpp-warm-loop-receivers-", sources, async ({ root, files }) => {
    const model: Site = { file: "nodes.hpp", line: 1, token: "height" };
    const decoy: Site = { ...model, line: 2 };
    const probe = { uses: [{ file: "use.cpp", line: 4, token: "height" }], declarations: [model, decoy], rename: true };
    const at = (site: Site): string => `nodes.hpp:${site.line}:${placeOf(sources, site).column}`;
    const settings = { threads: 1, logLevel: "silent" } as const;
    const steps = [
      { type: "const model::Node&", goto: at(model) },
      { type: "const decoy::Node&", goto: at(decoy) },
      { type: "auto&", goto: "not_found" },
      { type: "model::Node", goto: at(model) },
    ];
    for (const cache of ["memory", "disk"] as const) {
      for (const { type, goto } of steps) {
        await fs.writeFile(files["use.cpp"]!, loop(type));
        const expected = await probeAnswers(root, await coldSnapshot(root), probe);
        expect(expected.gotos).toEqual([goto]);
        const warm = await buildProjectIndexIncremental(root, { ...settings, cache });
        expect(await probeAnswers(root, await snapshotOf(root, warm), probe)).toEqual(expected);
        if (cache === "disk") {
          closeDiskCacheDatabase(root, { cache });
          const reopened = await buildProjectIndexIncremental(root, { ...settings, cache });
          expect(await probeAnswers(root, await snapshotOf(root, reopened), probe)).toEqual(expected);
        }
      }
    }
  });
});

it("previews a bare C++ macro use without renaming same-spelled variables", async () => {
  useTypeScriptEngine("a C or C++ name beside a macro");
  const sources = {
    "config.hpp": "#pragma once\n#define META_OBJECT\n",
    "widget.hpp": [
      "int META_OBJECT = 0;",
      '#include "config.hpp"',
      "struct Widget {",
      "  META_OBJECT",
      "public:",
      "  Widget() {}",
      "};",
    ].join("\n"),
  };
  await withBatch3Fixture("cg-cpp-bare-macro-rename-", sources, async (fixture) => {
    const decl = { file: "config.hpp", line: 2, token: "META_OBJECT" };
    const use = { file: "widget.hpp", line: 4, token: "META_OBJECT" };
    const snapshot = await coldSnapshot(fixture.root);
    const result = await goToDefinition(snapshot.index, {
      file: fixture.files[use.file]!,
      ...placeOf(sources, use),
    });
    if (result.status !== "ok") throw new Error("Expected the macro definition");
    const rename = await previewRenameInSnapshot(snapshot, {
      root: fixture.root,
      handle: symbolId(result.definition),
      newName: "NEW_META_OBJECT",
    });
    expect(rename.edits.map(({ file, range }) => [file, range.start.line, range.start.column])).toEqual(
      [decl, use].map((site) => {
        const { line, column } = placeOf(sources, site);
        return [site.file, line, column];
      }),
    );
    await fs.writeFile(fixture.files["config.hpp"]!, `${sources["config.hpp"]}#undef META_OBJECT\n`);
    const edited = await coldSnapshot(fixture.root);
    await expectGoto(fixture, edited.index, use, "not_found");
    await expectReferences(fixture, edited.index, decl, [decl], "partial");
  });
});

it("resolves a C++ receiver in a namespace written after a bare macro", async () => {
  // The macro can introduce another outer namespace, but the written namespace is still visible.
  const header = (sameFileDecoy: string): string =>
    [
      "#ifndef API_HPP",
      "#define API_HPP",
      "FMT_BEGIN_NAMESPACE",
      "namespace detail {",
      "class uint128 {",
      " public:",
      "  int high() const;",
      "};",
      "}  // namespace detail",
      sameFileDecoy,
      "FMT_END_NAMESPACE",
      "FMT_BEGIN_NAMESPACE",
      "namespace detail {",
      "namespace dragonbox {",
      "inline int upper(uint128 y) { return y.high(); }",
      "}  // namespace dragonbox",
      "}  // namespace detail",
      "FMT_END_NAMESPACE",
      "#endif",
    ].join("\n");
  const decoy = "namespace other { class uint128 { public: int high() const; }; }";
  const sources = { "api.hpp": header(""), "other.hpp": `${decoy}\n` };
  await withBatch3Fixture("cg-cpp-recovered-namespace-owner-", sources, async (fixture) => {
    const snapshot = await coldSnapshot(fixture.root);
    const high: Place = { file: "api.hpp", line: 7, token: "high" };
    await expectGoto(fixture, snapshot.index, { file: "api.hpp", line: 15, token: "high" }, high);
    // The decoy never takes the use. Unexpanded macro regions can still leave coverage partial.
    await expectReferences(
      fixture,
      snapshot.index,
      { file: "other.hpp", line: 1, token: "high" },
      [{ file: "other.hpp", line: 1, token: "high" }],
      byEngine("a C or C++ list that needs no doubt", "partial", "complete"),
    );
    const target = await goToDefinition(snapshot.index, { file: fixture.files["api.hpp"]!, ...placeOf(sources, high) });
    if (target.status !== "ok") throw new Error("Expected uint128::high");
    const callers = snapshot.symbolGraph.edges.filter(
      (edge) => edge.label === "calls" && edge.to === defNodeId(target.definition),
    );
    expect(callers.map((edge) => edge.site?.range.start.line)).toEqual([15]);

    // A same-file decoy in a different namespace is not a candidate either.
    const withDecoy = { "api.hpp": header(decoy) };
    await fs.writeFile(fixture.files["api.hpp"]!, withDecoy["api.hpp"]);
    const edited = await coldSnapshot(fixture.root);
    const use = placeOf(withDecoy, { file: "api.hpp", line: 15, token: "high" });
    const answer = await goToDefinition(edited.index, { file: fixture.files["api.hpp"]!, ...use });
    expect(answer.status === "ok" && answer.definition.range.start.line).toBe(
      byEngine("a member of a known C or C++ value", false, 7),
    );
  });
});

it("indexes C++ data members written behind pointer, reference, and array declarators", async () => {
  useTypeScriptEngine("a member of a known C or C++ value");
  const sources = {
    "doc.hpp": [
      "namespace lib { struct Doc { int count; }; }",
      "namespace other { struct Holder { lib::Doc* doc_; lib::Doc& ref_; }; }",
    ].join("\n"),
    "node.hpp": [
      '#include "doc.hpp"',
      "namespace lib {",
      "class Node {",
      " public:",
      "  Doc* doc_;",
      "  Doc& ref_;",
      "  Doc items_[4];",
      "  Doc* a_, *b_;",
      "};",
      "inline int read(Node* node) {",
      "  return node->doc_->count + node->ref_.count + node->items_[0].count + node->b_->count;",
      "}",
      "}",
    ].join("\n"),
  };
  await withBatch3Fixture("cg-cpp-declarator-members-", sources, async (fixture) => {
    const snapshot = await coldSnapshot(fixture.root);
    const use = (token: string): Place => ({ file: "node.hpp", line: 11, token });
    for (const [token, line] of [
      ["doc_", 5],
      ["ref_", 6],
      ["items_", 7],
      ["b_", 8],
    ] as const) {
      await expectGoto(fixture, snapshot.index, use(token), { file: "node.hpp", line, token });
    }
    const declaration: Place = { file: "node.hpp", line: 5, token: "doc_" };
    await expectReferences(fixture, snapshot.index, declaration, [declaration, use("doc_")], "complete");
    const decoy: Place = { file: "doc.hpp", line: 2, token: "doc_" };
    await expectReferences(fixture, snapshot.index, decoy, [decoy], "complete");
    const members = [...snapshot.index.byFile.values()]
      .flatMap((module) => (module.file.endsWith("node.hpp") ? module.locals : []))
      .filter((local) => local.kind === "variable")
      .map((local) => `${local.localName}:${local.isMember ? "member" : "local"}`);
    expect(members.sort()).toEqual(["a_:member", "b_:member", "doc_:member", "items_:member", "ref_:member"]);
  });
});

it("keeps the written C++ pointee for field reads after assigning a derived pointer", async () => {
  const sources = {
    "types.hpp": [
      "namespace lib {",
      "struct Base { int amount; };",
      "struct Derived : Base { int amount; };",
      "}",
    ].join("\n"),
    "use.cpp": [
      '#include "types.hpp"',
      "int read(lib::Derived* other) {",
      "  lib::Base* receiver = nullptr;",
      "  receiver = other;",
      "  return receiver->amount + other->amount;",
      "}",
    ].join("\n"),
  };
  await withBatch3Fixture("cg-cpp-assigned-pointer-", sources, async (fixture) => {
    const { index } = await coldSnapshot(fixture.root);
    const base = { file: "types.hpp", line: 2, token: "amount" };
    const derived = { ...base, line: 3 };
    const read = { file: "use.cpp", line: 5, token: "amount" };
    const other = { ...read, nth: 2 };
    await expectGoto(fixture, index, read, base);
    await expectGoto(fixture, index, other, derived);
    await expectReferences(fixture, index, base, [base, read], "complete");
    await expectReferences(fixture, index, derived, [derived, other], "complete");
  });
});

it("renames fields used implicitly in out-of-line methods without editing same-named declarations", async () => {
  const sources = {
    "settings.hpp": [
      "namespace api {",
      "struct Settings {",
      "  int amount, *pointer;",
      "  int& reference;",
      "  int items[2];",
      "  int sum() const;",
      "  int inlineSum() const { return amount; }",
      "  int echo(int amount) const;",
      "};",
      "}",
      "namespace other { struct Settings { int amount; }; }",
    ].join("\n"),
    "settings.cpp": [
      '#include "settings.hpp"',
      "int api::Settings::sum() const { return amount + *pointer + reference + items[0]; }",
      "int read(const api::Settings& a, const other::Settings& b) { return a.amount + b.amount; }",
    ].join("\n"),
  };
  await withBatch3Fixture("cg-cpp-implicit-field-rename-", sources, async (fixture) => {
    const snapshot = await coldSnapshot(fixture.root);
    const header = (line: number, token: string): Place => ({ file: "settings.hpp", line, token });
    const body = (line: number, token: string): Place => ({ file: "settings.cpp", line, token });
    for (const [name, line] of [
      ["amount", 3],
      ["pointer", 3],
      ["reference", 4],
      ["items", 5],
    ] as const) {
      const field = header(line, name);
      const uses = [field, body(2, name)];
      if (name === "amount") uses.push(header(7, name), body(3, name));
      await expectReferences(fixture, snapshot.index, field, uses, "complete");
      const request = { file: fixture.files["settings.hpp"]!, ...placeOf(sources, field) };
      const result = await goToDefinition(snapshot.index, request);
      if (result.status !== "ok") throw new Error(`Expected indexed field ${name}`);
      const preview = await previewRenameInSnapshot(snapshot, {
        root: fixture.root,
        handle: symbolId(result.definition),
        newName: "renamed",
      });
      expect(preview.safe).toBe(true);
      const editedSites = preview.edits.map(
        (edit) => `${edit.file}:${edit.range.start.line}:${edit.range.start.column}`,
      );
      expect(editedSites.sort()).toEqual(
        uses.map((use) => `${use.file}:${use.line}:${placeOf(sources, use).column}`).sort(),
      );
    }
    const parameter = header(8, "amount");
    await expectReferences(fixture, snapshot.index, parameter, [parameter], "complete");
    const decoy = header(11, "amount");
    await expectReferences(
      fixture,
      snapshot.index,
      decoy,
      [decoy, { file: "settings.cpp", line: 3, token: "amount", nth: 2 }],
      "complete",
    );
  });
});

it("keeps an implicit field rename unsafe when macro recovery obscures a same-named local", async () => {
  useTypeScriptEngine("a C or C++ name beside a macro");
  const sources = {
    "method.hpp": "struct Model { int value; int read() const; };\n",
    "method.cpp": [
      '#include "method.hpp"',
      "#define EXEC(...) __VA_ARGS__",
      "int Model::read() const { int value = 1; EXEC(if (false) return value;) return value; }",
    ].join("\n"),
  };
  await withBatch3Fixture("cg-cpp-recovered-field-rename-", sources, async (fixture) => {
    const snapshot = await coldSnapshot(fixture.root);
    const field = { file: "method.hpp", line: 1, token: "value" };
    const request = { file: fixture.files[field.file]!, ...placeOf(sources, field) };
    const result = await findReferences(snapshot.index, request);
    if (result.status !== "ok") throw new Error("Expected the Model field");
    expect(result.referenceCoverage).toMatchObject({
      state: "partial",
      reasons: ["parse_error", "strategy_unavailable"],
      affectedFiles: [fixture.files["method.cpp"]],
    });
    const preview = await previewRenameInSnapshot(snapshot, {
      root: fixture.root,
      handle: symbolId(result.definition),
      newName: "renamed",
    });
    expect(preview.safe).toBe(false);
    expect(preview.edits.map((edit) => edit.file)).toEqual([field.file]);
  });
});

it("keeps C++ pointer member answers equal in warm and cold builds after member edits", async () => {
  const node = (member: string, access = "->"): string =>
    [
      "namespace lib { struct Doc { int count; }; }",
      `namespace lib { class Node { public: ${member} }; }`,
      `inline int read(lib::Node* node) { return node->doc_${access}count; }`,
    ].join("\n");
  const sources = { "node.hpp": node("Doc* doc_;") };
  await withBatch3Fixture("cg-cpp-warm-declarator-members-", sources, async ({ root, files }) => {
    const use: Site = { file: "node.hpp", line: 3, token: "doc_" };
    const declaration: Site = { ...use, line: 2 };
    const count: Site = { ...use, line: 1, token: "count" };
    const settings = { threads: 1, logLevel: "silent" } as const;
    const steps = [
      { member: "Doc doc_;", access: ".", resolved: true },
      { member: "Doc* doc_;", resolved: true },
      { member: "Doc* docs_;", resolved: false },
      { member: "Doc** doc_;", resolved: true },
      { member: "", resolved: false },
      { member: "Doc* doc_;", resolved: true },
    ];
    for (const cache of ["memory", "disk"] as const) {
      for (const { member, access, resolved } of steps) {
        const current = { "node.hpp": node(member, access) };
        await fs.writeFile(files["node.hpp"]!, current["node.hpp"]);
        const probe = {
          uses: [use],
          declarations: resolved ? [declaration, count] : [count],
          rename: true,
          detail: true,
        };
        const expected = await probeAnswers(root, await coldSnapshot(root), probe);
        const expectedGoto = resolved ? `node.hpp:2:${placeOf(current, declaration).column}` : "not_found";
        expect(expected.gotos).toEqual([expectedGoto]);
        const warm = await buildProjectIndexIncremental(root, { ...settings, cache });
        expect(await probeAnswers(root, await snapshotOf(root, warm), probe)).toEqual(expected);
        if (cache === "disk") {
          closeDiskCacheDatabase(root, { cache });
          const reopened = await buildProjectIndexIncremental(root, { ...settings, cache });
          expect(await probeAnswers(root, await snapshotOf(root, reopened), probe)).toEqual(expected);
        }
      }
    }
  });
});

it("resolves C++ data members through the implicit this, as names and as receivers", async () => {
  useTypeScriptEngine("a member of a known C or C++ value");
  const sources = {
    "doc.hpp": [
      "namespace lib { class Doc { public: int Count() const; void Grow(int by); Doc* next_; }; }",
      "namespace other { class Doc { public: int Count() const; void Grow(int by); Doc* next_; }; }",
    ].join("\n"),
    "node.hpp": [
      '#include "doc.hpp"',
      "namespace lib {",
      "class Base { protected: Doc* base_; };",
      "template <class T, int N> class Array { public: T& operator[](int i); };",
      "class Node : public Base {",
      " public:",
      "  int InClass() { return doc_->Count() + base_->Count(); }",
      "  int Param(other::Doc* doc_) { return doc_->Count(); }",
      "  int OutOfLine(int i);",
      " private:",
      "  Doc* doc_;",
      "  Doc items_[4];",
      "  Array<Doc*, 4> slots_;",
      "};",
      "}",
      "namespace other { class Node { int OutOfLine(); Doc* doc_; }; }",
    ].join("\n"),
    "node.cpp": [
      '#include "node.hpp"',
      "namespace lib {",
      "int Node::OutOfLine(int i) {",
      "  doc_->Grow(1);",
      "  this->doc_->next_->Grow(2);",
      "  (*doc_).Grow(3);",
      "  items_[i].Grow(4);",
      "  base_->Grow(5);",
      "  slots_[i]->Grow(6);",
      "  auto f = [this]() { return doc_->Count(); };",
      "  auto g = [doc_ = (other::Doc*)nullptr]() { return doc_->Count(); };",
      "  other::Doc* items_ = nullptr;",
      "  return items_->Count() + f() + g();",
      "}",
      "}",
      "namespace other { int Node::OutOfLine() { return doc_->Count(); } }",
    ].join("\n"),
  };
  await withBatch3Fixture("cg-cpp-implicit-members-", sources, async (fixture) => {
    const { index } = await coldSnapshot(fixture.root);
    const lib = (token: string): Place => ({ file: "doc.hpp", line: 1, token });
    const other = (token: string): Place => ({ file: "doc.hpp", line: 2, token });
    const field: Place = { file: "node.hpp", line: 11, token: "doc_" };
    const cpp = (line: number, token: string, nth = 1): Place => ({ file: "node.cpp", line, token, nth });
    const header = (line: number, token: string, nth = 1): Place => ({ file: "node.hpp", line, token, nth });
    const expectations: Array<[Place, Place | "not_found"]> = [
      [header(7, "doc_"), field],
      [header(7, "Count"), lib("Count")],
      [header(7, "base_"), header(3, "base_")],
      [header(7, "Count", 2), lib("Count")],
      [header(8, "doc_", 2), header(8, "doc_")],
      [header(8, "Count"), other("Count")],
      [cpp(4, "doc_"), field],
      [cpp(4, "Grow"), lib("Grow")],
      [cpp(5, "next_"), lib("next_")],
      [cpp(5, "Grow"), lib("Grow")],
      [cpp(6, "Grow"), lib("Grow")],
      [cpp(7, "items_"), header(12, "items_")],
      [cpp(7, "Grow"), lib("Grow")],
      [cpp(8, "base_"), header(3, "base_")],
      [cpp(8, "Grow"), lib("Grow")],
      [cpp(9, "Grow"), "not_found"],
      [cpp(10, "doc_"), field],
      [cpp(10, "Count"), lib("Count")],
      [cpp(11, "doc_", 2), "not_found"],
      [cpp(11, "Count"), "not_found"],
      [cpp(13, "items_"), cpp(12, "items_")],
      [cpp(13, "Count"), other("Count")],
      [cpp(16, "doc_"), header(16, "doc_")],
      [cpp(16, "Count"), other("Count")],
    ];
    for (const [use, target] of expectations) await expectGoto(fixture, index, use, target);
    const libUses = [header(7, "doc_"), cpp(4, "doc_"), cpp(5, "doc_"), cpp(6, "doc_"), cpp(10, "doc_")];
    await expectReferences(fixture, index, field, [field, ...libUses], cpp(11, "doc_"));
    const items = header(12, "items_");
    await expectReferences(fixture, index, items, [items, cpp(7, "items_")], "complete");
    const otherField = header(16, "doc_");
    await expectReferences(fixture, index, otherField, [otherField, cpp(16, "doc_")], cpp(11, "doc_"));
  });
});

it("keeps C++ qualified names through a type alias or an unindexed namespace off same-named own members", async () => {
  useTypeScriptEngine("a member of a known C or C++ value");
  const sources = {
    "base.hpp": "namespace lib { struct Parent { void check(int); }; }\n",
    "node.hpp": [
      '#include "base.hpp"',
      "namespace lib {",
      "struct Node : Parent {",
      "  using Base = Parent;",
      "  typedef Parent Super;",
      "  void check(int i);",
      "  void Inline(int i) { Base::check(i); }",
      "  void Run(int i);",
      "};",
      "struct Exposed : Parent { typedef Parent Base; using Base::check; };",
      "template<class T> struct Generic { void check(int); };",
      "template<class T> struct Child : Generic<T> {",
      "  using Base = Generic<T>;",
      "  void check(int i) { Base::check(i); }",
      "  using Base::check;",
      "};",
      "}",
    ].join("\n"),
    "node.cpp": [
      '#include "node.hpp"',
      "void lib::Node::check(int i) { Super::check(i); }",
      "void lib::Node::Run(int i) { Base::check(i); ext::check(i); }",
    ].join("\n"),
  };
  await withBatch3Fixture("cg-cpp-qualified-type-alias-", sources, async (fixture) => {
    const { index, symbolGraph } = await coldSnapshot(fixture.root);
    // The alias's written type is not followed; the qualifier never makes its last segment an own member.
    const unresolved: Place[] = [
      { file: "node.hpp", line: 7, token: "check" },
      { file: "node.hpp", line: 10, token: "check" },
      { file: "node.hpp", line: 14, token: "check", nth: 2 },
      { file: "node.hpp", line: 15, token: "check" },
      { file: "node.cpp", line: 2, token: "check", nth: 2 },
      { file: "node.cpp", line: 3, token: "check" },
      { file: "node.cpp", line: 3, token: "check", nth: 2 },
    ];
    for (const use of unresolved) await expectGoto(fixture, index, use, "not_found");
    expect(symbolGraph.edges.filter((edge) => edge.label === "calls")).toEqual([]);
  });
});

it.each(["union", "struct"])(
  "keeps a C++ anonymous %s field rename unsafe when an implicit use is unproven",
  async (aggregate) => {
    useTypeScriptEngine("a C or C++ list that needs no doubt");
    const sources = {
      "node.hpp": `struct Node { void Run(); ${aggregate} { int value; }; };\n`,
      "node.cpp": '#include "node.hpp"\nvoid Node::Run() { value = 3; }\n',
    };
    await withBatch3Fixture("cg-cpp-anonymous-field-", sources, async (fixture) => {
      const snapshot = await coldSnapshot(fixture.root);
      const field = { file: "node.hpp", token: "value" };
      await expectReferences(fixture, snapshot.index, field, [field], "partial");
      const declaration = await goToDefinition(snapshot.index, {
        file: fixture.files["node.hpp"]!,
        ...placeOf(sources, field),
      });
      if (declaration.status !== "ok") throw new Error("Expected the indexed anonymous aggregate field");
      const preview = await previewRenameInSnapshot(snapshot, {
        root: fixture.root,
        handle: symbolId(declaration.definition),
        newName: "renamed",
      });
      expect(preview.safe).toBe(false);
    });
  },
);

it.each([
  ["a base", ""],
  ["a forward-declared base", "struct Base; "],
])("finds inherited field uses of %s only with a proven C++ base definition", async (_, forward) => {
  useTypeScriptEngine("a C or C++ list that needs no doubt", /field uses of a forward-declared base only wit/u);
  const sources = {
    "base.hpp": "namespace app { struct Base { int value; }; }\n",
    "book.hpp": [
      '#include "base.hpp"',
      "namespace app {",
      `${forward}struct Book : Base { void Run(); void Inline() { value = 4; } };`,
      "struct Elsewhere { int value; void Run(); };",
      "}",
    ].join("\n"),
    "book.cpp": [
      '#include "book.hpp"',
      "void app::Book::Run() { value = 3; }",
      "void app::Elsewhere::Run() { value = 5; }",
    ].join("\n"),
  };
  await withBatch3Fixture("cg-cpp-base-field-coverage-", sources, async (fixture) => {
    const snapshot = await coldSnapshot(fixture.root);
    const field = { file: "base.hpp", token: "value" };
    const unrelated = { file: "book.hpp", line: 4, token: "value" };
    await expectGoto(fixture, snapshot.index, { file: "book.cpp", line: 3, token: "value" }, unrelated);
    const inherited = [
      { file: "book.hpp", line: 3, token: "value" },
      { file: "book.cpp", line: 2, token: "value" },
    ];
    await expectReferences(
      fixture,
      snapshot.index,
      field,
      forward ? [field] : [field, ...inherited],
      forward ? "partial" : "complete",
    );
    const declaration = await goToDefinition(snapshot.index, {
      file: fixture.files["base.hpp"]!,
      ...placeOf(sources, field),
    });
    if (declaration.status !== "ok") throw new Error("Expected the indexed base field");
    const preview = await previewRenameInSnapshot(snapshot, {
      root: fixture.root,
      handle: symbolId(declaration.definition),
      newName: "renamed",
    });
    expect(preview.safe).toBe(!forward);
    if (!forward) {
      expect(preview.edits.map(({ file, range }) => [file, range.start.line]).sort()).toEqual([
        ["base.hpp", 1],
        ["book.cpp", 2],
        ["book.hpp", 3],
      ]);
    }
  });
});

it("keeps C++ recovered initializer fields off call edges and respects a parameter over an include", async () => {
  const sources = {
    "values.hpp": "int tuple = 1;\n",
    "use.hpp": [
      '#include "values.hpp"',
      "template<class T> struct Styled {",
      "  const T& value;",
      "  FMT_CONSTEXPR Styled(const T& input) : value(input) {}",
      "};",
      "template<class T> struct Plain {",
      "  T stored;",
      "  FMT_CONSTEXPR Plain(const T& input) : stored(input) {}",
      "};",
      "int read(int tuple) { return tuple; }",
      "int readGlobal() { return tuple; }",
    ].join("\n"),
  };
  await withBatch3Fixture("cg-cpp-recovered-field-edges-", sources, async (fixture) => {
    const { index, symbolGraph } = await coldSnapshot(fixture.root);
    const tuple = { file: "values.hpp", token: "tuple" };
    const read = { file: "use.hpp", line: 10, token: "tuple" };
    await expectGoto(fixture, index, { ...read, nth: 2 }, read);
    await expectGoto(fixture, index, { file: "use.hpp", line: 11, token: "tuple" }, tuple);
    const targets = (label: string, name: string) =>
      symbolGraph.edges.filter((edge) => edge.label === label && symbolGraph.nodes.get(edge.to)?.name === name);
    expect(targets("calls", "value")).toEqual([]);
    expect(targets("calls", "stored")).toEqual([]);
    expect(targets("uses", "tuple").map((edge) => symbolGraph.nodes.get(edge.from)?.name)).toEqual(["readGlobal"]);
  });
});

it("keeps C++ nested owners, static definitions and friend parameters separate from own fields", async () => {
  useTypeScriptEngine("a C or C++ list that needs no doubt");
  const sources = {
    "node.hpp": [
      "struct Doc { void Grow(int); };",
      "struct Other { void Grow(int); static Doc* shared; };",
      "struct Node {",
      "  Doc* field;",
      "  struct Inner { Other* field; void Use(); };",
      "  static Doc* shared;",
      "  void Run();",
      "  static void Shared();",
      "  friend void Peek(Node&, Doc* field) { field->Grow(0); }",
      "};",
    ].join("\n"),
    "node.cpp": [
      '#include "node.hpp"',
      "void Node::Inner::Use() { field->Grow(1); }",
      "void Node::Run() { field->Grow(2); }",
      "Doc* Node::shared = nullptr;",
      "void Node::Shared() { shared->Grow(3); }",
    ].join("\n"),
    "decoy.cpp": '#include "node.hpp"\nDoc* Other::shared = nullptr;\n',
  };
  await withBatch3Fixture("cg-cpp-nested-static-friend-", sources, async (fixture) => {
    const snapshot = await coldSnapshot(fixture.root);
    const outer = { file: "node.hpp", line: 4, token: "field" };
    const outerUse = { file: "node.cpp", line: 3, token: "field" };
    const inner = { file: "node.hpp", line: 5, token: "field" };
    await expectReferences(fixture, snapshot.index, outer, [outer, outerUse], {
      file: "node.cpp",
      line: 2,
      token: "field",
    });
    await expectReferences(fixture, snapshot.index, inner, [inner], "partial");
    const parameter = { file: "node.hpp", line: 9, token: "field" };
    await expectGoto(fixture, snapshot.index, { ...parameter, nth: 2 }, parameter);
    const shared = { file: "node.hpp", line: 6, token: "shared" };
    const definition = { file: "node.cpp", line: 4, token: "shared" };
    const use = { file: "node.cpp", line: 5, token: "shared" };
    await expectGoto(fixture, snapshot.index, definition, shared);
    await expectGoto(fixture, snapshot.index, use, shared);
    await expectReferences(fixture, snapshot.index, shared, [shared, definition, use], "complete");
    const at = { file: fixture.files["node.hpp"]!, ...placeOf(sources, shared) };
    const field = await goToDefinition(snapshot.index, at);
    if (field.status !== "ok") throw new Error("Expected the static member declaration");
    const preview = await previewRenameInSnapshot(snapshot, {
      root: fixture.root,
      handle: symbolId(field.definition),
      newName: "renamed",
    });
    expect(preview.safe).toBe(true);
    expect(preview.edits.map((edit) => [edit.file, edit.range.start.line])).toEqual([
      ["node.cpp", 4],
      ["node.cpp", 5],
      ["node.hpp", 6],
    ]);
  });
});

it("keeps warm and cold C++ field answers equal after base and local edits", async () => {
  useTypeScriptEngine("a C or C++ function that several files declare");
  const baseHeader = (field: string): string =>
    [
      "namespace lib { struct Doc { void Grow(int by); }; }",
      `namespace lib { class Base { protected: ${field} }; }`,
    ].join("\n");
  const nodeHeader = (field: string): string =>
    [
      '#include "base.hpp"',
      '#include "other.hpp"',
      `namespace lib { class Node : public lib::Base { void Run(); ${field} }; }`,
    ].join("\n");
  const body = (local: string): string =>
    ['#include "node.hpp"', "namespace lib {", "void Node::Run() {", `  ${local}`, "  doc_->Grow(1);", "}", "}"].join(
      "\n",
    );
  const sources = {
    "base.hpp": baseHeader(""),
    "node.hpp": nodeHeader(""),
    "other.hpp": "namespace lib { struct Other { void Grow(int by); }; }",
    "node.cpp": body(""),
  };
  await withBatch3Fixture("cg-cpp-warm-implicit-members-", sources, async ({ root, files }) => {
    const uses: Site[] = [
      { file: "node.cpp", line: 5, token: "doc_" },
      { file: "node.cpp", line: 5, token: "Grow" },
    ];
    const baseMember = { file: "base.hpp", line: 2, token: "doc_" };
    const nodeMember = { file: "node.hpp", line: 3, token: "doc_" };
    const localDecl = { file: "node.cpp", line: 4, token: "doc_" };
    const grows = [
      { file: "base.hpp", line: 1, token: "Grow" },
      { file: "other.hpp", line: 1, token: "Grow" },
    ];
    const settings = { threads: 1, logLevel: "silent" } as const;
    const steps = [
      { member: "", base: "", local: "", grow: undefined },
      { member: "", base: "Doc* doc_;", local: "", grow: 1 },
      { member: "", base: "", local: "", grow: undefined },
      { member: "", base: "Doc* doc_;", local: "", grow: 1 },
      { member: "", base: "Doc* doc_;", local: "Other* doc_ = nullptr;", grow: 2 },
      { member: "Doc* doc_;", base: "", local: "", grow: 1 },
      { member: "Other* doc_;", base: "", local: "", grow: 2 },
      { member: "Doc* doc_;", base: "", local: "Other* doc_ = nullptr;", grow: 2 },
      { member: "Doc* doc_;", base: "", local: "", grow: 1 },
    ];
    let previous = sources;
    for (const cache of ["memory", "disk"] as const) {
      for (const { member, base, local, grow } of steps) {
        const current = {
          ...sources,
          "base.hpp": baseHeader(base),
          "node.hpp": nodeHeader(member),
          "node.cpp": body(local),
        };
        for (const file of ["base.hpp", "node.hpp", "node.cpp"] as const) {
          if (current[file] !== previous[file]) await fs.writeFile(files[file]!, current[file]);
        }
        previous = current;
        const declarations = base ? [...grows, baseMember] : grows;
        const probe = { uses, declarations, rename: true, detail: true };
        const expected = await probeAnswers(root, await coldSnapshot(root), probe);
        let field: Place | undefined;
        if (local) field = localDecl;
        else if (member) field = nodeMember;
        else if (base) field = baseMember;
        const growDecl = grow ? grows[grow - 1] : undefined;
        const at = (site: Place | undefined): string =>
          site ? `${site.file}:${site.line}:${placeOf(current, site).column}` : "not_found";
        expect(expected.gotos).toEqual([at(field), at(growDecl)]);
        expect(expected.calls).toEqual(growDecl ? [`node.hpp:Run -> ${growDecl.file}:Grow @${at(uses[1])}`] : []);
        if (base) {
          const sites = field === baseMember ? [at(baseMember), at(uses[0])].sort() : [at(baseMember)];
          expect(expected.references[2]).toEqual({ coverage: "complete", sites });
        }
        const warm = await buildProjectIndexIncremental(root, { ...settings, cache });
        expect(await probeAnswers(root, await snapshotOf(root, warm), probe)).toEqual(expected);
        if (cache === "disk") {
          closeDiskCacheDatabase(root, { cache });
          const reopened = await buildProjectIndexIncremental(root, { ...settings, cache });
          expect(await probeAnswers(root, await snapshotOf(root, reopened), probe)).toEqual(expected);
        }
      }
    }
  });
});

it("records only the positioned C++ base and inherited call targets", async () => {
  const root = path.resolve("tests/edge-corpus/cpp/namespaced-bases");
  const { index, symbolGraph } = await coldSnapshot(root);
  const linesById = new Map<string, number>();
  for (const mod of index.byFile.values()) {
    for (const def of mod.locals) linesById.set(defNodeId(def), def.range.start.line);
  }
  const nodeSite = (id: string) => {
    const node = symbolGraph.nodes.get(id)!;
    return `${path.basename(node.file)}:${linesById.get(id)}:${node.name}`;
  };
  expect(
    symbolGraph.edges
      .filter(({ label }) => label === "extends")
      .map(({ from, to }) => `${nodeSite(from)} -> ${nodeSite(to)}`)
      .sort(),
  ).toEqual([
    "imported.cpp:4:Imported -> base.hpp:2:Base",
    "middle.hpp:3:Middle -> base.hpp:6:Root",
    "middle.hpp:4:Child -> middle.hpp:3:Middle",
    "use.cpp:18:DerivedNested -> use.cpp:17:Inside",
    "use.cpp:24:Compact -> base.hpp:2:Base",
    "use.cpp:29:Expanded -> base.hpp:14:LocalBase",
    "use.cpp:32:Specialized -> base.hpp:9:Generic",
    "use.cpp:37:PartlyQualified -> base.hpp:14:LocalBase",
    "use.cpp:4:Derived -> base.hpp:2:Base",
  ]);
  expect(
    symbolGraph.edges
      .filter(({ label }) => label === "calls")
      .map(({ from, to, site }) => `${symbolGraph.nodes.get(from)?.name}@${site?.range.start.line} -> ${nodeSite(to)}`)
      .sort(),
  ).toEqual([
    "use@7 -> base.hpp:3:run",
    "use@8 -> base.hpp:3:run",
    "use@9 -> base.hpp:3:run",
    "use_chain@14 -> base.hpp:7:read",
    "use_import@5 -> base.hpp:3:run",
    "use_local@30 -> base.hpp:15:visit",
    "use_nested@19 -> use.cpp:17:nested",
    "use_partial@39 -> base.hpp:15:visit",
    "use_partial@40 -> base.hpp:15:visit",
    "use_template@33 -> base.hpp:10:measure",
  ]);
});

it("recomputes positioned C++ ancestors when a base moves, disappears or changes its members", async () => {
  useTypeScriptEngine("a member of a known C or C++ value");
  const first = "namespace app { struct First { int run() { return 1; } }; }";
  const second = "namespace app { struct Second { int run() { return 2; } }; }";
  const emptyFirst = "namespace app { struct First {}; }";
  const sources = {
    "first.hpp": first,
    "second.hpp": "namespace app { struct Second {}; }",
    "decoy.hpp": "namespace noise { struct First { int run() { return -1; } }; }",
    "use.cpp": [
      '#include "first.hpp"',
      '#include "second.hpp"',
      '#include "decoy.hpp"',
      "namespace app { struct Child : First, Second { int call() { return run(); } }; }",
    ].join("\n"),
  };
  await withBatch3Fixture("cg-cpp-positioned-warm-bases-", sources, async ({ root, files }) => {
    const use: Site = { file: "use.cpp", line: 4, token: "run" };
    const decoy: Site = { file: "decoy.hpp", line: 1, token: "run" };
    const cases = [
      { first, include: true, move: false, provider: "first.hpp" },
      { first: first.replace("app", "moved"), include: true, move: false, provider: undefined },
      { first, include: true, move: false, provider: "first.hpp" },
      { first, include: false, move: false, provider: undefined },
      { first, include: true, move: false, provider: "first.hpp" },
      { first: emptyFirst, include: true, move: true, provider: "second.hpp" },
      { first, include: true, move: false, provider: "first.hpp" },
    ];
    try {
      for (const step of cases) {
        const current = {
          ...sources,
          "first.hpp": step.first,
          "second.hpp": step.move ? second : sources["second.hpp"],
          "use.cpp": step.include
            ? sources["use.cpp"]
            : sources["use.cpp"].replace('#include "first.hpp"', "// no include"),
        };
        for (const file of ["first.hpp", "second.hpp", "use.cpp"] as const) {
          await fs.writeFile(files[file]!, current[file]);
        }
        const known = step.provider ? { file: step.provider, line: 1, token: "run" } : undefined;
        const declarations = known ? [decoy, known] : [decoy];
        const probe = { uses: [use], declarations, rename: true, detail: true };
        const read = async (snapshot: AgentProjectSnapshot) => {
          const { symbolGraph } = snapshot;
          const child = [...symbolGraph.nodes.values()].find((node) => node.name === "Child")!;
          const hierarchy = queryTypeHierarchy(symbolGraph, child.id, "super");
          expect(hierarchy.status).toBe("ok");
          const bases =
            hierarchy.status === "ok"
              ? hierarchy.relations.map(({ targetId }) => path.basename(symbolGraph.nodes.get(targetId)!.file)).sort()
              : [];
          return {
            answers: await probeAnswers(root, snapshot, probe),
            bases,
            extends: detailedEdges(root, symbolGraph, "extends"),
          };
        };
        const expected = await read(await coldSnapshot(root));
        const at = (site: Site) => `${site.file}:${site.line}:${placeOf(current, site).column}`;
        expect(expected.answers.gotos).toEqual([known ? at(known) : "not_found"]);
        expect(expected.answers.references[0]).toMatchObject({ sites: [at(decoy)] });
        expect(expected.answers.calls).toEqual(known ? [`use.cpp:call -> ${known.file}:run @${at(use)}`] : []);
        expect(expected.bases).toEqual(
          step.include && !step.first.includes("moved") ? ["first.hpp", "second.hpp"] : ["second.hpp"],
        );
        if (known) {
          const sites = [at(known), at(use)].sort();
          expect(expected.answers.references[1]).toEqual({ coverage: "complete", sites });
          expect(expected.answers.renames[1]).toEqual({ safe: true, sites, warnings: [] });
        }
        for (const warm of WARM_BUILDS) {
          if (warm.name === "disk-cache full build") closeDiskCacheDatabase(root);
          const index = await warm.build(root, { timings: {} });
          expect(await read(await snapshotOf(root, index)), warm.name).toEqual(expected);
        }
      }
    } finally {
      closeDiskCacheDatabase(root);
    }
  });
});

it("keeps C++ type re-exports partial when references through an indirect include are unproven", async () => {
  useTypeScriptEngine("a C or C++ list that needs no doubt");
  await withBatch3Fixture(
    "cg-cpp-type-reexports-",
    {
      "types.hpp": [
        "namespace toolkit {",
        "struct Widget { static int weight(); };",
        "inline int read() { return Widget::weight(); }",
        "using Self = toolkit::Widget;",
        "}",
        "",
      ].join("\n"),
      "decoy.hpp": "namespace decoy { struct Widget {}; }\n",
      "aliases.hpp": '#include "types.hpp"\nnamespace aliases { using toolkit::Widget; }\n',
      "bridge.hpp": '#include "types.hpp"\n',
      "opaque.cpp": [
        '#include "bridge.hpp"',
        "using Indirect = toolkit::Widget;",
        "typedef toolkit::Widget IndirectTypedef;",
        "",
      ].join("\n"),
      "consumer.cpp": [
        '#include "aliases.hpp"',
        '#include "decoy.hpp"',
        "aliases::Widget exported;",
        "decoy::Widget other;",
        "namespace aliases { Widget reopened; }",
        "",
      ].join("\n"),
      "qualifier-reopened.cpp": [
        '#include "aliases.hpp"',
        "namespace aliases { int reopened() { return Widget::weight(); } }",
        "",
      ].join("\n"),
      "qualifier-alias.cpp": [
        '#include "aliases.hpp"',
        "int qualified() { return aliases::Widget::weight(); }",
        "",
      ].join("\n"),
      "direct.cpp": '#include "aliases.hpp"\ntoolkit::Widget direct;\n',
    },
    async (fixture) => {
      const snapshot = await coldSnapshot(fixture.root);
      const { index } = snapshot;
      const at = (file: string, line: number): Place => ({ file, line, token: "Widget" });
      const target = at("types.hpp", 2);
      const decoy = at("decoy.hpp", 1);
      const declaration = at("aliases.hpp", 2);
      const qualified = at("consumer.cpp", 3);
      const reopened = at("consumer.cpp", 5);
      await expectGoto(fixture, index, declaration, target);
      await expectGoto(fixture, index, qualified, target);
      await expectGoto(fixture, index, reopened, target);
      await expectGoto(fixture, index, at("qualifier-reopened.cpp", 2), target);
      await expectGoto(fixture, index, at("qualifier-alias.cpp", 2), target);
      await expectGoto(fixture, index, at("direct.cpp", 2), target);
      const opaqueAlias = at("opaque.cpp", 2);
      await expectGoto(fixture, index, opaqueAlias, target);
      await expectGoto(fixture, index, at("opaque.cpp", 3), target);
      await expectReferences(
        fixture,
        index,
        target,
        [
          target,
          at("types.hpp", 3),
          at("types.hpp", 4),
          declaration,
          qualified,
          reopened,
          at("direct.cpp", 2),
          at("qualifier-alias.cpp", 2),
          at("qualifier-reopened.cpp", 2),
        ],
        "partial",
      );
      await expectReferences(fixture, index, decoy, [decoy, at("consumer.cpp", 4)], "complete");
      const targetRequest = { file: fixture.files[target.file]!, ...placeOf(fixture.sources, target) };
      const references = await findReferences(index, targetRequest);
      if (references.status !== "ok") throw new Error("Expected references to the toolkit type");
      expect(references.referenceCoverage.affectedFiles?.map((file) => path.basename(file))).toEqual(["opaque.cpp"]);
      const hit = await goToDefinition(index, targetRequest);
      if (hit.status !== "ok") throw new Error("Expected the toolkit type declaration");
      const rename = await previewRenameInSnapshot(snapshot, {
        root: fixture.root,
        handle: symbolId(hit.definition),
        newName: "RenamedWidget",
      });
      expect(rename.safe).toBe(false);
      expect(rename.edits.map((edit) => `${edit.file}:${edit.range.start.line}`)).toEqual([
        "aliases.hpp:2",
        "consumer.cpp:3",
        "consumer.cpp:5",
        "direct.cpp:2",
        "qualifier-alias.cpp:2",
        "qualifier-reopened.cpp:2",
        "types.hpp:2",
        "types.hpp:3",
        "types.hpp:4",
      ]);
    },
  );
});

it("keeps unproven C++ type re-exports and qualifiers unsafe and renames proven uses", async () => {
  useTypeScriptEngine("a C or C++ list that needs no doubt");
  const lines = (...source: string[]) => `${source.join("\n")}\n`;
  const at = (file: string, line: number, token = "Widget"): Place => ({ file, line, token });
  const rows: {
    name: string;
    sources: Record<string, string>;
    target: Place;
    uses?: Place[];
    coverage?: "partial";
    unsafeReexports?: string[];
  }[] = [
    {
      name: "template",
      sources: {
        "types.hpp": lines(
          "namespace toolkit { template <class T> class Box { public: using value_type = T; }; }",
          "namespace aliases {",
          "using toolkit::Box;",
          "template <class T> using Boxed = toolkit::Box<T>;",
          "typedef toolkit::Box<int> IntBox;",
          "}",
        ),
        "use.cpp": lines(
          '#include "types.hpp"',
          "aliases::Boxed<int> a;",
          "aliases::IntBox b;",
          "toolkit::Box<long>::value_type c = 0;",
        ),
      },
      target: at("types.hpp", 1, "Box"),
      uses: [at("types.hpp", 3, "Box"), at("types.hpp", 4, "Box"), at("types.hpp", 5, "Box"), at("use.cpp", 4, "Box")],
    },
    {
      name: "chain",
      sources: {
        "types.hpp": "namespace toolkit { class Widget {}; }\n",
        "first.hpp": lines('#include "types.hpp"', "namespace aliases { using toolkit::Widget; }"),
        "next.hpp": lines('#include "first.hpp"', "namespace next { using aliases::Widget; }"),
        "use.cpp": lines('#include "next.hpp"', "next::Widget direct;", "aliases::Widget other;"),
      },
      target: at("types.hpp", 1),
      uses: [at("first.hpp", 2), at("next.hpp", 2), at("use.cpp", 2), at("use.cpp", 3)],
      unsafeReexports: ["first.hpp", "next.hpp"],
    },
    {
      name: "forward",
      sources: {
        "forward.hpp": lines("namespace toolkit { class Widget; }", "namespace aliases { using toolkit::Widget; }"),
        "types.hpp": lines('#include "forward.hpp"', "namespace toolkit { class Widget {}; }"),
        "use.cpp": lines('#include "types.hpp"', "aliases::Widget viaForward;", "toolkit::Widget ordinary;"),
      },
      target: at("types.hpp", 2),
      uses: [at("use.cpp", 3)],
      coverage: "partial",
    },
    {
      name: "macro",
      sources: {
        "types.hpp": "namespace toolkit { class Widget {}; }\n",
        "use.cpp": lines(
          '#include "types.hpp"',
          "#define REEXPORT(T) namespace aliases { using toolkit::T; }",
          "REEXPORT(Widget)",
          "aliases::Widget viaMacro;",
        ),
      },
      target: at("types.hpp", 1),
    },
    {
      name: "class-scope",
      sources: {
        "types.hpp": lines(
          "namespace toolkit {",
          "struct Base { Base(int) {} void f() {} };",
          "struct Derived : Base { using Base::Base; using Base::f; };",
          "}",
        ),
        "use.cpp": lines(
          '#include "types.hpp"',
          "struct Local : toolkit::Base { using toolkit::Base::Base; };",
          "Local a(1);",
          "toolkit::Derived b(2);",
        ),
      },
      target: at("types.hpp", 2, "Base"),
    },
    {
      name: "member-typedef",
      sources: {
        "types.hpp": lines(
          "struct Table {",
          "  typedef int* iterator;",
          "  iterator begin();",
          "};",
          "inline Table::iterator Table::begin() { return iterator(); }",
          "namespace decoy { using iterator = char*; inline iterator f() { return iterator(); } }",
        ),
        "use.cpp": lines('#include "types.hpp"', "int f() { Table t; return t.begin() ? 0 : 1; }"),
      },
      target: at("types.hpp", 2, "iterator"),
      uses: [
        at("types.hpp", 3, "iterator"),
        at("types.hpp", 5, "iterator"),
        { ...at("types.hpp", 5, "iterator"), nth: 2 },
      ],
    },
    {
      name: "nested-class",
      sources: {
        "types.hpp": lines(
          "struct List {",
          "  struct Node { int v; };",
          "  int first();",
          "};",
          "inline int List::first() { return Node{1}.v; }",
          "namespace decoy { struct Node { int v; }; inline int f() { return Node{0}.v; } }",
        ),
        "use.cpp": lines('#include "types.hpp"', "int f() { List list; return list.first(); }"),
      },
      target: at("types.hpp", 2, "Node"),
      uses: [],
      coverage: "partial",
    },
    {
      name: "member-using",
      sources: {
        "types.hpp": lines(
          "struct Buffer {",
          "  using size_type = unsigned long;",
          "  size_type size() const;",
          "};",
          "inline Buffer::size_type Buffer::size() const { return static_cast<size_type>(0); }",
          "namespace decoy { using size_type = int; inline size_type f() { return 0; } }",
        ),
        "use.cpp": lines('#include "types.hpp"', "int f() { Buffer buf; return static_cast<int>(buf.size()); }"),
      },
      target: at("types.hpp", 2, "size_type"),
      uses: [at("types.hpp", 3, "size_type"), at("types.hpp", 5, "size_type")],
      coverage: "partial",
    },
    {
      name: "inline-namespace",
      sources: {
        "types.hpp": lines(
          "namespace toolkit { inline namespace v1 { class Widget {}; } }",
          "namespace aliases { using toolkit::Widget; using W = toolkit::v1::Widget; }",
          "namespace decoy { class Widget {}; }",
        ),
        "use.cpp": lines(
          '#include "types.hpp"',
          "aliases::Widget a;",
          "toolkit::Widget b;",
          "toolkit::v1::Widget c;",
          "aliases::W throughAlias;",
          "decoy::Widget other;",
        ),
      },
      target: at("types.hpp", 1),
      uses: [
        at("types.hpp", 2),
        { ...at("types.hpp", 2), nth: 2 },
        at("use.cpp", 2),
        at("use.cpp", 3),
        at("use.cpp", 4),
      ],
    },
    {
      name: "nested-qualifier",
      sources: {
        "types.hpp": lines("namespace toolkit { struct Widget { struct Inner { static int make(); }; }; }"),
        "use.cpp": lines('#include "types.hpp"', "int a = toolkit::Widget::Inner::make();"),
      },
      target: at("types.hpp", 1, "Inner"),
      uses: [],
      coverage: "partial",
    },
    {
      name: "nested-enum-qualifier",
      sources: {
        "types.hpp": lines("struct Widget { enum class Mode { Fast, Slow }; };"),
        "use.cpp": lines('#include "types.hpp"', "int a = static_cast<int>(Widget::Mode::Fast);"),
      },
      target: at("types.hpp", 1, "Mode"),
      uses: [],
      coverage: "partial",
    },
    {
      name: "local-type-shadow",
      sources: {
        "types.hpp": lines("namespace toolkit { struct Widget { static int weight(); }; }"),
        "use.cpp": lines(
          '#include "types.hpp"',
          "using namespace toolkit;",
          "int f() { struct Widget { static int weight() { return 0; } }; return Widget::weight(); }",
          "int g() { return Widget::weight(); }",
          "int h() { Widget w; return sizeof(w); }",
        ),
      },
      target: at("types.hpp", 1),
      uses: [at("use.cpp", 4), at("use.cpp", 5)],
    },
    {
      name: "local-type-seen-by-every-use",
      sources: {
        "types.hpp": lines("namespace toolkit { struct Widget { static int weight(); }; }"),
        "use.cpp": lines(
          '#include "types.hpp"',
          "using namespace toolkit;",
          "int f() { struct Widget { static int weight() { return 0; } }; return Widget::weight(); }",
          "int h() { Widget w; return sizeof(w); }",
        ),
      },
      target: at("types.hpp", 1),
      uses: [at("use.cpp", 4)],
    },
    {
      name: "qualifier-through-directive",
      sources: {
        "types.hpp": lines("namespace toolkit { struct Widget { static int weight(); struct Inner {}; }; }"),
        "use.cpp": lines('#include "types.hpp"', "using namespace toolkit;", "int a = Widget::weight();", "Widget w;"),
      },
      target: at("types.hpp", 1),
      uses: [at("use.cpp", 3), at("use.cpp", 4)],
    },
  ];
  for (const { name, sources, target, uses, coverage = uses ? "complete" : "partial", unsafeReexports } of rows) {
    await withBatch3Fixture(`cg-cpp-rename-${name}-`, sources, async (fixture) => {
      const snapshot = await coldSnapshot(fixture.root);
      const request = { file: fixture.files[target.file]!, ...placeOf(sources, target) };
      const references = await findReferences(snapshot.index, request);
      if (references.status !== "ok") throw new Error(`Missing declaration references for ${name}`);
      expect(references.referenceCoverage.state, name).toBe(coverage);
      const hit = await goToDefinition(snapshot.index, request);
      if (hit.status !== "ok") throw new Error(`Missing declaration for ${name}`);
      const rename = await previewRenameInSnapshot(snapshot, {
        root: fixture.root,
        handle: symbolId(hit.definition),
        newName: `Renamed${target.token}`,
      });
      expect(rename.safe, name).toBe(coverage === "complete" && !unsafeReexports);
      if (unsafeReexports) {
        // References prove every spelling in the chain; the independent export edit scan is still conservative.
        expect(rename.unsafeSites.map((site) => [site.location.file, site.reason])).toEqual(
          unsafeReexports.map((file) => [file, "unsupported_syntax"]),
        );
      }
      if (!uses) return;
      const exact = [target, ...uses]
        .map((site) => {
          const { line, column } = placeOf(sources, site);
          return `${site.file}:${line}:${column}`;
        })
        .sort();
      expect(
        references.references
          .map(({ file, range }) => `${path.basename(file)}:${range.start.line}:${range.start.column}`)
          .sort(),
      ).toEqual(exact);
      expect(rename.edits.map(({ file, range }) => `${file}:${range.start.line}:${range.start.column}`).sort()).toEqual(
        exact,
      );
    });
  }
});

describe("C++ qualified base calls", () => {
  it("resolves Base::run inside an overriding run to the base and not Decoy", async () => {
    // The temp fixture sits outside the indexed root; only shapes.hpp is a source.
    const fixture = await fs.mkdtemp(path.join(os.tmpdir(), "cg-cpp-base-call-"));
    const root = path.join(fixture, "indexed");
    const file = normalizePath(path.join(root, "shapes.hpp"));
    const lines = [
      "class Base {",
      "public:",
      "  virtual int run() { return 1; }",
      "};",
      "class Decoy {",
      "public:",
      "  int run() { return -1; }",
      "};",
      "class Derived : public Base {",
      "public:",
      "  int run() override { return Base::run() + 1; }",
      "};",
      "",
    ];
    const callLine = 11;
    const baseLine = 3;
    const decoyLine = 7;
    try {
      await fs.mkdir(root);
      await fs.writeFile(file, lines.join("\n"), "utf8");
      const index = await createTestIndexFromFiles(root, [file]);
      const callColumn = lines[callLine - 1]!.indexOf("Base::run") + "Base::".length + 1;
      const baseColumn = lines[baseLine - 1]!.indexOf("run") + 1;
      const decoyColumn = lines[decoyLine - 1]!.indexOf("run") + 1;
      const derivedColumn = lines[callLine - 1]!.indexOf("run") + 1;

      const use = await goToDefinition(index, { file, line: callLine, column: callColumn });
      expect(use.status).toBe("ok");
      if (use.status !== "ok") throw new Error("Expected Base::run");
      expect(normalizePath(use.definition.file)).toBe(file);
      expect(use.definition.range.start.line).toBe(baseLine);

      const baseRefs = await findReferences(index, { file, line: baseLine, column: baseColumn });
      expect(baseRefs.status).toBe("ok");
      if (baseRefs.status !== "ok") throw new Error("Expected Base::run references");
      const baseRefLines = baseRefs.references.map((ref) => ref.range.start.line);
      expect(baseRefLines).toContain(callLine);
      expect(baseRefLines).not.toContain(decoyLine);

      const decoyRefs = await findReferences(index, { file, line: decoyLine, column: decoyColumn });
      expect(decoyRefs.status).toBe("ok");
      if (decoyRefs.status !== "ok") throw new Error("Expected Decoy::run references");
      expect(decoyRefs.references.map((ref) => ref.range.start.line)).not.toContain(callLine);

      const derived = await goToDefinition(index, { file, line: callLine, column: derivedColumn });
      expect(derived.status).toBe("ok");
      if (derived.status !== "ok") throw new Error("Expected Derived::run");
      expect(derived.definition.range.start.line).toBe(callLine);
      const decoy = await goToDefinition(index, { file, line: decoyLine, column: decoyColumn });
      expect(decoy.status).toBe("ok");
      if (decoy.status !== "ok") throw new Error("Expected Decoy::run");

      const graph = await buildSymbolGraphDetailed(index);
      const baseId = defNodeId(use.definition);
      const decoyId = defNodeId(decoy.definition);
      const callsFromDerived = graph.edges.filter(
        (edge) => edge.label === "calls" && edge.from === defNodeId(derived.definition),
      );
      expect(callsFromDerived.map((edge) => edge.to)).toEqual([baseId]);
      expect(graph.edges.some((edge) => edge.label === "calls" && edge.to === decoyId)).toBe(false);
    } finally {
      await fs.rm(fixture, { recursive: true, force: true });
    }
  });
});

describeTypeParameterReceiverRows("cpp", "C++ template parameter beside a same-named class");

describe("C++ template parameter scope", () => {
  const widget = "struct Widget { int hello() { return 1; } };";
  const nestedOutOfLine = [
    "struct T { int ping() { return 1; } };",
    "struct U { int ping() { return 2; } };",
    "template <class T> struct C { template <class U> void f(T t, U u); };",
    "template <class T> template <class U> void C<T>::f(T t, U u) { t.ping(); u.ping(); }",
    "void use() { T t; U u; C<T>* c = nullptr; t.ping(); u.ping(); }",
  ];
  const cases = [
    {
      form: "function template after its class",
      fileName: "scope.cpp",
      lines: [
        widget,
        "template <typename Widget> void generic(Widget& w) { w.hello(); }",
        "void use() { Widget w; generic(w); w.hello(); }",
      ],
      classLine: 1,
      parameterLine: 2,
      insideLine: 2,
      outsideLine: 3,
      name: "Widget",
      member: "hello",
      templateName: "generic",
    },
    {
      form: "function template before its class",
      fileName: "scope.cpp",
      lines: [
        "template <typename Widget> void generic(Widget& w) { w.hello(); }",
        widget,
        "void use() { Widget w; generic(w); w.hello(); }",
      ],
      classLine: 2,
      parameterLine: 1,
      insideLine: 1,
      outsideLine: 3,
      name: "Widget",
      member: "hello",
      templateName: "generic",
    },
    {
      form: "defaulted type parameter",
      fileName: "scope.cpp",
      lines: [
        widget,
        "template <class Widget = int> void generic(Widget& w) { w.hello(); }",
        "void use() { Widget w; generic(w); w.hello(); }",
      ],
      classLine: 1,
      parameterLine: 2,
      insideLine: 2,
      outsideLine: 3,
      name: "Widget",
      member: "hello",
      templateName: "generic",
    },
    {
      form: "variadic type parameter",
      fileName: "scope.cpp",
      lines: [
        widget,
        "template <class... Widget> void generic(Widget... w) { (w.hello(), ...); }",
        "void use() { Widget w; generic(w); w.hello(); }",
      ],
      classLine: 1,
      parameterLine: 2,
      insideLine: 2,
      outsideLine: 3,
      name: "Widget",
      member: "hello",
      templateName: "generic",
    },
    {
      form: "constrained type parameter",
      fileName: "scope.cpp",
      lines: [
        widget,
        "template <class X> concept Ready = requires(X x) { x.hello(); };",
        "template <Ready Widget> void generic(Widget& w) { w.hello(); }",
        "void use() { Widget w; generic(w); w.hello(); }",
      ],
      classLine: 1,
      parameterLine: 3,
      insideLine: 3,
      outsideLine: 4,
      name: "Widget",
      member: "hello",
      templateName: "generic",
    },
    {
      form: "class template",
      fileName: "scope.cpp",
      lines: [
        widget,
        "template <typename Widget> struct Generic { Widget* member; void run(Widget& w) { w.hello(); } };",
        "void use() { Widget w; Generic<Widget>* box = nullptr; w.hello(); }",
      ],
      classLine: 1,
      parameterLine: 2,
      insideLine: 2,
      outsideLine: 3,
      name: "Widget",
      member: "hello",
      templateName: "Generic",
    },
    {
      form: "alias template",
      fileName: "scope.cpp",
      lines: [
        widget,
        "template <typename Widget> using Generic = Widget*;",
        "void use() { Widget w; Generic<Widget> pointer = &w; w.hello(); }",
      ],
      classLine: 1,
      parameterLine: 2,
      insideLine: 2,
      outsideLine: 3,
      name: "Widget",
      member: "hello",
      templateName: "Generic",
    },
    {
      form: "variable template",
      fileName: "scope.cpp",
      lines: [
        widget,
        "template <typename Widget> Widget generic = Widget();",
        "void use() { Widget w; Widget copy = generic<Widget>; w.hello(); }",
      ],
      classLine: 1,
      parameterLine: 2,
      insideLine: 2,
      outsideLine: 3,
      name: "Widget",
      member: "hello",
      templateName: "generic",
    },
    {
      form: "template-template parameter",
      fileName: "scope.cpp",
      lines: [
        widget,
        "template <template <typename> class Widget> struct Generic { Widget<int>* member; };",
        "void use() { Widget w; w.hello(); }",
      ],
      classLine: 1,
      parameterLine: 2,
      insideLine: 2,
      outsideLine: 3,
      name: "Widget",
      member: "hello",
      templateName: "Generic",
    },
    {
      form: "member template",
      fileName: "scope.cpp",
      lines: [
        widget,
        "struct Holder { template <typename Widget> void generic(Widget& w) { w.hello(); } };",
        "void use() { Widget w; w.hello(); }",
      ],
      classLine: 1,
      parameterLine: 2,
      insideLine: 2,
      outsideLine: 3,
      name: "Widget",
      member: "hello",
    },
    {
      form: "out-of-line member definition",
      fileName: "scope.cpp",
      lines: [
        widget,
        "template <typename Widget> struct Box { void f(Widget& w); };",
        "template <typename Widget> void Box<Widget>::f(Widget& w) { w.hello(); }",
        "void use() { Widget w; Box<Widget>* box = nullptr; w.hello(); }",
      ],
      classLine: 1,
      parameterLine: 3,
      insideLine: 3,
      outsideLine: 4,
      name: "Widget",
      member: "hello",
      templateName: "Box",
    },
    {
      form: "nested out-of-line member outer parameter",
      fileName: "scope.cpp",
      lines: nestedOutOfLine,
      classLine: 1,
      parameterLine: 4,
      insideLine: 4,
      outsideLine: 5,
      name: "T",
      member: "ping",
      templateName: "C",
    },
    {
      form: "nested out-of-line member inner parameter",
      fileName: "scope.cpp",
      lines: nestedOutOfLine,
      classLine: 2,
      parameterLine: 4,
      insideLine: 4,
      outsideLine: 5,
      name: "U",
      member: "ping",
      templateName: "C",
    },
    {
      form: "C++ header class and class template",
      fileName: "scope.h",
      lines: [
        "class Allocator { public: int alloc() { return 1; } };",
        "template <typename Allocator> class Container { void call(Allocator& a) { a.alloc(); } };",
        "void use() { Allocator a; Container<Allocator>* c = nullptr; a.alloc(); }",
      ],
      classLine: 1,
      parameterLine: 2,
      insideLine: 2,
      outsideLine: 3,
      name: "Allocator",
      member: "alloc",
      templateName: "Container",
    },
  ];

  it.each(cases)("binds $form type uses only within the template", async (entry) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cg-cpp-template-scope-"));
    const file = path.join(root, entry.fileName);
    const column = (line: number, occurrence = 0): number => {
      let start = -1;
      for (let index = 0; index <= occurrence; index += 1) {
        start = entry.lines[line - 1]!.indexOf(entry.name, start + 1);
      }
      if (start < 0) throw new Error(`Missing ${entry.name} in ${entry.form} line ${line}`);
      return start + 1;
    };
    const nameColumns = (line: number): number[] => {
      const columns: number[] = [];
      const text = entry.lines[line - 1]!;
      for (
        let start = text.indexOf(entry.name);
        start >= 0;
        start = text.indexOf(entry.name, start + entry.name.length)
      ) {
        columns.push(start + 1);
      }
      return columns;
    };
    const inside = { file, line: entry.insideLine, column: column(entry.insideLine, 1) };
    const outside = { file, line: entry.outsideLine, column: column(entry.outsideLine) };
    try {
      await fs.writeFile(file, entry.lines.join("\n") + "\n");
      const index = await buildProjectIndex(root, { cache: "off" });
      const insideDefinition = await goToDefinition(index, inside);
      expect(insideDefinition.status).toBe("ok");
      if (insideDefinition.status !== "ok") throw new Error("Expected the template parameter");
      expect(insideDefinition.definition.range.start.line).toBe(entry.parameterLine);
      expect(insideDefinition.definition.range.start.column).toBe(column(entry.parameterLine));
      for (const useColumn of nameColumns(entry.insideLine).slice(2)) {
        const resolved = await goToDefinition(index, { file, line: entry.insideLine, column: useColumn });
        expect(resolved.status).toBe("ok");
        if (resolved.status !== "ok") throw new Error("Expected another template parameter use");
        expect(resolved.definition.range.start.line).toBe(entry.parameterLine);
        expect(resolved.definition.range.start.column).toBe(column(entry.parameterLine));
      }

      const outsideDefinition = await goToDefinition(index, outside);
      expect(outsideDefinition.status).toBe("ok");
      if (outsideDefinition.status !== "ok") throw new Error("Expected the class outside the template");
      expect(outsideDefinition.definition.range.start.line).toBe(entry.classLine);
      expect(outsideDefinition.definition.range.start.column).toBe(column(entry.classLine));
      for (const useColumn of nameColumns(entry.outsideLine).slice(1)) {
        const resolved = await goToDefinition(index, { file, line: entry.outsideLine, column: useColumn });
        expect(resolved.status).toBe("ok");
        if (resolved.status !== "ok") throw new Error("Expected another outside class use");
        expect(resolved.definition.range.start.line).toBe(entry.classLine);
        expect(resolved.definition.range.start.column).toBe(column(entry.classLine));
      }

      const classReferences = await findReferences(index, {
        file,
        line: entry.classLine,
        column: column(entry.classLine),
      });
      expect(classReferences.status).toBe("ok");
      if (classReferences.status !== "ok") throw new Error("Expected class references");
      expect(classReferences.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
      const references = classReferences.references.map((ref) => ref.range.start);
      for (const useColumn of nameColumns(entry.outsideLine)) {
        expect(references).toContainEqual(expect.objectContaining({ line: entry.outsideLine, column: useColumn }));
      }
      for (const useColumn of nameColumns(entry.insideLine)) {
        expect(references).not.toContainEqual(expect.objectContaining({ line: entry.insideLine, column: useColumn }));
      }

      const parameterReferences = await findReferences(index, {
        file,
        line: entry.parameterLine,
        column: column(entry.parameterLine),
      });
      expect(parameterReferences.status).toBe("ok");
      if (parameterReferences.status !== "ok") throw new Error("Expected template parameter references");
      expect(parameterReferences.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
      const parameterSites = parameterReferences.references.map((ref) => ref.range.start);
      for (const useColumn of nameColumns(entry.insideLine).slice(1)) {
        expect(parameterSites).toContainEqual(expect.objectContaining({ line: entry.insideLine, column: useColumn }));
      }
      for (const useColumn of nameColumns(entry.outsideLine)) {
        expect(parameterSites).not.toContainEqual(
          expect.objectContaining({ line: entry.outsideLine, column: useColumn }),
        );
      }

      const scope = buildScopeIndexFromSource(file, entry.lines.join("\n") + "\n", CPP_SUPPORT);
      const templateName = entry.templateName;
      if (templateName) {
        const templateLine = entry.lines.findIndex((line) => line.includes(templateName)) + 1;
        expect(scope.allScopes[0]?.map.get(templateName)?.def?.start.line).toBe(templateLine);
        const useColumn = entry.lines[entry.outsideLine - 1]!.indexOf(templateName);
        if (useColumn >= 0) {
          const resolved = await goToDefinition(index, {
            file,
            line: entry.outsideLine,
            column: useColumn + 1,
          });
          expect(resolved.status).toBe("ok");
          if (resolved.status !== "ok") throw new Error("Expected the template's own name");
          expect(resolved.definition.range.start.line).toBe(templateLine);
        }
      } else {
        expect(
          scope.allScopes.some(
            (owner) => owner.kind === "member" && owner.map.get("generic")?.def?.start.line === entry.parameterLine,
          ),
        ).toBe(true);
      }

      const graph = await buildSymbolGraphDetailed(index);
      const classMember = index.byFile
        .get(fileIdentityKey(file))
        ?.locals.find((local) => local.localName === entry.member && local.range.start.line === entry.classLine);
      expect(classMember).toBeDefined();
      const memberCalls = graph.edges.filter(
        (edge) => edge.label === "calls" && edge.to === (classMember ? defNodeId(classMember) : null),
      );
      expect(memberCalls.some((edge) => graph.nodes.get(edge.from)?.name === "use")).toBe(true);
      expect(memberCalls.every((edge) => graph.nodes.get(edge.from)?.name === "use")).toBe(true);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    {
      form: "non-type parameter",
      lines: [
        "constexpr int Count = 7;",
        "template <int Count> struct Sized { int value = Count; };",
        "int ordinary = Count;",
      ],
      declarationLine: 1,
      templateLine: 2,
      outsideLine: 3,
    },
    {
      form: "defaulted non-type parameter",
      lines: [
        "constexpr int Count = 7;",
        "template <int Count = 3> struct Sized { int value = Count; };",
        "int ordinary = Count;",
      ],
      declarationLine: 1,
      templateLine: 2,
      outsideLine: 3,
    },
    {
      form: "variadic non-type parameter",
      lines: [
        "constexpr int Count = 7;",
        "template <int... Count> struct Sized { static constexpr int value = (Count + ...); };",
        "int ordinary = Count;",
      ],
      declarationLine: 1,
      templateLine: 2,
      outsideLine: 3,
    },
    {
      form: "named-type non-type parameter",
      lines: [
        "struct Token { int value; };",
        "constexpr Token Count{7};",
        "template <Token Count> struct Sized { static constexpr int value = Count.value; };",
        "int ordinary = Count.value;",
      ],
      declarationLine: 2,
      templateLine: 3,
      outsideLine: 4,
    },
  ])("keeps $form inside its template instead of replacing a same-named value", async (entry) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cg-cpp-template-value-scope-"));
    const file = path.join(root, "value.cpp");
    const declaration = {
      file,
      line: entry.declarationLine,
      column: entry.lines[entry.declarationLine - 1]!.indexOf("Count") + 1,
    };
    const parameter = {
      file,
      line: entry.templateLine,
      column: entry.lines[entry.templateLine - 1]!.indexOf("Count") + 1,
    };
    const inside = {
      file,
      line: entry.templateLine,
      column: entry.lines[entry.templateLine - 1]!.lastIndexOf("Count") + 1,
    };
    const outside = { file, line: entry.outsideLine, column: entry.lines[entry.outsideLine - 1]!.indexOf("Count") + 1 };
    try {
      await fs.writeFile(file, entry.lines.join("\n") + "\n");
      const index = await buildProjectIndex(root, { cache: "off" });
      const scope = buildScopeIndexFromSource(file, entry.lines.join("\n") + "\n", CPP_SUPPORT);
      expect(scope.allScopes[0]?.map.get("Sized")?.def?.start.line).toBe(entry.templateLine);
      const insideDefinition = await goToDefinition(index, inside);
      expect(insideDefinition.status).toBe("ok");
      if (insideDefinition.status !== "ok") throw new Error("Expected the template value parameter");
      expect(insideDefinition.definition.range.start.line).toBe(parameter.line);
      expect(insideDefinition.definition.range.start.column).toBe(parameter.column);
      const outsideDefinition = await goToDefinition(index, outside);
      expect(outsideDefinition.status).toBe("ok");
      if (outsideDefinition.status !== "ok") throw new Error("Expected the enclosing value");
      expect(outsideDefinition.definition.range.start.line).toBe(declaration.line);
      expect(outsideDefinition.definition.range.start.column).toBe(declaration.column);

      const refs = await findReferences(index, declaration);
      expect(refs.status).toBe("ok");
      if (refs.status !== "ok") throw new Error("Expected enclosing value references");
      expect(refs.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
      const sites = refs.references.map((ref) => ref.range.start);
      expect(sites).toContainEqual(expect.objectContaining({ line: outside.line, column: outside.column }));
      expect(sites).not.toContainEqual(expect.objectContaining({ line: parameter.line, column: parameter.column }));
      expect(sites).not.toContainEqual(expect.objectContaining({ line: inside.line, column: inside.column }));
      const parameterRefs = await findReferences(index, parameter);
      expect(parameterRefs.status).toBe("ok");
      if (parameterRefs.status !== "ok") throw new Error("Expected template value references");
      expect(parameterRefs.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
      expect(parameterRefs.references.map((ref) => ref.range.start)).toContainEqual(
        expect.objectContaining({ line: inside.line, column: inside.column }),
      );
      expect(parameterRefs.references.map((ref) => ref.range.start)).not.toContainEqual(
        expect.objectContaining({ line: outside.line, column: outside.column }),
      );
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps an inner template-template parameter in its parameter list, not the enclosing class", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cg-cpp-inner-template-"));
    const file = path.join(root, "nested.cpp");
    const lines = [
      widget,
      "template <template <class Widget, class Alias = Widget> class Factory> struct Box { Widget value; Factory<Widget> built; };",
      "void use() { Widget w; w.hello(); }",
    ];
    const columns: number[] = [];
    for (
      let start = lines[1]!.indexOf("Widget");
      start >= 0;
      start = lines[1]!.indexOf("Widget", start + "Widget".length)
    ) {
      columns.push(start + 1);
    }
    const innerParameter = { file, line: 2, column: columns[0]! };
    const innerDefault = { file, line: 2, column: columns[1]! };
    const bodyUse = { file, line: 2, column: columns[2]! };
    const bodyArgument = { file, line: 2, column: columns[3]! };
    const outerUse = { file, line: 3, column: lines[2]!.indexOf("Widget") + 1 };
    const classDeclaration = { file, line: 1, column: lines[0]!.indexOf("Widget") + 1 };
    try {
      await fs.writeFile(file, lines.join("\n") + "\n");
      const index = await buildProjectIndex(root, { cache: "off" });
      for (const position of [innerDefault, bodyUse, bodyArgument, outerUse]) {
        const result = await goToDefinition(index, position);
        expect(result.status).toBe("ok");
        if (result.status !== "ok") throw new Error("Expected the inner parameter or outer class");
        const expected = position === innerDefault ? innerParameter : classDeclaration;
        expect(result.definition.range.start.line).toBe(expected.line);
        expect(result.definition.range.start.column).toBe(expected.column);
      }

      const factoryUse = { file, line: 2, column: lines[1]!.lastIndexOf("Factory") + 1 };
      const factory = await goToDefinition(index, factoryUse);
      expect(factory.status).toBe("ok");
      if (factory.status !== "ok") throw new Error("Expected the outer template-template parameter");
      expect(factory.definition.range.start.column).toBe(lines[1]!.indexOf("Factory") + 1);

      const classRefs = await findReferences(index, classDeclaration);
      expect(classRefs.status).toBe("ok");
      if (classRefs.status !== "ok") throw new Error("Expected class references");
      expect(classRefs.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
      const classSites = classRefs.references.map((ref) => ref.range.start);
      for (const position of [bodyUse, bodyArgument, outerUse]) {
        expect(classSites).toContainEqual(expect.objectContaining({ line: position.line, column: position.column }));
      }
      for (const position of [innerParameter, innerDefault]) {
        expect(classSites).not.toContainEqual(
          expect.objectContaining({ line: position.line, column: position.column }),
        );
      }
      const innerRefs = await findReferences(index, innerParameter);
      expect(innerRefs.status).toBe("ok");
      if (innerRefs.status !== "ok") throw new Error("Expected inner parameter references");
      expect(innerRefs.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
      const innerSites = innerRefs.references.map((ref) => ref.range.start);
      expect(innerSites).toContainEqual(
        expect.objectContaining({ line: innerDefault.line, column: innerDefault.column }),
      );
      expect(innerSites).not.toContainEqual(expect.objectContaining({ line: bodyUse.line, column: bodyUse.column }));

      const graph = await buildSymbolGraphDetailed(index);
      const member = index.byFile.get(fileIdentityKey(file))?.locals.find((local) => local.localName === "hello");
      expect(member).toBeDefined();
      const calls = graph.edges.filter(
        (edge) => edge.label === "calls" && edge.to === (member ? defNodeId(member) : null),
      );
      expect(calls.map((edge) => graph.nodes.get(edge.from)?.name)).toEqual(["use"]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("does not mistake an unnamed template value parameter's type for a declaration", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cg-cpp-anonymous-template-"));
    const file = path.join(root, "anonymous.cpp");
    const lines = [
      "struct Tag { int ping() { return 1; } };",
      "template <Tag> struct Anonymous { Tag member; };",
      "void use() { Tag t; t.ping(); }",
    ];
    const declaration = { file, line: 1, column: lines[0]!.indexOf("Tag") + 1 };
    const parameterType = { file, line: 2, column: lines[1]!.indexOf("Tag") + 1 };
    const bodyType = { file, line: 2, column: lines[1]!.lastIndexOf("Tag") + 1 };
    const outsideType = { file, line: 3, column: lines[2]!.indexOf("Tag") + 1 };
    try {
      await fs.writeFile(file, lines.join("\n") + "\n");
      const index = await buildProjectIndex(root, { cache: "off" });
      for (const position of [parameterType, bodyType, outsideType]) {
        const resolved = await goToDefinition(index, position);
        expect(resolved.status).toBe("ok");
        if (resolved.status !== "ok") throw new Error("Expected the concrete class Tag");
        expect(resolved.definition.range.start.line).toBe(declaration.line);
        expect(resolved.definition.range.start.column).toBe(declaration.column);
      }
      const refs = await findReferences(index, declaration);
      expect(refs.status).toBe("ok");
      if (refs.status !== "ok") throw new Error("Expected class Tag references");
      expect(refs.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
      const sites = refs.references.map((ref) => ref.range.start);
      for (const position of [parameterType, bodyType, outsideType]) {
        expect(sites).toContainEqual(expect.objectContaining({ line: position.line, column: position.column }));
      }
      const graph = await buildSymbolGraphDetailed(index);
      const member = index.byFile.get(fileIdentityKey(file))?.locals.find((local) => local.localName === "ping");
      expect(member).toBeDefined();
      const calls = graph.edges.filter(
        (edge) => edge.label === "calls" && edge.to === (member ? defNodeId(member) : null),
      );
      expect(calls.map((edge) => graph.nodes.get(edge.from)?.name)).toEqual(["use"]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  describe("declaration-name operand uses", () => {
    const headerSource = [
      "struct Box {",
      "  static int make(int a);",
      "  static int make(int a, int b);",
      "  int run(int a);",
      "};",
      "enum { count = 5 };",
      "template <typename T> struct Wrapper { T value; };",
      "",
    ].join("\n");
    const usesLines = [
      '#include "api.hpp"',
      "int Box::run(int a) { return make(a); }",
      "int Box::make(int a) { return a; }",
      "int Box::make(int a, int b) { return b; }",
      "int elaborated() { struct Box *p = nullptr; return p != nullptr; }",
      "int nonelaborated() { Box *p = nullptr; return p != nullptr; }",
      "int bound() { int a[count]; return sizeof a; }",
      "int param_bound(int p[count]) { return sizeof p; }",
      "int local_shadow() { int count = 2; return count; }",
      "int templatearg() { Wrapper<Box> value; return sizeof value; }",
      "int sizeof_elaborated() { return sizeof(struct Box); }",
      "int template_elaborated() { Wrapper<struct Box> local; return sizeof local; }",
      "int second_decl() { int *unused, count; return 0; }",
      "int second_bound() { int *unused, arr[/* size */ count]; return sizeof arr; }",
    ];
    const decoySource = ["struct Box { int make(int a); };", "enum { count = 8 };", ""].join("\n");

    async function withOperandFixture(
      run: (ctx: { root: string; header: string; uses: string; decoy: string }) => Promise<void>,
    ): Promise<void> {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), "cg-cpp-decl-name-operands-"));
      const header = normalizePath(path.join(root, "api.hpp"));
      const uses = normalizePath(path.join(root, "uses.cpp"));
      const decoy = normalizePath(path.join(root, "decoy.cpp"));
      try {
        await fs.writeFile(header, headerSource, "utf8");
        await fs.writeFile(uses, usesLines.join("\n") + "\n", "utf8");
        await fs.writeFile(decoy, decoySource, "utf8");
        await fs.writeFile(
          path.join(root, "tag-uses.cpp"),
          '#include "api.hpp"\nint local_forward() { struct Box; return 0; }\n' +
            "int local_definition() { struct Box { int member; }; return 0; }\n",
          "utf8",
        );
        await run({ root, header, uses, decoy });
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    }

    it("keeps uses edges and impact users for C++ array bounds while excluding decoys", async () => {
      useTypeScriptEngine("a C or C++ function that several files declare");
      await withOperandFixture(async ({ root, header, uses, decoy }) => {
        for (const cache of ["off", "disk", "disk"] as const) {
          const index = await buildProjectIndexIncremental(root, { cache });
          const graph = await buildSymbolGraphDetailed(index);
          const headerCount = index.byFile
            .get(fileIdentityKey(header))!
            .locals.find((local) => local.localName === "count")!;
          const decoyCount = index.byFile
            .get(fileIdentityKey(decoy))!
            .locals.find((local) => local.localName === "count")!;

          const usesFromTo = (targetId: string) =>
            graph.edges
              .filter((edge) => edge.label === "uses" && edge.to === targetId)
              .map((edge) => graph.nodes.get(edge.from)?.name)
              .sort();

          expect(usesFromTo(defNodeId(headerCount))).toEqual(
            expect.arrayContaining(["bound", "param_bound", "second_bound", "second_decl"]),
          );
          expect(usesFromTo(defNodeId(decoyCount))).toEqual([]);

          const countImpact = await collectImpactContext(index, [header], [defNodeId(headerCount)], 1);
          expect(countImpact.symbolNeighbors.map((node) => node.name)).toEqual(
            expect.arrayContaining(["bound", "param_bound"]),
          );
          const decoyCountImpact = await collectImpactContext(index, [decoy], [defNodeId(decoyCount)], 1);
          expect(decoyCountImpact.symbolNeighbors.map((node) => node.name)).not.toContain("bound");
          expect(decoyCountImpact.symbolNeighbors.map((node) => node.name)).not.toContain("param_bound");

          const localShadowCol = usesLines[8]!.lastIndexOf("count") + 1;
          const shadowResolved = await goToDefinition(index, { file: uses, line: 9, column: localShadowCol });
          expect(shadowResolved.status).toBe("ok");
          if (shadowResolved.status === "ok") {
            expect(normalizePath(shadowResolved.definition.file)).toBe(uses);
            expect(shadowResolved.definition.range.start.line).toBe(9);
          }

          const countRefs = await findReferences(index, {
            file: header,
            line: headerCount.range.start.line,
            column: headerCount.range.start.column,
          });
          expect(countRefs.status).toBe("ok");
          if (countRefs.status === "ok") {
            const sites = countRefs.references.map((ref) => `${normalizePath(ref.file)}:${ref.range.start.line}`);
            expect(sites).toContain(`${header}:6`);
            expect(sites).not.toContain(`${uses}:9`);
            expect(sites).not.toContain(`${decoy}:2`);
          }
        }
      });
    });

    it("keeps uses edges and impact users for C++ out-of-line class qualifiers across overloads while excluding decoys", async () => {
      await withOperandFixture(async ({ root, header, decoy }) => {
        for (const cache of ["off", "disk", "disk"] as const) {
          const index = await buildProjectIndexIncremental(root, { cache });
          const graph = await buildSymbolGraphDetailed(index);
          const headerBox = index.byFile
            .get(fileIdentityKey(header))!
            .locals.find((local) => local.localName === "Box")!;
          const decoyBox = index.byFile.get(fileIdentityKey(decoy))!.locals.find((local) => local.localName === "Box")!;

          const usesFromTo = (targetId: string) =>
            graph.edges
              .filter((edge) => edge.label === "uses" && edge.to === targetId)
              .map((edge) => graph.nodes.get(edge.from)?.name)
              .sort();

          const boxUsers = usesFromTo(defNodeId(headerBox));
          expect(boxUsers.filter((name) => name === "make")).toHaveLength(2);
          expect(boxUsers).toContain("run");
          const boxOwnerEdges = graph.edges
            .filter((edge) => edge.label === "member_of" && edge.to === defNodeId(headerBox))
            .map((edge) => graph.nodes.get(edge.from)?.name);
          expect(boxOwnerEdges.sort()).toEqual(["make", "make", "run"]);
          expect(usesFromTo(defNodeId(decoyBox))).toEqual([]);

          const boxImpact = await collectImpactContext(index, [header], [defNodeId(headerBox)], 1);
          const boxImpactNames = boxImpact.symbolNeighbors.map((node) => node.name);
          expect(boxImpactNames.filter((name) => name === "make")).toHaveLength(2);
          expect(boxImpactNames).toContain("run");
          const decoyBoxImpact = await collectImpactContext(index, [decoy], [defNodeId(decoyBox)], 1);
          expect(decoyBoxImpact.symbolNeighbors.map((node) => node.name)).not.toContain("run");
        }
      });
    });

    it("retains elaborated type uses and omits standalone tag names from the C++ graph", async () => {
      await withOperandFixture(async ({ root, header, decoy }) => {
        for (const cache of ["off", "disk", "disk"] as const) {
          const index = await buildProjectIndexIncremental(root, { cache });
          const graph = await buildSymbolGraphDetailed(index);
          const headerBox = index.byFile
            .get(fileIdentityKey(header))!
            .locals.find((local) => local.localName === "Box")!;
          const decoyBox = index.byFile.get(fileIdentityKey(decoy))!.locals.find((local) => local.localName === "Box")!;

          const usesFromTo = (targetId: string) =>
            graph.edges
              .filter((edge) => edge.label === "uses" && edge.to === targetId)
              .map((edge) => graph.nodes.get(edge.from)?.name)
              .sort();

          expect(usesFromTo(defNodeId(headerBox))).toEqual(
            expect.arrayContaining([
              "elaborated",
              "nonelaborated",
              "templatearg",
              "sizeof_elaborated",
              "template_elaborated",
            ]),
          );
          expect(usesFromTo(defNodeId(headerBox))).not.toContain("local_forward");
          expect(usesFromTo(defNodeId(headerBox))).not.toContain("local_definition");
          expect(usesFromTo(defNodeId(decoyBox))).toEqual([]);

          const boxImpact = await collectImpactContext(index, [header], [defNodeId(headerBox)], 1);
          expect(boxImpact.symbolNeighbors.map((node) => node.name)).toContain("elaborated");
          const decoyBoxImpact = await collectImpactContext(index, [decoy], [defNodeId(decoyBox)], 1);
          expect(decoyBoxImpact.symbolNeighbors.map((node) => node.name)).not.toContain("elaborated");
        }
      });
    });

    it("distinguishes C++ member-pointer names from their owner and operand", async () => {
      useTypeScriptEngine("a C or C++ list that needs no doubt");
      const sources = {
        "api.hpp": "struct Box { int value; };\nextern int ptr;\nint target();\n",
        "decoy.cpp": "static int ptr;\n",
        "uses.cpp": [
          '#include "api.hpp"',
          "int assign(Box obj) { int Box::*ptr; ptr = &Box::value; return obj.*ptr; }",
          "int init(Box obj) { int Box::*ptr = &Box::value; return obj.*ptr; }",
          "int declaration() { int Box::*ptr; return 0; }",
          "int initializer() { int Box::*ptr = &Box::value; return 0; }",
          "int grouped() { int (Box::*ptr)(int n); return 0; }",
          "int external() { return ptr; }",
          "int operand() { auto which = &Box::value; return 0; }",
          "int nonvariable() { int Box::*target = &Box::value; return 0; }",
          "",
        ].join("\n"),
      };
      const local = (line: number, occurrence = 1): Site => ({ file: "uses.cpp", line, token: "ptr", occurrence });
      await withBatch3Fixture("cg-cpp-member-pointer-", sources, async ({ root }) => {
        const snapshot = await coldSnapshot(root);
        const header = { file: "api.hpp", line: 2, token: "ptr" };
        const decoy = { file: "decoy.cpp", line: 1, token: "ptr" };
        const answers = await probeAnswers(root, snapshot, {
          uses: [local(2), local(2, 2), local(2, 3), local(3), local(3, 2), local(7)],
          declarations: [header, decoy],
          rename: true,
          detail: true,
        });
        const site = (where: Site) => {
          const at = placeOf(sources, { ...where, nth: where.occurrence ?? 1 });
          return `${where.file}:${at.line}:${at.column}`;
        };
        expect(answers.gotos).toEqual([local(2), local(2), local(2), local(3), local(3), header].map(site));
        const headerSites = [header, local(7)].map(site).sort();
        const decoySites = [site(decoy)];
        expect(answers.references).toEqual([
          { coverage: "complete", sites: headerSites },
          { coverage: "complete", sites: decoySites },
        ]);
        expect(answers.renames).toEqual([
          expect.objectContaining({ safe: false, sites: headerSites }),
          expect.objectContaining({ safe: true, sites: decoySites }),
        ]);
        for (const caller of ["declaration", "initializer", "grouped"]) {
          expect(answers.uses).toContain(`uses.cpp:${caller} -> api.hpp:Box @`);
          expect(answers.uses).toContain(`uses.cpp:${caller} -> api.hpp:ptr @`);
        }
        expect(answers.uses).toContain("uses.cpp:nonvariable -> api.hpp:Box @");
        expect(answers.uses).not.toContain("uses.cpp:nonvariable -> api.hpp:target @");
        expect(answers.uses).toContain("uses.cpp:operand -> api.hpp:Box @");
        expect(answers.uses).toContain("uses.cpp:external -> api.hpp:ptr @");
        expect(answers.uses?.some((edge) => edge.includes(" -> decoy.cpp:ptr @"))).toBe(false);
      });
    });

    it("keeps friend targets, structured-binding operands, and defaults while dropping binders", async () => {
      useTypeScriptEngine("a C or C++ function that several files declare");
      const sources = {
        "api.hpp": [
          "struct Box { static int member(int p); };",
          "class Friend {};",
          "int friendly(int p);",
          "struct Pair { int left; int right; };",
          "extern Pair src;",
          "struct Range { const Pair *begin() const; const Pair *end() const; };",
          "extern Range items;",
          "int a(), b(), u(), v(), p();",
          "enum { Default = 0 };",
          "",
        ].join("\n"),
        "uses.cpp": [
          '#include "api.hpp"',
          "int friends() {",
          "  struct Local { friend class Friend; friend int Box::member(int p); friend int ::friendly(int p); };",
          "  return 0;",
          "}",
          "int decompose() { auto& [a, b] = src; return 0; }",
          "int loop() { for (auto [u, v] : items) {} return 0; }",
          "int optional(int p = Default) { return 0; }",
          "int other_scopes() { if (int a = Default) {} try {} catch (int b) {} return 0; }",
          "",
        ].join("\n"),
      };
      await withBatch3Fixture("cg-cpp-friend-binder-", sources, async ({ root }) => {
        const snapshot = await coldSnapshot(root);
        const { symbolGraph: graph } = snapshot;
        const uses = graph.edges.flatMap((edge) => {
          if (edge.label !== "uses") return [];
          const from = graph.nodes.get(edge.from);
          const to = graph.nodes.get(edge.to);
          if (!from || !to || !to.file.endsWith("/api.hpp")) return [];
          return [`${from.name} -> ${to.name}`];
        });
        expect(uses.sort()).toEqual([
          "decompose -> src",
          "friends -> Box",
          "friends -> Friend",
          "friends -> friendly",
          "loop -> items",
          "optional -> Default",
          "other_scopes -> Default",
        ]);
      });
    });

    it("keeps recovered constructor initializer uses without retaining a clean signature's name", async () => {
      const sources = {
        "handles.hpp": [
          "#define V8_INLINE inline",
          "struct DirectHandleBase {};",
          "struct IndirectHandleBase {};",
          "enum { Width = 1 };",
          "int stable();",
          "",
        ].join("\n"),
        "local.hpp": [
          '#include "handles.hpp"',
          "#ifdef DIRECT_HANDLE",
          "template <typename T> struct LocalBase : DirectHandleBase {",
          "  template <typename S>",
          "  V8_INLINE LocalBase(const LocalBase<S>& other) : DirectHandleBase(other) {}",
          "};",
          "#else",
          "template <typename T> struct LocalBase : IndirectHandleBase {",
          "  template <typename S>",
          "  V8_INLINE LocalBase(const LocalBase<S>& other) : IndirectHandleBase(other) {}",
          "};",
          "#endif",
          "int stable() { struct Bits { unsigned : /* note */ Width; }; return 0; }",
          "",
        ].join("\n"),
      };
      await withBatch3Fixture("cg-cpp-recovered-base-initializer-", sources, async ({ root, files }) => {
        const { symbolGraph: graph } = await coldSnapshot(root);
        const targets = graph.edges.flatMap((edge) => {
          if (edge.label !== "uses" || graph.nodes.get(edge.from)?.file !== files["local.hpp"]) return [];
          const target = graph.nodes.get(edge.to);
          return target?.file === files["handles.hpp"] ? [target.name] : [];
        });
        expect(targets).toContain("DirectHandleBase");
        expect(targets).toContain("IndirectHandleBase");
        expect(targets).toContain("Width");
        expect(targets).not.toContain("stable");
      });
    });
  });
});
