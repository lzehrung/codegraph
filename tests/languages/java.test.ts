import { BATCH3_CASES } from "../helpers/header-parameter-fixture.js";
import { withBatch3Fixture } from "../helpers/csharp-java-batch3-fixture.js";
import { expectWrittenCalls } from "../helpers/written-receiver.js";
import { DESIGNATOR_USES_FIXTURES, expectDesignatorUses } from "../helpers/designator-uses-fixture.js";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { describeTypeParameterReceiverRows } from "../helpers/type-parameter-receiver-fixture.js";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { getUnresolvedImports } from "../../src/graphs/unresolved.js";
import { buildProjectIndex, buildProjectIndexIncremental, findReferences, goToDefinition } from "../../src/index.js";
import type { ProjectIndex } from "../../src/indexer/types.js";
import { buildSymbolGraphDetailed } from "../../src/graphs/symbol-graph-detailed.js";
import { defNodeId, type SymbolGraph } from "../../src/graphs/symbol-graph.js";
import { findImplementations } from "../../src/indexer/type-hierarchy.js";
import { fileIdentityKey, normalizePath } from "../../src/util/paths.js";
import { DEFAULT_NATIVE_SOURCE_MAX_BYTES } from "../../src/native/source-limits.js";
import { columnOf, writeFixtureFiles } from "./callable-consumer-fixtures.js";
import type { SyntaxNodeLike } from "../../src/languages/types.js";

function findFirstNodeByType(root: SyntaxNodeLike, type: string): SyntaxNodeLike | null {
  if (root.type === type) return root;
  for (const child of root.namedChildren) {
    const found = findFirstNodeByType(child, type);
    if (found) return found;
  }
  return null;
}
import type { ImportBinding } from "../../src/indexer/types.js";
import { collectImportsForFile, collectLocalsAndExportsFromSource, parseFile } from "../../src/indexer.js";
import { exportedNameOf } from "../helpers/narrow.js";
import { runLanguageTests } from "./runner.js";
import type { LanguageTestDefinition } from "./types.js";
import { expectUnicodeSymbolRangeIdentity } from "./unicode-symbol-range.js";
import { JVM_PACKAGE_IMPORT_CASES, JVM_PACKAGE_IMPORT_SOURCES } from "../helpers/jvm-package-import-fixture.js";
import {
  RESTORED_DECLARATION_FIXTURES,
  declarationImportTargets,
  withRestoredDeclarationImport,
} from "../helpers/restored-declaration-import-fixture.js";
import {
  DUPLICATE_DECLARATION_CASES,
  expectDuplicateRemovalMatchesColdBuilds,
  withDuplicateDeclarations,
} from "../helpers/duplicate-declaration-import-fixture.js";
import { createAgentSession } from "../../src/agent/session.js";
import { answersAt, doubtedBy, unaccountedAt } from "../helpers/jvm-ambiguous-package.js";
import { lookupJvmImport } from "../../src/util/resolution/jvm.js";
import {
  JAVA_QUALIFIED_TYPE_SOURCES,
  JVM_QUALIFIED_REVIEW_CASES,
  JVM_VALUE_SHADOW_CASES,
} from "../helpers/qualified-type-import-fixture.js";
import { useTypeScriptEngine } from "../helpers/engine.js";

const definition: LanguageTestDefinition = {
  id: "java",
  samples: [
    {
      name: "chunks Java structures",
      sourceFile: "java.sample.java",
      exactChunks: [
        { type: "misc", kind: "code", startLine: 1, endLine: 4 },
        { type: "class", kind: "class", name: "MyClass", startLine: 5, endLine: 16 },
        { type: "method", kind: "method", name: "MyClass", startLine: 8, endLine: 11 },
        { type: "method", kind: "method", name: "myMethod", startLine: 12, endLine: 16 },
        { type: "interface", kind: "interface", name: "MyInterface", startLine: 17, endLine: 20 },
        { type: "method", kind: "method", name: "interfaceMethod", startLine: 18, endLine: 20 },
        { type: "enum", kind: "enum", name: "MyEnum", startLine: 21, endLine: 25 },
      ],
    },
  ],
  parity: {
    sampleDir: "java",
    exact: {
      dependencyGraph: [
        {
          from: "AnnotationConsumer.java",
          to: { type: "file", path: "AnnotationTypes.java" },
        },
        {
          from: "static-imports.java",
          to: { type: "file", path: "utils/Utils.java" },
        },
        {
          from: "static-imports.java",
          to: { type: "file", path: "helpers/Helpers.java" },
        },
        {
          from: "WildcardImports.java",
          to: { type: "file", path: "pkg/Mode.java" },
        },
        {
          from: "WildcardImports.java",
          to: { type: "file", path: "pkg/PackageService.java" },
        },
        {
          from: "WildcardImports.java",
          to: { type: "file", path: "pkg/PackageTypes.java" },
        },
        {
          from: "WildcardImports.java",
          to: { type: "file", path: "pkg/ServiceContract.java" },
        },
        {
          from: "WildcardImports.java",
          to: { type: "file", path: "pkg/ScopedEnums.java" },
        },
        {
          from: "StaticWildcardImports.java",
          to: { type: "file", path: "utils/Utils.java" },
        },
        {
          from: "EnumMemberAccess.java",
          to: { type: "file", path: "pkg/ScopedEnums.java" },
        },
        {
          from: ".regressions/unicode_consumer.java",
          to: { type: "file", path: ".regressions/unicode_def.java" },
        },
        {
          from: "ResolutionImports.java",
          to: { type: "file", path: "demo/Point.java" },
        },
        {
          from: "ResolutionImports.java",
          to: { type: "external", name: "demo.Missing" },
        },
      ],
      symbols: [
        {
          file: "NestedTypes.java",
          symbols: [
            { name: "NestedTypes", kind: "class" },
            { name: "InnerHelper", kind: "class" },
            { name: "run", kind: "function" },
            { name: "Contract", kind: "interface" },
            { name: "execute", kind: "function" },
          ],
        },
        {
          file: "utils/Utils.java",
          symbols: [
            { name: "Utils", kind: "class" },
            { name: "helperFunction", kind: "function" },
            { name: "UtilityClass", kind: "class" },
          ],
        },
        {
          file: "pkg/PackageTypes.java",
          symbols: [
            { name: "PackageTypes", kind: "class" },
            { name: "NestedValue", kind: "class" },
          ],
        },
        {
          file: "pkg/ServiceContract.java",
          symbols: [
            { name: "ServiceContract", kind: "interface" },
            { name: "serve", kind: "function" },
          ],
        },
        {
          file: "pkg/Mode.java",
          symbols: [
            { name: "Mode", kind: "type" },
            { name: "FAST", kind: "variable" },
            { name: "SLOW", kind: "variable" },
          ],
        },
        {
          file: "pkg/PackageService.java",
          symbols: [
            { name: "PackageService", kind: "interface" },
            { name: "serve", kind: "function" },
          ],
        },
        {
          file: "pkg/ScopedEnums.java",
          symbols: [
            { name: "ScopedEnums", kind: "class" },
            { name: "PrimaryMode", kind: "type" },
            { name: "Ready", kind: "variable" },
            { name: "shadow", kind: "function" },
            { name: "SecondaryMode", kind: "variable" },
            { name: "Missing", kind: "variable" },
            { name: "nested", kind: "variable" },
            { name: "Missing", kind: "variable" },
            { name: "SecondaryMode", kind: "type" },
            { name: "Ready", kind: "variable" },
          ],
        },
        {
          file: "RecordTypes.java",
          symbols: [
            { name: "Sized", kind: "interface" },
            { name: "size", kind: "function" },
            { name: "Point", kind: "class" },
            { name: "x", kind: "variable" },
            { name: "y", kind: "variable" },
            { name: "sum", kind: "function" },
            { name: "NamedShape", kind: "class" },
            { name: "size", kind: "variable" },
            { name: "size", kind: "function" },
          ],
        },
        {
          file: "AnnotationTypes.java",
          symbols: [
            { name: "AnnotatedMarker", kind: "interface" },
            { name: "value", kind: "function" },
          ],
        },
      ],
      references: [
        {
          name: "find references for imported annotation types",
          file: "AnnotationTypes.java",
          line: 3,
          column: 19,
          references: [
            { file: "AnnotationTypes.java", line: 3 },
            { file: "AnnotationConsumer.java", line: 3 },
            { file: "AnnotationConsumer.java", line: 5 },
          ],
        },
        {
          name: "find references for wildcard-imported interface",
          file: "pkg/ServiceContract.java",
          line: 3,
          column: 18,
          references: [
            { file: "pkg/ServiceContract.java", line: 3 },
            { file: "WildcardImports.java", line: 7 },
          ],
        },
        {
          name: "find references for wildcard-imported package interfaces across files",
          file: "pkg/PackageService.java",
          line: 3,
          column: 18,
          references: [
            { file: "pkg/PackageService.java", line: 3 },
            { file: "WildcardImports.java", line: 8 },
          ],
        },
        {
          name: "find references for static wildcard-imported methods",
          file: "utils/Utils.java",
          line: 4,
          column: 22,
          references: [
            { file: "utils/Utils.java", line: 4 },
            { file: "static-imports.java", line: 3 },
            { file: "static-imports.java", line: 8 },
            { file: "StaticWildcardImports.java", line: 7 },
          ],
        },
        {
          name: "finds Java record references without binding missing imports",
          file: "demo/Point.java",
          line: 3,
          column: 15,
          references: [
            { file: "demo/Point.java", line: 3 },
            { file: "ResolutionImports.java", line: 2 },
            { file: "ResolutionImports.java", line: 5 },
          ],
        },
      ],
    },
    absentDependencyGraph: [
      {
        from: "ResolutionImports.java",
        to: { type: "file", path: "demo/A.java" },
      },
    ],
    goToDefinition: [
      {
        name: "go to definition resolves imported annotation types",
        file: "AnnotationConsumer.java",
        line: 5,
        column: 2,
        expectedDefinition: { file: "AnnotationTypes.java", line: 3 },
      },
      {
        name: "go to definition resolves wildcard-imported nested type",
        file: "WildcardImports.java",
        line: 6,
        column: 16,
        expectedDefinition: { file: "pkg/PackageTypes.java", line: 4 },
      },
      {
        name: "go to definition resolves wildcard-imported package interfaces across files",
        file: "WildcardImports.java",
        line: 8,
        column: 3,
        expectedDefinition: { file: "pkg/PackageService.java", line: 3 },
      },
      {
        name: "go to definition resolves wildcard-imported enum type",
        file: "WildcardImports.java",
        line: 9,
        column: 3,
        expectedDefinition: { file: "pkg/Mode.java", line: 3 },
      },
      {
        name: "go to definition resolves wildcard-imported enum constants",
        file: "WildcardImports.java",
        line: 9,
        column: 20,
        expectedDefinition: { file: "pkg/Mode.java", line: 4 },
      },
      {
        name: "go to definition resolves enum constants by owner",
        file: "EnumMemberAccess.java",
        line: 6,
        column: 62,
        expectedDefinition: { file: "pkg/ScopedEnums.java", line: 18 },
      },
      {
        name: "go to definition ignores nested locals for missing Java owner members",
        file: "EnumMemberAccess.java",
        line: 7,
        column: 32,
        expectedStatus: "not_found",
      },
      {
        name: "go to definition resolves static wildcard imports",
        file: "StaticWildcardImports.java",
        line: 7,
        column: 5,
        expectedDefinition: { file: "utils/Utils.java", line: 4 },
      },
      {
        name: "go to definition resolves imported Java records exactly",
        file: "ResolutionImports.java",
        line: 5,
        column: 3,
        expectedDefinition: { file: "demo/Point.java", line: 3 },
      },
    ],
  },
};

runLanguageTests(definition);

it("does not use a same-named static import at Java annotation element labels", async () => {
  useTypeScriptEngine("the package of a Java or Kotlin file");
  const fixture = DESIGNATOR_USES_FIXTURES.java;
  await withBatch3Fixture("cg-java-annotation-uses-", fixture.sources, async (project) => {
    await expectDesignatorUses(project, await buildProjectIndex(project.root, { cache: "off" }), fixture);
  });
});

describe("Java formal parameters", () => {
  it("indexes method, constructor, spread, and record parameters as locals", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-java-formals-"));
    const file = path.join(root, "Params.java");
    const source = `class Params {
  void method(int a, String... rest) {}
  Params(int seed) {}
}

record Point(int x, int y) {}
`;
    try {
      await writeFile(file, source, "utf8");
      const index = await buildProjectIndex(root, { cache: "off" });
      const mod = [...index.byFile.values()][0]!;
      const locals = mod.locals.map((local) => `${local.kind}:${local.localName}`);
      expect(locals).toEqual(
        expect.arrayContaining([
          "class:Params",
          "function:method",
          "variable:a",
          "variable:rest",
          "variable:seed",
          "class:Point",
          "variable:x",
          "variable:y",
        ]),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

it("uses the written Java receiver type in the declaring scope, not an unrelated nested class", async () => {
  useTypeScriptEngine("a member of a known Java or Kotlin value");
  await expectWrittenCalls(
    {
      "a/Repo.java": "package a;\npublic class Repo { public void save() {} }\n",
      "app/Main.java": `package app;
import a.Repo;
class Main {
  Repo repo;
  void field() { repo.save(); }
  void explicit() { this.repo.save(); }
  void param(Repo p) { p.save(); }
  void local(Repo p) { Repo q = p; q.save(); }
  void constructed() { var q = new Repo(); q.save(); }
  void loop(Repo[] rs) { for (Repo repo : rs) repo.save(); }
  void shadow(java.util.List<Other.Repo> xs) { xs.forEach(repo -> repo.save()); }
  <Repo> void generic(Repo q) { q.save(); }
  static class Other { static class Repo { void save() {} } }
}
`,
    },
    "app/Main.java",
    { file: "a/Repo.java", line: 2, token: "save" },
    { file: "app/Main.java", line: 13, token: "save" },
    { 5: "field", 6: "explicit", 7: "param", 8: "local", 9: "constructed", 10: "loop", 11: null, 12: null },
  );
});

it("types a Java inherited field with the base file's import even when the child imports a decoy", async () => {
  await expectWrittenCalls(
    {
      "a/Repo.java": "package a;\npublic class Repo { public void save() {} }\n",
      "b/Repo.java": "package b;\npublic class Repo { public void save() {} }\n",
      "base/Base.java": "package base;\nimport a.Repo;\npublic class Base { protected Repo repo; }\n",
      "app/Child.java": `package app;
import base.Base;
import b.Repo;
class Child extends Base {
  void explicit() { this.repo.save(); }
  void inherited() { repo.save(); }
  Repo repo() { return new Repo(); }
}
`,
    },
    "app/Child.java",
    { file: "a/Repo.java", line: 2, token: "save" },
    { file: "b/Repo.java", line: 2, token: "save" },
    { 5: "explicit", 6: "inherited" },
  );
});

it("types an inherited Java interface constant using its declaring interface's import", async () => {
  await expectWrittenCalls(
    {
      "a/Repo.java": "package a;\npublic class Repo { public void save() {} }\n",
      "b/Repo.java": "package b;\npublic class Repo { public void save() {} }\n",
      "app/Holder.java": "package app;\nimport a.Repo;\ninterface Holder { Repo REPO = new Repo(); }\n",
      "app/Main.java":
        "package app;\nimport b.Repo;\nclass Main implements Holder {\n  void run() { REPO.save(); }\n}\n",
    },
    "app/Main.java",
    { file: "a/Repo.java", line: 2, token: "save" },
    { file: "b/Repo.java", line: 2, token: "save" },
    { 4: "run" },
  );
});

describe("Java statement-bound variables", () => {
  const mainLines = [
    "package app;",
    "import java.util.List;",
    "class Main {",
    "  A q = new A();",
    "  int other(List<B> qs) { for (B q2 : qs) q2.save(); return 0; }",
    "  int same(List<B> qs) { for (B q : qs) q.save(); return 0; }",
    "  int inferred(List<B> qs) { for (var q : qs) { q.save(); } return q.save(); }",
    "  int iterated() { for (B q : q.items()) { q.save(); } return 0; }",
    "  int local(List<B> qs) { A r = new A(); for (B r : qs) r.save(); return r.save(); }",
    "  int resource() { try (B q = new B()) { q.save(); } finally { q.save(); } return 0; }",
    "  int caught() { try { return 0; } catch (Oops q) { return q.save(); } }",
    "}",
  ];
  const aLines = [
    "package app;",
    "public class A { public int save() { return 1; } public java.util.List<B> items() { return null; } }",
  ];
  const bLines = [
    "package app;",
    "public class B implements AutoCloseable { public int save() { return 2; } public void close() {} }",
  ];
  const oopsLines = ["package app;", "public class Oops extends RuntimeException { public int save() { return 3; } }"];

  it("binds loop, resource, and catch variables in their statements so a same-named field never types them", async () => {
    useTypeScriptEngine("a member of a known Java or Kotlin value");
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-java-statement-binders-"));
    try {
      const paths = await writeFixtureFiles(root, {
        "app/A.java": `${aLines.join("\n")}\n`,
        "app/B.java": `${bLines.join("\n")}\n`,
        "app/Oops.java": `${oopsLines.join("\n")}\n`,
        "app/Main.java": `${mainLines.join("\n")}\n`,
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      const main = paths["app/Main.java"]!;
      const aFile = paths["app/A.java"]!;
      const at = (line: number, token: string, occurrence = 1) => {
        const text = mainLines[line - 1]!;
        let column = -1;
        for (let seen = 0; seen < occurrence; seen += 1) column = text.indexOf(token, column + 1);
        return { file: main, line, column: column + 1 };
      };
      const declared = (line: number, spelling: string, offset: number) =>
        `Main.java:${line}:${mainLines[line - 1]!.indexOf(spelling) + offset + 1}`;
      const gotoTarget = async (site: { file: string; line: number; column: number }) => {
        const result = await goToDefinition(index, site);
        return result.status === "ok"
          ? `${path.basename(result.definition.file)}:${result.definition.range.start.line}:${result.definition.range.start.column}`
          : "not_found";
      };

      // A loop, resource, or catch body names its own variable, never a field or an outer local of the same name.
      for (const line of [5, 6, 7, 8, 9, 10, 11]) {
        expect(await gotoTarget(at(line, "save")), `Main.java:${line}`).not.toMatch(/^A\.java:/);
      }
      for (const line of [5, 6, 8, 9, 10]) {
        expect(await gotoTarget(at(line, "save")), `Main.java:${line}`).toMatch(/^B\.java:2:/);
      }
      expect(await gotoTarget(at(7, "save"))).toBe("not_found");
      expect(await gotoTarget(at(11, "save"))).toMatch(/^Oops\.java:2:/);
      expect(await gotoTarget(at(6, "q.save"))).toBe(declared(6, "B q :", 2));
      expect(await gotoTarget(at(7, "q.save"))).toBe(declared(7, "var q :", 4));
      expect(await gotoTarget(at(8, "q.save"))).toBe(declared(8, "B q :", 2));
      expect(await gotoTarget(at(9, "r.save"))).toBe(declared(9, "B r :", 2));
      expect(await gotoTarget(at(10, "q.save"))).toBe(declared(10, "B q =", 2));
      expect(await gotoTarget(at(11, "q.save"))).toBe(declared(11, "Oops q", 5));
      // The iterated expression, the code after a loop, and a `finally` clause are outside the variable's scope.
      expect(await gotoTarget(at(8, "q.items"))).toBe(declared(4, "q =", 0));
      expect(await gotoTarget(at(7, "q.save", 2))).toBe(declared(4, "q =", 0));
      expect(await gotoTarget(at(9, "r.save", 2))).toBe(declared(9, "A r =", 2));
      expect(await gotoTarget(at(10, "q.save", 2))).toBe(declared(4, "q =", 0));
      const saveColumn = aLines[1]!.indexOf("save") + 1;
      for (const line of [7, 9, 10]) {
        expect(await gotoTarget(at(line, "save", 2)), `Main.java:${line}`).toBe(`A.java:2:${saveColumn}`);
      }

      const references = await findReferences(index, { file: aFile, line: 2, column: saveColumn });
      expect(references.status).toBe("ok");
      if (references.status !== "ok") throw new Error("Expected references of A.save");
      const uses = references.references
        .filter((reference) => normalizePath(reference.file) === main)
        .map((reference) => `${reference.range.start.line}:${reference.range.start.column}`);
      expect(uses).toEqual([7, 9, 10].map((line) => `${line}:${mainLines[line - 1]!.lastIndexOf("save") + 1}`));

      const graph = await buildSymbolGraphDetailed(index);
      const callers = graph.edges
        .filter((edge) => {
          const target = graph.nodes.get(edge.to);
          return edge.label === "calls" && target?.name === "save" && normalizePath(target.file) === aFile;
        })
        .map((edge) => graph.nodes.get(edge.from)?.name)
        .sort();
      expect(callers).toEqual(["inferred", "local", "resource"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("Java export scope blockers", () => {
  it("does not export members of method, constructor, or lambda-local classes", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-java-local-class-"));
    const file = path.join(root, "Scope.java");
    const source = `class Keep {
  void keep() {}
  Keep() {
    class CtorLocal { void ctorHidden() {} }
  }
  void outer() {
    class Local { void hidden() {} }
    Runnable r = () -> { class LambdaLocal { void hidden2() {} } };
  }
  class Inner { void deep() {} }
}
`;
    try {
      await writeFile(file, source, "utf8");
      const parsed = await parseFile(file);
      const mod = collectLocalsAndExportsFromSource(file, parsed.source, parsed.sup, [], {
        ...(parsed.nativeQueries === undefined ? {} : { nativeQueries: parsed.nativeQueries }),
      });
      const localNames = mod.locals.map((entry) => entry.localName);
      const exportedNames = mod.exports.map(exportedNameOf);
      expect(localNames).toEqual(
        expect.arrayContaining([
          "Keep",
          "keep",
          "CtorLocal",
          "ctorHidden",
          "Local",
          "hidden",
          "LambdaLocal",
          "hidden2",
          "Inner",
          "deep",
        ]),
      );
      expect(exportedNames).toEqual(expect.arrayContaining(["Keep", "keep", "outer", "Inner", "deep"]));
      expect(exportedNames).not.toContain("CtorLocal");
      expect(exportedNames).not.toContain("ctorHidden");
      expect(exportedNames).not.toContain("Local");
      expect(exportedNames).not.toContain("hidden");
      expect(exportedNames).not.toContain("LambdaLocal");
      expect(exportedNames).not.toContain("hidden2");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("Java Unicode symbol ranges (C11)", () => {
  it("publishes a UTF-16 string index for a method name preceded by multibyte text", async () => {
    await expectUnicodeSymbolRangeIdentity({
      fileName: "Widget.java",
      source: "// café ☕ prüfung\n/* über */ public class Widget {\n\tpublic int créer() {\n\t\treturn 1;\n\t}\n}\n",
      symbolName: "créer",
    });
  });
});

describe("Java imports with a same-named package", () => {
  it("binds a class import and its edge to the class, not a same-named package", async () => {
    useTypeScriptEngine("a member of a known Java or Kotlin value");
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-java-package-class-import-"));
    try {
      const useLines = ["package client;", "import p.C;", "class Use { C make() { return new C(); } }"];
      const paths = await writeFixtureFiles(root, {
        "p/C.java": "package p;\npublic class C {}\n",
        "p/C/Decoy.java": "package p.C;\npublic class Decoy {}\n",
        "Use.java": useLines.join("\n") + "\n",
        "UseStar.java": "package client;\nimport p.C.*;\nclass UseStar { Decoy make() { return new Decoy(); } }\n",
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      const use = paths["Use.java"]!;
      const declaration = paths["p/C.java"]!;
      const decoy = paths["p/C/Decoy.java"]!;
      const binding = index.byFile.get(fileIdentityKey(use))?.imports.find((entry) => entry.from === "p.C");
      expect(binding?.resolved).toBe(declaration);
      expect(binding?.resolved).not.toBe(decoy);

      const importsFrom = (file: string) =>
        index.graph.edges
          .filter((edge) => fileIdentityKey(edge.from) === fileIdentityKey(file) && edge.to.type === "file")
          .map((edge) => (edge.to.type === "file" ? normalizePath(edge.to.path) : ""));
      expect(importsFrom(use)).toEqual([declaration]);
      expect(importsFrom(use)).not.toContain(decoy);
      expect(importsFrom(paths["UseStar.java"]!)).toEqual([decoy]);
      const starBinding = index.byFile
        .get(fileIdentityKey(paths["UseStar.java"]!))
        ?.imports.find((entry) => entry.from === "p.C");
      expect(starBinding?.resolved).toBe(decoy);

      const goto = await goToDefinition(index, { file: use, line: 3, column: columnOf(useLines, 3, "C make") });
      expect(goto.status).toBe("ok");
      if (goto.status !== "ok") throw new Error("Expected imported class C");
      expect(normalizePath(goto.definition.file)).toBe(declaration);
      expect(normalizePath(goto.definition.file)).not.toBe(decoy);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it("does not import static members through a package wildcard", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-java-package-static-star-"));
    try {
      const packageSource = "package client; import p.*; class PackageUse { int cannot() { return hit(); } }";
      const staticSource = "package client; import static p.Util.*; class StaticUse { int can() { return hit(); } }";
      const paths = await writeFixtureFiles(root, {
        "p/Util.java": "package p; public class Util { public static int hit() { return 1; } }",
        "p/Decoy.java": "package p; public class Decoy { public static int hit() { return -1; } }",
        "client/PackageUse.java": packageSource,
        "client/StaticUse.java": staticSource,
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      const fromPackage = await goToDefinition(index, {
        file: paths["client/PackageUse.java"]!,
        line: 1,
        column: packageSource.lastIndexOf("hit") + 1,
      });
      const fromStatic = await goToDefinition(index, {
        file: paths["client/StaticUse.java"]!,
        line: 1,
        column: staticSource.lastIndexOf("hit") + 1,
      });
      expect(fromPackage.status).toBe("not_found");
      expect(fromStatic.status).toBe("ok");
      if (fromStatic.status === "ok") expect(normalizePath(fromStatic.definition.file)).toBe(paths["p/Util.java"]);
      const graph = await buildSymbolGraphDetailed(index);
      const targetFiles = (caller: string) =>
        graph.edges
          .filter((edge) => edge.label === "calls" && graph.nodes.get(edge.from)?.name === caller)
          .map((edge) => graph.nodes.get(edge.to)?.file);
      expect(targetFiles("cannot")).not.toContain(paths["p/Util.java"]);
      expect(targetFiles("cannot")).not.toContain(paths["p/Decoy.java"]);
      expect(targetFiles("can")).toContain(paths["p/Util.java"]);
      expect(targetFiles("can")).not.toContain(paths["p/Decoy.java"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it("keeps colliding package and static wildcard imports distinct", async () => {
    useTypeScriptEngine("the package of a Java or Kotlin file");
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-java-dual-star-"));
    try {
      const classLines = ["package p;", "public class C { public static int util() { return 1; } }"];
      const packageLines = ["package p.C;", "public class Pkg {}"];
      const decoyLines = ["package p.C;", "public class Decoy { public static int util() { return -1; } }"];
      const useLines = [
        "package client;",
        "import p.C.*;",
        "import static p.C.*;",
        "class Use {",
        "  Pkg value;",
        "  int run() { return util(); }",
        "}",
      ];
      const paths = await writeFixtureFiles(root, {
        "p/C.java": classLines.join("\n"),
        "p/C/Pkg.java": packageLines.join("\n"),
        "p/C/Decoy.java": decoyLines.join("\n"),
        "client/Use.java": useLines.join("\n"),
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      const use = paths["client/Use.java"]!;
      const target = paths["p/C.java"]!;
      const pkg = paths["p/C/Pkg.java"]!;
      const decoy = paths["p/C/Decoy.java"]!;
      const utilGoto = await goToDefinition(index, { file: use, line: 6, column: columnOf(useLines, 6, "util") });
      const pkgGoto = await goToDefinition(index, { file: use, line: 5, column: columnOf(useLines, 5, "Pkg") });
      expect(utilGoto.status).toBe("ok");
      expect(pkgGoto.status).toBe("ok");
      if (utilGoto.status === "ok") expect(normalizePath(utilGoto.definition.file)).toBe(target);
      if (pkgGoto.status === "ok") expect(normalizePath(pkgGoto.definition.file)).toBe(pkg);

      const utilRefs = await findReferences(index, { file: target, line: 2, column: columnOf(classLines, 2, "util") });
      const pkgRefs = await findReferences(index, { file: pkg, line: 2, column: columnOf(packageLines, 2, "Pkg") });
      const decoyRefs = await findReferences(index, { file: decoy, line: 2, column: columnOf(decoyLines, 2, "util") });
      expect(utilRefs.status).toBe("ok");
      expect(pkgRefs.status).toBe("ok");
      expect(decoyRefs.status).toBe("ok");
      if (utilRefs.status === "ok") {
        const lines = utilRefs.references.filter((reference) => normalizePath(reference.file) === use);
        expect(lines.map((reference) => reference.range.start.line)).toContain(6);
      }
      if (pkgRefs.status === "ok") {
        const lines = pkgRefs.references.filter((reference) => normalizePath(reference.file) === use);
        expect(lines.map((reference) => reference.range.start.line)).toContain(5);
      }
      if (decoyRefs.status === "ok") {
        expect(decoyRefs.references.some((reference) => normalizePath(reference.file) === use)).toBe(false);
      }

      const graph = await buildSymbolGraphDetailed(index);
      const calls = graph.edges
        .filter((edge) => edge.label === "calls" && graph.nodes.get(edge.from)?.name === "run")
        .map((edge) => normalizePath(graph.nodes.get(edge.to)!.file));
      expect(calls).toContain(target);
      expect(calls).not.toContain(decoy);
      const pkgImport = [...graph.nodes.values()].find(
        (node) => node.file === use && node.name === "Pkg" && node.kind === "import",
      );
      const pkgDef = [...graph.nodes.values()].find((node) => node.file === pkg && node.name === "Pkg");
      expect(pkgImport).toBeDefined();
      expect(pkgDef).toBeDefined();
      expect(graph.edges.some((edge) => edge.from === pkgImport?.id && edge.to === pkgDef?.id)).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it("limits Java static wildcards to the declared type's static members and nested classifiers", async () => {
    useTypeScriptEngine("the package of a Java or Kotlin file");
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-java-static-owner-"));
    const util = [
      "package p;",
      "public class Util {",
      "  public static int helper() { return 1; }",
      "  public int instanceOnly() { return 2; }",
      "  public static class Inner {}",
      "  public enum Mode { FAST }",
      "  public static final int FLAG = 7;",
      "  public int instanceField = 8;",
      "  private static int hidden() { return 9; }",
      "  public class NonStatic {}",
      "}",
      "class Other { static int sibling() { return 3; } }",
    ];
    const consumer = [
      "package client;",
      "import static p.Util.*;",
      "class StaticUse {",
      "  int yes() { return helper(); }",
      "  int no() { return instanceOnly(); }",
      "  int alsoNo() { return sibling(); }",
      "  Other wrong;",
      "  Inner nested;",
      "  Mode mode;",
      "  int flag() { return FLAG; }",
      "  int notField() { return instanceField; }",
      "  int notHidden() { return hidden(); }",
      "  NonStatic wrongNested;",
      "}",
    ];
    const kotlin = ["package client", "import p.*", "fun use(): Int = kotlinHelper()"];
    try {
      const paths = await writeFixtureFiles(root, {
        "p/Util.java": util.join("\n"),
        "client/StaticUse.java": consumer.join("\n"),
        "p/Helper.kt": "package p\nfun kotlinHelper(): Int = 42",
        "client/Use.kt": kotlin.join("\n"),
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      const lookup = (file: string, lines: string[], line: number, name: string) =>
        goToDefinition(index, { file, line, column: columnOf(lines, line, name) });
      for (const [line, name] of [
        [4, "helper"],
        [8, "Inner"],
        [9, "Mode"],
        [10, "FLAG"],
      ] as const) {
        const result = await lookup(paths["client/StaticUse.java"]!, consumer, line, name);
        expect(result.status).toBe("ok");
        if (result.status === "ok") expect(normalizePath(result.definition.file)).toBe(paths["p/Util.java"]);
      }
      for (const [line, name] of [
        [5, "instanceOnly"],
        [6, "sibling"],
        [7, "Other"],
        [11, "instanceField"],
        [12, "hidden"],
        [13, "NonStatic"],
      ] as const) {
        expect((await lookup(paths["client/StaticUse.java"]!, consumer, line, name)).status).toBe("not_found");
      }
      const kotlinResult = await lookup(paths["client/Use.kt"]!, kotlin, 3, "kotlinHelper");
      expect(kotlinResult.status).toBe("ok");
      if (kotlinResult.status === "ok") expect(normalizePath(kotlinResult.definition.file)).toBe(paths["p/Helper.kt"]);
      const graph = await buildSymbolGraphDetailed(index);
      const node = (file: string, name: string, kind?: string) =>
        [...graph.nodes.values()].find(
          (entry) => entry.file === file && entry.name === name && (!kind || entry.kind === kind),
        );
      const utilFile = paths["p/Util.java"]!;
      const consumerFile = paths["client/StaticUse.java"]!;
      const callTargets = (caller: string) =>
        graph.edges
          .filter((edge) => edge.label === "calls" && edge.from === node(consumerFile, caller)?.id)
          .map((edge) => edge.to);
      expect(callTargets("yes")).toContain(node(utilFile, "helper")?.id);
      expect(callTargets("no")).not.toContain(node(utilFile, "instanceOnly")?.id);
      expect(callTargets("notHidden")).not.toContain(node(utilFile, "hidden")?.id);
      expect(callTargets("alsoNo")).not.toContain(node(utilFile, "sibling")?.id);
      const importEdge = (name: string, target: string) =>
        graph.edges.some(
          (edge) => edge.from === node(consumerFile, name, "import")?.id && edge.to === node(utilFile, target)?.id,
        );
      expect(importEdge("helper", "helper")).toBe(true);
      expect(importEdge("Inner", "Inner")).toBe(true);
      expect(importEdge("Mode", "Mode")).toBe(true);
      expect(importEdge("FLAG", "FLAG")).toBe(true);
      expect(importEdge("instanceOnly", "instanceOnly")).toBe(false);
      expect(importEdge("sibling", "sibling")).toBe(false);
      expect(importEdge("Other", "Other")).toBe(false);
      expect(importEdge("instanceField", "instanceField")).toBe(false);
      expect(importEdge("hidden", "hidden")).toBe(false);
      expect(importEdge("NonStatic", "NonStatic")).toBe(false);
      const helperRefs = await findReferences(index, {
        file: utilFile,
        line: 3,
        column: columnOf(util, 3, "helper"),
      });
      expect(helperRefs.status).toBe("ok");
      if (helperRefs.status === "ok") {
        expect(helperRefs.references.some((ref) => ref.file === consumerFile && ref.range.start.line === 4)).toBe(true);
      }
      const instanceRefs = await findReferences(index, {
        file: utilFile,
        line: 4,
        column: columnOf(util, 4, "instanceOnly"),
      });
      expect(instanceRefs.status).toBe("ok");
      if (instanceRefs.status === "ok") {
        expect(instanceRefs.references.some((ref) => ref.file === consumerFile && ref.range.start.line === 5)).toBe(
          false,
        );
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it("limits non-public Java static imports to the declaring package", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-java-static-access-"));
    const util = [
      "package p;",
      "public class Util {",
      "  public static int shown() { return 1; }",
      "  static int hidden() { return 2; }",
      "  protected static int shielded() { return 3; }",
      "  private static int secret() { return 4; }",
      "}",
    ];
    const outside = [
      "package client;",
      "import static p.Util.*;",
      "class Outside {",
      "  int useShown() { return shown(); }",
      "  int useHidden() { return hidden(); }",
      "  int useShielded() { return shielded(); }",
      "}",
    ];
    const explicit = [
      "package client;",
      "import static p.Util.hidden;",
      "import static p.Util.shielded;",
      "import static p.Util.shown;",
      "class Explicit {",
      "  int useShown() { return shown(); }",
      "  int useHidden() { return hidden(); }",
      "  int useShielded() { return shielded(); }",
      "}",
    ];
    const inside = [
      "package p;",
      "import static p.Util.*;",
      "class Inside {",
      "  int useShown() { return shown(); }",
      "  int useHidden() { return hidden(); }",
      "  int useShielded() { return shielded(); }",
      "  int useSecret() { return secret(); }",
      "}",
    ];
    const samePackageNamed = [
      "package p;",
      "import static p.Util.hidden;",
      "import static p.Util.shielded;",
      "class NamedInside {",
      "  int useHidden() { return hidden(); }",
      "  int useShielded() { return shielded(); }",
      "}",
    ];
    try {
      const paths = await writeFixtureFiles(root, {
        "p/Util.java": util.join("\n"),
        "p/Inside.java": inside.join("\n"),
        "p/NamedInside.java": samePackageNamed.join("\n"),
        "client/Outside.java": outside.join("\n"),
        "client/Explicit.java": explicit.join("\n"),
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      const goto = (file: string, lines: string[], line: number, name: string) =>
        goToDefinition(index, { file, line, column: columnOf(lines, line, name) });
      for (const [file, lines, line, name] of [
        [paths["client/Outside.java"]!, outside, 4, "shown"],
        [paths["client/Explicit.java"]!, explicit, 6, "shown"],
        [paths["p/Inside.java"]!, inside, 5, "hidden"],
        [paths["p/Inside.java"]!, inside, 6, "shielded"],
        [paths["p/NamedInside.java"]!, samePackageNamed, 5, "hidden"],
        [paths["p/NamedInside.java"]!, samePackageNamed, 6, "shielded"],
      ] as const) {
        const result = await goto(file, lines, line, name);
        expect(result.status).toBe("ok");
        if (result.status === "ok") expect(normalizePath(result.definition.file)).toBe(paths["p/Util.java"]);
      }
      for (const [file, lines, line, name] of [
        [paths["client/Outside.java"]!, outside, 5, "hidden"],
        [paths["client/Outside.java"]!, outside, 6, "shielded"],
        [paths["client/Explicit.java"]!, explicit, 7, "hidden"],
        [paths["client/Explicit.java"]!, explicit, 8, "shielded"],
        [paths["p/Inside.java"]!, inside, 7, "secret"],
      ] as const) {
        expect((await goto(file, lines, line, name)).status).toBe("not_found");
      }
      for (const [line, name, insideLine, outsideLine, explicitLine] of [
        [4, "hidden", 5, 5, 7],
        [5, "shielded", 6, 6, 8],
      ] as const) {
        const refs = await findReferences(index, {
          file: paths["p/Util.java"]!,
          line,
          column: columnOf(util, line, name),
        });
        expect(refs.status).toBe("ok");
        if (refs.status === "ok") {
          expect(
            refs.references.some((ref) => ref.file === paths["p/Inside.java"] && ref.range.start.line === insideLine),
          ).toBe(true);
          expect(
            refs.references.some(
              (ref) => ref.file === paths["p/NamedInside.java"] && ref.range.start.line === insideLine,
            ),
          ).toBe(true);
          expect(
            refs.references.some(
              (ref) => ref.file === paths["client/Outside.java"] && ref.range.start.line === outsideLine,
            ),
          ).toBe(false);
          expect(
            refs.references.some(
              (ref) => ref.file === paths["client/Explicit.java"] && ref.range.start.line === explicitLine,
            ),
          ).toBe(false);
        }
      }
      const graph = await buildSymbolGraphDetailed(index);
      const node = (file: string, name: string, kind?: string) =>
        [...graph.nodes.values()].find(
          (entry) => entry.file === file && entry.name === name && (!kind || entry.kind === kind),
        );
      const target = (name: string) => node(paths["p/Util.java"]!, name)?.id;
      for (const name of ["shown", "hidden", "shielded"]) expect(target(name)).toBeDefined();
      const edge = (file: string, name: string, targetName: string, label: "calls" | "imports") =>
        graph.edges.some(
          (entry) =>
            entry.from === node(file, name, label === "imports" ? "import" : undefined)?.id &&
            entry.to === target(targetName) &&
            (label === "imports" || entry.label === label),
        );
      for (const file of [paths["client/Outside.java"]!, paths["client/Explicit.java"]!]) {
        expect(edge(file, "useShown", "shown", "calls")).toBe(true);
        expect(edge(file, "useHidden", "hidden", "calls")).toBe(false);
        expect(edge(file, "useShielded", "shielded", "calls")).toBe(false);
        expect(edge(file, "shown", "shown", "imports")).toBe(true);
        expect(edge(file, "hidden", "hidden", "imports")).toBe(false);
        expect(edge(file, "shielded", "shielded", "imports")).toBe(false);
      }
      expect(edge(paths["p/Inside.java"]!, "useHidden", "hidden", "calls")).toBe(true);
      expect(edge(paths["p/Inside.java"]!, "useShielded", "shielded", "calls")).toBe(true);
      expect(edge(paths["p/Inside.java"]!, "useSecret", "secret", "calls")).toBe(false);
      for (const [name, caller] of [
        ["hidden", "useHidden"],
        ["shielded", "useShielded"],
      ] as const) {
        expect(edge(paths["p/NamedInside.java"]!, caller, name, "calls")).toBe(true);
        expect(edge(paths["p/NamedInside.java"]!, name, name, "imports")).toBe(true);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it("binds named Java static imports only to the declared owner's visible static members", async () => {
    useTypeScriptEngine("the package of a Java or Kotlin file");
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-java-named-static-owner-"));
    const util = [
      "package p;",
      "public class Util {",
      "  public static int hit(int a) { return a; }",
      "  public int other() { return 0; }",
      "  static int hidden() { return 3; }",
      "}",
      "class Other { public static int hit(int a, int b) { return a + b; } }",
    ];
    const consumer = [
      "package client;",
      "import static p.Util.hit;",
      "import static p.Util.other;",
      "class Use {",
      "  int yes() { return hit(1); }",
      "  int noInstance() { return other(); }",
      "  int noSibling() { return hit(1, 2); }",
      "}",
    ];
    const samePackage = [
      "package p;",
      "import static p.Util.hidden;",
      "class Same { int call() { return hidden(); } }",
    ];
    const outside = [
      "package client;",
      "import static p.Util.hidden;",
      "class Outside { int call() { return hidden(); } }",
    ];
    try {
      const files = await writeFixtureFiles(root, {
        "p/Util.java": util.join("\n"),
        "p/Same.java": samePackage.join("\n"),
        "client/Use.java": consumer.join("\n"),
        "client/Outside.java": outside.join("\n"),
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      const go = (file: string, lines: string[], line: number, name: string) =>
        goToDefinition(index, { file, line, column: columnOf(lines, line, name) });
      const hit = await go(files["client/Use.java"]!, consumer, 5, "hit");
      const local = await go(files["p/Same.java"]!, samePackage, 3, "hidden");
      expect(hit.status).toBe("ok");
      if (hit.status === "ok") expect(hit.definition.range.start.line).toBe(3);
      expect(local.status).toBe("ok");
      if (local.status === "ok") expect(local.definition.file).toBe(files["p/Util.java"]);
      expect((await go(files["client/Use.java"]!, consumer, 6, "other")).status).toBe("not_found");
      expect((await go(files["client/Use.java"]!, consumer, 7, "hit")).status).toBe("not_found");
      expect((await go(files["client/Outside.java"]!, outside, 3, "hidden")).status).toBe("not_found");
      const ref = (line: number, name: string) =>
        findReferences(index, { file: files["p/Util.java"]!, line, column: columnOf(util, line, name) });
      for (const [line, name, included, excluded] of [
        [3, "hit", files["client/Use.java"]!, files["client/Outside.java"]!],
        [5, "hidden", files["p/Same.java"]!, files["client/Outside.java"]!],
      ] as const) {
        const result = await ref(line, name);
        expect(result.status).toBe("ok");
        if (result.status === "ok") {
          expect(result.references.some((site) => site.file === included)).toBe(true);
          expect(result.references.some((site) => site.file === excluded)).toBe(false);
        }
      }
      const siblingRefs = await ref(7, "hit");
      expect(siblingRefs.status).toBe("ok");
      if (siblingRefs.status === "ok")
        expect(siblingRefs.references.some((site) => site.file === files["client/Use.java"])).toBe(false);
      const graph = await buildSymbolGraphDetailed(index);
      const node = (file: string, name: string, kind?: string) =>
        [...graph.nodes.values()].find(
          (entry) => entry.file === file && entry.name === name && (!kind || entry.kind === kind),
        );
      const utilDefs = index.byFile.get(fileIdentityKey(files["p/Util.java"]!))!.locals;
      const target = (name: string, line: number) =>
        defNodeId(utilDefs.find((def) => def.localName === name && def.range.start.line === line)!);
      const edge = (from: string | undefined, to: string | undefined, label?: string) =>
        graph.edges.some((entry) => entry.from === from && entry.to === to && (!label || entry.label === label));
      const use = files["client/Use.java"]!;
      expect(edge(node(use, "yes")?.id, target("hit", 3), "calls")).toBe(true);
      expect(edge(node(use, "noSibling")?.id, target("hit", 7), "calls")).toBe(false);
      expect(edge(node(use, "noSibling")?.id, target("hit", 3), "calls")).toBe(false);
      expect(edge(node(use, "noInstance")?.id, target("other", 4), "calls")).toBe(false);
      expect(edge(node(use, "hit", "import")?.id, target("hit", 3))).toBe(true);
      expect(edge(node(use, "hit", "import")?.id, target("hit", 7))).toBe(false);
      expect(edge(node(use, "other", "import")?.id, target("other", 4))).toBe(false);
      expect(edge(node(files["p/Same.java"]!, "hidden", "import")?.id, target("hidden", 5))).toBe(true);
      expect(edge(node(files["client/Outside.java"]!, "hidden", "import")?.id, target("hidden", 5))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
it("keeps a Java interface method partial when an anonymous class implements it through a child interface", async () => {
  useTypeScriptEngine("a member of a known Java or Kotlin value");
  await withBatch3Fixture(
    "cg-java-anonymous-implementation-",
    {
      "Contract.java": "package fixture;\ninterface Contract<T> { void work(); }\n",
      "Child.java": "package fixture;\ninterface Child extends Contract<String> {}\n",
      "Use.java": [
        "package fixture;",
        "class Use { Child field = new fixture.Child() { public void work() {} }; }",
        "class Decoy { void work() {} }",
      ].join("\n"),
    },
    async ({ root, files }) => {
      const index = await buildProjectIndex(root, { cache: "off" });
      const refs = await findReferences(index, { file: files["Contract.java"]!, line: 2, column: 30 });
      expect(refs.status).toBe("ok");
      if (refs.status === "ok") {
        expect(refs.referenceCoverage.reasons).toContain("strategy_unavailable");
        expect(refs.references.map((ref) => ref.file)).toEqual([files["Contract.java"]]);
      }
    },
  );
});

it("keeps Java overrides partial when an inherited nested type can shadow an explicit import", async () => {
  useTypeScriptEngine("a JVM package with a file that nobody could read");
  const sources = {
    "a/Holder.java": [
      "package a;",
      "public class Holder {",
      "    public static class Base { public void work() {} }",
      "}",
      "class Base {}",
    ].join("\n"),
    "b/Container.java": [
      "package b;",
      "import a.Holder;",
      "import c.Base;",
      "public class Container extends Holder {",
      "    public static class Child extends Base { @Override public void work() {} }",
      "}",
    ].join("\n"),
    "c/Base.java": "package c;\npublic class Base { public void unrelated() {} }\n",
  };
  await withBatch3Fixture("cg-java-nested-base-homonym-", sources, async ({ root, files }) => {
    const index = await buildProjectIndex(root, { cache: "off" });
    const file = "a/Holder.java";
    const column = columnOf(sources[file].split("\n"), 3, "work");
    const refs = await findReferences(index, { file: files[file]!, line: 3, column });
    expect(refs.status).toBe("ok");
    if (refs.status !== "ok") return;
    expect(refs.referenceCoverage.state).toBe("partial");
    expect(refs.referenceCoverage.reasons).toContain("strategy_unavailable");
    expect(refs.referenceCoverage.affectedFiles).toContain(files["b/Container.java"]);
  });
});

describe("Java inherited package access", () => {
  it("does not inherit package-private methods across packages or hide a named static import", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-java-inherited-package-"));
    const base = [
      "package a;",
      "public class Base {",
      "  void hit() {}",
      "  public void open() {}",
      "  protected void guard() {}",
      "}",
    ];
    const same = [
      "package a;",
      "class Same extends Base {",
      "  void qualified() { this.hit(); }",
      "  void bare() { hit(); }",
      "}",
    ];
    const derived = [
      "package b;",
      "import a.Base;",
      "import static q.Tools.hit;",
      "class Derived extends Base {",
      "  void qualified() { this.hit(); }",
      "  void bare() { hit(); }",
      "  void publicCall() { open(); }",
      "  void protectedCall() { guard(); }",
      "}",
    ];
    const plain = [
      "package b;",
      "import a.Base;",
      "class Plain extends Base {",
      "  void qualified() { this.hit(); }",
      "  void bare() { hit(); }",
      "}",
    ];
    const tools = "package q; public class Tools { public static void hit() {} }";
    try {
      const files = await writeFixtureFiles(root, {
        "a/Base.java": base.join("\n"),
        "a/Same.java": same.join("\n"),
        "b/Derived.java": derived.join("\n"),
        "b/Plain.java": plain.join("\n"),
        "q/Tools.java": tools,
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      const go = (file: string, lines: string[], line: number, name: string) =>
        goToDefinition(index, { file, line, column: columnOf(lines, line, name) });
      for (const [file, lines, line, name, target] of [
        [files["a/Same.java"]!, same, 3, "hit", files["a/Base.java"]!],
        [files["a/Same.java"]!, same, 4, "hit", files["a/Base.java"]!],
        [files["b/Derived.java"]!, derived, 6, "hit", files["q/Tools.java"]!],
        [files["b/Derived.java"]!, derived, 7, "open", files["a/Base.java"]!],
        [files["b/Derived.java"]!, derived, 8, "guard", files["a/Base.java"]!],
      ] as const) {
        const result = await go(file, lines, line, name);
        expect(result.status).toBe("ok");
        if (result.status === "ok") expect(result.definition.file).toBe(target);
      }
      for (const [file, lines, line] of [
        [files["b/Derived.java"]!, derived, 5],
        [files["b/Plain.java"]!, plain, 4],
        [files["b/Plain.java"]!, plain, 5],
      ] as const) {
        expect((await go(file, lines, line, "hit")).status).toBe("not_found");
      }
      const refs = (file: string, lines: string[], line: number, name: string) =>
        findReferences(index, { file, line, column: columnOf(lines, line, name) });
      const inheritedRefs = await refs(files["a/Base.java"]!, base, 3, "hit");
      expect(inheritedRefs.status).toBe("ok");
      if (inheritedRefs.status === "ok") {
        const sites = inheritedRefs.references;
        expect(sites.some((site) => site.file === files["a/Same.java"] && site.range.start.line === 3)).toBe(true);
        expect(sites.some((site) => site.file === files["a/Same.java"] && site.range.start.line === 4)).toBe(true);
        expect(sites.some((site) => site.file === files["b/Derived.java"] || site.file === files["b/Plain.java"])).toBe(
          false,
        );
      }
      const toolsRefs = await refs(files["q/Tools.java"]!, [tools], 1, "hit");
      expect(toolsRefs.status).toBe("ok");
      if (toolsRefs.status === "ok")
        expect(
          toolsRefs.references.some((site) => site.file === files["b/Derived.java"] && site.range.start.line === 6),
        ).toBe(true);
      for (const [line, name, useLine] of [
        [4, "open", 7],
        [5, "guard", 8],
      ] as const) {
        const result = await refs(files["a/Base.java"]!, base, line, name);
        expect(result.status).toBe("ok");
        if (result.status === "ok")
          expect(
            result.references.some(
              (site) => site.file === files["b/Derived.java"] && site.range.start.line === useLine,
            ),
          ).toBe(true);
      }
      const graph = await buildSymbolGraphDetailed(index);
      const node = (file: string, name: string) =>
        [...graph.nodes.values()].find((entry) => entry.file === file && entry.name === name)?.id;
      const calls = (file: string, caller: string, target: string, name: string) =>
        graph.edges.some(
          (edge) => edge.from === node(file, caller) && edge.to === node(target, name) && edge.label === "calls",
        );
      const baseFile = files["a/Base.java"]!;
      const toolsFile = files["q/Tools.java"]!;
      const derivedFile = files["b/Derived.java"]!;
      expect(calls(files["a/Same.java"]!, "qualified", baseFile, "hit")).toBe(true);
      expect(calls(files["a/Same.java"]!, "bare", baseFile, "hit")).toBe(true);
      expect(calls(derivedFile, "qualified", baseFile, "hit")).toBe(false);
      expect(calls(derivedFile, "bare", baseFile, "hit")).toBe(false);
      expect(calls(derivedFile, "bare", toolsFile, "hit")).toBe(true);
      expect(calls(files["b/Plain.java"]!, "qualified", baseFile, "hit")).toBe(false);
      expect(calls(files["b/Plain.java"]!, "bare", baseFile, "hit")).toBe(false);
      expect(calls(derivedFile, "publicCall", baseFile, "open")).toBe(true);
      expect(calls(derivedFile, "protectedCall", baseFile, "guard")).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("Java lowercase class import bindings", () => {
  it("binds a lowercase class segment as a named import and keeps star imports", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-java-lowercase-import-"));
    try {
      const bindings: ImportBinding[] = await collectImportsForFile(path.join(root, "Consumer.java"), root, {
        source: "import com.example.myClass;\nimport com.example.*;\n",
      });
      expect(bindings).toEqual([
        expect.objectContaining({
          kind: "named",
          local: "myClass",
          imported: "myClass",
          from: "com.example.myClass",
          resolved: { external: "com.example.myClass" },
          typeOnly: false,
        }),
        expect.objectContaining({ kind: "star", from: "com.example", jvmTypeWildcardName: "example", typeOnly: false }),
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("Java authoritative package imports", () => {
  it("keeps undeclared package names external without guessing bindings or file edges", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-java-authoritative-package-"));
    try {
      const paths = await writeFixtureFiles(root, JVM_PACKAGE_IMPORT_SOURCES);
      const index = await buildProjectIndex(root, { cache: "off" });
      for (const row of JVM_PACKAGE_IMPORT_CASES.filter((entry) => entry.file.endsWith(".java"))) {
        const file = paths[row.file]!;
        const module = index.byFile.get(fileIdentityKey(file));
        expect(module?.imports, row.file).toHaveLength(1);
        const resolved = module?.imports[0]?.resolved;
        if (row.target) {
          expect(resolved, row.file).toBe(paths[row.target.file]);
        } else {
          expect(resolved, row.file).toEqual({ external: row.specifier });
        }
        expect(module?.parserDegraded, row.file).toBeUndefined();
        expect(module?.importLookupIncomplete, row.file).toBeUndefined();
        const fileEdges = index.graph.edges
          .filter((edge) => fileIdentityKey(edge.from) === fileIdentityKey(file))
          .flatMap((edge) => (edge.to.type === "file" ? [normalizePath(edge.to.path)] : []));
        expect(fileEdges, row.file).toEqual(row.target ? [paths[row.target.file]] : []);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("Java package files without a usable syntax tree", () => {
  // A file over the native source limit is never parsed whole, so its package comes from a bounded parse of its head. It
  // stays in the package index and declares no names, as it did when packages were read from source text.
  it("keeps a file over the native source limit in its package for wildcard and same-named imports", async () => {
    useTypeScriptEngine("the package of a Java or Kotlin file");
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-java-no-tree-package-"));
    try {
      const padding = "// padding\n".repeat(Math.ceil(DEFAULT_NATIVE_SOURCE_MAX_BYTES / 11) + 1);
      const paths = await writeFixtureFiles(root, {
        "p3/Big.java": `package com.acme.p3;\n\npublic class Big {}\n${padding}`,
        "p3/Small.java": "package com.acme.p3;\n\npublic class Small {}\n",
        "app/Use.java": [
          "package com.acme.app;",
          "import com.acme.p3.*;",
          "import com.acme.p3.Big;",
          "class Use {}",
          "",
        ].join("\n"),
      });
      const use = paths["app/Use.java"]!;
      const big = paths["p3/Big.java"]!;
      const small = paths["p3/Small.java"]!;

      const index = await buildProjectIndex(root, { cache: "off" });

      expect(index.byFile.get(fileIdentityKey(big))?.jvmFacts).toEqual({
        packageName: "com.acme.p3",
        symbols: [],
        incomplete: true,
      });
      const importsFrom = index.graph.edges
        .filter((edge) => fileIdentityKey(edge.from) === fileIdentityKey(use) && edge.to.type === "file")
        .map((edge) => (edge.to.type === "file" ? normalizePath(edge.to.path) : ""))
        .sort();
      expect(importsFrom).toEqual([big, small].sort());
      const named = index.byFile
        .get(fileIdentityKey(use))
        ?.imports.find((binding) => binding.from === "com.acme.p3.Big");
      expect(named?.resolved).toBe(big);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // A Java import names a type only. A public Java type lives in the file its name spells, so an incomplete Java file can
  // declare only that one type; an incomplete Kotlin file can declare any class, but a type that a file proves rules
  // out another type of that name, and a Kotlin function (such as a factory named like its interface) is not imported.
  it("binds a type a file proves beside an incomplete file, and leaves a name only an incomplete Kotlin file may declare", async () => {
    useTypeScriptEngine("a JVM package with a file that nobody could read");
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-java-no-tree-siblings-"));
    try {
      const padding = "// padding\n".repeat(Math.ceil(DEFAULT_NATIVE_SOURCE_MAX_BYTES / 11) + 1);
      const imports = ["com.acme.p4.Wrapped", "com.acme.p4.Generated", "com.acme.p5.Solid", "com.acme.p5.Service"];
      const useLines = (extra: string[]): string =>
        [
          "package com.acme.app;",
          "",
          ...[...imports, ...extra].map((name) => `import ${name};`),
          "",
          "class Use {}",
          "",
        ].join("\n");
      const paths = await writeFixtureFiles(root, {
        "p4/Generated.java": `package com.acme.p4;\n\npublic class Generated {}\n${padding}`,
        "p4/Wrapped.java": "package com.acme.p4;\n\npublic class Wrapped {}\n",
        // Gen.kt may declare `Hidden`, `Missing`, and a factory `fun Service()` next to the interface in Iface.kt.
        "p5/Gen.kt": `package com.acme.p5\n\nclass Hidden\n${padding}`,
        "p5/Iface.kt": "package com.acme.p5\n\ninterface Service\n",
        "p5/Solid.java": "package com.acme.p5;\n\npublic class Solid {}\n",
        "app/Plain.java": useLines([]),
        "app/Use.java": useLines(["com.acme.p5.Hidden", "com.acme.p5.Missing"]),
      });

      const index = await buildProjectIndex(root, { cache: "off" });

      const moduleOf = (relative: string) => index.byFile.get(fileIdentityKey(paths[relative]!));
      const resolvedImports = (relative: string): Record<string, string> =>
        Object.fromEntries(
          (moduleOf(relative)?.imports ?? []).map((binding) => [
            binding.from,
            typeof binding.resolved === "string" ? normalizePath(binding.resolved) : "external",
          ]),
        );
      const proven = {
        "com.acme.p4.Wrapped": paths["p4/Wrapped.java"],
        "com.acme.p4.Generated": paths["p4/Generated.java"],
        "com.acme.p5.Solid": paths["p5/Solid.java"],
        "com.acme.p5.Service": paths["p5/Iface.kt"],
      };
      // Generated.java is the only file that can declare `Generated`; Wrapped.java, Solid.java, and Iface.kt prove theirs.
      expect(resolvedImports("app/Plain.java")).toEqual(proven);
      expect(moduleOf("app/Plain.java")?.parserDegraded).toBeUndefined();
      expect(moduleOf("app/Plain.java")?.importLookupIncomplete).toBeUndefined();
      // Gen.kt may declare `Hidden` or `Missing`, and nothing proves it does not.
      expect(resolvedImports("app/Use.java")).toEqual({
        ...proven,
        "com.acme.p5.Hidden": "external",
        "com.acme.p5.Missing": "external",
      });
      expect(moduleOf("app/Use.java")).toMatchObject({ parserDegraded: true, importLookupIncomplete: true });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // Directories shaped like the package let the generic fallback find a file by its name (`com/acme/p6/Hidden`), which
  // is how `Outer.Inner` reaches `Outer.java`. That fallback must not answer for a name the lookup left unproven.
  it("does not bind a file by its path while an incomplete file may declare the imported type", async () => {
    useTypeScriptEngine("the package of a Java or Kotlin file");
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-java-no-tree-path-fallback-"));
    try {
      const padding = "// padding\n".repeat(Math.ceil(DEFAULT_NATIVE_SOURCE_MAX_BYTES / 11) + 1);
      const paths = await writeFixtureFiles(root, {
        "com/acme/p6/Hidden.kt": `package com.acme.p6\n\nclass Hidden\n${padding}`,
        "com/acme/p6/Outer.java": "package com.acme.p6;\n\npublic class Outer { public static class Inner {} }\n",
        "com/acme/app/Use.java": [
          "package com.acme.app;",
          "",
          "import com.acme.p6.Hidden;",
          "import com.acme.p6.Outer.Inner;",
          "",
          "class Use {}",
          "",
        ].join("\n"),
      });
      const use = paths["com/acme/app/Use.java"]!;

      const index = await buildProjectIndex(root, { cache: "off" });

      const useModule = index.byFile.get(fileIdentityKey(use));
      const resolved = Object.fromEntries(
        (useModule?.imports ?? []).map((binding) => [
          binding.from,
          typeof binding.resolved === "string" ? normalizePath(binding.resolved) : "external",
        ]),
      );
      // Hidden.kt may declare `Hidden`, but its name is no proof; the lookup for a nested type is complete.
      expect(resolved).toEqual({
        "com.acme.p6.Hidden": "external",
        "com.acme.p6.Outer.Inner": paths["com/acme/p6/Outer.java"],
      });
      expect(useModule).toMatchObject({ parserDegraded: true, importLookupIncomplete: true });
      const fileEdges = index.graph.edges
        .filter((edge) => fileIdentityKey(edge.from) === fileIdentityKey(use) && edge.to.type === "file")
        .map((edge) => (edge.to.type === "file" ? normalizePath(edge.to.path) : ""));
      expect(fileEdges).toEqual([paths["com/acme/p6/Outer.java"]]);
      const unresolved = getUnresolvedImports(index.graph, { projectRoot: root }).map((entry) => entry.name);
      expect(unresolved).toEqual(["com.acme.p6.Hidden"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // A static member import and a wildcard import look up their owner type, as a named import looks up its type. Its
  // dependency edge asks the same question as its binding, so neither can bind a file by a path-shaped guess.
  // Directories shaped like the package let that guess find Hidden.kt by its name; a Maven layout hides Util.java.
  async function indexOwnerProject(root: string) {
    const padding = "// padding\n".repeat(Math.ceil(DEFAULT_NATIVE_SOURCE_MAX_BYTES / 11) + 1);
    const importer = (importLines: string[]): string =>
      ["package com.acme.app;", "", ...importLines, "", "class Use {}", ""].join("\n");
    const paths = await writeFixtureFiles(root, {
      "com/acme/p7/Hidden.kt": `package com.acme.p7\n\nobject Hidden { fun run() {} }\n${padding}`,
      "com/acme/app/UseStatic.java": importer(["import static com.acme.p7.Hidden.run;"]),
      "com/acme/app/UseStaticStar.java": importer(["import static com.acme.p7.Hidden.*;"]),
      "com/acme/app/UseTypeStar.java": importer(["import com.acme.p7.Hidden.*;"]),
      "src/main/java/com/acme/p8/Util.java":
        "package com.acme.p8;\n\npublic class Util { public static int helper() { return 1; } }\n",
      "src/main/java/com/acme/app/UseUtil.java": importer([
        "import static com.acme.p8.Util.helper;",
        "import static java.lang.Math.max;",
      ]),
    });
    const index = await buildProjectIndex(root, { cache: "off" });
    const moduleOf = (relative: string) => index.byFile.get(fileIdentityKey(paths[relative]!));
    const bindingsOf = (relative: string): Record<string, string> =>
      Object.fromEntries(
        (moduleOf(relative)?.imports ?? []).map((binding) => [
          binding.from,
          typeof binding.resolved === "string" ? normalizePath(binding.resolved) : "external",
        ]),
      );
    // The edges of a file by the import as written, each to the file it names or `external`.
    const edgesOf = (relative: string): Record<string, string> =>
      Object.fromEntries(
        index.graph.edges
          .filter((edge) => fileIdentityKey(edge.from) === fileIdentityKey(paths[relative]!))
          .map((edge) => [edge.raw, edge.to.type === "file" ? normalizePath(edge.to.path) : "external"]),
      );
    return { index, paths, moduleOf, bindingsOf, edgesOf };
  }

  it("resolves the edge of a static member import through its owner, as its binding does", async () => {
    useTypeScriptEngine("a JVM package with a file that nobody could read");
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-java-no-tree-static-owner-"));
    try {
      const { index, paths, moduleOf, bindingsOf, edgesOf } = await indexOwnerProject(root);

      // Hidden.kt may declare `Hidden`, so nothing proves the owner: the binding is external and so is the edge, named as
      // the import is written, instead of a file found by the path `com/acme/p7/Hidden`.
      expect(bindingsOf("com/acme/app/UseStatic.java")).toEqual({ "com.acme.p7.Hidden": "external" });
      expect(edgesOf("com/acme/app/UseStatic.java")).toEqual({ "com.acme.p7.Hidden.run": "external" });
      expect(moduleOf("com/acme/app/UseStatic.java")).toMatchObject({
        parserDegraded: true,
        importLookupIncomplete: true,
      });
      // The wildcard importers of the same project name `com.acme.p7.Hidden`, and the static import names its member.
      const unresolved = getUnresolvedImports(index.graph, { projectRoot: root })
        .map((entry) => entry.name)
        .filter((name) => name.startsWith("com.acme."))
        .sort();
      expect(unresolved).toEqual(["com.acme.p7.Hidden", "com.acme.p7.Hidden.run"]);

      // A complete owner is bound, and its edge names its file though no path-shaped guess reaches a Maven layout. The
      // import as written still names the edge, and a member of the JDK stays external.
      const util = paths["src/main/java/com/acme/p8/Util.java"]!;
      const useUtil = "src/main/java/com/acme/app/UseUtil.java";
      expect(bindingsOf(useUtil)).toEqual({ "com.acme.p8.Util": util, "java.lang.Math": "external" });
      expect(edgesOf(useUtil)).toEqual({ "com.acme.p8.Util.helper": util, "java.lang.Math.max": "external" });
      expect(moduleOf(useUtil)?.parserDegraded).toBeUndefined();
      expect(moduleOf(useUtil)?.importLookupIncomplete).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("marks the importer of a static or type wildcard whose owner an incomplete file may declare", async () => {
    useTypeScriptEngine("the package of a Java or Kotlin file");
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-java-no-tree-wildcard-owner-"));
    try {
      const { moduleOf, bindingsOf, edgesOf } = await indexOwnerProject(root);

      // Neither wildcard proves its owner, so each binding stays external and its module records that, so a later build
      // resolves it again once Hidden.kt reads.
      for (const relative of ["com/acme/app/UseStaticStar.java", "com/acme/app/UseTypeStar.java"]) {
        expect(bindingsOf(relative), relative).toEqual({ "com.acme.p7.Hidden": "external" });
        expect(edgesOf(relative), relative).toEqual({ "com.acme.p7.Hidden": "external" });
        expect(moduleOf(relative), relative).toMatchObject({ parserDegraded: true, importLookupIncomplete: true });
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // A package-private class can sit in any file of its package, so an importer of that package cannot rule an incomplete
  // Java file out by its name. Another package can import only a public type, which lives in the file its name spells.
  it("keeps a Java file with another name as a possible declarer for an importer in its own package", async () => {
    useTypeScriptEngine("the package of a Java or Kotlin file");
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-java-no-tree-same-package-"));
    try {
      const padding = "// padding\n".repeat(Math.ceil(DEFAULT_NATIVE_SOURCE_MAX_BYTES / 11) + 1);
      const paths = await writeFixtureFiles(root, {
        // Definitions.java is over the limit past `Other`, so it may declare a package-private `Service` after it.
        "p9/Definitions.java": `package com.acme.p9;\n\nclass Other {}\n${padding}`,
        "p9/SamePackage.java": "package com.acme.p9;\n\nimport com.acme.p9.Service;\n\nclass SamePackage {}\n",
        "app/OtherPackage.java":
          "package com.acme.app;\n\nimport com.acme.p9.Service;\nimport com.acme.p9.Definitions;\n\nclass OtherPackage {}\n",
      });

      const index = await buildProjectIndex(root, { cache: "off" });

      const moduleOf = (relative: string) => index.byFile.get(fileIdentityKey(paths[relative]!));
      const resolved = (relative: string): Record<string, string> =>
        Object.fromEntries(
          (moduleOf(relative)?.imports ?? []).map((binding) => [
            binding.from,
            typeof binding.resolved === "string" ? normalizePath(binding.resolved) : "external",
          ]),
        );
      // The importer of package p9 may name a package-private type of Definitions.java, which nothing rules out.
      expect(resolved("p9/SamePackage.java")).toEqual({ "com.acme.p9.Service": "external" });
      expect(moduleOf("p9/SamePackage.java")).toMatchObject({ parserDegraded: true, importLookupIncomplete: true });
      // An importer of another package can name only a public type: `Service` would live in Service.java, which does not
      // exist, and `Definitions` is the file that Definitions.java spells.
      expect(resolved("app/OtherPackage.java")).toEqual({
        "com.acme.p9.Service": "external",
        "com.acme.p9.Definitions": paths["p9/Definitions.java"],
      });
      expect(moduleOf("app/OtherPackage.java")?.parserDegraded).toBeUndefined();
      expect(moduleOf("app/OtherPackage.java")?.importLookupIncomplete).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // `import p.*;` names every public type of package `p`, whichever language declares it, so a file of `p` that was not
  // read in full may declare types the wildcard binds. The wildcard still lists the file; its importer is marked.
  it("marks the importer of a package wildcard while a package file was not read in full, and still lists the file", async () => {
    useTypeScriptEngine("the package of a Java or Kotlin file");
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-java-wildcard-incomplete-"));
    try {
      const padding = "// padding\n".repeat(Math.ceil(DEFAULT_NATIVE_SOURCE_MAX_BYTES / 11) + 1);
      const paths = await writeFixtureFiles(root, {
        "bigj/Small.java": "package com.acme.bigj;\n\npublic class Small {}\n",
        "bigj/Big.java": `package com.acme.bigj;\n\npublic class Big {}\n${padding}`,
        "bigk/Peer.java": "package com.acme.bigk;\n\npublic class Peer {}\n",
        "bigk/Hidden.kt": `package com.acme.bigk\n\nclass Hidden\n${padding}`,
        "q/Other.java": "package com.acme.q;\n\npublic class Other {}\n",
        "app/UseBigJ.java": "package com.acme.app;\n\nimport com.acme.bigj.*;\n\nclass UseBigJ {}\n",
        "app/UseBigK.java": "package com.acme.app;\n\nimport com.acme.bigk.*;\n\nclass UseBigK {}\n",
        "app/UseQuiet.java": "package com.acme.app;\n\nimport com.acme.q.*;\n\nclass UseQuiet {}\n",
      });

      const index = await buildProjectIndex(root, { cache: "off" });

      const moduleOf = (relative: string) => index.byFile.get(fileIdentityKey(paths[relative]!));
      const starFiles = (relative: string): string[] | undefined =>
        moduleOf(relative)
          ?.imports.find((binding) => binding.kind === "star")
          ?.jvmPackageFiles?.map((file) => path.basename(file));
      // The file stays in its package either way: the wildcard lists it, and the importer is marked.
      expect(starFiles("app/UseBigJ.java")).toEqual(["Big.java", "Small.java"]);
      expect(starFiles("app/UseBigK.java")).toEqual(["Hidden.kt", "Peer.java"]);
      for (const importer of ["app/UseBigJ.java", "app/UseBigK.java"]) {
        expect(moduleOf(importer), importer).toMatchObject({ parserDegraded: true, importLookupIncomplete: true });
      }
      // A package whose files all read has nothing to mark.
      expect(starFiles("app/UseQuiet.java")).toEqual(["Other.java"]);
      expect(moduleOf("app/UseQuiet.java")?.parserDegraded).toBeUndefined();
      expect(moduleOf("app/UseQuiet.java")?.importLookupIncomplete).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps the wildcard edge after a warm edit and rename", async () => {
    useTypeScriptEngine("the package of a Java or Kotlin file");
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-java-wildcard-"));
    const cacheDir = await mkdtemp(path.join(os.tmpdir(), "cg-java-wildcard-cache-"));
    const fields = Array.from({ length: 70000 }, (_, index) => `  public int f${index};`).join("\n");
    const wildSource =
      "package app;\nimport big.*;\npublic class Wild { public int useIt() { return new Thing().x; } }\n";
    const options = { cache: "disk" as const, cacheDir, threads: 1, useNativeWorkers: false };
    const edgesFrom = (index: ProjectIndex, fromBase: string): string[] =>
      index.graph.edges
        .filter((edge) => path.basename(edge.from) === fromBase)
        .map((edge) => {
          const target = edge.to.type === "file" ? path.basename(edge.to.path) : edge.to.type;
          return `${target}:${edge.raw}`;
        })
        .sort();
    try {
      await mkdir(path.join(root, "app"), { recursive: true });
      await mkdir(path.join(root, "big"), { recursive: true });
      await writeFile(path.join(root, "big", "Thing.java"), "package big;\npublic class Thing { public int x; }\n");
      await writeFile(path.join(root, "big", "Big.java"), `package big;\npublic class Big {\n${fields}\n}\n`);
      await writeFile(path.join(root, "app", "Wild.java"), wildSource);
      const cold = await buildProjectIndexIncremental(root, options);
      const big = [...cold.byFile.values()].find((mod) => path.basename(mod.file) === "Big.java");
      expect(big?.syntaxTreeUnavailableReason).toContain("syntax tree projection exceeded max");
      expect(big?.jvmFacts).toEqual({ packageName: "big", symbols: [], incomplete: true });
      expect(edgesFrom(cold, "Wild.java").some((edge) => edge.startsWith("Big.java:"))).toBe(true);
      const warm = await buildProjectIndexIncremental(root, options);
      expect(edgesFrom(warm, "Wild.java")).toEqual(edgesFrom(cold, "Wild.java"));
      expect([...warm.byFile.values()].find((mod) => path.basename(mod.file) === "Big.java")?.jvmFacts).toEqual(
        big?.jvmFacts,
      );
      await writeFile(path.join(root, "app", "Wild.java"), `${wildSource}// touch\n`);
      const edited = await buildProjectIndexIncremental(root, options);
      expect(edgesFrom(edited, "Wild.java")).toEqual(edgesFrom(cold, "Wild.java"));
      await writeFile(path.join(root, "app", "Renamed.java"), wildSource.replace("class Wild", "class Renamed"));
      await rm(path.join(root, "app", "Wild.java"));
      const renamed = await buildProjectIndexIncremental(root, options);
      const coldFinal = await buildProjectIndex(root, { cache: "off", threads: 1, useNativeWorkers: false });
      expect(edgesFrom(renamed, "Renamed.java")).toEqual(edgesFrom(coldFinal, "Renamed.java"));
      expect(edgesFrom(renamed, "Renamed.java").some((edge) => edge.startsWith("Big.java:"))).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(cacheDir, { recursive: true, force: true });
    }
  });
});

describe("Java same-package sibling classes", () => {
  // #378: same-package classes have implicit visibility in Java, so a sibling class used as a
  // return type and constructed with `new` must resolve and be referenced without any import,
  // while a same-named class in another package must stay out of both results.
  const targetLines = ["package p;", "", "public class Target {}"];
  const useLines = [
    "/*",
    "package q;",
    "*/",
    "package p;",
    "",
    "class Use {",
    "  Target make() {",
    "    return new Target();",
    "  }",
    "}",
  ];
  const decoyTargetLines = ["package q;", "", "public class Target {}"];
  const decoyUseLines = [
    "package q;",
    "",
    "class UseDecoy {",
    "  Target make() {",
    "    return new Target();",
    "  }",
    "}",
  ];

  it("resolves sibling return types and constructors and excludes the other package", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-java-package-peer-"));
    try {
      const paths = await writeFixtureFiles(root, {
        "p/Target.java": `${targetLines.join("\n")}\n`,
        "p/Use.java": `${useLines.join("\n")}\n`,
        "q/Target.java": `${decoyTargetLines.join("\n")}\n`,
        "q/UseDecoy.java": `${decoyUseLines.join("\n")}\n`,
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      const targetPath = paths["p/Target.java"]!;
      const usePath = paths["p/Use.java"]!;
      const decoyPath = paths["q/Target.java"]!;

      for (const [line, token] of [
        [7, "Target"],
        [8, "Target"],
      ] as const) {
        const goto = await goToDefinition(index, {
          file: usePath,
          line,
          column: columnOf(useLines, line, token),
        });
        expect(goto.status, `Use.java:${line} must resolve`).toBe("ok");
        if (goto.status !== "ok") throw new Error("Expected the same-package class declaration");
        expect(normalizePath(goto.definition.file)).toBe(targetPath);
        expect(goto.definition.range.start.line).toBe(3);
      }

      const references = await findReferences(index, {
        file: targetPath,
        line: 3,
        column: columnOf(targetLines, 3, "Target"),
      });
      expect(references.status).toBe("ok");
      if (references.status !== "ok") throw new Error("Expected same-package class references");
      const sites = references.references.map(
        (reference) => `${normalizePath(reference.file)}:${reference.range.start.line}`,
      );
      expect(sites).toContain(`${usePath}:7`);
      expect(sites).toContain(`${usePath}:8`);
      expect(references.references.some((reference) => normalizePath(reference.file) === decoyPath)).toBe(false);

      const decoyReferences = await findReferences(index, {
        file: decoyPath,
        line: 3,
        column: columnOf(decoyTargetLines, 3, "Target"),
      });
      expect(decoyReferences.status).toBe("ok");
      if (decoyReferences.status !== "ok") throw new Error("Expected decoy package references");
      expect(decoyReferences.references.some((reference) => normalizePath(reference.file) === usePath)).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("Java constructor and spread-parameter declaration names", () => {
  it("does not count a constructor declaration name as a reference to the class", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-java-constructor-name-"));
    const file = path.join(root, "Probe.java");
    const source = ["class A {", "  A(int x) {}", "  void call() { new A(1); }", "}", ""].join("\n");
    try {
      await writeFile(file, source, "utf8");
      const index = await buildProjectIndex(root);
      const refs = await findReferences(index, { file, line: 1, column: 7 });
      expect(refs.status).toBe("ok");
      if (refs.status === "ok") {
        const lines = refs.references.map((reference) => reference.range.start.line);
        // The constructor declaration name on line 2 is a declaration, not a use of `A`.
        expect(lines).not.toContain(2);
        expect(lines).toContain(3);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("recognizes a spread parameter's declared name as a declaration name", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-java-spread-param-"));
    const file = path.join(root, "Spread.java");
    try {
      await writeFile(file, "class Spread { void m(int... rest) { } }\n", "utf8");
      const parsed = await parseFile(file);
      const spread = findFirstNodeByType(parsed.tree.rootNode, "spread_parameter");
      if (!spread) throw new Error("spread_parameter node not found");
      const declarator = spread.namedChildren.find((child) => child.type === "variable_declarator");
      expect(declarator).toBeDefined();
      // The `variable_declarator` under `spread_parameter` (`int... rest`) is a declared
      // name, so impact classification treats edits to it as a definition change.
      expect(parsed.sup.isDeclarationName(declarator!)).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("Java implicit-receiver precedence", () => {
  it("lets inherited, non-private methods shadow a static import across goto, references, and calls", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-java-inherited-member-"));
    try {
      const lines = [
        "package j;",
        "",
        "import static j.Util.hit;",
        "import static j.Util.hidden;",
        "",
        "class Derived extends Base {",
        "  int viaBase() { return hit(); }",
        "  static int fromStatic() { return hit(); }",
        "  int privateBase() { return hidden(); }",
        "}",
        "",
        "class Plain {",
        "  int imported() { return hit(); }",
        "}",
        "",
      ];
      const use = normalizePath(path.join(root, "Use.java"));
      const base = normalizePath(path.join(root, "Base.java"));
      const util = normalizePath(path.join(root, "Util.java"));
      await writeFile(use, lines.join("\n"));
      await writeFile(
        base,
        "package j;\n\nclass Base {\n  int hit() { return 4; }\n  private int hidden() { return 5; }\n}\n",
      );
      await writeFile(
        util,
        "package j;\n\nclass Util {\n  static int hit() { return 1; }\n  static int hidden() { return 2; }\n}\n",
      );
      const index = await buildProjectIndex(root, { cache: "off" });
      const gotoLine = async (line: number, name: string) => {
        const result = await goToDefinition(index, { file: use, line, column: lines[line - 1]!.lastIndexOf(name) + 1 });
        return result.status === "ok"
          ? `${path.basename(result.definition.file)}:${result.definition.range.start.line}`
          : null;
      };
      // The inherited method shadows the static import inside the subclass, even in a static
      // method, where the call is then invalid. A private base method is not inherited.
      expect(await gotoLine(7, "hit")).toBe("Base.java:4");
      expect(await gotoLine(8, "hit")).toBeNull();
      expect(await gotoLine(9, "hidden")).toBe("Util.java:5");
      expect(await gotoLine(13, "hit")).toBe("Util.java:4");
      const lineOf = async (file: string, line: number, column: number) => {
        const result = await findReferences(index, { file, line, column });
        if (result.status !== "ok") throw new Error("Expected references");
        return result.references
          .filter((reference) => normalizePath(reference.file) === use)
          .map((reference) => reference.range.start.line)
          .sort((a, b) => a - b);
      };
      expect(await lineOf(base, 4, "  int hit".length - 2)).toEqual([7]);
      expect(await lineOf(util, 4, "  static int hit".length - 2)).toEqual([3, 13]);
      const graph = await buildSymbolGraphDetailed(index);
      const calls = graph.edges
        .filter((edge) => edge.label === "calls")
        .map((edge) => `${graph.nodes.get(edge.from)?.name}->${path.basename(graph.nodes.get(edge.to)?.file ?? "")}`)
        .sort();
      expect(calls).toEqual(["imported->Util.java", "privateBase->Util.java", "viaBase->Base.java"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("applies static scope and overload arity to receiverless calls of the class's own methods", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-java-own-member-"));
    try {
      const lines = [
        "package j;",
        "",
        "class C {",
        "  void hit() {}",
        "  int pick(int a) { return a; }",
        "  int pick(int a, int b) { return a + b; }",
        "  static void run() { hit(); }",
        "  int two() { return pick(1, 2); }",
        "}",
        "",
      ];
      const file = normalizePath(path.join(root, "C.java"));
      await writeFile(file, lines.join("\n"));
      const index = await buildProjectIndex(root, { cache: "off" });
      const gotoLine = async (line: number, name: string) => {
        const result = await goToDefinition(index, { file, line, column: lines[line - 1]!.lastIndexOf(name) + 1 });
        return result.status === "ok" ? result.definition.range.start.line : null;
      };
      // An instance method is not callable without `this` from a static method; overloads are
      // chosen by argument count.
      expect(await gotoLine(7, "hit")).toBeNull();
      expect(await gotoLine(8, "pick")).toBe(6);
      const graph = await buildSymbolGraphDetailed(index);
      const calls = graph.edges
        .filter((edge) => edge.label === "calls")
        .map(
          (edge) =>
            `${graph.nodes.get(edge.from)?.name}->${graph.nodes.get(edge.to)?.name}:${edge.site?.range.start.line}`,
        );
      expect(calls).toEqual(["two->pick:8"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("finds an arity-compatible overload in a deeper ancestor before a static import", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-java-deep-overload-"));
    try {
      await writeFile(
        path.join(root, "GrandBase.java"),
        "package j;\nclass GrandBase { int hit(int a) { return a; } }\n",
      );
      await writeFile(
        path.join(root, "Base.java"),
        "package j;\nclass Base extends GrandBase { int hit() { return 0; } }\n",
      );
      await writeFile(
        path.join(root, "Util.java"),
        "package j;\nclass Util { static int hit(int a) { return -a; } }\n",
      );
      const lines = [
        "package j;",
        "",
        "import static j.Util.hit;",
        "",
        "class Derived extends Base {",
        "  int one() { return hit(1); }",
        "}",
        "",
      ];
      const use = normalizePath(path.join(root, "Use.java"));
      await writeFile(use, lines.join("\n"));
      const index = await buildProjectIndex(root, { cache: "off" });
      // Base.hit() cannot take one argument; overloads span the hierarchy, so GrandBase.hit(int) wins.
      const goto = await goToDefinition(index, { file: use, line: 6, column: lines[5]!.indexOf("hit") + 1 });
      expect(goto.status).toBe("ok");
      if (goto.status === "ok") expect(path.basename(goto.definition.file)).toBe("GrandBase.java");
      const graph = await buildSymbolGraphDetailed(index);
      const targets = graph.edges
        .filter((edge) => edge.label === "calls")
        .map((edge) => path.basename(graph.nodes.get(edge.to)?.file ?? ""));
      expect(targets).toEqual(["GrandBase.java"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("resolves an explicit this call to a grandparent overload instead of a nearer wrong-arity method", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-java-this-grand-overload-"));
    try {
      const lines = ["package p;", "class Derived extends Base {", "  int call() { return this.hit(1); }", "}"];
      const paths = await writeFixtureFiles(root, {
        "p/GrandBase.java": "package p;\nclass GrandBase { int hit(int value) { return value; } }\n",
        "p/Base.java": "package p;\nclass Base extends GrandBase { int hit() { return 0; } }\n",
        "p/Derived.java": lines.join("\n") + "\n",
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      const goto = await goToDefinition(index, {
        file: paths["p/Derived.java"]!,
        line: 3,
        column: columnOf(lines, 3, "hit"),
      });
      expect(goto.status).toBe("ok");
      if (goto.status !== "ok") throw new Error("Expected GrandBase.hit(int)");
      expect(normalizePath(goto.definition.file)).toBe(paths["p/GrandBase.java"]);
      expect(normalizePath(goto.definition.file)).not.toBe(paths["p/Base.java"]);
      const graph = await buildSymbolGraphDetailed(index);
      const targets = graph.edges
        .filter((edge) => edge.label === "calls" && graph.nodes.get(edge.from)?.name === "call")
        .map((edge) => normalizePath(graph.nodes.get(edge.to)?.file ?? ""));
      expect(targets).toEqual([paths["p/GrandBase.java"]]);
      expect(targets).not.toContain(paths["p/Base.java"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("treats same-arity inherited overloads as ambiguous and skips a private middle declaration", async () => {
    useTypeScriptEngine("a member of a known Java or Kotlin value");
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-java-overload-ambiguity-"));
    try {
      await mkdir(path.join(root, "a"), { recursive: true });
      await mkdir(path.join(root, "b"), { recursive: true });
      const files: Record<string, string> = {
        "a/GrandBase.java": "package a;\nclass GrandBase { int hit(int a) { return a; } }\n",
        "a/Base.java": "package a;\nclass Base extends GrandBase { int hit(String s) { return 0; } }\n",
        "a/Util.java": "package a;\nclass Util { static int hit(int a) { return -a; } }\n",
        "a/Use.java":
          "package a;\n\nimport static a.Util.hit;\n\nclass Derived extends Base {\n  int one() { return hit(1); }\n}\n",
        "b/GrandBase.java": "package b;\nclass GrandBase { int go() { return 1; } }\n",
        "b/Base.java": "package b;\nclass Base extends GrandBase { private int go() { return 2; } }\n",
        "b/Util.java": "package b;\nclass Util { static int go() { return 3; } }\n",
        "b/Use.java":
          "package b;\n\nimport static b.Util.go;\n\nclass Derived extends Base {\n  int use() { return go(); }\n}\n",
      };
      for (const [relative, text] of Object.entries(files)) await writeFile(path.join(root, relative), text);
      const index = await buildProjectIndex(root, { cache: "off" });
      const gotoAt = async (relative: string, name: string) => {
        const file = normalizePath(path.join(root, relative));
        const line = files[relative]!.split("\n")[5]!;
        const result = await goToDefinition(index, { file, line: 6, column: line.lastIndexOf(name) + 1 });
        return result.status === "ok" ? relative.split("/")[0] + "/" + path.basename(result.definition.file) : null;
      };
      // hit(String) and hit(int) both take one argument: no type ranking, so no target and no
      // fallback to the static import. A private Base.go() is not inherited, so GrandBase.go() wins.
      expect(await gotoAt("a/Use.java", "hit")).toBeNull();
      expect(await gotoAt("b/Use.java", "go")).toBe("b/GrandBase.java");
      const graph = await buildSymbolGraphDetailed(index);
      const calls = graph.edges
        .filter((edge) => edge.label === "calls")
        .map((edge) => `${graph.nodes.get(edge.from)?.name}->${path.basename(graph.nodes.get(edge.to)?.file ?? "")}`);
      expect(calls).toEqual(["use->GrandBase.java"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps same-signature defaults from unrelated interfaces ambiguous but collapses a proven override", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-java-interface-ambiguity-"));
    try {
      const files: Record<string, string> = {
        "Left.java": "package j;\ninterface Left { default int hit(int a) { return 1; } }\n",
        "Right.java": "package j;\ninterface Right { default int hit(int a) { return 2; } }\n",
        "Base.java": "package j;\nclass Base { int go(int a) { return 1; } }\n",
        "Mid.java": "package j;\nclass Mid extends Base { int go(int a) { return 2; } }\n",
        "Use.java":
          "package j;\nclass Both implements Left, Right {\n  int use() { return hit(1); }\n}\nclass Leaf extends Mid {\n  int use() { return go(1); }\n}\n",
      };
      for (const [relative, text] of Object.entries(files)) await writeFile(path.join(root, relative), text);
      const index = await buildProjectIndex(root, { cache: "off" });
      const use = normalizePath(path.join(root, "Use.java"));
      const useLines = files["Use.java"]!.split("\n");
      const gotoAt = async (line: number, name: string) => {
        const result = await goToDefinition(index, {
          file: use,
          line,
          column: useLines[line - 1]!.lastIndexOf(name) + 1,
        });
        return result.status === "ok" ? path.basename(result.definition.file) : null;
      };
      // Left.hit and Right.hit are unrelated; Mid.go overrides Base.go on the walked path.
      expect(await gotoAt(3, "hit")).toBeNull();
      expect(await gotoAt(6, "go")).toBe("Mid.java");
      const graph = await buildSymbolGraphDetailed(index);
      const calls = graph.edges
        .filter((edge) => edge.label === "calls")
        .map((edge) => path.basename(graph.nodes.get(edge.to)?.file ?? ""));
      expect(calls).toEqual(["Mid.java"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps a static import hidden in a static method when inherited instance overloads are ambiguous or inapplicable", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-java-static-hidden-"));
    try {
      const files: Record<string, string> = {
        "Base.java":
          "package j;\nclass Base { int hit(int a) { return a; } int hit(String s) { return 0; } int go(int a, int b) { return a; } }\n",
        "Util.java":
          "package j;\nclass Util { static int hit(int a) { return -a; } static int go(int a) { return a; } }\n",
        "Use.java":
          "package j;\n\nimport static j.Util.hit;\nimport static j.Util.go;\n\nclass Derived extends Base {\n  static int s1() { return hit(1); }\n  static int s2() { return go(1); }\n}\n",
      };
      for (const [relative, text] of Object.entries(files)) await writeFile(path.join(root, relative), text);
      const index = await buildProjectIndex(root, { cache: "off" });
      const use = normalizePath(path.join(root, "Use.java"));
      const useLines = files["Use.java"]!.split("\n");
      for (const [line, name] of [
        [7, "hit"],
        [8, "go"],
      ] as const) {
        const result = await goToDefinition(index, {
          file: use,
          line,
          column: useLines[line - 1]!.lastIndexOf(name) + 1,
        });
        expect(result.status).toBe("not_found");
      }
      const graph = await buildSymbolGraphDetailed(index);
      expect(graph.edges.filter((edge) => edge.label === "calls")).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does not treat same-spelled parameter types from different imports as an override", async () => {
    useTypeScriptEngine("a member of a known Java or Kotlin value");
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-java-override-identity-"));
    try {
      await mkdir(path.join(root, "a"), { recursive: true });
      await mkdir(path.join(root, "b"), { recursive: true });
      await writeFile(path.join(root, "a", "Foo.java"), "package j.a;\npublic class Foo {}\n");
      await writeFile(path.join(root, "b", "Foo.java"), "package j.b;\npublic class Foo {}\n");
      await writeFile(
        path.join(root, "Base.java"),
        "package j;\nimport j.a.Foo;\nclass Base { int hit(Foo f) { return 1; } }\n",
      );
      const lines = [
        "package j;",
        "import j.b.Foo;",
        "class Derived extends Base {",
        "  int hit(Foo f) { return 2; }",
        "  int use(Foo f) { return hit(f); }",
        "}",
        "",
      ];
      const derived = normalizePath(path.join(root, "Derived.java"));
      await writeFile(derived, lines.join("\n"));
      const index = await buildProjectIndex(root, { cache: "off" });
      // Base.hit(j.a.Foo) and Derived.hit(j.b.Foo) are distinct overloads of one arity.
      const goto = await goToDefinition(index, { file: derived, line: 5, column: lines[4]!.lastIndexOf("hit") + 1 });
      expect(goto.status).toBe("not_found");
      const graph = await buildSymbolGraphDetailed(index);
      expect(graph.edges.filter((edge) => edge.label === "calls")).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps a fixed-arity and a varargs inherited overload of one count ambiguous", async () => {
    useTypeScriptEngine("a member of a known Java or Kotlin value");
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-java-varargs-ambiguity-"));
    try {
      await writeFile(
        path.join(root, "GrandBase.java"),
        "package j;\nclass GrandBase { int hit(int... xs) { return 1; } }\n",
      );
      await writeFile(
        path.join(root, "Base.java"),
        "package j;\nclass Base extends GrandBase { int hit(String s) { return 2; } }\n",
      );
      const lines = ["package j;", "class Derived extends Base {", "  int one() { return hit(1); }", "}", ""];
      const use = normalizePath(path.join(root, "Derived.java"));
      await writeFile(use, lines.join("\n"));
      const index = await buildProjectIndex(root, { cache: "off" });
      // hit(1) calls hit(int...) in Java, but only argument types prove it: no confident target.
      const goto = await goToDefinition(index, { file: use, line: 3, column: lines[2]!.indexOf("hit") + 1 });
      expect(goto.status).toBe("not_found");
      const graph = await buildSymbolGraphDetailed(index);
      expect(graph.edges.filter((edge) => edge.label === "calls")).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("calls a method past a same-named local variable, and keeps generic parameters from proving an override", async () => {
    useTypeScriptEngine("a member of a known Java or Kotlin value");
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-java-namespaces-generics-"));
    try {
      const cLines = [
        "package j;",
        "class C {",
        "  int hit() { return 1; }",
        "  int use() { int hit = 0; return hit() + hit; }",
        "}",
        "",
      ];
      const c = normalizePath(path.join(root, "C.java"));
      await writeFile(c, cLines.join("\n"));
      await writeFile(path.join(root, "Base.java"), "package j;\nclass Base<T> { int go(T t) { return 1; } }\n");
      const dLines = [
        "package j;",
        "class Derived<T> extends Base<String> {",
        "  int go(T t) { return 2; }",
        "  int use(T t) { return go(t); }",
        "}",
        "",
      ];
      const derived = normalizePath(path.join(root, "Derived.java"));
      await writeFile(derived, dLines.join("\n"));
      const index = await buildProjectIndex(root, { cache: "off" });
      // Java methods and variables are separate namespaces.
      const call = await goToDefinition(index, { file: c, line: 4, column: cLines[3]!.indexOf("hit()") + 1 });
      expect(call.status === "ok" ? call.definition.range.start.line : null).toBe(3);
      const variable = await goToDefinition(index, { file: c, line: 4, column: cLines[3]!.lastIndexOf("hit") + 1 });
      expect(variable.status === "ok" ? variable.definition.range.start.line : null).toBe(4);
      // Derived.go(T) and Base<String>.go(T) are distinct after substitution: no confident target.
      const generic = await goToDefinition(index, { file: derived, line: 4, column: dLines[3]!.indexOf("go(") + 1 });
      expect(generic.status).toBe("not_found");
      const graph = await buildSymbolGraphDetailed(index);
      const calls = graph.edges
        .filter((edge) => edge.label === "calls")
        .map((edge) => `${path.basename(graph.nodes.get(edge.from)?.file ?? "")}:${graph.nodes.get(edge.to)?.name}`);
      expect(calls).toEqual(["C.java:hit"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("Java type-qualified overloads", () => {
  it("resolves Type.method(args) and each overload's own declaration to that overload", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-java-qualified-overload-"));
    try {
      const utilLines = [
        "package p;",
        "public class Util {",
        "  public static int two(int a) { return a; }",
        "  public static int two(int a, int b) { return a + b; }",
        "}",
        "",
      ];
      const useLines = [
        "package q;",
        "import p.Util;",
        "class Use {",
        "  int b() { return Util.two(1); }",
        "  int c() { return Util.two(1, 2); }",
        "}",
        "",
      ];
      await mkdir(path.join(root, "p"), { recursive: true });
      await mkdir(path.join(root, "q"), { recursive: true });
      const util = normalizePath(path.join(root, "p", "Util.java"));
      const use = normalizePath(path.join(root, "q", "Use.java"));
      await writeFile(util, utilLines.join("\n"));
      await writeFile(use, useLines.join("\n"));
      const index = await buildProjectIndex(root, { cache: "off" });
      const gotoLine = async (file: string, lines: string[], line: number) => {
        const column = lines[line - 1]!.indexOf("two") + 1;
        const result = await goToDefinition(index, { file, line, column });
        return result.status === "ok" ? result.definition.range.start.line : null;
      };
      expect(await gotoLine(use, useLines, 4)).toBe(3);
      expect(await gotoLine(use, useLines, 5)).toBe(4);
      expect(await gotoLine(util, utilLines, 3)).toBe(3);
      expect(await gotoLine(util, utilLines, 4)).toBe(4);

      const referenceLines = async (line: number) => {
        const result = await findReferences(index, {
          file: util,
          line,
          column: utilLines[line - 1]!.indexOf("two") + 1,
        });
        if (result.status !== "ok") throw new Error("Expected references");
        return result.references.map((reference) => `${path.basename(reference.file)}:${reference.range.start.line}`);
      };
      expect((await referenceLines(3)).sort()).toEqual(["Use.java:4", "Util.java:3"]);
      expect((await referenceLines(4)).sort()).toEqual(["Use.java:5", "Util.java:4"]);

      const graph = await buildSymbolGraphDetailed(index);
      const utilSource = utilLines.join("\n");
      const targets = graph.edges
        .filter((edge) => edge.label === "calls" && edge.from.startsWith(use))
        .map((edge) => `${graph.nodes.get(edge.from)?.name}->${Number(edge.to.slice(edge.to.lastIndexOf("::") + 2))}`)
        .sort();
      expect(targets).toEqual([
        `b->${utilSource.indexOf("two(int a)")}`,
        `c->${utilSource.indexOf("two(int a, int b)")}`,
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("chooses among static overloads only", async () => {
    useTypeScriptEngine("the package of a Java or Kotlin file");
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-java-qualified-static-"));
    try {
      const utilLines = [
        "package p;",
        "public class Mix {",
        "  public static int m(int a) { return a; }",
        "  public int m(int a, int b) { return a + b; }",
        "}",
      ];
      const useLines = [
        "package p;",
        "class Use {",
        "  int a() { return Mix.m(1); }",
        "  int b() { return Mix.m(1, 2); }",
        "}",
      ];
      await mkdir(path.join(root, "p"), { recursive: true });
      await writeFile(path.join(root, "p", "Mix.java"), utilLines.join("\n"));
      const use = normalizePath(path.join(root, "p", "Use.java"));
      await writeFile(use, useLines.join("\n"));
      const index = await buildProjectIndex(root, { cache: "off" });
      const gotoLine = async (line: number) => {
        const column = useLines[line - 1]!.lastIndexOf("m(") + 1;
        const result = await goToDefinition(index, { file: use, line, column });
        return result.status === "ok" ? result.definition.range.start.line : null;
      };
      expect(await gotoLine(3)).toBe(3);
      // The two-argument overload is an instance method, which a type name cannot call, so the
      // static overload is the only candidate. Go-to-definition keeps a sole candidate whose
      // parameters do not fit, as for other calls; the graph records no edge for it.
      expect(await gotoLine(4)).toBe(3);
      const graph = await buildSymbolGraphDetailed(index);
      const callers = graph.edges
        .filter((edge) => edge.label === "calls" && edge.from.startsWith(use))
        .map((edge) => graph.nodes.get(edge.from)?.name);
      expect(callers).toEqual(["a"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("Java package-qualified method calls", () => {
  it("selects the declared package type without an import or same-name decoys", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-java-qualified-member-"));
    try {
      const useLines = [
        "package client;",
        "public class Use {",
        "  public int call() { return org.math.Util.sum(1, 2); }",
        "}",
      ];
      const paths = await writeFixtureFiles(root, {
        "org/math/Util.java":
          "package org.math; public class Util { public static int sum(int a, int b) { return a + b; } }",
        "org/other/Util.java":
          "package org.other; public class Util { public static int sum(int a, int b) { return -1; } }",
        "client/Use.java": useLines.join("\n"),
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      const result = await goToDefinition(index, {
        file: paths["client/Use.java"]!,
        line: 3,
        column: columnOf(useLines, 3, "sum"),
      });
      expect(result.status).toBe("ok");
      if (result.status !== "ok") throw new Error("Expected package-qualified method");
      expect(normalizePath(result.definition.file)).toBe(paths["org/math/Util.java"]);
      const references = await findReferences(index, {
        file: result.definition.file,
        line: result.definition.range.start.line,
        column: result.definition.range.start.column,
      });
      expect(references.status).toBe("ok");
      if (references.status !== "ok") throw new Error("Expected method references");
      expect(new Set(references.references.map((ref) => normalizePath(ref.file)))).toEqual(
        new Set([paths["org/math/Util.java"], paths["client/Use.java"]]),
      );
      const graph = await buildSymbolGraphDetailed(index);
      const targets = graph.edges
        .filter((edge) => edge.label === "calls" && graph.nodes.get(edge.from)?.name === "call")
        .map((edge) => normalizePath(graph.nodes.get(edge.to)!.file));
      expect(targets).toEqual([paths["org/math/Util.java"]]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("Java inherited member lookup", () => {
  it("reaches a grandparent through two empty derived classes without selecting an unrelated owner", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-java-grandparent-"));
    try {
      const lines = ["package p;", "public class Use {", "  public int call() { return new Derived().run(); }", "}"];
      const paths = await writeFixtureFiles(root, {
        "p/Grand.java": "package p; public class Grand { public int run() { return 1; } }",
        "p/Base.java": "package p; public class Base extends Grand {}",
        "p/Derived.java": "package p; public class Derived extends Base {}",
        "p/Decoy.java": "package p; public class Decoy { public int run() { return -1; } }",
        "p/Use.java": lines.join("\n"),
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      const result = await goToDefinition(index, {
        file: paths["p/Use.java"]!,
        line: 3,
        column: columnOf(lines, 3, "run"),
      });
      expect(result.status).toBe("ok");
      if (result.status !== "ok") throw new Error("Expected inherited Java method");
      expect(normalizePath(result.definition.file)).toBe(paths["p/Grand.java"]);
      const graph = await buildSymbolGraphDetailed(index);
      const targets = graph.edges
        .filter((edge) => edge.label === "calls" && graph.nodes.get(edge.from)?.name === "call")
        .map((edge) => normalizePath(graph.nodes.get(edge.to)!.file));
      expect(targets).toEqual([paths["p/Grand.java"]]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("Java removed duplicate declarations", () => {
  it.each(DUPLICATE_DECLARATION_CASES.filter((candidate) => candidate.languageId === "java"))(
    "binds the survivor after the $declarer duplicate is removed by $mutation, then returns to ambiguous",
    async ({ fixture, mutation, declarer }) => {
      await withDuplicateDeclarations(fixture, { cache: "disk", mutation, declarer }, async (project) => {
        expectDuplicateRemovalMatchesColdBuilds(fixture, project);
      });
    },
  );
});

describe("Java classes that two files of a package declare", () => {
  it("reports the unbound import as partial coverage without adding a decoy reference", async () => {
    useTypeScriptEngine("the package of a Java or Kotlin file");
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-java-duplicate-class-"));
    try {
      await writeFixtureFiles(root, {
        "lib/A.java": "package lib;\npublic class Gadget {}\n",
        "lib/B.java": "package lib;\npublic class Gadget {}\n",
        "other/D.java": "package other;\npublic class Gadget {}\n",
        "app/Use.java": "package app;\nimport lib.Gadget;\nclass Use { Gadget value; }\n",
        "app/Control.java": "package app;\nimport other.Gadget;\nclass Control { Gadget value; }\n",
      });
      const snapshot = await createAgentSession({ root, buildOptions: { cache: "memory" } }).loadProject();
      const answers = await answersAt(root, snapshot, {
        uses: {
          use: { file: "app/Use.java", line: 3, token: "Gadget" },
          control: { file: "app/Control.java", line: 3, token: "Gadget" },
        },
        declarations: {
          first: { file: "lib/A.java", line: 2, token: "Gadget" },
          second: { file: "lib/B.java", line: 2, token: "Gadget" },
          decoy: { file: "other/D.java", line: 2, token: "Gadget" },
        },
      });
      // `import lib.Gadget;` binds neither declaration, so the use may reach either.
      expect(answers.gotos).toEqual({ use: "not_found", control: "other/D.java:2:14" });
      expect(answers.declarations.first).toMatchObject({ coverage: doubtedBy("app/Use.java"), safe: false });
      expect(answers.declarations.second).toMatchObject({ coverage: doubtedBy("app/Use.java"), safe: false });
      expect(answers.declarations.decoy).toMatchObject(unaccountedAt("app/Use.java:2:12"));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("Java restored declaration imports", () => {
  it.each(RESTORED_DECLARATION_FIXTURES.filter((fixture) => fixture.languageId === "java"))(
    "restores an import after an existing file declares its type again",
    async (fixture) => {
      await withRestoredDeclarationImport(fixture, "disk", async ({ restored, cold, owner, consumer, decoy }) => {
        expect(declarationImportTargets(restored, consumer)).toEqual(declarationImportTargets(cold, consumer));
        expect(declarationImportTargets(restored, consumer)).toEqual([`file:${fileIdentityKey(owner)}`]);
        expect(declarationImportTargets(restored, consumer)).not.toContain(`file:${fileIdentityKey(decoy)}`);
      });
    },
  );
});

describe("Java default-package imports", () => {
  it("does not resolve an invalid single-segment import to a default-package class", async () => {
    useTypeScriptEngine("the package of a Java or Kotlin file");
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-java-default-import-"));
    try {
      const files = await writeFixtureFiles(root, {
        "DefaultThing.java": "public class DefaultThing {}\n",
        "app/Use.java": "package app;\nimport DefaultThing;\nclass Use { DefaultThing value; }\n",
        "other/DefaultThing.java": "package other;\npublic class DefaultThing {}\n",
      });
      const result = await lookupJvmImport(root, "DefaultThing", {
        languageId: "java",
        fromFile: files["app/Use.java"]!,
      });
      expect(result).toEqual({ file: null, incomplete: false, packageKnown: true });
      const index = await buildProjectIndex(root, { cache: "off" });
      expect(index.graph.edges.some((edge) => edge.from === files["app/Use.java"] && edge.to.type === "file")).toBe(
        false,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("Java qualified type imports", () => {
  it("does not attribute a qualified parameter type to a same-named import", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-java-qualified-type-"));
    try {
      const files = await writeFixtureFiles(root, JAVA_QUALIFIED_TYPE_SOURCES);
      const index = await buildProjectIndex(root, { cache: "off" });
      const graph = await buildSymbolGraphDetailed(index);
      const targets = (caller: string) =>
        graph.edges
          .filter((edge) => graph.nodes.get(edge.from)?.name === caller)
          .map((edge) => `${edge.label}:${graph.nodes.get(edge.to)?.file}:${graph.nodes.get(edge.to)?.name}`);
      expect(targets("qualified")).toContain(`uses:${files["other/Widget.java"]}:Widget`);
      expect(targets("qualified")).toContain(`calls:${files["other/Widget.java"]}:act`);
      expect(targets("qualified")).not.toContain(`uses:${files["lib/Widget.java"]}:Widget`);
      expect(targets("qualified")).not.toContain(`calls:${files["lib/Widget.java"]}:act`);
      expect(targets("bare")).toContain(`uses:${files["lib/Widget.java"]}:Widget`);
      expect(targets("bare")).toContain(`calls:${files["lib/Widget.java"]}:act`);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("Java qualified package and nested type identities", () => {
  it("keeps same-named imports, package types, nested types, and constructed receivers separate", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-java-qualified-review-"));
    try {
      const row = JVM_QUALIFIED_REVIEW_CASES[1];
      const files = await writeFixtureFiles(root, row.sources);
      const graph = await buildSymbolGraphDetailed(await buildProjectIndex(root, { cache: "off" }));
      const targets = (caller: string, label: string) =>
        graph.edges
          .filter((edge) => edge.label === label && graph.nodes.get(edge.from)?.name === caller)
          .map((edge) => `${graph.nodes.get(edge.to)?.file}::${graph.nodes.get(edge.to)?.name}`);
      for (const [caller, target, name] of [
        ["a", row.other, "Widget"],
        ["b", row.imported, "Widget"],
        ["c", row.nested, "Inner"],
        ["d", row.nested, "Inner"],
        ["e", row.other, "Widget"],
        ["bare", row.imported, "Widget"],
      ] as const)
        expect(targets(caller, "uses")).toContain(`${files[target]}::${name}`);
      expect(targets("a", "uses")).not.toContain(`${files[row.imported]}::Widget`);
      expect(targets("e", "uses")).not.toContain(`${files[row.imported]}::Widget`);
      for (const caller of ["c", "d"]) {
        expect(targets(caller, "uses")).not.toContain(`${files[row.otherNested]}::Inner`);
        expect(targets(caller, "calls")).toContain(`${files[row.nested]}::go`);
        expect(targets(caller, "calls")).not.toContain(`${files[row.otherNested]}::go`);
      }
      expect(targets("e", "calls")).toContain(`${files[row.other]}::act`);
      expect(targets("e", "calls")).not.toContain(`${files[row.imported]}::act`);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

it("resolves a package-qualified Java type despite a value parameter", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cg-java-value-shadow-type-"));
  try {
    const row = JVM_VALUE_SHADOW_CASES[0];
    const files = await writeFixtureFiles(root, row.sources);
    const graph = await buildSymbolGraphDetailed(await buildProjectIndex(root, { cache: "off" }));
    const targets = graph.edges
      .filter((edge) => edge.label === "uses" && graph.nodes.get(edge.from)?.name === "shadow")
      .map((edge) => `${graph.nodes.get(edge.to)?.file}::${graph.nodes.get(edge.to)?.name}`);
    expect(targets).toContain(`${files[row.target]}::Widget`);
    expect(targets).not.toContain(`${files[row.decoy]}::Widget`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

describe("Java interface inheritance", () => {
  const relationsOf = (graph: SymbolGraph): string[] =>
    graph.edges
      .filter((edge) => edge.label === "extends" || edge.label === "implements")
      .map((edge) => `${graph.nodes.get(edge.from)?.name}:${edge.label}:${graph.nodes.get(edge.to)?.name}`)
      .sort();

  it("records a generic parent and a list of parents as extends and finds implementers through them", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-java-interface-inheritance-"));
    try {
      await writeFixtureFiles(root, {
        "All.java": [
          "interface IA {}",
          "",
          "interface IB {}",
          "",
          "interface IC extends IA, IB {}",
          "",
          "interface G<T> {}",
          "",
          "interface H extends G<String> {}",
          "",
          "class W implements IC {}",
          "",
          "class V implements H {}",
          "",
          "enum E implements IC {",
          "    X",
          "}",
          "",
        ].join("\n"),
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      const graph = await buildSymbolGraphDetailed(index);
      expect(relationsOf(graph)).toEqual([
        "E:implements:IC",
        "H:extends:G",
        "IC:extends:IA",
        "IC:extends:IB",
        "V:implements:H",
        "W:implements:IC",
      ]);
      const implementationsOf = (name: string): string[] => {
        const target = [...graph.nodes.values()].find((node) => node.name === name && node.kind === "interface");
        if (!target) throw new Error(`Expected the ${name} interface`);
        const result = findImplementations(index, graph, target.id);
        if (result.status !== "ok") throw new Error(`Expected implementations of ${name}`);
        return result.implementations.map((match) => graph.nodes.get(match.symbolId)?.name ?? "").sort();
      };
      expect(implementationsOf("IA")).toEqual(["E", "W"]);
      expect(implementationsOf("IB")).toEqual(["E", "W"]);
      expect(implementationsOf("IC")).toEqual(["E", "W"]);
      expect(implementationsOf("G")).toEqual(["V"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("resolves members a child interface inherits for navigation, references, and call edges alike", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-java-interface-members-"));
    try {
      const parent = [
        "package a;",
        "",
        "public interface Parent {",
        "    int run();",
        "",
        "    default int shared() {",
        "        return 1;",
        "    }",
        "}",
        "",
      ];
      const child = [
        "package b;",
        "",
        "import a.Parent;",
        "",
        "public interface Child extends Parent {",
        "    default int own() {",
        "        return shared() + this.run();",
        "    }",
        "}",
        "",
      ];
      const use = [
        "package c;",
        "",
        "import b.Child;",
        "",
        "public class Use {",
        "    public int f(Child c) {",
        "        return c.run() + c.shared();",
        "    }",
        "}",
        "",
      ];
      const decoy = [
        "package z;",
        "",
        "public class Decoy {",
        "    public int run() {",
        "        return 0;",
        "    }",
        "",
        "    public int shared() {",
        "        return 0;",
        "    }",
        "}",
        "",
      ];
      const files = await writeFixtureFiles(root, {
        "a/Parent.java": parent.join("\n"),
        "b/Child.java": child.join("\n"),
        "c/Use.java": use.join("\n"),
        "z/Decoy.java": decoy.join("\n"),
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      for (const module of index.byFile.values()) expect(module.nativeOutcome).toBe("used");
      const graph = await buildSymbolGraphDetailed(index);

      // Each use of an inherited member reaches the parent's declaration, not the same-named decoy.
      const sites = [
        { file: "c/Use.java", lines: use, line: 7, token: "run", declaration: 4 },
        { file: "c/Use.java", lines: use, line: 7, token: "shared", declaration: 6 },
        { file: "b/Child.java", lines: child, line: 7, token: "shared", declaration: 6 },
        { file: "b/Child.java", lines: child, line: 7, token: "run", declaration: 4 },
      ];
      for (const site of sites) {
        const result = await goToDefinition(index, {
          file: files[site.file]!,
          line: site.line,
          column: columnOf(site.lines, site.line, site.token),
        });
        expect(result.status, `${site.file} ${site.token}`).toBe("ok");
        if (result.status !== "ok") continue;
        expect(result.definition.file, `${site.file} ${site.token}`).toBe(files["a/Parent.java"]);
        expect(result.definition.range.start.line, `${site.file} ${site.token}`).toBe(site.declaration);
      }

      for (const [token, line, expectedLines] of [
        ["run", 4, ["a/Parent.java:4", "b/Child.java:7", "c/Use.java:7"]],
        ["shared", 6, ["a/Parent.java:6", "b/Child.java:7", "c/Use.java:7"]],
      ] as const) {
        const refs = await findReferences(index, {
          file: files["a/Parent.java"]!,
          line,
          column: columnOf(parent, line, token),
        });
        if (refs.status !== "ok") throw new Error(`Expected references to ${token}`);
        expect(refs.referenceCoverage, token).toEqual({ scope: "indexed_candidates", state: "complete" });
        const found = refs.references
          .map(
            (reference) => `${path.relative(root, reference.file).replace(/\\/g, "/")}:${reference.range.start.line}`,
          )
          .sort();
        expect(found, token).toEqual(expectedLines);
      }

      const calls = graph.edges
        .filter((edge) => edge.label === "calls")
        .map((edge) => {
          const from = graph.nodes.get(edge.from);
          const to = graph.nodes.get(edge.to);
          return `${from?.name}@${path.basename(from?.file ?? "")}->${to?.name}@${path.basename(to?.file ?? "")}`;
        })
        .sort();
      expect(calls).toEqual([
        "f@Use.java->run@Parent.java",
        "f@Use.java->shared@Parent.java",
        "own@Child.java->run@Parent.java",
        "own@Child.java->shared@Parent.java",
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("never inherits a static interface method into a sub-interface for navigation or call edges", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-java-interface-static-"));
    try {
      const use = [
        "package c;",
        "",
        "import a.IParent;",
        "import b.IChild;",
        "",
        "public class Use {",
        "    public int f() {",
        "        return IChild.helper();",
        "    }",
        "",
        "    public int g() {",
        "        return IParent.helper();",
        "    }",
        "}",
        "",
      ];
      // javac rejects `IChild.helper()` (cannot find symbol): a static interface method belongs to its interface alone.
      const files = await writeFixtureFiles(root, {
        "a/IParent.java": [
          "package a;",
          "",
          "public interface IParent {",
          "    static int helper() {",
          "        return 1;",
          "    }",
          "}",
          "",
        ].join("\n"),
        "b/IChild.java": [
          "package b;",
          "",
          "import a.IParent;",
          "",
          "public interface IChild extends IParent {",
          "}",
          "",
        ].join("\n"),
        "c/Use.java": use.join("\n"),
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      const graph = await buildSymbolGraphDetailed(index);
      const inherited = await goToDefinition(index, {
        file: files["c/Use.java"]!,
        line: 8,
        column: columnOf(use, 8, "helper"),
      });
      expect(inherited.status).toBe("not_found");
      const declared = await goToDefinition(index, {
        file: files["c/Use.java"]!,
        line: 12,
        column: columnOf(use, 12, "helper"),
      });
      expect(declared.status).toBe("ok");
      if (declared.status === "ok") {
        expect(declared.definition.file).toBe(files["a/IParent.java"]);
        expect(declared.definition.range.start.line).toBe(4);
      }
      const calls = graph.edges
        .filter((edge) => edge.label === "calls")
        .map((edge) => `${graph.nodes.get(edge.from)?.name}->${graph.nodes.get(edge.to)?.name}`);
      expect(calls).toEqual(["g->helper"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
describeTypeParameterReceiverRows("java", "Java type parameter beside a same-named class");

describe("Java record member identity", () => {
  describe.each(BATCH3_CASES.filter((batch3Case) => batch3Case.language === "java"))(
    "Java record components: $name",
    ({ sources, check }) => {
      it("resolves through goto, references, and the detailed graph", async () => {
        useTypeScriptEngine("a label of a Java switch", /switch|enum label|pattern variables|annotation/);
        await withBatch3Fixture("cg-java-batch3-", sources, async (fixture) => {
          await check(fixture, await buildProjectIndex(fixture.root, { cache: "off" }));
        });
      });
    },
  );
  it("keeps record methods as members for goto, references, and graph calls", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-java-record-members-"));
    try {
      const record = [
        "package p;",
        "public record Rec(int value) {",
        "  public static int Build() { return 1; }",
        "  public int Read() { return value; }",
        "}",
      ];
      const use = [
        "import p.Rec;",
        "public class Use {",
        "  public int Call() { return Rec.Build(); }",
        "  public int Wrong() { return Build(); }",
        "}",
      ];
      const files = await writeFixtureFiles(root, { "Rec.java": record.join("\n"), "Use.java": use.join("\n") });
      const index = await buildProjectIndex(root, { cache: "off" });
      expect(
        index.byFile
          .get(fileIdentityKey(files["Rec.java"]!))!
          .locals.find((definition) => definition.localName === "value")?.isMember,
      ).toBe(true);
      const members = index.byFile
        .get(fileIdentityKey(files["Rec.java"]!))!
        .locals.filter((definition) => ["Build", "Read"].includes(definition.localName));
      expect(members.map((member) => member.isMember)).toEqual([true, true]);
      const found = await goToDefinition(index, {
        file: files["Use.java"]!,
        line: 3,
        column: use[2]!.indexOf("Build") + 1,
      });
      expect(found.status).toBe("ok");
      if (found.status !== "ok") throw new Error("Expected Java record static member");
      expect(normalizePath(found.definition.file)).toBe(files["Rec.java"]);
      expect(
        (await goToDefinition(index, { file: files["Use.java"]!, line: 4, column: use[3]!.indexOf("Build") + 1 }))
          .status,
      ).toBe("not_found");
      const references = await findReferences(index, {
        file: files["Rec.java"]!,
        line: 3,
        column: record[2]!.indexOf("Build") + 1,
      });
      expect(references.status).toBe("ok");
      if (references.status !== "ok") throw new Error("Expected record method references");
      expect(
        references.references
          .filter((reference) => normalizePath(reference.file) === files["Use.java"])
          .map((reference) => reference.range.start.line),
      ).toEqual([3]);
      const graph = await buildSymbolGraphDetailed(index);
      expect(
        graph.edges
          .filter((edge) => edge.label === "calls" && graph.nodes.get(edge.from)?.file === files["Use.java"])
          .map((edge) => graph.nodes.get(edge.from)?.name),
      ).toEqual(["Call"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
