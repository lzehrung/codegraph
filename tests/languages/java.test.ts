import { BATCH3_CASES } from "../helpers/header-parameter-fixture.js";
import { withBatch3Fixture } from "../helpers/csharp-java-batch3-fixture.js";
import { expectWrittenCalls } from "../helpers/written-receiver.js";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { describeTypeParameterReceiverRows } from "../helpers/type-parameter-receiver-fixture.js";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildProjectIndex, findReferences, goToDefinition } from "../../src/index.js";
import { buildSymbolGraphDetailed } from "../../src/graphs/symbol-graph-detailed.js";
import { type SymbolGraph } from "../../src/graphs/symbol-graph.js";
import { findImplementations } from "../../src/indexer/type-hierarchy.js";
import { fileIdentityKey, normalizePath } from "../../src/util/paths.js";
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
import {
  JAVA_QUALIFIED_TYPE_SOURCES,
  JVM_QUALIFIED_REVIEW_CASES,
  JVM_VALUE_SHADOW_CASES,
} from "../helpers/qualified-type-import-fixture.js";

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

describe("Java export scope blockers", () => {
  it("does not export members of method, constructor, or lambda-local classes", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-java-local-class-"));
    const file = path.join(root, "Scope.java");
    const source = `public class Keep {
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
