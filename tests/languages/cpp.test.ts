import fs from "node:fs/promises";
import { describeTypeParameterReceiverRows } from "../helpers/type-parameter-receiver-fixture.js";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createAgentSession } from "../../src/agent/session.js";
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
import { collectLocalsAndExportsFromSource } from "../../src/indexer.js";
import { getNativeQueryExecution } from "../../src/native/tree-sitter-native.js";
import type { LanguageSupport } from "../../src/languages.js";
import {
  expectGoto,
  expectReferences,
  placeOf,
  withBatch3Fixture,
  type Place,
} from "../helpers/csharp-java-batch3-fixture.js";
import { coldSnapshot, probeAnswers, snapshotOf, type Site } from "../helpers/warm-builds.js";
import {
  buildProjectIndex,
  buildProjectIndexIncremental,
  buildScopeIndexFromSource,
  buildSymbolGraph,
  buildSymbolGraphDetailed,
  findReferences,
  goToDefinition,
  goToDefinitionById,
  listSymbols,
  queryWorkspaceSymbols,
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
    absentDependencyGraph: [moduleSelfImport],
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
        ...[],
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
      expect(result.definition.kind).toBe("class");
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
    expect(inClass.exports).toEqual(expect.arrayContaining(["Point", "Widget", "ready"]));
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
        expect(
          listSymbols(index, { file: consumer, includeImports: true })
            .filter((symbol) => symbol.kind === "import" && expectedNames.has(symbol.name))
            .map((symbol) => symbol.id)
            .sort(),
        ).toEqual([]);
        expect(
          [...(await buildSymbolGraph(index)).nodes.values()]
            .filter((node) => node.kind === "import" && node.file === consumer && expectedNames.has(node.name))
            .map((node) => node.id)
            .sort(),
        ).toEqual([]);
        for (const [name] of [
          ["widgets::Widget", 2],
          ["run", 8],
          ["Point", 10],
        ] as const) {
          expect(goToDefinitionById(index, `${consumer}::${name}::import`)).toMatchObject({ status: "not_found" });
        }

        const workspaceImportIds = (await queryWorkspaceSymbols(index, { query: "run", includeImports: true })).symbols
          .filter((symbol) => symbol.imported)
          .map((symbol) => symbol.id);
        expect(workspaceImportIds).toEqual([]);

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

  it("indexes a module declaration and binds first-party imports without treating std as in-repo", async () => {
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
});

it("keeps the C++ receiver definition through warm forward declaration edits", async () => {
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
      "complete",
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
    expect(answer.status === "ok" && answer.definition.range.start.line).toBe(7);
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

it.each([["a base", ""]])(
  "finds inherited field uses of %s only with a proven C++ base definition",
  async (_, forward) => {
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
  },
);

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
